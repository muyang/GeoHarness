//! Persisted multi-agent workflows.
//!
//! A synchronous `/api/agent/chat` call is the right shape for a single SDG
//! question. A complex piece of work — an evaluation feeding a knowledge
//! explanation, several agent nodes cooperating, a run that needs cancellation
//! or retry — should not hold an HTTP request open. This module turns such work
//! into a durable `AgentTask`:
//!
//!   * each step targets a configured agent node (or a capability/region),
//!   * steps may depend on one another and reference earlier answers with
//!     `{{steps.<id>.answer}}`,
//!   * one global worker pool bounds concurrent tasks,
//!   * failing steps are retried through other nodes where possible,
//!   * task state is saved before and after every step, so a server restart
//!     leaves an inspectable `interrupted` task rather than losing it,
//!   * cancellation is cooperative (`watch` channel) and marks in-flight and
//!     pending steps `cancelled`.
//!
//! The task API is intentionally separate from the synchronous chat contract:
//! `/api/agent/chat` returns the 138/239 gateway answer shape, while
//! `/api/agent/tasks` returns GeoHarness task records with progress.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use tokio::sync::{watch, Semaphore};

use crate::agents;
use crate::store::Shared;

const MAX_STEPS: usize = 10;
const DEFAULT_KEEP: usize = 200;
const DEFAULT_QUEUE_LIMIT: usize = 100;
const DEFAULT_TASK_CONCURRENCY: usize = 4;
const MAX_STEP_ID_CHARS: usize = 40;
const MAX_MESSAGE_CHARS: usize = 20_000;

#[derive(Clone, Debug)]
struct TaskError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl TaskError {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "NOT_FOUND", message)
    }

    fn queue_full(message: impl Into<String>) -> Self {
        Self::new(StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED", message)
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            message,
        )
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", message)
    }

    fn into_response(self) -> Response {
        agents::agent_error(self.status, self.code, self.message)
    }
}

fn env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(default)
}

fn task_keep() -> usize {
    env_usize("GH_AGENT_TASKS_KEEP", DEFAULT_KEEP).max(MAX_STEPS)
}

fn queue_limit() -> usize {
    env_usize("GH_AGENT_TASK_QUEUE_LIMIT", DEFAULT_QUEUE_LIMIT).max(1)
}

fn task_concurrency() -> usize {
    env_usize("GH_AGENT_TASK_CONCURRENCY", DEFAULT_TASK_CONCURRENCY).max(1)
}

fn task_semaphore() -> &'static Arc<Semaphore> {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(task_concurrency())))
}

#[derive(Clone)]
struct CancelEntry {
    token: u64,
    sender: watch::Sender<bool>,
}

fn cancel_senders() -> &'static Mutex<HashMap<String, CancelEntry>> {
    static SENDERS: OnceLock<Mutex<HashMap<String, CancelEntry>>> = OnceLock::new();
    SENDERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_cancel_token() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Agent task records live in their own JSON file.
///
/// The main state file can be hundreds of megabytes once runs retain their
/// evidence. A task writes progress after every step; storing it in
/// `store.json` would rewrite that whole file repeatedly. Keeping tasks beside
/// the store avoids that write amplification and lets the task history be
/// backed up or pruned independently.
struct TaskStore {
    path: PathBuf,
    tasks: Mutex<Vec<Value>>,
}

fn task_store_path(store: &Shared) -> PathBuf {
    if let Some(path) = std::env::var_os("GH_AGENT_TASKS_FILE") {
        let path = PathBuf::from(path);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    store.path.with_file_name("agent-tasks.json")
}

fn preserve_corrupt(path: &FsPath) -> Option<PathBuf> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut backup = path.to_path_buf();
    let name = path.file_name()?.to_string_lossy();
    backup.set_file_name(format!("{name}.corrupt-{stamp}"));
    std::fs::rename(path, &backup).ok().map(|_| backup)
}

fn load_tasks_file(path: &FsPath) -> Vec<Value> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            tracing::error!(path = %path.display(), %error, "could not read agent task store");
            return Vec::new();
        }
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Array(tasks)) => tasks,
        Ok(Value::Object(object)) => object
            .get("tasks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_else(|| {
                tracing::error!(path = %path.display(), "agent task store has no tasks array");
                Vec::new()
            }),
        Ok(_) => {
            let backup = preserve_corrupt(path);
            tracing::error!(
                path = %path.display(),
                backup = ?backup,
                "agent task store is malformed; preserved and starting empty"
            );
            Vec::new()
        }
        Err(error) => {
            let backup = preserve_corrupt(path);
            tracing::error!(
                path = %path.display(),
                backup = ?backup,
                %error,
                "agent task store is not valid JSON; preserved and starting empty"
            );
            Vec::new()
        }
    }
}

impl TaskStore {
    fn load(path: PathBuf) -> Arc<Self> {
        let tasks = load_tasks_file(&path);
        Arc::new(Self {
            path,
            tasks: Mutex::new(tasks),
        })
    }

    fn save(&self, tasks: &[Value]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
        }
        let body = json!({ "version": 1, "tasks": tasks });
        let bytes = serde_json::to_vec(&body).map_err(|error| error.to_string())?;
        let mut temporary = self.path.clone();
        let name = self
            .path
            .file_name()
            .map(|name| format!("{}.tmp", name.to_string_lossy()))
            .unwrap_or_else(|| "agent-tasks.json.tmp".to_string());
        temporary.set_file_name(name);
        let mut options = OpenOptions::new();
        options.create(true).write(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        {
            let mut file = options
                .open(&temporary)
                .map_err(|error| error.to_string())?;
            file.write_all(&bytes).map_err(|error| error.to_string())?;
            file.sync_all().map_err(|error| error.to_string())?;
        }
        fs::rename(&temporary, &self.path).map_err(|error| error.to_string())?;
        Ok(())
    }
}

fn task_store(store: &Shared) -> Arc<TaskStore> {
    static STORES: OnceLock<Mutex<HashMap<PathBuf, Arc<TaskStore>>>> = OnceLock::new();
    let path = task_store_path(store);
    let mut stores = STORES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(existing) = stores.get(&path) {
        return existing.clone();
    }
    let loaded = TaskStore::load(path.clone());
    stores.insert(path, loaded.clone());
    loaded
}

