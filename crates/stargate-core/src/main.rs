use anyhow::{Context, Result};
use clap::Parser;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use stargate_core::{
    config::StargateConfig,
    dashboard::{dashboard_router, DashboardServerState},
    engine::{control_socket_router, core_http_router, CoreEngine},
};
use stargate_studio::{studio_router, StudioConfig, StudioEngine};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use tokio::net::{TcpListener, UnixListener};
use tracing::info;

#[derive(Debug, Parser)]
#[command(
    name = "stargate-core",
    about = "StarGate Rust Core (:30001), Control Socket, Rings Console (:30010), and optional Media Studio (:30020)"
)]
struct Args {
    /// Path to StarGate `config.local.json`
    #[arg(long, env = "DSG_CONFIG", default_value = "./config.local.json")]
    config: PathBuf,

    /// Core inference HTTP bind address (sits behind Continuity Door)
    #[arg(long, env = "DSG_CORE_BIND")]
    core_bind: Option<SocketAddr>,

    /// Optional override for operator `control.sock` path (useful for shadow-port verification)
    #[arg(long, env = "DSG_CONTROL_SOCKET")]
    control_socket: Option<PathBuf>,

    /// Enable built-in `:30010` Rings Console Dashboard server in the same zero-dylib binary
    #[arg(long, default_value_t = false)]
    enable_dashboard: bool,

    /// Optional override for dashboard bind address (`127.0.0.1:30010`)
    #[arg(long, env = "DSG_DASHBOARD_BIND")]
    dashboard_bind: Option<SocketAddr>,

    /// Enable built-in `:30020` Media Studio server in the same zero-dylib binary
    #[arg(long, default_value_t = false)]
    enable_studio: bool,

    /// Optional override for Media Studio bind address (`127.0.0.1:30020`)
    #[arg(long, env = "DSG_STUDIO_BIND")]
    studio_bind: Option<SocketAddr>,

    /// Disable spawning SSH port-forward child processes (e.g. when shadow-testing against active tunnels)
    #[arg(long, default_value_t = false)]
    no_tunnels: bool,

    /// Disable spawning background SSH `DSG_HW_V3` hardware loops
    #[arg(long, default_value_t = false)]
    no_ssh_hardware: bool,
}

async fn bind_safe_unix_socket(sock_path: &Path) -> Result<UnixListener> {
    if let Some(parent) = sock_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if sock_path.exists() {
        if tokio::net::UnixStream::connect(sock_path).await.is_ok() {
            anyhow::bail!(
                "Control socket {} is already actively in use; refusing to clobber live service",
                sock_path.display()
            );
        }
        std::fs::remove_file(sock_path)?;
    }
    let listener = UnixListener::bind(sock_path)
        .with_context(|| format!("Failed to bind Unix socket {}", sock_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(sock_path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(listener)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .json()
        .init();

    let args = Args::parse();
    let mut cfg = StargateConfig::load_from_dsg_json(&args.config)?;
    if let Some(ref sock) = args.control_socket {
        cfg.control_socket = sock.clone();
    }
    if let Some(addr) = args.core_bind {
        cfg.core_port = addr.port();
    }
    if let Some(addr) = args.dashboard_bind {
        cfg.dashboard_port = addr.port();
    }
    if let Some(addr) = args.studio_bind {
        cfg.studio_port = addr.port();
    }

    let core_addr = args
        .core_bind
        .unwrap_or_else(|| format!("127.0.0.1:{}", cfg.core_port).parse().unwrap());
    let control_sock_path = cfg.control_socket.clone();
    let ui_dir = cfg.ui_assets_dir.clone();
    let runtime_dir = cfg
        .state_file
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("./runtime"));

    let engine = CoreEngine::new(cfg)?;

    // Run an initial `/v1/models` + `/metrics` sweep before accepting traffic so `/health` is immediately accurate!
    engine.probe_all_rings().await;
    engine.scrape_all_metrics().await;
    engine.start_supervisors(!args.no_tunnels, !args.no_ssh_hardware);

    // 1. Bind `control.sock` Unix server
    let unix_listener = bind_safe_unix_socket(&control_sock_path).await?;
    let ctl_router = control_socket_router(engine.clone());
    tokio::spawn(async move {
        while let Ok((stream, _)) = unix_listener.accept().await {
            let svc = TowerToHyperService::new(ctl_router.clone());
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    // 2. Optional `:30010` Dashboard server
    if args.enable_dashboard {
        let dash_state = DashboardServerState::new(engine.clone(), &ui_dir);
        let dash_addr = args
            .dashboard_bind
            .unwrap_or_else(|| dash_state.lan.startup_bind_addr());
        let dash_listener = TcpListener::bind(dash_addr).await?;
        let bound_dash = dash_listener.local_addr()?;
        dash_state
            .lan
            .set_bound_wildcard(bound_dash.ip().is_unspecified());
        let dash_app = dashboard_router(dash_state);
        tokio::spawn(async move {
            let _ = axum::serve(
                dash_listener,
                dash_app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        info!(
            event = "dashboard_started",
            bind = %bound_dash,
            "StarGate Rust Rings Console listening"
        );
    }

    // 3. Optional `:30020` Media Studio server
    if args.enable_studio {
        let studio_addr = args.studio_bind.unwrap_or_else(|| {
            format!("127.0.0.1:{}", engine.cfg.studio_port)
                .parse()
                .unwrap()
        });
        let studio_eng = StudioEngine::new(StudioConfig {
            runtime_dir,
            ..StudioConfig::default()
        });
        let studio_listener = TcpListener::bind(studio_addr).await?;
        let bound_studio = studio_listener.local_addr()?;
        let studio_app = studio_router(studio_eng);
        tokio::spawn(async move {
            let _ = axum::serve(studio_listener, studio_app).await;
        });
        info!(
            event = "studio_started",
            bind = %bound_studio,
            "StarGate Rust Media Studio listening"
        );
    }

    // 4. Bind `:30001` Core Inference & Status server
    let core_listener = TcpListener::bind(core_addr).await?;
    let bound_core = core_listener.local_addr()?;
    info!(
        event = "stargate_core_started",
        bind = %bound_core,
        control_socket = %control_sock_path.display(),
        rings = engine.rings.len(),
        "StarGate Rust Core listening"
    );

    let core_app = core_http_router(engine.clone());
    axum::serve(core_listener, core_app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            engine
                .shutdown
                .store(true, std::sync::atomic::Ordering::Relaxed);
        })
        .await?;

    let _ = std::fs::remove_file(&control_sock_path);
    Ok(())
}
