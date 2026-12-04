use crate::grapheme::characters;
#[path = "reply_json.rs"]
mod reply_json;
pub use crate::prompts::*;
use crate::{
    pages, BlockCheck, BlockGroup, CheckIssue, CheckSeverity, FixedPage, Id, Ids, InkBlock,
    InkBlockKind, InkPage, PageOptions, Rect,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckUnit {
    pub stroke_ids: Vec<Id>,
    pub bounds: Rect,
    pub kind: InkBlockKind,
    pub image_ids: Vec<Id>,
    pub block_index: usize,
}
impl CheckUnit {
    pub fn ids(&self) -> Ids {
        self.stroke_ids.iter().copied().collect()
    }
}

pub fn auto_check_units(blocks: &[InkBlock]) -> Vec<CheckUnit> {
    fn visit(b: &InkBlock, images: &[Id], index: usize, out: &mut Vec<CheckUnit>) {
        if b.kind == InkBlockKind::Figure {
            let mut background = images.to_vec();
            background.extend(b.image_ids.iter().filter(|id| !images.contains(id)));
            for child in &b.children {
                visit(child, &background, index, out);
            }
        } else if b.kind != InkBlockKind::Image && !b.stroke_ids.is_empty() {
            out.push(CheckUnit {
                stroke_ids: b.stroke_ids.clone(),
                bounds: b.bounds,
                kind: b.kind,
                image_ids: images.to_vec(),
                block_index: index,
            });
        }
    }
    let mut out = vec![];
    for (i, b) in blocks.iter().enumerate() {
        visit(b, &[], i, &mut out);
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckUnitStatus {
    Unchecked,
    Checked { tag: String },
    Modified { tag: String },
}
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{200b}')
}
fn horizontal_space(c: char) -> bool {
    matches!(
        c,
        '\t' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200b}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}
pub fn tag_number(tag: &str) -> Option<i64> {
    let t = tag
        .trim_matches(horizontal_space)
        .strip_prefix(['b', 'B'])?;
    if !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    t.parse().ok().filter(|&n| n > 0)
}
pub fn auto_check_status(unit: &CheckUnit, checks: &[BlockCheck]) -> CheckUnitStatus {
    let ids = unit.ids();
    let best = checks
        .iter()
        .rev()
        .filter_map(|c| {
            let count = c.ids.intersection(&ids).count();
            (count > 0).then(|| {
                (
                    (ids == c.ids, count, -tag_number(&c.tag).unwrap_or(i64::MAX)),
                    c,
                )
            })
        })
        .max_by_key(|(score, _)| *score);
    match best {
        None => CheckUnitStatus::Unchecked,
        Some(((true, _, _), c)) => CheckUnitStatus::Checked { tag: c.tag.clone() },
        Some((_, c)) => CheckUnitStatus::Modified { tag: c.tag.clone() },
    }
}
pub fn is_continuation(unit: &CheckUnit, check: &BlockCheck, checks: &[BlockCheck]) -> bool {
    let ids = unit.ids();
    !check.ids.is_empty()
        && check.ids.len() < ids.len()
        && check.ids.is_subset(&ids)
        && checks
            .iter()
            .all(|c| c.tag == check.tag || c.ids.is_disjoint(&ids))
}
pub fn grown_from(unit: &CheckUnit, checks: &[BlockCheck]) -> Option<Vec<BlockCheck>> {
    let ids = unit.ids();
    let mut overlaps: Vec<_> = checks
        .iter()
        .filter(|c| !c.ids.is_disjoint(&ids))
        .cloned()
        .collect();
    if overlaps.is_empty()
        || overlaps.iter().any(|c| !c.ids.is_subset(&ids))
        || (overlaps.len() == 1 && overlaps[0].ids == ids)
    {
        return None;
    }
    overlaps.sort_by_key(|c| tag_number(&c.tag).unwrap_or(i64::MAX));
    Some(overlaps)
}

#[derive(Default, Clone, Debug, PartialEq)]
pub struct WritingTracker {
    pub last_stroke: Option<Id>,
    pub writing_ids: Ids,
}
impl WritingTracker {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn reset(&mut self) {
        *self = Self::new()
    }
    pub fn did_write_units(&mut self, stroke: Id, units: &[CheckUnit]) -> Vec<CheckUnit> {
        let current = units.iter().find(|u| u.stroke_ids.contains(&stroke));
        self.last_stroke = Some(stroke);
        let previous = std::mem::replace(
            &mut self.writing_ids,
            current.map(CheckUnit::ids).unwrap_or_default(),
        );
        if current.is_none() || previous.is_empty() {
            return vec![];
        }
        units
            .iter()
            .filter(|u| {
                !u.stroke_ids.contains(&stroke)
                    && u.stroke_ids.iter().any(|id| previous.contains(id))
            })
            .cloned()
            .collect()
    }
    pub fn did_write(&mut self, stroke: Id, units: &[CheckUnit]) -> Option<CheckUnit> {
        self.did_write_units(stroke, units).into_iter().next()
    }
    pub fn current_unit<'a>(&self, units: &'a [CheckUnit]) -> Option<&'a CheckUnit> {
        if let Some(u) = self
            .last_stroke
            .and_then(|s| units.iter().find(|u| u.stroke_ids.contains(&s)))
        {
            return Some(u);
        }
        units
            .iter()
            .rev()
            .filter_map(|u| {
                let n = u.ids().intersection(&self.writing_ids).count();
                (n > 0).then_some((n, u))
            })
            .max_by_key(|(n, _)| *n)
            .map(|(_, u)| u)
    }
}

