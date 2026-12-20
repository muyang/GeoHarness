//! Transport-neutral planning contracts (v1.1.4).
//!
//! Mirrors the Python `geonexus.planning` module and the TypeScript `planning.ts`.
//! Platform and GeoHarness must agree on what a task *is* and what a capability
//! *promises* before either can plan; these types are that agreement.
//!
//! Two rules carried over verbatim, because breaking them is silent:
//!   1. A profile describes a **claim**, never a permission or a proof.
//!   2. `result_role` must match `input_roles` at composition time. A footprint
//!      is not an analytic raster, and pretending otherwise produces a plausible
//!      but meaningless overlay.

use std::collections::BTreeMap;

use crate::error::{ContractValidationError, Error};
use crate::json::Json;

/// `Json::get_str` reads a field of a `Json`; these modules work on the
/// already-borrowed map, so give the map the same convenience.
trait StrField {
    fn get_str(&self, key: &str) -> Option<&str>;
}

impl StrField for BTreeMap<String, Json> {
    fn get_str(&self, key: &str) -> Option<&str> {
        self.get(key).and_then(Json::as_str)
    }
}

/// What a capability produces, in composition terms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanningRole {
    Catalogue,
    Footprint,
    AnalyticRaster,
    AnalyticVector,
    Table,
    Visualization,
    Report,
}

impl PlanningRole {
    pub const ALL: [PlanningRole; 7] = [
        PlanningRole::Catalogue,
        PlanningRole::Footprint,
        PlanningRole::AnalyticRaster,
        PlanningRole::AnalyticVector,
        PlanningRole::Table,
        PlanningRole::Visualization,
        PlanningRole::Report,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            PlanningRole::Catalogue => "catalogue",
            PlanningRole::Footprint => "footprint",
            PlanningRole::AnalyticRaster => "analytic_raster",
            PlanningRole::AnalyticVector => "analytic_vector",
            PlanningRole::Table => "table",
            PlanningRole::Visualization => "visualization",
            PlanningRole::Report => "report",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|role| role.as_str() == value)
    }
}

/// Post-execution evidence checks a profile may ask for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanningCheck {
    Provenance,
    ArtifactHash,
    RasterMetadata,
    StatisticsArithmetic,
    VectorFeatures,
    TableRows,
    TableIntegrity,
}

impl PlanningCheck {
    pub const ALL: [PlanningCheck; 7] = [
        PlanningCheck::Provenance,
        PlanningCheck::ArtifactHash,
        PlanningCheck::RasterMetadata,
        PlanningCheck::StatisticsArithmetic,
        PlanningCheck::VectorFeatures,
        PlanningCheck::TableRows,
        PlanningCheck::TableIntegrity,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            PlanningCheck::Provenance => "provenance",
            PlanningCheck::ArtifactHash => "artifact_hash",
            PlanningCheck::RasterMetadata => "raster_metadata",
            PlanningCheck::StatisticsArithmetic => "statistics_arithmetic",
            PlanningCheck::VectorFeatures => "vector_features",
            PlanningCheck::TableRows => "table_rows",
            PlanningCheck::TableIntegrity => "table_integrity",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|check| check.as_str() == value)
    }
}

/// How much review a profile's claims have received.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimStatus {
    Declared,
    ReviewedAdapter,
}

impl ClaimStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ClaimStatus::Declared => "declared",
            ClaimStatus::ReviewedAdapter => "reviewed_adapter",
        }
    }
}

/// A capability's planning promise.
#[derive(Debug, Clone, PartialEq)]
pub struct PlanningProfile {
    pub version: String,
    pub operation: String,
    pub result_role: PlanningRole,
    pub input_roles: BTreeMap<String, Vec<PlanningRole>>,
    pub quantities: Vec<String>,
    pub units: Vec<String>,
    pub spatial_scope: String,
    pub temporal_scope: String,
    pub method: String,
    pub limitations: Vec<String>,
    pub evidence: Vec<String>,
    pub checks: Vec<PlanningCheck>,
    pub table_keys: BTreeMap<String, Vec<String>>,
    pub expected_rows: BTreeMap<String, i64>,
    pub numeric_bounds: BTreeMap<String, Vec<f64>>,
    pub claim_status: Option<ClaimStatus>,
}

