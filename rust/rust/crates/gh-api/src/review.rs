//! Acceptance readiness: does the question name an event whose record can be
//! found, is the method defensible, and do the data meet the task's space,
//! time, resolution, source and quality requirements?
//!
//! This is a review, not a second planner. The data checks read the planned
//! cards and their declared contracts, method knowledge and provenance; they
//! never turn "not found here" into "does not exist", and only a found,
//! independent record counts as event evidence.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

use chrono::{Duration, NaiveDate};
use serde_json::{json, Value};

use crate::answer_kg::KnowledgeData;
use crate::executor::{card_ref_parts, expand_plan_with};
use crate::retrieval::can_see;
use crate::store::Shared;
use gh_core::User;

const ALIGN: &str = "gc:operator/raster-align";

// ── small helpers ──────────────────────────────────────────────────────────

fn localized(value: &Value, zh: bool) -> Option<String> {
    if let Some(text) = value.as_str() {
        return Some(text.to_string());
    }
    let object = value.as_object()?;
    let keys: [&str; 2] = if zh { ["zh-CN", "en"] } else { ["en", "zh-CN"] };
    for key in keys {
        if let Some(text) = object.get(key).and_then(Value::as_str) {
            return Some(text.to_string());
        }
    }
    object.values().find_map(Value::as_str).map(str::to_string)
}

fn lower(value: &str) -> String {
    value.to_lowercase()
}

fn contains_ci(haystack: &str, needle: &str) -> bool {
    !needle.is_empty() && haystack.to_lowercase().contains(&needle.to_lowercase())
}

fn all_text(value: &Value) -> String {
    fn collect(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::String(text) => out.push(text.clone()),
            Value::Array(items) => items.iter().for_each(|item| collect(item, out)),
            Value::Object(map) => map.values().for_each(|item| collect(item, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    collect(value, &mut out);
    out.join(" ")
}

fn names_match(names: &[String], text: &str) -> bool {
    let text = lower(text);
    names.iter().any(|name| {
        let name = lower(name.trim());
        name.chars().count() >= 2 && text.contains(&name)
    })
}

fn place_name_aliases(task: &Value) -> Vec<String> {
    let mut names = Vec::new();
    let mut add = |name: String| {
        if !name.trim().is_empty() && !names.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&name)) {
            names.push(name);
        }
    };
    if let Some(name) = task.pointer("/area/value/name").and_then(|value| localized(value, true)) {
        add(name);
    }
    if let Some(name) = task.pointer("/area/value/name").and_then(|value| localized(value, false)) {
        add(name);
    }
    if let Some(key) = task.pointer("/area/value/place").and_then(Value::as_str) {
        if let Some(place) = crate::places::cached_place(key) {
            for (lang, name) in [("en", "name_en"), ("zh-CN", "name_zh"), ("en", "name")] {
                if let Some(name) = place.get(name).and_then(Value::as_str) {
                    let _ = lang;
                    add(name.to_string());
                }
            }
        }
    }
    names
}

fn task_bbox(task: &Value) -> Option<[f64; 4]> {
    let values = task.pointer("/area/value/bbox")?.as_array()?;
    if values.len() != 4 {
        return None;
    }
    let mut bbox = [0.0; 4];
    for (index, value) in values.iter().enumerate() {
        bbox[index] = value.as_f64()?;
    }
    Some(bbox)
}

fn number_array(value: Option<&Value>) -> Option<[f64; 4]> {
    let values = value?.as_array()?;
    if values.len() != 4 {
        return None;
    }
    let mut bbox = [0.0; 4];
    for (index, value) in values.iter().enumerate() {
        bbox[index] = value.as_f64()?;
    }
    Some(bbox)
}

fn bbox_area(bbox: &[f64; 4]) -> f64 {
    (bbox[2] - bbox[0]).abs() * (bbox[3] - bbox[1]).abs()
}

fn bbox_intersection(left: &[f64; 4], right: &[f64; 4]) -> Option<[f64; 4]> {
    let west = left[0].max(right[0]);
    let south = left[1].max(right[1]);
    let east = left[2].min(right[2]);
    let north = left[3].min(right[3]);
    (east > west && north > south).then_some([west, south, east, north])
}

fn bbox_relation(task: &[f64; 4], coverage: &[f64; 4]) -> (String, Option<f64>) {
    let intersection = bbox_intersection(task, coverage);
    let Some(intersection) = intersection else {
        return ("outside".to_string(), Some(0.0));
    };
    let share = bbox_area(&intersection) / bbox_area(task).max(f64::EPSILON);
    if coverage[0] <= task[0] && coverage[1] <= task[1] && coverage[2] >= task[2] && coverage[3] >= task[3] {
        ("covers".to_string(), Some(1.0))
    } else if share >= 0.999 {
        ("covers".to_string(), Some(share))
    } else {
        ("partial".to_string(), Some(share))
    }
}

fn parse_date(text: &str) -> Option<NaiveDate> {
    let head: String = text.chars().take(10).collect();
    NaiveDate::parse_from_str(&head, "%Y-%m-%d").ok()
}

struct Period {
    start: String,
    end: String,
    from: NaiveDate,
    to: NaiveDate,
}

fn task_time_range(task: &Value) -> Option<Period> {
    let start = task.pointer("/time/value/start").and_then(Value::as_str)?;
    let end = task.pointer("/time/value/end").and_then(Value::as_str)?;
    let from = parse_date(start)?;
    let to = parse_date(end)?;
    if to < from {
        return None;
    }
    Some(Period { start: start.to_string(), end: end.to_string(), from, to })
}

fn event_period(task: &Value) -> Option<Period> {
    (task.pointer("/time/status").and_then(Value::as_str) == Some("explicit"))
        .then(|| task_time_range(task))
        .flatten()
}

fn overlap(start: NaiveDate, end: NaiveDate, period: &Period) -> bool {
    start <= period.to && end >= period.from
}

// ── hazards, places, time ─────────────────────────────────────────────────

struct Hazard {
    key: &'static str,
    en: &'static str,
    zh: &'static str,
    text_terms: &'static [&'static str],
    semantic_terms: &'static [&'static str],
}

fn hazards() -> &'static [Hazard] {
    static HAZARDS: &[Hazard] = &[
        Hazard {
            key: "flood",
            en: "Flood",
            zh: "洪水",
            text_terms: &["flood", "flooding", "inundation", "洪水", "洪涝", "内涝", "积水", "淹没"],
            semantic_terms: &["flood"],
        },
        Hazard {
            key: "earthquake",
            en: "Earthquake",
            zh: "地震",
            text_terms: &["earthquake", "seismic", "地震"],
            semantic_terms: &["earthquake"],
        },
        Hazard {
            key: "wildfire",
            en: "Wildfire",
            zh: "野火",
            text_terms: &["wildfire", "forest fire", "bushfire", "山火", "森林火灾"],
            semantic_terms: &["fire"],
        },
        Hazard {
            key: "cyclone",
            en: "Cyclone",
            zh: "气旋",
            text_terms: &["cyclone", "typhoon", "hurricane", "tropical storm", "台风", "飓风", "热带风暴"],
            semantic_terms: &["cyclone", "storm"],
        },
        Hazard {
            key: "drought",
            en: "Drought",
            zh: "干旱",
            text_terms: &["drought", "干旱"],
            semantic_terms: &["drought"],
        },
        Hazard {
            key: "landslide",
            en: "Landslide",
            zh: "滑坡",
            text_terms: &["landslide", "mudslide", "滑坡", "泥石流"],
            semantic_terms: &["landslide"],
        },
    ];
    HAZARDS
}

fn detect_hazard(task: &Value) -> Option<&'static Hazard> {
    let mut text = task.get("utterance").and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(goal) = task.pointer("/goal/value").and_then(Value::as_str) {
        text.push(' ');
        text.push_str(goal);
    }
    if let Some(outputs) = task.pointer("/outputs/value").and_then(Value::as_array) {
        for output in outputs {
            if let Some(semantic) = output.get("semantic").and_then(Value::as_str) {
                text.push(' ');
                text.push_str(semantic);
            }
        }
    }
    let text = lower(&text);
    hazards()
        .iter()
        .map(|hazard| {
            let score = hazard.text_terms.iter().filter(|term| contains_ci(&text, term)).count();
            (score, hazard)
        })
        .filter(|(score, _)| *score > 0)
        .max_by_key(|(score, _)| *score)
        .map(|(_, hazard)| hazard)
}

fn hazard_covers_semantic(hazard: &Hazard, semantic: &str) -> bool {
    hazard.semantic_terms.iter().any(|term| contains_ci(semantic, term))
}

// ── event records ──────────────────────────────────────────────────────────

fn curated_records() -> &'static Vec<Value> {
    static RECORDS: OnceLock<Vec<Value>> = OnceLock::new();
    RECORDS.get_or_init(|| serde_json::from_str(include_str!("event_records.json")).unwrap_or_default())
}

fn event_source_ids(hazard: &Hazard) -> &'static [&'static str] {
    match hazard.key {
        "flood" => &["cems", "gdacs", "copernicus-dataspace", "hdx", "gfd"],
        "earthquake" => &["usgs-eq", "gdacs"],
        "wildfire" => &["firms", "gdacs"],
        "cyclone" | "landslide" => &["gdacs", "hdx"],
        "drought" => &["gdacs", "hdx"],
        _ => &["gdacs", "hdx"],
    }
}

fn event_source_why(id: &str, zh: bool) -> Option<&'static str> {
    let (en, cn) = match id {
        "cems" => ("Official rapid-mapping activations; check for a flood footprint of this event.", "官方快速制图任务；可核查本次事件的洪水范围。"),
        "gdacs" => ("Disaster alerts with dates and locations; useful to verify the event record.", "带日期和地点的灾害警报；可用于核对事件记录。"),
        "copernicus-dataspace" => ("Sentinel-1 imagery that can be processed into a flood footprint; not itself an event record.", "可处理得到洪水范围的 Sentinel-1 影像；本身不是事件记录。"),
        "hdx" => ("Operational datasets and event-related humanitarian layers.", "人道行动的操作数据集及事件相关图层。"),
        "gfd" => ("Historical flood-event database (2000–2018); not this event.", "历史洪水事件库（2000–2018）；不覆盖本次事件。"),
        "usgs-eq" => ("Earthquake catalogue records.", "地震目录记录。"),
        "firms" => ("Active-fire detections.", "活跃火点探测记录。"),
        _ => return None,
    };
    Some(if zh { cn } else { en })
}

fn event_sources(resources: &[Value], hazard: &Hazard, zh: bool) -> Vec<Value> {
    let wanted = event_source_ids(hazard);
    let mut out = Vec::new();
    for id in wanted {
        let Some(resource) = resources.iter().find(|resource| resource.get("id").and_then(Value::as_str) == Some(id)) else {
            continue;
        };
        let mut entry = resource.clone();
        if let Some(why) = event_source_why(id, zh) {
            entry["why"] = json!(why);
        }
        out.push(entry);
    }
    out
}

fn card_name(card: &Value, _zh: bool) -> Value {
    card.pointer("/discoverable/name")
        .cloned()
        .unwrap_or_else(|| json!({ "en": card.get("id").and_then(Value::as_str).unwrap_or("data") }))
}

fn card_output(card: &Value) -> Option<&Value> {
    card.get("invocable")?.get("outputs")?.as_array()?.first()
}

