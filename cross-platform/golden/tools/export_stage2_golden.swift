import Foundation
import CoreGraphics
import InkboardCore

typealias JSON = [String: Any]
func rect(_ r: CGRect) -> JSON { ["x":r.minX, "y":r.minY, "width":r.width,"height":r.height] }
func ids(_ s: Set<UUID>) -> [String] { s.map(\.uuidString).sorted() }
func block(_ b: InkBlock) -> JSON {
    ["kind": b.kind.rawValue, "bounds": rect(b.bounds), "strokeIds": b.strokeIDs.map(\.uuidString),
     "imageIds": b.imageIDs.map(\.uuidString), "children": b.children.map(block),
     "lines":b.lines.map { ["bounds":rect($0.bounds), "strokeIds":$0.strokeIDs.map(\.uuidString),
        "kind":$0.kind.rawValue,"hasFraction":$0.hasFraction,"hasEquals":$0.hasEquals] as JSON }]
}

func checkUnit(_ u: CheckUnit) -> JSON {
    ["strokeIds":u.strokeIDs.map(\.uuidString),"kind":u.kind.rawValue,"bounds":rect(u.bounds),
     "imageIds":u.imageIDs.map(\.uuidString),"blockIndex":u.blockIndex]
}
func label(_ u: BlockLabeling.Unit) -> JSON {
    ["tag":u.tag,"ids":ids(u.ids),"bounds":rect(u.bounds),"isLine":u.isLine]
}
func group(_ ids_: Set<UUID>, _ kind: InkBlock.Kind) -> JSON { ["strokes":ids(ids_), "kind":kind.rawValue] }
func result(_ r: AutoCheckReply.BlockResult) -> JSON {
    ["tag":r.tag,"reading":r.reading,"issues":r.issues.map {
        ["severity":$0.severity.rawValue,"summary":$0.summary,"detail":$0.detail,"related":$0.related] as JSON
    }]
}
func attempt(_ f: () throws -> Any) -> Any {
    do { return try f() } catch { return ["error":error.localizedDescription] }
}
func nullable<T>(_ x: T?) -> Any { x.map { $0 as Any } ?? NSNull() }
var vectors: JSON = [:]
var math = [
    "三四㊀²", "x $y$三", #"a $x$ costs \$5"#, "$5 and $10", #"$x$$y$"#, #"a \\(b\\)"#, #"prefix \( unmatched \(x\) suffix"#,
    "a\nb $x$ \\(y\\)\n$$z$$\n\\[w\\]\nc", #"<script>alert("x" & 'y')</script>"#, "$unclosed",
    #"\frac{n-p}{p(n-1)}T^2 \sim F_{p,n-p}"#, #"\sqrt{x}+\sqrt[3]{\dfrac a{\tfrac bc}}"#,
    #"\int_0^{+\infty} e^{-tx} dt"#, #"\arg\max_x \limsup_n \lim_x \sum\nolimits_{i=1}^n x_i"#,
    #"\iint\limits^b_a+\bigcup_i+\prod_j^n"#, #"\binom nk + {n \choose k} + {a \over b} + \cfrac12"#,
    #"\mathcal{BFe}\mathbb{CRZ1}\mathfrak{CHa}\mathbf{Az0}\mathsf{A}\mathtt{x}\bm{\alpha}"#,
    #"\left. f\right|_0^1 + \Bigl\langle x\Bigr\rangle"#, #"\beta\theta\phi\nabla\partial"#,
    #"f'''(x)=3.14+\operatorname*{argmin}_x P\left(X\middle|Y\right)"#,
    #"\cancel{a}+\text{ a   b \& <c> } + \operatorname{Var}+\mathrm{d}"#,
    #"\arcsin\theta\to\mathbb R\quad x\notin\emptyset\iff\neg P\,\dots\%"#,
    #"\weird{x<&} + \sqrt[3"#, #"\begin{pmatrix}\begin{matrix}a&b\end{matrix}&c\\d&e\end{pmatrix}"#,
    #"\pmod{x}\bmod y \end{unknown}"#, #"x^\alpha''_1^2"#, "e\u{301}🇨🇦👩‍👩‍👧‍👧1️⃣", "\r\n$z$\r\n",
    String(repeating:"{", count:100) + "x" + String(repeating:"}",count:100)
]
for env in ["matrix","pmatrix","bmatrix","Bmatrix","vmatrix","Vmatrix","smallmatrix","cases","aligned","align","align*","array","gathered"] {
    math.append("\\begin{\(env)}" + (env == "array" ? "{cc}" : "") + "a&b\\\\c&d\\end{\(env)}")
}
for cmd in ["hat","widehat","overline","bar","tilde","widetilde","vec","dot","ddot","overbrace","underbrace","underline"] { math.append("\\\(cmd){xy}") }
vectors["math"] = math.map { input -> JSON in
    ["input":input,"html":LatexMathML.renderHTML(text:input),"inline":LatexMathML.mathML(from:input,display:false),
     "display":LatexMathML.mathML(from:input,display:true)]
}
let fence = String(repeating: "\u{60}", count: 3)
vectors["cleanup"] = ["","  "," $$x^2$$ ",#"\[ x \]"#,#"\( y \)"#,"$a$ + $b$","$z$",
    fence+"latex\n\\frac{a}{b}\n"+fence,fence+"markdown\n# T\n\ntext\n"+fence,
    "\u{200b}$x$\u{200b}",fence+"latex\r\nx\r\n"+fence,fence+"a\nx\n"+fence+"\n"+fence+"b\ny\n"+fence].map { s -> JSON in
        ["input":s,"latex":TranscriptCleanup.latex(s),"markdown":TranscriptCleanup.markdown(s)]
    }
