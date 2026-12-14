//! Acquiring a source into the catalogue: fetch a remote file, check it, make a
//! card — the `url` half of `POST /api/gaps/acquire`.
//!
//! Three rules, in order of how badly they hurt if broken:
//!
//! 1. **Only public HTTPS.** The server fetches a URL a user typed, which is a
//!    back door into the machine it runs on unless it is closed: no `http:`, no
//!    `file:`, and no host that resolves to a private, loopback or link-local
//!    address. The check happens on the resolved address, not the name, because a
//!    name can point anywhere.
//! 2. **Only data that parses.** A GeoJSON `FeatureCollection` with at least one
//!    feature, or a CSV with a header and a row. Anything else is refused with
//!    what was found instead — a card that cannot be read is worse than no card.
//! 3. **Say where it came from.** The card records the URL, when it was fetched,
//!    how many features it holds, and its bounding box, so a result built on it
//!    can be traced back to the bytes that produced it.
//!
//! Acquiring from a node's data list (`kind: "node"`) is not implemented: that
//! needs the node's download queue and its file transport.

use std::io::Write;
use std::net::IpAddr;
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::ApiError;
use crate::store::Shared;

/// Refuse a response larger than this: a data file we cannot read in one go is
/// not one we can card honestly.
const MAX_BYTES: usize = 50 * 1024 * 1024;

fn allow_local() -> bool {
    std::env::var("GH_ACQUIRE_ALLOW_LOCAL")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_documentation()
                // 100.64/10 carrier-grade NAT, and the 0.0.0.0/8 "this network".
                || (v4.octets()[0] == 100 && (64..128).contains(&v4.octets()[1]))
                || v4.octets()[0] == 0
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // unique local
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link local
        }
    }
}

/// Check the URL before a byte is read: scheme, host, and every address it
/// resolves to.
pub fn check_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("that is not a URL: {e}"))?;
    let local_ok = allow_local();
    match parsed.scheme() {
        "https" => {}
        // Plain http is only ever allowed through the test-only switch: it exists
        // so the acquisition path can be exercised without a TLS server.
        "http" if local_ok => {}
        other => return Err(format!("only https is allowed (got {other})")),
    }
    let host = parsed.host_str().ok_or_else(|| "the URL has no host".to_string())?;
    let port = parsed.port_or_known_default().unwrap_or(443);
    // A host that is already an IP needs no lookup; a name is resolved and every
    // answer is checked, because a public name can point at a private address.
    let addresses: Vec<IpAddr> = match host.parse::<IpAddr>() {
        Ok(ip) => vec![ip],
        Err(_) => std::net::ToSocketAddrs::to_socket_addrs(&(host, port))
            .map_err(|e| format!("could not resolve {host}: {e}"))?
            .map(|addr| addr.ip())
            .collect(),
    };
    if addresses.is_empty() {
        return Err(format!("could not resolve {host}"));
    }
    if !local_ok {
        if let Some(bad) = addresses.into_iter().find(|ip| is_private(*ip)) {
            return Err(format!(
                "{host} resolves to {bad}, which is a private address; refusing to fetch it"
            ));
        }
    }
    Ok(())
}

/// What a fetched body turned out to be.
pub enum Fetched {
    GeoJson { features: usize, bbox: Option<[f64; 4]> },
    Csv { rows: usize },
}

fn extend_bbox(bbox: &mut Option<[f64; 4]>, coords: &Value) {
    fn walk(value: &Value, bbox: &mut Option<[f64; 4]>) {
        match value {
            Value::Array(items) => {
                // A position is [lon, lat, ...]; anything else is a list of them.
                if items.len() >= 2 && items[0].is_number() && items[1].is_number() {
                    let lon = items[0].as_f64().unwrap_or(0.0);
                    let lat = items[1].as_f64().unwrap_or(0.0);
                    let current = bbox.get_or_insert([lon, lat, lon, lat]);
                    current[0] = current[0].min(lon);
                    current[1] = current[1].min(lat);
                    current[2] = current[2].max(lon);
                    current[3] = current[3].max(lat);
                } else {
                    for item in items {
                        walk(item, bbox);
                    }
                }
            }
            Value::Object(map) => {
                if let Some(coords) = map.get("coordinates") {
                    walk(coords, bbox);
                }
                if let Some(geometry) = map.get("geometry") {
                    walk(geometry, bbox);
                }
            }
            _ => {}
        }
    }
    walk(coords, bbox);
}

