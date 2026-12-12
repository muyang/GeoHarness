//! Passwords and sessions, with the on-disk format the TypeScript server wrote.
//!
//! `scrypt$<salt hex>$<hash hex>` is Node's `scryptSync(pw, salt, 32)` with the
//! default cost (N=16384, r=8, p=1). Reproducing the *parameters* matters more
//! than reproducing the algorithm: an existing deployment's users must be able
//! to sign in after the rewrite without resetting a single password.

use gh_core::{now_iso, session_is_live, Session, User};
use rand::RngCore;
use scrypt::Params;
use sha2::{Digest, Sha256};

use crate::error::ApiError;
use crate::store::Shared;

/// Node's defaults: log2(N)=14, r=8, p=1, 32-byte key, 16-byte salt.
const LOG_N: u8 = 14;
const R: u32 = 8;
const P: u32 = 1;
const KEY_LEN: usize = 32;
const SALT_LEN: usize = 16;
const SESSION_DAYS: i64 = 14;
pub const COOKIE: &str = "gh_session";

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

fn scrypt_key(password: &str, salt: &[u8]) -> Option<[u8; KEY_LEN]> {
    let params = Params::new(LOG_N, R, P, KEY_LEN).ok()?;
    let mut out = [0u8; KEY_LEN];
    scrypt::scrypt(password.as_bytes(), salt, &params, &mut out).ok()?;
    Some(out)
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; SALT_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    let key = scrypt_key(password, &salt).expect("scrypt parameters are valid");
    format!("scrypt${}${}", hex_encode(&salt), hex_encode(&key))
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    let mut parts = stored.split('$');
    let (Some("scrypt"), Some(salt), Some(hash)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let (Some(salt), Some(expected)) = (hex_decode(salt), hex_decode(hash)) else {
        return false;
    };
    let Some(key) = scrypt_key(password, &salt) else {
        return false;
    };
    // Constant-time compare, like `timingSafeEqual`.
    if key.len() != expected.len() {
        return false;
    }
    key.iter()
        .zip(expected.iter())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex_encode(&hasher.finalize())
}

/// A 32-byte token, base64url without padding (`randomBytes(32).toString('base64url')`).
fn new_token() -> String {
    use base64::Engine as _;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn session_cookie(token: Option<&str>) -> String {
    let max_age = if token.is_some() {
        SESSION_DAYS * 86_400
    } else {
        0
    };
    format!(
        "{COOKIE}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}",
        token.unwrap_or("")
    )
}

pub fn token_from_cookie_header(header: Option<&str>) -> Option<String> {
    let header = header?;
    header.split(';').find_map(|part| {
        let (name, value) = part.trim().split_once('=')?;
        (name == COOKIE && !value.is_empty()).then(|| value.to_string())
    })
}

pub fn current_user(store: &Shared, cookie: Option<&str>) -> Option<User> {
    let token = token_from_cookie_header(cookie)?;
    let token_hash = sha256_hex(&token);
    let state = store.state.lock().expect("store lock");
    let now = chrono::Utc::now();
    let session = state
        .sessions
        .iter()
        .find(|s| s.token_hash == token_hash && session_is_live(s, now))?;
    state.user_by_id(&session.user_id).cloned()
}

/// `login()` in TypeScript: issue a token, persist its hash and return both.
pub fn login(store: &Shared, name: &str, password: &str) -> Result<(User, String), ApiError> {
    let mut state = store.state.lock().expect("store lock");
    let user = state
        .find_user_by_name(name)
        .filter(|u| verify_password(password, &u.password_hash))
        .cloned()
        .ok_or_else(|| ApiError::new(401, "wrong user name or password"))?;

    let token = new_token();
    let expires_at = (chrono::Utc::now() + chrono::Duration::days(SESSION_DAYS))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let now = chrono::Utc::now();
    state.sessions.retain(|s| session_is_live(s, now));
    state.sessions.push(Session {
        token_hash: sha256_hex(&token),
        user_id: user.id.clone(),
        expires_at,
    });
    store.save(&state)?;
    Ok((user, token))
}

pub fn logout(store: &Shared, cookie: Option<&str>) {
    let Some(token) = token_from_cookie_header(cookie) else {
        return;
    };
    let token_hash = sha256_hex(&token);
    let mut state = store.state.lock().expect("store lock");
    let before = state.sessions.len();
    state.sessions.retain(|s| s.token_hash != token_hash);
    if state.sessions.len() != before {
        let _ = store.save(&state);
    }
}

/// `register()` in TypeScript: validate, create the user and their project.
pub fn register(store: &Shared, name: &str, password: &str) -> Result<User, ApiError> {
    let name = name.trim();
    if !valid_user_name(name) {
        return Err(ApiError::new(
            400,
            "user name: 2–32 letters, digits, . _ -",
        ));
    }
    if password.chars().count() < 8 {
        return Err(ApiError::new(400, "password: at least 8 characters"));
    }
    let mut state = store.state.lock().expect("store lock");
    if state.find_user_by_name(name).is_some() {
        return Err(ApiError::new(409, "user name taken"));
    }
    let user = state.add_user(name, hash_password(password));
    store.save(&state)?;
    Ok(user)
}

/// `^[\p{L}\p{N}._-]{2,32}$` without pulling in a regex engine.
fn valid_user_name(name: &str) -> bool {
    let count = name.chars().count();
    (2..=32).contains(&count)
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `requireProject()` in TypeScript: the project named by `x-gh-project`, or the
/// caller's owned project, at the requested role or above.
pub fn require_project(
    store: &Shared,
    user: &User,
    project_header: Option<&str>,
    min: gh_core::ProjectRole,
) -> Result<gh_core::Project, ApiError> {
    fn rank(role: gh_core::ProjectRole) -> u8 {
        match role {
            gh_core::ProjectRole::Owner => 3,
            gh_core::ProjectRole::Editor => 2,
            gh_core::ProjectRole::Viewer => 1,
        }
    }
    let state = store.state.lock().expect("store lock");
    let project = project_header
        .and_then(|id| state.projects.iter().find(|p| p.id == id))
        .or_else(|| {
            state.projects.iter().find(|p| {
                p.members.iter().any(|m| {
                    m.user_id == user.id && m.role == gh_core::ProjectRole::Owner
                })
            })
        })
        .cloned()
        .ok_or_else(|| ApiError::not_found("no project selected"))?;
    let member = project
        .members
        .iter()
        .find(|m| m.user_id == user.id)
        .ok_or_else(|| ApiError::new(403, "not a member of this project"))?;
    if rank(member.role) < rank(min) {
        return Err(ApiError::new(403, "requires project role editor"));
    }
    Ok(project)
}

/// The `me` payload: never the hash, always the caller's role in each project.
pub fn me_payload(store: &Shared, user: Option<&User>) -> serde_json::Value {
    let state = store.state.lock().expect("store lock");
    let Some(user) = user else {
        return serde_json::json!({
            "user": serde_json::Value::Null,
            "projects": [],
            "firstRun": state.users.is_empty(),
        });
    };
    let names: std::collections::HashMap<&str, &str> = state
        .users
        .iter()
        .map(|u| (u.id.as_str(), u.name.as_str()))
        .collect();
    let projects: Vec<serde_json::Value> = state
        .projects_of(&user.id)
        .into_iter()
        .map(|project| {
            let mut value = serde_json::to_value(project).unwrap_or_default();
            let my_role = project
                .members
                .iter()
                .find(|m| m.user_id == user.id)
                .map(|m| m.role);
            value["myRole"] = serde_json::to_value(my_role).unwrap_or_default();
            value["members"] = serde_json::Value::Array(
                project
                    .members
                    .iter()
                    .map(|m| {
                        serde_json::json!({
                            "userId": m.user_id,
                            "role": m.role,
                            "name": names.get(m.user_id.as_str()).copied().unwrap_or(&m.user_id),
                        })
                    })
                    .collect(),
            );
            value
        })
        .collect();
    serde_json::json!({
        "user": gh_core::public_user(user),
        "firstRun": false,
        "projects": projects,
    })
}

/// Timestamps for tests and diagnostics; kept here so `now_iso` has one owner.
pub fn stamped() -> String {
    now_iso()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_round_trips_and_rejects_wrong_input() {
        let stored = hash_password("correct horse");
        assert!(stored.starts_with("scrypt$"));
        assert!(verify_password("correct horse", &stored));
        assert!(!verify_password("wrong horse", &stored));
    }

    #[test]
    fn password_hash_is_salted() {
        assert_ne!(hash_password("same"), hash_password("same"));
    }

    #[test]
    fn malformed_hashes_never_authenticate() {
        for bad in ["", "scrypt$$", "plain$aa$bb", "scrypt$zz$bb", "scrypt$aabb"] {
            assert!(!verify_password("x", bad), "{bad}");
        }
    }

    #[test]
    fn cookie_parsing_finds_the_session_among_others() {
        assert_eq!(
            token_from_cookie_header(Some("a=1; gh_session=abc; b=2")),
            Some("abc".into())
        );
        assert_eq!(token_from_cookie_header(Some("a=1")), None);
        assert_eq!(token_from_cookie_header(None), None);
    }

    #[test]
    fn user_names_follow_the_typescript_rule() {
        assert!(valid_user_name("ann"));
        assert!(valid_user_name("ann.lee_2"));
        assert!(valid_user_name("张三"));
        assert!(!valid_user_name("a"));
        assert!(!valid_user_name("has space"));
        assert!(!valid_user_name(&"x".repeat(33)));
    }
}