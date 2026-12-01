import AppKit
import InkboardCore

// Toolbar tool buttons (main part selects the tool, chevron opens its options) and the option
// popovers for the pen, the eraser and the lasso. Everything is drawn with semantic colours, so
// it follows Light / Dark Mode and the accent colour.

enum ToolGraphics {
    /// Draws a template symbol tinted with `color`, centred in `rect` at its natural size.
    static func drawSymbol(_ image: NSImage, centeredIn rect: NSRect, color: NSColor) {
        let size = image.size
        guard size.width > 0, size.height > 0 else { return }
        let target = NSRect(x: (rect.midX - size.width / 2).rounded(), y: (rect.midY - size.height / 2).rounded(),
                            width: size.width, height: size.height)
        let tinted = NSImage(size: size, flipped: false) { bounds in
            image.draw(in: bounds)
            color.set()
            bounds.fill(using: .sourceAtop)
            return true
        }
        tinted.draw(in: target, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
    }

    static func symbol(_ names: [String], pointSize: CGFloat, weight: NSFont.Weight = .regular,
                       description: String) -> NSImage {
        Tool.symbol(names, description: description).withSymbolConfiguration(
            NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)) ?? Tool.symbol(names, description: description)
    }

    /// A filled circle with a hairline border (light colours stay visible on light backgrounds).
    static func drawColorDot(_ color: StrokeColor, in rect: NSRect) {
        let dot = NSBezierPath(ovalIn: rect)
        color.nsColor.setFill()
        dot.fill()
        let border = NSBezierPath(ovalIn: rect.insetBy(dx: 0.5, dy: 0.5))
        border.lineWidth = 1
        NSColor.labelColor.withAlphaComponent(color.isLight ? 0.4 : 0.15).setStroke()
        border.stroke()
    }

    /// A small colour dot for menu items.
    static func colorDotImage(_ color: StrokeColor, diameter: CGFloat = 12) -> NSImage {
        let image = NSImage(size: NSSize(width: diameter, height: diameter), flipped: false) { rect in
            drawColorDot(color, in: rect.insetBy(dx: 0.5, dy: 0.5))
            return true
        }
        image.accessibilityDescription = color.hexString
        return image
    }

    /// Selected / hovered / pressed fill shared by the toolbar buttons and the popover tiles.
    static func fill(selected: Bool, hovered: Bool, pressed: Bool) -> NSColor? {
        if selected { return NSColor.controlAccentColor.withAlphaComponent(pressed ? 0.26 : 0.17) }
        if pressed { return NSColor.labelColor.withAlphaComponent(0.13) }
        if hovered { return NSColor.labelColor.withAlphaComponent(0.07) }
        return nil
    }
}

// MARK: - Toolbar buttons

/// A toolbar tool button. The main part selects the tool; with `hasDropdown`, a chevron on the
/// right opens the tool's options. Never takes first responder, so the canvas keeps the keys.
final class ToolSplitButton: NSView {
    static let height: CGFloat = 28
    private static let mainWidth: CGFloat = 34
    private static let chevronWidth: CGFloat = 15
    private static let cornerRadius: CGFloat = 6

    let hasDropdown: Bool
    var onMainClick: (() -> Void)?
    var onChevronClick: (() -> Void)?

    var isSelected = false { didSet { if isSelected != oldValue { needsDisplay = true } } }
    var isPopoverShown = false { didSet { if isPopoverShown != oldValue { needsDisplay = true } } }
    var iconImage: NSImage { didSet { needsDisplay = true } }
    /// The pen's colour, shown as a small bar under the icon.
    var penColorIndicator: StrokeColor? { didSet { if penColorIndicator != oldValue { needsDisplay = true } } }
    override var toolTip: String? {
        didSet { setAccessibilityHelp(toolTip) }
    }

