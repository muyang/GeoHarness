//! Serving the files the GeoNodes wrote: `serveFile()` in `server/index.ts`.
//!
//! Two rules matter more than the plumbing:
//!
//! * only `data/runs/` and `data/sources/` are reachable, and only for the
//!   extensions the platform produces — a path that escapes those directories is
//!   refused, not resolved;
//! * a file under `data/runs/` belongs to a project, and only that project's
//!   members may read it. Result files are evidence, and evidence is not public
//!   just because the path is guessable.

use std::path::{Component, Path as FsPath, PathBuf};

use axum::body::Body;
use axum::http::{header, StatusCode};
use axum::response::Response;
use serde_json::Value;

use crate::error::ApiError;
use crate::store::Shared;

/// The extensions the platform serves, with their media types.
const FILE_TYPES: [(&str, &str); 5] = [
    ("png", "image/png"),
    ("geojson", "application/geo+json"),
    ("json", "application/json"),
    ("txt", "text/plain; charset=utf-8"),
    ("tif", "image/tiff"),
];

fn media_type(path: &FsPath) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    FILE_TYPES
        .iter()
        .find(|(known, _)| *known == ext)
        .map(|(_, mime)| *mime)
}

/// `GH_DATA_DIR`, or `./data`: the same root the nodes write into.
pub fn data_dir() -> PathBuf {
    std::env::var("GH_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("data"))
}

/// Is this path under `data/runs` or `data/sources`, with no way out?
fn confined(data: &FsPath, requested: &str) -> Option<(PathBuf, &'static str)> {
    // Reject traversal outright rather than relying on canonicalize alone: the
    // file may not exist yet, and "does not exist" must not mean "try anyway".
    let rel = FsPath::new(requested);
    if rel.components().any(|c| {
        matches!(
            c,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return None;
    }
    let full = data.join(rel);
    let full = full.canonicalize().ok()?;
    let root = data.canonicalize().ok()?;
    let runs = root.join("runs");
    let sources = root.join("sources");
    if full.starts_with(&runs) {
        Some((full, "runs"))
    } else if full.starts_with(&sources) {
        Some((full, "sources"))
    } else {
        None
    }
}

fn runs_of(store: &Shared) -> Vec<Value> {
    store
        .state
        .lock()
        .expect("store lock")
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// May this user read a file of this run?
fn may_read_run(store: &Shared, run_id: &str, user_id: Option<&str>) -> bool {
    if run_id.is_empty() {
        return false;
    }
    let Some(user_id) = user_id else {
        return false;
    };
    let runs = runs_of(store);
    let Some(run) = runs.iter().find(|r| {
        r.get("id")
            .and_then(Value::as_str)
            .map(|id| run_id.starts_with(id))
            .unwrap_or(false)
    }) else {
        // A run that is not on record: refuse rather than guess.
        return false;
    };
    let project_id = run.get("projectId").and_then(Value::as_str);
    match project_id {
        None => true,
        Some(pid) => {
            let state = store.state.lock().expect("store lock");
            state
                .projects
                .iter()
                .find(|p| p.id == pid)
                .map(|p| p.members.iter().any(|m| m.user_id == user_id))
                .unwrap_or(false)
        }
    }
}

/// `GET /api/files/{*path}`.
pub async fn serve(
    store: Shared,
    headers: axum::http::HeaderMap,
    requested: String,
) -> Result<Response, ApiError> {
    let data = data_dir();
    let Some((full, area)) = confined(&data, &requested) else {
        return Err(ApiError::not_found("not found"));
    };
    let Some(mime) = media_type(&full) else {
        return Err(ApiError::not_found("not found"));
    };
    if area == "runs" {
        let user = crate::auth::current_user(
            &store,
            headers
                .get(header::COOKIE)
                .and_then(|value| value.to_str().ok()),
        );
        let run_id = full
            .strip_prefix(data.canonicalize().unwrap_or(data.clone()).join("runs"))
            .ok()
            .and_then(|rest| rest.components().next())
            .and_then(|c| c.as_os_str().to_str())
            .unwrap_or("")
            .to_string();
        if !may_read_run(&store, &run_id, user.as_ref().map(|u| u.id.as_str())) {
            return Err(ApiError::new(403, "forbidden"));
        }
    }
    // Files are small (previews, tables); reading them on the blocking pool keeps
    // the reactor free without pulling in another async dependency.
    let path = full.clone();
    let bytes = tokio::task::spawn_blocking(move || std::fs::read(path))
        .await
        .map_err(|_| ApiError::not_found("not found"))?
        .map_err(|_| ApiError::not_found("not found"))?;
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::OK;
    if let Ok(value) = mime.parse() {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = "private, max-age=300".parse() {
        response.headers_mut().insert(header::CACHE_CONTROL, value);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_directories_are_served() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("sources/wuhan")).unwrap();
        std::fs::write(root.join("sources/wuhan/a.geojson"), b"{}").unwrap();
        std::fs::create_dir_all(root.join("secret")).unwrap();
        std::fs::write(root.join("secret/b.png"), b"x").unwrap();

        assert!(confined(root, "sources/wuhan/a.geojson").is_some());
        assert!(confined(root, "secret/b.png").is_none());
        assert!(confined(root, "../etc/passwd").is_none());
        assert!(confined(root, "sources/../../secret/b.png").is_none());
    }

    #[test]
    fn only_known_extensions_have_a_media_type() {
        assert_eq!(media_type(FsPath::new("a.geojson")), Some("application/geo+json"));
        assert_eq!(media_type(FsPath::new("a.png")), Some("image/png"));
        assert_eq!(media_type(FsPath::new("a.exe")), None);
        assert_eq!(media_type(FsPath::new("noext")), None);
    }
}