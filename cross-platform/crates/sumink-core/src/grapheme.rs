// Swift's Character indexes extended grapheme clusters, including CRLF.
#[path = "grapheme_tables.rs"]
mod tables;
use tables::*;
fn has(c: char, ranges: &[(u32, u32)]) -> bool {
    let v = c as u32;
    let i = ranges.partition_point(|&(_, end)| end < v);
    ranges.get(i).is_some_and(|&(start, _)| start <= v)
}
fn hangul(c: char) -> u8 {
    match c as u32 {
        0x1100..=0x115f | 0xa960..=0xa97c => 1,
        0x1160..=0x11a7 | 0xd7b0..=0xd7c6 => 2,
        0x11a8..=0x11ff | 0xd7cb..=0xd7fb => 3,
        n @ 0xac00..=0xd7a3 => {
            if (n - 0xac00) % 28 == 0 {
                4
            } else {
                5
            }
        }
        _ => 0,
    }
}
fn ri(c: char) -> bool {
    matches!(c as u32, 0x1f1e6..=0x1f1ff)
}
fn control(c: char) -> bool {
    matches!(c, '\r' | '\n') || has(c, CONTROL)
}
fn joins(cluster: &str, prev: char, c: char, count_ri: usize) -> bool {
    if prev == '\r' && c == '\n' {
        return true;
    }
    if control(prev) || control(c) {
        return false;
    }
    if matches!(
        (hangul(prev), hangul(c)),
        (1, 1 | 2 | 4 | 5) | (2 | 4, 2 | 3) | (3 | 5, 3)
    ) {
        return true;
    }
    if c == '\u{200d}' || has(c, EXTEND) || has(c, SPACING) || has(prev, PREPEND) {
        return true;
    }
    if prev == '\u{200d}' && has(c, PICT) {
        return cluster
            .chars()
            .rev()
            .skip(1)
            .find(|&p| !has(p, EXTEND))
            .is_some_and(|p| has(p, PICT));
    }
    if has(c, CONSONANT) {
        let mut linker = false;
        for p in cluster.chars().rev() {
            if has(p, LINKER) {
                linker = true
            } else if !has(p, INDIC_EXTEND) {
                return linker && has(p, CONSONANT);
            }
        }
    }
    ri(c) && ri(prev) && count_ri % 2 == 1
}
pub(crate) fn characters(s: &str) -> Vec<&str> {
    let mut out = vec![];
    let mut chars = s.char_indices();
    let Some((_, mut prev)) = chars.next() else {
        return out;
    };
    let mut start = 0;
    let mut count_ri = usize::from(ri(prev));
    for (i, c) in chars {
        if !joins(&s[start..i], prev, c, count_ri) {
            out.push(&s[start..i]);
            start = i
        }
        count_ri = if ri(c) { count_ri + 1 } else { 0 };
        prev = c;
    }
    out.push(&s[start..]);
    out
}

// Swift Character uses Unicode numeric values, including Han numerals (三), and the
// Alphabetic property. These scalar ranges were extracted from the reference runtime.
pub(crate) fn number(cluster: &str) -> bool {
    cluster.chars().next().is_some_and(|c| has(c, NUMBER))
}
pub(crate) fn letter(cluster: &str) -> bool {
    cluster.chars().next().is_some_and(|c| has(c, LETTER))
}