fn stored_task(store: &Shared, id: &str) -> Option<Value> {
    let task_db = task_store(store);
    let tasks = task_db
        .tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    tasks
        .iter()
        .find(|task| task.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn update_task_record<F>(store: &Shared, id: &str, change: F) -> Result<Option<Value>, String>
where
    F: FnOnce(&mut Value),
{
    let task_db = task_store(store);
    let mut tasks = task_db
        .tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(task) = tasks
        .iter_mut()
        .find(|task| task.get("id").and_then(Value::as_str) == Some(id))
    else {
        return Ok(None);
    };
    change(task);
    task["updatedAt"] = json!(gh_core::now_iso());
    let snapshot = task.clone();
    task_db.save(&tasks).map_err(|error| error.to_string())?;
    Ok(Some(snapshot))
}

fn status_of(task: &Value) -> &str {
    task.get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
}

fn is_active_status(status: &str) -> bool {
    matches!(status, "queued" | "running")
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled" | "interrupted")
}

fn step_status(step: &Value) -> &str {
    step.get("status")
        .and_then(Value::as_str)
        .unwrap_or("queued")
}

fn step_dependencies(step: &Value) -> Vec<String> {
    step.get("dependsOn")
        .or_else(|| step.get("depends_on"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn find_step<'a>(task: &'a Value, id: &str) -> Option<&'a Value> {
    task.get("steps")
        .and_then(Value::as_array)?
        .iter()
        .find(|step| step.get("id").and_then(Value::as_str) == Some(id))
}

fn find_step_mut<'a>(task: &'a mut Value, id: &str) -> Option<&'a mut Value> {
    task.get_mut("steps")?
        .as_array_mut()?
        .iter_mut()
        .find(|step| step.get("id").and_then(Value::as_str) == Some(id))
}

fn public_task(task: &Value, detail: bool) -> Value {
    let mut value = task.clone();
    let Some(object) = value.as_object_mut() else {
        return value;
    };
    object.remove("sessionNamespace");
    if !detail {
        object.remove("result");
        if let Some(steps) = object.get_mut("steps").and_then(Value::as_array_mut) {
            for step in steps {
                if let Some(step) = step.as_object_mut() {
                    step.remove("request");
                    step.remove("result");
                }
            }
        }
    }
    value
}

fn queue_stats(tasks: &[Value]) -> Value {
    let queued = tasks
        .iter()
        .filter(|task| status_of(task) == "queued")
        .count();
    let running = tasks
        .iter()
        .filter(|task| status_of(task) == "running")
        .count();
    json!({
        "queued": queued,
        "running": running,
        "limit": queue_limit(),
        "concurrency": task_concurrency(),
    })
}

fn prune_tasks(tasks: &mut Vec<Value>) {
    let keep = task_keep();
    let mut index = 0;
    while tasks.len() > keep && index < tasks.len() {
        if is_terminal_status(status_of(&tasks[index])) {
            tasks.remove(index);
        } else {
            index += 1;
        }
    }
}

// ── execution plan helpers ────────────────────────────────────────────────

fn topological_order(steps: &[Value]) -> Result<Vec<String>, String> {
    if steps.is_empty() {
        return Err("an agent task needs at least one step".into());
    }
    let mut ids: Vec<String> = Vec::with_capacity(steps.len());
    let mut positions: HashMap<String, usize> = HashMap::new();
    for (index, step) in steps.iter().enumerate() {
        let id = step
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| format!("step {index} has no id"))?;
        if positions.insert(id.to_string(), index).is_some() {
            return Err(format!("duplicate step id {id}"));
        }
        ids.push(id.to_string());
    }
    let mut indegree = vec![0usize; steps.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); steps.len()];
    for (index, step) in steps.iter().enumerate() {
        for dependency in step_dependencies(step) {
            let Some(&from) = positions.get(&dependency) else {
                return Err(format!(
                    "step {} depends on unknown step {dependency}",
                    ids[index]
                ));
            };
            if from == index {
                return Err(format!("step {} depends on itself", ids[index]));
            }
            dependents[from].push(index);
            indegree[index] += 1;
        }
    }
    let mut ready: VecDeque<usize> = (0..steps.len())
        .filter(|index| indegree[*index] == 0)
        .collect();
    let mut order = Vec::with_capacity(steps.len());
    while let Some(index) = ready.pop_front() {
        order.push(ids[index].clone());
        for &next in &dependents[index] {
            indegree[next] -= 1;
            if indegree[next] == 0 {
                ready.push_back(next);
            }
        }
    }
    if order.len() != steps.len() {
        return Err("the step dependencies contain a cycle".into());
    }
    Ok(order)
}

fn completed_results(task: &Value) -> HashMap<String, Value> {
    let mut results = HashMap::new();
    if let Some(steps) = task.get("steps").and_then(Value::as_array) {
        for step in steps {
            if step_status(step) == "succeeded" {
                if let (Some(id), Some(result)) = (
                    step.get("id").and_then(Value::as_str),
                    step.get("result").filter(|result| !result.is_null()),
                ) {
                    results.insert(id.to_string(), result.clone());
                }
            }
        }
    }
    results
}

fn value_as_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn resolve_template(
    token: &str,
    results: &HashMap<String, Value>,
) -> Result<Option<String>, String> {
    let Some(rest) = token.strip_prefix("steps.") else {
        return Ok(None);
    };
    let (id, path) = match rest.split_once('.') {
        Some((id, path)) => (id, Some(path)),
        None => (rest, None),
    };
    let Some(result) = results.get(id) else {
        return Err(format!(
            "template references step {id}, which has no completed result"
        ));
    };
    let Some(path) = path else {
        return Ok(Some(value_as_text(result)));
    };
    let mut current = result;
    for segment in path.split('.') {
        let next = if let Ok(index) = segment.parse::<usize>() {
            current.get(index)
        } else {
            current.get(segment)
        };
        let Some(next) = next else {
            return Err(format!("template step:{id} has no field {path}"));
        };
        current = next;
    }
    Ok(Some(value_as_text(current)))
}

fn render_string(input: &str, results: &HashMap<String, Value>) -> Result<String, String> {
    let mut output = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            output.push_str(&rest[start..]);
            return Ok(output);
        };
        let token = after[..end].trim();
        match resolve_template(token, results)? {
            Some(replacement) => output.push_str(&replacement),
            None => {
                output.push_str("{{");
                output.push_str(&after[..end]);
                output.push_str("}}");
            }
        }
        rest = &after[end + 2..];
    }
    output.push_str(rest);
    Ok(output)
}

fn render_templates(value: &mut Value, results: &HashMap<String, Value>) -> Result<(), String> {
    match value {
        Value::String(text) => {
            *text = render_string(text, results)?;
        }
        Value::Array(items) => {
            for item in items {
                render_templates(item, results)?;
            }
        }
        Value::Object(object) => {
            for item in object.values_mut() {
                render_templates(item, results)?;
            }
        }
        _ => {}
    }
    Ok(())
}

// ── task creation ─────────────────────────────────────────────────────────

