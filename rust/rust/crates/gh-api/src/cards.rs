//! Card checking: a port of `server/cardcheck.ts`, plus a bridge to the SDK.
//!
//! Two dialects meet here, and they are not the same contract:
//!
//! * a **GeoHarness card** (`gc:data/…`, `discoverable`/`invocable`/… — what this
//!   platform registers), described by `shared/schema/geocard.ts`;
//! * a **GeoNexus GeoCard** (`geocard_version` + top-level `name`/`description`),
//!   described by the published JSON Schema that `geonexus-core` embeds.
//!
//! So the split is explicit: cards carrying `geocard_version` are validated by the
//! SDK (one implementation of that schema, not a second one here), and everything
//! else goes through the platform's own rules. Pretending the SDK schema validates
//! platform cards would reject every one of them; pretending the platform rules
//! validate GeoNexus cards would accept shapes the schema forbids.

use geonexus_core::geocard::card_errors;
use serde_json::{json, Value};

use crate::value;

pub const LEVEL_NAMES: [&str; 5] = [
    "undescribed",
    "discoverable",
    "invocable",
    "composable",
    "verifiable",
];

const TYPES: [&str; 7] = [
    "data",
    "operator",
    "model",
    "agent",
    "skill",
    "workflow",
    "knowledge",
];
const SOURCES: [&str; 3] = ["public", "third_party", "local"];
const STATUSES: [&str; 5] = ["draft", "prerelease", "review", "public", "deprecated"];
const PROTOCOLS: [&str; 4] = ["geomcp", "http", "local", "catalog"];
const AUTH: [&str; 3] = ["public", "project", "request"];
const PORT_KINDS: [&str; 7] = [
    "raster", "vector", "table", "scalar", "text", "graph", "document",
];

#[derive(Debug, Clone, PartialEq)]
pub struct Check {
    pub severity: &'static str,
    pub code: &'static str,
    pub message: String,
    pub params: Option<Value>,
}

impl Check {
    fn pass(code: &'static str, message: impl Into<String>) -> Self {
        Self { severity: "pass", code, message: message.into(), params: None }
    }
    fn warn(code: &'static str, message: impl Into<String>) -> Self {
        Self { severity: "warning", code, message: message.into(), params: None }
    }
    fn error(code: &'static str, message: impl Into<String>) -> Self {
        Self { severity: "error", code, message: message.into(), params: None }
    }
    fn with_params(mut self, params: Value) -> Self {
        self.params = Some(params);
        self
    }

    pub fn to_json(&self) -> Value {
        let mut value = json!({
            "severity": self.severity,
            "code": self.code,
            "message": self.message,
        });
        if let Some(params) = &self.params {
            value["params"] = params.clone();
        }
        value
    }
}

#[derive(Debug, Clone)]
pub struct CheckResult {
    pub card: Option<Value>,
    pub level: u8,
    pub checks: Vec<Check>,
}

impl CheckResult {
    pub fn to_json(&self) -> Value {
        json!({
            "card": self.card,
            "level": self.level,
            "levelName": LEVEL_NAMES[self.level as usize],
            "checks": self.checks.iter().map(Check::to_json).collect::<Vec<_>>(),
        })
    }
}

/// Validate a card of either dialect.
pub fn check_card(input: &Value) -> CheckResult {
    if input.get("geocard_version").is_some() {
        return check_geonexus_card(input);
    }
    check_platform_card(input)
}

/// GeoNexus dialect: the SDK owns this schema, so ask it.
fn check_geonexus_card(input: &Value) -> CheckResult {
    let Some(as_sdk) = value::to_sdk(input) else {
        return CheckResult {
            card: None,
            level: 0,
            checks: vec![Check::error("SCHEMA", "card is not a JSON document")],
        };
    };
    let errors = card_errors(&as_sdk);
    if errors.is_empty() {
        CheckResult {
            card: Some(input.clone()),
            level: 0,
            checks: vec![Check::pass("SCHEMA_OK", "Matches the GeoCard schema")],
        }
    } else {
        CheckResult {
            card: None,
            level: 0,
            checks: errors
                .into_iter()
                .map(|message| Check::error("SCHEMA", message))
                .collect(),
        }
    }
}

