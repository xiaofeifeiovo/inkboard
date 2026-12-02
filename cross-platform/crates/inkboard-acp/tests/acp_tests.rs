use inkboard_acp::*;
use std::time::Duration;
fn target(env: &[(&str, &str)]) -> AcpTargetRequest {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/mock_agent.py");
    let env = env
        .iter()
        .map(|(k, v)| format!("os.environ['{k}']='{v}';"))
        .collect::<String>();
    AcpTargetRequest {
        command: python(),
        arguments: format!(
            "-B -c \"import runpy,os,sys;{env}runpy.run_path(sys.argv[1])\" \"{script}\""
        ),
    }
}
fn python() -> String {
    ["/usr/bin/python3", "python3", "python"]
        .iter()
        .find_map(|s| config::locate(s))
        .unwrap()
        .to_string_lossy()
        .into()
}
fn parts(text: &str) -> Vec<PromptPart> {
    vec![PromptPart::Text { text: text.into() }]
}
fn open(t: &AcpTargetRequest) -> AcpConversationOpenRequest {
    AcpConversationOpenRequest {
        command: t.command.clone(),
        arguments: t.arguments.clone(),
        model: "alpha".into(),
        thought_level: "high".into(),
    }
}
fn request(t: &AcpTargetRequest, text: &str) -> AcpSendRequest {
    let o = open(t);
    AcpSendRequest {
        command: o.command,
        arguments: o.arguments,
        model: o.model,
        thought_level: o.thought_level,
        parts: parts(text),
    }
}
#[tokio::test]
async fn image_permissions_and_catalog() {
    let pool = AcpPool::new();
    let t = target(&[("MOCK_FAIL_MODEL", "bad")]);
    let catalog = pool.catalog(t.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "alpha");
    assert_eq!(
        catalog
            .models
            .iter()
            .map(|v| v.value.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "beta", "bad"]
    );
    assert_eq!(catalog.thought_levels["beta"].len(), 1);
    assert_eq!(catalog.thought_levels["alpha"].len(), 2);
    assert!(!catalog.thought_levels.contains_key("bad"));
    let mut req = request(&t, "hello");
    req.parts.push(PromptPart::Png {
        data_base64: "AA==".into(),
    });
    assert_eq!(
        pool.send(req).await.unwrap(),
        "```latex\nmodel=alpha level=high images=1 permission=no\n```"
    );
}
#[tokio::test]
async fn conversations_isolate_serialize_and_prune() {
    let pool = AcpPool::new();
    let t = target(&[]);
    let (a, b) = tokio::join!(
        pool.open_conversation(open(&t)),
        pool.open_conversation(open(&t))
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a, b);
    let (x, y, z) = tokio::join!(
        pool.send_conversation(&a, parts("x")),
        pool.send_conversation(&a, parts("y")),
        pool.send_conversation(&b, parts("z"))
    );
    let replies = [x.unwrap(), y.unwrap()];
    assert_eq!(replies.iter().filter(|s| s.contains("turn=2")).count(), 1);
    assert!(!z.unwrap().contains("turn="));
    pool.close_conversation(&b).await.unwrap();
    assert!(matches!(
        pool.send_conversation(&b, parts("closed")).await,
        Err(AcpError::UnknownConversation)
    ));
    pool.prune(std::slice::from_ref(&t)).await;
    assert!(pool
        .send_conversation(&a, parts("again"))
        .await
        .unwrap()
        .contains("turn=3"));
    pool.prune(&[]).await;
    assert!(matches!(
        pool.close_conversation(&a).await,
        Err(AcpError::UnknownConversation)
    ));
    let c = pool.open_conversation(open(&t)).await.unwrap();
    pool.shutdown_all().await;
    assert!(matches!(
        pool.close_conversation(&c).await,
        Err(AcpError::UnknownConversation)
    ));
}
#[tokio::test]
async fn alternate_efforts_and_unsupported_options() {
    let pool = AcpPool::new();
    for id in ["reasoning_effort", "effort", "thinking_level"] {
        let t = target(&[("MOCK_EFFORT_ID", id), ("MOCK_EFFORT_CATEGORY", "")]);
        assert!(pool
            .send(request(&t, "effort"))
            .await
            .unwrap()
            .contains("level=high"));
        let mut req = request(&t, "ignored");
        req.model = "beta".into();
        assert!(pool
            .send(req)
            .await
            .unwrap()
            .contains("model=beta level=low"));
    }
    let t = target(&[("MOCK_IMAGE_CAP", "false")]);
    let mut req = request(&t, "no image");
    req.parts.push(PromptPart::Png {
        data_base64: String::new(),
    });
    assert!(matches!(
        pool.send(req).await,
        Err(AcpError::ImageNotSupported)
    ));
    let mut req = request(&t, "unknown");
    req.model = "absent".into();
    assert!(matches!(
        pool.send(req).await,
        Err(AcpError::UnknownOption(_))
    ));
}
#[tokio::test]
async fn crash_reports_stderr_and_relaunches() {
    let pool = AcpPool::new();
    let t = target(&[]);
    assert!(
        matches!(pool.send(request(&t,"CRASH")).await,Err(AcpError::AgentExited(s)) if s.contains("mock agent crashed"))
    );
    assert!(pool
        .send(request(&t, "retry"))
        .await
        .unwrap()
        .contains("permission=no"));
}
fn legacy(mode: &str) -> AcpTargetRequest {
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/legacy_agent.py"
    );
    AcpTargetRequest {
        command: python(),
        arguments: format!("-B \"{script}\" {mode}"),
    }
}

#[tokio::test]
async fn legacy_models_authentication_and_refusal() {
    let pool = AcpPool::new();
    let target = legacy("success");
    let catalog = pool.catalog(target.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "default");
    assert_eq!(catalog.models[1].name, "Legacy");
    let mut req = request(&target, "check");
    req.model = "legacy".into();
    assert_eq!(pool.send(req.clone()).await.unwrap(), "legacy");
    req.parts = parts("empty");
    assert!(matches!(
        pool.send(req.clone()).await,
        Err(AcpError::EmptyReply)
    ));
    req.parts = parts("refusal");
    assert!(matches!(pool.send(req).await, Err(AcpError::Refused)));
    for mode in ["noauth", "denied"] {
        assert!(matches!(
            pool.catalog(legacy(mode)).await,
            Err(AcpError::AuthenticationRequired)
        ));
    }
}

#[tokio::test]
async fn cancellation_reaches_agent() {
    let t = legacy("success");
    let agent = AcpAgent::launch(&t).await.unwrap();
    let session = agent.open_session("", "").await.unwrap();
    let token = CancellationToken::new();
    let (_, out) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            token.cancel();
        },
        session.turn(parts("SLOW"), token.clone())
    );
    assert!(matches!(out, Err(AcpError::Cancelled)));
    let reply = agent
        .open_session("", "")
        .await
        .unwrap()
        .turn(parts("CHECK"), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(reply, "default");
    agent.shutdown();
}
#[test]
fn command_discovery_and_arguments() {
    assert_eq!(
        config::split_arguments("a \"two words\" x'y z' ''"),
        ["a", "two words", "xy z", ""]
    );
    assert!(config::locate(&python()).unwrap().is_absolute());
    assert!(config::locate("inkboard-nonexistent-test-command").is_none());
    assert_eq!(
        config::default_presets()
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        ["acp.antigravity", "acp.claude-code", "acp.codex"]
    );
}
