//! A finished run's map result published as a data card.
//!
//! What is published is data: it carries what its values *mean*, never "a map"
//! or "a report" — the planner would take it for one. It also carries where it
//! came from (the run, the steps, the data), because a derived product without
//! its inputs is a number without a story.

use gh_core::{Project, User};
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::store::Shared;

const LICENCES: [&str; 6] = ["CC-BY-4.0", "CC-BY-SA-4.0", "CC0-1.0", "ODbL-1.0", "CC-BY-NC-4.0", "proprietary"];

fn slug(text: &str) -> String {
    let lowered = text.to_lowercase();
    let mut out = String::new();
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').chars().take(40).collect()
}

fn card_of(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

/// `resultGeojson(run)`: the map result — a geojson with numeric values if any,
/// else the last geojson with features.
pub(crate) fn result_geojson(run: &Value) -> Option<(Value, String, String)> {
    let evidence = run.get("evidence").and_then(Value::as_array)?;
    let mut any: Option<(Value, String, String)> = None;
    for e in evidence.iter().rev() {
        if e.get("status").and_then(Value::as_str) != Some("ok") {
            continue;
        }
        if let Some(outputs) = e.get("outputs").and_then(Value::as_object) {
            for (port, value) in outputs {
                let features = value
                    .get("geojson")
                    .and_then(|g| g.get("features"))
                    .and_then(Value::as_array);
                let Some(features) = features else { continue };
                let step = e.get("stepId").and_then(Value::as_str).unwrap_or("").to_string();
                let has_value = features
                    .iter()
                    .any(|f| f.pointer("/properties/value").and_then(Value::as_f64).is_some());
                if has_value {
                    return Some((value.get("geojson").cloned().unwrap_or(Value::Null), step, port.clone()));
                }
                if !features.is_empty() && any.is_none() {
                    any = Some((value.get("geojson").cloned().unwrap_or(Value::Null), step, port.clone()));
                }
            }
        }
    }
    any
}

/// `resultRaster(run)`: a readable raster output of the run, if any. A raster
/// kept on a node (restricted data in another shape) is not here, so it cannot
/// be published from GeoHarness.
pub(crate) fn result_raster(run: &Value) -> Option<(Value, String, String)> {
    let evidence = run.get("evidence").and_then(Value::as_array)?;
    for e in evidence.iter().rev() {
        if e.get("status").and_then(Value::as_str) != Some("ok") {
            continue;
        }
        if let Some(outputs) = e.get("outputs").and_then(Value::as_object) {
            for (port, value) in outputs {
                if value.get("kind").and_then(Value::as_str) != Some("raster") {
                    continue;
                }
                let Some(path) = value.get("path").and_then(Value::as_str) else { continue };
                if !std::path::Path::new(path).is_file() {
                    continue;
                }
                return Some((
                    value.clone(),
                    e.get("stepId").and_then(Value::as_str).unwrap_or("").to_string(),
                    port.clone(),
                ));
            }
        }
    }
    None
}

fn walk_bbox(coords: &Value, w: &mut f64, s: &mut f64, e: &mut f64, n: &mut f64) {
    if let Some(arr) = coords.as_array() {
        if arr.len() >= 2 && arr[0].is_number() && arr[1].is_number() {
            let x = arr[0].as_f64().unwrap_or(0.0);
            let y = arr[1].as_f64().unwrap_or(0.0);
            *w = w.min(x);
            *s = s.min(y);
            *e = e.max(x);
            *n = n.max(y);
        } else {
            for item in arr {
                walk_bbox(item, w, s, e, n);
            }
        }
    }
}

pub fn publish(
    store: &Shared,
    user: &User,
    project: &Project,
    run: &Value,
    body: &Value,
) -> Result<Value, ApiError> {
    let status = run.get("status").and_then(Value::as_str).unwrap_or("");
    if !matches!(status, "succeeded" | "accepted") {
        return Err(ApiError::new(
            409,
            format!("only a finished run can be published (this one is {status})"),
        ));
    }
    let licence = body.get("license").and_then(Value::as_str).unwrap_or("");
    if !LICENCES.contains(&licence) {
        return Err(ApiError::bad_request(format!(
            "choose a licence for the result ({}): reviewers and users need to know what they may do with it",
            LICENCES.join(", ")
        )));
    }
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim().chars().take(100).collect::<String>();
    if name.is_empty() {
        return Err(ApiError::bad_request("a name is required"));
    }
    let vector = result_geojson(run);
    let has_vector = vector
        .as_ref()
        .map(|(geojson, _, _)| geojson.get("features").and_then(Value::as_array).map(|f| !f.is_empty()).unwrap_or(false))
        .unwrap_or(false);
    if !has_vector {
        if result_raster(run).is_some() {
            return publish_raster(store, user, project, run, body);
        }
        return Err(ApiError::new(409, "this run has no map or raster result to publish (no output with features or raster pixels)"));
    }
    let (geojson, step_id, port) = vector.expect("checked above");
    let features = geojson.get("features").and_then(Value::as_array).cloned().unwrap_or_default();
    let run_id = run.get("id").and_then(Value::as_str).unwrap_or("");
    let run_suffix: String = run_id.chars().rev().take(6).collect::<String>().chars().rev().collect();
    // A name with no latin letters still needs a file and a card id.
    let base_slug = slug(&name);
    let base_slug = if base_slug.is_empty() { "result".to_string() } else { base_slug };
    let card_id = format!("gc:data/result.{base_slug}-{run_suffix}");
    if let Some(existing) = card_of(store, &card_id) {
        let owner = {
            let state = store.lock();
            state.ownership.get(&card_id).map(|o| o.user_id.clone())
        };
        if owner.as_deref() != Some(user.id.as_str()) {
            return Err(ApiError::new(409, format!("{card_id} exists; choose another name")));
        }
        let _ = existing;
    }
    // Compute extent and geometry family from the result itself.
    let mut w = 180.0_f64;
    let mut s = 90.0_f64;
    let mut e = -180.0_f64;
    let mut n = -90.0_f64;
    let mut family = "Polygon".to_string();
    for feature in &features {
        if let Some(coords) = feature.pointer("/geometry/coordinates") {
            walk_bbox(coords, &mut w, &mut s, &mut e, &mut n);
        }
        if let Some(kind) = feature.pointer("/geometry/type").and_then(Value::as_str) {
            if family == "Polygon" {
                family = kind.to_string();
            }
        }
    }
    let geometry = if family.contains("Point") {
        "point"
    } else if family.contains("Line") {
        "line"
    } else {
        "polygon"
    };
    let task = {
        let state = store.lock();
        state
            .extra
            .get("tasks")
            .and_then(Value::as_array)
            .and_then(|t| t.iter().find(|t| t.get("id") == run.get("taskId")).cloned())
            .unwrap_or(Value::Null)
    };
    let task_concept = task.get("goal").and_then(|g| g.get("value")).and_then(Value::as_str).unwrap_or("");
    let concept = body
        .get("concept")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            if task_concept.is_empty() { None } else { Some(task_concept.to_string()) }
        })
        .unwrap_or_else(|| "indicator.value".into());
    // Published values are data, not a cartography step.
    let meaning = if concept.starts_with("cartography.") || concept.starts_with("report.") {
        task.get("outputs")
            .and_then(|o| o.get("value"))
            .and_then(Value::as_array)
            .and_then(|list| {
                list.iter()
                    .filter_map(|o| o.get("semantic").and_then(Value::as_str))
                    .find(|sem| !sem.starts_with("cartography.") && !sem.starts_with("report."))
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "indicator.value".into())
    } else {
        concept
    };
    // Lineage: the steps and data the run used.
    let evidence = run.get("evidence").and_then(Value::as_array).cloned().unwrap_or_default();
    let steps: Vec<String> = evidence
        .iter()
        .filter_map(|ev| ev.get("stepId").and_then(Value::as_str).map(str::to_string))
        .collect();
    let data_ids: Vec<String> = {
        let mut ids: Vec<String> = evidence
            .iter()
            .filter_map(|ev| {
                let card = card_of(store, ev.get("cardId").and_then(Value::as_str).unwrap_or(""))?;
                if card.get("type").and_then(Value::as_str) == Some("data") {
                    card.get("id").and_then(Value::as_str).map(str::to_string)
                } else {
                    None
                }
            })
            .collect();
        ids.dedup();
        ids
    };
    let mut warnings: Vec<String> = Vec::new();
    let restricted: Vec<String> = data_ids
        .iter()
        .filter_map(|id| card_of(store, id))
        .filter_map(|c| {
            let license = c.pointer("/discoverable/license").and_then(Value::as_str).unwrap_or("not stated").to_string();
            if license.contains("NC") || license.contains("proprietary") || license.contains("not stated") || license.contains("private") {
                Some(format!(
                    "{}: {license}",
                    c.get("id").and_then(Value::as_str).unwrap_or("?")
                ))
            } else {
                None
            }
        })
        .collect();
    if !restricted.is_empty() && (licence.starts_with("CC0") || licence.starts_with("CC-BY-4") || licence.starts_with("CC-BY-SA") || licence.starts_with("ODbL")) {
        warnings.push(format!(
            "inputs with restrictive or unknown licences ({}) may not allow {licence}; reviewers will check",
            restricted.join("; ")
        ));
    }
    let private_inputs: Vec<String> = data_ids
        .iter()
        .filter_map(|id| card_of(store, id))
        .filter(|c| c.pointer("/extensions/workspace").is_some())
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    if !private_inputs.is_empty() {
        warnings.push(format!(
            "made with private data from a local workspace ({}): publishing shares the derived result, not those files",
            private_inputs.join(", ")
        ));
    }
    // Store the published result.
    let file = format!("{}-{}.geojson", base_slug, run_suffix.to_lowercase());
    let dir = crate::files::data_dir().join("published");
    std::fs::create_dir_all(&dir).map_err(|err| ApiError::new(500, err.to_string()))?;
    std::fs::write(dir.join(&file), serde_json::to_vec(&geojson).unwrap_or_default())
        .map_err(|err| ApiError::new(500, err.to_string()))?;
    let time = task.get("time").and_then(|t| t.get("value")).cloned().unwrap_or(Value::Null);
    let report_url = format!("/api/runs/{run_id}/report?format=html");
    let description = body.get("description").and_then(Value::as_str).unwrap_or("").trim();
    let name_zh = body.get("nameZh").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&name);
    let card = json!({
        "id": card_id,
        "version": "1.0.0",
        "type": "data",
        "source": "local",
        "status": "review",
        "extensions": {
            "published": { "file": file, "run": run_id, "step": step_id, "port": port, "by": user.id, "at": gh_core::now_iso() },
            "provenance": {
                "run": run_id,
                "plan": run.get("planId"),
                "task": run.get("taskId"),
                "report": report_url,
                "manifest": format!("/api/runs/{run_id}/manifest"),
                "steps": steps,
                "data": data_ids,
            },
        },
        "evaluation": { "ratings": 0, "runs": 0 },
        "discoverable": {
            "name": { "en": name.clone(), "zh-CN": name_zh },
            "summary": {
                "en": format!("{}Result of GeoHarness run {run_id}: {} {geometry} features, made with {} steps from {} data sources.", if description.is_empty() { String::new() } else { format!("{description} ") }, features.len(), steps.len(), data_ids.len()),
                "zh-CN": format!("{}GeoHarness 运行 {run_id} 的结果：{} 个要素，由 {} 个步骤、{} 个数据源生成。", if description.is_empty() { String::new() } else { format!("{description} ") }, features.len(), steps.len(), data_ids.len()),
            },
            "topics": ["result"],
            "concepts": [meaning],
            "keywords": ["result", "成果"],
            "coverage": {
                "bbox": [w, s, e, n],
                "temporal": if time.get("start").is_some() { json!({ "start": time.get("start"), "end": time.get("end").or_else(|| time.get("start")) }) } else { Value::Null },
            },
            "provider": { "id": user.id, "name": user.name, "node": "geoharness" },
            "license": licence,
        },
        "invocable": {
            "binding": { "protocol": "local", "uri": format!("result:{file}") },
            "auth": "public",
            "inputs": [],
            "params": [],
            "outputs": [{
                "required": true, "name": "features", "kind": "vector",
                "geometry": geometry, "crs": "EPSG:4326", "semantic": meaning,
                "valueKind": if features.iter().any(|f| f.pointer("/properties/value").and_then(Value::as_f64).is_some()) { "continuous" } else { "none" },
            }],
        },
        "composable": { "outputSemantics": meaning, "crsBehavior": "preserve", "preconditions": [], "postconditions": [] },
        "verifiable": {
            "applicability": {
                "en": "As made by the run; see its report for the method, inputs and caveats",
                "zh-CN": "由运行生成；方法、输入与注意事项见报告",
            },
            "qualityCriteria": [],
            "referenceCases": [],
            "reports": [{ "title": format!("GeoHarness run report {run_id}"), "uri": report_url }],
        },
        "level": 2,
    });
    let id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let registry = match crate::registry::submit_for_review(&card) {
        Ok(_) => "pending in the GeoNexus registry".to_string(),
        Err(error) => format!("registry not reachable ({error}); the card waits in GeoHarness's review queue"),
    };
    let mut state = store.lock();
    state.user_cards.retain(|c| c.get("id").and_then(Value::as_str) != Some(id.as_str()));
    state.user_cards.push(card.clone());
    state.ownership.insert(
        id,
        gh_store::Ownership {
            user_id: user.id.clone(),
            project_id: project.id.clone(),
        },
    );
    store.save(&state)?;
    Ok(json!({
        "card": card,
        "registry": registry,
        "warnings": warnings,
    }))
}

