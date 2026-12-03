# AGENTS.md

给在本仓库工作的 AI 编码代理（Claude Code、Codex、Antigravity 等）的说明。本文件是唯一维护的项目说明；`CLAUDE.md` 只是引用它，项目说明的改动都写在这里。

Inkboard：轻量、低延迟的跨平台矢量手写白板（基于方案 A2：纯 Rust 核心 → WASM + Tauri v2 + React/TypeScript + 三层 Canvas 2D），覆盖 macOS、Windows、Linux、iPadOS、Android 与 Web / PWA。界面文字（菜单、提示、错误）是中文，代码和注释用英文。

> 历史 macOS-only Swift/AppKit 原型（原 `Sources/`、`Package.swift`、`Support/`、`scripts/` 与 `cross-platform/golden/tools/`）已移除，现在 macOS 与其余五端均统一基于 `cross-platform/` 构建；`test/` 样本与 `cross-platform/golden/fixtures/` 保留为回归基线。

## 常用命令

```bash
# 1. Rust 核心 / ACP / Bridge / Tauri IPC 测试（排除需 wasm32 目标的 inkboard-wasm）
cd cross-platform
cargo test --workspace --exclude inkboard-wasm
cargo test -p inkboard-desktop

# 2. 编译 WASM + 前端类型检查 / 测试 / 生产构建
cd cross-platform/web
npm run build:wasm           # 编译 crates/inkboard-wasm -> web/src/wasm/pkg（全新检出或改 Rust core/wasm 后必跑）
npm run typecheck            # TypeScript 类型检查
npm test                     # Vitest 全量测试（几何/WASM Golden、前端状态、压感、AI、Bridge/ACP Mock）
npm run build                # tsc + vite build -> web/dist
npm run dev                  # 本地 Web / PWA 开发服务器

# 3. 独立 Local Companion Bridge（供浏览器 / 平板调用桌面 ACP 与免 CORS OpenAI 代理）
cd cross-platform
cargo run -p inkboard-bridge            # 仅本机 127.0.0.1:18420
cargo run -p inkboard-bridge -- --lan   # 局域网 0.0.0.0:18420 + Bearer Token 鉴权

# 4. Tauri v2 桌面端开发与打包（macOS / Windows / Linux）
cd cross-platform/apps/tauri
npm run dev                  # tauri dev（自动拉起前端 5173）
npm run build -- --bundles app   # 仅打包 macOS .app -> cross-platform/target/release/bundle/macos/Inkboard.app
npm run build                # 打包全部默认目标
```

- **更新本机 `/Applications/Inkboard.app`（macOS）**：
  - 退出运行中的应用优先使用 `osascript -e 'tell application id "local.inkboard.crossplatform" to quit'`，避免直接强杀丢掉未保存状态。
  - 复制后执行 ad-hoc 重签名以保持 `Identifier=local.inkboard.crossplatform`（钥匙串访问依赖该标识）：
    ```bash
    rm -rf /Applications/Inkboard.app
    ditto cross-platform/target/release/bundle/macos/Inkboard.app /Applications/Inkboard.app
    codesign --force --deep --sign - /Applications/Inkboard.app
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/Inkboard.app
    ```
- **测试依赖注意**：
  - `test/*.inkboard` 与 `cross-platform/golden/fixtures/*.json` 是 Rust（`inkboard-core`、`inkboard-wasm`、`inkboard-desktop`）和 Web（`wasmGolden.test.ts`、`inkboardJson.test.ts`）测试直接读取的回归样本，不要删除或破坏。
  - `inkboard-acp` 的离线测试通过 `/usr/bin/python3` 启动 `cross-platform/crates/inkboard-acp/tests/fixtures/mock_agent.py`，不联网。
  - 改动 `crates/inkboard-core` 或 `crates/inkboard-wasm` 后，如要在 Web 侧生效或跑 `wasmGolden.test.ts`，记得在 `cross-platform/web` 重新执行 `npm run build:wasm`。

## 架构概览

目录以 `cross-platform/` 为主体，坐标系全局统一为画布坐标（y 轴向下），仅矢量 PDF 导出内部转换为 PDF y-up 坐标系。

### 1. Rust Workspace（`cross-platform/crates/`）

- `inkboard-core`：纯 Rust 核心引擎（零 UI / OS 依赖）：
  - `smoother.rs` / `geometry.rs`：向心 Catmull-Rom 增量平滑（`pressureSmoothing = 0.45`）、压感半径曲线 `r = max(0.35, width * 0.5 * (0.3 + p^0.8))`、逆时针圆与外切梯形 `Stamper` 与紧凑 `Float64Array` 路径命令流（`0 M / 1 L / 2 C / 3 Z`），供单次 `nonzero` 填充。
  - `ops.rs`：擦除并保色切分、套索/矩形框选（默认阈值 0.5）、点击命中、平移、插入/删除空间、图片等比例缩放。
  - `layout.rs` / `pages.rs`：纯矢量分块（`text`、`formula`、`drawing`、`diagram`、`image`、`figure`，支持 `useGroups` AI 分组）与 `PageAssembler` 按块装页。
  - `store.rs`：冻结 `.inkboard` v1/v2 JSON 无损读写（坐标与压力 1/100 舍入，默认黑色省略 `color`，保留 `images`、`labels`、`groups`、`autoCheck`）。
  - `auto_check.rs` / `prompts.rs` / `reply_json.rs`：自动检查状态机、固定/开放页、块号回复解析与冻结提示词。
  - `latex_mathml.rs`：零依赖 LaTeX → 原生 MathML 转换器（供自动检查详情弹窗渲染公式）。
  - `pdf.rs`：纯 Rust 矢量 PDF 1.4 生成器（A4 纵向，矢量笔迹 + 嵌入图片，WASM 与桌面原生共用）。
