//! The single JSON state file, read and written the way `server/store.ts` does.
//!
//! Compatibility rules, all of them load-bearing:
//!
//! * unknown keys are preserved (`#[serde(flatten)] extra`), so a Rust server can
//!   read a state file written by the TypeScript server and write it back without
//!   dropping fields it does not model yet;
//! * writes go to `<file>.tmp` and are renamed over the target — the same
//!   crash-safe pattern, so a half-written state never replaces a good one;
//! * a missing file is an empty state, not an error (first run).

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use gh_core::{new_id, now_iso, Project, ProjectMember, ProjectRole, Session, User};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod seed;

/// Everything the server persists.
///
/// The typed fields are the ones this slice already implements; everything else
/// is kept in `extra` so nothing is lost across a save.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ownership {
    #[serde(rename = "userId")]
    pub user_id: String,
    #[serde(rename = "projectId")]
    pub project_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub users: Vec<User>,
    #[serde(default)]
    pub projects: Vec<Project>,
    #[serde(default)]
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub conversations: Vec<Value>,
    #[serde(default)]
    pub cards: Vec<Value>,
    #[serde(default, rename = "userCards", alias = "user_cards")]
    pub user_cards: Vec<Value>,
    /// Who owns a user card, and in which project (`state.ownership`).
    #[serde(default)]
    pub ownership: BTreeMap<String, Ownership>,
    #[serde(default)]
    pub nodes: Vec<Value>,
    #[serde(default)]
    pub settings: Value,
    #[serde(default)]
    pub metrics: Value,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug)]
pub enum StoreError {
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Io(e) => write!(f, "store io: {e}"),
            StoreError::Json(e) => write!(f, "store json: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<std::io::Error> for StoreError {
    fn from(value: std::io::Error) -> Self {
        StoreError::Io(value)
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(value: serde_json::Error) -> Self {
        StoreError::Json(value)
    }
}

/// Where the state lives: `$GH_STORE`, else `data/store.json` under the cwd.
pub fn default_path() -> PathBuf {
    std::env::var_os("GH_STORE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/store.json"))
}

impl State {
    /// Load, or start empty when the file does not exist yet.
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        match std::fs::read(path) {
            Ok(bytes) => {
                let mut state: Self = serde_json::from_slice(&bytes)?;
                state.backfill_seed();
                Ok(state)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::fresh()),
            Err(err) => Err(err.into()),
        }
    }

    /// Fill in seed-backed extras a state file predates.
    ///
    /// The catalogue the server serves grows between releases (the resource
    /// directory and the expert skills were added after some stores were
    /// written). A loaded store keeps everything it has — only missing keys are
    /// filled, so an edit is never overwritten by the seed.
    fn backfill_seed(&mut self) {
        let seed = seed::seed();
        for (key, value) in [
            ("concepts", Value::Array(seed.concepts.clone())),
            ("geo", seed.geo.clone()),
            ("studyArea", seed.study_area.clone()),
            ("resources", Value::Array(seed.resources.clone())),
            ("expertSkills", Value::Array(seed.expert_skills.clone())),
        ] {
            self.extra.entry(key.to_string()).or_insert(value);
        }
        // A store written by the TypeScript server has no catalogue cards: its
        // catalogue lived in the TypeScript seed. Add any seed card the loaded
        // store lacks, keyed by id so a migrated card is never duplicated or
        // overwritten.
        for card in &seed.cards {
            let id = card.get("id").and_then(Value::as_str).unwrap_or("");
            if id.is_empty() {
                continue;
            }
            match self.cards.iter().position(|c| c.get("id").and_then(Value::as_str) == Some(id)) {
                None => self.cards.push(card.clone()),
                Some(index) => {
                    // A previous Rust build let the built-in GeoNodes' generic
                    // conversions overwrite seed cards (all quantities became
                    // data.generic). Restore a seed card whose stored copy is bound
                    // to a built-in node; user/third-party cards are left alone.
                    let bound = self.cards[index]
                        .pointer("/invocable/binding/uri")
                        .and_then(Value::as_str)
                        .map(|uri| uri.starts_with("geomcp://gh-data-01/") || uri.starts_with("geomcp://gh-compute-01/"))
                        .unwrap_or(false);
                    if bound {
                        self.cards[index] = card.clone();
                    }
                }
            }
        }
    }

    /// The first-run state: nothing registered, and a settings block shaped like
    /// the TypeScript default so the UI's settings panel finds what it expects.
    pub fn fresh() -> Self {
        let seed = seed::seed();
        let mut extra = BTreeMap::new();
        extra.insert("concepts".to_string(), Value::Array(seed.concepts.clone()));
        extra.insert("geo".to_string(), seed.geo.clone());
        extra.insert("studyArea".to_string(), seed.study_area.clone());
        extra.insert("resources".to_string(), Value::Array(seed.resources.clone()));
        extra.insert("expertSkills".to_string(), Value::Array(seed.expert_skills.clone()));
        Self {
            cards: seed.cards.clone(),
            nodes: seed.nodes.clone(),
            extra,
            settings: serde_json::json!({
                "llm": { "enabled": false, "provider": "anthropic", "model": "", "effort": "medium", "maxAttempts": 3 },
                "planning": { "knownCardsOnly": true, "useKg": true, "validateBeforeRun": true, "askBeforeAssume": true },
                "map": { "service": "geolibre", "geomcp": "geomcp://localhost:8765", "basemap": "osm", "displayCrs": "EPSG:3857" },
                "locale": { "replyInInputLanguage": true, "crossLingualSearch": true, "metadataFallback": true }
            }),
            metrics: serde_json::json!({}),
            ..Self::default()
        }
    }

