//! Rule-based task parsing: `parseTaskRules()` from `server/planner/taskparse.ts`.
//!
//! This is the path the TypeScript server takes when no language model is
//! configured (or the model failed), so it is the one that must work on its own.
//!
//! What is faithful here: goal matching (every template pattern, first match wins;
//! then the open goals derived from the catalogue), area resolution from the map,
//! a named region or the study area, time resolution (year, month, "since", season
//! defaults, latest), and the output/acceptance sets the goal template declares.
//!
//! What is not (and says so in the returned task's notes): place names are not
//! resolved — there is no gazetteer in this port yet — so "population of Nairobi"
//! comes back with a blocking area question instead of Nairobi's bbox. Composite
//! questions, follow-ups and the case-study goal are not ported either.

use std::sync::OnceLock;

use fancy_regex::Regex;
use serde_json::{json, Map, Value};

use crate::knowledge;
use crate::store::Shared;

/// What a goal needs, whether it came from a dumped template or was derived
/// from the catalogue (`goalById` in TypeScript builds the same shape at runtime).
#[derive(Clone)]
struct GoalSpec {
    id: String,
    indicator: bool,
    time_blocking: bool,
    needs_period: bool,
    country_level: bool,
    imagery: bool,
    outputs: Vec<Value>,
    acceptance: Vec<Value>,
}

/// A goal template, as dumped from `GOALS` in `taskparse.ts`.
struct Template {
    id: String,
    indicator: bool,
    time_blocking: bool,
    needs_period: bool,
    country_level: bool,
    imagery: bool,
    outputs: Vec<Value>,
    acceptance: Vec<Value>,
    matchers: Vec<Regex>,
}

fn templates() -> &'static Vec<Template> {
    static TEMPLATES: OnceLock<Vec<Template>> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        gh_store::seed::seed()
            .goals
            .iter()
            .filter_map(|goal| {
                let matchers = goal
                    .get("match")
                    .and_then(Value::as_array)?
                    .iter()
                    .filter_map(|m| {
                        let source = m.get("source").and_then(Value::as_str)?;
                        let flags = m.get("flags").and_then(Value::as_str).unwrap_or("");
                        let pattern = if flags.contains('i') {
                            format!("(?i){source}")
                        } else {
                            source.to_string()
                        };
                        Regex::new(&pattern).ok()
                    })
                    .collect();
                Some(Template {
                    id: goal.get("id").and_then(Value::as_str)?.to_string(),
                    indicator: goal.get("indicator").and_then(Value::as_bool).unwrap_or(false),
                    time_blocking: goal
                        .get("timeBlocking")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    needs_period: goal
                        .get("needsPeriod")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    country_level: goal
                        .get("countryLevel")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    imagery: goal.get("imagery").and_then(Value::as_bool).unwrap_or(false),
                    outputs: goal
                        .get("outputs")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    acceptance: goal
                        .get("acceptance")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    matchers,
                })
            })
            .collect()
    })
}

/// Match strength: a CJK character carries about as much meaning as 2.5 Latin letters.
fn weight(text: &str) -> f64 {
    text.chars()
        .map(|c| if c as u32 > 0x2e80 { 2.5 } else { 1.0 })
        .sum()
}

fn is_ascii(text: &str) -> bool {
    text.is_ascii()
}

/// `hit()`: whole words for Latin terms, substrings for CJK.
fn hits(lower: &str, term: &str) -> bool {
    if !is_ascii(term) {
        return lower.contains(term);
    }
    let escaped = term.replace(['.', '*', '+', '?', '[', ']', '{', '}', '(', ')', '^', '$', '|', '\\'], "\\$0");
    Regex::new(&format!(r"(?i)\b{escaped}"))
        .map(|re| re.is_match(lower).unwrap_or(false))
        .unwrap_or(false)
}

/// `matchGoal()`: the first template whose patterns all match, else the open goals.
enum GoalMatch {
    Template(GoalSpec),
    /// An open goal: the shape decides the outputs and checks, as `goalById` does.
    Open { id: String, shape: String },
    None,
}

impl GoalMatch {
    fn spec(&self) -> Option<GoalSpec> {
        match self {
            GoalMatch::Template(spec) => Some(spec.clone()),
            GoalMatch::Open { id, shape } => Some(open_goal_spec(id, shape)),
            GoalMatch::None => None,
        }
    }
}

