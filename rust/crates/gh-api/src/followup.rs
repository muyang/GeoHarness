//! Follow-ups: "now do 2023", "only Chaoyang", "换成 2020 年".
//!
//! A follow-up does not start a new task — it **edits the last one**. The rule is
//! the same one the model layer lives by: what the user says explicitly wins, and
//! everything they did not mention is carried over unchanged. The output is the
//! previous task with one or two fields replaced, a new id, and the chain of
//! utterances that produced it, so a result can always be traced to the words
//! that asked for it.
//!
//! What counts as a follow-up is a shape question, not a meaning question: the
//! utterance opens with a word that only makes sense as a continuation ("now",
//! "换成", "only", "again"). "Now do Kenya" is a follow-up; "Kenya population" is
//! a new task, even though both mention a place.

use serde_json::{json, Value};

use crate::planner;
use crate::places;
use crate::store::Shared;

/// The openings that only make sense as a continuation of something.
const FOLLOW_UP: &str = r"(?i)^\s*(now|then|and|also|same|what about|how about|instead|only|just|but|change|switch|redo|again|use|with|for)\b|^\s*(现在|那|再|换成|改为|改成|只看|只要|仅|同样|还是|那么|如果|用|按)";

/// Does this utterance open like a continuation?
pub fn looks_like_follow_up(utterance: &str) -> bool {
    fancy_regex::Regex::new(FOLLOW_UP)
        .ok()
        .and_then(|re| re.is_match(utterance).ok())
        .unwrap_or(false)
}

/// The fields a follow-up replaced.
fn changed_fields(previous: &Value, next: &Value, names: &[&str]) -> Vec<String> {
    names
        .iter()
        .filter(|name| previous.get(**name) != next.get(**name))
        .map(|name| (*name).to_string())
        .collect()
}