struct TaskDefaults {
    context: Option<Value>,
    options: Option<Value>,
    history: Option<Value>,
    lang: Option<String>,
    agent: Option<String>,
    capability: Option<String>,
    region: Option<String>,
    session_id: Option<String>,
}

impl TaskDefaults {
    fn from_body(body: &Value) -> Result<Self, String> {
        let object = body
            .as_object()
            .ok_or_else(|| "request body must be an object".to_string())?;
        let context = object
            .get("context")
            .filter(|value| !value.is_null())
            .map(|value| {
                if value.is_object() {
                    Ok(value.clone())
                } else {
                    Err("context must be an object".to_string())
                }
            })
            .transpose()?;
        let options = object
            .get("options")
            .filter(|value| !value.is_null())
            .map(|value| {
                if value.is_object() {
                    Ok(value.clone())
                } else {
                    Err("options must be an object".to_string())
                }
            })
            .transpose()?;
        let history = object
            .get("history")
            .filter(|value| !value.is_null())
            .map(|value| {
                if value.is_array() {
                    Ok(value.clone())
                } else {
                    Err("history must be an array".to_string())
                }
            })
            .transpose()?;
        let lang = optional_string(object, "lang")?;
        let agent = optional_string(object, "agent")?;
        let capability = optional_string(object, "capability")?;
        let region = optional_string(object, "region")?;
        Ok(Self {
            context,
            options,
            history,
            lang,
            agent,
            capability,
            region,
            session_id: agents::request_session(body),
        })
    }
}

fn optional_string(object: &Map<String, Value>, key: &str) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.trim().to_string())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn merge_objects(base: Option<&Value>, overlay: &Value) -> Result<Value, String> {
    if !overlay.is_object() {
        return Err("must be an object".into());
    }
    let mut merged = base.and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(overlay) = overlay.as_object() {
        merged.extend(overlay.clone());
    }
    Ok(Value::Object(merged))
}

fn merge_defaults(mut request: Value, defaults: &TaskDefaults) -> Result<Value, String> {
    let object = request
        .as_object_mut()
        .ok_or_else(|| "step request must be an object".to_string())?;
    if let Some(context) = &defaults.context {
        match object.get("context") {
            None | Some(Value::Null) => {
                object.insert("context".into(), context.clone());
            }
            Some(existing) => {
                let merged = merge_objects(Some(context), existing)?;
                object.insert("context".into(), merged);
            }
        }
    }
    match object.get("context") {
        Some(Value::Null) => {
            object.remove("context");
        }
        Some(Value::Object(_)) | None => {}
        Some(_) => return Err("step request context must be an object".into()),
    }
    if let Some(options) = &defaults.options {
        match object.get("options") {
            None | Some(Value::Null) => {
                object.insert("options".into(), options.clone());
            }
            Some(existing) => {
                let merged = merge_objects(Some(options), existing)?;
                object.insert("options".into(), merged);
            }
        }
    }
    match object.get("options") {
        Some(Value::Null) => {
            object.remove("options");
        }
        Some(Value::Object(_)) | None => {}
        Some(_) => return Err("step request options must be an object".into()),
    }
    if let Some(history) = &defaults.history {
        if !object.contains_key("history")
            || object.get("history").map(Value::is_null).unwrap_or(false)
        {
            object.insert("history".into(), history.clone());
        }
    }
    if let Some(lang) = &defaults.lang {
        if !object.contains_key("lang") || object.get("lang").map(Value::is_null).unwrap_or(false) {
            object.insert("lang".into(), json!(lang));
        }
    }
    let message = object
        .get("message")
        .or_else(|| object.get("question"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .ok_or_else(|| "each step request needs a non-empty message".to_string())?
        .to_string();
    if message.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!(
            "step message is longer than {MAX_MESSAGE_CHARS} characters"
        ));
    }
    Ok(request)
}

fn target_field(
    object: &Map<String, Value>,
    key: &str,
    fallback: &Option<String>,
) -> Result<Option<String>, String> {
    Ok(optional_string(object, key)?.or_else(|| fallback.clone()))
}

fn parse_step_id_list(step: &Map<String, Value>, index: usize) -> Result<Vec<String>, String> {
    let Some(value) = step.get("depends_on").or_else(|| step.get("dependsOn")) else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let list = value
        .as_array()
        .ok_or_else(|| format!("step {} depends_on must be an array", index + 1))?;
    let mut seen = HashSet::new();
    let mut dependencies = Vec::new();
    for item in list {
        let dependency = item
            .as_str()
            .map(str::trim)
            .filter(|dependency| !dependency.is_empty())
            .ok_or_else(|| format!("step {} depends_on entries must be step ids", index + 1))?;
        if seen.insert(dependency.to_string()) {
            dependencies.push(dependency.to_string());
        }
    }
    Ok(dependencies)
}

