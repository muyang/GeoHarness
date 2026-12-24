//! Integration tests for the direct 239 capability mirror.
//!
//! The fake upstream records the exact method, query, JSON body and both
//! credentials so these tests exercise the real `reqwest` path used against
//! the 239 deployment.

#![allow(clippy::await_holding_lock)]

use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use gh_api::{app, store::SharedState};
use gh_store::State as StoreState;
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
            _lock: ENV_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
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

struct Fixture {
    _dir: tempfile::TempDir,
    app: Router,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let store = Arc::new(SharedState::new(StoreState::fresh(), path));
    Fixture {
        _dir: dir,
        app: app(store),
    }
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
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

async fn sign_in(app: &Router, name: &str) -> String {
    let request = post_json(
        "/api/auth/register",
        json!({ "name": name, "password": "correct horse" }),
    );
    let response = app.clone().oneshot(request).await.unwrap();
    response
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .expect("session cookie")
        .to_string()
}

#[derive(Clone, Debug)]
struct MockCall {
    method: String,
    path: String,
    query: Option<String>,
    header: HeaderMap,
    body: Value,
}

#[derive(Clone)]
struct MockSdg239 {
    calls: Arc<Mutex<Vec<MockCall>>>,
}

impl MockSdg239 {
    fn new() -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn calls_for(&self, path: &str) -> Vec<MockCall> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.path == path)
            .cloned()
            .collect()
    }
}

async fn mock_239(
    State(mock): State<MockSdg239>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let parsed = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap_or(Value::Null)
    };
    let path = uri.path().to_string();
    let query = uri.query().map(str::to_string);
    mock.calls.lock().unwrap().push(MockCall {
        method: method.as_str().to_string(),
        path: path.clone(),
        query: query.clone(),
        header: headers,
        body: parsed.clone(),
    });
    match (method.as_str(), path.as_str()) {
        ("GET", "/api/agent/status") => {
            Json(json!({ "enabled": true, "model": "mock-sdg-239" })).into_response()
        }
        ("POST", "/api/eval/score") => {
            Json(json!({ "ok": true, "items": [], "echo": parsed })).into_response()
        }
        ("GET", "/api/compat/overview") => {
            Json(json!({ "ok": true, "rows": [], "query": query })).into_response()
        }
        ("GET", path) if path.starts_with("/api/compat/country/") => {
            Json(json!({ "ok": true, "country": path, "query": query })).into_response()
        }
        ("GET", "/api/user-memory") => {
            Json(json!({ "ok": true, "user_id": "17", "state": {} })).into_response()
        }
        ("POST", "/api/eval/summary") => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "sso_required" })),
        )
            .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "not_found" })),
        )
            .into_response(),
    }
}

async fn spawn_sdg_239_mock(mock: MockSdg239) -> String {
    let router = Router::new()
        .route("/api/{*path}", any(mock_239))
        .with_state(mock);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

fn assert_upstream_credentials(call: &MockCall) {
    assert_eq!(
        call.header
            .get("x-api-key")
            .and_then(|value| value.to_str().ok()),
        Some("cap-api-key")
    );
    assert_eq!(
        call.header
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()),
        Some("Bearer cap-sso-token")
    );
}

#[tokio::test]
async fn direct_sdg_capabilities_forward_dual_credentials_and_enforce_access() {
    let mock = MockSdg239::new();
    let base = spawn_sdg_239_mock(mock.clone()).await;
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
                .uri("/api/sdg/capabilities")
                .body(Body::empty())
                .unwrap(),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], false);
    assert!(body["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|capability| capability["id"] == "eval.score"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/sdg",
                json!({
                    "url": base,
                    "apiKey": "cap-api-key",
                    "bearerToken": "cap-sso-token"
                }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["bearerTokenConfigured"], true);

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json(
                "/api/sdg/eval/score",
                json!({ "country": "MEX", "codes": ["3.1.1"], "from": 2024, "to": 2024 }),
            ),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
    assert_eq!(body["echo"]["country"], "MEX");
    let score_calls = mock.calls_for("/api/eval/score");
    assert_eq!(score_calls.len(), 1);
    assert_eq!(score_calls[0].method, "POST");
    assert_upstream_credentials(&score_calls[0]);
    assert_eq!(score_calls[0].body["codes"][0], "3.1.1");

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/sdg/compat/overview?year=2024")
                .body(Body::empty())
                .unwrap(),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["query"], "year=2024");
    let compat_calls = mock.calls_for("/api/compat/overview");
    assert_eq!(compat_calls[0].method, "GET");
    assert_upstream_credentials(&compat_calls[0]);
    assert_eq!(compat_calls[0].query.as_deref(), Some("year=2024"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/sdg/compat/country/MEX?year=2024")
                .body(Body::empty())
                .unwrap(),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["country"], "/api/compat/country/MEX");
    let country_calls = mock.calls_for("/api/compat/country/MEX");
    assert_upstream_credentials(&country_calls[0]);
    assert_eq!(country_calls[0].query.as_deref(), Some("year=2024"));

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/sdg/user-memory")
                .body(Body::empty())
                .unwrap(),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(mock.calls_for("/api/user-memory").is_empty());

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/sdg/user-memory")
                .body(Body::empty())
                .unwrap(),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user_id"], "17");
    let memory_calls = mock.calls_for("/api/user-memory");
    assert_eq!(memory_calls.len(), 1);
    assert_upstream_credentials(&memory_calls[0]);

    let (status, body) = send(
        &f.app,
        post_json(
            "/api/sdg/eval/summary",
            json!({ "country": "MEX", "goal": "3" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    let (status, body) = send(
        &f.app,
        with_cookie(
            Request::builder()
                .uri("/api/sdg/eval/score")
                .body(Body::empty())
                .unwrap(),
            &member,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{body}");

    let (status, body) = send(
        &f.app,
        with_cookie(post_json("/api/sdg/agent/sso-token", json!({})), &member),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

#[tokio::test]
async fn direct_sdg_capability_errors_are_mapped_and_service_key_can_read_admin_caps() {
    let mock = MockSdg239::new();
    let base = spawn_sdg_239_mock(mock.clone()).await;
    let secrets = tempfile::tempdir().unwrap();
    let _env = EnvGuard::new()
        .clear("GH_AGENT_NODES")
        .clear("GH_SDG_GATEWAY_URL")
        .set("GH_AGENT_INTEGRATION_KEY", "svc-sdg-capability-key")
        .set("GH_SECRETS_DIR", secrets.path().to_str().unwrap());
    let f = fixture();
    let admin = sign_in(&f.app, "admin").await;
    let (status, body) = send(
        &f.app,
        with_cookie(
            method_json(
                "PUT",
                "/api/agent/config/sdg",
                json!({
                    "url": base,
                    "apiKey": "cap-api-key",
                    "bearerToken": "cap-sso-token"
                }),
            ),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = send(
        &f.app,
        with_cookie(
            post_json("/api/sdg/eval/summary", json!({ "country": "MEX" })),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["error"]["code"], "SDG_AUTH_REQUIRED");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("sso_required"));

    let (status, body) = send(
        &f.app,
        Request::builder()
            .method("GET")
            .uri("/api/sdg/user-memory")
            .header("x-gh-integration-key", "svc-sdg-capability-key")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user_id"], "17");
}

#[tokio::test]
async fn direct_sdg_capabilities_require_configuration() {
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
            post_json("/api/sdg/eval/score", json!({ "country": "MEX" })),
            &admin,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["error"]["code"], "SDG_NOT_CONFIGURED");
}
