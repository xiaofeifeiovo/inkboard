use inkboard_core::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};
const GOLD: &str = "../../golden/fixtures/";
fn fixture(name: &str) -> Value {
    serde_json::from_str(
        &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(GOLD).join(name)).unwrap(),
    )
    .unwrap()
}
fn vectors() -> Value {
    fixture("core-vectors-golden.json")
}
fn read<T: DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap()
}
fn array(v: &Value) -> &Vec<Value> {
    v.as_array().unwrap()
}
static MAX_ERROR: [AtomicU64; 3] = [const { AtomicU64::new(0) }; 3];
fn compare(path: &str, actual: &Value, expected: &Value) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
            let e = (a - b).abs();
            let (idx, tol) = if path.contains("/bounds") || path.contains("/rect") {
                (0, 1e-4)
            } else if path.ends_with("/scale") || path.ends_with("/textHeight") {
                (1, 1e-6)
            } else {
                (2, 1e-9)
            };
            MAX_ERROR[idx].fetch_max(e.to_bits(), Ordering::Relaxed);
            assert!(e <= tol, "{path}: {a} vs {b}, error {e}");
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path} length");
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                compare(&format!("{path}/{i}"), x, y)
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(a.len(), b.len(), "{path} keys");
            for (k, v) in b {
                compare(&format!("{path}/{k}"), &a[k], v)
            }
        }
        (a, b) => assert_eq!(a, b, "{path}"),
    }
}
fn check(path: &str, actual: impl Serialize, expected: &Value) {
    compare(path, &serde_json::to_value(actual).unwrap(), expected)
}
fn sample(file: &str) {
    let fixtures = fixture("real-samples-golden.json");
    assert_eq!(array(&fixtures).len(), 5);
    let s = array(&fixtures).iter().find(|s| s["file"] == file).unwrap();
    let data = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../test")
            .join(file),
    )
    .unwrap();
    let (b, state) = decode_with_auto_check(&data).unwrap();
    check(
        "counts",
        [
            b.strokes.len(),
            b.images.len(),
            b.labels.len(),
            b.groups.len(),
        ],
        &s["counts"],
    );
    let result = analyze(&b, LayoutOptions::default());
    check(file, &result, &s["layout"]);
    check(
        "pages",
        pages(&result.blocks, PageOptions::default()),
        &s["pages"],
    );
    check(
        "pdf",
        pdf_layout(&b, PdfLayoutOptions::default()),
        &s["pdf"],
    );
    check(
        "autoCheck",
        json!({"checks":state.checks.len(),"pages":state.pages.len(),"enabled":state.enabled,"nextTag":state.next_tag,"issues":state.checks.iter().map(|c|c.issues.len()).sum::<usize>()}),
        &s["autoCheck"],
    );
    let encoded = encode_with_auto_check(&b, &state).unwrap();
    let (copy, restored) = decode_with_auto_check(&encoded).unwrap();
    assert_eq!(state, restored);
    assert_eq!(b, copy);
    report()
}
fn report() {
    eprintln!(
        "maximum absolute errors so far [bounds/rect, scale/height, other] {:?}",
        MAX_ERROR
            .each_ref()
            .map(|v| f64::from_bits(v.load(Ordering::Relaxed)))
    )
}
#[test]
fn untitled() {
    sample("未命名.inkboard")
}
#[test]
fn integrals() {
    sample("test.inkboard")
}
#[test]
fn statistics() {
    sample("多元统计分析.inkboard")
}
#[test]
fn fno() {
    sample("FNO.inkboard")
}
#[test]
fn exponentials() {
    sample("指数函数线性组合表示幂函数.inkboard")
}
#[test]
fn synthetic_layouts() {
    for c in array(&vectors()["layouts"]) {
        let b = decode_json(&c["board"].to_string()).unwrap();
        check(
            c["name"].as_str().unwrap(),
            analyze(
                &b,
                LayoutOptions {
                    text_height: Some(16.),
                    use_groups: read(&c["useGroups"]),
                },
            ),
            &c["layout"],
        )
    }
    report()
}
#[test]
fn smoother() {
    for c in array(&vectors()["smoother"]) {
        let mut s = StrokeSmoother::default();
        for (p, step) in array(&c["input"]).iter().zip(array(&c["steps"])) {
            check("added", s.add(read(p)), &step["added"]);
            check("output", s.output(), &step["output"]);
            check("tail", s.tail(), &step["tail"])
        }
        check("finish", s.finish(), &c["finish"]);
        assert!(s.tail().is_empty());
        check("repeat", s.finish(), &c["finish"])
    }
    report()
}
#[test]
fn geometry() {
    let v = vectors();
    for row in array(&v["radii"]) {
        check("radius", radius(read(&row[1]), read(&row[0])), &row[2])
    }
    for row in array(&v["geometry"]) {
        let ps: Vec<InkPoint> = read(&row["input"]);
        let w = read(&row["width"]);
        let path = path_commands(&ps, w);
        check("geometry/bounds", bounds(&ps, w), &row["bounds"]);
        check("commands", encode_path_commands(&path), &row["commands"]);
        let mut contour = vec![];
        for cmd in path {
            match cmd {
                PathCommand::MoveTo(p) => {
                    assert!(contour.is_empty());
                    contour.push(p)
                }
                PathCommand::LineTo(p) | PathCommand::CubicTo { to: p, .. } => contour.push(p),
                PathCommand::Close => {
                    let twice_area: f64 = contour
                        .iter()
                        .zip(contour.iter().cycle().skip(1))
                        .map(|(a, b)| a.x * b.y - b.x * a.y)
                        .sum();
                    assert!(twice_area > 0.);
                    contour.clear()
                }
            }
        }
        assert!(contour.is_empty());
        let mut live = Stamper::new(w);
        let mut start = vec![];
        live.append(ps[0], &mut start);
        let mut copy = live.clone();
        let mut preview = start.clone();
        for &p in &ps[1..] {
            copy.append(p, &mut preview)
        }
        copy.finish(&mut preview);
        check("preview", encode_path_commands(&preview), &row["commands"]);
        live.finish(&mut start);
        assert_eq!(start, path_commands(&ps[..1], w))
    }
    report()
}
#[test]
fn editing() {
    let v = vectors();
    let c = &v["ops"];
    let b = decode_json(&c["board"].to_string()).unwrap();
    let poly: Vec<Point> = read(&c["polygon"]);
    check("lasso", selection_in_lasso(&poly, &b, 0.5), &c["lasso"]);
    check(
        "strokes",
        strokes_in_lasso(&poly, &b.strokes, 0.5),
        &c["lassoStrokes"],
    );
    for row in array(&c["rects"]) {
        let r = read(&row["rect"]);
        check("selected", selection_in_rect(r, &b, 0.5), &row["selected"]);
        check(
            "strokes",
            strokes_in_rect(r, &b.strokes, 0.5),
            &row["strokes"],
        )
    }
    for row in array(&c["hit"]) {
        let p = read(&row["point"]);
        check("hit", hit_test_board(p, &b, 1.), &row["board"]);
        check(
            "hit strokes",
            hit_test_strokes(p, &b.strokes, 1.),
            &row["stroke"],
        )
    }
    for row in array(&c["erase"]) {
        let result = erase(&b.strokes, read(&row["a"]), read(&row["b"]), 1.);
        check("dirty", result.as_ref().map(|r| r.dirty), &row["dirty"]);
        check(
            "runs",
            result.map(|r| {
                r.strokes
                    .into_iter()
                    .map(|s| {
                        assert!(!b.ids().contains(&s.id));
                        json!({"points":s.points,"width":s.width,"color":s.color.hex_string()})
                    })
                    .collect::<Vec<_>>()
            }),
            &row["runs"],
        )
    }
    for row in array(&c["resize"]) {
        check(
            "resize",
            resize(
                b.images[0].frame,
                read(&row["corner"]),
                read(&row["to"]),
                50.,
            ),
            &row["out"],
        )
    }
    check(
        "translate",
        serde_json::from_str::<Value>(
            &encode_json(&translate_board(&b, &b.ids(), 4., 7.)).unwrap(),
        )
        .unwrap(),
        &c["translate"],
    );
    let below = items_below(1., &b);
    check("below", &below, &c["below"]);
    check("delta", minimum_space_delta(-8., &below, &b), &c["delta"]);
    report()
}
#[test]
fn persistence() {
    for row in array(&vectors()["store"]) {
        let (b, s) = decode_with_auto_check(&row["input"].to_string()).unwrap();
        let out = encode_with_auto_check(&b, &s).unwrap();
        compare(
            "store",
            &serde_json::from_str(&out).unwrap(),
            &row["expected"],
        )
    }
}
#[test]
fn rectangle_semantics() {
    fn rect(v: &Value) -> Rect {
        if v.is_null() {
            Rect::null()
        } else {
            read(v)
        }
    }
    fn wire(r: Rect) -> Value {
        if r.is_null() {
            Value::Null
        } else {
            json!(r)
        }
    }
    for row in array(&vectors()["rectangles"]) {
        let a = rect(&row["a"]);
        let b = rect(&row["b"]);
        let case = format!("rectangles/{a:?}/{b:?}");
        for (name, result) in [
            ("union", a.union(b)),
            ("intersection", a.intersection(b)),
            ("integral", a.integral()),
            ("standardized", a.standardized()),
            ("inset", a.inset_by(1., 2.)),
        ] {
            compare(&format!("{case}/{name}"), &wire(result), &row[name]);
        }
        check(
            &format!("{case}/intersects"),
            a.intersects(b),
            &row["intersects"],
        );
        check(
            &format!("{case}/contains"),
            a.contains_point(Point::new(0., 3.)),
            &row["contains"],
        );
    }
}
#[test]
fn split_pages() {
    let v = vectors();
    let c = &v["pagination"];
    let b = decode_json(&c["board"].to_string()).unwrap();
    let blocks = analyze(
        &b,
        LayoutOptions {
            text_height: Some(16.),
            use_groups: false,
        },
    )
    .blocks;
    check("paragraph", &blocks, &c["blocks"]);
    let packed = pages(&blocks, read(&c["options"]));
    assert!(packed.len() > blocks.len());
    check("split pages", packed, &c["pages"]);
    let pdf = pdf_layout(&b, PdfLayoutOptions::default());
    assert!(pdf.len() > 1);
    check("split pdf", pdf, &c["pdf"]);
    report();
}
#[test]
fn invalid_fixed_page_rect() {
    let mut doc = vectors()["store"][0]["expected"].clone();
    let pages = doc["autoCheck"]["pages"].as_array_mut().unwrap();
    let mut invalid = pages[0].clone();
    invalid["rect"] = json!([1., 2., 3.]);
    pages.push(invalid);
    let (_, state) = decode_with_auto_check(&doc.to_string()).unwrap();
    assert_eq!(state.pages.len(), 1);
    assert!(state.enabled);
    assert_eq!(state.checks.len(), 1);
}