    private enum Part { case main, chevron }
    private var hovered: Part?
    private var pressed: Part?
    private let chevronImage = ToolGraphics.symbol(["chevron.down"], pointSize: 9, weight: .semibold, description: "选项")

    init(icon: NSImage, title: String, hasDropdown: Bool) {
        self.iconImage = icon
        self.hasDropdown = hasDropdown
        super.init(frame: NSRect(origin: .zero, size: NSSize(
            width: Self.mainWidth + (hasDropdown ? Self.chevronWidth : 0), height: Self.height)))
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(title)
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var intrinsicContentSize: NSSize {
        NSSize(width: Self.mainWidth + (hasDropdown ? Self.chevronWidth : 0), height: Self.height)
    }
    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var acceptsFirstResponder: Bool { false }

    /// Where the chevron's popover is anchored (the whole button, so the arrow points at it).
    var popoverAnchor: NSRect { bounds }

    private var mainRect: NSRect { NSRect(x: 0, y: 0, width: Self.mainWidth, height: bounds.height) }
    private var chevronRect: NSRect {
        NSRect(x: Self.mainWidth, y: 0, width: max(0, bounds.width - Self.mainWidth), height: bounds.height)
    }

    private func part(at point: NSPoint) -> Part? {
        guard bounds.contains(point) else { return nil }
        return hasDropdown && point.x >= Self.mainWidth ? .chevron : .main
    }

    override func draw(_ dirtyRect: NSRect) {
        let pill = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5),
                                xRadius: Self.cornerRadius, yRadius: Self.cornerRadius)
        NSGraphicsContext.saveGraphicsState()
        pill.addClip()
        if isSelected {
            NSColor.controlAccentColor.withAlphaComponent(0.17).setFill()
            bounds.fill()
        }
        if let fill = ToolGraphics.fill(selected: false, hovered: hovered == .main, pressed: pressed == .main) {
            fill.setFill()
            mainRect.fill()
        }
        if hasDropdown, let fill = ToolGraphics.fill(selected: false, hovered: hovered == .chevron || isPopoverShown,
                                                     pressed: pressed == .chevron) {
            fill.setFill()
            chevronRect.fill()
        }
        NSGraphicsContext.restoreGraphicsState()

        if hasDropdown {
            // Hairline between the two parts.
            NSColor.labelColor.withAlphaComponent(isSelected ? 0.16 : 0.1).setFill()
            let scale = window?.backingScaleFactor ?? 2
            NSRect(x: Self.mainWidth, y: 7, width: 1 / scale, height: bounds.height - 14).fill()
            let chevronColor: NSColor = isPopoverShown ? .labelColor : .secondaryLabelColor
            ToolGraphics.drawSymbol(chevronImage, centeredIn: chevronRect.offsetBy(dx: -0.5, dy: 0.5), color: chevronColor)
        }

        let iconColor: NSColor = isSelected ? .controlAccentColor : NSColor.labelColor.withAlphaComponent(0.82)
        var iconRect = mainRect
        if let ink = penColorIndicator {
            iconRect.origin.y -= 2.5
            let bar = NSRect(x: (mainRect.midX - 7).rounded(), y: bounds.height - 7, width: 14, height: 3.5)
            let path = NSBezierPath(roundedRect: bar, xRadius: 1.75, yRadius: 1.75)
            ink.nsColor.setFill()
            path.fill()
            if ink.isLight {
                NSColor.labelColor.withAlphaComponent(0.45).setStroke()
                path.lineWidth = 0.75
                path.stroke()
            }
        }
        ToolGraphics.drawSymbol(iconImage, centeredIn: iconRect, color: iconColor)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    // MARK: Mouse

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .cursorUpdate,
                                                              .activeInActiveApp, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func cursorUpdate(with event: NSEvent) { NSCursor.arrow.set() }

    override func mouseEntered(with event: NSEvent) { setHovered(part(at: convert(event.locationInWindow, from: nil))) }
    override func mouseMoved(with event: NSEvent) { setHovered(part(at: convert(event.locationInWindow, from: nil))) }
    override func mouseExited(with event: NSEvent) { setHovered(nil) }

