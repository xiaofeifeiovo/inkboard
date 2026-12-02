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
func layout(_ b: Board, _ options: InkLayout.Options = .init()) -> JSON {
    let r = InkLayout.analyze(b, options: options)
    return ["blocks":r.blocks.map(block),"textHeight":r.textHeight]
}
func write(_ name: String, _ data: Any) throws {
    try JSONSerialization.data(withJSONObject: data, options: [.sortedKeys,.withoutEscapingSlashes])
        .write(to: URL(fileURLWithPath:"cross-platform/golden/fixtures/\(name)-golden.json"), options:.atomic)
}
func object(_ data: Data) throws -> JSON { try JSONSerialization.jsonObject(with:data) as! JSON }
let names = ["未命名","test","多元统计分析","FNO","指数函数线性组合表示幂函数"]
try write("real-samples", names.map { name -> JSON in
    let file = name + ".inkboard"
    let data = try Data(contentsOf: URL(fileURLWithPath:"test/" + file))
    let b = try BoardStore.decode(data), state = BoardStore.decodeAutoCheck(data,board:b)
    let result = InkLayout.analyze(b)
    return ["file":file,"layout":["textHeight":result.textHeight,"blocks":result.blocks.map(block)],
        "pages":PageAssembler.pages(for:result.blocks).map { ["rect":rect($0.rect),"ids":ids($0.ids),"blocks":$0.blocks.map(block)] as JSON },
        "pdf":PDFExport.layout(b).map { ["rect":rect($0.rect),"scale":$0.scale,"ids":ids($0.ids)] as JSON },
        "counts":[b.strokes.count,b.images.count,b.labels.count,b.groups.count],
        "autoCheck":["enabled":state.enabled,"nextTag":state.nextTag,"checks":state.checks.count,"pages":state.pages.count,
                     "issues":state.checks.flatMap(\.issues).count] as JSON]
})
func point(_ p: InkPoint) -> JSON { ["x":p.x,"y":p.y,"pressure":p.pressure] }
func ip(_ x: CGFloat,_ y: CGFloat,_ p: CGFloat) -> InkPoint { .init(x:x,y:y,pressure:p) }
let raw = [[ip(0,0,0.6),ip(100,0,0.6)], [ip(1,2,0),ip(1.2,2,1),ip(4,6,1),ip(11,-2,0.2),ip(17,3,0.6)], [ip(5,2,0.6)]]
var vectors: JSON = [:]
vectors["smoother"] = raw.map { samples -> JSON in
    var s = StrokeSmoother()
    let steps = samples.map { p -> JSON in
        let range = s.add(p)
        return ["added":s.output[range].map(point),"output":s.output.map(point),"tail":s.tail.map(point)]
    }
    return ["input":samples.map(point),"steps":steps,"finish":s.finish().map(point)]
}
vectors["radii"] = [1.6,2.6,4.5].flatMap { w in [0.0,0.2,0.6,1.0].map { p in [w,p,StrokeGeometry.radius(pressure:p,width:w)] } }
func commands(_ path: CGPath) -> [CGFloat] {
    var result: [CGFloat] = []
    path.applyWithBlock { ptr in
        let e = ptr.pointee
        let op: (CGFloat,Int)
        switch e.type {
        case .moveToPoint: op = (0,1)
        case .addLineToPoint: op = (1,1)
        case .addCurveToPoint: op = (2,3)
        case .closeSubpath: op = (3,0)
        default: fatalError("Unexpected path element")
        }
        result.append(op.0)
        for i in 0..<op.1 { result += [e.points[i].x,e.points[i].y] }
    }
    return result
}
vectors["geometry"] = (raw + [[ip(0,0,0),ip(0,0,1),ip(0.1,0,0),ip(4,0,0.6),ip(8,0.01,0.5),ip(8,5,0.6)]]).map { ps -> JSON in
    ["input":ps.map(point),"width":4.5,"bounds":rect(StrokeGeometry.bounds(of:ps,width:4.5)),
     "commands":commands(StrokeGeometry.path(for:ps,width:4.5))]
}
var serial = 0
func nextID() -> UUID {
    serial += 1
    return UUID(uuidString:String(format:"ABCD0000-0000-4000-8000-%012X",serial))!
}
func stroke(_ ps:[InkPoint],width:CGFloat = 3,color:StrokeColor = .black) -> Stroke {
    Stroke(id:nextID(),points:ps,width:width,color:color)
}
func penStroke(_ samples: [(CGFloat, CGFloat, CGFloat)], width: CGFloat = 3) -> Stroke {
    var smoother = StrokeSmoother()
    for (x, y, p) in samples { smoother.add(InkPoint(x: x, y: y, pressure: p)) }
    return stroke(smoother.finish(),width:width)
}

