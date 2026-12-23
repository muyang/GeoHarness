//! Model providers: configuration, keys, and calls — `server/planner/providers.ts`.
//!
//! The settings page never sees a key. It sees where a key comes from (saved,
//! environment) and, for an admin, its last four characters. Keys are written to
//! `~/.config/geoharness/llm-keys.json` with mode 0600, outside the repository,
//! exactly like the TypeScript server does.
//!
//! Two wire formats cover every configured provider: Anthropic's `messages` API,
//! and the OpenAI-compatible `chat/completions` that everyone else speaks.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};

use crate::store::Shared;

/// One provider this deployment knows how to talk to.
pub struct Provider {
    pub id: &'static str,
    pub label: &'static str,
    pub vendor: &'static str,
    pub key_env: &'static [&'static str],
    pub base_url: &'static str,
    pub base_url_env: &'static str,
    pub default_model: &'static str,
    pub models: &'static [&'static str],
    pub docs: &'static str,
}

pub const PROVIDERS: [Provider; 8] = [
    Provider {
        id: "anthropic",
        label: "Claude",
        vendor: "Anthropic",
        key_env: &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
        base_url: "https://api.anthropic.com",
        base_url_env: "ANTHROPIC_BASE_URL",
        default_model: "claude-sonnet-4-5",
        models: &["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"],
        docs: "https://platform.claude.com",
    },
    Provider {
        id: "openai",
        label: "ChatGPT",
        vendor: "OpenAI",
        key_env: &["OPENAI_API_KEY"],
        base_url: "https://api.openai.com/v1",
        base_url_env: "OPENAI_BASE_URL",
        default_model: "gpt-5",
        models: &["gpt-5", "gpt-5-mini", "gpt-4.1"],
        docs: "https://platform.openai.com",
    },
    Provider {
        id: "xai",
        label: "Grok",
        vendor: "xAI",
        key_env: &["XAI_API_KEY"],
        base_url: "https://api.x.ai/v1",
        base_url_env: "XAI_BASE_URL",
        default_model: "grok-4",
        models: &["grok-4", "grok-3", "grok-3-mini"],
        docs: "https://docs.x.ai",
    },
    Provider {
        id: "deepseek",
        label: "DeepSeek",
        vendor: "DeepSeek",
        key_env: &["DEEPSEEK_API_KEY"],
        base_url: "https://api.deepseek.com/v1",
        base_url_env: "DEEPSEEK_BASE_URL",
        default_model: "deepseek-chat",
        models: &["deepseek-chat", "deepseek-reasoner"],
        docs: "https://api-docs.deepseek.com",
    },
    Provider {
        id: "qwen",
        label: "Qwen",
        vendor: "Alibaba Cloud (DashScope)",
        key_env: &["DASHSCOPE_API_KEY", "QWEN_API_KEY"],
        base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        base_url_env: "QWEN_BASE_URL",
        default_model: "qwen-plus",
        models: &["qwen-max", "qwen-plus", "qwen-turbo"],
        docs: "https://help.aliyun.com/zh/model-studio",
    },
    Provider {
        id: "kimi",
        label: "Kimi",
        vendor: "Moonshot AI",
        key_env: &["MOONSHOT_API_KEY", "KIMI_API_KEY"],
        base_url: "https://api.moonshot.cn/v1",
        base_url_env: "KIMI_BASE_URL",
        default_model: "kimi-k2-turbo-preview",
        models: &["kimi-k2-turbo-preview", "moonshot-v1-32k"],
        docs: "https://platform.moonshot.cn",
    },
    Provider {
        id: "gemini",
        label: "Gemini",
        vendor: "Google",
        key_env: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        base_url_env: "GEMINI_BASE_URL",
        default_model: "gemini-2.5-pro",
        models: &["gemini-2.5-pro", "gemini-2.5-flash"],
        docs: "https://ai.google.dev",
    },
    Provider {
        id: "muse",
        label: "Muse",
        vendor: "OpenAI-compatible endpoint",
        key_env: &["MUSE_API_KEY"],
        base_url: "",
        base_url_env: "MUSE_BASE_URL",
        default_model: "muse",
        models: &[],
        docs: "Set MUSE_BASE_URL (OpenAI-compatible /chat/completions) and MUSE_API_KEY",
    },
];