/// `goalById()` for an open goal: a table of the quantity, the map, and the
/// uncertainty report, with the check the shape implies.
///
/// One difference from TypeScript: a value-plausibility check is added when the
/// concept has known physical bounds, and that table is not ported yet, so these
/// tasks carry one acceptance criterion fewer when it would have applied.
fn open_goal_spec(id: &str, shape: &str) -> GoalSpec {
    let semantic = id.strip_prefix("kg:").unwrap_or(id);
    let (check_id, text, check) = match shape {
        "country" => (
            "source",
            t(
                "Official statistics per country, latest year unless one was asked for",
                "各国官方统计，未指定年份时为最新年份",
            ),
            "read:data",
        ),
        "points" => (
            "assigned",
            t("Every feature falls inside a unit", "每个要素都落在某个单元内"),
            "checks:points.assigned",
        ),
        _ => (
            "cover",
            t("Every unit has data", "每个单元都有数据"),
            "checks:coverage.complete",
        ),
    };
    GoalSpec {
        id: id.to_string(),
        indicator: true,
        time_blocking: false,
        needs_period: false,
        country_level: shape == "country",
        imagery: false,
        outputs: vec![
            json!({ "semantic": semantic, "form": "table", "groupBy": "admin.boundary" }),
            json!({ "semantic": "cartography.map", "form": "map" }),
            json!({ "semantic": "report.uncertainty", "form": "report" }),
        ],
        acceptance: vec![
            json!({ "id": check_id, "text": text, "check": check }),
            json!({ "id": "map", "text": t("Map of the result by unit", "按单元的结果地图"), "check": "output:cartography.map" }),
            json!({ "id": "note", "text": t("Data sources and their limits stated", "说明数据来源及其局限"), "check": "output:report.uncertainty" }),
        ],
    }
}

fn match_goal(store: &Shared, utterance: &str) -> GoalMatch {
    for template in templates() {
        if template.matchers.iter().all(|re| re.is_match(utterance).unwrap_or(false)) {
            return GoalMatch::Template(GoalSpec {
                id: template.id.clone(),
                indicator: template.indicator,
                time_blocking: template.time_blocking,
                needs_period: template.needs_period,
                country_level: template.country_level,
                imagery: template.imagery,
                outputs: template.outputs.clone(),
                acceptance: template.acceptance.clone(),
            });
        }
    }
    let lower = utterance.to_lowercase();
    let mut best: Option<(String, String, f64)> = None;
    for goal in knowledge::open_goals(store) {
        let score = goal
            .get("terms")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|term| hits(&lower, term))
            .map(weight)
            .fold(0.0_f64, f64::max);
        if score >= 4.0 && best.as_ref().map(|(_, _, s)| score > *s).unwrap_or(true) {
            best = Some((
                goal["id"].as_str().unwrap_or_default().to_string(),
                goal["shape"].as_str().unwrap_or("zones").to_string(),
                score,
            ));
        }
    }
    match best {
        Some((id, shape, _)) => GoalMatch::Open { id, shape },
        None => GoalMatch::None,
    }
}

/// `MapContext` from the request body: a drawn box beats anything read from text.
#[derive(Default)]
pub struct MapContext {
    pub bbox: Option<[f64; 4]>,
    pub selection: Option<String>,
    pub iso3: Option<String>,
}

impl MapContext {
    pub fn from_json(value: Option<&Value>) -> Self {
        let Some(map) = value else {
            return Self::default();
        };
        let bbox = map.get("bbox").and_then(Value::as_array).and_then(|b| {
            let nums: Vec<f64> = b.iter().filter_map(Value::as_f64).collect();
            (nums.len() == 4).then(|| [nums[0], nums[1], nums[2], nums[3]])
        });
        Self {
            bbox,
            selection: map.get("selection").and_then(Value::as_str).map(str::to_string),
            iso3: map.get("iso3").and_then(Value::as_str).map(str::to_string),
        }
    }
}

fn t(en: &str, zh: &str) -> Value {
    json!({ "en": en, "zh-CN": zh })
}

