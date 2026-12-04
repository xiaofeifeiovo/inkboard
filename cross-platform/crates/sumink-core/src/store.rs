use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Serialize, Deserialize)]
struct File {
    version: i64,
    strokes: Vec<Record>,
    images: Option<Vec<ImageRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    labels: Option<Vec<Label>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    groups: Option<Vec<Label>>,
    #[serde(rename = "autoCheck", skip_serializing_if = "Option::is_none")]
    auto_check: Option<Value>,
}
#[derive(Serialize, Deserialize)]
struct Record {
    id: Id,
    width: f64,
    points: Vec<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct ImageRecord {
    id: Id,
    frame: Vec<f64>,
    #[serde(with = "crate::types::bytes")]
    data: Vec<u8>,
}
#[derive(Serialize, Deserialize)]
struct Label {
    strokes: Ids,
    kind: String,
}
fn pruned(mut s: AutoCheckState, b: &Board) -> AutoCheckState {
    let strokes = b.strokes.iter().map(|s| s.id).collect();
    let all = b.ids();
    s.checks.retain(|c| !c.ids.is_disjoint(&strokes));
    s.pages.retain(|p| !p.ids.is_disjoint(&all));
    s
}
pub fn decode_json(json: &str) -> serde_json::Result<Board> {
    Ok(decode_with_auto_check(json)?.0)
}
pub fn decode_with_auto_check(json: &str) -> serde_json::Result<(Board, AutoCheckState)> {
    let file: File = serde_json::from_str(json)?;
    let strokes: Vec<_> = file
        .strokes
        .into_iter()
        .filter(|s| s.points.len() >= 3)
        .map(|s| {
            Stroke::new(
                s.id,
                s.points
                    .chunks_exact(3)
                    .map(|p| InkPoint {
                        x: p[0],
                        y: p[1],
                        pressure: p[2],
                    })
                    .collect(),
                s.width,
                s.color
                    .as_deref()
                    .and_then(StrokeColor::from_hex)
                    .unwrap_or(StrokeColor::BLACK),
            )
        })
        .collect();
    let present: Ids = strokes.iter().map(|s| s.id).collect();
    let images = file
        .images
        .unwrap_or_default()
        .into_iter()
        .filter_map(|im| {
            let [x, y, w, h] = im.frame[..] else {
                return None;
            };
            (w > 0. && h > 0.).then_some(BoardImage {
                id: im.id,
                frame: Rect::new(x, y, w, h),
                data: im.data,
            })
        })
        .collect();
    let convert = |l: Label| {
        Some(BlockGroup {
            ids: l.strokes,
            kind: serde_json::from_value(Value::String(l.kind)).ok()?,
        })
    };
    let mut labels = Vec::<BlockGroup>::new();
    for l in file
        .labels
        .unwrap_or_default()
        .into_iter()
        .filter_map(convert)
        .filter(|l| !l.ids.is_empty() && l.ids.is_subset(&present))
    {
        labels.retain(|old| old.ids != l.ids);
        labels.push(l)
    }
    let groups = file
        .groups
        .unwrap_or_default()
        .into_iter()
        .filter_map(convert)
        .filter(|g| !matches!(g.kind, InkBlockKind::Image | InkBlockKind::Figure))
        .filter_map(|mut g| {
            g.ids.retain(|id| present.contains(id));
            (!g.ids.is_empty()).then_some(g)
        })
        .collect();
    let b = Board {
        strokes,
        images,
        labels,
        groups,
    };
    let state = file
        .auto_check
        .and_then(|v| decode_state(v).ok())
        .filter(|s| s.next_tag > 0 && s.next_tag < i64::MAX)
        .unwrap_or_default();
    let s = pruned(state, &b);
    Ok((b, s))
}
// Decode the optional envelope independently. A numeric rectangle with the wrong
// length invalidates its page only, as in Swift's StoredPage -> FixedPage pass.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    enabled: bool,
    next_tag: i64,
    checks: Vec<BlockCheck>,
    pages: Vec<StoredPage>,
}
#[derive(Deserialize)]
struct StoredPage {
    ids: Ids,
    rect: Vec<f64>,
    tags: Vec<String>,
    markdown: String,
}
fn decode_state(v: Value) -> serde_json::Result<AutoCheckState> {
    let state: StoredState = serde_json::from_value(v)?;
    let pages = state
        .pages
        .into_iter()
        .filter_map(|p| {
            let rect: [f64; 4] = p.rect.try_into().ok()?;
            (rect[2] > 0. && rect[3] > 0.).then_some(FixedPage {
                rect,
                ids: p.ids,
                tags: p.tags,
                markdown: p.markdown,
            })
        })
        .collect();
    Ok(AutoCheckState {
        enabled: state.enabled,
        next_tag: state.next_tag,
        checks: state.checks,
        pages,
    })
}
fn round(v: f64) -> f64 {
    (v * 100.).round() / 100.
}
pub fn encode_json(b: &Board) -> serde_json::Result<String> {
    encode_with_auto_check(b, &AutoCheckState::default())
}
pub fn encode_with_auto_check(b: &Board, s: &AutoCheckState) -> serde_json::Result<String> {
    let present: Ids = b.strokes.iter().map(|s| s.id).collect();
    let strokes = b
        .strokes
        .iter()
        .map(|s| Record {
            id: s.id,
            width: s.width,
            points: s
                .points
                .iter()
                .flat_map(|p| [round(p.x), round(p.y), round(p.pressure)])
                .collect(),
            color: (s.color != StrokeColor::BLACK).then(|| s.color.hex_string()),
        })
        .collect();
    let images = b
        .images
        .iter()
        .map(|im| ImageRecord {
            id: im.id,
            data: im.data.clone(),
            frame: [
                im.frame.min_x(),
                im.frame.min_y(),
                im.frame.width.abs(),
                im.frame.height.abs(),
            ]
            .map(round)
            .to_vec(),
        })
        .collect();
    let label = |g: &BlockGroup, ids: Ids| Label {
        strokes: ids,
        kind: g.kind.as_str().into(),
    };
    let mut labels: Vec<_> = b
        .labels
        .iter()
        .filter(|g| g.ids.is_subset(&present))
        .map(|g| label(g, g.ids.clone()))
        .collect();
    labels.sort_by(|a, b| a.strokes.cmp(&b.strokes));
    let groups: Vec<_> = b
        .groups
        .iter()
        .map(|g| label(g, &g.ids & &present))
        .filter(|g| !g.strokes.is_empty())
        .collect();
    let s = pruned(s.clone(), b);
    let auto_check = if s.enabled || !s.checks.is_empty() || !s.pages.is_empty() {
        Some(serde_json::to_value(s)?)
    } else {
        None
    };
    serde_json::to_string(&File {
        version: 2,
        strokes,
        images: Some(images),
        labels: (!labels.is_empty()).then_some(labels),
        groups: (!groups.is_empty()).then_some(groups),
        auto_check,
    })
}
