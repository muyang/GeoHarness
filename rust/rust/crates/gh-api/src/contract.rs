//! The contract half of plan validation, and the repairs that follow from it.
//!
//! Structural validation (does the card exist, are the ports there and wired)
//! lives in `validator.rs`. What is checked here is whether the *values* that
//! flow along those wires are compatible:
//!
//! * **CRS**: a consumer that requires `EPSG:3857` cannot read a producer that
//!   emits `EPSG:4326`;
//! * **resolution**: two rasters at 100 m and 1 km cannot be combined cell by
//!   cell without saying which grid wins;
//! * **temporal**: a card covering 2020 cannot answer a question about 2026.
//!
//! Each issue carries the step that would fix it, so `repair()` can insert a
//! reproject or an align step rather than leaving the planner to guess. The
//! repair only ever *inserts* the rule cards the deployment actually has: a fix
//! naming a card that is not in the catalogue would be a fix that cannot run.

use serde_json::{json, Value};

use crate::executor::{parse_ref, InputRef};

pub const REPROJECT: &str = "gc:operator/reproject";
pub const ALIGN: &str = "gc:operator/raster-align";

fn card_of<'a>(cards: &'a [Value], id: &str) -> Option<&'a Value> {
    cards
        .iter()
        .find(|card| card.get("id").and_then(Value::as_str) == Some(id))
}

fn ports(card: &Value, direction: &str) -> Vec<Value> {
    card.get("invocable")
        .and_then(|i| i.get(direction))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn port_named(card: &Value, direction: &str, name: &str) -> Option<Value> {
    ports(card, direction)
        .into_iter()
        .find(|p| p.get("name").and_then(Value::as_str) == Some(name))
}

/// `"EPSG:4326"` and `"epsg:4326"` are the same CRS.
fn same_crs(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// A CRS a card actually requires or emits, as opposed to `any` / absent.
fn concrete_crs(port: &Value) -> Option<String> {
    let crs = port.get("crs").and_then(Value::as_str)?.trim();
    (!crs.is_empty() && !crs.eq_ignore_ascii_case("any")).then(|| crs.to_string())
}

/// Metres, so two rasters can be compared whatever unit they were declared in.
fn metres(resolution: &Value) -> Option<f64> {
    let value = resolution.get("value").and_then(Value::as_f64)?;
    let unit = resolution
        .get("unit")
        .and_then(Value::as_str)
        .unwrap_or("m")
        .to_lowercase();
    Some(match unit.as_str() {
        "km" | "kilometre" | "kilometer" => value * 1000.0,
        "degree" | "degrees" | "deg" => value * 111_320.0,
        _ => value,
    })
}

/// The card and port a reference ultimately reads from.
fn source_of<'a>(
    cards: &'a [Value],
    steps: &'a [Value],
    reference: &str,
) -> Option<(&'a Value, String)> {
    match parse_ref(reference)? {
        InputRef::Step { step, port } => {
            let step = steps
                .iter()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(step.as_str()))?;
            let card_id = step.get("cardId").and_then(Value::as_str)?;
            Some((card_of(cards, card_id)?, port))
        }
        InputRef::Card(id) => {
            // pinned cards: card:<id>@2010; the card is still the same card.
            let id = id.split('@').next().unwrap_or(&id);
            let card = card_of(cards, id)?;
            let first = ports(card, "outputs")
                .first()
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            Some((card, first))
        }
    }
}

fn at(mut value: Value, step: &str, input: Option<&str>) -> Value {
    value["stepId"] = json!(step);
    if let Some(input) = input {
        value["input"] = json!(input);
    }
    value
}