/// Parse a body as GeoJSON or CSV, or say what it looked like instead.
pub fn classify(body: &str) -> Result<Fetched, String> {
    let trimmed = body.trim_start();
    if trimmed.starts_with('{') {
        let parsed: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("the file is JSON but does not parse: {e}"))?;
        let kind = parsed.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "FeatureCollection" {
            return Err(format!(
                "the JSON is a {kind:?}, not a GeoJSON FeatureCollection"
            ));
        }
        let features = parsed
            .get("features")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if features.is_empty() {
            return Err("the FeatureCollection has no features".into());
        }
        let mut bbox: Option<[f64; 4]> = None;
        for feature in &features {
            extend_bbox(&mut bbox, &feature["geometry"]);
        }
        return Ok(Fetched::GeoJson {
            features: features.len(),
            bbox,
        });
    }
    // CSV: a header line with a comma is the minimum that can be read at all.
    let mut lines = trimmed.lines().filter(|l| !l.trim().is_empty());
    let Some(header) = lines.next() else {
        return Err("the file is empty".into());
    };
    if !header.contains(',') {
        return Err("the file is neither GeoJSON nor CSV (no comma in the first line)".into());
    }
    let rows = lines.count();
    if rows == 0 {
        return Err("the CSV has a header but no rows".into());
    }
    Ok(Fetched::Csv { rows })
}

fn slug(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            // Every separator collapses to one dash, so names cannot run together.
            out.push('-');
        }
        if out.len() >= 40 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

fn file_name(url: &str, is_json: bool) -> String {
    let base = url.rsplit('/').next().unwrap_or("data");
    let base = base.split(['?', '#']).next().unwrap_or("data");
    let stem = slug(base.rsplit_once('.').map(|(s, _)| s).unwrap_or(base));
    let stem = if stem.is_empty() { "data".to_string() } else { stem };
    format!("{stem}.{}", if is_json { "geojson" } else { "csv" })
}

/// Fetch one URL and describe what it holds. Blocking: callers run it on the
/// blocking pool.
fn fetch(url: &str) -> Result<(String, Fetched), String> {
    check_url(url)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            // A redirect is another fetch: the same address rules apply.
            if attempt.previous().len() > 5 {
                return attempt.error("too many redirects");
            }
            match check_url(attempt.url().as_str()) {
                Ok(()) => attempt.follow(),
                Err(_) => attempt.error("redirect to a refused address"),
            }
        }))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client.get(url).send().map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {} from {url}", response.status()));
    }
    if let Some(length) = response.content_length() {
        if length as usize > MAX_BYTES {
            return Err(format!("the file is {length} bytes, larger than the 50 MB limit"));
        }
    }
    let bytes = response.bytes().map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("the file is {} bytes, larger than the 50 MB limit", bytes.len()));
    }
    let body = String::from_utf8(bytes.to_vec())
        .map_err(|_| "the file is not UTF-8 text; only GeoJSON and CSV are supported".to_string())?;
    let kind = classify(&body)?;
    Ok((body, kind))
}

