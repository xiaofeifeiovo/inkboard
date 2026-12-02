# Inkboard Stage 3 Contract: Tauri v2 Desktop/Mobile, Rust ACP Client & Local Companion Bridge

## 1. Coexistence & Ownership (Zero File Overlap)
- Existing macOS AppKit backup (`Sources/`, `Package.swift`, `Support/`, `scripts/`, `test/`, `README.md`, `AGENTS.md`) remains 100% untouched.
- **GPT 6.2 Astra** (Wave 1 — Rust ACP Protocol Engine & Companion Bridge Server):
  - `cross-platform/crates/inkboard-acp/**`
  - `cross-platform/crates/inkboard-bridge/**`
- **Claude Opus 5.5**:
  - Wave 1: `cross-platform/web/**` (EXCEPT `src/wasm/contract.ts`, `src/ui/copyTypes.ts`, `src/ui/copy.ts`)
  - Wave 2: `cross-platform/apps/tauri/**` + workspace wiring (`apps/tauri/src-tauri`) + end-to-end live Bridge ↔ Web verification
- **Gemini 4 Neon** (Wave 1 — Stage 3 Chinese Copy & Cross-Platform Docs):
  - `cross-platform/web/src/ui/copy.ts`
  - `cross-platform/docs/desktop-mobile-bridge-guide.md`, plus updates to `README.md`, `architecture.md`, `stage-roadmap.md`

## 2. Shared Wire DTOs (JSON camelCase across `inkboard-acp`, `inkboard-bridge`, Tauri IPC, and `web/`)

### 2.1 `PromptPart`
```json
{ "type": "text", "text": "..." }
{ "type": "png", "dataBase64": "..." }
```

### 2.2 `AcpConfigValue` & `AcpModelCatalog`
```json
{
  "models": [{ "value": "alpha", "name": "Alpha" }],
  "defaultModel": "alpha",
  "thoughtLevels": {
    "alpha": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High" }]
  }
}
```

### 2.3 `AcpPresetDto`
```json
{
  "id": "acp.antigravity",
  "name": "Antigravity (ACP)",
  "command": "agy",
  "arguments": "acp",
  "available": true,
  "resolvedPath": "/opt/homebrew/bin/agy",
  "isNpx": false
}
```
Built-in preset IDs (matching macOS `AISettings.swift`):
- `acp.antigravity` (`agy`, `acp`)
- `acp.claude-code` (`claude-agent-acp` / `claude-code-acp`, else `npx` + `-y @agentclientprotocol/claude-agent-acp`)
- `acp.codex` (`codex-acp`, else `npx` + `-y @agentclientprotocol/codex-acp`)

### 2.4 `AcpTargetRequest`, `AcpSendRequest`, `AcpConversation*`
- `AcpTargetRequest`: `{ "command": string, "arguments": string }`
- `AcpSendRequest`: `{ "command": string, "arguments": string, "model": string, "thoughtLevel": string, "parts": PromptPart[] }`
- `AcpConversationOpenRequest`: `{ "command": string, "arguments": string, "model": string, "thoughtLevel": string }`
- `AcpConversationSendRequest`: `{ "conversationId": string, "parts": PromptPart[] }`

### 2.5 `OpenAiProxyRequest` & `OpenAiProxyResponse`
- Request:
```json
{
  "baseUrl": "https://api.openai.com/v1",
  "path": "chat/completions",
  "method": "POST",
  "apiKey": "sk-...",
  "body": { "...": "..." }
}
```
- Response (HTTP 200 envelope from Bridge / Tauri IPC so upstream 401/403/404/429 never collides with Bridge Bearer 401):
```json
{
  "status": 200,
  "contentType": "application/json",
  "body": "{...}"
}
```

### 2.6 `BridgeStatusDto` & `BridgeStartRequest`
- `BridgeStartRequest`: `{ "port": 18420, "lan": false, "token": null }` (`port: 0` allowed for ephemeral test ports; `token: null` generates a fresh 32-byte hex Bearer token)
- `BridgeStatusDto`:
```json
{
  "running": true,
  "bindAddress": "127.0.0.1:18420",
  "localUrl": "http://127.0.0.1:18420",
  "lanUrls": ["http://192.168.1.10:18420"],
  "lanEnabled": false,
  "token": "<64-char-hex>"
}
```