/// Platform dialect: the rules of `shared/schema/geocard.ts`.
fn check_platform_card(input: &Value) -> CheckResult {
    let mut errors = Vec::new();
    let Some(card) = input.as_object() else {
        return CheckResult {
            card: None,
            level: 0,
            checks: vec![Check::error("SCHEMA", "card is not an object")],
        };
    };

    match card.get("id").and_then(Value::as_str) {
        Some(id) if valid_card_id(id) => {}
        Some(id) => errors.push(format!("id: \"{id}\" must look like gc:<type>/<name>")),
        None => errors.push("id: required".into()),
    }
    match card.get("version").and_then(Value::as_str) {
        Some(v) if valid_semver(v) => {}
        Some(v) => errors.push(format!("version: \"{v}\" is not a semantic version")),
        None => errors.push("version: required".into()),
    }
    for (field, allowed) in [
        ("type", &TYPES[..]),
        ("source", &SOURCES[..]),
        ("status", &STATUSES[..]),
    ] {
        match card.get(field).and_then(Value::as_str) {
            Some(v) if allowed.contains(&v) => {}
            Some(v) => errors.push(format!("{field}: \"{v}\" is not one of {allowed:?}")),
            None => errors.push(format!("{field}: required")),
        }
    }
    match card.get("discoverable") {
        Some(d) if d.is_object() => {
            let d = d.as_object().unwrap();
            for field in ["name", "summary"] {
                match d.get(field) {
                    Some(text) if is_localized_text(text) => {}
                    Some(_) => errors.push(format!(
                        "discoverable.{field}: needs at least one language of text"
                    )),
                    None => errors.push(format!("discoverable.{field}: required")),
                }
            }
            match d.get("provider") {
                Some(p) if p.get("id").and_then(Value::as_str).is_some()
                    && p.get("name").and_then(Value::as_str).is_some() => {}
                _ => errors.push("discoverable.provider: needs id and name".into()),
            }
        }
        _ => errors.push("discoverable: required".into()),
    }
    if let Some(invocable) = card.get("invocable") {
        if !invocable.is_object() {
            errors.push("invocable: expected an object".into());
        } else {
            let inv = invocable.as_object().unwrap();
            match inv.get("binding") {
                Some(b) => {
                    match b.get("protocol").and_then(Value::as_str) {
                        Some(p) if PROTOCOLS.contains(&p) => {}
                        Some(p) => errors.push(format!("binding.protocol: \"{p}\" is not allowed")),
                        None => errors.push("binding.protocol: required".into()),
                    }
                    if b.get("uri").and_then(Value::as_str).is_none() {
                        errors.push("binding.uri: required".into());
                    }
                }
                None => errors.push("invocable.binding: required".into()),
            }
            match inv.get("auth").and_then(Value::as_str) {
                Some(a) if AUTH.contains(&a) => {}
                _ => errors.push("invocable.auth: public, project or request".into()),
            }
            match inv.get("outputs").and_then(Value::as_array) {
                Some(outputs) if !outputs.is_empty() => {}
                _ => errors.push("invocable.outputs: at least one output".into()),
            }
            for port in inv
                .get("inputs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .chain(inv.get("outputs").and_then(Value::as_array).into_iter().flatten())
            {
                match port.get("kind").and_then(Value::as_str) {
                    Some(kind) if PORT_KINDS.contains(&kind) => {}
                    _ => errors.push("port.kind: not a data kind".into()),
                }
            }
        }
    }

    if !errors.is_empty() {
        return CheckResult {
            card: None,
            level: 0,
            checks: errors
                .into_iter()
                .map(|message| Check::error("SCHEMA", message))
                .collect(),
        };
    }

    let mut checks = vec![Check::pass("SCHEMA_OK", "Matches the GeoCard schema")];
    let card = input.as_object().expect("checked above");
    let discoverable = card["discoverable"].as_object().expect("checked above");

    if let Some(invocable) = card.get("invocable").and_then(Value::as_object) {
        let binding = invocable.get("binding").and_then(Value::as_object);
        if binding.and_then(|b| b.get("protocol")).and_then(Value::as_str) == Some("geomcp") {
            let uri = binding
                .and_then(|b| b.get("uri"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if valid_geomcp_uri(uri) {
                checks.push(Check::pass("BINDING_OK", "Binding is well-formed"));
            } else {
                checks.push(Check::error(
                    "BINDING_URI",
                    "GeoMCP binding must look like geomcp://<node>/<tool>",
                ));
            }
        }
        let ports: Vec<&Value> = invocable
            .get("inputs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .chain(invocable.get("outputs").and_then(Value::as_array).into_iter().flatten())
            .collect();
        for port in &ports {
            let name = port.get("name").and_then(Value::as_str).unwrap_or("?");
            let inherit = port.get("inherit");
            let semantic = port
                .get("semantic")
                .and_then(Value::as_str)
                .or_else(|| inherit.and_then(|i| i.get("semantic")).and_then(Value::as_str));
            if semantic.is_none() {
                checks.push(
                    Check::warn(
                        "NO_SEMANTIC",
                        format!("Port \"{name}\" has no semantic concept; automatic orchestration cannot use it"),
                    )
                    .with_params(json!({ "port": name })),
                );
            }
            let kind = port.get("kind").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "raster" | "vector" | "graph") {
                let crs = port
                    .get("crs")
                    .and_then(Value::as_str)
                    .or_else(|| inherit.and_then(|i| i.get("crs")).and_then(Value::as_str));
                if crs.is_none() {
                    checks.push(
                        Check::warn(
                            "NO_CRS",
                            format!("Port \"{name}\" does not declare a CRS (\"any\" if it accepts every CRS)"),
                        )
                        .with_params(json!({ "port": name })),
                    );
                }
            }
        }
        for param in invocable
            .get("params")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let kind = param.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "int" | "number") && param.get("unit").is_none() {
                let name = param.get("name").and_then(Value::as_str).unwrap_or("?");
                checks.push(
                    Check::warn(
                        "IMPLICIT_UNIT",
                        format!("Parameter \"{name}\" has an implicit unit"),
                    )
                    .with_params(json!({ "param": name })),
                );
            }
        }
        if card.get("composable").map(Value::is_null).unwrap_or(true) {
            checks.push(Check::warn(
                "NO_OUTPUT_SEMANTICS",
                "Output semantics not declared: required for automatic orchestration",
            ));
        }
    }

    if discoverable.get("license").and_then(Value::as_str).is_none() {
        checks.push(Check::error(
            "NO_LICENSE",
            "No license declared for the resource or the data it bundles",
        ));
    }
    let languages = discoverable
        .get("name")
        .and_then(Value::as_object)
        .map(|name| name.len())
        .unwrap_or(0);
    if languages < 2 {
        checks.push(Check::warn(
            "ONE_LANGUAGE",
            "Name in one language only; cross-lingual search will rely on GeoKG",
        ));
    }

    CheckResult {
        card: Some(input.clone()),
        level: description_level(card),
        checks,
    }
}

/// `descriptionLevel()` in `shared/schema/geocard.ts`.
pub fn description_level(card: &serde_json::Map<String, Value>) -> u8 {
    let Some(discoverable) = card.get("discoverable").and_then(Value::as_object) else {
        return 0;
    };
    if discoverable.get("name").is_none() || discoverable.get("summary").is_none() {
        return 0;
    }
    let Some(invocable) = card.get("invocable").and_then(Value::as_object) else {
        return 1;
    };
    let ports: Vec<&Value> = invocable
        .get("inputs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .chain(invocable.get("outputs").and_then(Value::as_array).into_iter().flatten())
        .collect();
    let ports_composable = ports.iter().all(|p| {
        let inherit = p.get("inherit");
        let semantic = p.get("semantic").and_then(Value::as_str).is_some()
            || inherit.and_then(|i| i.get("semantic")).and_then(Value::as_str).is_some();
        let kind = p.get("kind").and_then(Value::as_str).unwrap_or("");
        let crs = p.get("crs").and_then(Value::as_str).is_some()
            || inherit.and_then(|i| i.get("crs")).and_then(Value::as_str).is_some();
        semantic && (matches!(kind, "text" | "document" | "scalar" | "table") || crs)
    });
    let params_composable = invocable
        .get("params")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .all(|p| {
            let kind = p.get("type").and_then(Value::as_str).unwrap_or("");
            if !matches!(kind, "int" | "number") {
                return true;
            }
            let name = p.get("name").and_then(Value::as_str).unwrap_or("");
            p.get("unit").is_some() || name.contains("count") || name.contains("steps") || name.starts_with("n_") || name == "k"
        });
    if card.get("composable").is_none() || !ports_composable || !params_composable {
        return 2;
    }
    match card
        .get("verifiable")
        .and_then(|v| v.get("qualityCriteria"))
        .and_then(Value::as_array)
    {
        Some(criteria) if !criteria.is_empty() => 4,
        _ => 3,
    }
}

fn is_localized_text(value: &Value) -> bool {
    value
        .as_object()
        .map(|map| {
            !map.is_empty()
                && map
                    .values()
                    .all(|v| v.as_str().map(|s| !s.is_empty()).unwrap_or(false))
        })
        .unwrap_or(false)
}

fn valid_card_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("gc:") else {
        return false;
    };
    let Some((kind, name)) = rest.split_once('/') else {
        return false;
    };
    !kind.is_empty()
        && kind.chars().all(|c| c.is_ascii_lowercase())
        && !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn valid_semver(version: &str) -> bool {
    let core = version.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

fn valid_geomcp_uri(uri: &str) -> bool {
    let Some(rest) = uri.strip_prefix("geomcp://") else {
        return false;
    };
    let Some((node, tool)) = rest.split_once('/') else {
        return false;
    };
    !node.is_empty() && !tool.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card() -> Value {
        json!({
            "id": "gc:data/demo",
            "version": "1.0.0",
            "type": "data",
            "source": "local",
            "status": "draft",
            "discoverable": {
                "name": { "en": "Demo", "zh-CN": "示例" },
                "summary": { "en": "A demo card" },
                "provider": { "id": "u_1", "name": "ann" },
                "license": "CC0-1.0"
            }
        })
    }

    #[test]
    fn a_minimal_platform_card_passes() {
        let result = check_card(&card());
        assert!(result.card.is_some());
        assert_eq!(result.level, 1);
        assert!(result.checks.iter().any(|c| c.code == "SCHEMA_OK"));
        assert!(!result.checks.iter().any(|c| c.severity == "error"));
    }

    #[test]
    fn bad_ids_and_versions_are_schema_errors() {
        let mut bad = card();
        bad["id"] = json!("not-a-card-id");
        bad["version"] = json!("1.0");
        let result = check_card(&bad);
        assert!(result.card.is_none());
        assert_eq!(result.level, 0);
        assert!(result.checks.iter().all(|c| c.code == "SCHEMA"));
        assert!(result.checks.iter().any(|c| c.message.contains("gc:<type>/<name>")));
    }

    #[test]
    fn a_missing_license_is_an_error_but_still_a_card() {
        let mut without = card();
        without["discoverable"].as_object_mut().unwrap().remove("license");
        let result = check_card(&without);
        assert!(result.card.is_some());
        assert!(result.checks.iter().any(|c| c.code == "NO_LICENSE" && c.severity == "error"));
    }

    #[test]
    fn invocable_cards_reach_level_two_and_are_checked_for_semantics() {
        let mut invocable = card();
        invocable["invocable"] = json!({
            "binding": { "protocol": "geomcp", "uri": "geomcp://node-a/zonal" },
            "auth": "public",
            "outputs": [{ "name": "table", "kind": "table" }]
        });
        let result = check_card(&invocable);
        assert!(result.card.is_some(), "{:?}", result.checks);
        assert_eq!(result.level, 2);
        assert!(result.checks.iter().any(|c| c.code == "BINDING_OK"));
        assert!(result.checks.iter().any(|c| c.code == "NO_SEMANTIC"));
    }

    #[test]
    fn a_bad_geomcp_binding_is_reported() {
        let mut invocable = card();
        invocable["invocable"] = json!({
            "binding": { "protocol": "geomcp", "uri": "http://wrong" },
            "auth": "public",
            "outputs": [{ "name": "table", "kind": "table", "semantic": "x.y", "crs": "EPSG:4326" }]
        });
        let result = check_card(&invocable);
        assert!(result.checks.iter().any(|c| c.code == "BINDING_URI"));
    }

    #[test]
    fn geonexus_cards_are_validated_by_the_sdk() {
        let geonexus = json!({
            "geocard_version": "1.0",
            "id": "demo.card",
            "type": "data",
            "name": "Demo",
            "description": "A GeoNexus card",
        });
        let result = check_card(&geonexus);
        assert!(result.card.is_some(), "{:?}", result.checks);
        assert_eq!(result.checks[0].code, "SCHEMA_OK");

        let mut broken = geonexus.clone();
        broken["type"] = json!("spaceship");
        let result = check_card(&broken);
        assert!(result.card.is_none());
        assert!(result.checks.iter().any(|c| c.message.contains("type")));
    }
}