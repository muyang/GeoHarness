//! HTTP surface, mirroring the routes the web client already calls.
//!
//! The first slice covers what an empty deployment needs to become usable:
//! health, registration/login/session handling, and read-only card and node
//! listing. Everything else returns the same `{ "error": ... }` shape rather
//! than a bare 404, so the client's error handling keeps working while the
//! remaining routes are ported.

pub mod auth;
pub mod error;
pub mod store;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::store::Shared;

pub fn app(store: Shared) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/auth/register", post(register))
        .route("/api/auth/login", post(login))
        .route("/api/auth/me", get(me))
        .route("/api/auth/logout", post(logout))
        .route("/api/cards", get(list_cards))
        .route("/api/cards/{id}", get(get_card))
        .route("/api/nodes", get(list_nodes))
        .fallback(unported)
        .with_state(store)
}

/// Health is deliberately cheap: it must answer before the store is usable.
async fn health(State(store): State<Shared>) -> Json<Value> {
    let (users, cards) = {
        let state = store.state.lock().expect("store lock");
        (state.users.len(), state.cards.len())
    };
    Json(json!({
        "ok": true,
        "geocard": "rust",
        "adapter": std::env::var("GH_ADAPTER").unwrap_or_else(|_| "local".into()),
        "registry": { "users": users, "cards": cards },
        "llm": false,
        "area": std::env::var("GH_AREA").unwrap_or_else(|_| "wuhan".into()),
    }))
}

fn cookie_of(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

async fn register(
    State(store): State<Shared>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let name = body.get("name").and_then(Value::as_str).unwrap_or("");
    let password = body.get("password").and_then(Value::as_str).unwrap_or("");
    auth::register(&store, name, password)?;
    let (user, token) = auth::login(&store, name, password)?;
    Ok(with_session(&store, &user, &token))
}

async fn login(
    State(store): State<Shared>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let name = body.get("name").and_then(Value::as_str).unwrap_or("");
    let password = body.get("password").and_then(Value::as_str).unwrap_or("");
    let (user, token) = auth::login(&store, name, password)?;
    Ok(with_session(&store, &user, &token))
}

async fn me(State(store): State<Shared>, headers: HeaderMap) -> Json<Value> {
    let user = auth::current_user(&store, cookie_of(&headers).as_deref());
    Json(auth::me_payload(&store, user.as_ref()))
}

async fn logout(State(store): State<Shared>, headers: HeaderMap) -> Response {
    auth::logout(&store, cookie_of(&headers).as_deref());
    let mut response = Json(json!({ "ok": true })).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        auth::session_cookie(None).parse().expect("cookie is ASCII"),
    );
    response
}

/// Cards are opaque JSON in this slice: the seed and the registry search are
/// ported next, and until then the API must not pretend it has results.
async fn list_cards(State(store): State<Shared>) -> Json<Value> {
    let state = store.state.lock().expect("store lock");
    Json(json!({
        "results": state.cards,
        "concepts": [],
        "related": [],
    }))
}

async fn get_card(
    State(store): State<Shared>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let state = store.state.lock().expect("store lock");
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|card| card.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .cloned()
        .map(Json)
        .ok_or_else(|| ApiError::not_found("unknown card"))
}

async fn list_nodes(State(store): State<Shared>) -> Json<Value> {
    let state = store.state.lock().expect("store lock");
    Json(json!({ "nodes": state.nodes }))
}

/// Anything not ported yet answers 501 with the same error envelope, which is
/// honest: a 404 would tell the client the feature does not exist.
async fn unported() -> ApiError {
    ApiError::new(StatusCode::NOT_IMPLEMENTED.as_u16(), "not ported yet")
}

fn with_session(store: &Shared, user: &gh_core::User, token: &str) -> Response {
    let body = auth::me_payload(store, Some(user));
    let mut response = (StatusCode::OK, Json(body)).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        auth::session_cookie(Some(token))
            .parse()
            .expect("cookie is ASCII"),
    );
    response
}