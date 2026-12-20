//! Places: the gazetteer, as a peer node serves it.
//!
//! There is no place table in this binary. A gazetteer is a *service* — GGPG
//! answers `place.find`, `place.get`, `place.groups` and `place.shape` — and the
//! platform asks it the same way it asks for data. That has two consequences the
//! code has to respect:
//!
//! * a node that is down, or a deployment without a node credential, has no
//!   places at all. Every lookup returns the reason rather than an empty list
//!   that looks like "no such place";
//! * results are cached, because a question usually names the same place several
//!   times (parse, plan, follow-up) and a round trip per mention is waste.
//!
//! What a place is: a `key` (`iso:KEN`, `adm:KEN:1:geoBoundaries:KEN-1-1`,
//! `grp:BRI`), a kind, an English and often a Chinese name, and a bounding box.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::node::{self, Node};
use crate::store::Shared;

const TTL: Duration = Duration::from_secs(600);
const SHAPE_TTL: Duration = Duration::from_secs(3600);

/// China is a country of four gazetteer units: the mainland, Hong Kong, Macao and
/// Taiwan. Asking for any ADM/boundary source with only `iso:CHN` otherwise
/// omits the other three parts of the study area.
const CHINA_GROUP: &str = "iso:CHN,TWN,HKG,MAC";
const CHINA_GROUP_MEMBERS: [&str; 4] = ["CHN", "HKG", "MAC", "TWN"];

struct Cache<T> {
    entries: Mutex<HashMap<String, (Instant, T)>>,
    ttl: Duration,
}

impl<T: Clone> Cache<T> {
    fn new(ttl: Duration) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            ttl,
        }
    }

    fn get(&self, key: &str) -> Option<T> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(key).and_then(|(at, value)| {
            (at.elapsed() < self.ttl).then(|| value.clone())
        })
    }

    fn put(&self, key: String, value: T) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        // A question does not mention a thousand places; if it did, the old
        // entries are the ones to drop.
        if guard.len() > 500 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), value));
    }

    fn find(&self, mut predicate: impl FnMut(&T) -> bool) -> Option<T> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .values()
            .filter(|(at, _)| at.elapsed() < self.ttl)
            .find_map(|(_, value)| predicate(value).then(|| value.clone()))
    }
}

static PLACES: std::sync::OnceLock<Cache<Vec<Value>>> = std::sync::OnceLock::new();
static FOUND: std::sync::OnceLock<Cache<Value>> = std::sync::OnceLock::new();
static SHAPES: std::sync::OnceLock<Cache<Value>> = std::sync::OnceLock::new();

fn found() -> &'static Cache<Value> {
    FOUND.get_or_init(|| Cache::new(TTL))
}
fn shapes() -> &'static Cache<Value> {
    SHAPES.get_or_init(|| Cache::new(SHAPE_TTL))
}

/// The node that serves the gazetteer: the first configured peer that is
/// reachable and answers `place.find` in its capabilities.
fn gazetteer_node() -> Option<Node> {
    let cached = PLACES.get();
    let _ = cached;
    for candidate in node::configured() {
        // A peer that cannot answer must not stop the search: the gazetteer may
        // be the second or third node in the list.
        let Ok(capabilities) = node::capabilities(&candidate) else { continue };
        let has_places = capabilities
            .get("skills")
            .and_then(Value::as_array)
            .map(|skills| {
                skills.iter().any(|s| {
                    s.get("name").and_then(Value::as_str) == Some("place.find")
                        || s.as_str() == Some("place.find")
                })
            })
            .unwrap_or(false);
        if has_places {
            return Some(candidate);
        }
    }
    None
}