fn card_output_semantic(card: &Value) -> Vec<String> {
    card.get("invocable")
        .and_then(|invocable| invocable.get("outputs"))
        .and_then(Value::as_array)
        .map(|outputs| {
            outputs
                .iter()
                .filter_map(|output| output.get("semantic").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn card_time(card: &Value) -> Option<(NaiveDate, NaiveDate, String, String)> {
    let temporal = card_output(card)
        .and_then(|output| output.get("temporal"))
        .or_else(|| card.get("discoverable").and_then(|discoverable| discoverable.get("coverage")).and_then(|coverage| coverage.get("temporal")))?;
    let start = temporal.get("start").and_then(Value::as_str)?;
    let end = temporal.get("end").and_then(Value::as_str)?;
    Some((parse_date(start)?, parse_date(end)?, start.to_string(), end.to_string()))
}

fn card_is_derived(card: &Value) -> bool {
    let provider = card.get("discoverable").and_then(|discoverable| discoverable.get("provider"));
    let provider_id = provider.and_then(|provider| provider.get("id")).and_then(Value::as_str).unwrap_or("");
    let provider_name = provider.and_then(|provider| provider.get("name")).and_then(Value::as_str).unwrap_or("");
    let text = all_text(card);
    let text = lower(&text);
    contains_ci(provider_id, "derived")
        || contains_ci(provider_name, "derived")
        || text.contains("derived on fetch")
        || text.contains("derived from")
        || text.contains("派生")
}

fn period_mentions(text: &str, period: &Period) -> bool {
    let text = lower(text);
    let year = &period.start[0..4.min(period.start.len())];
    let year_ok = text.contains(year);
    let start_month = period.start.get(5..7).unwrap_or("");
    let month_names = match start_month {
        "01" => ["january", "jan", "1月"].as_slice(),
        "02" => ["february", "feb", "2月"].as_slice(),
        "03" => ["march", "mar", "3月"].as_slice(),
        "04" => ["april", "apr", "4月"].as_slice(),
        "05" => ["may", "5月"].as_slice(),
        "06" => ["june", "jun", "6月"].as_slice(),
        "07" => ["july", "jul", "7月"].as_slice(),
        "08" => ["august", "aug", "8月"].as_slice(),
        "09" => ["september", "sep", "9月"].as_slice(),
        "10" => ["october", "oct", "10月"].as_slice(),
        "11" => ["november", "nov", "11月"].as_slice(),
        "12" => ["december", "dec", "12月"].as_slice(),
        _ => ["", "", ""].as_slice(),
    };
    year_ok && month_names.iter().any(|name| !name.is_empty() && text.contains(name))
}

fn record_place_match(record: &Value, task: &Value, aliases: &[String], bbox: Option<[f64; 4]>) -> bool {
    if let Some(place) = task.pointer("/area/value/place").and_then(Value::as_str) {
        if let Some(ids) = record.get("place_ids").and_then(Value::as_array) {
            if ids.iter().any(|id| id.as_str() == Some(place)) {
                return true;
            }
        }
    }
    if record
        .get("places")
        .and_then(Value::as_array)
        .map(|places| places.iter().filter_map(Value::as_str).any(|place| aliases.iter().any(|alias| {
            let a = lower(place.trim());
            let b = lower(alias.trim());
            !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
        })))
        .unwrap_or(false)
    {
        return true;
    }
    if let (Some(task_bbox), Some(record_bbox)) = (bbox, number_array(record.get("place_bbox"))) {
        if bbox_intersection(&task_bbox, &record_bbox).is_some() {
            return true;
        }
    }
    false
}

fn event_records(
    task: &Value,
    hazard: &Hazard,
    aliases: &[String],
    bbox: Option<[f64; 4]>,
    period: &Period,
) -> Vec<Value> {
    let mut out = Vec::new();
    for record in curated_records() {
        if record.get("hazard").and_then(Value::as_str) != Some(hazard.key) {
            continue;
        }
        if !record_place_match(record, task, aliases, bbox) {
            continue;
        }
        if let Some(published) = record.get("published").and_then(Value::as_str).and_then(parse_date) {
            if published < period.from - Duration::days(7) || published > period.to + Duration::days(30) {
                continue;
            }
        }
        out.push(record.clone());
    }
    out
}

fn find_event_cards(cards: &[Value], hazard: &Hazard, aliases: &[String], bbox: Option<[f64; 4]>, period: &Period) -> Vec<Value> {
    let mut out = Vec::new();
    for card in cards {
        if card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        let semantic = card_output_semantic(card);
        let sem_hit = semantic.iter().any(|sem| hazard_covers_semantic(hazard, sem));
        let text = all_text(card);
        let text_place = names_match(aliases, &text);
        let text_time = period_mentions(&text, period);
        let overlap = card_time(card).map(|(start, end, _, _)| overlap(start, end, period)).unwrap_or(false);
        let narrow = card_time(card).map(|(start, end, _, _)| (end - start).num_days() <= 366).unwrap_or(false);
        let text_hazard = hazard.text_terms.iter().any(|term| contains_ci(&text, term));
        let hazard_ok = sem_hit || text_hazard;
        if !hazard_ok {
            continue;
        }
        let place_ok = text_place
            || (bbox.zip(number_array(card.pointer("/discoverable/coverage/bbox"))).is_some_and(|(task, card)| {
                bbox_intersection(&task, &card).is_some()
            }) && (narrow || text_time));
        let time_ok = overlap || (text_time && card_time(card).is_none());
        if !(place_ok && time_ok && (narrow || text_place || text_time)) {
            continue;
        }
        out.push(card.clone());
    }
    out
}

fn card_record(card: &Value, zh: bool) -> Value {
    let provider = card.pointer("/discoverable/provider");
    json!({
        "kind": "dataset",
        "id": card.get("id").cloned().unwrap_or(Value::Null),
        "name": card_name(card, zh),
        "provider": provider.and_then(|provider| provider.get("name")).cloned().unwrap_or(Value::Null),
        "license": card.pointer("/discoverable/license").cloned().unwrap_or(Value::Null),
        "status": card.get("status").cloned().unwrap_or(Value::Null),
        "derived": card_is_derived(card),
        "summary": card.pointer("/discoverable/summary").cloned().unwrap_or(Value::Null),
        "coverage": card.pointer("/discoverable/coverage").cloned().unwrap_or(Value::Null),
        "resolution": card_output(card).and_then(|output| output.get("resolution")).cloned().unwrap_or(Value::Null),
        "temporal": card_time(card).map(|(_, _, from, to)| json!({
            "start": from, "end": to
        })).unwrap_or(Value::Null),
        "source": card.get("source").cloned().unwrap_or(Value::Null),
    })
}

fn event_report(
    task: &Value,
    plan: &Value,
    all_cards: &[Value],
    visible_cards: &[Value],
    knowledge: &KnowledgeData,
    resources: &[Value],
    zh: bool,
) -> Value {
    let Some(hazard) = detect_hazard(task) else {
        return json!({ "required": false, "status": "not_applicable", "severity": "ok" });
    };
    let explicit_time = task.pointer("/time/status").and_then(Value::as_str) == Some("explicit");
    let period = event_period(task);
    let event_like = explicit_time
        && period
            .as_ref()
            .map(|period| (period.to - period.from).num_days() <= 366)
            .unwrap_or(false);
    if !event_like {
        return json!({
            "required": false,
            "status": "not_applicable",
            "severity": "ok",
            "hazard": { "key": hazard.key, "name": { "en": hazard.en, "zh-CN": hazard.zh } },
        });
    }
    let period = period.expect("period checked above");
    let aliases = place_name_aliases(task);
    let bbox = task_bbox(task);
    let official = event_records(task, hazard, &aliases, bbox, &period);
    let data_cards = find_event_cards(visible_cards, hazard, &aliases, bbox, &period);
    let year = &period.start[0..4.min(period.start.len())];

    // Peer case studies are event records only when hazard, place and year all match.
    let mut case_matches = Vec::new();
    for case in knowledge.cases() {
        let text = all_text(case);
        if let Some(id) = case.get("id").and_then(Value::as_str) {
            if hazard.text_terms.iter().any(|term| contains_ci(&text, term))
                && names_match(&aliases, &text)
                && text.contains(year)
            {
                case_matches.push(json!({
                    "kind": "case",
                    "id": format!("case:{id}"),
                    "name": case.get("name").cloned().unwrap_or(Value::Null),
                    "summary": case.get("summary").cloned().unwrap_or(Value::Null),
                    "papers": case.get("papers").cloned().unwrap_or(json!([])),
                    "published": Value::Null,
                    "independence": "published",
                    "source": { "name": "peer knowledge" },
                }));
            }
        }
    }

    let mut records = Vec::new();
    for record in &official {
        records.push(json!({
            "kind": "record",
            "id": record.get("id").cloned().unwrap_or(Value::Null),
            "title": record.get("title").cloned().unwrap_or(Value::Null),
            "summary": record.get("summary").cloned().unwrap_or(Value::Null),
            "source": record.get("source").cloned().unwrap_or(Value::Null),
            "published": record.get("published").cloned().unwrap_or(Value::Null),
            "retrievedAt": record.get("retrieved_at").cloned().unwrap_or(Value::Null),
            "independence": "published",
        }));
    }
    records.extend(case_matches.iter().cloned());
    let dataset_records: Vec<Value> = data_cards.iter().map(|card| card_record(card, zh)).collect();
    records.extend(dataset_records.iter().cloned());

    let independent_datasets = data_cards.iter().filter(|card| !card_is_derived(card)).count();
    let published_count = official.len() + case_matches.len();
    let derived_datasets = data_cards.len().saturating_sub(independent_datasets);
    let status = if published_count > 0 || independent_datasets > 0 {
        "found"
    } else if derived_datasets > 0 {
        "derived_only"
    } else {
        "not_found"
    };
    let footprint_status = if independent_datasets > 0 {
        "found"
    } else if derived_datasets > 0 {
        "derived_only"
    } else {
        "not_found"
    };
    let footprint_message = match footprint_status {
        "found" => if zh { "找到非派生的事件范围数据。" } else { "A non-derived event footprint is available." },
        "derived_only" => if zh {
            "找到的事件范围数据是派生数据，没有独立验证的覆盖全域的事件范围记录。"
        } else {
            "The event-specific footprint is a derived product; no independently validated full-area event footprint was found."
        },
        _ => if zh { "没有找到事件范围的可用数据。" } else { "No event-specific footprint data was found." },
    };
    let severity = if status == "found" {
        if footprint_status == "derived_only" { "warn" } else { "ok" }
    } else if status == "derived_only" {
        "warn"
    } else {
        "fail"
    };

    let area = area_name(task, zh);
    let hazard_label = if zh { hazard.zh } else { hazard.en };
    let (message, source_note) = if published_count > 0 {
        (
            if zh {
                format!(
                    "检索到 {} 条与{}相关的公开事件记录（官方通报、气象部门和新闻机构），以及 {} 个事件相关数据卡；地点为{}，时段为 {} 至 {}。{}",
                    official.len() + case_matches.len(),
                    hazard_label,
                    data_cards.len(),
                    area,
                    period.start,
                    period.end,
                    footprint_message
                )
            } else {
                format!(
                    "Found {} public event records ({}) and {} event-related data card(s) for {} in {}, covering {} to {}. {}",
                    official.len() + case_matches.len(),
                    if case_matches.is_empty() { "official notices, meteorological services and news agencies" } else { "official records, meteorological services, news agencies and peer case studies" },
                    data_cards.len(),
                    hazard_label,
                    area,
                    period.start,
                    period.end,
                    footprint_message
                )
            },
            if zh {
                "事件记录来自平台内置的公开记录库；外部目录只列出候选来源，尚未在线查询。"
            } else {
                "Event records come from the platform's curated public-record registry; external catalogues are listed as candidates and were not queried online."
            }.to_string(),
        )
    } else if derived_datasets > 0 {
        (
            if zh {
                format!(
                    "未检索到独立的事件记录或公告；只找到 {} 个与{}相关的派生事件数据卡，地点为{}，时段为 {} 至 {}。{}",
                    derived_datasets, hazard_label, area, period.start, period.end, footprint_message
                )
            } else {
                format!(
                    "No independent event record or bulletin was found; only {} derived event-related data card(s) exist for {} in {}, covering {} to {}. {}",
                    derived_datasets, hazard_label, area, period.start, period.end, footprint_message
                )
            },
            if zh {
                "外部目录只列出候选来源，尚未在线查询。"
            } else {
                "External catalogues are listed as candidates and were not queried online."
            }.to_string(),
        )
    } else {
        (
            if zh { format!("未检索到与{}（{}）相关的记录或事件数据。", hazard_label, area) } else { format!("No record or event data was found for {} in {}.", hazard_label, area) },
            if zh { "外部目录只列出候选来源，尚未在线查询。" } else { "External catalogues are listed as candidates and were not queried online." }.to_string(),
        )
    };

    let searched = vec![
        json!({
            "source": "event_registry",
            "checked": curated_records().len(),
            "found": official.len(),
            "text": if zh { format!("内置公开事件记录库：{} 条，匹配 {} 条。", curated_records().len(), official.len()) } else { format!("Curated public event registry: {} records, {} matched.", curated_records().len(), official.len()) },
        }),
        json!({
            "source": "catalogue",
            "checked": visible_cards.len(),
            "found": data_cards.len(),
            "text": if zh { format!("数据目录：检查 {} 张可见卡，匹配 {} 张事件数据卡。", visible_cards.len(), data_cards.len()) } else { format!("Data catalogue: {} visible cards checked, {} event data cards matched.", visible_cards.len(), data_cards.len()) },
        }),
        json!({
            "source": "knowledge",
            "checked": knowledge.cases().len(),
            "found": case_matches.len(),
            "text": if zh { format!("peer 知识库：检查 {} 个案例，匹配 {} 个。", knowledge.cases().len(), case_matches.len()) } else { format!("Peer knowledge: {} cases checked, {} matched.", knowledge.cases().len(), case_matches.len()) },
        }),
    ];
    let sources = event_sources(resources, hazard, zh);
    let _ = (plan, all_cards, year);

    json!({
        "required": true,
        "status": status,
        "severity": severity,
        "hazard": { "key": hazard.key, "name": { "en": hazard.en, "zh-CN": hazard.zh } },
        "period": { "start": period.start, "end": period.end },
        "place": {
            "name": if zh { task.pointer("/area/value/name").and_then(|value| localized(value, true)) } else { task.pointer("/area/value/name").and_then(|value| localized(value, false)) },
            "place": task.pointer("/area/value/place").cloned().unwrap_or(Value::Null),
            "bbox": bbox.map(|bbox| json!(bbox)).unwrap_or(Value::Null),
        },
        "message": message,
        "sourceNote": source_note,
        "footprint": {
            "status": footprint_status,
            "independent": independent_datasets > 0,
            "message": footprint_message,
        },
        "searched": searched,
        "records": records,
        "sources": sources,
    })
}

// ── data-fit review ────────────────────────────────────────────────────────

fn worst_level(levels: &[&str]) -> &'static str {
    if levels.iter().any(|level| *level == "fail") {
        "fail"
    } else if levels.iter().any(|level| *level == "warn") {
        "warn"
    } else {
        "ok"
    }
}

fn level_rank(level: &str) -> u8 {
    match level {
        "fail" => 2,
        "warn" => 1,
        _ => 0,
    }
}

fn role_of(input_semantic: &str, port: &str, output_semantic: &str) -> &'static str {
    let hay = format!("{} {} {}", input_semantic, port, output_semantic).to_lowercase();
    if ["hazard", "flood", "earthquake", "wildfire", "cyclone", "drought", "landslide"].iter().any(|term| hay.contains(term)) {
        "hazard"
    } else if hay.contains("population") {
        "population"
    } else if hay.contains("admin.boundary") || hay.contains("zone") {
        "zones"
    } else if hay.contains("imagery") || hay.contains("reflectance") {
        "imagery"
    } else {
        "data"
    }
}

fn role_semantic(role: &str, fallback: &str) -> String {
    match role {
        "hazard" => "hazard.extent".to_string(),
        "population" => "population.count".to_string(),
        "zones" => "admin.boundary.l3".to_string(),
        _ => fallback.to_string(),
    }
}

fn role_label(role: &str, _zh: bool) -> Value {
    let (en, cn) = match role {
        "hazard" => ("Hazard extent", "灾害范围"),
        "population" => ("Population count", "人口数量"),
        "zones" => ("Administrative zones", "行政区划"),
        "imagery" => ("Imagery", "影像"),
        _ => ("Data", "数据"),
    };
    json!({ "en": en, "zh-CN": cn })
}

fn step_card_id(step: &Value) -> Option<&str> {
    step.get("cardId").and_then(Value::as_str)
}

fn step_inputs(step: &Value) -> Vec<(String, String)> {
    step.get("inputs")
        .and_then(Value::as_object)
        .map(|inputs| {
            inputs
                .iter()
                .filter_map(|(port, reference)| reference.as_str().map(|reference| (port.clone(), reference.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

fn port_semantic(card: &Value, port: &str) -> String {
    card.get("invocable")
        .and_then(|invocable| invocable.get("inputs"))
        .and_then(Value::as_array)
        .and_then(|inputs| inputs.iter().find(|input| input.get("name").and_then(Value::as_str) == Some(port)))
        .and_then(|input| input.get("semantic"))
        .and_then(Value::as_str)
        .unwrap_or("*")
        .to_string()
}

fn default_param(card: &Value, name: &str) -> Option<Value> {
    card.get("invocable")?.get("params")?.as_array()?.iter().find_map(|param| {
        (param.get("name").and_then(Value::as_str) == Some(name)).then(|| param.get("default").cloned()).flatten()
    })
}

fn param_value(step: &Value, op_card: Option<&Value>, name: &str) -> Option<Value> {
    step.get("params")
        .and_then(|params| params.get(name))
        .cloned()
        .or_else(|| op_card.and_then(|card| default_param(card, name)))
}

#[derive(Clone)]
struct DataUse {
    card_id: String,
    role: &'static str,
    output_semantic: String,
    uses: Vec<Value>,
}

fn card_time_range(card: &Value) -> Option<Period> {
    let (from, to, start, end) = card_time(card)?;
    Some(Period { start, end, from, to })
}

fn source_level(provider: Option<&Value>, license: Option<&Value>, status: Option<&str>) -> &'static str {
    if provider.and_then(|provider| provider.get("name")).and_then(Value::as_str).is_none_or(|name| name.trim().is_empty())
        || license.and_then(Value::as_str).is_none_or(|license| license.trim().is_empty())
        || status.is_some_and(|status| status != "public")
    {
        "warn"
    } else {
        "ok"
    }
}

fn build_data_item(
    task: &Value,
    period: Option<&Period>,
    card: &Value,
    use_info: &DataUse,
    zh: bool,
) -> Value {
    let id = use_info.card_id.clone();
    let name = card_name(card, zh);
    let role = use_info.role;
    let semantic = use_info.output_semantic.clone();
    let output = card_output(card);
    let kind = output.and_then(|output| output.get("kind")).and_then(Value::as_str).unwrap_or("data");
    let resolution = output.and_then(|output| output.get("resolution")).cloned().unwrap_or(Value::Null);
    let provider = card.pointer("/discoverable/provider").cloned();
    let license = card.pointer("/discoverable/license").cloned();
    let card_status = card.get("status").and_then(Value::as_str).unwrap_or("");
    let mut issues: Vec<Value> = Vec::new();

    // Space: compare the declared coverage with the task's bounding box.
    let task_bbox = task_bbox(task);
    let card_bbox = card.pointer("/discoverable/coverage/bbox").and_then(|bbox| number_array(Some(bbox))).or_else(|| {
        number_array(card.pointer("/discoverable/coverage/bbox"))
    });
    let (spatial_status, share, spatial_level, spatial_text) = match (task_bbox, card_bbox) {
        (Some(task), Some(card)) => {
            let (status, share) = bbox_relation(&task, &card);
            let share = share.unwrap_or(0.0);
            let (level, text) = match status.as_str() {
                "covers" => ("ok", if zh { "覆盖任务范围（bbox 比较）。".to_string() } else { "Covers the requested bbox (bbox comparison).".to_string() }),
                "partial" => {
                    let text = if zh {
                        format!("只覆盖任务范围 bbox 的约 {:.1}%（bbox 比较）；范围外没有数据，不能当作 0。", share * 100.0)
                    } else {
                        format!("Covers only about {:.1}% of the requested bbox (bbox comparison); cells outside the coverage cannot be treated as zero.", share * 100.0)
                    };
                    (if role == "hazard" { "fail" } else { "warn" }, text)
                }
                "outside" => (
                    "fail",
                    if zh { "与任务范围 bbox 没有重叠。".to_string() } else { "Does not overlap the requested bbox.".to_string() },
                ),
                _ => ("warn", if zh { "无法核对空间覆盖。".to_string() } else { "Spatial coverage could not be verified.".to_string() }),
            };
            (status, Some(share), level, Some(text))
        }
        _ => (
            "unknown".to_string(),
            None,
            "warn",
            Some(if zh { "任务范围或数据覆盖范围未声明，无法核对空间适配。".to_string() } else { "Task area or data coverage is not declared; spatial fit could not be checked.".to_string() }),
        ),
    };
    let spatial_value = json!({
        "status": spatial_status,
        "level": spatial_level,
        "share": share,
        "taskBbox": task_bbox.map(|bbox| json!(bbox)).unwrap_or(Value::Null),
        "bbox": card_bbox.map(|bbox| json!(bbox)).unwrap_or(Value::Null),
        "note": "bbox comparison",
    });
    if spatial_level != "ok" {
        if let Some(text) = &spatial_text {
            issues.push(json!({ "code": "SPATIAL_FIT", "level": spatial_level, "text": text }));
        }
    }

    // Time: declared coverage against the requested period; @latest is noted
    // as the read the runner will actually make.
    let pins: Vec<String> = use_info
        .uses
        .iter()
        .filter_map(|example| example.get("pin").and_then(Value::as_str).map(str::to_string))
        .collect();
    let pin = pins.first().cloned();
    let (_temporal_status, temporal_level, temporal_text, temporal_value) = match (period, card_time_range(card)) {
        (None, _) => ("not_requested".to_string(), "ok", None, json!({ "status": "not_requested", "level": "ok" })),
        (Some(_), None) if role == "zones" => ("not_time_specific".to_string(), "ok", None, json!({ "status": "not_time_specific", "level": "ok" })),
        (Some(_), None) => (
            "undeclared".to_string(),
            "warn",
            Some(if zh { "数据没有声明覆盖时段。".to_string() } else { "The data card does not declare a temporal coverage.".to_string() }),
            json!({ "status": "undeclared", "level": "warn" }),
        ),
        (Some(task), Some(card)) => {
            let status = if card.from <= task.from && card.to >= task.to {
                "covers"
            } else if overlap(card.from, card.to, task) {
                "partial"
            } else {
                "outside"
            };
            let level = match (status, role) {
                ("covers", _) => "ok",
                ("outside", "hazard") => "fail",
                ("partial", "hazard") => "fail",
                _ => "warn",
            };
            let level = if status == "covers" { level } else if status == "outside" && role == "hazard" { "fail" } else { "warn" };
            let text = if status == "covers" {
                None
            } else if zh {
                Some(format!(
                    "覆盖时段为 {} 至 {}，任务时段为 {} 至 {}。{}",
                    card.start,
                    card.end,
                    task.start,
                    task.end,
                    (pin.as_deref() == Some("latest")).then_some("计划按 @latest 读取最新可用年份。").unwrap_or("")
                ))
            } else {
                Some(format!(
                    "Coverage is {} to {}, while the task period is {} to {}.{}",
                    card.start,
                    card.end,
                    task.start,
                    task.end,
                    (pin.as_deref() == Some("latest")).then_some(" The plan reads the latest available vintage (@latest).").unwrap_or("")
                ))
            };
            let value = json!({
                "status": status,
                "level": level,
                "taskStart": task.start,
                "taskEnd": task.end,
                "coverageStart": card.start,
                "coverageEnd": card.end,
                "pin": pin,
            });
            (status.to_string(), level, text, value)
        }
    };
    if temporal_level != "ok" {
        if let Some(text) = &temporal_text {
            issues.push(json!({ "code": "TEMPORAL_FIT", "level": temporal_level, "text": text }));
        }
    }

    // Quality: declared criteria, validation reports and applicability.
    let verifiable = card.pointer("/verifiable").cloned();
    let applicability = verifiable
        .as_ref()
        .and_then(|verifiable| verifiable.get("applicability"))
        .and_then(|value| localized(value, zh));
    let criteria: Vec<String> = verifiable
        .as_ref()
        .and_then(|verifiable| verifiable.get("qualityCriteria"))
        .and_then(Value::as_array)
        .map(|criteria| criteria.iter().filter_map(|criterion| criterion.get("text").and_then(|text| localized(text, zh))).collect())
        .unwrap_or_default();
    let reports = verifiable
        .as_ref()
        .and_then(|verifiable| verifiable.get("reports"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let reference_cases = verifiable
        .as_ref()
        .and_then(|verifiable| verifiable.get("referenceCases"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let derived = card_is_derived(card);
    let quality_status = if reports.is_empty() && reference_cases == 0 {
        if criteria.is_empty() { "undeclared" } else { "unvalidated" }
    } else {
        "documented"
    };
    let mut quality_level = if quality_status == "documented" { "ok" } else { "warn" };
    if derived {
        quality_level = "warn";
        issues.push(json!({
            "code": "DERIVED_DATA",
            "level": "warn",
            "text": if zh { "这是派生数据产品，没有独立的验证记录。" } else { "This is a derived data product with no independent validation record." },
        }));
    }
    if quality_status == "unvalidated" {
        issues.push(json!({
            "code": "QUALITY_UNVALIDATED",
            "level": "warn",
            "text": if zh { "声明了质量指标，但目录中没有验证报告或参考案例。" } else { "Quality criteria are declared, but the catalogue holds no validation report or reference case." },
        }));
    } else if quality_status == "undeclared" {
        issues.push(json!({
            "code": "QUALITY_UNDECLARED",
            "level": "warn",
            "text": if zh { "没有声明质量指标。" } else { "No quality criteria are declared." },
        }));
    }
    if applicability.is_some() && matches!(role, "hazard" | "population") {
        quality_level = "warn";
        issues.push(json!({
            "code": "APPLICABILITY",
            "level": "warn",
            "text": if zh {
                format!("适用范围限制：{}。", applicability.clone().unwrap_or_default())
            } else {
                format!("Applicability limits: {}.", applicability.clone().unwrap_or_default())
            },
        }));
    }
    let quality_value = json!({
        "status": quality_status,
        "level": quality_level,
        "derived": derived,
        "applicability": applicability,
        "criteria": criteria,
        "reports": reports,
        "referenceCases": reference_cases,
    });

    // Source: provider and licence declare who made the data. Derived data is
    // retained here as a quality limitation, not hidden as "no source".
    let provider_name = provider.as_ref().and_then(|provider| provider.get("name")).and_then(Value::as_str).unwrap_or("");
    let license_text = license.as_ref().and_then(Value::as_str).unwrap_or("");
    let source_level = source_level(provider.as_ref(), license.as_ref(), Some(card_status));
    let source_value = json!({
        "provider": provider,
        "license": license,
        "status": card_status,
        "node": provider.as_ref().and_then(|provider| provider.get("node")).cloned().unwrap_or(Value::Null),
        "level": source_level,
    });
    if source_level != "ok" {
        let mut details = Vec::new();
        if provider_name.trim().is_empty() { details.push(if zh { "未声明提供方" } else { "provider not declared" }); }
        if license_text.trim().is_empty() { details.push(if zh { "未声明许可证" } else { "licence not declared" }); }
        if !card_status.is_empty() && card_status != "public" { details.push(if zh { "来源状态不是 public" } else { "source status is not public" }); }
        issues.push(json!({
            "code": "SOURCE_DECLARATION",
            "level": source_level,
            "text": format!("{}: {}", name.as_str().unwrap_or(&id), details.join(", ")),
        }));
    }

    json!({
        "cardId": id,
        "name": name,
        "role": role,
        "semantic": semantic,
        "kind": kind,
        "version": card.get("version").cloned().unwrap_or(Value::Null),
        "source": card.get("source").cloned().unwrap_or(Value::Null),
        "provider": provider,
        "license": license,
        "cardStatus": card_status,
        "resolution": resolution,
        "spatial": spatial_value,
        "temporal": temporal_value,
        "quality": quality_value,
        "sourceCheck": source_value,
        "uses": use_info.uses,
        "pins": pins,
        "pin": pin,
        "issues": issues,
    })
}

fn resource_mentions_semantic(resource: &Value, semantic: &str) -> bool {
    resource
        .get("concepts")
        .and_then(Value::as_array)
        .map(|concepts| concepts.iter().filter_map(Value::as_str).any(|concept| concept == semantic || concept.starts_with(&format!("{}", semantic))))
        .unwrap_or(false)
}

fn resource_years(text: &str) -> Vec<i32> {
    let mut years = Vec::new();
    let mut digits = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else {
            if digits.len() == 4 {
                if let Ok(year) = digits.parse::<i32>() {
                    years.push(year);
                }
            }
            digits.clear();
        }
    }
    if digits.len() == 4 {
        if let Ok(year) = digits.parse::<i32>() {
            years.push(year);
        }
    }
    years
}

fn resource_covers_year(resource: &Value, year: Option<i32>) -> bool {
    let Some(year) = year else { return true };
    let coverage = resource.get("coverage").and_then(Value::as_str).unwrap_or("");
    let years = resource_years(coverage);
    if years.len() < 2 {
        return true;
    }
    let earliest = *years.iter().min().unwrap_or(&year);
    let latest = *years.iter().max().unwrap_or(&year);
    let open = coverage.contains('+');
    year >= earliest && (year <= latest || open)
}

fn remediation_sources(resources: &[Value], hazard: Option<&Hazard>, target: &str, year: Option<i32>, zh: bool) -> Vec<Value> {
    let event_related = target == "hazard.extent" && hazard.is_some();
    let mut entries = Vec::new();
    let ids: Vec<String> = if event_related {
        event_source_ids(hazard.unwrap()).iter().map(|id| id.to_string()).collect()
    } else {
        resources.iter().filter_map(|resource| resource.get("id").and_then(Value::as_str).map(str::to_string)).collect()
    };
    for id in ids {
        if entries.len() >= 5 {
            break;
        }
        let Some(resource) = resources.iter().find(|resource| resource.get("id").and_then(Value::as_str) == Some(id.as_str())) else {
            continue;
        };
        if !event_related {
            let concepts = resource.get("concepts").and_then(Value::as_array).cloned().unwrap_or_default();
            let matches = concepts.iter().filter_map(Value::as_str).any(|concept| {
                concept == target || (target == "population.count" && concept == "population.density") || (target.starts_with("hazard") && concept == "flood.extent")
            });
            if !matches {
                continue;
            }
        }
        if !resource_covers_year(resource, year) {
            continue;
        }
        let mut entry = resource.clone();
        let matched = resource_mentions_semantic(resource, target) || resource.get("id").and_then(Value::as_str) == Some("hdx");
        entry["match"] = json!(if matched { "exact" } else { "narrower" });
        if let Some(why) = event_source_why(id.as_str(), zh) {
            let note = entry.get("note").and_then(Value::as_str).map(str::to_string);
            entry["note"] = json!(match note {
                Some(note) if !note.is_empty() => format!("{note} {why}"),
                _ => why.to_string(),
            });
        }
        entries.push(entry);
    }
    entries
}

fn option_text(value: Option<&Value>, zh: bool) -> String {
    value.and_then(|value| localized(value, zh)).unwrap_or_default()
}

fn area_name(task: &Value, zh: bool) -> String {
    task.pointer("/area/value/name")
        .and_then(|name| localized(name, zh))
        .or_else(|| task.pointer("/area/value/place").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| if zh { "任务范围".to_string() } else { "the requested area".to_string() })
}

fn period_label(period: Option<&Period>) -> Option<String> {
    period.map(|period| format!("{}..{}", period.start, period.end))
}

fn data_report(
    task: &Value,
    steps: &[Value],
    all_cards: &[Value],
    resources: &[Value],
    zh: bool,
) -> Value {
    let card_map: HashMap<String, &Value> = all_cards
        .iter()
        .filter_map(|card| card.get("id").and_then(Value::as_str).map(|id| (id.to_string(), card)))
        .collect();
    let mut uses: Vec<DataUse> = Vec::new();
    let mut use_index: HashMap<String, usize> = HashMap::new();
    for step in steps {
        let Some(op_sem) = step_card_id(step).and_then(|id| card_map.get(id)).copied() else {
            continue;
        };
        for (port, reference) in step_inputs(step) {
            if !reference.starts_with("card:") {
                continue;
            }
            let raw = reference.trim_start_matches("card:");
            let (card_id, pin) = card_ref_parts(raw);
            let Some(card) = card_map.get(&card_id) else { continue };
            if card.get("type").and_then(Value::as_str) != Some("data") {
                continue;
            }
            let semantic = card_output_semantic(card).into_iter().next().unwrap_or_default();
            let input_sem = port_semantic(op_sem, &port);
            let role = role_of(&input_sem, &port, &semantic);
            let use_entry = json!({
                "step": step.get("id").cloned().unwrap_or(Value::Null),
                "port": port,
                "portSemantic": input_sem,
                "pin": pin,
            });
            if let Some(index) = use_index.get(&card_id).copied() {
                if let Some(entry) = uses.get_mut(index) {
                    entry.uses.push(use_entry);
                }
            } else {
                use_index.insert(card_id.clone(), uses.len());
                uses.push(DataUse {
                    card_id,
                    role,
                    output_semantic: semantic,
                    uses: vec![use_entry],
                });
            }
        }
    }
    let period = task_time_range(task);
    let items: Vec<Value> = uses
        .iter()
        .filter_map(|use_info| card_map.get(&use_info.card_id).map(|card| build_data_item(task, period.as_ref(), card, use_info, zh)))
        .collect();

    // The five questions the user asked of the data: where, when, how fine,
    // from whom, and with what quality evidence.
    let spatial_bad: Vec<&Value> = items.iter().filter(|item| item["spatial"]["level"] != "ok").collect();
    let spatial_levels: Vec<&str> = spatial_bad.iter().filter_map(|item| item["spatial"]["level"].as_str()).collect();
    let spatial_status = worst_level(&spatial_levels);
    let spatial_text = if spatial_bad.is_empty() {
        if zh { "所有输入都覆盖任务范围（bbox 比较）。".to_string() } else { "All inputs cover the requested bbox (bbox comparison).".to_string() }
    } else {
        let parts: Vec<String> = spatial_bad
            .iter()
            .map(|item| {
                let name = option_text(item.get("name"), zh);
                let status = item["spatial"]["status"].as_str().unwrap_or("unknown");
                let share = item["spatial"]["share"].as_f64().map(|share| format!("{:.1}%", share * 100.0));
                let label = if zh {
                    match status { "partial" => "部分覆盖", "outside" => "范围外", _ => "未知" }
                } else {
                    match status { "partial" => "partial", "outside" => "outside", _ => "unknown" }
                };
                match share {
                    Some(share) => format!("{name} ({label} {share})"),
                    None => format!("{name} ({label})"),
                }
            })
            .collect();
        if zh {
            format!("输入覆盖不完整（bbox 比较）：{}。范围外没有数据，不能当作 0。", parts.join("；"))
        } else {
            format!("Input coverage is incomplete (bbox comparison): {}. Cells outside coverage cannot be treated as zero.", parts.join("; "))
        }
    };

    let temporal_levels: Vec<&str> = items.iter().filter_map(|item| item["temporal"]["level"].as_str()).collect();
    let temporal_status = worst_level(&temporal_levels);
    let temporal_bad: Vec<&Value> = items.iter().filter(|item| item["temporal"]["level"] != "ok").collect();
    let temporal_text = if period.is_none() {
        if zh { "任务没有声明时段，未做时间适配比较。".to_string() } else { "The task declares no period; temporal fit was not compared.".to_string() }
    } else if temporal_bad.is_empty() {
        if zh { "输入的覆盖时段与任务时段相容。".to_string() } else { "Input coverages are compatible with the task period.".to_string() }
    } else {
        let parts: Vec<String> = temporal_bad
            .iter()
            .map(|item| {
                let name = option_text(item.get("name"), zh);
                let detail = item["issues"].as_array().and_then(|issues| issues.iter().find(|issue| issue["code"] == "TEMPORAL_FIT")).and_then(|issue| issue["text"].as_str()).unwrap_or("");
                format!("{name}: {detail}")
            })
            .collect();
        parts.join(" | ")
    };
    let temporal_levels_non_empty: Vec<&str> = items.iter().map(|item| item["temporal"]["level"].as_str().unwrap_or("ok")).collect();
    let _ = temporal_levels_non_empty;

    let quality_levels: Vec<&str> = items.iter().map(|item| item["quality"]["level"].as_str().unwrap_or("ok")).collect();
    let quality_status = worst_level(&quality_levels);
    let quality_text = if items.is_empty() {
        if zh { "没有数据输入可审查。".to_string() } else { "No data inputs were available to review.".to_string() }
    } else {
        let parts: Vec<String> = items
            .iter()
            .filter_map(|item| {
                let name = option_text(item.get("name"), zh);
                let quality = &item["quality"];
                let status = quality["status"].as_str().unwrap_or("");
                let derived = quality["derived"].as_bool().unwrap_or(false);
                let applicability = quality["applicability"].as_str();
                let mut notes = Vec::new();
                if derived { notes.push(if zh { "派生".to_string() } else { "derived".to_string() }); }
                match status {
                    "unvalidated" => notes.push(if zh { "有质量指标、无验证报告".to_string() } else { "criteria declared, no report".to_string() }),
                    "undeclared" => notes.push(if zh { "未声明质量指标".to_string() } else { "no quality criteria".to_string() }),
                    "documented" => {}
                    _ => {}
                }
                if let Some(applicability) = applicability {
                    notes.push(format!("{}: {}", if zh { "适用范围" } else { "applicability" }, applicability));
                }
                (!notes.is_empty()).then(|| format!("{name} ({})", notes.join("; ")))
            })
            .collect();
        if parts.is_empty() {
            if zh { "所有输入都声明了质量证据。".to_string() } else { "All inputs declare quality evidence.".to_string() }
        } else {
            parts.join(" | ")
        }
    };

    let source_levels: Vec<&str> = items.iter().map(|item| item["sourceCheck"]["level"].as_str().unwrap_or("ok")).collect();
    let source_status = worst_level(&source_levels);
    let source_text = if items.is_empty() {
        if zh { "没有数据输入可审查。".to_string() } else { "No data inputs were available to review.".to_string() }
    } else if source_status == "ok" {
        if zh { "所有输入都声明了提供方和许可证。".to_string() } else { "All inputs declare a provider and a licence.".to_string() }
    } else {
        let parts: Vec<String> = items
            .iter()
            .filter(|item| item["sourceCheck"]["level"] != "ok")
            .map(|item| {
                let name = option_text(item.get("name"), zh);
                let issues = item["issues"].as_array().cloned().unwrap_or_default();
                let details: Vec<String> = issues.iter().filter(|issue| issue["code"] == "SOURCE_DECLARATION").filter_map(|issue| issue["text"].as_str().map(str::to_string)).collect();
                format!("{name}{}", if details.is_empty() { String::new() } else { format!(": {}", details.join(", ")) })
            })
            .collect();
        parts.join(" | ")
    };

    let resolutions: BTreeSet<String> = items
        .iter()
        .filter_map(|item| item["resolution"].as_object().and_then(|resolution| {
            Some(format!("{} {}", resolution.get("value")?.as_f64()?, resolution.get("unit")?.as_str()?))
        }))
        .collect();
    let align_steps: Vec<&Value> = steps.iter().filter(|step| step.get("cardId").and_then(Value::as_str) == Some(ALIGN)).collect();
    let resolution_status = if resolutions.len() <= 1 {
        "ok"
    } else if align_steps.is_empty() {
        "fail"
    } else {
        let wrong = align_steps.iter().any(|step| {
            let op = step_card_id(step).and_then(|id| card_map.get(id)).copied();
            let method = param_value(step, op, "method").and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "fraction".to_string());
            let source_card = step_inputs(step)
                .into_iter()
                .find(|(port, _)| port == "source")
                .and_then(|(_, reference)| reference.strip_prefix("card:").map(str::to_string))
                .and_then(|reference| {
                    let (card_id, _) = card_ref_parts(&reference);
                    card_map.get(&card_id).copied()
                });
            let boolean = source_card
                .and_then(card_output)
                .and_then(|output| output.get("valueKind"))
                .and_then(Value::as_str) == Some("boolean");
            boolean && method != "fraction"
        });
        if wrong { "fail" } else { "ok" }
    };
    let resolution_text = if resolutions.is_empty() {
        if zh { "输入中没有栅格分辨率信息。".to_string() } else { "No raster resolution is declared for the inputs.".to_string() }
    } else {
        let list = resolutions.iter().cloned().collect::<Vec<_>>().join(", ");
        if resolutions.len() <= 1 {
            if zh { format!("输入栅格分辨率：{list}。") } else { format!("Input raster resolution: {list}.") }
        } else if align_steps.is_empty() {
            if zh { format!("输入栅格分辨率不同（{list}），计划中没有显式对齐步骤。") } else { format!("Inputs differ in resolution ({list}) and the plan has no explicit alignment step.") }
        } else {
            let method = align_steps.iter().filter_map(|step| {
                let op = step_card_id(step).and_then(|id| card_map.get(id)).copied();
                param_value(step, op, "method").and_then(|value| value.as_str().map(str::to_string))
            }).next().unwrap_or_else(|| "fraction".to_string());
            if zh { format!("输入栅格分辨率不同（{list}）；计划以 {method} 方法对齐到参考格网。") } else { format!("Inputs differ in resolution ({list}); the plan aligns them to the reference grid with method {method}.") }
        }
    };

    let checks = vec![
        json!({ "id": "space", "status": spatial_status, "text": spatial_text }),
        json!({ "id": "time", "status": temporal_status, "text": temporal_text }),
        json!({ "id": "resolution", "status": resolution_status, "text": resolution_text }),
        json!({ "id": "source", "status": source_status, "text": source_text }),
        json!({ "id": "quality", "status": quality_status, "text": quality_text }),
    ];
    let data_status = worst_level(checks.iter().filter_map(|check| check["status"].as_str()).collect::<Vec<_>>().as_slice());

    // Remediations: one per role that limits the answer. These are advisory
    // inputs for the plan, and can be uploaded directly.
    let hazard = detect_hazard(task);
    let year = period.as_ref().and_then(|period| period.start.get(0..4)).and_then(|year| year.parse::<i32>().ok());
    let area = area_name(task, zh);
    let task_bbox = task_bbox(task);
    let period_text = period_label(period.as_ref());
    let mut remediations = Vec::new();
    let mut role_order: Vec<&str> = items.iter().filter_map(|item| item["role"].as_str()).collect();
    role_order.sort_by_key(|role| match *role { "hazard" => 0, "population" => 1, "zones" => 2, "imagery" => 3, _ => 4 });
    role_order.dedup();
    for role in role_order {
        let role_items: Vec<&Value> = items.iter().filter(|item| item["role"] == role).collect();
        let limiting = role_items.iter().any(|item| {
            let spatial = item["spatial"]["level"].as_str().unwrap_or("ok");
            let temporal = item["temporal"]["level"].as_str().unwrap_or("ok");
            match role {
                "hazard" | "population" | "zones" => spatial != "ok" || temporal != "ok",
                _ => spatial != "ok",
            }
        });
        if !limiting {
            continue;
        }
        let fallback_semantic = role_items.first().and_then(|item| item["semantic"].as_str()).unwrap_or(role);
        let target = role_semantic(role, fallback_semantic);
        let kind = if role == "zones" { "vector" } else if role == "hazard" || role == "population" { "raster" } else {
            role_items.first().and_then(|item| item["kind"].as_str()).unwrap_or("raster")
        };
        let directory = remediation_sources(resources, hazard, &target, year, zh);
        let issue = role_items
            .iter()
            .flat_map(|item| item["issues"].as_array().cloned().unwrap_or_default())
            .filter(|issue| issue["level"] != "ok")
            .filter_map(|issue| issue["text"].as_str().map(str::to_string))
            .next()
            .unwrap_or_default();
        let title = match role {
            "hazard" => if zh { format!("提供覆盖{area}全域、可核验的洪水范围") } else { format!("A verified flood extent covering all of {area}") },
            "population" => if zh { "提供与事件时段和范围匹配的人口数据" } else { "Population data matching the event period and area" }.to_string(),
            "zones" => if zh { "提供覆盖任务范围的最新行政区划" } else { "Up-to-date administrative zones covering the task area" }.to_string(),
            _ => if zh { "补齐任务所需的数据" } else { "Supply the data the task needs" }.to_string(),
        };
        remediations.push(json!({
            "id": format!("review-{role}-{target}"),
            "semantic": target,
            "label": role_label(role, zh),
            "severity": if role_items.iter().any(|item| item["spatial"]["level"] == "fail" || item["temporal"]["level"] == "fail") { "fail" } else { "warn" },
            "title": title,
            "issue": issue,
            "catalogOnly": [],
            "elsewhere": [],
            "related": [],
            "directory": directory,
            "requirement": {
                "semantic": target,
                "kind": kind,
                "geometry": null,
                "area": area,
                "bbox": task_bbox.map(|bbox| json!(bbox)).unwrap_or(Value::Null),
                "period": period_text,
            },
        }));
    }

    json!({
        "status": data_status,
        "checks": checks,
        "items": items,
        "remediations": remediations,
    })
}

fn finding(level: &str, text: impl Into<String>) -> Value {
    json!({ "level": level, "text": text.into() })
}

fn check_value<'a>(data: &'a Value, id: &str) -> Option<&'a Value> {
    data.get("checks")?.as_array()?.iter().find(|check| check.get("id").and_then(Value::as_str) == Some(id))
}

fn check_status<'a>(data: &'a Value, id: &str) -> &'a str {
    check_value(data, id).and_then(|check| check.get("status").and_then(Value::as_str)).unwrap_or("ok")
}

fn check_text<'a>(data: &'a Value, id: &str) -> &'a str {
    check_value(data, id).and_then(|check| check.get("text").and_then(Value::as_str)).unwrap_or("")
}

fn semantic_related(entry: &str, semantics: &HashSet<String>) -> Option<String> {
    semantics.iter().find_map(|semantic| {
        (semantic == entry
            || semantic.starts_with(&format!("{entry}."))
            || entry.starts_with(&format!("{semantic}.")))
        .then(|| semantic.clone())
    })
}

fn case_paper_ref(paper: &Value, zh: bool) -> Value {
    let title = paper.get("title").and_then(Value::as_str).unwrap_or("");
    let doi = paper.get("doi").and_then(Value::as_str).unwrap_or("");
    let mut out = json!({
        "title": title,
        "doi": doi,
        "url": paper.get("url").cloned().unwrap_or_else(|| json!(if doi.is_empty() { "" } else { "https://doi.org/" })),
    });
    if let Some(url) = paper.get("url").and_then(Value::as_str) {
        out["url"] = json!(url);
    } else if !doi.is_empty() {
        out["url"] = json!(format!("https://doi.org/{doi}"));
    }
    let _ = zh;
    out
}

fn method_report(
    task: &Value,
    plan: &Value,
    steps: &[Value],
    all_cards: &[Value],
    knowledge: &KnowledgeData,
    event: &Value,
    data: &Value,
    zh: bool,
) -> Value {
    let card_map: HashMap<String, &Value> = all_cards
        .iter()
        .filter_map(|card| card.get("id").and_then(Value::as_str).map(|id| (id.to_string(), card)))
        .collect();
    let primary_outputs: Vec<String> = task
        .pointer("/outputs/value")
        .and_then(Value::as_array)
        .map(|outputs| outputs.iter().filter_map(|output| output.get("semantic").and_then(Value::as_str).map(str::to_string)).collect())
        .unwrap_or_default();
    let goal = task.pointer("/goal/value").and_then(Value::as_str).map(str::to_string);
    let has_count_output = primary_outputs.iter().any(|semantic| semantic.contains("count"));
    let has_map_output = primary_outputs.iter().any(|semantic| semantic.contains("map") || semantic == "cartography.map");

    let mut used_operators: HashSet<String> = HashSet::new();
    let mut semantics: HashSet<String> = primary_outputs.iter().cloned().collect();
    if let Some(goal) = &goal {
        semantics.insert(goal.clone());
    }
    let mut checks: HashSet<String> = HashSet::new();
    for step in steps {
        let op_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        if !op_id.is_empty() {
            used_operators.insert(op_id.to_string());
        }
        if let Some(op) = card_map.get(op_id) {
            for output in op.get("invocable").and_then(|invocable| invocable.get("outputs")).and_then(Value::as_array).into_iter().flatten() {
                if let Some(semantic) = output.get("semantic").and_then(Value::as_str) {
                    if semantic != "*" {
                        semantics.insert(semantic.to_string());
                    }
                }
            }
            for arr in ["preconditions", "postconditions"] {
                for condition in op.get("composable").and_then(|composable| composable.get(arr)).and_then(Value::as_array).into_iter().flatten() {
                    if let Some(check) = condition.get("check").and_then(Value::as_str) {
                        checks.insert(check.to_string());
                    }
                }
            }
            for input in op.get("invocable").and_then(|invocable| invocable.get("inputs")).and_then(Value::as_array).into_iter().flatten() {
                if let Some(semantic) = input.get("semantic").and_then(Value::as_str) {
                    if semantic != "*" {
                        semantics.insert(semantic.to_string());
                    }
                }
            }
        }
        for (_, reference) in step_inputs(step) {
            if !reference.starts_with("card:") {
                continue;
            }
            let (card_id, _) = card_ref_parts(reference.trim_start_matches("card:"));
            if let Some(card) = card_map.get(&card_id) {
                for semantic in card_output_semantic(card) {
                    semantics.insert(semantic);
                }
            }
        }
    }
    if check_status(data, "space") != "ok" {
        checks.insert("coverage.partial".to_string());
    }
    if check_status(data, "time") != "ok" {
        checks.insert("temporal.overlap".to_string());
    }

    let mut matched_entries: Vec<Value> = Vec::new();
    for entry in knowledge.gis() {
        let Some(id) = entry.get("id").and_then(Value::as_str) else { continue };
        let mut matched_by: Vec<String> = Vec::new();
        if let Some(operators) = entry.get("operators").and_then(Value::as_array) {
            for operator in operators.iter().filter_map(Value::as_str) {
                if used_operators.contains(operator) {
                    matched_by.push(format!("operator:{operator}"));
                }
            }
        }
        if let Some(about) = entry.get("about").and_then(Value::as_array) {
            for subject in about.iter().filter_map(Value::as_str) {
                if let Some(semantic) = semantic_related(subject, &semantics) {
                    matched_by.push(format!("about:{semantic}"));
                }
            }
        }
        if let Some(entry_checks) = entry.get("checks").and_then(Value::as_array) {
            for check in entry_checks.iter().filter_map(Value::as_str) {
                if checks.contains(check) {
                    matched_by.push(format!("check:{check}"));
                }
            }
        }
        if matched_by.is_empty() {
            continue;
        }
        matched_by.sort();
        matched_by.dedup();
        matched_entries.push(json!({
            "id": format!("gis:{id}"),
            "cls": entry.get("cls").cloned().unwrap_or(Value::Null),
            "name": entry.get("label").cloned().unwrap_or(Value::Null),
            "text": entry.get("text").cloned().unwrap_or(Value::Null),
            "matchedBy": matched_by,
            "refs": entry.get("refs").cloned().unwrap_or(json!([])),
        }));
    }
    let method_names: Vec<String> = matched_entries
        .iter()
        .filter(|entry| entry["cls"] == "Method")
        .filter_map(|entry| entry.get("name").and_then(|name| localized(name, zh)))
        .collect();
    let has_pitfall_counts = matched_entries.iter().any(|entry| entry["id"] == "gis:pitfall.choropleth_counts");
    let has_nodata_principle = matched_entries.iter().any(|entry| entry["id"] == "gis:principle.nodata");

    let concept = primary_outputs.first().cloned();
    let case = knowledge.method_for(concept.as_deref(), goal.as_deref());
    let mut references: Vec<Value> = Vec::new();
    let mut seen_refs: HashSet<String> = HashSet::new();
    for entry in &matched_entries {
        for reference in entry["refs"].as_array().into_iter().flatten() {
            let title = reference.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let doi = reference.get("doi").and_then(Value::as_str).unwrap_or("").to_string();
            let key = if !doi.is_empty() { doi.to_lowercase() } else { title.to_lowercase() };
            if seen_refs.insert(key) {
                references.push(json!({
                    "title": title,
                    "doi": doi,
                    "url": if doi.is_empty() { Value::Null } else { json!(format!("https://doi.org/{doi}")) },
                }));
            }
        }
    }
    if let Some(case) = &case {
        for paper in case.get("papers").and_then(Value::as_array).into_iter().flatten() {
            let reference = case_paper_ref(paper, zh);
            let key = reference.get("doi").and_then(Value::as_str).filter(|doi| !doi.is_empty()).map(str::to_lowercase)
                .or_else(|| reference.get("title").and_then(Value::as_str).map(str::to_lowercase))
                .unwrap_or_default();
            if seen_refs.insert(key) {
                references.push(reference);
            }
        }
    }

    // ── scientific validity ──────────────────────────────────────────────
    let mut sci_findings: Vec<Value> = Vec::new();
    let mut sci_levels: Vec<&str> = Vec::new();
    if method_names.is_empty() {
        sci_levels.push("warn");
        sci_findings.push(finding("warn", if zh {
            "没有匹配到已整理的 GIS 方法条目；方法选择缺少文档依据。"
        } else {
            "No curated GIS method entry matched; the method choice has no documented basis."
        }));
    } else {
        sci_findings.push(finding("ok", if zh {
            format!("方法链匹配文档条目：{}。", method_names.join("、"))
        } else {
            format!("The method chain matches documented entries: {}.", method_names.join(", "))
        }));
    }
    if case.is_some() {
        sci_findings.push(finding("ok", if zh { "任务匹配到一个公开案例方法，可作为方法先例。" } else { "A published case study matches the task and provides methodological precedent." }));
    } else {
        sci_levels.push("warn");
        sci_findings.push(finding("warn", if zh {
            "没有匹配到与当前任务完全相同的公开案例；现有方法和原则只是通用依据，需要说明其对本次事件数据的适用性。"
        } else {
            "No published case study exactly matches this task; the documented methods and principles provide general, not event-specific, support."
        }));
    }
    let resolution_status = check_status(data, "resolution");
    match resolution_status {
        "fail" => {
            sci_levels.push("fail");
            sci_findings.push(finding("fail", check_text(data, "resolution")));
        }
        "warn" => {
            sci_levels.push("warn");
            sci_findings.push(finding("warn", check_text(data, "resolution")));
        }
        _ => {
            sci_findings.push(finding("ok", check_text(data, "resolution")));
        }
    }
    let zonal_steps: Vec<&Value> = steps
        .iter()
        .filter(|step| matches!(step.get("cardId").and_then(Value::as_str), Some("gc:operator/zonal-stats") | Some("gc:operator/zonal-mean")))
        .collect();
    if has_count_output && !zonal_steps.is_empty() {
        let bad = zonal_steps.iter().any(|step| {
            let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
            if card_id == "gc:operator/zonal-mean" {
                return true;
            }
            let op = card_map.get(card_id).copied();
            param_value(step, op, "statistic").and_then(|value| value.as_str().map(str::to_string)).as_deref() != Some("sum")
        });
        if bad {
            sci_levels.push("fail");
            sci_findings.push(finding("fail", if zh { "计数输出的分区统计使用了求和以外的方法（或均值统计）；这会改变总量含义。" } else { "A count output is aggregated with something other than a sum (or with zonal mean); that changes the meaning of the total." }));
        } else {
            sci_findings.push(finding("ok", if zh { "计数输出通过分区统计求和。" } else { "Count outputs are summed by zonal statistics." }));
        }
    }
    if has_pitfall_counts && has_count_output && has_map_output {
        sci_levels.push("warn");
        sci_findings.push(finding("warn", if zh {
            "任务以计数制图：分级设色图表示计数会让大分区显得突出；改用比率、密度或比例符号更合适。"
        } else {
            "The task maps counts: a choropleth of counts makes large zones stand out; rates, densities or proportional symbols fit the quantity better."
        }));
    }
    if has_nodata_principle && check_status(data, "space") != "ok" {
        sci_levels.push("warn");
        sci_findings.push(finding("warn", if zh {
            "空间覆盖不完整时，按分区分组统计可能把无数据当作零；需要显式的无数据掩膜或覆盖比例统计。"
        } else {
            "With incomplete spatial coverage, zonal aggregation can treat no-data as zero; an explicit no-data mask or coverage-share statistic is needed."
        }));
    }
    for id in ["space", "time", "quality", "source"] {
        if check_status(data, id) != "ok" {
            sci_levels.push("warn");
            let label = match id {
                "space" => if zh { "空间" } else { "space" },
                "time" => if zh { "时间" } else { "time" },
                "quality" => if zh { "质量" } else { "quality" },
                _ => if zh { "来源" } else { "source" },
            };
            sci_findings.push(finding("warn", format!("{}：{}", if zh { format!("数据条件（{label}）") } else { format!("Data condition ({label})") }, check_text(data, id))));
        }
    }
    let sci_status = worst_level(&sci_levels);
    let sci_summary = match sci_status {
        "fail" => if zh { "方法链存在会改变结果的错误步骤；当前不能通过方法审查。" } else { "The chain has a step that would change the answer; the method review fails." },
        "warn" => if zh { "方法条目有文档依据，但缺少同案先例，且数据/无数据条件限制了推断。" } else { "Documented methods support the chain, but there is no exact precedent and data/no-data conditions limit the inference." },
        _ => if zh { "方法链有文档依据，关键检查通过。" } else { "The method chain is documented and its key checks passed." },
    }.to_string();

    // ── reproducibility ────────────────────────────────────────────────
    let mut repr_findings: Vec<Value> = Vec::new();
    let mut repr_levels: Vec<&str> = Vec::new();
    let unknown_cards: Vec<String> = steps.iter().filter_map(|step| {
        step.get("cardId").and_then(Value::as_str).filter(|id| !card_map.contains_key(*id)).map(str::to_string)
    }).collect();
    if unknown_cards.is_empty() && !steps.is_empty() {
        repr_findings.push(finding("ok", if zh {
            format!("计划包含 {} 个步骤，算子卡、输入和参数均在计划中列明。", steps.len())
        } else {
            format!("The plan has {} steps, with operator cards, inputs and parameters named.", steps.len())
        }));
    } else if !unknown_cards.is_empty() {
        repr_levels.push("fail");
        repr_findings.push(finding("fail", if zh {
            format!("计划引用了目录中不存在的算子卡：{}。", unknown_cards.join("、"))
        } else {
            format!("The plan references operator cards that are not in the catalogue: {}.", unknown_cards.join(", "))
        }));
    } else {
        repr_levels.push("warn");
        repr_findings.push(finding("warn", if zh { "计划没有步骤。" } else { "The plan has no steps." }));
    }
    let unversioned = steps.iter().filter(|step| step.get("version").is_none()).count();
    if unversioned > 0 {
        repr_findings.push(finding("info", if zh {
            "计划步骤没有嵌入算子版本；执行证据会记录实际解析到的卡版本，复现时应一并保存。"
        } else {
            "Plan steps do not embed operator versions; execution evidence records the resolved card versions and should be kept with a reproduction."
        }));
    }
    let latest_items: Vec<String> = data
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.get("pins").and_then(Value::as_array).is_some_and(|pins| pins.iter().any(|pin| pin == "latest")))
                .filter_map(|item| localized(item.get("name").unwrap_or(&Value::Null), zh).or_else(|| item.get("cardId").and_then(Value::as_str).map(str::to_string)))
                .collect()
        })
        .unwrap_or_default();
    if !latest_items.is_empty() {
        repr_levels.push("warn");
        repr_findings.push(finding("warn", if zh {
            format!("以下输入按 @latest 读取：{}。未来重跑可能读到更新的年份，若要精确复现应固定年份。", latest_items.join("、"))
        } else {
            format!("These inputs are read at @latest: {}. A rerun later may pick a newer vintage; pin a year for exact reproduction.", latest_items.join(", "))
        }));
    }
    let repr_status = worst_level(&repr_levels);
    let repr_summary = match repr_status {
        "fail" => if zh { "计划引用了不存在的组件，无法复现。" } else { "The plan references missing components and cannot be reproduced." },
        "warn" => if zh { "步骤与参数明确，但部分输入按最新版本读取；复现时需要固定数据年份。" } else { "Steps and parameters are explicit, but some inputs read the latest vintage; pin dates for exact reproduction." },
        _ => if zh { "步骤、参数和数据引用明确；执行证据记录卡版本。" } else { "Steps, parameters and data references are explicit; run evidence records card versions." },
    }.to_string();

    // ── economy ────────────────────────────────────────────────────────
    let data_items = data.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let raster_inputs = data_items.iter().filter(|item| item.get("resolution").is_some_and(|value| !value.is_null())).count();
    let group_expansion = plan.get("groups").and_then(Value::as_array).map(|groups| groups.iter().filter_map(|group| group.get("values").and_then(Value::as_array).map(Vec::len)).sum::<usize>()).unwrap_or(0);
    let loops = plan.get("fallbacks").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    let mut econ_findings: Vec<Value> = vec![
        finding("ok", if zh {
            format!("计划为 {} 步、{} 个数据输入，其中 {} 个栅格输入；{}, {}。", steps.len(), data_items.len(), raster_inputs, if group_expansion > 1 { format!("分组展开 {} 项", group_expansion) } else { "无分组展开".to_string() }, if loops > 0 { format!("含 {} 个回退分支", loops) } else { "无回退分支".to_string() })
        } else {
            format!("The plan has {} steps and {} data inputs ({} raster); {}, {}.", steps.len(), data_items.len(), raster_inputs, if group_expansion > 1 { format!("{} grouped items", group_expansion) } else { "no group expansion".to_string() }, if loops > 0 { format!("{} fallback branches", loops) } else { "no fallback branches".to_string() })
        }),
    ];
    let mut econ_levels: Vec<&str> = Vec::new();
    if steps.len() > 20 {
        econ_levels.push("warn");
        econ_findings.push(finding("warn", if zh { "步骤超过 20 步；在运行前应先评估是否必要。" } else { "More than 20 steps; assess whether all are necessary before running." }));
    }
    if all_cards.iter().filter(|card| card.get("type").and_then(Value::as_str) == Some("data")).count() > 0 {
        econ_findings.push(finding("info", if zh { "数据提供方和许可证已核对；计划本身没有给出运行耗时或传输量的测量。" } else { "Providers and licences were checked; the plan itself does not measure run time or transfer volume." }));
    }
    let econ_status = worst_level(&econ_levels);
    let econ_summary = if econ_status == "warn" {
        if zh { "计算链较大，需评估是否有更省的替代。" } else { "The chain is large; assess cheaper alternatives." }.to_string()
    } else {
        if zh { "步骤数和数据读取量适中，使用已接入的公开数据。" } else { "Step count and data reads are moderate, using already-available public data." }.to_string()
    };

    // ── credibility ────────────────────────────────────────────────────
    let mut cred_findings: Vec<Value> = Vec::new();
    let mut cred_levels: Vec<&str> = Vec::new();
    if event.get("required").and_then(Value::as_bool) == Some(true) {
        let public_records = event
            .get("records")
            .and_then(Value::as_array)
            .map(|records| records.iter().filter(|record| matches!(record.get("kind").and_then(Value::as_str), Some("record") | Some("case"))).count())
            .unwrap_or(0);
        if public_records > 0 {
            cred_findings.push(finding("ok", if zh {
                format!("事件有 {} 条公开记录支持（官方通报、气象部门或新闻机构），可与事件时段和地点核对。", public_records)
            } else {
                format!("{} public record(s) support the event (official notices, meteorological services or news), which can be checked against the time and place.", public_records)
            }));
        } else {
            cred_levels.push("warn");
            cred_findings.push(finding("warn", if zh { "没有检索到公开事件记录；事件的时段和发生难以独立核对。" } else { "No public event record was found; the timing and occurrence cannot be independently checked." }));
        }
        if event["footprint"]["status"] == "derived_only" {
            cred_levels.push("warn");
            cred_findings.push(finding("warn", if zh {
                "事件范围数据是派生数据，没有独立验证；事件记录本身不等于淹没范围记录。"
            } else {
                "The event footprint is a derived product without independent validation; an event record is not itself an inundation footprint."
            }));
        } else if event["footprint"]["status"] == "not_found" {
            cred_levels.push("warn");
            cred_findings.push(finding("warn", if zh { "没有事件范围的直接数据。" } else { "No direct event footprint data was found." }));
        }
    }
    if case.is_some() {
        cred_findings.push(finding("ok", if zh { "方法有公开案例研究作为先例。" } else { "A published case study provides methodological precedent." }));
    } else {
        cred_levels.push("warn");
        cred_findings.push(finding("warn", if zh { "没有与当前事件完全对应的公开方法案例；方法证据为通用条目。" } else { "No published method case matches this event exactly; the method evidence is generic." }));
    }
    if !references.is_empty() {
        cred_findings.push(finding("ok", if zh { "方法或数据说明引用了文献/方法来源。" } else { "The method or data documentation cites literature or method sources." }));
    }
    for id in ["quality", "time", "source"] {
        if check_status(data, id) != "ok" {
            cred_levels.push("warn");
            cred_findings.push(finding("warn", format!("{}：{}", if zh { "数据可信性" } else { "Data credibility" }, check_text(data, id))));
        }
    }
    let cred_status = worst_level(&cred_levels);
    let cred_summary = match cred_status {
        "fail" => if zh { "事件证据或方法先例不足，不能达到可信结论。" } else { "Event evidence or methodological precedent is insufficient for a credible conclusion." },
        "warn" => if zh { "事件有公开记录，但范围数据为派生、缺少独立验证，方法先例和质量证据不足。" } else { "The event has public records, but the footprint is derived, independent validation and method precedent are lacking, and quality evidence is limited." },
        _ => if zh { "事件、方法和数据来源都有可核对的记录。" } else { "Event, method and data sources have checkable records." },
    }.to_string();

    let criteria = vec![
        json!({ "id": "scientific", "status": sci_status, "summary": sci_summary, "findings": sci_findings }),
        json!({ "id": "reproducibility", "status": repr_status, "summary": repr_summary, "findings": repr_findings }),
        json!({ "id": "economy", "status": econ_status, "summary": econ_summary, "findings": econ_findings }),
        json!({ "id": "credibility", "status": cred_status, "summary": cred_summary, "findings": cred_findings }),
    ];
    let method_status = worst_level(criteria.iter().filter_map(|criterion| criterion["status"].as_str()).collect::<Vec<_>>().as_slice());
    json!({
        "status": method_status,
        "criteria": criteria,
        "knowledge": matched_entries,
        "references": references,
        "case": case,
    })
}

