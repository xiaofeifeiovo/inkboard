use crate::{
    config::{self, Target},
    *,
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;
use uuid::Uuid;

#[derive(Default)]
struct Slot {
    agent: OnceCell<Arc<AcpAgent>>,
    stop: CancellationToken,
}
impl Slot {
    fn stop(&self) {
        self.stop.cancel();
        if let Some(agent) = self.agent.get() {
            agent.shutdown();
        }
    }
}
#[derive(Default)]
struct Registry {
    agents: HashMap<Target, Arc<Slot>>,
    conversations: HashMap<String, (Arc<Slot>, Arc<AcpSession>)>,
}
impl Registry {
    fn clean(&mut self, keep: impl Fn(&Target, &Slot) -> bool) -> Vec<Arc<AcpAgent>> {
        let mut retired = Vec::new();
        self.agents.retain(|target, slot| {
            if keep(target, slot) {
                true
            } else {
                slot.stop();
                retired.extend(slot.agent.get().cloned());
                false
            }
        });
        self.conversations.retain(|_, (slot, session)| {
            if slot.stop.is_cancelled() {
                session.close();
                false
            } else {
                true
            }
        });
        retired
    }
}
#[derive(Default)]
pub struct AcpPool {
    registry: Mutex<Registry>,
}
impl AcpPool {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn presets(&self) -> Vec<AcpPresetDto> {
        config::default_presets()
    }
    async fn agent(&self, req: AcpTargetRequest) -> Result<(Arc<Slot>, Arc<AcpAgent>), AcpError> {
        let key = Target::try_from(&req)?;
        let slot = {
            let mut state = self.registry.lock().unwrap();
            state.clean(|_, s| s.agent.get().is_none_or(|a| a.alive()));
            state.agents.entry(key.clone()).or_default().clone()
        };
        let agent = tokio::select! {
            biased;
            _=slot.stop.cancelled()=>return Err(AcpError::Cancelled),
            result=slot.agent.get_or_try_init(||AcpAgent::start(&key))=>result?.clone(),
        };
        if slot.stop.is_cancelled() {
            agent.shutdown();
            return Err(AcpError::Cancelled);
        }
        Ok((slot, agent))
    }
    pub async fn catalog(&self, target: AcpTargetRequest) -> Result<AcpModelCatalog, AcpError> {
        self.agent(target).await?.1.model_catalog().await
    }
    pub async fn send(&self, req: AcpSendRequest) -> Result<String, AcpError> {
        let (_, agent) = self
            .agent(AcpTargetRequest {
                command: req.command,
                arguments: req.arguments,
            })
            .await?;
        agent
            .open_session(&req.model, &req.thought_level)
            .await?
            .turn(req.parts, CancellationToken::new())
            .await
    }
    pub async fn open_conversation(
        &self,
        req: AcpConversationOpenRequest,
    ) -> Result<String, AcpError> {
        let (slot, agent) = self
            .agent(AcpTargetRequest {
                command: req.command,
                arguments: req.arguments,
            })
            .await?;
        let session = agent.open_session(&req.model, &req.thought_level).await?;
        let mut registry = self.registry.lock().unwrap();
        if slot.stop.is_cancelled() {
            return Err(AcpError::Cancelled);
        }
        let id = Uuid::new_v4().to_string();
        registry
            .conversations
            .insert(id.clone(), (slot, Arc::new(session)));
        Ok(id)
    }
    pub async fn send_conversation(
        &self,
        id: &str,
        parts: Vec<PromptPart>,
    ) -> Result<String, AcpError> {
        let session = self
            .registry
            .lock()
            .unwrap()
            .conversations
            .get(id)
            .map(|(_, s)| s.clone())
            .ok_or(AcpError::UnknownConversation)?;
        let result = session.turn(parts, CancellationToken::new()).await;
        if result.is_err() {
            let _ = self.close_conversation(id).await;
        }
        result
    }
    pub async fn close_conversation(&self, id: &str) -> Result<(), AcpError> {
        self.registry
            .lock()
            .unwrap()
            .conversations
            .remove(id)
            .ok_or(AcpError::UnknownConversation)?
            .1
            .close();
        Ok(())
    }
    pub async fn prune(&self, keeping: &[AcpTargetRequest]) {
        let keep: HashSet<_> = keeping
            .iter()
            .filter_map(|r| Target::try_from(r).ok())
            .collect();
        let retired = self.registry.lock().unwrap().clean(|k, _| keep.contains(k));
        for agent in retired {
            agent.wait_stopped().await;
        }
    }
    pub async fn shutdown_all(&self) {
        self.prune(&[]).await;
    }
}