    private func setHovered(_ part: Part?) {
        guard part != hovered else { return }
        hovered = part
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        guard let part = part(at: convert(event.locationInWindow, from: nil)) else { return }
        if part == .chevron {
            // Like a menu: the options open on mouse down.
            onChevronClick?()
            return
        }
        pressed = part
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard pressed != nil else { return }
        let inside = part(at: convert(event.locationInWindow, from: nil)) == .main
        let newPressed: Part? = inside ? .main : nil
        if hovered != newPressed { hovered = newPressed; needsDisplay = true }
    }

    override func mouseUp(with event: NSEvent) {
        guard pressed == .main else { return }
        pressed = nil
        needsDisplay = true
        if part(at: convert(event.locationInWindow, from: nil)) == .main { onMainClick?() }
    }

    override func accessibilityPerformPress() -> Bool {
        onMainClick?()
        return true
    }

    override func accessibilityPerformShowMenu() -> Bool {
        guard hasDropdown else { return false }
        onChevronClick?()
        return true
    }
}

// MARK: - Popover building blocks

/// Root view of the option popovers: shows the arrow cursor (a tool cursor must never stick
/// over a popover lying on top of the canvas).
final class ToolPopoverView: NSView {
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.cursorUpdate, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }
    override func cursorUpdate(with event: NSEvent) { NSCursor.arrow.set() }
    override func mouseEntered(with event: NSEvent) { NSCursor.arrow.set() }
}

/// A clickable tile drawn by `content`, with hover / pressed / selected backgrounds.
final class ChoiceTile: NSView {
    var isSelected = false { didSet { if isSelected != oldValue { needsDisplay = true } } }
    var onClick: (() -> Void)?
    var content: ((ChoiceTile, NSRect) -> Void)? { didSet { needsDisplay = true } }
    var drawsBackground = true
    var cornerRadius: CGFloat = 6
    /// Background when neither selected nor hovered (e.g. a button-like row).
    var restingFill: NSColor?
    private(set) var isHovered = false
    private(set) var isPressed = false
    private let size: NSSize

    init(size: NSSize, label: String, role: NSAccessibility.Role = .radioButton) {
        self.size = size
        super.init(frame: NSRect(origin: .zero, size: size))
        translatesAutoresizingMaskIntoConstraints = false
        setAccessibilityElement(true)
        setAccessibilityRole(role)
        setAccessibilityLabel(label)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var intrinsicContentSize: NSSize { size }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        if drawsBackground {
            let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
            if let fill = ToolGraphics.fill(selected: isSelected, hovered: isHovered, pressed: isPressed) ?? restingFill {
                fill.setFill()
                path.fill()
            }
            if isSelected {
                let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5),
                                        xRadius: cornerRadius - 0.5, yRadius: cornerRadius - 0.5)
                ring.lineWidth = 1
                NSColor.controlAccentColor.withAlphaComponent(0.55).setStroke()
                ring.stroke()
            }
        }
        content?(self, bounds)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) { isHovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { isHovered = false; needsDisplay = true }

    override func mouseDown(with event: NSEvent) {
        isPressed = true
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        let inside = bounds.contains(convert(event.locationInWindow, from: nil))
        if inside != isPressed { isPressed = inside; needsDisplay = true }
    }

    override func mouseUp(with event: NSEvent) {
        let inside = bounds.contains(convert(event.locationInWindow, from: nil))
        isPressed = false
        needsDisplay = true
        if inside { onClick?() }
    }

    override func accessibilityPerformPress() -> Bool {
        onClick?()
        return true
    }
}

