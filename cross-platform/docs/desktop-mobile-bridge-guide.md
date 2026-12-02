# Inkboard 桌面端、移动端与 Local Companion Bridge 使用指南（Stage 3）

本文档面向用户与开发者，系统介绍 Inkboard Stage 3 在 **Tauri v2 桌面端（macOS / Windows / Linux）**、**Local Companion Bridge（跨设备局域网桥接）** 以及 **移动端（iPadOS / Android：PWA 与 Tauri v2 Mobile）** 上的安装构建、本地 ACP Agent 配置、配对安全模型与日常使用方式。

Stage 3 与 Stage 0–2 一样严格保持与仓库根目录 macOS AppKit 原版 `.inkboard` v2 格式 100% 双向互通，且四大 AI 模块（局部转换、全局转换、分块识别、自动检查）与纯 Rust 矢量 PDF 导出在全部六端保持一致体验。

---

## 1. Tauri v2 桌面端（macOS / Windows / Linux）

桌面端位于 [`cross-platform/apps/tauri/`](../apps/tauri/)，复用同一套前端界面（`cross-platform/web/`），并在 Rust 原生侧直接链接 `inkboard-core`、`inkboard-acp` 与 `inkboard-bridge`，补齐浏览器沙箱之外的系统级能力。

### 1.1 环境准备与本地开发 / 打包命令

除 Stage 1/2 所需的 Rust（stable）、`wasm32-unknown-unknown`、`wasm-pack` 与 Node.js（v20+）外，还需准备：

- **Tauri CLI v2**：`cargo install tauri-cli --version "^2"`（或使用前端局部 `@tauri-apps/cli`）
- **平台原生构建依赖**：
  - **macOS**：Xcode Command Line Tools（`xcode-select --install`）
  - **Windows**：Visual Studio C++ 生成工具与 WebView2 Runtime（Windows 11 默认内置）
  - **Linux**：`libwebkit2gtk-4.1-dev`、`libssl-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev` 及 Secret Service（如 `gnome-keyring` / KWallet）

常用开发与打包命令：

```bash
# 1. 在 cross-platform/ 下运行全部 Rust crate 测试（含 inkboard-core / inkboard-acp / inkboard-bridge）
cd cross-platform
cargo test --workspace

# 2. 构建前端 WASM 与安装前端依赖
cd cross-platform/web
npm install
npm run build:wasm

# 3. 启动 Tauri v2 桌面端开发模式（热重载前端 + 原生 Rust 后端）
cd cross-platform/apps/tauri
npm install
npm run dev        # 或使用全局安装的 cargo tauri dev

# 4. 打包当前平台的离线安装包（macOS .app/.dmg、Windows .msi/.exe、Linux .AppImage/.deb）
npm run build      # 或 cargo tauri build（调试包可用 npm run build:debug）
```

### 1.2 原生桌面集成能力

相比纯 Web 版本，Tauri v2 桌面端通过原生 Rust IPC 命令与系统事件提供完整的本地文档体验：

| 原生能力 | 实现机制（参见 `STAGE3_CONTRACT.md`） | 用户体验说明 |
| :--- | :--- | :--- |
| **`.inkboard` 文件双击关联** | 启动队列 `take_pending_open_files` + 运行期事件 `inkboard://open-file` | 在访达 / 资源管理器 / 文件管理器中双击 `.inkboard` 文稿可直接打开，无需手动上传。 |
| **原生菜单栏** | 系统级菜单触发 `inkboard://menu-action` | 统一提供新建、打开、保存、另存为、导出 PNG / PDF、AI 设置、显示点格/分块、局部/全局/分块识别、自动检查与快捷键入口。 |
| **全局转换同目录 `.md` 落盘** | `file_save_sibling_markdown` | 与 macOS AppKit 原版一致：对已保存的 `.inkboard` 文稿执行全局转换后，直接将生成的 Markdown 保存为同目录下的同名 `.md` 文件，并弹出「已保存至同目录…」提示。 |
| **原生 Rust 矢量 PDF 导出** | `export_pdf_native` + `file_save_bytes` | 直接在原生 Rust 进程中调用 `inkboard-core::pdf` 生成 A4 矢量 PDF（免去 WASM 内存桥接拷贝），再经系统原生保存对话框落盘。 |
| **系统文件对话框** | `file_open_dialog` / `file_save_text` / `file_read_path` | 支持记住当前文件路径与原生增量保存，不再退化为浏览器「下载副本」。 |