fn build_steps(body: &Value, defaults: &TaskDefaults) -> Result<Vec<Value>, String> {
    let object = body
        .as_object()
        .ok_or_else(|| "request body must be an object".to_string())?;
    let raw_steps: Vec<Value> = match object.get("steps") {
        Some(Value::Array(steps)) => {
            if steps.is_empty() {
                return Err("steps must not be empty (omit it to submit one goal)".into());
            }
            steps.clone()
        }
        Some(Value::Null) | None => {
            let message = object
                .get("message")
                .or_else(|| object.get("question"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .or_else(|| {
                    object
                        .get("goal")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|message| !message.is_empty())
                })
                .ok_or_else(|| {
                    "message (or goal) is required when no steps are supplied".to_string()
                })?;
            vec![json!({ "id": "main", "message": message, "final": true })]
        }
        Some(_) => return Err("steps must be an array".into()),
    };
    if raw_steps.len() > MAX_STEPS {
        return Err(format!("at most {MAX_STEPS} steps are allowed"));
    }

    let mut explicit: Vec<Option<String>> = Vec::with_capacity(raw_steps.len());
    let mut used: HashSet<String> = HashSet::new();
    for (index, raw) in raw_steps.iter().enumerate() {
        let step = raw
            .as_object()
            .ok_or_else(|| format!("step {} must be an object", index + 1))?;
        let id = optional_string(step, "id")?;
        if let Some(id) = &id {
            if id.len() > MAX_STEP_ID_CHARS
                || !id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                return Err(format!(
                    "step id {id:?} must be 1-{MAX_STEP_ID_CHARS} ASCII letters, digits, '-' or '_'"
                ));
            }
            if !used.insert(id.clone()) {
                return Err(format!("duplicate step id {id}"));
            }
        }
        explicit.push(id);
    }
    let mut ids = Vec::with_capacity(raw_steps.len());
    for (index, id) in explicit.into_iter().enumerate() {
        let id = match id {
            Some(id) => id,
            None => {
                let mut candidate = format!("step_{}", index + 1);
                let mut suffix = 1usize;
                while !used.insert(candidate.clone()) {
                    suffix += 1;
                    candidate = format!("step_{}_{}", index + 1, suffix);
                }
                candidate
            }
        };
        ids.push(id);
    }

    let mut final_count = 0usize;
    let mut steps = Vec::with_capacity(raw_steps.len());
    for (index, raw) in raw_steps.iter().enumerate() {
        let step = raw
            .as_object()
            .ok_or_else(|| format!("step {} must be an object", index + 1))?;
        let mut request = match step.get("request") {
            Some(Value::Object(request)) => Value::Object(request.clone()),
            Some(Value::Null) | None => {
                let mut request = Map::new();
                for key in [
                    "message", "question", "context", "history", "lang", "options",
                ] {
                    if let Some(value) = step.get(key) {
                        request.insert(key.to_string(), value.clone());
                    }
                }
                Value::Object(request)
            }
            Some(_) => return Err(format!("step {} request must be an object", index + 1)),
        };
        request = merge_defaults(request, defaults)?;
        let title = optional_string(step, "title")?
            .map(|title| title.chars().take(200).collect::<String>())
            .unwrap_or_else(|| ids[index].clone());
        let agent = target_field(step, "agent", &defaults.agent)?;
        let capability = target_field(step, "capability", &defaults.capability)?;
        let region = target_field(step, "region", &defaults.region)?;
        let dependencies = parse_step_id_list(step, index)?;
        let is_final = step.get("final").and_then(Value::as_bool).unwrap_or(false);
        if is_final {
            final_count += 1;
        }
        steps.push(json!({
            "id": ids[index],
            "title": title,
            "agent": agent,
            "capability": capability,
            "region": region,
            "request": request,
            "dependsOn": dependencies,
            "final": is_final,
            "status": "queued",
            "attempts": 0,
            "node": null,
            "result": null,
            "error": null,
            "startedAt": null,
            "finishedAt": null,
        }));
    }
    if final_count > 1 {
        return Err("at most one step may be marked final".into());
    }
    topological_order(&steps)?;
    Ok(steps)
}

fn message_of_request(request: &Value) -> Option<String> {
    request
        .get("message")
        .or_else(|| request.get("question"))
        .and_then(Value::as_str)
        .map(|message| message.chars().take(120).collect())
}

fn create_task_record(
    store: &Shared,
    principal: &agents::Principal,
    body: &Value,
) -> Result<Value, TaskError> {
    let defaults = TaskDefaults::from_body(body).map_err(TaskError::bad_request)?;
    let nodes = agents::load_nodes(store).map_err(TaskError::unavailable)?;
    if nodes.is_empty() {
        return Err(TaskError::unavailable(
            "no agent node is configured; add one in Settings → Network or set GH_AGENT_NODES",
        ));
    }
    let steps = build_steps(body, &defaults).map_err(TaskError::bad_request)?;
    for step in &steps {
        let agent = step.get("agent").and_then(Value::as_str);
        let capability = step.get("capability").and_then(Value::as_str);
        let region = step.get("region").and_then(Value::as_str);
        agents::select_candidates(&nodes, agent, capability, region)
            .map_err(TaskError::bad_request)?;
    }

    let object = body.as_object().expect("validated object");
    let task_id = gh_core::new_id("atask");
    let base_request_id = agents::request_id(body);
    let goal = object
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|goal| !goal.is_empty())
        .or_else(|| {
            object
                .get("message")
                .or_else(|| object.get("question"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
        })
        .map(str::to_string)
        .or_else(|| {
            steps
                .first()
                .and_then(|step| message_of_request(&step["request"]))
        })
        .unwrap_or_else(|| "Agent task".into());
    let goal: String = goal.chars().take(1000).collect();
    let now = gh_core::now_iso();
    let task = json!({
        "id": task_id,
        "kind": "agent",
        "status": "queued",
        "goal": goal,
        "owner": principal.owner,
        "actor": principal.actor,
        "service": principal.is_service,
        "createdBy": {
            "id": principal.actor,
            "name": principal.name,
            "service": principal.is_service,
        },
        "sessionId": defaults.session_id,
        "requestId": base_request_id,
        "sessionNamespace": principal.session_namespace(),
        "lang": defaults.lang,
        "createdAt": now,
        "updatedAt": now,
        "startedAt": null,
        "finishedAt": null,
        "elapsedMs": null,
        "cancelRequested": false,
        "steps": steps,
        "result": null,
        "error": null,
    });

    let task_db = task_store(store);
    let mut tasks = task_db
        .tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let active = tasks
        .iter()
        .filter(|task| is_active_status(status_of(task)))
        .count();
    if active >= queue_limit() {
        return Err(TaskError::queue_full(format!(
            "agent task queue is full ({} active); retry later",
            queue_limit()
        )));
    }
    tasks.push(task.clone());
    prune_tasks(&mut tasks);
    task_db
        .save(&tasks)
        .map_err(|error| TaskError::internal(error))?;
    Ok(task)
}

// ── running ───────────────────────────────────────────────────────────────

fn decode_error(outcome: &agents::CallOutcome) -> Value {
    let error = outcome.body.get("error");
    let code = error
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str)
        .or_else(|| outcome.body.get("error").and_then(Value::as_str))
        .unwrap_or("AGENT_FAILED");
    let message = error
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .or_else(|| outcome.body.get("error").and_then(Value::as_str))
        .or_else(|| outcome.body.get("message").and_then(Value::as_str))
        .unwrap_or("the agent step failed");
    json!({
        "code": code,
        "message": message,
        "httpStatus": outcome.status.as_u16(),
        "node": outcome.node_id,
    })
}

fn decorate_result(mut value: Value, outcome: &agents::CallOutcome, namespace: &str) -> Value {
    agents::strip_session_namespace(&mut value, namespace);
    if let Some(object) = value.as_object_mut() {
        if !object.contains_key("request_id") && !object.contains_key("requestId") {
            // The step's gateway response carries the request id; a generic
            // agent may omit it. Leave it absent rather than inventing a new id
            // in the persisted result.
        }
        if let Some(node) = &outcome.node_id {
            object
                .entry("agent".to_string())
                .or_insert_with(|| json!(node));
        }
        if let Some(name) = &outcome.node_name {
            object
                .entry("agentName".to_string())
                .or_insert_with(|| json!(name));
        }
    }
    value
}