/// The contract issues of a plan: CRS, resolution and temporal.
pub fn issues(cards: &[Value], steps: &[Value], task: Option<&Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let has_reproject = card_of(cards, REPROJECT).is_some();
    let has_align = card_of(cards, ALIGN).is_some();

    for step in steps {
        let step_id = step.get("id").and_then(Value::as_str).unwrap_or("");
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        let Some(card) = card_of(cards, card_id) else { continue };
        let bound: Vec<(String, String)> = step
            .get("inputs")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                    .collect()
            })
            .unwrap_or_default();

        // ── CRS ────────────────────────────────────────────────────────
        for port in ports(card, "inputs") {
            let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
            let Some(want) = concrete_crs(&port) else { continue };
            let Some(reference) = bound.iter().find(|(n, _)| n == name).map(|(_, r)| r.clone()) else {
                continue;
            };
            let Some((source_card, source_port)) = source_of(cards, steps, &reference) else {
                continue;
            };
            let Some(emitted) = port_named(source_card, "outputs", &source_port) else {
                continue;
            };
            let Some(have) = concrete_crs(&emitted) else { continue };
            if !same_crs(&want, &have) {
                let source_id = source_card.get("id").and_then(Value::as_str).unwrap_or("?");
                let mut issue = at(
                    json!({
                        "severity": "error",
                        "code": "CRS_MISMATCH",
                        "params": { "want": want, "have": have, "card": source_id },
                        "message": format!(
                            "Step {step_id} reads \"{name}\" in {want}, but {source_id} emits {have}."
                        ),
                    }),
                    step_id,
                    Some(name),
                );
                if has_reproject {
                    issue["fix"] = json!({ "kind": "insert_step", "cardId": REPROJECT, "detail": want });
                }
                out.push(issue);
            }
        }

        // ── valueKind and unit ─────────────────────────────────────────
        // A count cannot be averaged post-hoc into a share, and a boolean cannot
        // fill a port that expects numbers: these are the mistakes that produce a
        // map which looks right and is wrong.
        for port in ports(card, "inputs") {
            let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
            let Some(reference) = bound.iter().find(|(n, _)| n == name).map(|(_, r)| r.clone()) else {
                continue;
            };
            let Some((source_card, source_port)) = source_of(cards, steps, &reference) else {
                continue;
            };
            let Some(emitted) = port_named(source_card, "outputs", &source_port) else {
                continue;
            };
            let want = port.get("valueKind").and_then(Value::as_str).unwrap_or("");
            let have = emitted.get("valueKind").and_then(Value::as_str).unwrap_or("");
            if !want.is_empty() && !have.is_empty() && want != "none" && want != have {
                let aggregation = card
                    .get("composable")
                    .and_then(|c| c.get("aggregation"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                out.push(at(
                    json!({
                        "severity": "error",
                        "code": "AGGREGATION_INVALID",
                        "params": { "from": have, "to": want, "aggregation": aggregation },
                        "message": format!(
                            "Step {step_id}: \"{{name}}\" receives {have} values but expects {want}{}.",
                            if aggregation.is_empty() { String::new() } else { format!(" (aggregated by {aggregation})") }
                        )
                        .replace("{{name}}", name),
                    }),
                    step_id,
                    Some(name),
                ));
            }
            // A unit mismatch is a warning: converting is possible, but someone
            // has to decide to do it.
            let want_unit = port.get("unit").and_then(Value::as_str).unwrap_or("");
            let have_unit = emitted.get("unit").and_then(Value::as_str).unwrap_or("");
            if !want_unit.is_empty() && !have_unit.is_empty() && want_unit != have_unit {
                out.push(at(
                    json!({
                        "severity": "warning",
                        "code": "UNIT_MISMATCH",
                        "params": { "from": have_unit, "to": want_unit },
                        "message": format!("Step {step_id}: \"{name}\" is in {have_unit}, the input expects {want_unit}; a conversion is needed."),
                    }),
                    step_id,
                    Some(name),
                ));
            }
        }

        // ── resolution ─────────────────────────────────────────────────
        // An align step exists precisely to take two grids, so it is exempt:
        // otherwise every repair would call for another repair.
        if card_id == ALIGN {
            continue;
        }
        let mut rasters: Vec<(String, String, f64)> = Vec::new();
        for port in ports(card, "inputs") {
            if port.get("kind").and_then(Value::as_str) != Some("raster") {
                continue;
            }
            let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
            let Some(reference) = bound.iter().find(|(n, _)| n == name).map(|(_, r)| r.clone()) else {
                continue;
            };
            let Some((source_card, source_port)) = source_of(cards, steps, &reference) else {
                continue;
            };
            let Some(emitted) = port_named(source_card, "outputs", &source_port) else {
                continue;
            };
            let Some(resolution) = emitted.get("resolution") else { continue };
            let Some(value) = metres(resolution) else { continue };
            rasters.push((
                name.to_string(),
                source_card.get("id").and_then(Value::as_str).unwrap_or("?").to_string(),
                value,
            ));
        }
        if rasters.len() >= 2 {
            let finest = rasters.iter().map(|(_, _, m)| *m).fold(f64::INFINITY, f64::min);
            let coarsest = rasters.iter().map(|(_, _, m)| *m).fold(0.0, f64::max);
            if (coarsest - finest).abs() > 0.5 * finest {
                let names: Vec<String> = rasters.iter().map(|(n, _, _)| n.clone()).collect();
                let mut issue = at(
                    json!({
                        "severity": "error",
                        "code": "RESOLUTION_MISMATCH",
                        "params": { "fine": finest, "coarse": coarsest, "inputs": names },
                        "message": format!(
                            "Step {step_id} combines rasters at {finest:.0} m and {coarsest:.0} m; one grid has to be chosen."
                        ),
                    }),
                    step_id,
                    None,
                );
                if has_align {
                    issue["fix"] = json!({ "kind": "insert_step", "cardId": ALIGN });
                }
                out.push(issue);
            }
        }
    }

    // ── temporal ───────────────────────────────────────────────────────
    // A case recipe carries the exact period a real run used. Product
    // catalogues often advertise only the current coverage window, so a case
    // reproduces from an archived scene can sit outside that window; keep the
    // mismatch visible as a warning but do not make the recorded recipe
    // unplannable. Fresh (non-case) tasks still get the hard error.
    let case_replay = task.and_then(|t| t.get("caseId")).and_then(Value::as_str).is_some();
    if let Some(period) = task
        .and_then(|t| t.get("time"))
        .and_then(|t| t.get("value"))
        .filter(|v| v.is_object())
    {
        let want_start = period.get("start").and_then(Value::as_str).unwrap_or("");
        let want_end = period.get("end").and_then(Value::as_str).unwrap_or("");
        if !want_start.is_empty() && !want_end.is_empty() {
            for step in steps {
                let step_id = step.get("id").and_then(Value::as_str).unwrap_or("");
                let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
                let Some(card) = card_of(cards, card_id) else { continue };
                let coverage = card
                    .get("discoverable")
                    .and_then(|d| d.get("coverage"))
                    .and_then(|c| c.get("temporal"));
                let Some(coverage) = coverage else { continue };
                let have_start = coverage.get("start").and_then(Value::as_str).unwrap_or("");
                let have_end = coverage.get("end").and_then(Value::as_str).unwrap_or("");
                if have_start.is_empty() || have_end.is_empty() {
                    continue;
                }
                // String comparison is correct for ISO-8601 dates.
                let overlaps = have_start <= want_end && want_start <= have_end;
                if !overlaps {
                    out.push(at(
                        json!({
                            "severity": if case_replay { "warning" } else { "error" },
                            "code": "TEMPORAL_MISMATCH",
                            "params": { "card": card_id, "have": format!("{have_start}…{have_end}"), "want": format!("{want_start}…{want_end}") },
                            "message": if case_replay {
                                format!(
                                    "{card_id} advertises {have_start}…{have_end}; the case recipe records {want_start}…{want_end} (an archived scene). The recipe period is kept."
                                )
                            } else {
                                format!(
                                    "{card_id} covers {have_start}…{have_end}, but the task asks for {want_start}…{want_end}."
                                )
                            },
                        }),
                        step_id,
                        None,
                    ));
                }
            }
        }
    }

    out
}

