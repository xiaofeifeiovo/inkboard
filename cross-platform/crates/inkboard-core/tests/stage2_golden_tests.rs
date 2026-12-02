use inkboard_core::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{fs, io::Read, path::Path, sync::LazyLock};

static GOLD: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../golden/fixtures/stage2-vectors-golden.json"
    ))
    .unwrap()
});
fn vectors(key: &str) -> &'static [Value] {
    GOLD[key].as_array().unwrap()
}
fn read<T: DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap()
}
fn string<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap()
}
fn output<T: Serialize>(r: Result<T, AutoCheckError>) -> Value {
    match r {
        Ok(v) => json!(v),
        Err(e) => json!({"error":e.to_string()}),
    }
}
#[test]
fn mathml_and_mixed_prose() {
    for v in vectors("math") {
        let s = string(v, "input");
        assert_eq!(render_latex_html(s), v["html"], "HTML {s}");
        for (display, key) in [(false, "inline"), (true, "display")] {
            assert_eq!(latex_to_mathml(s, display), v[key], "MathML {s}")
        }
    }
}
#[test]
fn cleanup_and_comment_removal() {
    for v in vectors("cleanup") {
        let s = string(v, "input");
        assert_eq!(clean_latex(s), v["latex"]);
        assert_eq!(clean_markdown(s), v["markdown"]);
        assert_eq!(parse_transcription(s), v["markdown"])
    }
    for v in vectors("comments") {
        assert_eq!(strip_block_comments(string(v, "input")), v["output"])
    }
}
#[test]
fn checks_and_page_reply_parsing() {
    let tags = ["B2".into()];
    for v in vectors("replies") {
        let s = string(v, "reply");
        assert_eq!(output(parse_checks(s, &tags)), v["checks"]);
        assert_eq!(output(parse_page_check(s, &tags)), v["page"])
    }
}
#[test]
fn prompt_and_builder_bytes() {
    assert_eq!(
        json!([
            DEFAULT_FORMULA_PROMPT,
            DEFAULT_DOCUMENT_PROMPT,
            BLOCK_LABELING_PROMPT,
            BLOCK_SEGMENTATION_PROMPT,
            PAGE_MARKER,
            AUTO_CHECK_RULES,
            AUTO_CHECK_ANSWER_FORMAT,
            CONVERSATION_INTRO,
            PREVIOUS_PAGES_HEADING,
            CHECKED_BLOCKS_HEADING,
            NO_VERDICT_NOTE,
            PAGE_REQUEST_INTRO,
            TRANSCRIPTION_REQUIREMENTS,
            RECHECK_LATER_INTRO,
            READINGS_HEADING
        ]),
        GOLD["prompts"]
    );
    let t = ["B4".into(), "B5".into()];
    let changed = &t[..1];
    let builders = [
        block_label("B4"),
        previous_verdict("{}"),
        check_block("B4"),
        recheck_block("B4", &t),
        recheck_block("B4", changed),
        recheck_from(&t, changed),
        recheck_from(&[], &[]),
        check_page(&t),
        check_page(&[]),
        check_and_transcribe_page(&t, changed),
        check_and_transcribe_page(&[], &[]),
        recheck_later(&t, changed),
        recheck_later(&t, &[]),
        recheck_later(&[], &[]),
    ];
    assert_eq!(json!(builders), GOLD["builders"]);
}
fn check_units(bs: &[InkBlock], v: &Value) {
    assert_eq!(
        auto_check_units(bs),
        read::<Vec<CheckUnit>>(&v["checkUnits"])
    );
    assert_eq!(
        labeling_units(bs),
        read::<Vec<LabelingUnit>>(&v["labelingUnits"])
    );
}
#[test]
fn figure_children_and_label_parsers() {
    let v = &GOLD["synthetic"];
    let bs: Vec<InkBlock> = read(&v["blocks"]);
    check_units(&bs, v);
    let units = labeling_units(&bs);
    for v in vectors("labels") {
        assert_eq!(
            output(parse_block_labels(string(v, "reply"), &units)),
            v["result"]
        )
    }
    for v in vectors("groups") {
        assert_eq!(
            output(parse_block_segmentation(string(v, "reply"), &units)),
            v["result"]
        )
    }
}
fn sample(file: &str) -> Board {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test")
        .join(file);
    decode_json(&fs::read_to_string(path).unwrap()).unwrap()
}
#[test]
fn real_board_units() {
    assert_eq!(vectors("samples").len(), 5);
    for v in vectors("samples") {
        let board = sample(string(v, "file"));
        check_units(&analyze(&board, LayoutOptions::default()).blocks, v)
    }
}
#[test]
fn check_history() {
    for v in vectors("tags") {
        assert_eq!(json!(tag_number(string(v, "tag"))), v["number"])
    }
    for v in vectors("tracker") {
        let u = read(&v["unit"]);
        let cs: Vec<BlockCheck> = read(&v["checks"]);
        assert_eq!(json!(auto_check_status(&u, &cs)), v["status"]);
        assert_eq!(json!(grown_from(&u, &cs)), v["grown"]);
        assert_eq!(
            json!(cs
                .iter()
                .map(|c| is_continuation(&u, c, &cs))
                .collect::<Vec<_>>()),
            v["continuations"]
        )
    }
}
#[test]
fn writing_split_and_erase() {
    let mut tracker = WritingTracker::new();
    for v in vectors("writing") {
        let units: Vec<CheckUnit> = read(&v["units"]);
        let remaining: Vec<CheckUnit> = read(&v["remaining"]);
        let stroke = read(&v["stroke"]);
        let mut first = tracker.clone();
        let finished = tracker.did_write_units(stroke, &units);
        assert_eq!(finished, read::<Vec<CheckUnit>>(&v["finished"]));
        assert_eq!(first.did_write(stroke, &units).as_ref(), finished.first());
        assert_eq!(
            tracker.current_unit(&remaining).cloned(),
            read::<Option<CheckUnit>>(&v["current"])
        );
    }
    tracker.reset();
    assert_eq!(tracker, WritingTracker::new())
}
#[test]
fn fixed_and_open_pages() {
    for v in vectors("pages") {
        let blocks: Vec<InkBlock> = read(&v["blocks"]);
        let fixed: Vec<FixedPage> = read(&v["fixed"]);
        assert_eq!(
            json!(blocks
                .iter()
                .map(|b| fixed_page_index(b, &fixed))
                .collect::<Vec<_>>()),
            v["indices"]
        );
        assert_eq!(
            json!(fixed
                .iter()
                .enumerate()
                .map(|(i, p)| is_fixed_page_modified(p, i, &blocks, &fixed))
                .collect::<Vec<_>>()),
            v["modified"]
        );
        let open = open_pages(&blocks, &fixed, PageOptions::default());
        let expected: Vec<InkPage> = read(&v["open"]);
        assert_eq!(json!(open), json!(expected));
    }
}

