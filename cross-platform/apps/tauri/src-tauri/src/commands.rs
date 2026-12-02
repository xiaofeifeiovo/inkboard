//! `#[tauri::command]` wrappers. Names and argument names match `web/src/platform/tauriAdapter.ts`
//! exactly (Tauri maps the JS camelCase keys, e.g. `conversationId`, onto these snake_case
//! parameters). Errors cross the IPC boundary as plain localized strings.

use crate::{
    files::{self, NativeFile, PdfExportOptions, SavedFile},
    AppState, PlatformInfoDto,
};
use inkboard_bridge::{
    BridgeStartRequest, BridgeStatusDto, OpenAiProxyRequest, OpenAiProxyResponse,
};
use std::path::PathBuf;
use tauri::{AppHandle, Runtime, State};

#[cfg(desktop)]
use inkboard_acp::{
    AcpConversationOpenRequest, AcpConversationSendRequest, AcpError, AcpModelCatalog,
    AcpPresetDto, AcpSendRequest, AcpTargetRequest,
};
// Mobile keeps the same wire shapes without linking the ACP client.
#[cfg(mobile)]
use serde_json::Value as AcpConversationOpenRequest;
#[cfg(mobile)]
use serde_json::Value as AcpConversationSendRequest;
#[cfg(mobile)]
use serde_json::Value as AcpModelCatalog;
#[cfg(mobile)]
use serde_json::Value as AcpPresetDto;
#[cfg(mobile)]
use serde_json::Value as AcpSendRequest;
#[cfg(mobile)]
use serde_json::Value as AcpTargetRequest;

type CmdResult<T> = Result<T, String>;

#[cfg(desktop)]
fn acp_error(e: AcpError) -> String {
    e.to_string()
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("内部错误：{e}"))?
}

// MARK: - Platform

#[tauri::command]
pub fn platform_info() -> PlatformInfoDto {
    crate::platform_info()
}

// MARK: - Keychain (blocking OS calls run off the async workers; a Keychain prompt never stalls the UI)

#[tauri::command]
pub async fn keychain_get(
    state: State<'_, AppState>,
    account: String,
) -> CmdResult<Option<String>> {
    let store = state.keychain.clone();
    blocking(move || store.get(&account)).await
}

#[tauri::command]
pub async fn keychain_set(
    state: State<'_, AppState>,
    account: String,
    secret: String,
) -> CmdResult<()> {
    let store = state.keychain.clone();
    blocking(move || store.set(&account, &secret)).await
}

#[tauri::command]
pub async fn keychain_delete(state: State<'_, AppState>, account: String) -> CmdResult<()> {
    let store = state.keychain.clone();
    blocking(move || store.delete(&account)).await
}

// MARK: - OpenAI-compatible proxy (same code path as the Bridge's `/v1/openai/proxy`)

#[tauri::command]
pub async fn openai_http_request(
    state: State<'_, AppState>,
    request: OpenAiProxyRequest,
) -> CmdResult<OpenAiProxyResponse> {
    inkboard_bridge::forward_openai_request(&state.http_client, request).await
}

// MARK: - ACP

