//! The two questions a card page asks before anyone uses a card:
//! what does it look like (a preview), and what could I run it with (a demo).
//!
//! Both are *offers*, not claims: a suggestion is a data card whose output fits
//! the port by kind, shape and meaning — it has not been run against it yet.

use gh_core::User;
use serde_json::{json, Value};

use crate::store::Shared;

/// How one concept stands to another, read from the alias table and the
/// concept graph the catalogue already carries. Only `same` and `narrower`
/// count as a fit: a data card that means something broader does not satisfy a
/// port that asks for something specific.
fn relation(output: &str, wanted: &str, store: &Shared) -> bool {
    if output == wanted || wanted == "*" || wanted.is_empty() {
        return true;
    }
    let a = crate::aliases::canonical(output).unwrap_or(output);
    let b = crate::aliases::canonical(wanted).unwrap_or(wanted);
    if a == b {
        return true;
    }
    if a.starts_with(&format!("{b}.")) {
        return true;
    }
    // The concept graph's `related` edges: a concept listed as related is a
    // neighbour, not a synonym, so it is not a fit for a typed port.
    let state = store.lock();
    let concepts = state
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for concept in &concepts {
        if concept.get("id").and_then(Value::as_str) != Some(b) {
            continue;
        }
        if concept.get("related").and_then(Value::as_array).is_some() {
            return false;
        }
    }
    false
}

fn bbox_of(coverage: Option<&Value>) -> Option<Vec<f64>> {
    coverage
        .and_then(|c| c.get("bbox"))
        .and_then(Value::as_array)
        .filter(|b| b.len() == 4)
        .map(|b| b.iter().filter_map(Value::as_f64).collect())
        .filter(|b: &Vec<f64>| b.len() == 4)
}

