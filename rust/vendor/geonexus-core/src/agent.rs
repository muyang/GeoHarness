//! Delegation contracts between agents (v1.1.4).
//!
//! Mirrors Python `geonexus.agent_contracts` and TypeScript `agent.ts`. The one
//! sentence that matters: **a profile never grants permissions.** It records
//! what an agent claims it can do; the host still authorizes every call.
//!
//! Ids are 32 hex characters because they are derived digests, not names — a
//! typo should fail validation instead of addressing a different task.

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

/// Agent domains. Same three as the platform's instruments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentDomain {
    EarthObservation,
    Sustainability,
    Learning,
}

impl AgentDomain {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentDomain::EarthObservation => "earth_observation",
            AgentDomain::Sustainability => "sustainability",
            AgentDomain::Learning => "learning",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "earth_observation" => Some(AgentDomain::EarthObservation),
            "sustainability" => Some(AgentDomain::Sustainability),
            "learning" => Some(AgentDomain::Learning),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentAdapter {
    Local,
    BoundRemote,
}

impl AgentAdapter {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentAdapter::Local => "local",
            AgentAdapter::BoundRemote => "bound_remote",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(AgentAdapter::Local),
            "bound_remote" => Some(AgentAdapter::BoundRemote),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentResultStatus {
    Completed,
    Failed,
    NeedsInput,
    Unavailable,
    Cancelled,
}

impl AgentResultStatus {
    pub const ALL: [AgentResultStatus; 5] = [
        AgentResultStatus::Completed,
        AgentResultStatus::Failed,
        AgentResultStatus::NeedsInput,
        AgentResultStatus::Unavailable,
        AgentResultStatus::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AgentResultStatus::Completed => "completed",
            AgentResultStatus::Failed => "failed",
            AgentResultStatus::NeedsInput => "needs_input",
            AgentResultStatus::Unavailable => "unavailable",
            AgentResultStatus::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.as_str() == value)
    }
}

/// What an agent claims it can do. Not a permission.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentProfile {
    pub version: String,
    pub id: String,
    pub domain: AgentDomain,
    pub operations: Vec<String>,
    pub adapter: AgentAdapter,
    pub limitations: Vec<String>,
}

/// A delegated subtask.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentTask {
    pub version: String,
    pub parent_task_id: String,
    pub subtask_id: String,
    pub expected_revision: i64,
    pub lease_epoch: i64,
    pub agent_id: String,
    pub idempotency_key: String,
    pub deadline: String,
    pub grant_ref: String,
    pub input_refs: Vec<String>,
    pub budget_allocation: BTreeMap<String, i64>,
    pub depth: i64,
}

/// A subtask result.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentResult {
    pub version: String,
    pub parent_task_id: String,
    pub subtask_id: String,
    pub expected_revision: i64,
    pub lease_epoch: i64,
    pub status: AgentResultStatus,
    pub artifact_refs: Vec<Json>,
    pub evidence_refs: Vec<String>,
    pub checks: Vec<Json>,
    pub uncertainties: Vec<String>,
    pub remote_job_refs: Vec<String>,
}