    /// Write to `<path>.tmp` then rename, so readers never see a partial file.
    pub fn save(&self, path: &Path) -> Result<(), StoreError> {
        if let Some(dir) = path.parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir)?;
            }
        }
        let bytes = serde_json::to_vec(self)?;
        let tmp = path.with_extension(format!(
            "{}tmp",
            path.extension()
                .and_then(|e| e.to_str())
                .map(|e| format!("{e}."))
                .unwrap_or_default()
        ));
        {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    pub fn find_user_by_name(&self, name: &str) -> Option<&User> {
        let needle = name.trim().to_lowercase();
        self.users
            .iter()
            .find(|u| u.name.to_lowercase() == needle)
    }

    pub fn user_by_id(&self, id: &str) -> Option<&User> {
        self.users.iter().find(|u| u.id == id)
    }

    /// The projects a user belongs to (`myProjects` in TypeScript).
    pub fn projects_of(&self, user_id: &str) -> Vec<&Project> {
        self.projects
            .iter()
            .filter(|p| p.members.iter().any(|m| m.user_id == user_id))
            .collect()
    }

    /// Register a user and their personal project. Returns the new user.
    pub fn add_user(&mut self, name: &str, password_hash: String) -> User {
        let created_at = now_iso();
        // The first account administers the deployment; everyone after is a member.
        let role = if self.users.is_empty() {
            gh_core::Role::Admin
        } else {
            gh_core::Role::Member
        };
        let user = User {
            id: new_id("u"),
            name: name.to_string(),
            password_hash,
            role,
            created_at: created_at.clone(),
            plan: None,
        };
        self.projects.push(Project {
            id: new_id("p"),
            name: format!("{name}'s project"),
            description: None,
            members: vec![ProjectMember {
                user_id: user.id.clone(),
                role: ProjectRole::Owner,
            }],
            created_at,
            llm: None,
            quota: None,
            workspace_id: None,
        });
        self.users.push(user.clone());
        user
    }
}

#[cfg(test)]
mod backfill_tests {
    use super::*;

    #[test]
    fn a_store_written_before_a_seed_key_existed_gains_it_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        // An old file: settings and a card, but no resource directory.
        std::fs::write(
            &path,
            serde_json::json!({
                "users": [],
                "cards": [{ "id": "gc:data/kept" }],
                // Flattened: unknown keys sit at the top level, not under "extra".
                "concepts": []
            })
            .to_string(),
        )
        .unwrap();
        let state = State::load(&path).unwrap();
        assert!(state.extra.contains_key("resources"), "the directory is backfilled");
        assert!(state.extra.contains_key("expertSkills"));
        // The file's own values win over the seed.
        assert_eq!(state.extra["concepts"], serde_json::json!([]));
        // Its catalogue card is kept, and seed cards it never had are added
        // (a store written by the TypeScript server has no seed cards at all).
        assert!(state.cards.iter().any(|c| c["id"] == "gc:data/kept"));
        assert!(state.cards.len() > 1, "seed cards are backfilled");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_is_an_empty_state() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::load(&dir.path().join("nope.json")).unwrap();
        assert!(state.users.is_empty());
        assert!(state.settings.get("llm").is_some());
    }

    #[test]
    fn save_reload_round_trips_and_keeps_unknown_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data/store.json");
        let mut state = State::fresh();
        state.add_user("ann", "scrypt$aa$bb".into());
        state.extra.insert(
            "somethingFromTheFuture".into(),
            serde_json::json!({ "keep": true }),
        );
        state.save(&path).unwrap();

        let back = State::load(&path).unwrap();
        assert_eq!(back.users.len(), 1);
        assert_eq!(back.users[0].name, "ann");
        assert_eq!(back.extra["somethingFromTheFuture"]["keep"], true);
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn first_user_is_admin_and_gets_a_project() {
        let mut state = State::fresh();
        let ann = state.add_user("ann", "h".into());
        let bob = state.add_user("bob", "h".into());
        assert_eq!(ann.role, gh_core::Role::Admin);
        assert_eq!(bob.role, gh_core::Role::Member);
        assert_eq!(state.projects.len(), 2);
        assert_eq!(state.projects_of(&ann.id).len(), 1);
        assert_eq!(state.projects_of(&bob.id).len(), 1);
    }

    #[test]
    fn lookup_is_case_insensitive_without_trimming_stored_names() {
        let mut state = State::fresh();
        state.add_user("Ann Lee", "h".into());
        assert!(state.find_user_by_name("ann lee").is_some());
        assert!(state.find_user_by_name("  ANN LEE ").is_some());
        assert_eq!(state.users[0].name, "Ann Lee");
    }
}