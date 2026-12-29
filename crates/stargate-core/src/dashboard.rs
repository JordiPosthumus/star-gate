//! `:30010` Rings Console Dashboard HTTP Server (`stargate-core`).
//!
//! Serves the existing `ds4-gateway/ui/*` static frontend with zero modifications while:
//!   - Enforcing loopback `Host` by default (plus opt-in physical-LAN `Host` allowlisting +
//!     `HttpOnly` API-key session cookies via `DashboardLanController`), same-origin `Origin`,
//!     `Sec-Fetch-Site != "cross-site"`, strict Content-Security-Policy, and per-boot `x-dsg-csrf`
//!     tokens on mutating `POST`s.
//!   - Producing the complete `/api/status` snapshot directly from `CoreEngine` + live vLLM
//!     `/metrics` + `DSG_HW_V3` hardware telemetry + `rings.json`, including dynamic multi-persona
//!     display (`"tp3-triangle · NemoChonk"` alongside `"tp4-ring · TinyERC5 Ultra"`!).
//!   - Proxying `/api/studio/*` seamlessly to `:30020` (or embedded `StudioEngine`).

use crate::dashboard_lan::{
    dashboard_login_page, parse_login_form_token, DashboardLanController, DASHBOARD_SESSION_COOKIE,
    DASHBOARD_SESSION_TTL_MS,
};
use crate::engine::CoreEngine;
use axum::{
    body::Body,
    extract::{ConnectInfo, State},
    http::{header, Extensions, HeaderMap, Method, StatusCode, Uri},
    response::Response,
    Router,
};
use bytes::Bytes;
use chrono::Utc;
use serde_json::{json, Value};
use stargate_types::RingMode;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

const CSP_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const CSP_LOGIN_POLICY: &str = "default-src 'none'; script-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

struct StaticAsset {
    bytes: Bytes,
    content_type: &'static str,
}

pub struct DashboardServerState {
    pub engine: Arc<CoreEngine>,
    pub started_ms: i64,
    pub csrf_token: String,
    pub lan: Arc<DashboardLanController>,
    assets: HashMap<String, StaticAsset>,
}