fn field(value: Value) -> Value {
    json!({ "value": value, "status": "explicit", "source": "user", "blocking": false })
}

fn assumption(value: Value, note: Option<Value>) -> Value {
    let mut out = json!({ "value": value, "status": "assumption", "source": "default", "blocking": false });
    if let Some(note) = note {
        out["note"] = note;
    }
    out
}

fn missing(note: Value) -> Value {
    json!({ "value": null, "status": "missing", "blocking": true, "note": note })
}

/// `REGIONS`: the approximate boxes a country-level question is read as.
const REGIONS: [(&str, &str, &str, [f64; 4]); 16] = [
    ("south[- ]?east asia|asean|东南亚", "Southeast Asia", "东南亚", [92.0, -11.0, 141.0, 29.0]),
    ("south asia|南亚", "South Asia", "南亚", [60.0, 5.0, 98.0, 38.0]),
    ("east asia|东亚", "East Asia", "东亚", [73.0, 18.0, 146.0, 54.0]),
    ("central asia|中亚", "Central Asia", "中亚", [46.0, 35.0, 88.0, 56.0]),
    ("middle east|west asia|中东|西亚", "Middle East", "中东", [25.0, 12.0, 63.0, 42.0]),
    ("sub-?saharan|撒哈拉以南", "Sub-Saharan Africa", "撒哈拉以南非洲", [-18.0, -35.0, 52.0, 18.0]),
    ("\\basia\\b|亚洲", "Asia", "亚洲", [25.0, -11.0, 150.0, 56.0]),
    ("\\bafrica|非洲", "Africa", "非洲", [-18.0, -35.0, 52.0, 38.0]),
    ("\\beurope|欧洲", "Europe", "欧洲", [-25.0, 34.0, 45.0, 71.0]),
    ("latin america|south america|南美|拉美", "South America", "南美洲", [-82.0, -56.0, -34.0, 13.0]),
    ("central america|caribbean|中美洲|加勒比", "Central America & Caribbean", "中美洲与加勒比", [-93.0, 7.0, -59.0, 24.0]),
    ("north america|北美", "North America", "北美洲", [-170.0, 14.0, -52.0, 72.0]),
    ("oceania|pacific islands|大洋洲", "Oceania", "大洋洲", [110.0, -48.0, 180.0, 0.0]),
    ("\\bamericas\\b|美洲", "Americas", "美洲", [-170.0, -56.0, -34.0, 72.0]),
    (
        "\\b(world|global|worldwide|all countries|every country)\\b|全球|世界|各国|所有国家",
        "World",
        "全球",
        [-180.0, -60.0, 180.0, 84.0],
    ),
    ("\\bchina\\b|中国", "China", "中国", [73.0, 18.0, 135.0, 54.0]),
];