## 3. Local Companion Bridge REST API (`inkboard-bridge`)
- Default port: `18420`, default bind `127.0.0.1:18420` (optional `--lan` binds `0.0.0.0:<port>`).
- CORS headers on every response (including `OPTIONS` preflight returning `204 No Content`):
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`
  - `Access-Control-Allow-Headers: Authorization, Content-Type`
- Authentication: all `/v1/*` endpoints require `Authorization: Bearer <token>` verified in constant time; missing/invalid token returns HTTP `401` with `{ "error": "unauthorized" }`.
- Endpoints:
  - `GET /health` (unauthenticated) -> `{ "ok": true, "name": "Inkboard Bridge", "version": "0.1.0", "requiresAuth": true }`
  - `GET /v1/presets` -> `{ "presets": AcpPresetDto[] }`
  - `POST /v1/acp/catalog` (body `AcpTargetRequest`) -> `AcpModelCatalog`
  - `POST /v1/acp/send` (body `AcpSendRequest`) -> `{ "text": string }`
  - `POST /v1/acp/conversations` (body `AcpConversationOpenRequest`) -> `{ "conversationId": string }`
  - `POST /v1/acp/conversations/{id}/send` (body `{ "parts": PromptPart[] }`) -> `{ "text": string }`
  - `DELETE /v1/acp/conversations/{id}` -> `{ "ok": true }`
  - `POST /v1/openai/proxy` (body `OpenAiProxyRequest`) -> `OpenAiProxyResponse`
- Error responses use `{ "error": "<localized message>" }` with appropriate 4xx/5xx status (400 bad request, 401 unauthorized, 404 unknown conversation, 502 upstream/agent error).

## 4. Tauri v2 Desktop IPC Commands (`cross-platform/apps/tauri/src-tauri`)
Command names invoked from `web/src/platform/tauriAdapter.ts` via Tauri `invoke`:
- `platform_info` -> `{ platform: "macos" | "windows" | "linux" | "ios" | "android", isMobile: boolean, supportsAcp: boolean, supportsKeychain: boolean, supportsBridgeServer: boolean }`
- `keychain_get` (`{ account }`) -> `string | null`
- `keychain_set` (`{ account, secret }`) -> `void`
- `keychain_delete` (`{ account }`) -> `void`
- `openai_http_request` (`{ request: OpenAiProxyRequest }`) -> `OpenAiProxyResponse`
- `acp_presets` -> `AcpPresetDto[]`
- `acp_catalog` (`{ request: AcpTargetRequest }`) -> `AcpModelCatalog`
- `acp_send` (`{ request: AcpSendRequest }`) -> `string`
- `acp_conversation_open` (`{ request: AcpConversationOpenRequest }`) -> `string`
- `acp_conversation_send` (`{ request: AcpConversationSendRequest }`) -> `string`
- `acp_conversation_close` (`{ conversationId }`) -> `void`
- `acp_prune` (`{ active: AcpTargetRequest[] }`) -> `void`
- `acp_shutdown` -> `void`
- `bridge_status` -> `BridgeStatusDto`
- `bridge_start` (`{ request: BridgeStartRequest }`) -> `BridgeStatusDto`
- `bridge_stop` -> `BridgeStatusDto`
- `file_open_dialog` -> `{ path: string, name: string, content: string } | null`
- `file_read_path` (`{ path }`) -> `{ path: string, name: string, content: string }`
- `file_save_text` (`{ path?: string | null, suggestedName: string, filterName: string, extensions: string[], content: string }`) -> `{ path: string, name: string } | null`
- `file_save_sibling_markdown` (`{ boardPath: string, content: string }`) -> `{ path: string, name: string }`
- `file_save_bytes` (`{ suggestedName: string, filterName: string, extensions: string[], bytes: number[] }`) -> `{ path: string, name: string } | null`
- `export_pdf_native` (`{ boardJson: string, options?: PdfExportOptions }`) -> `number[] | null`
- `take_pending_open_files` -> `string[]`
- Window events emitted by Rust:
  - `inkboard://open-file` payload `{ path: string }`
  - `inkboard://menu-action` payload `{ action: "new" | "open" | "save" | "save-as" | "export-png" | "export-pdf" | "settings" | "toggle-grid" | "toggle-blocks" | "formula" | "document" | "segment" | "toggle-autocheck" | "shortcuts" }`
