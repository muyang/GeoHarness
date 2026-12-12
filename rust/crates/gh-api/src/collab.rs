//! Projects and chat sessions.
//!
//! Both live in the shared state file as opaque JSON in this port: the fields the
//! API reads and writes are accessed by name, and anything else a session carries
//! (plans, task snapshots, subtasks) is written back untouched. Typing them into
//! structs would be nicer, but a state file written by the TypeScript server is the
//! input here, and a missing field must not stop the server from starting.

use serde_json::{json, Map, Value};

use crate::auth;
use crate::error::ApiError;
use crate::store::Shared;

pub fn now() -> String {
    gh_core::now_iso()
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// `convBrief()`: the row the session list renders.
pub fn brief(store: &Shared, conv: &Value, runs: &[Value]) -> Value {
    let id = text(conv, "id").unwrap_or_default();
    let user_id = text(conv, "userId").unwrap_or_default();
    let chat_len = conv
        .get("chat")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let session_runs: Vec<&Value> = runs
        .iter()
        .filter(|r| text(r, "sessionId") == Some(id))
        .collect();
    let goal = conv
        .get("task")
        .and_then(|t| t.get("goal"))
        .and_then(|g| g.get("value"))
        .cloned()
        .unwrap_or(Value::Null);
    let area = conv
        .get("task")
        .and_then(|t| t.get("area"))
        .and_then(|a| a.get("value"))
        .and_then(|v| v.get("name"))
        .cloned()
        .unwrap_or(Value::Null);
    let by = {
        let state = store.state.lock().expect("store lock");
        state
            .user_by_id(user_id)
            .map(|u| u.name.clone())
            .unwrap_or_else(|| user_id.to_string())
    };
    json!({
        "id": id,
        "title": text(conv, "title").unwrap_or("New session"),
        "pinned": conv.get("pinned").and_then(Value::as_bool).unwrap_or(false),
        "createdAt": text(conv, "createdAt"),
        "updatedAt": text(conv, "updatedAt"),
        "userId": user_id,
        "by": by,
        "messages": chat_len,
        "runs": session_runs.len(),
        "lastStatus": session_runs.last().and_then(|r| r.get("status")).cloned(),
        "goal": goal,
        "area": area,
    })
}

fn runs_of(store: &Shared) -> Vec<Value> {
    store
        .state
        .lock()
        .expect("store lock")
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// `convAccess()`: membership of the session's project, and authorship for writes.
fn access(
    store: &Shared,
    user: &gh_core::User,
    id: &str,
    write: bool,
) -> Result<Value, ApiError> {
    let (conv, project_id, owner_id) = {
        let state = store.state.lock().expect("store lock");
        let conv = state
            .conversations
            .iter()
            .find(|c| text(c, "id") == Some(id))
            .cloned()
            .ok_or_else(|| ApiError::not_found("unknown session"))?;
        (
            conv.clone(),
            text(&conv, "projectId").unwrap_or_default().to_string(),
            text(&conv, "userId").unwrap_or_default().to_string(),
        )
    };
    let role = {
        let state = store.state.lock().expect("store lock");
        state
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .and_then(|p| {
                p.members
                    .iter()
                    .find(|m| m.user_id == user.id)
                    .map(|m| m.role)
            })
    };
    let Some(role) = role else {
        return Err(ApiError::new(
            403,
            "not a member of this session's project",
        ));
    };
    if write && owner_id != user.id && role != gh_core::ProjectRole::Owner {
        return Err(ApiError::new(
            403,
            "only its author or a project owner changes a session",
        ));
    }
    Ok(conv)
}

pub fn list(
    store: &Shared,
    user: &gh_core::User,
    project: &gh_core::Project,
    query: Option<&str>,
    mine_only: bool,
) -> Value {
    let runs = runs_of(store);
    let needle = query.unwrap_or("").trim().to_lowercase();
    let state = store.state.lock().expect("store lock");
    let mut list: Vec<Value> = state
        .conversations
        .iter()
        .filter(|c| text(c, "projectId") == Some(project.id.as_str()))
        .filter(|c| !mine_only || text(c, "userId") == Some(user.id.as_str()))
        .filter(|c| {
            if needle.is_empty() {
                return true;
            }
            let title = text(c, "title").unwrap_or("").to_lowercase();
            let in_chat = c
                .get("chat")
                .and_then(Value::as_array)
                .map(|messages| {
                    messages.iter().any(|m| {
                        text(m, "text")
                            .map(|t| t.to_lowercase().contains(&needle))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false);
            title.contains(&needle) || in_chat
        })
        .cloned()
        .collect();
    drop(state);
    // Pinned first, then most recently updated — the same comparator as TypeScript.
    list.sort_by(|a, b| {
        let pin = |v: &Value| v.get("pinned").and_then(Value::as_bool).unwrap_or(false) as i32;
        pin(b)
            .cmp(&pin(a))
            .then_with(|| text(b, "updatedAt").unwrap_or("").cmp(text(a, "updatedAt").unwrap_or("")))
    });
    let sessions: Vec<Value> = list
        .iter()
        .take(200)
        .map(|c| brief(store, c, &runs))
        .collect();
    json!({ "project": project.id, "sessions": sessions })
}

pub fn create(
    store: &Shared,
    user: &gh_core::User,
    project: &gh_core::Project,
    title: Option<&str>,
) -> Result<Value, ApiError> {
    let stamp = now();
    let title = title
        .map(|t| t.trim().chars().take(120).collect::<String>())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "New session".to_string());
    let conv = json!({
        "id": gh_core::new_id("s"),
        "projectId": project.id,
        "userId": user.id,
        "title": title,
        "createdAt": stamp,
        "updatedAt": stamp,
        "chat": [],
    });
    let mut state = store.state.lock().expect("store lock");
    state.conversations.push(conv.clone());
    store.save(&state)?;
    let runs = state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    drop(state);
    Ok(brief(store, &conv, &runs))
}

pub fn get(store: &Shared, user: &gh_core::User, id: &str) -> Result<Value, ApiError> {
    let conv = access(store, user, id, false)?;
    let runs = runs_of(store);
    let mut detail = brief(store, &conv, &runs);
    let obj = detail.as_object_mut().expect("brief is an object");
    obj.insert(
        "chat".into(),
        conv.get("chat").cloned().unwrap_or_else(|| json!([])),
    );
    obj.insert(
        "task".into(),
        conv.get("task").cloned().unwrap_or(Value::Null),
    );
    obj.insert(
        "planResult".into(),
        conv.get("planResult").cloned().unwrap_or(Value::Null),
    );
    obj.insert(
        "subtasks".into(),
        conv.get("subtasks").cloned().unwrap_or_else(|| json!([])),
    );
    obj.insert(
        "assets".into(),
        conv.get("assets").cloned().unwrap_or_else(|| json!([])),
    );
    let last_run = conv
        .get("lastRunId")
        .and_then(Value::as_str)
        .and_then(|last| {
            runs.iter()
                .find(|r| text(r, "id") == Some(last))
                .cloned()
        })
        .unwrap_or(Value::Null);
    obj.insert("lastRun".into(), last_run);
    // Runs are not modelled yet, so the history is whatever the state file holds.
    obj.insert(
        "history".into(),
        Value::Array(
            runs.iter()
                .filter(|r| text(r, "sessionId") == Some(id))
                .rev()
                .take(50)
                .cloned()
                .collect(),
        ),
    );
    Ok(detail)
}

/// `PUT /api/conversations/:id`: only the fields present in the body change.
pub fn update(
    store: &Shared,
    user: &gh_core::User,
    id: &str,
    body: &Map<String, Value>,
) -> Result<Value, ApiError> {
    access(store, user, id, true)?;
    let mut state = store.state.lock().expect("store lock");
    let position = state
        .conversations
        .iter()
        .position(|c| text(c, "id") == Some(id))
        .ok_or_else(|| ApiError::not_found("unknown session"))?;

    {
        let conv = state.conversations[position]
            .as_object_mut()
            .ok_or_else(|| ApiError::new(500, "session is not an object"))?;

        if let Some(title) = body.get("title").and_then(Value::as_str) {
            let trimmed: String = title.trim().chars().take(120).collect();
            if !trimmed.is_empty() {
                conv.insert("title".into(), json!(trimmed));
            }
        }
        if let Some(pinned) = body.get("pinned").and_then(Value::as_bool) {
            conv.insert("pinned".into(), json!(pinned));
        }
        if let Some(chat) = body.get("chat").and_then(Value::as_array) {
            let messages: Vec<Value> = chat
                .iter()
                .rev()
                .take(300)
                .rev()
                .map(|m| {
                    let role = if m.get("role").and_then(Value::as_str) == Some("user") {
                        "user"
                    } else {
                        "system"
                    };
                    let text: String = m
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .chars()
                        .take(4000)
                        .collect();
                    let mut out = json!({ "role": role, "text": text });
                    if let Some(run_id) = m.get("runId").and_then(Value::as_str) {
                        out["runId"] = json!(run_id);
                    }
                    out
                })
                .collect();
            // An untitled session takes its first question as its title.
            let current_title = conv.get("title").and_then(Value::as_str).unwrap_or("");
            if current_title == "New session" {
                if let Some(first) = messages
                    .iter()
                    .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                {
                    let text = first.get("text").and_then(Value::as_str).unwrap_or("");
                    conv.insert("title".into(), json!(text.chars().take(80).collect::<String>()));
                }
            }
            conv.insert("chat".into(), Value::Array(messages));
        }
        // Large snapshots are discarded rather than written (400 KB cap).
        for (field, key) in [
            ("task", "task"),
            ("planResult", "planResult"),
            ("subtasks", "subtasks"),
        ] {
            if let Some(value) = body.get(field) {
                let too_big = serde_json::to_string(value).map(|s| s.len()).unwrap_or(0) > 400_000;
                if !too_big {
                    conv.insert(key.into(), value.clone());
                }
            }
        }
        if let Some(assets) = body.get("assets") {
            if assets.is_array() {
                conv.insert("assets".into(), assets.clone());
            }
        }
        if let Some(last) = body.get("lastRunId") {
            if last.is_null() {
                conv.remove("lastRunId");
            } else {
                conv.insert("lastRunId".into(), last.clone());
            }
        }
        conv.insert("updatedAt".into(), json!(now()));
    }

    let updated = state.conversations[position].clone();
    store.save(&state)?;
    let runs = state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    drop(state);
    Ok(brief(store, &updated, &runs))
}

pub fn delete(store: &Shared, user: &gh_core::User, id: &str) -> Result<Value, ApiError> {
    access(store, user, id, true)?;
    let mut state = store.state.lock().expect("store lock");
    state.conversations.retain(|c| text(c, "id") != Some(id));
    store.save(&state)?;
    Ok(json!({ "ok": true }))
}

/// Project-level counts for the projects page.
pub fn project_stats(store: &Shared, user: &gh_core::User) -> Value {
    let state = store.state.lock().expect("store lock");
    let runs = state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Map::new();
    for project in state.projects_of(&user.id) {
        let sessions: Vec<&Value> = state
            .conversations
            .iter()
            .filter(|c| text(c, "projectId") == Some(project.id.as_str()))
            .collect();
        let project_runs: Vec<&Value> = runs
            .iter()
            .filter(|r| text(r, "projectId") == Some(project.id.as_str()))
            .collect();
        let cards = state
            .ownership
            .values()
            .filter(|o| o.project_id == project.id)
            .count();
        let mut stamps: Vec<String> = project_runs
            .iter()
            .filter_map(|r| text(r, "createdAt").map(str::to_string))
            .chain(
                sessions
                    .iter()
                    .filter_map(|c| text(c, "updatedAt").map(str::to_string)),
            )
            .collect();
        stamps.sort();
        out.insert(
            project.id.clone(),
            json!({
                "sessions": sessions.len(),
                "runs": project_runs.len(),
                "cards": cards,
                "lastActive": stamps.last(),
            }),
        );
    }
    Value::Object(out)
}

/// Used by the project routes; kept here so the role rule has one home.
pub fn require_owner(
    store: &Shared,
    user: &gh_core::User,
    project_id: &str,
) -> Result<gh_core::Project, ApiError> {
    let state = store.state.lock().expect("store lock");
    let project = state
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .cloned()
        .ok_or_else(|| ApiError::not_found("unknown project"))?;
    let is_owner = project
        .members
        .iter()
        .any(|m| m.user_id == user.id && m.role == gh_core::ProjectRole::Owner);
    if !is_owner && user.role != gh_core::Role::Admin {
        return Err(ApiError::new(403, "only project owners change the project"));
    }
    Ok(project)
}

/// `auth::require_project` returns the project for a role; projects also need the
/// reverse direction (create one), so keep the tiny helper next to its users.
pub fn projects_payload(store: &Shared, user: &gh_core::User) -> Value {
    auth::me_payload(store, Some(user))
        .get("projects")
        .cloned()
        .unwrap_or_else(|| json!([]))
}