fn region_of(utterance: &str) -> Option<(&'static str, &'static str, [f64; 4])> {
    REGIONS.iter().find_map(|(pattern, en, zh, bbox)| {
        Regex::new(pattern)
            .ok()
            .filter(|re| re.is_match(utterance).unwrap_or(false))
            .map(|_| (*en, *zh, *bbox))
    })
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

fn study_area(store: &Shared) -> (String, String, [f64; 4]) {
    let state = store.state.lock().expect("store lock");
    let area = state.extra.get("studyArea").cloned().unwrap_or(Value::Null);
    drop(state);
    let en = area
        .get("name")
        .and_then(|n| n.get("en"))
        .and_then(Value::as_str)
        .unwrap_or("Study area")
        .to_string();
    let zh = area
        .get("name")
        .and_then(|n| n.get("zh-CN"))
        .and_then(Value::as_str)
        .unwrap_or("研究区")
        .to_string();
    let bbox = area
        .get("bbox")
        .and_then(Value::as_array)
        .map(|b| {
            let nums: Vec<f64> = b.iter().filter_map(Value::as_f64).collect();
            [nums[0], nums[1], nums[2], nums[3]]
        })
        .unwrap_or([114.2, 30.5, 114.4, 30.66]);
    (en, zh, bbox)
}

fn map_area(map: &MapContext) -> Option<Value> {
    map.bbox.map(|bbox| {
        json!({
            "value": {
                "name": map.selection.clone().unwrap_or_else(|| "Selection".to_string()),
                "bbox": bbox,
                "iso3": map.iso3,
            },
            "status": "explicit",
            "source": "map",
            "blocking": false,
        })
    })
}

/// The years, months and "since" a question states.
fn year_of(utterance: &str) -> Option<u32> {
    let re = Regex::new(r"\b(19[89]\d|20\d{2})\b|(19[89]\d|20\d{2})\s*年").ok()?;
    let caps = re.captures(utterance).ok()??;
    caps.iter()
        .skip(1)
        .flatten()
        .next()
        .and_then(|m| m.as_str().parse().ok())
}

fn month_of(utterance: &str) -> Option<u32> {
    let re = Regex::new(r"(?i)\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|(\d{1,2})\s*月").ok()?;
    let caps = re.captures(utterance).ok()??;
    if let Some(name) = caps.get(1) {
        let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        let needle = &name.as_str().to_lowercase()[..3];
        return months.iter().position(|m| *m == needle).map(|i| i as u32 + 1);
    }
    caps.get(2)?.as_str().parse().ok().filter(|m| (1..=12).contains(m))
}

fn since_year(utterance: &str) -> Option<u32> {
    let re = Regex::new(
        r"\b(?:since|from|after)\s+(19[89]\d|20\d{2})\b|(?:自|从)\s*(19[89]\d|20\d{2})\s*年?|(19[89]\d|20\d{2})\s*年?\s*(?:以来|至今|起)",
    )
    .ok()?;
    let caps = re.captures(utterance).ok()??;
    caps.iter()
        .skip(1)
        .flatten()
        .next()
        .and_then(|m| m.as_str().parse().ok())
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) => 29,
        2 => 28,
        _ => 30,
    }
}

fn today() -> String {
    chrono::Utc::now().format("%Y-%m-%d").to_string()
}

