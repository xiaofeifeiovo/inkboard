import AppKit
import InkboardCore

/// 设置 (⌘,): a preference-style window with two toolbar panes.
///   • 「功能与模型」: one card per AI module — 局部转换 (LaTeX), 全局转换 (Markdown), 分块识别
///     (类型 / AI 分块), 自动检查 — each with its own backend, model and thinking level. 局部转换 and
///     全局转换 keep their prompts in a collapsible section; 分块识别 also holds 分块方式.
///   • 「服务连接」: master–detail list of ACP agents (Antigravity, Claude Code, Codex, custom) and
///     OpenAI-compatible API servers, with per-provider model catalog refresh.
/// Every edit is saved immediately. API keys stay in the login keychain and are only read while the
/// 「服务连接」 pane shows an API provider (or when a request is sent).
final class SettingsWindowController: NSWindowController, NSToolbarDelegate, NSTextFieldDelegate,
                                      NSTextViewDelegate, NSTableViewDataSource, NSTableViewDelegate {
    static let shared = SettingsWindowController()

    private static let otherModel = "\u{1}other"
    private static let labelWidth: CGFloat = 88
    private static let cardInset: CGFloat = 14

    private enum Pane: String, CaseIterable {
        case modules, connections

        var identifier: NSToolbarItem.Identifier { NSToolbarItem.Identifier("inkboard.settings.\(rawValue)") }
        var title: String { self == .modules ? "功能与模型" : "服务连接" }
        var symbols: [String] {
            self == .modules ? ["sparkles.rectangle.stack", "slider.horizontal.3"] : ["network", "server.rack"]
        }

        init?(identifier: NSToolbarItem.Identifier) {
            guard let pane = Pane.allCases.first(where: { $0.identifier == identifier }) else { return nil }
            self = pane
        }
    }

    /// The controls of one module card in 「功能与模型」.
    private final class ModuleCard {
        let module: AIModule
        let view = SettingsCardView()
        let providerPopup = NSPopUpButton()
        let modelPopup = NSPopUpButton()
        let levelPopup = NSPopUpButton()
        let refreshButton = NSButton()
        let spinner = NSProgressIndicator()
        var prompt: PromptSection?

        init(module: AIModule) { self.module = module }
    }

    /// The collapsible 「自定义提示词」 section inside the 局部转换 / 全局转换 cards.
    private final class PromptSection {
        let module: AIModule
        let defaultPrompt: String
        let header = ClickableRow()
        let chevron = NSImageView()
        let badge = PillView()
        let restoreButton = NSButton()
        let body = FieldContainer()
        var textView: NSTextView!
        var isExpanded = false

        init(module: AIModule, defaultPrompt: String) {
            self.module = module
            self.defaultPrompt = defaultPrompt
        }
    }

    private var currentPane: Pane = .modules
    private var modulesPane: NSView!
    private var connectionsPane: NSView!
    private let footerIcon = NSImageView()
    private let footerLabel = NSTextField(labelWithString: "")
    private var footerGeneration = 0

    // MARK: Pane 1 — 功能与模型
    private let modulesStack = VStack(spacing: 12, insets: NSEdgeInsets(top: 16, left: 20, bottom: 18, right: 20))
    private var moduleCards: [AIModule: ModuleCard] = [:]
    private let maxPixelsField = NSTextField()
    private let maxPixelsStepper = NSStepper()
    let segmentationPopup = NSPopUpButton()
    private let segmentationHint = WrappingLabel()
    private var formulaPrompt: NSTextView!
    private var documentPrompt: NSTextView!
    private let modulesBanner = CalloutView(closable: true)
    private var modulesNotice: (text: String, style: CalloutView.Style)?
    private var noticeGeneration = 0

    // MARK: Pane 2 — 服务连接
    private let providerTable = NSTableView()
    private let addProviderPopup = NSPopUpButton(frame: .zero, pullsDown: true)
    private let removeProviderButton = NSButton()
    private let providerCountLabel = NSTextField(labelWithString: "")
    private let detailStack = VStack(spacing: 12, insets: NSEdgeInsets(top: 16, left: 12, bottom: 16, right: 16))
    private let detailBadge = SymbolBadge(size: 36, cornerRadius: 9, pointSize: 17)
    private let detailNameLabel = NSTextField(labelWithString: "")
    private let detailKindLabel = NSTextField(labelWithString: "")
    private let usageLabel = NSTextField(labelWithString: "")
    private let usagePills = NSStackView()
    private let configCard = SettingsCardView()
    private var commandRow: NSView!
    private var argumentsRow: NSView!
    private var baseURLRow: NSView!
    private var apiKeyRow: NSView!
    private let nameField = NSTextField()
    private let commandField = NSTextField()
    private let argumentsField = NSTextField()
    private let baseURLField = NSTextField()
    private let apiKeyField = NSSecureTextField()
    private let apiKeyPlainField = NSTextField()
    private let revealKeyButton = NSButton()
    private var isKeyRevealed = false
    private var detailProviderID: String?
    private let refreshButton = NSButton(title: "读取模型列表", target: nil, action: nil)
    private let refreshSpinner = NSProgressIndicator()
    private let statusCallout = CalloutView(closable: false)
    private let hintCallout = CalloutView(closable: false)

    private var selectedProviderID: String?
    private var fetchTasks: [String: Task<Void, Never>] = [:]
    private var fetchMessages: [String: (text: String, style: CalloutView.Style)] = [:]
    /// Set while controls are populated programmatically so editing callbacks don't write back.
    private var isLoading = false

    private init() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 740, height: 580),
                              styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = Pane.modules.title
        window.isReleasedWhenClosed = false
        window.toolbarStyle = .preference
        window.contentMinSize = NSSize(width: 660, height: 460)
        super.init(window: window)
        buildUI()
        loadAll()
        window.center()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func showWindow(_ sender: Any?) {
        loadAll()
        super.showWindow(sender)
        prefetchMissingLocalACPCatalogs()
    }

    // MARK: - Build UI

    private func buildUI() {
        guard let window else { return }
        let toolbar = NSToolbar(identifier: "InkboardSettingsToolbar")
        toolbar.delegate = self
        toolbar.allowsUserCustomization = false
        toolbar.displayMode = .iconAndLabel
        window.toolbar = toolbar
        toolbar.selectedItemIdentifier = Pane.modules.identifier

        modulesPane = buildModulesPane()
        connectionsPane = buildConnectionsPane()
        connectionsPane.isHidden = true
        let divider = Hairline()
        let footer = buildFooter()

        let content = NSView()
        for view in [modulesPane!, connectionsPane!, divider, footer] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        var constraints: [NSLayoutConstraint] = []
        for pane in [modulesPane!, connectionsPane!] {
            constraints += [
                pane.leadingAnchor.constraint(equalTo: content.leadingAnchor),
                pane.trailingAnchor.constraint(equalTo: content.trailingAnchor),
                pane.topAnchor.constraint(equalTo: content.topAnchor),
                pane.bottomAnchor.constraint(equalTo: divider.topAnchor),
            ]
        }
        constraints += [
            divider.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            divider.bottomAnchor.constraint(equalTo: footer.topAnchor),
            footer.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            footer.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            footer.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            footer.heightAnchor.constraint(equalToConstant: 48),
        ]
        NSLayoutConstraint.activate(constraints)
        window.contentView = content
    }

    private func buildFooter() -> NSView {
        let footer = NSView()
        footerIcon.imageScaling = .scaleProportionallyDown
        footerIcon.translatesAutoresizingMaskIntoConstraints = false
        footerIcon.widthAnchor.constraint(equalToConstant: 14).isActive = true
        footerIcon.heightAnchor.constraint(equalToConstant: 14).isActive = true
        footerLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        footerLabel.textColor = .secondaryLabelColor
        footerLabel.lineBreakMode = .byTruncatingTail
        footerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let reset = NSButton(title: "恢复默认设置", target: self, action: #selector(resetToDefaults(_:)))
        reset.bezelStyle = .rounded
        reset.toolTip = "移除添加的服务连接，并恢复各功能的模型、提示词与分块方式"

        let stack = hstack([footerIcon, footerLabel, spacer(), reset], spacing: 6)
        footer.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 18),
            stack.trailingAnchor.constraint(equalTo: footer.trailingAnchor, constant: -16),
            stack.centerYAnchor.constraint(equalTo: footer.centerYAnchor),
        ])
        showFooterIdle()
        return footer
    }

    // MARK: Pane 1

    private func buildModulesPane() -> NSView {
        modulesBanner.onClose = { [weak self] in
            self?.modulesNotice = nil
            self?.updateModulesBanner()
        }
        modulesStack.add(modulesBanner)
        modulesStack.set(modulesBanner, hidden: true)

        for module in AIModule.allCases {
            let card = makeModuleCard(module)
            moduleCards[module] = card
            modulesStack.add(card.view)
        }
        formulaPrompt = moduleCards[.formula]?.prompt?.textView
        documentPrompt = moduleCards[.document]?.prompt?.textView

        let footnote = WrappingLabel()
        footnote.stringValue = "模型列表来自各服务的缓存。未读取时可点卡片右上角的刷新按钮，或在模型菜单中选「其他模型…」手动填写。"
        footnote.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        footnote.textColor = .tertiaryLabelColor
        modulesStack.add(footnote, inset: 6, spacingBefore: 2)

        return makeScrollView(document: modulesStack)
    }

    private static func moduleInfo(_ module: AIModule) -> (title: String, subtitle: String, symbols: [String], tint: NSColor) {
        switch module {
        case .formula:
            return ("局部转换", "框选公式转为 LaTeX 并复制", ["x.squareroot", "function"], .systemIndigo)
        case .document:
            return ("全局转换", "整页画板整理为 Markdown 文档", ["doc.text"], .systemTeal)
        case .segmentation:
            return ("分块识别", "识别每行类型或由 AI 重新分组（提示词固定）", ["square.grid.2x2"], .systemPurple)
        case .check:
            return ("自动检查", "书写时实时检查推导与公式错误（提示词固定）", ["checkmark.seal"], .systemGreen)
        }
    }

    private func makeModuleCard(_ module: AIModule) -> ModuleCard {
        let card = ModuleCard(module: module)
        let info = Self.moduleInfo(module)
        let content = card.view.content

        // Header: badge, title + subtitle, spinner, refresh.
        let badge = SymbolBadge(size: 28, cornerRadius: 7, pointSize: 13)
        badge.configure(symbols: info.symbols, tint: info.tint)
        let title = NSTextField(labelWithString: info.title)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        let subtitle = NSTextField(labelWithString: info.subtitle)
        subtitle.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        subtitle.textColor = .secondaryLabelColor
        subtitle.lineBreakMode = .byTruncatingTail
        subtitle.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(740), for: .horizontal)
        let titles = NSStackView(views: [title, subtitle])
        titles.orientation = .vertical
        titles.alignment = .leading
        titles.spacing = 1
        titles.setHuggingPriority(.defaultLow, for: .horizontal)

        configureSpinner(card.spinner)
        card.spinner.isHidden = true
        card.refreshButton.image = sfSymbol(["arrow.clockwise"], pointSize: 12, weight: .medium,
                                            description: "读取模型列表")
        card.refreshButton.imagePosition = .imageOnly
        card.refreshButton.bezelStyle = .recessed
        card.refreshButton.showsBorderOnlyWhileMouseInside = true
        card.refreshButton.toolTip = "读取当前服务的模型列表"
        card.refreshButton.target = self
        card.refreshButton.action = #selector(refreshModuleCatalog(_:))

        content.add(hstack([badge, titles, spacer(), card.spinner, card.refreshButton], spacing: 10),
                    inset: Self.cardInset)
        content.add(Hairline(), inset: 0, spacingBefore: 12)

        // Form rows.
        card.providerPopup.target = self
        card.providerPopup.action = #selector(moduleProviderChanged(_:))
        card.modelPopup.target = self
        card.modelPopup.action = #selector(moduleModelChanged(_:))
        card.levelPopup.target = self
        card.levelPopup.action = #selector(moduleLevelChanged(_:))
        card.levelPopup.widthAnchor.constraint(equalToConstant: 136).isActive = true

        var firstRowSpacing: CGFloat? = 14
        if module == .segmentation {
            segmentationPopup.autoenablesItems = false
            for mode in SegmentationMode.allCases {
                let item = NSMenuItem(title: LayoutSettings.title(mode), action: nil, keyEquivalent: "")
                item.representedObject = mode.rawValue
                item.isEnabled = LayoutSettings.isAvailable(mode)
                segmentationPopup.menu?.addItem(item)
            }
            segmentationPopup.target = self
            segmentationPopup.action = #selector(segmentationChanged(_:))
            segmentationHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
            segmentationHint.textColor = .secondaryLabelColor
            content.add(formRow("分块方式", [segmentationPopup, spacer()]), inset: Self.cardInset,
                        spacingBefore: firstRowSpacing)
            content.add(segmentationHint, leading: Self.cardInset + Self.labelWidth + 8,
                        trailing: Self.cardInset, spacingBefore: 4)
            firstRowSpacing = 12
        }

        content.add(formRow("后端服务", [flexible(card.providerPopup)]), inset: Self.cardInset,
                    spacingBefore: firstRowSpacing)
        content.add(formRow("模型", [flexible(card.modelPopup), fixedLabel("思考强度"), card.levelPopup]),
                    inset: Self.cardInset)

        if module == .document {
            maxPixelsField.alignment = .right
            maxPixelsField.bezelStyle = .roundedBezel
            maxPixelsField.delegate = self
            maxPixelsField.widthAnchor.constraint(equalToConstant: 64).isActive = true
            maxPixelsStepper.minValue = Double(AISettings.maxImagePixelsRange.lowerBound)
            maxPixelsStepper.maxValue = Double(AISettings.maxImagePixelsRange.upperBound)
            maxPixelsStepper.increment = 100
            maxPixelsStepper.valueWraps = false
            maxPixelsStepper.target = self
            maxPixelsStepper.action = #selector(maxPixelsStepped(_:))
            let range = fixedLabel("（\(AISettings.maxImagePixelsRange.lowerBound)–\(AISettings.maxImagePixelsRange.upperBound)）")
            range.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
            range.textColor = .secondaryLabelColor
            let row = formRow("单图最长边", [maxPixelsField, maxPixelsStepper, fixedLabel("像素"), range, spacer()])
            row.setCustomSpacing(2, after: maxPixelsField)
            content.add(row, inset: Self.cardInset)
        }

        switch module {
        case .formula:
            card.prompt = makePromptSection(module, defaultPrompt: AISettings.defaultFormulaPrompt, height: 88)
        case .document:
            card.prompt = makePromptSection(module, defaultPrompt: AISettings.defaultDocumentPrompt, height: 136)
        case .segmentation, .check:
            break
        }
        if let prompt = card.prompt {
            content.add(Hairline(), inset: 0, spacingBefore: 14)
            content.add(prompt.header, inset: 6, spacingBefore: 4)
            content.add(prompt.body, inset: Self.cardInset, spacingBefore: 2)
            content.set(prompt.body, hidden: true)
            content.insets.bottom = 4
        }
        return card
    }

    private func makePromptSection(_ module: AIModule, defaultPrompt: String, height: CGFloat) -> PromptSection {
        let section = PromptSection(module: module, defaultPrompt: defaultPrompt)

        section.chevron.image = sfSymbol(["chevron.right"], pointSize: 10, weight: .semibold, description: "展开")
        section.chevron.contentTintColor = .secondaryLabelColor
        section.chevron.translatesAutoresizingMaskIntoConstraints = false
        section.chevron.widthAnchor.constraint(equalToConstant: 14).isActive = true
        let title = fixedLabel("自定义提示词")

        section.restoreButton.isBordered = false
        section.restoreButton.attributedTitle = NSAttributedString(string: "恢复默认", attributes: [
            .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize),
            .foregroundColor: NSColor.controlAccentColor,
        ])
        section.restoreButton.toolTip = "把提示词恢复为内置的默认内容（可撤销）"
        section.restoreButton.target = self
        section.restoreButton.action = #selector(restorePrompt(_:))
        section.restoreButton.isHidden = true

        let row = hstack([section.chevron, title, section.badge, spacer(), section.restoreButton], spacing: 6)
        section.header.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: section.header.leadingAnchor, constant: 8),
            row.trailingAnchor.constraint(equalTo: section.header.trailingAnchor, constant: -8),
            row.centerYAnchor.constraint(equalTo: section.header.centerYAnchor),
            section.header.heightAnchor.constraint(equalToConstant: 32),
        ])
        section.header.setAccessibilityLabel("自定义提示词")
        section.header.onClick = { [weak self, weak section] in
            guard let self, let section else { return }
            self.togglePrompt(section)
        }

        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.autohidesScrollers = true
        if let textView = scroll.documentView as? NSTextView {
            textView.isRichText = false
            textView.drawsBackground = false
            textView.font = .systemFont(ofSize: 12)
            textView.textColor = .textColor
            textView.textContainerInset = NSSize(width: 6, height: 6)
            textView.isAutomaticQuoteSubstitutionEnabled = false
            textView.isAutomaticDashSubstitutionEnabled = false
            textView.isAutomaticTextReplacementEnabled = false
            textView.isAutomaticSpellingCorrectionEnabled = false
            textView.allowsUndo = true
            textView.delegate = self
            section.textView = textView
        }
        section.body.embed(scroll, height: height)
        return section
    }

    // MARK: Pane 2

    private func buildConnectionsPane() -> NSView {
        let pane = NSView()
        let listCard = buildProviderListCard()
        let detail = buildDetailArea()
        for view in [listCard, detail] {
            view.translatesAutoresizingMaskIntoConstraints = false
            pane.addSubview(view)
        }
        NSLayoutConstraint.activate([
            listCard.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 16),
            listCard.topAnchor.constraint(equalTo: pane.topAnchor, constant: 16),
            listCard.bottomAnchor.constraint(equalTo: pane.bottomAnchor, constant: -16),
            listCard.widthAnchor.constraint(equalToConstant: 230),
            detail.leadingAnchor.constraint(equalTo: listCard.trailingAnchor, constant: 4),
            detail.trailingAnchor.constraint(equalTo: pane.trailingAnchor),
            detail.topAnchor.constraint(equalTo: pane.topAnchor),
            detail.bottomAnchor.constraint(equalTo: pane.bottomAnchor),
        ])
        return pane
    }

    private func buildProviderListCard() -> NSView {
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("provider"))
        column.resizingMask = .autoresizingMask
        providerTable.addTableColumn(column)
        providerTable.headerView = nil
        providerTable.style = .inset
        providerTable.rowHeight = 48
        providerTable.selectionHighlightStyle = .regular
        providerTable.backgroundColor = .clear
        providerTable.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        providerTable.allowsEmptySelection = false
        providerTable.allowsMultipleSelection = false
        providerTable.dataSource = self
        providerTable.delegate = self

        let tableScroll = NSScrollView()
        tableScroll.documentView = providerTable
        tableScroll.drawsBackground = false
        tableScroll.contentView.drawsBackground = false
        tableScroll.borderType = .noBorder
        tableScroll.hasVerticalScroller = true
        tableScroll.autohidesScrollers = true

        // + pull-down menu.
        addProviderPopup.addItem(withTitle: "")
        addProviderPopup.item(at: 0)?.image = sfSymbol(["plus"], pointSize: 12, weight: .medium, description: "添加")
        let addItems: [(String, Selector)] = [
            ("添加 OpenAI 兼容 API", #selector(addOpenAIProvider(_:))),
            ("添加自定义 ACP Agent", #selector(addCustomACPProvider(_:))),
        ]
        for (title, action) in addItems {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            addProviderPopup.menu?.addItem(item)
        }
        addProviderPopup.menu?.addItem(.separator())
        let presets: [(String, String)] = [
            ("添加 Antigravity (ACP) 预设", AIProvider.antigravityID),
            ("添加 Claude Code (ACP) 预设", AIProvider.claudeCodeID),
            ("添加 Codex (ACP) 预设", AIProvider.codexID),
        ]
        for (title, presetID) in presets {
            let item = NSMenuItem(title: title, action: #selector(addPresetProvider(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = presetID
            addProviderPopup.menu?.addItem(item)
        }
        addProviderPopup.isBordered = false
        (addProviderPopup.cell as? NSPopUpButtonCell)?.arrowPosition = .noArrow
        addProviderPopup.toolTip = "添加服务连接"
        addProviderPopup.widthAnchor.constraint(equalToConstant: 28).isActive = true

        removeProviderButton.image = sfSymbol(["minus"], pointSize: 12, weight: .medium, description: "删除")
        removeProviderButton.imagePosition = .imageOnly
        removeProviderButton.isBordered = false
        removeProviderButton.toolTip = "删除选中的服务连接"
        removeProviderButton.target = self
        removeProviderButton.action = #selector(removeSelectedProvider(_:))
        removeProviderButton.widthAnchor.constraint(equalToConstant: 24).isActive = true

        providerCountLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        providerCountLabel.textColor = .tertiaryLabelColor
        let bar = hstack([addProviderPopup, removeProviderButton, spacer(), providerCountLabel], spacing: 2)
        bar.heightAnchor.constraint(equalToConstant: 30).isActive = true

        let card = SettingsCardView()
        card.clipsContent = true
        card.content.spacing = 0
        card.content.insets = NSEdgeInsets(top: 4, left: 0, bottom: 0, right: 0)
        card.content.add(tableScroll)
        card.content.add(Hairline(), spacingBefore: 4)
        card.content.add(bar, leading: 6, trailing: 10)
        return card
    }

    private func buildDetailArea() -> NSView {
        // Header card: identity, refresh, usage.
        detailNameLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        detailNameLabel.lineBreakMode = .byTruncatingTail
        detailNameLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(740), for: .horizontal)
        detailKindLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        detailKindLabel.textColor = .secondaryLabelColor
        let titles = NSStackView(views: [detailNameLabel, detailKindLabel])
        titles.orientation = .vertical
        titles.alignment = .leading
        titles.spacing = 2
        titles.setHuggingPriority(.defaultLow, for: .horizontal)

        refreshButton.bezelStyle = .rounded
        refreshButton.image = sfSymbol(["arrow.clockwise"], pointSize: 11, weight: .medium, description: nil)
        refreshButton.imagePosition = .imageLeading
        refreshButton.target = self
        refreshButton.action = #selector(refreshSelectedProvider(_:))
        configureSpinner(refreshSpinner)

        usageLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        usageLabel.textColor = .secondaryLabelColor
        usagePills.orientation = .horizontal
        usagePills.spacing = 6
        usagePills.setHuggingPriority(.defaultLow, for: .horizontal)

        let headerCard = SettingsCardView()
        headerCard.content.insets = NSEdgeInsets(top: 14, left: 0, bottom: 12, right: 0)
        headerCard.content.add(hstack([detailBadge, titles, spacer(), refreshSpinner, refreshButton], spacing: 12),
                               inset: Self.cardInset)
        headerCard.content.add(Hairline(), spacingBefore: 12)
        headerCard.content.add(hstack([usageLabel, usagePills, spacer()], spacing: 8), inset: Self.cardInset,
                               spacingBefore: 10)

        // Connection card: form rows that stretch with the window.
        nameField.placeholderString = "例如 OpenAI、DeepSeek、Claude Code"
        commandField.placeholderString = "agy / claude-agent-acp / codex-acp / npx"
        argumentsField.placeholderString = "例如 acp 或 -y @agentclientprotocol/claude-agent-acp"
        baseURLField.placeholderString = "https://api.openai.com/v1"
        apiKeyField.placeholderString = "存在钥匙串中；本地服务可留空"
        apiKeyPlainField.placeholderString = apiKeyField.placeholderString
        for field in [nameField, commandField, argumentsField, baseURLField, apiKeyField, apiKeyPlainField] {
            field.bezelStyle = .roundedBezel
            field.delegate = self
            field.lineBreakMode = .byTruncatingTail
            field.usesSingleLineMode = true
        }
        apiKeyPlainField.isHidden = true

        let choose = NSButton(title: "选择…", target: self, action: #selector(chooseCommand(_:)))
        choose.bezelStyle = .rounded
        choose.toolTip = "选择支持 ACP 的 agent 程序"

        let keyContainer = NSView()
        for field in [apiKeyField, apiKeyPlainField] as [NSTextField] {
            field.translatesAutoresizingMaskIntoConstraints = false
            keyContainer.addSubview(field)
            NSLayoutConstraint.activate([
                field.leadingAnchor.constraint(equalTo: keyContainer.leadingAnchor),
                field.trailingAnchor.constraint(equalTo: keyContainer.trailingAnchor),
                field.topAnchor.constraint(equalTo: keyContainer.topAnchor),
                field.bottomAnchor.constraint(equalTo: keyContainer.bottomAnchor),
            ])
        }
        revealKeyButton.isBordered = false
        revealKeyButton.imagePosition = .imageOnly
        revealKeyButton.contentTintColor = .secondaryLabelColor
        revealKeyButton.target = self
        revealKeyButton.action = #selector(toggleKeyReveal(_:))
        revealKeyButton.widthAnchor.constraint(equalToConstant: 24).isActive = true
        applyKeyReveal()

        let sectionTitle = NSTextField(labelWithString: "连接配置")
        sectionTitle.font = .systemFont(ofSize: 13, weight: .semibold)
        commandRow = formRow("命令", [flexible(commandField), choose])
        argumentsRow = formRow("参数", [flexible(argumentsField)])
        baseURLRow = formRow("Base URL", [flexible(baseURLField)])
        apiKeyRow = formRow("API Key", [flexible(keyContainer), revealKeyButton])

        let config = configCard.content
        config.add(sectionTitle, inset: Self.cardInset)
        config.add(Hairline(), spacingBefore: 10)
        config.add(formRow("名称", [flexible(nameField)]), inset: Self.cardInset, spacingBefore: 14)
        for row in [commandRow!, argumentsRow!, baseURLRow!, apiKeyRow!] {
            config.add(row, inset: Self.cardInset)
        }

        detailStack.add(headerCard)
        detailStack.add(configCard)
        detailStack.add(statusCallout)
        detailStack.add(hintCallout)
        detailStack.set(hintCallout, hidden: true)
        return makeScrollView(document: detailStack)
    }

    // MARK: Layout helpers

    private func makeScrollView(document: NSView) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.contentView.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.automaticallyAdjustsContentInsets = false
        document.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = document
        let clip = scroll.contentView
        NSLayoutConstraint.activate([
            document.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            document.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
            document.topAnchor.constraint(equalTo: clip.topAnchor),
        ])
        return scroll
    }

    private func hstack(_ views: [NSView], spacing: CGFloat = 8) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.distribution = .fill
        stack.spacing = spacing
        // Rows are pinned edge to edge; they must not hug their content harder than the window
        // holds its size, or they shrink the window to the row's intrinsic width.
        stack.setHuggingPriority(.defaultLow, for: .horizontal)
        stack.translatesAutoresizingMaskIntoConstraints = false
        return stack
    }

    /// A form row: a fixed-width label column followed by the controls.
    private func formRow(_ title: String, _ views: [NSView]) -> NSStackView {
        let label = NSTextField(labelWithString: title)
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        label.widthAnchor.constraint(equalToConstant: Self.labelWidth).isActive = true
        return hstack([label] + views, spacing: 8)
    }

    private func fixedLabel(_ title: String) -> NSTextField {
        let label = NSTextField(labelWithString: title)
        label.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        label.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        return label
    }

    /// Marks the one view of a row that takes the spare width.
    private func flexible<View: NSView>(_ view: View) -> View {
        view.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        view.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(300), for: .horizontal)
        return view
    }

    private func spacer() -> NSView {
        let view = NSView()
        view.translatesAutoresizingMaskIntoConstraints = false
        view.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        view.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return view
    }

    private func configureSpinner(_ spinner: NSProgressIndicator) {
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
    }

    // MARK: - Panes & toolbar

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        guard let pane = Pane(identifier: itemIdentifier) else { return nil }
        let item = NSToolbarItem(itemIdentifier: itemIdentifier)
        item.label = pane.title
        item.paletteLabel = pane.title
        item.toolTip = pane.title
        item.image = sfSymbol(pane.symbols, description: pane.title)
        item.target = self
        item.action = #selector(selectPane(_:))
        return item
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        Pane.allCases.map(\.identifier)
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        Pane.allCases.map(\.identifier)
    }

    func toolbarSelectableItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        Pane.allCases.map(\.identifier)
    }

    @objc private func selectPane(_ sender: NSToolbarItem) {
        guard let pane = Pane(identifier: sender.itemIdentifier) else { return }
        show(pane)
    }

    private func show(_ pane: Pane) {
        window?.toolbar?.selectedItemIdentifier = pane.identifier
        guard pane != currentPane else { return }
        currentPane = pane
        window?.title = pane.title
        modulesPane.isHidden = pane != .modules
        connectionsPane.isHidden = pane != .connections
        isKeyRevealed = false
        loadAll()
        if pane == .connections, providerTable.selectedRow >= 0 {
            providerTable.scrollRowToVisible(providerTable.selectedRow)
        }
    }

    // MARK: - Footer & notices

    private func showFooterIdle() {
        footerIcon.image = sfSymbol(["checkmark.circle"], pointSize: 12, description: nil)
        footerIcon.contentTintColor = .tertiaryLabelColor
        footerLabel.stringValue = "更改会立即自动保存 · 各功能可混用不同的 ACP Agent 与 OpenAI API"
    }

    private func flashFooter(_ text: String) {
        footerGeneration += 1
        let generation = footerGeneration
        footerIcon.image = sfSymbol(["checkmark.circle.fill"], pointSize: 12, description: nil)
        footerIcon.contentTintColor = .systemGreen
        footerLabel.stringValue = text
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) { [weak self] in
            guard let self, self.footerGeneration == generation else { return }
            self.showFooterIdle()
        }
    }

    /// Saves an edit made by the user and acknowledges it in the footer.
    private func store(_ settings: AISettings) {
        AISettings.current = settings
        flashFooter("已自动保存")
    }

    private func postModulesNotice(_ text: String, style: CalloutView.Style) {
        noticeGeneration += 1
        modulesNotice = (text, style)
        updateModulesBanner()
        guard style == .success else { return }
        let generation = noticeGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self, self.noticeGeneration == generation else { return }
            self.modulesNotice = nil
            self.updateModulesBanner()
        }
    }

    private func updateModulesBanner() {
        if !fetchTasks.isEmpty {
            let names = AISettings.current.providers
                .filter { fetchTasks[$0.id] != nil }
                .map { "「\($0.displayName)」" }
                .joined(separator: "、")
            modulesBanner.set(style: .progress, title: nil, body: "正在读取\(names)的模型列表…")
            modulesStack.set(modulesBanner, hidden: false)
        } else if let notice = modulesNotice {
            modulesBanner.set(style: notice.style, title: nil, body: notice.text)
            modulesStack.set(modulesBanner, hidden: false)
        } else {
            modulesStack.set(modulesBanner, hidden: true)
        }
    }

    // MARK: - Load & sync controls

    private func loadAll() {
        isLoading = true
        defer { isLoading = false }
        let settings = AISettings.current
        if selectedProviderID == nil || !settings.providers.contains(where: { $0.id == selectedProviderID }) {
            selectedProviderID = settings.providers.first?.id
        }
        loadModulesPane(settings)
        loadConnectionsPane(settings)
    }

    private func loadModulesPane(_ settings: AISettings) {
        maxPixelsField.stringValue = String(settings.maxImagePixels)
        maxPixelsStepper.integerValue = settings.maxImagePixels
        if formulaPrompt.string != settings.formulaPrompt { formulaPrompt.string = settings.formulaPrompt }
        if documentPrompt.string != settings.documentPrompt { documentPrompt.string = settings.documentPrompt }
        updatePromptBadges(settings)
        loadSegmentationMode()

        for module in AIModule.allCases {
            guard let card = moduleCards[module] else { continue }
            let route = settings.route(for: module)
            fillProviders(card.providerPopup, providers: settings.providers, selectedID: route.providerID)
            let provider = settings.provider(id: route.providerID) ?? settings.providers.first
            fillModels(card.modelPopup, provider: provider, selected: route.model)
            fillLevels(card.levelPopup, provider: provider, model: route.model, selected: route.thoughtLevel)
            let fetching = provider.map { fetchTasks[$0.id] != nil } ?? false
            card.refreshButton.isEnabled = provider != nil && !fetching
            card.spinner.isHidden = !fetching
            if fetching { card.spinner.startAnimation(nil) } else { card.spinner.stopAnimation(nil) }
        }
        updateModulesBanner()
    }

    private func loadConnectionsPane(_ settings: AISettings) {
        providerTable.reloadData()
        if let id = selectedProviderID, let index = settings.providers.firstIndex(where: { $0.id == id }) {
            providerTable.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
        }
        removeProviderButton.isEnabled = settings.providers.count > 1
        providerCountLabel.stringValue = "\(settings.providers.count) 个服务"
        loadProviderDetail(settings)
    }

    private func loadProviderDetail(_ settings: AISettings) {
        guard let provider = selectedProvider(in: settings) else { return }
        if provider.id != detailProviderID {
            detailProviderID = provider.id
            isKeyRevealed = false
        }
        nameField.stringValue = provider.name
        commandField.stringValue = provider.command
        argumentsField.stringValue = provider.arguments
        baseURLField.stringValue = provider.baseURL
        loadAPIKey(for: provider)
        applyKeyReveal()
        updateDetailHeader(provider, settings: settings)

        let isACP = provider.kind == .acp
        configCard.content.set(commandRow, hidden: !isACP)
        configCard.content.set(argumentsRow, hidden: !isACP)
        configCard.content.set(baseURLRow, hidden: isACP)
        configCard.content.set(apiKeyRow, hidden: isACP)

        if let hint = provider.presetHint {
            hintCallout.set(style: .muted, title: "首次使用", body: hint)
            detailStack.set(hintCallout, hidden: false)
        } else {
            detailStack.set(hintCallout, hidden: true)
        }

        let fetching = fetchTasks[provider.id] != nil
        refreshButton.isEnabled = !fetching
        if fetching { refreshSpinner.startAnimation(nil) } else { refreshSpinner.stopAnimation(nil) }
        showProviderStatus(for: provider)
    }

    private func updateDetailHeader(_ provider: AIProvider, settings: AISettings) {
        detailNameLabel.stringValue = provider.displayName
        detailKindLabel.stringValue = provider.kind == .acp ? "ACP Agent · 本地子进程" : "OpenAI 兼容 HTTP API"
        detailBadge.configure(symbols: provider.kind == .acp ? ["terminal"] : ["network", "cloud"],
                              tint: Self.kindTint(provider.kind))

        for view in usagePills.arrangedSubviews {
            usagePills.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        let modules = AIModule.allCases.filter { settings.route(for: $0).providerID == provider.id }
        if modules.isEmpty {
            usageLabel.stringValue = "暂未被任何功能模块使用"
            usagePills.isHidden = true
        } else {
            usageLabel.stringValue = "当前用于"
            for module in modules {
                let info = Self.moduleInfo(module)
                usagePills.addArrangedSubview(PillView(text: info.title, tint: info.tint, fontSize: 11))
            }
            usagePills.isHidden = false
        }
    }

    private static func kindTint(_ kind: AIProvider.Kind) -> NSColor {
        kind == .acp ? .systemIndigo : .systemTeal
    }

    /// Reads Keychain only while the user is actually looking at an OpenAI API provider in 「服务连接」.
    private func loadAPIKey(for provider: AIProvider) {
        guard currentPane == .connections, provider.kind == .openAI else {
            apiKeyField.stringValue = ""
            apiKeyPlainField.stringValue = ""
            return
        }
        let legacyURL = OpenAIConfiguration.normalizedBaseURL(provider.baseURL)
        let key = APIKeychain.key(for: provider.id, legacyBaseURL: legacyURL) ?? ""
        apiKeyField.stringValue = key
        apiKeyPlainField.stringValue = key
    }

    private func applyKeyReveal() {
        apiKeyField.isHidden = isKeyRevealed
        apiKeyPlainField.isHidden = !isKeyRevealed
        revealKeyButton.image = sfSymbol([isKeyRevealed ? "eye.slash" : "eye"], pointSize: 13,
                                         description: isKeyRevealed ? "隐藏 API Key" : "显示 API Key")
        revealKeyButton.toolTip = isKeyRevealed ? "隐藏 API Key" : "显示 API Key"
    }

    @objc private func toggleKeyReveal(_ sender: Any?) {
        let wasEditing = [apiKeyField, apiKeyPlainField].contains { $0.currentEditor() != nil }
        let value = isKeyRevealed ? apiKeyPlainField.stringValue : apiKeyField.stringValue
        isKeyRevealed.toggle()
        apiKeyField.stringValue = value
        apiKeyPlainField.stringValue = value
        applyKeyReveal()
        if wasEditing {
            let target: NSTextField = isKeyRevealed ? apiKeyPlainField : apiKeyField
            window?.makeFirstResponder(target)
        }
    }

    private func loadSegmentationMode() {
        let mode = LayoutSettings.segmentationMode
        if let item = segmentationPopup.itemArray.first(where: { $0.representedObject as? String == mode.rawValue }) {
            segmentationPopup.select(item)
        }
        segmentationHint.stringValue = mode == .aiAssisted
            ? "书写时仍在本机分块；可用「转换 → AI 识别分块」让 AI 纠正分组并存入文稿。打开自动检查时，若有未经 AI 分组的笔迹，会先识别一次。"
            : "根据笔迹位置在本机分块，可在「显示 → 显示分块」中查看结果。"
    }

    private func updatePromptBadges(_ settings: AISettings = AISettings.current) {
        for card in moduleCards.values {
            guard let section = card.prompt else { continue }
            let customized = settings.prompt(for: section.module) != section.defaultPrompt
            section.badge.text = customized ? "已自定义" : "默认"
            section.badge.tint = customized ? .controlAccentColor : .secondaryLabelColor
            section.restoreButton.isHidden = !customized
        }
    }

    private func selectedProvider(in settings: AISettings = AISettings.current) -> AIProvider? {
        selectedProviderID.flatMap { settings.provider(id: $0) } ?? settings.providers.first
    }

    private func fillProviders(_ popup: NSPopUpButton, providers: [AIProvider], selectedID: String) {
        popup.removeAllItems()
        for provider in providers {
            let item = NSMenuItem(title: provider.displayName, action: nil, keyEquivalent: "")
            item.image = sfSymbol([provider.kind == .acp ? "terminal" : "network"], pointSize: 11,
                                  description: provider.kindBadge)
            item.toolTip = provider.kind == .acp ? "ACP Agent" : "OpenAI 兼容 API"
            item.representedObject = provider.id
            popup.menu?.addItem(item)
            if provider.id == selectedID { popup.select(item) }
        }
    }

    private func fillModels(_ popup: NSPopUpButton, provider: AIProvider?, selected: String) {
        let catalog = provider.flatMap { AISettings.cachedCatalog(for: $0) }
        var values = catalog?.models ?? []
        if !selected.isEmpty, !values.contains(where: { $0.value == selected }) {
            values.append(ACPConfigOption.Value(value: selected, name: selected))
        }
        let isAPI = provider?.kind == .openAI
        let defaultTitle = isAPI ? "（未选择）" : "agent 默认"
        fill(popup, defaultTitle: defaultTitle, values: values, selected: selected)
        popup.menu?.addItem(.separator())
        let other = NSMenuItem(title: "其他模型…", action: nil, keyEquivalent: "")
        other.representedObject = Self.otherModel
        popup.menu?.addItem(other)
    }

    private func fillLevels(_ popup: NSPopUpButton, provider: AIProvider?, model: String, selected: String) {
        let catalog = provider.flatMap { AISettings.cachedCatalog(for: $0) }
        let key = model.isEmpty ? (catalog?.defaultModel ?? "") : model
        var values = catalog?.thoughtLevels[key] ?? []
        if values.isEmpty, provider?.kind == .openAI {
            values = OpenAICompatibleBackend.defaultThoughtLevels
        }
        if !selected.isEmpty, !values.contains(where: { $0.value == selected }) {
            values.append(ACPConfigOption.Value(value: selected, name: selected))
        }
        fill(popup, defaultTitle: "默认", values: values, selected: selected)
    }

    private func fill(_ popup: NSPopUpButton, defaultTitle: String, values: [ACPConfigOption.Value], selected: String) {
        popup.removeAllItems()
        for (title, value) in [(defaultTitle, "")] + values.map({ ($0.name, $0.value) }) {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.representedObject = value
            popup.menu?.addItem(item)
            if value == selected { popup.select(item) }
        }
    }

    private func value(of popup: NSPopUpButton) -> String {
        popup.selectedItem?.representedObject as? String ?? ""
    }

    /// Readiness dot and one-line subtitle of a provider in the list.
    private func providerSummary(_ provider: AIProvider) -> (ready: Bool, detail: String) {
        let ready: Bool
        var problem: String?
        switch provider.kind {
        case .acp:
            ready = ACPAgentConfiguration.locate(provider.command) != nil
            if !ready {
                problem = provider.command.trimmingCharacters(in: .whitespaces).isEmpty ? "未填写程序" : "未找到程序"
            }
        case .openAI:
            ready = OpenAIConfiguration.normalizedBaseURL(provider.baseURL) != nil
            if !ready { problem = "URL 无效" }
        }
        if fetchTasks[provider.id] != nil { return (ready, "正在读取模型…") }
        if let problem { return (false, problem) }
        if let catalog = AISettings.cachedCatalog(for: provider) {
            return (true, catalog.models.isEmpty ? "使用默认模型" : "已缓存 \(catalog.models.count) 个模型")
        }
        return (true, provider.isNPX ? "npx · 未读取模型" : "未读取模型")
    }

    private func showProviderStatus(for provider: AIProvider) {
        if let transient = fetchMessages[provider.id] {
            let title: String
            switch transient.style {
            case .progress: title = "正在读取模型列表"
            case .error: title = "读取失败"
            default: title = "已读取模型列表"
            }
            statusCallout.set(style: transient.style, title: title, body: transient.text)
            return
        }
        let catalog = AISettings.cachedCatalog(for: provider)
        let catalogLine = catalog.map {
            $0.models.isEmpty ? "未提供可选模型，将使用服务的默认模型。" : "已缓存 \($0.models.count) 个模型。"
        } ?? "尚未读取模型列表。"
        switch provider.kind {
        case .acp:
            if let url = ACPAgentConfiguration.locate(provider.command) {
                var lines = ["程序：\(url.path)", catalogLine]
                if provider.isNPX {
                    lines.append("将通过 npx 运行；首次使用可能需要下载适配器包。")
                }
                statusCallout.set(style: provider.isNPX ? .info : .success, title: "已找到 agent 程序",
                                  body: lines.joined(separator: "\n"))
            } else if provider.command.trimmingCharacters(in: .whitespaces).isEmpty {
                statusCallout.set(style: .error, title: "尚未设置 agent 程序",
                                  body: "请填写 agent 程序的命令或完整路径，也可以点「选择…」。")
            } else {
                statusCallout.set(style: .error, title: "找不到 agent 程序",
                                  body: "找不到「\(provider.command)」。请填写完整路径、点「选择…」，或改用 npx。")
            }
        case .openAI:
            if let url = OpenAIConfiguration.normalizedBaseURL(provider.baseURL) {
                var lines = ["请求地址：\(url.absoluteString)/chat/completions", catalogLine]
                var style = CalloutView.Style.success
                if currentPane == .connections, currentAPIKeyText.isEmpty {
                    lines.append("未填写 API Key（本地服务通常不需要）。")
                    style = .info
                }
                statusCallout.set(style: style, title: "接口地址有效", body: lines.joined(separator: "\n"))
            } else {
                statusCallout.set(style: .error, title: "Base URL 无效",
                                  body: "请填写有效的 http(s) Base URL，例如 https://api.openai.com/v1。")
            }
        }
    }

    private var currentAPIKeyText: String {
        isKeyRevealed ? apiKeyPlainField.stringValue : apiKeyField.stringValue
    }

    // MARK: - Table view (providers list)

    func numberOfRows(in tableView: NSTableView) -> Int {
        AISettings.current.providers.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let providers = AISettings.current.providers
        guard providers.indices.contains(row) else { return nil }
        let provider = providers[row]
        let cell = (tableView.makeView(withIdentifier: ProviderCellView.reuseID, owner: nil) as? ProviderCellView)
            ?? ProviderCellView(frame: .zero)
        let summary = providerSummary(provider)
        cell.configure(name: provider.displayName, detail: summary.detail, ready: summary.ready,
                       badge: provider.kindBadge, tint: Self.kindTint(provider.kind))
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard !isLoading else { return }
        let row = providerTable.selectedRow
        let providers = AISettings.current.providers
        guard providers.indices.contains(row) else { return }
        selectedProviderID = providers[row].id
        isLoading = true
        loadProviderDetail(AISettings.current)
        isLoading = false
    }

    // MARK: - Module actions

    private func module(for sender: AnyObject) -> AIModule? {
        moduleCards.values.first {
            $0.providerPopup === sender || $0.modelPopup === sender
                || $0.levelPopup === sender || $0.refreshButton === sender
        }?.module
    }

    @objc private func moduleProviderChanged(_ sender: NSPopUpButton) {
        guard !isLoading, let module = module(for: sender) else { return }
        let providerID = value(of: sender)
        var settings = AISettings.current
        guard let provider = settings.provider(id: providerID) else { return }
        let catalog = AISettings.cachedCatalog(for: provider)
        let defaultModel: String
        if provider.kind == .openAI {
            defaultModel = catalog?.models.first?.value ?? ""
        } else {
            defaultModel = ""   // ACP agents have their own default model
        }
        settings.setRoute(AIModuleRoute(providerID: providerID, model: defaultModel, thoughtLevel: ""), for: module)
        store(settings)
        loadAll()
        if catalog == nil, provider.kind == .acp, !provider.isNPX, ACPAgentConfiguration.locate(provider.command) != nil {
            fetchCatalog(for: provider)
        }
    }

    @objc private func moduleModelChanged(_ sender: NSPopUpButton) {
        guard !isLoading, let module = module(for: sender) else { return }
        if value(of: sender) == Self.otherModel {
            askForModelName(for: module)
            return
        }
        var settings = AISettings.current
        var route = settings.route(for: module)
        route.model = value(of: sender)
        if let provider = settings.provider(id: route.providerID),
           let catalog = AISettings.cachedCatalog(for: provider) {
            let key = route.model.isEmpty ? catalog.defaultModel : route.model
            let levels = catalog.thoughtLevels[key] ?? []
            if !levels.isEmpty, !route.thoughtLevel.isEmpty, !levels.contains(where: { $0.value == route.thoughtLevel }) {
                route.thoughtLevel = ""
            }
        }
        settings.setRoute(route, for: module)
        store(settings)
        loadAll()
    }

    @objc private func moduleLevelChanged(_ sender: NSPopUpButton) {
        guard !isLoading, let module = module(for: sender) else { return }
        var settings = AISettings.current
        var route = settings.route(for: module)
        route.thoughtLevel = value(of: sender)
        settings.setRoute(route, for: module)
        store(settings)
    }

    @objc private func refreshModuleCatalog(_ sender: NSButton) {
        guard let module = module(for: sender) else { return }
        let settings = AISettings.current
        guard let provider = settings.provider(id: settings.route(for: module).providerID) else { return }
        fetchCatalog(for: provider)
    }

    private func askForModelName(for module: AIModule) {
        let settings = AISettings.current
        let current = settings.route(for: module).model
        loadAll()   // restore selection away from 「其他模型…」
        guard let window else { return }
        let field = NSTextField(string: current)
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 22)
        let alert = NSAlert()
        alert.messageText = "填写模型名"
        alert.informativeText = "例如 claude-sonnet-4-5、gpt-4o、o4-mini、gemini-2.5-pro。需要支持图片输入。"
        alert.accessoryView = field
        alert.addButton(withTitle: "好")
        alert.addButton(withTitle: "取消")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            var updated = AISettings.current
            var route = updated.route(for: module)
            route.model = name
            route.thoughtLevel = ""
            updated.setRoute(route, for: module)
            self.store(updated)
            self.loadAll()
        }
    }

    @objc private func segmentationChanged(_ sender: NSPopUpButton) {
        if let raw = sender.selectedItem?.representedObject as? String, let mode = SegmentationMode(rawValue: raw) {
            LayoutSettings.segmentationMode = mode
            flashFooter("已自动保存")
        }
        loadSegmentationMode()
    }

    @objc private func maxPixelsStepped(_ sender: NSStepper) {
        var settings = AISettings.current
        settings.maxImagePixels = min(max(sender.integerValue, AISettings.maxImagePixelsRange.lowerBound),
                                      AISettings.maxImagePixelsRange.upperBound)
        maxPixelsField.stringValue = String(settings.maxImagePixels)
        store(settings)
    }

    // MARK: Prompt sections

    private func togglePrompt(_ section: PromptSection) {
        guard let card = moduleCards[section.module] else { return }
        section.isExpanded.toggle()
        let expanded = section.isExpanded
        section.chevron.image = sfSymbol([expanded ? "chevron.down" : "chevron.right"], pointSize: 10,
                                         weight: .semibold, description: expanded ? "收起" : "展开")
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.18
            context.allowsImplicitAnimation = true
            card.view.content.set(section.body, hidden: !expanded)
            card.view.content.insets.bottom = expanded ? 14 : 4
            modulesStack.layoutSubtreeIfNeeded()
        }, completionHandler: { [weak self] in
            guard expanded else { return }
            section.body.scrollToVisible(section.body.bounds.insetBy(dx: 0, dy: -12))
            self?.window?.makeFirstResponder(section.textView)
        })
    }

    @objc private func restorePrompt(_ sender: NSButton) {
        guard let section = moduleCards.values.compactMap(\.prompt).first(where: { $0.restoreButton === sender }),
              let textView = section.textView else { return }
        let range = NSRange(location: 0, length: (textView.string as NSString).length)
        // Goes through the text system so the restore can be undone with ⌘Z; textDidChange saves it.
        if textView.shouldChangeText(in: range, replacementString: section.defaultPrompt) {
            textView.replaceCharacters(in: range, with: section.defaultPrompt)
            textView.didChangeText()
        }
    }

    // MARK: - Provider CRUD actions

    @objc private func addOpenAIProvider(_ sender: Any?) {
        var settings = AISettings.current
        let count = settings.providers.filter { $0.kind == .openAI }.count
        let name = count == 0 ? "OpenAI 兼容 API" : "OpenAI 兼容 API \(count + 1)"
        let provider = AIProvider(id: "api.\(UUID().uuidString.prefix(8).lowercased())",
                                  name: name, kind: .openAI,
                                  command: "", arguments: "", baseURL: "https://api.openai.com/v1")
        settings.providers.append(provider)
        selectedProviderID = provider.id
        store(settings)
        loadAll()
        window?.makeFirstResponder(nameField)
    }

    @objc private func addCustomACPProvider(_ sender: Any?) {
        var settings = AISettings.current
        let provider = AIProvider(id: "acp.\(UUID().uuidString.prefix(8).lowercased())",
                                  name: "自定义 ACP", kind: .acp,
                                  command: "", arguments: "", baseURL: "")
        settings.providers.append(provider)
        selectedProviderID = provider.id
        store(settings)
        loadAll()
        window?.makeFirstResponder(nameField)
    }

    @objc private func addPresetProvider(_ sender: NSMenuItem) {
        guard let presetID = sender.representedObject as? String,
              let template = AIProvider.defaultProviders().first(where: { $0.id == presetID }) else { return }
        var settings = AISettings.current
        if let existing = settings.providers.first(where: { $0.id == presetID }) {
            selectedProviderID = existing.id
            loadAll()
            return
        }
        settings.providers.append(template)
        selectedProviderID = template.id
        store(settings)
        loadAll()
    }

    @objc private func removeSelectedProvider(_ sender: Any?) {
        var settings = AISettings.current
        guard settings.providers.count > 1,
              let id = selectedProviderID,
              let index = settings.providers.firstIndex(where: { $0.id == id }) else { return }
        let removed = settings.providers.remove(at: index)
        if removed.kind == .openAI { APIKeychain.removeKey(for: removed.id) }
        fetchTasks.removeValue(forKey: removed.id)?.cancel()
        fetchMessages.removeValue(forKey: removed.id)
        if let fallback = settings.providers.first {
            for module in AIModule.allCases where settings.route(for: module).providerID == removed.id {
                settings.setRoute(AIModuleRoute(providerID: fallback.id, model: "", thoughtLevel: ""), for: module)
            }
            selectedProviderID = settings.providers[min(index, settings.providers.count - 1)].id
        }
        store(settings)
        loadAll()
    }

    @objc private func chooseCommand(_ sender: Any?) {
        guard let window, let provider = selectedProvider() else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.showsHiddenFiles = true
        panel.treatsFilePackagesAsDirectories = true
        panel.message = "选择支持 ACP 的 agent 程序（例如 ~/.local/bin/agy 或 claude-agent-acp）"
        let localBin = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".local/bin")
        if FileManager.default.fileExists(atPath: localBin.path) { panel.directoryURL = localBin }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let url = panel.url, let self else { return }
            var settings = AISettings.current
            if let i = settings.providers.firstIndex(where: { $0.id == provider.id }) {
                settings.providers[i].command = url.path
                self.store(settings)
                self.fetchMessages.removeValue(forKey: provider.id)
                self.loadAll()
                self.fetchCatalog(for: settings.providers[i])
            }
        }
    }

    @objc private func refreshSelectedProvider(_ sender: Any?) {
        guard let provider = selectedProvider() else { return }
        fetchCatalog(for: provider)
    }

    @objc private func resetToDefaults(_ sender: Any?) {
        guard let window else { performReset(); return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确定要恢复默认设置吗？"
        alert.informativeText = "这会移除你添加的服务连接，并把各功能模块的后端服务、模型、思考强度、提示词和分块方式恢复为默认值。此操作无法撤销。"
        alert.addButton(withTitle: "恢复默认")
        alert.addButton(withTitle: "取消")
        alert.buttons.first?.hasDestructiveAction = true
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertFirstButtonReturn else { return }
            self?.performReset()
        }
    }

    private func performReset() {
        for task in fetchTasks.values { task.cancel() }
        fetchTasks.removeAll()
        fetchMessages.removeAll()
        modulesNotice = nil
        selectedProviderID = nil
        AISettings.reset()
        LayoutSettings.segmentationMode = .geometric
        loadAll()
        prefetchMissingLocalACPCatalogs()
        flashFooter("已恢复默认设置")
    }

    // MARK: - Text field & text view editing

    func controlTextDidChange(_ notification: Notification) {
        guard !isLoading, let field = notification.object as? NSTextField else { return }
        if field === apiKeyField || field === apiKeyPlainField {
            if let provider = selectedProvider(), provider.kind == .openAI {
                if field === apiKeyField {
                    apiKeyPlainField.stringValue = field.stringValue
                } else {
                    apiKeyField.stringValue = field.stringValue
                }
                let key = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                APIKeychain.setKey(key, for: provider.id, label: provider.displayName)
                fetchMessages.removeValue(forKey: provider.id)
                showProviderStatus(for: provider)
                flashFooter("已保存到钥匙串")
            }
            return
        }
        if field === maxPixelsField {
            var settings = AISettings.current
            if let pixels = Int(maxPixelsField.stringValue.trimmingCharacters(in: .whitespaces)) {
                settings.maxImagePixels = min(max(pixels, AISettings.maxImagePixelsRange.lowerBound),
                                              AISettings.maxImagePixelsRange.upperBound)
                maxPixelsStepper.integerValue = settings.maxImagePixels
                store(settings)
            }
            return
        }
        guard let id = selectedProviderID else { return }
        var settings = AISettings.current
        guard let i = settings.providers.firstIndex(where: { $0.id == id }) else { return }
        if field === nameField {
            settings.providers[i].name = nameField.stringValue
        } else if field === commandField {
            settings.providers[i].command = commandField.stringValue.trimmingCharacters(in: .whitespaces)
            fetchMessages.removeValue(forKey: id)
        } else if field === argumentsField {
            settings.providers[i].arguments = argumentsField.stringValue
            fetchMessages.removeValue(forKey: id)
        } else if field === baseURLField {
            settings.providers[i].baseURL = baseURLField.stringValue.trimmingCharacters(in: .whitespaces)
            fetchMessages.removeValue(forKey: id)
        } else {
            return
        }
        store(settings)
        let provider = settings.providers[i]
        isLoading = true
        providerTable.reloadData(forRowIndexes: IndexSet(integer: i), columnIndexes: IndexSet(integer: 0))
        if field === nameField {
            updateDetailHeader(provider, settings: settings)
            for module in AIModule.allCases {
                if let card = moduleCards[module] {
                    fillProviders(card.providerPopup, providers: settings.providers,
                                  selectedID: settings.route(for: module).providerID)
                }
            }
        }
        showProviderStatus(for: provider)
        isLoading = false
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        guard let field = notification.object as? NSTextField else { return }
        if field === maxPixelsField {
            maxPixelsField.stringValue = String(AISettings.current.maxImagePixels)
            maxPixelsStepper.integerValue = AISettings.current.maxImagePixels
        } else if field === commandField || field === argumentsField || field === baseURLField {
            loadAll()
        }
    }

    func textDidChange(_ notification: Notification) {
        guard !isLoading else { return }
        var settings = AISettings.current
        settings.formulaPrompt = formulaPrompt.string
        settings.documentPrompt = documentPrompt.string
        store(settings)
        updatePromptBadges(settings)
    }

    // MARK: - Model catalog fetching

    /// Silently populates uncached catalogs for locally installed (non-npx) ACP agents currently
    /// assigned to any module. Never touches Keychain or spawns `npx`.
    private func prefetchMissingLocalACPCatalogs() {
        let settings = AISettings.current
        let usedIDs = Set(AIModule.allCases.map { settings.route(for: $0).providerID })
        for provider in settings.providers where usedIDs.contains(provider.id) {
            guard provider.kind == .acp, !provider.isNPX,
                  AISettings.cachedCatalog(for: provider) == nil,
                  fetchTasks[provider.id] == nil,
                  ACPAgentConfiguration.locate(provider.command) != nil else { continue }
            fetchCatalog(for: provider)
        }
    }

    private func fetchCatalog(for provider: AIProvider) {
        fetchTasks[provider.id]?.cancel()
        fetchTasks.removeValue(forKey: provider.id)

        let configuration: AIBackendConfiguration
        do {
            configuration = try AISettings.current.backendConfiguration(for: provider)
        } catch {
            fetchMessages[provider.id] = (error.localizedDescription, .error)
            postModulesNotice("读取「\(provider.displayName)」失败：\(error.localizedDescription)", style: .error)
            loadAll()
            return
        }

        let progressText = provider.kind == .openAI ? "正在读取模型列表…" : "正在启动 agent 并读取模型列表…"
        fetchMessages[provider.id] = (progressText, .progress)
        if modulesNotice?.style != .success { modulesNotice = nil }

        fetchTasks[provider.id] = Task { @MainActor [weak self] in
            let result: Result<ACPModelCatalog, Error>
            do {
                result = .success(try await AppDelegate.transcriber.modelCatalog(for: configuration))
            } catch {
                result = .failure(error)
            }
            guard let self, !Task.isCancelled else { return }
            self.fetchTasks.removeValue(forKey: provider.id)
            switch result {
            case .success(let catalog):
                AISettings.setCachedCatalog(catalog, for: provider)
                if catalog.models.isEmpty {
                    let msg = provider.kind == .openAI
                        ? "这个 API 没有返回模型列表，请用「其他模型…」填写模型名。"
                        : "这个 agent 没有提供可选的模型，将使用它的默认模型。"
                    self.fetchMessages[provider.id] = (msg, .info)
                    self.postModulesNotice("「\(provider.displayName)」：\(msg)", style: .info)
                } else {
                    self.fetchMessages.removeValue(forKey: provider.id)
                    self.postModulesNotice("已更新「\(provider.displayName)」的模型列表（\(catalog.models.count) 个模型）。",
                                           style: .success)
                }
            case .failure(let error):
                let suffix = provider.kind == .openAI ? "\n也可以用「其他模型…」直接填写模型名。" : ""
                self.fetchMessages[provider.id] = ("\(error.localizedDescription)\(suffix)", .error)
                self.postModulesNotice("读取「\(provider.displayName)」失败：\(error.localizedDescription)", style: .error)
            }
            self.loadAll()
        }
        loadAll()
    }
}

