//! Domain types shared by the GeoHarness server.
//!
//! These mirror `server/store.ts` field for field where the wire format matters:
//! the TypeScript server writes a single JSON state file, and a rewrite that
//! silently reshapes it would break every existing deployment's data. Anything
//! not yet ported is kept as [`serde_json::Value`] so it round-trips unchanged
//! instead of being dropped on the first save.

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

/// `newId('u')` in TypeScript: a one-letter prefix plus eight hex characters.
pub fn new_id(prefix: &str) -> String {
    let uuid = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &uuid[..8])
}

/// `new Date().toISOString()` in TypeScript: millisecond precision, `Z` suffix.
pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Reviewer,
    Member,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub name: String,
    /// `scrypt$<salt hex>$<hash hex>`, exactly as Node's `scryptSync` wrote it.
    #[serde(rename = "passwordHash", alias = "password_hash")]
    pub password_hash: String,
    pub role: Role,
    #[serde(rename = "createdAt", alias = "created_at")]
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

/// The user shape the API returns (`publicUser` in TypeScript): never the hash.
pub fn public_user(user: &User) -> serde_json::Value {
    let mut value = serde_json::json!({
        "id": user.id,
        "name": user.name,
        "role": user.role,
        "createdAt": user.created_at,
    });
    if let Some(plan) = &user.plan {
        value["plan"] = serde_json::json!(plan);
    }
    value
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectRole {
    Owner,
    Editor,
    Viewer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectMember {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub role: ProjectRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub members: Vec<ProjectMember>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    /// Kept opaque until the settings work is ported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<serde_json::Value>,
    #[serde(rename = "workspaceId", default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    #[serde(rename = "tokenHash")]
    pub token_hash: String,
    #[serde(rename = "userId")]
    pub user_id: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

/// Expiry check that matches `Date.parse(...) > Date.now()`.
pub fn session_is_live(session: &Session, now: chrono::DateTime<Utc>) -> bool {
    match chrono::DateTime::parse_from_rfc3339(&session.expires_at) {
        Ok(at) => at.with_timezone(&Utc) > now,
        // An unparsable timestamp is a corrupt session, never a valid one.
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_have_the_typescript_shape() {
        let id = new_id("u");
        let (prefix, rest) = id.split_once('_').unwrap();
        assert_eq!(prefix, "u");
        assert_eq!(rest.len(), 8);
        assert!(rest.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn timestamps_match_to_iso_string() {
        let stamp = now_iso();
        assert!(stamp.ends_with('Z'), "{stamp}");
        assert_eq!(stamp.len(), 24, "{stamp}"); // 2026-12-12T01:02:03.456Z
    }

    #[test]
    fn expired_sessions_are_not_live() {
        let old = Session {
            token_hash: "x".into(),
            user_id: "u".into(),
            expires_at: "2000-01-01T00:00:00.000Z".into(),
        };
        assert!(!session_is_live(&old, Utc::now()));
    }

    #[test]
    fn public_user_never_leaks_the_hash() {
        let user = User {
            id: "u_1".into(),
            name: "ann".into(),
            password_hash: "scrypt$aa$bb".into(),
            role: Role::Member,
            created_at: now_iso(),
            plan: None,
        };
        let value = public_user(&user);
        assert!(value.get("passwordHash").is_none());
        assert!(value.get("password_hash").is_none());
        assert_eq!(value["role"], "member");
    }
}