### 1.3 系统钥匙串与原生免 CORS HTTP 直连

- **操作系统级钥匙串保护（`keychain_get` / `keychain_set` / `keychain_delete`）**：
  - 桌面端自动接入各平台系统凭据库：**macOS 钥匙串（Keychain）**、**Windows 凭据管理器（Credential Manager）** 与 **Linux Secret Service**。
  - API Key 按服务连接 ID 加密保存在系统钥匙串中，**不写入任何明文配置文件**；仅在「服务连接」页查看对应 API 服务或实际发起请求时按需读取。
  - 若你在 macOS 上通过本地编译（ad-hoc 签名）运行桌面端，重新编译后首次读取钥匙串时系统可能会弹出一次授权提示，点击「始终允许」即可。
- **原生免 CORS 直连（`openai_http_request`）**：
  - 所有 OpenAI 兼容 API 请求（`/chat/completions` 与 `/models`）均由 Tauri Rust 后端直接发起，**彻底不受浏览器同源策略（CORS）限制**，无需配置 CORS 代理前缀。
  - Rust 侧以 HTTP 200 信封（`{ status, contentType, body }`）将上游状态码与响应体完整回传前端，便于准确区分鉴权失败（401）、限流（429）或模型不存在（404）。

### 1.4 本地 ACP Agent 配置（`inkboard-acp`）

桌面端内置完整的纯 Rust **ACP（Agent Client Protocol）** 客户端（`cross-platform/crates/inkboard-acp`），通过 `stdin`/`stdout` 逐行 JSON-RPC 与本地 AI Agent 通信，行为与 macOS AppKit 原版对齐。

#### 内置三大 ACP 预设与首次登录

在 **「AI 设置 → 服务连接」** 中，桌面端默认内置 3 个 ACP 预设与 1 个 OpenAI 兼容 API，并可随时通过 **「添加 ACP Agent」** / **「添加 OpenAI API」** 自由扩展：

| 预设 ID | 显示名称 | 命令探测规则 | 首次使用前终端登录命令 |
| :--- | :--- | :--- | :--- |
| `acp.antigravity` | **Antigravity (ACP)** | `agy acp` | `agy acp --login` |
| `acp.claude-code` | **Claude Code (ACP)** | 优先探测本机 `claude-agent-acp` / `claude-code-acp`，否则回退 `npx -y @agentclientprotocol/claude-agent-acp` | `claude` |
| `acp.codex` | **Codex (ACP)** | 优先探测本机 `codex-acp`，否则回退 `npx -y @agentclientprotocol/codex-acp` | `codex login` |

> [!TIP]
> 对于 Claude Code 与 Codex，建议先在终端全局安装官方适配器以显著加快启动速度并避免每次经 `npx` 启动：
> ```bash
> npm i -g @agentclientprotocol/claude-agent-acp
> npm i -g @agentclientprotocol/codex-acp
> ```
> 若遇到 `session/new` 返回 `-32000`（需要认证），客户端会先尝试调用 Agent 声明的首个认证方式自动重试；若仍失败，请在终端运行上表对应的登录命令完成认证。

#### 关键运行与安全机制

