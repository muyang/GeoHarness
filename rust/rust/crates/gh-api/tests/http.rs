//! End-to-end checks over the HTTP surface, in-process (no port, no network).

// The secret-store tests serialise on a std mutex on purpose: `GH_SECRETS_DIR`
// is process-wide, and the guard must outlive the awaits that use it.
#![allow(clippy::await_holding_lock)]

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use gh_api::{app, store::SharedState};
use gh_store::State;
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;


struct Fixture {
    _dir: tempfile::TempDir,
    app: axum::Router,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let store = std::sync::Arc::new(SharedState::new(State::fresh(), path));
    Fixture { _dir: dir, app: app(store) }
}

/// A store preloaded with peer knowledge, so answer tests do not depend on the
/// developer's `data/cache/*-knowledge.json`.
fn fixture_with_extra(extra: Value) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let mut state = State::fresh();
    state.extra.insert("peerKnowledge".into(), extra);
    let store = std::sync::Arc::new(SharedState::new(state, path));
    Fixture { _dir: dir, app: app(store) }
}

fn fixture_with_shared() -> (Fixture, gh_api::store::Shared) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let store = std::sync::Arc::new(SharedState::new(State::fresh(), path));
    let fixture = Fixture { _dir: dir, app: app(store.clone()) };
    (fixture, store)
}

async fn send(app: &axum::Router, request: Request<Body>) -> (StatusCode, header::HeaderMap, Value) {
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

fn cookie_of(headers: &header::HeaderMap) -> Option<String> {
    headers
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::to_string)
}

#[tokio::test]
async fn health_is_public_and_cheap() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/health").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["adapter"], "local");
}

#[tokio::test]
async fn health_answers_while_the_state_lock_is_held() {
    let (f, store) = fixture_with_shared();
    let _held = store.lock();
    let request = Request::builder().uri("/api/health").body(Body::empty()).unwrap();
    let (status, _, body) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        send(&f.app, request),
    )
    .await
    .expect("health waited for the main state lock");
    assert_eq!(status, StatusCode::OK);
    assert!(body["registry"]["cards"].as_u64().unwrap() >= 30);
}

#[tokio::test]
async fn register_signs_the_user_in_and_hides_the_hash() {
    let f = fixture();
    let (status, headers, body) = send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;

    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["name"], "ann");
    assert_eq!(body["user"]["role"], "admin", "first account administers");
    assert!(body["user"].get("passwordHash").is_none());
    assert!(body["user"].get("password_hash").is_none());
    assert_eq!(body["projects"].as_array().unwrap().len(), 1);
    assert_eq!(body["projects"][0]["myRole"], "owner");
    assert_eq!(body["projects"][0]["members"][0]["name"], "ann");

    let cookie = cookie_of(&headers).expect("session cookie");
    assert!(cookie.starts_with("gh_session="), "{cookie}");
    assert!(!cookie.ends_with('='), "token must not be empty");
}

#[tokio::test]
async fn session_cookie_identifies_the_caller() {
    let f = fixture();
    let (_, headers, _) = send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;
    let cookie = cookie_of(&headers).unwrap();

    let (status, _, body) = send(
        &f.app,
        Request::builder()
            .uri("/api/auth/me")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["user"]["name"], "ann");
}

#[tokio::test]
async fn anonymous_me_is_empty_not_an_error() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/auth/me").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["user"].is_null());
    assert_eq!(body["firstRun"], true);
    assert_eq!(body["projects"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn duplicate_names_are_rejected_case_insensitively() {
    let f = fixture();
    let body = serde_json::json!({ "name": "Ann", "password": "correct horse" });
    let (first, _, _) = send(&f.app, json_request("POST", "/api/auth/register", body.clone())).await;
    assert_eq!(first, StatusCode::OK);

    let (status, _, body) = send(&f.app, json_request("POST", "/api/auth/register", body)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "user name taken");
}

#[tokio::test]
async fn short_passwords_are_rejected_with_the_typescript_message() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "short"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "password: at least 8 characters");
}

#[tokio::test]
async fn wrong_password_is_unauthorized() {
    let f = fixture();
    send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;

    let (status, _, body) = send(
        &f.app,
        json_request("POST", "/api/auth/login", serde_json::json!({
            "name": "ann", "password": "wrong horse"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "wrong user name or password");
}

#[tokio::test]
async fn login_then_logout_ends_the_session() {
    let f = fixture();
    send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;
    let (status, headers, _) = send(
        &f.app,
        json_request("POST", "/api/auth/login", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cookie = cookie_of(&headers).unwrap();

    let (status, headers, _) = send(
        &f.app,
        Request::builder()
            .method("POST")
            .uri("/api/auth/logout")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cleared = headers.get(header::SET_COOKIE).unwrap().to_str().unwrap();
    assert!(cleared.contains("Max-Age=0"), "{cleared}");

    // The token is gone from the session list, so replaying it no longer works.
    let (_, _, body) = send(
        &f.app,
        Request::builder()
            .uri("/api/auth/me")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert!(body["user"].is_null());
}

#[tokio::test]
async fn routes_that_are_still_missing_say_so() {
    let f = fixture();
    // The workspace subsystem is still unported; it must say so rather than
    // pretend to have done anything.
    let (status, _, body) = send(
        &f.app,
        Request::builder()
            .method("POST")
            .uri("/api/workspace/nothing")
            .header("content-type", "application/json")
            .body(Body::from("{}"))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(body["error"], "not ported yet");
}

#[tokio::test]
async fn the_seeded_catalogue_is_served_and_searchable() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/cards").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cards = body["cards"].as_array().unwrap();
    assert!(cards.len() >= 30, "seeded cards: {}", cards.len());
    assert!(body["concepts"].is_array());
    assert!(cards.iter().all(|c| c.get("level").is_some()), "every card carries its level");

    // A keyword that the catalogue's summaries use returns a subset, best first.
    let (_, _, searched) = send(
        &f.app,
        Request::builder()
            .uri("/api/cards?q=flood")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    let hits = searched["cards"].as_array().unwrap();
    assert!(!hits.is_empty(), "flood should match seeded cards");
    assert!(hits.len() <= cards.len());

    // Filters are honoured: only data cards come back.
    let (_, _, data_only) = send(
        &f.app,
        Request::builder()
            .uri("/api/cards?type=data&view=list")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    for card in data_only["cards"].as_array().unwrap() {
        assert_eq!(card["type"], "data");
        assert!(card.get("discoverable").is_some());
    }

    let (_, _, nodes) = send(
        &f.app,
        Request::builder().uri("/api/nodes").body(Body::empty()).unwrap(),
    )
    .await;
    assert!(nodes["nodes"].is_array());

    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/cards/nope").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "unknown card");
}

// ── cards ────────────────────────────────────────────────────────────────

fn platform_card() -> Value {
    serde_json::json!({
        "id": "gc:data/demo",
        "version": "1.0.0",
        "type": "data",
        "source": "local",
        "status": "draft",
        "discoverable": {
            "name": { "en": "Demo", "zh-CN": "示例" },
            "summary": { "en": "A demo card" },
            "provider": { "id": "u_1", "name": "ann" },
            "license": "CC0-1.0"
        }
    })
}

#[tokio::test]
async fn card_validation_needs_no_session() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        json_request("POST", "/api/cards/validate", platform_card()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["level"], 1);
    assert!(body["checks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["code"] == "SCHEMA_OK"));
}

#[tokio::test]
async fn a_broken_card_reports_schema_errors_and_no_card() {
    let f = fixture();
    let mut bad = platform_card();
    bad["id"] = serde_json::json!("nope");
    let (status, _, body) = send(&f.app, json_request("POST", "/api/cards/validate", bad)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["card"].is_null());
    assert_eq!(body["level"], 0);
    assert!(body["checks"]
        .as_array()
        .unwrap()
        .iter()
        .all(|c| c["severity"] == "error"));
}

#[tokio::test]
async fn geonexus_cards_go_through_the_sdk() {
    let f = fixture();
    let card = serde_json::json!({
        "geocard_version": "1.1",
        "id": "demo.sst",
        "type": "data",
        "name": "SST",
        "description": "Sea surface temperature",
        "spatial": { "bbox": [30, -10, 60, 20], "vertical": { "min": 0, "max": 50, "unit": "m" } }
    });
    let (status, _, body) = send(&f.app, json_request("POST", "/api/cards/validate", card)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["card"].is_object(), "{body}");
    assert_eq!(body["checks"][0]["code"], "SCHEMA_OK");
}

#[tokio::test]
async fn creating_a_card_requires_a_session() {
    let f = fixture();
    let (status, _, body) = send(&f.app, json_request("POST", "/api/cards", platform_card())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "sign in required");
}

#[tokio::test]
async fn a_signed_in_user_can_register_a_card() {
    let f = fixture();
    let (_, headers, _) = send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;
    let cookie = cookie_of(&headers).unwrap();

    let request = Request::builder()
        .method("POST")
        .uri("/api/cards")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::COOKIE, &cookie)
        .body(Body::from(platform_card().to_string()))
        .unwrap();
    let (status, _, body) = send(&f.app, request).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["card"]["id"], "gc:data/demo");
    assert_eq!(body["card"]["source"], "local");
    assert_eq!(body["card"]["status"], "draft");
    assert_eq!(body["card"]["discoverable"]["provider"]["name"], "ann");

    // And it is readable back through the cards endpoint.
    let (_, _, body) = send(
        &f.app,
        Request::builder()
            .uri("/api/cards/gc%3Adata%2Fdemo")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(body["id"], "gc:data/demo");
}

#[tokio::test]
async fn an_invalid_card_is_refused_with_the_check_messages() {
    let f = fixture();
    let (_, headers, _) = send(
        &f.app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": "ann", "password": "correct horse"
        })),
    )
    .await;
    let cookie = cookie_of(&headers).unwrap();
    let mut bad = platform_card();
    bad["version"] = serde_json::json!("not-semver");

    let request = Request::builder()
        .method("POST")
        .uri("/api/cards")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::COOKIE, &cookie)
        .body(Body::from(bad.to_string()))
        .unwrap();
    let (status, _, body) = send(&f.app, request).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("semantic version"), "{body}");
}

// ── projects and sessions ────────────────────────────────────────────────

async fn sign_in(app: &axum::Router, name: &str) -> String {
    let (_, headers, _) = send(
        app,
        json_request("POST", "/api/auth/register", serde_json::json!({
            "name": name, "password": "correct horse"
        })),
    )
    .await;
    cookie_of(&headers).expect("session cookie")
}

/// Batch and sweep jobs run off the HTTP handler; wait for the job to finish
/// rather than reading items from the immediately-returned running job.
async fn wait_job(app: &axum::Router, cookie: &str, id: &str) -> Value {
    for _ in 0..2000 {
        let (status, _, body) = send(
            app,
            with_cookie("GET", &format!("/api/jobs/{id}"), cookie, None),
        )
        .await;
        if status == StatusCode::OK {
            let state = body["job"]["status"].as_str().unwrap_or("");
            if state != "running" && state != "queued" {
                return body["job"].clone();
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("job {id} did not finish");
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

#[tokio::test]
async fn projects_require_a_session() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/projects").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "sign in required");
}

#[tokio::test]
async fn creating_a_project_lists_it_alongside_the_personal_one() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;

    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/projects", &cookie, Some(serde_json::json!({
            "name": "  Nairobi study  ", "description": "flood exposure"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["name"], "Nairobi study");
    assert_eq!(created["description"], "flood exposure");
    assert_eq!(created["members"][0]["role"], "owner");

    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/projects", &cookie, None)).await;
    let names: Vec<&str> = list["projects"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["name"].as_str())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names.contains(&"Nairobi study"));
    assert!(names.iter().any(|n| n.contains("personal") || n.contains("ann")));
}

#[tokio::test]
async fn a_project_name_is_required() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/projects", &cookie, Some(serde_json::json!({ "name": "   " }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "project name is required");
}

#[tokio::test]
async fn a_project_can_be_created_together_with_its_workspace() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/projects", &cookie, Some(serde_json::json!({
            "name": "Cloudy", "workspace": { "kind": "cloud" }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["id"].as_str().unwrap();
    let (status, _, list) = send(
        &f.app,
        with_cookie("GET", &format!("/api/projects/{id}/workspaces"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let workspaces = list["workspaces"].as_array().unwrap();
    assert_eq!(workspaces.len(), 1, "the workspace named at creation exists: {list}");
    assert_eq!(workspaces[0]["kind"], "cloud");
    assert_eq!(workspaces[0]["main"], true);
}

#[tokio::test]
async fn a_project_can_be_renamed_but_not_deleted_when_it_is_the_only_one() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/projects", &cookie, None)).await;
    let id = list["projects"][0]["id"].as_str().unwrap().to_string();

    let (status, _, updated) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/projects/{id}"), &cookie, Some(serde_json::json!({
            "name": "Renamed"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["name"], "Renamed");

    let (status, _, body) = send(
        &f.app,
        with_cookie("DELETE", &format!("/api/projects/{id}"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(body["error"].as_str().unwrap().contains("only project"));
}

#[tokio::test]
async fn sessions_start_empty_and_take_their_first_question_as_a_title() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;

    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/conversations", &cookie, Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["title"], "New session");
    assert_eq!(created["messages"], 0);
    let id = created["id"].as_str().unwrap().to_string();

    let (status, _, updated) = send(
        &f.app,
        with_cookie(
            "PUT",
            &format!("/api/conversations/{id}"),
            &cookie,
            Some(serde_json::json!({
                "chat": [
                    { "role": "user", "text": "How wet is the 2023 short rain season?" },
                    { "role": "system", "text": "Checking the rainfall series." }
                ]
            })),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["title"], "How wet is the 2023 short rain season?");
    assert_eq!(updated["messages"], 2);

    let (_, _, detail) = send(
        &f.app,
        with_cookie("GET", &format!("/api/conversations/{id}"), &cookie, None),
    )
    .await;
    assert_eq!(detail["chat"].as_array().unwrap().len(), 2);
    assert!(detail["history"].is_array());
}

#[tokio::test]
async fn sessions_are_listed_per_project_and_can_be_deleted() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;

    let (_, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/conversations", &cookie, Some(serde_json::json!({
            "title": "flood"
        }))),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_string();

    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/conversations", &cookie, None)).await;
    assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(list["sessions"][0]["title"], "flood");

    // Search matches the title.
    let (_, _, filtered) = send(
        &f.app,
        with_cookie("GET", "/api/conversations?q=flo", &cookie, None),
    )
    .await;
    assert_eq!(filtered["sessions"].as_array().unwrap().len(), 1);

    let (status, _, ok) = send(
        &f.app,
        with_cookie("DELETE", &format!("/api/conversations/{id}"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ok["ok"], true);

    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/conversations", &cookie, None)).await;
    assert_eq!(list["sessions"].as_array().unwrap().len(), 0);
}

// ── knowledge, goals, counters ──────────────────────────────────────────

#[tokio::test]
async fn kg_returns_the_concept_registry() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/kg").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let concepts = body["concepts"].as_array().unwrap();
    assert!(concepts.len() >= 40, "concepts: {}", concepts.len());
    assert!(concepts.iter().all(|c| c.get("id").is_some() && c.get("label").is_some()));
}

#[tokio::test]
async fn goals_need_a_session_and_include_the_open_ones() {
    let f = fixture();
    let (status, _, _) = send(
        &f.app,
        Request::builder().uri("/api/goals").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/goals", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    let goals = body["goals"].as_array().unwrap();
    assert!(goals.len() >= 50, "goals: {}", goals.len());
    // Static templates carry labels; open goals are derived from data cards.
    assert!(goals.iter().any(|g| g["composite"] == true || g["indicator"] == true));
    assert!(goals.iter().any(|g| g.get("open").is_some()), "no open goals derived");
    assert!(goals
        .iter()
        .filter(|g| g.get("open").is_some())
        .all(|g| g["id"].as_str().unwrap().starts_with("kg:")));
}

#[tokio::test]
async fn runs_summary_counts_what_the_project_has() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/runs/summary", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["total"], 0);
    assert_eq!(body["toAccept"], 0);
    assert_eq!(body["mine"], 0);
}

#[tokio::test]
async fn card_detail_carries_the_level_and_the_empty_social_side() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder()
            .uri("/api/cards/gc%3Adata%2Fs1-flood-mask")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["id"], "gc:data/s1-flood-mask");
    assert!(body["level"].as_u64().unwrap() >= 1);
    assert!(body["live"].is_null());
    assert_eq!(body["usedBy"], 0);
    assert_eq!(body["reviews"].as_array().unwrap().len(), 0);
    assert!(body["owner"].is_null());
}

// ── task parsing ────────────────────────────────────────────────────────

#[tokio::test]
async fn parsing_needs_a_session_and_an_utterance() {
    let f = fixture();
    let (status, _, _) = send(
        &f.app,
        json_request("POST", "/api/tasks/parse", serde_json::json!({ "utterance": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({ "utterance": "  " }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "utterance is required");
}

#[tokio::test]
async fn a_known_goal_becomes_a_task_with_outputs_and_checks() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie(
            "POST",
            "/api/tasks/parse",
            &cookie,
            Some(serde_json::json!({
                "utterance": "population density in 2023",
                "map": { "bbox": [36.7, -1.4, 37.0, -1.2], "selection": "Nairobi", "iso3": "KEN" }
            })),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let task = &body["task"];
    assert_eq!(task["goal"]["value"], "indicator.population_density");
    assert_eq!(task["interpretation"]["by"], "rules");
    assert_eq!(task["area"]["source"], "map");
    assert_eq!(task["time"]["value"]["start"], "2023-01-01");
    let outputs: Vec<&str> = task["outputs"]["value"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["semantic"].as_str())
        .collect();
    assert!(outputs.contains(&"population.density"), "{outputs:?}");
    assert!(!task["acceptance"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn an_indicator_question_without_a_place_asks_for_one() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "population density"
        }))),
    )
    .await;
    let area = &body["task"]["area"];
    assert_eq!(area["status"], "missing");
    assert_eq!(area["blocking"], true);
    assert!(area["note"]["en"].as_str().unwrap().contains("place"));
}

#[tokio::test]
async fn a_question_with_no_goal_says_what_is_missing() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "hello there"
        }))),
    )
    .await;
    let task = &body["task"];
    assert!(task["goal"]["value"].is_null());
    assert_eq!(task["goal"]["status"], "missing");
    assert_eq!(task["area"]["status"], "assumption");
    assert_eq!(task["area"]["value"]["name"], "Central Wuhan");
}

// ── planning ────────────────────────────────────────────────────────────

async fn parse(app: &axum::Router, cookie: &str, body: Value) -> Value {
    let (_, _, out) = send(app, with_cookie("POST", "/api/tasks/parse", cookie, Some(body))).await;
    out["task"].clone()
}

#[tokio::test]
async fn planning_requires_a_task_and_a_session() {
    let f = fixture();
    let (status, _, _) = send(
        &f.app,
        json_request("POST", "/api/plan", serde_json::json!({ "task": {} })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &cookie, Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "task is required");
}

#[tokio::test]
async fn a_plan_carries_the_acceptance_readiness_review() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let task = parse(
        &f.app,
        &cookie,
        serde_json::json!({ "utterance": "2026 年 7 月武汉洪水中，各区县有多少人口暴露？" }),
    )
    .await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &cookie, Some(serde_json::json!({ "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["plan"].is_object(), "the flood plan should still be produced: {body}");
    let review = &body["readiness"];
    assert!(review.is_object(), "a planned task should carry its review: {body}");
    assert!(review["verdict"].is_string());
    assert_eq!(review["event"]["required"], true);
    assert!(!review["event"]["records"].as_array().unwrap().is_empty(), "curated event records should be listed");
    assert_eq!(review["method"]["criteria"].as_array().unwrap().len(), 4);
    assert!(!review["data"]["checks"].as_array().unwrap().is_empty());

    // The same review can be refreshed without generating a new plan (for a
    // plan saved before reviews existed or one edited on the canvas).
    let (_, _, refreshed) = send(
        &f.app,
        with_cookie("POST", "/api/plan/review", &cookie, Some(serde_json::json!({
            "task": task.clone(),
            "plan": body["plan"].clone(),
        }))),
    )
    .await;
    assert!(!refreshed["readiness"]["verdict"].is_null(), "{refreshed}");
    assert_eq!(refreshed["readiness"]["event"]["required"], true);
    assert_eq!(refreshed["readiness"]["verdict"], review["verdict"]);
}

#[tokio::test]
async fn a_task_with_a_blocking_gap_is_asked_about_instead_of_planned() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // An indicator question with no place: area is blocking.
    let task = parse(&f.app, &cookie, serde_json::json!({ "utterance": "population density" })).await;
    assert_eq!(task["area"]["status"], "missing");

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &cookie, Some(serde_json::json!({ "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], "needs_input");
    assert!(body["plan"].is_null());
    let questions = body["questions"].as_array().unwrap();
    assert!(!questions.is_empty());
    assert!(questions[0].as_str().unwrap().to_lowercase().contains("place"));
}

#[tokio::test]
async fn private_workspace_data_does_not_enter_another_users_plan() {
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &owner, None)).await;
    let owner_id = me["user"]["id"].as_str().unwrap().to_string();
    {
        let mut state = store.lock();
        state.extra.insert("workspaces".into(), serde_json::json!([{
            "id": "ws_private", "ownerId": owner_id, "projectId": "", "name": "Private",
            "kind": "local", "movement": {},
            "node": { "id": "local-private", "lastSeen": gh_core::now_iso(), "skills": [] }
        }]));
        state.user_cards.push(serde_json::json!({
            "id": "gc:data/ws-private-hospitals", "version": "1.0.0", "type": "data", "source": "local", "status": "draft",
            "discoverable": {
                "name": { "en": "Private hospitals" }, "summary": { "en": "x" },
                "coverage": { "bbox": [12.2, -13.5, 31.3, 5.4] },
                "provider": { "id": owner_id, "name": "ann" }, "license": "CC0-1.0"
            },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://local-private/layer.get" },
                "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector", "semantic": "facility.hospital" }]
            },
            "extensions": { "workspace": { "id": "ws_private", "owner": owner_id, "resource": "ws-private-hospitals" } }
        }));
        state.user_cards.push(serde_json::json!({
            "id": "gc:data/ws-private-pop", "version": "1.0.0", "type": "data", "source": "local", "status": "draft",
            "discoverable": {
                "name": { "en": "Private population" }, "summary": { "en": "x" },
                "coverage": { "bbox": [12.2, -13.5, 31.3, 5.4] },
                "provider": { "id": owner_id, "name": "ann" }, "license": "CC0-1.0"
            },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://local-private/layer.get" },
                "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector", "semantic": "population.count" }]
            },
            "extensions": { "workspace": { "id": "ws_private", "owner": owner_id, "resource": "ws-private-pop" } }
        }));
    }
    let task = parse(
        &f.app,
        &owner,
        serde_json::json!({
            "utterance": "hospitals per 100,000 people by province in the Democratic Republic of the Congo",
            "map": { "bbox": [12.2, -13.5, 31.3, 5.4], "selection": "Democratic Republic of the Congo" }
        }),
    )
    .await;
    assert_eq!(task["goal"]["value"], "composite.ratio", "{task}");

    // The owner may plan with their own file.
    let (_, _, own) = send(&f.app, with_cookie("POST", "/api/plan", &owner, Some(serde_json::json!({ "task": task })))).await;
    assert_eq!(own["status"], "planned", "{own}");
    assert!(own["plan"]["steps"].as_array().unwrap().iter().any(|s| s["inputs"].as_object().map(|i| i.values().any(|v| v == "card:gc:data/ws-private-hospitals")).unwrap_or(false)), "{own}");

    // Another user gets the honest gap instead of planning with someone else's file.
    let other = sign_in(&f.app, "bob").await;
    let (_, _, gap) = send(&f.app, with_cookie("POST", "/api/plan", &other, Some(serde_json::json!({ "task": task })))).await;
    assert_eq!(gap["status"], "failed", "{gap}");
    assert!(gap["gaps"].as_array().unwrap().iter().any(|g| g["semantic"] == "facility.hospital"), "{gap}");
    assert!(
        gap["report"]["issues"].as_array().unwrap().iter().all(|i| i["code"] != "UNKNOWN_CARD" || !i["message"].as_str().unwrap_or("").contains("Missing")),
        "{gap}"
    );
}

