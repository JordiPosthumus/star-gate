#![recursion_limit = "256"]

pub mod config;
pub mod dashboard;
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
}
