//! Opt-in "Serve Dashboard on Local Network" controller, physical-interface `Host:` fence,
//! scriptless API-key sign-in page, and `HttpOnly` session cookie store (`dsg_dash`).
//!
//! Adapted into `stargate-rs` from `@urbanarson`'s design (`Serve Dashboard on Local Network (opt-in)`):
//!   - Off by default (`127.0.0.1` bind). Missing state file = off; corrupt state file refuses to
//!     read or silently overwrite.
//!   - Hard gate: refuses to enable unless the gateway has a non-empty `api_key`.
//!   - Generalized DNS-rebinding `Host:` fence: widens from loopback strictly to the host's active,
//!     non-tunnel private IPv4 addresses (`Ipv4Addr::is_private()`, excluding `utun`, `tailscale`,
//!     `docker`, `bridge`, `awdl`, etc.), keeping `evil.example:30010` blocked (`403`).
//!   - Non-loopback browsers sign in once via a scriptless form (`POST /api/dashboard-login`),
//!     verified with constant-time SHA-256 comparison against `api_key`, and receive a 12-hour
//!     `HttpOnly; SameSite=Lax` opaque session cookie (`dsg_dash`) that never carries the key.
//!   - Disabling revokes LAN access immediately at request time (and clears active LAN sessions),
//!     even before a restart shrinks the listening socket back to loopback.

use crate::engine::CoreEngine;
use anyhow::{anyhow, bail, Context, Result};
use axum::http::{header, HeaderMap};
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use uuid::Uuid;

pub const DASHBOARD_SESSION_COOKIE: &str = "dsg_dash";
pub const DASHBOARD_SESSION_TTL_MS: i64 = 12 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardLanPersisted {
    pub schema: u32,
    pub enabled: bool,
}

pub fn dashboard_lan_file(state_file: &Path) -> PathBuf {
    state_file
        .parent()
        .unwrap_or_else(|| Path::new("./runtime"))
        .join("dashboard-lan.json")
}

pub fn dashboard_bind_addr(enabled: bool, port: u16) -> SocketAddr {
    if enabled {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port)
    } else {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
    }
}

pub fn read_dashboard_lan(path: &Path) -> Result<DashboardLanPersisted> {
    let raw = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DashboardLanPersisted {
                schema: 1,
                enabled: false,
            });
        }
        Err(_) => {
            bail!("Dashboard LAN state cannot be read; existing state must be preserved");
        }
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|_| anyhow!("Invalid dashboard LAN state; existing state must be preserved"))?;
    let schema = parsed.get("schema").and_then(Value::as_u64);
    let enabled = parsed.get("enabled").and_then(Value::as_bool);
    match (schema, enabled) {
        (Some(1), Some(en)) => Ok(DashboardLanPersisted {
            schema: 1,
            enabled: en,
        }),
        _ => bail!("Invalid dashboard LAN state; existing state must be preserved"),
    }
}

pub fn write_dashboard_lan(path: &Path, enabled: bool) -> Result<DashboardLanPersisted> {
    // Refuse to clobber an unreadable or corrupt existing state file.
    let _ = read_dashboard_lan(path)?;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)
        .with_context(|| format!("Failed to create directory {}", parent.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }

    let value = DashboardLanPersisted {
        schema: 1,
        enabled,
    };
    let payload = format!("{}\n", serde_json::to_string(&value)?);
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("dashboard-lan.json"),
        Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(payload.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res?;
    Ok(value)
}

pub fn is_excluded_interface(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    const EXCLUDED_PREFIXES: &[&str] = &[
        "lo",
        "utun",
        "tun",
        "tap",
        "tailscale",
        "docker",
        "veth",
        "awdl",
        "llw",
        "bridge",
        "gif",
        "stf",
        "stun",
        "ipsec",
        "firewall",
        "lladopt",
    ];
    EXCLUDED_PREFIXES
        .iter()
        .any(|pfx| lower == *pfx || lower.starts_with(pfx))
}

pub fn filter_private_lan_urls(port: u16, interfaces: &[(String, Ipv4Addr)]) -> Vec<String> {
    if port == 0 {
        return Vec::new();
    }
    let mut rows: Vec<(&str, Ipv4Addr)> = interfaces
        .iter()
        .filter(|(name, ip)| !is_excluded_interface(name) && ip.is_private() && !ip.is_loopback())
        .map(|(name, ip)| (name.as_str(), *ip))
        .collect();
    rows.sort_by(|(a_name, a_ip), (b_name, b_ip)| a_name.cmp(b_name).then_with(|| a_ip.cmp(b_ip)));
    let mut urls = Vec::new();
    for (_, ip) in rows {
        let u = format!("http://{ip}:{port}/");
        if !urls.contains(&u) {
            urls.push(u);
        }
    }
    urls
}

#[cfg(unix)]
pub fn discover_system_ipv4_interfaces() -> Vec<(String, Ipv4Addr)> {
    use std::ffi::CStr;
    let mut out = Vec::new();
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) != 0 || ifap.is_null() {
            return out;
        }
        let mut cur = ifap;
        while !cur.is_null() {
            let ifa = &*cur;
            let flags = ifa.ifa_flags as i32;
            let is_up = (flags & libc::IFF_UP) != 0;
            let is_loop = (flags & libc::IFF_LOOPBACK) != 0;
            if is_up && !is_loop && !ifa.ifa_addr.is_null() && !ifa.ifa_name.is_null() {
                if (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                    let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if let Ok(name) = CStr::from_ptr(ifa.ifa_name).to_str() {
                        out.push((name.to_string(), ip));
                    }
                }
            }
            cur = ifa.ifa_next;
        }
        libc::freeifaddrs(ifap);
    }
    out
}