/// `parseTaskRules()`: the rules-only reading of a question.
pub fn parse_task_rules(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang_hint: Option<&str>,
) -> Value {
    let lang = lang_hint
        .map(str::to_string)
        .unwrap_or_else(|| if has_cjk(utterance) { "zh-CN".into() } else { "en".into() });
    let zh = lang.starts_with("zh");

    let goal = match_goal(store, utterance);
    let id = gh_core::new_id("task");
    let spec = goal.spec();
    let goal_value = spec
        .as_ref()
        .map(|s| Value::String(s.id.clone()))
        .unwrap_or(Value::Null);
    let open_id = match &goal {
        GoalMatch::Open { id, .. } => Some(id.clone()),
        _ => None,
    };
    let template = spec.as_ref();

    let (sa_en, sa_zh, sa_bbox) = study_area(store);

    // Area: a drawn box beats text; then a region; a country-level goal with no
    // region compares all countries; otherwise the study area is assumed and said so.
    let area = if let Some(area) = map_area(map) {
        area
    } else if let Some((en, zh_name, bbox)) = region_of(utterance) {
        json!({
            "value": { "name": if zh { zh_name } else { en }, "bbox": bbox },
            "status": "explicit",
            "source": "user",
            "blocking": false,
            "note": t(
                &format!("{en}: the approximate box {bbox:?}."),
                &format!("{zh_name}：近似范围 {bbox:?}。"),
            ),
        })
    } else if !template.map(|tpl| tpl.indicator).unwrap_or(false)
        && (utterance.to_lowercase().contains("wuhan")
            || utterance.contains("武汉")
            || utterance.to_lowercase().contains("study area")
            || utterance.contains("研究区"))
    {
        json!({
            "value": { "name": sa_en, "bbox": sa_bbox },
            "status": "explicit",
            "source": "user",
            "blocking": false,
        })
    } else if template.map(|tpl| tpl.indicator && !tpl.country_level).unwrap_or(false) {
        // An indicator task is about a place it names or a box the user drew.
        // Named places need the gazetteer, which this port does not have yet, so
        // say what will actually work instead of silently analysing the study area.
        json!({
            "value": null,
            "status": "missing",
            "blocking": true,
            "note": t(
                "Which place? Draw an area on the map (place names are not resolved in this build yet).",
                "哪个地方？请在地图上绘制区域（当前版本还不能解析地名）。",
            ),
        })
    } else if template.map(|tpl| tpl.country_level).unwrap_or(false) {
        json!({
            "value": { "name": if zh { "全球" } else { "World" }, "bbox": [-180.0, -60.0, 180.0, 84.0] },
            "status": "assumption",
            "source": "default",
            "blocking": false,
            "note": t(
                "No region named: comparing all countries. Name a region (e.g. Africa, Southeast Asia) or draw an area to narrow it.",
                "未指定地区：比较全球所有国家。可写出地区（如非洲、东南亚）或在地图上绘制范围来缩小。",
            ),
        })
    } else {
        json!({
            "value": { "name": sa_en, "bbox": sa_bbox },
            "status": "assumption",
            "source": "default",
            "blocking": false,
            "note": t(
                &format!("No area given; using the study area ({sa_en}), the only area with fetched data. Draw or select an area inside it to narrow the analysis."),
                &format!("未指定区域，暂用研究区（{sa_zh}），这是目前已获取数据的唯一区域。可在其中绘制或选择区域以缩小范围。"),
            ),
        })
    };

    // Time: "since 2020" first, then a stated year (with an optional month), then
    // the goal's own default (imagey season / last full year), else latest data.
    let time = if let Some(year) = since_year(utterance) {
        field(json!({ "start": format!("{year}-01-01"), "end": today() }))
    } else if let Some(year) = year_of(utterance) {
        match month_of(utterance) {
            Some(month) => field(json!({
                "start": format!("{year}-{month:02}-01"),
                "end": format!("{year}-{month:02}-{:02}", days_in_month(year, month)),
            })),
            None => field(json!({ "start": format!("{year}-01-01"), "end": format!("{year}-12-31") })),
        }
    } else if template.map(|tpl| tpl.imagery).unwrap_or(false) {
        // The last full northern-hemisphere summer, like the TypeScript default.
        let year = chrono::Utc::now().format("%Y").to_string().parse::<i64>().unwrap_or(2026) - 1;
        assumption(
            json!({ "start": format!("{year}-06-01"), "end": format!("{year}-08-31") }),
            Some(t(
                &format!("No period given: using the last full summer ({year}-06-01 … {year}-08-31), when vegetation is out; the latest images would be winter for half the year. Name a month, season or year for another period."),
                &format!("未指定时段：使用最近一个完整夏季（{year}-06-01 … {year}-08-31），此时植被最茂盛；直接取最新影像在半年时间里会是冬季。可指定月份、季节或年份。"),
            )),
        )
    } else if template.map(|tpl| tpl.needs_period).unwrap_or(false) {
        let year = chrono::Utc::now().format("%Y").to_string().parse::<i64>().unwrap_or(2026) - 1;
        assumption(
            json!({ "start": format!("{year}-01-01"), "end": format!("{year}-12-31") }),
            Some(t(
                &format!("No period given: using the last full year ({year})."),
                &format!("未指定时段：使用最近一个完整年份（{year}）。"),
            )),
        )
    } else if template.map(|tpl| tpl.time_blocking).unwrap_or(false) {
        missing(t(
            "Which flood event (date or week)? The flood extent must match it.",
            "是哪一次洪水（日期或周）？洪水范围必须与之对应。",
        ))
    } else {
        assumption(
            Value::Null,
            Some(t("Latest available data", "使用最新可用数据")),
        )
    };

    let outputs = match &template {
        Some(tpl) if tpl.indicator => {
            // Grouped by the zone level the question asks for; country-level goals
            // stay per country, everything else defaults to districts.
            let level = if tpl.country_level {
                "admin.boundary.l0"
            } else {
                "admin.boundary.l3"
            };
            let list: Vec<Value> = tpl
                .outputs
                .iter()
                .map(|o| {
                    if o.get("groupBy").is_some() {
                        let mut out = o.clone();
                        out["groupBy"] = json!(level);
                        out
                    } else {
                        o.clone()
                    }
                })
                .collect();
            json!({
                "value": list,
                "status": "assumption",
                "source": "planner",
                "blocking": false,
                "note": t(
                    "Grouped by the zone level within the place you named; ask \"by district\", \"by province\" … for another level.",
                    "在所提地点内按区县分组；可说\"按区县\"\"按省\"等更换层级。",
                ),
            })
        }
        Some(tpl) => json!({
            "value": tpl.outputs,
            "status": "assumption",
            "source": "planner",
            "blocking": false,
            "note": t(
                "Derived from the goal; edit if you need a different product.",
                "由目标推断；如需其他产品请修改。",
            ),
        }),
        _ => missing(t(
            "What should the result be? e.g. exposed population, coverage, change over time.",
            "希望得到什么结果？例如暴露人口、覆盖率、随时间变化。",
        )),
    };

    let acceptance = template.map(|tpl| Value::Array(tpl.acceptance.clone())).unwrap_or(json!([]));

    let mut task = Map::new();
    task.insert("id".into(), json!(id));
    task.insert("lang".into(), json!(lang));
    task.insert("utterance".into(), json!(utterance));
    let goal_is_set = !goal_value.is_null();
    task.insert(
        "goal".into(),
        if !goal_is_set {
            missing(t(
                "What should the result be? e.g. exposed population, coverage, change over time.",
                "希望得到什么结果？例如暴露人口、覆盖率、随时间变化。",
            ))
        } else {
            field(goal_value.clone())
        },
    );
    task.insert("area".into(), area);
    task.insert("time".into(), time);
    task.insert("outputs".into(), outputs);
    task.insert(
        "data".into(),
        json!({
            "value": {},
            "status": "assumption",
            "source": "planner",
            "blocking": false,
            "note": t("The planner chooses data; pin a card to override.", "由规划器选择数据；可固定某个 GeoCard。"),
        }),
    );
    // The transit-coverage goal defaults to a ten-minute walk, as the rules do.
    let minutes = Regex::new(r"(\d{1,2})\s*(?:-|\s)?(?:min|minute|分钟)")
        .ok()
        .and_then(|re| re.captures(utterance).ok().flatten())
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok());
    let params = match (&goal_value, minutes) {
        (Value::String(id), Some(m)) if id == "accessibility.transit_coverage" => field(json!({ "minutes": m })),
        (Value::String(id), None) if id == "accessibility.transit_coverage" => assumption(
            json!({ "minutes": 10 }),
            Some(t("Assumed a 10-minute walk at 4.8 km/h.", "假设步行 10 分钟、速度 4.8 km/h。")),
        ),
        _ => field(json!({})),
    };
    task.insert("params".into(), params);
    task.insert("acceptance".into(), acceptance);
    task.insert("createdAt".into(), json!(gh_core::now_iso()));
    task.insert(
        "interpretation".into(),
        json!({
            "by": "rules",
            "assumptions": [],
            "checks": [if open_id.is_some() { "goal:catalogue" } else { "goal:template" }],
        }),
    );
    let mut task = Value::Object(task);
    if open_id.is_some() {
        task["openGoal"] = json!(true);
    }
    task
}