// MARK: - Helpers

private func sfSymbol(_ names: [String], pointSize: CGFloat? = nil, weight: NSFont.Weight = .regular,
                      description: String?) -> NSImage? {
    for name in names {
        guard let image = NSImage(systemSymbolName: name, accessibilityDescription: description) else { continue }
        guard let pointSize else { return image }
        return image.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)) ?? image
    }
    return nil
}

private extension NSAppearance {
    var isDarkMode: Bool { bestMatch(from: [.aqua, .darkAqua]) == .darkAqua }
}

private enum SettingsPalette {
    static let cardBackground = NSColor(name: nil) {
        $0.isDarkMode ? NSColor(white: 1, alpha: 0.045) : NSColor(white: 1, alpha: 0.8)
    }
    static let cardBorder = NSColor(name: nil) {
        $0.isDarkMode ? NSColor(white: 1, alpha: 0.09) : NSColor(white: 0, alpha: 0.085)
    }
    static let hairline = NSColor(name: nil) {
        $0.isDarkMode ? NSColor(white: 1, alpha: 0.08) : NSColor(white: 0, alpha: 0.08)
    }
    static let fieldBorder = NSColor(name: nil) {
        $0.isDarkMode ? NSColor(white: 1, alpha: 0.14) : NSColor(white: 0, alpha: 0.14)
    }
    static let fieldBackground = NSColor(name: nil) {
        $0.isDarkMode ? NSColor(white: 0, alpha: 0.2) : NSColor.textBackgroundColor
    }
}

