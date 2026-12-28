//! vLLM Prometheus `/metrics` parser, SSH tunnel supervisor, `DSG_HW_V3` hardware/thermal
//! collector, 15m slot history timeline, and 1h token/speed ledger.

use crate::config::HardwareWorkerConfig;
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;

// ============================================================================
// 1. vLLM Prometheus `/metrics` Parser (`endpoint-telemetry.mjs` Parity)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VllmMetricsSnapshot {
    pub source: &'static str,
    pub model_ids: Vec<String>,
    pub at: i64,
    pub connected: bool,
    pub running: Option<f64>,
    pub waiting: Option<f64>,
    pub generated: Option<f64>,
    pub computed: Option<f64>,
    pub cached_tokens: Option<f64>,
    pub requests: Option<f64>,
    pub first_tokens: Option<f64>,
    pub metrics_epoch: Option<f64>,
    pub phase: String,
    pub phase_basis: &'static str,
    pub live_rate_scope: &'static str,
    pub prefill_rate_scope: &'static str,
    pub scope: &'static str,
    pub live_decode_tps: Option<f64>,
    pub live_prefill_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub prefill_tps: Option<f64>,
    pub kv_cache_usage: Option<f64>,
    pub kv_cache_size_tokens: Option<usize>,
    pub kv_cache_memory_bytes: Option<u64>,
    pub spec_tok_per_step: Option<f64>,
    pub spec_accept_pct: Option<f64>,
    pub spec_draft_width: Option<f64>,
    pub decoding_requests: Option<i64>,
    #[serde(skip)]
    pub decoding_baseline: Option<(i64, i64)>,
    pub error: Option<String>,
}