impl DashboardServerState {
    pub fn new(engine: Arc<CoreEngine>, ui_dir: &Path) -> Arc<Self> {
        let lan = DashboardLanController::from_engine(&engine);
        let mut assets = HashMap::new();
        let mappings: &[(&str, &str, &'static str)] = &[
            ("/", "index.html", "text/html; charset=utf-8"),
            ("/ui.css", "ui.css", "text/css; charset=utf-8"),
            ("/brand.css", "brand.css", "text/css; charset=utf-8"),
            ("/ui.js", "ui.js", "text/javascript; charset=utf-8"),
            ("/activity.js", "activity.js", "text/javascript; charset=utf-8"),
            (
                "/fleet-catalogue.js",
                "fleet-catalogue.js",
                "text/javascript; charset=utf-8",
            ),
            ("/media.js", "media.js", "text/javascript; charset=utf-8"),
            ("/video.js", "video.js", "text/javascript; charset=utf-8"),
            (
                "/current-jobs.js",
                "current-jobs.js",
                "text/javascript; charset=utf-8",
            ),
            (
                "/routing-observation.js",
                "routing-observation.js",
                "text/javascript; charset=utf-8",
            ),
            ("/logo.png", "logo.png", "image/png"),
            ("/logo.svg", "logo.svg", "image/svg+xml"),
            ("/favicon.ico", "favicon.ico", "image/x-icon"),
            ("/favicon-v2.ico", "favicon.ico", "image/x-icon"),
            ("/favicon-v1.svg", "favicon-v1.svg", "image/svg+xml"),
            ("/favicon-v2.svg", "favicon-v1.svg", "image/svg+xml"),
            ("/dsg-pinned-v1.svg", "dsg-pinned-v1.svg", "image/svg+xml"),
            ("/dsg-pinned-v2.svg", "dsg-pinned-v1.svg", "image/svg+xml"),
            ("/favicon-v1.png", "favicon-v1.png", "image/png"),
            ("/favicon-v2.png", "favicon-v1.png", "image/png"),
            (
                "/apple-touch-icon.png",
                "apple-touch-icon.png",
                "image/png",
            ),
            (
                "/apple-touch-icon-v2.png",
                "apple-touch-icon.png",
                "image/png",
            ),
        ];

        for &(route, filename, content_type) in mappings {
            let p = ui_dir.join(filename);
            if let Ok(raw) = std::fs::read(&p) {
                assets.insert(
                    route.to_string(),
                    StaticAsset {
                        bytes: Bytes::from(raw),
                        content_type,
                    },
                );
            }
        }

        Arc::new(Self {
            engine,
            started_ms: Utc::now().timestamp_millis(),
            csrf_token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
            lan,
            assets,
        })
    }

    pub async fn build_full_status_snapshot(&self) -> Value {
        let now_ms = Utc::now().timestamp_millis();
        let gw = self.engine.gateway_status_json();
        let hw_machines = self.engine.hardware.snapshot_all();
        let slot_hist = self.engine.slot_history.snapshot(now_ms);

        // Best-effort Continuity Door status query
        let door_url = format!(
            "http://127.0.0.1:{}/continuity/status",
            self.engine.cfg.door_port
        );
        let (door_val, door_err) = match tokio::time::timeout(
            Duration::from_millis(800),
            self.engine
                .client
                .get(&door_url)
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", self.engine.cfg.api_key),
                )
                .send(),
        )
        .await
        {
            Ok(Ok(r)) if r.status().is_success() => match r.json::<Value>().await {
                Ok(v) => (v, Value::Null),
                Err(_) => (
                    Value::Null,
                    Value::String("Invalid Continuity Door JSON".into()),
                ),
            },
            _ => (Value::Null, Value::Null),
        };

        let ring_console = self.build_ring_console_display(&gw, &hw_machines, now_ms);

        let normalized_speed: Vec<Value> = self
            .engine
            .rings
            .iter()
            .map(|r| {
                let mp = r
                    .mode
                    .lock()
                    .configured_persona()
                    .map(|p| p.model_pool.clone());
                self.engine
                    .ledger
                    .normalized_decode_for_ring(&r.def.id, mp.as_deref(), now_ms)
            })
            .collect();

        let devices: Vec<Value> = self
            .engine
            .rings
            .iter()
            .map(|r| {
                let metrics = r.vllm_metrics.lock().clone();
                let connected = metrics.as_ref().map(|m| m.connected).unwrap_or(false);
                json!({
                    "id": r.def.id,
                    "backend": "ds4",
                    "connected": connected,
                    "endpoint_metrics": metrics,
                    "series": [],
                })
            })
            .collect();

        let events: Vec<Value> = self
            .engine
            .ledger
            .recent_rows(32)
            .into_iter()
            .rev()
            .map(|row| {
                json!({
                    "event": "request_finished",
                    "time": row.at_ms,
                    "request_id": row.request_id,
                    "node": row.ring_id,
                    "session": row.session_short,
                    "outcome": row.outcome,
                    "elapsed_ms": row.service_ms,
                    "ttft_ms": row.ttft_ms,
                    "usage": {
                        "prompt_tokens": row.prompt_tokens,
                        "cached_tokens": row.cached_tokens,
                        "completion_tokens": row.completion_tokens,
                    }
                })
            })
            .collect();

        json!({
            "service": "dwarf-star-gate-dashboard",
            "engine": "stargate-rs",
            "version": 1,
            "time": now_ms,
            "started": self.started_ms,
            "read_only": false,
            "worker_management": true,
            "gateway": gw,
            "gateway_at": now_ms,
            "gateway_error": null,
            "telemetry_error": null,
            "slot_history": slot_hist,
            "ring_console": ring_console,
            "continuity_door": door_val,
            "continuity_door_error": door_err,
            "hardware_clock_ceiling_mhz": self.engine.cfg.clock_ceiling_mhz,
            "hardware_machines": hw_machines,
            "normalized_speed": normalized_speed,
            "archived_workers": [],
            "devices": devices,
            "events": events,
        })
    }

    fn build_ring_console_display(
        &self,
        gw: &Value,
        hw_machines: &[Value],
        now_ms: i64,
    ) -> Value {
        let meta = &self.engine.cfg.raw_rings_metadata;
        let Some(meta_rings) = meta.get("rings").and_then(|v| v.as_array()) else {
            return json!({
                "available": false,
                "read_only": true,
                "generated_at": now_ms,
                "error": "Ring metadata is not configured.",
            });
        };

        let hw_by_id: HashMap<String, &Value> = hw_machines
            .iter()
            .filter_map(|row| {
                Some((
                    row.get("id")?.as_str()?.to_string(),
                    row.get("hardware")?,
                ))
            })
            .collect();

        let workers_by_id: HashMap<String, &Value> = gw
            .get("workers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|w| Some((w.get("id")?.as_str()?.to_string(), w)))
                    .collect()
            })
            .unwrap_or_default();

        // Check if active personas across rings are heterogeneous (e.g. TP4 TinyERC5 + TP3 NemoChonk!)
        let mut active_badges: Vec<String> = Vec::new();
        for r in &self.engine.rings {
            if let Some(p) = r.mode.lock().configured_persona() {
                if !active_badges.contains(&p.short_badge) {
                    active_badges.push(p.short_badge.clone());
                }
            }
        }
        let heterogeneous = active_badges.len() > 1
            || self.engine.rings.iter().any(|r| {
                r.mode
                    .lock()
                    .configured_persona()
                    .map(|p| !p.joins_default_pool)
                    .unwrap_or(false)
            });

        let mut total_hour_tokens = 0u64;
        for r in &self.engine.rings {
            let mp = r
                .mode
                .lock()
                .configured_persona()
                .map(|p| p.model_pool.clone());
            total_hour_tokens += self
                .engine
                .ledger
                .hour_work_for_ring(&r.def.id, mp.as_deref(), now_ms)
                .tokens;
        }

