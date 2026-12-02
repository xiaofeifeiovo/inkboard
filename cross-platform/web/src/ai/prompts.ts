/**
 * Prompt builders of macOS `AutoCheckPrompts` (the constant parts come from `engine.aiPrompts()`).
 * Wording is frozen: the answer formats are a contract with the reply parsers.
 */
import type { AiPromptBundle } from '../wasm/contract';

const tagList = (tags: readonly string[]) => tags.join('、');

export function blockComment(tag: string): string {
  return `<!-- ${tag} -->`;
}

/** Text right before a block image ("B3："). */
export function blockLabel(tag: string): string {
  return `${tag}：`;
}

/** After a re-sent block image: the earlier verdict as an answer-format JSON object. */
export function previousVerdict(json: string): string {
  return `此块之前的检查结果：${json}`;
}

export function checkBlock(tag: string): string {
  return `下面图片是新写完的块 ${tag}。请只判断 ${tag}，按上述 JSON 格式输出结果：`;
}

export function recheckBlock(tag: string, later: readonly string[]): string {
  const other = later.filter((t) => t !== tag);
  if (other.length === 0) {
    return `块 ${tag} 已经修改或补充了内容，它之前的版本和检查结果全部作废。下面图片是 ${tag} 的最新内容。请只重新判断 ${tag}，按上述 JSON 格式输出结果：`;
  }
  const laterList = tagList(other);
  const targets = tagList([tag, ...other]);
  return `块 ${tag} 已经修改或补充了内容，它之前的版本和检查结果全部作废。下面图片是 ${tag} 的最新内容。请根据新图片重新判断 ${tag}，并结合这一改动重新判断本对话中之前发过图片的后续块 ${laterList}（它们之前的检查结果也作废）。将 ${targets} 全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function recheckFrom(tags: readonly string[], changed: readonly string[]): string {
  const list = tagList(tags);
  const edited = changed.length === 0 ? '' : `其中 ${tagList(changed)} 在上次检查后修改过或尚未检查；`;
  return `下面按阅读顺序给出当前页从 ${tags[0] ?? ''} 起各块的最新内容（每张图片前标有块号）。${edited}这些块之前的检查结果全部作废（前面的块改了，后面的块的前提也可能随之改变）。请结合上文重新判断 ${list}，将它们全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function checkPage(tags: readonly string[]): string {
  if (tags.length === 0) return '下面图片是当前页，本页没有需要判断的块。请只输出 {"blocks": []}。';
  const list = tagList(tags);
  return `下面图片是当前页，图中用红框和块号标出了各个块。请只判断以下块：${list}（图上若还有其他块号，仅作上下文，不要输出在结果里）。将 ${list} 全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function checkAndTranscribePage(tags: readonly string[], modified: readonly string[], prompts: AiPromptBundle): string {
  const lines: string[] = [];
  if (tags.length === 0) {
    lines.push('下面图片是这一页的完整内容，图中用红框和块号标出了各个块。本页没有需要判断的块，JSON 部分输出 {"blocks": []} 即可。');
  } else {
    const list = tagList(tags);
    lines.push(`下面图片是这一页的完整内容，图中用红框和块号标出了各个块。请只判断以下块：${list}（图上若还有其他块号，只转写、不要放进 JSON 的 blocks 里）。`);
  }
  if (modified.length > 0) lines.push(`其中 ${tagList(modified)} 已经修改过，之前对它们的检查结果全部作废，请按最新图片重新判断。`);
  lines.push(
    `请按上述格式先输出 JSON，再单独一行输出 ${prompts.pageMarker}，最后输出这一页完整的 Markdown 转写（包含图上所有块，每个标有块号的块前加如 ${blockComment('B12')} 的注释）：`,
  );
  return lines.join('\n');
}

export function recheckLater(tags: readonly string[], changed: readonly string[]): string {
  if (tags.length === 0) return '没有需要重新判断的块。请只输出 {"blocks": []}。';
  const list = tagList(tags);
  if (changed.length === 0) {
    return `请根据上面的最新文字内容，重新判断以下块：${list}（这些块之前的检查结果作废）。只判断这些块，将它们全部写入 JSON 的 blocks 数组并按上述格式输出。`;
  }
  return `前面的块 ${tagList(changed)} 已经修改，请结合这一改动与上面的最新文字内容，重新判断以下块：${list}（这些块之前的检查结果作废）。只判断这些块，将它们全部写入 JSON 的 blocks 数组并按上述格式输出。`;
}

/** "第 2/3 页：" before each page image of 全局转换 / 识别分块. */
export function pageCaption(index: number, count: number): string {
  return `第 ${index + 1}/${count} 页：`;
}
