//! `solution-case/3` packages as published GeoHarness cases.
//!
//! A case package is a directory with `manifest.json`, `story.json`,
//! `recipe.json` and `baseline.json` (plus evidence and data files). The
//! package is authored by the case-package skill; this module only reads it.
//! Published packages live in `GH_CASE_PACKAGES_DIR` (default
//! `data/case-packages`). A package may be installed directly at
//! `<dir>/<slug>/manifest.json` or as a build output at
//! `<dir>/<slug>/v3/manifest.json`; both are accepted.
//!
//! Paths are confined to the package root: `read_file` refuses traversal and
//! symlinks. Package files are published content; the API still requires the
//! caller to be signed in, like `/api/cases` itself.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use crate::error::ApiError;
use crate::store::Shared;

/// The package directory without reading it. Callers iterate this cheaply.
pub fn root() -> PathBuf {
    std::env::var("GH_CASE_PACKAGES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| crate::files::data_dir().join("case-packages"))
}

/// One published package, with the files the reader needs already parsed.
pub struct CasePackage {
    /// URL-safe name of the directory. This is the case id used by the story
    /// route and by `TaskSpec.caseId`.
    pub slug: String,
    /// Directory that actually holds manifest/story/data (may be `v3`).
    pub root: PathBuf,
    pub manifest: Value,
    pub story: Value,
    pub recipe: Value,
    pub baseline: Value,
    pub lock: Option<Value>,
    pub geocard: Option<Value>,
}

fn read_json(path: &Path) -> Option<Value> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn is_safe_relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && !path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
}

impl CasePackage {
    /// Load one package directory. A missing manifest means this is not a case
    /// package; a malformed required file means the package is not published.
    pub fn load(dir: &Path) -> Option<Self> {
        let slug = dir.file_name()?.to_str()?.to_string();
        if !is_safe_relative(Path::new(&slug)) {
            return None;
        }
        // Build output is often `<package>/v3`; an installed package usually is
        // the build output copied to `<dir>/<slug>`.
        let candidates = [dir.to_path_buf(), dir.join("v3")];
        for root in candidates {
            if !root.join("manifest.json").is_file()
                || !root.join("story.json").is_file()
                || !root.join("recipe.json").is_file()
                || !root.join("baseline.json").is_file()
            {
                continue;
            }
            // Canonicalisation also rejects a symlinked package root.
            let root = root.canonicalize().ok()?;
            let manifest = read_json(&root.join("manifest.json"))?;
            let story = read_json(&root.join("story.json"))?;
            let recipe = read_json(&root.join("recipe.json"))?;
            let baseline = read_json(&root.join("baseline.json"))?;
            let lock = read_json(&root.join("lock.json"));
            let geocard = read_json(&root.join("geocard.json"));
            return Some(Self { slug, root, manifest, story, recipe, baseline, lock, geocard });
        }
        None
    }

    /// The manifest's author id, e.g. `mogan.case.ndwi-water-extraction`.
    pub fn package_id(&self) -> Option<&str> {
        self.manifest.get("id").and_then(Value::as_str)
    }

    /// Does a route id name this package? Accepts the directory slug, the
    /// manifest id and the geocard reference, so links survive either naming.
    pub fn matches(&self, id: &str) -> bool {
        if self.slug == id {
            return true;
        }
        if self.package_id() == Some(id) {
            return true;
        }
        self.manifest.get("geocard_ref").and_then(Value::as_str) == Some(id)
            || self.geocard.as_ref().and_then(|g| g.get("id")).and_then(Value::as_str) == Some(id)
    }

    /// The runtime capability of the bench. A recipe whose engine is absent
    /// still has a story: only `rerun` is unavailable, not the whole case.
    pub fn rerun_engine(&self) -> Option<&str> {
        self.recipe.pointer("/rerun/engine").and_then(Value::as_str)
    }

    pub fn story_version(&self) -> Option<&str> {
        self.story.get("schema_version").and_then(Value::as_str)
    }

    /// Read one file below the package root. The path is refused rather than
    /// resolved when it leaves the root (including through a symlink).
    pub fn read_file(&self, requested: &str) -> Result<(Vec<u8>, &'static str), ApiError> {
        let relative = Path::new(requested);
        if !is_safe_relative(relative) {
            return Err(ApiError::not_found("not found"));
        }
        let full = self.root.join(relative).canonicalize().map_err(|_| ApiError::not_found("not found"))?;
        if !full.starts_with(&self.root) || !full.is_file() {
            return Err(ApiError::not_found("not found"));
        }
        let mime = media_type(&full).ok_or_else(|| ApiError::not_found("not found"))?;
        let bytes = fs::read(&full).map_err(|_| ApiError::not_found("not found"))?;
        Ok((bytes, mime))
    }

    /// The payload for `GET /api/cases/{id}/story`.
    pub fn story_payload(&self) -> Value {
        json!({
            "id": self.slug,
            "packageId": self.package_id(),
            "schemaVersion": self.manifest.get("schema_version"),
            "profile": self.manifest.get("profile"),
            "manifest": self.manifest,
            "story": self.story,
            "recipe": self.recipe,
            "baseline": self.baseline,
            "lock": self.lock,
            "geocard": self.geocard,
            "assetBase": format!("/api/cases/{}/file/", self.slug),
        })
    }

