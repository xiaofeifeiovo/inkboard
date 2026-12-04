use crate::grapheme::{characters, letter, number};
#[path = "latex_symbols.rs"]
mod symbols;
use symbols::*;
fn escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '\t' | '\r' | '\n' => out.push(c),
            '\0'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => (),
            _ => out.push(c),
        }
    }
    out
}
fn whitespace(c: &str) -> bool {
    c.chars().next().is_some_and(char::is_whitespace)
}
fn newline(c: &str) -> bool {
    matches!(
        c,
        "\r\n" | "\r" | "\n" | "\u{b}" | "\u{c}" | "\u{85}" | "\u{2028}" | "\u{2029}"
    )
}
pub fn render_latex_html(text: &str) -> String {
    let cs = characters(text);
    let mut i = 0;
    let mut prose = String::new();
    let mut out = String::new();
    while i < cs.len() {
        let c = cs[i];
        let next = cs.get(i + 1).copied().unwrap_or("");
        if c == "\\" && matches!(next, "$" | "\\") {
            prose.push_str(if next == "$" { "$" } else { "\\\\" });
            i += 2;
            continue;
        }
        let display = c == "$" && next == "$" || c == "\\" && next == "[";
        let bracket = c == "\\" && matches!(next, "(" | "[");
        if !(display || bracket || c == "$" && !next.is_empty() && !whitespace(next)) {
            prose.push_str(c);
            i += 1;
            continue;
        }
        let size = if display || bracket { 2 } else { 1 };
        let start = i + size;
        let mut end = start;
        while end < cs.len() {
            let ahead = cs.get(end + 1).copied().unwrap_or("");
            if cs[end] == "\\" {
                if bracket && ahead == if display { "]" } else { ")" } {
                    break;
                }
                if bracket && ahead == next {
                    end = cs.len();
                    break;
                }
                end += 2;
                continue;
            }
            if !bracket && cs[end] == "$" {
                if display {
                    if ahead == "$" {
                        break;
                    }
                } else if end > start && !whitespace(cs[end - 1]) && !number(ahead) {
                    break;
                } else if !ahead.is_empty() && !whitespace(ahead) {
                    end = cs.len();
                    break;
                }
            }
            if !display && !bracket && newline(cs[end]) {
                end = cs.len();
                break;
            }
            end += 1;
        }
        if end >= cs.len() {
            prose.push_str(&cs[i..start].concat());
            i = start;
            continue;
        }
        if display && prose.ends_with('\n') && !prose.ends_with("\r\n") {
            prose.pop();
        }
        out.push_str(&escape(&prose).replace('\n', "<br>"));
        prose.clear();
        out.push_str(&latex_to_mathml(&cs[start..end].concat(), display));
        i = end + size;
        if display && cs.get(i) == Some(&"\n") {
            i += 1
        }
    }
    out.push_str(&escape(&prose).replace('\n', "<br>"));
    out
}
fn token(tag: &str, text: &str, attr: &str) -> String {
    format!("<{tag}{attr}>{}</{tag}>", escape(text))
}
fn pack(mut nodes: Vec<String>) -> String {
    if nodes.len() == 1 {
        nodes.pop().unwrap()
    } else {
        format!("<mrow>{}</mrow>", nodes.concat())
    }
}
fn fraction(a: String, b: String, choose: bool) -> String {
    if choose {
        format!("<mrow><mo>(</mo><mfrac linethickness=\"0\">{a}{b}</mfrac><mo>)</mo></mrow>")
    } else {
        format!("<mfrac>{a}{b}</mfrac>")
    }
}
pub fn latex_to_mathml(latex: &str, display: bool) -> String {
    let mut parser = Parser::new(latex);
    format!(
        "<math xmlns=\"http://www.w3.org/1998/Math/MathML\" display=\"{}\">{}</math>",
        if display { "block" } else { "inline" },
        parser.row(&[])
    )
}
struct Parser<'a> {
    tokens: Vec<&'a str>,
    pos: usize,
    depth: usize,
    font: &'a str,
}
impl<'a> Parser<'a> {
    fn new(s: &'a str) -> Self {
        let chars = characters(s);
        let mut tokens = vec![];
        let mut offset = 0;
        let mut i = 0;
        while i < chars.len() {
            let start = offset;
            let cmd = chars[i] == "\\";
            offset += chars[i].len();
            i += 1;
            if cmd && i < chars.len() {
                let ascii = |v: &str| v.len() == 1 && v.as_bytes()[0].is_ascii_alphabetic();
                if ascii(chars[i]) {
                    while i < chars.len() && ascii(chars[i]) {
                        offset += 1;
                        i += 1
                    }
                } else {
                    offset += chars[i].len();
                    i += 1
                }
            }
            tokens.push(&s[start..offset]);
        }
        Self {
            tokens,
            pos: 0,
            depth: 0,
            font: "",
        }
    }
    fn peek(&self) -> &'a str {
        self.tokens.get(self.pos).copied().unwrap_or("")
    }
    fn take(&mut self) -> &'a str {
        let t = self.peek();
        self.pos += usize::from(!t.is_empty());
        t
    }
    fn spaces(&mut self) {
        while whitespace(self.peek()) {
            self.pos += 1
        }
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.peek() == s {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn row(&mut self, stops: &[&str]) -> String {
        let mut nodes = vec![];
        let mut numerator = None;
        let mut choose = false;
        self.spaces();
        while !self.peek().is_empty() && !stops.contains(&self.peek()) {
            let op = self.peek();
            if numerator.is_none() && matches!(op, "\\over" | "\\choose") {
                choose = self.take() == "\\choose";
                numerator = Some(pack(std::mem::take(&mut nodes)));
                self.spaces();
                continue;
            }
            let mut limits = large(op).is_some()
                || op == "\\operatorname" && self.tokens.get(self.pos + 1) == Some(&"*");
            let base = if op == "\\arg" {
                self.take();
                self.spaces();
                if matches!(self.peek(), "\\max" | "\\min") {
                    limits = true;
                    token("mo", &format!("arg {}", &self.take()[1..]), "")
                } else {
                    token("mi", "arg", " mathvariant=\"normal\"")
                }
            } else if number(op) {
                let mut digits = String::new();
                while number(self.peek())
                    || self.peek() == "."
                        && self.tokens.get(self.pos + 1).is_some_and(|t| number(t))
                {
                    let t = self.take();
                    digits.push_str(&styled(self.font, t))
                }
                token("mn", &digits, "")
            } else {
                self.atom()
            };
            let mut lower = None;
            let mut upper = None;
            self.spaces();
            loop {
                if matches!(self.peek(), "\\limits" | "\\nolimits") {
                    limits = self.take() == "\\limits"
                } else if self.peek() == "'" || self.peek() == "^" {
                    let node = if self.eat("^") {
                        self.atom()
                    } else {
                        let mut n = 0;
                        while self.eat("'") {
                            n += 1
                        }
                        token(
                            "mo",
                            &match n {
                                1 => "′".into(),
                                2 => "″".into(),
                                3 => "‴".into(),
                                _ => "′".repeat(n),
                            },
                            "",
                        )
                    };
                    upper = Some(match upper {
                        Some(u) => format!("<mrow>{u}{node}</mrow>"),
                        None => node,
                    });
                } else if lower.is_none() && self.eat("_") {
                    lower = Some(self.atom())
                } else {
                    break;
                }
                self.spaces();
            }
            let tag = match (lower.is_some(), upper.is_some(), limits) {
                (true, true, true) => "munderover",
                (true, true, false) => "msubsup",
                (true, false, true) => "munder",
                (true, false, false) => "msub",
                (false, true, true) => "mover",
                (false, true, false) => "msup",
                _ => "",
            };
            nodes.push(if tag.is_empty() {
                base
            } else {
                format!(
                    "<{tag}>{base}{}{}</{tag}>",
                    lower.unwrap_or_default(),
                    upper.unwrap_or_default()
                )
            });
            self.spaces();
        }
        let body = pack(nodes);
        if let Some(a) = numerator {
            fraction(a, body, choose)
        } else {
            body
        }
    }
    fn raw_group(&mut self) -> String {
        self.spaces();
        if !self.eat("{") {
            return self.take().into();
        }
        let mut level = 1;
        let mut out = String::new();
        while !self.peek().is_empty() {
            let t = self.take();
            if t == "{" {
                level += 1
            } else if t == "}" {
                level -= 1;
                if level == 0 {
                    break;
                }
            }
            out.push_str(t)
        }
        out
    }
    fn atom(&mut self) -> String {
        self.spaces();
        let t = self.take();
        if self.depth >= 96 {
            return token("mtext", t, "");
        }
        self.depth += 1;
        let node = self.atom_token(t);
        self.depth -= 1;
        node
    }
    fn atom_token(&mut self, t: &'a str) -> String {
        match t{
 ""=>return "<mrow></mrow>".into(),
 "{"=>{let inner=self.row(&["}"]);self.eat("}");return inner}
 "\\frac"|"\\dfrac"|"\\tfrac"|"\\cfrac"|"\\binom"=>return fraction(self.atom(),self.atom(),t=="\\binom"),
 "\\sqrt"=>{self.spaces();return if self.eat("["){let degree=self.row(&["]"]);self.eat("]");format!("<mroot>{}{degree}</mroot>",self.atom())}else{format!("<msqrt>{}</msqrt>",self.atom())}}
 "\\text"|"\\textrm"|"\\mbox"|"\\operatorname"=>{
 if t=="\\operatorname"{self.spaces();self.eat("*");}
 let raw=self.raw_group();let mut lit=String::new();let mut chars=raw.chars().peekable();
 while let Some(c)=chars.next(){if c=='\\'&&chars.peek().is_some_and(|c|"%$_&#{}\\".contains(*c)){lit.push(chars.next().unwrap())}else{lit.push(c)}}
 return if t=="\\operatorname"{token("mo",&lit,"")}else{token("mtext",&lit," style=\"white-space:pre-wrap\"")}
 }
 "\\mathrm"|"\\mathcal"|"\\mathbb"|"\\mathbf"|"\\boldsymbol"|"\\bm"|"\\mathsf"|"\\mathfrak"|"\\mathtt"=>{
 let old=self.font;self.font=t;let atom=self.atom();self.font=old;return atom
 }
 "\\left"=>{let left=self.fence("");let body=self.row(&["\\right"]);let right=if self.eat("\\right"){self.fence("")}else{String::new()};return format!("<mrow>{left}{body}{right}</mrow>")}
 "\\middle"=>return self.fence(""),
 "\\begin"=>{let env=self.raw_group();return self.environment(&env)}
 "\\cancel"=>return format!("<mrow style=\"background:linear-gradient(to top left,transparent 48%,currentColor 49%,currentColor 51%,transparent 52%)\">{}</mrow>",self.atom()),
 "\\pmod"=>return format!("<mrow><mo stretchy=\"false\">(</mo><mo>mod</mo>{}<mo stretchy=\"false\">)</mo></mrow>",self.atom()),
 "\\bmod"=>return "<mo>mod</mo>".into(),
 _=>()
 }
        for (base, size) in [
            ("\\big", "1.2"),
            ("\\Big", "1.8"),
            ("\\bigg", "2.4"),
            ("\\Bigg", "3"),
        ] {
            if t.strip_prefix(base)
                .is_some_and(|s| matches!(s, "" | "l" | "r" | "m"))
            {
                return self.fence(size);
            }
        }
        if let Some(a) = accents(t) {
            let (tag, attr) = if matches!(t, "\\underline" | "\\underbrace") {
                ("munder", "accentunder")
            } else {
                ("mover", "accent")
            };
            return format!(
                "<{tag} {attr}=\"true\">{}{}</{tag}>",
                self.atom(),
                token("mo", a, "")
            );
        }
        let width = match t {
            "\\," => "0.167",
            "\\;" => "0.278",
            "\\:" => "0.222",
            "\\!" => "-0.167",
            "\\ " => "0.333",
            "\\quad" | "\\\\" => "1",
            "\\qquad" => "2",
            _ => "",
        };
        if !width.is_empty() {
            return format!("<mspace width=\"{width}em\"></mspace>");
        }
        if let Some(op) = large(t).or_else(|| integrals(t)) {
            return token("mo", &op.replace('_', " "), "");
        }
        if let Some(name) = t.strip_prefix('\\') {
            if "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp det dim ker hom deg gcd Pr tr rank diag var cov Var Cov arg".split_whitespace().any(|s|s==name){return token("mi",name," mathvariant=\"normal\"")}
        }
        let op = |s: &str| {
            token(
                "mo",
                s,
                if matches!(
                    s,
                    "(" | ")"
                        | "["
                        | "]"
                        | "{"
                        | "}"
                        | "|"
                        | "‖"
                        | "⟨"
                        | "⟩"
                        | "⌊"
                        | "⌋"
                        | "⌈"
                        | "⌉"
                ) {
                    " stretchy=\"false\""
                } else {
                    ""
                },
            )
        };
        if let Some(s) = symbols(t) {
            return op(s);
        }
        let v = letters(t).unwrap_or(t);
        if !v.starts_with('\\') && (number(v) || letter(v)) {
            return token(
                if number(v) { "mn" } else { "mi" },
                &styled(self.font, v),
                if self.font == "\\mathrm" {
                    " mathvariant=\"normal\""
                } else {
                    ""
                },
            );
        }
        if t.starts_with('\\') {
            return token("mtext", t, "");
        }
        op(match t {
            "-" => "−",
            "'" => "′",
            _ => t,
        })
    }
    fn fence(&mut self, size: &str) -> String {
        self.spaces();
        let t = self.take();
        if t == "." {
            return String::new();
        }
        let mut attr = String::from(" stretchy=\"true\"");
        if !size.is_empty() {
            attr += &format!(" minsize=\"{size}em\" maxsize=\"{size}em\"")
        }
        token("mo", symbols(t).unwrap_or(t), &attr)
    }
    fn environment(&mut self, name: &str) -> String {
        let (left, right) = match name {
            "matrix" | "smallmatrix" | "aligned" | "align" | "align*" | "array" | "gathered" => {
                ("", "")
            }
            "pmatrix" => ("(", ")"),
            "bmatrix" => ("[", "]"),
            "Bmatrix" => ("{", "}"),
            "vmatrix" => ("|", "|"),
            "Vmatrix" => ("‖", "‖"),
            "cases" => ("{", ""),
            _ => return token("mtext", &format!("\\begin{{{name}}}"), ""),
        };
        if name == "array" {
            self.spaces();
            if self.peek() == "{" {
                self.raw_group();
            }
        }
        let mut rows = String::new();
        let mut cells = String::new();
        let mut column = 0;
        loop {
            let align = match name {
                "align" | "align*" | "aligned" if column % 2 == 0 => " style=\"text-align:right\"",
                "align" | "align*" | "aligned" | "cases" => " style=\"text-align:left\"",
                _ => "",
            };
            cells += &format!("<mtd{align}>{}</mtd>", self.row(&["&", "\\\\", "\\end"]));
            if self.eat("&") {
                column += 1;
                continue;
            }
            column = 0;
            rows += &format!("<mtr>{cells}</mtr>");
            cells.clear();
            if self.eat("\\\\") {
                self.spaces();
                if !matches!(self.peek(), "" | "\\end") {
                    continue;
                }
            }
            let saved = self.pos;
            if self.eat("\\end") && self.raw_group() != name {
                self.pos = saved
            }
            break;
        }
        let fence = |s: &str| {
            if s.is_empty() {
                String::new()
            } else {
                token("mo", s, "")
            }
        };
        format!(
            "<mrow>{}<mtable>{rows}</mtable>{}</mrow>",
            fence(left),
            fence(right)
        )
    }
}
fn styled(font: &str, value: &str) -> String {
    let (upper, lower, digit, keys, exceptions) = match font {
        "\\mathcal" => (0x1d49c, 0x1d4b6, 0, "BEFHILMRego", "ℬℰℱℋℐℒℳℛℯℊℴ"),
        "\\mathbb" => (0x1d538, 0x1d552, 0x1d7d8, "CHNPQRZ", "ℂℍℕℙℚℝℤ"),
        "\\mathfrak" => (0x1d504, 0x1d51e, 0, "CHIRZ", "ℭℌℑℜℨ"),
        "\\mathbf" | "\\bm" | "\\boldsymbol" => (0x1d400, 0x1d41a, 0x1d7ce, "", ""),
        "\\mathsf" => (0x1d5a0, 0x1d5ba, 0x1d7e2, "", ""),
        "\\mathtt" => (0x1d670, 0x1d68a, 0x1d7f6, "", ""),
        _ => return value.into(),
    };
    let Some(c) = value.chars().next() else {
        return value.into();
    };
    if value.len() == 1 {
        if let Some(i) = keys.find(c) {
            return exceptions.chars().nth(i).unwrap().to_string();
        }
    }
    let point = match c {
        'A'..='Z' => upper + c as u32 - 65,
        'a'..='z' => lower + c as u32 - 97,
        '0'..='9' if digit > 0 => digit + c as u32 - 48,
        _ => {
            if matches!(font, "\\bm" | "\\boldsymbol" | "\\mathbf") {
                if let Some(i) = "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ"
                    .chars()
                    .position(|p| p == c)
                {
                    return char::from_u32(0x1d6a8 + i as u32).unwrap().to_string();
                }
            }
            return value.into();
        }
    };
    char::from_u32(point).unwrap().to_string()
}