const PROFILE_FIELDS: [&str; 16] = [
    "version",
    "operation",
    "result_role",
    "input_roles",
    "quantities",
    "units",
    "spatial_scope",
    "temporal_scope",
    "method",
    "limitations",
    "evidence",
    "checks",
    "table_keys",
    "expected_rows",
    "numeric_bounds",
    "claim_status",
];

fn as_object<'a>(value: &'a Json, contract: &'static str) -> Result<&'a BTreeMap<String, Json>, Error> {
    value.as_object().ok_or_else(|| {
        Error::Contract(ContractValidationError::new(
            contract,
            vec!["expected a JSON object".to_string()],
        ))
    })
}

fn string_list(value: Option<&Json>, field: &str, errors: &mut Vec<String>) -> Vec<String> {
    let Some(value) = value else { return Vec::new() };
    match value.as_array() {
        None => {
            errors.push(format!("{}: expected array", field));
            Vec::new()
        }
        Some(items) => {
            let mut out = Vec::new();
            for (index, item) in items.iter().enumerate() {
                match item.as_str() {
                    Some(text) => out.push(text.to_string()),
                    None => errors.push(format!("{}[{}]: expected string", field, index)),
                }
            }
            out
        }
    }
}

impl PlanningProfile {
    /// Validate a profile. Every problem is reported, not just the first.
    pub fn from_json(value: &Json) -> Result<Self, Error> {
        let object = as_object(value, "PlanningProfile")?;
        let mut errors = Vec::new();

        for key in object.keys() {
            if !PROFILE_FIELDS.contains(&key.as_str()) {
                errors.push(format!("{}: unknown field", key));
            }
        }

        let version = object.get_str("version").unwrap_or("1.0").to_string();
        if version != "1.0" {
            errors.push(format!("version: expected \"1.0\", got {:?}", version));
        }

        let operation = match object.get_str("operation") {
            Some(value) if !value.is_empty() && value.chars().count() <= 100 => value.to_string(),
            Some(_) => {
                errors.push("operation: length must be 1..100".to_string());
                String::new()
            }
            None => {
                errors.push("operation: required".to_string());
                String::new()
            }
        };

        let result_role = match object.get_str("result_role") {
            Some(value) => match PlanningRole::parse(value) {
                Some(role) => role,
                None => {
                    errors.push(format!("result_role: {:?} is not a role", value));
                    PlanningRole::Catalogue
                }
            },
            None => {
                errors.push("result_role: required".to_string());
                PlanningRole::Catalogue
            }
        };

        let mut input_roles = BTreeMap::new();
        if let Some(raw) = object.get("input_roles") {
            match raw.as_object() {
                None => errors.push("input_roles: expected object".to_string()),
                Some(map) => {
                    for (parameter, roles) in map {
                        let Some(items) = roles.as_array() else {
                            errors.push(format!("input_roles.{}: expected array", parameter));
                            continue;
                        };
                        let mut parsed = Vec::new();
                        for (index, item) in items.iter().enumerate() {
                            match item.as_str().and_then(PlanningRole::parse) {
                                Some(role) => parsed.push(role),
                                None => errors.push(format!(
                                    "input_roles.{}[{}]: not a role",
                                    parameter, index
                                )),
                            }
                        }
                        input_roles.insert(parameter.clone(), parsed);
                    }
                }
            }
        }

        let mut checks = Vec::new();
        if let Some(raw) = object.get("checks") {
            match raw.as_array() {
                None => errors.push("checks: expected array".to_string()),
                Some(items) => {
                    for (index, item) in items.iter().enumerate() {
                        match item.as_str().and_then(PlanningCheck::parse) {
                            Some(check) => checks.push(check),
                            None => errors.push(format!("checks[{}]: not a check", index)),
                        }
                    }
                }
            }
        }

        let mut table_keys = BTreeMap::new();
        if let Some(raw) = object.get("table_keys") {
            match raw.as_object() {
                None => errors.push("table_keys: expected object".to_string()),
                Some(map) => {
                    for (key, value) in map {
                        table_keys.insert(
                            key.clone(),
                            string_list(Some(value), &format!("table_keys.{}", key), &mut errors),
                        );
                    }
                }
            }
        }

        let mut expected_rows = BTreeMap::new();
        if let Some(raw) = object.get("expected_rows") {
            match raw.as_object() {
                None => errors.push("expected_rows: expected object".to_string()),
                Some(map) => {
                    for (key, value) in map {
                        match value.as_i64() {
                            Some(rows) => {
                                expected_rows.insert(key.clone(), rows);
                            }
                            None => errors.push(format!("expected_rows.{}: expected integer", key)),
                        }
                    }
                }
            }
        }

        let mut numeric_bounds = BTreeMap::new();
        if let Some(raw) = object.get("numeric_bounds") {
            match raw.as_object() {
                None => errors.push("numeric_bounds: expected object".to_string()),
                Some(map) => {
                    for (key, value) in map {
                        let Some(items) = value.as_array() else {
                            errors.push(format!("numeric_bounds.{}: expected number[]", key));
                            continue;
                        };
                        let bounds: Vec<f64> = items.iter().filter_map(Json::as_f64).collect();
                        if bounds.len() != items.len() {
                            errors.push(format!("numeric_bounds.{}: expected number[]", key));
                        } else {
                            numeric_bounds.insert(key.clone(), bounds);
                        }
                    }
                }
            }
        }

        let claim_status = match object.get_str("claim_status") {
            None => None,
            Some("declared") => Some(ClaimStatus::Declared),
            Some("reviewed_adapter") => Some(ClaimStatus::ReviewedAdapter),
            Some(other) => {
                errors.push(format!("claim_status: {:?} is not a claim status", other));
                None
            }
        };

        let quantities = string_list(object.get("quantities"), "quantities", &mut errors);
        let units = string_list(object.get("units"), "units", &mut errors);
        let limitations = string_list(object.get("limitations"), "limitations", &mut errors);
        let evidence = string_list(object.get("evidence"), "evidence", &mut errors);

        if !errors.is_empty() {
            return Err(Error::Contract(ContractValidationError::new(
                "PlanningProfile",
                errors,
            )));
        }

        Ok(Self {
            version,
            operation,
            result_role,
            input_roles,
            quantities,
            units,
            spatial_scope: object.get_str("spatial_scope").unwrap_or("").to_string(),
            temporal_scope: object.get_str("temporal_scope").unwrap_or("").to_string(),
            method: object.get_str("method").unwrap_or("").to_string(),
            limitations,
            evidence,
            checks,
            table_keys,
            expected_rows,
            numeric_bounds,
            claim_status,
        })
    }
}