func line(from a: CGPoint, to b: CGPoint, samples: Int, pressure: (CGFloat) -> CGFloat = { _ in 0.6 }) -> [(CGFloat, CGFloat, CGFloat)] {
    (0...samples).map { i in
        let t = CGFloat(i) / CGFloat(samples)
        return (a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, pressure(t))
    }
}

func glyph(_ x: CGFloat, _ baseline: CGFloat, width: CGFloat = 10, height: CGFloat = 14) -> Stroke {
    penStroke([(x, baseline, 0.6), (x + width * 0.2, baseline - height, 0.6),
               (x + width * 0.8, baseline - height * 0.9, 0.6), (x + width, baseline, 0.6)])
}

/// Words of `n` glyphs (3 apart), 13 apart from each other, written left to right.
func textLine(x: CGFloat, baseline: CGFloat, words: [Int]) -> [Stroke] {
    var strokes: [Stroke] = []
    var cx = x
    for letters in words {
        for _ in 0..<letters {
            strokes.append(glyph(cx, baseline))
            cx += 13
        }
        cx += 10
    }
    return strokes
}

/// Lines 34 apart; `top` is the top of the first line.
func paragraph(x: CGFloat, top: CGFloat, lines: Int, words: [Int] = [4, 3, 5, 2, 4]) -> [Stroke] {
    (0..<lines).flatMap { textLine(x: x, baseline: top + 14 + CGFloat($0) * 34, words: words) }
}

func rectangle(_ r: CGRect) -> Stroke {
    let corners = [CGPoint(x: r.minX, y: r.minY), CGPoint(x: r.maxX, y: r.minY), CGPoint(x: r.maxX, y: r.maxY),
                   CGPoint(x: r.minX, y: r.maxY), CGPoint(x: r.minX, y: r.minY)]
    var samples: [(CGFloat, CGFloat, CGFloat)] = []
    for (a, b) in zip(corners, corners.dropFirst()) {
        samples += line(from: a, to: b, samples: 6).dropLast()
    }
    samples.append((r.minX, r.minY, 0.6))
    return penStroke(samples)
}

func equalsSign(x: CGFloat, axis: CGFloat) -> [Stroke] {
    [penStroke(line(from: CGPoint(x: x, y: axis - 3), to: CGPoint(x: x + 12, y: axis - 3), samples: 4)),
     penStroke(line(from: CGPoint(x: x, y: axis + 3), to: CGPoint(x: x + 12, y: axis + 3), samples: 4))]
}
let word = textLine(x:20,baseline:46,words:[3])
let integral = penStroke([(18,66,0.6),(22,67,0.6),(25,51,0.6),(29,25,0.6),(33,12,0.6),(38,13,0.6)])
let hooked = penStroke(line(from:.init(x:60,y:60),to:.init(x:110,y:60.5),samples:6) + [(107,63,0.6)])
let examples: [(String,[Stroke])] = [
    ("distant equals",word + equalsSign(x:95,axis:39)),
    ("open integral",[integral] + textLine(x:45,baseline:46,words:[3])),
    ("column gutter",paragraph(x:10,top:10,lines:3,words:[3])+paragraph(x:84,top:10,lines:3,words:[3])),
    ("drawing divider",word + [rectangle(.init(x:73,y:10,width:8,height:60))] + textLine(x:98,baseline:46,words:[3])),
    ("enclosure",word + [rectangle(.init(x:10,y:12,width:60,height:50))]),
    ("large gap",word + textLine(x:20,baseline:89,words:[3])),
    ("hooked fraction",textLine(x:66,baseline:55,words:[3])+[hooked]+textLine(x:66,baseline:79,words:[3])),
    ("4h row",word + textLine(x:120,baseline:46,words:[3])),
    ("outdent",textLine(x:60,baseline:40,words:[3,2])+textLine(x:20,baseline:76,words:[4,3])),
    ("aligned",textLine(x:20,baseline:40,words:[3,2])+textLine(x:20,baseline:76,words:[4,3]))]
