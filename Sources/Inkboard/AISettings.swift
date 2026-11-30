import Foundation
import InkboardCore

/// One configured AI backend connection: either an ACP agent or an OpenAI-compatible HTTP API.
struct AIProvider: Codable, Equatable, Identifiable {
    enum Kind: String, Codable {
        /// An agent run as a subprocess and spoken to over ACP.
        case acp
        /// An OpenAI-compatible HTTP API (base URL + API key in Keychain).
        case openAI
    }

    var id: String
    var name: String
    var kind: Kind
    /// ACP agent command (executable name in PATH or absolute path).
    var command: String
    /// ACP agent arguments (space-separated, quotes supported).
    var arguments: String
    /// OpenAI-compatible API Base URL (e.g. https://api.openai.com/v1).
    var baseURL: String

    static let antigravityID = "acp.antigravity"
    static let claudeCodeID = "acp.claude-code"
    static let codexID = "acp.codex"
    static let defaultOpenAIID = "api.openai"

    /// Cache key for this provider's model catalog (changes if command/arguments or base URL changes).
    var catalogSource: String {
        switch kind {
        case .acp:
            let cmd = command.trimmingCharacters(in: .whitespaces)
            let args = arguments.trimmingCharacters(in: .whitespaces)
            return args.isEmpty ? "acp:\(cmd)" : "acp:\(cmd) \(args)"
        case .openAI:
            let normalized = OpenAIConfiguration.normalizedBaseURL(baseURL)?.absoluteString
                ?? baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            return "api:\(normalized)"
        }
    }

    /// True when the command invokes `npx`; Settings avoids auto-fetching catalogs on selection so it
    /// doesn't download npm packages unexpectedly.
    var isNPX: Bool {
        kind == .acp && URL(fileURLWithPath: command.trimmingCharacters(in: .whitespaces)).lastPathComponent == "npx"
    }

    var kindBadge: String { kind == .acp ? "ACP" : "API" }

    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? (kind == .acp ? "未命名 ACP" : "未命名 API") : trimmed
    }

    /// Setup hint shown for built-in ACP presets.
    var presetHint: String? {
        switch id {
        case Self.antigravityID:
            return "Antigravity ACP（agy acp）；首次使用前请在终端运行 agy acp --login。"
        case Self.claudeCodeID:
            return "官方适配器：@agentclientprotocol/claude-agent-acp（建议全局安装 npm i -g @agentclientprotocol/claude-agent-acp 以加快启动；首次使用前请在终端运行 claude 完成登录）。"
        case Self.codexID:
            return "官方适配器：@agentclientprotocol/codex-acp（建议全局安装 npm i -g @agentclientprotocol/codex-acp 以加快启动；首次使用前请在终端运行 codex login 完成登录）。"
        default:
            return nil
        }
    }

    static func defaultProviders() -> [AIProvider] {
        let claudeCommand: String
        let claudeArgs: String
        if ACPAgentConfiguration.locate("claude-agent-acp") != nil {
            claudeCommand = "claude-agent-acp"; claudeArgs = ""
        } else if ACPAgentConfiguration.locate("claude-code-acp") != nil {
            claudeCommand = "claude-code-acp"; claudeArgs = ""
        } else {
            claudeCommand = "npx"; claudeArgs = "-y @agentclientprotocol/claude-agent-acp"
        }

        let codexCommand: String
        let codexArgs: String
        if ACPAgentConfiguration.locate("codex-acp") != nil {
            codexCommand = "codex-acp"; codexArgs = ""
        } else {
            codexCommand = "npx"; codexArgs = "-y @agentclientprotocol/codex-acp"
        }

        return [
            AIProvider(id: antigravityID, name: "Antigravity (ACP)", kind: .acp,
                       command: "agy", arguments: "acp", baseURL: ""),
            AIProvider(id: claudeCodeID, name: "Claude Code (ACP)", kind: .acp,
                       command: claudeCommand, arguments: claudeArgs, baseURL: ""),
            AIProvider(id: codexID, name: "Codex (ACP)", kind: .acp,
                       command: codexCommand, arguments: codexArgs, baseURL: ""),
            AIProvider(id: defaultOpenAIID, name: "OpenAI 兼容 API", kind: .openAI,
                       command: "", arguments: "", baseURL: "https://api.openai.com/v1"),
        ]
    }
}

