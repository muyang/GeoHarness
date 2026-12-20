//! Writing GeoHarness cards into the GeoNexus registry (`submitForReview` and
//! `review` in the TypeScript server's SDK adapter).
//!
//! The registry is an ordinary HTTP service: `/cards` accepts a submitted card,
//! `/cards/{id}/{approve|reject}` records a decision. Reads stay open; writes
//! carry `X-API-Key: $GH_REGISTRY_KEY`. A submission replaces an earlier one
//! with the same id, so the old card is deleted first (a failure there is
//! ignored, exactly as in `SdkGeonexus.submitForReview`).

use std::time::Duration;

use serde_json::{json, Value};

use crate::node;

fn registry_url() -> String {
    std::env::var("GH_REGISTRY_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:8790".into())
        .trim_end_matches('/')
        .to_string()
}

fn registry_key() -> Option<String> {
    std::env::var("GH_REGISTRY_KEY")
        .ok()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

/// gc:data/osm-bus-stops ⇄ gh.data.osm-bus-stops, as the SDK's registry labels cards.
pub fn sdk_id(id: &str) -> String {
    format!(
        "gh.{}",
        id.strip_prefix("gc:").unwrap_or(id).replace('/', ".")
    )
}

fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new())
}

fn request(
    method: reqwest::Method,
    url: &str,
    body: Option<&Value>,
) -> Result<reqwest::blocking::Response, String> {
    let mut req = client().request(method, url);
    if let Some(key) = registry_key() {
        req = req.header("x-api-key", key);
    }
    if let Some(body) = body {
        req = req.json(body);
    }
    req.send().map_err(|e| e.to_string())
}

/// The GeoCard version the registry accepts. The local registry advertises no
/// version, so the safe answer is the version this build writes (1.1); an
/// explicit GH_GEOCARD_VERSION overrides it, mirroring the TypeScript server's
/// homeVersion(). A future registry that announces its versions could change
/// this; nothing in the current protocol asks more of a submission.
fn geocard_version() -> String {
    let forced = std::env::var("GH_GEOCARD_VERSION").unwrap_or_default();
    if forced == "1.0" || forced == "1.1" {
        forced
    } else {
        "1.1".into()
    }
}

fn en_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(obj) = value.as_object() {
        if let Some(text) = obj.get("en").and_then(Value::as_str) {
            return text.to_string();
        }
        if let Some(text) = obj.values().find_map(Value::as_str) {
            return text.to_string();
        }
    }
    String::new()
}

fn binding_target(card: &Value) -> Option<(String, String, String)> {
    let binding = card.get("invocable")?.get("binding")?;
    let protocol = binding.get("protocol").and_then(Value::as_str)?.to_string();
    let uri = binding.get("uri").and_then(Value::as_str)?.to_string();
    if protocol != "geomcp" {
        return None;
    }
    let rest = uri.strip_prefix("geomcp://")?;
    let node_id = rest.split('/').next()?.to_string();
    Some((protocol, uri, node_id))
}

fn node_url(node_id: &str) -> String {
    if node_id.starts_with("http://") || node_id.starts_with("https://") {
        return node_id.trim_end_matches('/').to_string();
    }
    node::find(node_id)
        .map(|n| n.url.trim_end_matches('/').to_string())
        .unwrap_or_else(|| "unknown".into())
}

fn sdk_card(card: &Value) -> Value {
    let discoverable = card.get("discoverable").cloned().unwrap_or(json!({}));
    let kind = match card.get("type").and_then(Value::as_str).unwrap_or("skill") {
        "operator" => "skill",
        other => other,
    };
    let mut payload = json!({
        "geocard_version": geocard_version(),
        "id": sdk_id(card.get("id").and_then(Value::as_str).unwrap_or("")),
        "type": kind,
        "name": en_text(discoverable.get("name").unwrap_or(&Value::Null)),
        "description": en_text(discoverable.get("summary").unwrap_or(&Value::Null)),
        "tags": discoverable.get("keywords").cloned().unwrap_or(json!([])),
        "access": {
            "protocol": card.pointer("/invocable/binding/protocol").cloned().unwrap_or(Value::Null),
            "endpoint": card.pointer("/invocable/binding/uri").cloned().unwrap_or(Value::Null),
        },
        "provenance": {
            "provider": discoverable.pointer("/provider/name").cloned().unwrap_or(Value::Null),
        },
    });
    if let Some(bbox) = discoverable.pointer("/coverage/bbox").filter(|b| b.is_array()) {
        payload["spatial"] = json!({ "bbox": bbox, "crs": "EPSG:4326" });
    }
    if let Some(license) = discoverable.get("license").filter(|l| l.is_string()) {
        payload["license"] = json!({ "name": license });
    }
    payload
}

fn node_url_for(card: &Value) -> String {
    binding_target(card)
        .map(|(_, _, id)| node_url(&id))
        .unwrap_or_else(|| "unknown".into())
}

/// `submitForReview`: replace an earlier submission of the same card, then submit
/// this one as pending. Returns the node URL used (for diagnostics) on success.
pub fn submit_for_review(card: &Value) -> Result<String, String> {
    let card = card.clone();
    std::thread::spawn(move || submit_for_review_inner(&card))
        .join()
        .map_err(|_| "registry submit thread panicked".to_string())?
}

fn submit_for_review_inner(card: &Value) -> Result<String, String> {
    let base = registry_url();
    let id = sdk_id(card.get("id").and_then(Value::as_str).unwrap_or(""));
    let node_url = node_url_for(card);
    let _ = request(
        reqwest::Method::DELETE,
        &format!("{base}/cards/{id}"),
        None,
    );
    let body = json!({ "card": sdk_card(card), "node_url": node_url, "status": "pending" });
    let response = request(
        reqwest::Method::POST,
        &format!("{base}/cards"),
        Some(&body),
    )?;
    if response.status().is_success() {
        Ok(node_url)
    } else {
        let status = response.status();
        let text = response.text().unwrap_or_default();
        Err(format!("HTTP {status}: {}", text.chars().take(200).collect::<String>()))
    }
}

/// `review`: send an approve/reject decision to the registry. The byline is
/// folded into the note, as in the TypeScript adapter.
pub fn review(card_id: &str, decision: &str, note: &str, by: &str) -> Result<(), String> {
    let card_id = card_id.to_string();
    let decision = decision.to_string();
    let note = note.to_string();
    let by = by.to_string();
    std::thread::spawn(move || review_inner(&card_id, &decision, &note, &by))
        .join()
        .map_err(|_| "registry review thread panicked".to_string())?
}

fn review_inner(card_id: &str, decision: &str, note: &str, by: &str) -> Result<(), String> {
    let base = registry_url();
    let id = sdk_id(card_id);
    let body = json!({ "note": format!("{note} (by {by})") });
    let response = request(
        reqwest::Method::POST,
        &format!("{base}/cards/{id}/{decision}"),
        Some(&body),
    )?;
    if response.status().is_success() {
        Ok(())
    } else {
        let status = response.status();
        let text = response.text().unwrap_or_default();
        Err(format!("HTTP {status}: {}", text.chars().take(200).collect::<String>()))
    }
}
