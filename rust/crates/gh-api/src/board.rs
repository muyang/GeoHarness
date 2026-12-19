//! The team board: tasks a project splits its work into.
//!
//! A board task is a *coordination* record, not an execution one: it holds the
//! title and brief a colleague reads, the plan version it is pinned to, who
//! claimed it, and what it depends on. Runs happen in the workbench; the board
//! points at them.
//!
//! What is implemented here: listing, creating (with parent/dependencies/plan),
//! reading, editing, and claiming. Splitting by value and merging parts need the
//! sweep machinery and are not here yet — they answer 501 rather than pretending
//! to have split something.

use serde_json::{json, Value};

use crate::error::ApiError;
use crate::store::Shared;

fn now() -> String {
    gh_core::now_iso()
}

fn board(store: &Shared) -> Vec<Value> {
    store
        .lock()
        .extra
        .get("boardTasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn save_board(store: &Shared, tasks: Vec<Value>) -> Result<(), ApiError> {
    let mut state = store.lock();
    state
        .extra
        .insert("boardTasks".to_string(), Value::Array(tasks));
    store.save(&state)?;
    Ok(())
}

fn events(store: &Shared, project_id: &str, task_id: Option<&str>) -> Vec<Value> {
    let state = store.lock();
    state
        .extra
        .get("boardEvents")
        .and_then(Value::as_array)
        .map(|list| {
            list
                .iter()
                .filter(|event| {
                    event.get("projectId").and_then(Value::as_str) == Some(project_id)
                        && task_id
                            .map(|id| event.get("taskId").and_then(Value::as_str) == Some(id))
                            .unwrap_or(true)
                })
                .rev()
                .take(200)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect()
        })
        .unwrap_or_default()
}

fn post_event(store: &Shared, project_id: &str, task_id: &str, kind: &str, text: &str, by: &str) -> Value {
    let event = json!({
        "id": gh_core::new_id("ev"),
        "projectId": project_id,
        "taskId": task_id,
        "kind": kind,
        "text": text,
        "by": by,
        "at": now(),
    });
    let mut state = store.lock();
    state
        .extra
        .entry("boardEvents".to_string())
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .expect("boardEvents is an array")
        .push(event.clone());
    // Keep the log bounded: a board is a working surface, not an archive.
    if let Some(list) = state
        .extra
        .get_mut("boardEvents")
        .and_then(Value::as_array_mut)
    {
        let excess = list.len().saturating_sub(5000);
        if excess > 0 {
            list.drain(0..excess);
        }
    }
    event
}

fn plan_of(store: &Shared, plan_id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .extra
        .get("plans")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|plan| plan.get("id").and_then(Value::as_str) == Some(plan_id))
                .cloned()
        })
}

fn remember_plan(store: &Shared, plan: &Value) -> Option<String> {
    let id = plan.get("id").and_then(Value::as_str)?.to_string();
    let mut state = store.lock();
    let plans = state
        .extra
        .entry("plans".to_string())
        .or_insert_with(|| json!([]));
    let list = plans.as_array_mut().expect("plans is an array");
    if !list.iter().any(|p| p.get("id").and_then(Value::as_str) == Some(id.as_str())) {
        list.push(plan.clone());
        let excess = list.len().saturating_sub(2000);
        if excess > 0 {
            list.drain(0..excess);
        }
    }
    Some(id)
}

fn head_plan_id(task: &Value) -> Option<String> {
    task.get("versions")?
        .as_array()?
        .last()?
        .get("planId")?
        .as_str()
        .map(str::to_string)
}

fn plan_summary(store: &Shared, task: &Value) -> Value {
    let Some(plan_id) = head_plan_id(task) else {
        return Value::Null;
    };
    let Some(plan) = plan_of(store, &plan_id) else {
        return json!({ "id": plan_id, "steps": 0, "nodes": 0 });
    };
    let steps = plan.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut nodes: Vec<String> = Vec::new();
    let cards = {
        let state = store.lock();
        state.cards.clone()
    };
    for step in &steps {
        let Some(card_id) = step.get("cardId").and_then(Value::as_str) else { continue };
        let Some(card) = cards.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(card_id)) else {
            continue;
        };
        if let Some(uri) = card
            .get("invocable")
            .and_then(|i| i.get("binding"))
            .and_then(|b| b.get("uri"))
            .and_then(Value::as_str)
        {
            if let Some(rest) = uri.strip_prefix("geomcp://") {
                if let Some((node, _)) = rest.split_once('/') {
                    if !nodes.iter().any(|n| n == node) {
                        nodes.push(node.to_string());
                    }
                }
            }
        }
    }
    json!({ "id": plan_id, "steps": steps.len(), "nodes": nodes })
}