// ── planning ────────────────────────────────────────────────────────────
//
// `planTask()` from `server/planner/loop.ts`, contract planner only: there is no
// model here, so this is the deterministic path that binds cards by the semantics
// their ports declare. A plan that cannot be completed is still returned, with the
// issues that stopped it — the same shape the TypeScript server sends, so the
// workbench can draw the plan and say what is missing.

fn cards_of(store: &Shared) -> Vec<Value> {
    let state = store.state.lock().expect("store lock");
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .cloned()
        .collect()
}

fn semantic_of(port: &Value) -> Option<&str> {
    port.get("semantic").and_then(Value::as_str)
}

fn outputs_of(card: &Value) -> Vec<&Value> {
    card.get("invocable")
        .and_then(|i| i.get("outputs"))
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

fn inputs_of(card: &Value) -> Vec<&Value> {
    card.get("invocable")
        .and_then(|i| i.get("inputs"))
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

fn produces(card: &Value, semantic: &str) -> bool {
    outputs_of(card)
        .iter()
        .any(|port| semantic_of(port) == Some(semantic))
}

/// Prefer local, then reviewed public, then third-party data.
fn rank(card: &Value) -> u8 {
    match (
        card.get("source").and_then(Value::as_str),
        card.get("status").and_then(Value::as_str),
    ) {
        (Some("local"), _) => 0,
        (Some("public"), Some("public")) => 1,
        (Some("public"), _) => 2,
        _ => 3,
    }
}

fn pick_producer<'a>(cards: &'a [Value], semantic: &str, kind: Option<&str>) -> Option<&'a Value> {
    cards
        .iter()
        .filter(|card| produces(card, semantic))
        .filter(|card| {
            kind.map(|k| {
                outputs_of(card)
                    .iter()
                    .any(|port| port.get("kind").and_then(Value::as_str) == Some(k))
            })
            .unwrap_or(true)
        })
        .min_by_key(|card| rank(card))
}

