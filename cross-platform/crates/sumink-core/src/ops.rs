use crate::*;
use serde::{Deserialize, Serialize};
pub fn distance_point_to_segment(p: Point, a: Point, b: Point) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len2 = dx * dx + dy * dy;
    let t = if len2 > 0. {
        (((p.x - a.x) * dx + (p.y - a.y) * dy) / len2).clamp(0., 1.)
    } else {
        0.
    };
    p.distance(Point::new(a.x + t * dx, a.y + t * dy))
}
pub fn bounding_rect(points: &[Point]) -> Rect {
    let Some(first) = points.first() else {
        return Rect::null();
    };
    let (mut x, mut y, mut right, mut bottom) = (first.x, first.y, first.x, first.y);
    for p in &points[1..] {
        x = x.min(p.x);
        y = y.min(p.y);
        right = right.max(p.x);
        bottom = bottom.max(p.y);
    }
    Rect::new(x, y, right - x, bottom - y)
}
#[derive(Clone, Debug, Serialize)]
pub struct EraseResult {
    pub strokes: Vec<Stroke>,
    pub dirty: Rect,
}
pub fn erase(strokes: &[Stroke], a: Point, b: Point, radius: f64) -> Option<EraseResult> {
    let sweep = bounding_rect(&[a, b]).inset_by(-radius, -radius);
    let mut dirty = Rect::null();
    let mut result = vec![];
    for s in strokes {
        let erased = |p: &InkPoint| {
            distance_point_to_segment(p.location(), a, b)
                <= radius + crate::radius(p.pressure, s.width)
        };
        if !s.bounds.intersects(sweep) || !s.points.iter().any(erased) {
            result.push(s.clone());
            continue;
        }
        dirty = dirty.union(s.bounds);
        for run in s.points.split(erased).filter(|run| run.len() >= 2) {
            result.push(Stroke::new(Id::fresh(), run.to_vec(), s.width, s.color))
        }
    }
    (!dirty.is_null()).then_some(EraseResult {
        strokes: result,
        dirty,
    })
}
pub fn contains_polygon(poly: &[Point], p: Point) -> bool {
    let Some(mut b) = poly.last() else {
        return false;
    };
    let mut inside = false;
    for a in poly {
        if (a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x {
            inside = !inside
        }
        b = a
    }
    inside
}
fn fraction(s: &Stroke, inside: impl Fn(Point) -> bool) -> f64 {
    let samples = s.points.iter().step_by((s.points.len() / 200).max(1));
    samples.clone().filter(|p| inside(p.location())).count() as f64 / samples.count() as f64
}
pub fn strokes_in_lasso(poly: &[Point], strokes: &[Stroke], threshold: f64) -> Ids {
    if poly.len() < 3 {
        return Ids::new();
    }
    let r = bounding_rect(poly);
    strokes
        .iter()
        .filter(|s| {
            s.bounds.intersects(r) && fraction(s, |p| contains_polygon(poly, p)) >= threshold
        })
        .map(|s| s.id)
        .collect()
}
pub fn selection_in_lasso(poly: &[Point], board: &Board, threshold: f64) -> Ids {
    let mut ids = strokes_in_lasso(poly, &board.strokes, threshold);
    if poly.len() < 3 {
        return ids;
    }
    let r = bounding_rect(poly);
    for im in board.images.iter().filter(|im| im.frame.intersects(r)) {
        let f = im.frame;
        let mut n = 0;
        for i in 0..5 {
            for j in 0..5 {
                if contains_polygon(
                    poly,
                    Point::new(
                        f.x + f.width * (i as f64 + 0.5) / 5.,
                        f.y + f.height * (j as f64 + 0.5) / 5.,
                    ),
                ) {
                    n += 1
                }
            }
        }
        if n as f64 / 25. >= threshold {
            ids.insert(im.id);
        }
    }
    ids
}
pub fn strokes_in_rect(rect: Rect, strokes: &[Stroke], threshold: f64) -> Ids {
    let r = rect.standardized();
    if r.width <= 0. || r.height <= 0. {
        return Ids::new();
    }
    strokes
        .iter()
        .filter(|s| {
            let b = s.bounds;
            if b.max_x() < r.x || b.x > r.max_x() || b.max_y() < r.y || b.y > r.max_y() {
                return false;
            }
            (b.x >= r.x && b.y >= r.y && b.max_x() <= r.max_x() && b.max_y() <= r.max_y())
                || fraction(s, |p| {
                    p.x >= r.x && p.x <= r.max_x() && p.y >= r.y && p.y <= r.max_y()
                }) >= threshold
        })
        .map(|s| s.id)
        .collect()
}
pub fn selection_in_rect(rect: Rect, b: &Board, threshold: f64) -> Ids {
    let r = rect.standardized();
    let mut ids = strokes_in_rect(r, &b.strokes, threshold);
    for im in &b.images {
        let i = im.frame.intersection(r);
        if i.width > 0.
            && i.height > 0.
            && i.width * i.height / (im.frame.width * im.frame.height) >= threshold
        {
            ids.insert(im.id);
        }
    }
    ids
}
pub fn hit_test_strokes(p: Point, strokes: &[Stroke], tolerance: f64) -> Option<Id> {
    strokes
        .iter()
        .rev()
        .find(|s| {
            s.bounds.inset_by(-tolerance, -tolerance).contains_point(p)
                && s.points
                    .iter()
                    .any(|q| p.distance(q.location()) <= tolerance + radius(q.pressure, s.width))
        })
        .map(|s| s.id)
}
pub fn hit_test_board(p: Point, b: &Board, tolerance: f64) -> Option<Id> {
    hit_test_strokes(p, &b.strokes, tolerance).or_else(|| {
        b.images
            .iter()
            .rev()
            .find(|im| im.frame.inset_by(-tolerance, -tolerance).contains_point(p))
            .map(|im| im.id)
    })
}
pub fn translate_strokes(strokes: &[Stroke], ids: &Ids, dx: f64, dy: f64) -> Vec<Stroke> {
    let mut out = strokes.to_vec();
    for s in out.iter_mut().filter(|s| ids.contains(&s.id)) {
        for p in &mut s.points {
            p.x += dx;
            p.y += dy
        }
        s.bounds = s.bounds.offset(dx, dy)
    }
    out
}
pub fn translate_board(b: &Board, ids: &Ids, dx: f64, dy: f64) -> Board {
    let mut images = b.images.clone();
    for im in images.iter_mut().filter(|im| ids.contains(&im.id)) {
        im.frame = im.frame.offset(dx, dy)
    }
    Board {
        strokes: translate_strokes(&b.strokes, ids, dx, dy),
        images,
        ..Board::default()
    }
}
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Corner {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}
pub fn resize(f: Rect, c: Corner, p: Point, min_side: f64) -> Rect {
    let f = f.standardized();
    if f.width <= 0. || f.height <= 0. {
        return f;
    }
    let left = matches!(c, Corner::TopLeft | Corner::BottomLeft);
    let top = matches!(c, Corner::TopLeft | Corner::TopRight);
    let x = if left { f.max_x() } else { f.x };
    let y = if top { f.max_y() } else { f.y };
    let sx = if left { x - p.x } else { p.x - x };
    let sy = if top { y - p.y } else { p.y - y };
    let scale = (sx / f.width)
        .max(sy / f.height)
        .max(min_side / f.width.min(f.height));
    let w = f.width * scale;
    let h = f.height * scale;
    Rect::new(
        if left { x - w } else { x },
        if top { y - h } else { y },
        w,
        h,
    )
}
pub fn items_below(y: f64, b: &Board) -> Ids {
    b.strokes
        .iter()
        .filter(|s| s.bounds.mid_y() > y)
        .map(|s| s.id)
        .chain(
            b.images
                .iter()
                .filter(|i| i.frame.mid_y() > y)
                .map(|i| i.id),
        )
        .collect()
}
pub fn minimum_space_delta(line_y: f64, ids: &Ids, b: &Board) -> f64 {
    let r = b.bounds_of(ids);
    if r.is_null() {
        0.
    } else {
        (line_y - r.y).min(0.)
    }
}
