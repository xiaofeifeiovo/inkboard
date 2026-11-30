import Foundation

// MARK: - AI transcription
//
// Three requests, all made of images of the board:
//   • 局部转换: one formula image → LaTeX (copied to the clipboard by the app)
//   • 全局转换: the board as page images (see PageAssembler) → Markdown (saved by the app)
//   • 识别分块类型: page images with every line / drawing tagged → their types (see BlockLabeling)
// `AITranscriber` sends them to the backend chosen in 设置: an ACP agent (Antigravity by default,
// see ACP.swift) or an OpenAI-compatible API (see OpenAICompatible.swift).

/// Each AI-powered feature can independently pick its backend (an ACP agent or an OpenAI-compatible
/// API), model and thinking level.
public enum AIModule: String, CaseIterable {
    /// 局部转换: formula crop → LaTeX.
    case formula
    /// 全局转换: board pages → Markdown.
    case document
    /// 识别分块类型 / AI 识别分块.
    case segmentation
    /// 自动检查.
    case check
}

public protocol HandwritingTranscriber: AnyObject {
    /// Starts the backend for `module` ahead of a request (e.g. when the formula box tool is picked).
    func prepare(for module: AIModule)
    /// Returns LaTeX (no `$` delimiters) for a handwritten formula.
    func transcribeFormula(_ image: InkImage) async throws -> String
    /// Returns Markdown for the pages of a board, given in reading order.
    func transcribeDocument(_ pages: [InkImage]) async throws -> String
    /// Returns the types of the request's units, keyed like `Board.labels`.
    func labelBlocks(_ request: BlockLabeling.Request) async throws -> [Set<UUID>: InkBlock.Kind]
    /// AI segmentation (分块方式「AI 辅助」): the request's units grouped into blocks, with kinds.
    func segmentBlocks(_ request: BlockLabeling.Request) async throws -> [BlockGroup]
}

public extension HandwritingTranscriber {
    func prepare() { prepare(for: .formula) }
}

/// Model and prompt for one kind of request.
public struct TranscriptionProfile: Equatable {
    /// Model name; empty uses the backend's default (an ACP agent has one, an API doesn't).
    public var model: String
    /// Thinking level; empty, or a level the model doesn't offer, uses the default.
    public var thoughtLevel: String
    public var prompt: String

    public init(model: String, thoughtLevel: String, prompt: String) {
        self.model = model
        self.thoughtLevel = thoughtLevel
        self.prompt = prompt
    }
}

/// Where requests go.
public enum AIBackendConfiguration: Equatable, Hashable {
    case acp(ACPAgentConfiguration)
    case openAI(OpenAIConfiguration)
}

/// A resolved backend + model + thinking level + prompt for one module.
public struct ModuleBackendProfile: Equatable {
    public var backend: AIBackendConfiguration
    public var model: String
    public var thoughtLevel: String
    public var prompt: String

    public init(backend: AIBackendConfiguration, model: String, thoughtLevel: String, prompt: String = "") {
        self.backend = backend
        self.model = model
        self.thoughtLevel = thoughtLevel
        self.prompt = prompt
    }
}

public struct AITranscriberSettings: Equatable {
    public var formula: ModuleBackendProfile
    public var document: ModuleBackendProfile
    public var segmentation: ModuleBackendProfile
    public var check: ModuleBackendProfile

    public init(formula: ModuleBackendProfile, document: ModuleBackendProfile,
                segmentation: ModuleBackendProfile? = nil, check: ModuleBackendProfile? = nil) {
        self.formula = formula
        self.document = document
        self.segmentation = segmentation ?? document
        self.check = check ?? document
    }