fn default_params(card: &Value) -> Map<String, Value> {
    let mut params = Map::new();
    for param in card
        .get("invocable")
        .and_then(|i| i.get("params"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let (Some(name), Some(default)) =
            (param.get("name").and_then(Value::as_str), param.get("default"))
        {
            params.insert(name.to_string(), default.clone());
        }
    }
    params
}

fn task_gaps(task: &Value) -> Vec<String> {
    let zh = task.get("lang").and_then(Value::as_str) == Some("zh-CN");
    let mut gaps = Vec::new();
    for field in ["goal", "area", "time", "outputs"] {
        let Some(value) = task.get(field) else { continue };
        let blocking = value.get("blocking").and_then(Value::as_bool).unwrap_or(false);
        let status = value.get("status").and_then(Value::as_str).unwrap_or("");
        if blocking && status != "explicit" {
            let note = value
                .get("note")
                .and_then(|n| n.get(if zh { "zh-CN" } else { "en" }))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            gaps.push(if note.is_empty() {
                format!("Please specify: {field}")
            } else {
                note
            });
        }
    }
    gaps
}

/// `POST /api/plan`: turn a TaskSpec into steps over the catalogue.
pub fn plan_task(store: &Shared, task: &Value) -> Value {
    let planner = "template";
    let gaps = task_gaps(task);
    if !gaps.is_empty() {
        return json!({
            "status": "needs_input",
            "planner": planner,
            "plan": null,
            "report": null,
            "attempts": [],
            "questions": gaps,
        });
    }

    let cards = cards_of(store);
    let requirements: Vec<Value> = task
        .get("outputs")
        .and_then(|o| o.get("value"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if requirements.is_empty() {
        return json!({
            "status": "needs_input",
            "planner": planner,
            "plan": null,
            "report": null,
            "attempts": [],
            "questions": ["What should the result be?"],
        });
    }

    let mut steps: Vec<Value> = Vec::new();
    let mut issues: Vec<Value> = Vec::new();
    let mut previous: Option<(String, String)> = None;

    for (index, requirement) in requirements.iter().enumerate() {
        let semantic = requirement.get("semantic").and_then(Value::as_str).unwrap_or("");
        let step_id = format!("s{}", index + 1);
        let Some(card) = pick_producer(&cards, semantic, None) else {
            issues.push(json!({
                "code": "UNKNOWN_CARD",
                "severity": "error",
                "message": format!("No card in the catalogue produces {semantic}."),
            }));
            continue;
        };
        let card_id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let mut inputs = Map::new();

        if let Some((prev_step, port)) = &previous {
            if let Some(port_needed) = inputs_of(card).first() {
                let name = port_needed.get("name").and_then(Value::as_str).unwrap_or("input");
                inputs.insert(name.to_string(), json!(format!("step:{prev_step}.{port}")));
            }
        } else {
            for port in inputs_of(card) {
                let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
                let needed = semantic_of(port).unwrap_or("");
                // A wildcard input (the zones a value is grouped into) is bound by
                // the area, not by a card; leave it for the run step to fill.
                if needed == "*" || needed.is_empty() {
                    continue;
                }
                match pick_producer(&cards, needed, port.get("kind").and_then(Value::as_str)) {
                    Some(source) => {
                        let source_id =
                            source.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                        inputs.insert(name.to_string(), json!(format!("card:{source_id}")));
                    }
                    None => issues.push(json!({
                        "code": "MISSING_INPUT",
                        "severity": "error",
                        "stepId": step_id,
                        "input": name,
                        "message": format!("Required input \"{name}\" of step {step_id} is not connected."),
                    })),
                }
            }
        }

        let first_output = outputs_of(card)
            .first()
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("output")
            .to_string();
        let mut step = json!({
            "id": step_id,
            "cardId": card_id,
            "title": card.get("discoverable").and_then(|d| d.get("name")).and_then(|n| n.get("en")),
            "inputs": Value::Object(inputs),
            "params": Value::Object(default_params(card)),
            "rationale": format!("Produces {semantic}."),
        });
        step["rationale"] = json!(format!("Produces {semantic}."));
        // Presentation steps (a map, a figure) do not become the source the next
        // step reads: the report and any further computation read the table.
        let first_kind = outputs_of(card)
            .first()
            .and_then(|p| p.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("table");
        let reads_table = first_kind != "document";
        steps.push(step);
        if reads_table || previous.is_none() {
            previous = Some((format!("s{}", index + 1), first_output));
        }
    }

    // An input the planned card declares but nothing connects is an error in the
    // report; the plan is still returned so the user sees how far it got.
    for step in &steps {
        let Some(card) = cards
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == step.get("cardId").and_then(Value::as_str))
        else {
            continue;
        };
        let bound: Vec<String> = step
            .get("inputs")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        for port in inputs_of(card) {
            let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
            if !bound.iter().any(|b| b == name) {
                issues.push(json!({
                    "code": "MISSING_INPUT",
                    "severity": "error",
                    "stepId": step.get("id"),
                    "input": name,
                    "message": format!("Required input \"{name}\" of step {} is not connected.",
                        step.get("id").and_then(Value::as_str).unwrap_or("?")),
                }));
            }
        }
    }

    let ok = issues
        .iter()
        .all(|issue| issue.get("severity").and_then(Value::as_str) != Some("error"));
    let plan = json!({
        "id": gh_core::new_id("plan"),
        "taskId": task.get("id"),
        "origin": "template",
        "attempt": 1,
        "steps": steps,
        "assumptions": [],
    });
    json!({
        "status": if ok { "planned" } else { "failed" },
        "planner": planner,
        "plan": plan,
        "report": { "ok": ok, "issues": issues },
        "attempts": [{ "n": 1, "origin": "template", "ok": ok }],
        "questions": [],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-test-store.json"),
        ))
    }

    #[test]
    fn the_study_area_is_assumed_when_none_is_named() {
        let task = parse_task_rules(&store(), "How many people live in the flood zone?", &MapContext::default(), None);
        assert_eq!(task["area"]["status"], "assumption");
        assert_eq!(task["area"]["value"]["name"], "Central Wuhan");
        assert_eq!(task["lang"], "en");
    }

    #[test]
    fn a_year_becomes_a_period_and_a_month_narrows_it() {
        let store = store();
        let year = parse_task_rules(&store, "population density in 2023", &MapContext::default(), None);
        assert_eq!(year["time"]["value"]["start"], "2023-01-01");
        assert_eq!(year["time"]["value"]["end"], "2023-12-31");

        let month = parse_task_rules(&store, "rainfall in July 2024", &MapContext::default(), None);
        assert_eq!(month["time"]["value"]["start"], "2024-07-01");
        assert_eq!(month["time"]["value"]["end"], "2024-07-31");
    }

    #[test]
    fn a_drawn_box_beats_text() {
        let map = MapContext { bbox: Some([1.0, 2.0, 3.0, 4.0]), selection: Some("drawn".into()), iso3: None };
        let task = parse_task_rules(&store(), "how many people", &map, None);
        assert_eq!(task["area"]["source"], "map");
        assert_eq!(task["area"]["value"]["bbox"], json!([1.0, 2.0, 3.0, 4.0]));
    }

    #[test]
    fn chinese_questions_are_answered_in_chinese() {
        let task = parse_task_rules(&store(), "武汉各区人口密度", &MapContext::default(), None);
        assert_eq!(task["lang"], "zh-CN");
        assert!(task["goal"]["value"].is_string() || task["goal"]["status"] == "missing");
    }

    #[test]
    fn an_unknown_question_asks_what_the_result_should_be() {
        let task = parse_task_rules(&store(), "hello there", &MapContext::default(), None);
        assert_eq!(task["goal"]["status"], "missing");
        assert_eq!(task["outputs"]["status"], "missing");
    }
}
