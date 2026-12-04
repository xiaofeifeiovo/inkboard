//! Shell tests. The IPC tests drive the real command table through Tauri's mock runtime with the
//! exact command names and camelCase argument objects `web/src/platform/tauriAdapter.ts` sends, so
//! a renamed command or argument fails here instead of in the webview.

use super::*;
use crate::keychain::MemorySecretStore;
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindow, WebviewWindowBuilder,
};

const MOCK_AGENT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../crates/sumink-acp/tests/fixtures/mock_agent.py"
);
/// Legacy `.inkboard` regression sample; reading it also covers backward compatibility.
const SAMPLE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../test/test.inkboard"
);

fn test_state() -> AppState {
    AppState::new(Arc::new(MemorySecretStore::default()))
}

fn mock_app() -> (tauri::App<MockRuntime>, WebviewWindow<MockRuntime>) {
    let app = register(mock_builder(), test_state())
        .build(mock_context(noop_assets()))
        .expect("mock app builds");
    let window = WebviewWindowBuilder::new(&app, MAIN_WINDOW, Default::default())
        .build()
        .expect("mock window builds");
    (app, window)
}

/// `invoke(cmd, args)` as the webview does it.
fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            // The app's own origin (`tauri://localhost`; `http://tauri.localhost` on Windows/Android).
            url: if cfg!(any(windows, target_os = "android")) {
                "http://tauri.localhost/"
            } else {
                "tauri://localhost/"
            }
            .parse()
            .unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize::<Value>().expect("JSON response"))
}

fn python_target() -> Option<Value> {
    Path::new("/usr/bin/python3")
        .exists()
        .then(|| json!({ "command": "/usr/bin/python3", "arguments": MOCK_AGENT }))
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "sumink-desktop-ipc-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

// MARK: - Plain state

#[test]
fn platform_info_matches_host() {
    let info = platform_info();
    assert!(!info.is_mobile);
    assert!(info.supports_acp && info.supports_bridge_server && info.supports_keychain);
    #[cfg(target_os = "macos")]
    assert_eq!(info.platform, "macos");
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        json!({
            "platform": info.platform,
            "isMobile": false,
            "supportsAcp": true,
            "supportsKeychain": true,
            "supportsBridgeServer": true
        })
    );
}

#[test]
fn pending_open_files_queue_then_events() {
    let state = test_state();
    assert!(state
        .receive_open_files(vec!["/a.sumink".into()])
        .is_empty());
    assert!(state
        .receive_open_files(vec!["/b.sumink".into()])
        .is_empty());
    assert_eq!(
        state.take_pending_open_files(),
        vec!["/a.sumink", "/b.sumink"]
    );
    assert!(state.take_pending_open_files().is_empty());
    // Once the frontend has drained the queue, opens are handed back for emitting instead.
    assert_eq!(
        state.receive_open_files(vec!["/c.sumink".into()]),
        vec!["/c.sumink"]
    );
    assert!(state.take_pending_open_files().is_empty());
}

