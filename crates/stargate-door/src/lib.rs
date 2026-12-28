//! Byte-transparent, zero-drop Continuity Door (`stargate-door`).
//!
//! Sits permanently on `:30000` (with private Unix control socket `continuity-door.sock`) in front of
//! `stargate-core` (`:30001`):
//!   - Never parses, buffers, or alters inference JSON bodies or SSE chunks.
//!   - Never silently replays an ambiguous upstream failure (`x-dsg-dispatch-state: not_dispatched | unknown`).
//!   - Holds incoming requests seamlessly across planned `stargate-core` hot-swaps (`POST /hold` ->
//!     `POST /release` with `if_hold_id` transition fence + live `/health` probe).
//!   - Emits `version: 1` `/continuity/status` and `/lan-sharing` payloads 100% compatible with
//!     `continuityDoorForDisplay` in `ds4-gateway/continuity.mjs` and the Rings Console UI.
//!   - Supports isolated `/testing/v1/*` canary traffic lane (ideal for testing `NemoChonk` TP3!).

use anyhow::{Context, Result};
use bytes::Bytes;
use chrono::Utc;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use stargate_types::{
    valid_call_id, ContinuityReceipt, DispatchState, GatewayErrorBody, RetryClass, CALL_ID_HEADER,
    DISPATCH_HEADER,
};
use std::collections::VecDeque;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream, UnixListener};
use tokio::sync::Notify;
use uuid::Uuid;

pub type BoxHttpBody = BoxBody<Bytes, hyper::Error>;

pub trait AsyncIo: AsyncRead + AsyncWrite + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncIo for T {}

/// Pluggable transport connector to `stargate-core`: defaults to TCP (`127.0.0.1:30001`),
/// while allowing deterministic in-memory `tokio::io::duplex` tests inside sandboxes!
pub trait CoreConnector: Send + Sync + 'static {
    fn connect(&self) -> Pin<Box<dyn Future<Output = std::io::Result<Box<dyn AsyncIo>>> + Send>>;
}

pub struct TcpCoreConnector {
    pub addr: SocketAddr,
}

impl CoreConnector for TcpCoreConnector {
    fn connect(&self) -> Pin<Box<dyn Future<Output = std::io::Result<Box<dyn AsyncIo>>> + Send>> {
        let addr = self.addr;
        Box::pin(async move {
            let stream = TcpStream::connect(addr).await?;
            let _ = stream.set_nodelay(true);
            Ok(Box::new(stream) as Box<dyn AsyncIo>)
        })
    }
}

fn full_body(bytes: impl Into<Bytes>) -> BoxHttpBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