#[tauri::command]
pub async fn acp_presets(state: State<'_, AppState>) -> CmdResult<Vec<AcpPresetDto>> {
    #[cfg(desktop)]
    {
        let pool = state.acp_pool.clone();
        // Resolving presets probes PATH; keep it off the async workers.
        blocking(move || Ok(pool.presets())).await
    }
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn acp_catalog(
    state: State<'_, AppState>,
    request: AcpTargetRequest,
) -> CmdResult<AcpModelCatalog> {
    #[cfg(desktop)]
    return state.acp_pool.catalog(request).await.map_err(acp_error);
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_send(state: State<'_, AppState>, request: AcpSendRequest) -> CmdResult<String> {
    #[cfg(desktop)]
    return state.acp_pool.send(request).await.map_err(acp_error);
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_conversation_open(
    state: State<'_, AppState>,
    request: AcpConversationOpenRequest,
) -> CmdResult<String> {
    #[cfg(desktop)]
    return state
        .acp_pool
        .open_conversation(request)
        .await
        .map_err(acp_error);
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_conversation_send(
    state: State<'_, AppState>,
    request: AcpConversationSendRequest,
) -> CmdResult<String> {
    #[cfg(desktop)]
    return state
        .acp_pool
        .send_conversation(&request.conversation_id, request.parts)
        .await
        .map_err(acp_error);
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

/// Idempotent: a conversation the pool already dropped (after a failed turn) closes cleanly.
#[tauri::command]
pub async fn acp_conversation_close(
    state: State<'_, AppState>,
    conversation_id: String,
) -> CmdResult<()> {
    #[cfg(desktop)]
    return match state.acp_pool.close_conversation(&conversation_id).await {
        Ok(()) | Err(AcpError::UnknownConversation) => Ok(()),
        Err(e) => Err(acp_error(e)),
    };
    #[cfg(mobile)]
    {
        let _ = (state, conversation_id);
        Ok(())
    }
}

/// Stops agent processes no longer referenced by any module's settings.
#[tauri::command]
pub async fn acp_prune(state: State<'_, AppState>, active: Vec<AcpTargetRequest>) -> CmdResult<()> {
    #[cfg(desktop)]
    state.acp_pool.prune(&active).await;
    #[cfg(mobile)]
    let _ = (state, active);
    Ok(())
}

#[tauri::command]
pub async fn acp_shutdown(state: State<'_, AppState>) -> CmdResult<()> {
    #[cfg(desktop)]
    state.acp_pool.shutdown_all().await;
    #[cfg(mobile)]
    let _ = state;
    Ok(())
}

// MARK: - Companion Bridge (in-process server sharing the app's ACP pool)

#[tauri::command]
pub async fn bridge_status(state: State<'_, AppState>) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return Ok(state.bridge_status().await);
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(BridgeStatusDto::default())
    }
}

#[tauri::command]
pub async fn bridge_start(
    state: State<'_, AppState>,
    request: BridgeStartRequest,
) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return state.bridge_start(request).await;
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::BRIDGE_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn bridge_stop(state: State<'_, AppState>) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return Ok(state.bridge_stop().await);
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(BridgeStatusDto::default())
    }
}

// MARK: - Files

#[tauri::command]
pub async fn file_open_dialog<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<NativeFile>> {
    files::open_board_dialog(&app).await
}

#[tauri::command]
pub async fn file_read_path(path: String) -> CmdResult<NativeFile> {
    blocking(move || files::read_text_file(&PathBuf::from(path))).await
}

/// Writes `content` to `path`, or asks for a location first when `path` is `null` (new document
/// or 另存为). Returns `null` when the save panel is cancelled.
#[tauri::command]
pub async fn file_save_text<R: Runtime>(
    app: AppHandle<R>,
    path: Option<String>,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    content: String,
) -> CmdResult<Option<SavedFile>> {
    let target = match path.filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => match files::save_dialog(&app, &suggested_name, &filter_name, &extensions).await? {
            Some(p) => p,
            None => return Ok(None),
        },
    };
    blocking(move || files::write_text_file(&target, &content).map(Some)).await
}

#[tauri::command]
pub async fn file_save_sibling_markdown(
    board_path: String,
    content: String,
) -> CmdResult<SavedFile> {
    blocking(move || files::save_sibling_markdown(&PathBuf::from(board_path), &content)).await
}

#[tauri::command]
pub async fn file_save_bytes<R: Runtime>(
    app: AppHandle<R>,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    bytes: Vec<u8>,
) -> CmdResult<Option<SavedFile>> {
    let Some(target) = files::save_dialog(&app, &suggested_name, &filter_name, &extensions).await?
    else {
        return Ok(None);
    };
    blocking(move || files::write_bytes_file(&target, &bytes).map(Some)).await
}

/// Vector PDF straight from the board JSON (images embedded natively); `null` for an empty board.
#[tauri::command]
pub async fn export_pdf_native(
    board_json: String,
    options: Option<PdfExportOptions>,
) -> CmdResult<Option<Vec<u8>>> {
    blocking(move || files::export_pdf_native(&board_json, options)).await
}

#[tauri::command]
pub fn take_pending_open_files(state: State<'_, AppState>) -> Vec<String> {
    state.take_pending_open_files()
}