/// Read the planning profile attached to a card or binding.
///
/// A binding wins over the card: adapters may narrow a promise, never widen it.
pub fn profile_of(card: &Json, binding: Option<&Json>) -> Result<Option<PlanningProfile>, Error> {
    let from_binding = binding
        .and_then(|value| value.get("planning"))
        .filter(|value| !matches!(value, Json::Null));
    let from_card = card
        .get("x-geonexus")
        .and_then(|value| value.get("planning"))
        .filter(|value| !matches!(value, Json::Null));
    match from_binding.or(from_card) {
        None => Ok(None),
        Some(value) => PlanningProfile::from_json(value).map(Some),
    }
}

/// Check that an upstream result can feed a downstream parameter.
///
/// When the downstream declares no roles for `parameter`, anything is accepted.
/// The error text matches the Python and TypeScript SDKs on purpose.
pub fn check_role(
    upstream: Option<&PlanningProfile>,
    downstream: Option<&PlanningProfile>,
    parameter: &str,
) -> Result<(), Error> {
    let Some(allowed) = downstream.and_then(|profile| profile.input_roles.get(parameter)) else {
        return Ok(());
    };
    if allowed.is_empty() {
        return Ok(());
    }
    let actual = upstream.map(|profile| profile.result_role);
    if let Some(role) = actual {
        if allowed.contains(&role) {
            return Ok(());
        }
    }
    let expected: Vec<&str> = allowed.iter().map(|role| role.as_str()).collect();
    Err(Error::InvalidArgument(format!(
        "{}: requires {:?}; received {}. A footprint/catalogue is not an analytic raster.",
        parameter,
        expected,
        actual.map(|role| role.as_str()).unwrap_or("unknown")
    )))
}