pub fn provider(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

thread_local! {
    /// The project whose request is being served on this thread. A project that
    /// brought its own key uses it for its own requests — nothing else changes.
    static CURRENT_PROJECT: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Run `f` with a project in scope, restoring what was there before.
pub fn with_project<R>(project: Option<&str>, f: impl FnOnce() -> R) -> R {
    let previous = CURRENT_PROJECT.with(|c| c.borrow().clone());
    CURRENT_PROJECT.with(|c| *c.borrow_mut() = project.map(str::to_string));
    let out = f();
    CURRENT_PROJECT.with(|c| *c.borrow_mut() = previous);
    out
}

fn current_project() -> Option<String> {
    CURRENT_PROJECT.with(|c| c.borrow().clone())
}

fn secrets_dir() -> PathBuf {
    std::env::var("GH_SECRETS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
            PathBuf::from(format!("{home}/.config/geoharness"))
        })
}

fn keys_path() -> PathBuf {
    secrets_dir().join("llm-keys.json")
}

/// Project-scoped keys: a project's own key wins over the server's for that
/// project's requests, and lives in the same 0600 directory as the others.
fn project_keys_path() -> PathBuf {
    secrets_dir().join("project-llm-keys.json")
}

fn read_project_keys() -> serde_json::Map<String, Value> {
    std::fs::read_to_string(project_keys_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// What the settings page may see: which providers have a project key, and only
/// the last four characters of each.
pub fn project_key_hints(project_id: &str) -> Value {
    let all = read_project_keys();
    let keys = all
        .get(project_id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut hints = serde_json::Map::new();
    for (provider, value) in keys {
        if let Some(key) = value.as_str() {
            let tail: String = key.chars().rev().take(4).collect::<String>().chars().rev().collect();
            hints.insert(provider, json!(format!("…{tail}")));
        }
    }
    Value::Object(hints)
}

pub fn set_project_key(project_id: &str, provider: &str, key: Option<&str>) -> Result<(), String> {
    let mut all = read_project_keys();
    let mut entry = all
        .get(project_id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    match key.map(str::trim).filter(|k| !k.is_empty()) {
        Some(k) => {
            entry.insert(provider.to_string(), json!(k));
        }
        None => {
            entry.remove(provider);
        }
    }
    if entry.is_empty() {
        all.remove(project_id);
    } else {
        all.insert(project_id.to_string(), Value::Object(entry));
    }
    let dir = secrets_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(project_keys_path(), serde_json::to_vec_pretty(&Value::Object(all)).unwrap_or_default())
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(project_keys_path(), std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// A project's key for a provider, when it brought one.
pub fn project_key(project_id: &str, provider_id: &str) -> Option<String> {
    read_project_keys()
        .get(project_id)
        .and_then(|m| m.get(provider_id))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn read_keys() -> BTreeMap<String, String> {
    std::fs::read_to_string(keys_path())
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Save or clear one provider's key. The file is 0600 and never leaves the server.
pub fn set_key(provider_id: &str, key: Option<&str>) -> Result<(), String> {
    let mut keys = read_keys();
    match key {
        Some(value) if !value.is_empty() => {
            keys.insert(provider_id.to_string(), value.to_string());
        }
        _ => {
            keys.remove(provider_id);
        }
    }
    let dir = secrets_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = keys_path();
    std::fs::write(&path, serde_json::to_string_pretty(&keys).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Where a key comes from: saved in the secrets file, or the environment.
pub struct KeySource {
    pub source: Option<&'static str>,
    pub variable: Option<String>,
    pub hint: Option<String>,
}

fn hint(key: &str) -> String {
    if key.chars().count() >= 12 {
        let tail: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        format!("…{tail}")
    } else {
        "••••".to_string()
    }
}

pub fn key_source(p: &Provider) -> KeySource {
    if let Some(saved) = read_keys().get(p.id) {
        return KeySource {
            source: Some("saved"),
            variable: None,
            hint: Some(hint(saved)),
        };
    }
    for variable in p.key_env {
        if let Ok(value) = std::env::var(variable) {
            if !value.is_empty() {
                return KeySource {
                    source: Some("env"),
                    variable: Some((*variable).to_string()),
                    hint: Some(hint(&value)),
                };
            }
        }
    }
    KeySource {
        source: None,
        variable: None,
        hint: None,
    }
}

pub fn key_of(p: &Provider) -> Option<String> {
    // A project's own key wins for that project's requests.
    if let Some(project) = current_project() {
        if let Some(key) = project_key(&project, p.id) {
            return Some(key);
        }
    }
    if let Some(saved) = read_keys().get(p.id) {
        return Some(saved.clone());
    }
    for variable in p.key_env {
        if let Ok(value) = std::env::var(variable) {
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// The base URL in effect: a saved override, then the environment, then the default.
pub fn base_url(store: &Shared, p: &Provider) -> String {
    let override_url = {
        let state = store.lock();
        state
            .settings
            .get("llm")
            .and_then(|l| l.get("baseUrls"))
            .and_then(|b| b.get(p.id))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    if let Some(url) = override_url.filter(|u| !u.trim().is_empty()) {
        return url.trim_end_matches('/').to_string();
    }
    if !p.base_url_env.is_empty() {
        if let Ok(url) = std::env::var(p.base_url_env) {
            if !url.is_empty() {
                return url.trim_end_matches('/').to_string();
            }
        }
    }
    p.base_url.trim_end_matches('/').to_string()
}

/// The model in effect for a provider: saved per provider, else the server default.
pub fn model_of(store: &Shared, p: &Provider) -> String {
    let state = store.lock();
    // A project's own choice wins for its own requests.
    if let Some(project) = current_project() {
        if let Some(llm) = state
            .projects
            .iter()
            .find(|pr| pr.id == project)
            .and_then(|pr| pr.llm.as_ref())
        {
            if llm.get("provider").and_then(Value::as_str) == Some(p.id) {
                if let Some(model) = llm.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                    return model.to_string();
                }
            }
        }
    }
    state
        .settings
        .get("llm")
        .and_then(|l| l.get("models"))
        .and_then(|m| m.get(p.id))
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| p.default_model.to_string())
}

pub fn configured(store: &Shared, p: &Provider) -> bool {
    key_of(p).is_some() && (p.id == "anthropic" || !base_url(store, p).is_empty())
}

/// The selected provider id, from the settings (`llm.provider`).
pub fn active_provider_id(store: &Shared) -> Option<String> {
    let state = store.lock();
    if let Some(project) = current_project() {
        if let Some(chosen) = state
            .projects
            .iter()
            .find(|pr| pr.id == project)
            .and_then(|pr| pr.llm.as_ref())
            .and_then(|llm| llm.get("provider"))
            .and_then(Value::as_str)
        {
            if provider(chosen).is_some() {
                return Some(chosen.to_string());
            }
        }
    }
    state
        .settings
        .get("llm")
        .and_then(|l| l.get("provider"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Whether the configured model provider is usable, from a state snapshot.
///
/// Unlike [`configured`], this never takes the state lock. Liveness probes use
/// it while an importer or a large save holds the lock; project-scoped keys do
/// not affect the global health signal.
pub fn available_in_state(state: &gh_store::State) -> bool {
    let llm = state.settings.get("llm");
    let enabled = llm
        .and_then(|l| l.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !enabled {
        return false;
    }
    let Some(id) = llm.and_then(|l| l.get("provider")).and_then(Value::as_str) else {
        return false;
    };
    let Some(provider) = provider(id) else {
        return false;
    };
    if key_of(provider).is_none() {
        return false;
    }
    if provider.id == "anthropic" {
        return true;
    }
    let saved_base = llm
        .and_then(|l| l.get("baseUrls"))
        .and_then(|b| b.get(provider.id))
        .and_then(Value::as_str)
        .map(|url| !url.trim().is_empty())
        .unwrap_or(false);
    let env_base = !provider.base_url_env.is_empty()
        && std::env::var(provider.base_url_env)
            .map(|url| !url.trim().is_empty())
            .unwrap_or(false);
    saved_base || env_base || !provider.base_url.is_empty()
}

pub fn enabled(store: &Shared) -> bool {
    let state = store.lock();
    state
        .settings
        .get("llm")
        .and_then(|l| l.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// `providerStatus()`: what the settings page may see, never the key itself.
pub fn status(store: &Shared, admin: bool) -> Vec<Value> {
    PROVIDERS
        .iter()
        .map(|p| {
            let source = key_source(p);
            json!({
                "id": p.id,
                "label": p.label,
                "vendor": p.vendor,
                "keyEnv": p.key_env,
                "docs": p.docs,
                "baseUrl": base_url(store, p),
                "baseUrlDefault": p.base_url,
                "baseUrlEnv": p.base_url_env,
                "defaultModel": p.default_model,
                "model": model_of(store, p),
                "models": p.models,
                "configured": configured(store, p),
                "key": {
                    "source": source.source,
                    "variable": source.variable,
                    "hint": if admin { source.hint } else { None },
                },
            })
        })
        .collect()
}

/// `llmView()`: availability for the header and the provider table for the form.
pub fn view(store: &Shared, admin: bool) -> Value {
    let active = active_provider_id(store)
        .and_then(|id| provider(&id))
        .unwrap_or(&PROVIDERS[0]);
    json!({
        "available": enabled(store) && configured(store, active),
        "credential": configured(store, active),
        "providers": status(store, admin),
    })
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())
}

fn text_of_openai(body: &Value) -> Option<String> {
    body.get("choices")?
        .as_array()?
        .first()?
        .get("message")?
        .get("content")?
        .as_str()
        .map(str::to_string)
}

fn text_of_anthropic(body: &Value) -> Option<String> {
    let content = body.get("content")?.as_array()?;
    let mut out = String::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
    }
    (!out.is_empty()).then_some(out)
}

/// Ask a model one question. Blocking: callers run it on the blocking pool.
pub fn chat(
    store: &Shared,
    provider_id: &str,
    model: &str,
    system: &str,
    user: &str,
) -> Result<String, String> {
    let p = provider(provider_id).ok_or_else(|| format!("unknown provider {provider_id}"))?;
    let label = p.label;
    let key = key_of(p).ok_or_else(|| format!("no API key configured for {label}"))?;
    let base = base_url(store, p);
    if base.is_empty() {
        return Err(format!("{label} has no base URL configured"));
    }
    let http = client()?;
    let response = if p.id == "anthropic" {
        http.post(format!("{base}/v1/messages"))
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01")
            .json(&json!({
                "model": model,
                "max_tokens": 2048,
                "system": system,
                "messages": [{ "role": "user", "content": user }],
            }))
            .send()
            .map_err(|e| e.to_string())?
    } else {
        http.post(format!("{base}/chat/completions"))
            .bearer_auth(key)
            .json(&json!({
                "model": model,
                "messages": [
                    { "role": "system", "content": system },
                    { "role": "user", "content": user },
                ],
            }))
            .send()
            .map_err(|e| e.to_string())?
    };
    let status = response.status();
    let body: Value = response.json().unwrap_or(Value::Null);
    if !status.is_success() {
        let message = body
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(message);
    }
    let text = if p.id == "anthropic" {
        text_of_anthropic(&body)
    } else {
        text_of_openai(&body)
    };
    text.ok_or_else(|| "the model returned no text".to_string())
}

/// `testProvider()`: one cheap round trip, with the latency the form shows.
pub fn test(store: &Shared, provider_id: &str, model: Option<&str>) -> Value {
    let Some(p) = provider(provider_id) else {
        return json!({ "ok": false, "error": format!("unknown provider {provider_id}") });
    };
    let model = model.map(str::to_string).unwrap_or_else(|| model_of(store, p));
    let started = std::time::Instant::now();
    match chat(
        store,
        provider_id,
        &model,
        "You are a connection test. Answer with one short sentence.",
        "Reply with the single word: ok",
    ) {
        Ok(reply) => json!({
            "ok": true,
            "provider": p.id,
            "model": model,
            "latencyMs": started.elapsed().as_millis() as u64,
            "reply": reply.chars().take(200).collect::<String>(),
        }),
        Err(error) => json!({
            "ok": false,
            "provider": p.id,
            "model": model,
            "latencyMs": started.elapsed().as_millis() as u64,
            "error": error,
        }),
    }
}

/// `listModels()`: what the endpoint offers, or nothing when it does not say.
pub fn list_models(store: &Shared, provider_id: &str) -> Option<Vec<String>> {
    let p = provider(provider_id)?;
    let key = key_of(p)?;
    let base = base_url(store, p);
    if base.is_empty() {
        return None;
    }
    let http = client().ok()?;
    let url = if p.id == "anthropic" {
        format!("{base}/v1/models")
    } else {
        format!("{base}/models")
    };
    let request = if p.id == "anthropic" {
        http.get(url)
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01")
    } else {
        http.get(url).bearer_auth(key)
    };
    let body: Value = request.send().ok()?.json().ok()?;
    let list = body
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (!list.is_empty()).then_some(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `GH_SECRETS_DIR` is process-wide: the tests that set it take this lock so
    /// a parallel test cannot observe a key another one just wrote.
    fn secrets_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::test_env::lock()
    }

    #[test]
    fn a_project_chooses_its_own_provider_and_model() {
        let store = store();
        {
            let mut state = store.lock();
            state.settings["llm"] = json!({
                "enabled": true, "provider": "anthropic",
                "models": { "anthropic": "claude-haiku-4-5" }
            });
            state.projects.push(gh_core::Project {
                id: "p1".into(), name: "P".into(), description: None, members: vec![],
                created_at: "2026-01-01T00:00:00Z".into(),
                llm: Some(json!({ "provider": "qwen", "model": "deepseek-v4.1-flash-1214" })),
                quota: None, workspace_id: None,
            });
        }
        // Outside a project: the global choice.
        assert_eq!(active_provider_id(&store).as_deref(), Some("anthropic"));
        assert_eq!(model_of(&store, provider("anthropic").unwrap()), "claude-haiku-4-5");
        // Inside its own project: the project's provider and model.
        assert_eq!(with_project(Some("p1"), || active_provider_id(&store)).as_deref(), Some("qwen"));
        assert_eq!(
            with_project(Some("p1"), || model_of(&store, provider("qwen").unwrap())),
            "deepseek-v4.1-flash-1214"
        );
        // A project naming a provider that does not exist falls back to the global one.
        assert_eq!(with_project(Some("missing"), || active_provider_id(&store)).as_deref(), Some("anthropic"));
    }

    #[test]
    fn a_project_key_wins_for_its_own_request() {
        let _guard = secrets_guard();
        let dir = std::env::temp_dir().join(format!("gh-llm-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        std::env::set_var("GH_SECRETS_DIR", &dir);
        let qwen = provider("qwen").unwrap();
        set_key("qwen", Some("sk-global-12345678")).unwrap();
        set_project_key("p1", "qwen", Some("sk-project-98765432")).unwrap();
        assert_eq!(key_of(qwen).as_deref(), Some("sk-global-12345678"));
        let in_project = with_project(Some("p1"), || key_of(qwen));
        assert_eq!(in_project.as_deref(), Some("sk-project-98765432"));
        // After the closure the global key is back.
        assert_eq!(key_of(qwen).as_deref(), Some("sk-global-12345678"));
        // A project without its own key still uses the global one.
        assert_eq!(with_project(Some("p2"), || key_of(qwen)).as_deref(), Some("sk-global-12345678"));
        let _ = std::fs::remove_file(dir.join("project-llm-keys.json"));
    }

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-llm-test.json"),
        ))
    }

    #[test]
    fn every_provider_reports_a_shape_the_form_can_render() {
        // Point the secret store at an empty directory: the developer's own
        // ~/.config must not decide whether this test passes.
        let _guard = secrets_guard();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("GH_SECRETS_DIR", dir.path());
        let list = status(&store(), true);
        assert_eq!(list.len(), PROVIDERS.len());
        for entry in &list {
            for field in ["id", "label", "vendor", "keyEnv", "baseUrl", "model", "models", "configured"] {
                assert!(entry.get(field).is_some(), "missing {field}");
            }
            // Whether a key exists depends on the deployment; what must always
            // hold is that a provider claiming to be configured has a key behind
            // it (a provider without a base URL is not configured even with one).
            if entry["configured"] == true {
                assert!(
                    entry["key"]["source"].is_string(),
                    "a configured provider must have a key source: {entry}"
                );
            }
        }
        std::env::remove_var("GH_SECRETS_DIR");
    }

    #[test]
    fn keys_are_saved_privately_and_never_returned() {
        // GH_SECRETS_DIR is process-wide and tests run in parallel: one test owns
        // it, so the saved-key and no-key cases cannot race each other.
        let _guard = secrets_guard();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("GH_SECRETS_DIR", dir.path());

        let p = provider("deepseek").unwrap();
        // The saved store is empty; a key could still come from the environment,
        // so this asserts the store, not the provider's overall state.
        assert_eq!(key_source(p).source, None, "nothing saved yet");
        assert!(read_keys().is_empty(), "the secret file must be empty, not absent-but-stale");

        // Without a key, asking for a connection says exactly that.
        let outcome = test(&store(), "deepseek", None);
        assert_eq!(outcome["ok"], false);
        assert!(outcome["error"].as_str().unwrap().contains("no API key"));

        set_key("deepseek", Some("sk-test-1234567890")).unwrap();
        let source = key_source(p);
        assert_eq!(source.source, Some("saved"));
        assert_eq!(source.hint.as_deref(), Some("…7890"));

        let view = status(&store(), true);
        let entry = view.iter().find(|v| v["id"] == "deepseek").unwrap();
        assert_eq!(entry["configured"], true);
        assert!(entry["key"].get("key").is_none(), "the key itself must never be in the view");

        set_key("deepseek", None).unwrap();
        assert_eq!(key_source(p).source, None);
        std::env::remove_var("GH_SECRETS_DIR");
    }

    #[test]
    fn an_unconfigured_provider_says_so_instead_of_calling_out() {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("GH_SECRETS_DIR", dir.path());
        let outcome = test(&store(), "deepseek", None);
        assert_eq!(outcome["ok"], false);
        assert!(outcome["error"].as_str().unwrap().contains("no API key"));
        std::env::remove_var("GH_SECRETS_DIR");
    }
}
