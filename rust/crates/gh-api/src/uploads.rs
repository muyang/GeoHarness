//! Data the user brings when no card provides what a task needs.
//!
//! A GeoJSON file, a CSV of points (lon/lat columns), or a GeoTIFF becomes a
//! local data card. Vector coordinates must be WGS84 longitude/latitude and a
//! raster must carry a CRS: anything else is refused, not guessed — a file
//! silently "fixed" into the wrong place is worse than one refused.

use base64::Engine;
use serde_json::{json, Map, Value};

use crate::error::ApiError;
use crate::store::Shared;

const MAX_UPLOAD: usize = 30 * 1024 * 1024;
const LON: [&str; 7] = ["lon", "lng", "long", "longitude", "x", "stop_lon", "经度"];
const LAT: [&str; 5] = ["lat", "latitude", "y", "stop_lat", "纬度"];

pub(crate) fn upload_dir() -> std::path::PathBuf {
    if let Ok(dir) = std::env::var("GH_UPLOAD_DIR") {
        return std::path::PathBuf::from(dir.trim_end_matches('/'));
    }
    crate::files::data_dir().join("uploads")
}

fn family(kind: &str) -> Option<&'static str> {
    if kind.contains("Point") {
        Some("point")
    } else if kind.contains("LineString") {
        Some("line")
    } else if kind.contains("Polygon") {
        Some("polygon")
    } else {
        None
    }
}

/// All [x, y] positions of a geometry, descending into GeometryCollections.
fn positions(geometry: &Value, out: &mut Vec<(f64, f64)>) {
    let walk = |value: &Value, out: &mut Vec<(f64, f64)>| {
        if let Some(arr) = value.as_array() {
            if arr.len() >= 2 && arr[0].is_number() && arr[1].is_number() {
                out.push((arr[0].as_f64().unwrap_or(0.0), arr[1].as_f64().unwrap_or(0.0)));
            } else {
                for item in arr {
                    if let Some(inner) = item.as_array() {
                        let mut nested = Vec::new();
                        collect_position(inner, &mut nested);
                        for p in nested {
                            out.push(p);
                        }
                    }
                }
            }
        }
    };
    if let Some(geoms) = geometry.get("geometries").and_then(Value::as_array) {
        for g in geoms {
            positions(g, out);
        }
        return;
    }
    if let Some(coords) = geometry.get("coordinates") {
        walk(coords, out);
    }
}

fn collect_position(arr: &[Value], out: &mut Vec<(f64, f64)>) {
    if arr.len() >= 2 && arr[0].is_number() && arr[1].is_number() {
        out.push((arr[0].as_f64().unwrap_or(0.0), arr[1].as_f64().unwrap_or(0.0)));
    } else {
        for item in arr {
            if let Some(inner) = item.as_array() {
                collect_position(inner, out);
            }
        }
    }
}

/// A minimal CSV reader: quoted fields, comma / semicolon / tab.
fn csv_rows(text: &str) -> Vec<Vec<String>> {
    let clean: String = text.trim_start_matches('\u{feff}').to_string();
    let lines: Vec<&str> = clean.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let sep = [',', ';', '\t']
        .iter()
        .map(|s| (*s, lines[0].matches(*s).count()))
        .max_by_key(|(_, n)| *n)
        .map(|(s, _)| s)
        .unwrap_or(',');
    let mut rows = Vec::new();
    for line in lines {
        let mut out = Vec::new();
        let mut cur = String::new();
        let mut quoted = false;
        let mut chars = line.chars().peekable();
        while let Some(ch) = chars.next() {
            if quoted {
                if ch == '"' && chars.peek() == Some(&'"') {
                    cur.push('"');
                    chars.next();
                } else if ch == '"' {
                    quoted = false;
                } else {
                    cur.push(ch);
                }
            } else if ch == '"' {
                quoted = true;
            } else if ch == sep {
                out.push(cur.trim().to_string());
                cur.clear();
            } else {
                cur.push(ch);
            }
        }
        out.push(cur.trim().to_string());
        rows.push(out);
    }
    rows
}