private enum PopoverLayout {
    static func header(_ text: String) -> NSTextField {
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 11, weight: .semibold)
        label.textColor = .secondaryLabelColor
        return label
    }

    static func divider() -> NSBox {
        let box = NSBox()
        box.boxType = .separator
        return box
    }

    static func row(_ views: [NSView], spacing: CGFloat, distribution: NSStackView.Distribution = .fill) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.orientation = .horizontal
        stack.spacing = spacing
        stack.distribution = distribution
        stack.alignment = .centerY
        return stack
    }

    /// Wraps a vertical stack of sections into a popover root view of fixed width.
    static func root(_ views: [NSView], width: CGFloat, padding: CGFloat, spacing: CGFloat = 10) -> NSView {
        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = spacing
        stack.translatesAutoresizingMaskIntoConstraints = false
        let root = ToolPopoverView()
        root.addSubview(stack)
        NSLayoutConstraint.activate([
            root.widthAnchor.constraint(equalToConstant: width),
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: padding),
            stack.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -padding),
            stack.topAnchor.constraint(equalTo: root.topAnchor, constant: padding),
            stack.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -padding),
        ])
        for view in views {
            view.translatesAutoresizingMaskIntoConstraints = false
            if !(view is NSTextField) {
                view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
            }
        }
        root.frame.size = root.fittingSize
        return root
    }

    static func attributed(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular,
                           color: NSColor = .labelColor) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: size, weight: weight),
                                                      .foregroundColor: color])
    }
}

// MARK: - 钢笔

/// 笔宽 (three dots) and 颜色 (seven presets + 自定义颜色…).
final class PenPopoverViewController: NSViewController {
    private static let width: CGFloat = 236
    private static let padding: CGFloat = 14

    private var penWidth: PenWidth
    private var penColor: StrokeColor
    private let onWidth: (PenWidth) -> Void
    private let onColor: (StrokeColor) -> Void
    private let onCustomColor: () -> Void

    private var widthTiles: [ChoiceTile] = []
    private var swatches: [ChoiceTile] = []
    private var customButton: ChoiceTile!

