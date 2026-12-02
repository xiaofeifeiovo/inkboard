use crate::{path_commands, pdf_layout, Board, PathCommand, PdfLayoutOptions, StrokeColor};
use flate2::{write::ZlibEncoder, Compression};
use std::collections::BTreeMap;
use std::fmt::Write as FmtWrite;
use std::io::{Cursor, Write};

#[derive(Default)]
struct Objects(Vec<Vec<u8>>);
impl Objects {
    fn add(&mut self, bytes: impl Into<Vec<u8>>) -> usize {
        self.0.push(bytes.into());
        self.0.len()
    }
    fn stream(&mut self, dict: &str, bytes: &[u8]) -> usize {
        let mut obj = format!("<< {dict} /Length {} >>\nstream\n", bytes.len()).into_bytes();
        obj.extend_from_slice(bytes);
        obj.extend_from_slice(b"\nendstream");
        self.add(obj)
    }
    fn finish(self, root: usize, info: usize) -> Vec<u8> {
        let mut pdf = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = vec![];
        for (i, object) in self.0.into_iter().enumerate() {
            offsets.push(pdf.len());
            writeln!(pdf, "{} 0 obj", i + 1).unwrap();
            pdf.extend(object);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let start = pdf.len();
        let count = offsets.len() + 1;
        writeln!(pdf, "xref\n0 {count}\n0000000000 65535 f ").unwrap();
        for offset in offsets {
            writeln!(pdf, "{offset:010} 00000 n ").unwrap()
        }
        writeln!(pdf,"trailer\n<< /Size {count} /Root {root} 0 R /Info {info} 0 R >>\nstartxref\n{start}\n%%EOF").unwrap();
        pdf
    }
}
fn deflate(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}
// Validate the marker boundaries before reading dimensions; scan data remains compressed.
fn jpeg(data: &[u8]) -> Option<(u16, u16, &'static str)> {
    if !data.starts_with(b"\xff\xd8") {
        return None;
    }
    let mut i = 2;
    let mut frame = None;
    while i < data.len() {
        if data[i] != 0xff {
            return None;
        }
        while data.get(i) == Some(&0xff) {
            i += 1
        }
        let marker = *data.get(i)?;
        i += 1;
        if matches!(marker, 0 | 0xd8 | 0xd9) {
            return None;
        }
        if matches!(marker, 1 | 0xd0..=0xd7) {
            continue;
        }
        let len = u16::from_be_bytes(data.get(i..i + 2)?.try_into().ok()?) as usize;
        if len < 2 {
            return None;
        }
        let body = data.get(i + 2..i + len)?;
        i += len;
        if matches!(marker, 0xc0..=0xc3) {
            let count = *body.get(5)?;
            if body.len() != 6 + 3 * count as usize || body[0] != 8 {
                return None;
            }
            let h = u16::from_be_bytes([body[1], body[2]]);
            let w = u16::from_be_bytes([body[3], body[4]]);
            if w == 0 || h == 0 {
                return None;
            }
            frame = Some((
                w,
                h,
                match count {
                    1 => "DeviceGray",
                    3 => "DeviceRGB",
                    4 => "DeviceCMYK",
                    _ => return None,
                },
            ));
        }
        if marker == 0xda {
            if body.len() != 4 + 2 * usize::from(*body.first()?)
                || !data[i..].windows(2).any(|s| s == [0xff, 0xd9])
            {
                return None;
            }
            return frame;
        }
    }
    None
}
fn embed_image(objects: &mut Objects, data: &[u8]) -> Option<usize> {
    let base = "/Type /XObject /Subtype /Image /BitsPerComponent 8";
    if let Some((w, h, space)) = jpeg(data) {
        return Some(objects.stream(
            &format!("{base} /Width {w} /Height {h} /ColorSpace /{space} /Filter /DCTDecode"),
            data,
        ));
    }
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let mut decoder = png::Decoder::new(Cursor::new(data));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let size = reader.output_buffer_size();
    if size > 128 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0; size];
    let image = reader.next_frame(&mut buf).ok()?;
    reader.finish().ok()?;
    let (channels, space, alpha) = match image.color_type {
        png::ColorType::Grayscale => (1, "DeviceGray", false),
        png::ColorType::GrayscaleAlpha => (2, "DeviceGray", true),
        png::ColorType::Rgb => (3, "DeviceRGB", false),
        png::ColorType::Rgba => (4, "DeviceRGB", true),
        _ => return None,
    };
    let base = format!(
        "{base} /Width {} /Height {} /Filter /FlateDecode",
        image.width, image.height
    );
    let samples = &buf[..image.buffer_size()];
    let mut mask = String::new();
    let bytes = if alpha {
        let mut colors = Vec::new();
        let mut alphas = Vec::new();
        for px in samples.chunks_exact(channels) {
            colors.extend_from_slice(&px[..channels - 1]);
            alphas.push(px[channels - 1])
        }
        if alphas.iter().any(|&a| a != 255) {
            let id = objects.stream(
                &format!("{base} /ColorSpace /DeviceGray"),
                &deflate(&alphas),
            );
            mask = format!(" /SMask {id} 0 R")
        }
        deflate(&colors)
    } else {
        deflate(samples)
    };
    Some(objects.stream(&format!("{base} /ColorSpace /{space}{mask}"), &bytes))
}
fn pdf_string(s: &str) -> String {
    if s.bytes().all(|c| (32..=126).contains(&c)) {
        let mut out = String::from("(");
        for c in s.chars() {
            if matches!(c, '(' | ')' | '\\') {
                out.push('\\')
            }
            out.push(c)
        }
        out.push(')');
        out
    } else {
        let mut out = String::from("<FEFF");
        for u in s.encode_utf16() {
            write!(out, "{u:04X}").unwrap()
        }
        out.push('>');
        out
    }
}
fn rgb(s: &mut String, c: StrokeColor) {
    writeln!(
        s,
        "{} {} {} rg",
        f64::from(c.red) / 255.,
        f64::from(c.green) / 255.,
        f64::from(c.blue) / 255.
    )
    .unwrap()
}
pub fn export_pdf(board: &Board, options: PdfLayoutOptions) -> Option<Vec<u8>> {
    let pages = pdf_layout(board, options.clone());
    if pages.is_empty() {
        return None;
    }
    let mut objects = Objects::default();
    let root = objects.add("<< /Type /Catalog /Pages 2 0 R >>");
    let tree = objects.add("");
    let title = options
        .title
        .as_deref()
        .map(|s| format!(" /Title {}", pdf_string(s)))
        .unwrap_or_default();
    let info = objects.add(format!("<< /Creator (Inkboard){title} >>"));
    let mut kids = vec![];
    let mut images = BTreeMap::new();
    let mut states = BTreeMap::new();
    for page in pages {
        let r = page.rect;
        let scale = page.scale;
        let margin = options.margin;
        let mut content=format!("q\n1 0 0 1 {margin} {} cm\n{scale} 0 0 {} 0 0 cm\n1 0 0 1 {} {} cm\n{} {} {} {} re W n\n",options.page_size.height-margin,-scale,-r.x,-r.y,r.x,r.y,r.width,r.height);
        let mut xobjects = String::new();
        let mut graphics = BTreeMap::new();
        for (i, img) in board
            .images
            .iter()
            .enumerate()
            .filter(|(_, img)| page.ids.contains(&img.id))
        {
            if let Some(obj) = *images
                .entry(i)
                .or_insert_with(|| embed_image(&mut objects, &img.data))
            {
                let frame = img.frame;
                writeln!(
                    content,
                    "q {} 0 0 {} {} {} cm /Im{i} Do Q",
                    frame.width,
                    -frame.height,
                    frame.x,
                    frame.max_y()
                )
                .unwrap();
                write!(xobjects, " /Im{i} {obj} 0 R").unwrap()
            }
        }
        let mut prev: Option<StrokeColor> = None;
        for stroke in board.strokes.iter().filter(|s| page.ids.contains(&s.id)) {
            let color = stroke.color;
            if prev != Some(color) {
                if prev.is_some() {
                    content.push_str("f\n")
                }
                if prev.map_or(255, |c| c.alpha) != color.alpha {
                    let alpha = color.alpha;
                    let name = if alpha == 255 {
                        String::from("GS1")
                    } else {
                        format!("GSa{alpha}")
                    };
                    let obj = *states.entry(alpha).or_insert_with(|| {
                        objects.add(format!(
                            "<< /Type /ExtGState /ca {} >>",
                            f64::from(alpha) / 255.
                        ))
                    });
                    writeln!(content, "/{name} gs").unwrap();
                    graphics.insert(name, obj);
                }
                rgb(&mut content, color);
                prev = Some(color);
            }
            for cmd in path_commands(&stroke.points, stroke.width) {
                match cmd {
                    PathCommand::MoveTo(p) => writeln!(content, "{} {} m", p.x, p.y),
                    PathCommand::LineTo(p) => writeln!(content, "{} {} l", p.x, p.y),
                    PathCommand::CubicTo { c1, c2, to } => writeln!(
                        content,
                        "{} {} {} {} {} {} c",
                        c1.x, c1.y, c2.x, c2.y, to.x, to.y
                    ),
                    PathCommand::Close => writeln!(content, "h"),
                }
                .unwrap()
            }
        }
        if prev.is_some() {
            content.push_str("f\n")
        }
        content.push_str("Q\n");
        let stream = objects.stream("/Filter /FlateDecode", &deflate(content.as_bytes()));
        let mut gs = String::new();
        for (name, id) in graphics {
            write!(gs, " /{name} {id} 0 R").unwrap()
        }
        let id=objects.add(format!("<< /Type /Page /Parent {tree} 0 R /MediaBox [0 0 {} {}] /Resources << /XObject <<{xobjects} >> /ExtGState <<{gs} >> >> /Contents {stream} 0 R >>",options.page_size.width,options.page_size.height));
        kids.push(format!("{id} 0 R"));
    }
    objects.0[tree - 1] = format!(
        "<< /Type /Pages /Count {} /Kids [{}] >>",
        kids.len(),
        kids.join(" ")
    )
    .into_bytes();
    Some(objects.finish(root, info))
}