/// Publish a run's raster output as a local data card. The file is copied into
/// `data/published/` with its CRS; a read of the card crops it with `rasterio`
/// later, just like a raster upload.
fn publish_raster(
    store: &Shared,
    user: &User,
    project: &Project,
    run: &Value,
    body: &Value,
) -> Result<Value, ApiError> {
    let licence = body.get("license").and_then(Value::as_str).unwrap_or("");
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim().chars().take(100).collect::<String>();
    let Some((artifact, step_id, port)) = result_raster(run) else {
        return Err(ApiError::new(409, "this run has no raster result to publish"));
    };
    let run_id = run.get("id").and_then(Value::as_str).unwrap_or("");
    let run_suffix: String = run_id.chars().rev().take(6).collect::<String>().chars().rev().collect();
    let base_slug = slug(&name);
    let base_slug = if base_slug.is_empty() { "result".to_string() } else { base_slug };
    let card_id = format!("gc:data/result.{base_slug}-{run_suffix}");
    if let Some(_existing) = card_of(store, &card_id) {
        let owner = {
            let state = store.lock();
            state.ownership.get(&card_id).map(|o| o.user_id.clone())
        };
        if owner.as_deref() != Some(user.id.as_str()) {
            return Err(ApiError::new(409, format!("{card_id} exists; choose another name")));
        }
    }
    let dir = crate::files::data_dir().join("published");
    std::fs::create_dir_all(&dir).map_err(|error| ApiError::new(500, error.to_string()))?;
    let file = format!("{base_slug}-{}.tif", run_suffix.to_lowercase());
    let source = artifact.get("path").and_then(Value::as_str).unwrap_or("");
    std::fs::copy(source, dir.join(&file)).map_err(|error| {
        ApiError::new(500, format!("the raster result could not be copied: {error}"))
    })?;
    let info = match crate::raster::inspect(&dir.join(&file)) {
        Ok(info) => info,
        Err(error) => {
            let _ = std::fs::remove_file(dir.join(&file));
            return Err(ApiError::new(409, format!("the raster result is not readable: {error}")));
        }
    };
    let width = info.get("width").and_then(Value::as_u64).unwrap_or(0);
    let height = info.get("height").and_then(Value::as_u64).unwrap_or(0);
    let bands = info.get("bands").and_then(Value::as_u64).unwrap_or(0);
    let dtype = info.get("dtype").and_then(Value::as_str).unwrap_or("unknown");
    let crs = info.get("crs").and_then(Value::as_str).unwrap_or("").to_string();
    let bbox = info.get("bbox").cloned().unwrap_or(Value::Null);
    let resolution = info.get("resolution").cloned().unwrap_or(Value::Null);
    let evidence = run.get("evidence").and_then(Value::as_array).cloned().unwrap_or_default();
    let steps: Vec<String> = evidence
        .iter()
        .filter_map(|ev| ev.get("stepId").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut data_ids: Vec<String> = evidence
        .iter()
        .filter_map(|ev| {
            let card = card_of(store, ev.get("cardId").and_then(Value::as_str).unwrap_or(""))?;
            (card.get("type").and_then(Value::as_str) == Some("data"))
                .then(|| card.get("id").and_then(Value::as_str).map(str::to_string))
                .flatten()
        })
        .collect();
    data_ids.dedup();
    let task = {
        let state = store.lock();
        state
            .extra
            .get("tasks")
            .and_then(Value::as_array)
            .and_then(|t| t.iter().find(|t| t.get("id") == run.get("taskId")).cloned())
            .unwrap_or(Value::Null)
    };
    let task_concept = task.get("goal").and_then(|g| g.get("value")).and_then(Value::as_str).unwrap_or("");
    let concept = body
        .get("concept")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| (!task_concept.is_empty()).then(|| task_concept.to_string()))
        .unwrap_or_else(|| "indicator.value".into());
    let meaning = if concept.starts_with("cartography.") || concept.starts_with("report.") {
        "indicator.value".to_string()
    } else {
        concept
    };
    let mut warnings: Vec<String> = Vec::new();
    let private_inputs: Vec<String> = data_ids
        .iter()
        .filter_map(|id| card_of(store, id))
        .filter(|c| c.pointer("/extensions/workspace").is_some())
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    if !private_inputs.is_empty() {
        warnings.push(format!(
            "made with private data from a local workspace ({}): publishing shares the derived result, not those files",
            private_inputs.join(", ")
        ));
    }
    let time = task.get("time").and_then(|t| t.get("value")).cloned().unwrap_or(Value::Null);
    let report_url = format!("/api/runs/{run_id}/report?format=html");
    let description = body.get("description").and_then(Value::as_str).unwrap_or("").trim();
    let name_zh = body.get("nameZh").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&name);
    let value_kind = body
        .get("valueKind")
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "boolean" | "categorical" | "continuous" | "count" | "density" | "ratio"))
        .unwrap_or_else(|| crate::raster::value_kind(&meaning));
    let card = json!({
        "id": card_id,
        "version": "1.0.0",
        "type": "data",
        "source": "local",
        "status": "review",
        "extensions": {
            "published": { "file": file, "run": run_id, "step": step_id, "port": port, "by": user.id, "at": gh_core::now_iso(), "kind": "raster" },
            "provenance": {
                "run": run_id,
                "plan": run.get("planId"),
                "task": run.get("taskId"),
                "report": report_url,
                "manifest": format!("/api/runs/{run_id}/manifest"),
                "steps": steps,
                "data": data_ids,
            },
        },
        "evaluation": { "ratings": 0, "runs": 0 },
        "discoverable": {
            "name": { "en": name.clone(), "zh-CN": name_zh },
            "summary": {
                "en": format!("{}Result of GeoHarness run {run_id}: a {width}×{height} GeoTIFF with {bands} band{}, {dtype}, {crs}, made with {} steps from {} data sources.", if description.is_empty() { String::new() } else { format!("{description} ") }, if bands == 1 { "" } else { "s" }, steps.len(), data_ids.len()),
                "zh-CN": format!("{}GeoHarness 运行 {run_id} 的结果：{width}×{height} GeoTIFF，{} 个波段，由 {} 个步骤、{} 个数据源生成。", if description.is_empty() { String::new() } else { format!("{description} ") }, bands, steps.len(), data_ids.len()),
            },
            "topics": ["result", "raster"],
            "concepts": [meaning],
            "keywords": ["result", "成果", "raster", "栅格"],
            "coverage": {
                "bbox": bbox,
                "description": { "en": "The result raster's extent", "zh-CN": "结果栅格的范围" },
                "temporal": if time.get("start").is_some() { json!({ "start": time.get("start"), "end": time.get("end").or_else(|| time.get("start")) }) } else { Value::Null },
            },
            "provider": { "id": user.id, "name": user.name, "node": "geoharness" },
            "license": licence,
        },
        "invocable": {
            "binding": { "protocol": "local", "uri": format!("result:{file}") },
            "auth": "public",
            "inputs": [],
            "params": [],
            "outputs": [{
                "required": true, "name": "raster", "kind": "raster",
                "crs": crs, "semantic": meaning, "valueKind": value_kind,
                "resolution": resolution,
            }],
        },
        "composable": { "outputSemantics": meaning, "crsBehavior": "preserve", "preconditions": [], "postconditions": [] },
        "verifiable": {
            "applicability": {
                "en": "As made by the run; see its report for the method, inputs and caveats",
                "zh-CN": "由运行生成；方法、输入与注意事项见报告",
            },
            "qualityCriteria": [],
            "referenceCases": [],
            "reports": [{ "title": format!("GeoHarness run report {run_id}"), "uri": report_url }],
        },
        "level": 2,
    });
    let id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let registry = match crate::registry::submit_for_review(&card) {
        Ok(_) => "pending in the GeoNexus registry".to_string(),
        Err(error) => format!("registry not reachable ({error}); the card waits in GeoHarness's review queue"),
    };
    let mut state = store.lock();
    state.user_cards.retain(|c| c.get("id").and_then(Value::as_str) != Some(id.as_str()));
    state.user_cards.push(card.clone());
    state.ownership.insert(
        id,
        gh_store::Ownership { user_id: user.id.clone(), project_id: project.id.clone() },
    );
    store.save(&state)?;
    Ok(json!({ "card": card, "registry": registry, "warnings": warnings }))
}