    init(width: PenWidth, color: StrokeColor, onWidth: @escaping (PenWidth) -> Void,
         onColor: @escaping (StrokeColor) -> Void, onCustomColor: @escaping () -> Void) {
        self.penWidth = width
        self.penColor = color
        self.onWidth = onWidth
        self.onColor = onColor
        self.onCustomColor = onCustomColor
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func loadView() {
        let inner = Self.width - 2 * Self.padding

        // 笔宽: three dots in a pill, tinted with the pen colour.
        let tileWidth = (inner - 4 - 2 * 2) / 3
        widthTiles = PenWidth.allCases.map { width in
            let tile = ChoiceTile(size: NSSize(width: tileWidth, height: 28), label: "笔宽：\(width.title)")
            tile.toolTip = width.title
            tile.cornerRadius = 5
            tile.content = { [weak self] _, rect in
                guard let self else { return }
                let d = width.dotSize
                let dot = NSRect(x: rect.midX - d / 2, y: rect.midY - d / 2, width: d, height: d)
                ToolGraphics.drawColorDot(self.penColor, in: dot)
            }
            tile.onClick = { [weak self] in self?.pick(width: width) }
            return tile
        }
        let widthRow = PopoverLayout.row(widthTiles, spacing: 2, distribution: .fillEqually)
        widthRow.edgeInsets = NSEdgeInsets(top: 2, left: 2, bottom: 2, right: 2)
        widthRow.wantsLayer = true
        widthRow.layer?.cornerRadius = 7
        let pill = PillBackgroundView(content: widthRow)

        // 颜色: seven swatches.
        swatches = PenColorPreset.allCases.map { preset in
            let tile = ChoiceTile(size: NSSize(width: 28, height: 28), label: preset.title)
            tile.toolTip = preset.title
            tile.drawsBackground = false
            tile.content = { [weak self] tile, rect in
                guard self != nil else { return }
                let circle = NSRect(x: rect.midX - 10, y: rect.midY - 10, width: 20, height: 20)
                if tile.isSelected {
                    let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1))
                    ring.lineWidth = 2
                    NSColor.controlAccentColor.setStroke()
                    ring.stroke()
                } else if tile.isHovered {
                    let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1))
                    ring.lineWidth = 1.5
                    NSColor.labelColor.withAlphaComponent(0.2).setStroke()
                    ring.stroke()
                }
                ToolGraphics.drawColorDot(preset.color, in: circle)
            }
            tile.onClick = { [weak self] in self?.pick(color: preset.color) }
            return tile
        }
        let swatchRow = PopoverLayout.row(swatches, spacing: 2, distribution: .equalSpacing)

        // 自定义颜色…
        customButton = ChoiceTile(size: NSSize(width: inner, height: 26), label: "自定义颜色…", role: .button)
        customButton.restingFill = NSColor.labelColor.withAlphaComponent(0.05)
        customButton.content = { [weak self] tile, rect in
            guard let self else { return }
            let icon = ToolGraphics.symbol(["paintpalette", "eyedropper", "paintbrush"], pointSize: 12, description: "自定义颜色")
            ToolGraphics.drawSymbol(icon, centeredIn: NSRect(x: 6, y: 0, width: 20, height: rect.height),
                                    color: tile.isSelected ? .controlAccentColor : .secondaryLabelColor)
            let title = PopoverLayout.attributed("自定义颜色…", size: 12)
            let size = title.size()
            title.draw(at: NSPoint(x: 30, y: (rect.height - size.height) / 2))
            if PenColorPreset.matching(self.penColor) == nil {
                let hex = PopoverLayout.attributed(self.penColor.hexString, size: 10.5, color: .secondaryLabelColor)
                let hexSize = hex.size()
                let dot = NSRect(x: rect.maxX - 22, y: rect.midY - 7, width: 14, height: 14)
                ToolGraphics.drawColorDot(self.penColor, in: dot)
                hex.draw(at: NSPoint(x: dot.minX - 6 - hexSize.width, y: (rect.height - hexSize.height) / 2))
            }
        }
        customButton.onClick = { [weak self] in self?.onCustomColor() }

        view = PopoverLayout.root([
            PopoverLayout.header("笔宽"), pill,
            PopoverLayout.divider(),
            PopoverLayout.header("颜色"), swatchRow, customButton,
        ], width: Self.width, padding: Self.padding)
        refresh()
    }

    /// Follows changes made elsewhere (menu, colour panel) while the popover is open.
    func update(width: PenWidth, color: StrokeColor) {
        penWidth = width
        penColor = color
        if isViewLoaded { refresh() }
    }

    private func pick(width: PenWidth) {
        penWidth = width
        refresh()
        onWidth(width)
    }

    private func pick(color: StrokeColor) {
        penColor = color
        refresh()
        onColor(color)
    }

    private func refresh() {
        for (tile, width) in zip(widthTiles, PenWidth.allCases) {
            tile.isSelected = width == penWidth
            tile.needsDisplay = true   // dot colour
        }
        let preset = PenColorPreset.matching(penColor)
        for (tile, candidate) in zip(swatches, PenColorPreset.allCases) { tile.isSelected = candidate == preset }
        customButton.isSelected = preset == nil
        customButton.toolTip = preset == nil ? "自定义颜色（\(penColor.hexString)）" : "自定义颜色…"
        customButton.needsDisplay = true
    }
}

/// A rounded, faintly filled background behind a row of segment-like tiles.
private final class PillBackgroundView: NSView {
    init(content: NSView) {
        super.init(frame: .zero)
        content.translatesAutoresizingMaskIntoConstraints = false
        addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(equalTo: trailingAnchor),
            content.topAnchor.constraint(equalTo: topAnchor),
            content.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.labelColor.withAlphaComponent(0.05).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7).fill()
    }
}

// MARK: - 橡皮擦