- **四模块独立混用与进程池化**：局部转换、全局转换、分块识别、自动检查四个模块可同时混用不同的 ACP Agent 与 OpenAI 兼容 API；`inkboard-acp` 按 `(command, arguments)` 池化复用子进程，并在设置变更或应用退出时自动裁剪/关闭不再被引用的进程（`acp_prune` / `acp_shutdown`）。
- **桌面启动器 PATH 自动补全**：从 macOS Finder 或桌面快捷方式启动应用时系统 `PATH` 往往较短，ACP 启动器会自动补全 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 及常见 Node / nvm / Volta 路径，确保能正确找到 `agy`、`claude-agent-acp`、`codex-acp` 与 `npx`。
- **`npx` 防意外下载机制**：当某个 ACP 服务通过 `npx` 启动（`isNpx: true`）时，打开设置窗口或在下拉列表中切换该服务**不会静默拉起子进程**，防止在后台意外触发 npm 包下载；只有当你主动点击 **「刷新模型」** 或实际执行 AI 转换时才会启动。
- **图像能力显式校验**：如果所连 ACP Agent 在握手阶段的 `promptCapabilities.image` 显式声明为 `false`，发送包含画板 PNG 切片的请求会立即报错提示，避免无效等待。
- **零文件 / 终端只读沙箱安全模型**：
  1. `initialize` 握手阶段**不声明任何文件系统读写或终端执行能力**；
  2. 收到任何 `session/request_permission` 请求时**一律自动拒绝**；
  3. 会话工作目录（`cwd`）统一隔离在独立临时目录 `$TMPDIR/Inkboard-ACP`；
  4. Agent 只负责分析图片并返回纯文本（LaTeX / Markdown / JSON），所有 `.md` 与 `.inkboard` 文件写入均由 Inkboard 自身完成。

---

## 2. Local Companion Bridge（跨设备局域网桥接）

浏览器（Web / PWA）与移动系统（iPadOS / Android）出于沙箱安全限制无法直接派生本地 CLI 子进程，浏览器同时还受限于 CORS。**Local Companion Bridge**（`cross-platform/crates/inkboard-bridge`）在你的电脑上提供一个轻量的受鉴权本地 HTTP 桥接服务，让同一台电脑上的浏览器或同一局域网内的 iPad / Android 设备安全复用电脑端 ACP Agent 与免 CORS API 转发。

```mermaid
sequenceDiagram
    participant Client as "Web / iPadOS / Android 客户端"
    participant Bridge as "Local Companion Bridge (inkboard-bridge)"
    participant ACP as "本地 ACP Agent (agy / Claude Code / Codex)"
    participant OpenAI as "OpenAI 兼容 API"

    Client->>Bridge: "GET /health (公开健康检查)"
    Bridge-->>Client: "200 OK (name, version, requiresAuth: true)"

    Client->>Bridge: "POST /v1/acp/send + Authorization: Bearer <64-hex>"
    Note over Bridge: "恒定时间校验 Bearer Token"
    Bridge->>ACP: "stdio JSON-RPC (只读沙箱 $TMPDIR/Inkboard-ACP)"
    ACP-->>Bridge: "返回 LaTeX / Markdown / 检查 JSON"
    Bridge-->>Client: "200 OK { text }"

    opt "勾选通过桥接转发 OpenAI API (免 CORS)"
        Client->>Bridge: "POST /v1/openai/proxy + Bearer Token"
        Bridge->>OpenAI: "Rust 原生 HTTP 直连 (无 CORS 限制)"
        OpenAI-->>Bridge: "上游状态码与响应体"
        Bridge-->>Client: "200 OK 信封 { status, contentType, body }"
    end
```

### 2.1 两种启动方式

#### 方式一：在 Inkboard 桌面端一键启停（推荐）

