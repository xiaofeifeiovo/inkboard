# Sumink

轻量、低延迟的跨平台矢量手写白板，专注于手绘（数位板）体验、数学推导、自由笔记、AI 辅助整理检查与矢量 PDF 导出。

基于 **Rust 核心（`sumink-core`）→ WASM + Tauri v2 + React/TypeScript + 三层 Canvas 2D** 架构，同一套引擎覆盖 **macOS、Windows、Linux、iPadOS、Android 与 Web / PWA**。

## 核心功能

- **矢量手写与全平台压感**：
  - 向心 Catmull-Rom 样条平滑 + 逆时针压感轮廓非零填充，急转弯无破洞；
  - 钢笔（三档笔宽 + 7 种预设墨水色 + 自定义颜色）、橡皮擦（4 档预设 + 连续滑块 + 保色切分）、套索 / 矩形框选、插入/删除空间、贴图与等比缩放；
  - **压感支持**：macOS Tauri 桌面端内置原生 `NSEvent` 压感桥接（支持 Wacom / 第三方数位板、随航 Apple Pencil 与 MacBook Force Touch 触控板）；macOS 浏览器支持 WebKit Force Touch；iPadOS / Windows / Android 支持标准 `PointerEvent`（Apple Pencil / Surface Pen / S-Pen）与高刷合并/预测采样，并提供防误触（仅笔写）开关。
- **`.sumink` v2 文件与导出（向下兼容 `.inkboard`）**：
  - 开放 JSON 格式（见 [cross-platform/docs/sumink-format-v2.md](cross-platform/docs/sumink-format-v2.md)），兼容 v1/v2 及旧版 `.inkboard` 文稿；
  - 支持导出 PNG 与纯 Rust 矢量 PDF（A4 纵向，按块装页，笔迹放大不模糊，图片嵌入）。
- **四大独立 AI 模块（多后端混合配置）**：
  - **局部转换**（框选公式 → LaTeX 复制到剪贴板）、**全局转换**（整板分页 → Markdown，桌面端直接写入同目录 `.md`）、**分块识别**（本地几何分块 / AI 识别分块类型与分组）、**自动检查**（书写时串行多轮检查 + 画布红/黄框标注 + 原生 MathML 公式详情弹窗）；
  - 四个模块各自独立选择 **OpenAI 兼容 API** 或 **本地 ACP Agent**（内置 Antigravity `agy acp`、Claude Code、Codex 与自定义 Agent）；
  - 通过 **Local Companion Bridge**（`sumink-bridge`）让浏览器与 iPadOS / Android 平板安全复用桌面端 ACP Agent 并免 CORS 代理 OpenAI API。

## 快速开始

### 环境准备

- Rust 工具链（含 `rustup target add wasm32-unknown-unknown`）与 `wasm-pack`
- Node.js（建议 v20+）与 `npm`
- Tauri CLI v2（打包桌面端 / 移动端时需要，已包含在 `cross-platform/apps/tauri` 的 devDependencies 中）

### Web / PWA 开发与测试

```bash
cd cross-platform/web
npm install
npm run build:wasm   # 编译 crates/sumink-wasm -> web/src/wasm/pkg
npm run dev          # 启动本地开发服务器
npm test             # 运行前端与 WASM Golden 回归测试
npm run build        # 类型检查 + 生产构建
```

### Rust 核心与桥接测试

```bash
cd cross-platform
cargo test --workspace --exclude sumink-wasm
```

### Tauri v2 桌面端开发与打包

```bash
cd cross-platform/apps/tauri
npm install
npm run dev                      # 开发模式运行
npm run build -- --bundles app   # 仅打包 macOS .app
npm run build                    # 打包当前平台安装包
```

macOS 打包产物位于 `cross-platform/target/release/bundle/macos/Sumink.app`。安装到 `/Applications` 时建议执行 ad-hoc 重签名以保持稳定的应用标识（便于系统钥匙串保存 API Key）：

```bash
rm -rf /Applications/Sumink.app
ditto cross-platform/target/release/bundle/macos/Sumink.app /Applications/Sumink.app
codesign --force --deep --sign - --identifier local.sumink.crossplatform /Applications/Sumink.app
```

## 文档导航

- 跨平台项目总览与快速开始：[cross-platform/docs/README.md](cross-platform/docs/README.md)
- 技术架构详解：[cross-platform/docs/architecture.md](cross-platform/docs/architecture.md)
- AI 能力与矢量 PDF 指南：[cross-platform/docs/ai-and-pdf-guide.md](cross-platform/docs/ai-and-pdf-guide.md)
- 桌面端、移动端与 Local Companion Bridge 指南：[cross-platform/docs/desktop-mobile-bridge-guide.md](cross-platform/docs/desktop-mobile-bridge-guide.md)
- `.sumink` v2 文件格式规范：[cross-platform/docs/sumink-format-v2.md](cross-platform/docs/sumink-format-v2.md)
- 自动检查设计文档：[docs/auto-check.md](docs/auto-check.md)