/// 橡皮擦大小: four presets, a 半径 slider and an actual-size preview.
final class EraserPopoverViewController: NSViewController {
    private static let width: CGFloat = 236
    private static let padding: CGFloat = 14

    private var radius: CGFloat
    private let onRadius: (CGFloat) -> Void
    private var presetTiles: [ChoiceTile] = []
    private let slider = NSSlider()
    private let valueLabel = NSTextField(labelWithString: "")
    private let preview = EraserPreviewView()

    init(radius: CGFloat, onRadius: @escaping (CGFloat) -> Void) {
        self.radius = EraserSizePreset.clamp(radius)
        self.onRadius = onRadius
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func loadView() {
        let inner = Self.width - 2 * Self.padding
        let tileWidth = (inner - 3 * 4) / 4
        presetTiles = EraserSizePreset.allCases.map { preset in
            let tile = ChoiceTile(size: NSSize(width: tileWidth, height: 54), label: "\(preset.title)（\(Int(preset.radius)) pt）")
            tile.toolTip = "\(preset.title)（\(Int(preset.radius)) pt）"
            tile.content = { tile, rect in
                // Proportional to the radius, scaled to fit the tile.
                let d = (4 + preset.radius / EraserSizePreset.extraLarge.radius * 24).rounded()
                let circle = NSRect(x: rect.midX - d / 2, y: 20 - d / 2 + 2, width: d, height: d)
                let path = NSBezierPath(ovalIn: circle.insetBy(dx: 0.75, dy: 0.75))
                path.lineWidth = 1.5
                (tile.isSelected ? NSColor.controlAccentColor : NSColor.secondaryLabelColor).setStroke()
                path.stroke()
                let label = PopoverLayout.attributed(preset.title, size: 11, weight: tile.isSelected ? .semibold : .regular,
                                                     color: tile.isSelected ? .labelColor : .secondaryLabelColor)
                let size = label.size()
                label.draw(at: NSPoint(x: rect.midX - size.width / 2, y: rect.maxY - size.height - 4))
            }
            tile.onClick = { [weak self] in self?.set(radius: preset.radius) }
            return tile
        }
        let presetRow = PopoverLayout.row(presetTiles, spacing: 4, distribution: .fillEqually)

        let radiusLabel = NSTextField(labelWithString: "半径")
        radiusLabel.font = .systemFont(ofSize: 12)
        slider.minValue = Double(EraserSizePreset.range.lowerBound)
        slider.maxValue = Double(EraserSizePreset.range.upperBound)
        slider.isContinuous = true
        slider.controlSize = .small
        slider.target = self
        slider.action = #selector(sliderChanged(_:))
        slider.setAccessibilityLabel("橡皮擦半径")
        valueLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        valueLabel.textColor = .secondaryLabelColor
        valueLabel.alignment = .right
        valueLabel.translatesAutoresizingMaskIntoConstraints = false
        valueLabel.widthAnchor.constraint(equalToConstant: 40).isActive = true
        radiusLabel.setContentHuggingPriority(.required, for: .horizontal)
        slider.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let sliderRow = PopoverLayout.row([radiusLabel, slider, valueLabel], spacing: 8)

        preview.translatesAutoresizingMaskIntoConstraints = false
        preview.heightAnchor.constraint(equalToConstant: EraserSizePreset.range.upperBound * 2 + 8).isActive = true

        view = PopoverLayout.root([
            PopoverLayout.header("橡皮擦大小"), presetRow,
            PopoverLayout.divider(),
            sliderRow, preview,
        ], width: Self.width, padding: Self.padding)
        refresh()
    }

    @objc private func sliderChanged(_ sender: NSSlider) {
        let value = CGFloat(sender.doubleValue.rounded())
        guard value != radius else { return }
        set(radius: value)
    }

    private func set(radius newRadius: CGFloat) {
        radius = EraserSizePreset.clamp(newRadius.rounded())
        refresh()
        onRadius(radius)
    }

    func update(radius newRadius: CGFloat) {
        radius = EraserSizePreset.clamp(newRadius)
        if isViewLoaded { refresh() }
    }

    private func refresh() {
        let preset = EraserSizePreset.matching(radius)
        for (tile, candidate) in zip(presetTiles, EraserSizePreset.allCases) {
            tile.isSelected = candidate == preset
            tile.needsDisplay = true
        }
        if slider.doubleValue.rounded() != Double(radius) { slider.doubleValue = Double(radius) }
        valueLabel.stringValue = "\(Int(radius.rounded())) pt"
        preview.radius = radius
    }
}

/// The eraser at its real on-screen size, drawn like its cursor.
private final class EraserPreviewView: NSView {
    var radius: CGFloat = 9 { didSet { if radius != oldValue { needsDisplay = true } } }
    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let panel = NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7)
        NSColor.white.setFill()
        panel.fill()
        NSColor.labelColor.withAlphaComponent(0.12).setStroke()
        let border = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 6.5, yRadius: 6.5)
        border.lineWidth = 1
        border.stroke()
        let d = radius * 2
        let circle = NSBezierPath(ovalIn: NSRect(x: bounds.midX - d / 2, y: bounds.midY - d / 2, width: d, height: d))
        NSColor(white: 1, alpha: 0.55).setFill()
        circle.fill()
        NSColor(white: 0.3, alpha: 0.95).setStroke()
        circle.lineWidth = 1
        circle.stroke()
    }
}

