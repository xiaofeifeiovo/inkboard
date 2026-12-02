/**
 * Wave-1 dev bridge: TypeScript port of Swift `LatexMathML` (prose + delimited LaTeX → safe HTML
 * with native MathML). Neither the prose nor the LaTeX can inject HTML: every text node is escaped.
 * Wave 2 replaces it with `inkboard-core::latex_mathml` through WASM.
 */

const isWhitespace = (c: string | undefined): boolean => c !== undefined && /\s/u.test(c);
const isNumber = (c: string | undefined): boolean => c !== undefined && /\p{N}/u.test(c);
const isLetter = (c: string | undefined): boolean => c !== undefined && /\p{L}/u.test(c);
const isAsciiLetter = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z]$/.test(c);
const isNewline = (c: string | undefined): boolean => c !== undefined && /^[\n\r\v\f\u0085\u2028\u2029]$/.test(c);

/** Renders mixed prose and delimited LaTeX (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) without accepting HTML. */
export function renderLatexHtml(text: string): string {
  const chars = Array.from(text);
  let i = 0;
  let prose = '';
  let output = '';
  const flush = () => {
    output += escapeHtml(prose).replace(/\n/g, '<br>');
    prose = '';
  };
  while (i < chars.length) {
    const c = chars[i];
    const next = i + 1 < chars.length ? chars[i + 1] : undefined;
    if (c === '\\' && (next === '$' || next === '\\')) {
      prose += next === '$' ? '$' : '\\\\';
      i += 2;
      continue;
    }
    const display = (c === '$' && next === '$') || (c === '\\' && next === '[');
    const bracket = c === '\\' && (next === '(' || next === '[');
    if (!(display || bracket || (c === '$' && next !== undefined && !isWhitespace(next)))) {
      prose += c;
      i += 1;
      continue;
    }
    const start = i + (display || bracket ? 2 : 1);
    let end = start;
    while (end < chars.length) {
      const ahead = end + 1 < chars.length ? chars[end + 1] : undefined;
      if (chars[end] === '\\') {
        if (bracket && ahead === (display ? ']' : ')')) break;
        if (bracket && ahead === next) {
          end = chars.length;
          break;
        }
        end += Math.min(2, chars.length - end);
        continue;
      }
      if (!bracket && chars[end] === '$') {
        if (display) {
          if (ahead === '$') break;
        } else if (end > start && !isWhitespace(chars[end - 1]) && !isNumber(ahead)) {
          break;
        } else if (ahead === '$' || (ahead !== undefined && !isWhitespace(ahead))) {
          end = chars.length;
          break;
        }
      }
      if (!display && !bracket && isNewline(chars[end])) {
        end = chars.length;
        break;
      }
      end += 1;
    }
    if (end >= chars.length) {
      prose += chars.slice(i, start).join('');
      i = start;
      continue;
    }
    if (display && prose.endsWith('\n')) prose = prose.slice(0, -1);
    flush();
    output += latexToMathMl(chars.slice(start, end).join(''), display);
    i = end + (display || bracket ? 2 : 1);
    if (display && i < chars.length && chars[i] === '\n') i += 1;
  }
  flush();
  return output;
}

/** Renders a single expression as a namespaced MathML element. */
export function latexToMathMl(latex: string, display: boolean): string {
  const parser = new MathParser(latex);
  return `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${display ? 'block' : 'inline'}">${parser.row()}</math>`;
}

