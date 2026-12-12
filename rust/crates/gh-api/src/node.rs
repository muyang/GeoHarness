//! Talking to a GeoNode: the GeoMCP client, and the node registry.
//!
//! The node is a real peer, not a stub: `http://100.83.183.86:9861` answers
//! `geo.health`, `geo.capabilities` and `geo.execute` over JSON-RPC at `/geomcp`.
//! The protocol work (envelope, ids, errors) belongs to the SDK, so this module
//! only carries the platform's side: which nodes exist, what they expose, and how
//! a plan step becomes an `geo.execute` call.
//!
//! Nodes are configured, not discovered: `GH_NODES` holds a JSON array of
//! `{"id","url","label"}`. A fresh deployment has none, and the executor says so
//! instead of pretending a card ran.

use std::time::Duration;

use geonexus_core::transport::StdHttpTransport;
use geonexus_core::GeoMcpClient;
use serde_json::Value;

use crate::value;

/// A node the platform may send work to.
#[derive(Debug, Clone)]
pub struct Node {
    pub id: String,
    pub url: String,
    pub label: String,
    /// `x-api-key` the node expects; every `geo.execute` call is refused without
    /// one. `geo.health` and `geo.capabilities` answer without it.
    pub key: Option<String>,
}

/// Read `GH_NODES`: `[{"id":"ggpg","url":"http://…","label":"GGPG Node"}]`.
pub fn configured() -> Vec<Node> {
    let Ok(raw) = std::env::var("GH_NODES") else {
        return Vec::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<Value>>(&raw) else {
        tracing::warn!("GH_NODES is not a JSON array; no nodes registered");
        return Vec::new();
    };
    list.iter()
        .filter_map(|entry| {
            let url = entry.get("url").and_then(Value::as_str)?.to_string();
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| url.split("//").nth(1)?.split(':').next().map(str::to_string))?;
            Some(Node {
                id,
                label: entry
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or(&url)
                    .to_string(),
                key: entry
                    .get("key")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| std::env::var("GH_NODE_KEY").ok())
                    .filter(|k| !k.is_empty()),
                url,
            })
        })
        .collect()
}

pub fn find(node_id: &str) -> Option<Node> {
    configured().into_iter().find(|n| n.id == node_id)
}

/// What a `geo.execute` returned, or why it failed.
pub struct CallResult {
    pub ok: bool,
    pub result: Value,
    pub error: Option<String>,
}

/// `geo.execute` on one node. Blocking: the SDK transport is synchronous, so the
/// caller runs this on a blocking thread rather than stalling the runtime.
pub fn execute(node: &Node, skill: &str, inputs: Value, params: Value) -> CallResult {
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(60));
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    let mut payload = serde_json::Map::new();
    payload.insert("skill".into(), Value::String(skill.to_string()));
    payload.insert("inputs".into(), inputs);
    payload.insert("params".into(), params);
    let Some(as_sdk) = value::to_sdk(&Value::Object(payload)) else {
        return CallResult {
            ok: false,
            result: Value::Null,
            error: Some("the call payload is not JSON".into()),
        };
    };
    match client.execute(as_sdk) {
        Ok(result) => CallResult {
            ok: true,
            result: value::from_sdk(&result),
            error: None,
        },
        Err(error) => CallResult {
            ok: false,
            result: Value::Null,
            error: Some(error.to_string()),
        },
    }
}

/// `geo.capabilities`: what this node can do (skills, and the cards it publishes).
pub fn capabilities(node: &Node) -> Result<Value, String> {
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(15));
    let client = GeoMcpClient::new(&node.url, &transport);
    client
        .capabilities()
        .map(|json| value::from_sdk(&json))
        .map_err(|e| e.to_string())
}

/// `geo.health`: liveness and the node's self-checks.
pub fn health(node: &Node) -> Result<Value, String> {
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(10));
    let client = GeoMcpClient::new(&node.url, &transport);
    client
        .health()
        .map(|json| value::from_sdk(&json))
        .map_err(|e| e.to_string())
}

/// The skill a card's binding names: `geomcp://node/layer.get` → `layer.get`.
pub fn skill_of(card: &Value) -> Option<String> {
    let binding = card.get("invocable")?.get("binding")?;
    if binding.get("protocol").and_then(Value::as_str) != Some("geomcp") {
        return None;
    }
    if let Some(tool) = binding.get("tool").and_then(Value::as_str) {
        return Some(tool.to_string());
    }
    let uri = binding.get("uri").and_then(Value::as_str)?;
    let rest = uri.strip_prefix("geomcp://")?;
    let (_, tool) = rest.split_once('/')?;
    (!tool.is_empty()).then(|| tool.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_binding_names_its_skill() {
        let card = serde_json::json!({
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/layer.get" } }
        });
        assert_eq!(skill_of(&card).as_deref(), Some("layer.get"));
    }

    #[test]
    fn a_non_geomcp_binding_names_nothing() {
        let card = serde_json::json!({
            "invocable": { "binding": { "protocol": "local", "uri": "local://x" } }
        });
        assert_eq!(skill_of(&card), None);
    }

    #[test]
    fn nodes_come_from_the_environment() {
        // The environment is process-wide; set it once for this test.
        std::env::set_var(
            "GH_NODES",
            r#"[{"id":"ggpg","url":"http://127.0.0.1:9","label":"GGPG"}]"#,
        );
        let nodes = configured();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].id, "ggpg");
        assert_eq!(find("ggpg").unwrap().url, "http://127.0.0.1:9");
        assert!(find("nope").is_none());
        std::env::remove_var("GH_NODES");
    }
}