/// `POST /api/gaps/acquire`: fetch each URL, then add a card for what it holds.
pub fn acquire(
    store: &Shared,
    user: &gh_core::User,
    project_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let semantic = body.get("semantic").and_then(Value::as_str).unwrap_or("");
    let known = {
        let state = store.lock();
        state
            .extra
            .get("concepts")
            .and_then(Value::as_array)
            .map(|list| list.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(semantic)))
            .unwrap_or(false)
    };
    if !known {
        return Err(ApiError::bad_request(format!("unknown concept {semantic}")));
    }
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        return Err(ApiError::bad_request("nothing to get"));
    }

    let job_id = gh_core::new_id("acq");
    let mut results: Vec<Value> = Vec::new();
    for item in items.iter().take(8) {
        let kind = item.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind == "node" {
            let entry = item.get("entry").and_then(Value::as_str).unwrap_or("");
            let wanted_node = item.get("node").and_then(Value::as_str).unwrap_or("");
            if entry.is_empty() || wanted_node.is_empty() {
                results.push(json!({ "kind": "node", "status": "refused", "error": "node and entry are required" }));
                continue;
            }
            match fetch_from_node(item_semantic_of(item, semantic), wanted_node, entry) {
                Ok(report) => results.push(report),
                Err(error) => results.push(json!({ "kind": "node", "status": "failed", "error": error })),
            }
            continue;
        }
        if kind != "url" {
            results.push(json!({ "kind": kind, "status": "refused", "error": "kind must be url or node" }));
            continue;
        }
        let url = item.get("url").and_then(Value::as_str).unwrap_or("");
        if url.is_empty() {
            results.push(json!({ "kind": "url", "status": "refused", "error": "url is required" }));
            continue;
        }
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| url.to_string());
        let item_semantic = item
            .get("semantic")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(semantic);
        if !known_semantic(store, item_semantic) {
            results.push(json!({
                "kind": "url", "url": url, "status": "refused",
                "error": format!("unknown concept {item_semantic}"),
            }));
            continue;
        }

        let outcome = fetch(url);
        let (body_text, kind_of) = match outcome {
            Ok(pair) => pair,
            Err(error) => {
                results.push(json!({ "kind": "url", "url": url, "status": "failed", "error": error }));
                continue;
            }
        };

        // Store the bytes, then describe them in a card.
        let file = file_name(url, matches!(kind_of, Fetched::GeoJson { .. }));
        let relative = format!("sources/{}/{}", slug(item_semantic), file);
        let root = crate::files::data_dir();
        let path = root.join(&relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| ApiError::new(500, format!("could not store the file: {e}")))?;
        }
        let mut handle = std::fs::File::create(&path)
            .map_err(|e| ApiError::new(500, format!("could not store the file: {e}")))?;
        handle
            .write_all(body_text.as_bytes())
            .map_err(|e| ApiError::new(500, format!("could not store the file: {e}")))?;

        let card_id = format!("gc:data/{}", slug(&name).replace('-', "."));
        let (hint, bbox, count) = match &kind_of {
            Fetched::GeoJson { features, bbox } => (
                format!("{features} features"),
                bbox.map(|b| json!(b)),
                json!(features),
            ),
            Fetched::Csv { rows } => (format!("{rows} rows"), None, json!(rows)),
        };
        let mut coverage = json!({});
        if let Some(bbox) = bbox.clone() {
            coverage["bbox"] = bbox;
        }
        let card = json!({
            "id": card_id,
            "version": "1.0.0",
            "type": "data",
            "source": "public",
            "status": "public",
            "discoverable": {
                "name": { "en": name },
                "summary": { "en": format!("Acquired from {url} on {}. {hint}.", gh_core::now_iso()) },
                "provider": { "id": "acquired", "name": "Acquired source" },
                "topics": [],
                "concepts": [item_semantic],
                "keywords": ["acquired"],
                "coverage": coverage,
            },
            "invocable": {
                "binding": { "protocol": "local", "uri": format!("file://{relative}") },
                "auth": "public",
                "inputs": [],
                "outputs": [{
                    "name": "features",
                    "kind": if matches!(kind_of, Fetched::GeoJson { .. }) { "vector" } else { "table" },
                    "semantic": item_semantic,
                }],
                "params": [],
            },
            "provenance": { "url": url, "fetchedAt": gh_core::now_iso(), "rows": count },
        });

        let mut state = store.lock();
        let exists = state
            .user_cards
            .iter()
            .any(|c| c.get("id").and_then(Value::as_str) == Some(card_id.as_str()));
        if exists {
            state
                .user_cards
                .retain(|c| c.get("id").and_then(Value::as_str) != Some(card_id.as_str()));
        }
        state.user_cards.push(card.clone());
        state.ownership.insert(
            card_id.clone(),
            gh_store::Ownership {
                user_id: user.id.clone(),
                project_id: project_id.to_string(),
            },
        );
        store.save(&state)?;
        results.push(json!({
            "kind": "url",
            "url": url,
            "status": "ok",
            "cardId": card_id,
            "file": relative,
            "features": count,
        }));
    }

    let done = results.iter().filter(|r| r["status"] == "ok").count();
    let job = json!({
        "id": job_id,
        "kind": "acquire",
        "semantic": semantic,
        "status": if done == results.len() { "done" } else if done == 0 { "failed" } else { "partial" },
        "createdAt": gh_core::now_iso(),
        "finishedAt": gh_core::now_iso(),
        "userId": user.id,
        "total": results.len(),
        "done": done,
        "items": results,
    });
    let mut state = store.lock();
    state
        .extra
        .entry("acquisitions".to_string())
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .expect("acquisitions is an array")
        .push(job.clone());
    store.save(&state)?;
    Ok(job)
}


fn item_semantic_of<'a>(item: &'a Value, fallback: &'a str) -> &'a str {
    item.get("semantic")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback)
}