// ── entry points ──────────────────────────────────────────────────────────

pub fn plan_method(store: &Shared, task: &Value) -> Option<Value> {
    let knowledge = KnowledgeData::load(store);
    let goal = task.pointer("/goal/value").and_then(Value::as_str).map(str::to_string);
    let concept = task
        .pointer("/outputs/value")
        .and_then(Value::as_array)
        .and_then(|outputs| outputs.first())
        .and_then(|output| output.get("semantic"))
        .and_then(Value::as_str)
        .map(str::to_string);
    knowledge.method_for(concept.as_deref(), goal.as_deref())
}

fn plan_steps(store: &Shared, plan: &Value) -> Vec<Value> {
    if plan.is_null() {
        return Vec::new();
    }
    let fallbacks: HashSet<String> = plan
        .get("fallbacks")
        .and_then(Value::as_array)
        .map(|fallbacks| fallbacks.iter().filter_map(|fallback| fallback.get("use").and_then(Value::as_str).map(str::to_string)).collect())
        .unwrap_or_default();
    let flat = expand_plan_with(plan, Some(store)).unwrap_or_else(|_| {
        plan.get("steps").and_then(Value::as_array).cloned().unwrap_or_default()
    });
    flat.into_iter()
        .filter(|step| step.get("id").and_then(Value::as_str).is_some_and(|id| !fallbacks.contains(id)))
        .collect()
}