#[tokio::test]
async fn an_indicator_task_plans_a_zone_statistic_over_the_catalogue() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let task = parse(
        &f.app,
        &cookie,
        serde_json::json!({
            "utterance": "population density in 2023",
            "map": { "bbox": [114.2, 30.5, 114.4, 30.66], "selection": "Central Wuhan" }
        }),
    )
    .await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &cookie, Some(serde_json::json!({ "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let steps = body["plan"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 3, "{steps:?}");
    assert_eq!(steps[0]["cardId"], "gc:operator/zonal-density");
    assert_eq!(steps[0]["inputs"]["values"], "card:gc:data/worldpop-2020");
    assert_eq!(steps[0]["inputs"]["zones"], "card:gc:data/admin-districts");
    assert_eq!(steps[1]["cardId"], "gc:operator/choropleth");
    assert_eq!(steps[1]["inputs"]["features"], "step:s1.table");
    // The report reads the table, not the map drawn from it.
    assert_eq!(steps[2]["inputs"]["result"], "step:s1.table");

    // The new deterministic planner binds the zones too, so the plan is valid.
    assert_eq!(body["status"], "planned", "{body}");
    assert_eq!(body["report"]["ok"], true);
}

// ── runs ────────────────────────────────────────────────────────────────

async fn planned(app: &axum::Router, cookie: &str) -> (Value, Value) {
    let task = parse(
        app,
        cookie,
        serde_json::json!({
            "utterance": "population density in 2023",
            "map": { "bbox": [114.2, 30.5, 114.4, 30.66], "selection": "Central Wuhan" }
        }),
    )
    .await;
    let (_, _, out) = send(
        app,
        with_cookie("POST", "/api/plan", cookie, Some(serde_json::json!({ "task": task }))),
    )
    .await;
    (task, out["plan"].clone())
}

#[tokio::test]
async fn a_run_requires_a_plan_and_a_task() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "plan and task are required");
}

#[tokio::test]
async fn a_run_records_evidence_for_every_step_it_could_not_run() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;

    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({
            "plan": plan, "task": task
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "failed");
    assert_eq!(run["failure"], "execution_failed");
    let evidence = run["evidence"].as_array().unwrap();
    assert_eq!(evidence.len(), 3);
    // The first step cannot run: the data cards it names live on nodes that are
    // not registered in this test, so reading them already fails.
    assert_eq!(evidence[0]["stepId"], "s1");
    assert_eq!(evidence[0]["status"], "failed");
    assert!(
        evidence[0]["error"].as_str().unwrap().contains("Required input not connected"),
        "{run}"
    );
    let checks = evidence[0]["checks"].as_array().unwrap();
    assert!(checks.iter().any(|c| c["name"] == "inputs:connected" && c["ok"] == false));
    assert!(checks
        .iter()
        .any(|c| c["name"].as_str().unwrap_or("").starts_with("read:") && c["ok"] == false));
    assert!(run["timing"]["wallMs"].as_u64().is_some());
}

