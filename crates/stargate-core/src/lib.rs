#![recursion_limit = "256"]

pub mod config;
pub mod dashboard;
pub mod dashboard_lan;
pub mod engine;
pub mod telemetry;

#[cfg(test)]
mod tests {
    use crate::config::{RingWorkerDefinition, StargateConfig};
    use crate::dashboard::{dashboard_router, DashboardServerState};
    use crate::engine::{control_socket_router, core_http_router, CoreEngine};
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use serde_json::{json, Value};
    use stargate_router::protocol::{KvGateSettings, LongChatSettings};
    use stargate_router::TransplantConfig;
    use stargate_types::{RecipePersona, RingTopology, DISPATCH_HEADER, MODEL_ROUTE_HEADER};
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;
    use tower::ServiceExt;

    fn test_two_ring_config(tmp: &std::path::Path) -> StargateConfig {
        let rings = vec![
            RingWorkerDefinition {
                id: "ds41f-ring2".into(),
                label: "Ring 2".into(),
                shape: "tp4-ring".into(),
                topology: RingTopology::Tp4Ring,
                url: "http://127.0.0.1:18092".into(),
                ssh: None,
                remote_port: None,
                primary_rank: 0,
                soft_decode_slots: 4,
                max_concurrent_requests: 16,
                context_length: 1_048_576,
                kv_gate: KvGateSettings {
                    enabled: true,
                    pool_tokens: Some(18_048_960),
                    output_reserve_tokens: Some(65_536),
                    peer_slots: Some(31),
                    output_discount: Some(0.65),
                },
                long_chat: LongChatSettings {
                    enabled: true,
                    min_prompt_tokens: 64_000,
                    slots: 4,
                },
                physical_machines: vec![
                    "spark1".into(),
                    "spark2".into(),
                    "spark7".into(),
                    "spark3".into(),
                ],
            },
            RingWorkerDefinition {
                id: "ds41f-ring".into(),
                label: "Ring 1".into(),
                shape: "tp3-triangle".into(),
                topology: RingTopology::Tp3Triangle,
                url: "http://127.0.0.1:18091".into(),
                ssh: None,
                remote_port: None,
                primary_rank: 1,
                soft_decode_slots: 2,
                max_concurrent_requests: 8,
                context_length: 1_048_576,
                kv_gate: KvGateSettings {
                    enabled: true,
                    pool_tokens: Some(5_366_846),
                    output_reserve_tokens: Some(65_536),
                    peer_slots: Some(15),
                    output_discount: Some(0.65),
                },
                long_chat: LongChatSettings {
                    enabled: true,
                    min_prompt_tokens: 64_000,
                    slots: 4,
                },
                physical_machines: vec!["spark4".into(), "spark5".into(), "spark6".into()],
            },
        ];

        StargateConfig {
            door_host: "127.0.0.1".into(),
            door_port: 30000,
            core_port: 30001,
            dashboard_port: 30010,
            studio_port: 30020,
            api_key: "none".into(),
            default_model: "PoolModel".into(),
            pool_context_length: 524_288,
            state_file: tmp.join("affinity.json"),
            rings_file: tmp.join("rings.json"),
            control_socket: tmp.join("control.sock"),
            door_control_socket: tmp.join("continuity-door.sock"),
            ui_assets_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui"),
            genie_priority_key: None,
            conversation_turns: 5,
            conversation_turn_idle_ms: 2000,
            request_timeout_ms: 60_000,
            queue_timeout_ms: 30_000,
            first_byte_timeout_ms: 30_000,
            stream_idle_timeout_ms: 30_000,
            max_inference_body_bytes: 16 * 1024 * 1024,
            max_queued_per_node: 32,
            health_timeout_ms: 5000,
            clock_ceiling_mhz: Some(2200),
            hardware_interval_ms: 15_000,
            hardware_enabled: false,
            hardware_workers: vec![],
            transplant: TransplantConfig::default(),
            rings,
            persona_catalog: vec![
                RecipePersona::nemochonk(&RingTopology::Tp3Triangle, None),
                RecipePersona::ds41f_ultra(&RingTopology::Tp4Ring),
            ],
            raw_rings_metadata: json!({
                "schema": 1,
                "recipe": {
                    "display_name": "DeepSeek-V4.1-Flash-1214 · TinyERC5 Ultra"
                },
                "rings": [
                    { "id": "ds41f-ring", "label": "Ring 1", "shape": "tp3-triangle", "head": "gx10-4417", "nodes": [] },
                    { "id": "ds41f-ring2", "label": "Ring 2", "shape": "tp4-ring", "head": "spark1", "nodes": [] }
                ]
            }),
        }
    }

