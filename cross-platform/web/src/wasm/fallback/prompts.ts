/**
 * Wave-1 dev bridge: the frozen prompt constants of macOS Inkboard, character for character
 * (`AISettings.defaultFormulaPrompt` / `defaultDocumentPrompt`, `BlockLabeling.prompt`,
 * `BlockSegmentation.prompt`, `AutoCheckPrompts`). Their answer formats are a contract with the
 * parsers in `autoCheck.ts`; change both sides together (and the Rust core in Wave 2).
 */
import type { AiPromptBundle } from '../contract';

export const PAGE_MARKER = '<!-- PAGE -->';

/** "<!-- B12 -->": put before each block in a page transcription. */
export function blockComment(tag: string): string {
  return `<!-- ${tag} -->`;
}

export const DEFAULT_FORMULA_PROMPT =
  '图片里是一个手写的数学公式。请只输出它的 LaTeX 代码：不要加 $、$$、\\[ \\] 之类的定界符，不要用代码块包起来，也不要任何解释。公式有多行时用 aligned 环境。不要调用任何工具。';

export const DEFAULT_DOCUMENT_PROMPT = `这些图片是同一份手写笔记，按阅读顺序分成了几页（很长的段落偶尔会跨页）。请把全部内容整理成一份 Markdown 文档：
- 忠实保留原文的语言和内容，不要补充或删减观点；
- 按内容的结构使用标题、列表、表格；
- 数学公式写成 LaTeX，行内用 $…$，独立成行的用 $$…$$；
- 看不清的字写成 [?]；图形或草图用一句话描述，写成「> 图：…」；
- 笔记里可能贴有截图或照片（上面可能有手写批注），同样用一句话概括它和批注的要点，写成「> 图：…」，不要逐字抄录截图里的文字。
只输出 Markdown 正文，不要用代码块包起来，也不要额外说明。不要调用任何工具。`;

export const BLOCK_LABELING_PROMPT = `这些图片是同一份手写笔记，按阅读顺序分成了几页。图中用红色方框和编号标出了一些区域：
- L 开头的编号（如 L3）是一行书写。判断它是 text（文字，可以夹带行内公式）还是 formula（单独的数学公式或推导）。
- G 开头的编号（如 G2）是一块图形。判断它是 drawing（手绘图、草图）、diagram（示意图、流程图、坐标图、表格等由线条和标注组成的图）、formula（其实是公式，比如大的矩阵）还是 text（其实是文字）。
只输出一个 JSON 对象，键是编号，值是类型，每个编号都要给出，例如：{"L1": "text", "L2": "formula", "G1": "diagram"}
不要输出其他内容，不要用代码块包起来，不要调用任何工具。`;

export const BLOCK_SEGMENTATION_PROMPT = `这些图片是同一份手写笔记，按阅读顺序分成了几页。图中用红色方框和编号标出了各个单元（L 开头如 L3 是一行书写，G 开头如 G2 是一块图形）；红框和编号只是位置标记，不是笔记内容。

请把这些编号单元分组成块，并给出每个块的类型：
- 什么算一个块：一个文字段落（可能有多行）、一个独立公式或一段多行推导（例如以「=」开头接着上一行写的行，与上一行属于同一个推导）、一张图（连同贴在它旁边的标注）。同一个段落、公式或图被拆成多个编号时，合并成一个块。
- 不要把意思上无关的内容合在一起；左右分栏的内容属于不同的块，不要跨栏合并。
- 每个编号恰好属于一个块，所有编号都要给出；单元只能合并，不能拆开。
- 块按阅读顺序列出。

每个块的 kind 只能是以下四个值之一：
- text：文字段落（可以夹带行内公式，包括被标成 G 的文字）。
- formula：单独成行的数学公式或多行推导（包括被标成 G 的大公式、矩阵等）。
- drawing：手绘图、草图。
- diagram：示意图、流程图、坐标图、表格等由线条和标注组成的图。

只输出一个 JSON 对象，格式严格如下：
{"blocks": [{"units": ["L1"], "kind": "text"}, {"units": ["L2", "L3"], "kind": "formula"}, {"units": ["G1"], "kind": "diagram"}]}
不要用代码块包起来，不要输出其他内容，不要调用任何工具。`;

const JSON_ONLY_OUTPUT_RULE = '只输出上面的 JSON 对象，不要用代码块包起来，不要输出任何额外说明，不要调用任何工具。';

const PAGE_TRANSCRIPTION_FORMAT = `页转写的 Markdown 要求：
- 必须照原样转写这一页的全部内容，不要改正笔迹中的任何错误（公式写错、符号遗漏、推导错误等都要如实保留，后续检查会以这份转写为依据）。
- 图中的红框和块号（如 B1、B2）只是位置标记，不要把它们转写成正文。
- 按阅读顺序输出；每个标有块号的块，在其内容前单独加一行块号注释，例如：
${blockComment('B12')}
- 忠实保留原文语言和内容，按结构使用标题、列表、表格；数学公式写成 LaTeX，行内用 $…$，独立成行用 $$…$$。
- 看不清的字写成 [?]；图形、草图或贴图（连同上面的手写批注要点）用一句话概括，写成「> 图：…」，不要逐字抄录截图里的文字。`;