fn start_task(store: &Shared, id: &str) -> Result<Value, TaskError> {
    update_task_record(store, id, |task| {
        if status_of(task) == "queued" {
            task["status"] = json!("running");
            task["startedAt"] = json!(gh_core::now_iso());
            task["cancelRequested"] = json!(false);
        }
    })
    .map_err(TaskError::internal)?
    .ok_or_else(|| TaskError::not_found("agent task disappeared"))
}

fn start_step(store: &Shared, task_id: &str, step_id: &str) -> Result<Value, TaskError> {
    let Some(task) = update_task_record(store, task_id, |task| {
        if let Some(step) = find_step_mut(task, step_id) {
            step["status"] = json!("running");
            step["startedAt"] = json!(gh_core::now_iso());
            step["finishedAt"] = Value::Null;
            step["error"] = Value::Null;
            let attempts = step.get("attempts").and_then(Value::as_u64).unwrap_or(0);
            step["attempts"] = json!(attempts + 1);
        }
    })
    .map_err(TaskError::internal)?
    else {
        return Err(TaskError::not_found("agent task disappeared"));
    };
    Ok(task)
}

fn complete_step(
    store: &Shared,
    task_id: &str,
    step_id: &str,
    result: Value,
    node: Option<&str>,
) -> Result<(), TaskError> {
    update_task_record(store, task_id, |task| {
        if let Some(step) = find_step_mut(task, step_id) {
            step["status"] = json!("succeeded");
            step["result"] = result;
            step["error"] = Value::Null;
            step["finishedAt"] = json!(gh_core::now_iso());
            if let Some(node) = node {
                step["node"] = json!(node);
            }
        }
    })
    .map_err(TaskError::internal)?;
    Ok(())
}

fn fail_task(
    store: &Shared,
    task_id: &str,
    step_id: Option<&str>,
    error: Value,
    node: Option<&str>,
) -> Result<(), TaskError> {
    update_task_record(store, task_id, |task| {
        if let Some(step_id) = step_id {
            if let Some(step) = find_step_mut(task, step_id) {
                step["status"] = json!("failed");
                step["error"] = error.clone();
                step["finishedAt"] = json!(gh_core::now_iso());
                if let Some(node) = node {
                    step["node"] = json!(node);
                }
            }
        }
        let task_error = if let Some(step_id) = step_id {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("the agent step failed");
            json!({
                "code": "STEP_FAILED",
                "message": message,
                "stepId": step_id,
                "cause": error.clone(),
            })
        } else {
            error.clone()
        };
        task["status"] = json!("failed");
        task["error"] = task_error;
        task["result"] = Value::Null;
        task["finishedAt"] = json!(gh_core::now_iso());
        task["cancelRequested"] = json!(false);
    })
    .map_err(TaskError::internal)?;
    Ok(())
}

fn mark_cancelled(store: &Shared, task_id: &str) -> Result<(), TaskError> {
    update_task_record(store, task_id, |task| {
        let now = gh_core::now_iso();
        task["status"] = json!("cancelled");
        task["cancelRequested"] = json!(false);
        task["finishedAt"] = json!(now);
        task["result"] = Value::Null;
        task["error"] = json!({
            "code": "CANCELLED",
            "message": "the agent task was cancelled",
        });
        if let Some(steps) = task.get_mut("steps").and_then(Value::as_array_mut) {
            for step in steps {
                if matches!(step_status(step), "queued" | "running") {
                    step["status"] = json!("cancelled");
                    step["finishedAt"] = json!(now);
                    if step.get("error").map(Value::is_null).unwrap_or(true) {
                        step["error"] = json!({
                            "code": "CANCELLED",
                            "message": "the agent task was cancelled",
                        });
                    }
                }
            }
        }
    })
    .map_err(TaskError::internal)?;
    Ok(())
}

fn finish_task(
    store: &Shared,
    task_id: &str,
    result: Value,
    elapsed_ms: u64,
) -> Result<(), TaskError> {
    update_task_record(store, task_id, |task| {
        task["status"] = json!("succeeded");
        task["result"] = result;
        task["error"] = Value::Null;
        task["finishedAt"] = json!(gh_core::now_iso());
        task["elapsedMs"] = json!(elapsed_ms);
        task["cancelRequested"] = json!(false);
    })
    .map_err(TaskError::internal)?;
    Ok(())
}

fn build_final_result(task: &Value) -> Result<(Value, u64), TaskError> {
    let steps = task
        .get("steps")
        .and_then(Value::as_array)
        .ok_or_else(|| TaskError::internal("task has no steps"))?;
    let mut results: Vec<(&Value, Value)> = Vec::new();
    for step in steps {
        if step_status(step) != "succeeded" {
            return Err(TaskError::internal("not all steps succeeded"));
        }
        let result = step
            .get("result")
            .filter(|result| !result.is_null())
            .cloned()
            .unwrap_or_else(|| json!({ "ok": true, "answer": "" }));
        results.push((step, result));
    }
    if results.is_empty() {
        return Err(TaskError::internal("task has no results"));
    }
    let final_step = results
        .iter()
        .find(|(step, _)| step.get("final").and_then(Value::as_bool).unwrap_or(false));
    let (result, elapsed) = if let Some((_, result)) = final_step {
        (
            result.clone(),
            result
                .get("elapsed_ms")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        )
    } else if results.len() == 1 {
        let result = results[0].1.clone();
        let elapsed = result
            .get("elapsed_ms")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        (result, elapsed)
    } else {
        let mut answer = String::new();
        let mut cards = Vec::new();
        let mut actions = Vec::new();
        let mut references = Vec::new();
        let mut trace = Vec::new();
        let mut agents = Vec::new();
        let mut elapsed = 0u64;
        for (step, result) in &results {
            let title = step
                .get("title")
                .and_then(Value::as_str)
                .or_else(|| step.get("id").and_then(Value::as_str))
                .unwrap_or("step");
            if let Some(text) = result.get("answer").and_then(Value::as_str) {
                if !answer.is_empty() {
                    answer.push_str("\n\n");
                }
                answer.push_str("## ");
                answer.push_str(title);
                answer.push_str("\n\n");
                answer.push_str(text);
            }
            if let Some(items) = result.get("cards").and_then(Value::as_array) {
                cards.extend(items.clone());
            }
            if let Some(items) = result.get("actions").and_then(Value::as_array) {
                actions.extend(items.clone());
            }
            if let Some(items) = result.get("references").and_then(Value::as_array) {
                references.extend(items.clone());
            }
            if let Some(items) = result.get("trace").and_then(Value::as_array) {
                trace.extend(items.clone());
            }
            elapsed += result
                .get("elapsed_ms")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if let Some(node) = step.get("node").and_then(Value::as_str) {
                if !agents.iter().any(|item| item == node) {
                    agents.push(node.to_string());
                }
            }
        }
        (
            json!({
                "ok": true,
                "intent": "multi-agent",
                "route": "workflow",
                "answer": answer,
                "answer_format": "markdown",
                "cards": cards,
                "actions": actions,
                "references": references,
                "trace": trace,
                "agents": agents,
                "elapsed_ms": elapsed,
            }),
            elapsed,
        )
    };
    let mut result = result;
    if let Some(object) = result.as_object_mut() {
        object.insert("ok".into(), json!(true));
        if !object.contains_key("answer_format") {
            object.insert("answer_format".into(), json!("markdown"));
        }
    }
    if let Some(object) = task.as_object() {
        if let Some(steps) = object.get("steps").and_then(Value::as_array) {
            let total_elapsed: u64 = steps
                .iter()
                .filter_map(|step| step.get("result"))
                .filter_map(|result| result.get("elapsed_ms"))
                .filter_map(Value::as_u64)
                .sum();
            if total_elapsed > 0 && elapsed == 0 {
                result["elapsed_ms"] = json!(total_elapsed);
            }
        }
    }
    Ok((result, elapsed))
}