vectors["comments"] = ["a<!-- B1 -->b","a\n <!--\tB2 -->  \nb","<!-- B1 -->\n\nx\n\n<!-- B2 -->\n\ny",
    "x\r\n\r\n<!-- B2 -->\r\n\r\ny\r\n","<!-- other -->\n<!-- b3 -->\n<!-- B3 -->","a<!-- broken <!-- B12-->z"].map {
    ["input":$0,"output":AutoCheckReply.stripBlockComments($0)]
}
let verdict = #"""
wrapped {aside}
{"blocks":[{"id":" b2 ","reading":"\frac{\beta}{\nabla} \theta \int \alpha \\frac \u0041 {\"x\"} \/",
"issues":[{"severity":" Warning ","summary":"a\n换行","related":[" b4 ","B+6","B0",4]},{"severity":"bad","summary":"x"}]},
{"id":"B2","reading":"duplicate"},{"id":"B100"}]}
"""#
let expected: Set<String> = ["B2"]
vectors["replies"] = [fence+"json\n"+verdict+"\n"+fence,verdict+"<!-- PAGE --># p",verdict+"\n<!-- PAGE -->\n"+fence+"md\np\n"+fence,
    #"{"blocks":[{"id":"B2","id":"B99","reading":"first","reading":"later",},],}"#,
    "no JSON {oops}","{\"blocks\":{}}","{} then {\"blocks\":[null,5]}","<!-- PAGE -->"+verdict].map { s -> JSON in
    ["reply":s,"checks":attempt {try AutoCheckReply.parseChecks(s, expected:expected).map(result)},
     "page":attempt {let p=try AutoCheckReply.parsePageCheck(s, expected:expected);return ["checks":p.checks.map(result),"markdown":p.markdown] as JSON}]
}
let samples = try FileManager.default.contentsOfDirectory(atPath:"test").filter{$0.hasSuffix(".inkboard")}.sorted()
vectors["samples"] = try samples.map { file -> JSON in
    let board = try BoardStore.decode(Data(contentsOf:URL(fileURLWithPath:"test/"+file)))
    let b = InkLayout.analyze(board).blocks
    return ["file":file,"checkUnits":AutoCheckTracker.units(in:b).map(checkUnit),"labelingUnits":BlockLabeling.units(in:b).map(label)]
}
func id(_ n:Int)->UUID {UUID(uuidString:String(format:"00000000-0000-4000-8000-%012X",n))!}
let a=id(1), b=id(2), c=id(3), d=id(4), image=id(5)
let box=CGRect(x:0,y:0,width:50,height:50)
func textBlock(_ strokes:[UUID], _ y:CGFloat=0)->InkBlock {
    let bounds=box.offsetBy(dx:0,dy:y)
    return InkBlock(kind:.text,bounds:bounds,strokeIDs:strokes,lines:[InkLine(bounds:bounds,strokeIDs:strokes)])
}
let graphic=InkBlock(kind:.drawing,bounds:box,strokeIDs:[b,c])
let figure=InkBlock(kind:.figure,bounds:box,strokeIDs:[a,b,c],imageIDs:[image],children:[textBlock([a]),graphic])
let blocks=[figure,textBlock([d])]
let lu=BlockLabeling.units(in:blocks)
vectors["synthetic"]=["blocks":blocks.map(block),"checkUnits":AutoCheckTracker.units(in:blocks).map(checkUnit),"labelingUnits":lu.map(label)] as JSON
vectors["labels"] = [#"wrapped {" l1 ": " FORMULA ", "G1":"text","L2":"diagram","G8":"drawing"} end"#,"{}",#"{"G1":"diagram"}"#,"{bad}"].map { s -> JSON in
    ["reply":s,"result":attempt {try BlockLabeling.parse(s,units:lu).map {group($0.key,$0.value)}.sorted {($0["strokes"] as! [String]).lexicographicallyPrecedes($1["strokes"] as! [String])}}]
}
vectors["groups"] = [#"wrapped {"blocks":[{"units":["L2"],"kind":"image"},{"units":[" l1 ","G1","BAD"],"kind":" diagram "},{"units":["L1","L2"],"kind":"formula"}]} end"#,"{}","{bad}"].map { s -> JSON in
    ["reply":s,"result":attempt {try BlockSegmentation.parse(s,units:lu).map {group($0.ids,$0.kind)}}]
}
func unit(_ strokes:[UUID])->CheckUnit { CheckUnit(ids:Set(strokes),strokeIDs:strokes,bounds:box,kind:.text,blockIndex:0) }
func saved(_ c:BlockCheck)->JSON { ["tag":c.tag,"strokes":ids(c.ids),"reading":c.reading,"issues":[],"dismissed":false] }
let checks=[BlockCheck(tag:"B10",ids:[a]), BlockCheck(tag:"B2",ids:[b])]
let extra=BlockCheck(tag:"B3",ids:[a,b,c])
func trackerCase(_ u:CheckUnit,_ checks:[BlockCheck])->JSON {
    let status:JSON
    switch AutoCheckTracker.status(of:u,in:checks){
    case .unchecked:status=["kind":"unchecked"]
    case .checked(let tag):status=["kind":"checked","tag":tag]
    case .modified(let tag):status=["kind":"modified","tag":tag]
    }
    return ["unit":checkUnit(u),"checks":checks.map(saved),"status":status,
            "continuations":checks.map {AutoCheckTracker.isContinuation(u,of:$0,in:checks)},
            "grown":nullable(AutoCheckTracker.grownFrom(u,in:checks)?.map(saved))]
}
vectors["tracker"]=[trackerCase(unit([a]),checks),trackerCase(unit([d]),checks),trackerCase(unit([a,b]),checks),
    trackerCase(unit([a,b]),checks+[extra]),trackerCase(unit([a,b,c]),checks+[extra]),
    trackerCase(unit([a,c]),checks),trackerCase(unit([a]),[BlockCheck(tag:"B1",ids:[a,b]),checks[0]])]
vectors["tags"]=["\u{200B}b3\u{200B}"," b001 ","B0","B+2","B３","B2\n","B999999999999999999999","B42"].map { ["tag":$0,"number":nullable(AutoCheckTracker.tagNumber($0))] as JSON }
var writing=WritingTracker()
let steps:[(UUID,[CheckUnit],[CheckUnit])] = [(a,[unit([a])],[]),(b,[unit([a,b])],[]),(c,[unit([b]),unit([c]),unit([a])],[]),
    (d,[unit([a,b,c,d])],[unit([a]),unit([a,b]),unit([c])])]
vectors["writing"]=steps.map { stroke, units, remaining -> JSON in
    let finished=writing.didWriteUnits(stroke,units:units)
    return ["stroke":stroke.uuidString,"units":units.map(checkUnit),"remaining":remaining.map(checkUnit),"finished":finished.map(checkUnit),
            "current":nullable(writing.currentUnit(in:remaining).map(checkUnit))]
}
let fixed=[FixedPage(ids:[a,image],rect:box,tags:[],markdown:""),FixedPage(ids:[b,c],rect:box.offsetBy(dx:0,dy:50),tags:[],markdown:"")]
func page(_ p:InkPage)->JSON {["rect":rect(p.rect),"ids":ids(p.ids),"blocks":p.blocks.map(block)]}
vectors["pages"]=[[textBlock([a,b,c]),textBlock([d],25),textBlock([d],32),textBlock([d],100)], [InkBlock(kind:.image,bounds:box,strokeIDs:[],imageIDs:[image]),textBlock([a]),textBlock([b,c],50)]].map { blocks -> JSON in
    ["blocks":blocks.map(block),"fixed":fixed.map {["ids":ids($0.ids),"rect":[$0.rect.minX,$0.rect.minY,$0.rect.width,$0.rect.height],"tags":$0.tags,"markdown":$0.markdown] as JSON},
     "indices":blocks.map {nullable(AutoCheckPages.fixedPageIndex(of:$0,fixed:fixed))},
     "modified":fixed.enumerated().map {AutoCheckPages.isModified($0.element,at:$0.offset,blocks:blocks,fixed:fixed)},
     "open":AutoCheckPages.openPages(blocks:blocks,fixed:fixed,options:.init()).map(page)]
}
typealias P=AutoCheckPrompts
vectors["prompts"]=[AppPromptDefaults.defaultFormulaPrompt,AppPromptDefaults.defaultDocumentPrompt,BlockLabeling.prompt,BlockSegmentation.prompt,
    AutoCheckReply.pageMarker,P.rules,P.checkAnswerFormat,P.conversationIntro,P.previousPagesHeading,P.checkedBlocksHeading,P.noVerdictNote,
    P.pageRequestIntro,P.transcriptionRequirements,P.recheckLaterIntro,P.readingsHeading]
let tags=["B4","B5"]
vectors["builders"]=[P.blockLabel("B4"),P.previousVerdict("{}"),P.checkBlock("B4"),P.recheckBlock("B4",later:tags),P.recheckBlock("B4",later:["B4"]),
    P.recheckFrom(tags,changed:["B4"]),P.recheckFrom([],changed:[]),P.checkPage(tags),P.checkPage([]),P.checkAndTranscribePage(tags,modified:["B4"]),
    P.checkAndTranscribePage([],modified:[]),P.recheckLater(tags,changed:["B4"]),P.recheckLater(tags,changed:[]),P.recheckLater([],changed:[])]
let output=URL(fileURLWithPath:"cross-platform/golden/fixtures/stage2-vectors-golden.json")
try JSONSerialization.data(withJSONObject:vectors,options:[.sortedKeys,.withoutEscapingSlashes]).write(to:output,options:.atomic)
