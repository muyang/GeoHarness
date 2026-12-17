//! Running a plan: `executePlan()` from `server/executor.ts`./
//!
//! A run walks the plan's steps in dependency order, resolves each input to the
//! artifact an earlier step produced, invokes the card on the node its binding
//! names, and records evidence for every step — including the ones that could not
//! run. The evidence is the product here: a run that fails must say why, step by
//! step, rather than returning a bare error.
//!
//! What this port can execute today is deliberately narrow: a card bound to a
//! node that is registered in the federation. No node is registered in this build
//! yet, so every real step fails with that reason; the lifecycle, the evidence,
//! the acceptance record and the API shape are all exercised, and the moment a
//! node exists the same code path calls it.

use serde_json::{json, Map, Value};

use crate::store::Shared;

/// Where a step's input comes from: another step's port, or a card.
#[derive(Debug, Clone, PartialEq)]
pub enum InputRef {
    Step { step: String, port: String },
    Card(String),
}

/// Split a card reference's pinned period: `gc:data/x@2010` → (id, Some("2010")).
pub fn card_ref_parts(reference: &str) -> (String, Option<String>) {
    match reference.rsplit_once('@') {
        Some((id, period)) if !id.is_empty() && !period.is_empty() => (id.to_string(), Some(period.to_string())),
        _ => (reference.to_string(), None),
    }
}

/// The temporal object a data read sends for a pinned period or the task period.
fn request_temporal(task: &Value, pinned: Option<&str>) -> Option<Value> {
    if let Some(period) = pinned {
        if period == "latest" {
            return None;
        }
        if period.len() == 4 && period.chars().all(|c| c.is_ascii_digit()) {
            return Some(json!({ "start": format!("{period}-01-01"), "end": format!("{period}-12-31") }));
        }
        // `YYYY-MM-DD..YYYY-MM-DD` or a single year-like token: let the node read it as a period if it can.
        if let Some((a, b)) = period.split_once("..") {
            return Some(json!({ "start": a, "end": b }));
        }
        return None;
    }
    let value = task.get("time")?.get("value")?;
    let start = value.get("start").and_then(Value::as_str)?;
    let end = value.get("end").and_then(Value::as_str)?;
    Some(json!({ "start": start, "end": end }))
}

pub fn parse_ref(reference: &str) -> Option<InputRef> {
    if let Some(rest) = reference.strip_prefix("step:") {
        let (step, port) = rest.split_once('.')?;
        return Some(InputRef::Step {
            step: step.to_string(),
            port: port.to_string(),
        });
    }
    if let Some(card) = reference.strip_prefix("card:") {
        return Some(InputRef::Card(card.to_string()));
    }
    // "@task.area" and friends are resolved by the runner, not by a card.
    None
}

/// Steps in dependency order: a step that reads `step:s1.…` comes after s1.
pub fn order(steps: &[Value]) -> Result<Vec<String>, String> {
    let ids: Vec<String> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut incoming: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for step in steps {
        let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let mut deps = Vec::new();
        if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
            for reference in inputs.values().filter_map(Value::as_str) {
                if let Some(InputRef::Step { step: from, .. }) = parse_ref(reference) {
                    // A step that reads itself is a cycle, not a no-op.
                    deps.push(from);
                }
            }
        }
        incoming.insert(id, deps);
    }
    let mut ordered: Vec<String> = Vec::new();
    let mut remaining = ids.clone();
    while !remaining.is_empty() {
        let ready: Vec<String> = remaining
            .iter()
            .filter(|id| {
                incoming
                    .get(*id)
                    .map(|deps| deps.iter().all(|d| ordered.contains(d)))
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            return Err("CYCLE".to_string());
        }
        for id in &ready {
            ordered.push(id.clone());
        }
        remaining.retain(|id| !ready.contains(id));
    }
    Ok(ordered)
}

fn now() -> String {
    gh_core::now_iso()
}

