use crate::layout::InkBlockKind;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use uuid::Uuid;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Id(pub Uuid);
impl Id {
    pub fn fresh() -> Self {
        Self(Uuid::new_v4())
    }
}
impl Serialize for Id {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(
            self.0
                .as_hyphenated()
                .encode_upper(&mut Uuid::encode_buffer()),
        )
    }
}
impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Uuid::parse_str(&s)
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}
pub type Ids = BTreeSet<Id>;
#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}
impl Point {
    pub fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
    pub fn distance(self, b: Self) -> f64 {
        (self.x - b.x).hypot(self.y - b.y)
    }
}
#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}
#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
impl Rect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
    pub fn null() -> Self {
        Self::new(f64::INFINITY, f64::INFINITY, 0., 0.)
    }
    pub fn is_null(self) -> bool {
        self.x == f64::INFINITY || self.y == f64::INFINITY
    }
    pub fn min_x(self) -> f64 {
        self.x.min(self.x + self.width)
    }
    pub fn max_x(self) -> f64 {
        self.x.max(self.x + self.width)
    }
    pub fn min_y(self) -> f64 {
        self.y.min(self.y + self.height)
    }
    pub fn max_y(self) -> f64 {
        self.y.max(self.y + self.height)
    }
    pub fn mid_x(self) -> f64 {
        self.x + self.width / 2.
    }
    pub fn mid_y(self) -> f64 {
        self.y + self.height / 2.
    }
    pub fn standardized(self) -> Self {
        Self::new(
            self.min_x(),
            self.min_y(),
            self.width.abs(),
            self.height.abs(),
        )
    }
    pub fn inset_by(self, dx: f64, dy: f64) -> Self {
        let r = self.standardized();
        if r.is_null() || 2. * dx > r.width || 2. * dy > r.height {
            return Self::null();
        }
        Self::new(r.x + dx, r.y + dy, r.width - 2. * dx, r.height - 2. * dy)
    }
    pub fn union(self, b: Self) -> Self {
        if self.is_null() {
            return b;
        }
        if b.is_null() {
            return self;
        }
        let x = self.min_x().min(b.min_x());
        let y = self.min_y().min(b.min_y());
        Self::new(
            x,
            y,
            self.max_x().max(b.max_x()) - x,
            self.max_y().max(b.max_y()) - y,
        )
    }
    pub fn intersection(self, b: Self) -> Self {
        let x = self.min_x().max(b.min_x());
        let y = self.min_y().max(b.min_y());
        let w = self.max_x().min(b.max_x()) - x;
        let h = self.max_y().min(b.max_y()) - y;
        if w < 0. || h < 0. || self.is_null() || b.is_null() {
            Self::null()
        } else {
            Self::new(x, y, w, h)
        }
    }
    pub fn intersects(self, b: Self) -> bool {
        // CGRect counts an empty interval on a shared lower edge, including two
        // coincident points. A shared upper edge alone does not intersect.
        fn overlaps(a: f64, end_a: f64, b: f64, end_b: f64) -> bool {
            a == b || (end_a > b && end_b > a)
        }
        !self.is_null()
            && !b.is_null()
            && overlaps(self.min_x(), self.max_x(), b.min_x(), b.max_x())
            && overlaps(self.min_y(), self.max_y(), b.min_y(), b.max_y())
    }
    pub fn contains_point(self, p: Point) -> bool {
        self.min_x() <= p.x && p.x < self.max_x() && self.min_y() <= p.y && p.y < self.max_y()
    }
    pub fn integral(self) -> Self {
        if self.is_null() {
            return self;
        }
        let x = self.min_x().floor();
        let y = self.min_y().floor();
        Self::new(x, y, self.max_x().ceil() - x, self.max_y().ceil() - y)
    }
    pub fn offset(self, dx: f64, dy: f64) -> Self {
        let r = self.standardized();
        Self {
            x: r.x + dx,
            y: r.y + dy,
            ..r
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StrokeColor {
    pub red: u8,
    pub green: u8,
    pub blue: u8,
    pub alpha: u8,
}
impl StrokeColor {
    pub const BLACK: Self = Self {
        red: 0,
        green: 0,
        blue: 0,
        alpha: 255,
    };
    pub fn from_hex(s: &str) -> Option<Self> {
        let s = s.trim();
        let s = s.strip_prefix('#').unwrap_or(s);
        if !matches!(s.len(), 6 | 8) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let v = u32::from_str_radix(s, 16).ok()?;
        let [red, green, blue, alpha] = (if s.len() == 6 { v << 8 | 255 } else { v }).to_be_bytes();
        Some(Self {
            red,
            green,
            blue,
            alpha,
        })
    }
    pub fn hex_string(self) -> String {
        let mut s = format!("#{:02X}{:02X}{:02X}", self.red, self.green, self.blue);
        if self.alpha != 255 {
            s.push_str(&format!("{:02X}", self.alpha))
        }
        s
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct InkPoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f64,
}
impl InkPoint {
    pub fn location(self) -> Point {
        Point::new(self.x, self.y)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Stroke {
    pub id: Id,
    pub width: f64,
    pub color: StrokeColor,
    pub points: Vec<InkPoint>,
    pub bounds: Rect,
}
impl Stroke {
    pub fn new(id: Id, points: Vec<InkPoint>, width: f64, color: StrokeColor) -> Self {
        let bounds = crate::bounds(&points, width);
        Self {
            id,
            width,
            color,
            points,
            bounds,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BoardImage {
    pub id: Id,
    pub frame: Rect,
    #[serde(rename = "dataBase64", with = "bytes")]
    pub data: Vec<u8>,
}
pub(crate) mod bytes {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    pub fn serialize<S: serde::Serializer>(v: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&STANDARD.encode(v))
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        STANDARD
            .decode(String::deserialize(d)?)
            .map_err(serde::de::Error::custom)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BlockGroup {
    #[serde(rename = "strokes")]
    pub ids: Ids,
    pub kind: InkBlockKind,
}
#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Board {
    pub strokes: Vec<Stroke>,
    pub images: Vec<BoardImage>,
    pub labels: Vec<BlockGroup>,
    pub groups: Vec<BlockGroup>,
}
impl BlockGroup {
    pub fn restricted_to(&self, ids: &Ids) -> Option<Self> {
        let kept = &self.ids & ids;
        (!kept.is_empty()).then_some(Self {
            ids: kept,
            kind: self.kind,
        })
    }
}
impl Board {
    pub fn is_empty(&self) -> bool {
        self.strokes.is_empty() && self.images.is_empty()
    }
    pub fn item_bounds(&self) -> impl Iterator<Item = Rect> + '_ {
        self.strokes
            .iter()
            .map(|s| s.bounds)
            .chain(self.images.iter().map(|im| im.frame))
    }
    pub fn bounds(&self) -> Rect {
        self.item_bounds().fold(Rect::null(), Rect::union)
    }
    pub fn subset(&self, ids: &Ids) -> Self {
        Self {
            strokes: self
                .strokes
                .iter()
                .filter(|s| ids.contains(&s.id))
                .cloned()
                .collect(),
            images: self
                .images
                .iter()
                .filter(|im| ids.contains(&im.id))
                .cloned()
                .collect(),
            labels: self
                .labels
                .iter()
                .filter(|g| g.ids.is_subset(ids))
                .cloned()
                .collect(),
            groups: self
                .groups
                .iter()
                .filter_map(|g| g.restricted_to(ids))
                .collect(),
        }
    }
    pub fn removing(&self, ids: &Ids) -> Self {
        Self {
            strokes: self
                .strokes
                .iter()
                .filter(|s| !ids.contains(&s.id))
                .cloned()
                .collect(),
            images: self
                .images
                .iter()
                .filter(|im| !ids.contains(&im.id))
                .cloned()
                .collect(),
            labels: self
                .labels
                .iter()
                .filter(|g| g.ids.is_disjoint(ids))
                .cloned()
                .collect(),
            groups: self
                .groups
                .iter()
                .filter_map(|g| g.restricted_to(&(&g.ids - ids)))
                .collect(),
        }
    }
    pub fn ids(&self) -> Ids {
        self.strokes
            .iter()
            .map(|s| s.id)
            .chain(self.images.iter().map(|s| s.id))
            .collect()
    }
    pub fn bounds_of(&self, ids: &Ids) -> Rect {
        self.strokes
            .iter()
            .filter(|s| ids.contains(&s.id))
            .map(|s| s.bounds)
            .chain(
                self.images
                    .iter()
                    .filter(|s| ids.contains(&s.id))
                    .map(|s| s.frame),
            )
            .fold(Rect::null(), Rect::union)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckSeverity {
    Warning,
    Error,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckIssue {
    pub severity: CheckSeverity,
    pub summary: String,
    pub detail: String,
    pub related: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BlockCheck {
    pub tag: String,
    #[serde(rename = "strokes")]
    pub ids: Ids,
    pub reading: String,
    pub dismissed: bool,
    pub issues: Vec<CheckIssue>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FixedPage {
    pub ids: Ids,
    pub rect: [f64; 4],
    pub tags: Vec<String>,
    pub markdown: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCheckState {
    pub enabled: bool,
    pub next_tag: i64,
    pub checks: Vec<BlockCheck>,
    pub pages: Vec<FixedPage>,
}
impl Default for AutoCheckState {
    fn default() -> Self {
        Self {
            enabled: false,
            next_tag: 1,
            checks: vec![],
            pages: vec![],
        }
    }
}
