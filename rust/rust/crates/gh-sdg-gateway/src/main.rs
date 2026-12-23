//! Deploy this binary on the 239 host. All flags come from environment variables;
//! see `docs/agents/SDG_INTEGRATION.md` for the deployment contract.

use std::sync::Arc;

use gh_sdg_gateway::{router, GatewayConfig, SERVICE_NAME};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,gh_sdg_gateway=debug".into()),
        )
        .init();

    let cfg = match GatewayConfig::from_env() {
        Ok(cfg) => cfg,
        Err(error) => {
            eprintln!("{SERVICE_NAME}: {error}");
            std::process::exit(2);
        }
    };
    let bind = cfg.bind.clone();
    let upstream = cfg.upstream.clone();
    let listener = match tokio::net::TcpListener::bind(&bind).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("{SERVICE_NAME}: cannot bind {bind}: {error}");
            std::process::exit(2);
        }
    };
    tracing::info!(service = SERVICE_NAME, %bind, %upstream, "SDG gateway listening");
    if let Err(error) = axum::serve(listener, router(Arc::new(cfg))).await {
        eprintln!("{SERVICE_NAME}: server stopped: {error}");
        std::process::exit(1);
    }
}