fn is_hex32(value: &str) -> bool {
    value.len() == 32 && value.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn object<'a>(value: &'a Json, contract: &'static str) -> Result<&'a BTreeMap<String, Json>, Error> {
    value.as_object().ok_or_else(|| {
        Error::Contract(ContractValidationError::new(
            contract,
            vec!["expected a JSON object".to_string()],
        ))
    })
}

fn require_str(
    map: &BTreeMap<String, Json>,
    field: &str,
    max: usize,
    errors: &mut Vec<String>,
) -> String {
    match map.get_str(field) {
        Some(value) if !value.is_empty() && value.chars().count() <= max => value.to_string(),
        Some(_) => {
            errors.push(format!("{}: length must be 1..{}", field, max));
            String::new()
        }
        None => {
            errors.push(format!("{}: required string", field));
            String::new()
        }
    }
}

fn require_hex(map: &BTreeMap<String, Json>, field: &str, errors: &mut Vec<String>) -> String {
    match map.get_str(field) {
        Some(value) if is_hex32(value) => value.to_string(),
        Some(_) => {
            errors.push(format!("{}: expected 32 lowercase hex characters", field));
            String::new()
        }
        None => {
            errors.push(format!("{}: required", field));
            String::new()
        }
    }
}

fn require_positive(map: &BTreeMap<String, Json>, field: &str, errors: &mut Vec<String>) -> i64 {
    match map.get(field).and_then(Json::as_i64) {
        Some(value) if value >= 1 => value,
        _ => {
            errors.push(format!("{}: expected integer >= 1", field));
            1
        }
    }
}

fn strings(map: &BTreeMap<String, Json>, field: &str, max: usize, errors: &mut Vec<String>) -> Vec<String> {
    let Some(value) = map.get(field) else { return Vec::new() };
    match value.as_array() {
        None => {
            errors.push(format!("{}: expected array", field));
            Vec::new()
        }
        Some(items) => {
            if items.len() > max {
                errors.push(format!("{}: at most {} entries", field, max));
            }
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

impl AgentProfile {
    pub fn from_json(value: &Json) -> Result<Self, Error> {
        let map = object(value, "AgentProfile")?;
        let mut errors = Vec::new();

        let version = map.get_str("version").unwrap_or("1.0").to_string();
        if version != "1.0" {
            errors.push(format!("version: expected \"1.0\", got {:?}", version));
        }
        let id = require_str(map, "id", 120, &mut errors);

        let domain = match map.get_str("domain") {
            Some(value) => match AgentDomain::parse(value) {
                Some(domain) => domain,
                None => {
                    errors.push(format!("domain: {:?} is not an agent domain", value));
                    AgentDomain::Learning
                }
            },
            None => {
                errors.push("domain: required".to_string());
                AgentDomain::Learning
            }
        };

        let operations = match map.get("operations") {
            None => {
                errors.push("operations: required".to_string());
                Vec::new()
            }
            Some(_) => strings(map, "operations", 30, &mut errors),
        };

        let adapter = match map.get_str("adapter") {
            None => AgentAdapter::Local,
            Some(value) => match AgentAdapter::parse(value) {
                Some(adapter) => adapter,
                None => {
                    errors.push(format!("adapter: {:?} is not an adapter kind", value));
                    AgentAdapter::Local
                }
            },
        };

        let limitations = strings(map, "limitations", 20, &mut errors);

        if errors.is_empty() {
            Ok(Self { version, id, domain, operations, adapter, limitations })
        } else {
            Err(Error::Contract(ContractValidationError::new("AgentProfile", errors)))
        }
    }
}

impl AgentTask {
    pub fn from_json(value: &Json) -> Result<Self, Error> {
        let map = object(value, "AgentTask")?;
        let mut errors = Vec::new();

        let version = map.get_str("version").unwrap_or("1.0").to_string();
        if version != "1.0" {
            errors.push(format!("version: expected \"1.0\", got {:?}", version));
        }
        let parent_task_id = require_hex(map, "parent_task_id", &mut errors);
        let subtask_id = require_str(map, "subtask_id", 80, &mut errors);
        let expected_revision = require_positive(map, "expected_revision", &mut errors);
        let lease_epoch = require_positive(map, "lease_epoch", &mut errors);
        let agent_id = require_str(map, "agent_id", 120, &mut errors);
        let idempotency_key = require_str(map, "idempotency_key", 160, &mut errors);
        let deadline = require_str(map, "deadline", 64, &mut errors);
        let grant_ref = require_hex(map, "grant_ref", &mut errors);
        let input_refs = strings(map, "input_refs", 8, &mut errors);

        let mut budget_allocation = BTreeMap::new();
        if let Some(raw) = map.get("budget_allocation") {
            match raw.as_object() {
                None => errors.push("budget_allocation: expected object".to_string()),
                Some(values) => {
                    for (key, amount) in values {
                        match amount.as_i64() {
                            Some(value) if value >= 0 => {
                                budget_allocation.insert(key.clone(), value);
                            }
                            _ => errors.push(format!(
                                "budget_allocation.{}: expected integer >= 0",
                                key
                            )),
                        }
                    }
                }
            }
        }

        let depth = match map.get("depth") {
            None => 1,
            Some(value) => match value.as_i64() {
                Some(1) => 1,
                _ => {
                    errors.push("depth: only 1 is supported".to_string());
                    1
                }
            },
        };

        if errors.is_empty() {
            Ok(Self {
                version,
                parent_task_id,
                subtask_id,
                expected_revision,
                lease_epoch,
                agent_id,
                idempotency_key,
                deadline,
                grant_ref,
                input_refs,
                budget_allocation,
                depth,
            })
        } else {
            Err(Error::Contract(ContractValidationError::new("AgentTask", errors)))
        }
    }
}

impl AgentResult {
    pub fn from_json(value: &Json) -> Result<Self, Error> {
        let map = object(value, "AgentResult")?;
        let mut errors = Vec::new();

        let version = map.get_str("version").unwrap_or("1.0").to_string();
        if version != "1.0" {
            errors.push(format!("version: expected \"1.0\", got {:?}", version));
        }
        let parent_task_id = require_hex(map, "parent_task_id", &mut errors);
        let subtask_id = require_str(map, "subtask_id", 80, &mut errors);
        let expected_revision = require_positive(map, "expected_revision", &mut errors);
        let lease_epoch = require_positive(map, "lease_epoch", &mut errors);

        let status = match map.get_str("status") {
            Some(value) => match AgentResultStatus::parse(value) {
                Some(status) => status,
                None => {
                    errors.push(format!("status: {:?} is not a result status", value));
                    AgentResultStatus::Failed
                }
            },
            None => {
                errors.push("status: required".to_string());
                AgentResultStatus::Failed
            }
        };

        let artifact_refs = object_list(map, "artifact_refs", 20, &mut errors);
        let checks = object_list(map, "checks", 100, &mut errors);
        let evidence_refs = strings(map, "evidence_refs", 30, &mut errors);
        let uncertainties = strings(map, "uncertainties", 30, &mut errors);
        let remote_job_refs = strings(map, "remote_job_refs", 8, &mut errors);

        if errors.is_empty() {
            Ok(Self {
                version,
                parent_task_id,
                subtask_id,
                expected_revision,
                lease_epoch,
                status,
                artifact_refs,
                evidence_refs,
                checks,
                uncertainties,
                remote_job_refs,
            })
        } else {
            Err(Error::Contract(ContractValidationError::new("AgentResult", errors)))
        }
    }
}

fn object_list(
    map: &BTreeMap<String, Json>,
    field: &str,
    max: usize,
    errors: &mut Vec<String>,
) -> Vec<Json> {
    let Some(value) = map.get(field) else { return Vec::new() };
    match value.as_array() {
        None => {
            errors.push(format!("{}: expected array", field));
            Vec::new()
        }
        Some(items) => {
            if items.len() > max {
                errors.push(format!("{}: at most {} entries", field, max));
            }
            let mut out = Vec::new();
            for (index, item) in items.iter().enumerate() {
                if item.as_object().is_some() {
                    out.push(item.clone());
                } else {
                    errors.push(format!("{}[{}]: expected object", field, index));
                }
            }
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEX: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn profile_defaults_to_local() {
        let profile = AgentProfile::from_json(
            &Json::parse(r#"{"id":"agent://eo/ndvi","domain":"earth_observation","operations":["ndvi"]}"#)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(profile.adapter, AgentAdapter::Local);
        assert_eq!(profile.domain, AgentDomain::EarthObservation);
    }

    #[test]
    fn profile_rejects_unknown_domain() {
        let bad = Json::parse(r#"{"id":"a","domain":"weather","operations":[]}"#).unwrap();
        assert!(matches!(AgentProfile::from_json(&bad), Err(Error::Contract(_))));
    }

    #[test]
    fn task_requires_hex_digests() {
        let template = format!(
            r#"{{"parent_task_id":"{}","subtask_id":"s","expected_revision":2,"lease_epoch":7,
                 "agent_id":"a","idempotency_key":"k","deadline":"2026-12-31T00:00:00Z",
                 "grant_ref":"{}"}}"#,
            HEX, HEX
        );
        let task = AgentTask::from_json(&Json::parse(&template).unwrap()).unwrap();
        assert_eq!(task.depth, 1);

        let bad = template.replace(HEX, "not-a-digest");
        assert!(matches!(
            AgentTask::from_json(&Json::parse(&bad).unwrap()),
            Err(Error::Contract(_))
        ));
    }

    #[test]
    fn task_rejects_negative_budget() {
        let raw = format!(
            r#"{{"parent_task_id":"{}","subtask_id":"s","expected_revision":1,"lease_epoch":1,
                 "agent_id":"a","idempotency_key":"k","deadline":"d","grant_ref":"{}",
                 "budget_allocation":{{"cpu":-1}}}}"#,
            HEX, HEX
        );
        assert!(matches!(
            AgentTask::from_json(&Json::parse(&raw).unwrap()),
            Err(Error::Contract(_))
        ));
    }

    #[test]
    fn result_status_is_enum_checked() {
        let good = format!(
            r#"{{"parent_task_id":"{}","subtask_id":"s","expected_revision":1,"lease_epoch":1,
                 "status":"completed","evidence_refs":["e1"]}}"#,
            HEX
        );
        let result = AgentResult::from_json(&Json::parse(&good).unwrap()).unwrap();
        assert_eq!(result.status, AgentResultStatus::Completed);
        assert_eq!(result.evidence_refs, vec!["e1".to_string()]);

        let bad = good.replace("completed", "almost_done");
        assert!(matches!(
            AgentResult::from_json(&Json::parse(&bad).unwrap()),
            Err(Error::Contract(_))
        ));
    }
}