/// The outputs a node returned, by port name.
///
/// A GeoMCP result carries the skill's outputs one level down
/// (`result.outputs.outputs.<port>`); nodes that answer with the output map
/// directly are accepted too, since that is the shape the SDK documents.
fn node_outputs(result: &Value) -> Map<String, Value> {
    let envelope = result.get("outputs");
    let inner = envelope
        .and_then(|o| o.get("outputs"))
        .or_else(|| result.get("outputs"));
    let Some(map) = inner.and_then(Value::as_object) else {
        return Map::new();
    };
    // The envelope also carries "checks"; outputs are what the card declares.
    // A null output is not a value: recording it would leave a hole the UI has to
    // guard against on every port, and it says nothing a missing key does not.
    let mut ports = Map::new();
    for (name, value) in map {
        if name == "checks" || value.is_null() {
            continue;
        }
        ports.insert(name.clone(), value.clone());
    }
    ports
}

/// The node a card runs on, from its binding (`geomcp://node/tool`) or provider.
fn node_of(card: &Value) -> String {
    let binding = card
        .get("invocable")
        .and_then(|i| i.get("binding"))
        .cloned()
        .unwrap_or(Value::Null);
    if let Some(uri) = binding.get("uri").and_then(Value::as_str) {
        if let Some(rest) = uri.strip_prefix("geomcp://") {
            if let Some((node, _)) = rest.split_once('/') {
                return node.to_string();
            }
        }
    }
    card.get("discoverable")
        .and_then(|d| d.get("provider"))
        .and_then(|p| p.get("node"))
        .and_then(Value::as_str)
        .unwrap_or("local")
        .to_string()
}

/// Registered nodes: what `GH_NODES` configures, plus any the state file lists.
fn registered_nodes(store: &Shared) -> Vec<String> {
    let mut ids: Vec<String> = crate::node::configured().into_iter().map(|n| n.id).collect();
    let state = store.lock();
    for node in &state.nodes {
        if let Some(id) = node.get("id").and_then(Value::as_str) {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

/// What a node needs of an input; every file also gets a short-lived link, so
/// a node that cannot read this host's path can fetch it (`blob::offer`).
fn linked_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(linked_value).collect()),
        Value::Object(_) => {
            if value.get("local").is_some() || value.get("keptOn").is_some() {
                return value.clone();
            }
            let Some(path) = value.get("path").and_then(Value::as_str) else {
                return value.clone();
            };
            let mut out = value.clone();
            if out.get("url").is_none() {
                if let Some(url) = crate::blob::offer(path) {
                    out["url"] = json!(url);
                }
            }
            if out.get("etag").is_none() {
                if let Some(etag) = crate::blob::etag(path) {
                    out["etag"] = json!(etag);
                }
            }
            out
        }
        _ => value.clone(),
    }
}

