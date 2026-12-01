import Foundation

public enum LatexMathML {
    /// Renders mixed prose and delimited LaTeX without accepting HTML from either.
    public static func renderHTML(text: String) -> String {
        let chars = Array(text)
        var i = 0, prose = "", output = ""
        func flush() {
            output += escape(prose).replacingOccurrences(of: "\n", with: "<br>")
            prose = ""
        }
        while i < chars.count {
            let c = chars[i], next = i + 1 < chars.count ? chars[i + 1] : nil
            if c == "\\", next == "$" || next == "\\" {
                prose += next == "$" ? "$" : "\\\\"
                i += 2
                continue
            }
            let display = c == "$" && next == "$" || c == "\\" && next == "["
            let bracket = c == "\\" && (next == "(" || next == "[")
            guard display || bracket || (c == "$" && next?.isWhitespace == false) else {
                prose.append(c); i += 1; continue
            }
            let start = i + (display || bracket ? 2 : 1)
            var end = start
            while end < chars.count {
                let ahead = end + 1 < chars.count ? chars[end + 1] : nil
                if chars[end] == "\\" {
                    if bracket && ahead == (display ? "]" : ")") { break }
                    if bracket && ahead == next { end = chars.count; break }
                    end += min(2, chars.count - end)
                    continue
                }
                if !bracket && chars[end] == "$" {
                    if display {
                        if ahead == "$" { break }
                    } else if end > start, !chars[end - 1].isWhitespace, ahead?.isNumber != true {
                        break
                    } else if ahead == "$" || ahead?.isWhitespace == false {
                        end = chars.count; break
                    }
                }
                if !display && !bracket && chars[end].isNewline { end = chars.count; break }
                end += 1
            }
            guard end < chars.count else {
                prose += String(chars[i..<start]); i = start; continue
            }
            if display, prose.last == "\n" { prose.removeLast() }
            flush()
            output += mathML(from: String(chars[start..<end]), display: display)
            i = end + (display || bracket ? 2 : 1)
            if display, i < chars.count, chars[i] == "\n" { i += 1 }
        }
        flush()
        return output
    }

    /// Renders a single expression as a namespaced MathML element.
    public static func mathML(from latex: String, display: Bool) -> String {
        let parser = MathParser(latex)
        return "<math xmlns=\"http://www.w3.org/1998/Math/MathML\" display=\"\(display ? "block" : "inline")\">\(parser.row())</math>"
    }
}

private func escape(_ s: String) -> String {
    let clean = s.unicodeScalars.filter {
        let v = $0.value
        return v == 9 || v == 10 || v == 13 || (v >= 32 && v != 0xfffe && v != 0xffff)
    }
    return String(clean).replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "'", with: "&#39;")
}

private func token(_ tag: String, _ text: String, _ attributes: String = "") -> String {
    "<\(tag)\(attributes)>\(escape(text))</\(tag)>"
}

private final class MathParser {
    private var tokens: [String] = []
    private var pos = 0, depth = 0
    private var font = ""
    private var peek: String { pos < tokens.count ? tokens[pos] : "" }
    init(_ s: String) {
        var i = s.startIndex
        while i < s.endIndex {
            let start = i
            let command = s[i] == "\\"
            i = s.index(after: i)
            if command, i < s.endIndex {
                if s[i].isASCII && s[i].isLetter {
                    while i < s.endIndex, s[i].isASCII && s[i].isLetter { i = s.index(after: i) }
                } else { i = s.index(after: i) }
            }
            tokens.append(String(s[start..<i]))
        }
    }
    private func take() -> String {
        let s = peek
        if !s.isEmpty { pos += 1 }
        return s
    }
    private func spaces() { while peek.first?.isWhitespace == true { pos += 1 } }
    private func pack(_ nodes: [String]) -> String {
        nodes.count == 1 ? nodes[0] : "<mrow>" + nodes.joined() + "</mrow>"
    }
    func row(until stops: Set<String> = []) -> String {
        var nodes: [String] = [], numerator: String?, choose = false
        spaces()
        while !peek.isEmpty && !stops.contains(peek) {
            if numerator == nil && (peek == "\\over" || peek == "\\choose") {
                choose = take() == "\\choose"; numerator = pack(nodes); nodes = []
            } else {
                let op = peek
                let base: String
                var limits = Self.large[op] != nil || (op == "\\operatorname" && pos + 1 < tokens.count && tokens[pos + 1] == "*")
                if op == "\\arg" {
                    pos += 1
                    spaces()
                    if peek == "\\max" || peek == "\\min" {
                        base = token("mo", "arg " + take().dropFirst())
                        limits = true
                    } else { base = token("mi", "arg", " mathvariant=\"normal\"") }
                } else if peek.first?.isNumber == true {
                    var digits = ""
                    while peek.first?.isNumber == true
                        || (peek == "." && pos + 1 < tokens.count && tokens[pos + 1].first?.isNumber == true) {
                        digits += styled(take())
                    }
                    base = token("mn", digits)
                } else { base = atom() }
                var lower: String?, upper: String?
                spaces()
                while true {
                    if peek == "\\limits" || peek == "\\nolimits" { limits = take() == "\\limits" }
                    else if peek == "'" {
                        var count = 0
                        while peek == "'" { pos += 1; count += 1 }
                        let primes = count == 1 ? "′" : count == 2 ? "″" : count == 3 ? "‴" : String(repeating: "′", count: count)
                        let node = token("mo", primes)
                        upper = upper.map { "<mrow>\($0)\(node)</mrow>" } ?? node
                    }
                    else if peek == "_", lower == nil { pos += 1; lower = atom() }
                    else if peek == "^" {
                        pos += 1
                        let sup = atom()
                        upper = upper.map { "<mrow>\($0)\(sup)</mrow>" } ?? sup
                    }
                    else { break }
                    spaces()
                }
                if lower != nil || upper != nil {
                    let tag: String
                    if lower != nil && upper != nil { tag = limits ? "munderover" : "msubsup" }
                    else if lower != nil { tag = limits ? "munder" : "msub" }
                    else { tag = limits ? "mover" : "msup" }
                    nodes.append("<\(tag)>" + base + (lower ?? "") + (upper ?? "") + "</\(tag)>")
                } else { nodes.append(base) }
            }
            spaces()
        }
        if let numerator { return fraction(numerator, pack(nodes), choose) }
        return pack(nodes)
    }