/// `GET /api/cards/{id}/demo`: for each input, data cards whose output fits it.
pub fn demo(store: &Shared, card: &Value, viewer: Option<&User>) -> Result<Value, crate::error::ApiError> {
    let ins = card
        .get("invocable")
        .and_then(|i| i.get("inputs"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pool: Vec<Value> = {
        let state = store.lock();
        state
            .cards
            .iter()
            .chain(state.user_cards.iter())
            .filter(|d| d.get("type").and_then(Value::as_str) == Some("data"))
            .filter(|d| {
                d.get("invocable")
                    .and_then(|i| i.get("inputs"))
                    .and_then(Value::as_array)
                    .map(|list| list.is_empty())
                    .unwrap_or(false)
            })
            .cloned()
            .collect()
    };
    let mut inputs = Vec::new();
    for port in &ins {
        let mut hits: Vec<Value> = Vec::new();
        for d in &pool {
            let Some(out) = d
                .get("invocable")
                .and_then(|i| i.get("outputs"))
                .and_then(Value::as_array)
                .and_then(|o| o.first())
            else {
                continue;
            };
            let same_kind = out.get("kind") == port.get("kind");
            if !same_kind {
                continue;
            }
            let geometry_ok = match (
                port.get("geometry").and_then(Value::as_str),
                out.get("geometry").and_then(Value::as_str),
            ) {
                (Some(p), Some(o)) if p != "any" && o != "any" => p == o,
                _ => true,
            };
            if !geometry_ok {
                continue;
            }
            let value_ok = match (
                port.get("valueKind").and_then(Value::as_str),
                out.get("valueKind").and_then(Value::as_str),
            ) {
                (Some(p), Some(o)) => p == o,
                _ => true,
            };
            if !value_ok {
                continue;
            }
            let semantic_ok = match (
                port.get("semantic").and_then(Value::as_str),
                out.get("semantic").and_then(Value::as_str),
            ) {
                (Some(p), Some(o)) if p != "*" => relation(o, p, store),
                _ => true,
            };
            if !semantic_ok {
                continue;
            }
            let coverage = d.pointer("/discoverable/coverage").cloned().unwrap_or(Value::Null);
            let bbox = bbox_of(Some(&coverage));
            let area = bbox
                .as_ref()
                .map(|b| ((b[2] - b[0]) * (b[3] - b[1])).max(1e-6))
                .unwrap_or(1e9);
            let auth = d.pointer("/invocable/auth").and_then(Value::as_str).unwrap_or("");
            let protocol = d
                .pointer("/invocable/binding/protocol")
                .and_then(Value::as_str)
                .unwrap_or("");
            hits.push(json!({
                "id": d.get("id"),
                "name": d.pointer("/discoverable/name"),
                "provider": d.pointer("/discoverable/provider").and_then(|p| p.get("name")),
                "coverage": coverage,
                "live": "offline",
                "license": d.pointer("/discoverable/license"),
                "open": auth == "public",
                "_rank": (if auth == "public" { 1.0 } else { -2.0 })
                    + (if protocol != "catalog" { 4.0 } else { 0.0 })
                    - (area.log10() * 0.3),
            }));
        }
        hits.sort_by(|a, b| b["_rank"].as_f64().unwrap_or(0.0).partial_cmp(&a["_rank"].as_f64().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal));
        for hit in hits.iter_mut() {
            if let Some(map) = hit.as_object_mut() { map.remove("_rank"); }
        }
        let total = hits.len();
        let elsewheres: Vec<Value> = hits
            .iter()
            .filter(|h| pool.iter().any(|d| d.get("id") == h.get("id") && d.pointer("/invocable/binding/protocol").and_then(Value::as_str) == Some("catalog")))
            .take(4)
            .cloned()
            .collect();
        let runnable: Vec<Value> = hits
            .iter()
            .filter(|h| !elsewheres.iter().any(|e| e.get("id") == h.get("id")))
            .take(12)
            .cloned()
            .collect();
        inputs.push(json!({
            "port": port,
            "suggestions": runnable,
            "elsewhere": elsewheres,
            "total": total,
        }));
    }
    // The demo area: where the first suggestion of every input overlaps, kept
    // small so a first run is quick.
    let mut bbox: Option<Vec<f64>> = None;
    for input in &inputs {
        let Some(b) = input
            .pointer("/suggestions/0/coverage/bbox")
            .and_then(Value::as_array)
            .and_then(|b| b.iter().filter_map(Value::as_f64).collect::<Vec<f64>>().into())
        else {
            continue;
        };
        bbox = Some(match bbox {
            Some(current) => vec![
                current[0].max(b[0]),
                current[1].max(b[1]),
                current[2].min(b[2]),
                current[3].min(b[3]),
            ],
            None => b,
        });
    }
    if let Some(b) = &bbox {
        if b[0] >= b[2] || b[1] >= b[3] {
            bbox = None;
        }
    }
    // A global layer is demoed over central Wuhan, where the local layers live.
    let study = vec![114.2, 30.5, 114.4, 30.66];
    if let Some(b) = &bbox {
        if (b[2] - b[0]) * (b[3] - b[1]) > 4.0 {
            bbox = if b[0] <= study[0] && b[1] <= study[1] && b[2] >= study[2] && b[3] >= study[3] {
                Some(study.clone())
            } else {
                None
            };
        }
    }
    let ready = inputs.iter().all(|i| {
        i.get("suggestions")
            .and_then(Value::as_array)
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    });
    let area = bbox.map(|b| {
        json!({
            "bbox": b,
            "name": if b == study { "Central Wuhan" } else { "Demo area" },
        })
    });
    let _ = viewer;
    Ok(json!({
        "card": card.get("id"),
        "inputs": inputs,
        "area": area,
        "ready": ready,
    }))
}

/// `GET /api/cards/{id}/preview`: what the card looks like before anyone runs it.
/// A preview may be stored on the card itself; a data card can additionally be
/// asked to read a small sample from its node.
pub fn preview(store: &Shared, card: &Value) -> Value {
    let mut out = json!({
        "bbox": card.pointer("/discoverable/coverage/bbox").cloned().unwrap_or(Value::Null),
    });
    if let Some(preview) = card.get("preview") {
        if let Some(raster) = preview.get("raster") {
            out["raster"] = raster.clone();
        }
        if let Some(geojson) = preview.get("geojson") {
            out["geojson"] = geojson.clone();
            out["geojsonKind"] = json!("data");
        }
    }
    // A data card bound to a runnable node can be asked for a sample: the table it
    // returns is what the preview shows for tabular data, and it is honestly
    // labelled with where it came from.
    if card.get("type").and_then(Value::as_str) == Some("data") {
        if let Some(skill) = crate::node::skill_of(card) {
            if let Some(node_id) = card
                .pointer("/invocable/binding/uri")
                .and_then(Value::as_str)
                .and_then(|uri| uri.strip_prefix("geomcp://"))
                .and_then(|rest| rest.split_once('/').map(|(n, _)| n.to_string()))
            {
                if let Some(node) = crate::node::find(&node_id) {
                    let call = crate::node::execute(
                        &node,
                        json!({ "skill": skill, "params": {}, "geocards": [card.get("id")] }),
                    );
                    if call.ok {
                        let data = call
                            .result
                            .get("data")
                            .cloned()
                            .unwrap_or_else(|| call.result.clone());
                        let rows = data.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
                        let columns: Vec<String> = data
                            .get("columns")
                            .and_then(Value::as_array)
                            .map(|c| c.iter().filter_map(Value::as_str).map(str::to_string).collect())
                            .filter(|c: &Vec<String>| !c.is_empty())
                            .unwrap_or_else(|| {
                                rows.first()
                                    .and_then(Value::as_object)
                                    .map(|o| o.keys().cloned().collect())
                                    .unwrap_or_default()
                            });
                        out["table"] = json!({
                            "columns": columns,
                            "rows": rows.iter().take(12).map(|row| {
                                columns.iter().map(|k| row.get(k).cloned().unwrap_or(Value::Null)).collect::<Vec<_>>()
                            }).collect::<Vec<_>>(),
                            "total": rows.len(),
                        });
                        out["source"] = json!(format!("{node_id} · {skill}"));
                    }
                }
            }
        }
    }
    let _ = store;
    out
}