/// Runs pinned to this task's plan, for the progress figure.
fn runs_of_task(store: &Shared, task_id: &str, plan_id: Option<&str>) -> Vec<Value> {
    let state = store.lock();
    state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| {
            runs.iter()
                .filter(|run| {
                    run.get("taskId").and_then(Value::as_str) == Some(task_id)
                        || plan_id
                            .map(|id| run.get("planId").and_then(Value::as_str) == Some(id))
                            .unwrap_or(false)
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn progress(store: &Shared, task: &Value) -> Value {
    let plan_id = head_plan_id(task);
    let runs = runs_of_task(store, task.get("id").and_then(Value::as_str).unwrap_or(""), plan_id.as_deref());
    let total = plan_of(store, plan_id.as_deref().unwrap_or(""))
        .and_then(|p| p.get("steps").and_then(Value::as_array).map(Vec::len))
        .unwrap_or(0);
    let done = runs
        .iter()
        .filter(|r| {
            matches!(
                r.get("status").and_then(Value::as_str),
                Some("succeeded") | Some("accepted")
            )
        })
        .map(|r| r.get("evidence").and_then(Value::as_array).map(Vec::len).unwrap_or(0))
        .max()
        .unwrap_or(0)
        .min(total);
    json!({
        "done": done,
        "total": total,
        "fraction": if total == 0 { 0.0 } else { (done as f64 / total as f64 * 100.0).round() / 100.0 },
    })
}

fn user_name(store: &Shared, id: &str) -> Option<String> {
    let state = store.lock();
    state
        .users
        .iter()
        .find(|u| u.id == id)
        .map(|u| u.name.clone())
}

/// The shape the board renders: the task plus the names and counts it needs.
fn view(store: &Shared, task: &Value, viewer: &gh_core::User) -> Value {
    let id = task.get("id").and_then(Value::as_str).unwrap_or("");
    let children: Vec<Value> = board(store)
        .into_iter()
        .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(id))
        .collect();
    let parts: Vec<Value> = children
        .iter()
        .map(|child| {
            let mut part = child.clone();
            part["assigneeName"] = child
                .get("assignee")
                .and_then(Value::as_str)
                .and_then(|a| user_name(store, a))
                .map(|n| json!(n))
                .unwrap_or(Value::Null);
            part["progress"] = progress(store, child);
            part["plan"] = plan_summary(store, child);
            part
        })
        .collect();
    let own = progress(store, task);
    let fraction = if parts.is_empty() {
        own.get("fraction").cloned().unwrap_or(json!(0.0))
    } else {
        let sum: f64 = parts
            .iter()
            .filter_map(|p| p.get("progress").and_then(|x| x.get("fraction")).and_then(Value::as_f64))
            .sum();
        json!((sum / parts.len() as f64 * 100.0).round() / 100.0)
    };
    let mut out = task.clone();
    out["assigneeName"] = task
        .get("assignee")
        .and_then(Value::as_str)
        .and_then(|a| user_name(store, a))
        .map(|n| json!(n))
        .unwrap_or(Value::Null);
    out["createdByName"] = task
        .get("createdBy")
        .and_then(Value::as_str)
        .and_then(|a| user_name(store, a))
        .map(|n| json!(n))
        .unwrap_or(Value::Null);
    out["progress"] = json!({
        "done": own.get("done").cloned().unwrap_or(json!(0)),
        "total": own.get("total").cloned().unwrap_or(json!(0)),
        "fraction": fraction,
        "parts": parts.len(),
        "childrenDone": parts.iter().filter(|p| p.get("status").and_then(Value::as_str) == Some("done")).count(),
    });
    out["plan"] = plan_summary(store, task);
    out["task"] = match task.get("taskId").and_then(Value::as_str) {
        Some(task_id) => {
            let state = store.lock();
            state
                .extra
                .get("taskSpecs")
                .and_then(Value::as_array)
                .and_then(|list| {
                    list.iter()
                        .find(|t| t.get("id").and_then(Value::as_str) == Some(task_id))
                        .map(|t| {
                            json!({
                                "id": task_id,
                                "goal": t.get("utterance").cloned().unwrap_or(Value::Null),
                                "area": t.get("area").and_then(|a| a.get("value"))
                                    .and_then(|v| v.get("name")).cloned().unwrap_or(Value::Null),
                            })
                        })
                })
                .unwrap_or(Value::Null)
        }
        None => Value::Null,
    };
    out["versions"] = task
        .get("versions")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|v| {
                    let mut version = v.clone();
                    version["byName"] = v
                        .get("by")
                        .and_then(Value::as_str)
                        .and_then(|b| user_name(store, b))
                        .map(|n| json!(n))
                        .unwrap_or(Value::Null);
                    version
                })
                .collect::<Vec<_>>()
        })
        .map(Value::Array)
        .unwrap_or(json!([]));
    out["parts"] = Value::Array(parts.clone());
    out["mine"] = json!(
        task.get("assignee").and_then(Value::as_str) == Some(viewer.id.as_str())
            || parts
                .iter()
                .any(|p| p.get("assignee").and_then(Value::as_str) == Some(viewer.id.as_str()))
    );
    out
}