// MARK: - Views

/// Layer-backed view whose layer colors are refreshed for the current appearance.
private class LayerView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var wantsUpdateLayer: Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func updateLayer() {
        effectiveAppearance.performAsCurrentDrawingAppearance { self.applyLayerStyle() }
    }

    /// Called with the view's appearance current, so dynamic colors resolve correctly.
    func applyLayerStyle() {}
}

/// Vertical stack that pins each visible view's leading and trailing edges (with per-view insets)
/// and chains them top to bottom. Hidden views drop out of the layout but stay in the hierarchy,
/// so their own constraints survive (unlike detached views of an NSStackView).
private final class VStack: NSView {
    private struct Entry {
        let view: NSView
        let leading: CGFloat
        let trailing: CGFloat
        let spacingBefore: CGFloat?
    }

    var spacing: CGFloat { didSet { needsUpdateConstraints = true } }
    var insets: NSEdgeInsets { didSet { needsUpdateConstraints = true } }
    private var entries: [Entry] = []
    private var managed: [NSLayoutConstraint] = []

    init(spacing: CGFloat, insets: NSEdgeInsets) {
        self.spacing = spacing
        self.insets = insets
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var isFlipped: Bool { true }
    override class var requiresConstraintBasedLayout: Bool { true }

    func add(_ view: NSView, inset: CGFloat = 0, spacingBefore: CGFloat? = nil) {
        add(view, leading: inset, trailing: inset, spacingBefore: spacingBefore)
    }

    func add(_ view: NSView, leading: CGFloat, trailing: CGFloat, spacingBefore: CGFloat? = nil) {
        view.translatesAutoresizingMaskIntoConstraints = false
        // Every row is stretched edge to edge; a view hugging its content harder than the window
        // holds its size would otherwise shrink the whole window to that view's intrinsic width.
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        addSubview(view)
        entries.append(Entry(view: view, leading: leading, trailing: trailing, spacingBefore: spacingBefore))
        needsUpdateConstraints = true
    }

    func set(_ view: NSView, hidden: Bool) {
        guard view.isHidden != hidden else { return }
        view.isHidden = hidden
        needsUpdateConstraints = true
    }

    override func updateConstraints() {
        NSLayoutConstraint.deactivate(managed)
        managed.removeAll()
        var previous: NSView?
        for entry in entries where !entry.view.isHidden {
            let view = entry.view
            managed.append(view.leadingAnchor.constraint(equalTo: leadingAnchor, constant: insets.left + entry.leading))
            managed.append(view.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -(insets.right + entry.trailing)))
            if let previous {
                managed.append(view.topAnchor.constraint(equalTo: previous.bottomAnchor,
                                                         constant: entry.spacingBefore ?? spacing))
            } else {
                managed.append(view.topAnchor.constraint(equalTo: topAnchor, constant: insets.top))
            }
            previous = view
        }
        if let previous {
            managed.append(previous.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -insets.bottom))
        } else {
            managed.append(heightAnchor.constraint(equalToConstant: insets.top + insets.bottom))
        }
        NSLayoutConstraint.activate(managed)
        super.updateConstraints()
    }
}