fn extract_prom_label<'a>(labels: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=\"");
    let idx = labels.find(&needle)?;
    let rest = &labels[idx + needle.len()..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

pub fn parse_vllm_prometheus(
    text: &str,
    now_ms: i64,
    previous: Option<&VllmMetricsSnapshot>,
) -> Option<VllmMetricsSnapshot> {
    let mut values: HashMap<String, f64> = HashMap::new();
    let mut model_ids: Vec<String> = Vec::new();
    let mut local_compute_prompt: Option<f64> = None;
    let mut kv_cache_size_tokens: Option<usize> = None;
    let mut kv_cache_memory_bytes: Option<u64> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with("vllm:num_requests_running{") {
            if let Some(m_idx) = line.find("model_name=\"") {
                let rest = &line[m_idx + "model_name=\"".len()..];
                if let Some(end_q) = rest.find('"') {
                    let mid = rest[..end_q].to_string();
                    if !model_ids.contains(&mid) {
                        model_ids.push(mid);
                    }
                }
            }
        }
        let (metric_head, val_str) = if let Some(brace_start) = line.find('{') {
            let Some(brace_end_rel) = line[brace_start..].find('}') else {
                continue;
            };
            let brace_end = brace_start + brace_end_rel;
            let name = &line[..brace_start];
            let labels = &line[brace_start + 1..brace_end];
            let v_str = line[brace_end + 1..].split_whitespace().next().unwrap_or("");
            if name == "vllm:prompt_tokens_by_source_total"
                && labels.contains("source=\"local_compute\"")
            {
                if let Ok(v) = v_str.parse::<f64>() {
                    if v.is_finite() && v >= 0.0 {
                        local_compute_prompt = Some(local_compute_prompt.unwrap_or(0.0) + v);
                    }
                }
            } else if name == "vllm:cache_config_info" {
                if let Some(tok_s) = extract_prom_label(labels, "kv_cache_size_tokens") {
                    if let Ok(n) = tok_s.parse::<usize>() {
                        if n > 0 {
                            kv_cache_size_tokens = Some(n);
                        }
                    }
                }
                if let Some(mem_s) = extract_prom_label(labels, "kv_cache_memory_bytes") {
                    if let Ok(b) = mem_s.parse::<u64>() {
                        if b > 0 {
                            kv_cache_memory_bytes = Some(b);
                        }
                    }
                }
            }
            (name, v_str)
        } else {
            let mut parts = line.split_whitespace();
            let Some(name) = parts.next() else { continue };
            let Some(v_str) = parts.next() else { continue };
            (name, v_str)
        };

        if !metric_head.starts_with("vllm:") {
            continue;
        }
        if let Ok(v) = val_str.parse::<f64>() {
            if v.is_finite() && v >= 0.0 {
                *values.entry(metric_head.to_string()).or_insert(0.0) += v;
            }
        }
    }

    let get = |k: &str| -> Option<f64> { values.get(&format!("vllm:{k}")).copied() };
    let generated = get("generation_tokens_total")?;
    let running = get("num_requests_running")?;
    let waiting = get("num_requests_waiting");
    let computed = local_compute_prompt.or_else(|| {
        let pt = get("prompt_tokens_total")?;
        let pc = get("prompt_tokens_cached_total")?;
        Some((pt - pc).max(0.0))
    });

    let epoch = get("generation_tokens_created");
    let valid_interval = previous
        .map(|p| p.connected && now_ms > p.at && (now_ms - p.at) <= 30_000)
        .unwrap_or(false);
    let epoch_unchanged = previous
        .map(|p| match (p.metrics_epoch, epoch) {
            (Some(pe), Some(ce)) => (pe - ce).abs() < 1e-6,
            _ => true,
        })
        .unwrap_or(true);
    let gen_delta = previous
        .and_then(|p| p.generated)
        .filter(|&pg| generated >= pg)
        .map(|pg| generated - pg);
    let sample_valid = valid_interval && epoch_unchanged && gen_delta.is_some();
    let seconds = previous
        .map(|p| ((now_ms - p.at) as f64) / 1000.0)
        .unwrap_or(0.0);

    let requests = get("request_generation_tokens_count");
    let first_tokens = get("time_to_first_token_seconds_count");
    let running_i = running.round() as i64;

    let prev_baseline = previous.and_then(|p| p.decoding_baseline);
    let counters_i = match (first_tokens, requests) {
        (Some(ft), Some(rq)) => Some((ft.round() as i64, rq.round() as i64)),
        _ => None,
    };
    let decoding_from_base = match (prev_baseline, counters_i) {
        (Some((b_ft, b_rq)), Some((ft, rq)))
            if epoch_unchanged && running_i > 0 && ft >= b_ft && rq >= b_rq =>
        {
            let diff = (ft - b_ft) - (rq - b_rq);
            if diff >= 0 && diff <= running_i {
                Some(diff)
            } else {
                None
            }
        }
        _ => None,
    };

    let decoding = if running_i == 0 {
        Some(0)
    } else if decoding_from_base.is_some() {
        decoding_from_base
    } else if running_i == 1 && gen_delta.unwrap_or(0.0) > 0.0 {
        Some(1)
    } else {
        None
    };

    let phase = if running_i == 0 {
        "idle"
    } else {
        match decoding {
            None => {
                if running_i == 1 && gen_delta.unwrap_or(0.0) > 0.0 {
                    "decode"
                } else {
                    "working"
                }
            }
            Some(0) => "prefill",
            Some(d) if d == running_i => "decode",
            Some(_) => "mixed",
        }
    };

    let rate = |tok_key: &str, dur_key: &str| -> Option<f64> {
        let t = get(tok_key)?;
        let d = get(dur_key)?;
        if d > 0.0 {
            Some(t / d)
        } else {
            None
        }
    };

    let kv_usage = get("kv_cache_usage_perc").filter(|&u| (0.0..=1.0).contains(&u));
    let next_baseline = if running_i == 0 {
        counters_i.or(prev_baseline)
    } else {
        prev_baseline
    };

    Some(VllmMetricsSnapshot {
        source: "vllm",
        model_ids,
        at: now_ms,
        connected: true,
        running: Some(running),
        waiting,
        generated: Some(generated),
        computed,
        cached_tokens: get("prefix_cache_hits_total"),
        requests,
        first_tokens,
        metrics_epoch: epoch,
        phase: phase.into(),
        phase_basis: if decoding.is_some() {
            "sampled_request_lifecycle"
        } else {
            "unresolved"
        },
        live_rate_scope: "poll_interval_throughput",
        prefill_rate_scope: "completed_request_average",
        scope: "engine_session_average",
        live_decode_tps: if sample_valid && seconds > 0.0 {
            gen_delta.map(|gd| gd / seconds)
        } else {
            None
        },
        live_prefill_tps: None,
        decode_tps: rate(
            "request_generation_tokens_sum",
            "request_decode_time_seconds_sum",
        ),
        prefill_tps: rate(
            "request_prefill_kv_computed_tokens_sum",
            "request_prefill_time_seconds_sum",
        ),
        kv_cache_usage: kv_usage,
        kv_cache_size_tokens,
        kv_cache_memory_bytes,
        spec_tok_per_step: match (
            get("spec_decode_num_drafts_total"),
            get("spec_decode_num_accepted_tokens_total"),
        ) {
            (Some(d), Some(a)) if d > 0.0 => Some(1.0 + (a / d)),
            _ => None,
        },
        spec_accept_pct: match (
            get("spec_decode_num_draft_tokens_total"),
            get("spec_decode_num_accepted_tokens_total"),
        ) {
            (Some(dt), Some(a)) if dt > 0.0 => Some(100.0 * (a / dt)),
            _ => None,
        },
        spec_draft_width: match (
            get("spec_decode_num_drafts_total"),
            get("spec_decode_num_draft_tokens_total"),
        ) {
            (Some(d), Some(dt)) if d > 0.0 => Some(dt / d),
            _ => None,
        },
        decoding_requests: decoding,
        decoding_baseline: next_baseline,
        error: None,
    })
}

// ============================================================================
// 2. SSH Tunnel Supervisor & Management Path (`safeManagementPath` Parity)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManagementPath {
    pub transport: &'static str, // "local" | "ssh_tunnel"
    pub state: &'static str,     // "local" | "pending" | "connecting" | "ssh_process_active" | "verified" | "ssh_error" | "retrying"
    pub reason: Option<&'static str>,
    pub attempts: u32,
    pub route_count: u32,
    pub changed_at: String,
    pub last_verified_at: Option<String>,
}

