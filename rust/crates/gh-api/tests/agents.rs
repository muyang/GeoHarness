//! Integration tests for the external-agent bridge and the agent task runner.
//!
//! Each test starts one or two tiny HTTP "agent nodes" on loopback. That keeps
//! the real reqwest path, API-key header, node selection, capability routing,
//! failover, cancellation and the background task worker in the test.

#![allow(clippy::await_holding_lock)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Body;
use axum::extract::Json;
use axum::http::{header, HeaderMap, Request, StatusCode};
use axum::routing::{get, post};
use gh_api::{app, store::SharedState};
use gh_store::State;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    previous: Vec<(&'static str, Option<String>)>,
    _lock: MutexGuard<'static, ()>,
}

impl EnvGuard {
    fn new() -> Self {
        Self {
            previous: Vec::new(),
            _lock: lock_env(),
        }
    }

    fn clear(mut self, name: &'static str) -> Self {
        self.previous.push((name, std::env::var(name).ok()));
        std::env::remove_var(name);
        self
    }

    fn set(mut self, name: &'static str, value: &str) -> Self {
        self.previous.push((name, std::env::var(name).ok()));
        std::env::set_var(name, value);
        self
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (name, value) in self.previous.drain(..) {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
}

fn lock_env() -> MutexGuard<'static, ()> {
    ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Fixture {
    _dir: tempfile::TempDir,
    app: axum::Router,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let store = Arc::new(SharedState::new(State::fresh(), path));
    Fixture {
        _dir: dir,
        app: app(store),
    }
}

async fn send(app: &axum::Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, body)
}

fn post_json(uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn method_json(method: &str, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn with_cookie(mut request: Request<Body>, cookie: &str) -> Request<Body> {
    request.headers_mut().insert(
        header::COOKIE,
        header::HeaderValue::from_str(cookie).unwrap(),
    );
    request
}

async fn sign_in(app: &axum::Router, name: &str) -> String {
    let request = post_json(
        "/api/auth/register",
        json!({ "name": name, "password": "correct horse" }),
    );
    let response = app.clone().oneshot(request).await.unwrap();
    let cookie = response
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .expect("session cookie")
        .to_string();
    cookie
}

#[derive(Clone, Debug)]
struct Recorded {
    header: HeaderMap,
    body: Value,
}

#[derive(Clone)]
struct MockAgent {
    label: String,
    delay_ms: u64,
    failing: Arc<AtomicBool>,
    calls: Arc<Mutex<Vec<Recorded>>>,
}

impl MockAgent {
    fn new(label: &str) -> Self {
        Self {
            label: label.into(),
            delay_ms: 0,
            failing: Arc::new(AtomicBool::new(false)),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn with_delay(mut self, delay_ms: u64) -> Self {
        self.delay_ms = delay_ms;
        self
    }

    fn calls(&self) -> Vec<Recorded> {
        self.calls.lock().unwrap().clone()
    }

    fn set_failing(&self, failing: bool) {
        self.failing.store(failing, Ordering::SeqCst);
    }
}

async fn spawn_agent(agent: MockAgent) -> String {
    let router = axum::Router::new()
        .route(
            "/api/integrations/agent/chat",
            post({
                let agent = agent.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let agent = agent.clone();
                    async move {
                        agent.calls.lock().unwrap().push(Recorded {
                            header: headers,
                            body: body.clone(),
                        });
                        if agent.delay_ms > 0 {
                            tokio::time::sleep(Duration::from_millis(agent.delay_ms)).await;
                        }
                        let message = body
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if agent.failing.load(Ordering::SeqCst) {
                            return (
                                StatusCode::BAD_GATEWAY,
                                Json(json!({
                                    "ok": false,
                                    "error": { "code": "UPSTREAM_UNAVAILABLE", "message": "mock node failed" }
                                })),
                            );
                        }
                        let answer = format!("{}: {message}", agent.label);
                        (
                            StatusCode::OK,
                            Json(json!({
                                "ok": true,
                                "request_id": body.get("request_id"),
                                "session_id": body.get("session_id"),
                                "intent": "evaluate",
                                "route": "sdg",
                                "answer": answer,
                                "answer_format": "markdown",
                                "cards": [],
                                "actions": [],
                                "references": [],
                                "trace": [],
                                "elapsed_ms": 1,
                                "error": null,
                                "echo": {
                                    "message": message,
                                    "context": body.get("context"),
                                    "history": body.get("history"),
                                    "options": body.get("options"),
                                }
                            })),
                        )
                    }
                }
            }),
        )
        .route(
            "/healthz",
            get({
                let agent = agent.clone();
                move || {
                    let agent = agent.clone();
                    async move {
                        Json(json!({
                            "ok": true,
                            "service": "mock-agent",
                            "label": agent.label,
                        }))
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

#[derive(Clone, Debug)]
struct RecordedSdgCall {
    path: String,
    header: HeaderMap,
    body: Value,
}

#[derive(Clone)]
struct MockSdg239 {
    label: String,
    calls: Arc<Mutex<Vec<RecordedSdgCall>>>,
}

impl MockSdg239 {
    fn new(label: &str) -> Self {
        Self {
            label: label.into(),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn calls_for(&self, path: &str) -> Vec<RecordedSdgCall> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.path == path)
            .cloned()
            .collect()
    }
}

/// A tiny stand-in for the authenticated 239 Agent endpoints used by the native
/// `sdg_239` adapter: status, Supervisor and query.
async fn spawn_sdg_239(agent: MockSdg239) -> String {
    let status = agent.clone();
    let orchestrate = agent.clone();
    let query = agent.clone();
    let router = axum::Router::new()
        .route(
            "/api/agent/status",
            get(move |headers: HeaderMap| {
                let agent = status.clone();
                async move {
                    agent.calls.lock().unwrap().push(RecordedSdgCall {
                        path: "/api/agent/status".into(),
                        header: headers,
                        body: Value::Null,
                    });
                    Json(json!({ "enabled": true, "model": "mock-sdg-239" }))
                }
            }),
        )
        .route(
            "/api/agent/orchestrate",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let agent = orchestrate.clone();
                async move {
                    agent.calls.lock().unwrap().push(RecordedSdgCall {
                        path: "/api/agent/orchestrate".into(),
                        header: headers,
                        body,
                    });
                    Json(json!({
                        "ok": true,
                        "intent": "evaluate",
                        "route": "evaluate",
                        "country": "墨西哥",
                        "goal": "3",
                        "from": 2024,
                        "to": 2024,
                        "codes": [],
                        "reply": ""
                    }))
                }
            }),
        )
        .route(
            "/api/agent/query",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let agent = query.clone();
                async move {
                    let question = body
                        .get("question")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    agent.calls.lock().unwrap().push(RecordedSdgCall {
                        path: "/api/agent/query".into(),
                        header: headers,
                        body,
                    });
                    Json(json!({
                        "ok": true,
                        "tool": "database.summary",
                        "slots": { "country": "墨西哥", "goal": "3", "year": 2024 },
                        "rows": [{ "goal": "3", "score": 73.7 }],
                        "summary": format!("{}: {question}", agent.label),
                        "sources": ["mock 239"]
                    }))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

fn node(id: &str, base: &str, capabilities: &[&str]) -> Value {
    json!({
        "id": id,
        "name": id,
        "url": base,
        "kind": "sdg_gateway",
        "capabilities": capabilities,
        "apiKey": "test-node-key",
        "timeoutMs": 5000,
        "maxConcurrency": 2,
    })
}

async fn poll_task(app: &axum::Router, cookie: &str, id: &str) -> Value {
    for _ in 0..400 {
        let (status, body) = send(
            app,
            with_cookie(
                Request::builder()
                    .uri(format!("/api/agent/tasks/{id}"))
                    .body(Body::empty())
                    .unwrap(),
                cookie,
            ),
        )
        .await;
        if status == StatusCode::OK {
            let state = body["task"]["status"].as_str().unwrap_or("");
            if !matches!(state, "queued" | "running") {
                return body["task"].clone();
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("agent task {id} did not finish");
}

#[tokio::test]
async fn agent_chat_authenticates_proxies_and_restores_the_session_id() {
    let agent = MockAgent::new("SDG");
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("sdg-a", &base, &["sdg.evaluate"])]).to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/chat",
                json!({
                    "message": "墨西哥2024年SDG3得分",
                    "session_id": "browser-session",
                    "context": { "country": "MEX", "goal": "3" },
                    "options": { "include_trace": false },
                    "mode": "query"
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
    assert_eq!(body["answer"], "SDG: 墨西哥2024年SDG3得分");
    assert_eq!(body["session_id"], "browser-session");
    assert_eq!(body["agent"], "sdg-a");
    let calls = agent.calls();
    assert_eq!(calls.len(), 1);
    let recorded = &calls[0];
    assert_eq!(
        recorded
            .header
            .get("x-sdg-integration-key")
            .and_then(|value| value.to_str().ok()),
        Some("test-node-key")
    );
    let session = recorded.body["session_id"].as_str().unwrap();
    assert!(session.starts_with("gh:user:"), "{session}");
    assert!(session.ends_with(":browser-session"), "{session}");
    assert_eq!(recorded.body["options"]["mode"], "query");
}

#[tokio::test]
async fn agent_query_forces_query_mode_and_rejects_anonymous_callers() {
    let agent = MockAgent::new("Q");
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("sdg-q", &base, &["sdg.query"])]).to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/query",
                json!({ "question": "墨西哥2024年SDG3得分", "context": { "country": "MEX" } }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"], "Q: 墨西哥2024年SDG3得分");
    let recorded = &agent.calls()[0];
    assert_eq!(recorded.body["options"]["mode"], "query");

    let (status, body) = send(
        &f.app,
        post_json("/api/agent/query", json!({ "question": "hello" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["ok"], false);
    assert_eq!(body["error"]["code"], "UNAUTHORIZED");
}

#[tokio::test]
async fn the_integration_key_authenticates_a_service_caller() {
    let agent = MockAgent::new("SVC");
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("sdg-svc", &base, &["sdg.evaluate"])]).to_string(),
        )
        .set("GH_AGENT_INTEGRATION_KEY", "service-key-123456");
    let f = fixture();
    let mut request = post_json(
        "/api/agent/chat",
        json!({
            "message": "SDG evaluation",
            "session_id": "service-session",
            "user": { "id": "138-user-7", "display_name": "Main Earth" }
        }),
    );
    request.headers_mut().insert(
        "x-gh-integration-key",
        header::HeaderValue::from_static("service-key-123456"),
    );
    let (status, body) = send(&f.app, request).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"], "SVC: SDG evaluation");
    let session = agent.calls()[0].body["session_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(session.starts_with("gh:svc:138-user-7:"), "{session}");
}

#[tokio::test]
async fn a_task_runs_steps_on_specialist_nodes_and_feeds_answers_forward() {
    let eval = MockAgent::new("EVAL");
    let know = MockAgent::new("KNOW");
    let eval_base = spawn_agent(eval.clone()).await;
    let know_base = spawn_agent(know.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([
                node("eval-node", &eval_base, &["sdg.evaluate"]),
                node("know-node", &know_base, &["sdg.knowledge"]),
            ])
            .to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let request = post_json(
        "/api/agent/tasks",
        json!({
            "goal": "Evaluate SDG 3 and explain it",
            "request_id": "task-request-1",
            "steps": [
                {
                    "id": "eval",
                    "capability": "sdg.evaluate",
                    "request": { "message": "Evaluate SDG 3" }
                },
                {
                    "id": "explain",
                    "capability": "sdg.knowledge",
                    "depends_on": ["eval"],
                    "request": { "message": "Explain this: {{steps.eval.answer}}" }
                },
                {
                    "id": "final",
                    "capability": "sdg.knowledge",
                    "dependsOn": ["explain"],
                    "final": true,
                    "request": { "message": "Final: {{steps.explain.answer}}" }
                }
            ]
        }),
    );
    let (status, body) = send(&f.app, with_cookie(request, &cookie)).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let id = body["task"]["id"].as_str().unwrap().to_string();
    let task = poll_task(&f.app, &cookie, &id).await;
    assert_eq!(task["status"], "succeeded", "{task}");
    assert_eq!(
        task["result"]["answer"],
        "KNOW: Final: KNOW: Explain this: EVAL: Evaluate SDG 3"
    );
    assert_eq!(task["steps"][0]["node"], "eval-node");
    assert_eq!(task["steps"][1]["node"], "know-node");
    assert_eq!(task["steps"][2]["result"]["agent"], "know-node");
    let eval_calls = eval.calls();
    let know_calls = know.calls();
    assert_eq!(eval_calls.len(), 1);
    assert_eq!(know_calls.len(), 2);
    assert_eq!(eval_calls[0].body["message"], "Evaluate SDG 3");
    assert_eq!(
        know_calls[0].body["message"],
        "Explain this: EVAL: Evaluate SDG 3"
    );
    assert_eq!(
        know_calls[1].body["message"],
        "Final: KNOW: Explain this: EVAL: Evaluate SDG 3"
    );

    // Replaying the same request id is idempotent.
    let (status, replay) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/tasks",
                json!({
                    "goal": "Evaluate SDG 3 and explain it",
                    "request_id": "task-request-1",
                    "steps": [
                        { "id": "eval", "capability": "sdg.evaluate", "request": { "message": "Evaluate SDG 3" } }
                    ]
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["idempotent"], true);
    assert_eq!(replay["task"]["id"], id);
    assert_eq!(
        eval.calls().len(),
        1,
        "the replay must not start a second run"
    );
}

#[tokio::test]
async fn a_running_task_can_be_cancelled() {
    let agent = MockAgent::new("SLOW").with_delay(500);
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("slow-node", &base, &["sdg.evaluate"])]).to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/tasks",
                json!({
                    "message": "Slow SDG evaluation",
                    "capability": "sdg.evaluate",
                    "request_id": "cancel-request-1"
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let id = body["task"]["id"].as_str().unwrap().to_string();
    // Wait until the worker has actually started the HTTP call.
    for _ in 0..100 {
        let (_, detail) = send(
            &f.app,
            with_cookie(
                Request::builder()
                    .uri(format!("/api/agent/tasks/{id}"))
                    .body(Body::empty())
                    .unwrap(),
                &cookie,
            ),
        )
        .await;
        if detail["task"]["status"] == "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .method("POST")
                .uri(format!("/api/agent/tasks/{id}/cancel"))
                .body(Body::empty())
                .unwrap(),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let task = poll_task(&f.app, &cookie, &id).await;
    assert_eq!(task["status"], "cancelled", "{task}");
    assert_eq!(task["steps"][0]["status"], "cancelled");
    assert_eq!(task["error"]["code"], "CANCELLED");
}

#[tokio::test]
async fn agent_nodes_are_listed_and_checked() {
    let agent = MockAgent::new("HEALTH");
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("health-node", &base, &["sdg.evaluate"])]).to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/agents")
                .body(Body::empty())
                .unwrap(),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agents"][0]["id"], "health-node");
    assert_eq!(body["agents"][0]["keyConfigured"], true);
    assert!(body["agents"][0]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|capability| capability == "sdg.evaluate"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .method("POST")
                .uri("/api/agents/health-node/check")
                .body(Body::empty())
                .unwrap(),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["health"]["ok"], true);
}

#[tokio::test]
async fn a_failed_task_can_be_resumed_after_the_node_recovers() {
    let agent = MockAgent::new("RECOVER");
    agent.set_failing(true);
    let base = spawn_agent(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([node("recover-node", &base, &["sdg.evaluate"])]).to_string(),
        )
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/tasks",
                json!({
                    "message": "Recover this task",
                    "capability": "sdg.evaluate",
                    "request_id": "resume-request-1"
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let id = body["task"]["id"].as_str().unwrap().to_string();
    let failed = poll_task(&f.app, &cookie, &id).await;
    assert_eq!(failed["status"], "failed", "{failed}");
    assert_eq!(failed["steps"][0]["status"], "failed");
    assert_eq!(failed["error"]["code"], "STEP_FAILED");

    agent.set_failing(false);
    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .method("POST")
                .uri(format!("/api/agent/tasks/{id}/resume"))
                .body(Body::empty())
                .unwrap(),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let task = poll_task(&f.app, &cookie, &id).await;
    assert_eq!(task["status"], "succeeded", "{task}");
    assert_eq!(task["result"]["answer"], "RECOVER: Recover this task");
    assert!(task["steps"][0]["attempts"].as_u64().unwrap() >= 2);
}

#[derive(Clone)]
struct MockSatellite {
    calls: Arc<Mutex<Vec<Recorded>>>,
}

impl MockSatellite {
    fn new() -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn calls(&self) -> Vec<Recorded> {
        self.calls.lock().unwrap().clone()
    }
}

async fn spawn_satellite(satellite: MockSatellite) -> String {
    let router = axum::Router::new()
        .route(
            "/api/v1/agent/external/chat",
            post({
                let satellite = satellite.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let satellite = satellite.clone();
                    async move {
                        satellite.calls.lock().unwrap().push(Recorded {
                            header: headers,
                            body: body.clone(),
                        });
                        let content = body
                            .get("content")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let conversation = body
                            .get("conversationId")
                            .and_then(Value::as_str)
                            .unwrap_or("sat-conv-1")
                            .to_string();
                        (
                            StatusCode::OK,
                            Json(json!({
                                "conversationId": conversation,
                                "requestId": body.get("requestId").cloned().unwrap_or(json!("sat-req-1")),
                                "runtime": "deerflow",
                                "status": "success",
                                "answer": format!("SAT: {content}"),
                                "interrupted": false,
                                "humanInput": null,
                                "recommendation": {
                                    "type": "FeatureCollection",
                                    "features": [{ "id": "scene-1" }]
                                },
                                "passes": [{ "id": "pass-1" }],
                                "toolCalls": [{ "name": "search_images" }],
                                "user": { "userId": "u1" }
                            })),
                        )
                    }
                }
            }),
        )
        .route(
            "/api/v1/agent/external/openapi.json",
            get(|| async { Json(json!({ "openapi": "3.1.0" })) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn the_satellite_240_adapter_maps_credentials_context_and_conversations() {
    let satellite = MockSatellite::new();
    let base = spawn_satellite(satellite.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([{
                "id": "sat-240",
                "name": "Satellite 240",
                "kind": "satellite_external",
                "url": base,
                "apiKeyEnv": "GH_SAT_TEST_APP_KEY",
                "bearerTokenEnv": "GH_SAT_TEST_SSO_TOKEN",
                "upstreamAgent": "satellite",
                "capabilities": ["satellite.chat"],
                "timeoutMs": 5000
            }])
            .to_string(),
        )
        .set("GH_SAT_TEST_APP_KEY", "sat-app-key-123")
        .set("GH_SAT_TEST_SSO_TOKEN", "sat-sso-token-456")
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let aoi = json!({
        "type": "Polygon",
        "coordinates": [[[116.2, 39.8], [116.6, 39.8], [116.6, 40.1], [116.2, 40.1], [116.2, 39.8]]]
    });
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/chat",
                json!({
                    "message": "查找北京近7天云量低于20%的哨兵二号影像",
                    "session_id": "sat-session-1",
                    "context": {
                        "agentId": "satellite",
                        "aoi": aoi.clone(),
                        "bbox": [116.2, 39.8, 116.6, 40.1],
                        "locale": "zh",
                        "timezone": "Asia/Shanghai"
                    }
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
    assert_eq!(
        body["answer"],
        "SAT: 查找北京近7天云量低于20%的哨兵二号影像"
    );
    assert_eq!(body["session_id"], "sat-session-1");
    assert_eq!(body["conversationId"], "sat-conv-1");
    assert_eq!(body["cards"][0]["type"], "satellite_recommendation");
    assert_eq!(body["cards"][1]["type"], "satellite_passes");
    assert_eq!(body["trace"][0]["name"], "search_images");

    let calls = satellite.calls();
    assert_eq!(calls.len(), 1);
    let first = &calls[0];
    assert_eq!(
        first
            .header
            .get("x-external-app-key")
            .and_then(|value| value.to_str().ok()),
        Some("sat-app-key-123")
    );
    assert_eq!(
        first
            .header
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()),
        Some("Bearer sat-sso-token-456")
    );
    assert_eq!(
        first.body["agentId"], "satellite",
        "new conversations carry the configured upstream agent"
    );
    assert_eq!(first.body["locale"], "zh-CN");
    assert_eq!(first.body["bbox"], json!([116.2, 39.8, 116.6, 40.1]));
    assert_eq!(first.body["aoi"], aoi);
    assert_eq!(first.body["context"]["timezone"], "Asia/Shanghai");
    assert!(first.body.get("session_id").is_none());
    assert!(first.body.get("message").is_none());
    assert!(first.body.get("options").is_none());
    assert!(first.body["requestId"]
        .as_str()
        .unwrap()
        .starts_with("req_"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/chat",
                json!({
                    "message": "只看过境时间在上午的",
                    "session_id": "sat-session-1"
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let calls = satellite.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].body["conversationId"], "sat-conv-1");
    assert!(calls[1].body.get("agentId").is_none());

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/agents")
                .body(Body::empty())
                .unwrap(),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agents"][0]["bearerConfigured"], true);
    assert_eq!(body["agents"][0]["upstreamAgent"], "satellite");
    assert!(body["agents"][0]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "satellite.chat"));
}

#[tokio::test]
async fn a_satellite_step_can_feed_a_later_sdg_step_in_a_complex_task() {
    let satellite = MockSatellite::new();
    let sat_base = spawn_satellite(satellite.clone()).await;
    let eval = MockAgent::new("EVAL");
    let eval_base = spawn_agent(eval.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([
                {
                    "id": "sat-240",
                    "kind": "satellite_external",
                    "url": sat_base,
                    "apiKeyEnv": "GH_SAT_TEST_APP_KEY",
                    "bearerTokenEnv": "GH_SAT_TEST_SSO_TOKEN",
                    "upstreamAgent": "satellite",
                    "capabilities": ["satellite.chat"],
                    "timeoutMs": 5000
                },
                node("eval-node", &eval_base, &["sdg.evaluate"])
            ])
            .to_string(),
        )
        .set("GH_SAT_TEST_APP_KEY", "sat-app-key-123")
        .set("GH_SAT_TEST_SSO_TOKEN", "sat-sso-token-456")
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/tasks",
                json!({
                    "goal": "Find satellite imagery and evaluate flood exposure",
                    "request_id": "satellite-sdg-task-1",
                    "session_id": "task-session-1",
                    "steps": [
                        {
                            "id": "find",
                            "capability": "satellite.chat",
                            "request": {
                                "message": "Find recent low-cloud Sentinel-2 imagery over the AOI",
                                "context": { "bbox": [116.2, 39.8, 116.6, 40.1] }
                            }
                        },
                        {
                            "id": "evaluate",
                            "capability": "sdg.evaluate",
                            "depends_on": ["find"],
                            "request": { "message": "Evaluate using: {{steps.find.answer}}" }
                        }
                    ]
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let id = body["task"]["id"].as_str().unwrap().to_string();
    let task = poll_task(&f.app, &cookie, &id).await;
    assert_eq!(task["status"], "succeeded", "{task}");
    assert_eq!(task["steps"][0]["node"], "sat-240");
    assert_eq!(task["steps"][1]["node"], "eval-node");
    assert_eq!(
        task["steps"][1]["result"]["answer"],
        "EVAL: Evaluate using: SAT: Find recent low-cloud Sentinel-2 imagery over the AOI"
    );
    assert_eq!(
        task["result"]["cards"][0]["type"],
        "satellite_recommendation"
    );
    assert_eq!(task["result"]["trace"][0]["name"], "search_images");
    assert!(task["result"]["agents"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "sat-240"));
}

#[tokio::test]
async fn settings_can_configure_sdg_and_persists_credentials_outside_state() {
    let agent = MockSdg239::new("SDGSET");
    let base = spawn_sdg_239(agent.clone()).await;
    let secrets = tempfile::tempdir().unwrap();
    let _env = EnvGuard::new()
        .clear("GH_AGENT_NODES")
        .clear("GH_SDG_GATEWAY_URL")
        .clear("GH_AGENT_INTEGRATION_KEY")
        .set("GH_SECRETS_DIR", secrets.path().to_str().unwrap());
    let f = fixture();
    let admin = sign_in(&f.app, "admin").await;
    let member = sign_in(&f.app, "member").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/agent/config/sdg")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], false);

    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/sdg",
                json!({ "url": base, "apiKey": "admin-sdg-secret-key" }),
            ),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/sdg",
                json!({ "url": base, "apiKey": "admin-sdg-secret-key" }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]
        .as_str()
        .unwrap_or("")
        .contains("SSO bearer token"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/sdg",
                json!({
                    "url": base,
                    "apiKey": "admin-sdg-secret-key",
                    "bearerToken": "admin-sdg-sso-token",
                    "bearerTokenExpiresAt": 1893456000_i64,
                    "bearerUser": "SDG Tester (17)"
                }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["source"], "settings");
    assert_eq!(body["url"], base);
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);
    assert_eq!(body["bearerTokenExpiresAt"], 1893456000_i64);
    assert_eq!(body["bearerUser"], "SDG Tester (17)");
    assert_eq!(body["health"]["ok"], true);
    assert!(!body.to_string().contains("admin-sdg-secret-key"));
    assert!(!body.to_string().contains("admin-sdg-sso-token"));

    let slots_path = f._dir.path().join("agent-slots.json");
    let slots_raw = std::fs::read_to_string(&slots_path).unwrap();
    assert!(
        slots_raw.contains("\"sdg\""),
        "slot config persisted beside the store"
    );
    assert!(slots_raw.contains("\"url\""), "{slots_raw}");
    assert!(!slots_raw.contains("admin-sdg-secret-key"));
    let state_raw = std::fs::read_to_string(f._dir.path().join("store.json")).unwrap();
    assert!(!state_raw.contains("admin-sdg-secret-key"));
    assert!(!state_raw.contains("\"agentSlots\""));
    let secret_path = secrets.path().join("agent-node-credentials.json");
    let secret_raw = std::fs::read_to_string(&secret_path).unwrap();
    assert!(secret_raw.contains("admin-sdg-secret-key"));
    assert!(secret_raw.contains("admin-sdg-sso-token"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&secret_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let slots_mode = std::fs::metadata(&slots_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(slots_mode, 0o600);
    }

    let reloaded = SharedState::load(f._dir.path().join("store.json")).unwrap();
    let reloaded_app = app(reloaded);
    let (status, body) = send(
        &reloaded_app,
        with_cookie(
            Request::builder()
                .uri("/api/agent/config/sdg")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);
    assert_eq!(body["bearerTokenExpiresAt"], 1893456000_i64);
    assert_eq!(body["source"], "settings");

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json("/api/agent/chat", json!({ "message": "settings smoke" })),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"], "SDGSET: settings smoke");
    for path in ["/api/agent/orchestrate", "/api/agent/query"] {
        let calls = agent.calls_for(path);
        assert_eq!(calls.len(), 1, "{path}");
        assert_eq!(
            calls[0]
                .header
                .get("x-api-key")
                .and_then(|value| value.to_str().ok()),
            Some("admin-sdg-secret-key")
        );
        assert_eq!(
            calls[0]
                .header
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer admin-sdg-sso-token")
        );
        assert_eq!(calls[0].body["question"], "settings smoke");
    }

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .method("DELETE")
                .uri("/api/agent/config/sdg")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], false);
    assert_eq!(body["source"], Value::Null);
}

#[tokio::test]
async fn settings_can_configure_the_satellite_agent_with_its_two_credentials() {
    let satellite = MockSatellite::new();
    let base = spawn_satellite(satellite.clone()).await;
    let secrets = tempfile::tempdir().unwrap();
    let _env = EnvGuard::new()
        .clear("GH_AGENT_NODES")
        .clear("GH_SDG_GATEWAY_URL")
        .clear("GH_AGENT_INTEGRATION_KEY")
        .set("GH_SECRETS_DIR", secrets.path().to_str().unwrap());
    let f = fixture();
    let admin = sign_in(&f.app, "admin").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/satellite",
                json!({
                    "url": base,
                    "apiKey": "sat-settings-app-key",
                    "bearerToken": "sat-settings-bearer-token",
                    "agentId": "satellite"
                }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["source"], "settings");
    assert_eq!(body["agentId"], "satellite");
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);
    assert_eq!(body["health"]["ok"], true);
    assert!(!body.to_string().contains("sat-settings-app-key"));
    assert!(!body.to_string().contains("sat-settings-bearer-token"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/agents")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agents"][0]["id"], "sat-240");
    assert_eq!(body["agents"][0]["kind"], "satellite_external");
    assert_eq!(body["agents"][0]["bearerConfigured"], true);
    assert!(!body.to_string().contains("sat-settings-app-key"));
    assert!(!body.to_string().contains("sat-settings-bearer-token"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/chat",
                json!({ "message": "find low-cloud images", "session_id": "settings-sat-1" }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"], "SAT: find low-cloud images");
    let calls = satellite.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0]
            .header
            .get("x-external-app-key")
            .and_then(|value| value.to_str().ok()),
        Some("sat-settings-app-key")
    );
    assert_eq!(
        calls[0]
            .header
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()),
        Some("Bearer sat-settings-bearer-token")
    );
    assert_eq!(calls[0].body["agentId"], "satellite");
}

#[tokio::test]
async fn settings_override_an_environment_agent_without_losing_its_credentials() {
    let agent = MockSdg239::new("ENVSRC");
    let base = spawn_sdg_239(agent.clone()).await;
    let secrets = tempfile::tempdir().unwrap();
    let env_nodes = json!([{
        "id": "sdg-239",
        "name": "Environment SDG",
        "kind": "sdg_239",
        "url": base,
        "apiKey": "from-environment-key",
        "bearerTokenEnv": "GH_TEST_SDG_BEARER",
        "capabilities": ["sdg.evaluate"],
        "timeoutMs": 5000
    }])
    .to_string();
    let _env = EnvGuard::new()
        .set("GH_AGENT_NODES", &env_nodes)
        .clear("GH_SDG_GATEWAY_URL")
        .clear("GH_AGENT_INTEGRATION_KEY")
        .set("GH_TEST_SDG_BEARER", "from-environment-bearer")
        .set("GH_SECRETS_DIR", secrets.path().to_str().unwrap());
    let f = fixture();
    let admin = sign_in(&f.app, "admin").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/agent/config/sdg")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["source"], "environment");
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);

    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json("PUT", "/api/agent/config/sdg", json!({ "url": base })),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["source"], "settings");
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/agent/chat",
                json!({ "message": "env credential check" }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"], "ENVSRC: env credential check");
    for path in ["/api/agent/orchestrate", "/api/agent/query"] {
        let calls = agent.calls_for(path);
        assert_eq!(calls.len(), 1, "{path}");
        assert_eq!(
            calls[0]
                .header
                .get("x-api-key")
                .and_then(|value| value.to_str().ok()),
            Some("from-environment-key")
        );
        assert_eq!(
            calls[0]
                .header
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer from-environment-bearer")
        );
        assert_eq!(calls[0].body["question"], "env credential check");
    }

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .method("DELETE")
                .uri("/api/agent/config/sdg")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["source"], "environment");
    assert_eq!(body["apiKeyConfigured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);
}

#[tokio::test]
async fn workbench_chatbox_routes_satellite_search_to_240_and_keeps_its_conversation() {
    let satellite = MockSatellite::new();
    let base = spawn_satellite(satellite.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([{
                "id": "sat-240",
                "name": "Satellite 240",
                "kind": "satellite_external",
                "url": base,
                "apiKeyEnv": "GH_SAT_CHAT_APP_KEY",
                "bearerTokenEnv": "GH_SAT_CHAT_SSO_TOKEN",
                "upstreamAgent": "satellite",
                "capabilities": ["satellite.chat"],
                "timeoutMs": 5000
            }])
            .to_string(),
        )
        .set("GH_SAT_CHAT_APP_KEY", "sat-chat-app-key")
        .set("GH_SAT_CHAT_SSO_TOKEN", "sat-chat-sso-token")
        .set("GH_PEERS", "")
        .clear("GH_SDG_GATEWAY_URL")
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/tasks/parse",
                json!({
                    "utterance": "查询2026年7月15日的高分卫星影像",
                    "lang": "zh",
                    "history": []
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "{body}");
    assert_eq!(body["answer"]["by"], "agent", "{body}");
    assert_eq!(body["answer"]["agent"]["id"], "sat-240", "{body}");
    assert_eq!(
        body["answer"]["agent"]["capability"], "satellite.chat",
        "{body}"
    );
    assert_eq!(
        body["answer"]["text"], "SAT: 查询2026年7月15日的高分卫星影像",
        "{body}"
    );
    assert_eq!(
        body["answer"]["agent"]["cards"][0]["type"], "satellite_recommendation",
        "{body}"
    );
    assert_eq!(
        body["answer"]["agent"]["cards"][0]["data"]["totalFeatures"], 1,
        "{body}"
    );
    let conversation = body["answer"]["agent"]["conversationId"]
        .as_str()
        .expect("240 conversation id");
    let first = &satellite.calls()[0];
    assert_eq!(
        first.body["content"], "查询2026年7月15日的高分卫星影像"
    );
    assert_eq!(
        first.body["bbox"],
        json!([114.2, 30.5, 114.4, 30.66]),
        "{}",
        first.body
    );
    assert_eq!(
        first
            .header
            .get("x-external-app-key")
            .and_then(|value| value.to_str().ok()),
        Some("sat-chat-app-key")
    );
    assert_eq!(
        first
            .header
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()),
        Some("Bearer sat-chat-sso-token")
    );

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/tasks/parse",
                json!({
                    "utterance": "那2026年7月16日呢",
                    "lang": "zh",
                    "history": [
                        { "role": "user", "text": "查询2026年7月15日的高分卫星影像" },
                        {
                            "role": "agent",
                            "text": "SAT: 查询2026年7月15日的高分卫星影像"
                        }
                    ],
                    "lastAgent": {
                        "id": "sat-240",
                        "capability": "satellite.chat",
                        "conversationId": conversation
                    }
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["by"], "agent", "{body}");
    assert_eq!(body["answer"]["agent"]["id"], "sat-240", "{body}");
    assert_eq!(
        body["answer"]["agent"]["conversationId"], conversation,
        "{body}"
    );
    let calls = satellite.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].body["content"], "那2026年7月16日呢");
    assert_eq!(calls[1].body["conversationId"], conversation);
    assert!(
        calls[1].body.get("bbox").is_none(),
        "a date-only follow-up must keep the existing AOI: {}",
        calls[1].body
    );
}

#[tokio::test]
async fn workbench_chatbox_routes_sdg_evaluation_to_239() {
    let agent = MockSdg239::new("CHAT239");
    let base = spawn_sdg_239(agent.clone()).await;
    let _env = EnvGuard::new()
        .set(
            "GH_AGENT_NODES",
            &json!([{
                "id": "sdg-239",
                "name": "Geo-SDG 239",
                "kind": "sdg_239",
                "url": base,
                "apiKeyEnv": "GH_SDG_CHAT_API_KEY",
                "bearerTokenEnv": "GH_SDG_CHAT_SSO_TOKEN",
                "capabilities": ["sdg.chat", "sdg.evaluate"],
                "timeoutMs": 5000
            }])
            .to_string(),
        )
        .set("GH_SDG_CHAT_API_KEY", "sdg-chat-api-key")
        .set("GH_SDG_CHAT_SSO_TOKEN", "sdg-chat-sso-token")
        .set("GH_PEERS", "")
        .clear("GH_SDG_GATEWAY_URL")
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/tasks/parse",
                json!({
                    "utterance": "墨西哥2024年SDG3得分多少？",
                    "lang": "zh",
                    "history": []
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["by"], "agent", "{body}");
    assert_eq!(body["answer"]["agent"]["id"], "sdg-239", "{body}");
    assert_eq!(
        body["answer"]["agent"]["capability"], "sdg.evaluate",
        "{body}"
    );
    assert!(body["answer"]["text"]
        .as_str()
        .unwrap_or("")
        .contains("CHAT239"));
    assert_eq!(
        body["answer"]["agent"]["cards"][0]["type"], "table",
        "{body}"
    );
    let calls = agent.calls_for("/api/agent/query");
    assert_eq!(calls.len(), 1, "{body}");
    assert_eq!(calls[0].body["question"], "墨西哥2024年SDG3得分多少？");
    assert_eq!(
        calls[0]
            .header
            .get("x-api-key")
            .and_then(|value| value.to_str().ok()),
        Some("sdg-chat-api-key")
    );
    assert_eq!(
        calls[0]
            .header
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()),
        Some("Bearer sdg-chat-sso-token")
    );
}

#[tokio::test]
async fn workbench_chatbox_explains_a_satellite_capability_missing_its_credentials() {
    let _env = EnvGuard::new()
        .clear("GH_AGENT_NODES")
        .set("GH_SDG_GATEWAY_URL", "")
        .set("GH_PEERS", "")
        .clear("GH_AGENT_INTEGRATION_KEY");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/tasks/parse",
                json!({
                    "utterance": "查询2026年7月15日的高分卫星影像",
                    "lang": "zh"
                }),
            ),
            &cookie,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "{body}");
    assert_eq!(
        body["answer"]["agentUnavailable"]["family"], "satellite",
        "{body}"
    );
    assert!(
        body["answer"]["text"]
            .as_str()
            .unwrap_or("")
            .contains("240"),
        "{body}"
    );
    assert!(
        body["answer"]["agentUnavailable"]["missing"]
            .as_array()
            .expect("missing fields")
            .iter()
            .any(|value| value == "appKey"),
        "{body}"
    );
}
