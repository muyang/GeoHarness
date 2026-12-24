//! The updated GeoKG node's planning skills — `kg.resolve`, `kg.context` and
//! `kg.check` — against a small in-process GeoMCP stand-in.
//!
//! No test here talks to the deployment's GeoKG node: each one names its mock in
//! `GH_PEERS`, and the module only uses the new skills when a node is named.

use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use gh_api::store::SharedState;
use gh_store::State;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

static ENV: Mutex<()> = Mutex::new(());

fn lock_env() -> MutexGuard<'static, ()> {
    ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.previous {
            Some(value) => std::env::set_var(self.key, value),
            None => std::env::remove_var(self.key),
        }
    }
}

fn set_env(key: &'static str, value: &str) -> EnvGuard {
    let previous = std::env::var(key).ok();
    std::env::set_var(key, value);
    EnvGuard { key, previous }
}

fn clear_env(key: &'static str) -> EnvGuard {
    let previous = std::env::var(key).ok();
    std::env::remove_var(key);
    EnvGuard { key, previous }
}

struct Fixture {
    _dir: tempfile::TempDir,
    shared: gh_api::store::Shared,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let shared = Arc::new(SharedState::new(State::fresh(), path));
    Fixture { _dir: dir, shared }
}

async fn send(app: &axum::Router, request: Request<Body>) -> (StatusCode, HeaderMap, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, headers, body)
}

fn json_request(method: &str, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn cookie_of(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::to_string)
}

async fn sign_in(app: &axum::Router, name: &str) -> String {
    let (_, headers, _) = send(
        app,
        json_request(
            "POST",
            "/api/auth/register",
            json!({ "name": name, "password": "correct horse" }),
        ),
    )
    .await;
    cookie_of(&headers).expect("session cookie")
}