    #[tokio::test]
    async fn multi_persona_nemochonk_on_tp3_and_ds41f_on_tp4_work_end_to_end_across_core_control_and_dashboard() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_two_ring_config(tmp.path());
        let eng = CoreEngine::new(cfg).unwrap();

        // Mark both rings healthy initially serving TinyERC5
        for r in &eng.rings {
            r.healthy.store(true, Ordering::Relaxed);
        }

        let ctl = control_socket_router(eng.clone());
        let core = core_http_router(eng.clone());
        let dash = dashboard_router(DashboardServerState::new(
            eng.clone(),
            &eng.cfg.ui_assets_dir,
        ));

        // 1. Verify `control.sock` rejects Authorization header on non-agent route with 403!
        let bad_auth = ctl
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/workers")
                    .header("authorization", "Bearer secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_auth.status(), StatusCode::FORBIDDEN);

        // 2. Switch TP3 Ring 1 (`ds41f-ring`) to `nemochonk-tp3` via `POST /set-worker-persona`!
        let switch_res = ctl
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/set-worker-persona")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"id":"ds41f-ring","persona":"nemochonk-tp3","upstream_model":"nemochonk-tp3-v1"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(switch_res.status(), StatusCode::OK);

        // 3. Aggregated `GET /v1/models` exposes BOTH `PoolModel`/`deepseek-v4.1-flash-ultra` AND `NemoChonkFlash`!
        let models_res = core
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/models")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(models_res.status(), StatusCode::OK);
        let models_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(models_res.into_body(), 65_536)
                .await
                .unwrap(),
        )
        .unwrap();
        let ids: Vec<&str> = models_json["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert!(ids.contains(&"PoolModel"));
        assert!(ids.contains(&"deepseek-v4.1-flash-ultra"));
        assert!(ids.contains(&"NemoChonkFlash"));
        assert!(ids.contains(&"nemochonk-tp3-v1"));

        // 4. `x-dsg-model: NemoChonkFlash` filters `/v1/models` strictly to NemoChonkFlash!
        let nc_models_res = core
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/models")
                    .header(MODEL_ROUTE_HEADER, "NemoChonkFlash")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let nc_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(nc_models_res.into_body(), 65_536)
                .await
                .unwrap(),
        )
        .unwrap();
        let nc_ids: Vec<&str> = nc_json["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert!(!nc_ids.contains(&"PoolModel"));
        assert!(nc_ids.contains(&"NemoChonkFlash"));

        // 5. Impossible 5.5M-token KV request targeting `NemoChonkFlash` TP3 (KV pool 5.36M) is rejected on `ds41f-ring`
        //    with `400 kv_cannot_fit` + `x-dsg-dispatch-state: not_dispatched` (proving routing hit TP3 NemoChonkFlash, NOT TP4 18M!).
        let prompt_1m_chars = "x".repeat(1_000_000); // ~275k prompt tokens + 5.2M max_tokens > 5.36M TP3 KV pool (would fit 18M TP4 if leaked!)
        let kv_res = core
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/chat/completions")
                    .header("content-type", "application/json")
                    .body(Body::from(format!(
                        r#"{{"model":"NemoChonkFlash","max_tokens":5200000,"messages":[{{"role":"user","content":"{prompt_1m_chars}"}}]}}"#
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(kv_res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(kv_res.headers()[DISPATCH_HEADER], "not_dispatched");
        let kv_err: Value = serde_json::from_slice(
            &axum::body::to_bytes(kv_res.into_body(), 65_536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(kv_err["error"]["code"], "kv_cannot_fit");
        assert_eq!(kv_err["error"]["continuity"]["node"], "ds41f-ring");

        // 6. Dashboard `/api/status` enforces loopback Host check AND renders side-by-side
        //    `"tp3-triangle · NemoChonk"` + `"tp4-ring · TinyERC5 Ultra"` on the Rings Console!
        let forbidden_dash = dash
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/status")
                    .header("host", "evil.example.com")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(forbidden_dash.status(), StatusCode::FORBIDDEN);

        let dash_res = dash
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/status")
                    .header("host", "127.0.0.1:30010")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dash_res.status(), StatusCode::OK);
        let dash_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(dash_res.into_body(), 262_144)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            dash_json["ring_console"]["rings"][0]["shape"],
            "tp3-triangle · NemoChonkFlash"
        );
        assert_eq!(
            dash_json["ring_console"]["rings"][1]["shape"],
            "tp4-ring · TinyERC5 Ultra"
        );
        assert!(dash_json["ring_console"]["recipe"]["display_name"]
            .as_str()
            .unwrap()
            .contains("NemoChonkFlash"));
    }

    #[tokio::test]
    async fn opt_in_dashboard_lan_serving_enforces_api_key_login_host_fence_and_instant_disable() {
        use crate::dashboard_lan::{
            dashboard_bind_addr, dashboard_login_page, extract_session_cookie,
            filter_private_lan_urls, parse_login_form_token, read_dashboard_lan,
            write_dashboard_lan, DashboardSessionStore, DASHBOARD_SESSION_COOKIE,
        };
        use axum::extract::ConnectInfo;
        use std::net::{IpAddr, Ipv4Addr, SocketAddr};

        let tmp = tempfile::tempdir().unwrap();

        // 1. State file default, corruption protection, atomic persistence & 0600 permissions
        let state_path = tmp.path().join("lan-test").join("dashboard-lan.json");
        let def = read_dashboard_lan(&state_path).unwrap();
        assert_eq!(def.schema, 1);
        assert!(!def.enabled);
        let written = write_dashboard_lan(&state_path, true).unwrap();
        assert!(written.enabled);
        assert!(read_dashboard_lan(&state_path).unwrap().enabled);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&state_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let corrupt_path = tmp.path().join("corrupt-lan.json");
        std::fs::write(&corrupt_path, b"{not-json").unwrap();
        assert!(read_dashboard_lan(&corrupt_path).is_err());
        assert!(write_dashboard_lan(&corrupt_path, false).is_err());
        assert_eq!(std::fs::read(&corrupt_path).unwrap(), b"{not-json");

        // 2. Bind matrix & physical private IPv4 interface filtering (tunnel/virtual excluded)
        assert_eq!(
            dashboard_bind_addr(false, 30010),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 30010)
        );
        assert_eq!(
            dashboard_bind_addr(true, 30010),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 30010)
        );
        let lan_ip = Ipv4Addr::new(192, 168, 10, 42);
        let vpn_ip = Ipv4Addr::new(10, 88, 0, 5);
        let pub_ip = Ipv4Addr::new(93, 184, 216, 34);
        let urls = filter_private_lan_urls(
            30010,
            &[
                ("utun4".into(), vpn_ip),
                ("tailscale0".into(), vpn_ip),
                ("docker0".into(), Ipv4Addr::new(172, 17, 0, 1)),
                ("awdl0".into(), lan_ip),
                ("en0".into(), lan_ip),
                ("en1".into(), pub_ip),
                ("lo0".into(), Ipv4Addr::LOCALHOST),
            ],
        );
        assert_eq!(urls, vec![format!("http://{lan_ip}:30010/")]);

        // 3. Sign-in page safety (no scripts, no secrets), form parser, and session TTL expiry
        let page = dashboard_login_page();
        assert!(page.contains("/api/dashboard-login") && page.contains("type=\"password\""));
        assert!(!page.to_ascii_lowercase().contains("<script"));
        assert_eq!(
            parse_login_form_token(b"other=1&token=test%2Bkey%21"),
            "test+key!"
        );
        assert_eq!(
            extract_session_cookie(Some("a=1; dsg_dash=tok123; b=2")).as_deref(),
            Some("tok123")
        );
        let store = DashboardSessionStore::new(25);
        let issued = store.issue_at(1_000);
        assert!(store.validate_at(Some(&issued), 1_010));
        assert!(!store.validate_at(Some(&issued), 1_030));

        // 4. Hard gate: gateway without an api_key refuses enabling LAN dashboard (409)
        let mut no_key_cfg = test_two_ring_config(tmp.path());
        no_key_cfg.api_key = String::new();
        no_key_cfg.state_file = tmp.path().join("nokey-rt").join("state.json");
        let no_key_eng = CoreEngine::new(no_key_cfg).unwrap();
        let no_key_st = DashboardServerState::new(no_key_eng, tmp.path());
        let no_key_app = dashboard_router(no_key_st.clone());
        let nk_res = no_key_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/dashboard-lan")
                    .header("host", "127.0.0.1:30010")
                    .header("origin", "http://127.0.0.1:30010")
                    .header("content-type", "application/json")
                    .header("x-dsg-csrf", &no_key_st.csrf_token)
                    .body(Body::from(r#"{"enabled":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(nk_res.status(), StatusCode::CONFLICT);

        // 5. Full end-to-end LAN flow: loopback unchanged -> CSRF required -> LAN 403 while off ->
        //    enable -> LAN 401 login page -> wrong key 401 -> right key 303 + HttpOnly cookie ->
        //    signed-in 200 -> DNS-rebinding 403 -> Host:127.0.0.1 peer-spoof 403 -> disable 403s immediately!
        let mut cfg = test_two_ring_config(tmp.path());
        cfg.api_key = "lan-secret-key".into();
        cfg.state_file = tmp.path().join("rt").join("state.json");
        let ui_dir = tmp.path().join("ui");
        std::fs::create_dir_all(&ui_dir).unwrap();
        std::fs::write(ui_dir.join("index.html"), b"<html>Rings Console</html>").unwrap();

        let eng = CoreEngine::new(cfg).unwrap();
        let st = DashboardServerState::new(eng, &ui_dir);
        st.lan
            .set_override_interfaces(Some(vec![("en0".into(), lan_ip)]));
        st.lan.set_bound_wildcard(true);
        let app = dashboard_router(st.clone());
        let lan_host = format!("{lan_ip}:30010");
        let remote_peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 10, 99)), 54321);

        // Loopback keeps location-based trust without any cookie
        let lb_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/")
                    .header("host", "127.0.0.1:30010")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(lb_ok.status(), StatusCode::OK);

        // Toggle without CSRF is refused
        let no_csrf = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/dashboard-lan")
                    .header("host", "127.0.0.1:30010")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"enabled":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(no_csrf.status(), StatusCode::FORBIDDEN);

        // LAN request is refused (403) while serving is off
        let mut off_req = Request::builder()
            .method("GET")
            .uri("/")
            .header("host", &lan_host)
            .body(Body::empty())
            .unwrap();
        off_req.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(off_req).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Enable LAN serving via loopback Settings POST
        let en_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/dashboard-lan")
                    .header("host", "127.0.0.1:30010")
                    .header("origin", "http://127.0.0.1:30010")
                    .header("content-type", "application/json")
                    .header("x-dsg-csrf", &st.csrf_token)
                    .body(Body::from(r#"{"enabled":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(en_res.status(), StatusCode::OK);

        // Remote LAN peer spoofing `Host: 127.0.0.1:30010` is blocked (403)!
        let mut spoof_req = Request::builder()
            .method("GET")
            .uri("/api/status")
            .header("host", "127.0.0.1:30010")
            .body(Body::empty())
            .unwrap();
        spoof_req.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(spoof_req).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Unauthenticated LAN browser sees 401 sign-in page on `/` and 401 on `/api/status`
        let mut gate_req = Request::builder()
            .method("GET")
            .uri("/")
            .header("host", &lan_host)
            .body(Body::empty())
            .unwrap();
        gate_req.extensions_mut().insert(ConnectInfo(remote_peer));
        let gate_res = app.clone().oneshot(gate_req).await.unwrap();
        assert_eq!(gate_res.status(), StatusCode::UNAUTHORIZED);
        let gate_html = String::from_utf8(
            axum::body::to_bytes(gate_res.into_body(), 16_384)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(gate_html.contains("/api/dashboard-login"));

        let mut api_unauth = Request::builder()
            .method("GET")
            .uri("/api/status")
            .header("host", &lan_host)
            .body(Body::empty())
            .unwrap();
        api_unauth.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(api_unauth).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        // Wrong key -> 401
        let mut bad_login = Request::builder()
            .method("POST")
            .uri("/api/dashboard-login")
            .header("host", &lan_host)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from("token=wrong-key"))
            .unwrap();
        bad_login.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(bad_login).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        // Right key -> 303 + HttpOnly; SameSite=Lax cookie never containing the raw api_key
        let mut good_login = Request::builder()
            .method("POST")
            .uri("/api/dashboard-login")
            .header("host", &lan_host)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from("token=lan-secret-key"))
            .unwrap();
        good_login.extensions_mut().insert(ConnectInfo(remote_peer));
        let login_res = app.clone().oneshot(good_login).await.unwrap();
        assert_eq!(login_res.status(), StatusCode::SEE_OTHER);
        let set_cookie = login_res.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .to_string();
        assert!(set_cookie.starts_with(&format!("{DASHBOARD_SESSION_COOKIE}=")));
        assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Lax"));
        assert!(!set_cookie.contains("lan-secret-key"));
        let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

        // Signed-in LAN browser reaches `/` and `/api/status` (200)
        let mut authed_req = Request::builder()
            .method("GET")
            .uri("/")
            .header("host", &lan_host)
            .header("cookie", &cookie_pair)
            .body(Body::empty())
            .unwrap();
        authed_req.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(authed_req).await.unwrap().status(),
            StatusCode::OK
        );

        // DNS rebinding (`evil.example:30010`) stays 403 even with a valid session cookie!
        let mut rebind_req = Request::builder()
            .method("GET")
            .uri("/")
            .header("host", "evil.example:30010")
            .header("cookie", &cookie_pair)
            .body(Body::empty())
            .unwrap();
        rebind_req.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.clone().oneshot(rebind_req).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Flipping the toggle OFF immediately revokes LAN access (403) before restart!
        let dis_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/dashboard-lan")
                    .header("host", "127.0.0.1:30010")
                    .header("origin", "http://127.0.0.1:30010")
                    .header("content-type", "application/json")
                    .header("x-dsg-csrf", &st.csrf_token)
                    .body(Body::from(r#"{"enabled":false}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dis_res.status(), StatusCode::OK);

        let mut after_off = Request::builder()
            .method("GET")
            .uri("/")
            .header("host", &lan_host)
            .header("cookie", &cookie_pair)
            .body(Body::empty())
            .unwrap();
        after_off.extensions_mut().insert(ConnectInfo(remote_peer));
        assert_eq!(
            app.oneshot(after_off).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
}
