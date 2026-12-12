//! Failure diagnosis: the rule half of `server/diagnose.ts`.
//!
//! The TypeScript server explains a failure with a table of rules over the error
//! text, and falls back to a language model when no rule matches. There is no
//! model here, so this port carries a small rule table for the failures *this*
//! build can produce, and a general answer otherwise. The shape is the same
//! (`cause`, `suggestions`, `actions`, `by`), so the dialog needs no change.
//!
//! It is a subset on purpose: adding a rule that pretends to know a cause we have
//! not seen would be worse than the generic answer.

use serde_json::{json, Value};

/// Both languages always travel together: the client picks by its own locale, so
/// the server never has to decide which one the reader wants.
fn localized(en: &str, zh: &str, _chinese: bool) -> Value {
    json!({ "en": en, "zh-CN": zh })
}

fn retry(chinese: bool) -> Value {
    json!({
        "label": localized("Try again", "重试", chinese),
        "action": { "kind": "retry" },
    })
}

fn ask(text_en: &str, text_zh: &str, chinese: bool) -> Value {
    json!({
        "label": localized("Change the task", "修改任务", chinese),
        "action": { "kind": "ask", "text": localized(text_en, text_zh, chinese) },
    })
}

/// `POST /api/diagnose`: why did this fail, and what can the user do?
pub fn diagnose(body: &Value) -> Value {
    let zh = body
        .get("lang")
        .and_then(Value::as_str)
        .map(|l| l.starts_with("zh"))
        .unwrap_or(false);
    let stage = body.get("stage").and_then(Value::as_str).unwrap_or("parse");
    let message: String = body
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(2000)
        .collect();
    let detail: String = message.chars().take(400).collect();
    let step = body.get("step").and_then(Value::as_str);
    let card = body.get("card").and_then(Value::as_str);

    let lower = message.to_lowercase();
    let (cause, suggestions, actions): (Value, Vec<Value>, Vec<Value>) = if lower.contains("offline on")
        || lower.contains("is not registered")
    {
        (
            localized(
                "The card runs on a node that this deployment does not have, so the step could not be sent anywhere.",
                "这张卡要在某个节点上运行，而当前部署里没有这个节点，步骤无处可发。",
                zh,
            ),
            vec![
                localized(
                    "Ask an administrator to register the node, then run again.",
                    "请管理员注册该节点，然后重新运行。",
                    zh,
                ),
                localized(
                    "Choose a card that runs locally, or one on a node that is already registered.",
                    "改用本地运行的卡片，或选择已在注册节点上的卡片。",
                    zh,
                ),
            ],
            vec![retry(zh)],
        )
    } else if lower.contains("local adapter is not part of this build") {
        (
            localized(
                "This card is meant to run in-process, and the local adapter is not part of this build yet.",
                "这张卡设计为在进程内运行，而当前构建还没有本地适配器。",
                zh,
            ),
            vec![
                localized(
                    "Use a card whose data a registered node serves, or wait for the local adapter.",
                    "改用由已注册节点提供数据的卡片，或等本地适配器就绪。",
                    zh,
                ),
            ],
            vec![retry(zh)],
        )
    } else if lower.contains("required input") && lower.contains("not connected") {
        (
            localized(
                "The plan left an input unconnected, so the step had nothing to work on.",
                "计划里有一个输入没接上，这一步没有可处理的数据。",
                zh,
            ),
            vec![
                localized(
                    "Re-plan the task after naming the area or the data to use.",
                    "说明区域或要用的数据后重新规划。",
                    zh,
                ),
                localized(
                    "Pick the missing data card on the canvas and connect it to the step.",
                    "在画布上选中缺失的数据卡，把它接到该步骤。",
                    zh,
                ),
            ],
            vec![ask(
                "Name the area and the data this task should use.",
                "请说明这个任务要用的区域和数据。",
                zh,
            )],
        )
    } else if lower.contains("no card in the catalogue produces") {
        (
            localized(
                "The catalogue has no card that produces the product this task asks for.",
                "目录里没有能产出该任务所需结果的卡片。",
                zh,
            ),
            vec![localized(
                "Ask for a different product, or add a card that produces this one.",
                "换一个结果需求，或补充能产出该结果的卡片。",
                zh,
            )],
            vec![ask(
                "Ask for a product the catalogue already offers.",
                "请改为目录已提供的结果。",
                zh,
            )],
        )
    } else {
        let stage_word = match stage {
            "run" => ("A step failed", "某个步骤失败"),
            "plan" => ("Planning failed", "规划失败"),
            _ => ("The message could not be read", "无法理解这条消息"),
        };
        (
            localized(
                &format!("{}: {detail}", stage_word.0),
                &format!("{}：{detail}", stage_word.1),
                zh,
            ),
            vec![localized(
                "Try again; if it repeats, change the area or period, or rephrase the question.",
                "重试；若仍失败，请更换区域或时段，或换个说法。",
                zh,
            )],
            vec![retry(zh)],
        )
    };

    json!({
        "stage": stage,
        "cause": cause,
        "suggestions": suggestions,
        "actions": actions,
        "detail": detail,
        "by": "rules",
        "step": step,
        "card": card,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_offline_node_is_explained_as_such() {
        let d = diagnose(&json!({
            "stage": "run",
            "message": "Card gc:operator/zonal-density is offline on gh-compute-01."
        }));
        assert_eq!(d["by"], "rules");
        assert_eq!(d["stage"], "run");
        assert!(d["cause"]["en"].as_str().unwrap().contains("node"));
        assert!(!d["actions"].as_array().unwrap().is_empty());
    }

    #[test]
    fn an_unconnected_input_points_at_the_plan() {
        let d = diagnose(&json!({
            "stage": "run",
            "message": "Required input \"zones\" of step s1 is not connected."
        }));
        assert!(d["cause"]["en"].as_str().unwrap().contains("unconnected"));
        assert_eq!(d["actions"][0]["action"]["kind"], "ask");
    }

    #[test]
    fn an_unknown_failure_still_gets_an_answer() {
        let d = diagnose(&json!({ "stage": "parse", "message": "something odd" }));
        assert_eq!(d["by"], "rules");
        assert!(d["cause"]["en"].as_str().unwrap().contains("something odd"));
    }

    #[test]
    fn chinese_questions_get_chinese_answers() {
        let d = diagnose(&json!({
            "stage": "run", "lang": "zh-CN",
            "message": "Card x is offline on node-a."
        }));
        assert!(d["cause"]["zh-CN"].as_str().unwrap().contains("节点"));
    }
}