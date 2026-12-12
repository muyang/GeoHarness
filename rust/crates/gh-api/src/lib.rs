//! HTTP surface, mirroring the routes the web client already calls.
//!
//! The first slice covers what an empty deployment needs to become usable:
//! health, registration/login/session handling, and read-only card and node
//! listing. Everything else returns the same `{ "error": ... }` shape rather
//! than a bare 404, so the client's error handling keeps working while the
//! remaining routes are ported.

pub mod auth;
pub mod cards;
pub mod error;
pub mod store;
pub mod value;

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
        .route("/api/cards", get(list_cards).post(create_card))
        .route("/api/cards/validate", post(validate_card))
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

/// `POST /api/cards/validate`: the same check object the TypeScript server
/// returns, so the editor's panel needs no change.
async fn validate_card(Json(body): Json<Value>) -> Json<Value> {
    Json(cards::check_card(&body).to_json())
}

/// `POST /api/cards`: a signed-in user registers a card in a project they edit.
async fn create_card(
    State(store): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let user = auth::current_user(&store, cookie_of(&headers).as_deref())
        .ok_or_else(ApiError::unauthorized)?;
    let project_header = headers
        .get("x-gh-project")
        .and_then(|value| value.to_str().ok());
    let project = auth::require_project(
        &store,
        &user,
        project_header,
        gh_core::ProjectRole::Editor,
    )?;

    let mut input = body;
    if let Some(map) = input.as_object_mut() {
        map.insert("source".into(), json!("local"));
        map.insert("status".into(), json!("draft"));
    }
    let result = cards::check_card(&input);
    let Some(mut card) = result.card.clone() else {
        let messages: Vec<String> = result
            .checks
            .iter()
            .map(|check| check.message.clone())
            .collect();
        return Err(ApiError::bad_request(messages.join("; ")));
    };
    let id = card
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut state = store.state.lock().expect("store lock");
    let existing = state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .cloned();
    if let Some(existing) = &existing {
        let source = existing.get("source").and_then(Value::as_str);
        let owner = state.ownership.get(&id).map(|o| o.user_id.as_str());
        let someone_else = source != Some("local")
            || (owner.is_some() && owner != Some(user.id.as_str()));
        if someone_else && user.role != gh_core::Role::Admin {
            return Err(ApiError::new(
                409,
                format!("id {id} belongs to someone else; choose another"),
            ));
        }
        if existing.get("status").and_then(Value::as_str) == Some("review") {
            return Err(ApiError::new(
                409,
                "card is under review; wait for the decision",
            ));
        }
    }

    // The provider is the caller, not whatever the payload claimed.
    card["discoverable"]["provider"] = json!({ "id": user.id, "name": user.name });
    state.user_cards.retain(|c| c.get("id").and_then(Value::as_str) != Some(id.as_str()));
    state.user_cards.push(card);
    state.ownership.insert(
        id,
        gh_store::Ownership {
            user_id: user.id.clone(),
            project_id: project.id.clone(),
        },
    );
    store.save(&state)?;
    Ok(Json(result.to_json()))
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