/// Which provider, model and thinking level one AI module uses.
struct AIModuleRoute: Codable, Equatable {
    var providerID: String
    var model: String
    var thoughtLevel: String
}

/// AI settings (「设置」window), stored in UserDefaults under "ai.v2.*" (API keys live in Keychain,
/// see APIKeychain). Migrates legacy single-backend "ai.*" keys transparently on first read.
struct AISettings: Codable, Equatable {
    var providers: [AIProvider] = AIProvider.defaultProviders()
    var formula = AIModuleRoute(providerID: AIProvider.antigravityID, model: "gemini-3.8-flash", thoughtLevel: "low")
    var document = AIModuleRoute(providerID: AIProvider.antigravityID, model: "gemini-4-neon", thoughtLevel: "medium")
    var segmentation = AIModuleRoute(providerID: AIProvider.antigravityID, model: "gemini-4-neon", thoughtLevel: "medium")
    var check = AIModuleRoute(providerID: AIProvider.antigravityID, model: "gemini-4-neon", thoughtLevel: "medium")
    var formulaPrompt = AISettings.defaultFormulaPrompt
    var documentPrompt = AISettings.defaultDocumentPrompt
    /// Longest side of each page image sent by 全局转换.
    var maxImagePixels = 2000

    static let maxImagePixelsRange = 800...4000

    /// How 全局转换 packs blocks into page images: pages are rendered at no less than 1 pixel per
    /// canvas unit, so the longest page side in canvas units is the pixel limit.
    var pageOptions: PageAssembler.Options {
        var options = PageAssembler.Options()
        options.maxSide = CGFloat(maxImagePixels)
        return options
    }
    /// Formula crops are small; this only caps a huge box.
    static let formulaMaxPixels: CGFloat = 1600

    static let defaultFormulaPrompt = """
        图片里是一个手写的数学公式。请只输出它的 LaTeX 代码：不要加 $、$$、\\[ \\] 之类的定界符，不要用代码块包起来，也不要任何解释。公式有多行时用 aligned 环境。不要调用任何工具。
        """

    static let defaultDocumentPrompt = """
        这些图片是同一份手写笔记，按阅读顺序分成了几页（很长的段落偶尔会跨页）。请把全部内容整理成一份 Markdown 文档：
        - 忠实保留原文的语言和内容，不要补充或删减观点；
        - 按内容的结构使用标题、列表、表格；
        - 数学公式写成 LaTeX，行内用 $…$，独立成行的用 $$…$$；
        - 看不清的字写成 [?]；图形或草图用一句话描述，写成「> 图：…」；
        - 笔记里可能贴有截图或照片（上面可能有手写批注），同样用一句话概括它和批注的要点，写成「> 图：…」，不要逐字抄录截图里的文字。
        只输出 Markdown 正文，不要用代码块包起来，也不要额外说明。不要调用任何工具。
        """

    static let didChange = Notification.Name("InkboardAISettingsDidChange")

    private static let configKey = "ai.v2.config"
    private static let catalogsKey = "ai.v2.modelCatalogs"

    // Legacy single-backend keys (for one-time migration and reset cleanup).
    private static let legacyKeys = [
        "ai.backend", "ai.command", "ai.arguments",
        "ai.formula.model", "ai.formula.thoughtLevel", "ai.formula.prompt",
        "ai.document.model", "ai.document.thoughtLevel", "ai.document.prompt", "ai.document.maxImagePixels",
        "ai.api.baseURL", "ai.api.formula.model", "ai.api.formula.thoughtLevel",
        "ai.api.document.model", "ai.api.document.thoughtLevel",
        "ai.check.model", "ai.check.thoughtLevel", "ai.api.check.model", "ai.api.check.thoughtLevel",
        "ai.modelCatalog",
    ]

