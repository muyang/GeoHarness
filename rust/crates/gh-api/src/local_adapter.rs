//! The in-process adapter: data cards whose file lives on this server (uploads
//! and published results). No node holds them, so GeoHarness reads them itself,
//! clips to the request area, and writes the read under the run.
//!
//! It reads vector files in WGS84 and GeoTIFF rasters in their own CRS. A read
//! that matches no feature or no raster pixels in the area is a failed read,
//! not an empty success.

use serde_json::{json, Value};
use std::path::PathBuf;

use crate::store::Shared;

/// Is this card served by the in-process adapter?
pub fn is_local(card: &Value) -> bool {
    card.get("type").and_then(Value::as_str) == Some("data")
        && card
            .pointer("/invocable/binding/protocol")
            .and_then(Value::as_str)
            == Some("local")
}

/// Where the card's file is: `upload:<file>`, `upload:<ws>/<file>`, `result:<file>`.
pub(crate) fn file_of(card: &Value) -> Option<PathBuf> {
    let uri = card.pointer("/invocable/binding/uri").and_then(Value::as_str)?;
    if let Some(rest) = uri.strip_prefix("upload:") {
        return Some(match rest.split_once('/') {
            Some((ws, file)) => crate::workspaces::workspace_dir(ws).join("data").join(file),
            None => crate::uploads::upload_dir().join(rest),
        });
    }
    if let Some(rest) = uri.strip_prefix("result:") {
        return Some(crate::files::data_dir().join("published").join(rest));
    }
    None
}

fn positions(value: &Value, out: &mut Vec<(f64, f64)>) {
    if let Some(arr) = value.as_array() {
        if arr.len() >= 2 && arr[0].is_number() && arr[1].is_number() {
            out.push((arr[0].as_f64().unwrap_or(0.0), arr[1].as_f64().unwrap_or(0.0)));
        } else {
            for item in arr {
                positions(item, out);
            }
        }
    }
}

pub(crate) fn feature_bbox(feature: &Value) -> Option<[f64; 4]> {
    let geometry = feature.get("geometry")?;
    let mut pts = Vec::new();
    if let Some(geoms) = geometry.get("geometries").and_then(Value::as_array) {
        for g in geoms {
            positions(g.get("coordinates").unwrap_or(&Value::Null), &mut pts);
        }
    } else {
        positions(geometry.get("coordinates").unwrap_or(&Value::Null), &mut pts);
    }
    if pts.is_empty() {
        return None;
    }
    let mut w = f64::INFINITY;
    let mut s = f64::INFINITY;
    let mut e = f64::NEG_INFINITY;
    let mut n = f64::NEG_INFINITY;
    for (x, y) in pts {
        w = w.min(x);
        s = s.min(y);
        e = e.max(x);
        n = n.max(y);
    }
    Some([w, s, e, n])
}

fn runs_root() -> String {
    std::env::var("GH_RUNS_DIR").unwrap_or_else(|_| {
        format!("{}/data/runs", std::env::current_dir().unwrap_or_default().display())
    })
}

/// Is this local card a raster (GeoTIFF) rather than vector data?
pub fn is_raster(card: &Value) -> bool {
    card.pointer("/invocable/outputs/0/kind").and_then(Value::as_str) == Some("raster")
        || file_of(card)
            .and_then(|path| path.extension().and_then(|e| e.to_str()).map(str::to_string))
            .map(|ext| matches!(ext.to_lowercase().as_str(), "tif" | "tiff" | "geotiff"))
            .unwrap_or(false)
}