fn from_csv(text: &str) -> Result<Vec<Value>, String> {
    let rows = csv_rows(text);
    let head: Vec<String> = rows
        .first()
        .map(|r| r.iter().map(|h| h.to_lowercase()).collect())
        .unwrap_or_default();
    let xi = head.iter().position(|h| LON.contains(&h.as_str()));
    let yi = head.iter().position(|h| LAT.contains(&h.as_str()));
    let (Some(xi), Some(yi)) = (xi, yi) else {
        return Err(format!(
            "a CSV needs longitude and latitude columns (one of {} and {}); found {}",
            LON.join("/"),
            LAT.join("/"),
            rows.first().map(|r| r.join(",")).unwrap_or_else(|| "no header".into())
        ));
    };
    let mut features = Vec::new();
    for row in rows.iter().skip(1) {
        let lon = row.get(xi).map(String::as_str).unwrap_or("");
        let lat = row.get(yi).map(String::as_str).unwrap_or("");
        if lon.is_empty() || lat.is_empty() {
            continue;
        }
        let lon: f64 = lon.parse().map_err(|_| format!("longitude {lon:?} is not a number"))?;
        let lat: f64 = lat.parse().map_err(|_| format!("latitude {lat:?} is not a number"))?;
        let mut props = Map::new();
        for (i, name) in head.iter().enumerate() {
            if i == xi || i == yi {
                continue;
            }
            let raw = row.get(i).map(String::as_str).unwrap_or("");
            if raw.is_empty() {
                continue;
            }
            let value = match raw.parse::<f64>() {
                Ok(n) => json!(n),
                Err(_) => json!(raw),
            };
            props.insert(name.clone(), value);
        }
        features.push(json!({
            "type": "Feature",
            "geometry": { "type": "Point", "coordinates": [lon, lat] },
            "properties": Value::Object(props),
        }));
    }
    Ok(features)
}

fn from_json(text: &str) -> Result<Vec<Value>, String> {
    let parsed: Value = serde_json::from_str(text).map_err(|e| format!("not GeoJSON: {e}"))?;
    match parsed.get("type").and_then(Value::as_str) {
        Some("FeatureCollection") => parsed
            .get("features")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| "not GeoJSON: a FeatureCollection needs features".to_string()),
        Some("Feature") => Ok(vec![parsed]),
        _ if parsed.get("coordinates").is_some() => Ok(vec![json!({
            "type": "Feature", "geometry": parsed, "properties": {}
        })]),
        _ => Err("not GeoJSON: expected a FeatureCollection, a Feature or a geometry".into()),
    }
}

fn concept_label(store: &Shared, semantic: &str) -> Option<(String, Option<String>)> {
    let state = store.lock();
    let concepts = state
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    concepts
        .iter()
        .find(|c| c.get("id").and_then(Value::as_str) == Some(semantic))
        .map(|c| {
            let en = c
                .get("label")
                .and_then(|l| l.get("en"))
                .and_then(Value::as_str)
                .unwrap_or(semantic)
                .to_string();
            let zh = c
                .get("label")
                .and_then(|l| l.get("zh-CN"))
                .and_then(Value::as_str)
                .map(str::to_string);
            (en, zh)
        })
}

fn slug(text: &str) -> String {
    let lowered = text.to_lowercase();
    let mut out = String::new();
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').chars().take(30).collect::<String>();
    if trimmed.is_empty() { "data".into() } else { trimmed }
}

