import AppKit
import InkboardCore

/// 设置 (⌘,): two-tab window.
///   • 「功能与模型」: independent backend, model, thinking level (and prompt) for each of the four
///     modules — 局部转换 (LaTeX), 全局转换 (Markdown), 分块识别 (类型 / AI 分块), 自动检查 —
///     plus 分块方式.
///   • 「服务连接」: manage ACP agents (Antigravity, Claude Code, Codex, custom) and multiple
///     OpenAI-compatible API servers, with per-provider model catalog refresh.
/// Every edit is saved immediately. API keys stay in the login keychain and are only read when
/// viewing an API provider or sending a request.
final class SettingsWindowController: NSWindowController, NSTextFieldDelegate, NSTextViewDelegate,
                                      NSTableViewDataSource, NSTableViewDelegate, NSTabViewDelegate {
    static let shared = SettingsWindowController()

    private static let otherModel = "\u{1}other"

    private struct ModuleRowControls {
        let module: AIModule
        let providerPopup = NSPopUpButton()
        let modelPopup = NSPopUpButton()
        let levelPopup = NSPopUpButton()
        let refreshButton = NSButton(title: "读取模型", target: nil, action: nil)
    }

    private let tabView = NSTabView()
    private var modulesTab: NSTabViewItem!
    private var connectionsTab: NSTabViewItem!

    // MARK: Tab 1 — 功能与模型
    private var moduleControls: [AIModule: ModuleRowControls] = [:]
    private let maxPixelsField = NSTextField()
    let segmentationPopup = NSPopUpButton()
    private let segmentationHint = NSTextField(wrappingLabelWithString: "")
    private var formulaPrompt: NSTextView!
    private var documentPrompt: NSTextView!
    private let modulesStatus = NSTextField(wrappingLabelWithString: "")

    // MARK: Tab 2 — 服务连接
    private let providerTable = NSTableView()
    private let addProviderPopup = NSPopUpButton(frame: .zero, pullsDown: true)
    private let removeProviderButton = NSButton(title: "删除", target: nil, action: nil)
    private var detailGrid: NSGridView!
    private let nameField = NSTextField()
    private let kindLabel = NSTextField(labelWithString: "")
    private let commandField = NSTextField()
    private let argumentsField = NSTextField()
    private let baseURLField = NSTextField()
    private let apiKeyField = NSSecureTextField()
    private let refreshButton = NSButton(title: "读取模型列表", target: nil, action: nil)
    private let refreshSpinner = NSProgressIndicator()
    private let providerStatus = NSTextField(wrappingLabelWithString: "")
    private let presetHintLabel = NSTextField(wrappingLabelWithString: "")

    private static let acpDetailRows = [2, 3]
    private static let apiDetailRows = [4, 5]
    private static let hintDetailRow = 8

    private var selectedProviderID: String?
    private var fetchTasks: [String: Task<Void, Never>] = [:]
    private var fetchMessages: [String: (text: String, isError: Bool)] = [:]
    /// Set while controls are populated programmatically so editing callbacks don't write back.
    private var isLoading = false

    private init() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 690, height: 650),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "设置"
        window.isReleasedWhenClosed = false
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
        tabView.delegate = self

        modulesTab = NSTabViewItem(identifier: "modules")
        modulesTab.label = "功能与模型"
        modulesTab.view = buildModulesTab()

        connectionsTab = NSTabViewItem(identifier: "connections")
        connectionsTab.label = "服务连接"
        connectionsTab.view = buildConnectionsTab()

        tabView.addTabViewItem(modulesTab)
        tabView.addTabViewItem(connectionsTab)

        let footerNote = NSTextField(labelWithString: "更改会立即自动保存；各模块可混用不同的 ACP Agent 与 OpenAI API。")
        footerNote.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        footerNote.textColor = .secondaryLabelColor
        let reset = NSButton(title: "恢复默认设置", target: self, action: #selector(resetToDefaults(_:)))

        let footer = NSStackView(views: [footerNote, NSView(), reset])
        footer.orientation = .horizontal
        footer.alignment = .centerY

        let content = NSView()
        tabView.translatesAutoresizingMaskIntoConstraints = false
        footer.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(tabView)
        content.addSubview(footer)
        NSLayoutConstraint.activate([
            tabView.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            tabView.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            tabView.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            footer.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 18),
            footer.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -18),
            footer.topAnchor.constraint(equalTo: tabView.bottomAnchor, constant: 10),
            footer.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -14),
        ])
        window?.contentView = content
        window?.setContentSize(content.fittingSize)
    }

    private func buildModulesTab() -> NSView {
        for module in AIModule.allCases {
            let controls = ModuleRowControls(module: module)
            controls.providerPopup.target = self
            controls.providerPopup.action = #selector(moduleProviderChanged(_:))
            controls.providerPopup.widthAnchor.constraint(greaterThanOrEqualToConstant: 240).isActive = true

            controls.modelPopup.target = self
            controls.modelPopup.action = #selector(moduleModelChanged(_:))
            controls.modelPopup.widthAnchor.constraint(greaterThanOrEqualToConstant: 220).isActive = true

            controls.levelPopup.target = self
            controls.levelPopup.action = #selector(moduleLevelChanged(_:))
            controls.levelPopup.widthAnchor.constraint(greaterThanOrEqualToConstant: 110).isActive = true

            controls.refreshButton.bezelStyle = .rounded
            controls.refreshButton.controlSize = .small
            controls.refreshButton.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
            controls.refreshButton.target = self
            controls.refreshButton.action = #selector(refreshModuleCatalog(_:))

            moduleControls[module] = controls
        }

        maxPixelsField.alignment = .right
        maxPixelsField.delegate = self
        maxPixelsField.widthAnchor.constraint(equalToConstant: 70).isActive = true

        let formulaPromptView = makePromptEditor(height: 60)
        formulaPrompt = formulaPromptView.documentView as? NSTextView
        let documentPromptView = makePromptEditor(height: 92)
        documentPrompt = documentPromptView.documentView as? NSTextView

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
        segmentationHint.preferredMaxLayoutWidth = 490

        modulesStatus.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        modulesStatus.textColor = .secondaryLabelColor
        modulesStatus.preferredMaxLayoutWidth = 490

        let empty = NSGridCell.emptyContentView
        let f = moduleControls[.formula]!
        let d = moduleControls[.document]!
        let s = moduleControls[.segmentation]!
        let c = moduleControls[.check]!

        let rows: [[NSView]] = [
            [section("局部转换：公式 → LaTeX"), empty],
            [label("后端："), row(f.providerPopup, f.refreshButton)],
            [label("模型："), row(f.modelPopup, label("思考强度："), f.levelPopup)],
            [label("提示词："), formulaPromptView],
            [section("全局转换：画板 → Markdown"), empty],
            [label("后端："), row(d.providerPopup, d.refreshButton)],
            [label("模型："), row(d.modelPopup, label("思考强度："), d.levelPopup)],
            [label("单张图片最长边："), row(maxPixelsField, NSTextField(labelWithString: "像素"))],
            [label("提示词："), documentPromptView],
            [section("分块识别：识别分块类型 / AI 识别分块（提示词固定）"), empty],
            [label("分块方式："), segmentationPopup],
            [empty, segmentationHint],
            [label("后端："), row(s.providerPopup, s.refreshButton)],
            [label("模型："), row(s.modelPopup, label("思考强度："), s.levelPopup)],
            [section("自动检查（提示词固定）"), empty],
            [label("后端："), row(c.providerPopup, c.refreshButton)],
            [label("模型："), row(c.modelPopup, label("思考强度："), c.levelPopup)],
            [empty, modulesStatus],
        ]

        let grid = NSGridView(views: rows)
        grid.rowSpacing = 6
        grid.columnSpacing = 8
        grid.column(at: 0).xPlacement = .trailing
        grid.rowAlignment = .firstBaseline
        for (index, cells) in rows.enumerated() {
            let row = grid.row(at: index)
            if cells[1] === empty {
                row.mergeCells(in: NSRange(location: 0, length: 2))
                row.topPadding = index == 0 ? 0 : 10
                row.cell(at: 0).xPlacement = .leading
            }
            if cells[1] is NSScrollView { row.rowAlignment = .none; row.yPlacement = .top }
        }

        let container = NSView()
        grid.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(grid)
        NSLayoutConstraint.activate([
            grid.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 16),
            grid.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16),
            grid.topAnchor.constraint(equalTo: container.topAnchor, constant: 12),
            grid.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -12),
        ])
        return container
    }

    private func buildConnectionsTab() -> NSView {
        // Left: provider list + Add / Remove buttons.
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("provider"))
        column.resizingMask = .autoresizingMask
        providerTable.addTableColumn(column)
        providerTable.headerView = nil
        providerTable.rowHeight = 28
        providerTable.allowsEmptySelection = false
        providerTable.allowsMultipleSelection = false
        providerTable.dataSource = self
        providerTable.delegate = self

        let tableScroll = NSScrollView()
        tableScroll.documentView = providerTable
        tableScroll.hasVerticalScroller = true
        tableScroll.borderType = .bezelBorder
        tableScroll.translatesAutoresizingMaskIntoConstraints = false
        tableScroll.widthAnchor.constraint(equalToConstant: 196).isActive = true
        tableScroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 360).isActive = true

        addProviderPopup.addItem(withTitle: "+ 添加…")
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

        removeProviderButton.target = self
        removeProviderButton.action = #selector(removeSelectedProvider(_:))

        let listButtons = NSStackView(views: [addProviderPopup, removeProviderButton])
        listButtons.orientation = .horizontal
        listButtons.spacing = 6

        let leftPane = NSStackView(views: [tableScroll, listButtons])
        leftPane.orientation = .vertical
        leftPane.alignment = .leading
        leftPane.spacing = 8

        // Right: selected provider details.
        nameField.placeholderString = "例如 OpenAI、DeepSeek、Claude Code"
        commandField.placeholderString = "agy / claude-agent-acp / codex-acp / npx"
        argumentsField.placeholderString = "例如 acp 或 -y @agentclientprotocol/claude-agent-acp"
        baseURLField.placeholderString = "https://api.openai.com/v1"
        apiKeyField.placeholderString = "存在钥匙串中；本地服务可留空"
        for field in [nameField, commandField, argumentsField, baseURLField, apiKeyField] {
            field.delegate = self
            field.widthAnchor.constraint(equalToConstant: 260).isActive = true
        }
        kindLabel.textColor = .secondaryLabelColor

        let choose = NSButton(title: "选择…", target: self, action: #selector(chooseCommand(_:)))
        refreshButton.target = self
        refreshButton.action = #selector(refreshSelectedProvider(_:))
        refreshSpinner.style = .spinning
        refreshSpinner.controlSize = .small
        refreshSpinner.isDisplayedWhenStopped = false

        providerStatus.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        providerStatus.preferredMaxLayoutWidth = 330
        presetHintLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        presetHintLabel.textColor = .secondaryLabelColor
        presetHintLabel.preferredMaxLayoutWidth = 330

        let empty = NSGridCell.emptyContentView
        let rows: [[NSView]] = [
            [label("名称："), nameField],
            [label("类型："), kindLabel],
            [label("命令："), row(commandField, choose)],
            [label("参数："), argumentsField],
            [label("Base URL："), baseURLField],
            [label("API Key："), apiKeyField],
            [empty, row(refreshButton, refreshSpinner)],
            [empty, providerStatus],
            [empty, presetHintLabel],
        ]
        detailGrid = NSGridView(views: rows)
        detailGrid.rowSpacing = 8
        detailGrid.columnSpacing = 8
        detailGrid.column(at: 0).xPlacement = .trailing
        detailGrid.rowAlignment = .firstBaseline

        let rightWrapper = NSStackView(views: [detailGrid, NSView()])
        rightWrapper.orientation = .vertical
        rightWrapper.alignment = .leading

        let split = NSStackView(views: [leftPane, rightWrapper])
        split.orientation = .horizontal
        split.alignment = .top
        split.spacing = 16

        let container = NSView()
        split.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(split)
        NSLayoutConstraint.activate([
            split.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 16),
            split.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16),
            split.topAnchor.constraint(equalTo: container.topAnchor, constant: 14),
            split.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -14),
        ])
        return container
    }

    private func section(_ title: String) -> NSTextField {
        let field = NSTextField(labelWithString: title)
        field.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
        return field
    }

    private func label(_ title: String) -> NSTextField {
        NSTextField(labelWithString: title)
    }

    private func row(_ views: NSView...) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.orientation = .horizontal
        stack.spacing = 8
        stack.alignment = .firstBaseline
        return stack
    }

    private func makePromptEditor(height: CGFloat) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.borderType = .bezelBorder
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.widthAnchor.constraint(equalToConstant: 490).isActive = true
        scroll.heightAnchor.constraint(equalToConstant: height).isActive = true
        if let textView = scroll.documentView as? NSTextView {
            textView.isRichText = false
            textView.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
            textView.textContainerInset = NSSize(width: 2, height: 4)
            textView.isAutomaticQuoteSubstitutionEnabled = false
            textView.isAutomaticDashSubstitutionEnabled = false
            textView.isAutomaticTextReplacementEnabled = false
            textView.allowsUndo = true
            textView.delegate = self
        }
        return scroll
    }

    // MARK: - Load & sync controls

    private func loadAll() {
        isLoading = true
        defer { isLoading = false }
        let settings = AISettings.current
        if selectedProviderID == nil || !settings.providers.contains(where: { $0.id == selectedProviderID }) {
            selectedProviderID = settings.providers.first?.id
        }
        loadModulesTab(settings)
        loadConnectionsTab(settings)
    }

    private func loadModulesTab(_ settings: AISettings) {
        maxPixelsField.stringValue = String(settings.maxImagePixels)
        if formulaPrompt.string != settings.formulaPrompt { formulaPrompt.string = settings.formulaPrompt }
        if documentPrompt.string != settings.documentPrompt { documentPrompt.string = settings.documentPrompt }
        loadSegmentationMode()

        for module in AIModule.allCases {
            guard let controls = moduleControls[module] else { continue }
            let route = settings.route(for: module)
            fillProviders(controls.providerPopup, providers: settings.providers, selectedID: route.providerID)
            let provider = settings.provider(id: route.providerID) ?? settings.providers.first
            fillModels(controls.modelPopup, provider: provider, selected: route.model)
            fillLevels(controls.levelPopup, provider: provider, model: route.model, selected: route.thoughtLevel)
            if let provider {
                controls.refreshButton.isEnabled = fetchTasks[provider.id] == nil
            }
        }
        updateModulesStatus()
    }

    private func loadConnectionsTab(_ settings: AISettings) {
        providerTable.reloadData()
        if let id = selectedProviderID, let index = settings.providers.firstIndex(where: { $0.id == id }) {
            providerTable.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
        }
        removeProviderButton.isEnabled = settings.providers.count > 1
        loadProviderDetail(settings)
    }

    private func loadProviderDetail(_ settings: AISettings) {
        guard let provider = selectedProvider(in: settings) else { return }
        nameField.stringValue = provider.name
        kindLabel.stringValue = provider.kind == .acp ? "ACP Agent（本地子进程）" : "OpenAI 兼容 HTTP API"
        commandField.stringValue = provider.command
        argumentsField.stringValue = provider.arguments
        baseURLField.stringValue = provider.baseURL
        loadAPIKey(for: provider)

        for index in Self.acpDetailRows { detailGrid.row(at: index).isHidden = provider.kind != .acp }
        for index in Self.apiDetailRows { detailGrid.row(at: index).isHidden = provider.kind != .openAI }
        if let hint = provider.presetHint {
            presetHintLabel.stringValue = hint
            detailGrid.row(at: Self.hintDetailRow).isHidden = false
        } else {
            presetHintLabel.stringValue = ""
            detailGrid.row(at: Self.hintDetailRow).isHidden = true
        }

        let fetching = fetchTasks[provider.id] != nil
        refreshButton.isEnabled = !fetching
        if fetching { refreshSpinner.startAnimation(nil) } else { refreshSpinner.stopAnimation(nil) }
        showProviderStatus(for: provider)
    }

    /// Reads Keychain only while the user is actually looking at an OpenAI API provider in 「服务连接」.
    private func loadAPIKey(for provider: AIProvider) {
        guard tabView.selectedTabViewItem === connectionsTab,
              provider.kind == .openAI else {
            apiKeyField.stringValue = ""
            return
        }
        let legacyURL = OpenAIConfiguration.normalizedBaseURL(provider.baseURL)
        apiKeyField.stringValue = APIKeychain.key(for: provider.id, legacyBaseURL: legacyURL) ?? ""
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

    private func selectedProvider(in settings: AISettings = AISettings.current) -> AIProvider? {
        selectedProviderID.flatMap { settings.provider(id: $0) } ?? settings.providers.first
    }

    private func fillProviders(_ popup: NSPopUpButton, providers: [AIProvider], selectedID: String) {
        popup.removeAllItems()
        for provider in providers {
            let title = "\(provider.displayName) [\(provider.kindBadge)]"
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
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

    private func showProviderStatus(for provider: AIProvider) {
        if let transient = fetchMessages[provider.id] {
            providerStatus.stringValue = transient.text
            providerStatus.textColor = transient.isError ? .systemRed : .secondaryLabelColor
            return
        }
        let catalog = AISettings.cachedCatalog(for: provider)
        var text = ""
        var isError = false
        switch provider.kind {
        case .acp:
            if let url = ACPAgentConfiguration.locate(provider.command) {
                text = "程序：\(url.path)"
                if let catalog { text += "（已缓存 \(catalog.models.count) 个模型）" }
                if provider.isNPX {
                    text += "\n将通过 npx 运行；首次使用可能需要下载适配器包。"
                }
            } else {
                text = provider.command.trimmingCharacters(in: .whitespaces).isEmpty
                    ? "请填写 agent 程序。"
                    : "找不到「\(provider.command)」。请填写完整路径、点「选择…」，或改用 npx。"
                isError = true
            }
        case .openAI:
            if let url = OpenAIConfiguration.normalizedBaseURL(provider.baseURL) {
                text = "地址：\(url.absoluteString)/chat/completions"
                if let catalog { text += "（已缓存 \(catalog.models.count) 个模型）" }
                if tabView.selectedTabViewItem === connectionsTab, apiKeyField.stringValue.isEmpty {
                    text += "\n未填写 API Key（本地服务通常不需要）。"
                }
            } else {
                text = "请填写有效的 http(s) Base URL，例如 https://api.openai.com/v1。"
                isError = true
            }
        }
        providerStatus.stringValue = text
        providerStatus.textColor = isError ? .systemRed : .secondaryLabelColor
    }

    private func updateModulesStatus(_ message: String? = nil, isError: Bool = false) {
        if let message {
            modulesStatus.stringValue = message
            modulesStatus.textColor = isError ? .systemRed : .secondaryLabelColor
            return
        }
        if !fetchTasks.isEmpty {
            modulesStatus.stringValue = "正在读取模型列表…"
            modulesStatus.textColor = .secondaryLabelColor
        } else {
            modulesStatus.stringValue = "模型列表来自各服务；如未读取可点右侧「读取模型」或选「其他模型…」手动填写。"
            modulesStatus.textColor = .secondaryLabelColor
        }
    }

    // MARK: - Tab delegate

    func tabView(_ tabView: NSTabView, didSelect tabViewItem: NSTabViewItem?) {
        loadAll()
    }

    // MARK: - Table view (providers list)

    func numberOfRows(in tableView: NSTableView) -> Int {
        AISettings.current.providers.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let providers = AISettings.current.providers
        guard providers.indices.contains(row) else { return nil }
        let provider = providers[row]
        let id = NSUserInterfaceItemIdentifier("providerCell")
        let cell = (tableView.makeView(withIdentifier: id, owner: nil) as? NSTableCellView) ?? {
            let cell = NSTableCellView()
            cell.identifier = id
            let name = NSTextField(labelWithString: "")
            name.lineBreakMode = .byTruncatingTail
            name.tag = 1
            let badge = NSTextField(labelWithString: "")
            badge.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
            badge.textColor = .secondaryLabelColor
            badge.setContentHuggingPriority(.required, for: .horizontal)
            badge.setContentCompressionResistancePriority(.required, for: .horizontal)
            badge.tag = 2
            let stack = NSStackView(views: [name, badge])
            stack.orientation = .horizontal
            stack.spacing = 6
            stack.alignment = .centerY
            stack.translatesAutoresizingMaskIntoConstraints = false
            cell.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
                stack.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -6),
                stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            ])
            return cell
        }()
        (cell.viewWithTag(1) as? NSTextField)?.stringValue = provider.displayName
        (cell.viewWithTag(2) as? NSTextField)?.stringValue = provider.kindBadge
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
        moduleControls.values.first {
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
        AISettings.current = settings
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
        AISettings.current = settings
        loadAll()
    }

    @objc private func moduleLevelChanged(_ sender: NSPopUpButton) {
        guard !isLoading, let module = module(for: sender) else { return }
        var settings = AISettings.current
        var route = settings.route(for: module)
        route.thoughtLevel = value(of: sender)
        settings.setRoute(route, for: module)
        AISettings.current = settings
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
            AISettings.current = updated
            self.loadAll()
        }
    }

    @objc private func segmentationChanged(_ sender: NSPopUpButton) {
        if let raw = sender.selectedItem?.representedObject as? String, let mode = SegmentationMode(rawValue: raw) {
            LayoutSettings.segmentationMode = mode
        }
        loadSegmentationMode()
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
        AISettings.current = settings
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
        AISettings.current = settings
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
        AISettings.current = settings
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
        AISettings.current = settings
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
                AISettings.current = settings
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
        for task in fetchTasks.values { task.cancel() }
        fetchTasks.removeAll()
        fetchMessages.removeAll()
        selectedProviderID = nil
        AISettings.reset()
        LayoutSettings.segmentationMode = .geometric
        loadAll()
        prefetchMissingLocalACPCatalogs()
    }

    // MARK: - Text field & text view editing

    func controlTextDidChange(_ notification: Notification) {
        guard !isLoading, let field = notification.object as? NSTextField else { return }
        if field === apiKeyField {
            if let provider = selectedProvider(), provider.kind == .openAI {
                let key = apiKeyField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                APIKeychain.setKey(key, for: provider.id, label: provider.displayName)
                fetchMessages.removeValue(forKey: provider.id)
                showProviderStatus(for: provider)
            }
            return
        }
        if field === maxPixelsField {
            var settings = AISettings.current
            if let pixels = Int(maxPixelsField.stringValue.trimmingCharacters(in: .whitespaces)) {
                settings.maxImagePixels = min(max(pixels, AISettings.maxImagePixelsRange.lowerBound),
                                              AISettings.maxImagePixelsRange.upperBound)
                AISettings.current = settings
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
        }
        AISettings.current = settings
        let provider = settings.providers[i]
        isLoading = true
        if field === nameField {
            providerTable.reloadData(forRowIndexes: IndexSet(integer: i), columnIndexes: IndexSet(integer: 0))
            for module in AIModule.allCases {
                if let controls = moduleControls[module] {
                    fillProviders(controls.providerPopup, providers: settings.providers,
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
        } else if field === commandField || field === argumentsField || field === baseURLField {
            loadAll()
        }
    }

    func textDidChange(_ notification: Notification) {
        guard !isLoading else { return }
        var settings = AISettings.current
        settings.formulaPrompt = formulaPrompt.string
        settings.documentPrompt = documentPrompt.string
        AISettings.current = settings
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
            fetchMessages[provider.id] = (error.localizedDescription, true)
            updateModulesStatus("读取「\(provider.displayName)」失败：\(error.localizedDescription)", isError: true)
            if selectedProviderID == provider.id { showProviderStatus(for: provider) }
            return
        }

        let progressText = provider.kind == .openAI ? "正在读取模型列表…" : "正在启动 agent 并读取模型列表…"
        fetchMessages[provider.id] = (progressText, false)
        updateModulesStatus("正在读取「\(provider.displayName)」模型列表…")
        loadAll()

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
                    self.fetchMessages[provider.id] = (msg, false)
                    self.updateModulesStatus("「\(provider.displayName)」：\(msg)")
                } else {
                    self.fetchMessages.removeValue(forKey: provider.id)
                    self.updateModulesStatus("已更新「\(provider.displayName)」的模型列表（\(catalog.models.count) 个模型）。")
                }
            case .failure(let error):
                let suffix = provider.kind == .openAI ? "\n也可以用「其他模型…」直接填写模型名。" : ""
                self.fetchMessages[provider.id] = ("读取失败：\(error.localizedDescription)\(suffix)", true)
                self.updateModulesStatus("读取「\(provider.displayName)」失败：\(error.localizedDescription)", isError: true)
            }
            self.loadAll()
        }
    }
}