// Locate streams by xref and /Length; compressed bytes may contain object delimiters.
struct ParsedPdf<'a> {
    objects: Vec<&'a [u8]>,
}
impl<'a> ParsedPdf<'a> {
    fn new(pdf: &'a [u8]) -> Self {
        assert!(pdf.starts_with(b"%PDF-1.4\n") && pdf.ends_with(b"%%EOF\n"));
        let i = pdf.windows(10).rposition(|s| s == b"startxref\n").unwrap();
        let start = std::str::from_utf8(&pdf[i + 10..])
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        let mut lines = std::str::from_utf8(&pdf[start..]).unwrap().lines();
        assert_eq!(lines.next(), Some("xref"));
        let count: usize = lines
            .next()
            .unwrap()
            .strip_prefix("0 ")
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(lines.next(), Some("0000000000 65535 f "));
        let mut offsets = vec![];
        for n in 1..count {
            let row = lines.next().unwrap();
            assert_eq!(&row[10..], " 00000 n ");
            let off: usize = row[..10].parse().unwrap();
            assert!(pdf[off..].starts_with(format!("{n} 0 obj\n").as_bytes()));
            offsets.push(off)
        }
        assert_eq!(lines.next(), Some("trailer"));
        offsets.push(start);
        Self {
            objects: offsets.windows(2).map(|p| &pdf[p[0]..p[1]]).collect(),
        }
    }
    fn header(obj: &[u8]) -> &str {
        let end = obj
            .windows(8)
            .position(|s| s == b"\nstream\n")
            .unwrap_or(obj.len());
        std::str::from_utf8(&obj[..end]).unwrap()
    }
    fn field<'b>(header: &'b str, key: &str) -> &'b str {
        header
            .split_once(key)
            .unwrap()
            .1
            .split_ascii_whitespace()
            .next()
            .unwrap()
    }
    fn stream(obj: &[u8]) -> &[u8] {
        let h = Self::header(obj);
        let len: usize = Self::field(h, "/Length ").parse().unwrap();
        let start = h.len() + 8;
        assert!(obj[start + len..].starts_with(b"\nendstream"));
        &obj[start..start + len]
    }
    fn inflate(obj: &[u8]) -> Vec<u8> {
        let mut bytes = vec![];
        flate2::read::ZlibDecoder::new(Self::stream(obj))
            .read_to_end(&mut bytes)
            .unwrap();
        bytes
    }
    fn pages(&self) -> Vec<String> {
        let mut pages = vec![];
        for obj in &self.objects {
            let h = Self::header(obj);
            if h.contains("/Type /Page ") {
                let id: usize = Self::field(h, "/Contents ").parse().unwrap();
                assert!(Self::header(self.objects[id - 1]).contains("/Filter /FlateDecode"));
                pages.push(String::from_utf8(Self::inflate(self.objects[id - 1])).unwrap())
            }
        }
        let tree = Self::header(self.objects[1]);
        assert_eq!(
            Self::field(tree, "/Count ").parse::<usize>().unwrap(),
            pages.len()
        );
        pages
    }
}
#[test]
fn pdf_real_samples() {
    assert!(export_pdf(&Board::default(), PdfLayoutOptions::default()).is_none());
    for v in vectors("samples") {
        let b = sample(string(v, "file"));
        let expected = pdf_layout(&b, PdfLayoutOptions::default());
        let bytes = export_pdf(&b, PdfLayoutOptions::default()).unwrap();
        let pdf = ParsedPdf::new(&bytes);
        let streams = pdf.pages();
        assert_eq!(streams.len(), expected.len());
        for (page, stream) in expected.iter().zip(streams) {
            if b.strokes.iter().any(|s| page.ids.contains(&s.id)) {
                for op in ["m", "l", "c", "h", "f", "rg"] {
                    assert!(
                        stream
                            .lines()
                            .any(|l| l.split_whitespace().last() == Some(op)),
                        "{} {op}",
                        v["file"]
                    )
                }
            }
        }
    }
}
fn dot(x: f64, color: &str) -> Stroke {
    Stroke::new(
        Id::fresh(),
        vec![InkPoint {
            x,
            y: 20.,
            pressure: 0.6,
        }],
        2.6,
        StrokeColor::from_hex(color).unwrap(),
    )
}
#[test]
fn pdf_batch_order_and_alpha_reset() {
    let b = Board {
        strokes: [
            "#ff0000",
            "#ff0000",
            "#0000ff",
            "#ff0000",
            "#00800080",
            "#ff0000",
        ]
        .iter()
        .enumerate()
        .map(|(i, s)| dot(20. + i as f64, s))
        .collect(),
        ..Board::default()
    };
    let bytes = export_pdf(&b, PdfLayoutOptions::default()).unwrap();
    let p = ParsedPdf::new(&bytes);
    let stream = &p.pages()[0];
    let ops: Vec<_> = stream
        .lines()
        .filter(|l| l.ends_with(" rg") || l.ends_with(" gs") || *l == "f")
        .collect();
    assert_eq!(
        ops,
        [
            "1 0 0 rg",
            "f",
            "0 0 1 rg",
            "f",
            "1 0 0 rg",
            "f",
            "/GSa128 gs",
            "0 0.5019607843137255 0 rg",
            "f",
            "/GS1 gs",
            "1 0 0 rg",
            "f"
        ]
    );
    assert!(p
        .objects
        .iter()
        .any(|o| ParsedPdf::header(o).contains("/ca 0.5019607843137255")));
}
fn png_image(color: png::ColorType, pixels: &[u8]) -> Vec<u8> {
    let mut out = vec![];
    let mut encoder = png::Encoder::new(&mut out, 1, 2);
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .unwrap()
        .write_image_data(pixels)
        .unwrap();
    out
}
#[test]
fn pdf_images_and_metadata() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let jpeg=STANDARD.decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCtASg0f//Z").unwrap();
    let opaque = png_image(png::ColorType::Rgb, &[255, 0, 0, 0, 0, 255]);
    let rgba = png_image(png::ColorType::Rgba, &[1, 2, 3, 127, 4, 5, 6, 255]);
    let b = Board {
        images: [jpeg.clone(), opaque, rgba, vec![0xff, 0xd8, 0xff]]
            .into_iter()
            .enumerate()
            .map(|(i, data)| BoardImage {
                id: Id::fresh(),
                frame: Rect::new(20. + i as f64 * 50., 30., 40., 60.),
                data,
            })
            .collect(),
        strokes: vec![dot(25., "#000000")],
        ..Board::default()
    };
    let opt = PdfLayoutOptions {
        title: Some("中文".into()),
        ..PdfLayoutOptions::default()
    };
    let bytes = export_pdf(&b, opt).unwrap();
    let p = ParsedPdf::new(&bytes);
    assert!(ParsedPdf::header(p.objects[2]).contains("/Creator (Inkboard) /Title <FEFF4E2D6587>"));
    let imgs: Vec<_> = p
        .objects
        .iter()
        .filter(|o| ParsedPdf::header(o).contains("/Subtype /Image"))
        .collect();
    assert_eq!(imgs.len(), 4);
    let j = imgs[0];
    assert!(ParsedPdf::header(j)
        .contains("/Width 2 /Height 3 /ColorSpace /DeviceRGB /Filter /DCTDecode"));
    assert_eq!(ParsedPdf::stream(j), jpeg);
    assert_eq!(ParsedPdf::inflate(imgs[1]), [255, 0, 0, 0, 0, 255]);
    assert!(!ParsedPdf::header(imgs[1]).contains("/SMask"));
    let alpha: usize = ParsedPdf::field(ParsedPdf::header(imgs[3]), "/SMask ")
        .parse()
        .unwrap();
    assert_eq!(ParsedPdf::inflate(p.objects[alpha - 1]), [127, 255]);
    assert_eq!(ParsedPdf::inflate(imgs[3]), [1, 2, 3, 4, 5, 6]);
    let stream = &p.pages()[0];
    let mut n = 0;
    for line in stream.lines().filter(|l| l.contains(" Do Q")) {
        let cols: Vec<_> = line.split_whitespace().collect();
        let m: Vec<f64> = cols[1..7].iter().map(|s| s.parse().unwrap()).collect();
        let f = b.images[n].frame;
        let map = |x, y| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
        assert_eq!(map(0., 0.), (f.x, f.y + f.height));
        assert_eq!(map(0., 1.), (f.x, f.y));
        assert_eq!(map(1., 1.), (f.x + f.width, f.y));
        assert_eq!(cols[8], format!("/Im{n}"));
        n += 1;
    }
    assert_eq!(n, 3);
    assert!(stream.rfind(" Do Q").unwrap() < stream.find(" rg").unwrap());
}
