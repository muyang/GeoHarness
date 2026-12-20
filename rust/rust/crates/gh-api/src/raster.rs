//! The raster side of the local adapter.
//!
//! Uploads and published results may be GeoTIFFs. The metadata and the crop to
//! a request area are done by `scripts/raster_io.py`, which uses rasterio: the
//! project already runs Python GeoNodes, and rasterio is the one CRS-aware
//! reader the nodes themselves use. This module only locates that interpreter
//! and helper and turns their JSON/one-line errors into Rust results.
//!
//! A raster without a CRS is refused rather than guessed: an unlocated raster
//! would silently put every value in the wrong place.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

fn helper_path() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("GH_RASTER_HELPER") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("scripts/raster_io.py"));
        candidates.push(cwd.join("../../../scripts/raster_io.py"));
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../scripts/raster_io.py"));
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().take(7) {
            candidates.push(ancestor.join("scripts/raster_io.py"));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn python_path(helper: &Path) -> PathBuf {
    if let Ok(path) = std::env::var("GH_RASTER_PYTHON") {
        return PathBuf::from(path);
    }
    if let Ok(cwd) = std::env::current_dir() {
        let local = cwd.join(".venv/bin/python");
        if local.is_file() {
            return local;
        }
    }
    for ancestor in helper.ancestors() {
        let local = ancestor.join(".venv/bin/python");
        if local.is_file() {
            return local;
        }
    }
    PathBuf::from("python3")
}

fn call(args: &[&str]) -> Result<Value, String> {
    let helper = helper_path().ok_or_else(|| {
        "raster support needs scripts/raster_io.py (set GH_RASTER_HELPER to its path)".to_string()
    })?;
    let python = python_path(&helper);
    let output = Command::new(&python)
        .arg(&helper)
        .args(args)
        .output()
        .map_err(|error| format!("cannot start {} for the raster helper: {error}", python.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let line = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("the raster helper failed")
            .trim()
            .to_string();
        return Err(line.strip_prefix("raster: ").unwrap_or(&line).to_string());
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("the raster helper returned invalid JSON: {error}"))
}

/// Read a raster's CRS, pixel geometry and WGS84 extent.
pub fn inspect(path: &Path) -> Result<Value, String> {
    let shown = path.to_string_lossy();
    call(&["inspect", shown.as_ref()])
}

/// Write the part of `source` that meets the WGS84 `bbox` into `out`, and return
/// the new file's metadata. The output is always a GeoTIFF.
pub fn crop(source: &Path, out: &Path, bbox: Option<&[f64]>) -> Result<Value, String> {
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", parent.display()))?;
    }
    let src = source.to_string_lossy().to_string();
    let dst = out.to_string_lossy().to_string();
    let bbox_text = bbox.and_then(|b| {
        (b.len() == 4).then(|| format!("[{},{},{},{}]", b[0], b[1], b[2], b[3]))
    });
    let mut args: Vec<&str> = vec!["read", &src, &dst];
    if let Some(text) = bbox_text.as_deref() {
        args.push("--bbox");
        args.push(text);
    }
    call(&args)
}

/// `rasterio` units for a value kind guessed from the semantic. A raster's
/// pixels are continuous unless its meaning says otherwise; this only labels the
/// card port, it never changes the pixels.
pub fn value_kind(semantic: &str) -> &'static str {
    let s = semantic.to_lowercase();
    if s.contains("extent") || s.contains("mask") || s.contains("boolean") {
        "boolean"
    } else if s.contains("class") || s.contains("landcover") || s.contains("categorical") {
        "categorical"
    } else if s.contains("count") || s.contains("population") || s.contains("people") {
        "count"
    } else {
        "continuous"
    }
}