    private func fraction(_ a: String, _ b: String, _ choose: Bool) -> String {
        choose ? "<mrow><mo>(</mo><mfrac linethickness=\"0\">\(a)\(b)</mfrac><mo>)</mo></mrow>" : "<mfrac>\(a)\(b)</mfrac>"
    }

    private func rawGroup() -> String {
        spaces()
        guard peek == "{" else { return take() }
        pos += 1
        var level = 1, s = ""
        while !peek.isEmpty {
            let t = take()
            if t == "{" { level += 1 }
            if t == "}" { level -= 1; if level == 0 { break } }
            s += t
        }
        return s
    }

    private func atom() -> String {
        spaces()
        let t = take()
        guard depth < 96 else { return token("mtext", t) }
        depth += 1
        defer { depth -= 1 }
        switch t {
        case "": return "<mrow></mrow>"
        case "{":
            let inner = row(until: ["}"])
            if peek == "}" { pos += 1 }
            return inner
        case "\\frac", "\\dfrac", "\\tfrac", "\\cfrac", "\\binom":
            let a = atom()
            return fraction(a, atom(), t == "\\binom")
        case "\\sqrt":
            spaces()
            if peek == "[" {
                pos += 1
                let degree = row(until: ["]"])
                if peek == "]" { pos += 1 }
                return "<mroot>\(atom())\(degree)</mroot>"
            }
            return "<msqrt>\(atom())</msqrt>"
        case "\\text", "\\textrm", "\\mbox", "\\operatorname":
            if t == "\\operatorname" { spaces(); if peek == "*" { pos += 1 } }
            let s = rawGroup()
            let literal = s.replacingOccurrences(of: #"\\([%$_&#{}\\])"#, with: "$1", options: .regularExpression)
            return t == "\\operatorname" ? token("mo", literal) : token("mtext", literal, " style=\"white-space:pre-wrap\"")
        case "\\mathrm", "\\mathcal", "\\mathbb", "\\mathbf", "\\boldsymbol", "\\bm", "\\mathsf", "\\mathfrak", "\\mathtt":
            let previous = font
            font = t
            defer { font = previous }
            return atom()
        case "\\left":
            let left = fence()
            let body = row(until: ["\\right"])
            var right = ""
            if peek == "\\right" { pos += 1; right = fence() }
            return "<mrow>\(left)\(body)\(right)</mrow>"
        case "\\middle":
            return fence()
        case "\\begin": return environment(rawGroup())
        default: break
        }
        if let size = Self.sizes[t] { return fence(size) }
        if let accent = Self.accents[t] {
            let below = ["\\underline","\\underbrace"].contains(t)
            let tag = below ? "munder" : "mover"
            let attribute = below ? "accentunder" : "accent"
            return "<\(tag) \(attribute)=\"true\">\(atom())\(token("mo", accent))</\(tag)>"
        }
        if t == "\\cancel" {
            return "<mrow style=\"background:linear-gradient(to top left,transparent 48%,currentColor 49%,currentColor 51%,transparent 52%)\">\(atom())</mrow>"
        }
        if let width = Self.spacing[t] { return "<mspace width=\"\(width)em\"></mspace>" }
        if let op = Self.large[t] { return token("mo", op.replacingOccurrences(of: "_", with: " ")) }
        if let op = Self.integrals[t] { return token("mo", op) }
        if t == "\\pmod" { return "<mrow><mo stretchy=\"false\">(</mo><mo>mod</mo>\(atom())<mo stretchy=\"false\">)</mo></mrow>" }
        if t == "\\bmod" { return "<mo>mod</mo>" }
        if Self.functions.contains(t) { return token("mi", String(t.dropFirst()), " mathvariant=\"normal\"") }
        if let symbol = Self.symbols[t] {
            return token("mo", symbol, Self.plainFences.contains(symbol) ? " stretchy=\"false\"" : "")
        }
        let value = Self.letters[t] ?? t
        if value.count == 1, let c = value.first, c.isLetter || c.isNumber {
            return token(c.isNumber ? "mn" : "mi", styled(value), font == "\\mathrm" ? " mathvariant=\"normal\"" : "")
        }
        if t.hasPrefix("\\") { return token("mtext", t) }
        let rendered = t == "-" ? "−" : (t == "'" ? "′" : t)
        return token("mo", rendered, Self.plainFences.contains(rendered) ? " stretchy=\"false\"" : "")
    }

    private func fence(_ size: String? = nil) -> String {
        spaces()
        let t = take()
        guard t != "." else { return "" }
        let sizing = size.map { " minsize=\"\($0)em\" maxsize=\"\($0)em\"" } ?? ""
        return token("mo", Self.symbols[t] ?? t, " stretchy=\"true\"" + sizing)
    }
    private func environment(_ name: String) -> String {
        let fences = ["matrix":("", ""), "smallmatrix":("", ""), "pmatrix":("(",")"), "bmatrix":("[","]"),
                      "Bmatrix":("{","}"), "vmatrix":("|","|"), "Vmatrix":("‖","‖"), "cases":("{",""),
                      "aligned":("",""), "align":("",""), "align*":("",""), "array":("",""), "gathered":("","")]
        guard let (left,right) = fences[name] else { return token("mtext", "\\begin{\(name)}") }
        if name == "array" { spaces(); if peek == "{" { _ = rawGroup() } }
        var rows = "", cells = "", column = 0
        while true {
            var alignment = ""
            if name == "align" || name == "align*" || name == "aligned" {
                alignment = column.isMultiple(of: 2) ? " style=\"text-align:right\"" : " style=\"text-align:left\""
            } else if name == "cases" { alignment = " style=\"text-align:left\"" }
            cells += "<mtd\(alignment)>\(row(until: ["&", "\\\\", "\\end"]))</mtd>"
            if peek == "&" { pos += 1; column += 1; continue }
            column = 0
            rows += "<mtr>\(cells)</mtr>"
            cells = ""
            if peek == "\\\\" { pos += 1; spaces(); if peek != "\\end" && !peek.isEmpty { continue } }
            if peek == "\\end" {
                let saved = pos
                pos += 1
                if rawGroup() != name { pos = saved }
            }
            break
        }
        let start = left.isEmpty ? "" : token("mo", left)
        let end = right.isEmpty ? "" : token("mo", right)
        return "<mrow>\(start)<mtable>\(rows)</mtable>\(end)</mrow>"
    }
    private func styled(_ value: String) -> String {
        guard let u = value.unicodeScalars.first, let bases = Self.styles[font] else { return value }
        if let exception = Self.exceptions[font]?[value] { return exception }
        let v = Int(u.value)
        let point: Int
        switch v {
        case 65...90: point = bases.0 + v - 65
        case 97...122: point = bases.1 + v - 97
        case 48...57 where bases.2 > 0: point = bases.2 + v - 48
        default:
            let alphabet = "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ".unicodeScalars
            guard ["\\bm", "\\boldsymbol", "\\mathbf"].contains(font), let index = alphabet.firstIndex(of: u) else { return value }
            point = 0x1D6A8 + alphabet.distance(from: alphabet.startIndex, to: index)
        }
        return UnicodeScalar(point).map(String.init) ?? value
    }

    private static let styles = ["\\mathcal":(0x1D49C,0x1D4B6,0), "\\mathbb":(0x1D538,0x1D552,0x1D7D8),
        "\\mathfrak":(0x1D504,0x1D51E,0), "\\mathbf":(0x1D400,0x1D41A,0x1D7CE), "\\bm":(0x1D400,0x1D41A,0x1D7CE),
        "\\boldsymbol":(0x1D400,0x1D41A,0x1D7CE), "\\mathsf":(0x1D5A0,0x1D5BA,0x1D7E2), "\\mathtt":(0x1D670,0x1D68A,0x1D7F6)]
    private static let exceptions = ["\\mathcal": ["B":"ℬ","E":"ℰ","F":"ℱ","H":"ℋ","I":"ℐ","L":"ℒ","M":"ℳ","R":"ℛ","e":"ℯ","g":"ℊ","o":"ℴ"],
        "\\mathbb":["C":"ℂ","H":"ℍ","N":"ℕ","P":"ℙ","Q":"ℚ","R":"ℝ","Z":"ℤ"], "\\mathfrak":["C":"ℭ","H":"ℌ","I":"ℑ","R":"ℜ","Z":"ℨ"]]
    private static func pairs(_ definitions: String) -> [String:String] {
        var table: [String:String] = [:]
        for pair in definitions.split(whereSeparator: \.isWhitespace) {
            let fields = pair.split(separator: "=", maxSplits: 1)
            table["\\" + fields[0]] = String(fields[1])
        }
        return table
    }
    private static let sizes: [String:String] = {
        var result: [String:String] = [:]
        for (name,size) in [("big","1.2"),("Big","1.8"),("bigg","2.4"),("Bigg","3")] {
            for side in ["","l","r","m"] { result["\\"+name+side] = size }
        }
        return result
    }()
    private static let spacing = ["\\,":"0.167","\\;":"0.278","\\:":"0.222","\\!":"-0.167","\\ ":"0.333","\\quad":"1","\\qquad":"2","\\\\":"1"]
    private static let accents = pairs("hat=^ widehat=^ bar=¯ overline=¯ tilde=~ widetilde=~ vec=→ dot=˙ ddot=¨ underline=_ overbrace=⏞ underbrace=⏟")
    private static let functions = Set("sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp det dim ker hom deg gcd Pr tr rank diag var cov Var Cov arg".split(separator:" ").map { "\\" + $0 })
    private static let large = pairs("sum=∑ prod=∏ lim=lim limsup=lim_sup liminf=lim_inf sup=sup inf=inf max=max min=min bigcup=⋃ bigcap=⋂ bigoplus=⨁ bigotimes=⨂")
    private static let integrals = pairs("int=∫ iint=∬ iiint=∭ oint=∮")
    private static let plainFences: Set<String> = ["(", ")", "[", "]", "{", "}", "|", "‖", "⟨", "⟩", "⌊", "⌋", "⌈", "⌉"]
    private static let letters = pairs("""
        alpha=α beta=β gamma=γ delta=δ epsilon=ϵ varepsilon=ε zeta=ζ eta=η theta=θ vartheta=ϑ iota=ι kappa=κ varkappa=ϰ lambda=λ mu=μ nu=ν xi=ξ omicron=ο pi=π varpi=ϖ rho=ρ varrho=ϱ sigma=σ varsigma=ς tau=τ upsilon=υ phi=ϕ varphi=φ chi=χ psi=ψ omega=ω
        Alpha=Α Beta=Β Gamma=Γ Delta=Δ Epsilon=Ε Zeta=Ζ Eta=Η Theta=Θ Iota=Ι Kappa=Κ Lambda=Λ Mu=Μ Nu=Ν Xi=Ξ Omicron=Ο Pi=Π Rho=Ρ Sigma=Σ Tau=Τ Upsilon=Υ Phi=Φ Chi=Χ Psi=Ψ Omega=Ω
        ell=ℓ hbar=ℏ Re=ℜ Im=ℑ aleph=ℵ
        """)
    private static let symbols = pairs("""
        cdot=⋅ times=× div=÷ pm=± mp=∓ ast=∗ star=⋆ circ=∘ bullet=∙ oplus=⊕ otimes=⊗ odot=⊙ leq=≤ le=≤ geq=≥ ge=≥ neq=≠ ne=≠ approx=≈ equiv=≡ cong=≅ sim=∼ simeq=≃ propto=∝ ll=≪ gg=≫ prec=≺ succ=≻
        in=∈ notin=∉ ni=∋ subset=⊂ subseteq=⊆ supset=⊃ supseteq=⊇ cup=∪ cap=∩ setminus=∖ emptyset=∅ varnothing=∅ forall=∀ exists=∃ nexists=∄ neg=¬ lnot=¬ land=∧ lor=∨ implies=⇒ iff=⇔ to=→ rightarrow=→ leftarrow=← leftrightarrow=↔ Rightarrow=⇒ Leftarrow=⇐ Leftrightarrow=⇔ mapsto=↦ longrightarrow=⟶ Longrightarrow=⟹
        infty=∞ partial=∂ nabla=∇ angle=∠ perp=⊥ parallel=∥ triangle=△ square=□ prime=′ ldots=… cdots=⋯ dots=… vdots=⋮ ddots=⋱ %=% _=_ &=& #=# {={ }=} |=‖ $=$ langle=⟨ rangle=⟩ lfloor=⌊ rfloor=⌋ lceil=⌈ rceil=⌉ vert=| Vert=‖
        """)
}