/// Multi-line label that wraps to whatever width layout gives it.
private final class WrappingLabel: NSTextField {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isEditable = false
        isSelectable = false
        isBordered = false
        isBezeled = false
        drawsBackground = false
        usesSingleLineMode = false
        lineBreakMode = .byWordWrapping
        maximumNumberOfLines = 0
        cell?.wraps = true
        cell?.isScrollable = false
        translatesAutoresizingMaskIntoConstraints = false
        setContentHuggingPriority(.defaultLow, for: .horizontal)
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        preferredMaxLayoutWidth = 320
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        if newSize.width > 1, abs(preferredMaxLayoutWidth - newSize.width) > 0.5 {
            preferredMaxLayoutWidth = newSize.width
            invalidateIntrinsicContentSize()
        }
    }
}

/// Rounded card surface used for every group of settings.
private final class SettingsCardView: LayerView {
    let content = VStack(spacing: 10, insets: NSEdgeInsets(top: 12, left: 0, bottom: 14, right: 0))
    var clipsContent = false { didSet { needsDisplay = true } }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(equalTo: trailingAnchor),
            content.topAnchor.constraint(equalTo: topAnchor),
            content.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = 10
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.backgroundColor = SettingsPalette.cardBackground.cgColor
        layer.borderColor = SettingsPalette.cardBorder.cgColor
        layer.masksToBounds = clipsContent
    }
}