async fn run_task(store: Shared, task_id: String, cancel: watch::Receiver<bool>) {
    let started = Instant::now();
    let semaphore = task_semaphore().clone();
    let permit = {
        let mut waiting = cancel.clone();
        tokio::select! {
            _ = agents::wait_for_cancel(&mut waiting) => {
                let _ = mark_cancelled(&store, &task_id);
                return;
            }
            permit = semaphore.acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => {
                    let _ = fail_task(
                        &store,
                        &task_id,
                        None,
                        json!({"code":"WORKER_UNAVAILABLE","message":"the agent worker pool is closed"}),
                        None,
                    );
                    return;
                }
            }
        }
    };
    let _permit = permit;
    if *cancel.borrow() {
        let _ = mark_cancelled(&store, &task_id);
        return;
    }
    let task = match start_task(&store, &task_id) {
        Ok(task) => task,
        Err(_) => return,
    };
    if !is_active_status(status_of(&task)) {
        return;
    }
    let nodes = match agents::load_nodes(&store) {
        Ok(nodes) if !nodes.is_empty() => nodes,
        Ok(_) => {
            let _ = fail_task(
                &store,
                &task_id,
                None,
                json!({"code":"AGENT_NOT_CONFIGURED","message":"no agent node is configured"}),
                None,
            );
            return;
        }
        Err(error) => {
            let _ = fail_task(
                &store,
                &task_id,
                None,
                json!({"code":"AGENT_CONFIGURATION","message": error}),
                None,
            );
            return;
        }
    };
    let steps = task
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let order = match topological_order(&steps) {
        Ok(order) => order,
        Err(error) => {
            let _ = fail_task(
                &store,
                &task_id,
                None,
                json!({"code":"INVALID_WORKFLOW","message": error}),
                None,
            );
            return;
        }
    };
    let namespace = task
        .get("sessionNamespace")
        .and_then(Value::as_str)
        .unwrap_or("gh:svc:default:")
        .to_string();
    let session_fallback = task
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_string);

    for step_id in order {
        if *cancel.borrow() {
            let _ = mark_cancelled(&store, &task_id);
            return;
        }
        let current = match stored_task(&store, &task_id) {
            Some(task) => task,
            None => return,
        };
        let Some(step) = find_step(&current, &step_id) else {
            let _ = fail_task(
                &store,
                &task_id,
                None,
                json!({"code":"INVALID_WORKFLOW","message":format!("step {step_id} disappeared")}),
                None,
            );
            return;
        };
        if step_status(step) == "succeeded" {
            continue;
        }
        if let Err(error) = start_step(&store, &task_id, &step_id) {
            let _ = fail_task(
                &store,
                &task_id,
                Some(&step_id),
                json!({"code":"INTERNAL_ERROR","message":error.message}),
                None,
            );
            return;
        }
        let request = step.get("request").cloned().unwrap_or(Value::Null);
        let capability = step
            .get("capability")
            .and_then(Value::as_str)
            .map(str::to_string);
        let target_agent = step
            .get("agent")
            .and_then(Value::as_str)
            .map(str::to_string);
        let region = step
            .get("region")
            .and_then(Value::as_str)
            .map(str::to_string);
        let completed = completed_results(&current);
        let mut request = request;
        if let Err(error) = render_templates(&mut request, &completed) {
            let _ = fail_task(
                &store,
                &task_id,
                Some(&step_id),
                json!({"code":"TEMPLATE_ERROR","message":error}),
                None,
            );
            return;
        }
        let (candidates, explicit) = match agents::select_candidates(
            &nodes,
            target_agent.as_deref(),
            capability.as_deref(),
            region.as_deref(),
        ) {
            Ok(candidates) => candidates,
            Err(error) => {
                let _ = fail_task(
                    &store,
                    &task_id,
                    Some(&step_id),
                    json!({"code":"AGENT_TARGET","message":error}),
                    None,
                );
                return;
            }
        };
        let request_id = format!("{task_id}:{step_id}");
        let prepared = match agents::prepare_request(
            &request,
            &namespace,
            request_id,
            session_fallback.as_deref(),
            capability.as_deref(),
            None,
        ) {
            Ok(prepared) => prepared,
            Err(error) => {
                let _ = fail_task(
                    &store,
                    &task_id,
                    Some(&step_id),
                    json!({"code":"INVALID_REQUEST","message":error}),
                    None,
                );
                return;
            }
        };
        let attempts = if explicit { 1 } else { 2 };
        let outcome = agents::invoke(
            &candidates,
            &prepared.body,
            Some(Instant::now() + agents::step_deadline()),
            attempts,
            Some(cancel.clone()),
        )
        .await;
        if outcome.cancelled {
            let _ = mark_cancelled(&store, &task_id);
            return;
        }
        if outcome.ok() {
            let result = decorate_result(outcome.body.clone(), &outcome, &namespace);
            if let Err(error) = complete_step(
                &store,
                &task_id,
                &step_id,
                result,
                outcome.node_id.as_deref(),
            ) {
                let _ = fail_task(
                    &store,
                    &task_id,
                    Some(&step_id),
                    json!({"code":"INTERNAL_ERROR","message":error.message}),
                    None,
                );
                return;
            }
        } else {
            let error = decode_error(&outcome);
            let _ = fail_task(
                &store,
                &task_id,
                Some(&step_id),
                error,
                outcome.node_id.as_deref(),
            );
            return;
        }
    }

    let task = match stored_task(&store, &task_id) {
        Some(task) => task,
        None => return,
    };
    let (result, _step_elapsed) = match build_final_result(&task) {
        Ok(value) => value,
        Err(error) => {
            let _ = fail_task(
                &store,
                &task_id,
                None,
                json!({"code":"RESULT_BUILD","message":error.message}),
                None,
            );
            return;
        }
    };
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if let Err(error) = finish_task(&store, &task_id, result, elapsed_ms) {
        tracing::error!(task = %task_id, error = %error.message, "could not finish agent task");
    }
}