func example(_ name:String,_ b:Board,_ groups:Bool) throws -> JSON {
    let data = try BoardStore.encode(b)
    return ["name":name,"board":try object(data),"useGroups":groups,"layout":layout(try BoardStore.decode(data),.init(textHeight:16,useGroups:groups))]
}
var layouts = try examples.map { try example($0.0,Board(strokes:$0.1),false) }
let row2 = textLine(x:20,baseline:136,words:[3])
var b = Board(strokes:word + row2 + [glyph(61,46)],groups:[
    BlockGroup(ids:[word[0].id,word[1].id,row2[0].id],kind:.formula),BlockGroup(ids:[word[2].id],kind:.text)])
layouts.append(try example("group votes",b,true))
let png = Data(base64Encoded:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCKkAAAAASUVORK5CYII=")!
let image = BoardImage(id:nextID(),data:png,frame:.init(x:0,y:0,width:100,height:70))!
b.images = [image]
layouts.append(try example("figure boundary",b,true))
b.images = []
b.strokes.removeAll { [word[1].id,word[2].id].contains($0.id) }
layouts.append(try example("erased group members",b,true))
vectors["layouts"] = layouts
let ink = stroke((0...20).map { ip(CGFloat($0),0,0.6) },color:StrokeColor(hex:"#C81E1EAA")!)
let board = Board(strokes:[ink],images:[image])
let polygon = [CGPoint(x:-1,y:-1),CGPoint(x:75,y:-1),CGPoint(x:75,y:71),CGPoint(x:-1,y:71)]
func xy(_ p:CGPoint) -> JSON { ["x":p.x,"y":p.y] }
var ops: JSON = ["board":try object(BoardStore.encode(board)), "polygon":polygon.map(xy),
    "lasso":ids(InkOps.selection(inLasso:polygon,in:board)),"lassoStrokes":ids(InkOps.strokes(inLasso:polygon,from:board.strokes))]
ops["rects"] = [CGRect(x:0,y:0,width:50,height:70),CGRect(x:49,y:70,width:-49,height:-70)].map { r -> JSON in
    ["rect":["x":r.origin.x,"y":r.origin.y,"width":r.size.width,"height":r.size.height],"selected":ids(InkOps.selection(inRect:r,in:board)),
     "strokes":ids(InkOps.strokes(inRect:r,from:board.strokes))]
}
ops["erase"] = [(CGPoint(x:10,y:-4),CGPoint(x:10,y:4)),(.init(x:0,y:0),.init(x:20,y:0)),(.init(x:80,y:0),.init(x:90,y:0))].map { a,b -> JSON in
    let result = InkOps.erase(board.strokes,from:a,to:b,radius:1)
    return ["a":xy(a),"b":xy(b),"dirty":result.map { rect($0.dirty) } as Any,
            "runs":result?.strokes.map { ["color":$0.color.hexString,"points":$0.points.map(point),"width":$0.width] as JSON } as Any]
}
ops["hit"] = [CGPoint(x:5,y:0),CGPoint(x:80,y:30),CGPoint(x:200,y:200)].map { p -> JSON in
    ["point":xy(p),"board":InkOps.hitTest(p,in:board,tolerance:1)?.uuidString as Any,"stroke":InkOps.hitTest(p,in:board.strokes,tolerance:1)?.uuidString as Any]
}
ops["resize"] = InkOps.Corner.allCases.flatMap { c in [CGPoint(x:-20,y:-40),CGPoint(x:140,y:100),CGPoint(x:50,y:35)].map { p -> JSON in
    ["corner":String(describing:c),"to":xy(p),"out":rect(InkOps.resize(image.frame,dragging:c,to:p,minSide:50))]
} }
ops["translate"] = try object(BoardStore.encode(InkOps.translate(board,ids:board.ids,dx:4,dy:7)))
let below = InkOps.itemsBelow(1,in:board)
ops["below"] = ids(below)
ops["delta"] = InkOps.minimumSpaceDelta(lineY: -8,moving:below,in:board)
vectors["ops"] = ops
let dead = nextID(), live = ink.id
let extra = stroke([ip(-1.125,2.125,0.666)],color:.black)
var storedBoard = Board(strokes:[extra,ink],images:[image],labels:[[live,extra.id]:.formula,[dead]:.text],
                        groups:[.init(ids:[live,extra.id,dead],kind:.formula),.init(ids:[dead],kind:.text)])
let issue = CheckIssue(severity:.error,summary:"错误",detail:"细节",related:["B2"])
let state = AutoCheckState(enabled:true, checks:[.init(tag:"B1",ids:[live,dead],reading:"x",issues:[issue],dismissed:true),.init(tag:"B2",ids:[dead])],
    pages:[.init(ids:[image.id,dead],rect:image.frame,tags:["B1"],markdown:"正文"),.init(ids:[dead],rect:image.frame,tags:[],markdown:"")],nextTag:3)
let expected = try object(BoardStore.encode(storedBoard,autoCheck:state))
var input = expected
var groups = input["groups"] as! [JSON]
groups[0]["strokes"] = [live,dead,extra.id].map { $0.uuidString.lowercased() }
input["groups"] = groups + [["strokes":[dead.uuidString],"kind":"text"]]
input["labels"] = (input["labels"] as! [JSON]) + [["strokes":[dead.uuidString],"kind":"text"]]
var auto = input["autoCheck"] as! JSON
var checks = auto["checks"] as! [JSON], pages = auto["pages"] as! [JSON]
var staleCheck = checks[0], stalePage = pages[0]
staleCheck["strokes"] = [dead.uuidString]; stalePage["ids"] = [dead.uuidString]
auto["checks"] = checks + [staleCheck]; auto["pages"] = pages + [stalePage]; input["autoCheck"] = auto
var records = input["strokes"] as! [JSON]
records[0]["points"] = [-1.125,2.125,0.666]; records[0]["color"] = "invalid"; input["strokes"] = records
let v1: JSON = ["version":1,"strokes":records]
vectors["store"] = [["input":input,"expected":expected],["input":v1,"expected":try object(BoardStore.encode(BoardStore.decode(JSONSerialization.data(withJSONObject:v1))))]]
// Capture zero-area and backwards-drag rectangles with their raw origin and size.
func rawRect(_ r: CGRect) -> Any {
    if r.isNull { return NSNull() }
    return ["x":r.origin.x,"y":r.origin.y,"width":r.size.width,"height":r.size.height]
}
let rects: [CGRect] = [.null, .zero, CGRect(x:0,y:0,width:10,height:10),
    CGRect(x:0,y:3,width:0,height:2), CGRect(x:10,y:0,width:0,height:10),
    CGRect(x:10,y:10,width:5,height:7), CGRect(x:8,y:9,width:-5.3,height:-3.4),
    CGRect(x:-4.8,y:0.5,width:0,height:3.1)]
vectors["rectangles"] = rects.flatMap { a in rects.map { b -> JSON in
    ["a":rawRect(a),"b":rawRect(b),"union":rawRect(a.union(b)),"intersection":rawRect(a.intersection(b)),
     "intersects":a.intersects(b),"integral":rawRect(a.integral),"standardized":rawRect(a.standardized),
     "inset":rawRect(a.insetBy(dx:1,dy:2)), "contains":a.contains(CGPoint(x:0,y:3))]
} }
let tallDocument = Board(strokes: paragraph(x:0,top:0,lines:45,words:[4,4]))
let tallData = try BoardStore.encode(tallDocument)
let tallDecoded = try BoardStore.decode(tallData)
let tallLayout = InkLayout.analyze(tallDecoded,options:.init(textHeight:16))
var small = PageAssembler.Options()
small.aspect = 1; small.minWidth = 80; small.maxSide = 150; small.padding = 4
let splitPages = PageAssembler.pages(for:tallLayout.blocks,options:small)
vectors["pagination"] = ["board":try object(tallData),"blocks":tallLayout.blocks.map(block),
    "options":["aspect":small.aspect,"minWidth":small.minWidth,"maxSide":small.maxSide,"padding":small.padding],
    "pages":splitPages.map { ["rect":rect($0.rect),"ids":ids($0.ids),"blocks":$0.blocks.map(block)] as JSON },
    "pdf":PDFExport.layout(tallDecoded).map { ["rect":rect($0.rect),"scale":$0.scale,"ids":ids($0.ids)] as JSON }] as JSON
try write("core-vectors",vectors)