    /// A TaskSpec for the package bench.
    ///
    /// The case keeps the question and the recorded area/period the package
    /// shipped with. The bench parameters (scene, bands, filters) travel in
    /// `params.value`; the recipe adapter reads them when it reproduces the
    /// graph. Keeping this a real TaskSpec (rather than the old loose object)
    /// is what lets the canvas, run and report speak the same language for a
    /// case as for any other task.
    pub fn task(&self, overrides: &Map<String, Value>, lang: &str) -> Value {
        let question = self
            .manifest
            .get("question")
            .and_then(Value::as_str)
            .or_else(|| self.manifest.get("title").and_then(Value::as_str))
            .unwrap_or(&self.slug)
            .to_string();
        let region = self.manifest.get("region").and_then(Value::as_str);

        // A bench may put a bbox in its own parameters (`type: aoi`) or rely on
        // the fit of the staged map. `story.chapters[].stage.map.fit` is the
        // recorded view, so it is the honest fallback when no bbox is given.
        let override_bbox = overrides.get("area").and_then(as_bbox);
        let recipe_bbox = self
            .recipe
            .pointer("/rerun/params")
            .and_then(Value::as_array)
            .and_then(|params| {
                params
                    .iter()
                    .find(|param| param.get("type").and_then(Value::as_str) == Some("aoi"))
                    .and_then(|param| param.get("default"))
                    .and_then(as_bbox)
            });
        let stage_bbox = self
            .story
            .get("chapters")
            .and_then(Value::as_array)
            .and_then(|chapters| {
                chapters.iter().find_map(|chapter| {
                    chapter.pointer("/stage/map/fit").and_then(as_bbox)
                })
            });
        let bbox = override_bbox.or(recipe_bbox).or(stage_bbox);
        let mut area_value = Map::new();
        if let Some(name) = region {
            area_value.insert("name".into(), json!(name));
        }
        if let Some(bbox) = bbox {
            area_value.insert("bbox".into(), json!(bbox));
        }
        let explicit_area = override_bbox.is_some();
        let area = if area_value.is_empty() {
            json!({
                "value": Value::Null,
                "status": "assumption",
                "blocking": false,
                "source": "case-package",
                "note": { "en": "The case package does not record an area box.", "zh-CN": "案例包没有记录区域框。" },
            })
        } else {
            json!({
                "value": Value::Object(area_value),
                "status": if explicit_area { "explicit" } else { "assumption" },
                "blocking": false,
                "source": if explicit_area { "user" } else { "case-package" },
                "note": {
                    "en": "The recorded case area; edit the box if you want another extent.",
                    "zh-CN": "案例记录的研究范围；如需其他范围请修改范围框。",
                },
            })
        };

        // The baseline run is anchored to a scene date/normalised period when it
        // has one. Without one the task stays open rather than inventing a date.
        let time_value = overrides
            .get("time")
            .and_then(time_value)
            .or_else(|| self.baseline.pointer("/summary/scene_date").and_then(Value::as_str).map(|date| json!({"start": date, "end": date})));
        let time = if let Some(value) = time_value {
            json!({
                "value": value,
                "status": "explicit",
                "blocking": false,
                "source": "case-package",
                "note": { "en": "The period recorded by the case.", "zh-CN": "案例记录的时间段。" },
            })
        } else {
            json!({
                "value": Value::Null,
                "status": "assumption",
                "blocking": false,
                "source": "case-package",
                "note": { "en": "The case does not pin a period; the recipe carries its own inputs.", "zh-CN": "案例没有固定时段；配方自带输入。" },
            })
        };

        // Only scalar parameters belong in a TaskSpec parameter map. Area boxes
        // and uploaded-file references are recipe details, not scalar slots.
        let mut params = Map::new();
        if let Some(defaults) = self.recipe.pointer("/rerun/params").and_then(Value::as_array) {
            for param in defaults {
                let Some(key) = param.get("key").and_then(Value::as_str) else { continue };
                let Some(default) = param.get("default") else { continue };
                if matches!(default, Value::String(_) | Value::Number(_) | Value::Bool(_)) {
                    params.insert(key.to_string(), default.clone());
                }
            }
        }
        for (key, value) in overrides {
            if matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_)) {
                params.insert(key.clone(), value.clone());
            }
        }
        let param_label = json!({
            "en": "Bench parameters",
            "zh-CN": "工作台参数",
        });
        json!({
            "id": gh_core::new_id("t"),
            "lang": lang,
            "utterance": question,
            "goal": {
                "value": "case",
                "status": "explicit",
                "blocking": false,
                "source": "case-package",
                "note": {
                    "en": "A published case; the planner replays its recipe instead of planning afresh.",
                    "zh-CN": "已发布案例；规划器将复现其配方，而不是重新规划。",
                },
            },
            "area": area,
            "time": time,
            "outputs": {
                "value": [],
                "status": "assumption",
                "blocking": false,
                "source": "case-package",
                "note": { "en": "The case's recorded outputs are shown in its story.", "zh-CN": "案例记录的成果显示在案例故事中。" },
            },
            "data": {
                "value": {},
                "status": "assumption",
                "blocking": false,
                "source": "case-package",
                "note": { "en": "The case recipe pins its inputs.", "zh-CN": "案例配方固定了输入。" },
            },
            "params": {
                "value": params,
                "status": "explicit",
                "blocking": false,
                "source": "case-package",
                "note": param_label,
            },
            "acceptance": [],
            "caseId": self.slug,
            "createdAt": gh_core::now_iso(),
            "interpretation": {
                "by": "rules",
                "canonical": question,
                "assumptions": [],
                "checks": ["case:package"],
            },
        })
    }

    /// The compact case card used by `/api/cases` and the marketplace.
    ///
    /// The outer shape stays compatible with cases published from runs: a
    /// client that only knows `title`/`question`/`chapters` keeps working. The
    /// `package` object is the new, package-specific information.
    pub fn case_info(&self) -> Value {
        let title = localized(&self.manifest, "title", "title");
        let subtitle = localized(&self.manifest, "subtitle", "subtitle");
        // The package's English deck names the question field `purpose`, while
        // the manifest's top-level field is `question`.
        let question = localized(&self.manifest, "question", "purpose");
        let fallback = |pair: Value, key: &str| -> Value {
            pair.get("en").and_then(Value::as_str)
                .or_else(|| pair.get("zh-CN").and_then(Value::as_str))
                .map(|s| json!(s))
                .unwrap_or_else(|| json!(key))
        };
        let title = if title.is_null() { fallback(json!({"zh-CN": self.slug, "en": self.slug}), &self.slug) } else { title };
        let region = self.manifest.get("region").cloned().unwrap_or(Value::Null);
        let method = self.manifest.get("method").cloned().unwrap_or(Value::Null);
        let trust = self.manifest.get("trust").cloned().unwrap_or(Value::Null);
        let tags = self.manifest.get("subcategory").cloned().unwrap_or(json!([]));
        let challenges = self.story.get("chapters").and_then(Value::as_array).map(|chapters| {
            chapters
                .iter()
                .map(|chapter| {
                    let id = chapter.get("id").and_then(Value::as_str).unwrap_or("chapter");
                    let ctitle = chapter.get("title").and_then(Value::as_str).unwrap_or(id);
                    let steps = chapter
                        .get("stage")
                        .and_then(|stage| stage.get("side"))
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .flat_map(|panel| panel.get("blocks").and_then(Value::as_array).into_iter().flatten())
                        .filter_map(|block| if block.get("type").and_then(Value::as_str) == Some("rerun") { Some(json!(id)) } else { None })
                        .collect::<Vec<_>>();
                    json!({
                        "id": id,
                        "title": { "en": ctitle, "zh-CN": ctitle },
                        "steps": steps,
                        "reruns": ctitle.len() > 0 && chapter.get("stage").and_then(|s| s.get("side")).is_some(),
                    })
                })
                .collect::<Vec<_>>()
        }).unwrap_or_default();
        // The bench parameters are already a list of typed slots in the package
        // recipe; do not flatten them into a text field. This is only the
        // compatibility view used by an old reader.
        let params = self.recipe.pointer("/rerun/params").and_then(Value::as_array).cloned().unwrap_or_default();
        let hero = self.story.get("hero").cloned().unwrap_or(json!([]));
        let landing = self.story.get("page").and_then(|p| p.get("landing")).and_then(Value::as_str);
        json!({
            "id": self.slug,
            "workflowId": self.slug,
            "title": title,
            "subtitle": subtitle,
            "question": question,
            "source": "case-package/3",
            "params": params,
            "chapters": challenges,
            "node": { "id": "", "url": "", "status": "online", "cards": 0 },
            "panels": [],
            "kind": "package",
            "package": {
                "slug": self.slug,
                "id": self.package_id(),
                "schemaVersion": self.manifest.get("schema_version"),
                "profile": self.manifest.get("profile"),
                "storyVersion": self.story_version(),
                "landing": landing,
                "rerunEngine": self.rerun_engine(),
                "region": region,
                "method": method,
                "trust": trust,
                "tags": tags,
                "hero": hero,
                "hasStory": true,
            },
        })
    }
}