/// Call one `place.*` skill and return its outputs.
fn call(store: &Shared, skill: &str, params: Value) -> Result<Value, String> {
    let Some(peer) = gazetteer_node() else {
        return Err("no gazetteer node is configured (a peer serving place.find is needed)".into());
    };
    let keyed = peer.key.is_some() || std::env::var("GH_NODE_KEY").is_ok();
    let call = node::execute(
        &peer,
        json!({ "skill": skill, "params": params.clone() }),
    );
    if !call.ok {
        let error = call.error.unwrap_or_else(|| "the node refused the call".into());
        if error.contains("credential") {
            return Err(format!(
                "{} needs a node credential to answer {skill}; set GH_NODE_KEY_{} or ~/.config/geonexus/{}.key",
                peer.id,
                peer.id.to_uppercase().replace('-', "_"),
                peer.id
            ));
        }
        return Err(format!("{}: {error}", peer.id));
    }
    let _ = store;
    let _ = keyed;
    let envelope = call
        .result
        .get("outputs")
        .cloned()
        .unwrap_or_else(|| call.result.clone());
    Ok(envelope.get("outputs").cloned().unwrap_or(envelope))
}

/// A place that was already looked up in this process, for bilingual names
/// without another network round trip. Checked by key, not by search text.
pub fn cached_place(key: &str) -> Option<Value> {
    if let Some(cache) = PLACES.get() {
        if let Some(found) = cache.find(|places| {
            places
                .iter()
                .any(|place| place.get("key").and_then(Value::as_str) == Some(key))
        }) {
            if let Some(place) = found
                .into_iter()
                .find(|place| place.get("key").and_then(Value::as_str) == Some(key))
            {
                return Some(place);
            }
        }
    }
    FOUND.get().and_then(|cache| {
        cache.find(|place| place.get("key").and_then(Value::as_str) == Some(key))
    })
}

/// `place.find`: the places a text names, best first.
pub fn find(store: &Shared, text: &str) -> Result<Vec<Value>, String> {
    let key = format!("find:{}", text.trim().to_lowercase());
    if let Some(hit) = found().get(&key) {
        return Ok(hit.as_array().cloned().unwrap_or_default());
    }
    let out = call(store, "place.find", json!({ "text": text }))?;
    let places = out
        .get("places")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    found().put(key, Value::Array(places.clone()));
    Ok(places)
}

/// `place.get`: one place by key.
pub fn get(store: &Shared, key: &str) -> Result<Option<Value>, String> {
    let cache_key = format!("get:{key}");
    if let Some(hit) = found().get(&cache_key) {
        return Ok(hit.is_object().then_some(hit));
    }
    let out = call(store, "place.get", json!({ "key": key }))?;
    let place = out.get("place").cloned().unwrap_or(Value::Null);
    found().put(cache_key, place.clone());
    Ok(place.is_object().then_some(place))
}