fn card_by_id(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

struct StepOutcome {
    evidence: Value,
    ok: bool,
    /// The step's outputs by port name, taken from the node's answer.
    ports: Map<String, Value>,
}

/// One step: resolve inputs, invoke, record what happened.
fn task_bbox(task: &Value) -> Option<Vec<f64>> {
    task.get("area")
        .and_then(|a| a.get("value"))
        .and_then(|v| v.get("bbox"))
        .and_then(Value::as_array)
        .map(|b| b.iter().filter_map(Value::as_f64).collect::<Vec<f64>>())
        .filter(|b| b.len() == 4)
}


/// Read a data card from the node that holds it, for an operator that names the
/// card directly (`card:gc:data/...`) instead of a prior step's output.
///
/// The TS executor reads data through `readData` in both cases; without this the
/// operator would receive only `{uri: "card://..."}` and fail with missing paths.

/// `requestSpatial()`: WGS84 → UTM (Snyder's series; sub-metre in the zone), so a
/// card whose CRS is projected is asked in its own coordinates. The contract gate
/// compares in the card's CRS — a WGS84 bbox against a UTM coverage bbox can
/// only fail, which is exactly what a composite step reading the flood mask hit.
fn utm(lon: f64, lat: f64, zone: u32, south: bool) -> (f64, f64) {
    let a = 6_378_137.0;
    let f = 1.0 / 298.257_223_563;
    let k0 = 0.999_6;
    let e2 = f * (2.0 - f);
    let ep2 = e2 / (1.0 - e2);
    let phi = lat.to_radians();
    let lambda0 = (((zone as f64 - 1.0) * 6.0 - 180.0 + 3.0) * std::f64::consts::PI) / 180.0;
    let sin_phi = phi.sin();
    let cos_phi = phi.cos();
    let tan_phi = phi.tan();
    let n = a / (1.0 - e2 * sin_phi * sin_phi).sqrt();
    let t = tan_phi * tan_phi;
    let c = ep2 * cos_phi * cos_phi;
    let x = cos_phi * (lon.to_radians() - lambda0);
    let m = a
        * ((1.0 - e2 / 4.0 - 3.0 * e2 * e2 / 64.0 - 5.0 * e2 * e2 * e2 / 256.0) * phi
            - (3.0 * e2 / 8.0 + 3.0 * e2 * e2 / 32.0 + 45.0 * e2 * e2 * e2 / 1024.0) * (2.0 * phi).sin()
            + (15.0 * e2 * e2 / 256.0 + 45.0 * e2 * e2 * e2 / 1024.0) * (4.0 * phi).sin()
            - (35.0 * e2 * e2 * e2 / 3072.0) * (6.0 * phi).sin());
    let easting = k0
        * n
        * (x + (1.0 - t + c) * x.powi(3) / 6.0
            + (5.0 - 18.0 * t + t * t + 72.0 * c - 58.0 * ep2) * x.powi(5) / 120.0)
        + 500_000.0;
    let north = k0
        * (m + n * tan_phi
            * (x * x / 2.0
                + (5.0 - t + 9.0 * c + 4.0 * c * c) * x.powi(4) / 24.0
                + (61.0 - 58.0 * t + t * t + 600.0 * c - 330.0 * ep2) * x.powi(6) / 720.0));
    let northing = if south { north + 10_000_000.0 } else { north };
    (easting, northing)
}

/// The request bbox expressed in the card's CRS (WGS84 unless it is a UTM zone).
fn request_spatial(bbox: &[f64], crs: Option<&str>) -> Value {
    let utm_zone = crs.and_then(|c| {
        let rest = c.strip_prefix("EPSG:32")?;
        if rest.len() == 3 {
            let zone: u32 = rest[1..].parse().ok()?;
            match rest.as_bytes()[0] {
                b'6' => Some((zone, false)),
                b'7' => Some((zone, true)),
                _ => None,
            }
        } else {
            None
        }
    });
    let Some((zone, south)) = utm_zone else {
        return json!({ "bbox": bbox, "crs": "EPSG:4326" });
    };
    let [w, s, e, n] = [bbox[0], bbox[1], bbox[2], bbox[3]];
    let points = [
        (w, s), (w, n), (e, s), (e, n),
        ((w + e) / 2.0, s), ((w + e) / 2.0, n),
    ];
    let projected: Vec<(f64, f64)> = points.iter().map(|(x, y)| utm(*x, *y, zone, south)).collect();
    let xs: Vec<f64> = projected.iter().map(|p| p.0).collect();
    let ys: Vec<f64> = projected.iter().map(|p| p.1).collect();
    json!({
        "bbox": [
            xs.iter().cloned().fold(f64::INFINITY, f64::min),
            ys.iter().cloned().fold(f64::INFINITY, f64::min),
            xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max),
            ys.iter().cloned().fold(f64::NEG_INFINITY, f64::max),
        ],
        "crs": crs.unwrap_or("EPSG:4326"),
    })
}