pub fn review(store: &Shared, task: &Value, plan: &Value, user: Option<&User>) -> Value {
    let zh = task.get("lang").and_then(Value::as_str).is_some_and(|lang| lang.to_lowercase().starts_with("zh"));
    let knowledge = KnowledgeData::load(store);
    let (all_cards, resources) = {
        let state = store.lock();
        let mut cards = state.cards.clone();
        cards.extend(state.user_cards.clone());
        (cards, state.extra.get("resources").and_then(Value::as_array).cloned().unwrap_or_default())
    };
    let visible_cards: Vec<Value> = all_cards
        .iter()
        .filter(|card| can_see(store, card, user))
        .cloned()
        .collect();
    let steps = plan_steps(store, plan);
    let event = event_report(task, plan, &all_cards, &visible_cards, &knowledge, &resources, zh);
    let data = data_report(task, &steps, &visible_cards, &resources, zh);
    let method = method_report(task, plan, &steps, &visible_cards, &knowledge, &event, &data, zh);
    let mut levels: Vec<&str> = Vec::new();
    if event.get("required").and_then(Value::as_bool) == Some(true) {
        if let Some(level) = event.get("severity").and_then(Value::as_str) {
            levels.push(level);
        }
    }
    if let Some(criteria) = method.get("criteria").and_then(Value::as_array) {
        for criterion in criteria {
            if let Some(level) = criterion.get("status").and_then(Value::as_str) {
                levels.push(level);
            }
        }
    }
    if let Some(checks) = data.get("checks").and_then(Value::as_array) {
        for check in checks {
            if let Some(level) = check.get("status").and_then(Value::as_str) {
                levels.push(level);
            }
        }
    }
    let fail_count = levels.iter().filter(|level| **level == "fail").count();
    let warn_count = levels.iter().filter(|level| **level == "warn").count();
    let counts = json!({
        "fail": fail_count,
        "warn": warn_count,
        "ok": levels.len().saturating_sub(fail_count + warn_count),
        "total": levels.len(),
    });
    let verdict = if fail_count > 0 { "not_ready" } else if warn_count > 0 { "conditional" } else { "ready" };

    let mut key_issues: Vec<Value> = Vec::new();
    if event.get("required").and_then(Value::as_bool) == Some(true) && event.get("severity").and_then(Value::as_str) != Some("ok") {
        let footprint = event.get("footprint").and_then(|footprint| footprint.get("message")).and_then(Value::as_str).unwrap_or("");
        if !footprint.is_empty() {
            key_issues.push(json!({ "section": "event", "id": "footprint", "level": event.get("severity").cloned().unwrap_or(json!("warn")), "text": footprint }));
        }
    }
    if let Some(criteria) = method.get("criteria").and_then(Value::as_array) {
        for criterion in criteria {
            let id = criterion.get("id").and_then(Value::as_str).unwrap_or("");
            if let Some(findings) = criterion.get("findings").and_then(Value::as_array) {
                for finding in findings {
                    let level = finding.get("level").and_then(Value::as_str).unwrap_or("info");
                    if level != "warn" && level != "fail" {
                        continue;
                    }
                    key_issues.push(json!({
                        "section": "method",
                        "id": id,
                        "level": level,
                        "text": finding.get("text").cloned().unwrap_or(Value::Null),
                    }));
                }
            }
        }
    }
    if let Some(checks) = data.get("checks").and_then(Value::as_array) {
        for check in checks {
            let status = check.get("status").and_then(Value::as_str).unwrap_or("ok");
            if status != "warn" && status != "fail" {
                continue;
            }
            key_issues.push(json!({
                "section": "data",
                "id": check.get("id").cloned().unwrap_or(Value::Null),
                "level": status,
                "text": check.get("text").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    key_issues.sort_by_key(|issue| std::cmp::Reverse(level_rank(issue.get("level").and_then(Value::as_str).unwrap_or("info"))));

    let summary = if zh {
        match verdict {
            "not_ready" => format!("验收预审：未通过（{} 项未满足，{} 项需注意）。", fail_count, warn_count),
            "conditional" => format!("验收预审：有条件（{} 项需注意）。", warn_count),
            _ => "验收预审：通过。".to_string(),
        }
    } else {
        match verdict {
            "not_ready" => format!("Acceptance review: not ready ({} failed, {} to note).", fail_count, warn_count),
            "conditional" => format!("Acceptance review: conditional ({} to note).", warn_count),
            _ => "Acceptance review: passed.".to_string(),
        }
    };

    json!({
        "by": "rules",
        "verdict": verdict,
        "counts": counts,
        "summary": summary,
        "keyIssues": key_issues,
        "event": event,
        "method": method,
        "data": data,
    })
}

/// The same acceptance review, plus the GeoKG node's rule check attached as
/// `geokgCheck`. The check is advisory and sits outside the verdict, counts and
/// key issues: a warning from an unreviewed GeoKG rule never becomes a failed
/// acceptance criterion. When no GeoKG node is explicitly configured the
/// response is exactly `review` — the field is omitted, not an empty stub.
///
/// This is async because `kg.check` is a blocking HTTP call: it runs on the
/// blocking pool with the short timeout in `geokg_skills`.
pub async fn review_with_geokg(
    store: &Shared,
    task: &Value,
    plan: &Value,
    user: Option<&User>,
) -> Value {
    let mut readiness = review(store, task, plan, user);
    if !crate::geokg_skills::explicitly_configured() {
        return readiness;
    }
    let lang = task.get("lang").and_then(Value::as_str).unwrap_or("en").to_string();
    let task = task.clone();
    let plan = plan.clone();
    let check_lang = lang.clone();
    let check = tokio::task::spawn_blocking(move || {
        crate::geokg_skills::check_plan(&task, &plan, &check_lang)
    })
    .await
    .unwrap_or_else(|_| crate::geokg_skills::check_unavailable(&lang));
    readiness["geokgCheck"] = check;
    readiness
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::{parse_task_rules, plan_task, MapContext};
    use gh_store::State;
    use std::path::PathBuf;
    use std::sync::Arc;

    fn store() -> Shared {
        Arc::new(crate::store::SharedState::new(
            State::fresh(),
            PathBuf::from("/tmp/nonexistent-review-test-store.json"),
        ))
    }

    fn wuhan_flood_task(store: &Shared) -> Value {
        let mut task = parse_task_rules(
            store,
            "2026 年 7 月武汉洪水中，各区县有多少人口暴露？",
            &MapContext::default(),
            Some("zh"),
        );
        task["area"] = json!({
            "value": {
                "name": "武汉", "place": "osm:R3076268",
                "iso3": "CHN", "bbox": [113.6967, 29.9731, 115.0769, 31.3622]
            },
            "status": "assumption", "source": "gazetteer", "blocking": false
        });
        task["outputs"]["value"][0]["groupBy"] = json!("admin.boundary.l3");
        {
            let mut state = store.lock();
            state.cards.push(json!({
                "id": "gc:data/ggpg.worldpop-1km-2020", "type": "data",
                "source": "third_party", "status": "public",
                "discoverable": {
                    "coverage": { "bbox": [-180, -90, 180, 90] },
                    "provider": { "id": "worldpop", "name": "WorldPop", "node": "ggpg" },
                    "license": "CC-BY-4.0",
                    "name": { "en": "WorldPop 1 km 2020", "zh-CN": "WorldPop 1 千米 2020" }
                },
                "invocable": {
                    "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/worldpop" },
                    "outputs": [{
                        "name": "population", "kind": "raster",
                        "semantic": "population.count", "valueKind": "count",
                        "resolution": { "value": 1, "unit": "km" }
                    }]
                }
            }));
            state.cards.push(json!({
                "id": "gc:data/ggpg.gb-adm3", "type": "data",
                "source": "public", "status": "public",
                "discoverable": {
                    "coverage": { "bbox": [-180, -90, 180, 90] },
                    "provider": { "id": "geoboundaries", "name": "geoBoundaries", "node": "ggpg" },
                    "license": "CC-BY-4.0",
                    "name": { "en": "Third-level admin units", "zh-CN": "三级行政区" }
                },
                "invocable": {
                    "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/adm3" },
                    "outputs": [{ "name": "zones", "kind": "vector", "semantic": "admin.boundary.l3" }]
                }
            }));
        }
        task
    }

    #[test]
    fn a_flood_event_plan_is_reviewed_before_it_can_be_accepted() {
        let store = store();
        let task = wuhan_flood_task(&store);
        let view = plan_task(&store, &task, None);
        assert_eq!(view["status"], "planned", "{view}");
        let review = review(&store, &task, &view["plan"], None);
        assert_eq!(review["verdict"], "not_ready", "{review}");
        assert_eq!(review["event"]["status"], "found");
        let records = review["event"]["records"].as_array().expect("event records");
        let official = records.iter().filter(|record| record["kind"] == "record").count();
        assert!(official >= 5, "the curated official records should match: {official}");
        assert!(records.iter().any(|record| record["id"] == "gc:data/s1-flood-mask"));
        assert_eq!(review["event"]["footprint"]["status"], "derived_only");
        let checks = review["data"]["checks"].as_array().expect("data checks");
        let space = checks.iter().find(|check| check["id"] == "space").expect("space check");
        assert_eq!(space["status"], "fail");
        let time = checks.iter().find(|check| check["id"] == "time").expect("time check");
        assert_eq!(time["status"], "warn");
        assert!(time["text"].as_str().unwrap().contains("2020"));
        assert_eq!(review["method"]["criteria"].as_array().unwrap().len(), 4);
        assert!(review["method"]["criteria"].as_array().unwrap().iter().any(|criterion| criterion["id"] == "scientific" && criterion["status"] == "warn"));
        let references = review["method"]["references"].as_array().unwrap();
        assert!(references.iter().any(|paper| paper["doi"] == "10.1038/s41467-022-30727-4"));
        let remediations = review["data"]["remediations"].as_array().expect("remediations");
        let hazard = remediations.iter().find(|remediation| remediation["semantic"] == "hazard.extent").expect("hazard remediation");
        assert!(hazard["directory"].as_array().unwrap().iter().any(|source| source["id"] == "cems"));
        assert!(remediations.iter().any(|remediation| remediation["semantic"] == "population.count"));
        assert!(review["keyIssues"].as_array().unwrap().iter().any(|issue| issue["level"] == "fail"));
    }

    #[test]
    fn event_records_do_not_leak_to_another_place() {
        let store = store();
        let mut task = parse_task_rules(
            &store,
            "2026 年 7 月南宁洪水中，各区县有多少人口暴露？",
            &MapContext::default(),
            Some("zh"),
        );
        task["area"] = json!({
            "value": { "name": "南宁", "iso3": "CHN", "bbox": [107.8, 22.5, 108.7, 23.3] },
            "status": "assumption", "source": "default", "blocking": false
        });
        let review = review(&store, &task, &Value::Null, None);
        assert_eq!(review["event"]["required"], true);
        assert_eq!(review["event"]["status"], "not_found");
        assert!(review["event"]["records"].as_array().unwrap().is_empty());
        assert_eq!(review["event"]["severity"], "fail");
    }

    #[test]
    fn a_population_question_does_not_invent_an_event_record_requirement() {
        let store = store();
        let mut task = parse_task_rules(
            &store,
            "2026 年 7 月武汉各区县人口密度",
            &MapContext::default(),
            Some("zh"),
        );
        task["area"] = json!({
            "value": {
                "name": "武汉", "place": "osm:R3076268",
                "iso3": "CHN", "bbox": [113.6967, 29.9731, 115.0769, 31.3622]
            },
            "status": "assumption", "source": "gazetteer", "blocking": false
        });
        let review = review(&store, &task, &Value::Null, None);
        assert_eq!(review["event"]["required"], false, "{review}");
        assert_eq!(review["event"]["status"], "not_applicable");
    }
}
