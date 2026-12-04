use crate::{bounding_rect, Board, Id, Ids, Point, Rect, Stroke};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use InkBlockKind::*;
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InkBlockKind {
    Text,
    Formula,
    Drawing,
    Diagram,
    Image,
    Figure,
}
impl InkBlockKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Text => "text",
            Formula => "formula",
            Drawing => "drawing",
            Diagram => "diagram",
            Image => "image",
            Figure => "figure",
        }
    }
    fn writing(self) -> bool {
        matches!(self, Text | Formula)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InkLine {
    pub bounds: Rect,
    pub stroke_ids: Vec<Id>,
    pub kind: InkBlockKind,
    pub has_fraction: bool,
    pub has_equals: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InkBlock {
    pub kind: InkBlockKind,
    pub bounds: Rect,
    pub stroke_ids: Vec<Id>,
    pub image_ids: Vec<Id>,
    pub lines: Vec<InkLine>,
    pub children: Vec<InkBlock>,
}
impl InkBlock {
    pub fn ids(&self) -> Ids {
        self.stroke_ids
            .iter()
            .chain(&self.image_ids)
            .copied()
            .collect()
    }
}
#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LayoutOptions {
    pub text_height: Option<f64>,
    pub use_groups: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutResult {
    pub blocks: Vec<InkBlock>,
    pub text_height: f64,
}
fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied().unwrap_or(0.)
}
fn gap(a: Rect, b: Rect) -> f64 {
    let dx = (a.min_x() - b.max_x()).max(b.min_x() - a.max_x()).max(0.);
    let dy = (a.min_y() - b.max_y()).max(b.min_y() - a.max_y()).max(0.);
    dx.hypot(dy)
}
fn area(rs: impl IntoIterator<Item = Rect>) -> Rect {
    rs.into_iter().fold(Rect::null(), Rect::union)
}
fn span(r: Rect) -> f64 {
    r.width.max(r.height)
}
pub fn estimate_text_height(strokes: &[Stroke]) -> f64 {
    if strokes.is_empty() {
        return 24.;
    }
    let h0 = median(strokes.iter().map(|s| span(s.bounds)).collect()).clamp(4., 400.);
    let mut heights = vec![];
    let mut run = Rect::null();
    for s in strokes {
        let b = s.bounds;
        if span(b) <= 4. * h0
            && !run.is_null()
            && gap(run, b) <= 0.3 * h0
            && run.union(b).height <= 2. * h0
        {
            run = run.union(b)
        } else {
            if !run.is_null() {
                heights.push(run.height)
            }
            run = if span(b) > 4. * h0 { Rect::null() } else { b }
        }
    }
    if !run.is_null() {
        heights.push(run.height)
    }
    if heights.is_empty() {
        return h0;
    }
    let few = heights.len() < 4;
    let h = median(heights).clamp(0.5 * h0, 3. * h0);
    if few {
        h.min(32.)
    } else {
        h
    }
}
pub fn reading_order(rs: &[Rect]) -> Vec<usize> {
    fn cut(rs: &[Rect], mut items: Vec<usize>) -> Vec<usize> {
        if items.len() < 2 {
            return items;
        }
        for rows in [true, false] {
            let lo = |i: usize| if rows { rs[i].min_y() } else { rs[i].min_x() };
            let hi = |i: usize| if rows { rs[i].max_y() } else { rs[i].max_x() };
            let mut sorted = items.clone();
            sorted.sort_by(|a, b| lo(*a).total_cmp(&lo(*b)));
            let mut end = hi(sorted[0]);
            let mut best = 0.;
            let mut split = 0;
            for (k, &i) in sorted.iter().enumerate().skip(1) {
                if lo(i) - end > best {
                    best = lo(i) - end;
                    split = k
                }
                end = end.max(hi(i))
            }
            if split > 0 {
                let right = sorted.split_off(split);
                let mut result = cut(rs, sorted);
                result.extend(cut(rs, right));
                return result;
            }
        }
        items.sort_by(|&a, &b| {
            rs[a]
                .y
                .total_cmp(&rs[b].y)
                .then(rs[a].x.total_cmp(&rs[b].x))
        });
        items
    }
    cut(rs, (0..rs.len()).collect())
}
#[derive(Clone)]
struct UnionFind(Vec<usize>);
impl UnionFind {
    fn new(n: usize) -> Self {
        Self((0..n).collect())
    }
    fn root(&self, mut i: usize) -> usize {
        while self.0[i] != i {
            i = self.0[i]
        }
        i
    }
    fn union(&mut self, a: usize, b: usize) {
        let a = self.root(a);
        let b = self.root(b);
        self.0[a.max(b)] = a.min(b)
    }
    fn groups(&self, items: impl IntoIterator<Item = usize>) -> Vec<Vec<usize>> {
        let mut map = BTreeMap::<_, Vec<_>>::new();
        for i in items {
            map.entry(self.root(i)).or_default().push(i)
        }
        let mut groups: Vec<_> = map.into_values().collect();
        groups.sort_by_key(|v| v[0]);
        groups
    }
}
/// Stroke bounds are indexed by cells. Wide queries and unusually large contours
/// use their cell spans directly so sparse coordinates cannot allocate a huge grid.
struct Grid {
    cell: f64,
    entries: Vec<(usize, [i64; 4])>,
    buckets: HashMap<(i64, i64), Vec<usize>>,
    oversized: Vec<usize>,
}
impl Grid {
    fn new(cell: f64, items: impl IntoIterator<Item = (usize, Rect)>) -> Self {
        let mut g = Self {
            cell: cell.max(1.),
            entries: vec![],
            buckets: HashMap::new(),
            oversized: vec![],
        };
        for (id, rect) in items {
            if rect.is_null() {
                continue;
            }
            let span = g.span(rect);
            let pos = g.entries.len();
            g.entries.push((id, span));
            if Self::is_large(span) {
                g.oversized.push(pos);
            } else {
                for x in span[0]..=span[1] {
                    for y in span[2]..=span[3] {
                        g.buckets.entry((x, y)).or_default().push(pos);
                    }
                }
            }
        }
        g
    }
    fn span(&self, r: Rect) -> [i64; 4] {
        [r.min_x(), r.max_x(), r.min_y(), r.max_y()].map(|v| (v / self.cell).floor() as i64)
    }
    fn is_large([x, end, y, bottom]: [i64; 4]) -> bool {
        (end.saturating_sub(x).saturating_add(1))
            .saturating_mul(bottom.saturating_sub(y).saturating_add(1))
            > 4096
    }
    fn query(&self, r: Rect) -> Vec<usize> {
        if r.is_null() {
            return vec![];
        }
        let span = self.span(r);
        let [x, end, y, bottom] = span;
        let ordered = |candidates: Vec<usize>| {
            let mut hits: Vec<_> = candidates
                .into_iter()
                .filter_map(|pos| {
                    let (id, s) = self.entries[pos];
                    (s[0] <= end && x <= s[1] && s[2] <= bottom && y <= s[3]).then_some((
                        s[0].max(x),
                        s[2].max(y),
                        pos,
                        id,
                    ))
                })
                .collect();
            hits.sort_unstable();
            hits.into_iter().map(|(_, _, _, id)| id).collect()
        };
        if Self::is_large(span) {
            return ordered((0..self.entries.len()).collect());
        }
        let mut seen = HashSet::new();
        let mut found = vec![];
        for col in x..=end {
            for row in y..=bottom {
                if let Some(items) = self.buckets.get(&(col, row)) {
                    for &pos in items {
                        if seen.insert(pos) {
                            found.push(pos)
                        }
                    }
                }
            }
        }
        if self.oversized.is_empty() {
            found.into_iter().map(|pos| self.entries[pos].0).collect()
        } else {
            found.extend(&self.oversized);
            ordered(found)
        }
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Text,
    Rule,
    Graphic,
}
#[derive(Clone)]
struct Line {
    strokes: Vec<usize>,
    r: Rect,
    frac: bool,
    eq: bool,
    kind: InkBlockKind,
    /// Stray taps kept with this line; they never decide which lines join.
    taps: Vec<usize>,
}
#[derive(Clone)]
struct Graphic {
    strokes: Vec<usize>,
    r: Rect,
    labels: Vec<Line>,
}
struct Analyzer<'a> {
    b: &'a Board,
    h: f64,
    r: Vec<Rect>,
    samples: Vec<Vec<Point>>,
    length: Vec<f64>,
    straight: Vec<bool>,
    role: Vec<Role>,
    operator: Vec<bool>,
    frac: Vec<bool>,
    eq: Vec<bool>,
    runs: Vec<Vec<usize>>,
    wires: BTreeSet<usize>,
    glyph: UnionFind,
    gr: Vec<Rect>,
}
impl<'a> Analyzer<'a> {
    fn new(b: &'a Board, h: f64) -> Self {
        let n = b.strokes.len();
        let r: Vec<_> = b.strokes.iter().map(|s| s.bounds).collect();
        let mut a = Self {
            b,
            h,
            gr: r.clone(),
            r,
            samples: vec![],
            length: vec![],
            straight: vec![],
            role: vec![],
            operator: vec![false; n],
            frac: vec![false; n],
            eq: vec![false; n],
            runs: vec![],
            wires: BTreeSet::new(),
            glyph: UnionFind::new(n),
        };
        for s in &b.strokes {
            let ps: Vec<_> = s.points.iter().map(|p| p.location()).collect();
            let total = ps.windows(2).map(|w| w[0].distance(w[1])).sum::<f64>();
            let first = ps[0];
            let last = ps[ps.len() - 1];
            let chord = first.distance(last);
            let straight = total >= h && chord >= 0.93 * total;
            let raw = bounding_rect(&ps);
            let flat = total >= h && raw.width >= 0.9 * total && raw.height <= 0.2 * raw.width;
            let horiz =
                (straight && (last.y - first.y).abs() <= 0.27 * (last.x - first.x).abs()) || flat;
            let r = s.bounds;
            let graphic = (r.width.min(r.height) > 1.6 * h && chord < 0.4 * h)
                || r.height > 2.4 * h
                || (r.width > 3. * h && r.height > 1.7 * h)
                || (straight && !horiz && total > 3. * h);
            a.role.push(if graphic {
                Role::Graphic
            } else if horiz {
                Role::Rule
            } else {
                Role::Text
            });
            let mut samples: Vec<_> = ps.iter().step_by((ps.len() / 48).max(1)).copied().collect();
            if samples.last() != Some(&last) {
                samples.push(last)
            }
            a.samples.push(samples);
            a.length.push(total);
            a.straight.push(straight)
        }
        a
    }
    fn indices(&self) -> std::ops::Range<usize> {
        0..self.r.len()
    }
    fn grid(&self, cell: f64, items: impl IntoIterator<Item = usize>) -> Grid {
        Grid::new(cell, items.into_iter().map(|i| (i, self.r[i])))
    }
    fn distance(&self, a: &[usize], b: &[usize]) -> f64 {
        let mut best = f64::INFINITY;
        for &i in a {
            for &j in b {
                if gap(self.r[i], self.r[j]) >= best {
                    continue;
                }
                let pens = (self.b.strokes[i].width + self.b.strokes[j].width) / 2.;
                for &p in &self.samples[i] {
                    for &q in &self.samples[j] {
                        best = best.min((p.distance(q) - pens).max(0.))
                    }
                }
            }
        }
        best
    }
    fn merge(&mut self, a: usize, b: usize, max: f64) {
        let a = self.glyph.root(a);
        let b = self.glyph.root(b);
        if a != b {
            let r = self.gr[a].union(self.gr[b]);
            if r.height <= max {
                self.glyph.union(a, b);
                self.gr[a.min(b)] = r
            }
        }
    }
    fn find_equals_signs(&mut self) {
        let h = self.h;
        let grid = self.grid(
            2. * h,
            self.indices().filter(|&i| self.role[i] != Role::Graphic),
        );
        for i in 0..self.r.len().saturating_sub(1) {
            let j = i + 1;
            let bar = |i: usize| {
                let len = self.length[i];
                let ps = &self.samples[i];
                let a = ps[0];
                let b = ps[ps.len() - 1];
                (self.role[i] != Role::Graphic
                    && len >= 0.2 * h
                    && len <= 2.5 * h
                    && a.distance(b) >= 0.7 * len
                    && (a.y - b.y).abs() <= 0.5 * (a.x - b.x).abs())
                .then(|| ps.iter().map(|p| p.y).sum::<f64>() / ps.len() as f64)
            };
            let (Some(y), Some(z)) = (bar(i), bar(j)) else {
                continue;
            };
            let a = self.r[i];
            let b = self.r[j];
            let overlap = a.max_x().min(b.max_x()) - a.x.max(b.x);
            let g = (y - z).abs();
            if overlap < 0.5 * a.width.min(b.width)
                || g < 0.08 * h
                || g > 0.7 * h
                || self.length[i].min(self.length[j]) < 0.4 * self.length[i].max(self.length[j])
            {
                continue;
            }
            let around = Rect::new(
                a.x.max(b.x) + 0.1 * overlap,
                y.min(z) - g,
                0.8 * overlap,
                3. * g,
            );
            if !grid.query(around).iter().any(|&k| {
                k != i && k != j && self.samples[k].iter().any(|&p| around.contains_point(p))
            }) {
                self.eq[i] = true;
                self.eq[j] = true;
                self.merge(i, j, f64::INFINITY)
            }
        }
    }
    // Test both sides of each rule before binding numerator and denominator.
    fn resolve_rules(&mut self) {
        let h = self.h;
        let grid = self.grid(
            2. * h,
            self.indices().filter(|&i| self.role[i] != Role::Graphic),
        );
        let graphics = self.grid(
            4. * h,
            self.indices().filter(|&i| self.role[i] == Role::Graphic),
        );
        let mut rules: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Rule && !self.eq[i])
            .collect();
        rules.sort_by(|&i, &j| self.length[j].total_cmp(&self.length[i]));
        for i in rules {
            let r = self.r[i];
            let near: Vec<_> = grid
                .query(r.inset_by(-h, -0.8 * h))
                .into_iter()
                .filter(|&k| k != i)
                .collect();
            // Any ink at bar level, a tall operator included, separates the bar from ink beyond it.
            let walls: Vec<_> = near
                .iter()
                .copied()
                .chain(graphics.query(r.inset_by(-h, -0.8 * h)))
                .collect();
            let mut above = vec![];
            let mut below = vec![];
            let mut spills = false;
            for &s in &near {
                let b = self.r[s];
                let up = b.max_y() <= r.mid_y() && b.max_y() >= r.y - 0.8 * h;
                let down = b.y >= r.mid_y() && b.y <= r.max_y() + 0.8 * h;
                if !(up || down) || b.max_x() < r.x - h || b.x > r.max_x() + h {
                    continue;
                }
                if b.max_x().min(r.max_x() + 0.3 * h) - b.x.max(r.x - 0.3 * h)
                    >= 0.5 * b.width.max(1.)
                {
                    if up {
                        above.push(s)
                    } else {
                        below.push(s)
                    }
                } else if b.height >= 0.4 * h {
                    let mid = b.mid_x();
                    let (lo, hi) = if mid < r.mid_x() {
                        (mid, r.x)
                    } else {
                        (r.max_x(), mid)
                    };
                    spills |= !walls.iter().any(|&k| {
                        let t = self.r[k];
                        k != s
                            && t.mid_x() > lo
                            && t.mid_x() < hi
                            && t.y <= r.mid_y() + 0.25 * h
                            && t.max_y() >= r.mid_y() - 0.25 * h
                    })
                }
            }
            let substantial =
                |i: &usize| self.role[*i] == Role::Text && span(self.r[*i]) >= 0.18 * h;
            if self.length[i] > 3. * h
                && graphics
                    .query(r.inset_by(-0.4 * h, -0.4 * h))
                    .iter()
                    .any(|&j| {
                        [self.samples[i][0], *self.samples[i].last().unwrap()]
                            .iter()
                            .any(|end| self.samples[j].iter().any(|p| p.distance(*end) < 0.4 * h))
                    })
            {
                self.role[i] = Role::Graphic
            } else if !spills && above.iter().any(substantial) && below.iter().any(substantial) {
                self.frac[i] = true;
                for s in above.into_iter().chain(below) {
                    self.merge(i, s, f64::INFINITY)
                }
            } else if !above.is_empty() {
                for s in above {
                    self.merge(i, s, f64::INFINITY)
                }
            } else if self.length[i] >= 4. * h
                || graphics
                    .query(r.inset_by(-0.5 * h, -0.5 * h))
                    .iter()
                    .any(|&j| self.distance(&[i], &[j]) <= 0.5 * h)
            {
                self.role[i] = Role::Graphic
            }
        }
    }

    // Promote short pen lifts only inside a component with several independent nodes.
    fn resolve_networks(&mut self) {
        let h = self.h;
        let wires: Vec<_> = self
            .indices()
            .filter(|&i| {
                self.role[i] == Role::Graphic
                    && self.straight[i]
                    && self.r[i].width > 8. * h
                    && self.r[i].height < h
            })
            .collect();
        if wires.is_empty() {
            return;
        }
        let grid = self.grid(3. * h, self.indices());
        let mut seen = BTreeSet::new();
        for wire in wires {
            if !seen.insert(wire) {
                continue;
            }
            let mut comp = vec![wire];
            let mut k = 0;
            while k < comp.len() {
                let i = comp[k];
                k += 1;
                for j in grid.query(self.r[i].inset_by(-h, -h)) {
                    if seen.contains(&j) || gap(self.r[i], self.r[j]) >= h {
                        continue;
                    }
                    let reach = h + (self.b.strokes[i].width + self.b.strokes[j].width) / 2.;
                    if self.samples[i]
                        .iter()
                        .any(|p| self.samples[j].iter().any(|&q| p.distance(q) <= reach))
                    {
                        seen.insert(j);
                        comp.push(j)
                    }
                }
            }
            if comp
                .iter()
                .filter(|&&i| {
                    self.role[i] == Role::Graphic
                        && self.r[i].height.min(self.r[i].width) > 1.5 * h
                        && !self.straight[i]
                })
                .count()
                >= 3
            {
                self.wires.insert(wire);
                for &i in &comp {
                    self.role[i] = Role::Graphic
                }
                self.runs.push(comp)
            }
        }
    }
    // Protect matrix bars before rescuing open integral signs and tall character strokes.
    fn resolve_tall_operators(&mut self) {
        let h = self.h;
        let graphics: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Graphic)
            .collect();
        let grid = self.grid(3. * h, self.indices());
        let column = |r: Rect| r.height > 3.5 * h && r.width < 0.3 * r.height;
        let cols: Vec<_> = graphics
            .iter()
            .copied()
            .filter(|&i| column(self.r[i]))
            .collect();
        let mut runs = UnionFind::new(self.r.len());
        for &i in &cols {
            let a = self.r[i];
            for j in grid.query(a.inset_by(-4. * h, 0.)) {
                let b = self.r[j];
                if j > i
                    && column(b)
                    && (a.mid_y() - b.mid_y()).abs() < 0.6 * h
                    && gap(a, b) <= 4. * h
                    && a.height.min(b.height) > 0.6 * a.height.max(b.height)
                {
                    runs.union(i, j)
                }
            }
        }
        for group in runs.groups(cols) {
            let bars: Vec<_> = group
                .iter()
                .filter(|&&i| self.straight[i])
                .map(|&i| self.r[i].height)
                .collect();
            if group.len() >= 3 && bars.len() >= 2 {
                let bh = median(bars);
                if group
                    .iter()
                    .any(|&i| !self.straight[i] && self.r[i].height > 1.1 * bh)
                {
                    self.runs.push(group)
                }
            }
        }
        let matrix: BTreeSet<_> = self.runs.iter().flatten().copied().collect();
        let mut rescued = vec![];
        for i in graphics {
            let r = self.r[i];
            let ps = &self.samples[i];
            if matrix.contains(&i)
                || r.height <= 2.4 * h
                || r.width > 1.2 * r.height
                || ps[0].distance(*ps.last().unwrap()) <= 0.6 * h
            {
                continue;
            }
            let near: Vec<_> = grid
                .query(r.inset_by(-1.5 * h, -0.5 * h))
                .into_iter()
                .filter(|&j| j != i)
                .collect();
            if near.iter().any(|&j| {
                self.role[j] == Role::Graphic
                    && gap(r, self.r[j]) <= 0.5 * h
                    && self.distance(&[i], &[j]) <= 0.5 * h
            }) {
                continue;
            }
            let ns: Vec<_> = near
                .into_iter()
                .filter(|&j| {
                    let t = self.r[j];
                    self.role[j] != Role::Graphic
                        && r.max_y().min(t.max_y()) - r.y.max(t.y) >= 0.5 * t.height
                        && gap(r, t) <= 1.5 * h
                })
                .collect();
            // Strokes already bound into one glyph, such as a fraction's numerator, bar and
            // denominator, count as one row, not three.
            let ys = ns
                .iter()
                .map(|&j| self.gr[self.glyph.root(j)])
                .filter(|t| {
                    t.height >= 0.6 * h
                        && !((t.mid_y() - r.mid_y()).abs() > 0.25 * r.height
                            && t.height < 0.9 * h
                            && t.width < 1.2 * h)
                })
                .map(|t| t.mid_y());
            if ys.clone().fold(f64::NEG_INFINITY, f64::max) - ys.fold(f64::INFINITY, f64::min)
                > 2. * h
            {
                continue;
            }
            if ns
                .iter()
                .any(|&j| (self.r[j].mid_y() - r.mid_y()).abs() <= h.max(0.35 * r.height))
            {
                rescued.push(i);
                self.operator[i] = r.height > 3. * h
                    || !ns
                        .iter()
                        .any(|&j| r.intersects(self.r[j]) && self.distance(&[i], &[j]) < 0.2 * h)
            }
        }
        for i in rescued {
            self.role[i] = Role::Text
        }
    }
    fn build_glyphs(&mut self) {
        let h = self.h;
        let text: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] != Role::Graphic)
            .collect();
        for w in text.windows(2) {
            if gap(self.r[w[0]], self.r[w[1]]) <= 0.45 * h {
                self.merge(w[0], w[1], 1.6 * h)
            }
        }
        let roots: BTreeSet<_> = text.iter().map(|&i| self.glyph.root(i)).collect();
        let grid = Grid::new(2. * h, roots.iter().map(|&i| (i, self.gr[i])));
        for r in roots {
            let mine = self.glyph.root(r);
            if span(self.gr[mine]) > 0.35 * h {
                continue;
            }
            let near = grid
                .query(self.gr[mine].inset_by(-0.6 * h, -0.6 * h))
                .into_iter()
                .map(|i| self.glyph.root(i))
                .filter(|&j| j != mine && span(self.gr[j]) > 0.35 * h)
                .map(|j| (j, gap(self.gr[mine], self.gr[j])))
                .filter(|g| g.1 <= 0.6 * h)
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((j, _)) = near {
                self.merge(mine, j, 1.8 * h)
            }
        }
    }
    fn graphic_intersects(&self, i: usize, r: Rect) -> bool {
        if !self.r[i].intersects(r) {
            return false;
        }
        self.samples[i].windows(2).any(|w| {
            let a = w[0];
            let b = w[1];
            if a.y == b.y {
                return a.y >= r.min_y()
                    && a.y <= r.max_y()
                    && a.x.max(b.x) >= r.min_x()
                    && a.x.min(b.x) <= r.max_x();
            }
            let t0 = (r.min_y() - a.y) / (b.y - a.y);
            let t1 = (r.max_y() - a.y) / (b.y - a.y);
            let lo = t0.min(t1).max(0.);
            let hi = t0.max(t1).min(1.);
            let x = a.x + lo * (b.x - a.x);
            let y = a.x + hi * (b.x - a.x);
            lo <= hi && x.max(y) >= r.min_x() && x.min(y) <= r.max_x()
        })
    }
    fn lines(&self) -> Vec<Line> {
        let h = self.h;
        let members = self
            .glyph
            .groups(self.indices().filter(|&i| self.role[i] != Role::Graphic));
        let rs: Vec<_> = members
            .iter()
            .map(|m| self.gr[self.glyph.root(m[0])])
            .collect();
        let grid = Grid::new(2. * h, rs.iter().copied().enumerate());
        let graphics = self.grid(
            3. * h,
            self.indices().filter(|&i| self.role[i] == Role::Graphic),
        );
        // A repeated blank strip between two baselines is evidence of a column gutter.
        let blocked = |a: Rect, b: Rect| {
            let width = b.x - a.max_x();
            if width <= 0. {
                return false;
            }
            let top = a.y.max(b.y);
            let strip = Rect::new(a.max_x(), top, width, a.max_y().min(b.max_y()) - top);
            if graphics
                .query(strip)
                .iter()
                .any(|&i| self.graphic_intersects(i, strip))
            {
                return true;
            }
            if width < h {
                return false;
            }
            let band = strip.inset_by(-1.5 * h, -4.5 * h);
            let near: Vec<_> = grid
                .query(band)
                .into_iter()
                .map(|k| rs[k])
                .filter(|t| t.intersects(band))
                .collect();
            let ns: Vec<_> = near
                .iter()
                .filter(|t| {
                    let dy = (t.mid_y() - strip.mid_y()).abs();
                    dy >= h && dy <= 2.5 * h
                })
                .collect();
            let mid = strip.mid_x();
            let m = 0.25 * h;
            ns.iter().any(|a| {
                a.max_x() <= mid - m
                    && !near.iter().any(|t| {
                        t.x < mid + m
                            && t.max_x() > mid - m
                            && t.y < a.mid_y() + m
                            && t.max_y() > a.mid_y() - m
                    })
                    && ns
                        .iter()
                        .any(|b| b.x >= mid + m && (a.mid_y() - b.mid_y()).abs() <= 0.6 * h)
            })
        };
        let touches = |k: usize| {
            graphics
                .query(rs[k].inset_by(-0.4 * h, -0.4 * h))
                .iter()
                .any(|&j| self.distance(&members[k], &[j]) <= 0.4 * h)
        };
        let mut lines = UnionFind::new(rs.len());
        for (i, &a) in rs.iter().enumerate() {
            for j in grid.query(a.inset_by(-5. * h, 0.)) {
                if j <= i {
                    continue;
                }
                let b = rs[j];
                let overlap = a.max_y().min(b.max_y()) - a.y.max(b.y);
                let gx = a.x.max(b.x) - a.max_x().min(b.max_x());
                if overlap >= 0.4 * a.height.min(b.height).max(1.)
                    && gx <= 5. * h
                    && (a.mid_y() - b.mid_y()).abs() <= 0.75 * a.height.max(b.height)
                    && (gx <= 3. * h || (!touches(i) && !touches(j)))
                    && !(if a.x < b.x {
                        blocked(a, b)
                    } else {
                        blocked(b, a)
                    })
                {
                    lines.union(i, j)
                }
            }
        }
        let groups = lines.groups(0..rs.len());
        let gr: Vec<_> = groups
            .iter()
            .map(|g| area(g.iter().map(|&k| rs[k])))
            .collect();
        let mut fragments = UnionFind::new(gr.len());
        for (i, &r) in gr.iter().enumerate() {
            if span(r) > 1.5 * h {
                continue;
            }
            if let Some((j, _)) = gr
                .iter()
                .enumerate()
                .filter(|(j, t)| *j != i && span(**t) > 1.5 * h)
                .map(|(j, &t)| (j, gap(r, t)))
                .filter(|v| v.1 <= 0.5 * h)
                .min_by(|a, b| a.1.total_cmp(&b.1))
            {
                fragments.union(i, j)
            }
        }
        fragments
            .groups(0..gr.len())
            .into_iter()
            .map(|g| {
                let roots: Vec<_> = g.iter().flat_map(|&i| groups[i].iter().copied()).collect();
                let r = area(roots.iter().map(|&i| rs[i]));
                let mut strokes: Vec<_> = roots
                    .iter()
                    .flat_map(|&i| members[i].iter().copied())
                    .collect();
                strokes.sort_unstable();
                let frac = strokes.iter().any(|&i| self.frac[i]);
                let eq = strokes.iter().any(|&i| self.eq[i]);
                let kind = self
                    .label(&strokes)
                    .filter(|k| k.writing())
                    .unwrap_or_else(|| {
                        if frac || eq || strokes.iter().any(|&i| self.operator[i]) {
                            Formula
                        } else {
                            Text
                        }
                    });
                Line {
                    strokes,
                    r,
                    frac,
                    eq,
                    kind,
                    taps: vec![],
                }
            })
            .collect()
    }
    fn label(&self, strokes: &[usize]) -> Option<InkBlockKind> {
        if self.b.labels.is_empty() {
            return None;
        }
        let ids = strokes.iter().map(|&i| self.b.strokes[i].id).collect();
        self.b.labels.iter().find(|l| l.ids == ids).map(|l| l.kind)
    }
    fn drawings(&self) -> Vec<Graphic> {
        let ink: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Graphic)
            .collect();
        let grid = self.grid(4. * self.h, ink.iter().copied());
        let mut uf = UnionFind::new(self.r.len());
        for &i in &ink {
            let reach = self.r[i].inset_by(-0.75 * self.h, -0.75 * self.h);
            for j in grid.query(reach) {
                if j > i && reach.intersects(self.r[j]) {
                    uf.union(i, j)
                }
            }
        }
        for run in &self.runs {
            for &i in &run[1..] {
                uf.union(run[0], i)
            }
        }
        uf.groups(ink)
            .into_iter()
            .map(|strokes| Graphic {
                r: area(strokes.iter().map(|&i| self.r[i])),
                strokes,
                labels: vec![],
            })
            .collect()
    }
    fn absorb(&self, lines: Vec<Line>, graphics: &mut [Graphic]) -> Vec<Line> {
        let mut free = vec![];
        for l in lines {
            let r = l.r;
            let inside = graphics.iter().position(|g| {
                let i = r.intersection(g.r);
                !i.is_null() && i.width * i.height >= 0.6 * (r.width * r.height).max(1.)
            });
            let owner = inside.or_else(|| {
                if r.width <= 8. * self.h {
                    graphics.iter().position(|g| {
                        gap(r, g.r) <= 0.4 * self.h
                            && self.distance(&l.strokes, &g.strokes) <= 0.4 * self.h
                    })
                } else {
                    None
                }
            });
            if let Some(i) = owner {
                graphics[i].labels.push(l)
            } else {
                free.push(l)
            }
        }
        free
    }
    fn attach_taps(&self, lines: &mut Vec<Line>, graphics: &mut [Graphic]) {
        let (taps, rest): (Vec<_>, Vec<_>) = std::mem::take(lines).into_iter().partition(|l| {
            l.strokes.len() == 1
                && l.strokes[0] + 1 != self.r.len()
                && span(l.r) < 0.12 * self.h
                && !self.b.images.iter().any(|im| im.frame.intersects(l.r))
        });
        *lines = rest;
        if lines.is_empty() && graphics.is_empty() {
            *lines = taps;
            return;
        }
        let rs: Vec<_> = lines
            .iter()
            .map(|l| l.r)
            .chain(graphics.iter().map(|g| g.r))
            .collect();
        for t in taps {
            let i = (0..rs.len())
                .min_by(|&a, &b| gap(rs[a], t.r).total_cmp(&gap(rs[b], t.r)))
                .unwrap();
            if i < lines.len() {
                lines[i].taps.extend(t.strokes)
            } else {
                graphics[i - lines.len()].labels.push(t)
            }
        }
    }

    fn fraction_inside(&self, strokes: &[usize], r: Rect) -> f64 {
        let samples = strokes.iter().flat_map(|&i| self.samples[i].iter());
        samples.clone().filter(|&&p| r.contains_point(p)).count() as f64 / samples.count() as f64
    }
    fn paragraph_gap(&self, lines: &[Line]) -> f64 {
        let h = self.h;
        let gaps: Vec<_> = lines
            .iter()
            .filter_map(|a| {
                lines
                    .iter()
                    .filter(|b| b.r.mid_y() > a.r.mid_y() && horizontal_overlap(a.r, b.r))
                    .map(|b| b.r.y - a.r.max_y())
                    .min_by(f64::total_cmp)
            })
            .filter(|&g| g >= -0.5 * h && g <= 3. * h)
            .collect();
        let typical = if gaps.is_empty() {
            0.6 * h
        } else {
            median(gaps)
        };
        (1.7 * typical).max(0.8 * h).min(1.5 * h)
    }
    fn paragraphs(&self, lines: &[Line], gap: f64) -> Vec<InkBlock> {
        // Consecutive rows that both start with an aligned equals sign continue a derivation.
        let leading_equals: Vec<_> = lines
            .iter()
            .map(|l| {
                if l.kind != Formula || !l.eq {
                    return None;
                }
                let &first = l
                    .strokes
                    .iter()
                    .min_by(|&&i, &&j| self.r[i].x.total_cmp(&self.r[j].x))?;
                self.eq[first].then_some(self.r[first])
            })
            .collect();
        let mut uf = UnionFind::new(lines.len());
        for (i, a) in lines.iter().enumerate() {
            for (j, b) in lines.iter().enumerate() {
                if b.r.mid_y() <= a.r.mid_y() || !horizontal_overlap(a.r, b.r) {
                    continue;
                }
                let vertical_gap = b.r.y - a.r.max_y();
                let close = if (a.r.x - b.r.x).abs() <= self.h {
                    vertical_gap <= gap
                        || (vertical_gap <= 2. * self.h
                            && leading_equals[i]
                                .zip(leading_equals[j])
                                .is_some_and(|(x, y)| horizontal_overlap(x, y)))
                } else {
                    // Raised ink beside the line above cannot bridge two indented rows.
                    let limit = gap.min(0.8 * self.h);
                    vertical_gap <= limit && self.stacked_gap(a, b) <= limit
                };
                if close {
                    uf.union(i, j)
                }
            }
        }
        let mut out = vec![];
        for mut group in uf.groups(0..lines.len()) {
            group.sort_by(|&a, &b| lines[a].r.y.total_cmp(&lines[b].r.y));
            for run in group.chunk_by(|&a, &b| lines[a].kind == lines[b].kind) {
                let strokes = run
                    .iter()
                    .flat_map(|&k| lines[k].strokes.iter().chain(&lines[k].taps).copied())
                    .collect();
                out.push(InkBlock {
                    kind: lines[run[0]].kind,
                    bounds: area(run.iter().map(|&k| self.shown(&lines[k]))),
                    stroke_ids: self.ids(strokes),
                    image_ids: vec![],
                    children: vec![],
                    lines: run.iter().map(|&k| self.ink_line(&lines[k])).collect(),
                })
            }
        }
        out
    }
    fn ids(&self, mut strokes: Vec<usize>) -> Vec<Id> {
        strokes.sort_unstable();
        strokes.iter().map(|&i| self.b.strokes[i].id).collect()
    }
    /// Vertical gap where `b` stacks under `a`. Ink outside their shared columns, such as a
    /// fraction or integral limit of `b` raised beside the end of `a`, does not narrow it.
    fn stacked_gap(&self, a: &Line, b: &Line) -> f64 {
        let lo = a.r.x.max(b.r.x);
        let hi = a.r.max_x().min(b.r.max_x());
        let shared = |l: &Line| {
            area(
                l.strokes
                    .iter()
                    .map(|&i| self.r[i])
                    .filter(|r| r.max_x() >= lo && r.x <= hi),
            )
        };
        let (upper, lower) = (shared(a), shared(b));
        if upper.is_null() || lower.is_null() {
            b.r.y - a.r.max_y()
        } else {
            lower.y - upper.max_y()
        }
    }
    /// Bounds with attached taps, so a block still frames every stroke it owns.
    fn shown(&self, l: &Line) -> Rect {
        l.taps.iter().fold(l.r, |r, &i| r.union(self.r[i]))
    }
    fn ink_line(&self, l: &Line) -> InkLine {
        InkLine {
            bounds: self.shown(l),
            stroke_ids: self.ids(l.strokes.iter().chain(&l.taps).copied().collect()),
            kind: l.kind,
            has_fraction: l.frac,
            has_equals: l.eq,
        }
    }
    fn enclosed(&self, g: &Graphic) -> bool {
        let mut remaining = g.strokes.clone();
        let mut contour = self.samples[remaining.remove(0)].clone();
        let near = |a: Point, b: Point| a.distance(b) <= 0.45 * self.h;
        while !remaining.is_empty() {
            let end = *contour.last().unwrap();
            let Some(pos) = remaining.iter().position(|&i| {
                near(end, self.samples[i][0]) || near(end, *self.samples[i].last().unwrap())
            }) else {
                return false;
            };
            let ps = &self.samples[remaining.remove(pos)];
            if near(end, ps[0]) {
                contour.extend(ps)
            } else {
                contour.extend(ps.iter().rev())
            }
        }
        near(contour[0], *contour.last().unwrap())
            && g.labels
                .iter()
                .all(|l| nonzero_contains(&contour, Point::new(l.r.mid_x(), l.r.mid_y())))
    }
    fn drawing_block(&self, g: &Graphic) -> InkBlock {
        let mut all = g.strokes.clone();
        all.extend(g.labels.iter().flat_map(|l| l.strokes.iter().copied()));
        let r = g.labels.iter().fold(g.r, |r, l| r.union(l.r));
        let mut lines = vec![];
        let kind = if let Some(k) = self.label(&all).filter(|k| !matches!(k, Image | Figure)) {
            k
        } else if !g.labels.is_empty() && self.enclosed(g) {
            let mut labels = g.labels.clone();
            labels.sort_by(|a, b| a.r.y.total_cmp(&b.r.y));
            lines = labels.iter().map(|l| self.ink_line(l)).collect();
            if labels.iter().all(|l| l.kind == Formula) {
                Formula
            } else {
                Text
            }
        } else {
            let straight = g
                .strokes
                .iter()
                .filter(|&&i| self.straight[i])
                .map(|&i| self.length[i])
                .sum::<f64>();
            let total = g.strokes.iter().map(|&i| self.length[i]).sum::<f64>();
            if g.strokes.iter().any(|i| self.wires.contains(i))
                || !g.labels.is_empty()
                || straight >= 0.4 * total
            {
                Diagram
            } else {
                Drawing
            }
        };
        InkBlock {
            kind,
            bounds: r,
            stroke_ids: self.ids(all),
            image_ids: vec![],
            lines,
            children: vec![],
        }
    }
    // Order a short caption and its figure as one unit during recursive XY-cut.
    fn ordered(&self, blocks: Vec<InkBlock>) -> Vec<InkBlock> {
        let mut captions = BTreeMap::new();
        for (c, cap) in blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| b.kind == Text && b.lines.len() <= 2)
        {
            let r = cap.bounds;
            let nearest = blocks
                .iter()
                .enumerate()
                .filter(|(i, b)| {
                    let t = b.bounds;
                    let g = r.y - t.max_y();
                    !b.kind.writing()
                        && !captions.contains_key(i)
                        && g >= -0.3 * self.h
                        && g <= 2.5 * self.h
                        && r.max_x().min(t.max_x()) - r.x.max(t.x) >= 0.5 * r.width
                })
                .max_by(|a, b| {
                    a.1.bounds
                        .max_y()
                        .total_cmp(&b.1.bounds.max_y())
                        .then(b.0.cmp(&a.0))
                });
            if let Some((i, _)) = nearest {
                captions.insert(i, c);
            }
        }
        let units: Vec<Vec<usize>> = (0..blocks.len())
            .filter(|i| !captions.values().any(|v| v == i))
            .map(|i| {
                std::iter::once(i)
                    .chain(captions.get(&i).copied())
                    .collect()
            })
            .collect();
        let rs: Vec<_> = units
            .iter()
            .map(|u| area(u.iter().map(|&i| blocks[i].bounds)))
            .collect();
        reading_order(&rs)
            .iter()
            .flat_map(|&u| units[u].iter().map(|&i| blocks[i].clone()))
            .collect()
    }
    // Explicit members vote for the unassigned ink in each geometric block.
    fn grouped(
        &self,
        blocks: Vec<InkBlock>,
        owners: &BTreeMap<Id, usize>,
        index: &BTreeMap<Id, usize>,
    ) -> Vec<InkBlock> {
        let mut out = vec![];
        let mut ink = BTreeMap::<usize, Vec<usize>>::new();
        let mut lines = BTreeMap::<usize, Vec<InkLine>>::new();
        for mut b in blocks {
            if !b.image_ids.is_empty() {
                b.children = self.grouped(b.children, owners, index);
                out.push(b);
                continue;
            }
            let mut votes = BTreeMap::<usize, usize>::new();
            for id in &b.stroke_ids {
                if let Some(&g) = owners.get(id) {
                    *votes.entry(g).or_default() += 1
                }
            }
            let Some((winner, _)) = votes
                .into_iter()
                .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
            else {
                out.push(b);
                continue;
            };
            let owner = |id: &Id| *owners.get(id).unwrap_or(&winner);
            for id in &b.stroke_ids {
                ink.entry(owner(id)).or_default().push(index[id])
            }
            if b.lines.is_empty() {
                b.lines.push(InkLine {
                    bounds: b.bounds,
                    stroke_ids: b.stroke_ids,
                    kind: Text,
                    has_fraction: false,
                    has_equals: false,
                })
            }
            for l in b.lines {
                let mut by = BTreeMap::<_, Vec<_>>::new();
                for id in l.stroke_ids {
                    by.entry(owner(&id)).or_default().push(id)
                }
                for (g, ids) in by {
                    let kind = self.b.groups[g].kind;
                    if kind.writing() {
                        let members = ids.iter().map(|id| index[id]);
                        lines.entry(g).or_default().push(InkLine {
                            bounds: area(members.clone().map(|i| self.r[i])),
                            has_fraction: members.clone().any(|i| self.frac[i]),
                            has_equals: members.clone().any(|i| self.eq[i]),
                            kind,
                            stroke_ids: ids,
                        })
                    }
                }
            }
        }
        for (g, strokes) in ink {
            let ls = lines.remove(&g).unwrap_or_default();
            let order = reading_order(&ls.iter().map(|l| l.bounds).collect::<Vec<_>>());
            out.push(InkBlock {
                kind: self.b.groups[g].kind,
                bounds: area(strokes.iter().map(|&i| self.r[i])),
                stroke_ids: self.ids(strokes),
                image_ids: vec![],
                lines: order.iter().map(|&i| ls[i].clone()).collect(),
                children: vec![],
            })
        }
        self.ordered(out)
    }
    fn run(&mut self, use_groups: bool) -> Vec<InkBlock> {
        self.find_equals_signs();
        self.resolve_rules();
        self.resolve_networks();
        self.resolve_tall_operators();
        self.build_glyphs();
        let mut drawings = self.drawings();
        let mut free = self.absorb(self.lines(), &mut drawings);
        self.attach_taps(&mut free, &mut drawings);
        let images = &self.b.images;
        let mut pictures = UnionFind::new(images.len());
        for (i, a) in images.iter().enumerate() {
            for (j, b) in images.iter().enumerate().skip(i + 1) {
                if a.frame.intersects(b.frame) {
                    pictures.union(i, j)
                }
            }
        }
        let mut d_owner = vec![];
        for d in &drawings {
            let hits: Vec<_> = images
                .iter()
                .enumerate()
                .filter(|(_, im)| im.frame.intersects(d.r))
                .map(|(i, im)| (i, self.fraction_inside(&d.strokes, im.frame)))
                .filter(|h| h.1 >= 0.15)
                .collect();
            let owner = hits
                .iter()
                .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(&a.0)))
                .map(|h| h.0);
            if let Some(o) = owner {
                for &(j, _) in &hits {
                    pictures.union(o, j)
                }
            }
            d_owner.push(owner)
        }
        let para_gap = self.paragraph_gap(&free);
        let mut fig_lines = BTreeMap::<usize, Vec<Line>>::new();
        let mut fig_draw = BTreeMap::<usize, Vec<Graphic>>::new();
        let mut external = vec![];
        for l in free {
            let owner = images
                .iter()
                .enumerate()
                .filter(|(_, im)| im.frame.intersects(l.r))
                .map(|(i, im)| (i, self.fraction_inside(&l.strokes, im.frame)))
                .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(&a.0)))
                .filter(|v| v.1 >= 0.5);
            if let Some((i, _)) = owner {
                fig_lines.entry(pictures.root(i)).or_default().push(l)
            } else {
                external.push(l)
            }
        }
        let mut blocks = self.paragraphs(&external, para_gap);
        for (d, o) in drawings.into_iter().zip(d_owner) {
            if let Some(i) = o {
                fig_draw.entry(pictures.root(i)).or_default().push(d)
            } else {
                blocks.push(self.drawing_block(&d))
            }
        }
        let index: BTreeMap<_, _> = self
            .b
            .strokes
            .iter()
            .enumerate()
            .map(|(i, s)| (s.id, i))
            .collect();
        for group in pictures.groups(0..images.len()) {
            let k = pictures.root(group[0]);
            let ls = fig_lines.remove(&k).unwrap_or_default();
            let mut children = self.paragraphs(&ls, para_gap);
            for d in fig_draw.remove(&k).unwrap_or_default() {
                children.push(self.drawing_block(&d))
            }
            let children = self.ordered(children);
            let mut ids: Vec<_> = children
                .iter()
                .flat_map(|b| b.stroke_ids.iter().copied())
                .collect();
            ids.sort_by_key(|id| index[id]);
            blocks.push(InkBlock {
                kind: if children.is_empty() { Image } else { Figure },
                bounds: area(
                    group
                        .iter()
                        .map(|&i| images[i].frame)
                        .chain(children.iter().map(|b| b.bounds)),
                ),
                stroke_ids: ids,
                image_ids: group.iter().map(|&i| images[i].id).collect(),
                children,
                lines: vec![],
            })
        }
        if use_groups && !self.b.groups.is_empty() {
            let mut owners = BTreeMap::new();
            for (g, v) in self.b.groups.iter().enumerate() {
                for &id in &v.ids {
                    owners.entry(id).or_insert(g);
                }
            }
            self.grouped(blocks, &owners, &index)
        } else {
            self.ordered(blocks)
        }
    }
}
fn horizontal_overlap(a: Rect, b: Rect) -> bool {
    a.max_x().min(b.max_x()) - a.x.max(b.x) >= 0.3 * a.width.min(b.width)
}
fn nonzero_contains(poly: &[Point], p: Point) -> bool {
    let mut winding = 0;
    for (&a, &b) in poly.iter().zip(poly.iter().cycle().skip(1)) {
        let cross = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y);
        if a.y <= p.y && b.y > p.y && cross > 0. {
            winding += 1
        } else if a.y > p.y && b.y <= p.y && cross < 0. {
            winding -= 1
        }
    }
    winding != 0
}
pub fn analyze(b: &Board, options: LayoutOptions) -> LayoutResult {
    let text_height = options
        .text_height
        .unwrap_or_else(|| estimate_text_height(&b.strokes));
    LayoutResult {
        blocks: Analyzer::new(b, text_height).run(options.use_groups),
        text_height,
    }
}