// MARK: - 套索

/// 选择方式: freeform lasso or rectangle marquee. Picking one closes the popover.
final class LassoPopoverViewController: NSViewController {
    private static let width: CGFloat = 224
    private static let padding: CGFloat = 12

    private var mode: SelectionMode
    private let onSelect: (SelectionMode) -> Void
    private var rows: [ChoiceTile] = []

    init(mode: SelectionMode, onSelect: @escaping (SelectionMode) -> Void) {
        self.mode = mode
        self.onSelect = onSelect
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func loadView() {
        let inner = Self.width - 2 * Self.padding
        let checkmark = ToolGraphics.symbol(["checkmark"], pointSize: 11, weight: .semibold, description: "已选")
        rows = SelectionMode.allCases.map { mode in
            let row = ChoiceTile(size: NSSize(width: inner, height: 44), label: mode.title)
            row.setAccessibilityHelp(mode.subtitle)
            row.content = { row, rect in
                let icon = mode.image.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)) ?? mode.image
                ToolGraphics.drawSymbol(icon, centeredIn: NSRect(x: 6, y: 0, width: 26, height: rect.height),
                                        color: row.isSelected ? .controlAccentColor : .secondaryLabelColor)
                let title = PopoverLayout.attributed(mode.title, size: 13, weight: .medium)
                let subtitle = PopoverLayout.attributed(mode.subtitle, size: 11, color: .secondaryLabelColor)
                title.draw(at: NSPoint(x: 38, y: 6))
                subtitle.draw(at: NSPoint(x: 38, y: 24))
                if row.isSelected {
                    ToolGraphics.drawSymbol(checkmark, centeredIn: NSRect(x: rect.maxX - 26, y: 0, width: 20, height: rect.height),
                                            color: .controlAccentColor)
                }
            }
            row.onClick = { [weak self] in
                self?.mode = mode
                self?.refresh()
                self?.onSelect(mode)
            }
            return row
        }
        let list = NSStackView(views: rows)
        list.orientation = .vertical
        list.spacing = 4
        view = PopoverLayout.root([PopoverLayout.header("选择方式"), list], width: Self.width, padding: Self.padding, spacing: 8)
        refresh()
    }

    private func refresh() {
        for (row, candidate) in zip(rows, SelectionMode.allCases) { row.isSelected = candidate == mode }
    }
}
