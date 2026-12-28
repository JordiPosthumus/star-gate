use anyhow::Result;
use clap::Parser;
use stargate_door::{run_door, DoorConfig, DoorState};
use std::net::SocketAddr;
use std::path::PathBuf;
use tracing::info;

#[derive(Debug, Parser)]
#[command(name = "stargate-door", about = "Zero-drop Continuity Door for StarGate (Rust)")]
struct Args {
    #[arg(long, env = "DSG_DOOR_BIND", default_value = "0.0.0.0:30000")]
    bind: SocketAddr,
    #[arg(long, env = "DSG_CORE_ADDR", default_value = "127.0.0.1:30001")]
    core: SocketAddr,
    #[arg(long, env = "DSG_DOOR_SOCKET", default_value = "./runtime/continuity-door.sock")]
    control_socket: PathBuf,
    #[arg(long, env = "DSG_API_KEY", default_value = "none")]
    api_key: String,
    #[arg(long, default_value_t = true)]
    lan_sharing: bool,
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
    let cfg = DoorConfig {
        bind_addr: args.bind,
        core_addr: args.core,
        control_socket: args.control_socket,
        api_key: args.api_key,
        lan_sharing_default: args.lan_sharing,
        ..DoorConfig::default()
    };
    let state = DoorState::new(cfg);
    let addr = run_door(state.clone()).await?;
    info!(
        event = "continuity_door_started",
        bind = %addr,
        core = %state.cfg.core_addr,
        "StarGate Rust Continuity Door listening"
    );
    tokio::signal::ctrl_c().await?;
    Ok(())
}