/// Read a localized string pair as the `{en, zh-CN}` shape existing clients use.
fn localized(document: &Value, key: &str, en_key: &str) -> Value {
    let zh = document.get(key).and_then(Value::as_str);
    let en = document.pointer(&format!("/en/{en_key}")).and_then(Value::as_str);
    if zh.is_none() && en.is_none() {
        return Value::Null;
    }
    json!({
        "en": en.or(zh).unwrap_or(""),
        "zh-CN": zh.or(en).unwrap_or(""),
    })
}

/// A west/south/east/north box from a bare array or an object with `bbox`.
fn as_bbox(value: &Value) -> Option<[f64; 4]> {
    let array = value.as_array().or_else(|| value.get("bbox").and_then(Value::as_array))?;
    if array.len() != 4 {
        return None;
    }
    let mut out = [0.0; 4];
    for (index, item) in array.iter().enumerate() {
        out[index] = item.as_f64()?;
    }
    Some(out)
}

fn time_value(value: &Value) -> Option<Value> {
    if let Some(text) = value.as_str() {
        let start = text.get(..10).unwrap_or(text);
        return Some(json!({ "start": start, "end": text }));
    }
    if value.get("start").is_some() && value.get("end").is_some() {
        return Some(value.clone());
    }
    None
}

fn node_card_id(node: &Value) -> &str {
    node.get("card_id")
        .or_else(|| node.get("cardId"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn node_id(node: &Value) -> &str {
    node.get("id").and_then(Value::as_str).unwrap_or("")
}

fn card_outputs(card: &Value) -> Vec<String> {
    card.pointer("/invocable/outputs")
        .and_then(Value::as_array)
        .map(|ports| {
            ports
                .iter()
                .filter_map(|port| port.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn oge_extension<'a>(card: &'a Value, key: &str) -> Option<&'a Value> {
    card.get("extensions")?.get("oge/1")?.get(key)
}

fn normalize_name(value: &str) -> String {
    value
        .replace("（OGE）", "")
        .replace("(OGE)", "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Find the GeoHarness card a recipe node denotes.
///
/// OGE packages name operators by their OGE operator id (`Coverage.NDWI`) and
/// data by their OGE product name (`Landsat-8 Collection 02 Raw`). GeoHarness
/// carries both facts in its cards, so the bridge should not depend on a
/// hand-maintained id table.
fn card_for_node(cards: &[Value], node: &Value) -> Option<Value> {
    let wanted = node_card_id(node);
    if wanted.is_empty() {
        return None;
    }
    if let Some(card) = cards.iter().find(|card| card.get("id").and_then(Value::as_str) == Some(wanted)) {
        return Some(card.clone());
    }
    if let Some(card) = cards
        .iter()
        .find(|card| oge_extension(card, "operator").and_then(Value::as_str) == Some(wanted))
    {
        return Some(card.clone());
    }
    let product = node
        .pointer("/params/card")
        .or_else(|| node.pointer("/params/product"))
        .and_then(Value::as_str);
    if let Some(card) = cards.iter().find(|card| {
        product.is_some() && oge_extension(card, "product").and_then(Value::as_str) == product
    }) {
        return Some(card.clone());
    }
    let wanted_name = normalize_name(wanted);
    cards.iter().find(|card| {
        card.pointer("/discoverable/name/en")
            .and_then(Value::as_str)
            .map(normalize_name)
            .as_deref()
            == Some(wanted_name.as_str())
    }).cloned()
}

/// OGE workbench nodes that describe platform behaviour (an AOI, its
/// reprojection, an export) rather than a GeoMCP operator GeoHarness can call.
/// They are omitted with an explicit note rather than treated as invented
/// cards.
fn is_platform_node(node: &Value) -> bool {
    let card = node_card_id(node);
    let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
    card.starts_with("Geometry.")
        || card.ends_with(".export")
        || kind.starts_with("platform:Geometry.")
        || kind.ends_with(".export")
}

#[derive(Clone)]
struct Edge {
    source: String,
    source_port: String,
    target: String,
    target_port: String,
}

fn output_port(node: &Value, card: &Value, wanted: &str) -> Option<String> {
    let outputs = card_outputs(card);
    if outputs.iter().any(|port| port == wanted) {
        return Some(wanted.to_string());
    }
    // A data card's port is named after its kind (`coverage`, `features`),
    // while OGE graph edges often call it `output`.
    if node.get("type").and_then(Value::as_str).map(|t| t.starts_with("data.")).unwrap_or(false) {
        return outputs.first().cloned().or_else(|| Some(wanted.to_string()));
    }
    outputs.first().cloned().or_else(|| Some(wanted.to_string()))
}

fn edge_priority(port: &str) -> u8 {
    match port {
        "coverage" | "data" | "input" | "raster" | "features" | "table" => 1,
        "geom" | "geometry" => 9,
        _ => 5,
    }
}

/// Resolve what an edge should point at after platform nodes were removed.
///
/// A removed node is transparent for its primary data input: the raster clip
/// that needs a geometry GeoHarness cannot supply is bypassed to its source
/// raster, with an assumption in the plan. Geometry-only nodes have no
/// upstream raster, so the geometry edge resolves to nothing and the clip
/// itself is dropped on the next iteration.
fn resolve_source(
    source: &str,
    source_port: &str,
    nodes: &HashMap<String, Value>,
    cards: &HashMap<String, Value>,
    card_refs: &HashMap<String, String>,
    included: &HashSet<String>,
    omitted: &HashSet<String>,
    incoming: &HashMap<String, Vec<Edge>>,
    visiting: &mut HashSet<String>,
) -> Option<String> {
    if !visiting.insert(source.to_string()) {
        return None;
    }
    let answer = if included.contains(source) {
        // A data node is read directly by its consumers (with the case period
        // pinned), rather than being executed as a standalone step. That is
        // also how a normal GeoHarness plan reads a data card, and it keeps
        // the requested period on the read.
        if let Some(reference) = card_refs.get(source) {
            Some(reference.clone())
        } else {
            let node = nodes.get(source)?;
            let card = cards.get(source)?;
            output_port(node, card, source_port).map(|port| format!("step:{source}.{port}"))
        }
    } else if omitted.contains(source) {
        let mut edges = incoming.get(source).cloned().unwrap_or_default();
        edges.sort_by_key(|edge| edge_priority(&edge.target_port));
        edges.iter().find_map(|edge| {
            resolve_source(
                &edge.source,
                &edge.source_port,
                nodes,
                cards,
                card_refs,
                included,
                omitted,
                incoming,
                visiting,
            )
        })
    } else {
        None
    };
    visiting.remove(source);
    answer
}

/// Convert the recipe's workbench graph into GeoHarness plan steps.
///
/// Returns the steps and the assumptions introduced by the conversion. A node
/// whose card is absent is a hard error unless it is a platform node or becomes
/// removable because a platform input disappeared; in that case its loss is
/// recorded, never silently hidden.
pub fn recipe_steps(
    store: &Shared,
    package: &CasePackage,
    task: &Value,
) -> Result<(Vec<Value>, Vec<String>), String> {
    if package.rerun_engine() != Some("workbench") {
        return Err(format!(
            "case recipe engine {:?} is not supported by this GeoHarness",
            package.rerun_engine()
        ));
    }
    let graph = package
        .recipe
        .pointer("/rerun/graph")
        .ok_or_else(|| "the case recipe has no rerun graph".to_string())?;
    let nodes: Vec<Value> = graph
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if nodes.is_empty() {
        return Err("the case recipe graph is empty".to_string());
    }
    let edges: Vec<Edge> = graph
        .get("edges")
        .and_then(Value::as_array)
        .map(|edges| {
            edges
                .iter()
                .filter_map(|edge| {
                    Some(Edge {
                        source: edge.get("source")?.as_str()?.to_string(),
                        source_port: edge.get("source_port").and_then(Value::as_str).unwrap_or("output").to_string(),
                        target: edge.get("target")?.as_str()?.to_string(),
                        target_port: edge.get("target_port").and_then(Value::as_str).unwrap_or("input").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let available: Vec<Value> = {
        let state = store.lock();
        state.cards.iter().chain(state.user_cards.iter()).cloned().collect()
    };
    let mut node_map: HashMap<String, Value> = HashMap::new();
    let mut card_map: HashMap<String, Value> = HashMap::new();
    let mut included: HashSet<String> = HashSet::new();
    let mut omitted: HashSet<String> = HashSet::new();
    let mut notes: Vec<String> = Vec::new();
    for node in &nodes {
        let id = node_id(node);
        if id.is_empty() {
            continue;
        }
        node_map.insert(id.to_string(), node.clone());
        let card = card_for_node(&available, node);
        match card {
            Some(card) => {
                included.insert(id.to_string());
                card_map.insert(id.to_string(), card);
            }
            None if is_platform_node(node) => {
                omitted.insert(id.to_string());
                notes.push(format!(
                    "Case node {id} ({}) is a platform step and was omitted; the remaining recipe runs on GeoHarness cards.",
                    node_card_id(node)
                ));
            }
            None => {
                return Err(format!(
                    "case recipe node {id} uses {}, which this GeoHarness has no card for",
                    node_card_id(node)
                ));
            }
        }
    }
    let mut incoming: HashMap<String, Vec<Edge>> = HashMap::new();
    for edge in &edges {
        incoming.entry(edge.target.clone()).or_default().push(edge.clone());
    }
    // Raw data nodes become card references with the case period pinned. Their
    // consumers then use the executor's normal data-read path, which passes the
    // period to the node; invoking a data card as a standalone step did not
    // carry that period in this executor.
    let pinned = task
        .pointer("/time/value/start")
        .and_then(Value::as_str)
        .zip(task.pointer("/time/value/end").and_then(Value::as_str))
        .filter(|(start, end)| {
            start.len() == 10 && end.len() == 10 && start.as_bytes()[4] == b'-' && end.as_bytes()[4] == b'-'
        })
        .map(|(start, end)| {
            // A single-day record is widened by one day for the read window:
            // OGE's scene index dates some scenes on the following UTC day
            // (LC08_L1TP_119039_20210114 is found in a 14–15 January window,
            // not in 14–14 January). The TaskSpec still shows the recorded day.
            let mut window_end = end.to_string();
            if start == end {
                if let Ok(day) = chrono::NaiveDate::parse_from_str(start, "%Y-%m-%d") {
                    if let Some(next) = day.succ_opt() {
                        let next = next.format("%Y-%m-%d").to_string();
                        notes.push(format!(
                            "The case records a single day ({start}); its data read uses a window through {next} so the source's date index includes the scene."
                        ));
                        window_end = next;
                    }
                }
            }
            format!("{start}/{window_end}")
        });
    let card_refs: HashMap<String, String> = node_map
        .iter()
        .filter(|(id, node)| {
            included.contains(*id)
                && (node
                    .get("type")
                    .and_then(Value::as_str)
                    .map(|kind| kind.starts_with("data."))
                    .unwrap_or(false)
                    || card_map
                        .get(*id)
                        .and_then(|card| card.get("type"))
                        .and_then(Value::as_str)
                        == Some("data"))
        })
        .filter_map(|(id, _)| {
            let card = card_map.get(id)?;
            let card_id = card.get("id").and_then(Value::as_str)?;
            let reference = match &pinned {
                Some(period) => format!("card:{card_id}@{period}"),
                None => format!("card:{card_id}"),
            };
            Some((id.clone(), reference))
        })
        .collect();

    // Cards may be unavailable for one required edge even though the card
    // exists: removing such a step is the only way to keep the plan honest.
    // Repeat until the included set stops shrinking, so consumers can bypass
    // through the removed step to its surviving input.
    loop {
        let mut drop_ids: Vec<String> = Vec::new();
        for (id, node) in &node_map {
            if !included.contains(id) {
                continue;
            }
            if !card_map.contains_key(id) {
                continue;
            }
            let edges = incoming.get(id).cloned().unwrap_or_default();
            let missing_inputs: Vec<&Edge> = edges
                .iter()
                .filter(|edge| {
                    resolve_source(
                        &edge.source,
                        &edge.source_port,
                        &node_map,
                        &card_map,
                        &card_refs,
                        &included,
                        &omitted,
                        &incoming,
                        &mut HashSet::new(),
                    )
                    .is_none()
                })
                .collect();
            if !missing_inputs.is_empty() {
                let from: Vec<String> = missing_inputs
                    .iter()
                    .map(|edge| format!("{} ← {}", edge.target_port, edge.source))
                    .collect();
                drop_ids.push(id.clone());
                notes.push(format!(
                    "Case node {id} ({}) was omitted because input {} cannot be supplied by GeoHarness.",
                    node_card_id(node),
                    from.join(", ")
                ));
            }
        }
        if drop_ids.is_empty() {
            break;
        }
        for id in drop_ids {
            included.remove(&id);
            omitted.insert(id);
        }
    }

    // Values the bench let a reader change are applied to the node params
    // before the card call. Area boxes are TaskSpec area (above); file uploads
    // need a GeoHarness upload, so they are not silently ignored.
    let overrides = task.pointer("/params/value").and_then(Value::as_object).cloned().unwrap_or_default();
    let recipe_params: Vec<Value> = package
        .recipe
        .pointer("/rerun/params")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut steps: Vec<Value> = Vec::new();
    for node in &nodes {
        let id = node_id(node);
        if id.is_empty() || !included.contains(id) {
            continue;
        }
        if card_refs.contains_key(id) {
            continue;
        }
        let Some(card) = card_map.get(id) else { continue };
        let mut inputs = Map::new();
        for edge in incoming.get(id).into_iter().flatten() {
            if let Some(reference) = resolve_source(
                &edge.source,
                &edge.source_port,
                &node_map,
                &card_map,
                &card_refs,
                &included,
                &omitted,
                &incoming,
                &mut HashSet::new(),
            ) {
                inputs.insert(edge.target_port.clone(), json!(reference));
            }
        }
        let mut params: Map<String, Value> = node
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, value)| matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_)))
            .collect();
        for spec in &recipe_params {
            let Some(key) = spec.get("key").and_then(Value::as_str) else { continue };
            let Some(step) = spec.get("step").and_then(Value::as_str) else { continue };
            if step != id {
                continue;
            }
            if spec.get("type").and_then(Value::as_str) == Some("aoi") {
                continue;
            }
            let Some(value) = overrides.get(key) else { continue };
            if let Some(name) = spec.get("sends_as").and_then(Value::as_str) {
                params.insert(name.to_string(), value.clone());
            }
        }
        let mut step = json!({
            "id": id,
            "cardId": card.get("id").cloned().unwrap_or(Value::Null),
            "inputs": inputs,
            "params": params,
            "rationale": "Case recipe step.",
        });
        if let Some(position) = node.get("position").cloned() {
            step["position"] = position;
        }
        steps.push(step);
    }
    if steps.is_empty() {
        let detail = notes.join(" ");
        return Err(if detail.is_empty() {
            "the case recipe produced no GeoHarness steps".to_string()
        } else {
            format!("the case recipe produced no GeoHarness steps: {detail}")
        });
    }
    Ok((steps, notes))
}

fn media_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "json" => "application/json",
        "geojson" => "application/geo+json",
        "csv" => "text/csv; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "tif" | "tiff" => "image/tiff",
        "bin" => "application/octet-stream",
        "pdf" => "application/pdf",
        "xml" => "application/xml",
        _ => "application/octet-stream",
    })
}

/// All packages in `root`, in directory-name order. Broken packages are
/// skipped: one incomplete directory must not take down the case list.
pub fn list() -> Vec<CasePackage> {
    let root = root();
    let mut found: Vec<CasePackage> = Vec::new();
    let Ok(entries) = fs::read_dir(&root) else { return found };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        if let Some(package) = CasePackage::load(&entry.path()) {
            found.push(package);
        }
    }
    found.sort_by(|a, b| a.slug.cmp(&b.slug));
    found
}

/// Resolve a route id to a package. `id` may be a slug, manifest id or
/// geocard reference.
pub fn find(id: &str) -> Option<CasePackage> {
    list().into_iter().find(|package| package.matches(id))
}

/// The labels of a manifest's title/subtitle for a market card, with English
/// and Chinese kept apart rather than falling back to one language.
pub fn catalog_label(manifest: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for key in ["title", "subtitle"] {
        if let Some(value) = manifest.get(key) {
            out.insert(key.to_string(), value.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(dir: &Path) {
        fs::create_dir_all(dir.join("data")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            br#"{"schema_version":"3.1","id":"mogan.case.test","title":"\u6d4b\u8bd5","subtitle":"\u526f\u6807\u9898","question":"\u95ee\u9898","region":"\u6d59\u6c5f","method":"\u65b9\u6cd5"}"#,
        )
        .unwrap();
        fs::write(dir.join("story.json"), br#"{"schema_version":"3.1","page":{"kind":"standard","landing":"bench"},"chapters":[{"id":"bench","title":"\u590d\u73b0","stage":{"side":[{"blocks":[{"type":"rerun"}]}]}}],"hero":[{"label":"\u6307\u6807"}]}"#).unwrap();
        fs::write(dir.join("recipe.json"), br#"{"schema_version":"3.1","rerun":{"engine":"workbench","params":[{"key":"scene","type":"string","default":"x"}]}}"#).unwrap();
        fs::write(dir.join("baseline.json"), br#"{"summary":{"features":1}}"#).unwrap();
        fs::write(dir.join("data/result.geojson"), br#"{"type":"FeatureCollection","features":[]}"#).unwrap();
    }

    fn write_json(dir: &Path, name: &str, value: &Value) {
        fs::write(dir.join(name), serde_json::to_vec(value).unwrap()).unwrap();
    }

    #[test]
    fn a_package_is_found_and_keeps_the_compatibility_view() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("case-test");
        package(&dir);
        let package = CasePackage::load(&dir).expect("a package with the required files loads");
        assert_eq!(package.slug, "case-test");
        assert!(package.matches("mogan.case.test"));
        let info = package.case_info();
        assert_eq!(info["kind"], "package");
        assert_eq!(info["package"]["storyVersion"], "3.1");
        assert_eq!(info["title"]["en"], "测试");
        assert_eq!(info["chapters"][0]["id"], "bench");
        assert_eq!(info["params"][0]["key"], "scene");
    }

    #[test]
    fn a_build_output_under_v3_loads_too() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("case-test");
        package(&dir.join("v3"));
        let package = CasePackage::load(&dir).expect("the v3 build output is accepted");
        assert_eq!(package.slug, "case-test");
        assert_eq!(package.root, dir.join("v3").canonicalize().unwrap());
    }

    #[test]
    fn files_are_confined_to_the_package_root() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("case-test");
        package(&dir);
        let package = CasePackage::load(&dir).unwrap();
        let (bytes, mime) = package.read_file("data/result.geojson").unwrap();
        assert!(bytes.starts_with(b"{"));
        assert_eq!(mime, "application/geo+json");
        assert!(package.read_file("../secret.txt").is_err());
        assert!(package.read_file("/etc/passwd").is_err());
        assert!(package.read_file("data").is_err());
    }

    #[test]
    fn a_broken_package_does_not_hide_the_others() {
        let temp = tempfile::tempdir().unwrap();
        package(&temp.path().join("good"));
        fs::create_dir_all(temp.path().join("broken")).unwrap();
        fs::write(temp.path().join("broken/manifest.json"), b"{}").unwrap();
        std::env::set_var("GH_CASE_PACKAGES_DIR", temp.path());
        let packages = list();
        std::env::remove_var("GH_CASE_PACKAGES_DIR");
        assert_eq!(packages.len(), 1);
        assert_eq!(packages[0].slug, "good");
    }

    #[test]
    fn a_package_task_carries_the_case_area_time_and_bench_parameters() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("case-test");
        package(&dir);
        write_json(
            &dir,
            "recipe.json",
            &json!({
                "schema_version": "3.1",
                "rerun": {
                    "engine": "workbench",
                    "params": [
                        { "key": "aoi", "type": "aoi", "default": [119.8, 30.5, 119.9, 30.55] },
                        { "key": "scene", "type": "scene", "default": "LC08_L1TP_119039_20210114_20210308_02_T1" },
                        { "key": "green", "type": "enum", "default": "B3" }
                    ]
                }
            }),
        );
        write_json(&dir, "baseline.json", &json!({ "summary": { "scene_date": "2021-01-14" } }));
        let package = CasePackage::load(&dir).unwrap();

        let task = package.task(&Map::new(), "zh-CN");
        assert_eq!(task["caseId"], "case-test");
        assert_eq!(task["goal"]["value"], "case");
        assert_eq!(task["area"]["value"]["bbox"], json!([119.8, 30.5, 119.9, 30.55]));
        assert_eq!(task["time"]["value"], json!({ "start": "2021-01-14", "end": "2021-01-14" }));
        assert_eq!(task["params"]["value"]["scene"], "LC08_L1TP_119039_20210114_20210308_02_T1");
        assert_eq!(task["params"]["value"]["green"], "B3");
        assert!(task["params"]["value"].get("aoi").is_none(), "an area box is not a scalar parameter");

        let mut overrides = Map::new();
        overrides.insert("green".into(), json!("B6"));
        overrides.insert("area".into(), json!([120.0, 31.0, 120.1, 31.1]));
        let changed = package.task(&overrides, "en");
        assert_eq!(changed["params"]["value"]["green"], "B6");
        assert_eq!(changed["area"]["value"]["bbox"], json!([120.0, 31.0, 120.1, 31.1]));
        assert_eq!(changed["area"]["status"], "explicit");
    }

    #[test]
    fn an_oge_recipe_becomes_a_geo_harness_plan_with_pinned_data() {
        let store = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-case-package-store.json"),
        ));
        {
            let mut state = store.lock();
            state.cards.push(json!({
                "id": "gc:data/oge.lc08-c02-l1",
                "type": "data",
                "extensions": { "oge/1": { "product": "LC08_C02_L1" } },
                "invocable": { "outputs": [{ "name": "coverage" }] }
            }));
            state.cards.push(json!({
                "id": "gc:operator/oge.coverage-tofloat",
                "type": "operator",
                "extensions": { "oge/1": { "operator": "Coverage.toFloat" } },
                "invocable": { "outputs": [{ "name": "output" }] }
            }));
            state.cards.push(json!({
                "id": "gc:operator/oge.coverage-clip",
                "type": "operator",
                "extensions": { "oge/1": { "operator": "Coverage.clip" } },
                "invocable": { "outputs": [{ "name": "output" }] }
            }));
            state.cards.push(json!({
                "id": "gc:operator/oge.coverage-ndwi",
                "type": "operator",
                "extensions": { "oge/1": { "operator": "Coverage.NDWI" } },
                "invocable": { "outputs": [{ "name": "output" }] }
            }));
        }
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("case-ndwi");
        package(&dir);
        write_json(
            &dir,
            "recipe.json",
            &json!({
                "schema_version": "3.1",
                "rerun": {
                    "engine": "workbench",
                    "params": [
                        { "key": "scene", "type": "scene", "step": "n_data", "sends_as": "coverage", "default": "LC08_L1TP_119039_20210114_20210308_02_T1" },
                        { "key": "green", "type": "enum", "step": "n_ndwi", "sends_as": "greenBandName", "default": "B3" }
                    ],
                    "graph": {
                        "nodes": [
                            { "id": "n_data", "type": "data.oge", "card_id": "Landsat-8 Collection 02 Raw", "params": { "product": "LC08_C02_L1" } },
                            { "id": "n_aoi", "type": "platform:Geometry.Polygon", "card_id": "Geometry.Polygon" },
                            { "id": "n_reproj", "type": "platform:Geometry.reproject", "card_id": "Geometry.reproject" },
                            { "id": "n_clip", "type": "platform:Coverage.clip", "card_id": "Coverage.clip" },
                            { "id": "n_float", "type": "platform:Coverage.toFloat", "card_id": "Coverage.toFloat", "position": { "x": 10, "y": 20 } },
                            { "id": "n_ndwi", "type": "platform:Coverage.NDWI", "card_id": "Coverage.NDWI" },
                            { "id": "n_export", "type": "platform:Coverage.export", "card_id": "Coverage.export" }
                        ],
                        "edges": [
                            { "source": "n_data", "source_port": "output", "target": "n_clip", "target_port": "coverage" },
                            { "source": "n_aoi", "source_port": "output", "target": "n_reproj", "target_port": "geometry" },
                            { "source": "n_reproj", "source_port": "output", "target": "n_clip", "target_port": "geom" },
                            { "source": "n_clip", "source_port": "output", "target": "n_float", "target_port": "coverage" },
                            { "source": "n_float", "source_port": "output", "target": "n_ndwi", "target_port": "coverage" },
                            { "source": "n_ndwi", "source_port": "output", "target": "n_export", "target_port": "coverage" }
                        ]
                    }
                }
            }),
        );
        write_json(&dir, "baseline.json", &json!({ "summary": { "scene_date": "2021-01-14" } }));
        let package = CasePackage::load(&dir).unwrap();
        let task = package.task(&Map::new(), "zh-CN");
        let (steps, notes) = recipe_steps(&store, &package, &task).expect("the OGE recipe maps to GeoHarness cards");
        let ids: Vec<&str> = steps.iter().filter_map(|step| step["id"].as_str()).collect();
        assert_eq!(ids, vec!["n_float", "n_ndwi"], "platform nodes and the data node are not steps: {steps:?}");
        assert_eq!(steps[0]["cardId"], "gc:operator/oge.coverage-tofloat");
        assert_eq!(
            steps[0]["inputs"]["coverage"],
            "card:gc:data/oge.lc08-c02-l1@2021-01-14/2021-01-15",
            "the data read carries the recorded day and a one-day source-index window"
        );
        assert_eq!(steps[1]["params"]["greenBandName"], "B3");
        assert_eq!(steps[0]["position"], json!({ "x": 10, "y": 20 }));
        assert!(notes.iter().any(|note| note.contains("n_clip") && note.contains("omitted")), "{notes:?}");
        assert!(notes.iter().any(|note| note.contains("n_aoi") && note.contains("platform step")), "{notes:?}");
        assert!(notes.iter().any(|note| note.contains("single day")), "{notes:?}");
    }
}
