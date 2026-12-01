import AppKit
import InkboardCore

enum Tool: Int, CaseIterable {
    case pen, eraser, lasso, insertSpace

    var title: String {
        switch self {
        case .pen: return "钢笔"
        case .eraser: return "橡皮擦"
        case .lasso: return "套索选择"
        case .insertSpace: return "插入空间"
        }
    }

    /// Single-key shortcut, handled by the canvas.
    var shortcut: String {
        switch self {
        case .pen: return "p"
        case .eraser: return "e"
        case .lasso: return "l"
        case .insertSpace: return "s"
        }
    }

    var image: NSImage {
        let candidates: [String]
        switch self {
        case .pen: candidates = ["pencil.tip", "pencil"]
        case .eraser: candidates = ["eraser", "xmark.circle"]
        case .lasso: candidates = ["lasso", "selection.pin.in.out"]
        case .insertSpace: candidates = ["arrow.up.and.line.horizontal.and.arrow.down", "arrow.up.and.down"]
        }
        return Self.symbol(candidates, description: title)
    }

    static func symbol(_ candidates: [String], description: String) -> NSImage {
        for name in candidates {
            if let image = NSImage(systemSymbolName: name, accessibilityDescription: description) { return image }
        }
        return NSImage(size: NSSize(width: 16, height: 16))
    }
}

/// Pen width presets (nominal diameter in canvas units).
enum PenWidth: Int, CaseIterable {
    case fine, medium, bold

    var value: CGFloat {
        switch self {
        case .fine: return 1.6
        case .medium: return 2.6
        case .bold: return 4.5
        }
    }

    var title: String {
        switch self {
        case .fine: return "细"
        case .medium: return "中"
        case .bold: return "粗"
        }
    }

    var dotSize: CGFloat {
        switch self {
        case .fine: return 5
        case .medium: return 8
        case .bold: return 11
        }
    }

    /// The preset with this width (widths only ever come from the presets).
    static func matching(_ value: CGFloat) -> PenWidth? {
        allCases.first { abs($0.value - value) < 0.001 }
    }
}

/// Ink colours offered for the pen; all reach WCAG AA contrast on the white canvas.
enum PenColorPreset: Int, CaseIterable {
    case black, blue, red, green, orange, purple, gray

    var title: String {
        switch self {
        case .black: return "黑色"
        case .blue: return "蓝色"
        case .red: return "红色"
        case .green: return "绿色"
        case .orange: return "橙色"
        case .purple: return "紫色"
        case .gray: return "灰色"
        }
    }

    var color: StrokeColor {
        switch self {
        case .black: return .black
        case .blue: return StrokeColor(red: 0x1D, green: 0x4E, blue: 0xD8)
        case .red: return StrokeColor(red: 0xC8, green: 0x1E, blue: 0x1E)
        case .green: return StrokeColor(red: 0x15, green: 0x7F, blue: 0x3D)
        case .orange: return StrokeColor(red: 0xBF, green: 0x53, blue: 0x00)
        case .purple: return StrokeColor(red: 0x7E, green: 0x22, blue: 0xCE)
        case .gray: return StrokeColor(red: 0x6E, green: 0x6E, blue: 0x73)
        }
    }

    /// The preset with exactly this colour; nil for a custom colour.
    static func matching(_ color: StrokeColor) -> PenColorPreset? {
        allCases.first { $0.color == color }
    }
}

extension StrokeColor {
    var nsColor: NSColor {
        NSColor(srgbRed: CGFloat(red) / 255, green: CGFloat(green) / 255,
                blue: CGFloat(blue) / 255, alpha: CGFloat(alpha) / 255)
    }