/// Apply the repairs the issues call for, up to `rounds` times.
///
/// Only ever inserts: a plan that already runs is never rewritten, and a fix
/// whose card is missing was never attached to the issue in the first place.
pub fn repair(
    store: &crate::store::Shared,
    plan: &Value,
    task: Option<&Value>,
    rounds: usize,
) -> (Value, Vec<String>) {
    let cards: Vec<Value> = {
        let state = store.lock();
        state
            .cards
            .iter()
            .chain(state.user_cards.iter())
            .cloned()
            .collect()
    };
    let mut plan = plan.clone();
    let mut applied: Vec<String> = Vec::new();

    for _ in 0..rounds.max(1) {
        let steps = plan
            .get("steps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let found = issues(&cards, &steps, task);
        let mut changed = false;
        for issue in &found {
            let Some(fix) = issue.get("fix") else { continue };
            if fix.get("kind").and_then(Value::as_str) != Some("insert_step") {
                continue;
            }
            let Some(fix_card) = fix.get("cardId").and_then(Value::as_str) else { continue };
            let code = issue.get("code").and_then(Value::as_str).unwrap_or("");
            let step_id = issue.get("stepId").and_then(Value::as_str).unwrap_or("").to_string();
            let input = issue.get("input").and_then(Value::as_str).map(str::to_string);
            if apply_one(&mut plan, &cards, fix_card, code, &step_id, input.as_deref(), issue) {
                applied.push(match &input {
                    Some(name) => format!("{code}@{step_id}.{name}"),
                    None => format!("{code}@{step_id}"),
                });
                changed = true;
                break;
            }
        }
        if !changed {
            break;
        }
    }
    (plan, applied)
}

fn unique_step_id(plan: &Value, base: &str) -> String {
    let taken: Vec<&str> = plan
        .get("steps")
        .and_then(Value::as_array)
        .map(|steps| {
            steps
                .iter()
                .filter_map(|s| s.get("id").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let mut index = 1;
    loop {
        let candidate = format!("{base}{index}");
        if !taken.contains(&candidate.as_str()) {
            return candidate;
        }
        index += 1;
    }
}

fn apply_one(
    plan: &mut Value,
    cards: &[Value],
    fix_card: &str,
    code: &str,
    step_id: &str,
    input: Option<&str>,
    issue: &Value,
) -> bool {
    // The new id is chosen before the borrow, since unique_step_id reads the plan.
    let new_id = unique_step_id(plan, if code == "CRS_MISMATCH" { "reproject" } else { "align" });
    let Some(steps) = plan.get_mut("steps").and_then(Value::as_array_mut) else {
        return false;
    };
    let Some(position) = steps
        .iter()
        .position(|s| s.get("id").and_then(Value::as_str) == Some(step_id))
    else {
        return false;
    };
    let fix_card_value = card_of(cards, fix_card).cloned();
    let Some(fix_card_value) = fix_card_value else { return false };

    let (inputs, params, rationale) = match code {
        "CRS_MISMATCH" => {
            let Some(input) = input else { return false };
            let current = steps[position]
                .get("inputs")
                .and_then(|i| i.get(input))
                .cloned()
                .unwrap_or(Value::Null);
            let target = issue
                .get("fix")
                .and_then(|f| f.get("detail"))
                .and_then(Value::as_str)
                .unwrap_or("EPSG:4326");
            let first_in = ports(&fix_card_value, "inputs")
                .first()
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("features")
                .to_string();
            let first_out = ports(&fix_card_value, "outputs")
                .first()
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("features")
                .to_string();
            let mut inputs = serde_json::Map::new();
            inputs.insert(first_in, current);
            // The consumer now reads the reprojected port.
            if let Some(target_input) = steps[position].get_mut("inputs").and_then(|i| i.get_mut(input)) {
                *target_input = json!(format!("step:{new_id}.{first_out}"));
            }
            (
                Value::Object(inputs),
                json!({ "to": target }),
                format!("Inserted reproject to {target} before {step_id}."),
            )
        }
        "RESOLUTION_MISMATCH" => {
            let params = issue.get("params").cloned().unwrap_or(Value::Null);
            let names: Vec<String> = params
                .get("inputs")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            let Some(fine_name) = names.first() else { return false };
            let current = steps[position]
                .get("inputs")
                .and_then(|i| i.get(fine_name))
                .cloned()
                .unwrap_or(Value::Null);
            let mut inputs = serde_json::Map::new();
            let source_port = ports(&fix_card_value, "inputs")
                .first()
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("source")
                .to_string();
            let reference_port = ports(&fix_card_value, "inputs")
                .get(1)
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("reference")
                .to_string();
            let coarse = names
                .last()
                .and_then(|name| steps[position].get("inputs").and_then(|i| i.get(name)).cloned())
                .unwrap_or(Value::Null);
            inputs.insert(source_port, current);
            inputs.insert(reference_port, coarse);
            let out_port = ports(&fix_card_value, "outputs")
                .first()
                .and_then(|p| p.get("name").and_then(Value::as_str))
                .unwrap_or("aligned")
                .to_string();
            if let Some(target) = steps[position].get_mut("inputs").and_then(|i| i.get_mut(fine_name)) {
                *target = json!(format!("step:{new_id}.{out_port}"));
            }
            (
                Value::Object(inputs),
                json!({ "method": "bilinear" }),
                format!("Inserted align before {step_id} so both inputs share one grid."),
            )
        }
        _ => return false,
    };

    let step = json!({
        "id": new_id,
        "cardId": fix_card,
        "inputs": inputs,
        "params": params,
        "rationale": rationale,
    });
    steps.insert(position, step);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cards() -> Vec<Value> {
        serde_json::json!([
            {
                "id": "gc:data/utm-layer",
                "invocable": { "outputs": [{ "name": "features", "kind": "vector", "crs": "EPSG:3857" }] }
            },
            {
                "id": "gc:data/raster-100",
                "invocable": { "outputs": [{ "name": "r", "kind": "raster", "crs": "EPSG:4326", "resolution": { "value": 100, "unit": "m" } }] }
            },
            {
                "id": "gc:data/raster-1k",
                "invocable": { "outputs": [{ "name": "r", "kind": "raster", "crs": "EPSG:4326", "resolution": { "value": 1, "unit": "km" } }] }
            },
            {
                "id": "gc:operator/needs-4326",
                "invocable": { "inputs": [{ "name": "features", "kind": "vector", "crs": "EPSG:4326" }], "outputs": [{ "name": "out", "kind": "vector", "crs": "EPSG:4326" }] }
            },
            {
                "id": "gc:operator/two-rasters",
                "invocable": { "inputs": [{ "name": "a", "kind": "raster" }, { "name": "b", "kind": "raster" }], "outputs": [{ "name": "out", "kind": "raster" }] }
            },
            {
                "id": "gc:operator/reproject",
                "invocable": { "inputs": [{ "name": "features", "kind": "vector", "crs": "any" }], "outputs": [{ "name": "reprojected", "kind": "vector", "crs": "any" }] }
            },
            {
                "id": "gc:operator/raster-align",
                "invocable": { "inputs": [{ "name": "source", "kind": "raster" }, { "name": "reference", "kind": "raster" }], "outputs": [{ "name": "aligned", "kind": "raster" }] }
            }
        ])
        .as_array()
        .unwrap()
        .clone()
    }

    #[test]
    fn a_projected_layer_read_by_a_4326_step_is_a_crs_mismatch() {
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/utm-layer", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:operator/needs-4326", "inputs": { "features": "step:s1.features" }, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let found = issues(&cards(), &steps, None);
        let crs = found.iter().find(|i| i["code"] == "CRS_MISMATCH").expect("a CRS issue");
        assert_eq!(crs["stepId"], "s2");
        assert_eq!(crs["input"], "features");
        assert_eq!(crs["params"]["have"], "EPSG:3857");
        assert_eq!(crs["fix"]["cardId"], "gc:operator/reproject");
    }

    #[test]
    fn two_rasters_on_different_grids_are_a_resolution_mismatch() {
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/raster-100", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:data/raster-1k", "inputs": {}, "params": {} },
            { "id": "s3", "cardId": "gc:operator/two-rasters", "inputs": { "a": "step:s1.r", "b": "step:s2.r" }, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let found = issues(&cards(), &steps, None);
        assert!(found.iter().any(|i| i["code"] == "RESOLUTION_MISMATCH"));
    }

    #[test]
    fn a_card_that_does_not_cover_the_requested_period_is_a_temporal_mismatch() {
        let mut catalogue = cards();
        catalogue.push(serde_json::json!({
            "id": "gc:data/flood-2026",
            "discoverable": { "coverage": { "temporal": { "start": "2026-07-01", "end": "2026-07-31" } } },
            "invocable": { "outputs": [{ "name": "mask", "kind": "vector" }] }
        }));
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/flood-2026", "inputs": {}, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let task = serde_json::json!({ "time": { "value": { "start": "1990-01-01", "end": "1990-12-31" } } });
        let found = issues(&catalogue, &steps, Some(&task));
        let temporal = found.iter().find(|i| i["code"] == "TEMPORAL_MISMATCH").expect("a temporal issue");
        assert_eq!(temporal["params"]["card"], "gc:data/flood-2026");

        // The same plan over its own year is fine.
        let task = serde_json::json!({ "time": { "value": { "start": "2026-07-01", "end": "2026-07-31" } } });
        let found = issues(&catalogue, &steps, Some(&task));
        assert!(found.is_empty(), "overlapping period must pass: {found:?}");
    }

    #[test]
    fn a_count_feeding_a_share_port_is_a_value_kind_mismatch() {
        let catalogue = serde_json::json!([
            {
                "id": "gc:data/counts",
                "invocable": { "outputs": [{ "name": "v", "kind": "raster", "valueKind": "count", "unit": "people" }] }
            },
            {
                "id": "gc:operator/wants-share",
                "composable": { "aggregation": "sum" },
                "invocable": {
                    "inputs": [{ "name": "share", "kind": "raster", "valueKind": "share" }],
                    "outputs": [{ "name": "out", "kind": "raster" }]
                }
            }
        ])
        .as_array()
        .unwrap()
        .clone();
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/counts", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:operator/wants-share", "inputs": { "share": "step:s1.v" }, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let found = issues(&catalogue, &steps, None);
        let kind = found
            .iter()
            .find(|i| i["code"] == "AGGREGATION_INVALID")
            .expect("a value-kind issue");
        assert_eq!(kind["params"]["from"], "count");
        assert_eq!(kind["params"]["to"], "share");
        assert_eq!(kind["params"]["aggregation"], "sum");
        assert_eq!(kind["severity"], "error");
    }

    #[test]
    fn a_different_unit_is_a_warning_not_an_error() {
        let catalogue = serde_json::json!([
            { "id": "gc:data/metres", "invocable": { "outputs": [{ "name": "v", "kind": "raster", "unit": "m" }] } },
            {
                "id": "gc:operator/wants-km",
                "invocable": {
                    "inputs": [{ "name": "distance", "kind": "raster", "unit": "km" }],
                    "outputs": [{ "name": "out", "kind": "raster" }]
                }
            }
        ])
        .as_array()
        .unwrap()
        .clone();
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/metres", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:operator/wants-km", "inputs": { "distance": "step:s1.v" }, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let found = issues(&catalogue, &steps, None);
        let unit = found.iter().find(|i| i["code"] == "UNIT_MISMATCH").expect("a unit issue");
        assert_eq!(unit["severity"], "warning");
        assert!(found.iter().all(|i| i["severity"] != "error"), "a unit mismatch must not block a run");
    }

    #[test]
    fn a_matching_crs_is_not_reported() {
        let steps = serde_json::json!([
            { "id": "s1", "cardId": "gc:data/raster-100", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:operator/needs-4326", "inputs": { "features": "step:s1.r" }, "params": {} }
        ])
        .as_array()
        .unwrap()
        .clone();
        let found = issues(&cards(), &steps, None);
        assert!(found.is_empty(), "{found:?}");
    }
}