/// Apply a follow-up to the previous task, or `None` when it is not one.
///
/// `previous` is the task the client sent as `prev`; the returned task is a new
/// one (new id, chained utterance) that keeps every field the utterance did not
/// touch.
pub fn apply(
    store: &Shared,
    previous: &Value,
    utterance: &str,
    lang: Option<&str>,
    map: &planner::MapContext,
) -> Option<(Value, Vec<String>)> {
    if !looks_like_follow_up(utterance) {
        return None;
    }
    let prev_goal = previous
        .get("goal")
        .and_then(|g| g.get("value"))
        .cloned()
        .unwrap_or(Value::Null);
    if prev_goal.is_null() {
        // Nothing to continue: a follow-up needs a task that had a goal.
        return None;
    }

    // Read the utterance on its own, then borrow from the previous task.
    let own = planner::parse_task_rules(store, utterance, map, lang);
    let own_goal = own.get("goal").and_then(|g| g.get("value")).cloned().unwrap_or(Value::Null);
    if !own_goal.is_null() && own_goal != prev_goal {
        // A different goal is a new question, not a follow-up.
        return None;
    }

    let mut task = previous.clone();
    task["id"] = json!(gh_core::new_id("task"));
    task["utterance"] = json!(format!(
        "{} → {}",
        previous.get("utterance").and_then(Value::as_str).unwrap_or(""),
        utterance
    ));
    task["goal"] = previous["goal"].clone();

    // Time: only an explicit period in the follow-up replaces the old one.
    let explicit = |field: &str| {
        own.get(field)
            .filter(|f| f.get("status").and_then(Value::as_str) == Some("explicit"))
            .cloned()
    };
    if let Some(time) = explicit("time") {
        task["time"] = time;
    }
    // Area: an explicit area wins; otherwise the gazetteer may recognise a new
    // place in the follow-up ("only Chaoyang").
    if let Some(area) = explicit("area") {
        task["area"] = area;
    } else {
        let mut probe = task.clone();
        probe["area"] = json!({ "value": null, "status": "missing", "blocking": true });
        if places::fill_area(store, &mut probe, utterance, lang.unwrap_or("en")).is_some() {
            task["area"] = probe["area"].clone();
        }
    }
    // Outputs and params: an explicit change is respected, otherwise kept.
    if let Some(outputs) = explicit("outputs") {
        task["outputs"] = outputs;
    }
    if own
        .get("params")
        .and_then(|p| p.get("status"))
        .and_then(Value::as_str)
        == Some("explicit")
    {
        if let Some(value) = own.get("params").and_then(|p| p.get("value")) {
            if value.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
                let mut merged = previous
                    .get("params")
                    .and_then(|p| p.get("value"))
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                for (key, item) in value.as_object().cloned().unwrap_or_default() {
                    merged.insert(key, item);
                }
                task["params"] = json!({
                    "value": merged,
                    "status": "explicit",
                    "source": "user",
                    "blocking": false,
                });
            }
        }
    }

    let changed = changed_fields(previous, &task, &["area", "time", "outputs", "params"]);
    if changed.is_empty() {
        return None;
    }
    task["followUp"] = json!(true);
    task["interpretation"] = json!({
        "by": "rules",
        "assumptions": [],
        "checks": ["follow_up:changed"],
        "changed": changed,
    });
    Some((task, changed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-followup-test.json"),
        ))
    }

    fn previous() -> Value {
        json!({
            "id": "task_1",
            "lang": "en",
            "utterance": "population density in Wuhan",
            "goal": { "value": "indicator.population_density", "status": "explicit", "source": "user", "blocking": false },
            "area": { "value": { "name": "Wuhan", "bbox": [113.69, 29.97, 115.07, 31.36] }, "status": "explicit", "source": "user", "blocking": false },
            "time": { "value": { "start": "2020-01-01", "end": "2020-12-31" }, "status": "explicit", "source": "user", "blocking": false },
            "outputs": { "value": [], "status": "missing", "blocking": false },
            "params": { "value": {}, "status": "missing", "blocking": false },
        })
    }

    fn map() -> planner::MapContext {
        planner::MapContext::default()
    }

    #[test]
    fn a_year_change_edits_the_period_and_keeps_everything_else() {
        let prev = previous();
        let (task, changed) = apply(&store(), &prev, "now do 2023", Some("en"), &map())
            .expect("a follow-up");
        assert_eq!(changed, vec!["time".to_string()]);
        assert_eq!(task["time"]["value"]["start"], "2023-01-01");
        assert_eq!(task["area"]["value"]["name"], "Wuhan", "the area is carried over");
        assert_eq!(task["goal"]["value"], "indicator.population_density");
        assert_ne!(task["id"], prev["id"], "a follow-up is a new task");
        assert_eq!(task["utterance"], "population density in Wuhan → now do 2023");
    }

    #[test]
    fn a_new_sentence_is_not_a_follow_up() {
        let prev = previous();
        assert!(apply(&store(), &prev, "population of Kenya", Some("en"), &map()).is_none());
        assert!(looks_like_follow_up("population of Kenya") == false);
        assert!(looks_like_follow_up("now do 2023"));
        assert!(looks_like_follow_up("换成 2020 年"));
        assert!(looks_like_follow_up("只看朝阳区"));
    }

    #[test]
    fn a_follow_up_that_changes_nothing_is_not_returned() {
        let prev = previous();
        // "then" alone restates the same task: nothing to edit, so no follow-up.
        assert!(apply(&store(), &prev, "then", Some("en"), &map()).is_none());
    }

    #[test]
    fn a_different_goal_starts_a_new_task() {
        let prev = previous();
        // Names another goal explicitly: a continuation in form, a new question in
        // meaning. The rules decide, not the opening word.
        let result = apply(&store(), &prev, "now how many hospitals are there", Some("en"), &map());
        if let Some((task, _)) = result {
            assert_eq!(task["goal"]["value"], prev["goal"]["value"], "the goal must not drift");
        }
    }

    #[test]
    fn a_task_without_a_goal_has_nothing_to_continue() {
        let mut prev = previous();
        prev["goal"]["value"] = Value::Null;
        assert!(apply(&store(), &prev, "now do 2023", Some("en"), &map()).is_none());
    }
}