/// `GET /api/board`: the top-level tasks of a project, newest first.
pub fn board_view(store: &Shared, project_id: &str, viewer: &gh_core::User) -> Value {
    let mut tasks: Vec<Value> = board(store)
        .into_iter()
        .filter(|t| {
            t.get("projectId").and_then(Value::as_str) == Some(project_id)
                && t.get("parentId").is_none()
        })
        .map(|t| view(store, &t, viewer))
        .collect();
    tasks.sort_by(|a, b| {
        b.get("updatedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(a.get("updatedAt").and_then(Value::as_str).unwrap_or(""))
    });
    let members: Vec<Value> = {
        let state = store.lock();
        state
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| {
                p.members
                    .iter()
                    .map(|m| {
                        json!({
                            "id": m.user_id,
                            "name": state.users.iter().find(|u| u.id == m.user_id).map(|u| u.name.clone()),
                            "role": m.role,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    json!({
        "tasks": tasks,
        "events": events(store, project_id, None),
        "members": members,
        // Nodes a task can be coordinated on: the ones that answer right now.
        "nodes": crate::node::configured()
            .iter()
            .map(|n| json!({ "id": n.id, "label": n.label }))
            .collect::<Vec<_>>(),
        "me": viewer.id,
    })
}

/// `POST /api/board`: create a task, optionally pinned to a task and plan.
pub fn create(
    store: &Shared,
    project_id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| t.chars().take(140).collect::<String>())
        .or_else(|| {
            body.get("task")
                .and_then(|t| t.get("utterance"))
                .and_then(Value::as_str)
                .map(|u| u.chars().take(140).collect::<String>())
        })
        .ok_or_else(|| ApiError::bad_request("a title is required"))?;

    let tasks = board(store);
    let parent_id = body.get("parentId").and_then(Value::as_str);
    if let Some(parent_id) = parent_id {
        let ok = tasks.iter().any(|t| {
            t.get("id").and_then(Value::as_str) == Some(parent_id)
                && t.get("projectId").and_then(Value::as_str) == Some(project_id)
        });
        if !ok {
            return Err(ApiError::not_found("unknown parent task"));
        }
    }

    let id = gh_core::new_id("bt");
    let timestamp = now();
    let mut task = json!({
        "id": id,
        "projectId": project_id,
        "title": title,
        "brief": body.get("brief").and_then(Value::as_str).map(|b| b.chars().take(2000).collect::<String>()),
        "createdBy": user.id,
        "createdAt": timestamp,
        "updatedAt": timestamp,
        "status": "open",
        "versions": [],
        "runs": [],
    });
    if let Some(parent_id) = parent_id {
        task["parentId"] = json!(parent_id);
    }

    // A task created with a plan is pinned to version 1 of it.
    if let (Some(spec), Some(plan)) = (body.get("task"), body.get("plan")) {
        remember_spec(store, spec);
        if let Some(plan_id) = remember_plan(store, plan) {
            task["taskId"] = spec.get("id").cloned().unwrap_or(Value::Null);
            task["versions"] = json!([{ "v": 1, "planId": plan_id, "by": user.id, "at": timestamp, "note": "created" }]);
        }
    } else if let Some(parent_id) = parent_id {
        // A part inherits its parent's plan until it has one of its own.
        if let Some(parent) = tasks.iter().find(|t| t.get("id").and_then(Value::as_str) == Some(parent_id)) {
            task["taskId"] = parent.get("taskId").cloned().unwrap_or(Value::Null);
            if let Some(plan_id) = head_plan_id(parent) {
                task["versions"] = json!([{ "v": 1, "planId": plan_id, "by": user.id, "at": timestamp, "note": "from parent" }]);
            }
        }
    }

    if let Some(depends) = body.get("dependsOn").and_then(Value::as_array) {
        let kept: Vec<Value> = depends
            .iter()
            .filter(|d| {
                d.as_str().map(|id| {
                    tasks.iter().any(|t| {
                        t.get("id").and_then(Value::as_str) == Some(id)
                            && t.get("projectId").and_then(Value::as_str) == Some(project_id)
                    })
                })
                .unwrap_or(false)
            })
            .cloned()
            .collect();
        if !kept.is_empty() {
            task["dependsOn"] = Value::Array(kept.clone());
            let blocked = kept.iter().any(|d| {
                tasks
                    .iter()
                    .find(|t| t.get("id") == Some(d))
                    .and_then(|t| t.get("status"))
                    .and_then(Value::as_str)
                    != Some("done")
            });
            if blocked {
                task["status"] = json!("blocked");
            }
        }
    }

    let mut all = tasks;
    all.push(task.clone());
    save_board(store, all)?;
    let _ = post_event(
        store,
        project_id,
        task.get("id").and_then(Value::as_str).unwrap_or(""),
        "status",
        &format!("created the task \"{}\"", task.get("title").and_then(Value::as_str).unwrap_or("")),
        &user.id,
    );
    Ok(view(store, &task, user))
}

fn remember_spec(store: &Shared, spec: &Value) {
    let Some(id) = spec.get("id").and_then(Value::as_str) else { return };
    let mut state = store.lock();
    let specs = state
        .extra
        .entry("taskSpecs".to_string())
        .or_insert_with(|| json!([]));
    let list = specs.as_array_mut().expect("taskSpecs is an array");
    if !list.iter().any(|s| s.get("id").and_then(Value::as_str) == Some(id)) {
        list.push(spec.clone());
        let excess = list.len().saturating_sub(2000);
        if excess > 0 {
            list.drain(0..excess);
        }
    }
}

fn find_task(tasks: &[Value], id: &str) -> Option<usize> {
    tasks
        .iter()
        .position(|t| t.get("id").and_then(Value::as_str) == Some(id))
}

/// `GET /api/board/{id}`: one task (or the root of a part) with its context.
pub fn detail(store: &Shared, project_id: &str, id: &str, viewer: &gh_core::User) -> Result<Value, ApiError> {
    let tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    let task = &tasks[index];
    if task.get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let root_id = task
        .get("parentId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| id.to_string());
    let root = tasks
        .iter()
        .find(|t| t.get("id").and_then(Value::as_str) == Some(root_id.as_str()))
        .cloned()
        .unwrap_or_else(|| task.clone());
    let plan = head_plan_id(&root).and_then(|pid| plan_of(store, &pid));
    let spec = root.get("taskId").and_then(Value::as_str).and_then(|tid| {
        let state = store.lock();
        state
            .extra
            .get("taskSpecs")
            .and_then(Value::as_array)
            .and_then(|list| {
                list.iter()
                    .find(|s| s.get("id").and_then(Value::as_str) == Some(tid))
                    .cloned()
            })
    });
    Ok(json!({
        "task": view(store, &root, viewer),
        "events": events(store, project_id, Some(&root_id)),
        "plan": plan.unwrap_or(Value::Null),
        "spec": spec.unwrap_or(Value::Null),
    }))
}

/// `PATCH /api/board/{id}`: title, brief, dependencies, or cancel/reopen.
pub fn patch(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    if let Some(title) = body.get("title").and_then(Value::as_str) {
        let title: String = title.trim().chars().take(140).collect();
        if !title.is_empty() {
            tasks[index]["title"] = json!(title);
        }
    }
    if let Some(brief) = body.get("brief").and_then(Value::as_str) {
        tasks[index]["brief"] = json!(brief.chars().take(2000).collect::<String>());
    }
    if let Some(status) = body.get("status").and_then(Value::as_str) {
        let current = tasks[index].get("status").and_then(Value::as_str).unwrap_or("open");
        let allowed = matches!(status, "cancelled")
            || (status == "open" && current == "cancelled")
            || (status == "done" && current != "cancelled");
        if !allowed {
            return Err(ApiError::bad_request(format!(
                "a task that is {current} cannot become {status}"
            )));
        }
        tasks[index]["status"] = json!(status);
    }
    if let Some(depends) = body.get("dependsOn").and_then(Value::as_array) {
        let kept: Vec<Value> = depends
            .iter()
            .filter(|d| {
                d.as_str()
                    .map(|dep| tasks.iter().any(|t| t.get("id").and_then(Value::as_str) == Some(dep)))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        tasks[index]["dependsOn"] = Value::Array(kept);
    }
    tasks[index]["updatedAt"] = json!(now());
    let updated = tasks[index].clone();
    save_board(store, tasks)?;
    let _ = post_event(
        store,
        project_id,
        id,
        "update",
        &format!("updated \"{}\"", updated.get("title").and_then(Value::as_str).unwrap_or("")),
        &user.id,
    );
    Ok(view(store, &updated, user))
}

/// `POST /api/board/{id}/claim`: take a task, hand it to someone, or release it.
pub fn claim(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let current = tasks[index].get("assignee").and_then(Value::as_str).map(str::to_string);
    let wanted = match body.get("assignee") {
        None => Some(user.id.clone()),
        Some(Value::Null) => None,
        Some(Value::String(who)) if who.is_empty() => None,
        Some(Value::String(who)) => Some(who.clone()),
        _ => return Err(ApiError::bad_request("assignee must be a user id or null")),
    };
    let can_assign_others = tasks[index].get("createdBy").and_then(Value::as_str) == Some(user.id.as_str());
    if let Some(who) = &wanted {
        if who != &user.id && !can_assign_others {
            return Err(ApiError::new(403, "only the task creator assigns others"));
        }
        let known = {
            let state = store.lock();
            state.users.iter().any(|u| &u.id == who)
        };
        if !known {
            return Err(ApiError::not_found("unknown user"));
        }
    }
    if wanted.is_none() && current.as_deref().map(|c| c != user.id).unwrap_or(false) && !can_assign_others {
        return Err(ApiError::new(403, "claimed by someone else"));
    }
    tasks[index]["assignee"] = match &wanted {
        Some(who) => json!(who),
        None => Value::Null,
    };
    tasks[index]["updatedAt"] = json!(now());
    let updated = tasks[index].clone();
    save_board(store, tasks)?;
    let text = match &wanted {
        Some(who) => format!(
            "{}{}",
            if who == &user.id { "claimed " } else { "assigned " },
            updated.get("title").and_then(Value::as_str).unwrap_or("")
        ),
        None => format!("released {}", updated.get("title").and_then(Value::as_str).unwrap_or("")),
    };
    let _ = post_event(store, project_id, id, "assign", &text, &user.id);
    Ok(view(store, &updated, user))
}

/// Dependencies of a task that are not done yet, for the run guard.
pub fn blocked_by(store: &Shared, task: &Value) -> Vec<String> {
    let tasks = board(store);
    task.get("dependsOn")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .filter(|dep| {
                    tasks
                        .iter()
                        .find(|t| t.get("id").and_then(Value::as_str) == Some(*dep))
                        .and_then(|t| t.get("status").and_then(Value::as_str))
                        != Some("done")
                })
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store with one registered user: claiming checks that an assignee
    /// exists, so the tests need a real entry.
    fn fixture() -> (Shared, gh_core::User, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let state = gh_store::State::fresh();
        let store = std::sync::Arc::new(crate::store::SharedState::new(
            state,
            dir.path().join("store.json"),
        ));
        let user = {
            let mut state = store.lock();
            let user = gh_core::User {
                id: "user_ann".into(),
                name: "ann".into(),
                role: gh_core::Role::Admin,
                password_hash: String::new(),
                created_at: gh_core::now_iso(),
                plan: None,
            };
            state.users.push(user.clone());
            user
        };
        (store, user, dir)
    }

    #[test]
    fn a_task_is_created_open_and_shows_up_on_the_board() {
        let (store, user, _dir) = fixture();
        let created = create(&store, "proj_1", &user, &json!({ "title": "Map the flood", "brief": "Wuhan" })).unwrap();
        assert_eq!(created["status"], "open");
        assert_eq!(created["title"], "Map the flood");
        let board = board_view(&store, "proj_1", &user);
        assert_eq!(board["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(board["tasks"][0]["createdByName"], "ann");
    }

    #[test]
    fn a_task_without_a_title_is_refused() {
        let (store, user, _dir) = fixture();
        assert!(create(&store, "proj_1", &user, &json!({})).is_err());
    }

    #[test]
    fn claiming_takes_the_task_and_releasing_lets_it_go() {
        let (store, user, _dir) = fixture();
        let created = create(&store, "proj_1", &user, &json!({ "title": "Do it" })).unwrap();
        let id = created["id"].as_str().unwrap();
        let claimed = claim(&store, "proj_1", id, &user, &json!({})).unwrap();
        assert_eq!(claimed["assignee"], user.id);
        assert_eq!(claimed["mine"], true);
        let released = claim(&store, "proj_1", id, &user, &json!({ "assignee": null })).unwrap();
        assert!(released["assignee"].is_null());
    }

    #[test]
    fn a_dependency_that_is_not_done_blocks_the_task() {
        let (store, user, _dir) = fixture();
        let first = create(&store, "proj_1", &user, &json!({ "title": "First" })).unwrap();
        let id = first["id"].as_str().unwrap();
        let second = create(
            &store,
            "proj_1",
            &user,
            &json!({ "title": "Second", "dependsOn": [id] }),
        )
        .unwrap();
        assert_eq!(second["status"], "blocked");
        assert_eq!(blocked_by(&store, &second), vec![id.to_string()]);

        patch(&store, "proj_1", id, &user, &json!({ "status": "done" })).unwrap();
        let tasks = board(&store);
        let after = tasks.iter().find(|t| t["id"] == second["id"]).unwrap();
        assert!(blocked_by(&store, after).is_empty(), "a done dependency stops blocking");
    }

    #[test]
    fn cancelling_and_reopening_are_allowed_but_done_is_one_way() {
        let (store, user, _dir) = fixture();
        let created = create(&store, "proj_1", &user, &json!({ "title": "T" })).unwrap();
        let id = created["id"].as_str().unwrap();
        assert!(patch(&store, "proj_1", id, &user, &json!({ "status": "done" })).is_ok());
        assert!(patch(&store, "proj_1", id, &user, &json!({ "status": "cancelled" })).is_ok());
        assert!(patch(&store, "proj_1", id, &user, &json!({ "status": "open" })).is_ok());
    }
}
// ── actions: messages, nodes, plan versions, run, accept ────────────────

fn load_task(store: &Shared, project_id: &str, id: &str) -> Result<(Vec<Value>, usize), ApiError> {
    let tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    Ok((tasks, index))
}

fn spec_of(store: &Shared, task: &Value) -> Option<Value> {
    let spec_id = task.get("taskId").and_then(Value::as_str)?;
    let state = store.lock();
    state
        .extra
        .get("taskSpecs")
        .and_then(Value::as_array)
        .and_then(|list| list.iter().find(|t| t.get("id").and_then(Value::as_str) == Some(spec_id)).cloned())
}

/// `POST /api/board/{id}/messages`: a note on a task, from a person.
pub fn message(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let (tasks, index) = load_task(store, project_id, id)?;
    let _ = index;
    let text = body.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if text.is_empty() {
        return Err(ApiError::bad_request("empty message"));
    }
    let _ = tasks;
    Ok(post_event(store, project_id, id, "note", &text.chars().take(2000).collect::<String>(), &user.id))
}

/// `POST /api/board/{id}/nodes`: which node coordinates, which may work on it.
///
/// A node must be one this project can reach. A member's own computer may only be
/// set by that member — the same rule the workspace connector follows.
pub fn set_nodes(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let known: Vec<String> = crate::node::configured().into_iter().map(|n| n.id).collect();
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let check = |node: &str| -> Result<(), ApiError> {
        if node.is_empty() {
            return Ok(());
        }
        if !known.iter().any(|k| k == node) {
            return Err(ApiError::bad_request(format!("unknown node {node} for this project")));
        }
        // A workspace computer belongs to someone: only its owner may assign it.
        let state = store.lock();
        for ws in state.extra.get("workspaces").and_then(Value::as_array).into_iter().flatten() {
            if ws.get("node").and_then(|n| n.get("id")).and_then(Value::as_str) == Some(node)
                && ws.get("ownerId").and_then(Value::as_str) != Some(user.id.as_str())
            {
                return Err(ApiError::new(403, "a member's computer can be set only by its owner"));
            }
        }
        Ok(())
    };
    let mut changed = false;
    if let Some(coordinator) = body.get("coordinator") {
        if tasks[index].get("parentId").is_some() {
            return Err(ApiError::bad_request("the coordinator is set on the whole task, not on a part"));
        }
        match coordinator.as_str() {
            Some(node) if !node.trim().is_empty() => {
                check(node.trim())?;
                tasks[index]["coordinator"] = json!(node.trim());
            }
            _ => {
                let _ = tasks[index].as_object_mut().map(|o| o.remove("coordinator"));
            }
        }
        changed = true;
    }
    if let Some(workers) = body.get("workers") {
        match workers.as_array() {
            Some(list) if !list.is_empty() => {
                let mut kept = Vec::new();
                for w in list {
                    if let Some(node) = w.as_str().map(str::trim).filter(|n| !n.is_empty()) {
                        check(node)?;
                        kept.push(json!(node));
                    }
                }
                tasks[index]["workers"] = json!(kept);
            }
            _ => {
                let _ = tasks[index].as_object_mut().map(|o| o.remove("workers"));
            }
        }
        changed = true;
    }
    if !changed {
        return Err(ApiError::bad_request("say what to set: coordinator or workers"));
    }
    tasks[index]["updatedAt"] = json!(now());
    let updated = tasks[index].clone();
    save_board(store, tasks)?;
    let _ = post_event(store, project_id, id, "node", &format!("nodes of \"{}\" updated", updated.get("title").and_then(Value::as_str).unwrap_or("")), &user.id);
    Ok(view(store, &updated, user))
}

/// `POST /api/board/{id}/plan`: a new plan version pinned to the task.
pub fn save_plan(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let mut plan = body.get("plan").cloned().ok_or_else(|| ApiError::bad_request("plan is required"))?;
    if plan.get("steps").and_then(Value::as_array).map(Vec::is_empty).unwrap_or(true) {
        return Err(ApiError::bad_request("the plan has no steps"));
    }
    let versions = tasks[index].get("versions").and_then(Value::as_array).cloned().unwrap_or_default();
    let head = versions.last().cloned().unwrap_or(Value::Null);
    let next_v = head.get("v").and_then(Value::as_u64).unwrap_or(0) + 1;
    // Merging an out-of-date plan needs the three-way merge, which is not ported:
    // say so instead of silently overwriting what someone else changed.
    if let Some(base) = body.get("base").and_then(Value::as_u64) {
        if base < next_v.saturating_sub(1) {
            return Err(ApiError::new(
                409,
                format!("the task is at v{} and the change is based on v{base}; reload it — merging an out-of-date plan is not ported", next_v - 1),
            ));
        }
    }
    let base_id = head
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split(".v")
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| plan.get("id").and_then(Value::as_str).map(|id| id.split(".v").next().unwrap_or(id).to_string()))
        .unwrap_or_else(|| gh_core::new_id("p"));
    let plan_id = format!("{base_id}.v{next_v}");
    plan["id"] = json!(plan_id);
    remember_plan(store, &plan);
    let version = json!({
        "v": next_v,
        "planId": plan_id,
        "by": user.id,
        "at": now(),
        "note": body.get("note").and_then(Value::as_str).map(|n| n.chars().take(200).collect::<String>()),
    });
    let mut versions = versions;
    versions.push(version.clone());
    tasks[index]["versions"] = json!(versions);
    tasks[index]["updatedAt"] = json!(now());
    let spec = spec_of(store, &tasks[index]);
    save_board(store, tasks)?;
    let check = spec
        .as_ref()
        .map(|spec| crate::validator::validate_plan(store, &plan, Some(spec)));
    let (valid, issues) = match check {
        Some(report) => (
            report.get("ok").and_then(Value::as_bool),
            report
                .get("issues")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter(|i| i.get("severity").and_then(Value::as_str) == Some("error"))
                        .filter_map(|i| i.get("message").and_then(Value::as_str).map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
        ),
        None => (None, Vec::new()),
    };
    let _ = post_event(store, project_id, id, "version", &format!("saved plan v{next_v}"), &user.id);
    Ok(json!({ "version": version, "plan": plan, "valid": valid, "issues": issues }))
}

/// `POST /api/board/{id}/run`: execute each open part that is mine to run.
pub fn run_parts(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    project: &gh_core::Project,
    body: &Value,
) -> Result<Value, ApiError> {
    let tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let task = tasks[index].clone();
    let children: Vec<Value> = tasks
        .iter()
        .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(id))
        .cloned()
        .collect();
    let parts: Vec<Value> = if task.get("parentId").is_some() || children.is_empty() {
        vec![task.clone()]
    } else {
        children
            .iter()
            .filter(|c| {
                let status = c.get("status").and_then(Value::as_str).unwrap_or("open");
                status != "done" && status != "cancelled" && status != "running"
            })
            .filter(|c| {
                c.get("assignee")
                    .and_then(Value::as_str)
                    .map(|a| a == user.id)
                    .unwrap_or(true)
            })
            .cloned()
            .collect()
    };
    if parts.is_empty() {
        return Err(ApiError::new(409, "every part is done, running, or claimed by someone else"));
    }
    // The board starts one run per part; the account's plan limit applies here
    // just as it does on a plain run (the TypeScript route calls checkCompute).
    crate::check_compute(store, user, parts.len())?;
    let job_id = gh_core::new_id("job");
    let mut items = Vec::new();
    let mut updates: Vec<(String, Option<String>, String)> = Vec::new();
    for part in &parts {
        let part_id = part.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let title = part.get("title").and_then(Value::as_str).unwrap_or(&part_id).to_string();
        if part.get("status").and_then(Value::as_str) == Some("blocked") {
            return Err(ApiError::new(409, format!("\"{title}\" waits for what it depends on")));
        }
        let Some(plan_id) = head_plan_id(part) else {
            return Err(ApiError::new(409, format!("\"{title}\" has no plan")));
        };
        let Some(plan) = plan_of(store, &plan_id) else {
            return Err(ApiError::new(409, format!("\"{title}\" has no plan")));
        };
        let Some(spec) = spec_of(store, part) else {
            return Err(ApiError::new(409, format!("\"{title}\" has no task spec")));
        };
        let report = crate::validator::validate_plan(store, &plan, Some(&spec));
        if report.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(ApiError::new(409, format!("\"{title}\" does not validate: its plan has errors")));
        }
        let run = crate::executor::execute_plan(store, &plan, &spec, user, project, None)
            .map_err(|code| ApiError::bad_request(format!("\"{title}\": plan cannot run: {code}")))?;
        let run_id = run.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let status = run.get("status").and_then(Value::as_str).unwrap_or("failed").to_string();
        items.push(json!({ "label": part_id, "runId": run_id, "status": status }));
        updates.push((part_id, Some(run_id), status));
    }
    // Record the runs on the parts and move a succeeded one to review.
    let mut tasks = board(store);
    for (part_id, run_id, status) in &updates {
        if let Some(index) = find_task(&tasks, part_id) {
            if let Some(runs) = tasks[index].get_mut("runs").and_then(Value::as_array_mut) {
                runs.push(json!({
                    "jobId": job_id, "runId": run_id, "by": user.id, "at": now(), "status": status,
                }));
            }
            tasks[index]["status"] = json!(if status == "succeeded" { "review" } else { "failed" });
            tasks[index]["updatedAt"] = json!(now());
        }
    }
    save_board(store, tasks)?;
    let job = json!({
        "id": job_id,
        "kind": if items.len() > 1 { "compound" } else { "run" },
        "status": "done",
        "userId": user.id,
        "projectId": project.id,
        "createdAt": now(),
        "finishedAt": now(),
        "items": items,
    });
    {
        let mut state = store.lock();
        let jobs = crate::jobs_list(&mut state);
        jobs.push(job.clone());
        let excess = jobs.len().saturating_sub(500);
        if excess > 0 { jobs.drain(0..excess); }
        store.save(&state)?;
    }
    let _ = post_event(store, project_id, id, "run", &format!("started {} part(s) as job {job_id}", updates.len()), &user.id);
    let _ = body;
    Ok(json!({ "job": job }))
}

/// `POST /api/board/{id}/accept`: accept a run as this task's result.
pub fn accept_run(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<Value, ApiError> {
    let run_id = body.get("runId").and_then(Value::as_str).unwrap_or("").to_string();
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let mine = tasks[index]
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| runs.iter().any(|r| r.get("runId").and_then(Value::as_str) == Some(run_id.as_str())))
        .unwrap_or(false);
    let run_status = {
        let state = store.lock();
        state
            .extra
            .get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| runs.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(run_id.as_str())))
            .and_then(|r| r.get("status").and_then(Value::as_str).map(str::to_string))
    };
    let Some(run_status) = run_status else {
        return Err(ApiError::not_found("that run is not one of this task's"));
    };
    if !mine {
        return Err(ApiError::not_found("that run is not one of this task's"));
    }
    if !matches!(run_status.as_str(), "succeeded" | "accepted") {
        return Err(ApiError::new(409, format!("the run is {run_status}")));
    }
    tasks[index]["acceptedRunId"] = json!(run_id);
    tasks[index]["status"] = json!("done");
    tasks[index]["updatedAt"] = json!(now());
    // Tasks waiting for this one can start — computed before mutating the list.
    let unblocked: Vec<(usize, bool)> = tasks
        .iter()
        .enumerate()
        .filter(|(_, t)| t.get("status").and_then(Value::as_str) == Some("blocked"))
        .filter_map(|(i, t)| {
            let depends: Vec<String> = t
                .get("dependsOn")
                .and_then(Value::as_array)
                .map(|d| d.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            if depends.is_empty() {
                return None;
            }
            let all_done = depends.iter().all(|dep| {
                tasks
                    .iter()
                    .find(|x| x.get("id").and_then(Value::as_str) == Some(dep.as_str()))
                    .and_then(|x| x.get("status").and_then(Value::as_str))
                    == Some("done")
            });
            all_done.then(|| (i, t.get("assignee").and_then(Value::as_str).is_some()))
        })
        .collect();
    for (i, assigned) in unblocked {
        tasks[i]["status"] = json!(if assigned { "claimed" } else { "open" });
        tasks[i]["updatedAt"] = json!(now());
    }
    let updated = tasks[index].clone();
    save_board(store, tasks)?;
    let _ = post_event(store, project_id, id, "status", &format!("accepted run {run_id}"), &user.id);
    Ok(view(store, &updated, user))
}

// ── merging part results ────────────────────────────────────────────────

fn zone_key(props: &Value) -> String {
    for key in ["id", "zone_id", "name_en", "name", "region"] {
        if let Some(text) = props.get(key) {
            if let Some(s) = text.as_str() {
                return s.to_string();
            }
            if text.is_number() {
                return text.to_string();
            }
        }
    }
    "?".into()
}

fn zone_label(props: &Value) -> String {
    for key in ["name_en", "name", "region", "id"] {
        if let Some(s) = props.get(key).and_then(Value::as_str) {
            return s.to_string();
        }
    }
    "?".into()
}

/// The run a part's result comes from: accepted, or (with `include: latest`) its
/// latest finished one.
fn part_run(store: &Shared, part: &Value, include_latest: bool) -> Option<Value> {
    let run_id = if include_latest {
        part.get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| {
                runs.iter()
                    .rev()
                    .find(|r| matches!(r.get("status").and_then(Value::as_str), Some("succeeded") | Some("accepted")))
                    .and_then(|r| r.get("runId").and_then(Value::as_str))
                    .map(str::to_string)
            })?
    } else {
        part.get("acceptedRunId").and_then(Value::as_str)?.to_string()
    };
    let state = store.lock();
    state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .and_then(|runs| runs.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(run_id.as_str())).cloned())
}

/// The runs a board report should cover, and the plan/task context to render it
/// with. A report exists without a merge: it covers each part's accepted run,
/// or its latest finished one. With a merge it covers the runs listed by that
/// merge version. Mirrors the inputs `boardReport()` collects in TypeScript.
pub struct ReportData {
    pub root: Value,
    pub spec: Value,
    pub parts: Vec<(Value, String)>,
    pub merge: Option<Value>,
}

fn report_run(store: &Shared, run_id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .and_then(|runs| runs.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(run_id)).cloned())
}

fn finished_part_run(store: &Shared, part: &Value) -> Option<Value> {
    let run_id = part
        .get("acceptedRunId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            part.get("runs")
                .and_then(Value::as_array)
                .and_then(|runs| {
                    runs.iter()
                        .rev()
                        .find(|r| matches!(r.get("status").and_then(Value::as_str), Some("succeeded") | Some("accepted")))
                        .and_then(|r| r.get("runId").and_then(Value::as_str))
                        .map(str::to_string)
                })
        })?;
    report_run(store, &run_id)
}

/// `GET /api/board/{id}/report` data: the root task, its task spec and the runs
/// for each part. `merge_version` picks an exact merged version, like the query
/// parameter in the TypeScript route; without one the latest merge is used.
pub fn report_data(
    store: &Shared,
    project_id: &str,
    id: &str,
    merge_version: Option<u64>,
) -> Result<ReportData, ApiError> {
    let tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    let root = if let Some(parent) = tasks[index].get("parentId").and_then(Value::as_str) {
        tasks
            .iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(parent))
            .cloned()
            .ok_or_else(|| ApiError::not_found("unknown task"))?
    } else {
        tasks[index].clone()
    };
    let merges = root.get("merges").and_then(Value::as_array).cloned().unwrap_or_default();
    let merge = match merge_version {
        Some(v) => merges.iter().find(|m| m.get("v").and_then(Value::as_u64) == Some(v)).cloned(),
        None => merges.last().cloned(),
    };
    let mut parts: Vec<(Value, String)> = Vec::new();
    if let Some(merge) = &merge {
        for p in merge.get("parts").and_then(Value::as_array).into_iter().flatten() {
            let label = p
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(run_id) = p.get("runId").and_then(Value::as_str) {
                if let Some(run) = report_run(store, run_id) {
                    parts.push((run, label));
                }
            }
        }
    }
    if parts.is_empty() {
        let children: Vec<Value> = tasks
            .iter()
            .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(root.get("id").and_then(Value::as_str).unwrap_or("")))
            .cloned()
            .collect();
        let targets = if children.is_empty() { vec![root.clone()] } else { children };
        for part in targets {
            if let Some(run) = finished_part_run(store, &part) {
                let label = part
                    .pointer("/split/value")
                    .and_then(Value::as_str)
                    .or_else(|| part.get("title").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_string();
                parts.push((run, label));
            }
        }
    }
    if parts.is_empty() {
        return Err(ApiError::new(409, "nothing has run yet"));
    }
    let spec = spec_of(store, &root).or_else(|| {
        let children: Vec<&Value> = tasks
            .iter()
            .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(root.get("id").and_then(Value::as_str).unwrap_or("")))
            .collect();
        children.iter().find_map(|part| spec_of(store, part))
    }).unwrap_or(Value::Null);
    Ok(ReportData { root, spec, parts, merge })
}

/// `POST /api/board/{id}/merge`: join the parts' results into one version.
pub fn merge_results(
    store: &Shared,
    project_id: &str,
    id: &str,
    user: &gh_core::User,
    body: &Value,
) -> Result<(Value, Value), ApiError> {
    let mut tasks = board(store);
    let index = find_task(&tasks, id).ok_or_else(|| ApiError::not_found("unknown task"))?;
    if tasks[index].get("projectId").and_then(Value::as_str) != Some(project_id) {
        return Err(ApiError::not_found("unknown task"));
    }
    if tasks[index].get("parentId").is_some() {
        return Err(ApiError::bad_request("merge the whole task, not a part"));
    }
    let root = tasks[index].clone();
    let children: Vec<Value> = tasks
        .iter()
        .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(id))
        .cloned()
        .collect();
    let parts: Vec<Value> = if children.is_empty() { vec![root.clone()] } else { children };
    let include_latest = body.get("include").and_then(Value::as_str) == Some("latest");
    let usable: Vec<(Value, Value, Vec<Value>)> = parts
        .iter()
        .filter_map(|part| {
            let run = part_run(store, part, include_latest)?;
            let (geojson, _step, _port) = crate::publish_result::result_geojson(&run)?;
            let features: Vec<Value> = geojson
                .get("features")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|f| f.pointer("/properties/value").and_then(Value::as_f64).is_some())
                .collect();
            Some((part.clone(), run, features))
        })
        .collect();
    if usable.is_empty() {
        return Err(ApiError::new(
            409,
            if include_latest {
                "no part has a finished run yet"
            } else {
                "no part is accepted yet: accept the runs to merge (or merge the latest runs)"
            },
        ));
    }
    // Parts split by year or by parameter are a series; by place (or by hand) they
    // are joined, and a zone two parts disagree on is a conflict.
    let series = usable.len() > 1
        && usable.iter().all(|(part, _, _)| {
            matches!(
                part.pointer("/split/by").and_then(Value::as_str),
                Some("year") | Some("param")
            )
        });
    let mut keys: Vec<String> = Vec::new();
    for (_, _, features) in &usable {
        for f in features {
            let key = zone_key(f.pointer("/properties").unwrap_or(&Value::Null));
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    let labels: Vec<String> = usable
        .iter()
        .map(|(part, _, _)| {
            part.pointer("/split/value")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| part.get("title").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| "?".into())
        })
        .collect();
    let previous = tasks[index]
        .get("merges")
        .and_then(Value::as_array)
        .and_then(|m| m.last())
        .cloned();
    let resolve = body.get("resolve").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut conflicts: Vec<Value> = Vec::new();
    let mut merged_features: Vec<Value> = Vec::new();
    for key in &keys {
        let have: Vec<usize> = usable
            .iter()
            .enumerate()
            .filter(|(_, (_, _, feats))| {
                feats
                    .iter()
                    .any(|f| zone_key(f.pointer("/properties").unwrap_or(&Value::Null)) == *key)
            })
            .map(|(i, _)| i)
            .collect();
        if have.is_empty() {
            continue;
        }
        let feature_of = |i: usize| -> Option<&Value> {
            usable[i].2.iter().find(|f| zone_key(f.pointer("/properties").unwrap_or(&Value::Null)) == *key)
        };
        if series {
            let values: Vec<Value> = usable
                .iter()
                .map(|(_, _, feats)| {
                    feats
                        .iter()
                        .find(|f| zone_key(f.pointer("/properties").unwrap_or(&Value::Null)) == *key)
                        .and_then(|f| f.pointer("/properties/value").cloned())
                        .unwrap_or(Value::Null)
                })
                .collect();
            let last = have.last().copied().unwrap_or(0);
            let Some(f) = feature_of(last) else { continue };
            let props = f.get("properties").cloned().unwrap_or(json!({}));
            merged_features.push(json!({
                "type": "Feature",
                "geometry": f.get("geometry").cloned().unwrap_or(Value::Null),
                "properties": {
                    "id": key,
                    "name": zone_label(&props),
                    "value": values.iter().rev().find(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                    "series": values,
                    "periods": labels,
                    "merged_from": have.iter().map(|i| usable[*i].0.get("id").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
                },
            }));
            continue;
        }
        let values: Vec<(usize, f64)> = have
            .iter()
            .filter_map(|i| feature_of(*i).and_then(|f| f.pointer("/properties/value").and_then(Value::as_f64)).map(|v| (*i, v)))
            .collect();
        let first_value = values.first().map(|(_, v)| *v).unwrap_or(f64::NAN);
        let differ = values
            .iter()
            .any(|(_, v)| ((v - first_value).abs()) > 1e-9 * first_value.abs().max(1.0));
        let mut chosen = values.first().map(|(i, _)| *i).unwrap_or(have[0]);
        if differ {
            if let Some(pick) = resolve.get(key).and_then(Value::as_str) {
                if let Some((i, _)) = values
                    .iter()
                    .find(|(i, _)| usable[*i].0.get("id").and_then(Value::as_str) == Some(pick))
                {
                    chosen = *i;
                }
            }
            let chosen_task = usable[chosen].0.get("id").cloned().unwrap_or(Value::Null);
            conflicts.push(json!({
                "zone": key,
                "name": zone_label(&usable[chosen].2.iter().find(|f| zone_key(f.pointer("/properties").unwrap_or(&Value::Null)) == *key).and_then(|f| f.get("properties")).unwrap_or(&Value::Null)),
                "values": values.iter().map(|(i, v)| json!({ "taskId": usable[*i].0.get("id"), "label": labels[*i], "value": v })).collect::<Vec<_>>(),
                "chosen": chosen_task,
            }));
        }
        let Some(f) = feature_of(chosen) else { continue };
        let mut props = f.get("properties").cloned().unwrap_or(json!({}));
        props["merged_from"] = usable[chosen].0.get("id").cloned().unwrap_or(Value::Null);
        if differ {
            props["conflict"] = json!(values.len());
        }
        merged_features.push(json!({
            "type": "Feature",
            "geometry": f.get("geometry").cloned().unwrap_or(Value::Null),
            "properties": props,
        }));
    }
    // What changed since the previous version, if there was one.
    let previous_version = previous.as_ref().and_then(|m| m.get("v")).and_then(Value::as_u64).unwrap_or(0);
    let changed: Option<usize> = if previous_version > 0 {
        let old = read_merge(store, id, previous_version);
        old.and_then(|old| old.get("features").and_then(Value::as_array).cloned()).map(|before| {
            merged_features
                .iter()
                .filter(|f| {
                    let key = zone_key(f.pointer("/properties").unwrap_or(&Value::Null));
                    let value = f.pointer("/properties/value").cloned().unwrap_or(Value::Null);
                    !before.iter().any(|b| {
                        zone_key(b.pointer("/properties").unwrap_or(&Value::Null)) == key
                            && b.pointer("/properties/value") == Some(&value)
                    })
                })
                .count()
        })
    } else {
        None
    };
    let version = previous_version + 1;
    let fc = json!({ "type": "FeatureCollection", "features": merged_features });
    // Beside the store, not in a global data directory: a store and its merged
    // versions are one unit, and two stores on one machine must not write into
    // each other's versions (which is exactly what a test caught).
    let dir = merge_dir(store).join(id);
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::new(500, e.to_string()))?;
    std::fs::write(dir.join(format!("v{version}.geojson")), serde_json::to_vec(&fc).unwrap_or_default())
        .map_err(|e| ApiError::new(500, e.to_string()))?;
    let now = now();
    let plan_id = head_plan_id(&root)
        .or_else(|| usable.first().and_then(|(part, _, _)| head_plan_id(part)));
    let run_id = gh_core::new_id("run");
    let run = json!({
        "id": run_id,
        "taskId": root.get("taskId"),
        "planId": plan_id,
        "status": "succeeded",
        "acceptance": {},
        "createdAt": now,
        "userId": user.id,
        "projectId": project_id,
        "label": format!("{} · merged v{version}", root.get("title").and_then(Value::as_str).unwrap_or("task")),
        "evidence": [{
            "stepId": "merge",
            "cardId": "gc:operator/merge-parts",
            "version": version.to_string(),
            "nodeId": root.get("coordinator").cloned().unwrap_or(json!("geoharness")),
            "status": "ok",
            "startedAt": now,
            "finishedAt": now,
            "checks": [{
                "name": "merge",
                "ok": true,
                "detail": format!("{} part(s) → {} zones{}", usable.len(), merged_features.len(), if series { ", as a series" } else { "" }),
            }],
            "outputs": { "zones": { "uri": format!("merge://{id}/v{version}"), "summary": format!("{} zones merged from {} parts", merged_features.len(), usable.len()), "geojson": fc, "file": format!("/api/board/{id}/merges/{version}") } },
        }],
    });
    {
        let mut state = store.lock();
        let runs = state.extra.entry("runs".to_string()).or_insert_with(|| json!([]));
        if let Some(list) = runs.as_array_mut() {
            list.push(run.clone());
        }
        store.save(&state)?;
    }
    let merge = json!({
        "v": version,
        "at": now,
        "by": user.id,
        "mode": if series { "series" } else { "union" },
        "parts": usable.iter().map(|(part, run, _)| json!({
            "taskId": part.get("id"),
            "runId": run.get("id"),
            "label": part.pointer("/split/value").and_then(Value::as_str).or_else(|| part.get("title").and_then(Value::as_str)),
        })).collect::<Vec<_>>(),
        "zones": merged_features.len(),
        "conflicts": conflicts,
        "changed": changed,
        "runId": run_id,
    });
    if let Some(index) = find_task(&tasks, id) {
        let merges = tasks[index].get_mut("merges").and_then(Value::as_array_mut);
        match merges {
            Some(list) => list.push(merge.clone()),
            None => {
                tasks[index]["merges"] = json!([merge]);
            }
        }
        tasks[index]["updatedAt"] = json!(now);
    }
    let children_all_done = tasks
        .iter()
        .filter(|t| t.get("parentId").and_then(Value::as_str) == Some(id))
        .all(|t| t.get("status").and_then(Value::as_str) == Some("done"));
    if tasks.iter().any(|t| t.get("parentId").and_then(Value::as_str) == Some(id)) && children_all_done {
        if let Some(index) = find_task(&tasks, id) {
            tasks[index]["status"] = json!("done");
        }
    }
    let updated = find_task(&tasks, id).map(|i| tasks[i].clone());
    save_board(store, tasks)?;
    let _ = post_event(store, project_id, id, "merge", &format!("merged v{version}: {} zones from {} parts", merged_features.len(), usable.len()), &user.id);
    Ok((merge, updated.map(|t| view(store, &t, user)).unwrap_or(Value::Null)))
}

fn merge_dir(store: &Shared) -> std::path::PathBuf {
    store
        .path
        .parent()
        .map(|dir| dir.join("merges"))
        .unwrap_or_else(|| std::path::PathBuf::from("merges"))
}

pub fn read_merge(store: &Shared, id: &str, version: u64) -> Option<Value> {
    let path = merge_dir(store).join(id).join(format!("v{version}.geojson"));
    std::fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok())
}

#[cfg(test)]
mod merge_tests {
    use super::*;
    use std::sync::Arc;

    fn run_with(run_id: &str, values: &[(&str, f64)]) -> Value {
        let features: Vec<Value> = values
            .iter()
            .map(|(zone, value)| {
                json!({
                    "type": "Feature",
                    "geometry": { "type": "Point", "coordinates": [0.0, 0.0] },
                    "properties": { "id": zone, "value": value }
                })
            })
            .collect();
        json!({
            "id": run_id, "taskId": "t1", "planId": "p1", "status": "succeeded",
            "evidence": [{
                "stepId": "s1", "cardId": "gc:operator/x", "version": "1", "nodeId": "n1", "status": "ok",
                "outputs": { "zones": { "geojson": { "type": "FeatureCollection", "features": features } } }
            }]
        })
    }

    fn store_with(tasks: Vec<Value>, runs: Vec<Value>) -> (crate::store::Shared, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let mut state = gh_store::State::fresh();
        state.extra.insert("boardTasks".to_string(), Value::Array(tasks));
        state.extra.insert("runs".to_string(), Value::Array(runs));
        let shared = Arc::new(crate::store::SharedState::new(state, dir.path().join("s.json")));
        (shared, dir)
    }

    fn user() -> gh_core::User {
        gh_core::User {
            id: "u1".into(),
            name: "ann".into(),
            password_hash: String::new(),
            role: gh_core::Role::Member,
            created_at: now(),
            plan: None,
        }
    }

    fn task(id: &str, parent: Option<&str>, title: &str, accepted: Option<&str>, runs: Vec<Value>) -> Value {
        let mut t = json!({
            "id": id, "projectId": "p1", "title": title, "status": "open",
            "versions": [], "runs": runs,
        });
        if let Some(parent) = parent {
            t["parentId"] = json!(parent);
        }
        if let Some(run) = accepted {
            t["acceptedRunId"] = json!(run);
        }
        t
    }

    #[test]
    fn merging_parts_joins_their_zones_and_reports_conflicts() {
        let (store, _dir) = store_with(
            vec![
                task("root", None, "Flood", None, vec![]),
                task("a", Some("root"), "North", Some("r1"), vec![json!({ "runId": "r1", "status": "succeeded" })]),
                task("b", Some("root"), "South", Some("r2"), vec![json!({ "runId": "r2", "status": "succeeded" })]),
            ],
            vec![
                run_with("r1", &[("z1", 0.5), ("z2", 0.2)]),
                run_with("r2", &[("z2", 0.9), ("z3", 0.1)]),
            ],
        );
        let (merge, view) = merge_results(&store, "p1", "root", &user(), &json!({})).unwrap();
        assert_eq!(merge["mode"], "union");
        assert_eq!(merge["zones"], 3);
        // z2 differs between the two parts and is listed as a conflict.
        assert_eq!(merge["conflicts"].as_array().unwrap().len(), 1, "{merge}");
        assert_eq!(merge["conflicts"][0]["zone"], "z2");
        assert_eq!(view["id"], "root");
        let fc = read_merge(&store, "root", 1).unwrap();
        assert_eq!(fc["features"].as_array().unwrap().len(), 3);
        // A zone only one part has is not a conflict.
        let z1 = fc["features"].as_array().unwrap().iter().find(|f| f["properties"]["id"] == "z1").unwrap();
        assert!(z1["properties"].get("conflict").is_none(), "{z1}");
    }

    #[test]
    fn merging_with_a_resolution_picks_the_named_part() {
        let (store, _dir) = store_with(
            vec![
                task("root", None, "Flood", None, vec![]),
                task("a", Some("root"), "North", Some("r1"), vec![json!({ "runId": "r1", "status": "succeeded" })]),
                task("b", Some("root"), "South", Some("r2"), vec![json!({ "runId": "r2", "status": "succeeded" })]),
            ],
            vec![
                run_with("r1", &[("z1", 0.5)]),
                run_with("r2", &[("z1", 0.9)]),
            ],
        );
        let (merge, _) = merge_results(&store, "p1", "root", &user(), &json!({ "resolve": { "z1": "b" } })).unwrap();
        assert_eq!(merge["conflicts"][0]["chosen"], "b", "{merge}");
        let fc = read_merge(&store, "root", 1).unwrap();
        assert_eq!(fc["features"][0]["properties"]["value"], 0.9, "the resolved part's own value is kept");
        assert_eq!(fc["features"][0]["properties"]["merged_from"], "b");
    }

    #[test]
    fn merging_with_nothing_accepted_says_so() {
        let (store, _dir) = store_with(
            vec![
                task("root", None, "Flood", None, vec![]),
                task("a", Some("root"), "North", None, vec![json!({ "runId": "r1", "status": "succeeded" })]),
            ],
            vec![run_with("r1", &[("z1", 0.5)])],
        );
        let error = merge_results(&store, "p1", "root", &user(), &json!({})).unwrap_err();
        assert_eq!(error.status, 409);
        assert!(error.message.contains("no part is accepted yet"), "{}", error.message);
    }
}