#[test]
fn board_paths_from_cli_args() {
    let dir = scratch("args");
    std::fs::write(dir.join("笔记.sumink"), "{}").unwrap();
    // Backward compatibility: legacy `.inkboard` boards passed on the command line still open.
    std::fs::write(dir.join("旧笔记.inkboard"), "{}").unwrap();
    std::fs::write(dir.join("notes.md"), "").unwrap();
    let paths = board_paths_from_args(
        [
            "--flag",
            "笔记.sumink",
            "notes.md",
            "旧笔记.inkboard",
            "missing.sumink",
            "missing.inkboard",
            "-psn_0_123",
        ],
        &dir,
    );
    assert_eq!(
        paths,
        vec![
            dir.join("笔记.sumink").to_string_lossy().into_owned(),
            dir.join("旧笔记.inkboard").to_string_lossy().into_owned(),
        ]
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn bridge_lifecycle_on_ephemeral_port() {
    let state = test_state();
    assert!(!state.bridge_status().await.running);
    let status = state
        .bridge_start(sumink_bridge::BridgeStartRequest {
            port: 0,
            lan: false,
            token: Some("test-token".into()),
        })
        .await
        .unwrap();
    assert!(status.running && status.bind_address.starts_with("127.0.0.1:"));
    assert_eq!(status.token, "test-token");
    assert_eq!(state.bridge_status().await.local_url, status.local_url);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let health: Value = client
        .get(format!("{}/health", status.local_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    let denied = client
        .get(format!("{}/v1/presets", status.local_url))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 401);
    let presets: Value = client
        .get(format!("{}/v1/presets", status.local_url))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids: Vec<_> = presets["presets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["acp.antigravity", "acp.claude-code", "acp.codex"]);

    // Restarting replaces the old server (fresh token) instead of failing on a busy slot.
    let restarted = state
        .bridge_start(sumink_bridge::BridgeStartRequest {
            port: 0,
            lan: false,
            token: None,
        })
        .await
        .unwrap();
    assert_eq!(restarted.token.len(), 64);
    assert!(
        client
            .get(format!("{}/health", status.local_url))
            .send()
            .await
            .is_err()
            || status.local_url == restarted.local_url
    );

    let stopped = state.bridge_stop().await;
    assert!(!stopped.running && stopped.token.is_empty());
    assert!(client
        .get(format!("{}/health", restarted.local_url))
        .send()
        .await
        .is_err());
    assert!(!state.bridge_status().await.running);
    state.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn acp_pool_against_mock_agent_and_clean_shutdown() {
    let Some(_) = python_target() else { return };
    let state = test_state();
    let target = sumink_acp::AcpTargetRequest {
        command: "/usr/bin/python3".into(),
        arguments: MOCK_AGENT.into(),
    };
    let catalog = state.acp_pool.catalog(target.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "alpha");
    let reply = state
        .acp_pool
        .send(sumink_acp::AcpSendRequest {
            command: target.command.clone(),
            arguments: target.arguments.clone(),
            model: "alpha".into(),
            thought_level: "high".into(),
            parts: vec![sumink_acp::PromptPart::Text { text: "hi".into() }],
        })
        .await
        .unwrap();
    assert!(
        reply.contains("model=alpha level=high images=0 permission=no"),
        "{reply}"
    );
    state.shutdown().await;
    // The agent is gone: a closed conversation id is unknown and the pool restarts on demand.
    assert!(state
        .acp_pool
        .send_conversation("nope", vec![])
        .await
        .is_err());
}

// MARK: - IPC (mock runtime, exact adapter command + argument names)

#[test]
fn ipc_platform_keychain_and_pending_files() {
    let (app, window) = mock_app();
    let info = invoke(&window, "platform_info", json!({})).unwrap();
    assert_eq!(info["isMobile"], false);
    assert_eq!(info["supportsAcp"], true);

    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(
            &window,
            "keychain_set",
            json!({ "account": "provider:p1", "secret": "sk-1" })
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        json!("sk-1")
    );
    invoke(
        &window,
        "keychain_delete",
        json!({ "account": "provider:p1" }),
    )
    .unwrap();
    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        Value::Null
    );
    // Wrong argument name → rejected (proves the names are checked).
    assert!(invoke(&window, "keychain_get", json!({ "key": "provider:p1" })).is_err());

    app.state::<AppState>()
        .receive_open_files(vec!["/x/草稿.sumink".into()]);
    assert_eq!(
        invoke(&window, "take_pending_open_files", json!({})).unwrap(),
        json!(["/x/草稿.sumink"])
    );
    assert_eq!(
        invoke(&window, "take_pending_open_files", json!({})).unwrap(),
        json!([])
    );
}

#[test]
fn ipc_files_and_native_pdf() {
    let (_app, window) = mock_app();
    let dir = scratch("files");
    let board = dir.join("多元 统计.sumink");
    std::fs::write(&board, r#"{"version":2,"strokes":[]}"#).unwrap();

    let read = invoke(&window, "file_read_path", json!({ "path": board })).unwrap();
    assert_eq!(read["name"], "多元 统计.sumink");
    assert_eq!(read["content"], r#"{"version":2,"strokes":[]}"#);

    // Backward compatibility: a legacy `.inkboard` board reads through the same command.
    let legacy = dir.join("旧 白板.inkboard");
    std::fs::write(&legacy, r#"{"version":1,"strokes":[]}"#).unwrap();
    let read = invoke(&window, "file_read_path", json!({ "path": legacy })).unwrap();
    assert_eq!(read["name"], "旧 白板.inkboard");
    assert_eq!(read["content"], r#"{"version":1,"strokes":[]}"#);

    let md = invoke(
        &window,
        "file_save_sibling_markdown",
        json!({ "boardPath": board, "content": "# 转写" }),
    )
    .unwrap();
    assert_eq!(md["name"], "多元 统计.md");
    assert_eq!(
        std::fs::read_to_string(dir.join("多元 统计.md")).unwrap(),
        "# 转写"
    );

    // `file_save_text` with a known path writes in place (no dialog) — the adapter's ⌘S path.
    let saved = invoke(
        &window,
        "file_save_text",
        json!({ "path": board, "suggestedName": "x.sumink", "filterName": "Sumink", "extensions": ["sumink"], "content": "{}" }),
    )
    .unwrap();
    assert_eq!(saved["path"], board.to_string_lossy().as_ref());
    assert_eq!(std::fs::read_to_string(&board).unwrap(), "{}");

    let json = std::fs::read_to_string(SAMPLE).unwrap();
    let pdf = invoke(
        &window,
        "export_pdf_native",
        json!({ "boardJson": json, "options": null }),
    )
    .unwrap();
    let bytes: Vec<u8> = serde_json::from_value(pdf).unwrap();
    assert!(bytes.starts_with(b"%PDF-1.4"));
    let titled = invoke(
        &window,
        "export_pdf_native",
        json!({ "boardJson": json, "options": { "title": "测试" } }),
    )
    .unwrap();
    assert!(titled.is_array());
    assert_eq!(
        invoke(
            &window,
            "export_pdf_native",
            json!({ "boardJson": r#"{"version":2,"strokes":[]}"#, "options": null })
        )
        .unwrap(),
        Value::Null
    );
    assert!(invoke(
        &window,
        "file_read_path",
        json!({ "path": dir.join("缺失.sumink") })
    )
    .is_err());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ipc_openai_proxy_validates_requests() {
    let (_app, window) = mock_app();
    let err = invoke(
        &window,
        "openai_http_request",
        json!({ "request": { "baseUrl": "https://api.example.com/v1", "path": "files", "method": "DELETE", "apiKey": null, "body": null } }),
    )
    .unwrap_err();
    assert!(err.as_str().unwrap().contains("不支持"), "{err}");
}

#[test]
fn ipc_bridge_and_acp_commands() {
    let (_app, window) = mock_app();
    let presets = invoke(&window, "acp_presets", json!({})).unwrap();
    assert_eq!(presets.as_array().unwrap().len(), 3);
    assert!(presets[0].get("resolvedPath").is_some() && presets[0].get("isNpx").is_some());

    assert_eq!(
        invoke(&window, "bridge_status", json!({})).unwrap()["running"],
        false
    );
    let started = invoke(
        &window,
        "bridge_start",
        json!({ "request": { "port": 0, "lan": false, "token": null } }),
    )
    .unwrap();
    assert_eq!(started["running"], true);
    assert_eq!(started["token"].as_str().unwrap().len(), 64);
    assert!(started["localUrl"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert_eq!(
        invoke(&window, "bridge_status", json!({})).unwrap()["bindAddress"],
        started["bindAddress"]
    );
    let stopped = invoke(&window, "bridge_stop", json!({})).unwrap();
    assert_eq!(stopped["running"], false);

    invoke(
        &window,
        "acp_conversation_close",
        json!({ "conversationId": "unknown" }),
    )
    .unwrap();
    invoke(&window, "acp_prune", json!({ "active": [] })).unwrap();

    if let Some(target) = python_target() {
        let catalog = invoke(&window, "acp_catalog", json!({ "request": target })).unwrap();
        assert_eq!(catalog["defaultModel"], "alpha");
        assert_eq!(catalog["thoughtLevels"]["alpha"][1]["value"], "high");

        let mut send = target.clone();
        send["model"] = json!("beta");
        send["thoughtLevel"] = json!("low");
        send["parts"] = json!([{ "type": "text", "text": "hello" }, { "type": "png", "dataBase64": "iVBORw0KGgo=" }]);
        let reply = invoke(&window, "acp_send", json!({ "request": send })).unwrap();
        assert!(
            reply
                .as_str()
                .unwrap()
                .contains("model=beta level=low images=1"),
            "{reply}"
        );

        let mut open = target.clone();
        open["model"] = json!("alpha");
        open["thoughtLevel"] = json!("high");
        let id = invoke(&window, "acp_conversation_open", json!({ "request": open })).unwrap();
        let id = id.as_str().unwrap().to_owned();
        for turn in 1..=2 {
            let reply = invoke(
                &window,
                "acp_conversation_send",
                json!({ "request": { "conversationId": id, "parts": [{ "type": "text", "text": "next" }] } }),
            )
            .unwrap();
            let reply = reply.as_str().unwrap();
            assert!(reply.contains("model=alpha level=high"), "{reply}");
            assert_eq!(reply.contains("turn=2"), turn == 2, "{reply}");
        }
        invoke(
            &window,
            "acp_conversation_close",
            json!({ "conversationId": id }),
        )
        .unwrap();
        assert!(invoke(
            &window,
            "acp_conversation_send",
            json!({ "request": { "conversationId": id, "parts": [{ "type": "text", "text": "x" }] } })
        )
        .is_err());
        invoke(&window, "acp_prune", json!({ "active": [target] })).unwrap();
    }
    invoke(&window, "acp_shutdown", json!({})).unwrap();
}
