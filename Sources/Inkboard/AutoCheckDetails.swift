import AppKit
@preconcurrency import WebKit
import InkboardCore

/// 详情 of a 自动检查 box: each issue (severity, summary, detail, related blocks) and what the AI
/// read, so the user can tell a misread from a real mistake. Shown in an NSPopover. The text is
/// HTML in a WKWebView so the LaTeX in it renders as native MathML (`LatexMathML`); it can be
/// selected and copied. A footer holds 忽视, which hides the box.
final class AutoCheckDetailsViewController: NSViewController, WKNavigationDelegate {
    private let check: BlockCheck
    private let onDismiss: (() -> Void)?
    private var webView: WKWebView!

    init(check: BlockCheck, onDismiss: (() -> Void)? = nil) {
        self.check = check
        self.onDismiss = onDismiss
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    private static let width: CGFloat = 420
    private static let maxContentHeight: CGFloat = 420
    private static let minContentHeight: CGFloat = 80
    private static let footerHeight: CGFloat = 40

    private var footerHeight: CGFloat { onDismiss == nil ? 0 : Self.footerHeight + 1 }   // + divider

    override func loadView() {
        let contentHeight = Self.estimatedHeight(for: check)
        let container = NSView(frame: NSRect(x: 0, y: 0, width: Self.width, height: contentHeight + footerHeight))

        let configuration = WKWebViewConfiguration()
        configuration.suppressesIncrementalRendering = true
        let webView = DetailsWebView(frame: NSRect(x: 0, y: 0, width: Self.width, height: contentHeight), configuration: configuration)
        webView.setValue(false, forKey: "drawsBackground")   // sit on the popover's material
        webView.navigationDelegate = self
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(webView)
        self.webView = webView

        var constraints = [
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ]
        if onDismiss != nil {
            let divider = NSBox()
            divider.boxType = .separator
            divider.translatesAutoresizingMaskIntoConstraints = false
            let footer = NSView()
            footer.translatesAutoresizingMaskIntoConstraints = false
            let dismiss = NSButton(title: "忽视", target: self, action: #selector(dismissIssue(_:)))
            dismiss.bezelStyle = .rounded
            dismiss.controlSize = .regular
            dismiss.toolTip = "不再在画布上显示这个块的框"
            dismiss.translatesAutoresizingMaskIntoConstraints = false
            footer.addSubview(dismiss)
            container.addSubview(divider)
            container.addSubview(footer)
            constraints += [
                divider.topAnchor.constraint(equalTo: webView.bottomAnchor),
                divider.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                divider.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                footer.topAnchor.constraint(equalTo: divider.bottomAnchor),
                footer.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                footer.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                footer.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                footer.heightAnchor.constraint(equalToConstant: Self.footerHeight),
                dismiss.trailingAnchor.constraint(equalTo: footer.trailingAnchor, constant: -12),
                dismiss.centerYAnchor.constraint(equalTo: footer.centerYAnchor),
            ]
        } else {
            constraints.append(webView.bottomAnchor.constraint(equalTo: container.bottomAnchor))
        }
        NSLayoutConstraint.activate(constraints)

        view = container
        preferredContentSize = container.frame.size
        webView.loadHTMLString(Self.html(for: check), baseURL: nil)
    }

    @objc private func dismissIssue(_ sender: Any?) {
        onDismiss?()
    }

    // MARK: Sizing

    /// A rough height before the page is laid out, so the popover doesn't open collapsed.
    private static func estimatedHeight(for check: BlockCheck) -> CGFloat {
        let charsPerLine: CGFloat = 30
        var lines: CGFloat = 0
        for issue in check.issues {
            lines += ceil(CGFloat(issue.summary.count + 4) / charsPerLine)
            if !issue.detail.isEmpty { lines += ceil(CGFloat(issue.detail.count) / charsPerLine) }
            if !issue.related.isEmpty { lines += 1 }
            lines += 1   // spacing
        }
        if !check.reading.isEmpty { lines += 2 + ceil(CGFloat(check.reading.count) / charsPerLine) }
        return clamp(24 + lines * 20)
    }

    private static func clamp(_ height: CGFloat) -> CGFloat {
        min(maxContentHeight, max(minContentHeight, height))
    }

    /// Measures the laid-out page (after fonts load) and fits the popover to it; taller content
    /// scrolls inside the web view.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let script = """
            await document.fonts.ready;
            const content = document.getElementById('content');
            return content ? Math.ceil(content.getBoundingClientRect().height) : 0;
            """
        webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self, case .success(let value) = result,
                  let height = (value as? NSNumber).map({ CGFloat($0.doubleValue) }), height > 0 else { return }
            let size = NSSize(width: Self.width, height: Self.clamp(height) + self.footerHeight)
            if size != self.preferredContentSize { self.preferredContentSize = size }
        }
    }

    /// Only the page itself loads; links never navigate.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(navigationAction.navigationType == .other ? .allow : .cancel)
    }

    // MARK: HTML

    /// The popover's page: issues (most severe first), then what the AI read. LaTeX in the
    /// summary, detail and reading becomes MathML.
    static func html(for check: BlockCheck) -> String {
        var body = ""
        let issues = check.issues.sorted { $0.severity > $1.severity }
        for issue in issues {
            let isError = issue.severity == .error
            body += "<section class=\"issue\">"
            body += "<div class=\"head\"><span class=\"badge \(isError ? "error" : "warning")\">\(isError ? "错误" : "不准确")</span>"
            body += "<span class=\"summary\">\(LatexMathML.renderHTML(text: issue.summary))</span></div>"
            if !issue.detail.isEmpty {
                body += "<div class=\"detail\">\(LatexMathML.renderHTML(text: issue.detail))</div>"
            }
            if !issue.related.isEmpty {
                body += "<div class=\"related\">相关：\(escape(issue.related.joined(separator: "、")))</div>"
            }
            body += "</section>"
        }
        if !check.reading.isEmpty {
            body += "<section class=\"reading\">"
            body += "<div class=\"reading-title\">AI 读到的内容（\(escape(check.tag))）</div>"
            body += "<div class=\"reading-body\">\(LatexMathML.renderHTML(text: check.reading))</div>"
            body += "</section>"
        }
        return """
            <!doctype html>
            <html><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>\(css)</style></head>
            <body><div id="content">\(body)</div></body></html>
            """
    }

    private static func escape(_ text: String) -> String {
        var result = ""
        for ch in text {
            switch ch {
            case "&": result += "&amp;"
            case "<": result += "&lt;"
            case ">": result += "&gt;"
            case "\"": result += "&quot;"
            case "'": result += "&#39;"
            default: result.append(ch)
            }
        }
        return result
    }

    private static let css = """
        :root {
          color-scheme: light dark;
          --label: rgba(0, 0, 0, 0.85);
          --secondary: rgba(0, 0, 0, 0.5);
          --separator: rgba(0, 0, 0, 0.1);
          --red: #d9211c;
          --red-bg: rgba(217, 33, 28, 0.1);
          --orange: #e07b00;
          --orange-bg: rgba(224, 123, 0, 0.12);
          --card: rgba(0, 0, 0, 0.035);
          --card-border: rgba(0, 0, 0, 0.08);
        }
        @media (prefers-color-scheme: dark) {
          :root {
            --label: rgba(255, 255, 255, 0.85);
            --secondary: rgba(255, 255, 255, 0.55);
            --separator: rgba(255, 255, 255, 0.12);
            --red: #ff453a;
            --red-bg: rgba(255, 69, 58, 0.16);
            --orange: #ff9f0a;
            --orange-bg: rgba(255, 159, 10, 0.16);
            --card: rgba(255, 255, 255, 0.05);
            --card-border: rgba(255, 255, 255, 0.1);
          }
        }
        html, body { margin: 0; padding: 0; background: transparent; }
        body {
          font: 13px/1.5 -apple-system, "PingFang SC", sans-serif;
          color: var(--label);
          -webkit-font-smoothing: antialiased;
          -webkit-user-select: text; user-select: text;
          overflow-x: hidden;
          word-wrap: break-word; overflow-wrap: anywhere;
        }
        #content { padding: 12px 14px 14px; }
        .issue + .issue { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--separator); }
        .badge {
          display: inline-block; margin-right: 6px; padding: 2px 6px;
          border-radius: 4px; font-size: 11px; font-weight: 600; line-height: 1.3;
          vertical-align: 1px;
        }
        .badge.error { color: var(--red); background: var(--red-bg); }
        .badge.warning { color: var(--orange); background: var(--orange-bg); }
        .summary { font-weight: 600; }
        .detail { margin-top: 4px; }
        .related { margin-top: 4px; font-size: 11px; color: var(--secondary); }
        .reading { margin-top: 14px; }
        .reading:first-child { margin-top: 0; }
        .reading-title { margin-bottom: 4px; font-size: 11px; color: var(--secondary); }
        .reading-body {
          padding: 8px 10px; border-radius: 6px;
          background: var(--card); border: 1px solid var(--card-border);
        }
        math { font-family: "STIX Two Math", math; font-size: 1.05em; }
        math[display="block"], .math-block {
          display: block; margin: 6px 0; text-align: center;
          max-width: 100%; overflow-x: auto; overflow-y: hidden;
        }
        """
}

/// The details page's web view: its context menu keeps only text actions (Copy, Look Up…).
private final class DetailsWebView: WKWebView {
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        let unwanted = ["Reload", "GoBack", "GoForward", "OpenLink", "OpenFrame", "DownloadLinked",
                        "CopyLink", "InspectElement", "OpenImage", "DownloadImage", "CopyImage"]
        for item in menu.items where unwanted.contains(where: { item.identifier?.rawValue.contains($0) == true }) {
            menu.removeItem(item)
        }
        super.willOpenMenu(menu, with: event)
    }
}
