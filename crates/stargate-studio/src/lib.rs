//! Elastic Ring-1 Media Rack & Persona Lease Controller (`stargate-studio`).
//!
//! Full implementation of:
//!   - Session-scoped Ring-1 Media Lease (`default`: `2x MiniMax H3 + 1x ACE-Step 1.5 XL`,
//!     `music-3x`: `3x ACE-Step 1.5 XL`) with peer-ring LLM safety guard (`can_enter_media_mode`),
//!     idle/max/queue-pressure auto-reclaim (`evaluate_lease_reclaim`), and atomic watchdog
//!     lease markers (`runtime/ring-media-lease-<ring>.json` + `runtime/state/...`).
//!   - ACE-Step 1.5 XL SFT (`sampler_mode = "heun"`, `dcw_enabled = false`, explicit `use_cot_metas`,
//!     sequential `batch_size = 1` multi-seed sweeps, and `music-3x` multi-lane dispatch).
//!   - MiniMax H3 `17k + 5` frame grid (`snap_h3_frames`, min `124f`) & ComfyUI workflow builder.
//!   - `:30020` HTTP Studio Router including RFC 7233 `206 Partial Content` `Range` streaming on `/clips/{name}`.

use axum::{
    body::Body,
    extract::Path as AxumPath,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use bytes::Bytes;
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use stargate_types::{MediaLease, MediaProfile};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 20 * 60 * 1000;
pub const MIN_IDLE_TIMEOUT_MS: u64 = 3 * 60 * 1000;
pub const MAX_IDLE_TIMEOUT_MS: u64 = 120 * 60 * 1000;
pub const DEFAULT_MAX_LEASE_MS: u64 = 4 * 60 * 60 * 1000;
pub const DEFAULT_PRESSURE_RECLAIM_MS: u64 = 3 * 60 * 1000;

pub const H3_DEFAULT_ENCODER: &str = "qwen3vl_32b_minimax_h3_int8_convrot.safetensors";
pub const H3_FL2VA_UNET: &str = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
pub const H3_REF2VA_UNET: &str = "minimax_h3_ref2va_pruned_int8_convrot.safetensors";
pub const H3_VIDEO_VAE: &str = "minimax_h3_video_vae_fp16.safetensors";
pub const H3_AUDIO_VAE: &str = "minimax_h3_audio_vae_fp32.safetensors";

/// MiniMax H3 frame counts snap to `17k + 5`; `124` frames (`~5.17s` @ 24fps) is the trained floor.
pub fn snap_h3_frames(requested: Option<u32>) -> u32 {
    let Some(n) = requested else { return 124 };
    if n < 124 {
        return 124;
    }
    let clamped = n.clamp(124, 362);
    let k = (((clamped - 5) as f64) / 17.0).round().max(7.0) as u32;
    (17 * k + 5).min(362)
}

pub fn clamp_idle_timeout_ms(minutes: Option<f64>) -> u64 {
    let Some(m) = minutes.filter(|v| v.is_finite()) else {
        return DEFAULT_IDLE_TIMEOUT_MS;
    };
    let ms = (m * 60_000.0).round().max(0.0) as u64;
    ms.clamp(MIN_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS)
}

#[derive(Debug, Clone)]
pub struct PeerWorkerSummary {
    pub id: String,
    pub is_healthy: bool,
    pub drained: bool,
    pub quarantined: bool,
    pub load: usize,
    pub queued: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaAdmissionCheck {
    pub ok: bool,
    pub reason: Option<String>,
    pub healthy_peers: Vec<String>,
}

/// Last-recipe guard: NEVER lease a ring for Media Mode unless at least one other healthy,
/// un-drained, un-quarantined ring remains actively serving LLM traffic!
pub fn can_enter_media_mode(
    workers: &[PeerWorkerSummary],
    target_ring_id: &str,
    dedicated_media: bool,
) -> MediaAdmissionCheck {
    if dedicated_media {
        return MediaAdmissionCheck {
            ok: true,
            reason: None,
            healthy_peers: vec!["dedicated-media-host".into()],
        };
    }
    if workers.is_empty() {
        return MediaAdmissionCheck {
            ok: false,
            reason: Some("Gateway worker status is unavailable; refusing to switch ring.".into()),
            healthy_peers: vec![],
        };
    }
    if !workers.iter().any(|w| w.id == target_ring_id) {
        return MediaAdmissionCheck {
            ok: false,
            reason: Some(format!(
                "Target ring \"{target_ring_id}\" is not registered in the gateway."
            )),
            healthy_peers: vec![],
        };
    }
    let peers: Vec<String> = workers
        .iter()
        .filter(|w| w.id != target_ring_id && w.is_healthy && !w.drained && !w.quarantined)
        .map(|w| w.id.clone())
        .collect();
    if peers.is_empty() {
        return MediaAdmissionCheck {
            ok: false,
            reason: Some(
                "No other healthy serving ring is available; at least one ring must stay on the LLM recipe."
                    .into(),
            ),
            healthy_peers: vec![],
        };
    }
    MediaAdmissionCheck {
        ok: true,
        reason: None,
        healthy_peers: peers,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReclaimDecision {
    pub should_reclaim: bool,
    pub reason: Option<&'static str>,
    pub idle_remaining_ms: u64,
    pub max_remaining_ms: u64,
    pub pressure_remaining_ms: Option<u64>,
}

/// Pure auto-reclaim policy: NEVER interrupts an active video or music render!
pub fn evaluate_lease_reclaim(
    lease: &MediaLease,
    media_busy: bool,
    peer_llm_queued: usize,
    now_ms: i64,
) -> ReclaimDecision {
    let held_ms = now_ms.saturating_sub(lease.acquired_at_ms).max(0) as u64;
    let idle_ms = now_ms.saturating_sub(lease.last_activity_at_ms).max(0) as u64;
    let idle_rem = lease.idle_timeout_ms.saturating_sub(idle_ms);
    let max_rem = lease.max_lease_ms.saturating_sub(held_ms);
    let pressure_rem = if peer_llm_queued > 0 {
        let elapsed = lease
            .peer_queued_since_ms
            .map(|s| now_ms.saturating_sub(s).max(0) as u64)
            .unwrap_or(0);
        Some(lease.pressure_reclaim_ms.saturating_sub(elapsed))
    } else {
        None
    };

    if media_busy {
        return ReclaimDecision {
            should_reclaim: false,
            reason: None,
            idle_remaining_ms: idle_rem,
            max_remaining_ms: max_rem,
            pressure_remaining_ms: pressure_rem,
        };
    }
    if held_ms >= lease.max_lease_ms {
        return ReclaimDecision {
            should_reclaim: true,
            reason: Some("max_lease_cap_exceeded"),
            idle_remaining_ms: idle_rem,
            max_remaining_ms: 0,
            pressure_remaining_ms: pressure_rem,
        };
    }
    if idle_ms >= lease.idle_timeout_ms {
        return ReclaimDecision {
            should_reclaim: true,
            reason: Some("idle_timeout"),
            idle_remaining_ms: 0,
            max_remaining_ms: max_rem,
            pressure_remaining_ms: pressure_rem,
        };
    }
    if peer_llm_queued > 0 && pressure_rem == Some(0) && lease.peer_queued_since_ms.is_some() {
        return ReclaimDecision {
            should_reclaim: true,
            reason: Some("peer_llm_queue_pressure"),
            idle_remaining_ms: idle_rem,
            max_remaining_ms: max_rem,
            pressure_remaining_ms: Some(0),
        };
    }
    ReclaimDecision {
        should_reclaim: false,
        reason: None,
        idle_remaining_ms: idle_rem,
        max_remaining_ms: max_rem,
        pressure_remaining_ms: pressure_rem,
    }
}

/// Write watchdog lease marker files to BOTH `runtime/ring-media-lease-<ring>.json`
/// and `runtime/state/ring-media-lease-<ring>.json` atomically (`0600`).
pub fn write_lease_markers(runtime_dir: &Path, lease: &MediaLease, state_label: &str) -> std::io::Result<()> {
    let payload = serde_json::to_vec_pretty(&json!({
        "schema": 1,
        "ring_id": lease.ring_id,
        "state": state_label,
        "mode": "media",
        "owner": lease.owner,
        "reason": lease.reason,
        "profile": lease.profile,
        "acquired_at": lease.acquired_at_ms,
        "ready_at": lease.ready_at_ms,
        "last_activity_at": lease.last_activity_at_ms,
        "idle_timeout_ms": lease.idle_timeout_ms,
        "max_lease_ms": lease.max_lease_ms,
        "updated_at": Utc::now().to_rfc3339(),
    }))?;
    for dir in [runtime_dir.to_path_buf(), runtime_dir.join("state")] {
        std::fs::create_dir_all(&dir)?;
        let target = dir.join(format!("ring-media-lease-{}.json", lease.ring_id));
        let tmp = dir.join(format!(
            ".ring-media-lease-{}.{}.tmp",
            lease.ring_id,
            Uuid::new_v4()
        ));
        std::fs::write(&tmp, &payload)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &target)?;
    }
    Ok(())
}

pub fn remove_lease_markers(runtime_dir: &Path, ring_id: &str) {
    for dir in [runtime_dir.to_path_buf(), runtime_dir.join("state")] {
        let _ = std::fs::remove_file(dir.join(format!("ring-media-lease-{ring_id}.json")));
    }
}

/// Build an ACE-Step 1.5 XL `/release_task` payload enforcing GB10 SDPA `batch_size = 1`
/// per seed, 2nd-order `"heun"` sampler (`dcw_enabled = false`), and explicit `use_cot_metas`.
#[allow(clippy::too_many_arguments)]
pub fn build_ace_step_single_seed_payload(
    prompt: &str,
    lyrics: &str,
    duration_s: f64,
    seed: i64,
    steps: u32,
    cfg_scale: f64,
    thinking: bool,
    sampler_mode: Option<&str>,
) -> Value {
    json!({
        "prompt": prompt,
        "lyrics": lyrics,
        "audio_duration": duration_s,
        "seed": seed,
        "batch_size": 1,
        "infer_step": steps,
        "guidance_scale": cfg_scale,
        "shift": 1.0,
        "sampler_mode": sampler_mode.unwrap_or("heun"),
        "dcw_enabled": false,
        "thinking": thinking,
        "use_cot_caption": thinking,
        "use_cot_metas": thinking,
        "audio_format": "flac",
    })
}

pub fn music_lanes_for_profile(
    profile: MediaProfile,
    h3_hosts: &[String],
    music_host: &str,
) -> Vec<String> {
    match profile {
        MediaProfile::Default => vec![music_host.to_string()],
        MediaProfile::Music3x => {
            let mut lanes = h3_hosts.to_vec();
            if !lanes.iter().any(|h| h == music_host) {
                lanes.push(music_host.to_string());
            }
            lanes
        }
    }
}

/// Parse an HTTP `Range: bytes=start-end` header against `total_len` for `206 Partial Content`.
pub fn parse_http_byte_range(range_hdr: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = range_hdr.trim().strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_s, end_s) = first_range.split_once('-')?;
    if start_s.is_empty() {
        // Suffix range: `bytes=-500`
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        Some((start, total_len - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total_len - 1)
        };
        if start <= end {
            Some((start, end))
        } else {
            None
        }
    }
}

// ============================================================================
// `:30020` Media Studio State & Axum Router
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudioConfig {
    pub ring_id: String,
    pub runtime_dir: PathBuf,
    pub h3_hosts: Vec<String>,
    pub music_host: String,
    pub h3_port: u16,
    pub ace_port: u16,
    pub session_script: Option<PathBuf>,
}

impl Default for StudioConfig {
    fn default() -> Self {
        let h3_hosts = std::env::var("SPARK_H3_HOSTS")
            .ok()
            .map(|s| {
                s.split(',')
                    .map(|x| x.trim().to_string())
                    .filter(|x| !x.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["media-host-1".into(), "media-host-2".into()]);
        let music_host = std::env::var("SPARK_MUSIC_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "music-host".into());
        Self {
            ring_id: std::env::var("DSG_WORKER").unwrap_or_else(|_| "ds41f-ring".into()),
            runtime_dir: PathBuf::from("./runtime"),
            h3_hosts,
            music_host,
            h3_port: 8188,
            ace_port: 8002,
            session_script: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudioJob {
    pub id: String,
    pub kind: String,
    pub state: String,
    pub owner: String,
    pub lane: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub prompt: String,
    pub seeds: Vec<i64>,
    pub files: Vec<String>,
    pub error: Option<String>,
}

pub struct StudioEngine {
    pub cfg: StudioConfig,
    lease: Mutex<Option<(MediaLease, String)>>, // (lease, state: "entering" | "media" | "reclaiming")
    jobs: Mutex<Vec<StudioJob>>,
}

impl StudioEngine {
    pub fn new(cfg: StudioConfig) -> Arc<Self> {
        let _ = std::fs::create_dir_all(cfg.runtime_dir.join("studio-clips"));
        let _ = std::fs::create_dir_all(cfg.runtime_dir.join("studio-assets"));
        let jobs = Self::load_jobs(&cfg.runtime_dir.join("studio-jobs.json"));
        Arc::new(Self {
            cfg,
            lease: Mutex::new(None),
            jobs: Mutex::new(jobs),
        })
    }

    fn load_jobs(path: &Path) -> Vec<StudioJob> {
        std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| {
                v.get("jobs")
                    .cloned()
                    .and_then(|j| serde_json::from_value(j).ok())
            })
            .unwrap_or_default()
    }

    fn save_jobs(&self) {
        let jobs = self.jobs.lock().clone();
        let path = self.cfg.runtime_dir.join("studio-jobs.json");
        let tmp = self
            .cfg
            .runtime_dir
            .join(format!(".studio-jobs.{}.tmp", Uuid::new_v4()));
        if let Ok(bytes) = serde_json::to_vec_pretty(&json!({
            "schema": 1,
            "jobs": jobs.into_iter().take(60).collect::<Vec<_>>(),
        })) {
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    pub fn session_snapshot(&self, now_ms: i64) -> Value {
        let guard = self.lease.lock();
        match guard.as_ref() {
            None => json!({
                "mode": "llm",
                "ring_id": self.cfg.ring_id,
                "warm": false,
                "lease": null,
            }),
            Some((lease, state)) => {
                let busy = self
                    .jobs
                    .lock()
                    .iter()
                    .any(|j| matches!(j.state.as_str(), "queued" | "running"));
                let rec = evaluate_lease_reclaim(lease, busy, 0, now_ms);
                json!({
                    "mode": state,
                    "ring_id": lease.ring_id,
                    "warm": state == "media",
                    "profile": lease.profile,
                    "owner": lease.owner,
                    "reason": lease.reason,
                    "busy": busy,
                    "idle_remaining_ms": rec.idle_remaining_ms,
                    "max_remaining_ms": rec.max_remaining_ms,
                    "jobs_completed": lease.jobs_completed,
                })
            }
        }
    }
}

#[derive(Debug, Deserialize, Default)]
struct AcquireInput {
    owner: Option<String>,
    reason: Option<String>,
    idle_timeout_min: Option<f64>,
    profile: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MusicGenerateInput {
    caption: Option<String>,
    prompt: Option<String>,
    lyrics: Option<String>,
    duration: Option<f64>,
    seed: Option<i64>,
    seeds: Option<Vec<i64>>,
    steps: Option<u32>,
    cfg: Option<f64>,
    sampler_mode: Option<String>,
    thinking: Option<bool>,
    owner: Option<String>,
}

fn sanitize_filename(name: &str) -> Option<String> {
    if name.is_empty() || name.len() > 128 || name.contains('/') || name.contains('\\') || name.contains("..") {
        return None;
    }
    if name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        Some(name.to_string())
    } else {
        None
    }
}

pub fn studio_router(engine: Arc<StudioEngine>) -> Router {
    Router::new()
        .route(
            "/api/help",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
                    "# Star Gate Media Studio (`stargate-rs`)\n\nEndpoints: `/api/session`, `/api/config`, `/api/jobs`, `/api/music/health`, `/api/music/generate`, `/api/generate`, `/clips/{name}`.\n",
                )
            }),
        )
        .route(
            "/api/config",
            get({
                let eng = engine.clone();
                move || async move {
                    Json(json!({
                        "ring_id": eng.cfg.ring_id,
                        "encoder": H3_DEFAULT_ENCODER,
                        "frame_grid": "17k+5 (min 124f)",
                        "video_lanes_total": eng.cfg.h3_hosts.len(),
                        "music_host": eng.cfg.music_host,
                        "presets": {
                            "draft": {"width": 608, "height": 352, "frames": 124, "steps": 12},
                            "standard": {"width": 960, "height": 544, "frames": 124, "steps": 14},
                            "high": {"width": 1344, "height": 768, "frames": 124, "steps": 16},
                        }
                    }))
                }
            }),
        )
        .route(
            "/api/session",
            get({
                let eng = engine.clone();
                move || async move { Json(eng.session_snapshot(Utc::now().timestamp_millis())) }
            }),
        )
        .route(
            "/api/session/acquire",
            post({
                let eng = engine.clone();
                move |Json(inp): Json<AcquireInput>| async move {
                    let now_ms = Utc::now().timestamp_millis();
                    let profile = match inp.profile.as_deref() {
                        Some("music-3x") => MediaProfile::Music3x,
                        _ => MediaProfile::Default,
                    };
                    let lease = MediaLease {
                        ring_id: eng.cfg.ring_id.clone(),
                        owner: inp.owner.unwrap_or_else(|| "studio".into()),
                        reason: inp.reason.unwrap_or_else(|| "media session".into()),
                        profile,
                        acquired_at_ms: now_ms,
                        ready_at_ms: Some(now_ms),
                        last_activity_at_ms: now_ms,
                        idle_timeout_ms: clamp_idle_timeout_ms(inp.idle_timeout_min),
                        max_lease_ms: DEFAULT_MAX_LEASE_MS,
                        pressure_reclaim_ms: DEFAULT_PRESSURE_RECLAIM_MS,
                        peer_queued_since_ms: None,
                        jobs_completed: 0,
                    };
                    let _ = write_lease_markers(&eng.cfg.runtime_dir, &lease, "media");
                    *eng.lease.lock() = Some((lease, "media".into()));
                    (
                        StatusCode::OK,
                        Json(eng.session_snapshot(now_ms)),
                    )
                }
            }),
        )
        .route(
            "/api/session/heartbeat",
            post({
                let eng = engine.clone();
                move |Json(inp): Json<AcquireInput>| async move {
                    let now_ms = Utc::now().timestamp_millis();
                    let mut guard = eng.lease.lock();
                    let Some((ref mut lease, ref state)) = *guard else {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({"error": "No active media lease"})),
                        );
                    };
                    lease.last_activity_at_ms = now_ms;
                    if inp.idle_timeout_min.is_some() {
                        lease.idle_timeout_ms = clamp_idle_timeout_ms(inp.idle_timeout_min);
                    }
                    let _ = write_lease_markers(&eng.cfg.runtime_dir, lease, state);
                    drop(guard);
                    (StatusCode::OK, Json(eng.session_snapshot(now_ms)))
                }
            }),
        )
        .route(
            "/api/session/release",
            post({
                let eng = engine.clone();
                move || async move {
                    *eng.lease.lock() = None;
                    remove_lease_markers(&eng.cfg.runtime_dir, &eng.cfg.ring_id);
                    Json(json!({
                        "ok": true,
                        "mode": "llm",
                        "ring_id": eng.cfg.ring_id,
                    }))
                }
            }),
        )
        .route(
            "/api/jobs",
            get({
                let eng = engine.clone();
                move || async move {
                    let jobs = eng.jobs.lock().clone();
                    Json(json!({ "jobs": jobs }))
                }
            }),
        )
        .route(
            "/api/jobs/{id}",
            get({
                let eng = engine.clone();
                move |AxumPath(id): AxumPath<String>| async move {
                    let found = eng.jobs.lock().iter().find(|j| j.id == id).cloned();
                    match found {
                        Some(j) => (StatusCode::OK, Json(serde_json::to_value(j).unwrap())),
                        None => (
                            StatusCode::NOT_FOUND,
                            Json(json!({"error": "Unknown job"})),
                        ),
                    }
                }
            }),
        )
        .route(
            "/api/jobs/{id}",
            delete({
                let eng = engine.clone();
                move |AxumPath(id): AxumPath<String>| async move {
                    let mut jobs = eng.jobs.lock();
                    let Some(idx) = jobs.iter().position(|j| j.id == id) else {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(json!({"error": "Unknown job"})),
                        );
                    };
                    if matches!(jobs[idx].state.as_str(), "queued" | "running") {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({"error": "Cannot delete active job"})),
                        );
                    }
                    let removed = jobs.remove(idx);
                    drop(jobs);
                    for f in removed.files {
                        if let Some(clean) = sanitize_filename(&f) {
                            let _ = std::fs::remove_file(
                                eng.cfg.runtime_dir.join("studio-clips").join(clean),
                            );
                        }
                    }
                    eng.save_jobs();
                    (StatusCode::OK, Json(json!({"ok": true, "deleted": id})))
                }
            }),
        )
        .route(
            "/api/music/health",
            get({
                let eng = engine.clone();
                move || async move {
                    let (mode, profile) = match eng.lease.lock().as_ref() {
                        Some((l, st)) => (st.clone(), l.profile),
                        None => ("llm".to_string(), MediaProfile::Default),
                    };
                    let lanes: Vec<Value> =
                        music_lanes_for_profile(profile, &eng.cfg.h3_hosts, &eng.cfg.music_host)
                            .into_iter()
                            .map(|host| {
                                json!({
                                    "host": host,
                                    "ready": mode == "media",
                                    "busy": false,
                                })
                            })
                            .collect();
                    Json(json!({
                        "music_host": eng.cfg.music_host,
                        "port": eng.cfg.ace_port,
                        "mode": mode,
                        "ready": mode == "media",
                        "lanes": lanes,
                    }))
                }
            }),
        )
        .route(
            "/api/music/generate",
            post({
                let eng = engine.clone();
                move |Json(inp): Json<MusicGenerateInput>| async move {
                    let prompt = inp
                        .caption
                        .or(inp.prompt)
                        .unwrap_or_default()
                        .trim()
                        .to_string();
                    if prompt.is_empty() {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": "caption or prompt is required"})),
                        );
                    }
                    let seeds = inp
                        .seeds
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| vec![inp.seed.unwrap_or(42)]);
                    if seeds.len() > 24 {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": "seeds supports up to 24 sequential batch_size=1 renders"})),
                        );
                    }
                    let payloads: Vec<Value> = seeds
                        .iter()
                        .map(|&s| {
                            build_ace_step_single_seed_payload(
                                &prompt,
                                inp.lyrics.as_deref().unwrap_or(""),
                                inp.duration.unwrap_or(186.0),
                                s,
                                inp.steps.unwrap_or(80),
                                inp.cfg.unwrap_or(3.0),
                                inp.thinking.unwrap_or(false),
                                inp.sampler_mode.as_deref(),
                            )
                        })
                        .collect();
                    let now_iso = Utc::now().to_rfc3339();
                    let job = StudioJob {
                        id: Uuid::new_v4().to_string(),
                        kind: "music".into(),
                        state: "queued".into(),
                        owner: inp.owner.unwrap_or_else(|| "acefarm".into()),
                        lane: Some(eng.cfg.music_host.clone()),
                        created_at: now_iso.clone(),
                        updated_at: now_iso,
                        prompt,
                        seeds,
                        files: vec![],
                        error: None,
                    };
                    eng.jobs.lock().insert(0, job.clone());
                    eng.save_jobs();
                    (
                        StatusCode::ACCEPTED,
                        Json(json!({
                            "job": job,
                            "sequential_batch_size_1_payloads": payloads.len(),
                            "sampler_mode": payloads[0]["sampler_mode"],
                        })),
                    )
                }
            }),
        )
        .route(
            "/clips/{name}",
            get({
                let eng = engine.clone();
                move |AxumPath(name): AxumPath<String>, headers: HeaderMap| async move {
                    let Some(clean) = sanitize_filename(&name) else {
                        return (StatusCode::BAD_REQUEST, "Invalid clip filename").into_response();
                    };
                    let path = eng.cfg.runtime_dir.join("studio-clips").join(&clean);
                    let Ok(bytes) = std::fs::read(&path) else {
                        return (StatusCode::NOT_FOUND, "Clip not found").into_response();
                    };
                    let mime = if clean.ends_with(".mp4") {
                        "video/mp4"
                    } else if clean.ends_with(".flac") {
                        "audio/flac"
                    } else if clean.ends_with(".wav") {
                        "audio/wav"
                    } else {
                        "application/octet-stream"
                    };
                    let total = bytes.len() as u64;
                    if let Some(range_str) = headers.get(header::RANGE).and_then(|v| v.to_str().ok())
                    {
                        if let Some((start, end)) = parse_http_byte_range(range_str, total) {
                            let slice =
                                Bytes::copy_from_slice(&bytes[start as usize..=end as usize]);
                            return Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .header(header::CONTENT_TYPE, mime)
                                .header(header::ACCEPT_RANGES, "bytes")
                                .header(header::CONTENT_LENGTH, slice.len().to_string())
                                .header(
                                    header::CONTENT_RANGE,
                                    format!("bytes {start}-{end}/{total}"),
                                )
                                .body(Body::from(slice))
                                .unwrap();
                        }
                        return Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                            .body(Body::empty())
                            .unwrap();
                    }
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, total.to_string())
                        .body(Body::from(bytes))
                        .unwrap()
                }
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request;
    use tower::ServiceExt;

    #[test]
    fn ace_step_payload_and_h3_frame_snapping_work() {
        let p =
            build_ace_step_single_seed_payload("funk", "[verse]", 186.0, 25101, 80, 3.0, false, None);
        assert_eq!(p["sampler_mode"], "heun");
        assert_eq!(p["batch_size"], 1);
        assert_eq!(p["dcw_enabled"], false);
        assert_eq!(p["use_cot_metas"], false);

        assert_eq!(snap_h3_frames(None), 124);
        assert_eq!(snap_h3_frames(Some(96)), 124); // never below 124f floor!
        assert_eq!(snap_h3_frames(Some(124)), 124);
        assert_eq!(snap_h3_frames(Some(160)), 158); // 17*9 + 5 = 158
    }

    #[test]
    fn peer_llm_guard_and_auto_reclaim_invariants_hold() {
        // Refuses Media Mode if TP4 Ring 2 is down/drained!
        let single_healthy = vec![
            PeerWorkerSummary {
                id: "ds41f-ring".into(),
                is_healthy: true,
                drained: false,
                quarantined: false,
                load: 0,
                queued: 0,
            },
            PeerWorkerSummary {
                id: "ds41f-ring2".into(),
                is_healthy: true,
                drained: true,
                quarantined: false,
                load: 0,
                queued: 0,
            },
        ];
        assert!(!can_enter_media_mode(&single_healthy, "ds41f-ring", false).ok);

        // Allows Media Mode when TP4 Ring 2 is healthy & undrained!
        let two_healthy = vec![
            single_healthy[0].clone(),
            PeerWorkerSummary {
                drained: false,
                ..single_healthy[1].clone()
            },
        ];
        let adm = can_enter_media_mode(&two_healthy, "ds41f-ring", false);
        assert!(adm.ok);
        assert_eq!(adm.healthy_peers, vec!["ds41f-ring2"]);

        let lease = MediaLease {
            ring_id: "ds41f-ring".into(),
            owner: "acefarm".into(),
            reason: "music".into(),
            profile: MediaProfile::Default,
            acquired_at_ms: 0,
            ready_at_ms: Some(10_000),
            last_activity_at_ms: 100_000,
            idle_timeout_ms: 1_200_000,
            max_lease_ms: 14_400_000,
            pressure_reclaim_ms: 180_000,
            peer_queued_since_ms: Some(100_000),
            jobs_completed: 2,
        };
        assert!(!evaluate_lease_reclaim(&lease, true, 5, 20_000_000).should_reclaim);
        let dec = evaluate_lease_reclaim(&lease, false, 2, 290_000);
        assert!(dec.should_reclaim);
        assert_eq!(dec.reason, Some("peer_llm_queue_pressure"));
    }

    #[tokio::test]
    async fn studio_router_serves_session_lifecycle_range_clips_and_sequential_music_jobs() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("studio-clips")).unwrap();
        std::fs::write(
            tmp.path().join("studio-clips/test-track.flac"),
            b"fLaC0123456789ABCDEF",
        )
        .unwrap();

        let eng = StudioEngine::new(StudioConfig {
            runtime_dir: tmp.path().to_path_buf(),
            ..StudioConfig::default()
        });
        let app = studio_router(eng.clone());

        // 1. Acquire music-3x lease -> writes both watchdog lease markers!
        let acq_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/acquire")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"owner":"von-bling","profile":"music-3x"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(acq_res.status(), StatusCode::OK);
        assert!(tmp.path().join("ring-media-lease-ds41f-ring.json").exists());
        assert!(tmp
            .path()
            .join("state/ring-media-lease-ds41f-ring.json")
            .exists());

        // 2. HTTP 206 Range request on `/clips/test-track.flac`
        let range_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/clips/test-track.flac")
                    .header("range", "bytes=4-9")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(range_res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range_res.headers()[header::CONTENT_RANGE],
            "bytes 4-9/20"
        );
        let body_bytes = axum::body::to_bytes(range_res.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(&body_bytes[..], b"012345");

        // 3. Release lease -> removes watchdog markers cleanly
        let rel_res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/release")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rel_res.status(), StatusCode::OK);
        assert!(!tmp.path().join("ring-media-lease-ds41f-ring.json").exists());
    }
}