/// 1 pt separator line.
private final class Hairline: LayerView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 1).isActive = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func applyLayerStyle() {
        layer?.backgroundColor = SettingsPalette.hairline.cgColor
    }
}

/// Rounded-square colored badge with a white SF Symbol (System Settings style).
private final class SymbolBadge: LayerView {
    private let imageView = NSImageView()
    private let cornerRadius: CGFloat
    private let pointSize: CGFloat
    private var tint: NSColor = .systemBlue

    init(size: CGFloat, cornerRadius: CGFloat, pointSize: CGFloat) {
        self.cornerRadius = cornerRadius
        self.pointSize = pointSize
        super.init(frame: NSRect(x: 0, y: 0, width: size, height: size))
        translatesAutoresizingMaskIntoConstraints = false
        imageView.translatesAutoresizingMaskIntoConstraints = false
        imageView.contentTintColor = .white
        imageView.imageScaling = .scaleNone
        addSubview(imageView)
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: size),
            heightAnchor.constraint(equalToConstant: size),
            imageView.centerXAnchor.constraint(equalTo: centerXAnchor),
            imageView.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func configure(symbols: [String], tint: NSColor) {
        imageView.image = sfSymbol(symbols, pointSize: pointSize, weight: .semibold, description: nil)
        self.tint = tint
        needsDisplay = true
    }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = cornerRadius
        layer.cornerCurve = .continuous
        layer.backgroundColor = tint.cgColor
    }
}