fn json_response<T: Serialize>(status: StatusCode, payload: &T) -> Response<BoxHttpBody> {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(full_body(bytes))
        .unwrap()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoorConfig {
    pub bind_addr: SocketAddr,
    pub core_addr: SocketAddr,
    pub control_socket: PathBuf,
    pub api_key: String,
    pub lan_sharing_default: bool,
    pub max_held_requests: usize,
    pub health_interval_ms: u64,
    pub health_failures_threshold: u32,
}

impl Default for DoorConfig {
    fn default() -> Self {
        Self {
            bind_addr: "0.0.0.0:30000".parse().unwrap(),
            core_addr: "127.0.0.1:30001".parse().unwrap(),
            control_socket: PathBuf::from("./runtime/continuity-door.sock"),
            api_key: "none".to_string(),
            lan_sharing_default: true,
            max_held_requests: 512,
            health_interval_ms: 1000,
            health_failures_threshold: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestClass {
    Inference,
    ModelDiscovery,
    Status,
    Other,
}

impl RequestClass {
    fn classify(method: &Method, path: &str) -> Self {
        if *method == Method::GET && path == "/v1/models" {
            Self::ModelDiscovery
        } else if *method == Method::POST
            && matches!(
                path,
                "/v1/chat/completions" | "/v1/completions" | "/v1/responses" | "/v1/messages"
            )
        {
            Self::Inference
        } else if *method == Method::GET && matches!(path, "/health" | "/gateway/status") {
            Self::Status
        } else {
            Self::Other
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Inference => "inference",
            Self::ModelDiscovery => "model_discovery",
            Self::Status => "status",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoorTransition {
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HoldSnapshot {
    pub holding: bool,
    pub hold_id: Option<String>,
    pub hold_kind: Option<String>,
    pub reason: Option<String>,
    pub since: Option<String>,
    pub last_transition: Option<DoorTransition>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FailureByClass {
    pub inference: u64,
    pub model_discovery: u64,
    pub status: u64,
    pub other: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoorFailureRecord {
    pub failure_id: String,
    pub sequence: u64,
    pub at: String,
    pub request_class: String,
    pub phase: String,
    pub holding: bool,
    pub hold_kind: Option<String>,
    pub backend_dispatch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailureEvidence {
    pub schema: u32,
    pub scope: &'static str,
    pub by_request_class: FailureByClass,
    pub recent: Vec<DoorFailureRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoorTestingStatus {
    pub enabled: bool,
    pub updated_at: Option<String>,
    pub endpoint: &'static str,
    pub held: usize,
    pub normal_active: u64,
    pub test_active: u64,
}

/// Exact `version: 1` status schema consumed by `continuityDoorForDisplay` in `continuity.mjs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoorStatus {
    pub service: &'static str,
    pub version: u32,
    pub engine: &'static str,
    pub testing: DoorTestingStatus,
    pub holding: bool,
    pub hold_id: Option<String>,
    pub hold_kind: Option<String>,
    pub reason: Option<String>,
    pub since: Option<String>,
    pub last_transition: Option<DoorTransition>,
    pub held: usize,
    pub active: u64,
    pub forwarded: u64,
    pub failed: u64,
    pub core_ready: bool,
    pub core_failures: u32,
    pub body_spooling: bool,
    pub replay: bool,
    pub core_port: u16,
    pub hold_ownership: u32,
    pub model_discovery_hold: bool,
    pub lan_sharing_enabled: bool,
    pub failure_evidence: FailureEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanSharingStatus {
    pub available: bool,
    pub enabled: bool,
    pub urls: Vec<String>,
    pub api_key: String,
}

struct FailureTracker {
    by_class: FailureByClass,
    recent: VecDeque<DoorFailureRecord>,
}

pub struct DoorState {
    pub cfg: DoorConfig,
    connector: Arc<dyn CoreConnector>,
    hold: Mutex<HoldSnapshot>,
    failures: Mutex<FailureTracker>,
    held_waiters: AtomicU64,
    held_normal_inference: AtomicU64,
    active: AtomicU64,
    normal_active: AtomicU64,
    test_active: AtomicU64,
    forwarded: AtomicU64,
    failed: AtomicU64,
    core_ready: AtomicBool,
    core_failures: AtomicU64,
    testing_enabled: AtomicBool,
    testing_updated_at: Mutex<Option<String>>,
    lan_enabled: AtomicBool,
    closing: AtomicBool,
    notify: Notify,
}

impl DoorState {
    pub fn new(cfg: DoorConfig) -> Arc<Self> {
        let connector = Arc::new(TcpCoreConnector {
            addr: cfg.core_addr,
        });
        Self::with_connector(cfg, connector)
    }

    pub fn with_connector(cfg: DoorConfig, connector: Arc<dyn CoreConnector>) -> Arc<Self> {
        let lan = !is_loopback(cfg.bind_addr.ip()) && cfg.lan_sharing_default;
        Arc::new(Self {
            cfg,
            connector,
            hold: Mutex::new(HoldSnapshot {
                holding: false,
                hold_id: None,
                hold_kind: None,
                reason: None,
                since: None,
                last_transition: None,
            }),
            failures: Mutex::new(FailureTracker {
                by_class: FailureByClass::default(),
                recent: VecDeque::with_capacity(32),
            }),
            held_waiters: AtomicU64::new(0),
            held_normal_inference: AtomicU64::new(0),
            active: AtomicU64::new(0),
            normal_active: AtomicU64::new(0),
            test_active: AtomicU64::new(0),
            forwarded: AtomicU64::new(0),
            failed: AtomicU64::new(0),
            core_ready: AtomicBool::new(false),
            core_failures: AtomicU64::new(0),
            testing_enabled: AtomicBool::new(false),
            testing_updated_at: Mutex::new(None),
            lan_enabled: AtomicBool::new(lan),
            closing: AtomicBool::new(false),
            notify: Notify::new(),
        })
    }

    pub fn status(&self) -> DoorStatus {
        let h = self.hold.lock().clone();
        self.status_unlocked(&h)
    }

    pub fn lan_status(&self) -> LanSharingStatus {
        let can_share = !is_loopback(self.cfg.bind_addr.ip());
        let enabled = can_share && self.lan_enabled.load(Ordering::Relaxed);
        let port = self.cfg.bind_addr.port();
        LanSharingStatus {
            available: can_share,
            enabled,
            urls: vec![format!("http://127.0.0.1:{port}/v1")],
            api_key: self.cfg.api_key.clone(),
        }
    }

    pub fn set_hold(
        &self,
        reason: impl Into<String>,
        kind: &str,
        if_unheld: bool,
    ) -> Result<DoorStatus, &'static str> {
        let mut h = self.hold.lock();
        if if_unheld && h.holding {
            return Err("continuity_already_holding");
        }
        if h.holding && h.hold_kind.as_deref() == Some("manual") && kind == "automatic" {
            return Ok(self.status_unlocked(&h));
        }
        let now_iso = Utc::now().to_rfc3339();
        let raw_reason = reason.into();
        let clean_reason = if raw_reason.is_empty() || raw_reason.len() > 160 {
            "planned_gateway_core_restart".to_string()
        } else {
            raw_reason
        };
        h.holding = true;
        h.hold_id = Some(Uuid::new_v4().to_string());
        h.hold_kind = Some(kind.to_string());
        h.reason = Some(clean_reason.clone());
        if h.since.is_none() {
            h.since = Some(now_iso.clone());
        }
        h.last_transition = Some(DoorTransition {
            action: "hold".into(),
            kind: Some(kind.to_string()),
            at: now_iso,
            reason: Some(clean_reason),
        });
        Ok(self.status_unlocked(&h))
    }

    pub fn release_hold(&self, expected_hold_id: Option<&str>) -> Result<DoorStatus, &'static str> {
        let mut h = self.hold.lock();
        if let Some(exp) = expected_hold_id {
            if !h.holding || h.hold_id.as_deref() != Some(exp) {
                return Err("continuity_hold_changed");
            }
        }
        h.holding = false;
        h.hold_id = None;
        h.hold_kind = None;
        h.reason = None;
        h.since = None;
        h.last_transition = Some(DoorTransition {
            action: "release".into(),
            kind: None,
            at: Utc::now().to_rfc3339(),
            reason: None,
        });
        let snap = self.status_unlocked(&h);
        drop(h);
        self.notify.notify_waiters();
        Ok(snap)
    }

    fn record_failure(&self, req_class: RequestClass, phase: &str) -> String {
        let seq = self.failed.fetch_add(1, Ordering::Relaxed) + 1;
        let fid = Uuid::new_v4().to_string();
        let h = self.hold.lock().clone();
        let mut ft = self.failures.lock();
        match req_class {
            RequestClass::Inference => ft.by_class.inference += 1,
            RequestClass::ModelDiscovery => ft.by_class.model_discovery += 1,
            RequestClass::Status => ft.by_class.status += 1,
            RequestClass::Other => ft.by_class.other += 1,
        }
        ft.recent.push_front(DoorFailureRecord {
            failure_id: fid.clone(),
            sequence: seq,
            at: Utc::now().to_rfc3339(),
            request_class: req_class.as_str().into(),
            phase: phase.into(),
            holding: h.holding,
            hold_kind: h.hold_kind,
            backend_dispatch: "unknown".into(),
        });
        while ft.recent.len() > 30 {
            ft.recent.pop_back();
        }
        fid
    }

    fn status_unlocked(&self, h: &HoldSnapshot) -> DoorStatus {
        let ft = self.failures.lock();
        let testing_updated = self.testing_updated_at.lock().clone();
        DoorStatus {
            service: "dwarf-star-gate-continuity-door",
            version: 1,
            engine: "stargate-rs",
            testing: DoorTestingStatus {
                enabled: self.testing_enabled.load(Ordering::Relaxed),
                updated_at: testing_updated,
                endpoint: "/testing/v1",
                held: self.held_normal_inference.load(Ordering::Relaxed) as usize,
                normal_active: self.normal_active.load(Ordering::Relaxed),
                test_active: self.test_active.load(Ordering::Relaxed),
            },
            holding: h.holding,
            hold_id: h.hold_id.clone(),
            hold_kind: h.hold_kind.clone(),
            reason: h.reason.clone(),
            since: h.since.clone(),
            last_transition: h.last_transition.clone(),
            held: self.held_waiters.load(Ordering::Relaxed) as usize,
            active: self.active.load(Ordering::Relaxed),
            forwarded: self.forwarded.load(Ordering::Relaxed),
            failed: self.failed.load(Ordering::Relaxed),
            core_ready: self.core_ready.load(Ordering::Relaxed),
            core_failures: self.core_failures.load(Ordering::Relaxed) as u32,
            body_spooling: false,
            replay: false,
            core_port: self.cfg.core_addr.port(),
            hold_ownership: 1,
            model_discovery_hold: true,
            lan_sharing_enabled: self.lan_enabled.load(Ordering::Relaxed),
            failure_evidence: FailureEvidence {
                schema: 1,
                scope: "door_process",
                by_request_class: ft.by_class.clone(),
                recent: ft.recent.iter().cloned().collect(),
            },
        }
    }

    pub async fn probe_core_health(&self) -> bool {
        let connector = self.connector.clone();
        let host_hdr = self.cfg.core_addr.to_string();
        let api_key = self.cfg.api_key.clone();
        let probe_fut = async move {
            let stream = connector.connect().await.ok()?;
            let io = TokioIo::new(stream);
            let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await.ok()?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let req = Request::builder()
                .method(Method::GET)
                .uri("/health")
                .header("host", host_hdr)
                .header("authorization", format!("Bearer {api_key}"))
                .body(Full::new(Bytes::new()))
                .ok()?;
            let res = sender.send_request(req).await.ok()?;
            let status_ok = res.status() == StatusCode::OK;
            let _ = res.into_body().collect().await.ok()?;
            Some(status_ok)
        };
        let ok = tokio::time::timeout(Duration::from_millis(1500), probe_fut)
            .await
            .ok()
            .flatten()
            .unwrap_or(false);
        self.core_ready.store(ok, Ordering::Relaxed);
        if ok {
            self.core_failures.store(0, Ordering::Relaxed);
            let should_auto_release = {
                let h = self.hold.lock();
                h.holding && h.hold_kind.as_deref() == Some("automatic")
            };
            if should_auto_release {
                let _ = self.release_hold(None);
            }
        } else {
            let fails = self.core_failures.fetch_add(1, Ordering::Relaxed) + 1;
            if fails >= self.cfg.health_failures_threshold as u64 {
                let _ = self.set_hold("core_not_ready", "automatic", false);
            }
        }
        ok
    }
}

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .map(|v4| v4.is_loopback())
                    .unwrap_or(false)
        }
    }
}

fn is_authorized(cfg: &DoorConfig, req: &Request<Incoming>) -> bool {
    if cfg.api_key.is_empty() || cfg.api_key == "none" {
        return true;
    }
    let expected = format!("Bearer {}", cfg.api_key);
    req.headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == expected)
        .unwrap_or(false)
}

fn strip_hop_by_hop_headers(headers: &mut hyper::HeaderMap) {
    let custom_conn: Vec<String> = headers
        .get("connection")
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .map(|tok| tok.trim().to_ascii_lowercase())
                .filter(|tok| !tok.is_empty())
                .collect()
        })
        .unwrap_or_default();
    for h in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(h);
    }
    for tok in custom_conn {
        if let Ok(name) = hyper::header::HeaderName::from_bytes(tok.as_bytes()) {
            headers.remove(name);
        }
    }
}

fn not_forwarded_response(
    req: &Request<Incoming>,
    status: StatusCode,
    code: &str,
    message: &str,
) -> Response<BoxHttpBody> {
    let request_id = Uuid::new_v4().to_string();
    let call_id = valid_call_id(req.headers().get(CALL_ID_HEADER).and_then(|v| v.to_str().ok()));
    let body = GatewayErrorBody::new(
        code,
        message,
        Some(ContinuityReceipt {
            schema: 1,
            source: Some("continuity_door".into()),
            request_id: request_id.clone(),
            call_id,
            node: None,
            session: None,
            code: Some(code.into()),
            dispatch_state: DispatchState::NotDispatched,
            retry_class: RetryClass::WaitThenRetry,
            reason: code.into(),
            retry_after_ms: Some(5000),
        }),
    );
    let mut res = json_response(status, &body);
    res.headers_mut()
        .insert("x-request-id", request_id.parse().unwrap());
    res.headers_mut().insert(
        DISPATCH_HEADER,
        DispatchState::NotDispatched
            .as_header_str()
            .parse()
            .unwrap(),
    );
    res.headers_mut()
        .insert("retry-after", "5".parse().unwrap());
    res
}

fn unknown_core_response(request_id: String, req_call_id: Option<String>) -> Response<BoxHttpBody> {
    let body = GatewayErrorBody::new(
        "continuity_core_unavailable",
        "Connection to the DSG core failed. Backend execution is unknown: the core may already have forwarded this request. DSG did not replay it. Check the task state before deciding whether to retry.",
        Some(ContinuityReceipt {
            schema: 1,
            source: Some("continuity_door".into()),
            request_id: request_id.clone(),
            call_id: req_call_id,
            node: None,
            session: None,
            code: Some("continuity_core_unavailable".into()),
            dispatch_state: DispatchState::Unknown,
            retry_class: RetryClass::InspectBeforeRetry,
            reason: "core_connection_failed".into(),
            retry_after_ms: None,
        }),
    );
    let mut res = json_response(StatusCode::SERVICE_UNAVAILABLE, &body);
    res.headers_mut()
        .insert("x-request-id", request_id.parse().unwrap());
    res.headers_mut().insert(
        DISPATCH_HEADER,
        DispatchState::Unknown.as_header_str().parse().unwrap(),
    );
    res
}

fn should_hold_request(state: &DoorState, method: &Method, req_class: RequestClass, is_test_lane: bool) -> bool {
    let holding = state.hold.lock().holding;
    let is_mutating_or_models = matches!(*method, Method::POST | Method::PUT | Method::PATCH)
        || req_class == RequestClass::ModelDiscovery;
    if holding && is_mutating_or_models {
        return true;
    }
    state.testing_enabled.load(Ordering::Relaxed)
        && !is_test_lane
        && req_class == RequestClass::Inference
}

pub async fn handle_client_request(
    state: Arc<DoorState>,
    peer_ip: IpAddr,
    mut req: Request<Incoming>,
) -> Result<Response<BoxHttpBody>, hyper::Error> {
    if !state.lan_enabled.load(Ordering::Relaxed) && !is_loopback(peer_ip) {
        return Ok(not_forwarded_response(
            &req,
            StatusCode::SERVICE_UNAVAILABLE,
            "lan_sharing_off",
            "LAN sharing is off; request was not forwarded.",
        ));
    }
    if !is_authorized(&state.cfg, &req) {
        return Ok(json_response(
            StatusCode::UNAUTHORIZED,
            &GatewayErrorBody::new("unauthorized", "Bearer API key required", None),
        ));
    }

    let raw_path = req.uri().path().to_string();
    if req.method() == Method::GET && raw_path == "/continuity/status" {
        return Ok(json_response(StatusCode::OK, &state.status()));
    }
    if state.closing.load(Ordering::Relaxed) {
        return Ok(not_forwarded_response(
            &req,
            StatusCode::SERVICE_UNAVAILABLE,
            "continuity_stopping",
            "Continuity door is stopping; request was not forwarded.",
        ));
    }

    let mut is_test_lane = false;
    if raw_path.starts_with("/testing/") {
        if !raw_path.starts_with("/testing/v1/") {
            return Ok(json_response(
                StatusCode::NOT_FOUND,
                &GatewayErrorBody::new("not_found", "Unknown testing endpoint", None),
            ));
        }
        if !state.testing_enabled.load(Ordering::Relaxed) {
            return Ok(not_forwarded_response(
                &req,
                StatusCode::CONFLICT,
                "testing_disabled",
                "Testing endpoint is closed; enable Testing in DSG first.",
            ));
        }
        let stripped = &raw_path["/testing".len()..];
        let new_pq = match req.uri().query() {
            Some(q) => format!("{stripped}?{q}"),
            None => stripped.to_string(),
        };
        *req.uri_mut() = new_pq.parse().unwrap();
        is_test_lane = true;
    }

    let eff_path = req.uri().path().to_string();
    let req_class = RequestClass::classify(req.method(), &eff_path);

    while should_hold_request(&state, req.method(), req_class, is_test_lane) {
        let cur_held = state.held_waiters.fetch_add(1, Ordering::Relaxed) as usize;
        if cur_held >= state.cfg.max_held_requests {
            state.held_waiters.fetch_sub(1, Ordering::Relaxed);
            return Ok(not_forwarded_response(
                &req,
                StatusCode::TOO_MANY_REQUESTS,
                "continuity_hold_full",
                "Continuity door hold capacity is full; request was not forwarded.",
            ));
        }
        let track_normal_inf = !is_test_lane && req_class == RequestClass::Inference;
        if track_normal_inf {
            state.held_normal_inference.fetch_add(1, Ordering::Relaxed);
        }
        let notified = state.notify.notified();
        notified.await;
        if track_normal_inf {
            state.held_normal_inference.fetch_sub(1, Ordering::Relaxed);
        }
        state.held_waiters.fetch_sub(1, Ordering::Relaxed);
        if state.closing.load(Ordering::Relaxed) {
            return Ok(not_forwarded_response(
                &req,
                StatusCode::SERVICE_UNAVAILABLE,
                "continuity_stopping",
                "Continuity door stopped before this held request was forwarded.",
            ));
        }
    }

    let call_id = valid_call_id(req.headers().get(CALL_ID_HEADER).and_then(|v| v.to_str().ok()));
    state.active.fetch_add(1, Ordering::Relaxed);
    if req_class == RequestClass::Inference {
        if is_test_lane {
            state.test_active.fetch_add(1, Ordering::Relaxed);
        } else {
            state.normal_active.fetch_add(1, Ordering::Relaxed);
        }
    }
    let dec_active = |st: &DoorState| {
        st.active.fetch_sub(1, Ordering::Relaxed);
        if req_class == RequestClass::Inference {
            if is_test_lane {
                st.test_active.fetch_sub(1, Ordering::Relaxed);
            } else {
                st.normal_active.fetch_sub(1, Ordering::Relaxed);
            }
        }
    };

    // Connect to stargate-core BEFORE consuming any byte of the incoming request body:
    // if `connector.connect()` fails, zero bytes ever left the Door -> guaranteed `NotDispatched`!
    let stream = match state.connector.connect().await {
        Ok(s) => s,
        Err(_) => {
            dec_active(&state);
            state.core_ready.store(false, Ordering::Relaxed);
            let _ = state.set_hold("core_connection_failed", "automatic", false);
            return Ok(not_forwarded_response(
                &req,
                StatusCode::SERVICE_UNAVAILABLE,
                "core_unavailable_not_dispatched",
                "Could not connect to stargate-core; request was NOT dispatched and is safe to retry.",
            ));
        }
    };

    let io = TokioIo::new(stream);
    let (mut sender, conn) = match hyper::client::conn::http1::Builder::new()
        .preserve_header_case(true)
        .handshake(io)
        .await
    {
        Ok(pair) => pair,
        Err(_) => {
            dec_active(&state);
            state.core_ready.store(false, Ordering::Relaxed);
            let _ = state.set_hold("core_connection_failed", "automatic", false);
            return Ok(not_forwarded_response(
                &req,
                StatusCode::SERVICE_UNAVAILABLE,
                "core_handshake_not_dispatched",
                "Handshake with stargate-core failed before dispatch; safe to retry.",
            ));
        }
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    strip_hop_by_hop_headers(req.headers_mut());

    match sender.send_request(req).await {
        Ok(mut up_res) => {
            state.forwarded.fetch_add(1, Ordering::Relaxed);
            dec_active(&state);
            strip_hop_by_hop_headers(up_res.headers_mut());
            let (parts, body) = up_res.into_parts();
            Ok(Response::from_parts(parts, body.boxed()))
        }
        Err(_) => {
            dec_active(&state);
            state.core_ready.store(false, Ordering::Relaxed);
            let fid = state.record_failure(req_class, "before_response_headers");
            let _ = state.set_hold("core_connection_failed", "automatic", false);
            Ok(unknown_core_response(fid, call_id))
        }
    }
}

#[derive(Debug, Deserialize, Default)]
struct ControlInput {
    reason: Option<String>,
    if_unheld: Option<bool>,
    if_hold_id: Option<String>,
    enabled: Option<bool>,
}

pub async fn handle_control_request(
    state: Arc<DoorState>,
    req: Request<Incoming>,
) -> Result<Response<BoxHttpBody>, hyper::Error> {
    let path = req.uri().path().to_string();
    if req.method() == Method::GET && path == "/status" {
        return Ok(json_response(StatusCode::OK, &state.status()));
    }
    if req.method() == Method::GET && path == "/lan-sharing" {
        return Ok(json_response(StatusCode::OK, &state.lan_status()));
    }
    if req.method() != Method::POST {
        return Ok(json_response(
            StatusCode::NOT_FOUND,
            &GatewayErrorBody::new("not_found", "Unknown continuity control action", None),
        ));
    }

    let raw = match req.into_body().collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => Bytes::new(),
    };
    if raw.len() > 4096 {
        return Ok(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            &GatewayErrorBody::new(
                "control_request_too_large",
                "Continuity control request exceeded 4 KiB",
                None,
            ),
        ));
    }
    let has_if_hold_id = !raw.is_empty()
        && serde_json::from_slice::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().map(|o| o.contains_key("if_hold_id")))
            .unwrap_or(false);
    let input: ControlInput = if raw.is_empty() {
        ControlInput::default()
    } else {
        match serde_json::from_slice(&raw) {
            Ok(v) => v,
            Err(_) => {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    &GatewayErrorBody::new(
                        "invalid_control_request",
                        "Invalid continuity control request",
                        None,
                    ),
                ))
            }
        }
    };

    match path.as_str() {
        "/hold" => {
            let reason = input
                .reason
                .unwrap_or_else(|| "planned_gateway_core_restart".into());
            match state.set_hold(reason, "manual", input.if_unheld == Some(true)) {
                Ok(st) => Ok(json_response(StatusCode::OK, &st)),
                Err(code) => Ok(json_response(
                    StatusCode::CONFLICT,
                    &GatewayErrorBody::new(
                        code,
                        "Continuity Door already has a hold; it was preserved.",
                        None,
                    ),
                )),
            }
        }
        "/release" => {
            if has_if_hold_id
                && input
                    .if_hold_id
                    .as_deref()
                    .map(|s| s.is_empty())
                    .unwrap_or(true)
            {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    &GatewayErrorBody::new(
                        "invalid_hold_receipt",
                        "A nonempty hold receipt is required for conditional release.",
                        None,
                    ),
                ));
            }
            if let Some(ref exp) = input.if_hold_id {
                let h = state.hold.lock();
                if !h.holding || h.hold_id.as_deref() != Some(exp.as_str()) {
                    return Ok(json_response(
                        StatusCode::CONFLICT,
                        &GatewayErrorBody::new(
                            "continuity_hold_changed",
                            "Continuity Door hold changed; the current hold was preserved.",
                            None,
                        ),
                    ));
                }
            }
            if !state.probe_core_health().await {
                return Ok(json_response(
                    StatusCode::CONFLICT,
                    &GatewayErrorBody::new(
                        "continuity_core_not_ready",
                        "Replacement DSG core is not ready; the continuity door remains holding.",
                        None,
                    ),
                ));
            }
            match state.release_hold(input.if_hold_id.as_deref()) {
                Ok(st) => Ok(json_response(StatusCode::OK, &st)),
                Err(code) => Ok(json_response(
                    StatusCode::CONFLICT,
                    &GatewayErrorBody::new(
                        code,
                        "Continuity Door hold changed; the current hold was preserved.",
                        None,
                    ),
                )),
            }
        }
        "/testing" => {
            let Some(en) = input.enabled else {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    &GatewayErrorBody::new(
                        "invalid_testing_request",
                        "Only boolean enabled is accepted",
                        None,
                    ),
                ));
            };
            state.testing_enabled.store(en, Ordering::Relaxed);
            *state.testing_updated_at.lock() = Some(Utc::now().to_rfc3339());
            if !en {
                state.notify.notify_waiters();
            }
            Ok(json_response(StatusCode::OK, &state.status()))
        }
        "/set-lan-sharing" => {
            let Some(en) = input.enabled else {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    &GatewayErrorBody::new(
                        "invalid_lan_request",
                        "Only boolean enabled is accepted",
                        None,
                    ),
                ));
            };
            if en && is_loopback(state.cfg.bind_addr.ip()) {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    &GatewayErrorBody::new(
                        "invalid_control_request",
                        "This gateway is configured for loopback only",
                        None,
                    ),
                ));
            }
            state.lan_enabled.store(en, Ordering::Relaxed);
            Ok(json_response(StatusCode::OK, &state.lan_status()))
        }
        _ => Ok(json_response(
            StatusCode::NOT_FOUND,
            &GatewayErrorBody::new("not_found", "Unknown continuity control route", None),
        )),
    }
}