    static var current: AISettings {
        get {
            let defaults = UserDefaults.standard
            if let data = defaults.data(forKey: configKey),
               var decoded = try? JSONDecoder().decode(AISettings.self, from: data) {
                if decoded.providers.isEmpty { decoded.providers = AIProvider.defaultProviders() }
                decoded.repairOrphanedRoutes()
                return decoded
            }
            return migrateLegacy(from: defaults)
        }
        set {
            var sanitized = newValue
            if sanitized.providers.isEmpty { sanitized.providers = AIProvider.defaultProviders() }
            sanitized.repairOrphanedRoutes()
            guard sanitized != current else { return }
            if let data = try? JSONEncoder().encode(sanitized) {
                UserDefaults.standard.set(data, forKey: configKey)
            }
            NotificationCenter.default.post(name: didChange, object: nil)
        }
    }

    static func reset() {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: configKey)
        for key in legacyKeys { defaults.removeObject(forKey: key) }
        NotificationCenter.default.post(name: didChange, object: nil)
    }

    /// Migrates pre-v2 UserDefaults settings into the multi-provider / per-module format.
    private static func migrateLegacy(from defaults: UserDefaults) -> AISettings {
        var settings = AISettings()
        let hasLegacy = legacyKeys.contains { defaults.object(forKey: $0) != nil }
        guard hasLegacy else { return settings }

        let oldBackend = defaults.string(forKey: "ai.backend") ?? "acp"
        let oldCommand = defaults.string(forKey: "ai.command") ?? "agy"
        let oldArguments = defaults.string(forKey: "ai.arguments") ?? "acp"
        let oldBaseURL = defaults.string(forKey: "ai.api.baseURL") ?? "https://api.openai.com/v1"

        var acpProviderID = AIProvider.antigravityID
        if oldCommand != "agy" || oldArguments != "acp" {
            let custom = AIProvider(id: "acp.migrated", name: "自定义 ACP", kind: .acp,
                                    command: oldCommand, arguments: oldArguments, baseURL: "")
            settings.providers.insert(custom, at: 0)
            acpProviderID = custom.id
        }
        if let apiIndex = settings.providers.firstIndex(where: { $0.id == AIProvider.defaultOpenAIID }) {
            settings.providers[apiIndex].baseURL = oldBaseURL
        }

        let isAPI = oldBackend == "openAI"
        let activeProvider = isAPI ? AIProvider.defaultOpenAIID : acpProviderID
        let formulaModel = defaults.string(forKey: isAPI ? "ai.api.formula.model" : "ai.formula.model")
            ?? (isAPI ? "" : settings.formula.model)
        let formulaLevel = defaults.string(forKey: isAPI ? "ai.api.formula.thoughtLevel" : "ai.formula.thoughtLevel")
            ?? (isAPI ? "" : settings.formula.thoughtLevel)
        let documentModel = defaults.string(forKey: isAPI ? "ai.api.document.model" : "ai.document.model")
            ?? (isAPI ? "" : settings.document.model)
        let documentLevel = defaults.string(forKey: isAPI ? "ai.api.document.thoughtLevel" : "ai.document.thoughtLevel")
            ?? (isAPI ? "" : settings.document.thoughtLevel)
        let rawCheckModel = defaults.string(forKey: isAPI ? "ai.api.check.model" : "ai.check.model") ?? ""
        let rawCheckLevel = defaults.string(forKey: isAPI ? "ai.api.check.thoughtLevel" : "ai.check.thoughtLevel") ?? ""

        settings.formula = AIModuleRoute(providerID: activeProvider, model: formulaModel, thoughtLevel: formulaLevel)
        settings.document = AIModuleRoute(providerID: activeProvider, model: documentModel, thoughtLevel: documentLevel)
        settings.segmentation = AIModuleRoute(providerID: activeProvider, model: documentModel, thoughtLevel: documentLevel)
        settings.check = AIModuleRoute(
            providerID: activeProvider,
            model: rawCheckModel.isEmpty ? documentModel : rawCheckModel,
            thoughtLevel: rawCheckModel.isEmpty ? documentLevel : rawCheckLevel)

        if let prompt = defaults.string(forKey: "ai.formula.prompt") { settings.formulaPrompt = prompt }
        if let prompt = defaults.string(forKey: "ai.document.prompt") { settings.documentPrompt = prompt }
        if defaults.object(forKey: "ai.document.maxImagePixels") != nil {
            settings.maxImagePixels = min(max(defaults.integer(forKey: "ai.document.maxImagePixels"),
                                              maxImagePixelsRange.lowerBound),
                                          maxImagePixelsRange.upperBound)
        }
        return settings
    }

    private mutating func repairOrphanedRoutes() {
        guard let fallbackID = providers.first?.id else { return }
        let validIDs = Set(providers.map(\.id))
        if !validIDs.contains(formula.providerID) { formula.providerID = fallbackID }
        if !validIDs.contains(document.providerID) { document.providerID = fallbackID }
        if !validIDs.contains(segmentation.providerID) { segmentation.providerID = fallbackID }
        if !validIDs.contains(check.providerID) { check.providerID = fallbackID }
    }

    // MARK: - Per-provider model catalog cache

    static func cachedCatalog(for provider: AIProvider) -> ACPModelCatalog? {
        allCachedCatalogs()[provider.catalogSource]
    }

    static func setCachedCatalog(_ catalog: ACPModelCatalog, for provider: AIProvider) {
        var all = allCachedCatalogs()
        all[provider.catalogSource] = catalog
        if let data = try? JSONEncoder().encode(all) {
            UserDefaults.standard.set(data, forKey: catalogsKey)
        }
    }

    private static func allCachedCatalogs() -> [String: ACPModelCatalog] {
        guard let data = UserDefaults.standard.data(forKey: catalogsKey),
              let dict = try? JSONDecoder().decode([String: ACPModelCatalog].self, from: data) else { return [:] }
        return dict
    }

    // MARK: - Queries & resolution

    /// Scratch folder used as the agent session's working directory.
    static let workingDirectory = FileManager.default.temporaryDirectory
        .appendingPathComponent("Inkboard-ACP", isDirectory: true)

    func provider(id: String) -> AIProvider? {
        providers.first { $0.id == id }
    }

    func route(for module: AIModule) -> AIModuleRoute {
        switch module {
        case .formula: return formula
        case .document: return document
        case .segmentation: return segmentation
        case .check: return check
        }
    }

    mutating func setRoute(_ route: AIModuleRoute, for module: AIModule) {
        switch module {
        case .formula: formula = route
        case .document: document = route
        case .segmentation: segmentation = route
        case .check: check = route
        }
    }

    func prompt(for module: AIModule) -> String {
        switch module {
        case .formula: return formulaPrompt
        case .document: return documentPrompt
        case .segmentation, .check: return ""
        }
    }

    /// Changes when a 自动检查 conversation can't go on: another backend, agent, API, model or
    /// thinking level for the 自动检查 module.
    var checkSignature: String {
        let source = provider(id: check.providerID)?.catalogSource ?? check.providerID
        return [check.providerID, source, check.model, check.thoughtLevel].joined(separator: "\n")
    }

    func agentConfiguration(for provider: AIProvider) throws -> ACPAgentConfiguration {
        guard let executable = ACPAgentConfiguration.locate(provider.command) else {
            throw AISettingsError.agentNotFound(name: provider.displayName, command: provider.command)
        }
        var environment = ProcessInfo.processInfo.environment
        // Apps started from Finder get a minimal PATH; agents written in Node need theirs.
        environment["PATH"] = ACPAgentConfiguration.searchPath().joined(separator: ":")
        return ACPAgentConfiguration(executable: executable,
                                     arguments: ACPAgentConfiguration.splitArguments(provider.arguments),
                                     environment: environment,
                                     workingDirectory: Self.workingDirectory)
    }

    /// Resolves one provider into a `AIBackendConfiguration`. Reads Keychain only for OpenAI APIs.
    func backendConfiguration(for provider: AIProvider) throws -> AIBackendConfiguration {
        switch provider.kind {
        case .acp:
            return .acp(try agentConfiguration(for: provider))
        case .openAI:
            guard let url = OpenAIConfiguration.normalizedBaseURL(provider.baseURL) else {
                throw AISettingsError.invalidBaseURL(name: provider.displayName, url: provider.baseURL)
            }
            let key = APIKeychain.key(for: provider.id, legacyBaseURL: url) ?? ""
            return .openAI(OpenAIConfiguration(baseURL: url, apiKey: key))
        }
    }

    /// Resolves one module's backend, model, thinking level and prompt on demand.
    func moduleProfile(for module: AIModule) throws -> ModuleBackendProfile {
        let route = route(for: module)
        guard let provider = provider(id: route.providerID) ?? providers.first else {
            throw AISettingsError.missingProvider
        }
        return ModuleBackendProfile(
            backend: try backendConfiguration(for: provider),
            model: route.model,
            thoughtLevel: route.thoughtLevel,
            prompt: prompt(for: module))
    }

    /// All currently valid ACP configurations across configured providers (never touches Keychain).
    func activeACPConfigurations() -> Set<ACPAgentConfiguration> {
        var configs: Set<ACPAgentConfiguration> = []
        for provider in providers where provider.kind == .acp {
            if let config = try? agentConfiguration(for: provider) { configs.insert(config) }
        }
        return configs
    }
}

