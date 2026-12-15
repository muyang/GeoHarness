//! The two readable artifacts of a run: its manifest (what exactly ran, with
//! which versions) and its report (what it found, with where each part came
//! from). Both are built from evidence — a value is only claimed if a step
//! produced it.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::error::ApiError;
use crate::store::Shared;

fn card_of(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn digest(card: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_string(card).unwrap_or_default().as_bytes());
    format!("{:x}", hasher.finalize())
}

/// `GET /api/runs/{id}/manifest`: the run as a verifiable record.
pub fn manifest(store: &Shared, run: &Value, task: &Value, plan: &Value) -> Value {
    let evidence = run.get("evidence").and_then(Value::as_array).cloned().unwrap_or_default();
    let cards: Vec<Value> = {
        let mut ids: Vec<String> = evidence
            .iter()
            .filter_map(|e| e.get("cardId").and_then(Value::as_str).map(str::to_string))
            .collect();
        for step in plan.get("steps").and_then(Value::as_array).into_iter().flatten() {
            for value in step.get("inputs").and_then(Value::as_object).into_iter().flat_map(|i| i.values()) {
                if let Some(id) = value.as_str().and_then(|r| r.strip_prefix("card:")) {
                    ids.push(id.split('@').next().unwrap_or(id).to_string());
                }
            }
        }
        ids.sort();
        ids.dedup();
        ids.iter()
            .map(|id| {
                let card = card_of(store, id);
                let used = evidence
                    .iter()
                    .find(|e| e.get("cardId").and_then(Value::as_str) == Some(id.as_str()))
                    .and_then(|e| e.get("version"))
                    .cloned();
                json!({
                    "id": id,
                    "version": used,
                    "current": card.as_ref().and_then(|c| c.get("version")).cloned(),
                    "digest": card.as_ref().map(digest),
                    "node": card.as_ref().and_then(|c| c.pointer("/discoverable/provider/node")).cloned(),
                    "binding": card.as_ref().and_then(|c| c.pointer("/invocable/binding/uri")).cloned(),
                    "license": card.as_ref().and_then(|c| c.pointer("/discoverable/license")).cloned(),
                })
            })
            .collect()
    };
    let steps: Vec<Value> = evidence
        .iter()
        .map(|e| {
            let outputs: serde_json::Map<String, Value> = e
                .get("outputs")
                .and_then(Value::as_object)
                .map(|map| {
                    map.iter()
                        .map(|(k, v)| {
                            (
                                k.clone(),
                                json!({
                                    "uri": v.get("uri"),
                                    "file": v.get("file").or_else(|| v.get("path")),
                                    "summary": v.get("summary"),
                                }),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "id": e.get("stepId"),
                "card": format!(
                    "{}@{}",
                    e.get("cardId").and_then(Value::as_str).unwrap_or(""),
                    e.get("version").and_then(Value::as_str).unwrap_or("?")
                ),
                "node": e.get("nodeId"),
                "status": e.get("status"),
                "startedAt": e.get("startedAt"),
                "finishedAt": e.get("finishedAt"),
                "cachedFrom": e.get("cachedFrom"),
                "outputs": outputs,
            })
        })
        .collect();
    let reads: Vec<Value> = evidence
        .iter()
        .flat_map(|e| {
            e.get("checks")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|c| c.get("name").and_then(Value::as_str).map(|n| n.starts_with("read:")).unwrap_or(false))
                .map(|c| {
                    json!({
                        "step": e.get("stepId"),
                        "card": c.get("name").and_then(Value::as_str).and_then(|n| n.strip_prefix("read:")),
                        "detail": c.get("detail"),
                        "at": e.get("startedAt"),
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect();
    let drift: Vec<String> = cards
        .iter()
        .filter(|c| {
            let used = c.get("version").and_then(Value::as_str);
            let current = c.get("current").and_then(Value::as_str);
            used.is_some() && current.is_some() && used != current
        })
        .map(|c| {
            format!(
                "{}: run used {}, now {}",
                c.get("id").and_then(Value::as_str).unwrap_or("?"),
                c.get("version").and_then(Value::as_str).unwrap_or("?"),
                c.get("current").and_then(Value::as_str).unwrap_or("?")
            )
        })
        .collect();
    let plan_steps: Vec<Value> = plan
        .get("steps")
        .and_then(Value::as_array)
        .map(|steps| {
            steps
                .iter()
                .map(|s| {
                    let version = evidence
                        .iter()
                        .find(|e| e.get("stepId") == s.get("id"))
                        .and_then(|e| e.get("version"))
                        .cloned();
                    let mut step = s.clone();
                    if let Some(v) = version {
                        step["version"] = v;
                    }
                    step
                })
                .collect()
        })
        .unwrap_or_default();
    let mut plan_out = plan.clone();
    if plan_out.is_object() {
        plan_out["steps"] = json!(plan_steps);
    }
    json!({
        "manifest": "geoharness.run/1",
        "run": {
            "id": run.get("id"),
            "status": run.get("status"),
            "createdAt": run.get("createdAt"),
            "rerunOf": run.get("rerunOf"),
            "batch": run.get("batch"),
            "label": run.get("label"),
        },
        "software": {
            "geoharness": env!("CARGO_PKG_VERSION"),
            "sdk": "geonexus-core (vendored)",
            "node": "rust",
        },
        "task": task,
        "plan": plan_out,
        "cards": cards,
        "reads": reads,
        "steps": steps,
        "drift": drift,
    })
}

/// A report of one run: what was asked, what each step did, what came out, and
/// which cards stand behind it.
pub fn report(store: &Shared, run: &Value, task: &Value, lang: &str) -> Value {
    let zh = lang.starts_with("zh");
    let evidence = run.get("evidence").and_then(Value::as_array).cloned().unwrap_or_default();
    let question = task
        .get("utterance")
        .and_then(Value::as_str)
        .or_else(|| task.get("goal").and_then(|g| g.get("value")).and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let mut citations: Vec<Value> = Vec::new();
    let mut method: Vec<Value> = Vec::new();
    let mut caveats: Vec<String> = Vec::new();
    let mut results: Vec<Value> = Vec::new();
    let mut contributions: Vec<Value> = Vec::new();
    for e in &evidence {
        if e.get("status").and_then(Value::as_str) == Some("standby") {
            continue;
        }
        let card_id = e.get("cardId").and_then(Value::as_str).unwrap_or("");
        let card = card_of(store, card_id);
        if !citations.iter().any(|c| c.get("cardId").and_then(Value::as_str) == Some(card_id)) {
            citations.push(json!({
                "n": citations.len() + 1,
                "cardId": card_id,
                "name": card
                    .as_ref()
                    .and_then(|c| c.pointer(if zh { "/discoverable/name/zh-CN" } else { "/discoverable/name/en" }))
                    .and_then(Value::as_str)
                    .unwrap_or(card_id),
                "version": card.as_ref().and_then(|c| c.get("version")).cloned().unwrap_or(json!("?")),
                "provider": card.as_ref().and_then(|c| c.pointer("/discoverable/provider/name")).cloned().unwrap_or(json!("?")),
                "license": card.as_ref().and_then(|c| c.pointer("/discoverable/license")).cloned().unwrap_or(json!(if zh { "未说明" } else { "not stated" })),
                "node": e.get("nodeId"),
            }));
        }
        let seconds = e
            .get("finishedAt")
            .and_then(Value::as_str)
            .and_then(parse_time)
            .zip(e.get("startedAt").and_then(Value::as_str).and_then(parse_time))
            .map(|(end, start)| ((end - start).max(0) as f64) / 1000.0)
            .unwrap_or(0.0);
        method.push(json!({
            "step": e.get("stepId"),
            "card": card_id,
            "name": card.as_ref().and_then(|c| c.pointer("/discoverable/name/en")).cloned().unwrap_or(json!(card_id)),
            "node": e.get("nodeId"),
            "status": e.get("status"),
            "seconds": seconds,
            "cites": [citations.len()],
        }));
        for check in e.get("checks").and_then(Value::as_array).into_iter().flatten() {
            if check.get("ok").and_then(Value::as_bool) != Some(true) {
                caveats.push(format!(
                    "{}: {}{}",
                    e.get("stepId").and_then(Value::as_str).unwrap_or("?"),
                    check.get("name").and_then(Value::as_str).unwrap_or("?"),
                    check
                        .get("detail")
                        .and_then(Value::as_str)
                        .map(|d| format!(" — {d}"))
                        .unwrap_or_default()
                ));
            }
        }
        if let Some(node) = contributions
            .iter_mut()
            .find(|c| c.get("node") == e.get("nodeId"))
        {
            if let Some(steps) = node.get_mut("steps").and_then(Value::as_array_mut) {
                steps.push(e.get("stepId").cloned().unwrap_or(Value::Null));
            }
            let produced = e.get("outputs").and_then(Value::as_object).map(|o| o.len() as u64).unwrap_or(0);
            if let Some(existing) = node.get_mut("outputs") {
                let total = existing.as_u64().unwrap_or(0) + produced;
                *existing = json!(total);
            }
        } else {
            contributions.push(json!({
                "node": e.get("nodeId"),
                "steps": [e.get("stepId")],
                "cards": [card_id],
                "outputs": e.get("outputs").and_then(Value::as_object).map(|o| o.len()).unwrap_or(0),
            }));
        }
        // A geojson whose features carry a numeric `value` is a result table.
        if let Some(outputs) = e.get("outputs").and_then(Value::as_object) {
            for (port, value) in outputs {
                let features = value
                    .get("geojson")
                    .and_then(|g| g.get("features"))
                    .and_then(Value::as_array);
                if let Some(features) = features {
                    let zones: Vec<(String, f64)> = features
                        .iter()
                        .filter_map(|f| {
                            let value = f.pointer("/properties/value").and_then(Value::as_f64)?;
                            let name = f
                                .pointer("/properties/name")
                                .or_else(|| f.pointer("/properties/name_en"))
                                .or_else(|| f.pointer("/properties/region"))
                                .and_then(Value::as_str)
                                .unwrap_or("?");
                            Some((name.to_string(), value))
                        })
                        .collect();
                    if !zones.is_empty() {
                        let mut sorted = zones.clone();
                        sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
                        results.push(json!({
                            "label": port,
                            "step": e.get("stepId"),
                            "zones": zones.len(),
                            "top": sorted.iter().take(5).map(|(n, v)| json!({ "name": n, "value": v })).collect::<Vec<_>>(),
                            "bottom": sorted.iter().rev().take(5).map(|(n, v)| json!({ "name": n, "value": v })).collect::<Vec<_>>(),
                        }));
                    }
                }
            }
        }
    }
    let area = task.get("area").and_then(|a| a.get("value")).cloned().unwrap_or(Value::Null);
    let period = task.get("time").and_then(|t| t.get("value")).cloned().unwrap_or(Value::Null);
    let assumptions = task
        .get("time")
        .and_then(|t| t.get("status"))
        .and_then(Value::as_str)
        .filter(|s| *s == "assumption")
        .map(|_| vec![format!("the period was assumed")])
        .unwrap_or_default();
    json!({
        "format": "geoharness.report/1",
        "generatedAt": gh_core::now_iso(),
        "title": question,
        "lang": if zh { "zh-CN" } else { "en" },
        "question": question,
        "area": area.get("name").cloned().unwrap_or(Value::Null),
        "period": period,
        "parts": [{
            "label": "",
            "runId": run.get("id"),
            "status": run.get("status"),
            "by": run.get("userId"),
            "createdAt": run.get("createdAt"),
            "steps": evidence.len(),
            "ok": evidence.iter().filter(|e| e.get("status").and_then(Value::as_str) == Some("ok")).count(),
            "failed": evidence.iter().filter(|e| e.get("status").and_then(Value::as_str) == Some("failed")).count(),
        }],
        "results": results,
        "method": method,
        "contributions": contributions,
        "citations": citations,
        "caveats": caveats,
        "assumptions": assumptions,
        "reproducibility": {
            "runs": [{ "id": run.get("id"), "manifest": format!("/api/runs/{}/manifest", run.get("id").and_then(Value::as_str).unwrap_or("")), "plan": run.get("planId") }],
            "software": { "geoharness": env!("CARGO_PKG_VERSION"), "node": "rust" },
        },
    })
}

fn parse_time(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text).ok().map(|at| at.timestamp_millis())
}

/// The report as Markdown: what was asked, how it was answered, what came out,
/// and what to check before quoting it.
pub fn markdown(report: &Value) -> String {
    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", report.get("title").and_then(Value::as_str).unwrap_or("Report")));
    if let Some(area) = report.get("area").and_then(Value::as_str) {
        out.push_str(&format!("- 区域 / Area: {area}\n"));
    }
    if let Some(period) = report.get("period") {
        if !period.is_null() {
            let start = period.get("start").and_then(Value::as_str).unwrap_or("");
            let end = period.get("end").and_then(Value::as_str).unwrap_or("");
            if !start.is_empty() {
                out.push_str(&format!("- 时段 / Period: {start} – {end}\n"));
            }
        }
    }
    out.push_str("\n## 方法 / Method\n\n");
    for m in report.get("method").and_then(Value::as_array).into_iter().flatten() {
        out.push_str(&format!(
            "- {} — {} @ {} · {}\n",
            m.get("step").and_then(Value::as_str).unwrap_or("?"),
            m.get("name").and_then(Value::as_str).unwrap_or("?"),
            m.get("node").and_then(Value::as_str).unwrap_or("?"),
            m.get("status").and_then(Value::as_str).unwrap_or("?")
        ));
    }
    let results = report.get("results").and_then(Value::as_array).cloned().unwrap_or_default();
    if !results.is_empty() {
        out.push_str("\n## 结果 / Results\n\n");
        for r in &results {
            out.push_str(&format!("### {}\n\n", r.get("label").and_then(Value::as_str).unwrap_or("result")));
            for z in r.get("top").and_then(Value::as_array).into_iter().flatten() {
                out.push_str(&format!(
                    "- {}: {}\n",
                    z.get("name").and_then(Value::as_str).unwrap_or("?"),
                    z.get("value").and_then(Value::as_f64).map(|v| format!("{v:.3}")).unwrap_or_else(|| "—".into())
                ));
            }
            out.push('\n');
        }
    }
    out.push_str("\n## 引用 / Citations\n\n");
    for c in report.get("citations").and_then(Value::as_array).into_iter().flatten() {
        out.push_str(&format!(
            "[{}] {} ({}) v{} @ {} — {}\n",
            c.get("n").and_then(Value::as_u64).unwrap_or(0),
            c.get("name").and_then(Value::as_str).unwrap_or("?"),
            c.get("cardId").and_then(Value::as_str).unwrap_or("?"),
            c.get("version").and_then(Value::as_str).unwrap_or("?"),
            c.get("node").and_then(Value::as_str).unwrap_or("?"),
            c.get("license").and_then(Value::as_str).unwrap_or("?")
        ));
    }
    let caveats = report.get("caveats").and_then(Value::as_array).cloned().unwrap_or_default();
    if !caveats.is_empty() {
        out.push_str("\n## 注意事项 / Caveats\n\n");
        for c in caveats {
            if let Some(s) = c.as_str() {
                out.push_str(&format!("- {s}\n"));
            }
        }
    }
    if let Some(run) = report.pointer("/reproducibility/runs/0/id").and_then(Value::as_str) {
        out.push_str(&format!("\n## 复现 / Reproduce\n\n- 运行 / Run: `{run}`\n- 清单 / Manifest: `/api/runs/{run}/manifest`\n"));
    }
    out
}

/// The report as a standalone HTML page — the Markdown with the few characters
/// escaped, headings and list items marked up. No script, no external asset.
pub fn html(report: &Value) -> String {
    let md = markdown(report);
    let mut body = String::new();
    let mut in_list = false;
    for line in md.lines() {
        let esc = line.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        if let Some(title) = esc.strip_prefix("### ") {
            if in_list {
                body.push_str("</ul>\n");
                in_list = false;
            }
            body.push_str(&format!("<h3>{title}</h3>\n"));
        } else if let Some(title) = esc.strip_prefix("## ") {
            if in_list {
                body.push_str("</ul>\n");
                in_list = false;
            }
            body.push_str(&format!("<h2>{title}</h2>\n"));
        } else if let Some(title) = esc.strip_prefix("# ") {
            body.push_str(&format!("<h1>{title}</h1>\n"));
        } else if let Some(item) = esc.strip_prefix("- ") {
            if !in_list {
                body.push_str("<ul>\n");
                in_list = true;
            }
            body.push_str(&format!("<li>{item}</li>\n"));
        } else if esc.trim().is_empty() {
            if in_list {
                body.push_str("</ul>\n");
                in_list = false;
            }
        } else {
            body.push_str(&format!("<p>{esc}</p>\n"));
        }
    }
    if in_list {
        body.push_str("</ul>\n");
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{}</title><style>body{{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;line-height:1.5}}h1,h2,h3{{line-height:1.2}}code{{background:#f2f2f2;padding:0 .2rem}}</style></head><body>{body}</body></html>",
        report.get("title").and_then(Value::as_str).unwrap_or("Report").replace('<', "&lt;")
    )
}

pub fn run_and_plan(store: &Shared, run_id: &str) -> Result<(Value, Value, Value), ApiError> {
    let run = {
        let state = store.lock();
        state
            .extra
            .get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| runs.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(run_id)).cloned())
    };
    let Some(run) = run else {
        return Err(ApiError::not_found("unknown run"));
    };
    let (task, plan) = {
        let state = store.lock();
        let task = state
            .extra
            .get("tasks")
            .and_then(Value::as_array)
            .and_then(|t| t.iter().find(|t| t.get("id") == run.get("taskId")).cloned())
            .unwrap_or(Value::Null);
        let plan = state
            .extra
            .get("plans")
            .and_then(Value::as_array)
            .and_then(|p| p.iter().find(|p| p.get("id") == run.get("planId")).cloned())
            .unwrap_or(Value::Null);
        (task, plan)
    };
    Ok((run, task, plan))
}