fn enqueue_task(store: Shared, task_id: String) {
    let token = next_cancel_token();
    let (sender, receiver) = watch::channel(false);
    if let Ok(mut senders) = cancel_senders().lock() {
        senders.insert(task_id.clone(), CancelEntry { token, sender });
    }
    tokio::spawn(async move {
        let join = tokio::spawn(run_task(store.clone(), task_id.clone(), receiver)).await;
        if let Err(error) = join {
            tracing::error!(task = %task_id, error = %error, "agent task worker panicked");
            let active = stored_task(&store, &task_id)
                .map(|task| is_active_status(status_of(&task)))
                .unwrap_or(false);
            if active {
                let _ = fail_task(
                    &store,
                    &task_id,
                    None,
                    json!({"code":"WORKER_CRASHED","message":"the agent worker stopped unexpectedly"}),
                    None,
                );
            }
        }
        if let Ok(mut senders) = cancel_senders().lock() {
            if senders.get(&task_id).map(|entry| entry.token) == Some(token) {
                senders.remove(&task_id);
            }
        }
    });
}

// ── startup recovery ──────────────────────────────────────────────────────

/// Convert tasks that were active at the previous process exit into
/// `interrupted`, preserving completed steps so an operator can resume them.
pub fn restore(store: &Shared) -> Value {
    let task_db = task_store(store);
    let mut tasks = task_db
        .tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut interrupted = 0usize;
    for task in tasks.iter_mut() {
        if !is_active_status(status_of(task)) {
            continue;
        }
        task["status"] = json!("interrupted");
        task["cancelRequested"] = json!(false);
        task["error"] = json!({
            "code": "SERVER_RESTARTED",
            "message": "the server restarted while this task was active; resume it to continue",
        });
        if let Some(steps) = task.get_mut("steps").and_then(Value::as_array_mut) {
            for step in steps {
                if step_status(step) == "running" {
                    step["status"] = json!("queued");
                    step["startedAt"] = Value::Null;
                    step["finishedAt"] = Value::Null;
                    step["error"] = Value::Null;
                }
            }
        }
        task["updatedAt"] = json!(gh_core::now_iso());
        interrupted += 1;
    }
    if interrupted > 0 {
        if let Err(error) = task_db.save(&tasks) {
            tracing::error!(%error, "could not persist interrupted agent tasks");
        }
    }
    drop(tasks);
    json!({ "interrupted": interrupted })
}

// ── HTTP surface ──────────────────────────────────────────────────────────