1. 打开桌面版 **「AI 设置」（`⌘/Ctrl + ,`）→「服务连接」**，滚动到底部的 **「Local Companion Bridge（桌面桥接）」** 面板。
2. 默认监听端口为 `18420`。如果只需给**本机浏览器**使用，保持「允许局域网设备连接」关闭（仅监听 `127.0.0.1`）；若要给 **iPad / Android** 使用，开启 **「允许局域网设备连接（iPad / Android）」**。
3. 点击 **「启动桥接服务」**。启动后界面会展示：
   - **本机地址**（如 `http://127.0.0.1:18420`）与**局域网地址**（如 `http://192.168.1.10:18420`），提供 **「复制地址」** 按钮；
   - 自动生成的 64 位十六进制 **配对 Token**，提供 **「复制 Token」** 按钮。
4. 使用完毕可随时点击 **「停止桥接服务」** 释放端口。

#### 方式二：通过命令行独立无头运行（`inkboard-bridge` CLI）

无需打开桌面 GUI（例如在 Linux 工作站、Mac mini 家庭服务器或仅使用 Web 版时），可直接运行 Rust 独立服务：

```bash
cd cross-platform

# 仅本机回环监听（默认 127.0.0.1:18420，自动生成 64 位随机 Bearer Token）
cargo run -p inkboard-bridge

# 开启局域网监听（绑定 0.0.0.0:18420，供同一 Wi-Fi 下的 iPad / Android 连接）
cargo run -p inkboard-bridge -- --lan

# 指定自定义端口（可选）
cargo run -p inkboard-bridge -- --lan --port 18420
```

启动后终端会打印监听地址、可用局域网 IP 列表以及本次生成的配对 Token。

### 2.2 配对安全模型与 REST API 规范

Bridge 遵循最小暴露与纵深防御原则：

- **默认仅监听回环地址**：未开启 `--lan` / 局域网开关时严格绑定 `127.0.0.1:18420`，局域网其他主机完全不可访问。
- **高熵随机 Bearer Token + 恒定时间校验**：启动时若未显式传入 Token，由加密安全随机数生成器生成 32 字节（64 位十六进制）Token；所有 `/v1/*` 请求必须在请求头携带 `Authorization: Bearer <token>`，服务端采用**恒定时间（constant-time）比对**校验，防止时序侧信道攻击；未授权请求统一返回 `401` 与 `{ "error": "unauthorized" }`。
- **标准 CORS 预检支持**：全部响应均包含 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`、`Access-Control-Allow-Headers: Authorization, Content-Type`，并正确处理 `OPTIONS` 预检请求（返回 `204 No Content`）。
- **状态码信封隔离**：`/v1/openai/proxy` 将上游 API 的状态码和正文封装在 HTTP `200` JSON 信封（`{ status, contentType, body }`）中返回，避免上游 `401`（例如 API Key 错误）被客户端误判为 Bridge 配对 Token 失效。

完整的 Bridge REST API 端点（参见 [STAGE3_CONTRACT.md](../contracts/STAGE3_CONTRACT.md)）：

| 方法与路径 | 是否需 Bearer 鉴权 | 用途说明 |
| :--- | :---: | :--- |
| `GET /health` | 否 | 健康检查，返回 `{ ok, name, version, requiresAuth }` |
| `GET /v1/presets` | 是 | 查询电脑端可用 ACP 预设与本地可执行文件探测结果 |
| `POST /v1/acp/catalog` | 是 | 查询指定 ACP Agent 支持的模型列表与思考强度档位 |
| `POST /v1/acp/send` | 是 | 发送单次多模态请求（文字 + PNG），用于局部/全局/分块转换 |
| `POST /v1/acp/conversations` | 是 | 为自动检查开启独立 ACP 多轮会话，返回 `conversationId` |
| `POST /v1/acp/conversations/{id}/send` | 是 | 向指定多轮会话追加一轮检查请求 |
| `DELETE /v1/acp/conversations/{id}` | 是 | 翻页固定或关闭自动检查时释放指定会话 |
| `POST /v1/openai/proxy` | 是 | 免 CORS 转发 OpenAI 兼容 HTTP 请求，返回 HTTP 200 状态信封 |

### 2.3 在网页、iPadOS、Android 上配对连接

1. 确保电脑与平板/手机处于**同一局域网（Wi-Fi）**，且电脑防火墙允许端口 `18420`（或你自定义的端口）入站连接。
2. 在网页版、iPadOS 或 Android 的 Inkboard 中打开 **「AI 设置 → 服务连接」**，滚动到底部的 **「Local Companion Bridge（桌面桥接）」** 区域。
3. 勾选 **「启用 Companion Bridge」**，填入：
   - **桥接地址**：同机浏览器填 `http://127.0.0.1:18420`；iPad / Android 填电脑端显示的局域网地址（例如 `http://192.168.1.10:18420`）。
   - **配对 Token**：粘贴电脑端显示的 64 位十六进制 Token。
