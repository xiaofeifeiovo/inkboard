//! Display-formula segmentation on synthetic ink: a fraction followed by an open integral with
//! a raised limit, rows that sit close only through that raised ink, later insertions and stray
//! taps. Built from simple polylines with a fixed text height, so no local sample is needed.
use inkboard_core::*;

const H: f64 = 16.;

fn ink(points: &[(f64, f64)]) -> Stroke {
    pen(points, 2.)
}
fn pen(points: &[(f64, f64)], width: f64) -> Stroke {
    let mut dense = vec![points[0]];
    for w in points.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        let n = ((x1 - x0).hypot(y1 - y0) / 1.5).ceil().max(1.) as usize;
        dense.extend((1..=n).map(|k| {
            let t = k as f64 / n as f64;
            (x0 + t * (x1 - x0), y0 + t * (y1 - y0))
        }));
    }
    let points = dense
        .into_iter()
        .map(|(x, y)| InkPoint {
            x,
            y,
            pressure: 0.5,
        })
        .collect();
    Stroke::new(Id::fresh(), points, width, StrokeColor::BLACK)
}
/// A letter-sized cup (like "u"): open at the top, `w` wide and `h` tall.
fn letter(x: f64, y: f64, w: f64, h: f64) -> Stroke {
    ink(&[
        (x, y),
        (x, y + 0.75 * h),
        (x + 0.25 * w, y + h),
        (x + 0.75 * w, y + h),
        (x + w, y + 0.75 * h),
        (x + w, y),
    ])
}
fn bar(x0: f64, x1: f64, y: f64) -> Stroke {
    ink(&[(x0, y), (x1, y)])
}
fn stem(x: f64, y0: f64, y1: f64) -> Stroke {
    ink(&[(x, y0), (x, y1)])
}
/// An open integral sign: hook to the upper right, long stem, hook to the lower left.
fn integral(x: f64, y: f64, w: f64, h: f64) -> Stroke {
    ink(&[
        (x + w, y + 0.08 * h),
        (x + 0.8 * w, y),
        (x + 0.55 * w, y + 0.06 * h),
        (x + 0.5 * w, y + 0.5 * h),
        (x + 0.45 * w, y + 0.94 * h),
        (x + 0.2 * w, y + h),
        (x, y + 0.92 * h),
    ])
}
/// A pen tap: a single point from a fine pen.
fn tap(x: f64, y: f64) -> Stroke {
    pen(&[(x, y)], 1.)
}

/// An equation row `a b c = d e f` (x 0–94), a side note to its right, and below them the display
/// formula `u = u0 + 1/Γ(α) ∫^t (t−τ)^(α−1) f dτ`, indented. Its numerator, integral and upper limit
/// reach up beside the equation, 0.4h below it; the formula's own row sits 1.7h below it.
struct Scene {
    upper: Vec<Stroke>,
    note: Vec<Stroke>,
    /// Written first, left to right, with the parts below left out.
    formula: Vec<Stroke>,
    /// `u0 +` between `=` and the fraction, written after the rest.
    inserted: Vec<Stroke>,
    /// The integral's upper limit, written after the rest.
    limit: Vec<Stroke>,
    numerator: Stroke,
    denominator: Vec<Stroke>,
    superscript: Stroke,
}
fn scene() -> Scene {
    let row =
        |xs: &[f64], y: f64| -> Vec<Stroke> { xs.iter().map(|&x| letter(x, y, 8., H)).collect() };
    let mut upper = row(&[0., 14., 28.], 0.);
    upper.extend([bar(42., 52., 6.), bar(42., 52., 11.)]);
    upper.extend(row(&[58., 72., 86.], 0.));
    // Smaller and higher, it clears the formula's raised ink by about 1h.
    let note: Vec<_> = [200., 214., 228.]
        .iter()
        .map(|&x| letter(x, -6., 8., 12.))
        .collect();
    let numerator = stem(122., 23., 47.);
    let denominator: Vec<_> = [106., 118., 130.]
        .iter()
        .map(|&x| letter(x, 60., 8., 1.1 * H))
        .collect();
    let superscript = letter(208., 36., 6., 10.);
    let mut formula = vec![
        letter(40., 44., 8., H),
        bar(54., 64., 50.),
        bar(54., 64., 55.),
    ];
    formula.push(bar(104., 140., 52.));
    formula.push(numerator.clone());
    formula.extend(denominator.iter().cloned());
    formula.push(integral(142., 26., 16., 60.));
    formula.extend(row(&[166., 180., 194.], 44.));
    formula.push(superscript.clone());
    formula.extend(row(&[222., 236., 250., 264.], 44.));
    let inserted = vec![
        letter(70., 44., 8., H),
        letter(80., 56., 4., 6.),
        bar(88., 98., 52.),
        stem(93., 47., 57.),
    ];
    let limit = vec![letter(154., 30., 8., H)];
    Scene {
        upper,
        note,
        formula,
        inserted,
        limit,
        numerator,
        denominator,
        superscript,
    }
}
fn board(strokes: Vec<Stroke>) -> Board {
    Board {
        strokes,
        ..Board::default()
    }
}
fn layout(b: &Board) -> Vec<InkBlock> {
    analyze(
        b,
        LayoutOptions {
            text_height: Some(H),
            use_groups: false,
        },
    )
    .blocks
}
fn ids(strokes: &[Stroke]) -> Ids {
    strokes.iter().map(|s| s.id).collect()
}
/// The block partition as sets of stroke ids, independent of writing order.
fn partition(blocks: &[InkBlock]) -> Vec<(InkBlockKind, Ids)> {
    let mut parts: Vec<_> = blocks
        .iter()
        .map(|b| (b.kind, b.stroke_ids.iter().copied().collect::<Ids>()))
        .collect();
    parts.sort_by_key(|p| p.1.iter().next().copied());
    parts
}
fn block_of<'a>(blocks: &'a [InkBlock], s: &Stroke) -> &'a InkBlock {
    blocks
        .iter()
        .find(|b| b.stroke_ids.contains(&s.id))
        .expect("every stroke belongs to a block")
}

