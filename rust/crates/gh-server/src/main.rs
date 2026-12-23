//! GeoHarness server (Rust): binds the same routes the TypeScript server serves.

use std::net::SocketAddr;

use gh_api::{app, store::SharedState};
use gh_store::State;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,gh_api=debug".into()),
        )
        .init();

    let path = gh_store::default_path();
    let store = SharedState::load(path.clone())?;
    tracing::info!(store = %path.display(), "state loaded");
    let guests = gh_api::guests::restore(&store);
    tracing::info!(restored = %guests["restored"], expired = %guests["expired"], "guest nodes restored");
    let workspaces = gh_api::workspaces::restore(&store);
    tracing::info!(restored = %workspaces, "local workspace nodes restored");
    let agent_tasks = gh_api::agent_tasks::restore(&store);
    tracing::info!(interrupted = %agent_tasks["interrupted"], "agent tasks restored");
    gh_api::agents::spawn_health_loop(store.clone());

    // Import each configured node's catalogue at startup, like the TypeScript
    // server's loadPeerCatalogs(). A large peer (GGPG) takes tens of seconds;
    // imports run in the background so the API is reachable while they finish.
    // GH_NO_PEER_IMPORT=1 skips this (tests, a read-only maintenance boot).
    if std::env::var("GH_NO_PEER_IMPORT").ok().as_deref() != Some("1") {
        let import_store = store.clone();
        tokio::spawn(async move {
            // Private computers (workspaces and guests) are registered as nodes,
            // but they are not peers whose catalogue is installed globally.
            let private: std::collections::HashSet<String> = gh_api::node::dynamic_nodes()
                .into_iter()
                .map(|node| node.id)
                .collect();
            for peer in gh_api::node::configured().into_iter().filter(|node| !private.contains(&node.id)) {
                let id = peer.id.clone();
                let s = import_store.clone();
                tokio::spawn(async move {
                    let result = tokio::task::spawn_blocking(move || {
                        let result = gh_api::node::import_catalog(&s, &peer);
                        if result.is_ok() {
                            let _ = gh_api::node::refresh_knowledge(&s, &peer);
                        }
                        result
                    })
                    .await;
                    match result {
                        Ok(Ok(report)) => tracing::info!(node = %id, "peer catalogue imported: {}", report),
                        Ok(Err(error)) => tracing::warn!(node = %id, "peer catalogue not imported: {error}"),
                        Err(_) => tracing::warn!(node = %id, "peer catalogue import task failed"),
                    }
                });
            }
        });
    }
    let app = app(store);
    // API_HOST/API_PORT are accepted for compatibility with the deployment
    // files; HOST/PORT remain the direct names.
    let host: std::net::IpAddr = std::env::var("API_HOST")
        .or_else(|_| std::env::var("HOST"))
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()?;
    let port: u16 = std::env::var("API_PORT")
        .ok()
        .or_else(|| std::env::var("PORT").ok())
        .and_then(|p| p.parse().ok())
        .unwrap_or(8765);
    let addr = SocketAddr::new(host, port);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("[api] http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}

#[allow(dead_code)]
fn _state_is_public(state: State) -> usize {
    state.users.len()
}