        let mut rings_out = Vec::new();
        let mut healthy_cnt = 0usize;
        let mut prod_cnt = 0usize;
        let mut recipe_cnt = 0usize;
        let mut media_cnt = 0usize;
        let mut paused_cnt = 0usize;

        let runtime_dir = self
            .engine
            .cfg
            .state_file
            .parent()
            .unwrap_or_else(|| Path::new("./runtime"));

        let watchdog_script = runtime_dir.join("bin").join("ring-watchdog.sh");
        let canary_paused = runtime_dir.join("ring-watchdog-canary-pause").exists();
        let watchdog_protection = if canary_paused {
            "canary_paused"
        } else if watchdog_script.exists() {
            "armed"
        } else {
            "disarmed"
        };
        let watchdog_obj = json!({
            "protection": watchdog_protection,
            "mode_aware": true,
            "launchd_label": "local.dwarf-star-gate.ring-watchdog",
            "last_probe_at": now_ms,
            "note": "Mode-aware watchdog skips drained, media-leased, and non-default persona rings.",
        });

        for item in meta_rings {
            let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let rt_ring = self.engine.rings.iter().find(|r| r.def.id == id);
            let w_val = workers_by_id.get(id).copied();

            let is_healthy = w_val
                .and_then(|w| w.get("is_healthy"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let is_drained = w_val
                .and_then(|w| w.get("drained"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let media_lease_active =
                is_active_media_lease(&runtime_dir.join(format!("ring-media-lease-{id}.json")), is_healthy);

            let persona = rt_ring.and_then(|r| r.mode.lock().configured_persona().cloned());
            let persona_pool = persona.as_ref().map(|p| p.model_pool.as_str());
            let base_shape = item
                .get("shape")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");

            // Dynamic per-ring shape badge: surfaces `"tp3-triangle · NemoChonkFlash"` or `"tp3-triangle · Media Studio"`
            let display_shape = if media_lease_active {
                format!("{base_shape} · Media Studio")
            } else if let Some(ref p) = persona {
                if heterogeneous || !p.joins_default_pool {
                    format!("{base_shape} · {}", p.short_badge)
                } else {
                    base_shape.to_string()
                }
            } else {
                base_shape.to_string()
            };

            let mode_str = if media_lease_active {
                media_cnt += 1;
                "media"
            } else if is_drained {
                paused_cnt += 1;
                "paused"
            } else {
                recipe_cnt += 1;
                "recipe"
            };

            let serving = is_healthy && !is_drained && !media_lease_active;
            if is_healthy {
                healthy_cnt += 1;
            }
            if serving {
                prod_cnt += 1;
            }

            let health_obj = if media_lease_active {
                json!({"state": "paused", "label": "Media Mode", "reason": "Leased to Star Gate Media Studio."})
            } else if is_drained {
                json!({"state": "paused", "label": "Paused", "reason": "Gateway routing is paused."})
            } else if is_healthy {
                json!({"state": "healthy", "label": "Healthy", "reason": "Endpoint ready; routing is enabled."})
            } else {
                json!({"state": "degraded", "label": "Unavailable", "reason": "Endpoint readiness is unavailable."})
            };

            let hw_work = self
                .engine
                .ledger
                .hour_work_for_ring(id, persona_pool, now_ms);
            let work_share = if total_hour_tokens > 0 && hw_work.completed > 0 {
                Some((hw_work.tokens as f64) / (total_hour_tokens as f64))
            } else {
                None
            };
            let prefill_toks = hw_work.prompt_tokens.saturating_sub(hw_work.cached_tokens);
            let vllm_m = rt_ring.and_then(|r| r.vllm_metrics.lock().clone());

            let nodes_out: Vec<Value> = item
                .get("nodes")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|n| {
                            let hw_id = n.get("hardware").and_then(|v| v.as_str()).unwrap_or("");
                            let hw = hw_by_id.get(hw_id).copied();
                            let cur = hw.and_then(|h| h.get("current"));
                            let temps = hw
                                .and_then(|h| h.get("temperature_current"))
                                .and_then(|tc| tc.get("temperatures"))
                                .and_then(|t| t.as_array());
                            let gpu_temp = temps.and_then(|arr| {
                                arr.iter()
                                    .find(|t| t.get("scope").and_then(|s| s.as_str()) == Some("gpu"))
                                    .and_then(|t| t.get("celsius"))
                                    .and_then(|c| c.as_f64())
                            });
                            let acpi_row = temps.and_then(|arr| {
                                arr.iter()
                                    .find(|t| t.get("scope").and_then(|s| s.as_str()) == Some("board"))
                            });
                            let acpi_temp = acpi_row
                                .and_then(|t| t.get("celsius"))
                                .and_then(|c| c.as_f64());
                            let acpi_crit = acpi_row
                                .and_then(|t| t.get("critical_celsius"))
                                .and_then(|c| c.as_f64());
                            let margin = match (acpi_temp, acpi_crit) {
                                (Some(a), Some(cr)) => Some(cr - a),
                                _ => None,
                            };
                            json!({
                                "name": n.get("name"),
                                "recipe_name": n.get("name"),
                                "ssh": n.get("ssh"),
                                "role": n.get("role"),
                                "hardware": hw_id,
                                "hardware_state": hw.and_then(|h| h.get("state")).unwrap_or(&json!("unknown")),
                                "temperature_c": gpu_temp,
                                "gpu_temperature_c": gpu_temp,
                                "acpi_temperature_c": acpi_temp,
                                "thermal_critical_c": acpi_crit,
                                "thermal_margin_c": margin,
                                "thermal_warning": margin.map(|m| m <= 5.0).unwrap_or(false),
                                "clock_mhz": cur.and_then(|c| c.get("clock_mhz")),
                                "clock_ceiling_mhz": self.engine.cfg.clock_ceiling_mhz,
                                "power_watts": cur.and_then(|c| c.get("power_watts")),
                                "memory_used_bytes": cur.and_then(|c| c.get("memory_used_bytes")),
                                "memory_total_bytes": cur.and_then(|c| c.get("memory_total_bytes")),
                                "disk_free_bytes": cur.and_then(|c| c.get("disk_free_bytes")),
                                "disk_total_bytes": cur.and_then(|c| c.get("disk_total_bytes")),
                                "accelerator_activity_pct": cur.and_then(|c| c.get("accelerator_activity_pct")),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            let mut worker_obj = w_val.cloned().unwrap_or_else(|| json!({"present": false}));
            if w_val.is_some() {
                if let Some(m) = worker_obj.as_object_mut() {
                    m.insert("present".into(), json!(true));
                }
            }
            let prefill_profile = self
                .engine
                .ledger
                .prefill_profile_for_ring(id, persona_pool, now_ms);

            let observed_models = rt_ring
                .map(|r| r.observed_models.lock().clone())
                .unwrap_or_default();
            let upstream_root = observed_models
                .first()
                .and_then(|m| m.get("root"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let snapshot_rev = upstream_root
                .rsplit("/snapshots/")
                .next()
                .filter(|s| *s != upstream_root && s.len() >= 10)
                .map(|s| &s[..10]);
            let live_ctx = w_val
                .and_then(|w| w.get("context_length"))
                .and_then(|v| v.as_u64())
                .or_else(|| persona.as_ref().map(|p| p.context_length as u64));

            let ring_recipe_obj = match &persona {
                Some(p) if !p.joins_default_pool => {
                    let repo_hint = if p.persona_id.contains("nemochonk") {
                        "spark-nemochonk"
                    } else {
                        p.recipe_checkout.as_deref().unwrap_or(&p.persona_id)
                    };
                    json!({
                        "checkout": repo_hint,
                        "profile": format!("{base_shape} · lossless BF12+CSR + MXFP4"),
                        "revision": snapshot_rev.map(|r| format!("0.1.0 ({r})")).unwrap_or_else(|| "0.1.0".into()),
                        "image": format!("{repo_hint}:0.1.0"),
                        "image_role": "live",
                        "image_cap": if p.persona_id.contains("nemochonk") { "30L Pixtral ViT (data-parallel)" } else { "multimodal" },
                    })
                }
                _ => item.get("recipe").cloned().unwrap_or_else(|| json!({})),
            };

            let persona_obj = persona.as_ref().map(|p| {
                let route_label = if p.joins_default_pool {
                    format!("PoolModel / {}", p.upstream_default_model)
                } else {
                    p.upstream_default_model.clone()
                };
                json!({
                    "id": p.persona_id,
                    "badge": p.short_badge,
                    "display_name": p.display_name,
                    "served_as": route_label,
                    "model_pool": p.model_pool,
                    "joins_default_pool": p.joins_default_pool,
                    "context_length": live_ctx,
                    "snapshot": snapshot_rev,
                })
            });

            rings_out.push(json!({
                "id": id,
                "label": item.get("label").and_then(|v| v.as_str()).unwrap_or(id),
                "shape": display_shape,
                "base_shape": base_shape,
                "head": item.get("head"),
                "persona": persona_obj,
                "nodes": nodes_out,
                "recipe": ring_recipe_obj,
                "nominal": item.get("nominal").cloned().unwrap_or_else(|| json!({})),
                "mode": mode_str,
                "media": item.get("media").cloned().unwrap_or_else(|| json!({"configured": false})),
                "context_policy": item.get("context_policy"),
                "worker": worker_obj,
                "health": health_obj,
                "watchdog": watchdog_obj,
                "production": serving,
                "telemetry": {
                    "window": "1h",
                    "serving": serving,
                    "gateway_ready": serving,
                    "admission_evidence": if serving { "live" } else { "not_serving" },
                    "evidence": if serving && hw_work.completed > 0 { "measured" } else { "unknown" },
                    "completed": hw_work.completed,
                    "tokens": hw_work.tokens,
                    "prompt_tokens": hw_work.prompt_tokens,
                    "cached_tokens": hw_work.cached_tokens,
                    "completion_tokens": hw_work.completion_tokens,
                    "prefill_tokens": prefill_toks,
                    "decode_tokens": hw_work.completion_tokens,
                    "decode_evidence": "reported",
                    "cache_hit": hw_work.cache_hit,
                    "cache_health": hw_work.cache_health,
                    "work_share": work_share,
                    "active": w_val.and_then(|w| w.get("load")),
                    "queued": w_val.and_then(|w| w.get("queued")),
                    "assigned_sessions": w_val.and_then(|w| w.get("assigned_sessions")),
                    "engine_running": vllm_m.as_ref().and_then(|m| m.running),
                    "engine_waiting": vllm_m.as_ref().and_then(|m| m.waiting),
                    "kv_cache_usage": w_val.and_then(|w| w.get("admission")).and_then(|a| a.get("kv_cache_usage")),
                    "kv_pool_tokens": vllm_m.as_ref().and_then(|m| m.kv_cache_size_tokens).or_else(|| w_val.and_then(|w| w.get("admission")).and_then(|a| a.get("kv_gate")).and_then(|k| k.get("pool_tokens")).and_then(|v| v.as_u64()).map(|n| n as usize)),
                    "kv_memory_bytes": vllm_m.as_ref().and_then(|m| m.kv_cache_memory_bytes),
                    "headroom_tokens": w_val.and_then(|w| w.get("admission")).and_then(|a| a.get("headroom_tokens")),
                    "long_chat_in_flight": w_val.and_then(|w| w.get("admission")).and_then(|a| a.get("long_chat")).and_then(|l| l.get("in_flight")),
                    "long_chat_slots": w_val.and_then(|w| w.get("admission")).and_then(|a| a.get("long_chat")).and_then(|l| l.get("slots")),
                },
                "rates": {
                    "decode_tps": vllm_m.as_ref().and_then(|m| m.decode_tps),
                    "prefill_tps": vllm_m.as_ref().and_then(|m| m.prefill_tps),
                    "decode_live_tps": vllm_m.as_ref().and_then(|m| m.live_decode_tps),
                    "prefill_live_tps": vllm_m.as_ref().and_then(|m| m.live_prefill_tps),
                    "spec_tok_per_step": vllm_m.as_ref().and_then(|m| m.spec_tok_per_step),
                    "spec_accept_pct": vllm_m.as_ref().and_then(|m| m.spec_accept_pct),
                    "spec_draft_width": vllm_m.as_ref().and_then(|m| m.spec_draft_width),
                    "decode_scope": if vllm_m.as_ref().and_then(|m| m.decode_tps).is_some() { "session average" } else { "unknown" },
                    "prefill_scope": if vllm_m.as_ref().and_then(|m| m.prefill_tps).is_some() { "session average" } else { "unknown" },
                    "phase": vllm_m.as_ref().map(|m| m.phase.clone()),
                    "connected": vllm_m.as_ref().map(|m| m.connected).unwrap_or(false),
                    "observed_at": vllm_m.as_ref().map(|m| chrono::DateTime::from_timestamp_millis(m.at).unwrap_or_default().to_rfc3339()),
                    "error": null,
                },
                "prefill_profile": prefill_profile,
                "cache": {
                    "completed": hw_work.completed,
                    "tokens": hw_work.tokens,
                    "prompt_tokens": hw_work.prompt_tokens,
                    "cached_tokens": hw_work.cached_tokens,
                    "completion_tokens": hw_work.completion_tokens,
                    "cache_hit": hw_work.cache_hit,
                    "cache_health": hw_work.cache_health,
                },
                "alignment": [],
                "alerts": [],
            }));
        }

        let mut recipe_header = meta
            .get("recipe")
            .cloned()
            .unwrap_or_else(|| json!({"display_name": "StarGate Rust Fleet"}));
        if heterogeneous {
            if let Some(obj) = recipe_header.as_object_mut() {
                obj.insert(
                    "display_name".into(),
                    json!(format!(
                        "Multi-Persona Fleet · {}",
                        active_badges.join(" + ")
                    )),
                );
                let mut pool_summaries = Vec::new();
                for r_card in &rings_out {
                    let lbl = r_card.get("label").and_then(|v| v.as_str()).unwrap_or("Ring");
                    let bshape = r_card.get("base_shape").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some(p) = r_card.get("persona").and_then(|v| v.as_object()) {
                        let badge = p.get("badge").and_then(|v| v.as_str()).unwrap_or("LLM");
                        let served = p.get("served_as").and_then(|v| v.as_str()).unwrap_or("");
                        let iso = if p.get("joins_default_pool").and_then(|v| v.as_bool()) == Some(false) {
                            " · isolated"
                        } else {
                            ""
                        };
                        pool_summaries.push(format!("{lbl} ({bshape}): {badge} [{served}{iso}]"));
                    }
                }
                obj.insert("served_model".into(), Value::Null);
                obj.insert("model".into(), json!(pool_summaries.join("  ·  ")));
                obj.insert("topology".into(), Value::Null);
            }
        }

        json!({
            "available": true,
            "read_only": false,
            "generated_at": now_ms,
            "recipe": recipe_header,
            "watchdog": watchdog_obj,
            "rings": rings_out,
            "counts": {
                "total": meta_rings.len(),
                "healthy": healthy_cnt,
                "production": prod_cnt,
                "recipe": recipe_cnt,
                "media": media_cnt,
                "dev": 0,
                "paused": paused_cnt,
                "down": meta_rings.len().saturating_sub(healthy_cnt),
                "unknown": 0,
                "thermal": 0,
            },
            "notes": [],
        })
    }
}

fn is_active_media_lease(lease_path: &Path, is_llm_healthy: bool) -> bool {
    // If vLLM `/v1/models` is actively answering on the ring's LLM port, it is serving an LLM, not ComfyUI/ACE-Step!
    if is_llm_healthy {
        return false;
    }
    let Ok(raw) = std::fs::read_to_string(lease_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let state = val
        .get("state")
        .or_else(|| val.get("mode"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(state.as_str(), "llm" | "released" | "idle" | "recipe") {
        return false;
    }
    let owner = val
        .get("owner")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if owner.contains("nemochonk") || owner.contains("ds41f") {
        return false;
    }
    true
}

fn security_headers() -> [(&'static str, &'static str); 4] {
    [
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        ("content-security-policy", CSP_POLICY),
    ]
}

fn is_loopback_host_header(host: &str) -> bool {
    host.starts_with("127.0.0.1:")
        || host.starts_with("localhost:")
        || host == "127.0.0.1"
        || host == "localhost"
}

fn has_valid_same_origin_headers(headers: &HeaderMap, host: &str) -> bool {
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if origin != format!("http://{host}") {
            return false;
        }
    }
    if headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        == Some("cross-site")
    {
        return false;
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestScope {
    Loopback,
    Lan,
    Forbidden,
}

fn classify_dashboard_request(
    st: &DashboardServerState,
    headers: &HeaderMap,
    extensions: &Extensions,
) -> RequestScope {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return RequestScope::Forbidden;
    };
    if !has_valid_same_origin_headers(headers, host) {
        return RequestScope::Forbidden;
    }
    let peer_is_loopback = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip().is_loopback());

    if is_loopback_host_header(host) {
        // If ConnectInfo is present (live TCP listener), require the actual socket peer to be loopback too
        // so a remote LAN peer can never bypass API-key login by spoofing `Host: 127.0.0.1:30010`.
        if peer_is_loopback.unwrap_or(true) {
            return RequestScope::Loopback;
        }
        return RequestScope::Forbidden;
    }

    if !st.lan.is_serving() {
        return RequestScope::Forbidden;
    }
    if st.lan.allowed_lan_hosts().iter().any(|allowed| allowed == host) {
        return RequestScope::Lan;
    }
    RequestScope::Forbidden
}

fn with_login_sec_headers(status: StatusCode, content_type: &str, body: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("content-security-policy", CSP_LOGIN_POLICY)
        .body(body.into())
        .unwrap()
}

fn check_csrf(headers: &HeaderMap, expected: &str) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
        != Some(format!("http://{host}").as_str())
    {
        return false;
    }
    let Some(tok) = headers.get("x-dsg-csrf").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    tok.len() == expected.len()
        && tok
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

fn with_sec_headers(status: StatusCode, content_type: &str, body: impl Into<Body>) -> Response {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type);
    for (k, v) in security_headers() {
        builder = builder.header(k, v);
    }
    builder.body(body.into()).unwrap()
}

pub fn dashboard_router(state: Arc<DashboardServerState>) -> Router {
    Router::new()
        .fallback(handle_dashboard_request)
        .with_state(state)
}

async fn handle_dashboard_request(
    State(st): State<Arc<DashboardServerState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    extensions: Extensions,
    body: Bytes,
) -> Response {
    let scope = classify_dashboard_request(&st, &headers, &extensions);
    if scope == RequestScope::Forbidden {
        return with_sec_headers(
            StatusCode::FORBIDDEN,
            "text/plain; charset=utf-8",
            "Local same-origin dashboard only",
        );
    }

    let path = uri.path();

    if scope == RequestScope::Lan {
        if method == Method::POST && path == "/api/dashboard-login" {
            let token = parse_login_form_token(&body);
            if !st.lan.verify_api_key(&token) {
                return with_login_sec_headers(
                    StatusCode::UNAUTHORIZED,
                    "text/html; charset=utf-8",
                    dashboard_login_page(),
                );
            }
            let session_tok = st.lan.sessions.issue();
            let max_age_secs = DASHBOARD_SESSION_TTL_MS / 1000;
            let cookie = format!(
                "{DASHBOARD_SESSION_COOKIE}={session_tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_secs}"
            );
            let mut res = with_login_sec_headers(
                StatusCode::SEE_OTHER,
                "text/plain; charset=utf-8",
                "Signed in",
            );
            res.headers_mut()
                .insert(header::LOCATION, "/".parse().unwrap());
            res.headers_mut()
                .insert(header::SET_COOKIE, cookie.parse().unwrap());
            return res;
        }

        if !st.lan.validate_request_session(&headers) {
            if method == Method::GET && (path == "/" || path == "/index.html") {
                return with_login_sec_headers(
                    StatusCode::UNAUTHORIZED,
                    "text/html; charset=utf-8",
                    dashboard_login_page(),
                );
            }
            return with_sec_headers(
                StatusCode::UNAUTHORIZED,
                "application/json",
                b"{\"error\":\"Dashboard sign-in required\"}".to_vec(),
            );
        }
    }

    // Proxy `/api/studio` & `/api/studio/*` directly to `:30020` Media Studio!
    if path == "/api/studio" || path.starts_with("/api/studio/") {
        let suffix = &path["/api/studio".len()..];
        let target_path = if suffix.starts_with("/clips/") {
            suffix.to_string()
        } else {
            format!("/api{suffix}")
        };
        let target_url = match uri.query() {
            Some(q) => format!(
                "http://127.0.0.1:{}{}?{}",
                st.engine.cfg.studio_port, target_path, q
            ),
            None => format!(
                "http://127.0.0.1:{}{}",
                st.engine.cfg.studio_port, target_path
            ),
        };
        let req_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
            .unwrap_or(reqwest::Method::GET);
        let mut rb = st.engine.client.request(req_method, &target_url);
        if let Some(ct) = headers.get(header::CONTENT_TYPE) {
            rb = rb.header(header::CONTENT_TYPE, ct);
        }
        if let Some(rng) = headers.get(header::RANGE) {
            rb = rb.header(header::RANGE, rng);
        }
        if !body.is_empty() {
            rb = rb.body(body);
        }
        match tokio::time::timeout(Duration::from_secs(10), rb.send()).await {
            Ok(Ok(up)) => {
                let code =
                    StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
                let ct = up
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/json")
                    .to_string();
                let cr = up.headers().get(header::CONTENT_RANGE).cloned();
                let ar = up.headers().get(header::ACCEPT_RANGES).cloned();
                let b = up.bytes().await.unwrap_or_default();
                let mut res = with_sec_headers(code, &ct, b);
                if let Some(v) = cr {
                    res.headers_mut().insert(header::CONTENT_RANGE, v);
                }
                if let Some(v) = ar {
                    res.headers_mut().insert(header::ACCEPT_RANGES, v);
                }
                return res;
            }
            _ => {
                return with_sec_headers(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "application/json",
                    serde_json::to_vec(&json!({"error": "Media Studio (:30020) is not running."}))
                        .unwrap(),
                );
            }
        }
    }

    if method == Method::GET {
        match path {
            "/api/status" | "/api/diagnostics" => {
                let snap = st.build_full_status_snapshot().await;
                let bytes = serde_json::to_vec(&snap).unwrap_or_default();
                let mut res = with_sec_headers(StatusCode::OK, "application/json", bytes);
                if path == "/api/diagnostics" {
                    res.headers_mut().insert(
                        header::CONTENT_DISPOSITION,
                        "attachment; filename=\"spark-gateway-diagnostics.json\""
                            .parse()
                            .unwrap(),
                    );
                }
                return res;
            }
            "/api/current-jobs" => {
                let mut cj = st.engine.current_jobs_json();
                if let Some(obj) = cj.as_object_mut() {
                    obj.insert("available".into(), json!(true));
                    obj.insert("csrf_token".into(), json!(st.csrf_token));
                }
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&cj).unwrap(),
                );
            }
            "/api/workers" => {
                let mut w = st.engine.gateway_status_json();
                if let Some(obj) = w.as_object_mut() {
                    obj.insert("enabled".into(), json!(true));
                    obj.insert("csrf_token".into(), json!(st.csrf_token));
                }
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&w).unwrap(),
                );
            }
            "/api/request-history" => {
                let rows = st.engine.ledger.recent_rows(128);
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "enabled": true,
                        "status": "ready",
                        "rows": rows,
                    }))
                    .unwrap(),
                );
            }
            "/api/media" => {
                let ring_cards: Vec<Value> = st
                    .engine
                    .cfg
                    .raw_rings_metadata
                    .get("rings")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get("id"),
                                    "label": r.get("label"),
                                    "head": r.get("head"),
                                    "mode": r.get("mode").unwrap_or(&json!("recipe")),
                                    "media": r.get("media").unwrap_or(&json!({"configured": false})),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "configured": true,
                        "enabled": true,
                        "jobs": [],
                        "hosts": [],
                        "ring_media": { "rings": ring_cards },
                        "controls_enabled": true,
                        "csrf_token": st.csrf_token,
                    }))
                    .unwrap(),
                );
            }
            "/api/fleet-workloads" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "workloads": [],
                        "native_engines": [],
                    }))
                    .unwrap(),
                );
            }
            "/api/workers/power" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "enabled": false,
                        "members": [],
                        "csrf_token": st.csrf_token,
                    }))
                    .unwrap(),
                );
            }
            "/api/hardware/temperatures" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "schema": 1,
                        "hours": 24,
                        "machines": {},
                    }))
                    .unwrap(),
                );
            }
            "/api/lan-sharing" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "available": true,
                        "enabled": true,
                        "csrf_token": st.csrf_token,
                    }))
                    .unwrap(),
                );
            }
            "/api/dashboard-lan" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&st.lan.status_json(&st.csrf_token)).unwrap(),
                );
            }
            "/api/testing" => {
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&json!({
                        "available": true,
                        "testing": {"enabled": false},
                        "endpoint": format!("http://127.0.0.1:{}/testing/v1", st.engine.cfg.door_port),
                        "csrf_token": st.csrf_token,
                    }))
                    .unwrap(),
                );
            }
            _ => {
                if path == "/api/genie" || path.starts_with("/api/genie/") {
                    return with_sec_headers(
                        StatusCode::GONE,
                        "application/json",
                        b"{\"available\":false,\"error\":\"Gate Genie has been removed.\"}".to_vec(),
                    );
                }
                if path.starts_with("/api/hardware/") && path.ends_with("/temperature") {
                    return with_sec_headers(
                        StatusCode::OK,
                        "application/json",
                        serde_json::to_vec(&json!({
                            "schema": 1,
                            "hours": 24,
                            "status": "empty",
                            "points": [],
                            "sensors": [],
                        }))
                        .unwrap(),
                    );
                }
                if let Some(asset) = st.assets.get(path) {
                    return with_sec_headers(
                        StatusCode::OK,
                        asset.content_type,
                        asset.bytes.clone(),
                    );
                }
                return with_sec_headers(StatusCode::NOT_FOUND, "text/plain", "Not found");
            }
        }
    }

    if method == Method::POST {
        if !check_csrf(&headers, &st.csrf_token) {
            return with_sec_headers(
                StatusCode::FORBIDDEN,
                "application/json",
                serde_json::to_vec(
                    &json!({"error": "Same-origin operator session required; refresh and retry"}),
                )
                .unwrap(),
            );
        }
        let Ok(inp) = serde_json::from_slice::<Value>(&body) else {
            return with_sec_headers(
                StatusCode::BAD_REQUEST,
                "application/json",
                b"{\"error\":\"Invalid JSON\"}".to_vec(),
            );
        };
        match path {
            "/api/workers/drain" | "/api/workers/resume" => {
                let want_drain = path.ends_with("/drain");
                let ids: Vec<String> = inp
                    .get("workers")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                for r in &st.engine.rings {
                    if ids.contains(&r.def.id) {
                        let mut m = r.mode.lock();
                        if let RingMode::ServingLlm { drained, .. } = &mut *m {
                            *drained = want_drain;
                        }
                    }
                }
                let _ = st.engine.store.mutate(|d| {
                    for id in &ids {
                        d.drained.insert(id.clone(), want_drain);
                    }
                });
                return with_sec_headers(
                    StatusCode::OK,
                    "application/json",
                    serde_json::to_vec(&st.engine.gateway_status_json()).unwrap(),
                );
            }
            "/api/dashboard-lan" => {
                let Some(want_enabled) = inp.get("enabled").and_then(Value::as_bool) else {
                    return with_sec_headers(
                        StatusCode::BAD_REQUEST,
                        "application/json",
                        b"{\"error\":\"Boolean 'enabled' field is required\"}".to_vec(),
                    );
                };
                if want_enabled && !st.lan.has_api_key() {
                    return with_sec_headers(
                        StatusCode::CONFLICT,
                        "application/json",
                        b"{\"error\":\"The gateway must have an API key before the dashboard can serve the local network\"}".to_vec(),
                    );
                }
                return match st.lan.set_enabled(want_enabled, &st.csrf_token) {
                    Ok(val) => with_sec_headers(
                        StatusCode::OK,
                        "application/json",
                        serde_json::to_vec(&val).unwrap(),
                    ),
                    Err(e) => with_sec_headers(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "application/json",
                        serde_json::to_vec(&json!({"error": e.to_string()})).unwrap(),
                    ),
                };
            }
            _ => {
                return with_sec_headers(
                    StatusCode::NOT_FOUND,
                    "application/json",
                    b"{\"error\":\"Unknown dashboard control route\"}".to_vec(),
                );
            }
        }
    }

    with_sec_headers(StatusCode::METHOD_NOT_ALLOWED, "text/plain", "Read-only")
}