/// Parse, check and store an upload; returns the card and what was checked.
pub fn make(
    store: &Shared,
    owner: &gh_core::User,
    body: &Value,
    workspace: Option<&str>,
) -> Result<(Value, Vec<String>), ApiError> {
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    if content.is_empty() {
        return Err(ApiError::bad_request("the file is empty"));
    }
    let semantic = body.get("semantic").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let label = concept_label(store, &semantic)
        .ok_or_else(|| ApiError::bad_request(format!("unknown GeoKG concept \"{semantic}\"")))?;
    let filename = body.get("filename").and_then(Value::as_str).unwrap_or("data").to_string();
    let lower = filename.to_lowercase();
    let raster = matches!(
        lower.rsplit('.').next(),
        Some("tif") | Some("tiff") | Some("geotiff")
    ) || body.get("kind").and_then(Value::as_str) == Some("raster");
    if raster {
        return make_raster(store, owner, body, workspace, &semantic, &label, &filename);
    }
    if content.len() > MAX_UPLOAD {
        return Err(ApiError::bad_request(format!(
            "the file is larger than {} MB; put large data in a local workspace or on a GeoNode instead",
            MAX_UPLOAD / 1024 / 1024
        )));
    }
    let is_csv = filename.to_lowercase().ends_with(".csv")
        || filename.to_lowercase().ends_with(".tsv")
        || filename.to_lowercase().ends_with(".txt")
        || !content.trim_start().starts_with('{')
            && !content.trim_start().starts_with('[');
    let mut features = if is_csv { from_csv(content) } else { from_json(content) }
        .map_err(ApiError::bad_request)?;
    let mut checks: Vec<String> = Vec::new();
    let total = features.len();
    features.retain(|f| {
        f.get("geometry")
            .and_then(|g| g.get("type"))
            .and_then(Value::as_str)
            .and_then(family)
            .is_some()
    });
    if features.len() < total {
        checks.push(format!("{} features without a usable geometry were left out", total - features.len()));
    }
    if features.is_empty() {
        return Err(ApiError::bad_request("no features with a point, line or polygon geometry"));
    }
    // Mixed geometries: keep the most common family, and say what was left out.
    let mut counts: Vec<(String, usize)> = Vec::new();
    for f in &features {
        let kind = f
            .get("geometry")
            .and_then(|g| g.get("type"))
            .and_then(Value::as_str)
            .and_then(family)
            .unwrap_or("point");
        match counts.iter_mut().find(|(k, _)| k == kind) {
            Some((_, n)) => *n += 1,
            None => counts.push((kind.to_string(), 1)),
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1));
    let geometry = counts[0].0.clone();
    if counts.len() > 1 {
        let before = features.len();
        features.retain(|f| {
            f.get("geometry")
                .and_then(|g| g.get("type"))
                .and_then(Value::as_str)
                .and_then(family)
                == Some(geometry.as_str())
        });
        checks.push(format!(
            "mixed geometries: kept the {} {} features, left out {}",
            features.len(),
            geometry,
            counts
                .iter()
                .filter(|(k, _)| k != &geometry)
                .map(|(k, n)| format!("{n} {k}"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
        let _ = before;
    }
    // Every position must be longitude/latitude; compute the extent.
    let mut w = 180.0_f64;
    let mut s = 90.0_f64;
    let mut e = -180.0_f64;
    let mut n = -90.0_f64;
    for f in &features {
        let Some(geometry_value) = f.get("geometry") else { continue };
        let mut points = Vec::new();
        positions(geometry_value, &mut points);
        for (x, y) in points {
            if !(x >= -180.0 && x <= 180.0 && y >= -90.0 && y <= 90.0) {
                return Err(ApiError::bad_request(format!(
                    "coordinates ({x}, {y}) are not longitude/latitude: reproject the file to WGS84 (EPSG:4326) first"
                )));
            }
            w = w.min(x);
            s = s.min(y);
            e = e.max(x);
            n = n.max(y);
        }
    }
    checks.push(format!(
        "{} {} features, WGS84 lon/lat, bbox {}",
        features.len(),
        geometry,
        [w, s, e, n].map(|v| format!("{v:.3}")).join(", ")
    ));
    // Store it: a cloud workspace's data/ when the project has one, the upload
    // directory otherwise.
    let file_id = format!("{:x}-{:06x}", unix_millis(), pseudo_random() & 0xffffff);
    let dir = match workspace {
        Some(ws) if crate::workspaces::find(store, ws).is_some() => crate::workspaces::workspace_dir(ws).join("data"),
        _ => upload_dir(),
    };
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::new(500, e.to_string()))?;
    let stored = json!({ "type": "FeatureCollection", "features": features });
    std::fs::write(dir.join(format!("{file_id}.geojson")), serde_json::to_vec(&stored).unwrap_or_default())
        .map_err(|e| ApiError::new(500, e.to_string()))?;
    let base_name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&filename)
        .trim()
        .chars()
        .take(100)
        .collect::<String>();
    let description = body.get("description").and_then(Value::as_str).unwrap_or("");
    let (label_en, label_zh) = label;
    let zh_word = match geometry.as_str() {
        "point" => "点",
        "line" => "线",
        _ => "面",
    };
    let card = json!({
        "id": format!("gc:data/upload.{}-{}", slug(&base_name), &file_id[file_id.len().saturating_sub(6)..]),
        "version": "1.0.0",
        "type": "data",
        "source": "local",
        "status": "draft",
        "extensions": {
            "upload": { "file": format!("{file_id}.geojson"), "filename": filename, "by": owner.id, "at": gh_core::now_iso() }
        },
        "evaluation": { "ratings": 0, "runs": 0 },
        "discoverable": {
            "name": { "en": base_name.clone(), "zh-CN": base_name.clone() },
            "summary": {
                "en": format!("Uploaded by {} from {filename}: {} {geometry} features of {label_en}.{}{description}", owner.name, features.len(), if description.is_empty() { String::new() } else { " ".to_string() }),
                "zh-CN": format!("{} 从 {filename} 上传：{} 个{zh_word}要素，{}。{}", owner.name, features.len(), label_zh.clone().unwrap_or_else(|| label_en.clone()), description),
            },
            "topics": ["upload"],
            "concepts": [semantic],
            "keywords": ["upload", "上传", label_en.clone(), label_zh.clone().unwrap_or_default()],
            "coverage": { "bbox": [w, s, e, n], "description": { "en": "The uploaded file's extent", "zh-CN": "上传文件的范围" } },
            "provider": { "id": owner.id, "name": owner.name, "node": "local" },
            "license": "As stated by the uploader",
        },
        "invocable": {
            "binding": {
                "protocol": "local",
                "uri": match workspace {
                    Some(ws) => format!("upload:{ws}/{file_id}.geojson"),
                    None => format!("upload:{file_id}.geojson"),
                }
            },
            "auth": "project",
            "inputs": [],
            "params": [],
            "outputs": [{
                "required": true, "name": "features", "kind": "vector",
                "geometry": geometry, "crs": "EPSG:4326", "semantic": semantic,
                "valueKind": if geometry == "polygon" { "categorical" } else { "none" }
            }],
        },
        "composable": { "outputSemantics": semantic, "crsBehavior": "preserve", "preconditions": [], "postconditions": [] },
        "verifiable": {
            "applicability": { "en": "As described by the uploader; not reviewed", "zh-CN": "按上传者的描述；未经审核" },
            "qualityCriteria": [], "referenceCases": [], "reports": []
        },
        "level": 1,
    });
    Ok((card, checks))
}

fn raster_bytes(body: &Value) -> Result<Vec<u8>, ApiError> {
    if body.get("encoding").and_then(Value::as_str) != Some("base64") {
        return Err(ApiError::bad_request(
            "a raster upload is sent as base64: put \"encoding\": \"base64\" beside its content, or upload a vector file",
        ));
    }
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    let encoded = content
        .rsplit_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(content)
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| ApiError::bad_request(format!("the raster is not valid base64: {error}")))?;
    if bytes.is_empty() {
        return Err(ApiError::bad_request("the raster file is empty"));
    }
    if bytes.len() > MAX_UPLOAD {
        return Err(ApiError::bad_request(format!(
            "the file is larger than {} MB; put large data in a local workspace or on a GeoNode instead",
            MAX_UPLOAD / 1024 / 1024
        )));
    }
    Ok(bytes)
}

fn make_raster(
    store: &Shared,
    owner: &gh_core::User,
    body: &Value,
    workspace: Option<&str>,
    semantic: &str,
    label: &(String, Option<String>),
    filename: &str,
) -> Result<(Value, Vec<String>), ApiError> {
    let bytes = raster_bytes(body)?;
    let file_id = format!("{:x}-{:06x}", unix_millis(), pseudo_random() & 0xffffff);
    let dir = match workspace {
        Some(ws) if crate::workspaces::find(store, ws).is_some() => crate::workspaces::workspace_dir(ws).join("data"),
        _ => upload_dir(),
    };
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::new(500, e.to_string()))?;
    let stored_name = format!("{file_id}.tif");
    let stored_path = dir.join(&stored_name);
    std::fs::write(&stored_path, &bytes).map_err(|e| ApiError::new(500, e.to_string()))?;
    let info = match crate::raster::inspect(&stored_path) {
        Ok(info) => info,
        Err(error) => {
            let _ = std::fs::remove_file(&stored_path);
            return Err(ApiError::bad_request(format!(
                "{filename}: this is not a usable GeoTIFF with a CRS ({error})"
            )));
        }
    };
    let width = info.get("width").and_then(Value::as_u64).unwrap_or(0);
    let height = info.get("height").and_then(Value::as_u64).unwrap_or(0);
    let bands = info.get("bands").and_then(Value::as_u64).unwrap_or(0);
    let dtype = info.get("dtype").and_then(Value::as_str).unwrap_or("unknown");
    let crs = info.get("crs").and_then(Value::as_str).unwrap_or("").to_string();
    let bbox = info.get("bbox").cloned().unwrap_or(Value::Null);
    let resolution = info.get("resolution").cloned().unwrap_or(Value::Null);
    let mut checks: Vec<String> = Vec::new();
    let coords: Vec<String> = bbox
        .as_array()
        .map(|list| list.iter().filter_map(Value::as_f64).map(|v| format!("{v:.3}")).collect())
        .unwrap_or_default();
    checks.push(format!(
        "GeoTIFF {width}×{height}, {} band{}, {dtype}, {crs}, bbox {}",
        bands,
        if bands == 1 { "" } else { "s" },
        coords.join(", ")
    ));
    let base_name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(filename)
        .trim()
        .chars()
        .take(100)
        .collect::<String>();
    let description = body.get("description").and_then(Value::as_str).unwrap_or("");
    let (label_en, label_zh) = label;
    let value_kind = body
        .get("valueKind")
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "boolean" | "categorical" | "continuous" | "count" | "density" | "ratio"))
        .unwrap_or_else(|| crate::raster::value_kind(semantic));
    let card = json!({
        "id": format!("gc:data/upload.{}-{}", slug(&base_name), &file_id[file_id.len().saturating_sub(6)..]),
        "version": "1.0.0",
        "type": "data",
        "source": "local",
        "status": "draft",
        "extensions": {
            "upload": { "file": stored_name, "filename": filename, "by": owner.id, "at": gh_core::now_iso(), "kind": "raster" }
        },
        "evaluation": { "ratings": 0, "runs": 0 },
        "discoverable": {
            "name": { "en": base_name.clone(), "zh-CN": base_name.clone() },
            "summary": {
                "en": format!("Uploaded by {} from {filename}: a {width}×{height} GeoTIFF with {} band{}, {dtype}, {crs}, of {label_en}.{}{description}", owner.name, bands, if bands == 1 { "" } else { "s" }, if description.is_empty() { String::new() } else { " ".to_string() }),
                "zh-CN": format!("{} 从 {filename} 上传的 {width}×{height} GeoTIFF：{} 个波段，{dtype}，{crs}，{}。{}", owner.name, bands, label_zh.clone().unwrap_or_else(|| label_en.clone()), description),
            },
            "topics": ["upload", "raster"],
            "concepts": [semantic],
            "keywords": ["upload", "上传", "raster", "栅格", label_en.clone(), label_zh.clone().unwrap_or_default()],
            "coverage": { "bbox": bbox, "description": { "en": "The uploaded raster's extent", "zh-CN": "上传栅格的范围" } },
            "provider": { "id": owner.id, "name": owner.name, "node": "local" },
            "license": "As stated by the uploader",
        },
        "invocable": {
            "binding": {
                "protocol": "local",
                "uri": match workspace {
                    Some(ws) => format!("upload:{ws}/{stored_name}"),
                    None => format!("upload:{stored_name}"),
                }
            },
            "auth": "project",
            "inputs": [],
            "params": [],
            "outputs": [{
                "required": true, "name": "raster", "kind": "raster",
                "crs": crs, "semantic": semantic, "valueKind": value_kind,
                "resolution": resolution,
            }],
        },
        "composable": { "outputSemantics": semantic, "crsBehavior": "preserve", "preconditions": [], "postconditions": [] },
        "verifiable": {
            "applicability": { "en": "As described by the uploader; not reviewed", "zh-CN": "按上传者的描述；未经审核" },
            "qualityCriteria": [], "referenceCases": [], "reports": []
        },
        "level": 1,
    });
    Ok((card, checks))
}

fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn pseudo_random() -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    std::time::SystemTime::now().hash(&mut hasher);
    std::process::id().hash(&mut hasher);
    hasher.finish()
}