    /// Convenience when every module shares one backend.
    public init(backend: AIBackendConfiguration, formula: TranscriptionProfile, document: TranscriptionProfile,
                segmentation: TranscriptionProfile? = nil, check: TranscriptionProfile? = nil) {
        let doc = ModuleBackendProfile(backend: backend, model: document.model, thoughtLevel: document.thoughtLevel, prompt: document.prompt)
        self.formula = ModuleBackendProfile(backend: backend, model: formula.model, thoughtLevel: formula.thoughtLevel, prompt: formula.prompt)
        self.document = doc
        self.segmentation = segmentation.map {
            ModuleBackendProfile(backend: backend, model: $0.model, thoughtLevel: $0.thoughtLevel, prompt: $0.prompt)
        } ?? doc
        self.check = check.map {
            ModuleBackendProfile(backend: backend, model: $0.model, thoughtLevel: $0.thoughtLevel, prompt: $0.prompt)
        } ?? doc
    }

    public func profile(for module: AIModule) -> ModuleBackendProfile {
        switch module {
        case .formula: return formula
        case .document: return document
        case .segmentation: return segmentation
        case .check: return check
        }
    }
}

/// Sends transcription and auto-check requests to each module's configured backend. Settings are
/// resolved per request; backends are pooled by `AIBackendConfiguration`, so different modules can
/// use different ACP agents and OpenAI-compatible APIs concurrently without restarting one another.
public final class AITranscriber: HandwritingTranscriber, @unchecked Sendable {
    private let resolve: (AIModule) throws -> ModuleBackendProfile
    private let documentPromptProvider: () throws -> String
    private let makeBackend: (AIBackendConfiguration) -> ModelBackend
    private let lock = NSLock()
    private var pool: [AIBackendConfiguration: ModelBackend] = [:]

    /// Per-module resolver (used by the app so a misconfigured module doesn't block other modules).
    public init(resolve: @escaping (AIModule) throws -> ModuleBackendProfile,
                documentPrompt: @escaping () throws -> String,
                makeBackend: @escaping (AIBackendConfiguration) -> ModelBackend = AITranscriber.defaultBackend) {
        self.resolve = resolve
        self.documentPromptProvider = documentPrompt
        self.makeBackend = makeBackend
    }

    /// Single-snapshot initializer (convenient for tests).
    public convenience init(settings: @escaping () throws -> AITranscriberSettings,
                            makeBackend: @escaping (AIBackendConfiguration) -> ModelBackend = AITranscriber.defaultBackend) {
        self.init(
            resolve: { module in try settings().profile(for: module) },
            documentPrompt: { try settings().document.prompt },
            makeBackend: makeBackend)
    }

    public static func defaultBackend(_ configuration: AIBackendConfiguration) -> ModelBackend {
        switch configuration {
        case .acp(let agent): return ACPAgent(configuration: agent)
        case .openAI(let api): return OpenAICompatibleBackend(configuration: api)
        }
    }

    public func prepare(for module: AIModule) {
        guard let profile = try? resolve(module) else { return }
        backend(for: profile.backend).prepare()
    }

    public func transcribeFormula(_ image: InkImage) async throws -> String {
        let profile = try resolve(.formula)
        let reply = try await backend(for: profile.backend).send(
            [.text(profile.prompt), .png(image.pngData)],
            model: profile.model, thoughtLevel: profile.thoughtLevel)
        return TranscriptCleanup.latex(reply)
    }

    public func transcribeDocument(_ pages: [InkImage]) async throws -> String {
        let profile = try resolve(.document)
        var parts: [PromptPart] = [.text(profile.prompt)]
        for (i, page) in pages.enumerated() {
            parts.append(.text("第 \(i + 1)/\(pages.count) 页："))
            parts.append(.png(page.pngData))
        }
        let reply = try await backend(for: profile.backend).send(
            parts, model: profile.model, thoughtLevel: profile.thoughtLevel)
        return TranscriptCleanup.markdown(reply)
    }

    public func labelBlocks(_ request: BlockLabeling.Request) async throws -> [Set<UUID>: InkBlock.Kind] {
        let profile = try resolve(.segmentation)
        let reply = try await backend(for: profile.backend).send(
            request.parts, model: profile.model, thoughtLevel: profile.thoughtLevel)
        return try BlockLabeling.parse(reply, units: request.units)
    }