    /// Pen ink is always opaque: the colour is converted to sRGB and its alpha dropped.
    init(nsColor: NSColor) {
        let srgb = nsColor.usingColorSpace(.sRGB)
            ?? nsColor.usingColorSpace(.genericRGB)?.usingColorSpace(.sRGB)
            ?? .black
        func byte(_ value: CGFloat) -> UInt8 {
            UInt8((min(1, max(0, value)) * 255).rounded())
        }
        self.init(red: byte(srgb.redComponent), green: byte(srgb.greenComponent), blue: byte(srgb.blueComponent))
    }

    /// Relative luminance (0 black … 1 white); light inks get an outline wherever they are shown.
    var luminance: CGFloat {
        func channel(_ v: UInt8) -> CGFloat {
            let c = CGFloat(v) / 255
            return c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue)
    }

    var isLight: Bool { luminance > 0.7 }
}

/// Eraser sizes (radius in screen points; the eraser keeps its size on screen at any zoom).
enum EraserSizePreset: Int, CaseIterable {
    case small, medium, large, extraLarge

    static let range: ClosedRange<CGFloat> = 3...40

    var title: String {
        switch self {
        case .small: return "小"
        case .medium: return "中"
        case .large: return "大"
        case .extraLarge: return "特大"
        }
    }

    var radius: CGFloat {
        switch self {
        case .small: return 5
        case .medium: return 9
        case .large: return 16
        case .extraLarge: return 28
        }
    }

    /// The preset with this radius; nil when the slider is on another value.
    static func matching(_ radius: CGFloat) -> EraserSizePreset? {
        allCases.first { abs($0.radius - radius) < 0.5 }
    }

    static func clamp(_ radius: CGFloat) -> CGFloat {
        guard radius.isFinite else { return EraserSizePreset.medium.radius }
        return min(range.upperBound, max(range.lowerBound, radius))
    }
}

/// How the lasso tool picks content.
enum SelectionMode: Int, CaseIterable {
    case freeform, rectangle

    var title: String {
        switch self {
        case .freeform: return "自由圈选"
        case .rectangle: return "矩形框选"
        }
    }

    var subtitle: String {
        switch self {
        case .freeform: return "手绘任意轨迹圈选内容"
        case .rectangle: return "拖出矩形方框框选内容"
        }
    }

    var image: NSImage {
        switch self {
        case .freeform: return Tool.symbol(["lasso", "selection.pin.in.out"], description: title)
        case .rectangle: return Tool.symbol(["rectangle.dashed", "square.dashed"], description: title)
        }
    }
}

/// The last used pen width and colour, eraser size and selection mode; app-wide, remembered.
enum ToolPreferences {
    private static let penWidthKey = "tools.penWidth"
    private static let penColorKey = "tools.penColor"
    private static let eraserRadiusKey = "tools.eraserRadius"
    private static let selectionModeKey = "tools.selectionMode"

    static var penWidth: PenWidth {
        get {
            let defaults = UserDefaults.standard
            guard defaults.object(forKey: penWidthKey) != nil else { return .medium }
            return PenWidth(rawValue: defaults.integer(forKey: penWidthKey)) ?? .medium
        }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: penWidthKey) }
    }

    static var penColor: StrokeColor {
        get {
            guard let hex = UserDefaults.standard.string(forKey: penColorKey),
                  var color = StrokeColor(hex: hex) else { return .black }
            color.alpha = 255
            return color
        }
        set { UserDefaults.standard.set(newValue.hexString, forKey: penColorKey) }
    }

    static var eraserRadius: CGFloat {
        get {
            guard let value = UserDefaults.standard.object(forKey: eraserRadiusKey) as? Double else {
                return EraserSizePreset.medium.radius
            }
            return EraserSizePreset.clamp(CGFloat(value))
        }
        set { UserDefaults.standard.set(Double(EraserSizePreset.clamp(newValue)), forKey: eraserRadiusKey) }
    }

    static var selectionMode: SelectionMode {
        get { SelectionMode(rawValue: UserDefaults.standard.integer(forKey: selectionModeKey)) ?? .freeform }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: selectionModeKey) }
    }
}