/// Take one entry from a node's data list.
///
/// The download happens **on the node** (`harvest.fetch`), which is where the
/// bytes belong: the card that describes the result already points at that node,
/// and our catalogue only needs to know the entry is ready and what it holds.
pub fn fetch_from_node(semantic: &str, node_id: &str, entry: &str) -> Result<Value, String> {
    let peer = crate::node::find(node_id).ok_or_else(|| format!("unknown node {node_id}"))?;
    // What the node says about the entry, before and after asking it to fetch.
    let list = crate::node::execute(&peer, json!({ "skill": "harvest.list", "params": {} }));
    if !list.ok {
        return Err(list.error.unwrap_or_else(|| "harvest.list failed".into()));
    }
    let outputs = list
        .result
        .get("outputs")
        .cloned()
        .unwrap_or_else(|| list.result.clone());
    let items = outputs
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let Some(found) = items
        .iter()
        .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some(entry))
    else {
        return Err(format!("{node_id} has no data entry \"{entry}\""));
    };
    let state = found.get("state").and_then(Value::as_str).unwrap_or("");

    // Not downloaded yet: ask the node to do it, then report where it stands.
    if state != "ready" {
        let fetched = crate::node::execute(
            &peer,
            json!({ "skill": "harvest.fetch", "params": { "ids": [entry] } }),
        );
        if !fetched.ok {
            return Err(fetched.error.unwrap_or_else(|| "harvest.fetch failed".into()));
        }
        let queued = fetched
            .result
            .get("outputs")
            .and_then(|o| o.get("queued"))
            .cloned()
            .unwrap_or(Value::Null);
        return Ok(json!({
            "kind": "node",
            "node": node_id,
            "entry": entry,
            "status": "queued",
            "state": queued.get(0).and_then(|q| q.get("state")).and_then(Value::as_str).unwrap_or("queued"),
            "cardId": found.get("card"),
        }));
    }

    Ok(json!({
        "kind": "node",
        "node": node_id,
        "entry": entry,
        "status": "ok",
        "state": state,
        "cardId": found.get("card"),
        "semantic": found.get("semantic").and_then(Value::as_str).unwrap_or(semantic),
        "features": found.get("info").and_then(|i| i.get("features")),
        "bbox": found.get("info").and_then(|i| i.get("bbox")),
        "bytes": found.get("bytes"),
        "license": found.get("license"),
    }))
}

fn known_semantic(store: &Shared, semantic: &str) -> bool {
    let state = store.lock();
    state
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .map(|list| list.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(semantic)))
        .unwrap_or(false)
}

/// `GET /api/gaps/acquire/{id}`: the job, if it belongs to this user.
pub fn status(store: &Shared, user: &gh_core::User, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .extra
        .get("acquisitions")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|job| {
                    job.get("id").and_then(Value::as_str) == Some(id)
                        && job.get("userId").and_then(Value::as_str) == Some(user.id.as_str())
                })
                .cloned()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `GH_ACQUIRE_ALLOW_LOCAL` is process-wide; the tests that set it take the
    /// lock so the others never observe it.
    fn local_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::test_env::lock()
    }

    #[test]
    fn only_https_and_only_public_hosts() {
        let _guard = local_guard();
        assert!(check_url("http://example.org/data.geojson").is_err());
        assert!(check_url("file:///etc/passwd").is_err());
        assert!(check_url("https://127.0.0.1/x").is_err(), "loopback must be refused");
        assert!(check_url("https://10.0.0.5/x").is_err());
        assert!(check_url("https://192.168.1.5/x").is_err());
        assert!(check_url("https://169.254.169.254/latest/meta-data").is_err(), "metadata endpoint");
        assert!(check_url("ftp://example.org/x").is_err());
    }

    #[test]
    fn a_local_fetch_can_be_allowed_for_tests_only() {
        let _guard = local_guard();
        std::env::set_var("GH_ACQUIRE_ALLOW_LOCAL", "1");
        assert!(check_url("https://127.0.0.1:8443/x.geojson").is_ok());
        std::env::remove_var("GH_ACQUIRE_ALLOW_LOCAL");
    }

    #[test]
    fn geojson_is_read_with_its_feature_count_and_box() {
        let body = r#"{"type":"FeatureCollection","features":[
            {"type":"Feature","geometry":{"type":"Point","coordinates":[114.3,30.6]}},
            {"type":"Feature","geometry":{"type":"Point","coordinates":[114.1,30.4]}}
        ]}"#;
        match classify(body).unwrap() {
            Fetched::GeoJson { features, bbox } => {
                assert_eq!(features, 2);
                let bbox = bbox.unwrap();
                assert_eq!(bbox[0], 114.1);
                assert_eq!(bbox[3], 30.6);
            }
            _ => panic!("expected GeoJSON"),
        }
    }

    #[test]
    fn a_csv_needs_a_header_and_a_row() {
        assert!(matches!(classify("a,b\n1,2\n").unwrap(), Fetched::Csv { rows: 1 }));
        assert!(classify("a,b\n").is_err());
        assert!(classify("no commas here\n").is_err());
    }

    #[test]
    fn json_that_is_not_a_feature_collection_is_refused() {
        assert!(classify(r#"{"type":"Feature"}"#).is_err());
        assert!(classify(r#"{"type":"FeatureCollection","features":[]}"#).is_err());
        assert!(classify("{not json").is_err());
    }
}