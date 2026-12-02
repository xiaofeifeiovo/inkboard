# `.inkboard` v2 文件格式规范

本文档定义 Inkboard 跨平台版与 macOS AppKit 原版共同遵守的 **冻结 `.inkboard` v2 JSON 文件格式**。该格式由 macOS 参考实现 `Sources/InkboardCore/BoardStore.swift` 与跨平台契约 `cross-platform/contracts/ARCHITECTURE_CONTRACT.md` 共同锁定，保证所有平台读写 100% 双向互通。

---

## 1. 基本约定

- **编码**：UTF-8 编码的标准 JSON 文档，文件扩展名为 `.inkboard`（macOS UTI：`local.inkboard.board`）。
- **画布坐标系**：浮点数画布单位（`f64`），原点位于左上角，**x 轴向右、y 轴向下**。
- **坐标与压力舍入规则（1/100 舍入）**：写入 `strokes[].points`（每个点的 `x, y, pressure`）与 `images[].frame`（`x, y, width, height`）时，统一按以下公式保留至 0.01 精度，以减小文件体积并使 diff 稳定：
  $$\text{round}_{100}(v) = \frac{\operatorname{round}(v \times 100.0)}{100.0}$$
- **规范化 UUID 格式与确定性排序**：
  - 所有笔画与图片共享同一 UUID 命名空间，序列化为标准 **大写连字符形式**（如 `550E8400-E29B-41D4-A716-446655440000`，与 Swift `UUID.uuidString` 完全一致）。
  - 凡表示集合的 ID 数组（`labels[].strokes`、`groups[].strokes`、`autoCheck.checks[].strokes`、`autoCheck.pages[].ids`），写入前必须按大写 UUID 字符串**字典序升序排序**；`labels` 数组本身再按每条记录首个笔画 ID 的字典序排序，确保同一画板重复保存字节稳定。

---

## 2. 顶层结构与完整字段参考

### 2.1 顶层对象

| 字段 | 类型 | 必填 | 默认/省略规则 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `version` | `integer` | 是 | 写入固定为 `2` | 文件格式版本号；读取时兼容 `1` 与 `2` |
| `strokes` | `StrokeRecord[]` | 是 | 空画板为 `[]` | 全部笔迹，按绘制顺序（Z-order 从下到上）排列 |
| `images` | `ImageRecord[]` | 否 | v1 无此字段；v2 写入为数组（可为空 `[]`） | 全部贴图，按层级从下到上排列，始终绘制在笔迹下方 |
| `labels` | `LabelRecord[]` | 否 | 为空时省略 | 单行或单图形的分块类型覆盖标签（本地计算模式「识别分块类型」产出） |
| `groups` | `LabelRecord[]` | 否 | 为空时省略 | AI 辅助分块产出的笔画分组与类型（`useGroups = true` 时生效） |
| `autoCheck` | `AutoCheckObject` | 否 | 为空状态时省略 | 自动检查开关、块级检查结果与固定页缓存（独立于撤销栈） |

### 2.2 `strokes[]`（笔迹记录）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` (UUID) | 是 | 笔迹唯一标识（大写 UUID） |
| `width` | `number` | 是 | 名义笔宽（画布单位直径；预设为细 `1.6` / 中 `2.6` / 粗 `4.5`） |
| `points` | `number[]` | 是 | 扁平三元组 `[x0, y0, p0, x1, y1, p1, ...]`，长度至少为 `3`（否则解码丢弃）；压力 `p` 归一化至 `[0, 1]`，写入前经 1/100 舍入 |
| `color` | `string \| null` | 否 | sRGB 十六进制颜色 `#RRGGBB` 或 `#RRGGBBAA`。**不透明纯黑（`#000000`，alpha 255）写入时省略**；读取时缺失、为 `null` 或格式非法均回退为不透明纯黑 |

### 2.3 `images[]`（贴图记录）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` (UUID) | 是 | 贴图唯一标识（大写 UUID，与笔迹共用 ID 空间） |
| `frame` | `[number, number, number, number]` | 是 | `[x, y, width, height]`（画布坐标，1/100 舍入）；解码时要求长度为 `4` 且 `width > 0 && height > 0`，否则跳过 |
| `data` | `string` (Base64) | 是 | 标准 Base64 编码的 PNG 或 JPEG 原始图像字节 |

