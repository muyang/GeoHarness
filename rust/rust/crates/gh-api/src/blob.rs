//! Short-lived download links for files a run hands to a GeoNode.
//!
//! The TypeScript server's `server/blob.ts`: a node on another host cannot
//! read this host's paths, so every input carries a URL as well. A link names
//! one file the executor chose, needs no session, and expires. Links live in
//! memory; a restart ends them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rand::RngCore;

struct Link {
    path: PathBuf,
    until: i64,
}

fn links() -> &'static Mutex<HashMap<String, Link>> {
    static LINKS: OnceLock<Mutex<HashMap<String, Link>>> = OnceLock::new();
    LINKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ttl_ms() -> i64 {
    std::env::var("GH_BLOB_TTL_MIN")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| *v > 0.0)
        .unwrap_or(120.0) as i64
        * 60_000
}

fn public_base() -> String {
    std::env::var("GH_PUBLIC_URL")
        .unwrap_or_else(|_| {
            let port = std::env::var("API_PORT")
                .or_else(|_| std::env::var("PORT"))
                .unwrap_or_else(|_| "8787".into());
            format!("http://127.0.0.1:{port}")
        })
        .trim_end_matches('/')
        .to_string()
}

/// A link to `path`, or None when the file does not exist here.
pub fn offer(path: &str) -> Option<String> {
    if !std::path::Path::new(path).is_file() {
        return None;
    }
    let mut bytes = [0u8; 18];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let mut map = links().lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    if map.len() > 5000 {
        map.retain(|_, link| link.until > now);
    }
    map.insert(
        token.clone(),
        Link {
            path: PathBuf::from(path),
            until: now + ttl_ms(),
        },
    );
    Some(format!("{}/api/blob/{token}", public_base()))
}

/// The file behind a live token, or None when it expired or was never issued.
pub fn path_for(token: &str) -> Option<PathBuf> {
    let map = links().lock().unwrap_or_else(|e| e.into_inner());
    let link = map.get(token)?;
    if link.until < now_ms() || !link.path.is_file() {
        return None;
    }
    Some(link.path.clone())
}

/// File version, so a node's cached copy is refreshed when the file changes.
pub fn etag(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some(format!("{}-{}", meta.len(), modified))
}