export const AUTO_CHECK_RULES = `你的任务是检查手写笔记中的错误。请遵守以下规则：
- 只判断本次明确指定的块；其他块、前面各页的内容以及贴图中的印刷文字都只作为上下文，不要输出在结果里。
- 严重程度（severity）只有两种：
  - "error"：严重错误，会影响后续推导或结论（例如公式写错、定义错误、计算或逻辑错误）。
  - "warning"：描述或写法不准确但不算严重（例如漏写下标、轻微笔误但意思清楚）。
- 如果一个块没有问题，它的 issues 为空数组 []。
- 前面已经标出的错误，由它直接推出的后续结果不要重复报错；若后续块本身引入了新错误，仍需指出。
- 如果问题和前面某个块有关（例如与前面的定义、前提或结论矛盾），在 related 里写出那个块的块号（如 ["B5"]）；无关则写 []。
- 笔迹模糊、看不清写的是什么时，不要判为错误。
- reading 填写你实际读到的该块内容，数学公式用 LaTeX 表示，方便用户核对是否认错字。
- 不要调用任何工具。`;

export const AUTO_CHECK_ANSWER_FORMAT = `检查结果的 JSON 格式如下：
{"blocks": [{"id": "B12", "reading": "读到的内容（公式用 LaTeX）", "issues": [{"severity": "error", "summary": "一句话说明问题", "detail": "说明哪一行、哪里错了、为什么以及应该怎样", "related": ["B5"]}]}]}
要求：
- 本次指定要判断的每一个块都必须出现在 blocks 里，id 必须与给出的块号一致（如 "B12"）。
- 没有问题时 issues 写 []；没有相关块时 related 写 []。
- JSON 必须合法：字符串里的反斜杠要写成两个（例如 LaTeX 的 \\frac 要写成 \\\\frac）。`;

export const CONVERSATION_INTRO = `这是一个多轮对话，用来逐步检查同一页手写笔记里的各个块。每一轮我会发给你一个新写完的块、一个修改后的块、从某个修改过的块起需要一起重新判断的若干块，或标有红框与块号（如 B1、B2）的整页图片；红框和块号只是位置标记，不是笔记内容。前面各页的内容会以 Markdown 给出（块号写在各块前的 ${blockComment('B1')} 注释里），当前页此前已检查的块也会附在上下文中。

${AUTO_CHECK_RULES}

${AUTO_CHECK_ANSWER_FORMAT}

每轮都${JSON_ONLY_OUTPUT_RULE}`;

export const PREVIOUS_PAGES_HEADING = '以下是已整理各页的笔记内容（按页顺序排列，各块前以注释标出块号）：';

export const CHECKED_BLOCKS_HEADING =
  '以下是当前页之前已经检查过的块及其当时的检查结果（仅作上下文，除非后面明确要求重新检查，否则不要输出在结果里）：';

export const NO_VERDICT_NOTE = '此块在上次检查后已修改，尚未重新检查，没有有效的检查结果；仅作上下文，不要输出在结果里。';

export const PAGE_REQUEST_INTRO = `下面会给你一页手写笔记的图片（如有前面各页，会附带它们的转写作为上下文）。图中用红框和块号（如 B1、B2）标出了各个块。你需要同时完成两件事：检查指定的块，并把这一页完整转写成 Markdown。

${AUTO_CHECK_RULES}

${AUTO_CHECK_ANSWER_FORMAT}

${PAGE_TRANSCRIPTION_FORMAT}

回答格式（严格按顺序输出以下三部分，不要用代码块包起来，不要附加任何说明，不要调用任何工具）：
1. 先输出检查结果的 JSON 对象。
2. 接着单独一行输出：
${PAGE_MARKER}
3. 然后输出这一页完整的 Markdown 转写。`;

export const TRANSCRIPTION_REQUIREMENTS = `补充要求（本次只转写下面这一页图片）：
- 图中用红框和块号（如 B1、B2）标出了各个块；红框和块号只是位置标记，不要把它们转写成正文。
- 按阅读顺序输出；每个标有块号的块，在其内容前单独加一行块号注释，例如：
${blockComment('B12')}
- 必须照原样转写，不要改正笔迹中的任何错误（公式写错、符号遗漏、推导错误等都要如实保留，后续检查会以这份转写为依据）。
- 仍然只输出 Markdown（包含上述块号注释），不要用代码块包起来，不要附加说明，不要调用任何工具。`;

export const RECHECK_LATER_INTRO = `前面某页的手写笔记刚刚被修改过。下面按顺序列出已整理各页的最新 Markdown 转写（以及当前页已检查块的识别内容，如有），不附带图片。请你仅根据这些文字内容，重新判断指定的后续块。

${AUTO_CHECK_RULES}

${AUTO_CHECK_ANSWER_FORMAT}
- 本次没有图片，reading 可直接依据上面对应块的转写或识别内容填写（公式用 LaTeX）。

${JSON_ONLY_OUTPUT_RULE}`;

export const READINGS_HEADING = '以下是当前页已检查块的识别内容（尚未整理成页转写，每行开头为块号）：';

export function aiPromptBundle(): AiPromptBundle {
  return {
    defaultFormula: DEFAULT_FORMULA_PROMPT,
    defaultDocument: DEFAULT_DOCUMENT_PROMPT,
    blockLabeling: BLOCK_LABELING_PROMPT,
    blockSegmentation: BLOCK_SEGMENTATION_PROMPT,
    pageMarker: PAGE_MARKER,
    autoCheck: {
      rules: AUTO_CHECK_RULES,
      checkAnswerFormat: AUTO_CHECK_ANSWER_FORMAT,
      conversationIntro: CONVERSATION_INTRO,
      previousPagesHeading: PREVIOUS_PAGES_HEADING,
      checkedBlocksHeading: CHECKED_BLOCKS_HEADING,
      noVerdictNote: NO_VERDICT_NOTE,
      pageRequestIntro: PAGE_REQUEST_INTRO,
      transcriptionRequirements: TRANSCRIPTION_REQUIREMENTS,
      recheckLaterIntro: RECHECK_LATER_INTRO,
      readingsHeading: READINGS_HEADING,
    },
  };
}
