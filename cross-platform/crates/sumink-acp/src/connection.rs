use crate::{
    config::{search_path, Target},
    AcpError, CancellationToken,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
};

type Reply = Result<Value, AcpError>;
type Waiter = oneshot::Sender<Reply>;
#[derive(Default)]
struct State {
    serial: u64,
    pending: HashMap<u64, (String, Waiter)>,
    chunks: HashMap<String, String>,
    failure: Option<AcpError>,
}

pub(crate) struct Connection {
    state: Arc<Mutex<State>>,
    out: mpsc::UnboundedSender<Value>,
    stop: CancellationToken,
    finished: CancellationToken,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Connection {
    pub fn launch(target: &Target, cwd: &Path) -> Result<Self, AcpError> {
        std::fs::create_dir_all(cwd).map_err(|e| AcpError::LaunchFailed(e.to_string()))?;
        let mut cmd = Command::new(&target.path);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let path = std::env::join_paths(search_path())
            .map_err(|e| AcpError::LaunchFailed(e.to_string()))?;
        let mut child = cmd
            .args(&target.args)
            .env("PATH", path)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| AcpError::LaunchFailed(format!("{}: {e}", target.path.display())))?;
        let mut input = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut stderr = child.stderr.take().unwrap();
        let tail = Arc::new(Mutex::new(Vec::new()));
        let buffer = tail.clone();
        let mut err_task = tokio::spawn(async move {
            let mut buf = [0; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut tail = buffer.lock().unwrap();
                tail.extend_from_slice(&buf[..n]);
                let excess = tail.len().saturating_sub(4096);
                tail.drain(..excess);
            }
        });
        let (out, mut queue) = mpsc::unbounded_channel::<Value>();
        let state = Arc::new(Mutex::new(State::default()));
        let stop = CancellationToken::new();
        let writer = tokio::spawn(async move {
            while let Some(msg) = queue.recv().await {
                let mut line = serde_json::to_vec(&msg).unwrap();
                line.push(b'\n');
                if input.write_all(&line).await.is_err() {
                    break;
                }
            }
        });
        let reader_state = state.clone();
        let responses = out.clone();
        let shutdown = stop.clone();
        let finished = CancellationToken::new();
        let done = finished.clone();
        tokio::spawn(async move {
            let read = async {
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                        dispatch(msg, &mut reader_state.lock().unwrap(), &responses);
                    }
                }
            };
            let mut writer = writer;
            tokio::select! { _ = shutdown.cancelled()=>{}, _ = read=>{}, _ = &mut writer=>{} }
            writer.abort();
            let _ = child.start_kill();
            let _ = child.wait().await;
            if tokio::time::timeout(Duration::from_millis(200), &mut err_task)
                .await
                .is_err()
            {
                err_task.abort();
            }
            let error =
                AcpError::AgentExited(String::from_utf8_lossy(&tail.lock().unwrap()).into_owned());
            let mut state = reader_state.lock().unwrap();
            state.failure = Some(error.clone());
            for (_, (_, reply)) in state.pending.drain() {
                let _ = reply.send(Err(error.clone()));
            }
            done.cancel();
        });
        Ok(Self {
            state,
            out,
            stop,
            finished,
        })
    }
    pub fn alive(&self) -> bool {
        !self.stop.is_cancelled() && self.state.lock().unwrap().failure.is_none()
    }
    pub fn stop(&self) {
        self.stop.cancel();
    }
    pub async fn wait_stopped(&self) {
        self.finished.cancelled().await;
    }
    pub fn start(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Reply>, AcpError> {
        let (tx, rx) = oneshot::channel();
        let mut s = self.state.lock().unwrap();
        if let Some(err) = &s.failure {
            return Err(err.clone());
        }
        if self.stop.is_cancelled() {
            return Err(AcpError::Cancelled);
        }
        s.serial += 1;
        let id = s.serial;
        self.out
            .send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .map_err(|_| AcpError::AgentExited(String::new()))?;
        s.pending.insert(id, (method.into(), tx));
        Ok(rx)
    }
    pub async fn request(&self, method: &str, params: Value) -> Reply {
        self.start(method, params)?
            .await
            .map_err(|_| AcpError::Cancelled)?
    }
    pub fn notify(&self, method: &str, params: Value) {
        let _ = self
            .out
            .send(json!({"jsonrpc":"2.0","method":method,"params":params}));
    }
    pub fn collect(&self, sid: &str) {
        self.state
            .lock()
            .unwrap()
            .chunks
            .insert(sid.into(), String::new());
    }
    pub fn take_text(&self, sid: &str) -> String {
        self.state
            .lock()
            .unwrap()
            .chunks
            .remove(sid)
            .unwrap_or_default()
    }
}

fn dispatch(msg: Value, state: &mut State, out: &mpsc::UnboundedSender<Value>) {
    let p = &msg["params"];
    if let Some(method) = msg["method"].as_str() {
        if let Some(id) = msg.get("id") {
            let reply = if method == "session/request_permission" {
                let choice = ["reject_once", "reject_always"].iter().find_map(|kind| {
                    p["options"].as_array()?.iter().find_map(|o| {
                        (o["kind"] == *kind)
                            .then(|| o["optionId"].as_str())
                            .flatten()
                    })
                });
                let outcome = choice
                    .map(|id| json!({"outcome":"selected","optionId":id}))
                    .unwrap_or(json!({"outcome":"cancelled"}));
                json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
            } else {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported client method"}})
            };
            let _ = out.send(reply);
        } else if method == "session/update"
            && p["update"]["sessionUpdate"] == "agent_message_chunk"
            && p["update"]["content"]["type"] == "text"
        {
            if let (Some(sid), Some(text)) = (
                p["sessionId"].as_str(),
                p["update"]["content"]["text"].as_str(),
            ) {
                if let Some(buf) = state.chunks.get_mut(sid) {
                    buf.push_str(text);
                }
            }
        }
    } else if let Some((method, tx)) = msg["id"].as_u64().and_then(|id| state.pending.remove(&id)) {
        let result = if let Some(err) = msg.get("error") {
            Err(AcpError::Rpc {
                method,
                code: err["code"].as_i64().unwrap_or(0),
                message: err["message"].as_str().unwrap_or("未知错误").into(),
            })
        } else {
            Ok(msg["result"].clone())
        };
        let _ = tx.send(result);
    }
}