fn card_crs(card: &Value) -> Option<String> {
    card.pointer("/invocable/outputs/0/crs")
        .and_then(Value::as_str)
        .or_else(|| card.pointer("/discoverable/coverage/crs").and_then(Value::as_str))
        .map(str::to_string)
}

fn runs_root() -> std::path::PathBuf {
    std::env::var("GH_RUNS_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::current_dir()
                .unwrap_or_default()
                .join("data")
                .join("runs")
        })
}

/// Pull result files a node kept on its own host into our run folder, and
/// rewrite each output path to the local copy. A local node's paths are left
/// alone; a remote node answers `/artifact`. This is the TypeScript
/// executor's `bringBack`, and it is what lets the next step read the file.
fn bring_back_value(
    value: &mut Value,
    node: &crate::node::Node,
    dest_dir: &std::path::Path,
    trailer: &mut Vec<Value>,
) -> Result<(), String> {
    let Some(obj) = value.as_object_mut() else { return Ok(()); };
    let pull = |obj: &mut Map<String, Value>, key: &str, trailer: &mut Vec<Value>| -> Result<(), String> {
        let Some(path) = obj.get(key).and_then(Value::as_str).map(str::to_string) else { return Ok(()); };
        if std::path::Path::new(&path).is_file() {
            return Ok(());
        }
        let name = path.rsplit('/').next().unwrap_or("artifact").to_string();
        let dest = dest_dir.join(format!("{}-{name}", node.id));
        // A node may not offer `/artifact` (a mock, or a node whose files are
        // actually visible here): keep its path and report the transfer, rather
        // than failing a step that may still run against the shared filesystem.
        match crate::node::fetch_artifact(node, &path, &dest) {
            Ok(bytes) => {
                obj.insert(key.to_string(), json!(dest.display().to_string()));
                trailer.push(json!({ "name": "transfer", "ok": true, "detail": format!("{name} ({:.2} MB) fetched from {}", bytes as f64 / 1e6, node.id) }));
            }
            Err(error) => {
                trailer.push(json!({ "name": "transfer", "ok": false, "detail": format!("{name}: {error}") }));
            }
        }
        Ok(())
    };
    pull(obj, "path", trailer)?;
    if let Some(preview) = obj.get_mut("preview").and_then(Value::as_object_mut) {
        if let Some(raster) = preview.get_mut("raster").and_then(Value::as_object_mut) {
            pull(raster, "png", trailer)?;
        }
    }
    Ok(())
}

fn bring_back_ports(
    ports: &mut Map<String, Value>,
    node: &crate::node::Node,
    dest_dir: &std::path::Path,
) -> Result<Vec<Value>, String> {
    let mut trailer = Vec::new();
    for value in ports.values_mut() {
        bring_back_value(value, node, dest_dir, &mut trailer)?;
    }
    Ok(trailer)
}

fn read_data_card(
    card: &Value,
    task: &Value,
    checks: &mut Vec<Value>,
    run_id: &str,
    pinned: Option<&str>,
) -> Result<Value, String> {
    let card_id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let node = node_of(card);
    let Some(config) = crate::node::find(&node) else {
        checks.push(json!({
            "name": format!("read:{card_id}"), "ok": false,
            "detail": format!("{node} is not configured in this deployment"),
        }));
        return Err(format!("{card_id} is served by {node}, which is not configured"));
    };
    let skill = crate::node::skill_of(card).unwrap_or_else(|| "layer.get".to_string());
    let mut call = Map::new();
    call.insert("skill".into(), json!(skill));
    call.insert("geocards".into(), json!([crate::node::sdk_id(&card_id)]));
    if let Some(bbox) = task_bbox(task) {
        let crs = card_crs(card);
        call.insert("spatial".into(), request_spatial(&bbox, crs.as_deref()));
    }
    let mut params = Map::new();
    if let Some(period) = request_temporal(task, pinned) {
        call.insert("temporal".into(), period.clone());
        params.insert("period".into(), period);
    }
    call.insert("params".into(), Value::Object(params));
    let outcome = crate::node::execute(&config, Value::Object(call));
    checks.push(json!({
        "name": format!("read:{card_id}"),
        "ok": outcome.ok,
        "detail": outcome.error.clone().unwrap_or_else(|| format!("read from {node}")),
    }));
    if !outcome.ok {
        return Err(outcome.error.unwrap_or_else(|| format!("the node {node} refused the read")));
    }
    let mut ports = node_outputs(&outcome.result);
    let dest = runs_root().join(run_id).join("read");
    let trailer = bring_back_ports(&mut ports, &config, &dest)?;
    checks.extend(trailer);
    let value = ports
        .values()
        .next()
        .cloned()
        .unwrap_or_else(|| json!({ "uri": format!("card://{card_id}"), "summary": card_id }));
    Ok(value)
}

