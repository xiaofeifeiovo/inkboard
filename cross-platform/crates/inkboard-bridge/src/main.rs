use inkboard_acp::AcpPool;
use inkboard_bridge::{BridgeServer, BridgeStartRequest};
use std::{process::ExitCode, sync::Arc};

async fn run() -> Result<(), String> {
    let mut req = BridgeStartRequest::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                req.port = args
                    .next()
                    .ok_or("--port 缺少端口")?
                    .parse()
                    .map_err(|_| "端口无效")?
            }
            "--lan" => req.lan = true,
            "--token" => req.token = Some(args.next().ok_or("--token 缺少令牌")?),
            "--help" | "-h" => {
                println!("inkboard-bridge [--port 18420] [--lan] [--token <hex>]");
                return Ok(());
            }
            _ => return Err(format!("未知选项 {arg}")),
        }
    }
    let pool = Arc::new(AcpPool::new());
    let handle = BridgeServer::start(pool.clone(), req).await?;
    let status = handle.status();
    println!("Inkboard Bridge {}", status.local_url);
    for url in status.lan_urls {
        println!("LAN {url}");
    }
    println!("Bearer token: {}", status.token);
    tokio::signal::ctrl_c().await.map_err(|e| e.to_string())?;
    handle.shutdown().await;
    pool.shutdown_all().await;
    Ok(())
}
#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