#[cfg(not(unix))]
pub fn discover_system_ipv4_interfaces() -> Vec<(String, Ipv4Addr)> {
    Vec::new()
}

pub fn dashboard_lan_urls(port: u16) -> Vec<String> {
    let ifs = discover_system_ipv4_interfaces();
    filter_private_lan_urls(port, &ifs)
}

pub fn token_digest(key: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    h.finalize().into()
}

pub fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub fn dashboard_login_page() -> &'static str {
    concat!(
        "<!doctype html>\n",
        "<html lang=\"en\"><head><meta charset=\"utf-8\">",
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
        "<title>Star Gate sign-in</title></head>\n",
        "<body><h1>Star Gate dashboard</h1>\n",
        "<p>This dashboard is serving on the local network. Enter the gateway API key to start a session on this device.</p>\n",
        "<form method=\"post\" action=\"/api/dashboard-login\" enctype=\"application/x-www-form-urlencoded\">\n",
        "<label>API key <input type=\"password\" name=\"token\" autocomplete=\"current-password\" autofocus></label>\n",
        "<button type=\"submit\">Unlock dashboard</button>\n",
        "</form>\n</body></html>"
    )
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_form(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_login_form_token(body: &[u8]) -> String {
    let text = std::str::from_utf8(body).unwrap_or("");
    for pair in text.split('&') {
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        if percent_decode_form(k) == "token" {
            return percent_decode_form(v);
        }
    }
    String::new()
}

pub fn extract_session_cookie(cookie_header: Option<&str>) -> Option<String> {
    let raw = cookie_header?;
    let prefix = format!("{DASHBOARD_SESSION_COOKIE}=");
    for part in raw.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix(&prefix) {
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

pub struct DashboardSessionStore {
    ttl_ms: i64,
    sessions: Mutex<HashMap<String, i64>>,
}

impl DashboardSessionStore {
    pub fn new(ttl_ms: i64) -> Self {
        Self {
            ttl_ms: ttl_ms.max(1),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn issue_at(&self, now_ms: i64) -> String {
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        self.sessions.lock().insert(token.clone(), now_ms + self.ttl_ms);
        token
    }

    pub fn issue(&self) -> String {
        self.issue_at(Utc::now().timestamp_millis())
    }

    pub fn validate_at(&self, cookie: Option<&str>, now_ms: i64) -> bool {
        let Some(tok) = cookie else {
            return false;
        };
        let mut map = self.sessions.lock();
        match map.get(tok).copied() {
            Some(exp) if now_ms < exp => true,
            Some(_) => {
                map.remove(tok);
                false
            }
            None => false,
        }
    }

    pub fn validate(&self, cookie: Option<&str>) -> bool {
        self.validate_at(cookie, Utc::now().timestamp_millis())
    }

    pub fn prune_at(&self, now_ms: i64) {
        self.sessions.lock().retain(|_, exp| now_ms < *exp);
    }

    pub fn prune(&self) {
        self.prune_at(Utc::now().timestamp_millis());
    }

    pub fn clear(&self) {
        self.sessions.lock().clear();
    }
}

pub struct DashboardLanController {
    state_file: PathBuf,
    port: u16,
    api_key_digest: Option<[u8; 32]>,
    stored_enabled: AtomicBool,
    bound_wildcard: AtomicBool,
    pub sessions: DashboardSessionStore,
    override_interfaces: Mutex<Option<Vec<(String, Ipv4Addr)>>>,
}

impl DashboardLanController {
    pub fn from_engine(engine: &Arc<CoreEngine>) -> Arc<Self> {
        let state_file = dashboard_lan_file(&engine.cfg.state_file);
        let initial_enabled = read_dashboard_lan(&state_file)
            .map(|s| s.enabled)
            .unwrap_or(false);
        let trimmed_key = engine.cfg.api_key.trim();
        let api_key_digest = if trimmed_key.is_empty() {
            None
        } else {
            Some(token_digest(trimmed_key))
        };
        let active_at_boot = initial_enabled && api_key_digest.is_some();
        Arc::new(Self {
            state_file,
            port: engine.cfg.dashboard_port,
            api_key_digest,
            stored_enabled: AtomicBool::new(initial_enabled),
            bound_wildcard: AtomicBool::new(active_at_boot),
            sessions: DashboardSessionStore::new(DASHBOARD_SESSION_TTL_MS),
            override_interfaces: Mutex::new(None),
        })
    }

    pub fn set_bound_wildcard(&self, is_wildcard: bool) {
        self.bound_wildcard.store(is_wildcard, Ordering::SeqCst);
    }

    pub fn set_override_interfaces(&self, ifs: Option<Vec<(String, Ipv4Addr)>>) {
        *self.override_interfaces.lock() = ifs;
    }

    pub fn has_api_key(&self) -> bool {
        self.api_key_digest.is_some()
    }

    pub fn startup_bind_addr(&self) -> SocketAddr {
        let want_lan = self.stored_enabled.load(Ordering::SeqCst) && self.has_api_key();
        dashboard_bind_addr(want_lan, self.port)
    }

    pub fn is_enabled(&self) -> bool {
        self.stored_enabled.load(Ordering::SeqCst)
    }

    /// Whether the HTTP handler currently permits authenticated LAN requests.
    /// Turning the switch off revokes LAN access immediately even before socket rebind.
    pub fn is_serving(&self) -> bool {
        self.is_enabled() && self.has_api_key() && self.bound_wildcard.load(Ordering::SeqCst)
    }

    pub fn active_urls(&self) -> Vec<String> {
        let ov = self.override_interfaces.lock().clone();
        match ov {
            Some(ifs) => filter_private_lan_urls(self.port, &ifs),
            None => dashboard_lan_urls(self.port),
        }
    }

    pub fn allowed_lan_hosts(&self) -> Vec<String> {
        self.active_urls()
            .into_iter()
            .filter_map(|u| {
                u.strip_prefix("http://")
                    .and_then(|rest| rest.strip_suffix('/'))
                    .map(String::from)
            })
            .collect()
    }

    pub fn status_json(&self, csrf_token: &str) -> Value {
        let enabled = self.is_enabled();
        let has_key = self.has_api_key();
        let serving = self.is_serving();
        let restart_required = enabled && has_key && !self.bound_wildcard.load(Ordering::SeqCst);
        let urls = if enabled && has_key {
            self.active_urls()
        } else {
            Vec::new()
        };
        json!({
            "available": true,
            "has_api_key": has_key,
            "enabled": enabled,
            "serving": serving,
            "restart_required": restart_required,
            "urls": urls,
            "csrf_token": csrf_token,
        })
    }

    pub fn set_enabled(&self, enabled: bool, csrf_token: &str) -> Result<Value> {
        write_dashboard_lan(&self.state_file, enabled)?;
        self.stored_enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            self.sessions.clear();
        }
        Ok(self.status_json(csrf_token))
    }

    pub fn verify_api_key(&self, supplied: &str) -> bool {
        let Some(ref expected) = self.api_key_digest else {
            return false;
        };
        if supplied.is_empty() {
            return false;
        }
        let got = token_digest(supplied);
        constant_time_eq_32(&got, expected)
    }

    pub fn validate_request_session(&self, headers: &HeaderMap) -> bool {
        let cookie_hdr = headers.get(header::COOKIE).and_then(|v| v.to_str().ok());
        let tok = extract_session_cookie(cookie_hdr);
        if self.sessions.validate(tok.as_deref()) {
            true
        } else {
            self.sessions.prune();
            false
        }
    }
}