fn with_cookie(method: &str, uri: &str, cookie: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, cookie);
    match body {
        Some(body) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

/// One mock that answers the three skills and records what was asked, so a
/// test can assert the request itself, not only the parsed answer.
struct MockGeoKg {
    url: String,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

async fn mock_geokg() -> MockGeoKg {
    use axum::routing::post;
    use axum::Json;

    let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = calls.clone();
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let recorder = recorder.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or_else(|| json!(1));
                let skill = body
                    .pointer("/params/skill")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let params = body.pointer("/params/params").cloned().unwrap_or_else(|| json!({}));
                recorder
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push((skill.clone(), params.clone()));
                let outputs = match skill.as_str() {
                    "kg.resolve" => json!({
                        "query": params.get("q").cloned().unwrap_or_else(|| json!("")),
                        "status": "resolved",
                        "mentions": [
                            {
                                "text": "Zzlandia", "at": 9, "status": "resolved", "total": 1,
                                "candidates": [{
                                    "id": "place.zz", "type": "Place", "name": "Zzlandia",
                                    "name_zh": "兹兰迪亚", "score": 1.0, "reason": "name",
                                    "keys": { "geonames": "9999" }, "country": "KEN",
                                    "path": ["Kenya"], "population": 1234, "point": [36.8, -1.2]
                                }]
                            },
                            {
                                "text": "flood exposure", "at": 0, "status": "resolved", "total": 1,
                                "candidates": [{
                                    "id": "flood.exposure", "type": "Concept", "name": "flood exposure",
                                    "name_zh": "洪水暴露", "score": 1.0, "reason": "name",
                                    "keys": { "concept": "geokg:flood.exposure" }
                                }]
                            }
                        ],
                        "unmatched": []
                    }),
                    "kg.context" => json!({
                        "query": params.get("text").cloned().unwrap_or_else(|| json!("")),
                        "outputs": ["population.exposed_count"],
                        "guide": {
                            "id": "geokg.disaster:guide.test",
                            "name": "Flood guide",
                            "body": "Read the request as hazard times exposure and check the date."
                        },
                        "methods": [{
                            "id": "geokg.disaster:method.exposure_overlay",
                            "name": "Exposure overlay",
                            "text": "People exposed = population where the hazard reaches the ground."
                        }],
                        "cautions": [{
                            "rule": "geokg.analysis:principle.modelled_data",
                            "severity": "info",
                            "name": "Modelled grids carry model error",
                            "text": "Gridded population is a model estimate, not an observation."
                        }],
                        "cases": [{
                            "id": "case.flood",
                            "name": { "en": "Flood exposure case", "zh": "洪水暴露案例" },
                            "summary": { "en": "Counts exposed people per zone.", "zh": "按分区统计暴露人口。" },
                            "papers": ["10.1234/flood"]
                        }],
                        "related": [{
                            "id": "geokg.analysis:pitfall.web_mercator_area",
                            "name": "Areas in Web Mercator",
                            "text": "Never measure area in EPSG:3857."
                        }],
                        "places": [{
                            "text": "Wuhan", "status": "resolved", "id": "place.1791247",
                            "type": "Place", "name": "Wuhan", "name_zh": "武汉",
                            "path": ["Wuhan Shi", "Hubei", "China"]
                        }],
                        "concepts": [{
                            "id": "geokg:population.exposed_count", "name": "exposed population",
                            "role": "output", "unit": "people"
                        }],
                        "dataset": "2026.12.3",
                        "packs": ["geokg.disaster@0.1.0"]
                    }),
                    "kg.check" => json!({
                        "findings": [
                            {
                                "rule": "geokg.analysis:principle.modelled_data",
                                "kind": "principle", "severity": "info", "steps": [],
                                "name": { "en": "Modelled grids carry model error" },
                                "message": {
                                    "en": "State the model and its limits with the result.",
                                    "zh": "随结果说明模型及其局限。"
                                },
                                "sources": [{
                                    "id": "gis", "title": "Curated GIS knowledge",
                                    "ref": "GeoHarness:server/kg/gis.ts", "tier": "UNVERIFIED"
                                }],
                                "status": "candidate", "pack": "geokg.analysis@0.1.0"
                            },
                            {
                                "rule": "geokg.disaster:rule.depth",
                                "kind": "rule", "severity": "warning", "steps": ["s1"],
                                "name": { "en": "Depth threshold" },
                                "message": {
                                    "en": "Say which depth threshold was used.",
                                    "zh": "说明采用的深度阈值。"
                                },
                                "sources": [], "status": "candidate",
                                "pack": "geokg.disaster@0.1.0"
                            }
                        ],
                        "counts": { "info": 1, "warning": 1, "error": 0 },
                        "dataset": "2026.12.3",
                        "packs": ["geokg.disaster@0.1.0"]
                    }),
                    _ => json!({}),
                };
                Json(json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": { "status": "ok", "outputs": outputs }
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    MockGeoKg {
        url: format!("http://{addr}"),
        calls,
    }
}

fn task() -> Value {
    json!({
        "id": "task_geo",
        "lang": "en",
        "utterance": "How many people were exposed to the 2026 Wuhan flood?",
        "goal": {
            "value": "indicator.population.exposed", "status": "explicit",
            "source": "user", "blocking": false
        },
        "area": {
            "value": {
                "name": "Wuhan", "iso3": "CHN",
                "bbox": [113.6967, 29.9731, 115.0769, 31.3622]
            },
            "status": "explicit", "source": "user", "blocking": false
        },
        "time": {
            "value": { "start": "2026-07-01", "end": "2026-07-31" },
            "status": "explicit", "source": "user", "blocking": false
        },
        "outputs": {
            "value": [
                { "semantic": "population.exposed_count", "form": "table" },
                { "semantic": "cartography.map", "form": "map" }
            ],
            "status": "explicit", "source": "user", "blocking": false
        },
        "acceptance": []
    })
}

fn plan() -> Value {
    json!({
        "id": "plan_geo",
        "taskId": "task_geo",
        "origin": "template",
        "attempt": 1,
        "steps": [
            {
                "id": "s1", "cardId": "gc:data/s1-flood-mask",
                "inputs": {}, "params": {}
            },
            {
                "id": "s2", "cardId": "gc:operator/exposure-overlay",
                "inputs": { "hazard": "step:s1.out" }, "params": {}
            }
        ],
        "assumptions": []
    })
}

#[tokio::test]
async fn the_new_skills_stay_off_until_a_geokg_node_is_named() {
    let _guard = lock_env();
    let _peers = set_env("GH_PEERS", "");
    let _nodes = clear_env("GH_NODES");
    let _url = clear_env("GEOKG_NODE_URL");
    let _secrets = set_env("GH_SECRETS_DIR", "/tmp/gh-geokg-skills-none");
    assert!(!gh_api::geokg_skills::explicitly_configured());
    assert!(gh_api::geokg_skills::resolve("Wuhan").is_none());
    assert!(gh_api::geokg_skills::context("Wuhan", "en", &[], &[], &[], 800).is_none());
    let check = gh_api::geokg_skills::check_plan(&task(), &plan(), "en");
    assert_eq!(check["available"], false);
    assert_eq!(check["advisory"], true);
    assert!(check["findings"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn a_down_geokg_node_fails_open_in_every_skill() {
    let _guard = lock_env();
    let _peers = set_env("GH_PEERS", "geokg=http://127.0.0.1:9");
    // The skills are blocking HTTP calls, as production calls them off the async
    // runtime (chat on the answer worker, review on the blocking pool).
    let (resolve, context, check) = tokio::task::spawn_blocking(|| {
        (
            gh_api::geokg_skills::resolve("Wuhan"),
            gh_api::geokg_skills::context("Wuhan flood exposure", "en", &[], &[], &[], 800),
            gh_api::geokg_skills::check_plan(&task(), &plan(), "en"),
        )
    })
    .await
    .unwrap();
    assert!(resolve.is_none());
    assert!(context.is_none());
    assert_eq!(check["available"], false);
    assert!(check["reason"].as_str().unwrap().contains("did not answer"));
}

#[tokio::test]
async fn resolve_returns_places_and_concepts_with_their_keys() {
    let _guard = lock_env();
    let mock = mock_geokg().await;
    let _peers = set_env("GH_PEERS", &format!("geokg={}", mock.url));

    let resolved =
        tokio::task::spawn_blocking(|| gh_api::geokg_skills::resolve("Where is Zzlandia?"))
            .await
            .unwrap()
            .expect("resolve output");
    assert_eq!(resolved["status"], "resolved");
    let mentions = resolved["mentions"].as_array().expect("mentions");
    let place = mentions
        .iter()
        .flat_map(|mention| mention["candidates"].as_array().unwrap())
        .find(|candidate| candidate["id"] == "place.zz")
        .expect("place candidate");
    assert_eq!(place["type"], "Place");
    assert_eq!(place["keys"]["geonames"], "9999");
    assert_eq!(place["point"][0], 36.8);
    let concept = mentions
        .iter()
        .flat_map(|mention| mention["candidates"].as_array().unwrap())
        .find(|candidate| candidate["id"] == "flood.exposure")
        .expect("concept candidate");
    assert_eq!(concept["type"], "Concept");
    assert_eq!(concept["name_zh"], "洪水暴露");
}

#[tokio::test]
async fn task_context_sends_outputs_and_countries_and_returns_bounded_knowledge() {
    let _guard = lock_env();
    let mock = mock_geokg().await;
    let _peers = set_env("GH_PEERS", &format!("geokg={}", mock.url));

    let context =
        tokio::task::spawn_blocking(|| gh_api::geokg_skills::context_for_task(&task(), "en", 1200))
            .await
            .unwrap()
            .expect("context from the named node");
    assert_eq!(context["dataset"], "2026.12.3");
    assert_eq!(context["guide"]["name"], "Flood guide");
    let calls = mock
        .calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (_, params) = calls
        .iter()
        .find(|(skill, _)| skill == "kg.context")
        .expect("a kg.context call");
    assert_eq!(params["text"], "How many people were exposed to the 2026 Wuhan flood?\ngoal: indicator.population.exposed\narea: Wuhan\ntime: 2026-07-01..2026-07-31\noutputs: population.exposed_count, cartography.map");
    assert_eq!(
        params["outputs"],
        json!(["population.exposed_count", "cartography.map"])
    );
    assert_eq!(params["countries"], json!(["CHN"]));
    // The node omits long guides when this budget is small, so the wrapper
    // always asks for its full default budget and applies 1200 locally when
    // rendering the prompt.
    assert_eq!(params["max_chars"], 4000);
}

#[tokio::test]
async fn a_chat_answer_uses_resolve_and_carries_geokg_guidance() {
    let _guard = lock_env();
    let mock = mock_geokg().await;
    let _peers = set_env("GH_PEERS", &format!("geokg={}", mock.url));
    let f = fixture();

    let shared = f.shared.clone();
    let answer = tokio::task::spawn_blocking(move || {
        gh_api::intent::answer(
            &shared,
            "query",
            "Where is Zzlandia, and how is flood exposure computed?",
            "en",
            &[],
            "",
            None,
            false,
        )
    })
    .await
    .unwrap();
    assert_eq!(answer["intent"], "query");
    assert_eq!(answer["by"], "rules");
    assert!(answer["places"].is_array());
    assert!(answer["followUps"].is_array());
    let hits = answer["hits"].as_array().expect("hits");
    assert!(
        hits.iter()
            .any(|hit| hit["from"] == "geokg" && hit["id"] == "place.zz" && hit["kind"] == "place"),
        "the resolved place is not a hit: {hits:?}"
    );
    assert!(
        hits.iter().any(|hit| hit["from"] == "geokg"
            && hit["id"] == "flood.exposure"
            && hit["type"] == "Concept"),
        "the resolved concept is not a hit: {hits:?}"
    );
    let text = answer["text"].as_str().unwrap_or("");
    assert!(text.contains("GeoKG knowledge (advisory)"), "{text}");
    assert!(text.contains("Exposure overlay"), "{text}");
    assert!(text.contains("Modelled grids carry model error"), "{text}");
}

#[tokio::test]
async fn a_chat_answer_keeps_its_shape_when_the_geokg_node_is_down() {
    let _guard = lock_env();
    let _peers = set_env("GH_PEERS", "geokg=http://127.0.0.1:9");
    let f = fixture();

    let shared = f.shared.clone();
    let answer = tokio::task::spawn_blocking(move || {
        gh_api::intent::answer(
            &shared,
            "query",
            "Where is Zzlandia?",
            "en",
            &[],
            "",
            None,
            false,
        )
    })
    .await
    .unwrap();
    assert_eq!(answer["intent"], "query");
    assert_eq!(answer["by"], "rules");
    assert!(answer["places"].is_array());
    assert!(answer["followUps"].is_array());
    assert!(
        !answer["hits"]
            .as_array()
            .map(|hits| hits.iter().any(|hit| hit["from"] == "geokg"))
            .unwrap_or(false),
        "a down node must not contribute hits: {answer}"
    );
    assert!(!answer["text"]
        .as_str()
        .unwrap_or("")
        .contains("GeoKG knowledge (advisory)"));
}

#[tokio::test]
async fn the_plan_review_attaches_advisory_geokg_findings_outside_the_verdict() {
    let _guard = lock_env();
    let mock = mock_geokg().await;
    let _peers = set_env("GH_PEERS", &format!("geokg={}", mock.url));
    let f = fixture();
    let task = task();
    let plan = plan();

    let baseline = gh_api::review::review(&f.shared, &task, &plan, None);
    let reviewed = gh_api::review::review_with_geokg(&f.shared, &task, &plan, None).await;

    assert_eq!(reviewed["verdict"], baseline["verdict"]);
    assert_eq!(reviewed["counts"], baseline["counts"]);
    assert_eq!(reviewed["keyIssues"], baseline["keyIssues"]);
    let check = reviewed["geokgCheck"]
        .as_object()
        .expect("the check is attached");
    assert_eq!(check["source"], "geokg");
    assert_eq!(check["advisory"], true);
    assert_eq!(check["available"], true);
    assert_eq!(check["dataset"], "2026.12.3");
    let findings = check["findings"].as_array().expect("findings");
    let warning = findings
        .iter()
        .find(|finding| finding["severity"] == "warning")
        .expect("the node's warning is kept as a warning, not dropped or promoted");
    assert_eq!(warning["text"], "Say which depth threshold was used.");
    // The warning lives in geokgCheck only; it is not a failed acceptance criterion.
    assert!(
        !baseline["keyIssues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["text"] == "Say which depth threshold was used."),
        "the GeoKG warning must not be merged into keyIssues"
    );

    let calls = mock
        .calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (_, params) = calls
        .iter()
        .find(|(skill, _)| skill == "kg.check")
        .expect("a kg.check call");
    assert_eq!(params["text"], "How many people were exposed to the 2026 Wuhan flood?\ngoal: indicator.population.exposed\narea: Wuhan\ntime: 2026-07-01..2026-07-31\noutputs: population.exposed_count, cartography.map");
    assert_eq!(params["steps"][0]["id"], "s1");
    assert_eq!(params["steps"][0]["card"], "gc:data/s1-flood-mask");
    assert_eq!(params["steps"][1]["card"], "gc:operator/exposure-overlay");
    assert_eq!(
        params["outputs"],
        json!(["population.exposed_count", "cartography.map"])
    );
    assert_eq!(params["countries"], json!(["CHN"]));
}

#[tokio::test]
async fn the_review_shape_is_unchanged_without_an_explicit_geokg_node() {
    let _guard = lock_env();
    let _peers = set_env("GH_PEERS", "");
    let _nodes = clear_env("GH_NODES");
    let _url = clear_env("GEOKG_NODE_URL");
    let f = fixture();
    let reviewed = gh_api::review::review_with_geokg(&f.shared, &task(), &plan(), None).await;
    assert!(
        reviewed.get("geokgCheck").is_none(),
        "no node, no new field: {reviewed}"
    );
}

#[tokio::test]
async fn the_plan_endpoints_attach_the_geokg_check_to_the_readiness_response() {
    let _guard = lock_env();
    let mock = mock_geokg().await;
    let _peers = set_env("GH_PEERS", &format!("geokg={}", mock.url));
    let f = fixture();
    let app = gh_api::app(f.shared.clone());
    let cookie = sign_in(&app, "ann").await;

    // A complex question still goes through the contract planner: no model is
    // configured and none is needed for the check to be attached.
    let (status, _, parsed) = send(
        &app,
        with_cookie(
            "POST",
            "/api/tasks/parse",
            &cookie,
            Some(json!({
                "utterance": "2026 年 7 月武汉洪水中，各区县有多少人口暴露？",
                "lang": "zh"
            })),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{parsed}");
    let task = parsed["task"].clone();
    assert!(
        task.is_object(),
        "the complex question must still parse to a task: {parsed}"
    );

    let (status, _, planned) = send(
        &app,
        with_cookie("POST", "/api/plan", &cookie, Some(json!({ "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    assert!(
        planned["plan"].is_object(),
        "the contract planner still produces the plan: {planned}"
    );
    let review = &planned["readiness"];
    let check = review["geokgCheck"]
        .as_object()
        .expect("the readiness response carries the GeoKG check");
    assert_eq!(check["source"], "geokg");
    assert_eq!(check["available"], true);
    assert_eq!(check["advisory"], true);
    assert_eq!(check["dataset"], "2026.12.3");
    assert!(
        check["findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|finding| finding["severity"] == "warning"),
        "{review}"
    );
    // The warning is advisory: the acceptance verdict is the rules reviewer's.
    let baseline = gh_api::review::review(&f.shared, &task, &planned["plan"], None);
    assert_eq!(review["verdict"], baseline["verdict"]);
    assert_eq!(review["counts"], baseline["counts"]);

    // The refresh endpoint used by the canvas attaches the same advisory field.
    let (status, _, refreshed) = send(
        &app,
        with_cookie(
            "POST",
            "/api/plan/review",
            &cookie,
            Some(json!({ "task": task, "plan": planned["plan"] })),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{refreshed}");
    assert_eq!(refreshed["readiness"]["geokgCheck"]["available"], true);
    assert_eq!(refreshed["readiness"]["geokgCheck"]["advisory"], true);
}

struct MockModel {
    url: String,
    prompts: Arc<Mutex<Vec<Value>>>,
}

async fn mock_model() -> MockModel {
    use axum::routing::post;
    use axum::Json;

    let prompts: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = prompts.clone();
    let app = axum::Router::new().route(
        "/chat/completions",
        post(move |Json(body): Json<Value>| {
            let recorder = recorder.clone();
            async move {
                recorder
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(body);
                Json(json!({
                    "choices": [{ "message": { "content": "{\"steps\":[],\"why\":\"not a plan\"}" } }]
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    MockModel {
        url: format!("http://{addr}"),
        prompts,
    }
}

#[tokio::test]
async fn the_llm_planner_prompt_carries_geokg_context() {
    let _guard = lock_env();
    let geokg = mock_geokg().await;
    let model = mock_model().await;
    let secrets = tempfile::tempdir().unwrap();
    let _peers = set_env("GH_PEERS", &format!("geokg={}", geokg.url));
    let _secrets = set_env("GH_SECRETS_DIR", secrets.path().to_str().unwrap());
    let _key = set_env("MUSE_API_KEY", "sk-mock-1234567890");
    let _base = set_env("MUSE_BASE_URL", &model.url);
    let f = fixture();
    {
        let mut state = f.shared.lock();
        state.settings["llm"]["enabled"] = json!(true);
        state.settings["llm"]["provider"] = json!("muse");
    }

    let shared = f.shared.clone();
    let outcome =
        tokio::task::spawn_blocking(move || gh_api::plan_llm::plan(&shared, &task(), "task_geo"))
            .await
            .unwrap();
    assert!(outcome.is_err(), "the mock model proposed no usable plan");

    let prompts = model
        .prompts
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let request = prompts.first().expect("the model was asked");
    let system = request["messages"][0]["content"].as_str().unwrap_or("");
    assert!(
        system.contains("GeoKG field guidance for this task"),
        "{system}"
    );
    assert!(system.contains("Exposure overlay"), "{system}");
    assert!(
        system.contains("Modelled grids carry model error"),
        "{system}"
    );
    assert!(
        system.contains("Cards:"),
        "the platform card catalogue is still in the prompt: {system}"
    );

    let calls = geokg
        .calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (_, params) = calls
        .iter()
        .find(|(skill, _)| skill == "kg.context")
        .expect("the planner asked kg.context");
    assert_eq!(
        params["outputs"],
        json!(["population.exposed_count", "cartography.map"])
    );
    assert_eq!(params["countries"], json!(["CHN"]));
}