- `inkboard-wasm`：`wasm-bindgen` 桥接层，向前端暴露冻结契约 `InkEngineApi`（`web/src/wasm/contract.ts`）。
- `inkboard-acp`：纯 Rust 通用 ACP 客户端（stdio JSON-RPC、Antigravity / Claude Code / Codex 预设探测、进程池、`npx` 防静默下载、零文件/终端只读权限拒绝）。
- `inkboard-bridge`：Local Companion Bridge 受鉴权 REST 服务与独立 CLI（默认 `127.0.0.1:18420`，`--lan` 启用局域网与 Bearer Token 鉴权），转发桌面 ACP 与免 CORS OpenAI 请求。

### 2. Web / PWA 前端（`cross-platform/web/src/`）

- `canvas/`：
  - 三层叠加 Canvas 2D（`renderer.ts` / `draw.ts`）：`static`（白纸、点格、贴图、连续同色合批缓存笔迹 + 抬笔快速增量叠画）、`live`（`desynchronized` 低延迟当前笔画）、`overlay`（选区、套索/框选、移动/缩放/插入空间预览、分块与自动检查叠加层）。
  - 输入与压感管线（`input.ts` / `pressure.ts`）：统一 `PointerEvent` + `getCoalescedEvents()` + `getPredictedEvents()`，防误触开关（开启时单指触控平移、手掌不落墨，双指捏合缩放/平移始终可用）；压感按优先级解析：
    1. Tauri macOS 原生 `NSEvent` 桥接 `window.__INKBOARD_NATIVE_PRESSURE__`（覆盖 `WKWebView` 把数位板/随航压平为 `mouse` 或 `0.5/0` 的问题，并读取 Force Touch `NSEventTypePressure`）；
    2. 标准 `PointerEvent.pressure`（`pen` / `touch`，含合并子事件掉 `0` 时向父事件 `e.pressure` 与上一点压力回退）；
    3. macOS 浏览器下 WebKit 私有 Force Touch 事件（`webkitmouseforcewillbegin` / `webkitmouseforcedown` / `webkitmouseforcechanged` / `webkitmouseforceup`），曲线与原版 macOS 一致（轻按 `0.25..0.85`，重按 `0.85..1.0`）；
    4. 普通鼠标回退固定 `0.6`。
- `model/`：画板快照撤销栈（`history.ts`）、状态管理（`store.ts`）、工具与偏好持久化（`tools.ts` / `preferences.ts`）、IndexedDB 离线文档存储（`storage.ts`）。
- `ai/`：四大独立 AI 模块（`formula` 局部转换、`document` 全局转换、`segmentation` 分块识别、`check` 自动检查），按模块独立选择服务/模型/思考强度；支持直连 OpenAI 兼容 API、Tauri IPC 代理/本地 ACP、以及 Companion Bridge。
- `platform/`：平台适配器（`webAdapter.ts` / `tauriAdapter.ts`），统一文件存取、系统钥匙串、原生菜单事件、OpenAI 代理、ACP 与 Bridge 调用。
- `ui/`：工具栏分体下拉按钮、防误触开关、设置弹窗、自动检查详情（原生 MathML）、中文文案契约（`copyTypes.ts` / `copy.ts`）。

### 3. Tauri v2 壳层（`cross-platform/apps/tauri/`）

- `src-tauri/src/`：
  - `lib.rs` / `commands.rs` / `files.rs` / `keychain.rs` / `menu.rs`：桌面端（macOS / Windows / Linux）链接 `inkboard-core`、`inkboard-acp`、`inkboard-bridge` 与 OS 钥匙串，支持 `.inkboard` 文件关联、同目录 `.md` 落盘、原生菜单与原生 PDF 导出；移动端（iOS / Android）自动裁剪桌面能力。
  - `pressure.rs`（仅 `#[cfg(target_os = "macos")]`）：通过 `objc2-app-kit` 注册主线程 `NSEvent` 本地事件监听（`LeftMouseDown/Dragged/Up`、`TabletPoint`、`TabletProximity`、`Pressure`、`MouseCancelled`），仅按事件类型安全读取合法属性并过滤主窗口；在事件送达 `WKWebView` 前直接调用 `WKWebView::evaluateJavaScript_completionHandler` 同步推送 `window.__INKBOARD_NATIVE_PRESSURE__`（变化阈值 `0.004`，普通鼠标拖动零开销；抬笔保留末值与 `down: false` 供尾帧平滑过渡）。

## 详细设计文档

- 架构与路线：[cross-platform/docs/README.md](cross-platform/docs/README.md)、[cross-platform/docs/architecture.md](cross-platform/docs/architecture.md)、[cross-platform/docs/stage-roadmap.md](cross-platform/docs/stage-roadmap.md)
- `.inkboard` v2 格式规范：[cross-platform/docs/inkboard-format-v2.md](cross-platform/docs/inkboard-format-v2.md)
- AI、自动检查与 PDF：[cross-platform/docs/ai-and-pdf-guide.md](cross-platform/docs/ai-and-pdf-guide.md)、[docs/auto-check.md](docs/auto-check.md)
- 桌面/移动端与 Companion Bridge：[cross-platform/docs/desktop-mobile-bridge-guide.md](cross-platform/docs/desktop-mobile-bridge-guide.md)
- 冻结接口契约：`cross-platform/contracts/ARCHITECTURE_CONTRACT.md`、`STAGE2_CONTRACT.md`、`STAGE3_CONTRACT.md`
