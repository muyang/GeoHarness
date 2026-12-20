//! Compound questions: "武汉的人口密度；然后内罗毕的".
//!
//! A question can ask for two things at once. Splitting it into parts is a
//! *reading* step, not an answer: each part becomes its own task with its own
//! area, period and checks, because they are separate questions that happen to
//! share a sentence. Merging them into one plan would produce a plan that answers
//! neither.
//!
//! The separators are the ones a person actually writes: `;`, `；`, a newline,
//! "然后", "另外", "and then", "as well as". A part that is too short to be a
//! question ("然后" alone) is dropped rather than parsed into an empty task.

use serde_json::{json, Value};

use crate::planner;
use crate::store::Shared;

/// The separators, as `PARTS` in the TypeScript server.
const PARTS: &str = r"\s*(?:;|；|\n+|\bthen\b|\band then\b|\band also\b|\bas well as\b|然后|以及|并且|同时|另外|再分析)\s*";

fn regex() -> Option<fancy_regex::Regex> {
    fancy_regex::Regex::new(&format!("(?i){PARTS}")).ok()
}

/// The question, cut into the parts worth answering.
///
/// One part means "not a compound question": the caller keeps the string it had.
pub fn split(utterance: &str) -> Vec<String> {
    let Some(re) = regex() else {
        return vec![utterance.trim().to_string()];
    };
    // A part needs enough text to be a question: two characters is a name, not a
    // request ("武汉" alone is not a task).
    let parts: Vec<String> = re
        .split(utterance)
        .filter_map(|part| part.ok())
        .map(|part| part.trim().to_string())
        .filter(|part| part.chars().count() >= 3)
        .collect();
    if parts.len() < 2 {
        vec![utterance.trim().to_string()]
    } else {
        parts
    }
}

/// Parse each part on its own, in order.
///
/// Every part goes through the same pipeline a single question does — rules, then
/// the gazetteer — so a compound question is only a convenience: the parts are
/// as well understood as separate questions would be.
pub fn tasks(
    store: &Shared,
    utterance: &str,
    lang: Option<&str>,
    map: &planner::MapContext,
) -> Vec<Value> {
    split(utterance)
        .into_iter()
        .map(|part| {
            let mut task = planner::parse_task_rules(store, &part, map, lang);
            let _ = crate::places::fill_area(store, &mut task, &part, lang.unwrap_or("en"));
            task["utterance"] = json!(part);
            task
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chinese_semicolon_splits_two_questions() {
        let parts = split("武汉的人口密度；内罗毕的人口密度");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0], "武汉的人口密度");
        assert_eq!(parts[1], "内罗毕的人口密度");
    }

    #[test]
    fn conjunctions_split_in_both_languages() {
        assert_eq!(split("bus stops in Wuhan and then hospitals in Kenya").len(), 2);
        assert_eq!(split("先看武汉然后看内罗毕").len(), 2);
        assert_eq!(split("population density\nland cover share").len(), 2);
    }

    #[test]
    fn a_single_question_is_returned_whole() {
        let only = "how many bus stops are there in Wuhan";
        assert_eq!(split(only), vec![only.to_string()]);
        // A separator with nothing meaningful on one side leaves one part.
        assert_eq!(split("bus stops in Wuhan;").len(), 1);
    }

    #[test]
    fn a_fragment_is_not_turned_into_a_task() {
        // "然后" on its own is a conjunction, not a question.
        let parts = split("然后");
        assert_eq!(parts, vec!["然后".to_string()], "too short to split");
    }

    #[test]
    fn each_part_is_parsed_on_its_own() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-composite-test.json"),
        ));
        let map = planner::MapContext::default();
        let parts = tasks(&store, "人口密度；土地覆盖占比", Some("zh-CN"), &map);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["utterance"], "人口密度");
        assert_eq!(parts[1]["utterance"], "土地覆盖占比");
        // Each has its own id: they are separate tasks, not two views of one.
        assert_ne!(parts[0]["id"], parts[1]["id"]);
    }
}