/// `place.groups`: the country groups the gazetteer knows.
pub fn groups(store: &Shared) -> Result<Vec<Value>, String> {
    let out = call(store, "place.groups", json!({}))?;
    Ok(out
        .get("groups")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

/// `place.shape`: a place's outline, for the map.
pub fn shape(store: &Shared, key: &str) -> Result<Option<Value>, String> {
    if let Some(hit) = shapes().get(key) {
        return Ok((!hit.is_null()).then_some(hit));
    }
    let out = call(store, "place.shape", json!({ "key": key }))?;
    let geojson = out.get("geojson").cloned().unwrap_or(Value::Null);
    shapes().put(key.to_string(), geojson.clone());
    Ok((!geojson.is_null()).then_some(geojson))
}

/// The bounding box of a place, when it has one.
pub fn bbox(place: &Value) -> Option<[f64; 4]> {
    let list = place.get("bbox")?.as_array()?;
    if list.len() != 4 {
        return None;
    }
    let numbers: Vec<f64> = list.iter().filter_map(Value::as_f64).collect();
    (numbers.len() == 4).then(|| [numbers[0], numbers[1], numbers[2], numbers[3]])
}

fn name_of(place: &Value, lang: &str) -> String {
    let zh = lang.starts_with("zh");
    let field = if zh { "name_zh" } else { "name_en" };
    place
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| place.get("name_en").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

/// Whether a gazetteer place is the country-level People's Republic of China.
/// A province such as Yunnan is not expanded to the whole country.
fn is_china_country(place: &Value) -> bool {
    place.get("iso3").and_then(Value::as_str) == Some("CHN")
        && (place.get("kind").and_then(Value::as_str) == Some("country")
            || place.get("admin_level").and_then(Value::as_i64) == Some(0))
}

fn china_group_area(store: &Shared, place: &Value, lang: &str) -> Value {
    let group = get(store, CHINA_GROUP).ok().flatten();
    china_group_value(place, group.as_ref(), lang)
}

fn china_group_value(place: &Value, group: Option<&Value>, lang: &str) -> Value {
    let group_bbox = group.and_then(bbox).or_else(|| bbox(place));
    let zh = lang.starts_with("zh");
    let mut value = json!({
        "name": if zh { "中华人民共和国（大陆、香港、澳门、台湾）" } else { "People's Republic of China (mainland, Hong Kong, Macao, Taiwan)" },
        "place": CHINA_GROUP,
        "countries": CHINA_GROUP_MEMBERS,
    });
    if let Some(bbox) = group_bbox {
        value["bbox"] = json!(bbox);
    }
    let mut task_area = json!({
        "value": value,
        "status": "assumption",
        "source": "gazetteer",
        "blocking": false,
        "note": {
            "en": "China is read with all its territory: mainland China, Hong Kong, Macao and Taiwan; ADM and boundary data are requested for all four, including when the source treats them separately.",
            "zh-CN": "中国按完整疆域读取：中国大陆、香港、澳门和台湾；行政区划和边界数据同时请求这四部分，即使数据源将它们分开表示。",
        },
    });
    if let Some(key) = group.and_then(|g| g.get("key")).and_then(Value::as_str) {
        task_area["value"]["place"] = json!(key);
    }
    if let Some(bbox) = group.and_then(bbox) {
        task_area["value"]["bbox"] = json!(bbox);
    }
    task_area
}

/// Fill a task's area from the place the request names.
///
/// Only when the area is open (missing or assumed): the rules and the user's own
/// drawing always win. Returns the place that was used.
pub fn fill_area(store: &Shared, task: &mut Value, utterance: &str, lang: &str) -> Option<Value> {
    let open = matches!(
        task.get("area")
            .and_then(|a| a.get("status"))
            .and_then(Value::as_str),
        Some("missing") | Some("assumption") | Some("needs_input") | None
    );
    if !open {
        return None;
    }
    let places = find(store, utterance).ok()?;
    // The gazetteer returns its own ranking; take the first usable one.
    let place = places.iter().find(|p| bbox(p).is_some())?;
    let bbox = bbox(place)?;
    if is_china_country(place) {
        task["area"] = china_group_area(store, place, lang);
    } else {
        let name = name_of(place, lang);
        let mut value = json!({
            "name": name,
            "place": place.get("key").cloned().unwrap_or(Value::Null),
            "bbox": bbox,
        });
        if let Some(iso3) = place.get("iso3").and_then(Value::as_str) {
            value["iso3"] = json!(iso3);
        }
        task["area"] = json!({
            "value": value,
            "status": "assumption",
            "source": "gazetteer",
            "blocking": false,
            "note": {
                "en": "Resolved from the name in the request; check the box.",
                "zh-CN": "根据请求中的地名解析，请核对范围。",
            },
        });
    }
    // The rules guessed a default zone level before the place was known; the
    // gazetteer provides the country and admin level, so "county in Kenya" is
    // first-level and "province" is first-level, as in the TypeScript parser.
    crate::planner::apply_place_zone_level(task, utterance, place);
    Some(place.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn china_is_read_as_its_four_territories() {
        let place = json!({ "key": "ne0:CHN", "kind": "country", "admin_level": 0, "iso3": "CHN", "bbox": [73.6023, 15.7754, 134.7726, 53.5694] });
        assert!(is_china_country(&place));
        assert!(!is_china_country(&json!({ "key": "ne1:CHN-1810", "kind": "province", "admin_level": 1, "iso3": "CHN" })));
        let area = china_group_value(&place, None, "zh-CN");
        assert_eq!(area["value"]["place"], CHINA_GROUP);
        let countries: Vec<&str> = area["value"]["countries"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert_eq!(countries, CHINA_GROUP_MEMBERS);
        assert_eq!(area["value"]["bbox"], json!([73.6023, 15.7754, 134.7726, 53.5694]));
    }

    #[test]
    fn a_place_without_a_box_cannot_become_an_area() {
        let place = json!({ "key": "iso:XXX", "kind": "country", "name_en": "Nowhere" });
        assert!(bbox(&place).is_none());
    }

    #[test]
    fn the_bbox_must_be_four_numbers() {
        assert_eq!(
            bbox(&json!({ "bbox": [1, 2, 3, 4] })),
            Some([1.0, 2.0, 3.0, 4.0])
        );
        assert!(bbox(&json!({ "bbox": [1, 2, 3] })).is_none());
        assert!(bbox(&json!({ "bbox": ["a", 2, 3, 4] })).is_none());
    }

    #[test]
    fn a_missing_gazetteer_says_so_instead_of_returning_nothing() {
        // Point the peers at a dead port so the test does not depend on what is
        // reachable from this machine.
        let _guard = crate::test_env::lock();
        std::env::set_var("GH_PEERS", "gaz=http://127.0.0.1:9");
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-places-test.json"),
        ));
        let error = find(&store, "Wuhan").unwrap_err();
        std::env::remove_var("GH_PEERS");
        assert!(
            error.contains("gazetteer") || error.contains("credential"),
            "the reason must name what is missing: {error}"
        );
    }

    #[tokio::test]
    async fn a_named_wuhan_flood_uses_the_gazetteer_outline() {
        use axum::routing::post;
        use axum::Json;
        let app = axum::Router::new().route(
            "/geomcp",
            post(|Json(body): Json<Value>| async move {
                let id = body.get("id").cloned().unwrap_or(json!(1));
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("");
                let result = if method == "geo.capabilities" {
                    json!({ "status": "ok", "skills": [{ "name": "place.find" }] })
                } else if skill == "place.find" {
                    json!({ "status": "ok", "outputs": { "places": [{
                        "key": "osm:R3076268", "kind": "city", "admin_level": 2,
                        "iso3": "CHN", "name_en": "Wuhan", "name_zh": "武汉",
                        "bbox": [113.6967, 29.9731, 115.0769, 31.3622]
                    }] } })
                } else {
                    return Json(json!({ "jsonrpc": "2.0", "id": id,
                        "error": { "code": 2001, "message": "unexpected method" } }));
                };
                Json(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        let _guard = crate::test_env::lock();
        let previous = std::env::var("GH_PEERS").ok();
        std::env::set_var("GH_PEERS", format!("gaz=http://{addr}"));
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-places-flood-test.json"),
        ));
        let utterance = "2026 年 7 月武汉洪水中，各区县有多少人口暴露？";
        let task = crate::planner::parse_task_rules(&store, utterance, &crate::planner::MapContext::default(), None);
        assert_eq!(task["area"]["status"], "assumption", "{task}");
        let filled = {
            let store = store.clone();
            let mut task = task.clone();
            tokio::task::spawn_blocking(move || {
                fill_area(&store, &mut task, utterance, "zh-CN").map(|place| (place, task))
            })
            .await
            .unwrap()
        };
        match previous {
            Some(value) => std::env::set_var("GH_PEERS", value),
            None => std::env::remove_var("GH_PEERS"),
        }
        let (place, task) = filled.expect("a gazetteer place");
        assert_eq!(place["key"], "osm:R3076268");
        assert_eq!(task["area"]["value"]["place"], "osm:R3076268");
        assert_eq!(task["area"]["source"], "gazetteer");
        assert_eq!(task["area"]["value"]["bbox"], json!([113.6967, 29.9731, 115.0769, 31.3622]));
        assert_eq!(task["outputs"]["value"][0]["groupBy"], "admin.boundary.l3");
    }

    #[test]
    fn an_explicit_area_is_never_replaced() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-places-test2.json"),
        ));
        let mut task = json!({
            "area": { "value": { "name": "Drawn", "bbox": [1, 2, 3, 4] }, "status": "explicit", "source": "user" }
        });
        assert!(fill_area(&store, &mut task, "Wuhan", "en").is_none());
        assert_eq!(task["area"]["value"]["name"], "Drawn");
    }
}