    public func segmentBlocks(_ request: BlockLabeling.Request) async throws -> [BlockGroup] {
        let profile = try resolve(.segmentation)
        let reply = try await backend(for: profile.backend).send(
            BlockSegmentation.parts(request), model: profile.model, thoughtLevel: profile.thoughtLevel)
        return try BlockSegmentation.parse(reply, units: request.units)
    }

    /// Models (and their thinking levels) offered by the backend in `configuration`.
    public func modelCatalog(for configuration: AIBackendConfiguration) async throws -> ACPModelCatalog {
        try await backend(for: configuration).modelCatalog()
    }

    /// Shuts down cached ACP backends that are no longer referenced by any configured provider
    /// (without touching OpenAI configurations, avoiding unnecessary Keychain reads).
    public func pruneACPBackends(keeping active: Set<ACPAgentConfiguration>) {
        let removed: [ModelBackend] = lock.sync {
            var dead: [ModelBackend] = []
            for (config, backend) in pool {
                if case .acp(let agent) = config, !active.contains(agent) {
                    dead.append(backend)
                    pool.removeValue(forKey: config)
                }
            }
            return dead
        }
        removed.forEach { $0.shutdown() }
    }

    /// Stops all pooled backends (at app exit).
    public func shutdown() {
        let all = lock.sync { () -> [ModelBackend] in
            defer { pool.removeAll() }
            return Array(pool.values)
        }
        all.forEach { $0.shutdown() }
    }

    private func backend(for configuration: AIBackendConfiguration) -> ModelBackend {
        lock.sync {
            if let existing = pool[configuration] { return existing }
            let created = makeBackend(configuration)
            pool[configuration] = created
            return created
        }
    }
}

// MARK: - 自动检查

extension AITranscriber: AutoCheckService {
    public func prepare() {
        prepare(for: .check)
    }

    public func openCheckConversation() async throws -> ModelConversation {
        let profile = try resolve(.check)
        return try await backend(for: profile.backend).openConversation(model: profile.model, thoughtLevel: profile.thoughtLevel)
    }

    public func sendCheckRequest(_ parts: [PromptPart]) async throws -> String {
        let profile = try resolve(.check)
        return try await backend(for: profile.backend).send(parts, model: profile.model, thoughtLevel: profile.thoughtLevel)
    }

    public func documentPrompt() throws -> String {
        try documentPromptProvider()
    }
}

/// Strips the wrapping models tend to add despite being asked not to.
public enum TranscriptCleanup {
    /// Removes code fences and math delimiters around a LaTeX answer.
    public static func latex(_ reply: String) -> String {
        var s = unfence(reply.trimmingCharacters(in: .whitespacesAndNewlines))
        for (open, close) in [("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)"), ("$", "$")] {
            guard s.count > open.count + close.count, s.hasPrefix(open), s.hasSuffix(close) else { continue }
            let inner = String(s.dropFirst(open.count).dropLast(close.count))
            if !inner.contains(open), !inner.contains(close) {   // "$a$ + $b$" is not one wrapped formula
                s = inner.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            break
        }
        return s
    }

    /// Removes a code fence around the whole Markdown answer; ends with one newline.
    public static func markdown(_ reply: String) -> String {
        unfence(reply.trimmingCharacters(in: .whitespacesAndNewlines)) + "\n"
    }

    /// "```lang\n…\n```" → "…" when the fence wraps the entire text.
    private static func unfence(_ s: String) -> String {
        guard s.hasPrefix("```"), s.hasSuffix("```"), s.count >= 6,
              let firstNewline = s.firstIndex(of: "\n") else { return s }
        let body = s[s.index(after: firstNewline)...].dropLast(3)
        guard !body.contains("\n```") else { return s }   // several blocks, not a wrapper
        return body.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