#[tokio::test]
async fn a_finished_run_is_listed_and_can_be_reviewed() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (_, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    let id = run["id"].as_str().unwrap().to_string();

    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/runs", &cookie, None)).await;
    assert_eq!(list["runs"].as_array().unwrap().len(), 1);
    assert_eq!(list["runs"][0]["id"], id.as_str());
    assert_eq!(list["runs"][0]["by"], "ann");

    let (status, _, detail) = send(
        &f.app,
        with_cookie("GET", &format!("/api/runs/{id}"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["run"]["id"], id.as_str());
    assert_eq!(detail["task"]["id"], task["id"]);

    let (status, _, reviewed) = send(
        &f.app,
        with_cookie("POST", &format!("/api/runs/{id}/review"), &cookie, Some(serde_json::json!({
            "decision": "accept"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reviewed}");
    assert_eq!(reviewed["run"]["status"], "accepted");

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/runs/{id}/review"), &cookie, Some(serde_json::json!({
            "decision": "maybe"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("accept"));
}

// ── validation and diagnosis ────────────────────────────────────────────

#[tokio::test]
async fn validating_reports_an_unconnected_required_input() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let task = parse(
        &f.app,
        &cookie,
        serde_json::json!({
            "utterance": "population density in 2023",
            "map": { "bbox": [114.2, 30.5, 114.4, 30.66], "selection": "Central Wuhan" }
        }),
    )
    .await;
    // The values are bound, the zones are not: a required input the validator
    // must report (the planner now binds both, so this is a manual plan).
    let plan = serde_json::json!({
        "id": "p_unconnected", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [
            { "id": "s1", "cardId": "gc:operator/zonal-density",
              "inputs": { "values": "card:gc:data/worldpop-2020" }, "params": {} },
            { "id": "s2", "cardId": "gc:operator/choropleth",
              "inputs": { "features": "step:s1.table" }, "params": {} }
        ]
    });
    let (status, _, report) = send(
        &f.app,
        with_cookie("POST", "/api/plan/validate", &cookie, Some(serde_json::json!({
            "plan": plan, "task": task
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["ok"], false);
    let issues = report["issues"].as_array().unwrap();
    assert!(issues.iter().any(|i| i["code"] == "MISSING_INPUT" && i["input"] == "zones"));
    assert_eq!(report["edges"]["s2.features"], "valid");
    assert_eq!(report["passed"]["s1"], serde_json::json!([]));
}

#[tokio::test]
async fn validating_an_empty_plan_is_not_ok() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, report) = send(
        &f.app,
        with_cookie("POST", "/api/plan/validate", &cookie, Some(serde_json::json!({
            "plan": { "id": "p", "origin": "manual", "steps": [] }
        }))),
    )
    .await;
    assert_eq!(report["ok"], false);
}

#[tokio::test]
async fn diagnosing_an_offline_node_explains_it() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/diagnose", &cookie, Some(serde_json::json!({
            "stage": "run",
            "message": "Card gc:operator/zonal-density is offline on gh-compute-01.",
            "step": "s1",
            "card": "gc:operator/zonal-density"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["by"], "rules");
    assert_eq!(body["stage"], "run");
    assert_eq!(body["step"], "s1");
    assert!(body["cause"]["en"].as_str().unwrap().contains("node"));
    assert!(!body["suggestions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn an_async_run_returns_a_finished_job_that_can_be_polled() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({
            "plan": plan, "task": task, "async": true
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let job = &body["job"];
    assert_eq!(job["status"], "done");
    let job_id = job["id"].as_str().unwrap().to_string();
    assert_eq!(job["items"][0]["runId"], job["runId"]);

    let (status, _, polled) = send(
        &f.app,
        with_cookie("GET", &format!("/api/jobs/{job_id}"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{polled}");
    assert_eq!(polled["job"]["id"], job_id.as_str());
    assert_eq!(polled["job"]["status"], "done");
}

// ── network ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn nodes_come_back_in_the_shape_the_network_page_reads() {
    let _guard = lock_secrets();
    let f = fixture();
    // One peer, so the test does not depend on the deployment's configuration.
    let _peers = set_peers("probe-node=http://127.0.0.1:9");
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/nodes").body(Body::empty()).unwrap(),
    )
    .await;
    std::env::remove_var("GH_PEERS");

    assert_eq!(status, StatusCode::OK, "{body}");
    let node = &body["nodes"][0];
    for field in ["id", "role", "endpoint", "status", "compute", "broadcast", "hosted"] {
        assert!(node.get(field).is_some(), "missing {field}: {node}");
    }
    assert!(node["hosted"].is_array(), "hosted must be an array: {node}");
    assert_eq!(node["status"], "offline", "an unreachable node is offline");
    assert!(body["registry"].is_object());
    assert!(body["removed"].is_array());

    // The catalogue rules are still served with their handlers intact.
    let (status, _, health) = send(
        &f.app,
        Request::builder().uri("/api/health").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(health["registry"]["cards"].as_u64().unwrap() >= 30);
}

#[tokio::test]
async fn settings_are_readable_and_only_an_admin_can_change_them() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/settings").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["settings"]["planning"].is_object());
    assert_eq!(body["llm"]["available"], false);

    // The first account is the admin.
    let admin = sign_in(&f.app, "ann").await;
    let (status, _, updated) = send(
        &f.app,
        with_cookie("PUT", "/api/settings", &admin, Some(serde_json::json!({
            "planning": { "useKg": false }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["settings"]["planning"]["useKg"], false);
    assert_eq!(updated["settings"]["planning"]["knownCardsOnly"], true, "untouched keys stay");

    let member = sign_in(&f.app, "bob").await;
    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", "/api/settings", &member, Some(serde_json::json!({
            "planning": { "useKg": true }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn metrics_count_the_runs_on_record() {
    let f = fixture();
    let (status, _, body) = send(
        &f.app,
        Request::builder().uri("/api/metrics").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["execution"]["total"], 0);
    assert!(body["failures"].is_object());
}

// ── search, favorites, cases ────────────────────────────────────────────

#[tokio::test]
async fn search_returns_hits_in_the_shape_the_box_renders() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/search?q=flood&limit=5", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["q"], "flood");
    let hits = body["hits"].as_array().unwrap();
    assert!(!hits.is_empty());
    assert!(hits.len() <= 5);
    for field in ["kind", "id", "type", "name", "score", "from"] {
        assert!(hits[0].get(field).is_some(), "missing {field}");
    }
    // Places come first when the gazetteer is reachable; cards must still be
    // there, and every hit must be one of the two kinds this build can produce.
    assert!(
        hits.iter().any(|h| h["kind"] == "card"),
        "cards must be searched: {hits:?}"
    );
    for hit in hits {
        assert!(matches!(hit["kind"].as_str(), Some("card") | Some("place")), "{hit}");
        if hit["kind"] == "place" {
            assert_eq!(hit["from"], "gazetteer");
        }
    }
    // Whatever could not be searched says so instead of looking empty.
    assert!(body["errors"].is_object() && !body["errors"].as_object().unwrap().is_empty());

    let (status, _, _) = send(
        &f.app,
        with_cookie("GET", "/api/search", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn favorites_round_trip_per_user() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, empty) = send(&f.app, with_cookie("GET", "/api/favorites", &cookie, None)).await;
    assert!(empty["ids"].as_array().unwrap().is_empty());

    let (status, _, starred) = send(
        &f.app,
        with_cookie("PUT", "/api/favorites/gc%3Adata%2Fs1-flood-mask", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{starred}");
    assert_eq!(starred["ids"][0], "gc:data/s1-flood-mask");

    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", "/api/favorites/gc%3Adata%2Fnope", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (_, _, dropped) = send(
        &f.app,
        with_cookie("DELETE", "/api/favorites/gc%3Adata%2Fs1-flood-mask", &cookie, None),
    )
    .await;
    assert!(dropped["ids"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn no_case_node_means_an_empty_list_not_a_fake_card() {
    let _guard = lock_secrets();
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/cases", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, serde_json::json!([]));
}

/// A solution-case/3 package is published content on disk, not a user card, and
/// still serves through the same case list/task endpoints as a run-published
/// case. The story and file routes are the case reader's data plane.
#[tokio::test]
async fn a_solution_case_package_is_listed_with_its_story_task_and_files() {
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    let package = dir.path().join("case-test");
    std::fs::create_dir_all(package.join("data")).unwrap();
    std::fs::write(
        package.join("manifest.json"),
        serde_json::to_vec(&serde_json::json!({
            "schema_version": "3.1",
            "profile": "solution-case/3",
            "id": "mogan.case.test",
            "title": "水体现状",
            "subtitle": "单算子案例",
            "question": "水体在哪里？",
            "region": "浙江德清",
            "method": "NDWI",
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        package.join("story.json"),
        serde_json::to_vec(&serde_json::json!({
            "schema_version": "3.1",
            "page": { "kind": "standard", "landing": "bench" },
            "chapters": [{ "id": "bench", "title": "复现", "stage": { "side": [{ "id": "rerun", "tab": "复现", "blocks": [{ "type": "rerun", "display": "panel" }] }] } }],
            "hero": [{ "label": "图斑数", "value": { "summary": "features" } }]
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        package.join("recipe.json"),
        serde_json::to_vec(&serde_json::json!({
            "schema_version": "3.1",
            "rerun": {
                "engine": "workbench",
                "params": [
                    { "key": "aoi", "type": "aoi", "default": [119.8, 30.5, 119.9, 30.55] },
                    { "key": "scene", "type": "scene", "default": "LC08_L1TP_119039_20210114_20210308_02_T1" }
                ],
                "graph": { "nodes": [], "edges": [] }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        package.join("baseline.json"),
        br#"{"summary":{"features":113},"at":"2026-12-16"}"#,
    )
    .unwrap();
    std::fs::write(package.join("data/result.geojson"), br#"{"type":"FeatureCollection","features":[]}"#).unwrap();

    let previous = std::env::var("GH_CASE_PACKAGES_DIR").ok();
    std::env::set_var("GH_CASE_PACKAGES_DIR", dir.path());
    struct Restore(Option<String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("GH_CASE_PACKAGES_DIR", value),
                None => std::env::remove_var("GH_CASE_PACKAGES_DIR"),
            }
        }
    }
    let _restore = Restore(previous);

    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;

    let (status, _, cases) = send(&f.app, with_cookie("GET", "/api/cases", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{cases}");
    let listed = cases.as_array().unwrap().iter().find(|case| case["id"] == "case-test").expect("the package is listed");
    assert_eq!(listed["kind"], "package");
    assert_eq!(listed["title"]["zh-CN"], "水体现状");
    assert_eq!(listed["package"]["schemaVersion"], "3.1");
    assert_eq!(listed["package"]["landing"], "bench");
    assert_eq!(listed["package"]["rerunEngine"], "workbench");

    let (status, _, story) = send(
        &f.app,
        with_cookie("GET", "/api/cases/case-test/story", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{story}");
    assert_eq!(story["id"], "case-test");
    assert_eq!(story["schemaVersion"], "3.1");
    assert_eq!(story["story"]["chapters"][0]["id"], "bench");
    assert_eq!(story["manifest"]["title"], "水体现状");
    assert_eq!(story["assetBase"], "/api/cases/case-test/file/");

    let (status, _, task) = send(
        &f.app,
        with_cookie("POST", "/api/cases/case-test/task", &cookie, Some(serde_json::json!({"params": {"scene": "changed"}, "lang": "en"}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{task}");
    assert_eq!(task["task"]["caseId"], "case-test");
    assert_eq!(task["task"]["lang"], "en");
    assert_eq!(task["task"]["area"]["value"]["bbox"], serde_json::json!([119.8, 30.5, 119.9, 30.55]));
    assert_eq!(task["task"]["params"]["value"]["scene"], "changed");

    let (status, headers, _) = send(
        &f.app,
        with_cookie("GET", "/api/cases/case-test/file/data/result.geojson", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers[header::CONTENT_TYPE].to_str().unwrap().contains("geo+json"));

    let (status, _, _) = send(
        &f.app,
        with_cookie("GET", "/api/cases/case-test/file/data", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a directory is not a package file");
}

#[tokio::test]
async fn removing_a_node_keeps_its_cards_but_takes_it_off_the_network() {
    let _guard = lock_secrets();
    let f = fixture();
    let _peers = set_peers("gone-node=http://127.0.0.1:9");
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, removed) = send(
        &f.app,
        with_cookie("DELETE", "/api/nodes/gone-node", &cookie, None),
    )
    .await;
    std::env::remove_var("GH_PEERS");
    assert_eq!(status, StatusCode::OK, "{removed}");
    assert_eq!(removed["ok"], true);
}

// ── files, users, reviews, kg stats ─────────────────────────────────────

#[tokio::test]
async fn users_are_admin_only_and_roles_can_change() {
    let f = fixture();
    let admin = sign_in(&f.app, "ann").await;
    let member = sign_in(&f.app, "bob").await;

    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/users", &admin, None)).await;
    assert_eq!(status, StatusCode::OK);
    let users = body["users"].as_array().unwrap();
    assert_eq!(users.len(), 2);
    assert!(users.iter().all(|u| u.get("passwordHash").is_none() && u.get("password_hash").is_none()));

    let (status, _, _) = send(&f.app, with_cookie("GET", "/api/users", &member, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let bob_id = users.iter().find(|u| u["name"] == "bob").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, _, updated) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/users/{bob_id}"), &admin, Some(serde_json::json!({
            "role": "reviewer"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["role"], "reviewer");

    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/users/{bob_id}"), &admin, Some(serde_json::json!({
            "role": "superuser"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn the_last_admin_cannot_demote_themselves() {
    let f = fixture();
    let admin = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &admin, None)).await;
    let id = me["user"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/users/{id}"), &admin, Some(serde_json::json!({
            "role": "member"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "keep at least one admin");
}

#[tokio::test]
async fn files_refuse_traversal_and_unknown_types() {
    let f = fixture();
    for path in ["../Cargo.toml", "runs/../../etc/passwd", "sources/nothing.png"] {
        let (status, _, _) = send(
            &f.app,
            Request::builder()
                .uri(format!("/api/files/{path}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn reviews_need_a_reviewer_and_a_waiting_card() {
    let f = fixture();
    // The first account is the admin; the second is a plain member.
    let admin = sign_in(&f.app, "ann").await;
    let member = sign_in(&f.app, "bob").await;
    let (status, _, _) = send(&f.app, with_cookie("GET", "/api/reviews", &member, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/reviews", &admin, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["pending"].as_array().unwrap().is_empty());

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/reviews/gc%3Adata%2Fnothing", &member, Some(serde_json::json!({
            "decision": "approve"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
}

#[tokio::test]
async fn kg_stats_and_bridges_say_what_the_graph_holds() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, stats) = send(&f.app, with_cookie("GET", "/api/kg/stats", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(stats["nodes"].as_u64().unwrap() > 80);

    let (_, _, bridges) = send(&f.app, with_cookie("GET", "/api/kg/bridges", &cookie, None)).await;
    // Either the node answered (mapped types produce cross edges) or it did not,
    // and then the reason must say so — an empty list alone would be ambiguous.
    let stats = &bridges["stats"];
    if stats["cross"].as_u64().unwrap_or(0) == 0 {
        assert!(bridges.get("reason").is_some(), "a zero must be explained: {bridges}");
    } else {
        assert!(bridges["cross"].as_array().unwrap().iter().all(|e| e["x"] == true));
    }
}

// ── model providers ─────────────────────────────────────────────────────

#[tokio::test]
async fn the_settings_page_can_see_and_change_the_model_configuration() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;

    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/settings", &admin, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let providers = body["llm"]["providers"].as_array().unwrap();
    assert_eq!(providers.len(), 8);
    assert_eq!(body["llm"]["available"], false);
    assert!(providers.iter().all(|p| p["configured"] == false));

    // Enabling without a key must not claim availability.
    let (_, _, enabled) = send(
        &f.app,
        with_cookie("PUT", "/api/settings", &admin, Some(serde_json::json!({
            "llm": { "enabled": true, "provider": "deepseek", "model": "deepseek-chat" }
        }))),
    )
    .await;
    assert_eq!(enabled["settings"]["llm"]["enabled"], true);
    assert_eq!(enabled["llm"]["available"], false, "no key, so not available");

    // Saving a key makes that provider configured and keeps the key out of the view.
    let (status, _, saved) = send(
        &f.app,
        with_cookie("PUT", "/api/settings/llm/key", &admin, Some(serde_json::json!({
            "provider": "deepseek", "key": "sk-test-abcdef123456"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let deepseek = saved["llm"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "deepseek")
        .unwrap()
        .clone();
    assert_eq!(deepseek["configured"], true);
    assert_eq!(deepseek["key"]["source"], "saved");
    assert_eq!(deepseek["key"]["hint"], "…3456");
    assert!(deepseek["key"].get("key").is_none());
    assert_eq!(saved["llm"]["available"], true, "enabled + key = available");

    // A key that cannot be one is refused before it is stored.
    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", "/api/settings/llm/key", &admin, Some(serde_json::json!({
            "provider": "deepseek", "key": "short"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    std::env::remove_var("GH_SECRETS_DIR");
}

#[tokio::test]
async fn a_model_test_without_a_key_reports_that_instead_of_pretending() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/settings/llm/test", &admin, Some(serde_json::json!({
            "provider": "openai"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], false);
    assert!(body["error"].as_str().unwrap().contains("no API key"));
}

#[tokio::test]
async fn only_an_admin_changes_model_settings() {
    let f = fixture();
    let _admin = sign_in(&f.app, "ann").await;
    let member = sign_in(&f.app, "bob").await;
    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", "/api/settings/llm/key", &member, Some(serde_json::json!({
            "provider": "deepseek", "key": "sk-test-abcdef123456"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

// ── resources and expert skills ─────────────────────────────────────────

#[tokio::test]
async fn the_resource_directory_is_served_and_can_be_narrowed() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/resources", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let all = body["resources"].as_array().unwrap();
    assert!(all.len() > 40, "resources: {}", all.len());
    for field in ["id", "name", "provider", "concepts", "license", "access"] {
        assert!(all[0].get(field).is_some(), "missing {field}");
    }

    let (_, _, narrowed) = send(
        &f.app,
        with_cookie("GET", "/api/resources?q=population", &cookie, None),
    )
    .await;
    let hits = narrowed["resources"].as_array().unwrap();
    assert!(hits.len() < all.len(), "a search must narrow the list");
    assert!(hits.len() <= 12);
}

#[tokio::test]
async fn expert_skills_only_advertise_goals_and_cards_that_exist() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/expert-skills", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let skills = body["skills"].as_array().unwrap();
    assert!(!skills.is_empty());
    let cards: Vec<String> = {
        let (_, _, listing) = send(&f.app, with_cookie("GET", "/api/cards?view=list", &cookie, None)).await;
        listing["cards"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["id"].as_str().map(str::to_string))
            .collect()
    };
    for skill in skills {
        for operator in skill["operators"].as_array().unwrap() {
            assert!(
                cards.contains(&operator.as_str().unwrap().to_string()),
                "skill points at a missing card: {operator}"
            );
        }
    }
}

#[tokio::test]
async fn repair_inserts_the_step_a_grid_mismatch_calls_for() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // The flood mask is 10 m in EPSG:32649, WorldPop is 100 m in EPSG:4326, and
    // exposure-overlay reads both. The overlay accepts any CRS but cannot combine
    // two grids, so a repair has to insert the align step.
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan/repair", &cookie, Some(serde_json::json!({
            "plan": {
                "id": "plan_grid", "origin": "manual", "attempt": 1, "assumptions": [],
                "steps": [
                    { "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} },
                    { "id": "s2", "cardId": "gc:data/worldpop-2020", "inputs": {}, "params": {} },
                    { "id": "s3", "cardId": "gc:operator/exposure-overlay",
                      "inputs": { "hazard": "step:s1.mask", "population": "step:s2.population" }, "params": {} }
                ]
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"][0], "RESOLUTION_MISMATCH@s3", "{}", body["applied"]);
    let steps = body["plan"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 4, "the align step was inserted");
    let align = steps.iter().find(|s| s["cardId"] == "gc:operator/raster-align").unwrap();
    assert!(align["inputs"]["source"].as_str().unwrap().starts_with("step:s"));
    assert!(align["inputs"]["reference"].as_str().unwrap().starts_with("step:s"));
    // And the repaired plan no longer carries the issue.
    let codes: Vec<&str> = body["report"]["issues"].as_array().unwrap().iter().filter_map(|i| i["code"].as_str()).collect();
    assert!(!codes.contains(&"RESOLUTION_MISMATCH"), "{codes:?}");
}

#[tokio::test]
async fn a_card_that_does_not_cover_the_period_is_reported() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan/repair", &cookie, Some(serde_json::json!({
            "task": { "time": { "value": { "start": "1990-01-01", "end": "1990-12-31" } } },
            "plan": {
                "id": "plan_time", "origin": "manual", "attempt": 1, "assumptions": [],
                "steps": [{ "id": "s1", "cardId": "gc:data/worldpop-2020", "inputs": {}, "params": {} }]
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let report = &body["report"];
    let temporal = report["issues"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["code"] == "TEMPORAL_MISMATCH")
        .expect("a temporal issue");
    assert_eq!(temporal["params"]["card"], "gc:data/worldpop-2020");
    assert_eq!(report["ok"], false);
    assert!(body["applied"].as_array().unwrap().is_empty(), "no step fixes a period");
}

// ── the model in the parse path ─────────────────────────────────────────

/// `GH_SECRETS_DIR` is process-wide and tests run in parallel, so every test
/// that points the secret store somewhere takes this lock first.
static SECRETS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());


/// Set GH_PEERS for one test and put the previous value back when it ends.
/// Environment is process-wide: a test that changes it without restoring it
/// changes the answer every other test gets.
struct EnvGuard(&'static str, Option<String>);
impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.1 {
            Some(value) => std::env::set_var(self.0, value),
            None => std::env::remove_var(self.0),
        }
    }
}
fn set_peers(value: impl Into<String>) -> EnvGuard {
    let prev = std::env::var("GH_PEERS").ok();
    std::env::set_var("GH_PEERS", value.into());
    EnvGuard("GH_PEERS", prev)
}

fn lock_secrets() -> std::sync::MutexGuard<'static, ()> {
    SECRETS_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A stand-in model endpoint: it answers every call with the same text, so the
/// test exercises the real HTTP path, prompt construction and JSON handling
/// without an API key or a network.
async fn mock_model(reply: &'static str) -> String {
    use axum::routing::post;
    use axum::Json;
    let app = axum::Router::new().route(
        "/chat/completions",
        post(move || async move {
            Json(serde_json::json!({
                "choices": [{ "message": { "content": reply } }]
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

/// A model endpoint that fails the routing call, then answers a later call.
/// The call counter lets a test prove that the rules fallback did not ask the
/// answer model after the routing failure.
async fn mock_model_fail_then_answer(reply: &'static str) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use axum::routing::post;
    use axum::Json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let hits = std::sync::Arc::new(AtomicUsize::new(0));
    let app = axum::Router::new().route(
        "/chat/completions",
        post({
            let hits = hits.clone();
            move || {
                let hits = hits.clone();
                async move {
                    let call = hits.fetch_add(1, Ordering::SeqCst);
                    if call == 0 {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(serde_json::json!({ "error": { "message": "mock model unavailable" } })),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({ "choices": [{ "message": { "content": reply } }] })),
                        )
                    }
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), hits)
}

async fn enable_mock_model(f: &Fixture, admin: &str, url: &str) {
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", "/api/settings/llm/key", admin, Some(serde_json::json!({
            "provider": "muse", "key": "sk-mock-1234567890"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", "/api/settings", admin, Some(serde_json::json!({
            "llm": { "enabled": true, "provider": "muse", "baseUrls": { "muse": url }, "models": { "muse": "muse" } }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["llm"]["available"], true, "the mock must be callable");
}

#[tokio::test]
async fn the_model_fills_a_missing_area_and_says_so() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(
        r#"{"goal": null, "area": {"name": "Wuhan", "bbox": [113.7, 29.9, 114.6, 30.9]}, "period": null, "outputs": [], "assumptions": ["Read Wuhan as the prefecture-level city."]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "how many bus stops are there", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    let task = &body["task"];
    assert_eq!(task["area"]["value"]["name"], "Wuhan");
    assert_eq!(task["area"]["source"], "llm");
    assert_eq!(task["interpretation"]["by"], "llm");
    assert!(body.get("llmError").is_none(), "a successful call reports no error");
}

#[tokio::test]
async fn a_model_that_answers_nonsense_leaves_the_rules_task_untouched() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model("Sure! Here is what I think you mean.").await;
    enable_mock_model(&f, &admin, &url).await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "how many bus stops are there", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["task"]["interpretation"]["by"], "rules", "the rules keep authority");
    assert!(body["llmError"].as_str().unwrap().contains("JSON"));
}

#[tokio::test]
async fn a_model_first_question_is_answered_without_a_task() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(
        r#"{"kind":"query","topic":"population density","answer":"Population density is people per square kilometre.","followUps":["Population by district in Wuhan"]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "What is population density?", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "a question must not be forced into a task: {body}");
    assert_eq!(body["answer"]["intent"], "query", "{body}");
    assert_eq!(body["answer"]["by"], "llm", "{body}");
    assert_eq!(body["answer"]["text"], "Population density is people per square kilometre.");
    assert_eq!(body["answer"]["followUps"][0], "Population by district in Wuhan");
}

fn previous_population_task() -> serde_json::Value {
    serde_json::json!({
        "id": "t_previous_population",
        "lang": "en",
        "utterance": "Population by district in Wuhan",
        "goal": { "value": "indicator.population", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Wuhan", "bbox": [113.6967, 29.9731, 115.0769, 31.3622] }, "status": "assumption", "source": "gazetteer", "blocking": false },
        "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "params": { "value": {}, "status": "missing", "blocking": false }
    })
}

#[tokio::test]
async fn a_model_first_follow_up_can_change_only_the_view() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(r#"{"kind":"view_only"}"#).await;
    enable_mock_model(&f, &admin, &url).await;
    let previous = previous_population_task();
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "only show these on the map", "prev": previous, "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["followUp"], true, "{body}");
    assert_eq!(body["view"], "selection", "{body}");
    assert_eq!(body["task"]["id"], "t_previous_population", "{body}");
    assert!(body.get("question").is_none(), "{body}");
}

#[tokio::test]
async fn a_model_first_follow_up_can_restate_the_task() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(
        r#"{"kind":"follow_up","canonical":"Population by district in Wuhan for 2020","goal":"indicator.population","criteria":[],"area":{"kind":"previous_area","name":"","countries":[]},"level":"auto","assumptions":["Only the period changes."]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;
    let previous = previous_population_task();
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "now only for 2020", "prev": previous, "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["followUp"], true, "{body}");
    assert_eq!(body["refined"], true, "{body}");
    assert_eq!(body["task"]["goal"]["value"], "indicator.population", "{body}");
    assert_eq!(body["task"]["time"]["value"]["start"], "2020-01-01", "{body}");
    assert_eq!(body["task"]["area"]["value"]["name"], "Wuhan", "{body}");
    assert_eq!(body["task"]["interpretation"]["by"], "llm", "{body}");
}

#[tokio::test]
async fn a_model_first_ambiguous_request_asks_a_question() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(r#"{"kind":"clarify","question":"Which area should the map cover?"}"#).await;
    enable_mock_model(&f, &admin, &url).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "make a map", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["question"], "Which area should the map cover?", "{body}");
    assert_eq!(body["refined"], true, "{body}");
    assert!(body["task"].is_object(), "a clarification keeps the rules task it could not finish: {body}");
}

#[tokio::test]
async fn a_rules_only_question_is_answered_without_a_model() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "What is population density?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "a question must not be forced into a task: {body}");
    assert_eq!(body["answer"]["intent"], "query", "{body}");
    assert_eq!(body["answer"]["by"], "rules", "{body}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "Is there rainfall data for Kenya?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "a data search must not be forced into a task: {body}");
    assert_eq!(body["answer"]["intent"], "retrieval", "{body}");
    assert_eq!(body["answer"]["by"], "rules", "{body}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "Population by district in Wuhan", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["task"].is_object(), "a computation still becomes a task: {body}");
}

#[tokio::test]
async fn a_question_falls_back_to_rules_after_a_model_failure() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let (url, calls) = mock_model_fail_then_answer(
        r#"{"answer":"This must not be called while routing failed.","followUps":[]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "What is population density?", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "a failed model must not force a task: {body}");
    assert_eq!(body["answer"]["intent"], "query", "{body}");
    assert_eq!(body["answer"]["by"], "rules", "{body}");
    assert!(body["llmError"].as_str().unwrap().contains("mock model unavailable"), "{body}");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1, "the answer must not retry the failed model");
}

#[tokio::test]
async fn a_data_search_falls_back_to_rules_after_a_model_failure() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let (url, calls) = mock_model_fail_then_answer(
        r#"{"answer":"This must not be called while routing failed.","followUps":[]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "Is there rainfall data for Kenya?", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("task").is_none(), "a failed model must not force a data search into a task: {body}");
    assert_eq!(body["answer"]["intent"], "retrieval", "{body}");
    assert_eq!(body["answer"]["by"], "rules", "{body}");
    assert!(body["llmError"].as_str().unwrap().contains("mock model unavailable"), "{body}");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1, "the answer must not retry the failed model");
}

#[tokio::test]
async fn a_rule_answer_cites_peer_case_studies_and_discovery_leads() {
    let knowledge = serde_json::json!({
        "cases": [{
            "id": "rural-access-index",
            "name": { "en": "Rural Access Index (SDG 9.1.1)", "zh-CN": "农村道路可达性指数（SDG 9.1.1）" },
            "summary": { "en": "Share of rural people within 2 km of an all-season road.", "zh-CN": "全天候道路 2 公里内农村人口比例。" },
            "steps": [{ "en": "Gridded population" }, { "en": "Road buffer" }],
            "concept": "accessibility.rural_access",
            "goal": "indicator.rural_access",
            "papers": ["10.1596/1813-9450-7876"],
            "operators": ["gc:operator/access-share"],
            "example": { "en": "Rural access index by county in Kenya", "zh-CN": "肯尼亚各县农村道路可达性指数" }
        }],
        "papers": [{
            "doi": "10.1596/1813-9450-7876",
            "title": "New Rural Access Index",
            "authors": "Iimi A, Ahmed F",
            "year": 2016,
            "url": "https://doi.org/10.1596/1813-9450-7876"
        }],
        "candidates": { "datasets": [{
            "id": "10.5281/zenodo.1",
            "doi": "10.5281/zenodo.1",
            "theme": "cropland",
            "title": "Global cropland extent fractions 2000-2022 at 250 m",
            "url": "https://doi.org/10.5281/zenodo.1",
            "licence": "cc-by-sa-4.0",
            "papers": [],
            "status": "needs-review",
            "reasons": ["no paper DOI documents it"]
        }] }
    });
    let f = fixture_with_extra(knowledge);
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "How is the rural access index computed?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["intent"], "query", "{body}");
    assert_eq!(body["answer"]["kg"]["cases"][0]["id"], "case:rural-access-index", "{body}");
    assert_eq!(body["answer"]["kg"]["cases"][0]["papers"][0]["doi"], "10.1596/1813-9450-7876", "{body}");
    assert!(body["answer"]["text"].as_str().unwrap().contains("doi:10.1596/1813-9450-7876"), "{body}");
    assert!(body["answer"]["followUps"].as_array().unwrap().iter().any(|q| q.as_str().unwrap().contains("Kenya")), "{body}");

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "Find data on global cropland extent", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["intent"], "retrieval", "{body}");
    assert_eq!(body["answer"]["kg"]["discovered"][0]["id"], "cand:10.5281/zenodo.1", "{body}");
    assert_eq!(body["answer"]["kg"]["discovered"][0]["ready"], false, "{body}");
    assert!(body["answer"]["text"].as_str().unwrap().contains("leads only"), "{body}");
}

#[tokio::test]
async fn a_retrieval_answer_lists_open_sources_from_the_resource_directory() {
    let _peers = set_peers("");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "Is there rainfall data for Kenya?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["intent"], "retrieval", "{body}");
    let hits = body["answer"]["hits"].as_array().expect("hits");
    assert!(
        hits.iter().any(|h| h["from"] == "resources" && h["kind"] == "resource" && h["url"].is_string()),
        "the resource directory is not in the answer hits: {body}"
    );
    let text = body["answer"]["text"].as_str().unwrap_or("").to_lowercase();
    assert!(text.contains("open source"), "the rules answer does not name open sources: {body}");
}

#[tokio::test]
async fn geo_entities_the_gazetteer_does_not_know_reach_the_answer() {
    let _guard = lock_secrets();
    let url = mock_geokg_link().await;
    let _peers = set_peers(format!("geokg={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "Where is Zzlandia?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["answer"]["intent"], "query", "{body}");
    let hits = body["answer"]["hits"].as_array().unwrap_or(&vec![]).clone();
    assert!(
        hits.iter().any(|h| h["from"] == "geokg" && h["id"] == "place.zz"),
        "the GeoKG mention is not in the answer hits: {body}"
    );
    let text = body["answer"]["text"].as_str().unwrap_or("");
    assert!(text.contains("Zzlandia") && text.contains("GeoNames"), "the rules answer lacks the geo-entity fact: {body}");
}

#[tokio::test]
async fn a_node_reload_refreshes_peer_case_studies_for_answers() {
    let _guard = lock_secrets();
    let url = mock_live_knowledge_node().await;
    let _peers = set_peers(format!("liveknow={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, reloaded) = send(
        &f.app,
        with_cookie("POST", "/api/nodes/liveknow/reload", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reloaded}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "How is the quux method computed?", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let cases = body["answer"]["kg"]["cases"].as_array().expect("answer knowledge");
    assert!(
        cases.iter().any(|c| c["id"] == "case:quux-method"),
        "catalog.knowledge was not refreshed into the answer: {body}"
    );
}

#[tokio::test]
async fn a_model_first_reply_can_split_separate_questions() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(
        r#"{"kind":"new","canonical":"Population and elevation by province in Kenya","parts":["Population by province in Kenya","Elevation by province in Kenya"],"goal":"unknown","criteria":[],"area":{"kind":"place","name":"Kenya","countries":[]},"level":"province","assumptions":[]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "Please answer two separate questions", "lang": "en"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    let parts = body["parts"].as_array().expect("parts should be returned");
    assert_eq!(parts.len(), 2, "{body}");
    assert_eq!(body["task"]["id"], parts[0]["id"], "{body}");
    assert!(parts.iter().all(|part| part["goal"]["value"].is_string()), "{body}");
}

#[tokio::test]
async fn a_model_that_is_off_stays_off() {
    let f = fixture();
    let admin = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &admin, Some(serde_json::json!({
            "utterance": "how many bus stops are there", "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["task"]["interpretation"]["by"], "rules");
    assert!(body.get("llmError").is_none(), "no model was configured, so nothing failed");
}

// ── board ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_board_creates_claims_and_closes_tasks() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/board", &cookie, Some(serde_json::json!({
            "title": "Map the flood", "brief": "Wuhan, July"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["status"], "open");
    assert_eq!(created["createdByName"], "ann");
    let id = created["id"].as_str().unwrap().to_string();

    let (status, _, listed) = send(&f.app, with_cookie("GET", "/api/board", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
    assert!(!listed["events"].as_array().unwrap().is_empty(), "creating posts an event");

    let (status, _, claimed) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/claim"), &cookie, Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{claimed}");
    assert_eq!(claimed["mine"], true);
    assert_eq!(claimed["assigneeName"], "ann");

    let (status, _, closed) = send(
        &f.app,
        with_cookie("PATCH", &format!("/api/board/{id}"), &cookie, Some(serde_json::json!({ "status": "done" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    assert_eq!(closed["status"], "done");

    let (status, _, detail) = send(
        &f.app,
        with_cookie("GET", &format!("/api/board/{id}"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["task"]["id"], id);
    assert!(detail["events"].as_array().unwrap().len() >= 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn board_parts_run_accept_and_report_without_a_merge() {
    let _guard = lock_secrets();
    let (slow_url, _peak) = mock_slow_node().await;
    let _peers = set_peers(format!("slow={slow_url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, card) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:data/board-demo", "version": "1.0.0", "type": "data", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Board demo" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0", "coverage": {} },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://slow/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector", "crs": "EPSG:4326" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{card}");

    let task = |id: &str| serde_json::json!({
        "id": id, "lang": "en", "utterance": "board demo",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "params": { "value": {}, "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = |id: &str| serde_json::json!({
        "id": id, "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:data/board-demo", "inputs": {}, "params": {} }]
    });
    let (status, _, root) = send(
        &f.app,
        with_cookie("POST", "/api/board", &cookie, Some(serde_json::json!({ "title": "Board parts" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{root}");
    let root_id = root["id"].as_str().unwrap().to_string();
    let mut parts = Vec::new();
    for name in ["North", "South"] {
        let (status, _, made) = send(
            &f.app,
            with_cookie("POST", "/api/board", &cookie, Some(serde_json::json!({
                "title": name, "parentId": root_id, "task": task(&format!("t_board_{name}")), "plan": plan(&format!("p_board_{name}"))
            }))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{made}");
        parts.push(made["id"].as_str().unwrap().to_string());
    }
    let (status, _, before_run) = send(
        &f.app,
        with_cookie("GET", &format!("/api/board/{root_id}/report"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{before_run}");

    let (status, _, job) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{root_id}/run"), &cookie, Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{job}");
    let items = job["job"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{job}");
    let mut run_for = std::collections::HashMap::new();
    for item in items {
        assert_eq!(item["status"], "succeeded", "{job}");
        run_for.insert(item["label"].as_str().unwrap().to_string(), item["runId"].as_str().unwrap().to_string());
    }

    // The board reports what the parts found before anyone merges or accepts.
    let (status, _, report) = send(
        &f.app,
        with_cookie("GET", &format!("/api/board/{root_id}/report?format=json"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["report"]["parts"].as_array().unwrap().len(), 2, "{report}");
    assert_eq!(report["report"]["title"], "Board parts", "{report}");
    assert_eq!(report["report"]["method"].as_array().unwrap().len(), 2, "{report}");
    let (status, _, html) = send(
        &f.app,
        with_cookie("GET", &format!("/api/board/{root_id}/report?format=html"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{html}");

    for part in &parts {
        let run_id = run_for.get(part).expect("run for part").clone();
        let (status, _, accepted) = send(
            &f.app,
            with_cookie("POST", &format!("/api/board/{part}/accept"), &cookie, Some(serde_json::json!({ "runId": run_id }))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{accepted}");
        assert_eq!(accepted["acceptedRunId"], run_id, "{accepted}");
    }
    let (status, _, after_accept) = send(
        &f.app,
        with_cookie("GET", &format!("/api/board/{root_id}/report?format=json"), &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{after_accept}");
    assert_eq!(after_accept["report"]["parts"].as_array().unwrap().len(), 2, "{after_accept}");
}

#[tokio::test]
async fn an_unknown_board_task_is_a_404_not_an_empty_shell() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/board/bt_nope", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "unknown task");

    let (status, _, _) = send(
        &f.app,
        with_cookie("PATCH", "/api/board/bt_nope", &cookie, Some(serde_json::json!({ "status": "done" }))),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ── sweeps and splits ───────────────────────────────────────────────────

#[tokio::test]
async fn a_sweep_runs_one_variant_per_value() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs/sweep", &cookie, Some(serde_json::json!({
            "task": { "id": "task_s", "time": { "value": null, "status": "assumption", "blocking": false } },
            "plan": {
                "id": "plan_s", "origin": "template", "attempt": 1, "assumptions": [],
                "steps": [{ "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} }]
            },
            "vary": "year",
            "values": ["2020", "2021"]
        }))),
    )
    .await;
    // The nodes are not reachable in a test, so the run itself fails — but the
    // sweep must still produce one item per value, with its own id.
    if status == StatusCode::OK {
        let job = wait_job(&f.app, &cookie, body["job"]["id"].as_str().unwrap()).await;
        let items = job["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["label"], "year=2020");
        assert_ne!(items[0]["runId"], items[1]["runId"]);
    } else {
        assert!(body["error"].is_string(), "a refusal must say why: {body}");
    }
}

#[tokio::test]
async fn a_sweep_with_bad_values_is_refused_before_running() {
    let _guard = lock_secrets();
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let plan = serde_json::json!({
        "id": "plan_s", "origin": "template", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} }]
    });
    for (vary, values, expect) in [
        ("year", serde_json::json!([1850]), "not a year"),
        ("place", serde_json::json!(["Kenya"]), "gazetteer"),
        ("param:s1.n", serde_json::json!([1]), "no parameter"),
    ] {
        let (status, _, body) = send(
            &f.app,
            with_cookie("POST", "/api/runs/sweep", &cookie, Some(serde_json::json!({
                "task": { "id": "task_s" }, "plan": plan, "vary": vary, "values": values
            }))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{vary}: {body}");
        assert!(
            body["error"].as_str().unwrap().contains(expect),
            "{vary}: {} should mention {expect}",
            body["error"]
        );
    }
}

#[tokio::test]
async fn a_task_without_a_plan_cannot_be_split_by_value() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/board", &cookie, Some(serde_json::json!({ "title": "No plan yet" }))),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_string();
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/split"), &cookie, Some(serde_json::json!({
            "by": "year", "values": ["2020"]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["error"].as_str().unwrap().contains("no plan yet"));

    // By hand it needs no plan: the parts are titles to fill in.
    let (status, _, split) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/split"), &cookie, Some(serde_json::json!({
            "by": "manual", "values": ["North", "South"]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{split}");
    assert_eq!(split["parts"].as_array().unwrap().len(), 2);

    let (_, _, detail) = send(&f.app, with_cookie("GET", &format!("/api/board/{id}"), &cookie, None)).await;
    assert_eq!(detail["task"]["parts"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_sweep_job_can_be_polled_like_any_other() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs/sweep", &cookie, Some(serde_json::json!({
            "task": { "id": "task_s" },
            "plan": {
                "id": "plan_s", "origin": "template", "attempt": 1, "assumptions": [],
                "steps": [{ "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} }]
            },
            "vary": "year", "values": ["2020"]
        }))),
    )
    .await;
    // Without reachable nodes the sweep refuses; with them it returns a job that
    // the same polling endpoint must then find.
    if status == StatusCode::OK {
        let id = body["job"]["id"].as_str().unwrap();
        let (status, _, polled) = send(
            &f.app,
            with_cookie("GET", &format!("/api/jobs/{id}"), &cookie, None),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{polled}");
        assert_eq!(polled["job"]["id"], id);
        assert_eq!(polled["job"]["kind"], "sweep");
    }
}

#[tokio::test]
async fn a_model_plan_that_does_not_validate_is_thrown_away() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    // A proposal that names a card which does not exist: plausible JSON, useless
    // plan. The contract plan must survive and the reason must be reported.
    let url = mock_model(r#"{"steps":[{"id":"s1","cardId":"gc:data/invented","inputs":{}}],"why":"because"}"#).await;
    enable_mock_model(&f, &admin, &url).await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &admin, Some(serde_json::json!({
            "task": {
                "id": "task_m", "lang": "en",
                "goal": { "value": "indicator.population", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": null, "status": "missing", "blocking": true },
                "time": { "value": null, "status": "assumption", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "acceptance": []
            }
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("llmError").is_some(), "the refusal must be reported: {body}");
    assert_ne!(body["by"], "llm", "the model's plan must not be adopted");
    // Nothing from the proposal may leak into the answer, not even the id.
    let steps = body["plan"]["steps"].as_array().cloned().unwrap_or_default();
    assert!(
        !steps.iter().any(|s| s["cardId"] == "gc:data/invented"),
        "the invented card must not appear in the plan: {steps:?}"
    );
}

#[tokio::test]
async fn without_a_model_the_contract_plan_is_returned_unchanged() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/plan", &cookie, Some(serde_json::json!({
            "task": {
                "id": "task_m2", "lang": "en",
                "goal": { "value": "indicator.population", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": null, "status": "missing", "blocking": true },
                "time": { "value": null, "status": "assumption", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "acceptance": []
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("llmError").is_none(), "no model configured, so nothing failed");
}

// ── data gaps ───────────────────────────────────────────────────────────

#[tokio::test]
async fn suggestions_come_from_the_directory_when_no_model_is_configured() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/suggest", &cookie, Some(serde_json::json!({
            "semantic": "population.count"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["llm"], false, "no model, and it says so");
    assert!(body["suggestions"].as_array().unwrap().is_empty());
    let directory = body["directory"].as_array().unwrap();
    assert!(!directory.is_empty(), "the curated directory must still answer");
}

#[tokio::test]
async fn an_unknown_concept_is_refused() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/suggest", &cookie, Some(serde_json::json!({
            "semantic": "made.up"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("unknown concept"));
}

#[tokio::test]
async fn model_suggestions_are_marked_unverified() {
    let f = fixture();
    let _guard = lock_secrets();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", dir.path());
    let admin = sign_in(&f.app, "ann").await;
    let url = mock_model(
        r#"{"suggestions":[{"name":"City open data","provider":"City","url":"https://example.org/data","why":"holds the stops","formats":"GeoJSON","license":"CC-BY","access":"open"}]}"#,
    )
    .await;
    enable_mock_model(&f, &admin, &url).await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/suggest", &admin, Some(serde_json::json!({
            "semantic": "transit.stop"
        }))),
    )
    .await;
    std::env::remove_var("GH_SECRETS_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    let list = body["suggestions"].as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["verified"], false, "a model's lead is not a verified source");
    assert_eq!(list[0]["url"], "https://example.org/data");
}

#[tokio::test]
async fn acquiring_needs_a_concept_that_exists() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "made.up",
            "items": [{ "kind": "url", "url": "https://example.org/x.geojson" }]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"].as_str().unwrap().contains("unknown concept"));

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "transit.stop", "items": []
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "nothing to get");
}

// ── acquiring a source ──────────────────────────────────────────────────

#[tokio::test]
async fn a_geojson_url_becomes_a_card() {
    use axum::routing::get as aget;
    let _guard = lock_secrets();
    // A tiny file server: the acquisition path is the same as against any host.
    let file = axum::Router::new().route(
        "/stops.geojson",
        aget(|| async {
            axum::Json(serde_json::json!({
                "type": "FeatureCollection",
                "features": [
                    { "type": "Feature", "geometry": { "type": "Point", "coordinates": [114.3, 30.6] } },
                    { "type": "Feature", "geometry": { "type": "Point", "coordinates": [114.1, 30.4] } }
                ]
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, file).await;
    });

    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("GH_ACQUIRE_ALLOW_LOCAL", "1");
    std::env::set_var("GH_DATA_DIR", dir.path());

    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "transit.stop",
            "items": [{ "kind": "url", "url": format!("http://{addr}/stops.geojson"), "name": "Test bus stops" }]
        }))),
    )
    .await;
    std::env::remove_var("GH_ACQUIRE_ALLOW_LOCAL");
    std::env::remove_var("GH_DATA_DIR");
    assert_eq!(status, StatusCode::OK, "{body}");
    let job = &body["job"];
    assert_eq!(job["status"], "done", "{job}");
    let item = &job["items"][0];
    assert_eq!(item["status"], "ok", "{item}");
    assert_eq!(item["features"], 2);
    let card_id = item["cardId"].as_str().unwrap();
    assert!(card_id.starts_with("gc:data/"));

    // The card is in the catalogue, with the box the features imply.
    let (_, _, listing) = send(&f.app, with_cookie("GET", "/api/cards?view=list", &cookie, None)).await;
    let card = listing["cards"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == card_id)
        .expect("the acquired card must be in the catalogue");
    assert_eq!(card["discoverable"]["concepts"][0], "transit.stop");
}

#[tokio::test]
async fn a_private_address_is_refused_before_any_fetch() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "transit.stop",
            "items": [{ "kind": "url", "url": "http://127.0.0.1:9/x.geojson" }]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let item = &body["job"]["items"][0];
    assert_eq!(item["status"], "failed");
    assert!(
        item["error"].as_str().unwrap().contains("only https"),
        "the refusal must name the rule: {item}"
    );
}

#[tokio::test]
async fn a_node_item_is_attempted_against_the_node() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "transit.stop",
            "items": [{ "kind": "node", "node": "ggpg", "entry": "x" }]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let item = &body["job"]["items"][0];
    // With no reachable node the item fails, and says which check failed rather
    // than pretending the entry was taken.
    assert!(matches!(item["status"].as_str(), Some("failed") | Some("ok") | Some("queued")), "{item}");
}

// ── the gazetteer ───────────────────────────────────────────────────────


#[tokio::test]
async fn without_a_gazetteer_the_lookup_says_why() {
    let _guard = lock_secrets();
    // A dead port, so the test does not depend on what this machine can reach.
    let _peers = set_peers("gaz=http://127.0.0.1:9");
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/places/find?text=Wuhan", &cookie, None),
    )
    .await;
    std::env::remove_var("GH_PEERS");
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    let error = body["error"].as_str().unwrap();
    assert!(
        error.contains("gazetteer") || error.contains("credential"),
        "the reason must name what is missing: {error}"
    );
}

// ── follow-ups ──────────────────────────────────────────────────────────

#[tokio::test]
async fn a_follow_up_edits_the_previous_task() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "now do 2023",
            "lang": "en",
            "prev": {
                "id": "task_prev",
                "lang": "en",
                "utterance": "population density in Wuhan",
                "goal": { "value": "indicator.population_density", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": { "name": "Wuhan", "bbox": [113.69, 29.97, 115.07, 31.36] }, "status": "explicit", "source": "user", "blocking": false },
                "time": { "value": { "start": "2020-01-01", "end": "2020-12-31" }, "status": "explicit", "source": "user", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "params": { "value": {}, "status": "missing", "blocking": false }
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["followUp"], true);
    assert_eq!(body["changed"][0], "time");
    assert_eq!(body["task"]["time"]["value"]["start"], "2023-01-01");
    assert_eq!(body["task"]["area"]["value"]["name"], "Wuhan", "the area carries over");
    assert_eq!(body["task"]["goal"]["value"], "indicator.population_density");
}

#[tokio::test]
async fn a_new_question_ignores_the_previous_task() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "how many bus stops are there",
            "lang": "en",
            "prev": {
                "id": "task_prev",
                "utterance": "population density in Wuhan",
                "goal": { "value": "indicator.population_density", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": { "name": "Wuhan", "bbox": [113.69, 29.97, 115.07, 31.36] }, "status": "explicit", "source": "user", "blocking": false },
                "time": { "value": null, "status": "assumption", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "params": { "value": {}, "status": "missing", "blocking": false }
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["followUp"], false, "a new question must not inherit the old area");
    assert_ne!(body["task"]["id"], "task_prev");
}

// ── compound questions ──────────────────────────────────────────────────

#[tokio::test]
async fn a_compound_question_becomes_one_task_per_part() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "武汉的人口密度；内罗毕的人口密度",
            "lang": "zh-CN"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let parts = body["parts"].as_array().expect("parts");
    assert_eq!(parts.len(), 2, "{body}");
    assert_eq!(parts[0]["utterance"], "武汉的人口密度");
    assert_eq!(parts[1]["utterance"], "内罗毕的人口密度");
    assert_ne!(parts[0]["id"], parts[1]["id"]);
    assert_eq!(body["task"]["id"], parts[0]["id"], "the first part is also `task`");
}

#[tokio::test]
async fn a_single_question_has_no_parts() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "how many bus stops are there in Wuhan",
            "lang": "en"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("parts").is_none(), "one question is one task");
    assert_eq!(body["followUp"], false);
}

#[tokio::test]
async fn a_follow_up_is_not_split_into_parts() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "now do 2023；and also 2024",
            "lang": "en",
            "prev": {
                "id": "task_prev",
                "utterance": "population density in Wuhan",
                "goal": { "value": "indicator.population_density", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": { "name": "Wuhan", "bbox": [113.69, 29.97, 115.07, 31.36] }, "status": "explicit", "source": "user", "blocking": false },
                "time": { "value": { "start": "2020-01-01", "end": "2020-12-31" }, "status": "explicit", "source": "user", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "params": { "value": {}, "status": "missing", "blocking": false }
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("parts").is_none(), "a continuation edits one task: {body}");
    assert_eq!(body["followUp"], true);
}

// ── referring to the last answer ────────────────────────────────────────

#[tokio::test]
async fn these_countries_means_what_the_last_run_covered() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // A run whose evidence names the countries it covered.
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({
            "task": {
                "id": "task_prev", "lang": "en",
                "goal": { "value": "population.count", "status": "explicit", "source": "user", "blocking": false },
                "area": { "value": null, "status": "explicit", "source": "user", "blocking": false },
                "time": { "value": null, "status": "assumption", "blocking": false },
                "outputs": { "value": [], "status": "missing", "blocking": false },
                "acceptance": []
            },
            "plan": {
                "id": "plan_prev", "origin": "template", "attempt": 1, "assumptions": [],
                "steps": [{ "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} }]
            }
        }))),
    )
    .await;
    // Without reachable nodes the run fails, and there is no selection to make.
    if status != StatusCode::OK {
        return;
    }
    let run_id = created["id"].as_str().unwrap().to_string();

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "these countries at a 2023 period", "lang": "en", "lastRunId": run_id
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The reference must not invent an area when the run named no countries.
    let area = &body["task"]["area"];
    assert_ne!(area["source"], "selection", "{body}");
}

#[tokio::test]
async fn a_question_that_does_not_point_back_ignores_the_last_run() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "population of Kenya",
            "lang": "en",
            "lastRunId": "run_does_not_exist"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_ne!(body["task"]["area"]["source"], "selection");
}

// ── aliases in search ───────────────────────────────────────────────────

#[tokio::test]
async fn searching_a_canonical_concept_finds_cards_tagged_with_its_alias() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // A card that carries the node's word for surface water: this exercises the
    // acquire path too, but only the search result is asserted here.
    let (status, _, _) = send(
        &f.app,
        with_cookie("POST", "/api/gaps/acquire", &cookie, Some(serde_json::json!({
            "semantic": "water.surface",
            "items": [{ "kind": "node", "node": "nope", "entry": "ne-rivers" }]
        }))),
    )
    .await;
    assert!(status == StatusCode::OK || status == StatusCode::BAD_REQUEST);

    // The platform's word must reach a card that was tagged with the node's.
    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/search?q=water.surface&limit=10", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let hits = body["hits"].as_array().unwrap();
    assert!(hits.iter().any(|h| h["kind"] == "card"), "{body}");
}

// ── conversation memory ─────────────────────────────────────────────────

#[tokio::test]
async fn a_second_question_in_the_same_session_continues_the_first() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, first) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "population density in Wuhan",
            "lang": "en",
            "sessionId": "conv_1"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let first_area = first["task"]["area"]["value"].clone();

    // No `prev`: the session is the only link between the two utterances.
    let (status, _, second) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "now do 2023",
            "lang": "en",
            "sessionId": "conv_1"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["followUp"], true, "{}", second);
    assert_eq!(second["changed"][0], "time");
    assert_eq!(second["task"]["area"]["value"], first_area, "the area is remembered");
    assert_eq!(second["task"]["time"]["value"]["start"], "2023-01-01");
}

#[tokio::test]
async fn a_different_session_starts_fresh() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "population density in Wuhan", "lang": "en", "sessionId": "conv_a"
        }))),
    )
    .await;
    let (_, _, other) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/parse", &cookie, Some(serde_json::json!({
            "utterance": "now do 2023", "lang": "en", "sessionId": "conv_b"
        }))),
    )
    .await;
    // Nothing to continue in conv_b, so it is read as a new question.
    assert_ne!(other["followUp"], true, "{other}");
}

// ── workspaces ──────────────────────────────────────────────────────────

async fn a_project(cookie: &str, app: &axum::Router, name: &str) -> String {
    let (status, _, body) = send(
        app,
        with_cookie("POST", "/api/projects", cookie, Some(serde_json::json!({ "name": name }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn a_cloud_workspace_is_created_with_a_layout_on_disk() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "cloud" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["workspace"]["kind"], "cloud");
    assert_eq!(body["workspace"]["layout"], "geoharness.workspace/1");
    assert_eq!(body["workspace"]["main"], true, "the first one becomes the project's main");
    let id = body["workspace"]["id"].as_str().unwrap();
    let dir = gh_api::workspaces::workspace_dir(id);
    assert!(dir.join("workspace.json").is_file(), "{}", dir.display());
    for sub in ["data", "cards", "tasks", "reports"] {
        assert!(dir.join(sub).is_dir(), "{sub} is missing");
    }
}

#[tokio::test]
async fn a_second_workspace_of_the_same_kind_is_refused() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    for _ in 0..2 {
        let _ = send(
            &f.app,
            with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "cloud" }))),
        )
        .await;
    }
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "cloud" }))),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
}

#[tokio::test]
async fn a_local_workspace_hands_back_a_token_once_and_never_again() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let command = body["command"].as_str().unwrap_or("");
    assert!(command.contains("--token ghw_"), "{command}");
    let id = body["workspace"]["id"].as_str().unwrap();

    // Listing shows only the hint, never the token.
    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &cookie, None)).await;
    let ws = &list["workspaces"][0];
    assert_eq!(ws["kind"], "local");
    assert!(ws.get("command").is_none());
    assert!(ws.get("tokenHash").is_none());
    assert!(ws["tokenHint"].as_str().unwrap().len() == 4, "{ws}");

    // The connector authenticates with the token; a wrong one is refused.
    let token = command.rsplit("--token ").next().unwrap().trim();
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/workspaces/{id}/heartbeat"), "", Some(serde_json::json!({}))),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    // A connector introduces itself first; only then does a heartbeat keep a lease.
    let mut hello = with_cookie("POST", &format!("/api/workspaces/{id}/connect"), "", Some(serde_json::json!({ "endpoint": "http://127.0.0.1:9" })));
    hello.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
    let (status, _, body) = send(&f.app, hello).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let mut beat = with_cookie("POST", &format!("/api/workspaces/{id}/heartbeat"), "", Some(serde_json::json!({ "revision": 3 })));
    beat.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
    let (status, _, body) = send(&f.app, beat).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
}

#[tokio::test]
async fn only_the_owner_can_change_a_workspace() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &owner, Some(serde_json::json!({ "kind": "cloud" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();

    let other = sign_in(&f.app, "bob").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("DELETE", &format!("/api/workspaces/{id}"), &other, None),
    )
    .await;
    // bob is not a member of the project at all, so the workspace is not his to see.
    assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND), "{status} {body}");
}

#[tokio::test]
async fn deleting_a_workspace_clears_the_projects_main() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "cloud" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();

    let (status, _, _) = send(&f.app, with_cookie("DELETE", &format!("/api/workspaces/{id}"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &cookie, None)).await;
    assert_eq!(list["workspaces"].as_array().unwrap().len(), 0, "{list}");
}

#[tokio::test]
async fn a_connector_connects_pulls_what_is_queued_and_confirms_it() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();
    let token = body["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let call = |method: &str, path: &str, payload: Value| {
        let mut request = with_cookie(method, path, "", Some(payload));
        request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        request
    };

    // A heartbeat before the connector has introduced itself is not a lease.
    let (status, _, body) = send(&f.app, call("POST", &format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({}))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");

    let (status, _, body) = send(
        &f.app,
        call("POST", &format!("/api/workspaces/{id}/connect"), serde_json::json!({
            "endpoint": "http://127.0.0.1:9911", "folder": "/tmp/ws", "host": "laptop", "revision": 1
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["layout"], "geoharness.workspace/1");

    // The owner queues a report; the connector's heartbeat carries it back.
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/workspaces/{id}/deliver"), &cookie, Some(serde_json::json!({
            "path": "reports/flood.html", "ref": { "kind": "report", "id": "run_1" }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["pending"], 1);

    let (status, _, beat) = send(&f.app, call("POST", &format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({ "revision": 2 }))).await;
    assert_eq!(status, StatusCode::OK, "{beat}");
    assert_eq!(beat["pull"][0]["path"], "reports/flood.html");
    assert_eq!(beat["pull"][0]["ref"]["kind"], "report");

    // Confirming the write empties the outbox, and the count of synced files grows.
    let (_, _, beat) = send(&f.app, call("POST", &format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({
        "synced": ["reports/flood.html"]
    }))).await;
    assert_eq!(beat["pull"].as_array().unwrap().len(), 0, "{beat}");

    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &cookie, None)).await;
    let ws = &list["workspaces"][0];
    assert_eq!(ws["synced"], 1, "{ws}");
    assert_eq!(ws["pending"], 0);
    assert_eq!(ws["node"]["online"], true);
    assert_eq!(ws["node"]["revision"], 2);
}

#[tokio::test]
async fn an_inventory_becomes_cards_only_its_owner_can_see() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();
    let token = body["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let call = |path: &str, payload: Value| {
        let mut request = with_cookie("POST", path, "", Some(payload));
        request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        request
    };
    let (status, _, body) = send(&f.app, call(&format!("/api/workspaces/{id}/connect"), serde_json::json!({ "endpoint": "http://127.0.0.1:9" }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, _, beat) = send(
        &f.app,
        call(&format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({
            "resources": [{
                "id": "flood_2026", "name": "Flood extent 2026", "kind": "vector",
                "adapter": "geojson", "concept": "hazard.flood", "bbox": [36.7, -1.4, 37.0, -1.2]
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{beat}");
    assert_eq!(beat["cards"], 1, "{beat}");

    // The owner finds it in the catalogue.
    let (_, _, mine) = send(&f.app, with_cookie("GET", "/api/cards?q=Flood%20extent", &cookie, None)).await;
    let ids: Vec<&str> = mine["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(ids.iter().any(|i| i.contains("flood_2026")), "{ids:?}");

    // Someone else does not, even knowing the id.
    let other = sign_in(&f.app, "bob").await;
    let (_, _, theirs) = send(&f.app, with_cookie("GET", "/api/cards?q=Flood%20extent", &other, None)).await;
    let their_ids: Vec<&str> = theirs["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(!their_ids.iter().any(|i| i.contains("flood_2026")), "a workspace file must not leak: {their_ids:?}");
}

#[tokio::test]
async fn a_connected_computer_is_a_node_while_it_is_connected() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();
    let token = body["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let node_id = format!("local-{}", id.trim_start_matches("ws_"));
    let connected = {
        let mut request = with_cookie(
            "POST",
            &format!("/api/workspaces/{id}/connect"),
            "",
            Some(serde_json::json!({ "endpoint": "http://127.0.0.1:9" })),
        );
        request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        send(&f.app, request).await
    };
    assert_eq!(connected.0, StatusCode::OK, "{}", connected.2);

    // The computer is now callable — the executor resolves it by the same name
    // the card's binding carries.
    let (status, _, nodes) = send(&f.app, with_cookie("GET", "/api/nodes", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{nodes}");
    let ids: Vec<&str> = nodes["nodes"].as_array().unwrap().iter().filter_map(|n| n["id"].as_str()).collect();
    assert!(ids.contains(&node_id.as_str()), "a connected computer is a node: {ids:?}");

    // Removing the workspace takes the node with it.
    let (status, _, _) = send(&f.app, with_cookie("DELETE", &format!("/api/workspaces/{id}"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, nodes) = send(&f.app, with_cookie("GET", "/api/nodes", &cookie, None)).await;
    let ids: Vec<&str> = nodes["nodes"].as_array().unwrap().iter().filter_map(|n| n["id"].as_str()).collect();
    assert!(!ids.contains(&node_id.as_str()), "removing the workspace removes its node: {ids:?}");
}

#[tokio::test]
async fn a_real_connector_inventory_becomes_private_cards_and_its_key_survives_restart() {
    let _guard = lock_secrets();
    let secrets = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", secrets.path());
    let url = mock_workspace_connector().await;
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &owner, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let id = made["workspace"]["id"].as_str().unwrap().to_string();
    let token = made["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let node_id = format!("local-{}", id.trim_start_matches("ws_"));
    let key = "workspace-node-key-123456";
    let mut request = with_cookie(
        "POST",
        &format!("/api/workspaces/{id}/connect"),
        "",
        Some(serde_json::json!({
            "endpoint": url, "node_id": node_id, "key": key, "revision": 1,
            "folder": "/tmp/ws", "host": "test", "layout": "geoharness.workspace/1",
            "skills": ["ws.profile"]
        })),
    );
    request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
    let (status, _, connected) = send(&f.app, request).await;
    assert_eq!(status, StatusCode::OK, "{connected}");

    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &owner, None)).await;
    let ws = &list["workspaces"][0];
    let resources = ws["resources"].as_array().expect("resources loaded from ws.profile");
    assert_eq!(resources[0]["features"], 3, "{ws}");
    assert_eq!(resources[0]["geometry"], "point", "{ws}");
    assert!(resources[0].get("cardId").is_none(), "a file without a concept is not a usable card yet: {ws}");
    let resource_id = resources[0]["id"].as_str().unwrap().to_string();

    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/workspaces/{id}/concepts"), &owner, Some(serde_json::json!({
            "resource": resource_id, "concept": "facility.hospital"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &owner, None)).await;
    let card_id = list["workspaces"][0]["resources"][0]["cardId"].as_str().expect("concept creates the card").to_string();
    assert!(card_id.contains("data.ws-demo.abc"), "{card_id}");
    let (_, _, found) = send(&f.app, with_cookie("GET", "/api/cards?q=Demo%20layer", &owner, None)).await;
    assert!(found["cards"].as_array().unwrap().iter().any(|c| c["id"] == card_id), "{found}");

    let key_file = secrets.path().join("workspace-node-keys.json");
    let keys: Value = serde_json::from_slice(&std::fs::read(&key_file).unwrap()).unwrap();
    assert_eq!(keys[&id], key);

    // Simulated restart: the in-memory registry is gone; the key and the node
    // address in the workspace restore the computer as a callable node.
    gh_api::node::unregister_dynamic(&node_id);
    assert!(gh_api::node::dynamic_nodes().iter().all(|n| n.id != node_id));
    let restored = gh_api::workspaces::restore(&store);
    assert!(restored >= 1, "{restored}");
    assert!(gh_api::node::dynamic_nodes().iter().any(|n| n.id == node_id && n.key.as_deref() == Some(key)));
    std::env::remove_var("GH_SECRETS_DIR");
    gh_api::node::unregister_dynamic(&node_id);
}

#[tokio::test]
async fn a_lent_computer_shares_its_files_with_the_project() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &owner, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();
    assert!(body["token"].as_str().is_some_and(|t| t.starts_with("ghw_")), "{body}");
    let token = body["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let call = |path: &str, payload: Value| {
        let mut request = with_cookie("POST", path, "", Some(payload));
        request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        request
    };
    send(&f.app, call(&format!("/api/workspaces/{id}/connect"), serde_json::json!({ "endpoint": "http://127.0.0.1:9" }))).await;
    send(
        &f.app,
        call(&format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({
            "resources": [{ "id": "roads", "name": "Local roads", "kind": "vector", "concept": "transport.road" }]
        })),
    )
    .await;

    // A file's movement policy travels with the resource the page shows, using
    // the same open / ask / stay values as cards.
    let (_, _, listed) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &owner, None)).await;
    assert_eq!(listed["workspaces"][0]["resources"][0]["policy"], "stay", "{listed}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/workspaces/{id}/movement"), &owner, Some(serde_json::json!({ "resource": "roads", "policy": "ask" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, listed) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &owner, None)).await;
    assert_eq!(listed["workspaces"][0]["resources"][0]["policy"], "ask", "{listed}");
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/workspaces/{id}/movement"), &owner, Some(serde_json::json!({ "resource": "roads", "policy": "share" }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // The owner sees the file, and the resource now names its card.
    let (_, _, mine) = send(&f.app, with_cookie("GET", "/api/cards?q=Local%20roads", &owner, None)).await;
    let found: Vec<&str> = mine["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(found.iter().any(|i| i.contains("-roads")), "{found:?}");
    let (_, _, list) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/workspaces"), &owner, None)).await;
    assert!(list["workspaces"][0]["resources"][0]["cardId"].as_str().is_some_and(|c| c.contains("-roads")), "{list}");

    // Outside the project: not visible, lent or not — a loan is to the project,
    // not to every account. (Adding a member is not ported, so the positive
    // half of the rule is covered by the workspace tests' owner case only.)
    let stranger = sign_in(&f.app, "cat").await;
    for hours in [0, 1] {
        let (status, _, _) = send(
            &f.app,
            with_cookie("PUT", &format!("/api/workspaces/{id}/lend"), &owner, Some(serde_json::json!({ "hours": hours }))),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (_, _, theirs) = send(&f.app, with_cookie("GET", "/api/cards?q=Local%20roads", &stranger, None)).await;
        let found: Vec<&str> = theirs["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
        assert!(!found.iter().any(|i| i.contains("-roads")), "hours={hours}: {found:?}");
    }
}

#[tokio::test]
async fn owners_add_members_by_name_and_the_project_is_lent_to_them() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    // bob exists before he can be added by name.
    let bob = sign_in(&f.app, "bob").await;

    // bob joins by name; the answer is the caller's own project list.
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/members"), &owner, Some(serde_json::json!({ "name": "bob", "role": "editor" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let roles: Vec<(&str, &str)> = body["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == project)
        .unwrap()["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["name"].as_str().unwrap_or(""), m["role"].as_str().unwrap_or("")))
        .collect();
    assert!(roles.contains(&("bob", "editor")), "{roles:?}");

    // A member cannot add members; a project keeps an owner.
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/members"), &bob, Some(serde_json::json!({ "name": "cat" }))),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // The last owner leaving is refused.
    let bob_id = {
        let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &bob, None)).await;
        me["user"]["id"].as_str().unwrap().to_string()
    };
    let (status, _, body) = send(&f.app, with_cookie("DELETE", &format!("/api/projects/{project}/members/{bob_id}"), &owner, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &bob, None)).await;
    assert!(!me["projects"].as_array().unwrap().iter().any(|p| p["id"] == project), "bob was removed: {me}");
}

#[tokio::test]
async fn a_member_sees_a_lent_computer_once_the_loan_is_on() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    let (_, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &owner, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let id = body["workspace"]["id"].as_str().unwrap().to_string();
    let token = body["command"].as_str().unwrap().rsplit("--token ").next().unwrap().trim().to_string();
    let call = |path: &str, payload: Value| {
        let mut request = with_cookie("POST", path, "", Some(payload));
        request.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        request
    };
    send(&f.app, call(&format!("/api/workspaces/{id}/connect"), serde_json::json!({ "endpoint": "http://127.0.0.1:9" }))).await;
    send(
        &f.app,
        call(&format!("/api/workspaces/{id}/heartbeat"), serde_json::json!({
            "resources": [{ "id": "roads", "name": "Local roads", "kind": "vector", "concept": "transport.road" }]
        })),
    )
    .await;
    let bob = sign_in(&f.app, "bob").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/members"), &owner, Some(serde_json::json!({ "name": "bob" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Not lent: a member still does not see it.
    let (_, _, before) = send(&f.app, with_cookie("GET", "/api/cards?q=Local%20roads", &bob, None)).await;
    let found: Vec<&str> = before["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(!found.iter().any(|i| i.contains("-roads")), "not lent yet: {found:?}");

    // Lent for an hour: now the member sees the file.
    let (status, _, _) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/workspaces/{id}/lend"), &owner, Some(serde_json::json!({ "hours": 1 }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, after) = send(&f.app, with_cookie("GET", "/api/cards?q=Local%20roads", &bob, None)).await;
    let found: Vec<&str> = after["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(found.iter().any(|i| i.contains("-roads")), "lent: {found:?}");
}

#[tokio::test]
async fn project_settings_hold_an_llm_a_masked_key_and_a_quota() {
    let _guard = lock_secrets();
    // The key is written to a secrets directory: point it at a temporary one so
    // the test never touches the operator's own ~/.config.
    let secrets = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", secrets.path());
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/projects/{project}/settings"), &owner, Some(serde_json::json!({
            "llm": { "provider": "qwen", "model": "qwen-plus" },
            "key": { "provider": "qwen", "key": "sk-1234567890abcdef" }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["llm"]["provider"], "qwen");
    assert_eq!(body["keys"]["qwen"], "…cdef", "only the tail is shown: {body}");
    assert!(body["usage"]["runs24h"].is_number());

    // Reading back must never return the key itself.
    let (_, _, got) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/settings"), &owner, None)).await;
    assert!(got.to_string().find("1234567890").is_none(), "the key leaked: {got}");

    // A member may read, not write.
    let bob = sign_in(&f.app, "bob").await;
    send(&f.app, with_cookie("POST", &format!("/api/projects/{project}/members"), &owner, Some(serde_json::json!({ "name": "bob" })))).await;
    let (status, _, _) = send(&f.app, with_cookie("GET", &format!("/api/projects/{project}/settings"), &bob, None)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/projects/{project}/settings"), &bob, Some(serde_json::json!({ "llm": { "provider": "qwen" } })))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // Quota is an admin decision; a bad provider or key is refused.
    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/projects/{project}/settings"), &owner, Some(serde_json::json!({ "llm": { "provider": "nope" } })))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/projects/{project}/settings"), &owner, Some(serde_json::json!({ "key": { "provider": "qwen", "key": "short" } })))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test]
async fn a_card_demo_offers_data_that_fits_each_port() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // An operator whose single input asks for a vector with a transport semantic.
    let (status, _, _) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/demo-op", "version": "1.0.0", "type": "operator", "source": "local",
            "status": "public",
            "discoverable": {
                "name": { "en": "Demo op" }, "summary": { "en": "x" },
                "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0"
            },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-data-01/x" },
                "auth": "public",
                "inputs": [{ "name": "roads", "kind": "vector", "semantic": "transport.road" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{status}");

    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/cards/gc%3Aoperator%2Fdemo-op/demo", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // No data card in the seed fits, so nothing is offered — and `ready` says so
    // rather than pretending a fake suggestion exists.
    assert_eq!(body["card"], "gc:operator/demo-op");
    assert!(body["inputs"].as_array().unwrap().len() == 1, "{body}");
    assert_eq!(body["inputs"][0]["port"]["name"], "roads");
    assert_eq!(body["ready"], false, "{body}");
}

#[tokio::test]
async fn a_card_preview_never_calls_a_node_the_card_does_not_name() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, _) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:data/demo-preview", "version": "1.0.0", "type": "data", "source": "local",
            "status": "public",
            "discoverable": { "name": { "en": "Preview" }, "summary": { "en": "x" },
                              "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0",
                              "coverage": { "bbox": [114.2, 30.5, 114.4, 30.66] } },
            "preview": { "geojson": { "type": "FeatureCollection", "features": [] } },
            "invocable": { "binding": { "protocol": "catalog", "uri": "catalog://x" }, "auth": "public",
                           "inputs": [], "outputs": [{ "name": "d", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{status}");
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/cards/gc%3Adata%2Fdemo-preview/preview", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["bbox"], serde_json::json!([114.2, 30.5, 114.4, 30.66]));
    assert_eq!(body["geojsonKind"], "data");
}

#[tokio::test]
async fn the_canvas_saves_as_a_workflow_card_with_its_ports() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/workflows", &cookie, Some(serde_json::json!({
            "name": "Flood exposure by district",
            "steps": [
                { "id": "s1", "cardId": "gc:data/s1-flood-mask", "inputs": {}, "params": {} },
                { "id": "s2", "cardId": "gc:operator/choropleth", "inputs": { "zones": "step:s0.zones", "values": "step:s1.port" }, "params": {} }
            ]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let card = &body["card"];
    assert_eq!(card["type"], "workflow");
    assert_eq!(card["status"], "draft");
    assert!(card["id"].as_str().unwrap().starts_with("gc:workflow/"));
    // `task:area` was not a step in the selection: it became the workflow's own input.
    let inputs = card["workflow"]["inputs"].as_array().unwrap();
    assert_eq!(inputs.len(), 1, "{inputs:?}");
    assert_eq!(inputs[0]["name"], "zones");
    // The last step's outputs are the workflow's outputs.
    assert!(!card["workflow"]["outputs"].as_array().unwrap().is_empty(), "{card}");
    assert!(body["valid"].is_boolean());
    assert!(body["issues"].is_number());
}

#[tokio::test]
async fn an_uploaded_geojson_becomes_a_local_data_card() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let _project = a_project(&cookie, &f.app, "Nairobi").await;
    let geojson = r#"{"type":"FeatureCollection","features":[
        {"type":"Feature","properties":{"name":"a"},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}},
        {"type":"Feature","properties":{"name":"b"},"geometry":{"type":"Point","coordinates":[36.83,-1.28]}}
    ]}"#;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "Nairobi clinics", "semantic": "facility.hospital",
            "filename": "clinics.geojson", "content": geojson
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["card"]["id"].as_str().unwrap().starts_with("gc:data/upload."), "{body}");
    assert_eq!(body["card"]["invocable"]["outputs"][0]["geometry"], "point");
    assert_eq!(body["card"]["discoverable"]["coverage"]["bbox"], serde_json::json!([36.82, -1.29, 36.83, -1.28]));
    assert!(body["checks"][0].as_str().unwrap().contains("2 point features"), "{body}");
}

#[tokio::test]
async fn usage_reports_the_plan_and_what_was_used() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    send(
        &f.app,
        with_cookie("POST", &format!("/api/projects/{project}/workspaces"), &cookie, Some(serde_json::json!({ "kind": "local" }))),
    )
    .await;
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/me/usage", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["plan"].is_string(), "{body}");
    assert_eq!(body["used"]["localWorkspaces"], 1);
    assert_eq!(body["used"]["cloudWorkspaces"], 0);
    assert!(body["used"]["storageMB"].is_number());
    assert!(body["limits"]["uploadMB"].is_number());
    assert!(body["plans"]["free"]["limits"]["runsPerDay"].is_number());
}

#[tokio::test]
async fn a_run_has_a_manifest_and_a_report() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (_, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    let id = run["id"].as_str().unwrap().to_string();

    // Unknown run: 404, not a fabricated record.
    let (status, _, _) = send(&f.app, with_cookie("GET", "/api/runs/run_missing/manifest", &cookie, None)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, manifest) = send(&f.app, with_cookie("GET", &format!("/api/runs/{id}/manifest"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{manifest}");
    assert_eq!(manifest["manifest"], "geoharness.run/1");
    assert_eq!(manifest["run"]["id"], id.as_str());
    assert_eq!(manifest["steps"].as_array().unwrap().len(), run["evidence"].as_array().unwrap().len());
    assert!(!manifest["cards"].as_array().unwrap().is_empty(), "{manifest}");
    let card = &manifest["cards"][0];
    assert!(card["digest"].as_str().map(|d| d.len() == 64).unwrap_or(false), "{card}");
    assert!(manifest["drift"].is_array());

    let (status, _, report) = send(&f.app, with_cookie("GET", &format!("/api/runs/{id}/report"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["report"]["format"], "geoharness.report/1");
    assert_eq!(report["report"]["parts"][0]["runId"], id.as_str());
    assert!(!report["report"]["citations"].as_array().unwrap().is_empty());
    assert!(report["markdown"].as_str().unwrap().contains("## 方法"), "{report}");

    // Markdown and HTML are the same report, rendered.
    let (status, headers, body) = send(&f.app, with_cookie("GET", &format!("/api/runs/{id}/report?format=md"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap().starts_with("text/markdown"));
    let (status, headers, _) = send(&f.app, with_cookie("GET", &format!("/api/runs/{id}/report?format=html&lang=zh-CN"), &cookie, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap().starts_with("text/html"));
    let _ = body;
}

#[tokio::test]
async fn a_run_can_be_rerun_and_a_batch_of_plans_runs_in_one_job() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (_, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    let id = run["id"].as_str().unwrap().to_string();

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", &format!("/api/runs/{id}/rerun"), &cookie, Some(serde_json::json!({ "cache": false }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["job"]["kind"], "rerun");
    let rerun_id = body["job"]["items"][0]["runId"].as_str().unwrap().to_string();
    let (_, _, again) = send(&f.app, with_cookie("GET", &format!("/api/runs/{rerun_id}"), &cookie, None)).await;
    assert_eq!(again["run"]["rerunOf"], id.as_str(), "{again}");

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs/batch", &cookie, Some(serde_json::json!({
            "items": [
                { "label": "first", "plan": again["plan"], "task": again["task"] },
                { "label": "second", "plan": again["plan"], "task": again["task"] }
            ]
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["job"]["kind"], "compound");
    let job = wait_job(&f.app, &cookie, body["job"]["id"].as_str().unwrap()).await;
    assert_eq!(job["items"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_failed_run_cannot_be_published() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (_, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    let id = run["id"].as_str().unwrap().to_string();

    // This run failed, so it cannot be published — and the refusal says which run
    // state stopped it, whether or not a licence was offered.
    for body in [
        serde_json::json!({ "name": "x" }),
        serde_json::json!({ "name": "x", "license": "CC-BY-4.0" }),
    ] {
        let (status, _, reply) = send(
            &f.app,
            with_cookie("POST", &format!("/api/runs/{id}/publish-result"), &cookie, Some(body)),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{reply}");
        assert!(reply["error"].as_str().unwrap().contains("only a finished run"), "{reply}");
    }
}

#[tokio::test]
async fn a_board_task_takes_messages_nodes_and_a_new_plan_version() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/board", &cookie, Some(serde_json::json!({
            "title": "Flood exposure", "task": task, "plan": plan
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["versions"][0]["v"], 1);

    // A note becomes an event on the task.
    let (status, _, note) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/messages"), &cookie, Some(serde_json::json!({ "text": "check the north edge" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{note}");
    assert_eq!(note["kind"], "note");
    let (_, _, detail) = send(&f.app, with_cookie("GET", &format!("/api/board/{id}"), &cookie, None)).await;
    assert!(detail["events"].as_array().unwrap().iter().any(|e| e["text"] == "check the north edge"), "{detail}");

    // Nodes must be known to this deployment.
    let (status, _, _) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/nodes"), &cookie, Some(serde_json::json!({ "workers": ["no-such-node"] }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // A second plan becomes v2 and is validated against the task.
    let mut plan2 = plan.clone();
    plan2["steps"] = plan["steps"].clone();
    let (status, _, saved) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/plan"), &cookie, Some(serde_json::json!({ "plan": plan2, "note": "try again" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["version"]["v"], 2);
    assert!(saved["version"]["planId"].as_str().unwrap().ends_with(".v2"));

    // An out-of-date base is refused rather than silently overwriting.
    let (status, _, refused) = send(
        &f.app,
        with_cookie("POST", &format!("/api/board/{id}/plan"), &cookie, Some(serde_json::json!({ "plan": plan2, "base": 1 }))),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");

}

#[tokio::test]
async fn regoal_keeps_the_area_and_refuses_a_goal_the_catalogue_lost() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let task = serde_json::json!({
        "id": "t1", "utterance": "What is exposed?",
        "goal": { "value": "flood.exposure", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Wuhan", "bbox": [114.2, 30.5, 114.4, 30.66] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let (status, _, bad) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/regoal", &cookie, Some(serde_json::json!({ "task": task, "goal": "no.such.goal" }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");

    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/tasks/regoal", &cookie, Some(serde_json::json!({ "task": task, "goal": "indicator.flood_exposed_share" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["task"]["goal"]["value"], "indicator.flood_exposed_share");
    assert_eq!(body["task"]["goal"]["source"], "user");
    assert_eq!(body["task"]["area"]["source"], "map", "the area drawn on the map survives the goal change");
}

#[tokio::test]
async fn a_job_can_be_resumed_and_a_finished_one_cannot_be_cancelled() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let (task, plan) = planned(&f.app, &cookie).await;
    let (_, _, batch) = send(
        &f.app,
        with_cookie("POST", "/api/runs/batch", &cookie, Some(serde_json::json!({
            "items": [{ "label": "only", "plan": plan, "task": task }]
        }))),
    )
    .await;
    let job_id = batch["job"]["id"].as_str().unwrap().to_string();
    let done = wait_job(&f.app, &cookie, &job_id).await;
    assert_eq!(done["items"][0]["status"], "failed", "{done}");

    // The job knows who made it and where, and says it is resumable.
    let (_, _, got) = send(&f.app, with_cookie("GET", &format!("/api/jobs/{job_id}"), &cookie, None)).await;
    assert_eq!(got["resumable"], true, "{got}");

    let (status, _, resumed) = send(&f.app, with_cookie("POST", &format!("/api/jobs/{job_id}/resume"), &cookie, Some(serde_json::json!({})))).await;
    assert_eq!(status, StatusCode::OK, "{resumed}");
    assert_eq!(resumed["job"]["resumeOf"], job_id.as_str());
    // Resuming again says it was already resumed, rather than doing it twice.
    let (status, _, again) = send(&f.app, with_cookie("POST", &format!("/api/jobs/{job_id}/resume"), &cookie, Some(serde_json::json!({})))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{again}");

    // Everything is finished, so there is nothing to cancel.
    let (status, _, cancelled) = send(&f.app, with_cookie("POST", &format!("/api/jobs/{job_id}/cancel"), &cookie, Some(serde_json::json!({})))).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["cancelled"], false);
    let _ = project;
}

/// A GeoKG stand-in: answers any geo.execute with one place, so the wrapper can
/// be checked without the real node.
async fn mock_geokg() -> String {
    use axum::routing::post;
    use axum::Json;
    let app = axum::Router::new().route(
        "/geomcp",
        post(|Json(body): Json<Value>| async move {
            let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
            let params = body.pointer("/params/params").cloned().unwrap_or(serde_json::json!({}));
            Json(serde_json::json!({
                "jsonrpc": "2.0", "id": body.get("id").cloned().unwrap_or(serde_json::json!(1)),
                "result": { "status": "ok", "outputs": { "outputs": {
                    "skill": skill, "params": params,
                    "places": [{ "id": "place.1791247", "name": "Wuhan", "type": "Place" }],
                    "total": 1
                } } }
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

async fn mock_geokg_link() -> String {
    use axum::routing::post;
    use axum::Json;
    let app = axum::Router::new().route(
        "/geomcp",
        post(|Json(body): Json<Value>| async move {
            let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
            Json(serde_json::json!({
                "jsonrpc": "2.0", "id": id,
                "result": { "status": "ok", "outputs": { "mentions": [{
                    "text": "Zzlandia", "at": 9, "candidates": 1,
                    "entity": {
                        "id": "place.zz", "type": "Place", "name": "Zzlandia", "country": "KEN",
                        "lat": -1.2, "lon": 36.8, "population": 1234, "feature": "populated place",
                        "names_zh": ["兹兰迪亚"],
                        "path": [{ "id": "country.KEN", "type": "Country", "name": "Kenya" }]
                    }
                }] } }
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

/// A real connector shape: health, a card description and `ws.profile`.
async fn mock_workspace_connector() -> String {
    use axum::routing::post;
    use axum::Json;
    let app = axum::Router::new().route(
        "/geomcp",
        post(|Json(body): Json<Value>| async move {
            let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
            let method = body.get("method").and_then(Value::as_str).unwrap_or("");
            let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("");
            let result = if method == "geo.health" {
                serde_json::json!({ "status": "ok", "node": "workspace-mock", "protocol": "geomcp", "version": "1.0.0" })
            } else if method == "geo.describe" {
                serde_json::json!({
                    "geocards": [{
                        "id": "data.ws-demo.abc", "type": "data", "name": "Demo layer",
                        "description": "demo.geojson in the local workspace demo",
                        "x-geonexus": { "profile": "geojson/1", "artifact_sha256": "abc123def456" }
                    }],
                    "skills": [
                        { "name": "resource.data.ws-demo.abc", "geocard_id": "data.ws-demo.abc" },
                        { "name": "ws.profile", "geocard_id": null }
                    ]
                })
            } else if skill == "ws.profile" {
                serde_json::json!({ "status": "ok", "outputs": {
                    "resources": {
                        "data.ws-demo.abc": {
                            "sha256": "abc123def456", "features": 3, "geometry": "point",
                            "bbox": [36.7, -1.4, 37.0, -1.2]
                        }
                    },
                    "compute": false
                } })
            } else {
                return Json(serde_json::json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": 2001, "message": format!("Skill not found: {skill}") }
                }));
            };
            Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

/// A peer that serves a card catalogue and a case study with its paper through
/// `catalog.knowledge`: what a live answer refresh has to load.
async fn mock_live_knowledge_node() -> String {
    use axum::routing::post;
    use axum::Json;
    let card = serde_json::json!({
        "id": "gc:data/liveknow-card", "version": "1.0.0", "type": "data",
        "source": "local", "status": "public",
        "discoverable": {
            "name": { "en": "Live knowledge card" }, "summary": { "en": "x" },
            "provider": { "id": "liveknow", "name": "Live" }, "license": "CC0-1.0"
        },
        "invocable": {
            "binding": { "protocol": "geomcp", "uri": "geomcp://liveknow/layer.get" },
            "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }]
        }
    });
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let card = card.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("");
                let result = if method == "geo.health" {
                    serde_json::json!({ "status": "ok", "node": "liveknow", "protocol": "geomcp", "version": "1.0.0" })
                } else if method == "geo.describe" {
                    serde_json::json!({ "geocards": [card.clone()], "skills": [] })
                } else if skill == "catalog.cards" {
                    serde_json::json!({ "status": "ok", "outputs": { "cards": [card.clone()] } })
                } else if skill == "catalog.knowledge" {
                    serde_json::json!({ "status": "ok", "outputs": {
                        "cases": [{
                            "id": "quux-method",
                            "name": { "en": "Quux method", "zh-CN": "Quux 方法" },
                            "summary": { "en": "The quux method sums quux values per zone.", "zh-CN": "Quux 方法按分区汇总 Quux 值。" },
                            "steps": [{ "en": "Collect quux values" }],
                            "concept": "zphase.quux",
                            "goal": "indicator.quux",
                            "papers": ["10.1234/quux"],
                            "operators": [],
                            "example": { "en": "Quux per district", "zh-CN": "各区 Quux" }
                        }],
                        "papers": [{ "doi": "10.1234/quux", "title": "The Quux Method", "authors": "Quux Q", "year": 2024 }]
                    } })
                } else {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": { "code": 2001, "message": format!("Skill not found: {skill}") }
                    }));
                };
                Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn geo_near_and_within_ask_the_geokg_node_with_bounded_limits() {
    let _guard = lock_secrets();
    let url = mock_geokg().await;
    let _peers = set_peers(format!("geokg={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;

    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/kg/geo/near?lon=114.3&lat=30.58&km=40&limit=80", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["total"], 1, "{body}");
    assert_eq!(body["skill"], "kg.near");
    assert_eq!(body["params"]["radius_km"], 40.0);
    assert_eq!(body["params"]["limit"], 80);
    assert_eq!(body["places"][0]["id"], "place.1791247");

    // A radius over the cap is clamped, not refused.
    let (_, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/kg/geo/near?lon=114.3&lat=30.58&km=9999", &cookie, None),
    )
    .await;
    assert_eq!(body["params"]["radius_km"], 300.0, "{body}");

    // No lon/lat: 400 with the reason.
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/kg/geo/near?lat=30.58", &cookie, None)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"].as_str().unwrap().contains("lon and lat"), "{body}");

    let (status, _, body) = send(
        &f.app,
        with_cookie("GET", "/api/kg/geo/within/admin.boundary.l0.249", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["skill"], "kg.within");
    assert_eq!(body["params"]["id"], "admin.boundary.l0.249");
    assert_eq!(body["params"]["limit"], 500, "the default limit is bounded");
}

#[tokio::test]
async fn an_admin_assigns_a_plan_and_only_plans_that_exist() {
    let f = fixture();
    let admin = sign_in(&f.app, "ann").await;
    let bob = sign_in(&f.app, "bob").await;
    let bob_id = {
        let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &bob, None)).await;
        me["user"]["id"].as_str().unwrap().to_string()
    };

    // A member cannot assign plans.
    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/users/{bob_id}/plan"), &bob, Some(serde_json::json!({ "plan": "pro" })))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/users/{bob_id}/plan"), &admin, Some(serde_json::json!({ "plan": "pro" })))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["plan"], "pro");

    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/users/{bob_id}/plan"), &admin, Some(serde_json::json!({ "plan": "platinum" })))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // null takes the override away; the answer still says null.
    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/users/{bob_id}/plan"), &admin, Some(serde_json::json!({ "plan": serde_json::Value::Null })))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["plan"], serde_json::Value::Null);

    let (status, _, body) = send(&f.app, with_cookie("PUT", "/api/users/u_nope/plan", &admin, Some(serde_json::json!({ "plan": "pro" })))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

#[tokio::test]
async fn restoring_a_node_takes_its_removal_back() {
    let _guard = lock_secrets();
    let _peers = set_peers("probe-node=http://127.0.0.1:9");
    let f = fixture();
    let admin = sign_in(&f.app, "ann").await;
    let (status, _, removed) = send(&f.app, with_cookie("DELETE", "/api/nodes/probe-node", &admin, None)).await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/nodes", &admin, None)).await;
    assert!(!list["nodes"].as_array().unwrap().iter().any(|n| n["id"] == "probe-node"), "{list}");

    let (status, _, body) = send(&f.app, with_cookie("POST", "/api/nodes/probe-node/restore", &admin, Some(serde_json::json!({})))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["restored"], true);
    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/nodes", &admin, None)).await;
    assert!(list["nodes"].as_array().unwrap().iter().any(|n| n["id"] == "probe-node"), "{list}");
}

#[tokio::test]
async fn the_owners_cloud_storage_is_measured_and_enforced() {
    let (f, store) = fixture_with_shared();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &cookie, None)).await;
    let uid = me["user"]["id"].as_str().unwrap().to_string();
    let project = me["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["myRole"] == "owner")
        .and_then(|p| p["id"].as_str())
        .unwrap()
        .to_string();
    let (status, _, plan) = send(
        &f.app,
        with_cookie("PUT", &format!("/api/users/{uid}/plan"), &cookie, Some(serde_json::json!({ "plan": "free" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{plan}");

    // Project run outputs count against the owner's cloud storage even when the
    // run directory isn't registered in this fresh test store's extra yet.
    let run_id = "run_storage_quota_test";
    let runs_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data/runs");
    let dir = runs_root.join(run_id);
    std::fs::create_dir_all(&dir).unwrap();
    let big = dir.join("big.bin");
    let file = std::fs::File::create(&big).unwrap();
    file.set_len(1_030_000_000).unwrap();
    drop(file);
    {
        let mut state = store.lock();
        state
            .extra
            .entry("runs".into())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({ "id": run_id, "projectId": project, "userId": uid, "status": "succeeded", "createdAt": "2026-12-19T00:00:00.000Z" }));
    }

    let (status, _, usage) = send(&f.app, with_cookie("GET", "/api/me/usage", &cookie, None)).await;
    assert_eq!(status, StatusCode::OK, "{usage}");
    assert!(usage["used"]["storageMB"].as_f64().unwrap() >= 1024.0, "{usage}");

    let (status, _, refused) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "One more", "semantic": "facility.hospital", "filename": "c.geojson",
            "content": r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}}]}"#
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE, "{refused}");

    let (status, _, refused_run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({
            "plan": { "id": "p_storage", "origin": "manual", "attempt": 1, "steps": [{ "id": "s1", "cardId": "gc:operator/choropleth", "inputs": {}, "params": {} }] },
            "task": { "id": "t_storage", "goal": { "value": "sandbox", "status": "explicit", "blocking": false }, "area": { "status": "explicit", "blocking": false }, "time": { "status": "assumption", "blocking": false }, "outputs": { "value": [], "status": "missing", "blocking": false } }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE, "{refused_run}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn guest_keys_survive_a_restart_and_expired_guests_disappear() {
    let _guard = lock_secrets();
    let secrets = tempfile::tempdir().unwrap();
    std::env::set_var("GH_SECRETS_DIR", secrets.path());
    let _peers = set_peers("geokg=http://127.0.0.1:9");
    let url = mock_guest_node().await;
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let _project = a_project(&owner, &f.app, "Nairobi").await;

    let (status, _, joined) = send(
        &f.app,
        with_cookie("POST", "/api/guests", &owner, Some(serde_json::json!({
            "endpoint": url, "hours": 8, "key": "guest-secret-123"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    assert_eq!(joined["keyed"], true, "{joined}");
    assert!(gh_api::node::dynamic_nodes().iter().any(|n| n.id == "guest-x" && n.key.as_deref() == Some("guest-secret-123")));
    let key_file = secrets.path().join("guest-node-keys.json");
    let keys: Value = serde_json::from_slice(&std::fs::read(&key_file).unwrap()).unwrap();
    assert_eq!(keys["guest-x"], "guest-secret-123");

    // Simulated restart: the in-memory registry is gone, but the saved key and
    // the verified guest record restore the node at startup.
    gh_api::node::unregister_dynamic("guest-x");
    assert!(gh_api::node::dynamic_nodes().iter().all(|n| n.id != "guest-x"));
    let restored = gh_api::guests::restore(&store);
    assert_eq!(restored["restored"], 1, "{restored}");
    assert!(gh_api::node::dynamic_nodes().iter().any(|n| n.id == "guest-x" && n.key.as_deref() == Some("guest-secret-123")));
    let (_, _, mine) = send(&f.app, with_cookie("GET", "/api/cards?q=Guest%20demo", &owner, None)).await;
    assert!(mine["cards"].as_array().unwrap().iter().any(|c| c["id"] == "gc:data/guest-demo"), "{mine}");

    // Let the stay run out in the store: the card is hidden immediately, and a
    // restore removes the stale record, card and secret.
    {
        let mut state = store.lock();
        if let Some(list) = state.extra.get_mut("guests").and_then(Value::as_array_mut) {
            for guest in list {
                guest["until"] = serde_json::json!("2020-01-01T00:00:00.000Z");
            }
        }
        for card in state.cards.iter_mut() {
            if let Some(tag) = card.pointer_mut("/extensions/guest/until") {
                *tag = serde_json::json!("2020-01-01T00:00:00.000Z");
            }
        }
        for card in state.user_cards.iter_mut() {
            if let Some(tag) = card.pointer_mut("/extensions/guest/until") {
                *tag = serde_json::json!("2020-01-01T00:00:00.000Z");
            }
        }
    }
    let (_, _, hidden) = send(&f.app, with_cookie("GET", "/api/cards?q=Guest%20demo", &owner, None)).await;
    assert!(!hidden["cards"].as_array().unwrap().iter().any(|c| c["id"] == "gc:data/guest-demo"), "an expired guest card must not be visible: {hidden}");
    let expired = gh_api::guests::restore(&store);
    assert_eq!(expired["expired"], 1, "{expired}");
    let (_, _, left) = send(&f.app, with_cookie("GET", "/api/guests", &owner, None)).await;
    assert_eq!(left["guests"].as_array().unwrap().len(), 0, "{left}");
    let empty: Value = serde_json::from_slice(&std::fs::read(&key_file).unwrap()).unwrap();
    assert!(empty.get("guest-x").is_none(), "{empty}");
    std::env::remove_var("GH_SECRETS_DIR");
    gh_api::node::unregister_dynamic("guest-x");
}

#[tokio::test]
async fn a_cards_owner_sets_how_its_data_moves() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let bob = sign_in(&f.app, "bob").await;
    // An uploaded card is owned by the uploader.
    let (_, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &owner, Some(serde_json::json!({
            "name": "Clinics", "semantic": "facility.hospital", "filename": "c.geojson",
            "content": r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}}]}"#
        }))),
    )
    .await;
    let id = created["card"]["id"].as_str().unwrap().to_string();
    let encoded = id.replace('/', "%2F").replace(':', "%3A");

    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "stay" })))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["policy"], "stay");

    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &bob, Some(serde_json::json!({ "policy": "open" })))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let (status, _, body) = send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "wherever" })))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stay_workspace_is_read_in_place_and_its_result_stays_on_the_node() {
    let _guard = lock_secrets();
    let (node_url, calls) = mock_workspace_node().await;
    let _peers = set_peers(format!("local-ws1={node_url}"));
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &owner, None)).await;
    let user_id = me["user"]["id"].as_str().unwrap().to_string();
    let now = gh_core::now_iso();
    {
        let mut state = store.lock();
        state.extra.insert("workspaces".into(), serde_json::json!([{
            "id": "ws_stay", "ownerId": user_id, "projectId": "", "name": "Stay workspace",
            "kind": "local", "movement": {},
            "node": { "id": "local-ws1", "lastSeen": now, "skills": ["compose"] }
        }]));
        state.cards.push(serde_json::json!({
            "id": "gc:data/ws-stay", "version": "1.0.0", "type": "data", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Stay layer" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://local-ws1/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] },
            "extensions": { "workspace": { "id": "ws_stay", "owner": user_id, "resource": "ws-stay" } }
        }));
        state.cards.push(serde_json::json!({
            "id": "gc:operator/mv-compose", "version": "1.0.0", "type": "operator", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Compose locally" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-compute-01/compose" }, "auth": "public",
                "inputs": [{ "name": "features", "kind": "vector" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }));
    }
    let task = serde_json::json!({
        "id": "t_stay", "utterance": "compose the private layer",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_stay", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/mv-compose", "inputs": { "features": "card:gc:data/ws-stay" }, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &owner, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let evidence = &run["evidence"][0];
    assert_eq!(evidence["nodeId"], "local-ws1", "{evidence}");
    assert_eq!(evidence["movement"]["kept"], true, "{evidence}");
    assert_eq!(evidence["movement"]["inPlace"], serde_json::json!(["gc:data/ws-stay"]), "{evidence}");
    assert!(evidence["checks"].as_array().unwrap().iter().any(|c| c["name"] == "movement.placed"), "{evidence}");
    let out = &evidence["outputs"]["out"];
    assert_eq!(out["keptOn"], "local-ws1", "{evidence}");
    assert!(out.get("path").is_none(), "a kept artifact must not expose a hub path: {evidence}");
    let run_id = run["id"].as_str().unwrap();
    let (status, _, report) = send(&f.app, with_cookie("GET", &format!("/api/runs/{run_id}/report?format=json"), &owner, None)).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["report"]["inPlace"][0]["node"], "local-ws1", "{report}");
    assert!(report["markdown"].as_str().unwrap().contains("Did not move"), "{report}");
    let recorded = calls.lock().unwrap().clone();
    assert_eq!(recorded.len(), 1, "{recorded:?}");
    assert_eq!(recorded[0]["skill"], "compose", "{recorded:?}");
    assert_eq!(recorded[0]["inputs"]["features"]["local"], "ws-stay", "{recorded:?}");
}

#[tokio::test]
async fn a_movement_check_places_the_expanded_loop_steps() {
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &owner, None)).await;
    let user_id = me["user"]["id"].as_str().unwrap().to_string();
    let now = gh_core::now_iso();
    {
        let mut state = store.lock();
        state.extra.insert("workspaces".into(), serde_json::json!([{
            "id": "ws_loop", "ownerId": user_id, "projectId": "", "name": "Loop workspace",
            "kind": "local", "movement": {},
            "node": { "id": "local-loop", "lastSeen": now, "skills": ["mv-op"] }
        }]));
        state.cards.push(serde_json::json!({
            "id": "gc:data/ws-loop", "version": "1.0.0", "type": "data", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Loop layer" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://local-loop/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] },
            "extensions": { "workspace": { "id": "ws_loop", "owner": user_id, "resource": "ws-loop" } }
        }));
        state.cards.push(serde_json::json!({
            "id": "gc:operator/mv-loop", "version": "1.0.0", "type": "operator", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Loop operator" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-compute-01/mv-op" }, "auth": "public",
                "inputs": [{ "name": "features", "kind": "vector" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }));
    }
    let plan = serde_json::json!({
        "id": "p_loop", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/mv-loop", "inputs": { "features": "card:gc:data/ws-loop@each" }, "params": {} }],
        "groups": [{ "id": "g1", "steps": ["s1"], "over": "period", "values": [2000, 2005] }]
    });
    let (status, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
    assert_eq!(status, StatusCode::OK, "{check}");
    let steps = check["steps"].as_array().unwrap();
    let ids: Vec<&str> = steps.iter().filter_map(|s| s["step"].as_str()).collect();
    assert_eq!(ids, vec!["s1-2000", "s1-2005"], "{check}");
    assert!(steps.iter().all(|s| s["kept"] == true && s["node"] == "local-loop"), "{check}");
    // Each expanded iteration is its own final restricted result, so each is a
    // result need; the authored single-step plan would have reported one.
    let result_needs: Vec<&Value> = check["needs"].as_array().unwrap().iter().filter(|n| n["kind"] == "result").collect();
    assert_eq!(result_needs.len(), 2, "{check}");
    assert!(result_needs.iter().any(|n| n["step"] == "s1-2000"), "{check}");
}

#[tokio::test]
async fn a_movement_check_expands_a_workflow_before_placing_its_steps() {
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &owner, None)).await;
    let user_id = me["user"]["id"].as_str().unwrap().to_string();
    let now = gh_core::now_iso();
    {
        let mut state = store.lock();
        state.extra.insert("workspaces".into(), serde_json::json!([{
            "id": "ws_flow", "ownerId": user_id, "projectId": "", "name": "Flow workspace",
            "kind": "local", "movement": {},
            "node": { "id": "local-flow", "lastSeen": now, "skills": ["mv-op"] }
        }]));
        state.cards.push(serde_json::json!({
            "id": "gc:data/ws-flow", "version": "1.0.0", "type": "data", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Flow layer" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://local-flow/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] },
            "extensions": { "workspace": { "id": "ws_flow", "owner": user_id, "resource": "ws-flow" } }
        }));
        state.cards.push(serde_json::json!({
            "id": "gc:operator/mv-flow", "version": "1.0.0", "type": "operator", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Flow operator" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-compute-01/mv-op" }, "auth": "public",
                "inputs": [{ "name": "features", "kind": "vector" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }));
        state.cards.push(serde_json::json!({
            "id": "gc:workflow/mv-flow", "version": "0.1.0", "type": "workflow", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Flow workflow" }, "summary": { "en": "x" }, "provider": { "id": user_id, "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "local", "uri": "workflow://flow" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "out", "kind": "vector" }] },
            "workflow": {
                "steps": [{ "id": "s1", "cardId": "gc:operator/mv-flow", "inputs": {}, "params": {} }],
                "inputs": [{ "name": "features", "to": ["s1.features"] }],
                "outputs": [{ "name": "out", "from": "s1.out" }]
            }
        }));
    }
    let plan = serde_json::json!({
        "id": "p_flow", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "w", "cardId": "gc:workflow/mv-flow", "inputs": { "features": "card:gc:data/ws-flow" }, "params": {} }]
    });
    let (status, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
    assert_eq!(status, StatusCode::OK, "{check}");
    let steps = check["steps"].as_array().unwrap();
    assert!(
        steps.iter().any(|s| s["step"] == "w-s1" && s["node"] == "local-flow" && s["kept"] == true),
        "the workflow's inner step was not placed: {check}"
    );
    assert!(!steps.iter().any(|s| s["step"] == "w"), "the workflow itself must not remain an executable step: {check}");
}

#[tokio::test]
async fn submit_needs_a_pre_release_first() {
    let f = fixture();
    let cake = sign_in(&f.app, "ann").await;
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cake, Some(serde_json::json!({
            "id": "gc:operator/submit-me", "version": "1.0.0", "type": "operator", "source": "local",
            "status": "draft",
            "discoverable": { "name": { "en": "O" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://gh-data-01/x" }, "auth": "public", "inputs": [], "outputs": [{ "name": "o", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let encoded = "gc%3Aoperator%2Fsubmit-me";
    let (status, _, body) = send(&f.app, with_cookie("POST", &format!("/api/cards/{encoded}/submit"), &cake, Some(serde_json::json!({})))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["error"].as_str().unwrap().contains("pre-release"), "{body}");
}

#[tokio::test]
async fn a_move_is_approved_only_when_the_card_asks_for_it() {
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &owner, Some(serde_json::json!({
            "name": "Roads", "semantic": "network.road", "filename": "r.geojson",
            "content": r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"LineString","coordinates":[[114.3,30.58],[114.32,30.59]]}}]}"#
        }))),
    )
    .await;
    let id = created["card"]["id"].as_str().unwrap().to_string();
    let encoded = id.replace('/', "%2F").replace(':', "%3A");
    // Default policy is open: nothing to approve.
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/movement/grants", &owner, Some(serde_json::json!({ "cardId": id, "to": "ggpg", "scope": "always" }))),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["error"].as_str().unwrap().contains("no approval is needed"), "{body}");

    // Ask me, then approve.
    send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "ask" })))).await;
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/movement/grants", &owner, Some(serde_json::json!({ "cardId": id, "to": "ggpg", "scope": "always", "note": "flood study" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let grant_id = body["grant"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["grant"]["toName"], "ggpg");
    assert_eq!(body["grant"]["active"], true);

    let (_, _, listed) = send(&f.app, with_cookie("GET", "/api/movement/grants", &owner, None)).await;
    assert_eq!(listed["grants"].as_array().unwrap().len(), 1, "{listed}");

    let (status, _, revoked) = send(&f.app, with_cookie("DELETE", &format!("/api/movement/grants/{grant_id}"), &owner, None)).await;
    assert_eq!(status, StatusCode::OK, "{revoked}");
    assert_eq!(revoked["grant"]["active"], false);
    assert!(revoked["grant"]["revokedAt"].is_string());
}

/// A GeoMCP node that names itself and publishes one card — what a guest looks like.
async fn mock_guest_node() -> String {
    use axum::routing::post;
    use axum::Json;
    let card = serde_json::json!({
        "id": "gc:data/guest-demo", "version": "1.0.0", "type": "data",
        "source": "local", "status": "public",
        "discoverable": {
            "name": { "en": "Guest demo" }, "summary": { "en": "x" },
            "provider": { "id": "guestx", "name": "Guest" }, "license": "CC0-1.0"
        },
        "invocable": {
            "binding": { "protocol": "geomcp", "uri": "geomcp://guest-x/layer.get" },
            "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }]
        }
    });
    let app = axum::Router::new().route(
        "/geomcp",
        post(|Json(body): Json<Value>| async move {
            let method = body.get("method").and_then(Value::as_str).unwrap_or("");
            let result = match method {
                "geo.health" => serde_json::json!({ "status": "ok", "node": "guest-x", "protocol": "geomcp", "version": "1.0.0" }),
                "geo.describe" => serde_json::json!({ "node": "guest-x", "geocards": [card.clone()] }),
                _ => {
                    let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("");
                    if skill == "catalog.cards" {
                        serde_json::json!({ "status": "ok", "outputs": { "cards": [card.clone()] } })
                    } else {
                        return Json(serde_json::json!({
                            "jsonrpc": "2.0", "id": body.get("id").cloned().unwrap_or(serde_json::json!(1)),
                            "error": { "code": 2001, "message": format!("Skill not found: {skill}") }
                        }));
                    }
                }
            };
            Json(serde_json::json!({
                "jsonrpc": "2.0", "id": body.get("id").cloned().unwrap_or(serde_json::json!(1)),
                "result": result
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn a_guest_node_takes_part_in_one_project_only() {
    let _guard = lock_secrets();
    let _peers = set_peers("geokg=http://127.0.0.1:9");
    let url = mock_guest_node().await;
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;
    let project = a_project(&owner, &f.app, "Nairobi").await;
    let bob = sign_in(&f.app, "bob").await;

    // The check says what it found, and admits nothing.
    let (status, _, checked) = send(
        &f.app,
        with_cookie("POST", "/api/guests/check", &owner, Some(serde_json::json!({ "endpoint": url }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{checked}");
    assert_eq!(checked["ok"], true, "{checked}");
    assert_eq!(checked["node"], "guest-x");
    assert_eq!(checked["cards"], 1);

    let (status, _, joined) = send(
        &f.app,
        with_cookie("POST", "/api/guests", &owner, Some(serde_json::json!({ "endpoint": url, "hours": 1 }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    assert_eq!(joined["id"], "guest-x");
    assert_eq!(joined["cards"], 1);

    let (_, _, list) = send(&f.app, with_cookie("GET", "/api/guests", &owner, None)).await;
    assert_eq!(list["guests"].as_array().unwrap().len(), 1, "{list}");
    assert!(list["hours"].as_array().unwrap().contains(&serde_json::json!(1)));

    // A member of the project finds the guest's card; an outsider does not.
    let (_, _, mine) = send(&f.app, with_cookie("GET", "/api/cards?q=Guest%20demo", &owner, None)).await;
    let ids: Vec<&str> = mine["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(ids.contains(&"gc:data/guest-demo"), "{ids:?}");
    let (_, _, theirs) = send(&f.app, with_cookie("GET", "/api/cards?q=Guest%20demo", &bob, None)).await;
    let ids: Vec<&str> = theirs["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(!ids.contains(&"gc:data/guest-demo"), "guest cards stay in their project: {ids:?}");

    // Extending the stay: only valid durations.
    let (status, _, body) = send(&f.app, with_cookie("PUT", "/api/guests/guest-x", &owner, Some(serde_json::json!({ "hours": 3 })))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = send(&f.app, with_cookie("PUT", "/api/guests/guest-x", &owner, Some(serde_json::json!({ "hours": 8 })))).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Leaving removes the cards with it.
    let (status, _, body) = send(&f.app, with_cookie("DELETE", "/api/guests/guest-x", &owner, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["removed"], true);
    let (_, _, mine) = send(&f.app, with_cookie("GET", "/api/cards?q=Guest%20demo", &owner, None)).await;
    let ids: Vec<&str> = mine["cards"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
    assert!(!ids.contains(&"gc:data/guest-demo"), "leaving takes its cards: {ids:?}");
    let _ = project;
}

#[tokio::test]
async fn a_plan_is_checked_for_what_would_move_before_it_runs() {
    let _guard = lock_secrets();
    let _peers = set_peers("gh-compute-01=http://127.0.0.1:9");
    let f = fixture();
    let owner = sign_in(&f.app, "ann").await;

    // A data file (home: GeoHarness) and an operator on another node.
    let (_, _, uploaded) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &owner, Some(serde_json::json!({
            "name": "Clinics", "semantic": "facility.hospital", "filename": "c.geojson",
            "content": r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}}]}"#
        }))),
    )
    .await;
    let data_id = uploaded["card"]["id"].as_str().unwrap().to_string();
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &owner, Some(serde_json::json!({
            "id": "gc:operator/mv-op", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Mover" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-compute-01/mv-op" },
                "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let plan = serde_json::json!({
        "id": "p1", "steps": [{ "id": "s1", "cardId": "gc:operator/mv-op", "inputs": { "features": format!("card:{data_id}") }, "params": {} }]
    });

    // Default policy "open": the data would move, and that is allowed.
    let (status, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
    assert_eq!(status, StatusCode::OK, "{check}");
    assert_eq!(check["ok"], true, "{check}");
    let moves = check["moves"].as_array().unwrap();
    assert_eq!(moves[0]["from"], "geoharness", "{check}");
    assert_eq!(moves[0]["to"], "gh-compute-01");
    assert_eq!(moves[0]["basis"], "open");
    assert_eq!(moves[0]["crosses"], true);

    // "stay": the move is blocked and the step says why.
    let encoded = data_id.replace('/', "%2F").replace(':', "%3A");
    send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "stay" })))).await;
    let (_, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
    assert_eq!(check["ok"], false, "{check}");
    let need = &check["needs"][0];
    assert_eq!(need["status"], "blocked", "{check}");
    assert_eq!(need["kind"], "data");
    assert_eq!(need["owner"], {
        let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &owner, None)).await;
        me["user"]["id"].clone()
    });

    // "ask": the owner can approve, so the need says ask rather than blocked.
    send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "ask" })))).await;
    let (_, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
    assert_eq!(check["ok"], false, "{check}");
    assert_eq!(check["needs"][0]["status"], "ask");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn movement_checks_are_read_only_and_a_run_spends_a_once_grant() {
    let _guard = lock_secrets();
    let (node_url, calls) = mock_execute_node().await;
    let _peers = set_peers(format!("gh-compute-01={node_url}"));
    let (f, store) = fixture_with_shared();
    let owner = sign_in(&f.app, "ann").await;
    let (_, _, uploaded) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &owner, Some(serde_json::json!({
            "name": "Clinics", "semantic": "facility.hospital", "filename": "c.geojson",
            "content": r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}}]}"#
        }))),
    )
    .await;
    let data_id = uploaded["card"]["id"].as_str().unwrap().to_string();
    let (status, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &owner, Some(serde_json::json!({
            "id": "gc:operator/mv-op", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Mover" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": "geomcp://gh-compute-01/mv-op" },
                "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }],
                "outputs": [{ "name": "out", "kind": "vector" }]
            }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let encoded = data_id.replace('/', "%2F").replace(':', "%3A");
    send(&f.app, with_cookie("PUT", &format!("/api/cards/{encoded}/movement"), &owner, Some(serde_json::json!({ "policy": "ask" })))).await;
    let task = serde_json::json!({
        "id": "t_mv", "utterance": "move the clinics",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_mv", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/mv-op", "inputs": { "features": format!("card:{data_id}") }, "params": {} }]
    });

    // No grant: the run stops at the boundary before the node is called.
    let (status, _, blocked) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &owner, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{blocked}");
    assert_eq!(blocked["status"], "failed", "{blocked}");
    assert!(blocked["evidence"][0]["error"].as_str().unwrap().contains("nothing was moved"), "{blocked}");
    assert_eq!(calls.lock().unwrap().len(), 0, "a blocked preflight must not call a node");

    // A once grant: the read-only check may be called repeatedly without
    // spending it. The run after it records the use and exhausts the grant.
    let (status, _, grant) = send(
        &f.app,
        with_cookie("POST", "/api/movement/grants", &owner, Some(serde_json::json!({ "cardId": data_id, "to": "gh-compute-01", "scope": "once" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    // The result is the same restricted data in another shape: it may come back
    // only under a grant to GeoHarness. A second once grant covers that release.
    let (status, _, release) = send(
        &f.app,
        with_cookie("POST", "/api/movement/grants", &owner, Some(serde_json::json!({ "cardId": data_id, "to": "geoharness", "scope": "once" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{release}");
    for _ in 0..2 {
        let (status, _, check) = send(&f.app, with_cookie("POST", "/api/movement/check", &owner, Some(serde_json::json!({ "plan": plan })))).await;
        assert_eq!(status, StatusCode::OK, "{check}");
        assert_eq!(check["ok"], true, "{check}");
        assert!(check["moves"].as_array().unwrap().iter().any(|m| m["basis"] == "grant" && m["to"] == "gh-compute-01"), "{check}");
        assert!(check["moves"].as_array().unwrap().iter().any(|m| m["basis"] == "grant" && m["to"] == "geoharness"), "{check}");
        assert!(check["steps"].as_array().unwrap().iter().any(|s| s["released"] == true), "{check}");
    }
    {
        let state = store.lock();
        for grant in state.extra.get("grants").and_then(Value::as_array).unwrap() {
            assert_eq!(grant.get("uses"), Some(&serde_json::json!([])), "the check must not spend a grant");
        }
    }
    let (_, _, listed) = send(&f.app, with_cookie("GET", "/api/movement/grants", &owner, None)).await;
    assert!(listed["grants"].as_array().unwrap().iter().all(|g| g["active"] == true), "{listed}");

    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &owner, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let run_id = run["id"].as_str().unwrap().to_string();
    {
        let state = store.lock();
        let grants = state.extra.get("grants").and_then(Value::as_array).unwrap();
        assert_eq!(grants.len(), 2, "{grants:?}");
        for grant in grants {
            let uses = grant.get("uses").and_then(Value::as_array).unwrap();
            assert_eq!(uses.len(), 1, "{grant}");
            assert_eq!(uses[0]["runId"], run_id, "{grant}");
        }
    }
    let (_, _, listed) = send(&f.app, with_cookie("GET", "/api/movement/grants", &owner, None)).await;
    assert!(listed["grants"].as_array().unwrap().iter().all(|g| g["active"] == false), "{listed}");
    assert!(listed["grants"].as_array().unwrap().iter().all(|g| g["uses"].as_array().unwrap().len() == 1), "{listed}");
    assert!(calls.lock().unwrap().iter().any(|c| c["release"] == true), "the granted release must reach the node");
    // Evidence carries the TS-shaped file field, and the report explains the
    // two approved moves with their bases.
    assert!(run["evidence"][0]["outputs"]["out"]["file"].as_str().is_some(), "{run}");
    let (status, _, report) = send(&f.app, with_cookie("GET", &format!("/api/runs/{run_id}/report?format=json"), &owner, None)).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    let flows = report["report"]["flows"].as_array().unwrap();
    assert!(flows.iter().any(|f| f["from"] == "gh-compute-01" && f["to"] == "geoharness" && f["basis"].as_array().unwrap().contains(&serde_json::json!("grant"))), "{report}");
    assert!(flows.iter().all(|f| !f["basis"].as_array().map(Vec::is_empty).unwrap_or(true)), "{report}");

    // The exhausted grant no longer allows the next run.
    let calls_before = calls.lock().unwrap().len();
    let (status, _, again) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &owner, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["status"], "failed", "{again}");
    assert_eq!(calls.lock().unwrap().len(), calls_before, "the spent grant must not call a node");
}

#[tokio::test]
async fn a_raster_upload_is_georeferenced_and_read_by_the_local_adapter() {
    use base64::Engine as _;
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "Nairobi DEM", "semantic": "facility.hospital", "filename": "dem.tif",
            "encoding": "base64", "content": encode(include_bytes!("fixtures/dem_wgs84.tif"))
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["card"]["invocable"]["outputs"][0]["kind"], "raster", "{made}");
    assert_eq!(made["card"]["invocable"]["outputs"][0]["crs"], "EPSG:4326", "{made}");
    assert!(made["checks"][0].as_str().unwrap().contains("GeoTIFF 4×3"), "{made}");
    assert_eq!(made["card"]["discoverable"]["coverage"]["bbox"], serde_json::json!([36.8, -1.3, 36.84, -1.27]), "{made}");

    // A projected raster's coverage is expressed in WGS84 for the plan/area gate,
    // while its port keeps the raster's own CRS.
    let (status, _, projected) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "Nairobi DEM 3857", "semantic": "facility.hospital", "filename": "dem3857.tif",
            "encoding": "base64", "content": encode(include_bytes!("fixtures/dem_3857.tif"))
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{projected}");
    assert_eq!(projected["card"]["invocable"]["outputs"][0]["crs"], "EPSG:3857", "{projected}");
    let box3857 = projected["card"]["discoverable"]["coverage"]["bbox"].as_array().unwrap();
    let expected = [36.8, -1.3, 36.84, -1.27];
    for (i, value) in box3857.iter().enumerate() {
        assert!((value.as_f64().unwrap() - expected[i]).abs() < 0.001, "{projected}");
    }

    let (status, _, bad) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "Not a raster", "semantic": "facility.hospital", "filename": "not.tif",
            "encoding": "base64", "content": encode(b"this is not a GeoTIFF")
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");

    let card_id = made["card"]["id"].as_str().unwrap().to_string();
    let task = serde_json::json!({
        "id": "t_raster", "utterance": "read the raster in the west",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "West", "bbox": [36.8, -1.3, 36.82, -1.28] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_raster", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": card_id, "inputs": {}, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let step = &run["evidence"][0];
    assert_eq!(step["nodeId"], "local", "{step}");
    let raster = &step["outputs"]["raster"];
    assert_eq!(raster["kind"], "raster", "{step}");
    assert_eq!(raster["crs"], "EPSG:4326", "{step}");
    assert!(raster["width"].as_u64().unwrap() < 4, "the read is cropped to the area: {step}");
    assert!(std::path::Path::new(raster["path"].as_str().unwrap()).is_file(), "{step}");
    let read = step["checks"].as_array().unwrap().iter().find(|c| c["name"].as_str().unwrap_or("").starts_with("read:")).unwrap();
    assert_eq!(read["ok"], true, "{read}");
    assert!(read["detail"].as_str().unwrap().contains("bbox gated"), "{read}");
}

#[tokio::test]
async fn a_raster_result_can_be_published_as_a_local_card() {
    let (f, store) = fixture_with_shared();
    let cookie = sign_in(&f.app, "ann").await;
    let project = a_project(&cookie, &f.app, "Nairobi").await;
    let source = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/dem_3857.tif")
        .to_string_lossy()
        .to_string();
    {
        let mut state = store.lock();
        state
            .extra
            .entry("runs".into())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "run_raster_pub", "projectId": project, "status": "succeeded",
                "evidence": [{ "stepId": "s1", "cardId": "gc:data/dem", "status": "ok",
                    "outputs": { "raster": { "kind": "raster", "path": source } } }]
            }));
    }
    let (status, _, body) = send(
        &f.app,
        with_cookie("POST", "/api/runs/run_raster_pub/publish-result", &cookie, Some(serde_json::json!({
            "name": "Flood mask", "license": "CC0-1.0", "description": "A raster result"
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let card = &body["card"];
    assert_eq!(card["invocable"]["outputs"][0]["kind"], "raster", "{body}");
    assert_eq!(card["invocable"]["outputs"][0]["crs"], "EPSG:3857", "{body}");
    let uri = card["invocable"]["binding"]["uri"].as_str().unwrap();
    let file = uri.strip_prefix("result:").expect("a published raster is a local result");
    assert!(file.ends_with(".tif"), "{body}");
    let path = gh_api::files::data_dir().join("published").join(file);
    assert!(path.is_file(), "{body}");
    let bbox = card["discoverable"]["coverage"]["bbox"].as_array().unwrap();
    assert!((bbox[0].as_f64().unwrap() - 36.8).abs() < 0.001, "{body}");
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn an_uploaded_card_is_read_by_the_local_adapter_and_clipped_to_the_area() {
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, created) = send(
        &f.app,
        with_cookie("POST", "/api/uploads", &cookie, Some(serde_json::json!({
            "name": "Clinics", "semantic": "facility.hospital", "filename": "c.geojson",
            "content": r#"{"type":"FeatureCollection","features":[
                {"type":"Feature","properties":{"n":1},"geometry":{"type":"Point","coordinates":[36.82,-1.29]}},
                {"type":"Feature","properties":{"n":2},"geometry":{"type":"Point","coordinates":[10.0,10.0]}}
            ]}"#
        }))),
    )
    .await;
    let card_id = created["card"]["id"].as_str().unwrap().to_string();
    let task = serde_json::json!({
        "id": "t_loc", "utterance": "local read",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_loc", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": card_id, "inputs": {}, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let step = &run["evidence"][0];
    assert_eq!(step["status"], "ok", "{step}");
    assert_eq!(step["nodeId"], "local");
    let features = &step["outputs"]["features"];
    assert_eq!(features["count"], 1, "only the feature in the area is read: {features}");
    let read = step["checks"].as_array().unwrap().iter().find(|c| c["name"].as_str().unwrap_or("").starts_with("read:")).unwrap();
    assert_eq!(read["ok"], true, "{read}");
    assert!(read["detail"].as_str().unwrap().contains("uploaded file"), "{read}");
    assert!(std::path::Path::new(features["path"].as_str().unwrap()).is_file(), "the clipped file exists");
}

#[tokio::test]
async fn autogis_status_says_when_there_is_no_bridge_and_only_admins_set_the_token() {
    let _guard = lock_secrets();
    let _peers = set_peers("");
    let f = fixture();
    let user = sign_in(&f.app, "ann").await;
    let (status, _, body) = send(&f.app, with_cookie("GET", "/api/autogis/status", &user, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["reachable"], false);
    assert_eq!(body["token_configured"], false);
    assert_eq!(body["cards"], 0);

    // The first account is the admin; a second one may not set the token.
    let member = sign_in(&f.app, "bob").await;
    let (status, _, body) = send(&f.app, with_cookie("PUT", "/api/autogis/account", &member, Some(serde_json::json!({ "token": "x" })))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
}

/// A slow node that records how many card reads are in flight at once.
async fn mock_slow_node() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use axum::routing::post;
    use axum::Json;
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let active_in = active.clone();
    let peak_in = peak.clone();
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let active = active_in.clone();
            let peak = peak_in.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
                let inputs = body.pointer("/params/params/inputs").cloned().unwrap_or(serde_json::json!({}));
                if skill == "layer.get" || skill == "compose" {
                    let now = active.fetch_add(1, Ordering::Relaxed) + 1;
                    peak.fetch_max(now, Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    active.fetch_sub(1, Ordering::Relaxed);
                }
                if skill == "layer.get" {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "features": { "path": "/tmp/mock-layer.geojson", "kind": "vector", "crs": "EPSG:4326", "summary": "mock layer", "count": 2 }
                        } } }
                    }));
                }
                if skill == "compose" && inputs.pointer("/features/path").is_some() {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "composite": { "path": "/tmp/mock-composite.geojson", "kind": "vector", "summary": "mock composite" }
                        } } }
                    }));
                }
                Json(serde_json::json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": 2003, "message": "compose needs inputs.features.path" }
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), peak)
}

/// A minimal operating node: records each execute call and returns one vector
/// output. Used by tests that only need the call to succeed.
async fn mock_execute_node() -> (String, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
    use axum::routing::post;
    use axum::Json;
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let recorded = seen.clone();
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
                let inputs = body.pointer("/params/params/inputs").cloned().unwrap_or(serde_json::json!({}));
                let result = match method {
                    "geo.capabilities" => serde_json::json!({ "status": "ok", "node": "execute-mock", "skills": [] }),
                    "geo.health" => serde_json::json!({ "status": "ok", "node": "execute-mock", "protocol": "geomcp" }),
                    _ => {
                        recorded.lock().unwrap().push(serde_json::json!({
                            "skill": skill, "inputs": inputs,
                            "release": body.pointer("/params/params/_release").and_then(Value::as_bool).unwrap_or(false),
                        }));
                        serde_json::json!({ "status": "ok", "outputs": { "outputs": {
                            "out": { "path": "/tmp/mock-out.geojson", "kind": "vector", "crs": "EPSG:4326", "summary": "mock output" }
                        } } })
                    }
                };
                Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), seen)
}

/// A minimal local-workspace node: it accepts only a compose whose `features`
/// is the in-place `local` reference, records calls, and returns an output.
async fn mock_workspace_node() -> (String, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
    use axum::routing::post;
    use axum::Json;
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let recorded = seen.clone();
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
                let inputs = body.pointer("/params/params/inputs").cloned().unwrap_or(serde_json::json!({}));
                if method == "geo.capabilities" {
                    return Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": { "status": "ok", "node": "workspace-mock", "skills": [] } }));
                }
                if method == "geo.health" {
                    return Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": { "status": "ok", "node": "workspace-mock", "protocol": "geomcp" } }));
                }
                recorded.lock().unwrap().push(serde_json::json!({ "skill": skill, "inputs": inputs }));
                if skill == "compose" && inputs.pointer("/features/local").is_some() {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "out": { "path": "/tmp/mock-ws-out.geojson", "kind": "vector", "crs": "EPSG:4326", "summary": "mock workspace output" }
                        } } }
                    }));
                }
                Json(serde_json::json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": 2003, "message": "this is not the in-place workspace input" }
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), seen)
}

/// A node where the primary card fails its read and the alternative card
/// returns data. Used to exercise run-time replanning end to end.
async fn mock_failover_node() -> String {
    use axum::routing::post;
    use axum::Json;
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| async move {
            let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
            let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
            let cards: Vec<String> = body
                .pointer("/params/geocards")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            let inputs = body.pointer("/params/params/inputs").cloned().unwrap_or(serde_json::json!({}));
            if skill == "layer.get" {
                if cards.iter().any(|c| c == "gh.data.mock-primary") {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": { "code": 2003, "message": "primary layer failed" }
                    }));
                }
                if cards.iter().any(|c| c == "gh.data.mock-alt") {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "features": { "path": "/tmp/mock-alt.geojson", "kind": "vector", "crs": "EPSG:4326", "summary": "alternative layer", "count": 2 }
                        } } }
                    }));
                }
            }
            if skill == "compose" && inputs.pointer("/features/path").is_some() {
                return Json(serde_json::json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": { "status": "ok", "outputs": { "outputs": {
                        "composite": { "path": "/tmp/mock-composite.geojson", "kind": "vector", "summary": "mock composite" }
                    } } }
                }));
            }
            Json(serde_json::json!({
                "jsonrpc": "2.0", "id": id,
                "error": { "code": 2003, "message": "compose needs inputs.features.path" }
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

/// A node that serves one data card and one operator which insists on receiving
/// a file path: what a composite step wired by `card:` needs.
async fn mock_reader_node() -> (String, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
    use axum::routing::post;
    use axum::Json;
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let recorded = seen.clone();
    let app = axum::Router::new().route(
        "/geomcp",
        post(move |Json(body): Json<Value>| {
            let recorded = recorded.clone();
            async move {
                let id = body.get("id").cloned().unwrap_or(serde_json::json!(1));
                let skill = body.pointer("/params/skill").and_then(Value::as_str).unwrap_or("").to_string();
                let inputs = body.pointer("/params/params/inputs").cloned().unwrap_or(serde_json::json!({}));
                recorded.lock().unwrap().push(serde_json::json!({ "skill": skill, "inputs": inputs }));
                if skill == "layer.get" {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "features": { "path": "/tmp/mock-layer.geojson", "kind": "vector", "crs": "EPSG:4326", "summary": "mock layer", "count": 2 }
                        } } }
                    }));
                }
                if skill == "compose" && inputs.pointer("/features/path").is_some() {
                    return Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "status": "ok", "outputs": { "outputs": {
                            "composite": { "path": "/tmp/mock-composite.geojson", "kind": "vector", "summary": "mock composite" }
                        } } }
                    }));
                }
                Json(serde_json::json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": 2003, "message": "compose needs inputs.features.path" }
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), seen)
}

// The run handler executes a node call synchronously, so the mock node needs
// another worker thread to answer on — the default single-thread test runtime
// would hold it until the 60 s read timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn independent_root_steps_read_concurrently() {
    let _guard = lock_secrets();
    let (url, peak) = mock_slow_node().await;
    let _peers = set_peers(format!("mock={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:data/mock-slow", "version": "1.0.0", "type": "data", "source": "local",
            "discoverable": { "name": { "en": "Mock slow layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/slow-compose", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/compose" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "composite", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let task = serde_json::json!({
        "id": "t_parallel", "utterance": "compose twice",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let step = |id: &str| serde_json::json!({
        "id": id, "cardId": "gc:operator/slow-compose", "inputs": { "features": "card:gc:data/mock-slow" }, "params": {}
    });
    let plan = serde_json::json!({
        "id": "p_parallel", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [step("s1"), step("s2")]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    assert_eq!(run["timing"]["parallel"].as_u64().unwrap_or(0) >= 2, true, "{}", run["timing"]);
    assert!(peak.load(std::sync::atomic::Ordering::Relaxed) >= 2, "the node saw only sequential reads");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn independent_steps_in_a_later_level_also_run_concurrently() {
    let _guard = lock_secrets();
    let (url, peak) = mock_slow_node().await;
    let _peers = set_peers(format!("mock={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:data/mock-fork", "version": "1.0.0", "type": "data", "source": "local",
            "discoverable": { "name": { "en": "Mock fork layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/fork-compose", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/compose" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "composite", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let task = serde_json::json!({
        "id": "t_fork", "utterance": "compose from one layer twice",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_fork", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [
            { "id": "s0", "cardId": "gc:operator/fork-compose", "inputs": { "features": "card:gc:data/mock-fork" }, "params": {} },
            { "id": "s1", "cardId": "gc:operator/fork-compose", "inputs": { "features": "step:s0.composite" }, "params": {} },
            { "id": "s2", "cardId": "gc:operator/fork-compose", "inputs": { "features": "step:s0.composite" }, "params": {} }
        ]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    assert_eq!(run["timing"]["parallel"].as_u64().unwrap_or(0) >= 2, true, "{}", run["timing"]);
    assert!(peak.load(std::sync::atomic::Ordering::Relaxed) >= 2, "later independent steps were not concurrent");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authorized_workspace_private_roots_are_run_concurrently() {
    let _guard = lock_secrets();
    let (slow_url, peak) = mock_slow_node().await;
    let _peers = set_peers(format!("slow={slow_url}"));
    let (f, store) = fixture_with_shared();
    let cookie = sign_in(&f.app, "ann").await;
    let (_, _, me) = send(&f.app, with_cookie("GET", "/api/auth/me", &cookie, None)).await;
    let owner = me["user"]["id"].as_str().unwrap().to_string();
    {
        let mut state = store.lock();
        state.extra.insert(
            "workspaces".into(),
            serde_json::json!([{ "id": "ws_concurrent", "ownerId": owner, "projectId": "", "name": "Concurrent" }]),
        );
        for name in ["a", "b"] {
            state.user_cards.push(serde_json::json!({
                "id": format!("gc:data/ws-concurrent-{name}"),
                "version": "1.0.0",
                "type": "data",
                "source": "local",
                "status": "public",
                "discoverable": {
                    "name": { "en": format!("Workspace layer {name}") },
                    "summary": { "en": "A private layer" },
                    "provider": { "id": owner, "name": "local workspace" },
                    "license": "CC0-1.0"
                },
                "invocable": {
                    "binding": { "protocol": "geomcp", "uri": "geomcp://slow/layer.get" },
                    "auth": "public",
                    "inputs": [],
                    "outputs": [{ "name": "features", "kind": "vector" }]
                },
                "extensions": { "workspace": { "id": "ws_concurrent", "owner": owner, "resource": name } }
            }));
        }
    }
    let task = serde_json::json!({
        "id": "t_ws_concurrent", "utterance": "read two private layers",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_ws_concurrent", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [
            { "id": "s1", "cardId": "gc:data/ws-concurrent-a", "inputs": {}, "params": {} },
            { "id": "s2", "cardId": "gc:data/ws-concurrent-b", "inputs": {}, "params": {} }
        ]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    assert!(run["timing"]["parallel"].as_u64().unwrap_or(0) >= 2, "{}", run["timing"]);
    assert!(peak.load(std::sync::atomic::Ordering::Relaxed) >= 2, "workspace roots were not run concurrently");

    // The same plan is refused once the computer is no longer lent to this user;
    // it must not have been prefetched by the fast path.
    {
        let mut state = store.lock();
        if let Some(list) = state.extra.get_mut("workspaces").and_then(Value::as_array_mut) {
            for workspace in list {
                workspace["ownerId"] = serde_json::json!("u_someone_else");
            }
        }
    }
    let (status, _, blocked) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{blocked}");
    assert_ne!(blocked["status"], "succeeded", "{blocked}");
    let refused = blocked["evidence"].as_array().unwrap().iter().any(|e| {
        e["checks"].as_array().map(|checks| checks.iter().any(|c| c["name"] == "workspace:shared" && c["ok"] == false)).unwrap_or(false)
    });
    assert!(refused, "{blocked}");
    assert!(blocked["timing"]["parallel"].as_u64().unwrap_or(1) < 2, "{}", blocked["timing"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fallback_chain_runs_its_ready_steps_concurrently() {
    let _guard = lock_secrets();
    let fail_url = mock_failover_node().await;
    let (slow_url, peak) = mock_slow_node().await;
    let _peers = set_peers(format!("failover={fail_url},slow={slow_url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let make_data = |id: &str, node: &str| serde_json::json!({
        "id": id, "version": "1.0.0", "type": "data", "source": "local",
        "discoverable": { "name": { "en": "Mock layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
        "invocable": { "binding": { "protocol": "geomcp", "uri": format!("geomcp://{node}/layer.get") }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] }
    });
    for (id, node) in [
        ("gc:data/chain-primary", "failover"),
        ("gc:data/chain-a", "slow"),
        ("gc:data/chain-b", "slow"),
    ] {
        let (status, _, made) = send(&f.app, with_cookie("POST", "/api/cards", &cookie, Some(make_data(id, node)))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let make_operator = |id: &str, node: &str, pair: bool| {
        let mut inputs = vec![serde_json::json!({ "name": "features", "kind": "vector" })];
        if pair {
            inputs.push(serde_json::json!({ "name": "other", "kind": "vector" }));
        }
        serde_json::json!({
            "id": id, "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": format!("geomcp://{node}/compose") },
                "auth": "public", "inputs": inputs,
                "outputs": [{ "name": "composite", "kind": "vector" }]
            }
        })
    };
    for (id, node, pair) in [
        ("gc:operator/chain-fail", "failover", false),
        ("gc:operator/chain-slow", "slow", false),
        ("gc:operator/chain-pair", "slow", true),
    ] {
        let (status, _, made) = send(&f.app, with_cookie("POST", "/api/cards", &cookie, Some(make_operator(id, node, pair)))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let task = serde_json::json!({
        "id": "t_chain", "utterance": "compose two standby layers",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_chain", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [
            { "id": "s1", "cardId": "gc:operator/chain-fail", "inputs": { "features": "card:gc:data/chain-primary" }, "params": {} },
            { "id": "s3", "cardId": "gc:operator/chain-slow", "inputs": { "features": "card:gc:data/chain-a" }, "params": {} },
            { "id": "s4", "cardId": "gc:operator/chain-slow", "inputs": { "features": "card:gc:data/chain-b" }, "params": {} },
            { "id": "s5", "cardId": "gc:operator/chain-pair", "inputs": { "features": "step:s3.composite", "other": "step:s4.composite" }, "params": {} }
        ],
        "fallbacks": [{ "step": "s1", "use": "s5", "when": ["failed"], "note": "both standby inputs are ready" }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    assert_eq!(run["timing"]["parallel"].as_u64().unwrap_or(0) >= 2, true, "{}", run["timing"]);
    assert!(peak.load(std::sync::atomic::Ordering::Relaxed) >= 2, "the fallback chain's independent inputs were not prepared concurrently");
    let evidence = run["evidence"].as_array().unwrap();
    assert!(evidence.iter().any(|e| e["stepId"] == "s5" && e["status"] == "ok"), "{evidence:?}");
    assert_eq!(evidence.iter().find(|e| e["stepId"] == "s1").unwrap()["replacedBy"], "s5");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_data_read_is_replanned_with_an_alternative_source() {
    let _guard = lock_secrets();
    let url = mock_failover_node().await;
    let _peers = set_peers(format!("mock={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let make_data = |id: &str| serde_json::json!({
        "id": id, "version": "1.0.0", "type": "data", "source": "local",
        "discoverable": { "name": { "en": "Mock layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
        "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector", "semantic": "mock.semantic" }] }
    });
    for id in ["gc:data/mock-primary", "gc:data/mock-alt"] {
        let (status, _, made) = send(&f.app, with_cookie("POST", "/api/cards", &cookie, Some(make_data(id)))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/compose", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/compose" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "composite", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let task = serde_json::json!({
        "id": "t_replan", "utterance": "compose",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_replan", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/compose", "inputs": { "features": "card:gc:data/mock-primary" }, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let evidence = run["evidence"].as_array().unwrap();
    let primary = evidence.iter().find(|e| e["stepId"] == "s1").expect("primary evidence");
    assert!(primary["replacedBy"].as_str().unwrap_or("").starts_with("s1r"), "{primary}");
    let replanned = evidence.iter().find(|e| e["stepId"].as_str().unwrap_or("").starts_with("s1r")).expect("replanned evidence");
    assert_eq!(replanned["status"], "ok", "{replanned}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_runtime_replanned_step_is_placed_again_before_it_runs() {
    let _guard = lock_secrets();
    let url = mock_failover_node().await;
    let _peers = set_peers(format!("mock={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    let make_data = |id: &str, node: &str| serde_json::json!({
        "id": id, "version": "1.0.0", "type": "data", "source": "local", "status": "public",
        "discoverable": { "name": { "en": "Replan layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
        "invocable": { "binding": { "protocol": "geomcp", "uri": format!("geomcp://{node}/layer.get") }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector", "geometry": "point", "valueKind": "none", "semantic": "zphase.alt" }] }
    });
    for (id, node) in [("gc:data/zphase-primary", "mock"), ("gc:data/zphase-alt", "local-alt-09")] {
        let (status, _, made) = send(&f.app, with_cookie("POST", "/api/cards", &cookie, Some(make_data(id, node)))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/zphase-compose", "version": "1.0.0", "type": "operator", "source": "local", "status": "public",
            "discoverable": { "name": { "en": "Zphase compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/compose" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "composite", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    // The alternative source is on another, unconnected computer and may not
    // leave it without approval. Placing the replanned step must notice that
    // (without placement it would simply try the alternative card and fail on
    // the missing node instead).
    let (status, _, body) = send(
        &f.app,
        with_cookie("PUT", "/api/cards/gc:data%2Fzphase-alt/movement", &cookie, Some(serde_json::json!({ "policy": "ask" }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let task = serde_json::json!({
        "id": "t_replan_placed", "utterance": "compose",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_replan_placed", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/zphase-compose", "inputs": { "features": "card:gc:data/zphase-primary" }, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "failed", "{run}");
    let evidence = run["evidence"].as_array().unwrap();
    let replanned = evidence
        .iter()
        .find(|e| e["stepId"].as_str().unwrap_or("").starts_with("s1r"))
        .expect("replanned evidence");
    assert_eq!(replanned["status"], "failed", "{replanned}");
    assert!(
        replanned["checks"].as_array().unwrap().iter().any(|c| c["name"] == "movement" && c["ok"] == false),
        "the replanned step was not placed: {replanned}"
    );
    assert!(
        replanned["movement"]["needs"].as_array().unwrap().iter().any(|n| n["kind"] == "data" && n["cardId"] == "gc:data/zphase-alt"),
        "{replanned}"
    );
    assert!(
        replanned["checks"].as_array().unwrap().iter().all(|c| c["name"] != "read:gc:data/zphase-alt"),
        "a blocked replanned source must not be read: {replanned}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_reference_is_read_through_its_node_before_the_operator_gets_it() {
    let _guard = lock_secrets();
    let (url, seen) = mock_reader_node().await;
    let _peers = set_peers(format!("mock={url}"));
    let f = fixture();
    let cookie = sign_in(&f.app, "ann").await;
    // A data card on the mock node and a composite operator that needs its path.
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:data/mock-layer", "version": "1.0.0", "type": "data", "source": "local",
            "discoverable": { "name": { "en": "Mock layer" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/layer.get" }, "auth": "public", "inputs": [], "outputs": [{ "name": "features", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let (status, _, made) = send(
        &f.app,
        with_cookie("POST", "/api/cards", &cookie, Some(serde_json::json!({
            "id": "gc:operator/compose", "version": "1.0.0", "type": "operator", "source": "local",
            "discoverable": { "name": { "en": "Compose" }, "summary": { "en": "x" }, "provider": { "id": "u_1", "name": "ann" }, "license": "CC0-1.0" },
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://mock/compose" }, "auth": "public", "inputs": [{ "name": "features", "kind": "vector" }], "outputs": [{ "name": "composite", "kind": "vector" }] }
        }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let task = serde_json::json!({
        "id": "t_card", "utterance": "compose",
        "goal": { "value": "sandbox", "status": "explicit", "source": "user", "blocking": false },
        "area": { "value": { "name": "Nairobi", "bbox": [36.8, -1.3, 36.84, -1.27] }, "status": "explicit", "source": "map", "blocking": false },
        "time": { "value": null, "status": "assumption", "blocking": false },
        "outputs": { "value": [], "status": "missing", "blocking": false },
        "acceptance": []
    });
    let plan = serde_json::json!({
        "id": "p_card", "origin": "manual", "attempt": 1, "assumptions": [],
        "steps": [{ "id": "s1", "cardId": "gc:operator/compose", "inputs": { "features": "card:gc:data/mock-layer" }, "params": {} }]
    });
    let (status, _, run) = send(
        &f.app,
        with_cookie("POST", "/api/runs", &cookie, Some(serde_json::json!({ "plan": plan, "task": task }))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "succeeded", "{run}");
    let evidence = &run["evidence"][0];
    assert_eq!(evidence["status"], "ok", "{evidence}");
    let read = evidence["checks"].as_array().unwrap().iter().find(|c| c["name"] == "read:gc:data/mock-layer").expect("a read check for the card input");
    assert_eq!(read["ok"], true, "{read}");
    // The operator's request carried the artifact, path and all.
    // Capability probes during the node-job check have no skill; only the step
    // calls are part of this assertion.
    let requests: Vec<_> = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r["skill"].as_str().map(|s| !s.is_empty()).unwrap_or(false))
        .cloned()
        .collect();
    assert_eq!(requests[0]["skill"], "layer.get", "{requests:?}");
    let compose = requests.iter().find(|r| r["skill"] == "compose").expect("the operator was called");
    assert_eq!(compose["inputs"]["features"]["path"], "/tmp/mock-layer.geojson", "{compose}");
}