pub fn fixed_page_index(block: &InkBlock, fixed: &[FixedPage]) -> Option<usize> {
    let ids = block.ids();
    if let Some((_, i)) = fixed
        .iter()
        .enumerate()
        .rev()
        .filter_map(|(i, p)| {
            let n = p.ids.intersection(&ids).count();
            (n > 0).then_some((n, i))
        })
        .max_by_key(|(n, _)| *n)
    {
        return Some(i);
    }
    let mut best = None;
    let mut area = 0.;
    for (i, p) in fixed.iter().enumerate() {
        let [x, y, w, h] = p.rect;
        let r = Rect::new(x, y, w, h).intersection(block.bounds);
        let overlap = r.width * r.height;
        if r.width > 0.
            && r.height > 0.
            && overlap > area
            && overlap >= block.bounds.width * block.bounds.height * 0.5
        {
            area = overlap;
            best = Some(i)
        }
    }
    best
}
pub fn open_pages(blocks: &[InkBlock], fixed: &[FixedPage], options: PageOptions) -> Vec<InkPage> {
    let open: Vec<_> = blocks
        .iter()
        .filter(|b| fixed_page_index(b, fixed).is_none())
        .cloned()
        .collect();
    pages(&open, options)
}
pub fn is_fixed_page_modified(
    page: &FixedPage,
    index: usize,
    blocks: &[InkBlock],
    fixed: &[FixedPage],
) -> bool {
    page.ids
        != blocks
            .iter()
            .filter(|b| fixed_page_index(b, fixed) == Some(index))
            .flat_map(InkBlock::ids)
            .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelingUnit {
    pub tag: String,
    pub ids: Ids,
    pub bounds: Rect,
    pub is_line: bool,
}
pub fn labeling_units(blocks: &[InkBlock]) -> Vec<LabelingUnit> {
    fn visit(
        blocks: &[InkBlock],
        out: &mut Vec<LabelingUnit>,
        lines: &mut usize,
        graphics: &mut usize,
    ) {
        for b in blocks {
            if b.lines.is_empty() && !matches!(b.kind, InkBlockKind::Image | InkBlockKind::Figure) {
                *graphics += 1;
                out.push(LabelingUnit {
                    tag: format!("G{graphics}"),
                    ids: b.stroke_ids.iter().copied().collect(),
                    bounds: b.bounds,
                    is_line: false,
                });
            }
            for l in &b.lines {
                *lines += 1;
                out.push(LabelingUnit {
                    tag: format!("L{lines}"),
                    ids: l.stroke_ids.iter().copied().collect(),
                    bounds: l.bounds,
                    is_line: true,
                })
            }
            visit(&b.children, out, lines, graphics);
        }
    }
    let mut out = vec![];
    visit(blocks, &mut out, &mut 0, &mut 0);
    out
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoCheckError {
    UnreadableReply(String),
}
impl std::fmt::Display for AutoCheckError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self::UnreadableReply(s) = self;
        write!(
            f,
            "模型的回答不是预期的 JSON 格式：\n\n{}",
            characters(s).into_iter().take(300).collect::<String>()
        )
    }
}
impl std::error::Error for AutoCheckError {}
fn object(reply: &str) -> Result<Value, AutoCheckError> {
    reply
        .find('{')
        .zip(reply.rfind('}'))
        .and_then(|(i, j)| reply.get(i..=j))
        .and_then(reply_json::parse)
        .filter(Value::is_object)
        .ok_or_else(|| AutoCheckError::UnreadableReply(reply.into()))
}
fn kind(name: &str) -> Option<InkBlockKind> {
    match name.to_ascii_lowercase().as_str() {
        "text" => Some(InkBlockKind::Text),
        "formula" => Some(InkBlockKind::Formula),
        "diagram" => Some(InkBlockKind::Diagram),
        "drawing" => Some(InkBlockKind::Drawing),
        _ => None,
    }
}
pub fn parse_block_labels(
    reply: &str,
    units: &[LabelingUnit],
) -> Result<Vec<BlockGroup>, AutoCheckError> {
    let obj = object(reply)?;
    let mut labels = BTreeMap::new();
    for (key, v) in obj.as_object().unwrap() {
        let tag = key.trim_matches(horizontal_space).to_uppercase();
        let Some(u) = units.iter().find(|u| u.tag == tag) else {
            continue;
        };
        let Some(k) = v
            .as_str()
            .and_then(|s| kind(s.trim_matches(horizontal_space)))
        else {
            continue;
        };
        if !u.tag.starts_with('L') || matches!(k, InkBlockKind::Text | InkBlockKind::Formula) {
            labels.insert(u.ids.clone(), k);
        }
    }
    Ok(labels
        .into_iter()
        .map(|(ids, kind)| BlockGroup { ids, kind })
        .collect())
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn parse_block_segmentation(
    reply: &str,
    units: &[LabelingUnit],
) -> Result<Vec<BlockGroup>, AutoCheckError> {
    let obj = object(reply)?;
    let mut groups = vec![];
    let mut seen = BTreeSet::new();
    for b in array(&obj["blocks"]) {
        let Some(kind) = b["kind"].as_str().and_then(|s| kind(trim(s))) else {
            continue;
        };
        let mut ids = Ids::new();
        for tag in array(&b["units"]).iter().filter_map(Value::as_str) {
            if let Some(u) = units.iter().find(|u| u.tag == trim(tag).to_uppercase()) {
                if seen.insert(&u.tag) {
                    ids.extend(&u.ids)
                }
            }
        }
        if !ids.is_empty() {
            groups.push(BlockGroup { kind, ids })
        }
    }
    Ok(groups)
}

pub const PAGE_MARKER: &str = "<!-- PAGE -->";
pub fn block_comment(tag: &str) -> String {
    format!("<!-- {tag} -->")
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AutoCheckBlockResult {
    pub tag: String,
    pub reading: String,
    pub issues: Vec<CheckIssue>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AutoCheckPageResult {
    pub checks: Vec<AutoCheckBlockResult>,
    pub markdown: String,
}

fn is_json_escape(c: &str, tail: &[&str]) -> bool {
    match c {
        "\\" | "\"" | "/" => true,
        "u" => tail.get(..4).is_some_and(|s| {
            s.iter()
                .all(|c| c.len() == 1 && c.as_bytes()[0].is_ascii_hexdigit())
        }),
        "b" | "f" | "n" | "r" | "t" => !tail
            .first()
            .is_some_and(|c| c.len() == 1 && c.as_bytes()[0].is_ascii_alphabetic()),
        _ => false,
    }
}
fn reply_blocks(reply: &str) -> Option<Vec<Value>> {
    let chars = characters(reply);
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != "{" {
            i += 1;
            continue;
        }
        let mut depth = 0;
        let mut quoted = false;
        let mut json = String::new();
        loop {
            let c = chars[i];
            i += 1;
            json.push_str(c);
            if quoted && c == "\\" && i < chars.len() {
                let esc = chars[i];
                i += 1;
                if !is_json_escape(esc, &chars[i..]) {
                    json.push('\\')
                }
                json.push_str(esc)
            } else if c == "\"" {
                quoted = !quoted
            } else if !quoted {
                match c {
                    "{" => depth += 1,
                    "}" => depth -= 1,
                    _ => (),
                }
            }
            if depth == 0 || i == chars.len() {
                break;
            }
        }
        if let Some(mut v) = reply_json::parse(&json) {
            if let Some(blocks) = v.get_mut("blocks").and_then(Value::as_array_mut) {
                return Some(std::mem::take(blocks));
            }
        }
    }
    None
}
fn normalized(tag: &str) -> Option<String> {
    tag_number(trim(tag)).map(|n| format!("B{n}"))
}
pub fn parse_checks(
    reply: &str,
    expected: &[String],
) -> Result<Vec<AutoCheckBlockResult>, AutoCheckError> {
    let mut allowed: BTreeSet<_> = expected.iter().filter_map(|t| normalized(t)).collect();
    let blocks =
        reply_blocks(reply).ok_or_else(|| AutoCheckError::UnreadableReply(reply.into()))?;
    Ok(blocks
        .into_iter()
        .filter_map(|b| {
            let tag = normalized(b["id"].as_str()?)?;
            if !allowed.remove(&tag) {
                return None;
            }
            let issues = array(&b["issues"])
                .iter()
                .filter_map(|v| {
                    let severity = match trim(v["severity"].as_str()?).to_lowercase().as_str() {
                        "warning" => CheckSeverity::Warning,
                        "error" => CheckSeverity::Error,
                        _ => return None,
                    };
                    Some(CheckIssue {
                        severity,
                        summary: v["summary"].as_str()?.into(),
                        detail: v["detail"].as_str().unwrap_or_default().into(),
                        related: array(&v["related"])
                            .iter()
                            .filter_map(Value::as_str)
                            .filter_map(normalized)
                            .collect(),
                    })
                })
                .collect();
            Some(AutoCheckBlockResult {
                tag,
                reading: b["reading"].as_str().unwrap_or_default().into(),
                issues,
            })
        })
        .collect())
}
pub fn parse_page_check(
    reply: &str,
    expected: &[String],
) -> Result<AutoCheckPageResult, AutoCheckError> {
    let (s, md) = reply
        .split_once(PAGE_MARKER)
        .map_or((reply, String::new()), |(s, m)| (s, parse_transcription(m)));
    Ok(AutoCheckPageResult {
        checks: parse_checks(s, expected)?,
        markdown: md,
    })
}
pub fn parse_transcription(reply: &str) -> String {
    clean_markdown(reply)
}
fn unfence(reply: &str) -> &str {
    let s = trim(reply);
    if s.starts_with("```") && s.ends_with("```") && s.len() >= 6 {
        if let Some((i, _)) = s
            .match_indices('\n')
            .find(|(i, _)| !s[..*i].ends_with('\r'))
        {
            let body = &s[i + 1..];
            let inner = body.strip_suffix("```").unwrap_or("");
            if !inner
                .match_indices("\n```")
                .any(|(i, _)| inner[..i].ends_with('\r') == false)
            {
                return trim(inner);
            }
        }
    }
    s
}
pub fn clean_latex(reply: &str) -> String {
    let s = unfence(reply);
    for (open, close) in [("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)"), ("$", "$")] {
        if let Some(inner) = s
            .strip_prefix(open)
            .and_then(|s| s.strip_suffix(close))
            .filter(|s| !s.is_empty())
        {
            if !inner.contains(open) && !inner.contains(close) {
                return trim(inner).into();
            }
            break;
        }
    }
    s.into()
}
pub fn clean_markdown(reply: &str) -> String {
    format!("{}\n", unfence(reply))
}

fn marker_end(s: &str) -> Option<usize> {
    let t = s
        .strip_prefix("<!--")?
        .trim_start_matches([' ', '\t'])
        .strip_prefix('B')?;
    let n = t.bytes().take_while(u8::is_ascii_digit).count();
    if n == 0 {
        return None;
    }
    let rest = t[n..].trim_start_matches([' ', '\t']).strip_prefix("-->")?;
    Some(s.len() - rest.len())
}
fn marker_line(s: &str) -> bool {
    let t = s
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .trim_matches([' ', '\t']);
    marker_end(t) == Some(t.len())
}
pub fn strip_block_comments(markdown: &str) -> String {
    let mut lines = markdown.split_inclusive('\n').peekable();
    let mut s = String::new();
    let mut offset = 0;
    while let Some(line) = lines.next() {
        let before = &markdown[..offset];
        offset += line.len();
        if (before.is_empty() || before.ends_with("\n\n") || before.ends_with("\r\n\r\n"))
            && marker_line(line)
            && lines.peek().is_some_and(|l| {
                l.ends_with('\n') && l.trim_matches([' ', '\t', '\r', '\n']).is_empty()
            })
        {
            offset += lines.next().unwrap().len();
            continue;
        }
        s.push_str(line)
    }
    let mut out = String::new();
    for line in s.split_inclusive('\n').filter(|l| !marker_line(l)) {
        let mut rest = line;
        while let Some(i) = rest.find("<!--") {
            out.push_str(&rest[..i]);
            rest = &rest[i..];
            if let Some(n) = marker_end(rest) {
                rest = &rest[n..]
            } else {
                out.push('<');
                rest = &rest[1..]
            }
        }
        out.push_str(rest);
    }
    out
}