/// Small capsule label, tinted (or white on a selected table row).
private final class PillView: LayerView {
    private let label = NSTextField(labelWithString: "")
    var tint: NSColor = .secondaryLabelColor { didSet { refresh() } }
    var isOnSelection = false { didSet { refresh() } }
    var text: String {
        get { label.stringValue }
        set { label.stringValue = newValue }
    }

    init(text: String = "", tint: NSColor = .secondaryLabelColor, fontSize: CGFloat = 10.5) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        label.font = .systemFont(ofSize: fontSize, weight: .semibold)
        label.translatesAutoresizingMaskIntoConstraints = false
        label.stringValue = text
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 7),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -7),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 1.5),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -1.5),
        ])
        for orientation in [NSLayoutConstraint.Orientation.horizontal, .vertical] {
            setContentHuggingPriority(.required, for: orientation)
            setContentCompressionResistancePriority(.required, for: orientation)
            label.setContentHuggingPriority(.required, for: orientation)
            label.setContentCompressionResistancePriority(.required, for: orientation)
        }
        self.tint = tint
        refresh()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    private func refresh() {
        label.textColor = isOnSelection ? .white : tint
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        layer?.cornerRadius = bounds.height / 2
    }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = bounds.height / 2
        let alpha: CGFloat = effectiveAppearance.isDarkMode ? 0.24 : 0.13
        layer.backgroundColor = isOnSelection
            ? NSColor.white.withAlphaComponent(0.24).cgColor
            : tint.withAlphaComponent(alpha).cgColor
    }
}