fn run_step(
    store: &Shared,
    step: &Value,
    task: &Value,
    run_id: &str,
    nodes: &[String],
    produced: &std::collections::HashMap<String, Map<String, Value>>,
) -> StepOutcome {
    let step_id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    let started = now();
    let mut checks: Vec<Value> = Vec::new();
    let mut resolved = Map::new();

    let Some(card) = card_by_id(store, &card_id) else {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id,
                "cardId": card_id,
                "version": "",
                "nodeId": "",
                "status": "failed",
                "startedAt": started,
                "finishedAt": now(),
                "checks": [{ "name": "card:known", "ok": false, "detail": "card is not in the catalogue" }],
                "outputs": {},
                "error": "card is not in the catalogue",
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let version = card.get("version").and_then(Value::as_str).unwrap_or("").to_string();
    let node = node_of(&card);

    // Every declared input must resolve before the card is called.
    let mut missing: Vec<String> = Vec::new();
    if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
        for (name, reference) in inputs {
            let reference = reference.as_str().unwrap_or("");
            match parse_ref(reference) {
                Some(InputRef::Step { step: from, port }) => {
                    let got = produced
                        .get(&from)
                        .and_then(|ports| ports.get(&port))
                        .cloned();
                    match got {
                        Some(value) => {
                            resolved.insert(name.clone(), value);
                        }
                        None => missing.push(name.clone()),
                    }
                }
                Some(InputRef::Card(raw_id)) => {
                    let (id, pinned) = card_ref_parts(&raw_id);
                    match card_by_id(store, &id) {
                        // A card whose file is on this server is read here, so the
                        // operator receives the data itself rather than a name.
                        Some(referenced) if crate::local_adapter::is_local(&referenced) => {
                            let bbox = task_bbox(task);
                            match crate::local_adapter::read(
                                store,
                                &referenced,
                                bbox.as_deref(),
                                run_id,
                            ) {
                                Ok((ports, check)) => {
                                    checks.push(check);
                                    let artifact = ports
                                        .as_object()
                                        .and_then(|m| m.values().next().cloned())
                                        .unwrap_or_else(|| {
                                            json!({ "uri": format!("card://{id}"), "summary": id })
                                        });
                                    resolved.insert(name.clone(), artifact);
                                }
                                Err(error) => {
                                    checks.push(json!({
                                        "name": format!("read:{id}"), "ok": false, "detail": error
                                    }));
                                    missing.push(name.clone());
                                }
                            }
                        }
                        // A data card held by a node: read it through its node
                        // so the operator gets the artifact (path, kind, preview),
                        // not a name it cannot use.
                        Some(referenced)
                            if referenced.get("type").and_then(Value::as_str) == Some("data") =>
                        {
                            match read_data_card(&referenced, task, &mut checks, run_id, pinned.as_deref()) {
                                Ok(artifact) => {
                                    resolved.insert(name.clone(), artifact);
                                }
                                Err(_) => missing.push(name.clone()),
                            }
                        }
                        Some(_) => {
                            resolved.insert(
                                name.clone(),
                                json!({ "uri": format!("card://{id}"), "summary": id }),
                            );
                        }
                        None => missing.push(name.clone()),
                    }
                }
                None => missing.push(name.clone()),
            }
        }
    }
    checks.push(json!({
        "name": "inputs:connected",
        "ok": missing.is_empty(),
        "detail": if missing.is_empty() { Value::Null } else { json!(format!("missing: {}", missing.join(", "))) },
    }));
    if !missing.is_empty() {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": format!("Required input not connected: {}", missing.join(", ")),
            }),
            ok: false,
            ports: Map::new(),
        };
    }

    // Uploads and published results are held by GeoHarness itself: read here,
    // clipped to the request area, written under the run — no node involved.
    if crate::local_adapter::is_local(&card) {
        let bbox = task_bbox(task);
        return match crate::local_adapter::read(store, &card, bbox.as_deref(), run_id) {
            Ok((ports, check)) => {
                checks.push(check);
                let map: Map<String, Value> = ports
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                StepOutcome {
                    evidence: json!({
                        "stepId": step_id, "cardId": card_id, "version": version,
                        "nodeId": "local", "status": "ok",
                        "startedAt": started, "finishedAt": now(),
                        "checks": checks, "outputs": Value::Object(map.clone()),
                    }),
                    ok: true,
                    ports: map,
                }
            }
            Err(error) => StepOutcome {
                evidence: json!({
                    "stepId": step_id, "cardId": card_id, "version": version,
                    "nodeId": "local", "status": "failed",
                    "startedAt": started, "finishedAt": now(),
                    "checks": checks, "outputs": {}, "error": error,
                }),
                ok: false,
                ports: Map::new(),
            },
        };
    }

    // The federation is where cards run. With no node registered there is nobody
    // to ask, and saying so is the honest result — not a fabricated empty table.
    if !nodes.contains(&node) {
        // "local" is the in-process adapter, not a federated node: say which of
        // the two is missing, or the message sends people looking for a node.
        let detail = if node == "local" {
            "the local adapter is not part of this build".to_string()
        } else {
            format!("{node} is not registered in this deployment")
        };
        checks.push(json!({
            "name": "node:available",
            "ok": false,
            "detail": detail,
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": if node == "local" {
                    format!("Card {card_id} cannot run: the local adapter is not part of this build.")
                } else {
                    format!("Card {card_id} is offline on {node}.")
                },
            }),
            ok: false,
            ports: Map::new(),
        };
    }

    // A registered node: ask it to run the skill the card binds to.
    checks.push(json!({ "name": "node:available", "ok": true }));
    let Some(node_config) = crate::node::find(&node) else {
        checks.push(json!({
            "name": "execute", "ok": false,
            "detail": format!("{node} is listed in the state file but has no URL configured"),
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": format!("No URL is configured for node {node}."),
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let Some(skill) = crate::node::skill_of(&card) else {
        checks.push(json!({
            "name": "execute", "ok": false,
            "detail": "the card's binding names no GeoMCP skill",
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": "The card's binding names no GeoMCP skill.".to_string(),
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let mut params_payload = step
        .get("params")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(bbox) = task
        .get("area")
        .and_then(|a| a.get("value"))
        .and_then(|v| v.get("bbox"))
    {
        params_payload.insert("bbox".to_string(), bbox.clone());
    }
    if let Some(period) = task.get("time").and_then(|t| t.get("value")) {
        if !period.is_null() {
            params_payload.insert("period".to_string(), period.clone());
        }
    }
    // A data card is a `layer.get`: the node resolves the card to its own layer
    // and gets the request area with it. Operators take the wired inputs.
    let payload = if card.get("type").and_then(Value::as_str) == Some("data") {
        let mut call = serde_json::Map::new();
        call.insert("skill".into(), json!(skill));
        call.insert("geocards".into(), json!([crate::node::sdk_id(&card_id)]));
        if let Some(bbox) = task_bbox(task) {
            let crs = card_crs(&card);
            call.insert("spatial".into(), request_spatial(&bbox, crs.as_deref()));
        }
        let mut params = serde_json::Map::new();
        if let Some(period) = task.get("time").and_then(|t| t.get("value")) {
            if !period.is_null() {
                params.insert("period".into(), period.clone());
            }
        }
        call.insert("params".into(), Value::Object(params));
        Value::Object(call)
    } else {
        // Operator skills read `inputs` (artifact objects, not names) and write
        // into `out_dir` on the node. Both processes see the same filesystem
        // here; a remote node would receive its own path scheme.
        let runs_root = std::env::var("GH_RUNS_DIR").unwrap_or_else(|_| {
            format!("{}/data/runs", std::env::current_dir().unwrap_or_default().display())
        });
        let out_dir = format!("{runs_root}/{run_id}/{step_id}");
        // The node validates a skill's required inputs against the request's
        // `params` object, so `inputs` and `out_dir` live inside it — the card's
        // own parameters travel alongside them.
        let mut skill_params = params_payload.clone();
        let inputs = resolved
            .iter()
            .map(|(k, v)| (k.clone(), linked_value(v)))
            .collect::<Map<String, Value>>();
        skill_params.insert("inputs".into(), Value::Object(inputs));
        skill_params.insert("out_dir".into(), json!(out_dir));
        json!({
            "skill": skill,
            "params": Value::Object(skill_params),
        })
    };
    let call = crate::node::execute(&node_config, payload);
    checks.push(json!({
        "name": "execute",
        "ok": call.ok,
        "detail": call.error.clone(),
    }));
    if !call.ok {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": call.error.unwrap_or_else(|| "the node refused the call".to_string()),
            }),
            ok: false,
            ports: Map::new(),
        };
    }
    let mut ports = node_outputs(&call.result);
    let out_dest = runs_root().join(run_id).join(&step_id);
    match bring_back_ports(&mut ports, &node_config, &out_dest) {
        Ok(trailer) => checks.extend(trailer),
        Err(error) => {
            return StepOutcome {
                evidence: json!({
                    "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                    "status": "failed", "startedAt": started, "finishedAt": now(),
                    "checks": checks, "outputs": {},
                    "error": format!("bringing the result back from {node} failed: {error}"),
                }),
                ok: false,
                ports: Map::new(),
            };
        }
    }
    let evidence_outputs = if ports.is_empty() {
        let mut raw = Map::new();
        raw.insert("result".to_string(), call.result.clone());
        raw
    } else {
        ports.clone()
    };
    StepOutcome {
        evidence: json!({
            "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
            "status": "ok", "startedAt": started, "finishedAt": now(),
            "checks": checks, "outputs": evidence_outputs,
        }),
        ok: true,
        ports,
    }
}

/// `executePlan()`: run every step, then record the run.
pub fn execute_plan(
    store: &Shared,
    plan: &Value,
    task: &Value,
    user: &gh_core::User,
    project: &gh_core::Project,
    session: Option<&str>,
) -> Result<Value, String> {
    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let ordered = order(&steps)?;
    let run_id = gh_core::new_id("run");
    let nodes = registered_nodes(store);
    let started = now();
    let began = std::time::Instant::now();

    let mut produced: std::collections::HashMap<String, Map<String, Value>> =
        std::collections::HashMap::new();
    let mut evidence: Vec<Value> = Vec::new();
    let mut failed = false;

    for id in &ordered {
        let Some(step) = steps
            .iter()
            .find(|s| s.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            continue;
        };
        // A file on someone's computer runs there — so running it is a question of
        // whether that computer was lent to this person, not of whether the plan
        // says the card is available.
        if let Some(card) = step
            .get("cardId")
            .and_then(Value::as_str)
            .and_then(|card_id| card_by_id(store, card_id))
        {
            if let Some(workspace_id) = card
                .get("extensions")
                .and_then(|e| e.get("workspace"))
                .and_then(|w| w.get("id"))
                .and_then(Value::as_str)
            {
                if !crate::workspaces::may_use(store, workspace_id, user) {
                    failed = true;
                    evidence.push(json!({
                        "stepId": id,
                        "cardId": step.get("cardId"),
                        "nodeId": node_of(&card),
                        "status": "failed",
                        "checks": [{
                            "name": "workspace:shared",
                            "ok": false,
                            "detail": crate::workspaces::not_shared(),
                        }],
                        "outputs": {},
                        "error": crate::workspaces::not_shared(),
                    }));
                    continue;
                }
            }
        }
        let outcome = run_step(store, step, task, &run_id, &nodes, &produced);
        if outcome.ok {
            // What the node returned becomes the step's ports, so the next step
            // receives the artifact itself (a path, a style, a table) rather than
            // a name it cannot open.
            produced.insert(id.clone(), outcome.ports.clone());
        } else {
            failed = true;
        }
        evidence.push(outcome.evidence);
    }

    let wall_ms = began.elapsed().as_millis() as u64;
    let run = json!({
        "id": run_id,
        "taskId": task.get("id"),
        "planId": plan.get("id"),
        "status": if failed { "failed" } else { "succeeded" },
        "evidence": evidence,
        "acceptance": {},
        "failure": if failed { json!("execution_failed") } else { Value::Null },
        "timing": { "wallMs": wall_ms, "workMs": wall_ms, "criticalPath": ordered, "criticalMs": wall_ms, "parallel": 1 },
        "userId": user.id,
        "projectId": project.id,
        "sessionId": session,
        "createdAt": started,
        "finishedAt": now(),
    });

    let mut state = store.lock();
    if !state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| runs.iter().any(|r| r.get("id") == run.get("id")))
        .unwrap_or(false)
    {
        state
            .extra
            .entry("runs".to_string())
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("runs is an array")
            .push(run.clone());
    }
    if !state
        .extra
        .get("plans")
        .and_then(Value::as_array)
        .map(|plans| plans.iter().any(|p| p.get("id") == plan.get("id")))
        .unwrap_or(false)
    {
        state
            .extra
            .entry("plans".to_string())
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("plans is an array")
            .push(plan.clone());
    }
    let tasks = state
        .extra
        .entry("tasks".to_string())
        .or_insert_with(|| json!([]));
    if !tasks
        .as_array()
        .map(|list| list.iter().any(|t| t.get("id") == task.get("id")))
        .unwrap_or(false)
    {
        tasks.as_array_mut().expect("tasks is an array").push(task.clone());
    }
    store.save(&state).map_err(|e| e.to_string())?;
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(id: &str, inputs: Value) -> Value {
        json!({ "id": id, "cardId": "gc:operator/x", "inputs": inputs, "params": {} })
    }

    #[test]
    fn references_are_read_in_both_forms() {
        assert_eq!(
            parse_ref("step:s1.table"),
            Some(InputRef::Step { step: "s1".into(), port: "table".into() })
        );
        assert_eq!(parse_ref("card:gc:data/x"), Some(InputRef::Card("gc:data/x".into())));
        assert_eq!(parse_ref("@task.area"), None);
    }

    #[test]
    fn steps_come_after_the_steps_they_read() {
        let steps = vec![
            step("s2", json!({ "features": "step:s1.table" })),
            step("s1", json!({})),
        ];
        assert_eq!(order(&steps).unwrap(), vec!["s1", "s2"]);
    }

    #[test]
    fn a_cycle_is_refused_rather_than_looped() {
        let steps = vec![
            step("a", json!({ "x": "step:b.out" })),
            step("b", json!({ "x": "step:a.out" })),
        ];
        assert_eq!(order(&steps).unwrap_err(), "CYCLE");
    }
}