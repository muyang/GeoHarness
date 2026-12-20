//! Referring to what the last answer showed: "这些国家的人口呢", "这个区".
//!
//! A run leaves evidence, and the evidence often names the places it covered —
//! a data card that returned `countries: ["KEN", "TZA", …]`, a layer clipped to a
//! box. A follow-up that says "those countries" means exactly that set, and
//! guessing a place instead would answer a different question.
//!
//! Two rules:
//!
//! * a reference is only honoured when the utterance actually points back
//!   ("these", "those", "同样", "这个区") — otherwise it is a new question;
//! * the selection is read from the run's own outputs, not inferred from the
//!   question, so what gets answered is what the user was looking at.

use serde_json::Value;

use crate::node;
use crate::store::Shared;

/// Openings that point back at the previous answer.
const BACK_REF: &str = r"(?i)\b(these|those|this|that|same|above|previous|the ones)\b|这些|那些|上述|刚才|该|这个|那个|同一|同样的|这片";

pub fn refers_back(utterance: &str) -> bool {
    fancy_regex::Regex::new(BACK_REF)
        .ok()
        .and_then(|re| re.is_match(utterance).ok())
        .unwrap_or(false)
}

/// What the last run covered.
#[derive(Debug, Clone, Default)]
pub struct Selection {
    /// ISO-3 codes, in the order the run listed them, without duplicates.
    pub countries: Vec<String>,
    /// A box the run was clipped to, when it reported one.
    pub bbox: Option<[f64; 4]>,
    /// The card whose output carried the selection, for the record.
    pub from: Option<String>,
}

impl Selection {
    pub fn is_empty(&self) -> bool {
        self.countries.is_empty() && self.bbox.is_none()
    }
}

fn iso_list(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            let mut out: Vec<String> = Vec::new();
            for item in items {
                // Either "KEN" or { "iso3": "KEN" } / { "code": "KEN" }.
                let code = item
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| item.get("iso3").and_then(Value::as_str).map(str::to_string))
                    .or_else(|| item.get("code").and_then(Value::as_str).map(str::to_string));
                let Some(code) = code else { continue };
                let code = code.trim().to_uppercase();
                if code.len() == 3 && code.chars().all(|c| c.is_ascii_alphabetic()) && !out.contains(&code) {
                    out.push(code);
                }
            }
            out
        })
        .unwrap_or_default()
}

/// Read the selection out of a run's evidence.
pub fn from_run(run: &Value) -> Selection {
    let mut selection = Selection::default();
    let evidence = run
        .get("evidence")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for step in evidence {
        let Some(outputs) = step.get("outputs").and_then(Value::as_object) else { continue };
        for (_, output) in outputs {
            // The list may sit at the top of the output or one level down.
            for holder in [output, &output["outputs"]] {
                for key in ["countries", "iso3", "members"] {
                    if let Some(list) = holder.get(key) {
                        let codes = iso_list(list);
                        if codes.len() > selection.countries.len() {
                            selection.countries = codes;
                            selection.from = step.get("cardId").and_then(Value::as_str).map(str::to_string);
                        }
                    }
                }
                if selection.bbox.is_none() {
                    if let Some(bbox) = holder.get("bbox").and_then(Value::as_array) {
                        let numbers: Vec<f64> = bbox.iter().filter_map(Value::as_f64).collect();
                        if numbers.len() == 4 {
                            selection.bbox = Some([numbers[0], numbers[1], numbers[2], numbers[3]]);
                        }
                    }
                }
            }
        }
    }
    selection
}

/// The area a selection stands for: the countries it names, asked of the
/// gazetteer, or the box it reported.
pub fn area(store: &Shared, selection: &Selection, lang: &str) -> Option<Value> {
    if !selection.countries.is_empty() {
        // One key for the whole set: the gazetteer knows `iso:KEN,TZA,…`.
        let key = format!("iso:{}", selection.countries.join(","));
        if let Ok(Some(place)) = crate::places::get(store, &key) {
            if let Some(bbox) = crate::places::bbox(&place) {
                let name = place
                    .get(if lang.starts_with("zh") { "name_zh" } else { "name_en" })
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&key)
                    .to_string();
                return Some(area_value(name, &key, bbox, selection));
            }
        }
        // A single country can still be resolved on its own.
        if let Some(code) = selection.countries.first() {
            let single = format!("iso:{code}");
            if let Ok(Some(place)) = crate::places::get(store, &single) {
                if let Some(bbox) = crate::places::bbox(&place) {
                    let name = place
                        .get("name_en")
                        .and_then(Value::as_str)
                        .unwrap_or(code.as_str())
                        .to_string();
                    return Some(area_value(name, &single, bbox, selection));
                }
            }
        }
    }
    selection
        .bbox
        .map(|bbox| area_value("Previous extent".to_string(), "selection:bbox", bbox, selection))
}

fn area_value(name: String, key: &str, bbox: [f64; 4], selection: &Selection) -> Value {
    serde_json::json!({
        "value": {
            "name": name,
            "place": key,
            "bbox": bbox,
            "countries": selection.countries,
        },
        "status": "assumption",
        "source": "selection",
        "blocking": false,
        "note": {
            "en": "Taken from what the last run covered; check the box.",
            "zh-CN": "取自上一轮运行覆盖的范围，请核对。",
        },
    })
}

/// The node that served the run, so a selection can name its origin.
pub fn origin(run: &Value) -> Option<String> {
    run.get("evidence")
        .and_then(Value::as_array)?
        .iter()
        .find_map(|step| step.get("nodeId").and_then(Value::as_str).map(str::to_string))
        .or_else(|| node::configured().first().map(|n| n.id.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_with(outputs: Value) -> Value {
        serde_json::json!({
            "id": "run_1",
            "evidence": [{ "stepId": "s1", "cardId": "gc:data/ggpg.worldpop-1km-2020", "nodeId": "ggpg", "outputs": outputs }]
        })
    }

    #[test]
    fn a_country_list_in_a_step_output_becomes_the_selection() {
        let run = run_with(serde_json::json!({
            "population": { "card": "gh.data.x", "countries": ["ETH", "SSD", "SOM", "KEN", "KEN"] }
        }));
        let selection = from_run(&run);
        assert_eq!(selection.countries, vec!["ETH", "SSD", "SOM", "KEN"]);
        assert_eq!(selection.from.as_deref(), Some("gc:data/ggpg.worldpop-1km-2020"));
        assert!(!selection.is_empty());
    }

    #[test]
    fn a_run_that_names_no_place_has_no_selection() {
        let run = run_with(serde_json::json!({ "table": { "rows": 12 } }));
        assert!(from_run(&run).is_empty());
    }

    #[test]
    fn a_box_in_the_evidence_is_used_when_there_are_no_countries() {
        let run = run_with(serde_json::json!({ "mask": { "bbox": [113.7, 29.9, 114.6, 30.9] } }));
        let selection = from_run(&run);
        assert!(selection.countries.is_empty());
        assert_eq!(selection.bbox, Some([113.7, 29.9, 114.6, 30.9]));
    }

    #[test]
    fn only_a_real_back_reference_counts() {
        assert!(refers_back("这些国家的人口呢"));
        assert!(refers_back("those countries again"));
        assert!(refers_back("这个区呢"));
        assert!(!refers_back("population of Kenya"));
    }

    #[test]
    fn codes_must_look_like_iso3() {
        let run = run_with(serde_json::json!({ "x": { "countries": ["KEN", "kenya", "12", "TZA"] } }));
        assert_eq!(from_run(&run).countries, vec!["KEN", "TZA"]);
    }
}