export function escapeHtml(s: string): string {
  let clean = '';
  for (const ch of s) {
    const v = ch.codePointAt(0)!;
    if (v === 9 || v === 10 || v === 13 || (v >= 32 && v !== 0xfffe && v !== 0xffff)) clean += ch;
  }
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function token(tag: string, text: string, attributes = ''): string {
  return `<${tag}${attributes}>${escapeHtml(text)}</${tag}>`;
}

function pairs(definitions: string): Map<string, string> {
  const table = new Map<string, string>();
  for (const pair of definitions.split(/\s+/).filter(Boolean)) {
    const eq = pair.indexOf('=');
    table.set('\\' + pair.slice(0, eq), pair.slice(eq + 1));
  }
  return table;
}

const STYLES: Record<string, [number, number, number]> = {
  '\\mathcal': [0x1d49c, 0x1d4b6, 0],
  '\\mathbb': [0x1d538, 0x1d552, 0x1d7d8],
  '\\mathfrak': [0x1d504, 0x1d51e, 0],
  '\\mathbf': [0x1d400, 0x1d41a, 0x1d7ce],
  '\\bm': [0x1d400, 0x1d41a, 0x1d7ce],
  '\\boldsymbol': [0x1d400, 0x1d41a, 0x1d7ce],
  '\\mathsf': [0x1d5a0, 0x1d5ba, 0x1d7e2],
  '\\mathtt': [0x1d670, 0x1d68a, 0x1d7f6],
};
const EXCEPTIONS: Record<string, Record<string, string>> = {
  '\\mathcal': { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ', e: 'ℯ', g: 'ℊ', o: 'ℴ' },
  '\\mathbb': { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' },
  '\\mathfrak': { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' },
};
const SIZES: Map<string, string> = (() => {
  const result = new Map<string, string>();
  for (const [name, size] of [['big', '1.2'], ['Big', '1.8'], ['bigg', '2.4'], ['Bigg', '3']]) {
    for (const side of ['', 'l', 'r', 'm']) result.set('\\' + name + side, size);
  }
  return result;
})();
const SPACING = new Map<string, string>([
  ['\\,', '0.167'],
  ['\\;', '0.278'],
  ['\\:', '0.222'],
  ['\\!', '-0.167'],
  ['\\ ', '0.333'],
  ['\\quad', '1'],
  ['\\qquad', '2'],
  ['\\\\', '1'],
]);
const ACCENTS = pairs('hat=^ widehat=^ bar=¯ overline=¯ tilde=~ widetilde=~ vec=→ dot=˙ ddot=¨ underline=_ overbrace=⏞ underbrace=⏟');
const FUNCTIONS = new Set(
  'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp det dim ker hom deg gcd Pr tr rank diag var cov Var Cov arg'
    .split(' ')
    .map((f) => '\\' + f),
);
const LARGE = pairs('sum=∑ prod=∏ lim=lim limsup=lim_sup liminf=lim_inf sup=sup inf=inf max=max min=min bigcup=⋃ bigcap=⋂ bigoplus=⨁ bigotimes=⨂');
const INTEGRALS = pairs('int=∫ iint=∬ iiint=∭ oint=∮');
const PLAIN_FENCES = new Set(['(', ')', '[', ']', '{', '}', '|', '‖', '⟨', '⟩', '⌊', '⌋', '⌈', '⌉']);
const LETTERS = pairs(`
  alpha=α beta=β gamma=γ delta=δ epsilon=ϵ varepsilon=ε zeta=ζ eta=η theta=θ vartheta=ϑ iota=ι kappa=κ varkappa=ϰ lambda=λ mu=μ nu=ν xi=ξ omicron=ο pi=π varpi=ϖ rho=ρ varrho=ϱ sigma=σ varsigma=ς tau=τ upsilon=υ phi=ϕ varphi=φ chi=χ psi=ψ omega=ω
  Alpha=Α Beta=Β Gamma=Γ Delta=Δ Epsilon=Ε Zeta=Ζ Eta=Η Theta=Θ Iota=Ι Kappa=Κ Lambda=Λ Mu=Μ Nu=Ν Xi=Ξ Omicron=Ο Pi=Π Rho=Ρ Sigma=Σ Tau=Τ Upsilon=Υ Phi=Φ Chi=Χ Psi=Ψ Omega=Ω
  ell=ℓ hbar=ℏ Re=ℜ Im=ℑ aleph=ℵ
`);
const SYMBOLS = pairs(`
  cdot=⋅ times=× div=÷ pm=± mp=∓ ast=∗ star=⋆ circ=∘ bullet=∙ oplus=⊕ otimes=⊗ odot=⊙ leq=≤ le=≤ geq=≥ ge=≥ neq=≠ ne=≠ approx=≈ equiv=≡ cong=≅ sim=∼ simeq=≃ propto=∝ ll=≪ gg=≫ prec=≺ succ=≻
  in=∈ notin=∉ ni=∋ subset=⊂ subseteq=⊆ supset=⊃ supseteq=⊇ cup=∪ cap=∩ setminus=∖ emptyset=∅ varnothing=∅ forall=∀ exists=∃ nexists=∄ neg=¬ lnot=¬ land=∧ lor=∨ implies=⇒ iff=⇔ to=→ rightarrow=→ leftarrow=← leftrightarrow=↔ Rightarrow=⇒ Leftarrow=⇐ Leftrightarrow=⇔ mapsto=↦ longrightarrow=⟶ Longrightarrow=⟹
  infty=∞ partial=∂ nabla=∇ angle=∠ perp=⊥ parallel=∥ triangle=△ square=□ prime=′ ldots=… cdots=⋯ dots=… vdots=⋮ ddots=⋱ %=% _=_ &=& #=# {={ }=} |=‖ $=$ langle=⟨ rangle=⟩ lfloor=⌊ rfloor=⌋ lceil=⌈ rceil=⌉ vert=| Vert=‖
`);
const ENVIRONMENTS: Record<string, [string, string]> = {
  matrix: ['', ''],
  smallmatrix: ['', ''],
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  cases: ['{', ''],
  aligned: ['', ''],
  align: ['', ''],
  'align*': ['', ''],
  array: ['', ''],
  gathered: ['', ''],
};
const GREEK_BOLD = Array.from('ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ');

class MathParser {
  private readonly tokens: string[] = [];
  private pos = 0;
  private depth = 0;
  private font = '';

  constructor(s: string) {
    const chars = Array.from(s);
    let i = 0;
    while (i < chars.length) {
      const start = i;
      const command = chars[i] === '\\';
      i += 1;
      if (command && i < chars.length) {
        if (isAsciiLetter(chars[i])) {
          while (i < chars.length && isAsciiLetter(chars[i])) i += 1;
        } else {
          i += 1;
        }
      }
      this.tokens.push(chars.slice(start, i).join(''));
    }
  }

  private p(): string {
    return this.pos < this.tokens.length ? this.tokens[this.pos] : '';
  }

  private take(): string {
    const s = this.p();
    if (s !== '') this.pos += 1;
    return s;
  }

  private spaces(): void {
    while (this.p() !== '' && isWhitespace(Array.from(this.p())[0])) this.pos += 1;
  }

  private static pack(nodes: string[]): string {
    return nodes.length === 1 ? nodes[0] : '<mrow>' + nodes.join('') + '</mrow>';
  }

  private firstIsNumber(t: string): boolean {
    return t !== '' && isNumber(Array.from(t)[0]);
  }

  row(stops: ReadonlySet<string> = new Set()): string {
    let nodes: string[] = [];
    let numerator: string | null = null;
    let choose = false;
    this.spaces();
    while (this.p() !== '' && !stops.has(this.p())) {
      if (numerator === null && (this.p() === '\\over' || this.p() === '\\choose')) {
        choose = this.take() === '\\choose';
        numerator = MathParser.pack(nodes);
        nodes = [];
      } else {
        const op = this.p();
        let base: string;
        let limits =
          LARGE.has(op) || (op === '\\operatorname' && this.pos + 1 < this.tokens.length && this.tokens[this.pos + 1] === '*');
        if (op === '\\arg') {
          this.pos += 1;
          this.spaces();
          if (this.p() === '\\max' || this.p() === '\\min') {
            base = token('mo', 'arg ' + this.take().slice(1));
            limits = true;
          } else {
            base = token('mi', 'arg', ' mathvariant="normal"');
          }
        } else if (this.firstIsNumber(this.p())) {
          let digits = '';
          while (
            this.firstIsNumber(this.p()) ||
            (this.p() === '.' && this.pos + 1 < this.tokens.length && this.firstIsNumber(this.tokens[this.pos + 1]))
          ) {
            digits += this.styled(this.take());
          }
          base = token('mn', digits);
        } else {
          base = this.atom();
        }
        let lower: string | null = null;
        let upper: string | null = null;
        this.spaces();
        for (;;) {
          if (this.p() === '\\limits' || this.p() === '\\nolimits') {
            limits = this.take() === '\\limits';
          } else if (this.p() === "'") {
            let count = 0;
            while (this.p() === "'") {
              this.pos += 1;
              count += 1;
            }
            const primes = count === 1 ? '′' : count === 2 ? '″' : count === 3 ? '‴' : '′'.repeat(count);
            const node = token('mo', primes);
            upper = upper !== null ? `<mrow>${upper}${node}</mrow>` : node;
          } else if (this.p() === '_' && lower === null) {
            this.pos += 1;
            lower = this.atom();
          } else if (this.p() === '^') {
            this.pos += 1;
            const sup = this.atom();
            upper = upper !== null ? `<mrow>${upper}${sup}</mrow>` : sup;
          } else {
            break;
          }
          this.spaces();
        }
        if (lower !== null || upper !== null) {
          let tag: string;
          if (lower !== null && upper !== null) tag = limits ? 'munderover' : 'msubsup';
          else if (lower !== null) tag = limits ? 'munder' : 'msub';
          else tag = limits ? 'mover' : 'msup';
          nodes.push(`<${tag}>` + base + (lower ?? '') + (upper ?? '') + `</${tag}>`);
        } else {
          nodes.push(base);
        }
      }
      this.spaces();
    }
    if (numerator !== null) return MathParser.fraction(numerator, MathParser.pack(nodes), choose);
    return MathParser.pack(nodes);
  }

  private static fraction(a: string, b: string, choose: boolean): string {
    return choose
      ? `<mrow><mo>(</mo><mfrac linethickness="0">${a}${b}</mfrac><mo>)</mo></mrow>`
      : `<mfrac>${a}${b}</mfrac>`;
  }

  private rawGroup(): string {
    this.spaces();
    if (this.p() !== '{') return this.take();
    this.pos += 1;
    let level = 1;
    let s = '';
    while (this.p() !== '') {
      const t = this.take();
      if (t === '{') level += 1;
      if (t === '}') {
        level -= 1;
        if (level === 0) break;
      }
      s += t;
    }
    return s;
  }

  private atom(): string {
    this.spaces();
    const t = this.take();
    if (this.depth >= 96) return token('mtext', t);
    this.depth += 1;
    try {
      return this.atomBody(t);
    } finally {
      this.depth -= 1;
    }
  }

  private atomBody(t: string): string {
    switch (t) {
      case '':
        return '<mrow></mrow>';
      case '{': {
        const inner = this.row(new Set(['}']));
        if (this.p() === '}') this.pos += 1;
        return inner;
      }
      case '\\frac':
      case '\\dfrac':
      case '\\tfrac':
      case '\\cfrac':
      case '\\binom': {
        const a = this.atom();
        return MathParser.fraction(a, this.atom(), t === '\\binom');
      }
      case '\\sqrt': {
        this.spaces();
        if (this.p() === '[') {
          this.pos += 1;
          const degree = this.row(new Set([']']));
          if (this.p() === ']') this.pos += 1;
          return `<mroot>${this.atom()}${degree}</mroot>`;
        }
        return `<msqrt>${this.atom()}</msqrt>`;
      }
      case '\\text':
      case '\\textrm':
      case '\\mbox':
      case '\\operatorname': {
        if (t === '\\operatorname') {
          this.spaces();
          if (this.p() === '*') this.pos += 1;
        }
        const s = this.rawGroup();
        const literal = s.replace(/\\([%$_&#{}\\])/g, '$1');
        return t === '\\operatorname' ? token('mo', literal) : token('mtext', literal, ' style="white-space:pre-wrap"');
      }
      case '\\mathrm':
      case '\\mathcal':
      case '\\mathbb':
      case '\\mathbf':
      case '\\boldsymbol':
      case '\\bm':
      case '\\mathsf':
      case '\\mathfrak':
      case '\\mathtt': {
        const previous = this.font;
        this.font = t;
        try {
          return this.atom();
        } finally {
          this.font = previous;
        }
      }
      case '\\left': {
        const left = this.fence();
        const body = this.row(new Set(['\\right']));
        let right = '';
        if (this.p() === '\\right') {
          this.pos += 1;
          right = this.fence();
        }
        return `<mrow>${left}${body}${right}</mrow>`;
      }
      case '\\middle':
        return this.fence();
      case '\\begin':
        return this.environment(this.rawGroup());
      default:
        break;
    }
    const size = SIZES.get(t);
    if (size !== undefined) return this.fence(size);
    const accent = ACCENTS.get(t);
    if (accent !== undefined) {
      const below = t === '\\underline' || t === '\\underbrace';
      const tag = below ? 'munder' : 'mover';
      const attribute = below ? 'accentunder' : 'accent';
      return `<${tag} ${attribute}="true">${this.atom()}${token('mo', accent)}</${tag}>`;
    }
    if (t === '\\cancel') {
      return `<mrow style="background:linear-gradient(to top left,transparent 48%,currentColor 49%,currentColor 51%,transparent 52%)">${this.atom()}</mrow>`;
    }
    const width = SPACING.get(t);
    if (width !== undefined) return `<mspace width="${width}em"></mspace>`;
    const large = LARGE.get(t);
    if (large !== undefined) return token('mo', large.replace(/_/g, ' '));
    const integral = INTEGRALS.get(t);
    if (integral !== undefined) return token('mo', integral);
    if (t === '\\pmod') return `<mrow><mo stretchy="false">(</mo><mo>mod</mo>${this.atom()}<mo stretchy="false">)</mo></mrow>`;
    if (t === '\\bmod') return '<mo>mod</mo>';
    if (FUNCTIONS.has(t)) return token('mi', t.slice(1), ' mathvariant="normal"');
    const symbol = SYMBOLS.get(t);
    if (symbol !== undefined) return token('mo', symbol, PLAIN_FENCES.has(symbol) ? ' stretchy="false"' : '');
    const value = LETTERS.get(t) ?? t;
    const valueChars = Array.from(value);
    if (valueChars.length === 1 && (isLetter(valueChars[0]) || isNumber(valueChars[0]))) {
      return token(isNumber(valueChars[0]) ? 'mn' : 'mi', this.styled(value), this.font === '\\mathrm' ? ' mathvariant="normal"' : '');
    }
    if (t.startsWith('\\')) return token('mtext', t);
    const rendered = t === '-' ? '−' : t === "'" ? '′' : t;
    return token('mo', rendered, PLAIN_FENCES.has(rendered) ? ' stretchy="false"' : '');
  }

  private fence(size?: string): string {
    this.spaces();
    const t = this.take();
    if (t === '.') return '';
    const sizing = size !== undefined ? ` minsize="${size}em" maxsize="${size}em"` : '';
    return token('mo', SYMBOLS.get(t) ?? t, ' stretchy="true"' + sizing);
  }

  private environment(name: string): string {
    const fences = ENVIRONMENTS[name];
    if (!fences) return token('mtext', `\\begin{${name}}`);
    const [left, right] = fences;
    if (name === 'array') {
      this.spaces();
      if (this.p() === '{') this.rawGroup();
    }
    let rows = '';
    let cells = '';
    let column = 0;
    const stops = new Set(['&', '\\\\', '\\end']);
    for (;;) {
      let alignment = '';
      if (name === 'align' || name === 'align*' || name === 'aligned') {
        alignment = column % 2 === 0 ? ' style="text-align:right"' : ' style="text-align:left"';
      } else if (name === 'cases') {
        alignment = ' style="text-align:left"';
      }
      cells += `<mtd${alignment}>${this.row(stops)}</mtd>`;
      if (this.p() === '&') {
        this.pos += 1;
        column += 1;
        continue;
      }
      column = 0;
      rows += `<mtr>${cells}</mtr>`;
      cells = '';
      if (this.p() === '\\\\') {
        this.pos += 1;
        this.spaces();
        if (this.p() !== '\\end' && this.p() !== '') continue;
      }
      if (this.p() === '\\end') {
        const saved = this.pos;
        this.pos += 1;
        if (this.rawGroup() !== name) this.pos = saved;
      }
      break;
    }
    const start = left === '' ? '' : token('mo', left);
    const end = right === '' ? '' : token('mo', right);
    return `<mrow>${start}<mtable>${rows}</mtable>${end}</mrow>`;
  }

  private styled(value: string): string {
    const bases = STYLES[this.font];
    const first = value.codePointAt(0);
    if (first === undefined || !bases) return value;
    const exception = EXCEPTIONS[this.font]?.[value];
    if (exception !== undefined) return exception;
    let point: number;
    if (first >= 65 && first <= 90) point = bases[0] + first - 65;
    else if (first >= 97 && first <= 122) point = bases[1] + first - 97;
    else if (first >= 48 && first <= 57 && bases[2] > 0) point = bases[2] + first - 48;
    else {
      const index = GREEK_BOLD.indexOf(String.fromCodePoint(first));
      if (!['\\bm', '\\boldsymbol', '\\mathbf'].includes(this.font) || index < 0) return value;
      point = 0x1d6a8 + index;
    }
    return String.fromCodePoint(point);
  }
}