/// 8×8 readiness dot.
private final class DotView: LayerView {
    var color: NSColor = .systemGreen { didSet { needsDisplay = true } }
    var isOnSelection = false { didSet { needsDisplay = true } }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = 4
        layer.backgroundColor = color.cgColor
        layer.borderWidth = isOnSelection ? 1 : 0
        layer.borderColor = NSColor.white.withAlphaComponent(0.85).cgColor
    }
}

/// Full-width clickable header row with a hover highlight; buttons inside keep their own clicks.
private final class ClickableRow: LayerView {
    var onClick: (() -> Void)?
    private var isHovered = false { didSet { needsDisplay = true } }
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { isHovered = true }
    override func mouseExited(with event: NSEvent) { isHovered = false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit is NSButton ? hit : self
    }

    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        if bounds.contains(convert(event.locationInWindow, from: nil)) { onClick?() }
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func accessibilityPerformPress() -> Bool {
        onClick?()
        return true
    }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = 6
        layer.backgroundColor = isHovered
            ? NSColor.labelColor.withAlphaComponent(effectiveAppearance.isDarkMode ? 0.07 : 0.045).cgColor
            : NSColor.clear.cgColor
    }
}

/// Rounded, bordered text-area container (prompt editors).
private final class FieldContainer: LayerView {
    func embed(_ view: NSView, height: CGFloat) {
        view.translatesAutoresizingMaskIntoConstraints = false
        addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 1),
            view.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -1),
            view.topAnchor.constraint(equalTo: topAnchor, constant: 1),
            view.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -1),
            heightAnchor.constraint(equalToConstant: height),
        ])
    }

    override func applyLayerStyle() {
        guard let layer else { return }
        layer.cornerRadius = 6
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = SettingsPalette.fieldBorder.cgColor
        layer.backgroundColor = SettingsPalette.fieldBackground.cgColor
        layer.masksToBounds = true
    }
}

