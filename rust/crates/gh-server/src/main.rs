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

    let app = app(store);
    let host: std::net::IpAddr = std::env::var("HOST")
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()?;
    let port: u16 = std::env::var("PORT")
        .ok()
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