async fn create_agent_task(
    State(store): State<Shared>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match body {
        Ok(Json(value)) => value,
        Err(rejection) => {
            return agents::agent_error(
                rejection.status(),
                "INVALID_REQUEST",
                "request body is not valid JSON",
            );
        }
    };
    let principal = match agents::resolve_principal(&store, &headers, Some(&body)) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    // An explicit request id makes replaying an HTTP retry idempotent.
    if let Some(request_id) = body
        .get("request_id")
        .or_else(|| body.get("requestId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|request_id| !request_id.is_empty() && request_id.chars().count() <= 128)
    {
        let existing = {
            let task_db = task_store(&store);
            let tasks = task_db
                .tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            tasks
                .iter()
                .find(|task| {
                    task.get("requestId").and_then(Value::as_str) == Some(request_id)
                        && task.get("owner").and_then(Value::as_str)
                            == Some(principal.owner.as_str())
                        && task.get("actor").and_then(Value::as_str)
                            == Some(principal.actor.as_str())
                })
                .cloned()
        };
        if let Some(task) = existing {
            return agents::json_response(
                StatusCode::OK,
                json!({ "ok": true, "task": public_task(&task, true), "idempotent": true }),
            );
        }
    }
    let task = match create_task_record(&store, &principal, &body) {
        Ok(task) => task,
        Err(error) => return error.into_response(),
    };
    let task_id = task["id"].as_str().unwrap_or_default().to_string();
    enqueue_task(store.clone(), task_id.clone());
    let queue = {
        let task_db = task_store(&store);
        let tasks = task_db
            .tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue_stats(&tasks)
    };
    agents::json_response(
        StatusCode::ACCEPTED,
        json!({ "ok": true, "task": public_task(&task, true), "queue": queue }),
    )
}

async fn list_agent_tasks(
    State(store): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let principal = match agents::resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let limit = query
        .get("limit")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(50)
        .clamp(1, 200);
    let status_filter = query.get("status").map(String::as_str);
    let task_db = task_store(&store);
    let tasks = task_db
        .tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let queue = queue_stats(&tasks);
    let mut visible: Vec<&Value> = tasks
        .iter()
        .filter(|task| principal.can_see_task(task))
        .collect();
    if let Some(status) = status_filter {
        visible.retain(|task| status_of(task) == status);
    }
    visible.sort_by(|left, right| {
        right
            .get("createdAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(left.get("createdAt").and_then(Value::as_str).unwrap_or(""))
    });
    let list: Vec<Value> = visible
        .into_iter()
        .take(limit)
        .map(|task| public_task(task, false))
        .collect();
    agents::json_response(
        StatusCode::OK,
        json!({ "ok": true, "tasks": list, "queue": queue }),
    )
}

async fn get_agent_task(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let principal = match agents::resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(task) = stored_task(&store, &id) else {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    };
    if !principal.can_see_task(&task) {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    }
    agents::json_response(
        StatusCode::OK,
        json!({ "ok": true, "task": public_task(&task, true) }),
    )
}

async fn cancel_agent_task(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let principal = match agents::resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(task) = stored_task(&store, &id) else {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    };
    if !principal.can_see_task(&task) {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    }
    match status_of(&task) {
        "succeeded" | "failed" => {
            return agents::agent_error(
                StatusCode::CONFLICT,
                "CONFLICT",
                "agent task is already finished",
            )
        }
        "cancelled" => {
            return agents::json_response(
                StatusCode::OK,
                json!({ "ok": true, "task": public_task(&task, true) }),
            )
        }
        _ => {}
    }
    let sender = cancel_senders()
        .lock()
        .ok()
        .and_then(|map| map.get(&id).map(|entry| entry.sender.clone()));
    if let Some(sender) = sender {
        let _ = sender.send(true);
        let updated = update_task_record(&store, &id, |task| {
            task["cancelRequested"] = json!(true);
        })
        .ok()
        .flatten();
        let task = updated.unwrap_or(task);
        return agents::json_response(
            StatusCode::ACCEPTED,
            json!({ "ok": true, "task": public_task(&task, true), "cancelRequested": true }),
        );
    }
    // There is no in-process worker for this task (e.g. it was already
    // interrupted). Move it straight to a terminal state.
    if let Err(error) = mark_cancelled(&store, &id) {
        return error.into_response();
    }
    let Some(task) = stored_task(&store, &id) else {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    };
    agents::json_response(
        StatusCode::OK,
        json!({ "ok": true, "task": public_task(&task, true) }),
    )
}

async fn resume_agent_task(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let principal = match agents::resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(task) = stored_task(&store, &id) else {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    };
    if !principal.can_see_task(&task) {
        return agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found");
    }
    if status_of(&task) == "succeeded" {
        return agents::agent_error(
            StatusCode::CONFLICT,
            "CONFLICT",
            "agent task already succeeded",
        );
    }
    if is_active_status(status_of(&task)) {
        return agents::agent_error(
            StatusCode::CONFLICT,
            "CONFLICT",
            "agent task is already active",
        );
    }
    let active = {
        let task_db = task_store(&store);
        let tasks = task_db
            .tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tasks
            .iter()
            .filter(|task| is_active_status(status_of(task)))
            .count()
    };
    if active >= queue_limit() {
        return agents::agent_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            format!("agent task queue is full ({} active)", queue_limit()),
        );
    }
    let updated = update_task_record(&store, &id, |task| {
        task["status"] = json!("queued");
        task["error"] = Value::Null;
        task["result"] = Value::Null;
        task["finishedAt"] = Value::Null;
        task["startedAt"] = Value::Null;
        task["cancelRequested"] = json!(false);
        if let Some(steps) = task.get_mut("steps").and_then(Value::as_array_mut) {
            for step in steps {
                if step_status(step) != "succeeded" {
                    step["status"] = json!("queued");
                    step["result"] = Value::Null;
                    step["error"] = Value::Null;
                    step["startedAt"] = Value::Null;
                    step["finishedAt"] = Value::Null;
                    step["node"] = Value::Null;
                }
            }
        }
    });
    match updated {
        Ok(Some(task)) => {
            enqueue_task(store.clone(), id);
            agents::json_response(
                StatusCode::ACCEPTED,
                json!({ "ok": true, "task": public_task(&task, true) }),
            )
        }
        Ok(None) => agents::agent_error(StatusCode::NOT_FOUND, "NOT_FOUND", "agent task not found"),
        Err(error) => {
            agents::agent_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", error)
        }
    }
}

pub(crate) fn router() -> Router<Shared> {
    Router::new()
        .route(
            "/api/agent/tasks",
            get(list_agent_tasks).post(create_agent_task),
        )
        .route("/api/agent/tasks/{id}", get(get_agent_task))
        .route("/api/agent/tasks/{id}/cancel", post(cancel_agent_task))
        .route("/api/agent/tasks/{id}/resume", post(resume_agent_task))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::SharedState;
    use gh_store::State;

    fn steps() -> Vec<Value> {
        vec![
            json!({"id": "a", "status": "succeeded"}),
            json!({"id": "b", "dependsOn": ["a"]}),
            json!({"id": "c", "dependsOn": ["b"]}),
        ]
    }

    #[test]
    fn topological_order_follows_dependencies() {
        assert_eq!(topological_order(&steps()).unwrap(), vec!["a", "b", "c"]);
    }

    #[test]
    fn an_unknown_dependency_and_a_cycle_are_rejected() {
        let unknown = vec![json!({"id": "a", "dependsOn": ["missing"]})];
        assert!(topological_order(&unknown).is_err());
        let cycle = vec![
            json!({"id": "a", "dependsOn": ["b"]}),
            json!({"id": "b", "dependsOn": ["a"]}),
        ];
        assert!(topological_order(&cycle).is_err());
    }

    #[test]
    fn templates_read_fields_from_named_steps() {
        let mut results = HashMap::new();
        results.insert(
            "eval".to_string(),
            json!({"answer": "73.7", "cards": [{"title": "score"}]}),
        );
        assert_eq!(
            render_string("score {{steps.eval.answer}}", &results).unwrap(),
            "score 73.7"
        );
        assert_eq!(
            render_string("first {{steps.eval.cards.0.title}}", &results).unwrap(),
            "first score"
        );
        assert!(render_string("{{steps.missing.answer}}", &results).is_err());
    }

    #[test]
    fn task_visibility_uses_owner_unless_admin() {
        let task = json!({"owner": "user:u1"});
        let user = agents::Principal {
            owner: "user:u1".into(),
            actor: "u1".into(),
            name: None,
            is_service: false,
            is_admin: false,
        };
        let other = agents::Principal {
            owner: "user:u2".into(),
            actor: "u2".into(),
            ..user.clone()
        };
        let admin = agents::Principal {
            is_admin: true,
            ..user.clone()
        };
        assert!(user.can_see_task(&task));
        assert!(!other.can_see_task(&task));
        assert!(admin.can_see_task(&task));
    }

    #[test]
    fn restore_turns_active_tasks_into_interrupted_resumable_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(SharedState::new(
            State::fresh(),
            dir.path().join("store.json"),
        ));
        let task_db = task_store(&store);
        {
            let mut tasks = task_db.tasks.lock().unwrap();
            tasks.push(json!({
                "id": "atask_restore",
                "status": "running",
                "steps": [
                    { "id": "done", "status": "succeeded", "result": { "ok": true, "answer": "done" } },
                    { "id": "mid", "status": "running", "startedAt": "2026-12-23T00:00:00.000Z" },
                    { "id": "next", "status": "queued" }
                ],
                "error": null,
            }));
            task_db.save(&tasks).unwrap();
        }
        let summary = restore(&store);
        assert_eq!(summary["interrupted"], 1);
        {
            let tasks = task_db.tasks.lock().unwrap();
            let task = &tasks[0];
            assert_eq!(task["status"], "interrupted");
            assert_eq!(task["error"]["code"], "SERVER_RESTARTED");
            assert_eq!(task["steps"][0]["status"], "succeeded");
            assert_eq!(task["steps"][1]["status"], "queued");
            assert_eq!(task["steps"][1]["startedAt"], Value::Null);
            assert_eq!(task["steps"][2]["status"], "queued");
        }
        assert_eq!(restore(&store)["interrupted"], 0);
    }
}