4. 点击 **「测试桥接连接」**，看到 **「已连接」** 徽章及成功提示后即完成配对。
5. 此后即可在「功能与模型」中为任意模块选择电脑端的 **Antigravity / Claude Code / Codex / 自定义 ACP Agent**；如果你使用的 OpenAI 兼容服务未开放跨域头，勾选 **「通过桥接转发 OpenAI API（免 CORS）」** 即可无缝直连。

> [!WARNING]
> **浏览器混合内容提示**：如果网页版通过公网 `https://` 域名托管，现代浏览器通常会阻止页面访问局域网明文 `http://192.168.x.x:18420`（`http://127.0.0.1` 例外，属于安全上下文）。在局域网内搭配 iPad / Android 使用时，建议通过局域网 HTTP 部署、Tauri 移动端原生包，或为桥接前置本地 HTTPS 反向代理（如 Caddy / Tailscale HTTPS）。

---

## 3. 移动端构建与使用（iPadOS / Android）

Inkboard 在移动端提供 **PWA（开箱即用）** 与 **Tauri v2 Mobile（原生安装包）** 两种落地方式，共享同一套手写画布、纯 Rust 核心算法与 `.inkboard` v2 格式。

### 3.1 方式一：PWA 添加到主屏幕（零编译、开箱即用）

将 `cross-platform/web` 构建产物（`npm run build`）部署到局域网或静态托管后，在平板/手机浏览器中访问：

- **iPadOS（Safari）**：点击地址栏右侧「共享」图标 → 选择 **「添加到主屏幕」**，即可获得隐藏浏览器地址栏的全屏独立白板体验，并支持 Service Worker 离线运行与 IndexedDB 本地自动保存。
- **Android（Chrome / Edge）**：点击浏览器菜单 → 选择 **「安装应用」** 或 **「添加到主屏幕」**。

#### 手写笔压感、防误触与原生分享

- **Apple Pencil / S-Pen 压感与低延迟采样**：基于标准 `PointerEvent`，消费 `getCoalescedEvents()` 捕获 120Hz–240Hz 高刷采样点，并以 `getPredictedEvents()` 驱动实时墨迹层临时预测绘制，压感曲线与 macOS 原版 `StrokeGeometry.radius` 完全一致。
- **防误触（仅笔写）**：点击顶部菜单开启 **「防误触（仅笔写）」** 后，单指触摸将自动切换为**平移画布**而不会误触落墨或擦除，手掌可直接搭在屏幕上用 Apple Pencil / S-Pen 自由书写；**双指捏合缩放与双指平移**在任何模式下均保持可用。
- **系统原生分享导出（Web Share API）**：在支持的 iPadOS Safari / Android 浏览器中导出 PNG、矢量 PDF、`.inkboard` 或 Markdown 时，会优先调用系统原生分享面板（直接保存到「文件」App、隔空投送 AirDrop 或分享给其他应用）；在不支持文件分享的环境自动回退为标准文件下载。

### 3.2 方式二：Tauri v2 Mobile 原生安装包（iOS / iPadOS & Android）

`cross-platform/apps/tauri/src-tauri` 采用 Tauri v2 统一入口（`#[cfg_attr(mobile, tauri::mobile_entry_point)]`），同一份 Rust 后端代码可同时编译为桌面端与移动端原生包。

