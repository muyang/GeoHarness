//! The two readable artifacts of a run: its manifest (what exactly ran, with
//! which versions) and its report (what it found, with where each part came
//! from). Both are built from evidence — a value is only claimed if a step
//! produced it.

use std::collections::HashMap;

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
fn localized_card_name(store: &Shared, id: &str, zh: bool) -> String {
    card_of(store, id)
        .and_then(|c| {
            c.pointer(if zh { "/discoverable/name/zh-CN" } else { "/discoverable/name/en" })
                .or_else(|| c.pointer("/discoverable/name/en"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| id.to_string())
}

/// The movement history of a run as the report shows it: which values crossed
/// which nodes and why, what was read where it lives, and what stayed behind.
/// Mirrors the `flows`, `inPlace` and `kept` fields the TypeScript report draws
/// from `evidence.movement`.
fn movement_sections(store: &Shared, evidence: &[Value], zh: bool) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    #[derive(Default)]
    struct Flow {
        from: String,
        to: String,
        items: u64,
        what: Vec<String>,
        basis: Vec<String>,
        policy: Option<String>,
        grants: Vec<String>,
    }
    #[derive(Default)]
    struct Place {
        node: String,
        what: Vec<String>,
        steps: Vec<String>,
        instead_of: Vec<String>,
    }
    #[derive(Default)]
    struct Kept {
        node: String,
        steps: Vec<String>,
    }
    let mut flows: Vec<Flow> = Vec::new();
    let mut places: Vec<Place> = Vec::new();
    let mut kept: Vec<Kept> = Vec::new();
    for e in evidence {
        if e.get("status").and_then(Value::as_str) == Some("standby")
            || e.get("cachedFrom").is_some()
        {
            continue;
        }
        let Some(mv) = e.get("movement") else { continue };
        let step = e.get("stepId").and_then(Value::as_str).unwrap_or("");
        let node = e.get("nodeId").and_then(Value::as_str).unwrap_or("");
        for m in mv.get("moves").and_then(Value::as_array).into_iter().flatten() {
            let from = m.get("from").and_then(Value::as_str).unwrap_or("");
            let to = m.get("to").and_then(Value::as_str).unwrap_or("");
            if from.is_empty() || to.is_empty() || from == to {
                continue;
            }
            let basis = m.get("basis").and_then(Value::as_str).unwrap_or("");
            let policy = m.get("policy").and_then(Value::as_str).map(str::to_string);
            let what = if let Some(card_id) = m.get("cardId").and_then(Value::as_str) {
                localized_card_name(store, card_id, zh)
            } else {
                m.get("label")
                    .or_else(|| m.get("what"))
                    .and_then(Value::as_str)
                    .unwrap_or("data")
                    .to_string()
            };
            let found = flows
                .iter_mut()
                .find(|f| f.from == from && f.to == to && f.basis.contains(&basis.to_string()) && f.policy == policy);
            let f = match found {
                Some(f) => f,
                None => {
                    flows.push(Flow {
                        from: from.to_string(),
                        to: to.to_string(),
                        items: 0,
                        what: Vec::new(),
                        basis: vec![basis.to_string()],
                        policy: policy.clone(),
                        grants: Vec::new(),
                    });
                    flows.last_mut().expect("just pushed")
                }
            };
            f.items += 1;
            if !f.what.contains(&what) {
                f.what.push(what);
            }
            if let Some(g) = m.get("grant").and_then(Value::as_str) {
                if !f.grants.contains(&g.to_string()) {
                    f.grants.push(g.to_string());
                }
            }
        }
        if let Some(in_place) = mv.get("inPlace").and_then(Value::as_array) {
            if !in_place.is_empty() {
                let place = match places.iter_mut().find(|p| p.node == node) {
                    Some(p) => p,
                    None => {
                        places.push(Place { node: node.to_string(), ..Place::default() });
                        places.last_mut().expect("just pushed")
                    }
                };
                for id in in_place {
                    let id = id
                        .as_str()
                        .or_else(|| id.get("id").and_then(Value::as_str))
                        .unwrap_or("");
                    if id.is_empty() {
                        continue;
                    }
                    let name = localized_card_name(store, id, zh);
                    if !place.what.contains(&name) {
                        place.what.push(name);
                    }
                }
                if !place.steps.contains(&step.to_string()) {
                    place.steps.push(step.to_string());
                }
                if let Some(planned) = mv.get("planned").and_then(Value::as_str) {
                    if !place.instead_of.contains(&planned.to_string()) {
                        place.instead_of.push(planned.to_string());
                    }
                }
            }
        }
        if mv.get("kept").and_then(Value::as_bool) == Some(true) {
            let item = match kept.iter_mut().find(|k| k.node == node) {
                Some(item) => item,
                None => {
                    kept.push(Kept { node: node.to_string(), steps: Vec::new() });
                    kept.last_mut().expect("just pushed")
                }
            };
            if !item.steps.contains(&step.to_string()) {
                item.steps.push(step.to_string());
            }
        }
    }
    let flows = flows
        .into_iter()
        .map(|f| {
            let mut out = json!({
                "from": f.from, "to": f.to, "items": f.items, "what": f.what, "basis": f.basis,
            });
            if let Some(policy) = f.policy {
                out["policy"] = json!(policy);
            }
            if !f.grants.is_empty() {
                out["grants"] = json!(f.grants);
            }
            out
        })
        .collect();
    let places = places
        .into_iter()
        .map(|p| json!({ "node": p.node, "what": p.what, "steps": p.steps, "insteadOf": p.instead_of }))
        .collect();
    let kept = kept
        .into_iter()
        .map(|k| json!({ "node": k.node, "steps": k.steps }))
        .collect();
    (flows, places, kept)
}

/// The published case a task is reproducing, when it names one. A report can
/// be read without the Workbench, so the source stays with it: the story title,
/// the recipe id and the baseline it is being compared with.
fn case_provenance(store: &Shared, task: &Value, zh: bool) -> Option<Value> {
    let case_id = task.get("caseId").and_then(Value::as_str)?;
    if let Some(package) = crate::case_packages::find(case_id) {
        let title = if zh {
            package.manifest.get("title").and_then(Value::as_str)
        } else {
            package.manifest.pointer("/en/title").and_then(Value::as_str)
        }
        .or_else(|| package.manifest.get("title").and_then(Value::as_str))
        .unwrap_or(&package.slug);
        return Some(json!({
            "kind": "package",
            "id": package.slug,
            "packageId": package.package_id(),
            "title": title,
            "schemaVersion": package.manifest.get("schema_version"),
            "storyVersion": package.story_version(),
            "trust": package.manifest.get("trust"),
            "baseline": package.baseline.get("summary"),
            "baselineAt": package.baseline.get("at"),
        }));
    }
    let card = {
        let state = store.lock();
        state
            .user_cards
            .iter()
            .find(|card| card.get("id").and_then(Value::as_str) == Some(case_id))
            .cloned()
    }?;
    let name = card
        .pointer(if zh { "/discoverable/name/zh-CN" } else { "/discoverable/name/en" })
        .or_else(|| card.pointer("/discoverable/name/zh-CN"))
        .or_else(|| card.pointer("/discoverable/name/en"))
        .and_then(Value::as_str)
        .unwrap_or(case_id);
    Some(json!({
        "kind": "workflow",
        "id": case_id,
        "title": name,
        "runId": card.pointer("/extensions/case/runId"),
    }))
}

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
    let (flows, in_place, kept) = movement_sections(store, &evidence, zh);
    let area = task.get("area").and_then(|a| a.get("value")).cloned().unwrap_or(Value::Null);
    let period = task.get("time").and_then(|t| t.get("value")).cloned().unwrap_or(Value::Null);
    let assumptions = task
        .get("time")
        .and_then(|t| t.get("status"))
        .and_then(Value::as_str)
        .filter(|s| *s == "assumption")
        .map(|_| vec![format!("the period was assumed")])
        .unwrap_or_default();
    let mut out = json!({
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
        "flows": flows,
    });
    if let Some(case) = case_provenance(store, task, zh) {
        out["case"] = case;
    }
    if !in_place.is_empty() {
        out["inPlace"] = Value::Array(in_place);
    }
    if !kept.is_empty() {
        out["kept"] = Value::Array(kept);
    }
    out
}

/// A report over several part runs: each part is reported on the same terms as
/// a single run, then their methods, results, contributions and citations are
/// combined. This is the board report before a merge exists (and the part view
/// behind a merged report).
pub fn combined(
    store: &Shared,
    root: &Value,
    task: &Value,
    lang: &str,
    parts: &[(Value, String)],
) -> Result<Value, ApiError> {
    let zh = lang.starts_with("zh");
    let mut base: Option<Value> = None;
    let mut parts_out: Vec<Value> = Vec::new();
    let mut method: Vec<Value> = Vec::new();
    let mut results: Vec<Value> = Vec::new();
    let mut contributions: Vec<Value> = Vec::new();
    let mut citations: Vec<Value> = Vec::new();
    let mut caveats: Vec<String> = Vec::new();
    let mut assumptions: Vec<String> = Vec::new();
    let mut runs_out: Vec<Value> = Vec::new();
    let mut evidence_all: Vec<Value> = Vec::new();
    let names: HashMap<String, String> = {
        let state = store.lock();
        state.users.iter().map(|u| (u.id.clone(), u.name.clone())).collect()
    };
    for (index, (run, label)) in parts.iter().enumerate() {
        if let Some(evidence) = run.get("evidence").and_then(Value::as_array) {
            evidence_all.extend(evidence.iter().cloned());
        }
        let one = report(store, run, task, lang);
        if index == 0 {
            base = Some(one.clone());
        }
        if let Some(mut entry) = one.pointer("/parts/0").cloned() {
            entry["label"] = json!(label);
            if let Some(user) = run.get("userId").and_then(Value::as_str) {
                if let Some(name) = names.get(user) {
                    entry["by"] = json!(name);
                }
            }
            parts_out.push(entry);
        }
        // Citations are numbered per report; remap every method reference into
        // the combined numbering by the card id.
        let mut remap: HashMap<u64, u64> = HashMap::new();
        for citation in one.get("citations").and_then(Value::as_array).into_iter().flatten() {
            let old = citation.get("n").and_then(Value::as_u64).unwrap_or(0);
            let card_id = citation.get("cardId").and_then(Value::as_str).unwrap_or("");
            let new = if let Some(found) = citations.iter().find(|c| c.get("cardId").and_then(Value::as_str) == Some(card_id)) {
                found.get("n").and_then(Value::as_u64).unwrap_or(0)
            } else {
                let mut copy = citation.clone();
                let n = citations.len() as u64 + 1;
                copy["n"] = json!(n);
                citations.push(copy);
                n
            };
            remap.insert(old, new);
        }
        for m in one.get("method").and_then(Value::as_array).into_iter().flatten() {
            let mut entry = m.clone();
            if parts.len() > 1 {
                if let Some(step) = entry.get("step").and_then(Value::as_str).map(str::to_string) {
                    entry["step"] = json!(format!("{label}:{step}"));
                }
            }
            entry["part"] = json!(label);
            let mut cites: Vec<Value> = entry
                .get("cites")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_u64)
                        .filter_map(|n| remap.get(&n).copied())
                        .map(|n| json!(n))
                        .collect()
                })
                .unwrap_or_default();
            if parts.len() > 1 && cites.is_empty() {
                if let Some(card) = entry.get("card").and_then(Value::as_str) {
                    let card_id = card.split('@').next().unwrap_or(card);
                    if let Some(found) = citations.iter().find(|c| c.get("cardId").and_then(Value::as_str) == Some(card_id)) {
                        if let Some(n) = found.get("n").and_then(Value::as_u64) {
                            cites.push(json!(n));
                        }
                    }
                }
            }
            entry["cites"] = Value::Array(cites);
            method.push(entry);
        }
        for r in one.get("results").and_then(Value::as_array).into_iter().flatten() {
            let mut entry = r.clone();
            let original = entry.get("label").and_then(Value::as_str).unwrap_or("result").to_string();
            entry["part"] = json!(label);
            if !label.is_empty() {
                entry["label"] = json!(if parts.len() > 1 { format!("{label} · {original}") } else { label.clone() });
            }
            if original != "result" && !label.is_empty() {
                entry["port"] = json!(original);
            }
            results.push(entry);
        }
        for contribution in one.get("contributions").and_then(Value::as_array).into_iter().flatten() {
            let node = contribution.get("node").cloned().unwrap_or(Value::Null);
            if let Some(existing) = contributions.iter_mut().find(|c| c.get("node") == Some(&node)) {
                for key in ["cards", "steps"] {
                    let incoming: Vec<Value> = contribution.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
                    let list = existing.get_mut(key).and_then(Value::as_array_mut);
                    if let Some(list) = list {
                        for item in incoming {
                            if !list.contains(&item) {
                                list.push(item);
                            }
                        }
                    }
                }
                let produced = contribution.get("outputs").and_then(Value::as_u64).unwrap_or(0);
                let total = existing.get("outputs").and_then(Value::as_u64).unwrap_or(0) + produced;
                existing["outputs"] = json!(total);
            } else {
                contributions.push(contribution.clone());
            }
        }
        for caveat in one.get("caveats").and_then(Value::as_array).into_iter().flatten() {
            if let Some(text) = caveat.as_str() {
                let line = if label.is_empty() { text.to_string() } else { format!("{label} · {text}") };
                if !caveats.contains(&line) {
                    caveats.push(line);
                }
            }
        }
        for assumption in one.get("assumptions").and_then(Value::as_array).into_iter().flatten() {
            if let Some(text) = assumption.as_str() {
                if !assumptions.contains(&text.to_string()) {
                    assumptions.push(text.to_string());
                }
            }
        }
        for run_entry in one.get("reproducibility").and_then(|r| r.get("runs")).and_then(Value::as_array).into_iter().flatten() {
            runs_out.push(run_entry.clone());
        }
    }
    let Some(mut out) = base else {
        return Err(ApiError::new(409, "nothing has run yet"));
    };
    out["generatedAt"] = json!(gh_core::now_iso());
    if let Some(title) = root.get("title").and_then(Value::as_str) {
        out["title"] = json!(title);
    }
    out["parts"] = Value::Array(parts_out);
    out["method"] = Value::Array(method);
    out["results"] = Value::Array(results);
    out["contributions"] = Value::Array(contributions);
    out["citations"] = Value::Array(citations);
    out["caveats"] = Value::Array(caveats.into_iter().map(Value::String).collect());
    out["assumptions"] = Value::Array(assumptions.into_iter().map(Value::String).collect());
    let (flows, in_place, kept) = movement_sections(store, &evidence_all, zh);
    out["flows"] = Value::Array(flows);
    if !in_place.is_empty() {
        out["inPlace"] = Value::Array(in_place);
    }
    if !kept.is_empty() {
        out["kept"] = Value::Array(kept);
    }
    out["reproducibility"]["runs"] = Value::Array(runs_out);
    Ok(out)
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
    if let Some(case) = report.get("case") {
        if let Some(title) = case.get("title").and_then(Value::as_str) {
            let id = case.get("id").and_then(Value::as_str).unwrap_or("");
            out.push_str(&format!("- 案例 / Case: {title} ({id})\n"));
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
    let flows = report.get("flows").and_then(Value::as_array).cloned().unwrap_or_default();
    let places = report.get("inPlace").and_then(Value::as_array).cloned().unwrap_or_default();
    let kept = report.get("kept").and_then(Value::as_array).cloned().unwrap_or_default();
    if !flows.is_empty() || !places.is_empty() || !kept.is_empty() {
        out.push_str("\n## 移动 / Movement\n\n");
        if !flows.is_empty() {
            out.push_str("| From | To | What | Policy | Basis |\n|---|---|---|---|---|\n");
            for f in &flows {
                let what = f.get("what").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default();
                let basis = f.get("basis").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("; ")).unwrap_or_default();
                out.push_str(&format!(
                    "| {} | {} | {} | {} | {} |\n",
                    f.get("from").and_then(Value::as_str).unwrap_or("?"),
                    f.get("to").and_then(Value::as_str).unwrap_or("?"),
                    what,
                    f.get("policy").and_then(Value::as_str).unwrap_or(""),
                    basis,
                ));
            }
        }
        for x in &places {
            out.push_str(&format!(
                "- **Did not move** — {}: read where it is, on {}{} (steps {}).\n",
                x.get("what").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
                x.get("node").and_then(Value::as_str).unwrap_or("?"),
                x.get("insteadOf").and_then(Value::as_array).map(|l| {
                    let v: Vec<&str> = l.iter().filter_map(Value::as_str).collect();
                    if v.is_empty() { String::new() } else { format!("; the operator ran there instead of on {}", v.join(", ")) }
                }).unwrap_or_default(),
                x.get("steps").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
            ));
        }
        for x in &kept {
            out.push_str(&format!(
                "- **Kept on its node** — the output of {} stayed on {} and is not in this report.\n",
                x.get("steps").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
                x.get("node").and_then(Value::as_str).unwrap_or("?"),
            ));
        }
        if flows.iter().any(|f| f.get("basis").and_then(Value::as_array).map(|b| !b.is_empty()).unwrap_or(false)) {
            out.push_str("\nGeoHarness relays every transfer; nodes do not call each other. Data whose policy does not allow a move is not moved: the operator runs on the node that holds it, and only figures per zone come back.\n");
        }
        out.push('\n');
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
    let assumptions = report.get("assumptions").and_then(Value::as_array).cloned().unwrap_or_default();
    if !assumptions.is_empty() {
        out.push_str("\n## 假设 / Assumptions\n\n");
        for assumption in assumptions {
            if let Some(text) = assumption.as_str() {
                out.push_str(&format!("- {text}\n"));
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