#[test]
fn display_formula_with_fraction_and_integral_is_one_block() {
    let s = scene();
    let mut strokes = s.upper.clone();
    strokes.extend(s.note.clone());
    strokes.extend(s.formula.clone());
    strokes.extend(s.limit.clone());
    strokes.extend(s.inserted.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(
        blocks.len(),
        3,
        "upper equation, side note, display formula"
    );

    let upper = block_of(&blocks, &s.upper[0]);
    assert_eq!(upper.kind, InkBlockKind::Formula);
    assert_eq!(
        upper.stroke_ids.iter().copied().collect::<Ids>(),
        ids(&s.upper)
    );

    let note = block_of(&blocks, &s.note[0]);
    assert_eq!(note.kind, InkBlockKind::Text);
    assert_eq!(
        note.stroke_ids.iter().copied().collect::<Ids>(),
        ids(&s.note)
    );

    let formula = block_of(&blocks, &s.formula[0]);
    let mut all = ids(&s.formula);
    all.extend(ids(&s.limit));
    all.extend(ids(&s.inserted));
    assert_eq!(formula.kind, InkBlockKind::Formula);
    assert_eq!(formula.stroke_ids.iter().copied().collect::<Ids>(), all);
    // One row: the fraction, its numerator and denominator, the limit, the superscript and the
    // later `u0 +` all share the formula's single line.
    assert_eq!(formula.lines.len(), 1);
    let line = &formula.lines[0];
    assert!(line.has_fraction && line.has_equals);
    for part in [&s.numerator, &s.superscript, &s.limit[0], &s.inserted[1]]
        .into_iter()
        .chain(&s.denominator)
    {
        assert!(line.stroke_ids.contains(&part.id));
    }
}

#[test]
fn later_insertions_keep_the_same_blocks() {
    let s = scene();
    let base: Vec<_> = s.upper.iter().chain(&s.note).cloned().collect();
    // Written left to right in one go, versus the limit and `u0 +` added afterwards.
    let mut in_order = base.clone();
    in_order.extend(s.formula[..3].iter().cloned());
    in_order.extend(s.inserted.clone());
    // Fraction bar, numerator, denominator and integral, then the limit, then the rest.
    in_order.extend(s.formula[3..9].iter().cloned());
    in_order.extend(s.limit.clone());
    in_order.extend(s.formula[9..].iter().cloned());
    let mut later = base.clone();
    later.extend(s.formula.clone());
    later.extend(s.limit.clone());
    later.extend(s.inserted.clone());
    let expected = partition(&layout(&board(in_order)));
    assert_eq!(expected.len(), 3);
    assert_eq!(partition(&layout(&board(later))), expected);

    // While the formula grows, it stays one block apart from the rows above it.
    let mut growing = base;
    growing.extend(s.formula.clone());
    for extra in s.limit.iter().chain(&s.inserted) {
        growing.push(extra.clone());
        let blocks = layout(&board(growing.clone()));
        assert_eq!(blocks.len(), 3);
        let formula = block_of(&blocks, &s.formula[0]);
        assert!(formula.stroke_ids.contains(&extra.id));
        assert!(!formula.stroke_ids.contains(&s.upper[0].id));
    }
}

#[test]
fn stray_tap_keeps_its_id_but_never_joins_rows() {
    let row = |y: f64| -> Vec<Stroke> {
        [0., 14., 28., 42., 56.]
            .iter()
            .map(|&x| letter(x, y, 8., H))
            .collect()
    };
    // Two rows on one margin, 1.6h apart: above the 1.5h a paragraph may span. The tap sits
    // past the rows' end, 0.3h above the second row: nearest to it, but no letter's dot.
    let first = row(0.);
    let top = 18. + 1.6 * H;
    let second = row(top);
    let dot = tap(80., top - 0.3 * H);
    let mut strokes = first.clone();
    strokes.push(dot.clone());
    strokes.extend(second.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 2, "the tap must not bridge the rows");
    let owner = block_of(&blocks, &dot);
    assert!(owner.stroke_ids.contains(&second[0].id));
    // The block still frames every stroke it owns.
    assert!(owner.bounds.y <= dot.bounds.y);
    assert!(owner.lines.iter().any(|l| l.stroke_ids.contains(&dot.id)));
}

#[test]
fn indented_continuation_still_joins_its_derivation() {
    // `a/b = c d e` and below it `= f g h`, the `=` under the first `=`; the fraction's
    // denominator hangs lower at the left, outside the continuation's columns.
    let mut first = vec![
        letter(0., 0., 8., H),
        bar(-2., 12., 19.),
        letter(0., 22., 8., H),
        bar(20., 30., 14.),
        bar(20., 30., 19.),
    ];
    first.extend([36., 50., 64.].iter().map(|&x| letter(x, 9., 8., H)));
    let mut second = vec![bar(20., 30., 42.), bar(20., 30., 47.)];
    second.extend([36., 50., 64.].iter().map(|&x| letter(x, 37., 8., H)));
    let mut strokes = first.clone();
    strokes.extend(second.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].kind, InkBlockKind::Formula);
    assert_eq!(blocks[0].lines.len(), 2);
}