impl ManagementPath {
    pub fn new(has_ssh: bool) -> Self {
        let now = Utc::now().to_rfc3339();
        if has_ssh {
            Self {
                transport: "ssh_tunnel",
                state: "pending",
                reason: None,
                attempts: 0,
                route_count: 1,
                changed_at: now,
                last_verified_at: None,
            }
        } else {
            Self {
                transport: "local",
                state: "local",
                reason: None,
                attempts: 0,
                route_count: 0,
                changed_at: now,
                last_verified_at: None,
            }
        }
    }

    pub fn is_transport_dead(&self) -> bool {
        self.transport == "ssh_tunnel" && matches!(self.state, "ssh_error" | "retrying")
    }
}

pub fn spawn_ssh_tunnel_supervisor(
    local_addr: SocketAddr,
    ssh_target: String,
    remote_port: u16,
    mgmt: Arc<Mutex<ManagementPath>>,
    shutdown: Arc<AtomicBool>,
) {
    tokio::spawn(async move {
        while !shutdown.load(Ordering::Relaxed) {
            // If local tunnel port is already reachable (e.g. shadow mode or pre-existing tunnel),
            // verify peacefully without fighting over the port!
            if TcpStream::connect(local_addr).await.is_ok() {
                {
                    let mut m = mgmt.lock();
                    if m.state != "verified" && m.state != "ssh_process_active" {
                        m.state = "ssh_process_active";
                        m.reason = None;
                        m.changed_at = Utc::now().to_rfc3339();
                    }
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            }

            {
                let mut m = mgmt.lock();
                m.state = "connecting";
                m.attempts = m.attempts.saturating_add(1);
                m.changed_at = Utc::now().to_rfc3339();
            }

            let forward_spec = format!(
                "127.0.0.1:{}:127.0.0.1:{}",
                local_addr.port(),
                remote_port
            );
            let child = Command::new("/usr/bin/ssh")
                .args([
                    "-N",
                    "-T",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-o",
                    "ConnectTimeout=8",
                    "-o",
                    "ServerAliveInterval=10",
                    "-o",
                    "ServerAliveCountMax=2",
                    "-L",
                    &forward_spec,
                    &ssh_target,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn();

            match child {
                Ok(mut proc) => {
                    {
                        let mut m = mgmt.lock();
                        m.state = "ssh_process_active";
                        m.reason = None;
                        m.changed_at = Utc::now().to_rfc3339();
                    }
                    let _ = proc.wait().await;
                    if !shutdown.load(Ordering::Relaxed) {
                        let mut m = mgmt.lock();
                        m.state = "retrying";
                        m.reason = Some("adapter_connection_reset");
                        m.changed_at = Utc::now().to_rfc3339();
                    }
                }
                Err(_) => {
                    let mut m = mgmt.lock();
                    m.state = "ssh_error";
                    m.reason = Some("adapter_spawn_failed");
                    m.changed_at = Utc::now().to_rfc3339();
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

// ============================================================================
// 3. Hardware & Thermal Telemetry (`DSG_HW_V3` + GPU/ACPI Thermal Zones)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardwarePoint {
    pub time: i64,
    pub memory_used_bytes: Option<u64>,
    pub memory_total_bytes: Option<u64>,
    pub memory_scope: &'static str,
    pub disk_free_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
    pub disk_scope: &'static str,
    pub power_watts: Option<f64>,
    pub power_scope: &'static str,
    pub accelerator_activity_pct: Option<f64>,
    pub accelerator_scope: &'static str,
    pub clock_mhz: Option<f64>,
    pub clock_scope: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TempSensorReading {
    pub sensor: String,
    pub scope: String, // "gpu" | "board" | "cpu"
    pub celsius: f64,
    pub critical_celsius: Option<f64>,
    pub time: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TempPoint {
    pub time: i64,
    pub thermal_throttling: Option<bool>,
    pub temperatures: Vec<TempSensorReading>,
}

#[derive(Debug, Clone)]
struct MachineHardwareState {
    cfg: HardwareWorkerConfig,
    state: &'static str,
    last_sample_at: Option<i64>,
    current: Option<HardwarePoint>,
    series: VecDeque<HardwarePoint>,
    temperature_state: &'static str,
    temperature_at: Option<i64>,
    temperature_current: Option<TempPoint>,
    temperature_series: VecDeque<TempPoint>,
}

/// Parse a `DSG_HW_V3|<MemTotalKiB>,<MemAvailKiB>|<ModW>,<GpuW>,<Util%>,<ClockMHz>|<DiskTotKiB>,<DiskFreeKiB>`
/// line (with optional trailing `|<GpuTempC>,<AcpiTempMilliC>,<AcpiCritMilliC>`).
pub fn parse_dsg_hw_v3_line(line: &str, now_ms: i64) -> Option<(HardwarePoint, Option<TempPoint>)> {
    let body = line.trim().strip_prefix("DSG_HW_V3|")?;
    let parts: Vec<&str> = body.split('|').collect();
    if parts.len() < 3 {
        return None;
    }
    let mut mem_it = parts[0].split(',');
    let mem_tot_kib: Option<u64> = mem_it.next().and_then(|s| s.parse().ok());
    let mem_avail_kib: Option<u64> = mem_it.next().and_then(|s| s.parse().ok());
    let (mem_tot, mem_used) = match (mem_tot_kib, mem_avail_kib) {
        (Some(t), Some(a)) if t >= a => (Some(t * 1024), Some((t - a) * 1024)),
        _ => (None, None),
    };

    let gpu_cols: Vec<&str> = parts[1].split(',').collect();
    let mod_w: Option<f64> = gpu_cols
        .first()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);
    let gpu_w: Option<f64> = gpu_cols
        .get(1)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);
    let util_pct: Option<f64> = gpu_cols
        .get(2)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && (0.0..=100.0).contains(v));
    let clock_mhz: Option<f64> = gpu_cols
        .get(3)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);

    let (power_watts, power_scope) = if let Some(mw) = mod_w {
        (Some(mw), "compute_module")
    } else if let Some(gw) = gpu_w {
        (Some(gw), "gpu_only")
    } else {
        (None, "unknown")
    };

    let mut disk_it = parts[2].split(',');
    let disk_tot: Option<u64> = disk_it
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|k| k * 1024);
    let disk_free: Option<u64> = disk_it
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|k| k * 1024);

    let hw = HardwarePoint {
        time: now_ms,
        memory_used_bytes: mem_used,
        memory_total_bytes: mem_tot,
        memory_scope: "host_unified",
        disk_free_bytes: disk_free,
        disk_total_bytes: disk_tot,
        disk_scope: "root",
        power_watts,
        power_scope,
        accelerator_activity_pct: util_pct,
        accelerator_scope: "gpu_kernel_time",
        clock_mhz,
        clock_scope: "sm",
    };

    let mut temps = Vec::new();
    if let Some(t_part) = parts.get(3) {
        let t_cols: Vec<&str> = t_part.split(',').collect();
        if let Some(gpu_c) = t_cols
            .first()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0 && *v < 150.0)
        {
            temps.push(TempSensorReading {
                sensor: "gpu0".into(),
                scope: "gpu".into(),
                celsius: gpu_c,
                critical_celsius: None,
                time: now_ms,
            });
        }
        if let Some(acpi_mc) = t_cols
            .get(1)
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 1000.0)
        {
            let crit_c = t_cols
                .get(2)
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v > 1000.0)
                .map(|mc| (mc / 100.0).round() / 10.0);
            temps.push(TempSensorReading {
                sensor: "acpitz-0".into(),
                scope: "board".into(),
                celsius: ((acpi_mc / 100.0).round()) / 10.0,
                critical_celsius: crit_c,
                time: now_ms,
            });
        }
    }

    let tp = if temps.is_empty() {
        None
    } else {
        Some(TempPoint {
            time: now_ms,
            thermal_throttling: Some(false),
            temperatures: temps,
        })
    };

    Some((hw, tp))
}

pub struct HardwareTelemetryCollector {
    machines: Mutex<HashMap<String, MachineHardwareState>>,
}

impl HardwareTelemetryCollector {
    pub fn new(configs: &[HardwareWorkerConfig]) -> Arc<Self> {
        let mut map = HashMap::new();
        for c in configs {
            map.insert(
                c.id.clone(),
                MachineHardwareState {
                    cfg: c.clone(),
                    state: "waiting",
                    last_sample_at: None,
                    current: None,
                    series: VecDeque::new(),
                    temperature_state: "waiting",
                    temperature_at: None,
                    temperature_current: None,
                    temperature_series: VecDeque::new(),
                },
            );
        }
        Arc::new(Self {
            machines: Mutex::new(map),
        })
    }

    pub fn spawn_collectors(self: &Arc<Self>, interval_ms: u64, shutdown: Arc<AtomicBool>) {
        let sleep_s = (interval_ms / 1000).clamp(10, 60);
        let configs: Vec<HardwareWorkerConfig> = self
            .machines
            .lock()
            .values()
            .map(|m| m.cfg.clone())
            .collect();

        for cfg in configs {
            let Some(ssh_host) = cfg.ssh.clone() else {
                continue;
            };
            if cfg.adapter != "nvidia-linux" {
                continue;
            }
            let collector = self.clone();
            let sd = shutdown.clone();
            let id = cfg.id.clone();
            tokio::spawn(async move {
                let remote_cmd = format!(
                    "while :; do \
                     mem=$(awk '/^MemTotal:/{{t=$2}}/^MemAvailable:/{{a=$2}}END{{printf \"%s,%s\",t,a}}' /proc/meminfo); \
                     gpu=$(timeout 3s nvidia-smi --query-gpu=module.power.draw.instant,power.draw,utilization.gpu,clocks.current.sm,temperature.gpu --format=csv,noheader,nounits -i 0 2>/dev/null | head -n 1 | tr -d ' '); \
                     gputemp=$(printf '%s' \"$gpu\" | awk -F',' '{{print $5}}'); \
                     gpucore=$(printf '%s' \"$gpu\" | awk -F',' '{{printf \"%s,%s,%s,%s\",$1,$2,$3,$4}}'); \
                     acpi=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null | head -n 1); \
                     crit=$(cat /sys/class/thermal/thermal_zone0/trip_point_0_temp 2>/dev/null | head -n 1); \
                     disk=$(df -Pk / 2>/dev/null | awk 'NR==2{{printf \"%s,%s\",$2,$4}}'); \
                     printf 'DSG_HW_V3|%s|%s|%s|%s,%s,%s\\n' \"$mem\" \"$gpucore\" \"$disk\" \"$gputemp\" \"$acpi\" \"$crit\"; \
                     sleep {sleep_s}; done"
                );
                while !sd.load(Ordering::Relaxed) {
                    let child = Command::new("/usr/bin/ssh")
                        .args([
                            "-T",
                            "-o",
                            "BatchMode=yes",
                            "-o",
                            "ConnectTimeout=8",
                            "-o",
                            "ServerAliveInterval=15",
                            "-o",
                            "ServerAliveCountMax=2",
                            &ssh_host,
                            &remote_cmd,
                        ])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .spawn();

                    match child {
                        Ok(mut proc) => {
                            if let Some(stdout) = proc.stdout.take() {
                                let mut lines = BufReader::new(stdout).lines();
                                while let Ok(Some(line)) = lines.next_line().await {
                                    if sd.load(Ordering::Relaxed) {
                                        break;
                                    }
                                    let now_ms = Utc::now().timestamp_millis();
                                    if let Some((hw, tp)) = parse_dsg_hw_v3_line(&line, now_ms) {
                                        collector.record_sample(&id, hw, tp, now_ms);
                                    }
                                }
                            }
                            let _ = proc.wait().await;
                        }
                        Err(_) => {}
                    }
                    {
                        let mut map = collector.machines.lock();
                        if let Some(m) = map.get_mut(&id) {
                            m.state = "disconnected";
                        }
                    }
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
            });
        }
    }

    pub fn record_sample(
        &self,
        id: &str,
        hw: HardwarePoint,
        tp: Option<TempPoint>,
        now_ms: i64,
    ) {
        let mut map = self.machines.lock();
        let Some(m) = map.get_mut(id) else { return };
        m.state = "connected";
        m.last_sample_at = Some(now_ms);
        m.current = Some(hw.clone());
        m.series.push_back(hw);
        while m
            .series
            .front()
            .map(|p| now_ms - p.time > 900_000)
            .unwrap_or(false)
        {
            m.series.pop_front();
        }
        if let Some(t) = tp {
            m.temperature_state = "connected";
            m.temperature_at = Some(now_ms);
            m.temperature_current = Some(t.clone());
            m.temperature_series.push_back(t);
            while m
                .temperature_series
                .front()
                .map(|p| now_ms - p.time > 900_000)
                .unwrap_or(false)
            {
                m.temperature_series.pop_front();
            }
        }
    }

    pub fn snapshot_all(&self) -> Vec<Value> {
        let map = self.machines.lock();
        let mut ids: Vec<&String> = map.keys().collect();
        ids.sort();
        ids.into_iter()
            .map(|id| {
                let m = &map[id];
                json!({
                    "id": id,
                    "hardware": {
                        "configured": true,
                        "adapter": m.cfg.adapter,
                        "state": m.state,
                        "last_sample_at": m.last_sample_at.map(|ms| chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339()),
                        "current": m.current,
                        "series": m.series,
                        "temperature_state": m.temperature_state,
                        "temperature_at": m.temperature_at.map(|ms| chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339()),
                        "temperature_current": m.temperature_current,
                        "temperature_series": m.temperature_series,
                    }
                })
            })
            .collect()
    }
}

// ============================================================================
// 4. 15-Minute Slot Activity Timeline & 1-Hour Request/Token Ledger
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SlotSnapshot {
    pub slot: usize,
    pub state: &'static str,          // "idle" | "active" | "reserved"
    pub phase: Option<&'static str>,  // Some("prefill") | Some("decode") | None
}

#[derive(Debug, Clone, Serialize)]
struct SlotHistorySample {
    at: i64,
    slots: Vec<SlotSnapshot>,
}

pub struct SlotHistoryTracker {
    by_ring: Mutex<HashMap<String, VecDeque<SlotHistorySample>>>,
}

impl Default for SlotHistoryTracker {
    fn default() -> Self {
        Self {
            by_ring: Mutex::new(HashMap::new()),
        }
    }
}

impl SlotHistoryTracker {
    pub fn observe(&self, ring_id: &str, slots: Vec<SlotSnapshot>, now_ms: i64) {
        let mut map = self.by_ring.lock();
        let q = map.entry(ring_id.to_string()).or_default();
        if q.back().map(|last| last.slots == slots).unwrap_or(false) {
            return;
        }
        q.push_back(SlotHistorySample { at: now_ms, slots });
        let cutoff = now_ms - 900_000;
        while q.len() > 2 && q.get(1).map(|s| s.at <= cutoff).unwrap_or(false) {
            q.pop_front();
        }
    }

    pub fn snapshot(&self, now_ms: i64) -> Value {
        let map = self.by_ring.lock();
        let mut ring_ids: Vec<&String> = map.keys().collect();
        ring_ids.sort();
        let mut workers = Vec::with_capacity(ring_ids.len());
        for id in ring_ids {
            let q = &map[id];
            let mut by_slot: std::collections::BTreeMap<usize, Vec<Value>> =
                std::collections::BTreeMap::new();
            let mut last_state: HashMap<usize, (&'static str, Option<&'static str>)> =
                HashMap::new();
            for sample in q.iter() {
                for sl in &sample.slots {
                    let prev = last_state.get(&sl.slot).copied();
                    if prev != Some((sl.state, sl.phase)) {
                        last_state.insert(sl.slot, (sl.state, sl.phase));
                        by_slot.entry(sl.slot).or_default().push(json!({
                            "at": sample.at,
                            "state": sl.state,
                            "phase": sl.phase,
                        }));
                    }
                }
            }
            let slots: Vec<Value> = by_slot
                .into_iter()
                .map(|(slot_idx, samples)| {
                    json!({
                        "slot": slot_idx,
                        "samples": samples,
                    })
                })
                .collect();
            workers.push(json!({
                "id": id,
                "stale": false,
                "slots": slots,
            }));
        }
        json!({
            "schema": 1,
            "window_ms": 900_000,
            "generated_at": now_ms,
            "workers": workers,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletedTurnRow {
    pub at_ms: i64,
    pub request_id: String,
    pub ring_id: String,
    pub model_pool: String,
    pub session_short: Option<String>,
    pub prompt_tokens: Option<usize>,
    pub cached_tokens: Option<usize>,
    pub completion_tokens: Option<usize>,
    pub service_ms: f64,
    pub ttft_ms: Option<f64>,
    pub concurrency: usize,
    pub outcome: String,
}

#[derive(Debug, Clone, Default)]
pub struct RingHourWork {
    pub completed: usize,
    pub known_work: usize,
    pub tokens: u64,
    pub prompt_tokens: u64,
    pub cached_tokens: u64,
    pub completion_tokens: u64,
    pub cache_known: usize,
    pub cache_hit: Option<f64>,
    pub cache_health: &'static str,
}

pub struct RequestLedger {
    rows: Mutex<VecDeque<CompletedTurnRow>>,
    backing_file: Option<std::path::PathBuf>,
}

impl Default for RequestLedger {
    fn default() -> Self {
        Self {
            rows: Mutex::new(VecDeque::with_capacity(2048)),
            backing_file: None,
        }
    }
}

impl RequestLedger {
    pub fn with_backing_file(path: std::path::PathBuf) -> Self {
        let mut rows = VecDeque::with_capacity(2048);
        let cutoff = Utc::now().timestamp_millis() - 6 * 3600 * 1000;
        if let Ok(content) = std::fs::read_to_string(&path) {
            for line in content.lines() {
                if let Ok(row) = serde_json::from_str::<CompletedTurnRow>(line) {
                    if row.at_ms >= cutoff {
                        rows.push_back(row);
                    }
                }
            }
            while rows.len() > 4096 {
                rows.pop_front();
            }
        }
        Self {
            rows: Mutex::new(rows),
            backing_file: Some(path),
        }
    }

    pub fn record(&self, row: CompletedTurnRow) {
        let mut q = self.rows.lock();
        let cutoff = row.at_ms - 6 * 3600 * 1000;
        if let Some(ref p) = self.backing_file {
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(line) = serde_json::to_string(&row) {
                use std::io::Write;
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(p)
                {
                    let _ = writeln!(f, "{line}");
                }
            }
        }
        q.push_back(row);
        while q.front().map(|r| r.at_ms < cutoff).unwrap_or(false) || q.len() > 4096 {
            q.pop_front();
        }
    }

    pub fn recent_rows(&self, limit: usize) -> Vec<CompletedTurnRow> {
        let q = self.rows.lock();
        q.iter().rev().take(limit).cloned().collect()
    }

    pub fn hour_work_for_ring(
        &self,
        ring_id: &str,
        model_pool: Option<&str>,
        now_ms: i64,
    ) -> RingHourWork {
        let cutoff = now_ms - 3600 * 1000;
        let q = self.rows.lock();
        let mut w = RingHourWork {
            cache_health: "unknown",
            ..RingHourWork::default()
        };
        for r in q.iter().filter(|r| {
            r.ring_id == ring_id
                && r.at_ms >= cutoff
                && r.outcome == "complete"
                && model_pool.map(|mp| r.model_pool == mp).unwrap_or(true)
        }) {
            w.completed += 1;
            if let (Some(pt), Some(ct)) = (r.prompt_tokens, r.completion_tokens) {
                w.known_work += 1;
                w.prompt_tokens += pt as u64;
                w.completion_tokens += ct as u64;
                w.tokens += (pt + ct) as u64;
                if let Some(cached) = r.cached_tokens {
                    w.cache_known += 1;
                    w.cached_tokens += cached.min(pt) as u64;
                }
            }
        }
        if w.cache_known > 0 && w.prompt_tokens > 0 {
            let hit = (w.cached_tokens as f64) / (w.prompt_tokens as f64);
            w.cache_hit = Some(hit);
            w.cache_health = if hit >= 0.70 { "green" } else { "amber" };
        }
        w
    }

    pub fn normalized_decode_for_ring(
        &self,
        ring_id: &str,
        model_pool: Option<&str>,
        now_ms: i64,
    ) -> Value {
        let cutoff = now_ms - 3600 * 1000;
        let q = self.rows.lock();
        let mut b1 = Vec::new();
        let mut b23 = Vec::new();
        let mut b4 = Vec::new();
        for r in q.iter().filter(|r| {
            r.ring_id == ring_id
                && r.at_ms >= cutoff
                && r.outcome == "complete"
                && model_pool.map(|mp| r.model_pool == mp).unwrap_or(true)
        }) {
            let Some(ct) = r.completion_tokens.filter(|&c| c >= 16) else {
                continue;
            };
            // Skip non-streaming turns where ttft_ms was erroneously recorded equal to service_ms
            if let Some(ttft) = r.ttft_ms {
                if (r.service_ms - ttft) < 25.0 {
                    continue;
                }
            }
            let decode_ms = (r.service_ms - r.ttft_ms.unwrap_or(0.0)).max(50.0);
            let tps = (ct as f64) / (decode_ms / 1000.0);
            if !(1.0..=500.0).contains(&tps) {
                continue;
            }
            match r.concurrency {
                0 | 1 => b1.push(tps),
                2 | 3 => b23.push(tps),
                _ => b4.push(tps),
            }
        }
        let summarize = |id: &str, label: &str, mut vals: Vec<f64>| -> Value {
            vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            if vals.is_empty() {
                return json!({ "id": id, "label": label, "n": 0, "median_tps": null, "p90_tps": null });
            }
            let mid = vals[vals.len() / 2];
            let p90 = vals[((vals.len() * 9) / 10).min(vals.len() - 1)];
            json!({
                "id": id,
                "label": label,
                "n": vals.len(),
                "median_tps": mid,
                "p90_tps": p90,
            })
        };
        let total_samples = b1.len() + b23.len() + b4.len();
        json!({
            "id": ring_id,
            "window_ms": 3_600_000,
            "samples": total_samples,
            "buckets": [
                summarize("solo", "1 in flight", b1),
                summarize("mild", "2-3 in flight", b23),
                summarize("busy", "4+ in flight", b4),
            ]
        })
    }

    pub fn prefill_profile_for_ring(
        &self,
        ring_id: &str,
        model_pool: Option<&str>,
        now_ms: i64,
    ) -> Value {
        let window_ms: i64 = 6 * 3_600_000;
        let cutoff = now_ms - window_ms;
        let q = self.rows.lock();
        let specs: &[(&str, usize, usize)] = &[
            ("< 8k", 0, 8_000),
            ("8-32k", 8_000, 32_000),
            ("32-64k", 32_000, 64_000),
            ("64-128k", 64_000, 128_000),
            ("128-256k", 128_000, 256_000),
            ("256k+", 256_000, usize::MAX),
        ];

        let mut all_prompt = 0u64;
        let mut all_cached = 0u64;
        let mut all_ttfts = Vec::new();
        let mut buckets_out = Vec::new();

        let matching: Vec<&CompletedTurnRow> = q
            .iter()
            .filter(|r| {
                r.ring_id == ring_id
                    && r.at_ms >= cutoff
                    && r.outcome == "complete"
                    && model_pool.map(|mp| r.model_pool == mp).unwrap_or(true)
            })
            .collect();

        for &(label, lo, hi) in specs {
            let mut n = 0usize;
            let mut prompt_sum = 0u64;
            let mut cached_sum = 0u64;
            let mut computed_tok_sum = 0.0f64;
            let mut ttft_sec_sum = 0.0f64;
            let mut ttfts = Vec::new();

            for r in &matching {
                let Some(pt) = r.prompt_tokens else { continue };
                if pt < lo || pt >= hi {
                    continue;
                }
                n += 1;
                prompt_sum += pt as u64;
                all_prompt += pt as u64;
                let cached = r.cached_tokens.unwrap_or(0).min(pt);
                cached_sum += cached as u64;
                all_cached += cached as u64;
                if let Some(ttft_ms) = r.ttft_ms.filter(|t| {
                    t.is_finite() && *t > 1.0 && (r.service_ms - *t) >= 15.0
                }) {
                    ttfts.push(ttft_ms);
                    all_ttfts.push(ttft_ms);
                    computed_tok_sum += (pt.saturating_sub(cached)) as f64;
                    ttft_sec_sum += ttft_ms / 1000.0;
                }
            }
            if n == 0 {
                continue;
            }
            ttfts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let median_ttft = if ttfts.is_empty() {
                None
            } else {
                Some(ttfts[ttfts.len() / 2])
            };
            let cache_pct = if prompt_sum > 0 {
                Some(100.0 * (cached_sum as f64) / (prompt_sum as f64))
            } else {
                None
            };
            let computed_tps = if ttft_sec_sum > 0.0 && computed_tok_sum > 0.0 {
                Some(computed_tok_sum / ttft_sec_sum)
            } else {
                None
            };
            buckets_out.push(json!({
                "label": label,
                "n": n,
                "computed_tps": computed_tps,
                "cache_pct": cache_pct,
                "median_ttft_ms": median_ttft,
            }));
        }

        if buckets_out.is_empty() {
            return Value::Null;
        }
        all_ttfts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let overall_ttft = if all_ttfts.is_empty() {
            None
        } else {
            Some(all_ttfts[all_ttfts.len() / 2])
        };
        let overall_cache_pct = if all_prompt > 0 {
            Some(100.0 * (all_cached as f64) / (all_prompt as f64))
        } else {
            None
        };
        json!({
            "window_ms": window_ms,
            "requests": matching.len(),
            "cache_pct": overall_cache_pct,
            "median_ttft_ms": overall_ttft,
            "partial_history": false,
            "buckets": buckets_out,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_vllm_prometheus_and_dsg_hw_v3_accurately() {
        let prom = r#"
# HELP vllm:num_requests_running Number of requests in model execution batches.
vllm:num_requests_running{engine="0",model_name="deepseek-v4.1-flash-ultra"} 3.0
vllm:num_requests_waiting{engine="0",model_name="deepseek-v4.1-flash-ultra"} 0.0
vllm:kv_cache_usage_perc{engine="0",model_name="deepseek-v4.1-flash-ultra"} 0.125
vllm:generation_tokens_total{engine="0",model_name="deepseek-v4.1-flash-ultra"} 10000.0
vllm:request_generation_tokens_sum{engine="0"} 8000.0
vllm:request_decode_time_seconds_sum{engine="0"} 80.0
vllm:request_prefill_kv_computed_tokens_sum{engine="0"} 50000.0
vllm:request_prefill_time_seconds_sum{engine="0"} 10.0
"#;
        let s1 = parse_vllm_prometheus(prom, 10_000, None).unwrap();
        assert_eq!(s1.model_ids, vec!["deepseek-v4.1-flash-ultra"]);
        assert_eq!(s1.running, Some(3.0));
        assert_eq!(s1.kv_cache_usage, Some(0.125));
        assert_eq!(s1.decode_tps, Some(100.0));
        assert_eq!(s1.prefill_tps, Some(5000.0));

        let prom2 = prom.replace("10000.0", "10320.0");
        let s2 = parse_vllm_prometheus(&prom2, 12_000, Some(&s1)).unwrap();
        assert_eq!(s2.live_decode_tps, Some(160.0)); // 320 tokens / 2.0s

        let hw_line = "DSG_HW_V3|134217728,67108864|82.5,74.1,93,2145|960495616,105906176|58,64200,104800";
        let (hw, tp) = parse_dsg_hw_v3_line(hw_line, 12_000).unwrap();
        assert_eq!(hw.power_watts, Some(82.5));
        assert_eq!(hw.power_scope, "compute_module");
        assert_eq!(hw.clock_mhz, Some(2145.0));
        let tp = tp.unwrap();
        assert_eq!(tp.temperatures[0].celsius, 58.0);
        assert_eq!(tp.temperatures[1].celsius, 64.2);
        assert_eq!(tp.temperatures[1].critical_celsius, Some(104.8));
    }

    #[test]
    fn slot_history_and_normalized_buckets_match_ui_schema() {
        let tracker = SlotHistoryTracker::default();
        tracker.observe(
            "ds41f-ring2",
            vec![
                SlotSnapshot {
                    slot: 0,
                    state: "active",
                    phase: Some("decode"),
                },
                SlotSnapshot {
                    slot: 1,
                    state: "idle",
                    phase: None,
                },
            ],
            1000,
        );
        let snap = tracker.snapshot(2000);
        let workers = snap["workers"].as_array().expect("workers must be array");
        assert_eq!(workers.len(), 1);
        assert_eq!(workers[0]["id"], "ds41f-ring2");
        let slots = workers[0]["slots"].as_array().expect("slots must be array");
        assert_eq!(slots.len(), 2);
        assert_eq!(slots[0]["slot"], 0);
        assert_eq!(slots[0]["samples"][0]["phase"], "decode");

        let ledger = RequestLedger::default();
        let norm = ledger.normalized_decode_for_ring("ds41f-ring2", None, 2000);
        let ids: Vec<&str> = norm["buckets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["solo", "mild", "busy"]);
    }
}