/// Soft tinted callout with a status icon (or spinner), an optional title and a wrapping body.
private final class CalloutView: LayerView {
    enum Style { case success, error, info, progress, muted }

    private(set) var style: Style = .info
    var onClose: (() -> Void)?
    private let iconView = NSImageView()
    private let spinner = NSProgressIndicator()
    private let titleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = WrappingLabel()
    private let textStack = VStack(spacing: 2, insets: NSEdgeInsets())
    private var closeButton: NSButton?

    init(closable: Bool) {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.imageScaling = .scaleProportionallyDown
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = .systemFont(ofSize: 12, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        bodyLabel.font = .systemFont(ofSize: 12)
        bodyLabel.textColor = .secondaryLabelColor
        bodyLabel.isSelectable = true
        textStack.add(titleLabel)
        textStack.add(bodyLabel)
        addSubview(iconView)
        addSubview(spinner)
        addSubview(textStack)

        var constraints = [
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            iconView.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            iconView.widthAnchor.constraint(equalToConstant: 16),
            iconView.heightAnchor.constraint(equalToConstant: 16),
            spinner.centerXAnchor.constraint(equalTo: iconView.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: iconView.centerYAnchor),
            textStack.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 8),
            textStack.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            textStack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10),
            heightAnchor.constraint(greaterThanOrEqualToConstant: 36),
        ]
        if closable {
            let close = NSButton()
            close.image = sfSymbol(["xmark"], pointSize: 9, weight: .bold, description: "关闭")
            close.imagePosition = .imageOnly
            close.isBordered = false
            close.contentTintColor = .tertiaryLabelColor
            close.toolTip = "关闭"
            close.target = self
            close.action = #selector(closeClicked(_:))
            close.translatesAutoresizingMaskIntoConstraints = false
            addSubview(close)
            closeButton = close
            constraints += [
                close.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
                close.centerYAnchor.constraint(equalTo: iconView.centerYAnchor),
                close.widthAnchor.constraint(equalToConstant: 16),
                textStack.trailingAnchor.constraint(equalTo: close.leadingAnchor, constant: -6),
            ]
        } else {
            constraints.append(textStack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12))
        }
        NSLayoutConstraint.activate(constraints)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func set(style: Style, title: String?, body: String) {
        self.style = style
        titleLabel.stringValue = title ?? ""
        textStack.set(titleLabel, hidden: title == nil)
        bodyLabel.stringValue = body
        textStack.set(bodyLabel, hidden: body.isEmpty)
        bodyLabel.textColor = title == nil ? .labelColor : .secondaryLabelColor

        let symbol: String
        switch style {
        case .success: symbol = "checkmark.circle.fill"
        case .error: symbol = "exclamationmark.triangle.fill"
        case .info, .progress: symbol = "info.circle.fill"
        case .muted: symbol = "lightbulb"
        }
        iconView.image = sfSymbol([symbol], pointSize: 13, weight: .medium, description: nil)
        iconView.contentTintColor = style == .muted ? .systemOrange : Self.tint(for: style)
        iconView.isHidden = style == .progress
        if style == .progress { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
        closeButton?.isHidden = style == .progress
        needsDisplay = true
    }

    private static func tint(for style: Style) -> NSColor {
        switch style {
        case .success: return .systemGreen
        case .error: return .systemRed
        case .info, .progress: return .controlAccentColor
        case .muted: return .labelColor
        }
    }

    @objc private func closeClicked(_ sender: Any?) { onClose?() }

    override func applyLayerStyle() {
        guard let layer else { return }
        let dark = effectiveAppearance.isDarkMode
        let tint = Self.tint(for: style)
        layer.cornerRadius = 8
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        if style == .muted {
            layer.backgroundColor = tint.withAlphaComponent(dark ? 0.05 : 0.035).cgColor
            layer.borderColor = SettingsPalette.cardBorder.cgColor
        } else {
            layer.backgroundColor = tint.withAlphaComponent(dark ? 0.15 : 0.08).cgColor
            layer.borderColor = tint.withAlphaComponent(dark ? 0.32 : 0.22).cgColor
        }
    }
}

/// Provider row: readiness dot, name + status subtitle, ACP / API pill.
private final class ProviderCellView: NSTableCellView {
    static let reuseID = NSUserInterfaceItemIdentifier("InkboardProviderCell")

    private let dot = DotView()
    private let nameLabel = NSTextField(labelWithString: "")
    private let detailLabel = NSTextField(labelWithString: "")
    private let pill = PillView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        identifier = Self.reuseID
        nameLabel.font = .systemFont(ofSize: 13, weight: .medium)
        nameLabel.lineBreakMode = .byTruncatingTail
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        detailLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        detailLabel.textColor = .secondaryLabelColor
        detailLabel.lineBreakMode = .byTruncatingTail
        detailLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textField = nameLabel

        let texts = NSStackView(views: [nameLabel, detailLabel])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 1
        texts.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for view in [dot, texts, pill] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            dot.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            dot.centerYAnchor.constraint(equalTo: centerYAnchor),
            dot.widthAnchor.constraint(equalToConstant: 8),
            dot.heightAnchor.constraint(equalToConstant: 8),
            texts.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 9),
            texts.centerYAnchor.constraint(equalTo: centerYAnchor),
            texts.trailingAnchor.constraint(lessThanOrEqualTo: pill.leadingAnchor, constant: -6),
            pill.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            pill.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func configure(name: String, detail: String, ready: Bool, badge: String, tint: NSColor) {
        nameLabel.stringValue = name
        detailLabel.stringValue = detail
        dot.color = ready ? .systemGreen : .systemRed
        pill.text = badge
        pill.tint = tint
        setAccessibilityLabel("\(name)，\(badge)，\(detail)")
    }

    override var backgroundStyle: NSView.BackgroundStyle {
        didSet {
            let emphasized = backgroundStyle == .emphasized
            nameLabel.textColor = emphasized ? .alternateSelectedControlTextColor : .labelColor
            detailLabel.textColor = emphasized
                ? NSColor.alternateSelectedControlTextColor.withAlphaComponent(0.8)
                : .secondaryLabelColor
            pill.isOnSelection = emphasized
            dot.isOnSelection = emphasized
        }
    }
}