#[test]
fn aligned_leading_equals_join_nearby_rows_without_a_tap() {
    let row = |x, y| {
        vec![
            bar(x, x + 10., y + 5.),
            bar(x, x + 10., y + 10.),
            letter(x + 18., y, 8., H),
            letter(x + 32., y, 8., H),
        ]
    };
    for (x, y, expected) in [(2., 2.75 * H, 1), (2., 3.5 * H, 2), (14., 2.75 * H, 2)] {
        let mut strokes = row(0., 0.);
        strokes.extend(row(x, y));
        let blocks = layout(&board(strokes));
        assert_eq!(blocks.len(), expected, "second row at ({x}, {y})");
        assert!(blocks.iter().all(|b| b.kind == InkBlockKind::Formula));
        assert_eq!(blocks.iter().map(|b| b.lines.len()).sum::<usize>(), 2);
    }
}

#[test]
fn underline_with_text_continuing_past_it_is_not_a_fraction() {
    // An underlined word followed by more words on the same baseline, with the next row right
    // below: the rule spills. A tall stroke at bar level on the other side does not stop that.
    let mut strokes = vec![integral(-24., -20., 16., 60.)];
    strokes.extend([0., 14., 28.].iter().map(|&x| letter(x, 0., 8., H)));
    strokes.push(bar(-2., 38., 19.));
    strokes.extend([50., 64.].iter().map(|&x| letter(x, 0., 8., H)));
    strokes.extend([0., 14., 28.].iter().map(|&x| letter(x, 24., 8., H)));
    let blocks = layout(&board(strokes));
    assert!(blocks
        .iter()
        .flat_map(|b| &b.lines)
        .all(|l| !l.has_fraction));
}

#[test]
fn axis_with_labels_on_different_rows_stays_a_drawing() {
    // A tall open stroke whose neighbours sit on rows far apart is not an operator.
    let strokes = vec![
        stem(40., 0., 80.),
        letter(26., 0., 8., H),
        letter(26., 64., 8., H),
    ];
    let blocks = layout(&board(strokes.clone()));
    let axis = block_of(&blocks, &strokes[0]);
    assert!(matches!(
        axis.kind,
        InkBlockKind::Drawing | InkBlockKind::Diagram
    ));
}
