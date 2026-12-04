use crate::{InkPoint, Point};
#[derive(Clone, Debug)]
pub struct StrokeSmoother {
    pub spacing: f64,
    pub min_input_distance: f64,
    pub pressure_smoothing: f64,
    raw: Vec<InkPoint>,
    output: Vec<InkPoint>,
    emitted: usize,
}
impl Default for StrokeSmoother {
    fn default() -> Self {
        Self::new(1., 0.5, 0.45)
    }
}
impl StrokeSmoother {
    pub fn new(spacing: f64, min_input_distance: f64, pressure_smoothing: f64) -> Self {
        Self {
            spacing: spacing.max(0.05),
            min_input_distance,
            pressure_smoothing,
            raw: vec![],
            output: vec![],
            emitted: 0,
        }
    }
    pub fn add(&mut self, mut p: InkPoint) -> &[InkPoint] {
        let start = self.output.len();
        if let Some(last) = self.raw.last() {
            if last.location().distance(p.location()) < self.min_input_distance {
                return &[];
            }
            p.pressure = last.pressure + self.pressure_smoothing * (p.pressure - last.pressure)
        } else {
            self.output.push(p)
        }
        self.raw.push(p);
        while self.emitted + 2 < self.raw.len() {
            self.emit()
        }
        &self.output[start..]
    }
    pub fn output(&self) -> &[InkPoint] {
        &self.output
    }
    pub fn tail(&self) -> &[InkPoint] {
        self.raw.get(self.emitted + 1..).unwrap_or(&[])
    }
    pub fn finish(&mut self) -> &[InkPoint] {
        while self.emitted + 1 < self.raw.len() {
            self.emit()
        }
        self.output()
    }
    fn emit(&mut self) {
        let i = self.emitted;
        let a = self.raw[i];
        let b = self.raw[i + 1];
        let p = a.location();
        let q = b.location();
        let reflect = |a: Point, b: Point| Point::new(2. * a.x - b.x, 2. * a.y - b.y);
        let prev = i
            .checked_sub(1)
            .map(|j| self.raw[j].location())
            .unwrap_or_else(|| reflect(p, q));
        let next = self
            .raw
            .get(i + 2)
            .map(|x| x.location())
            .unwrap_or_else(|| reflect(q, p));
        let knot = |u: Point, v: Point| u.distance(v).sqrt().max(1e-4);
        let t1 = knot(prev, p);
        let t2 = t1 + knot(p, q);
        let t3 = t2 + knot(q, next);
        let steps = ((p.distance(q) / self.spacing).ceil() as usize).max(1);
        for k in 1..=steps {
            let t = k as f64 / steps as f64;
            let tt = t1 + (t2 - t1) * t;
            let lerp = |a: Point, b: Point, l: f64, r: f64| {
                let w = (tt - l) / (r - l);
                Point::new(a.x + (b.x - a.x) * w, a.y + (b.y - a.y) * w)
            };
            let a1 = lerp(prev, p, 0., t1);
            let a2 = lerp(p, q, t1, t2);
            let a3 = lerp(q, next, t2, t3);
            let v = lerp(lerp(a1, a2, 0., t2), lerp(a2, a3, t1, t3), t1, t2);
            self.output.push(InkPoint {
                x: v.x,
                y: v.y,
                pressure: a.pressure + (b.pressure - a.pressure) * t,
            })
        }
        self.emitted += 1
    }
}