fn read_raster_card(
    card: &Value,
    path: &std::path::Path,
    bbox: Option<&[f64]>,
    run_id: &str,
) -> Result<(Value, Value), String> {
    let card_id = card.get("id").and_then(Value::as_str).unwrap_or("");
    let runs = std::path::PathBuf::from(format!("{}/{run_id}/read", runs_root()));
    std::fs::create_dir_all(&runs).map_err(|error| format!("{card_id}: {error}"))?;
    let safe: String = card_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    let file = runs.join(format!("{safe}.tif"));
    let meta = crate::raster::crop(path, &file, bbox)?;
    let port = card
        .pointer("/invocable/outputs/0/name")
        .and_then(Value::as_str)
        .unwrap_or("raster");
    let semantic = card.pointer("/invocable/outputs/0/semantic").cloned().unwrap_or(Value::Null);
    let width = meta.get("width").and_then(Value::as_u64).unwrap_or(0);
    let height = meta.get("height").and_then(Value::as_u64).unwrap_or(0);
    let bands = meta.get("bands").and_then(Value::as_u64).unwrap_or(0);
    let summary = meta
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("raster")
        .to_string();
    let published = card
        .pointer("/invocable/binding/uri")
        .and_then(Value::as_str)
        .map(|uri| uri.starts_with("result:"))
        .unwrap_or(false);
    let mut artifact = json!({
        "path": file.to_string_lossy(),
        "kind": "raster",
        "crs": meta.get("crs").cloned().unwrap_or(Value::Null),
        "width": width,
        "height": height,
        "bands": bands,
        "dtype": meta.get("dtype").cloned().unwrap_or(Value::Null),
        "resolution": meta.get("resolution").cloned().unwrap_or(Value::Null),
        "bbox": meta.get("bbox").cloned().unwrap_or(Value::Null),
        "summary": format!("{card_id}: {summary} ({})", if published { "published result" } else { "uploaded" }),
        "semantic": semantic,
    });
    if let Some(nodata) = meta.get("nodata") {
        if !nodata.is_null() {
            artifact["nodata"] = nodata.clone();
        }
    }
    let origin = if published {
        if card.get("status").and_then(Value::as_str) == Some("public") {
            "published result; reviewed"
        } else {
            "published result; not reviewed yet"
        }
    } else {
        "uploaded data, not reviewed"
    };
    let check = json!({
        "name": format!("read:{card_id}"),
        "ok": width > 0 && height > 0,
        "detail": format!(
            "{summary}{} (bbox gated) — {origin}",
            if bbox.is_some() { ", clipped to the request area" } else { ", full raster" }
        ),
    });
    Ok((json!({ port: artifact }), check))
}

/// Read the card's file clipped to `bbox`. Returns the artifact the run carries
/// and the `read:` check explaining it.
pub fn read(
    store: &Shared,
    card: &Value,
    bbox: Option<&[f64]>,
    run_id: &str,
) -> Result<(Value, Value), String> {
    let _ = store;
    let card_id = card.get("id").and_then(Value::as_str).unwrap_or("");
    let Some(path) = file_of(card) else {
        return Err(format!("{card_id} has no local file to read"));
    };
    if is_raster(card) {
        return read_raster_card(card, &path, bbox, run_id);
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|error| format!("{card_id}: {path:?} cannot be read: {error}"))?;
    let document: Value =
        serde_json::from_str(&text).map_err(|error| format!("{card_id}: not JSON: {error}"))?;
    let all_features = document
        .get("features")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let features: Vec<Value> = match bbox {
        Some(bbox) if bbox.len() == 4 => all_features
            .into_iter()
            .filter(|feature| match feature_bbox(feature) {
                Some([w, s, e, n]) => !(e < bbox[0] || w > bbox[2] || n < bbox[1] || s > bbox[3]),
                None => false,
            })
            .collect(),
        _ => all_features,
    };
    let dir = PathBuf::from(format!("{}/{run_id}/read", runs_root()));
    std::fs::create_dir_all(&dir).map_err(|error| format!("{card_id}: {error}"))?;
    let safe: String = card_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    let file = dir.join(format!("{safe}.geojson"));
    let clipped = json!({ "type": "FeatureCollection", "features": features });
    std::fs::write(&file, serde_json::to_vec(&clipped).unwrap_or_default())
        .map_err(|error| format!("{card_id}: {error}"))?;
    let published = card
        .pointer("/invocable/binding/uri")
        .and_then(Value::as_str)
        .map(|uri| uri.starts_with("result:"))
        .unwrap_or(false);
    let port = card
        .pointer("/invocable/outputs/0/name")
        .and_then(Value::as_str)
        .unwrap_or("features");
    let semantic = card
        .pointer("/invocable/outputs/0/semantic")
        .cloned()
        .unwrap_or(Value::Null);
    let mut artifact = json!({
        "path": file.to_string_lossy(),
        "kind": "vector",
        "crs": "EPSG:4326",
        "count": features.len(),
        "summary": format!("{card_id}: {} features (uploaded)", features.len()),
        "semantic": semantic,
    });
    if features.len() <= 2000 {
        artifact["preview"] = json!({ "geojson": clipped });
    }
    let check = json!({
        "name": format!("read:{card_id}"),
        "ok": !features.is_empty(),
        "detail": format!(
            "{} features of the {} meet the request area (bbox gated){}",
            features.len(),
            if published { "published result" } else { "uploaded file" },
            if published {
                if card.get("status").and_then(Value::as_str) == Some("public") {
                    "; reviewed"
                } else {
                    "; not reviewed yet"
                }
            } else {
                "; uploaded data, not reviewed"
            }
        ),
    });
    Ok((json!({ port: artifact }), check))
}