#### iOS / iPadOS 构建步骤（需在 macOS 上执行）

1. **前置依赖**：安装完整版 **Xcode**（命令行工具不足以编译 iOS App）、配置 Apple Developer 签名，并添加 iOS Rust 编译目标：
   ```bash
   rustup target add aarch64-apple-ios x86_64-apple-ios aarch64-apple-ios-sim
   ```
2. **初始化并运行 / 打包**：
   ```bash
   cd cross-platform/apps/tauri
   cargo tauri ios init      # 首次生成 Xcode 工程（src-tauri/gen/apple）
   cargo tauri ios dev       # 在模拟器或已连接的 iPad 上调试运行
   cargo tauri ios build     # 生成可分发 / TestFlight 的 iOS / iPadOS 包
   ```

#### Android 构建步骤（macOS / Windows / Linux 均可）

1. **前置依赖**：安装 **Android Studio**（含 Android SDK Platform 与 **NDK**），配置环境变量 `ANDROID_HOME`、`NDK_HOME` 与 `JAVA_HOME`，并添加 Android Rust 编译目标：
   ```bash
   rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
   ```
2. **初始化并运行 / 打包**：
   ```bash
   cd cross-platform/apps/tauri
   cargo tauri android init   # 首次生成 Gradle 工程（src-tauri/gen/android）
   cargo tauri android dev    # 在模拟器或 USB 调试平板上运行
   cargo tauri android build  # 生成 APK / AAB 安装包
   ```

### 3.3 移动端能力边界说明

前端启动时会调用 `platform_info` 探测当前运行环境的能力标识，自动隐藏当前平台不支持的入口并给出清晰引导：

| 能力项 | 桌面端（macOS / Win / Linux） | 移动端（Tauri Mobile） | Web / PWA |
| :--- | :---: | :---: | :---: |
| `isMobile` | `false` | `true` | — |
| 原生 Rust 矢量 PDF 导出（`inkboard-core`） | ✅ 原生 IPC | ✅ 原生 IPC | ✅ WASM 离线生成 |
| OpenAI 兼容 API（四模块独立路由） | ✅ Rust 原生免 CORS | ✅ Rust 原生免 CORS | ✅ 浏览器 `fetch`（支持 CORS 代理或经 Bridge 转发） |
| 本地直接派生 ACP 子进程（`supportsAcp`） | ✅ `true` | ❌ `false`（移动沙箱限制） | ❌ `false`（浏览器沙箱限制） |
| 托管 Bridge 服务端（`supportsBridgeServer`） | ✅ `true` | ❌ `false` | ❌ `false` |
| 作为客户端连接 Companion Bridge 调用桌面 ACP | ✅ 支持（可选） | ✅ 推荐方式 | ✅ 推荐方式 |
| 操作系统钥匙串（`supportsKeychain`） | ✅ `true` | 视平台安全存储配置 | 浏览器本地存储（不经过第三方服务器） |

> [!NOTE]
> 在 iPadOS 与 Android 上，你可以搭配系统云盘（如 iCloud Drive、OneDrive 或 Syncthing）同步 `.inkboard` v2 文件，再配合电脑端开启的 **Local Companion Bridge**，即可实现「平板自然手写 + 电脑端本地 ACP 实时自动检查与公式转写」的完整工作流。

---

## 相关文档

- [跨平台项目总览与快速开始](./README.md)
- [AI 能力与矢量 PDF 导出指南（Stage 2）](./ai-and-pdf-guide.md)
- [技术架构详解（方案 A2）](./architecture.md)
- [`.inkboard` v2 文件格式规范](./inkboard-format-v2.md)
- [分阶段路线图（Stage 0 – Stage 3）](./stage-roadmap.md)
- [Stage 3 技术契约（英文参考）](../contracts/STAGE3_CONTRACT.md)
