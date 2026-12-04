use crate::{InkPoint, Point, Rect};
pub fn radius(pressure: f64, width: f64) -> f64 {
    (width * 0.5 * (0.3 + pressure.clamp(0., 1.).powf(0.8))).max(0.35)
}
pub fn max_radius(width: f64) -> f64 {
    radius(1., width)
}
pub fn bounds(points: &[InkPoint], width: f64) -> Rect {
    let (mut x, mut y, mut xmax, mut ymax) = (
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    );
    for p in points {
        let r = radius(p.pressure, width);
        x = x.min(p.x - r);
        y = y.min(p.y - r);
        xmax = xmax.max(p.x + r);
        ymax = ymax.max(p.y + r)
    }
    if points.is_empty() {
        Rect::null()
    } else {
        Rect::new(x, y, xmax - x, ymax - y)
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PathCommand {
    MoveTo(Point),
    LineTo(Point),
    CubicTo { c1: Point, c2: Point, to: Point },
    Close,
}
use PathCommand::*;
fn circle(out: &mut Vec<PathCommand>, c: Point, r: f64) {
    let k = 0.552_284_749_8 * r;
    let p = |x, y| Point::new(c.x + x, c.y + y);
    out.extend([
        MoveTo(p(r, 0.)),
        CubicTo {
            c1: p(r, k),
            c2: p(k, r),
            to: p(0., r),
        },
        CubicTo {
            c1: p(-k, r),
            c2: p(-r, k),
            to: p(-r, 0.),
        },
        CubicTo {
            c1: p(-r, -k),
            c2: p(-k, -r),
            to: p(0., -r),
        },
        CubicTo {
            c1: p(k, -r),
            c2: p(r, -k),
            to: p(r, 0.),
        },
        Close,
    ]);
}
#[derive(Clone, Debug)]
pub struct Stamper {
    pub width: f64,
    last: Option<(Point, f64)>,
    direction: Option<Point>,
}
impl Stamper {
    pub fn new(width: f64) -> Self {
        Self {
            width,
            last: None,
            direction: None,
        }
    }
    pub fn append(&mut self, sample: InkPoint, out: &mut Vec<PathCommand>) {
        let p = sample.location();
        let r = radius(sample.pressure, self.width);
        let Some((q, qr)) = self.last.replace((p, r)) else {
            circle(out, p, r);
            return;
        };
        let dx = p.x - q.x;
        let dy = p.y - q.y;
        let d = (dx * dx + dy * dy).sqrt();
        if d < 1e-6 {
            if r > qr {
                circle(out, p, r)
            }
            self.last = Some((p, r.max(qr)));
            return;
        }
        let u = Point::new(dx / d, dy / d);
        if let Some(prev) = self.direction.replace(u) {
            if prev.x * u.x + prev.y * u.y < (6.0_f64.to_radians()).cos() {
                circle(out, q, qr)
            }
        }
        if d <= (r - qr).abs() {
            circle(out, if r > qr { p } else { q }, r.max(qr));
            return;
        }
        let s = (qr - r) / d;
        let h = (1. - s * s).max(0.).sqrt();
        let offset = |c: Point, rad: f64, side: f64| {
            Point::new(
                c.x + rad * (s * u.x - side * h * u.y),
                c.y + rad * (s * u.y + side * h * u.x),
            )
        };
        out.extend([
            MoveTo(offset(q, qr, -1.)),
            LineTo(offset(p, r, -1.)),
            LineTo(offset(p, r, 1.)),
            LineTo(offset(q, qr, 1.)),
            Close,
        ]);
    }
    pub fn finish(&self, out: &mut Vec<PathCommand>) {
        if let Some((p, r)) = self.last {
            circle(out, p, r)
        }
    }
}
pub fn path_commands(points: &[InkPoint], width: f64) -> Vec<PathCommand> {
    let mut out = vec![];
    let mut stamper = Stamper::new(width);
    for p in points {
        stamper.append(*p, &mut out)
    }
    stamper.finish(&mut out);
    out
}
pub fn encode_path_commands(path: &[PathCommand]) -> Vec<f64> {
    let mut out = vec![];
    for cmd in path {
        match cmd {
            MoveTo(p) => out.extend([0., p.x, p.y]),
            LineTo(p) => out.extend([1., p.x, p.y]),
            CubicTo { c1, c2, to } => out.extend([2., c1.x, c1.y, c2.x, c2.y, to.x, to.y]),
            Close => out.push(3.),
        }
    }
    out
}