### 2.4 `labels[]` 与 `groups[]`（分块标签 / AI 分组）

两者共用同一记录结构：

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `strokes` | `string[]` (UUID) | 是 | 组成该行/单元或分组的笔迹 ID 列表（写入时大写字典序排序） |
| `kind` | `string` | 是 | 块类型枚举：`text` / `formula` / `drawing` / `diagram` / `image` / `figure`。<br>**注意**：`groups` 仅接受 `text`、`formula`、`drawing`、`diagram` 四种类型，`image` 与 `figure` 在解码时忽略 |

### 2.5 `autoCheck`（自动检查状态）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `enabled` | `boolean` | 是 | 当前文稿的自动检查开关状态 |
| `nextTag` | `integer` | 是 | 下一个分配的块编号计数（生成 `B1`、`B2`…，永不复用）；解码时需满足 `nextTag > 0` |
| `checks` | `BlockCheckRecord[]` | 是 | 各已检查块的 AI 判定记录 |
| `pages` | `FixedPageRecord[]` | 是 | 已完成转写并固定的历史页面列表（按页序排列） |

**`autoCheck.checks[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `tag` | `string` | 永久块号（如 `"B1"`、`"B12"`），绝不重新编号 |
| `strokes` | `string[]` (UUID) | 检查时该块包含的笔迹 ID 集合（大写字典序排序） |
| `reading` | `string` | AI 识别到的内容（含 LaTeX 公式），供详情弹窗核对是否误读 |
| `dismissed` | `boolean` | 是否已被用户点击「忽视」（隐藏警告/错误框直至重查） |
| `issues` | `CheckIssueRecord[]` | 问题列表（空数组表示无误） |

**`issues[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `severity` | `"warning" \| "error"` | 问题严重级别（`warning` 黄框 / `error` 红框） |
| `summary` | `string` | 一句话问题摘要 |
| `detail` | `string` | 详细说明（可包含 LaTeX 公式） |
| `related` | `string[]` | 关联块号列表（如 `["B1"]`，表示与该块矛盾或依赖） |

**`autoCheck.pages[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `ids` | `string[]` (UUID) | 固定时该页包含的全部笔迹与贴图 ID（大写字典序排序） |
| `rect` | `[number, number, number, number]` | `[x, y, width, height]`（画布坐标）；解码时要求长度为 `4` 且 `width > 0 && height > 0` |
| `tags` | `string[]` | 该页按阅读顺序排列的块号列表（如 `["B1", "B2"]`） |
| `markdown` | `string` | 带 `<!-- B1 -->` 块号注释的页面 Markdown 转写，供后续页与全局转换复用 |

---

## 3. 带注释的完整 JSON 示例

```json
{
  "version": 2,
  "strokes": [
    {
      "id": "A1B2C3D4-1111-4222-8333-444455556666",
      "width": 2.6,
      "points": [120.5, 84.25, 0.58, 121.48, 84.3, 0.62, 122.5, 84.4, 0.6]
    },
    {
      "id": "B2C3D4E5-2222-4333-8444-555566667777",
      "width": 2.6,
      "color": "#1D4ED8",
      "points": [140.0, 128.75, 0.6, 152.35, 128.9, 0.65]
    }
  ],
  "images": [
    {
      "id": "C3D4E5F6-3333-4444-8555-666677778888",
      "frame": [420.0, 60.5, 320.0, 240.0],
      "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    }
  ],
  "labels": [
    {
      "strokes": [
        "B2C3D4E5-2222-4333-8444-555566667777"
      ],
      "kind": "formula"
    }
  ],
  "groups": [
    {
      "strokes": [
        "A1B2C3D4-1111-4222-8333-444455556666",
        "B2C3D4E5-2222-4333-8444-555566667777"
      ],
      "kind": "formula"
    }
  ],
  "autoCheck": {
    "enabled": true,
    "nextTag": 2,
    "checks": [
      {
        "tag": "B1",
        "strokes": [
          "A1B2C3D4-1111-4222-8333-444455556666",
          "B2C3D4E5-2222-4333-8444-555566667777"
        ],
        "reading": "$$E = mc^2$$",
        "dismissed": false,
        "issues": []
      }
    ],
    "pages": [
      {
        "ids": [
          "A1B2C3D4-1111-4222-8333-444455556666",
          "B2C3D4E5-2222-4333-8444-555566667777",
          "C3D4E5F6-3333-4444-8555-666677778888"
        ],
        "rect": [96.0, 36.0, 668.0, 288.0],
        "tags": ["B1"],
        "markdown": "<!-- B1 -->\n$$E = mc^2$$"
      }
    ]
  }
}
```

> **说明**：上例第一笔省略了 `color` 字段，表示不透明黑色（`#000000`）；第二笔带有 `"color": "#1D4ED8"`（预设蓝色）。

---

## 4. 关键兼容与修剪规则

### 4.1 v1 向后兼容

- 早期 `version: 1` 文件仅含 `version` 与 `strokes`（无 `images`、`labels`、`groups`、`autoCheck` 且笔迹不含 `color`）。
- 所有解码器必须无缝打开 v1 文件：缺失的 `images` 视为空数组，缺失的 `color` 视为不透明黑色，重新保存时自动升级写入 `version: 2`。

### 4.2 颜色编码与解析规则

- **写入**：
  - 若 `color == (0, 0, 0, 255)`（不透明纯黑），`color` 字段**必须省略**（不写 `"#000000"`），保持与不含颜色的旧版 v2 文件完全向后兼容。
  - 其他不透明色（`alpha == 255`）写为大写 6 位 `#RRGGBB`（如 `#1D4ED8`）。
  - 半透明色（`alpha < 255`）写为大写 8 位 `#RRGGBBAA`。
- **读取**：
  - 去除首尾空白，允许省略前导 `#`，接受 6 位（alpha 补 `255`）或 8 位十六进制数字（大小写不敏感）。
  - 缺失、`null` 或无法解析时一律静默回退为不透明纯黑 `#000000`，不抛解码错误。

### 4.3 失效 ID 修剪规则（Stale ID Pruning）

由于用户可能擦除、删除笔迹或删去贴图，读写时必须对引用 ID 的元数据执行确定性清理（令 `presentStrokes` 为当前存活笔迹 ID 集合，`presentAll` 为当前存活笔迹与贴图 ID 并集）：

1. **`labels`（严格全集匹配）**：
   - 只要某条记录的 `strokes` 为空、包含**任意一条**已不存在的笔迹 ID（`!strokes.isSubset(of: presentStrokes)`），或 `kind` 非法，即整条丢弃。
   - 清理后无剩余记录时，写入时省略 `labels` 键。
2. **`groups`（交集收缩）**：
   - 仅保留 `kind ∈ {text, formula, drawing, diagram}` 的记录，并将 `strokes` 与 `presentStrokes` 取交集（`restricted(to: presentStrokes)`）。
   - 取交集后为空的组丢弃；清理后无剩余组时，写入时省略 `groups` 键。
3. **`autoCheck`（非空交集保留）**：
   - `checks` 中与 `presentStrokes` **完全不相交**（`isDisjoint`）的记录丢弃；只要仍有至少一笔存活就予以保留，供自动检查识别为「已修改的块」。
   - `pages` 中与 `presentAll` **完全不相交**（`isDisjoint`）或 `rect` 无效的固定页丢弃。
   - 若清理后满足 `!enabled && checks.isEmpty && pages.isEmpty`（即 `isEmpty`），写入时省略 `autoCheck` 键。

---

## 5. 跨版本无损互通保证

在 Stage 1（Web / PWA 尚未上线 AI 自动检查 UI 之前），跨平台版仍对 `.inkboard` v2 提供**端到端无损兼容承诺**：

- **保留未知/未来阶段业务状态**：在 Web Stage 1 中打开一份由 macOS 原版保存、包含完整 `labels`、`groups` 与 `autoCheck` 数据的 `.inkboard` 文稿时，`inkboard-core` 会完整解码并在内存中保留 `autoCheck` 状态（界面给予温和提示「已保留文稿中的自动检查记录」）。
- **编辑后再保存不丢数据**：用户在 Web 端增删笔迹、平移内容或贴图后重新保存为 `.inkboard` 时，除按 §4.3 规则清理已彻底删除的失效引用外，所有未受影响的 `autoCheck` 开关、块级判定、已忽视标记与固定页 Markdown 均原样写回，再次用 macOS 原版打开时自动检查状态与历史固定页完好无损。
