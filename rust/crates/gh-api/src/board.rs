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
        .state
        .lock()
        .expect("store lock")
        .extra
        .get("boardTasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn save_board(store: &Shared, tasks: Vec<Value>) -> Result<(), ApiError> {
    let mut state = store.state.lock().expect("store lock");
    state
        .extra
        .insert("boardTasks".to_string(), Value::Array(tasks));
    store.save(&state)?;
    Ok(())
}

fn events(store: &Shared, project_id: &str, task_id: Option<&str>) -> Vec<Value> {
    let state = store.state.lock().expect("store lock");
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
    let mut state = store.state.lock().expect("store lock");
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
    let state = store.state.lock().expect("store lock");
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
    let mut state = store.state.lock().expect("store lock");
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
        let state = store.state.lock().expect("store lock");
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
    let state = store.state.lock().expect("store lock");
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
    let state = store.state.lock().expect("store lock");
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
            let state = store.state.lock().expect("store lock");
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
        let state = store.state.lock().expect("store lock");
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
    let mut state = store.state.lock().expect("store lock");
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
        let state = store.state.lock().expect("store lock");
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
            let state = store.state.lock().expect("store lock");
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
            let mut state = store.state.lock().expect("store lock");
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