/// Validate a task specification (the structured form of an open request).
pub fn parse_task_spec(value: &Json) -> Result<Json, Error> {
    let object = as_object(value, "TaskSpec")?;
    let mut errors = Vec::new();
    for field in ["id", "project_id", "conversation_id", "goal"] {
        if object.get_str(field).is_none() {
            errors.push(format!("{}: required string", field));
        }
    }
    if let Some(revision) = object.get("revision") {
        match revision.as_i64() {
            Some(value) if value >= 1 => {}
            _ => errors.push("revision: expected integer >= 1".to_string()),
        }
    }
    for (field, allowed) in [
        ("intent", &["general", "zonal_statistics", "flood_exposure"][..]),
        (
            "status",
            &[
                "needs_clarification",
                "ready",
                "running",
                "not_verified",
                "accepted",
            ][..],
        ),
    ] {
        if let Some(value) = object.get_str(field) {
            if !allowed.contains(&value) {
                errors.push(format!("{}: {:?} is not allowed", field, value));
            }
        }
    }
    if errors.is_empty() {
        Ok(value.clone())
    } else {
        Err(Error::Contract(ContractValidationError::new("TaskSpec", errors)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raster() -> Json {
        Json::parse(
            r#"{
              "version": "1.0",
              "operation": "zonal_statistics",
              "result_role": "table",
              "input_roles": {"raster": ["analytic_raster"], "zones": ["analytic_vector"]},
              "checks": ["statistics_arithmetic", "table_rows"],
              "numeric_bounds": {"total": [0, 1000000]},
              "claim_status": "declared"
            }"#,
        )
        .unwrap()
    }

    #[test]
    fn parses_a_well_formed_profile() {
        let profile = PlanningProfile::from_json(&raster()).unwrap();
        assert_eq!(profile.result_role, PlanningRole::Table);
        assert_eq!(
            profile.input_roles.get("raster").unwrap(),
            &vec![PlanningRole::AnalyticRaster]
        );
        assert_eq!(profile.checks.len(), 2);
        assert_eq!(profile.numeric_bounds.get("total").unwrap(), &vec![0.0, 1_000_000.0]);
    }

    #[test]
    fn reports_every_problem() {
        let bad = Json::parse(
            r#"{"version":"2.0","operation":"","result_role":"raster","surprise":true}"#,
        )
        .unwrap();
        let Error::Contract(err) = PlanningProfile::from_json(&bad).unwrap_err() else {
            panic!("expected contract error");
        };
        let text = err.errors.join("\n");
        assert!(text.contains("version"));
        assert!(text.contains("operation"));
        assert!(text.contains("result_role"));
        assert!(text.contains("surprise: unknown field"));
    }

    #[test]
    fn binding_narrows_but_does_not_widen() {
        let card = Json::parse(r#"{"x-geonexus":{"planning":{"operation":"a","result_role":"table"}}}"#)
            .unwrap();
        let binding = Json::parse(r#"{"planning":{"operation":"b","result_role":"report"}}"#).unwrap();
        assert_eq!(profile_of(&card, None).unwrap().unwrap().operation, "a");
        assert_eq!(profile_of(&card, Some(&binding)).unwrap().unwrap().operation, "b");
    }

    #[test]
    fn role_mismatch_is_rejected_with_readable_text() {
        let upstream = PlanningProfile::from_json(
            &Json::parse(r#"{"operation":"catalogue","result_role":"footprint"}"#).unwrap(),
        )
        .unwrap();
        let downstream = PlanningProfile::from_json(&raster()).unwrap();
        let err = check_role(Some(&upstream), Some(&downstream), "raster").unwrap_err();
        let text = err.to_string();
        assert!(text.contains("requires"));
        assert!(text.contains("footprint/catalogue"));
    }

    #[test]
    fn undeclared_parameter_accepts_anything() {
        let upstream = PlanningProfile::from_json(
            &Json::parse(r#"{"operation":"x","result_role":"footprint"}"#).unwrap(),
        )
        .unwrap();
        let downstream = PlanningProfile::from_json(&raster()).unwrap();
        assert!(check_role(Some(&upstream), Some(&downstream), "unlisted").is_ok());
    }

    #[test]
    fn task_spec_requires_identity() {
        let ok = Json::parse(
            r#"{"id":"t","project_id":"p","conversation_id":"c","goal":"g","revision":2}"#,
        )
        .unwrap();
        assert!(parse_task_spec(&ok).is_ok());
        let bad = Json::parse(r#"{"id":"t","goal":"g"}"#).unwrap();
        assert!(matches!(parse_task_spec(&bad), Err(Error::Contract(_))));
    }
}