enum AISettingsError: LocalizedError {
    case missingProvider
    case agentNotFound(name: String, command: String)
    case invalidBaseURL(name: String, url: String)

    var errorDescription: String? {
        switch self {
        case .missingProvider:
            return "还没有配置可用的 AI 服务。请在「设置」（⌘,）中添加。"
        case let .agentNotFound(name, command):
            let trimmed = command.trimmingCharacters(in: .whitespaces)
            return trimmed.isEmpty
                ? "「\(name)」还没有设置 agent 程序。请在「设置」（⌘,）中填写。"
                : "找不到「\(name)」的 agent 程序「\(trimmed)」。请在「设置」（⌘,）中填写完整路径。"
        case let .invalidBaseURL(name, url):
            let value = url.trimmingCharacters(in: .whitespaces)
            return value.isEmpty
                ? "「\(name)」还没有填写 API 的 Base URL。请在「设置」（⌘,）中填写，例如 https://api.openai.com/v1。"
                : "「\(name)」的 Base URL「\(value)」不是有效的 http(s) 地址。请在「设置」（⌘,）中修改。"
        }
    }
}

/// 自动重新检查 (a global preference, like 显示点格; off by default, since every re-check rebuilds
/// the page's context). On: a block edited since its check is re-checked by itself once the edit is
/// finished, i.e. when writing goes on in another block (`AutoChecker.autoRecheck`). Toggled from
/// 转换 and the 自动检查 menu; every window follows `didChange`.
enum AutoRecheckSetting {
    static let key = "ai.check.autoRecheck"
    static let didChange = Notification.Name("InkboardAutoRecheckDidChange")
    static let title = "自动重新检查改过的块"

    static var isOn: Bool {
        get { UserDefaults.standard.bool(forKey: key) }
        set {
            guard newValue != isOn else { return }
            UserDefaults.standard.set(newValue, forKey: key)
            NotificationCenter.default.post(name: didChange, object: nil)
        }
    }
}