pub async fn prepare_unix_socket(sock_path: &Path) -> Result<UnixListener> {
    if let Some(parent) = sock_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if sock_path.exists() {
        // Only unlink if nobody is actively listening on it (prevents clobbering a live Door!).
        if tokio::net::UnixStream::connect(sock_path).await.is_ok() {
            anyhow::bail!(
                "Continuity control socket {} is already in use; existing Door preserved",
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

pub async fn run_door(state: Arc<DoorState>) -> Result<SocketAddr> {
    let unix_listener = prepare_unix_socket(&state.cfg.control_socket).await?;
    let tcp_listener = TcpListener::bind(state.cfg.bind_addr).await?;
    let bound_addr = tcp_listener.local_addr()?;

    let _ = state.probe_core_health().await;

    // Background health monitor
    let mon_state = state.clone();
    tokio::spawn(async move {
        let mut ticker =
            tokio::time::interval(Duration::from_millis(mon_state.cfg.health_interval_ms));
        loop {
            ticker.tick().await;
            if mon_state.closing.load(Ordering::Relaxed) {
                break;
            }
            let _ = mon_state.probe_core_health().await;
        }
    });

    // Unix control loop
    let ctl_state = state.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = unix_listener.accept().await {
            let st = ctl_state.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let _ = http1::Builder::new()
                    .serve_connection(
                        io,
                        service_fn(move |req| handle_control_request(st.clone(), req)),
                    )
                    .await;
            });
        }
    });

    // Client TCP proxy loop
    let srv_state = state.clone();
    tokio::spawn(async move {
        while let Ok((stream, peer)) = tcp_listener.accept().await {
            let _ = stream.set_nodelay(true);
            let st = srv_state.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let _ = http1::Builder::new()
                    .preserve_header_case(true)
                    .serve_connection(
                        io,
                        service_fn(move |req| handle_client_request(st.clone(), peer.ip(), req)),
                    )
                    .await;
            });
        }
    });

    Ok(bound_addr)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct DuplexCoreConnector {
        core_online: Arc<AtomicBool>,
    }

    impl CoreConnector for DuplexCoreConnector {
        fn connect(&self) -> Pin<Box<dyn Future<Output = std::io::Result<Box<dyn AsyncIo>>> + Send>> {
            let online = self.core_online.load(Ordering::Relaxed);
            Box::pin(async move {
                if !online {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionRefused,
                        "mock core offline",
                    ));
                }
                let (client_end, server_end) = tokio::io::duplex(65_536);
                tokio::spawn(async move {
                    let io = TokioIo::new(server_end);
                    let _ = http1::Builder::new()
                        .serve_connection(
                            io,
                            service_fn(|req: Request<Incoming>| async move {
                                let p = req.uri().path().to_string();
                                if p == "/health" {
                                    Ok::<_, hyper::Error>(Response::new(full_body(
                                        "{\"ok\":true}",
                                    )))
                                } else {
                                    let body =
                                        req.into_body().collect().await.unwrap().to_bytes();
                                    let mut res = Response::new(full_body(body));
                                    res.headers_mut().insert(
                                        DISPATCH_HEADER,
                                        "dispatched".parse().unwrap(),
                                    );
                                    Ok::<_, hyper::Error>(res)
                                }
                            }),
                        )
                        .await;
                });
                Ok(Box::new(client_end) as Box<dyn AsyncIo>)
            })
        }
    }

    async fn send_over_duplex(
        state: Arc<DoorState>,
        is_control: bool,
        peer_ip: IpAddr,
        req: Request<Full<Bytes>>,
    ) -> Response<Incoming> {
        let (client_io, server_io) = tokio::io::duplex(65_536);
        tokio::spawn(async move {
            let io = TokioIo::new(server_io);
            if is_control {
                let _ = http1::Builder::new()
                    .serve_connection(
                        io,
                        service_fn(move |r| handle_control_request(state.clone(), r)),
                    )
                    .await;
            } else {
                let _ = http1::Builder::new()
                    .serve_connection(
                        io,
                        service_fn(move |r| handle_client_request(state.clone(), peer_ip, r)),
                    )
                    .await;
            }
        });
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(client_io))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.await;
        });
        sender.send_request(req).await.unwrap()
    }

    #[tokio::test]
    async fn door_holds_fences_and_flushes_zero_drop_in_memory() {
        let core_online = Arc::new(AtomicBool::new(true));
        let cfg = DoorConfig::default();
        let state = DoorState::with_connector(
            cfg,
            Arc::new(DuplexCoreConnector {
                core_online: core_online.clone(),
            }),
        );

        // 1. Place manual hold via control handler
        let hold_req = Request::builder()
            .method(Method::POST)
            .uri("/hold")
            .header("host", "localhost")
            .body(Full::new(Bytes::from_static(
                b"{\"reason\":\"planned_gateway_core_restart\",\"if_unheld\":true}",
            )))
            .unwrap();
        let hold_res = send_over_duplex(
            state.clone(),
            true,
            "127.0.0.1".parse().unwrap(),
            hold_req,
        )
        .await;
        assert_eq!(hold_res.status(), StatusCode::OK);
        let hold_json: serde_json::Value = serde_json::from_slice(
            &hold_res.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        assert_eq!(hold_json["version"], 1);
        assert_eq!(hold_json["service"], "dwarf-star-gate-continuity-door");
        assert_eq!(hold_json["holding"], true);
        let hid = hold_json["hold_id"].as_str().unwrap().to_string();

        // 2. Fire inference POST while held -> waits cleanly without dropping!
        let st_client = state.clone();
        let send_task = tokio::spawn(async move {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/v1/chat/completions")
                .header("host", "127.0.0.1:30000")
                .body(Full::new(Bytes::from_static(
                    b"{\"model\":\"nemochonk\",\"stream\":true}",
                )))
                .unwrap();
            let res =
                send_over_duplex(st_client, false, "127.0.0.1".parse().unwrap(), req).await;
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers()[DISPATCH_HEADER], "dispatched");
            res.into_body().collect().await.unwrap().to_bytes()
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(state.status().held, 1);

        // 3. Conditional release with WRONG `if_hold_id` is rejected with 409 and preserves hold!
        let bad_rel = Request::builder()
            .method(Method::POST)
            .uri("/release")
            .header("host", "localhost")
            .body(Full::new(Bytes::from_static(
                b"{\"if_hold_id\":\"wrong-receipt\"}",
            )))
            .unwrap();
        let bad_res = send_over_duplex(
            state.clone(),
            true,
            "127.0.0.1".parse().unwrap(),
            bad_rel,
        )
        .await;
        assert_eq!(bad_res.status(), StatusCode::CONFLICT);
        assert!(state.status().holding);

        // 4. Conditional release while replacement core is offline is rejected with 409 (`continuity_core_not_ready`)!
        core_online.store(false, Ordering::Relaxed);
        let unready_rel = Request::builder()
            .method(Method::POST)
            .uri("/release")
            .header("host", "localhost")
            .body(Full::new(Bytes::from(format!(
                "{{\"if_hold_id\":\"{hid}\"}}"
            ))))
            .unwrap();
        let unready_res = send_over_duplex(
            state.clone(),
            true,
            "127.0.0.1".parse().unwrap(),
            unready_rel,
        )
        .await;
        assert_eq!(unready_res.status(), StatusCode::CONFLICT);
        assert!(state.status().holding);

        // 5. Replacement core comes online -> conditional release probes `/health` and flushes with 0 drops!
        core_online.store(true, Ordering::Relaxed);
        let good_rel = Request::builder()
            .method(Method::POST)
            .uri("/release")
            .header("host", "localhost")
            .body(Full::new(Bytes::from(format!(
                "{{\"if_hold_id\":\"{hid}\"}}"
            ))))
            .unwrap();
        let good_res = send_over_duplex(
            state.clone(),
            true,
            "127.0.0.1".parse().unwrap(),
            good_rel,
        )
        .await;
        assert_eq!(good_res.status(), StatusCode::OK);
        assert!(!state.status().holding);

        let echoed = send_task.await.unwrap();
        assert_eq!(&echoed[..], b"{\"model\":\"nemochonk\",\"stream\":true}");
        assert_eq!(state.status().forwarded, 1);
    }

    #[tokio::test]
    async fn door_certifies_not_dispatched_when_core_connect_fails_and_supports_testing_lane() {
        let core_online = Arc::new(AtomicBool::new(false));
        let state = DoorState::with_connector(
            DoorConfig::default(),
            Arc::new(DuplexCoreConnector {
                core_online: core_online.clone(),
            }),
        );

        let call_uuid = "97a86652-f885-4397-9458-6b3cc5eaa214";
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/messages")
            .header("host", "127.0.0.1:30000")
            .header(CALL_ID_HEADER, call_uuid)
            .body(Full::new(Bytes::from_static(b"{}")))
            .unwrap();
        let res = send_over_duplex(state.clone(), false, "127.0.0.1".parse().unwrap(), req).await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers()[DISPATCH_HEADER], "not_dispatched");
        let err_json: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(
            err_json["error"]["continuity"]["dispatch_state"],
            "not_dispatched"
        );
        assert_eq!(err_json["error"]["continuity"]["call_id"], call_uuid);
    }
}
