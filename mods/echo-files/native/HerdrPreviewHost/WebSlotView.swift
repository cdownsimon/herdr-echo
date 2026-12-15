import AppKit
import Foundation
import WebKit

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private func drainFileHandleBounded(_ fh: FileHandle, maxBytes: Int) -> (Data, Bool) {
    var out = Data()
    var truncated = false
    let fd = fh.fileDescriptor
    var buf = [UInt8](repeating: 0, count: 32768)
    while true {
        let n = read(fd, &buf, buf.count)
        if n > 0 {
            let remaining = maxBytes - out.count
            if remaining > 0 {
                out.append(contentsOf: buf[0..<min(n, remaining)])
            }
            if n > remaining {
                truncated = true
            }
        } else if n == 0 {
            break
        } else if errno == EINTR {
            continue
        } else {
            break
        }
    }
    return (out, truncated)
}

/// Custom zero-network `herdr-preview://` URL scheme handler.
final class PreviewSchemeHandler: NSObject, WKURLSchemeHandler {
    private let shellDirectory: URL?

    #if WEB_SLOT_TESTS
    static let defaultShellDirectory: URL? = [
        URL(fileURLWithPath: #filePath).deletingLastPathComponent(),
        URL(fileURLWithPath: "native/HerdrPreviewHost"),
        URL(fileURLWithPath: "."),
    ].map { $0.appendingPathComponent("web") }
        .first { FileManager.default.fileExists(atPath: $0.appendingPathComponent("index.html").path) }
    #else
    static let defaultShellDirectory = Bundle.main.resourceURL?.appendingPathComponent("web")
    #endif

    init(shellDirectory: URL? = PreviewSchemeHandler.defaultShellDirectory) {
        self.shellDirectory = shellDirectory
        super.init()
    }

    var allowedFilePath: String = ""
    var allowedDirs: [String] = []

    private let ioQueue = DispatchQueue(label: "HerdrPreviewHost.schemeIO", qos: .userInitiated, attributes: .concurrent)
    private let cancelLock = NSLock()
    private var cancelled = Set<ObjectIdentifier>()

    private static let maxImageBytes = 32 * 1024 * 1024

    private static let shellAllowlist: [String: String] = [
        "index.html": "text/html; charset=utf-8",
        "preview.css": "text/css; charset=utf-8",
        "preview.js": "application/javascript; charset=utf-8",
        "notebook-code.js": "application/javascript; charset=utf-8",
        "data-views.js": "application/javascript; charset=utf-8",
        "yaml-toml-bundle.js": "application/javascript; charset=utf-8",
    ]

    private static let mimeByExt: [String: String] = [
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "webp": "image/webp",
        "svg": "image/svg+xml",
        "bmp": "image/bmp",
        "ico": "image/x-icon",
        "tif": "image/tiff",
        "tiff": "image/tiff",
        "avif": "image/avif",
        "heic": "image/heic",
    ]

    private func isCancelled(_ task: WKURLSchemeTask) -> Bool {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return cancelled.contains(ObjectIdentifier(task))
    }

    private func clearCancelled(_ task: WKURLSchemeTask) {
        cancelLock.lock()
        cancelled.remove(ObjectIdentifier(task))
        cancelLock.unlock()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, url.scheme == "herdr-preview" else {
            fail(urlSchemeTask, code: 400)
            return
        }
        guard !url.path.contains("\0"), !url.absoluteString.contains("%00") else {
            fail(urlSchemeTask, code: 403)
            return
        }
        if url.host == "shell" {
            let name = url.lastPathComponent
            guard let mime = PreviewSchemeHandler.shellAllowlist[name],
                  let resDir = shellDirectory,
                  let data = try? Data(contentsOf: resDir.appendingPathComponent(name)) else {
                fail(urlSchemeTask, code: 404)
                return
            }
            respond(urlSchemeTask, url: url, data: data, mime: mime, isUserResource: false)
            return
        }
        if url.host == "file" {
            let rawPath = url.path
            guard !rawPath.isEmpty else { fail(urlSchemeTask, code: 404); return }
            let snapAllowedFile = allowedFilePath
            let snapAllowedDirs = allowedDirs
            ioQueue.async { [weak self] in
                guard let self else { return }
                let result = readConfinedRegularFile(
                    rawPath: rawPath,
                    allowedFilePath: snapAllowedFile,
                    allowedDirs: snapAllowedDirs,
                    maxBytes: PreviewSchemeHandler.maxImageBytes,
                    allowedExtensions: Set(PreviewSchemeHandler.mimeByExt.keys),
                    requireCanonicalRoot: true
                )
                DispatchQueue.main.async {
                    defer { self.clearCancelled(urlSchemeTask) }
                    guard !self.isCancelled(urlSchemeTask) else { return }
                    guard self.allowedDirs == snapAllowedDirs, self.allowedFilePath == snapAllowedFile else {
                        self.fail(urlSchemeTask, code: 403)
                        return
                    }
                    switch result {
                    case .ok(let data, let path):
                        guard let path, let mime = PreviewSchemeHandler.mimeByExt[URL(fileURLWithPath: path).pathExtension.lowercased()] else {
                            self.fail(urlSchemeTask, code: 403)
                            return
                        }
                        self.respond(urlSchemeTask, url: url, data: data, mime: mime, isUserResource: true)
                    case .tooLarge:
                        self.fail(urlSchemeTask, code: 413)
                    case .notFound:
                        self.fail(urlSchemeTask, code: 404)
                    default:
                        self.fail(urlSchemeTask, code: 403)
                    }
                }
            }
            return
        }
        fail(urlSchemeTask, code: 404)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        cancelLock.lock()
        cancelled.insert(ObjectIdentifier(urlSchemeTask))
        cancelLock.unlock()
    }

    private func respond(_ task: WKURLSchemeTask, url: URL, data: Data, mime: String, isUserResource: Bool) {
        var headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": "\(data.count)",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        ]
        if isUserResource {
            headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
        }
        if let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) {
            task.didReceive(resp)
            task.didReceive(data)
            task.didFinish()
        } else {
            fail(task, code: 500)
        }
    }

    private func fail(_ task: WKURLSchemeTask, code: Int) {
        task.didFailWithError(NSError(domain: "HerdrPreviewScheme", code: code, userInfo: nil))
    }
}

enum PreviewZoomShortcut: String {
    case zoomIn = "in", zoomOut = "out", fit, actual

    init?(_ event: NSEvent) {
        let mods = event.modifierFlags.intersection([.command, .shift, .control, .option])
        guard mods == .command || mods == [.command, .shift] else { return nil }
        let keys: [String: Self] = ["=": .zoomIn, "+": .zoomIn, "-": .zoomOut, "0": .fit, "1": .actual]
        let key = event.charactersIgnoringModifiers ?? ""
        let unshifted = mods.contains(.shift) ? event.characters(byApplyingModifiers: []) : nil
        guard let shortcut = keys[key] ?? keys[unshifted ?? ""] else { return nil }
        self = shortcut
    }
}

final class PreviewWebView: WKWebView {
    var onMagnify: ((CGFloat, NSPoint) -> Bool)?
    static let shellURL = URL(string: "herdr-preview://shell/index.html")!
    private(set) var hoverSequence = 0
    private var hoverSession = 0
    private var hoverPending = false
    private var hoverPoint: NSPoint?

    convenience init(schemeHandler: PreviewSchemeHandler) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.setURLSchemeHandler(schemeHandler, forURLScheme: "herdr-preview")
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        self.init(frame: .zero, configuration: cfg)
        setValue(false, forKey: "drawsBackground")
        allowsBackForwardNavigationGestures = false
    }

    static func isTrustedShellFrame(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && frame.request.url == shellURL
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func magnifyPoint(_ event: NSEvent) -> NSPoint {
        let point = convert(event.locationInWindow, from: nil)
        let y = isFlipped ? point.y : bounds.height - point.y
        return NSPoint(x: point.x / pageZoom, y: y / pageZoom)
    }

    func handleMagnifyEvent(_ event: NSEvent) -> Bool {
        let point = magnifyPoint(event)
        return onMagnify?(event.magnification, point) ?? false
    }

    override func magnify(with event: NSEvent) {
        if !handleMagnifyEvent(event) { super.magnify(with: event) }
    }

    // Inactive WebKit pages handle button-free moves only for system scrollbars.
    static let inactiveHoverScript = """
        window.dispatchEvent(new PointerEvent("pointermove", {pointerType:"mouse", clientX:x, clientY:y}));
        const el = document.elementFromPoint(x, y);
        if (!el) return "default";
        const style = getComputedStyle(el);
        if (style.cursor !== "auto") return style.cursor;
        if (el.closest("a[href],button")) return "pointer";
        if (style.webkitUserSelect === "none") return "default";
        const caret = document.caretPositionFromPoint?.(x, y) ?? document.caretRangeFromPoint?.(x, y);
        const node = caret?.offsetNode ?? caret?.startContainer;
        if (node?.nodeType !== Node.TEXT_NODE) return "default";
        const i = caret.offset ?? caret.startOffset, range = document.createRange();
        range.setStart(node, Math.max(0, i - 1));
        range.setEnd(node, Math.min(node.length, i + 1));
        return Array.from(range.getClientRects()).some(r =>
            x >= r.left && x < r.right && y >= r.top && y < r.bottom) ? "text" : "default";
        """

    static func cursor(for css: String) -> NSCursor {
        switch css {
        case "text": return .iBeam
        case "pointer": return .pointingHand
        case "grab": return .openHand
        case "grabbing": return .closedHand
        case "zoom-in":
            if #available(macOS 15, *) { return .zoomIn }
            return .pointingHand
        case "col-resize":
            if #available(macOS 15, *) { return .columnResize }
            return .resizeLeftRight
        default: return .arrow
        }
    }

    func updateInactiveHover(at point: NSPoint) {
        guard url == Self.shellURL else { return }
        hoverSequence &+= 1
        let sequence = hoverSequence
        hoverPoint = point
        guard !hoverPending else { return }
        let session = hoverSession
        hoverPending = true
        callAsyncJavaScript(Self.inactiveHoverScript, arguments: ["x": point.x / pageZoom, "y": point.y / pageZoom],
                            in: nil, in: .page) { [weak self] result in
            guard let self, self.hoverSession == session else { return }
            self.hoverPending = false
            guard let latest = self.hoverPoint, let window = self.window as? PreviewTrackingPanel else { return }
            guard self.acceptsHover(sequence) else {
                if window.isVisible && !window.isKeyWindow { self.updateInactiveHover(at: latest) }
                return
            }
            let mouse = NSEvent.mouseLocation
            guard NSWindow.windowNumber(at: mouse, belowWindowWithWindowNumber: 0) == window.windowNumber,
                  window.previewHit(at: window.convertPoint(fromScreen: mouse))?.isDescendant(of: self) == true else { return }
            Self.cursor(for: (try? result.get() as? String) ?? "default").set()
        }
    }

    func acceptsHover(_ sequence: Int) -> Bool {
        sequence == hoverSequence && hoverPoint != nil && window?.isVisible == true && window?.isKeyWindow == false
    }

    func endInactiveHover() {
        hoverSession &+= 1
        hoverPending = false
        hoverPoint = nil
        guard url == Self.shellURL else { return }
        evaluateJavaScript("document.dispatchEvent(new PointerEvent('pointerleave', {pointerType:'mouse'}))", completionHandler: nil)
    }
}

/// Zero-network WKWebView backend powering Markdown, GPU Image/SVG, Interactive Notebooks
/// (.ipynb + Databricks .py), Native Code Viewer (Git hunks, folding, wrap, regex Find),
/// Virtualized Data Grids, Structured Trees, and Archive Explorer.
final class WebSlotView: NSObject, PreviewBackendView, WKNavigationDelegate, WKScriptMessageHandler {
    let view: NSView
    private(set) var kind: String
    var onStateChanged: (() -> Void)?
    var onSnapshotDirty: (() -> Void)?
    var onSnapshotDirtyDeferred: ((TimeInterval) -> Void)?
    var onOpenFileLink: ((String, String?, String) -> Void)?

    private let schemeHandler: PreviewSchemeHandler
    private let webView: PreviewWebView
    private let findBar = GlassFindBar(placeholder: "Find in document…", showToggles: true)

    private var shellLoaded = false
    private var shellNavigation: WKNavigation?
    private var access: PreviewFileAccess = .direct
    private var visible = false
    private(set) var lightboxOpen = false
    private var lightboxID = 0
    private var awaitingCleanFrame = false
    var snapshotBlocked: Bool { lightboxOpen || awaitingCleanFrame }
    private var currentPageZoom: CGFloat = 1.0
    private(set) var webCrashRetries = 0
    private var homePath = ""
    private var currentPath = ""
    private var currentRoot = ""
    private var lastLoadedRoot = ""
    private var currentLogicalId = ""
    private var currentLogicalPath = ""
    private var currentLogicalRoot = ""
    private var currentRemoteMachine = ""
    private var currentVersion = ""
    private var currentGitEpoch = ""
    private var currentLabel = ""
    private var forceSource = false
    private var lastLoadedForceSource = false
    private var isRemoteFile = false
    private var effectiveKind = ""
    private var detectedDatabricks = false
    private var lastThemeJSON = ""
    private var lastMermaidDark: Bool?
    private var pendingPayload: [String: Any]?
    private var lastRenderedPayload: [String: Any]?
    private var lastRenderedDocIdentity = ""
    private var lastRenderedGen = 0
    private var pendingTheme: PreviewTheme?

    // Preserved across hot-reloads of the same logical document
    private var preferredRichSheet: Int?
    private var preferredRichSheetName: String?
    private var preferredRichTable: String?
    private var lastDocIdentity = ""

    private var findOpen = false
    private var findQuery = ""
    private var findCaseSensitive = false
    private var findRegex = false
    private var findInvalidRegex = false
    private var findUnsafeRegex = false
    private var findTruncated = false
    private var findCurrent = 0
    private var findTotal = 0
    private var lastDocInfo: [String: Any] = [:]
    private var loadError: String?

    private let genLock = NSLock()
    private var loadGen = 0
    private var gitGen = 0
    private var richGen = 0
    private var mermaidGen = 0
    private var mermaidAdmittedIds = Set<String>()
    private var mermaidRenderedKeys = Set<String>()
    private let procLock = NSLock()
    private var runningProcs: [Process] = []

    private let ioQueue = DispatchQueue(label: "HerdrPreviewHost.fileIO", qos: .userInitiated)
    private let mermaidQueue = DispatchQueue(label: "HerdrPreviewHost.mmdr", qos: .userInitiated)
    private let gitQueue = DispatchQueue(label: "HerdrPreviewHost.git", qos: .utility)
    private let richQueue = DispatchQueue(label: "HerdrPreviewHost.rich", qos: .userInitiated)

    private static let maxMermaidPerDoc = 16
    private static let maxMermaidSvgBytes = 512 * 1024
    private static let mermaidForbidden = try? NSRegularExpression(
        pattern: #"^\s*(?:include|import)\b|file://|<img\b|<image\b|\bimg\s*:|\bimage\s*[:(]"#,
        options: [.caseInsensitive, .anchorsMatchLines]
    )

    init(kind: String, schemeHandler: PreviewSchemeHandler = PreviewSchemeHandler()) {
        self.schemeHandler = schemeHandler
        self.kind = kind
        self.effectiveKind = kind
        self.view = NSView()

        self.webView = PreviewWebView(schemeHandler: schemeHandler)
        super.init()

        webView.configuration.userContentController.add(WeakScriptMessageProxy(self), name: "herdr")
        webView.navigationDelegate = self
        webView.onMagnify = { [weak self] magnification, point in
            guard let self, self.isImageZoomActive else { return false }
            if magnification == 0 { return true } // Keep fit mode on gesture boundaries.
            guard magnification.isFinite, point.x.isFinite, point.y.isFinite else { return false }
            let factor = exp(max(-0.5, min(0.5, magnification)))
            self.webView.callAsyncJavaScript("window.__herdrPinchZoom?.(factor, x, y)",
                arguments: ["factor": factor, "x": point.x, "y": point.y], in: nil, in: .page)
            return true
        }
        webView.translatesAutoresizingMaskIntoConstraints = false

        view.wantsLayer = true
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        setupFindBar()
    }

    private func loadTrustedShell() {
        shellNavigation = webView.load(URLRequest(url: PreviewWebView.shellURL))
        if shellNavigation == nil { shellFailed("Unable to start the preview shell.") }
    }

    private func setupFindBar() {
        findBar.isHidden = true
        findBar.onQueryChanged = { [weak self] q in
            self?.runWebFind(q, stepDelta: 0, reset: true)
        }
        findBar.onStep = { [weak self] delta in
            guard let self else { return }
            self.runWebFind(self.findQuery, stepDelta: delta, reset: false)
        }
        findBar.onClose = { [weak self] in
            self?.closeFind()
        }
        findBar.onToggleCase = { [weak self] in
            guard let self else { return }
            self.findCaseSensitive.toggle()
            self.syncFindBarState()
            if !self.findQuery.isEmpty { self.runWebFind(self.findQuery, stepDelta: 0, reset: true) }
        }
        findBar.onToggleRegex = { [weak self] in
            guard let self else { return }
            self.findRegex.toggle()
            self.syncFindBarState()
            if !self.findQuery.isEmpty { self.runWebFind(self.findQuery, stepDelta: 0, reset: true) }
        }
        view.addSubview(findBar)
        NSLayoutConstraint.activate([
            findBar.topAnchor.constraint(equalTo: view.topAnchor, constant: 10),
            findBar.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 8),
            findBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
        ])
    }

    private func syncFindBarState(setQuery: String? = nil) {
        let countText: String
        if findQuery.isEmpty {
            countText = ""
        } else if findInvalidRegex {
            countText = findUnsafeRegex ? "Complex!" : "Regex!"
        } else if findTruncated {
            countText = findTotal > 0 ? "\(findCurrent) / \(findTotal)+" : "Partial"
        } else {
            countText = "\(findCurrent) / \(findTotal)"
        }
        findBar.updateState(
            query: setQuery,
            countText: countText,
            total: findTotal,
            caseSensitive: findCaseSensitive,
            regex: findRegex,
            invalidRegex: !findQuery.isEmpty && findInvalidRegex,
            truncated: !findQuery.isEmpty && findTruncated
        )
    }

    func setHomePath(_ home: String) {
        homePath = home
    }

    private var isImageZoomActive: Bool {
        shellLoaded && (lightboxOpen || (kind == "image" && loadError == nil))
    }

    func handleMagnify(_ event: NSEvent) -> Bool {
        webView.handleMagnifyEvent(event)
    }

    func handleSmartMagnify(_ event: NSEvent) -> Bool {
        guard isImageZoomActive else { return false }
        let point = webView.magnifyPoint(event)
        guard point.x.isFinite, point.y.isFinite else { return false }
        webView.callAsyncJavaScript("window.__herdrToggleFitZoom?.(x, y)",
            arguments: ["x": point.x, "y": point.y], in: nil, in: .page)
        return true
    }

    func setZoom(_ zoom: CGFloat) {
        let clamped = clampedPreviewZoom(zoom)
        guard abs(clamped - currentPageZoom) > 0.005 else { return }
        currentPageZoom = clamped
        webView.pageZoom = clamped
        onSnapshotDirty?()
    }

    func setKind(_ newKind: String) {
        guard newKind != kind else { return }
        kind = newKind
        effectiveKind = newKind
        currentPath = ""
        currentVersion = ""
        lastDocIdentity = ""
        lastRenderedPayload = nil
        if findOpen { closeFind(switchingKind: true) }
    }

    func setRemote(_ flag: Bool) {
        isRemoteFile = flag
    }

    func setLogicalIdentity(id: String?, logicalPath: String?, logicalRoot: String? = nil, remoteMachine: String?) {
        currentLogicalId = id ?? ""
        currentLogicalPath = logicalPath ?? ""
        currentLogicalRoot = logicalRoot ?? ""
        currentRemoteMachine = remoteMachine ?? ""
    }

    func setGitEpoch(_ epoch: String?) {
        let next = epoch ?? ""
        guard next != currentGitEpoch else { return }
        let hadEpoch = !currentGitEpoch.isEmpty
        currentGitEpoch = next
        if hadEpoch && effectiveKind == "code" && !isRemoteFile && shellLoaded && !currentPath.isEmpty
            && lastRenderedGen == currentGens().load && loadError == nil {
            loadGitHunksAsync(filePath: currentPath, fileRoot: currentRoot, expectedPath: currentPath, expectedVersion: currentVersion)
        }
    }

    func setFileRoot(_ root: String?) {
        currentRoot = root ?? ""
    }

    func setForceSource(_ flag: Bool) {
        forceSource = flag
    }

    private func updateAllowedDirs() {
        if case let .confined(root, _) = access {
            schemeHandler.allowedFilePath = ""
            schemeHandler.allowedDirs = previewAllowedDirs(document: currentPath, root: root, confinedToRoot: true)
        } else {
            schemeHandler.allowedFilePath = currentPath
            schemeHandler.allowedDirs = previewAllowedDirs(document: currentPath, root: currentRoot)
        }
    }

    private func currentGens() -> (load: Int, git: Int, rich: Int, mermaid: Int) {
        genLock.lock()
        defer { genLock.unlock() }
        return (loadGen, gitGen, richGen, mermaidGen)
    }

    private func bumpLoadAndWorkers() -> Int {
        genLock.lock()
        loadGen += 1
        gitGen += 1
        richGen += 1
        mermaidGen += 1
        let g = loadGen
        genLock.unlock()
        return g
    }

    private func bumpGitGen() -> Int {
        genLock.lock()
        gitGen += 1
        let g = gitGen
        genLock.unlock()
        return g
    }

    private func bumpRichGen() -> Int {
        genLock.lock()
        richGen += 1
        let g = richGen
        genLock.unlock()
        return g
    }

    private func bumpMermaidGen() -> Int {
        genLock.lock()
        mermaidGen += 1
        let g = mermaidGen
        genLock.unlock()
        return g
    }

    private func terminateProcessWithEscalation(_ proc: Process) {
        guard proc.isRunning else { return }
        let pid = proc.processIdentifier
        proc.terminate()
        if pid > 0 {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.25) {
                if proc.isRunning {
                    _ = kill(pid, SIGKILL)
                }
            }
        }
    }

    private func cancelRunningProcesses() {
        procLock.lock()
        let procs = runningProcs
        runningProcs.removeAll()
        procLock.unlock()
        for p in procs where p.isRunning {
            terminateProcessWithEscalation(p)
        }
    }

    private func registerProcess(_ proc: Process) {
        procLock.lock()
        runningProcs.append(proc)
        procLock.unlock()
    }

    private func unregisterProcess(_ proc: Process) {
        procLock.lock()
        runningProcs.removeAll { $0 === proc }
        procLock.unlock()
    }

    private func runProcessBounded(
        executable: String,
        arguments: [String],
        cwd: String? = nil,
        stdinData: Data? = nil,
        maxStdout: Int = 8 * 1024 * 1024,
        maxStderr: Int = 64 * 1024,
        captureStderr: Bool = false,
        timeoutSec: TimeInterval = 12.0,
        shouldCancel: (() -> Bool)? = nil
    ) -> (status: Int32, stdout: Data, stderr: Data, timedOut: Bool, stdoutTruncated: Bool) {
        if shouldCancel?() == true {
            return (-1, Data(), Data(), false, false)
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments
        if let cwd, !cwd.isEmpty {
            proc.currentDirectoryURL = URL(fileURLWithPath: cwd)
        }
        let outPipe = Pipe()
        let errPipe: Pipe? = captureStderr ? Pipe() : nil
        let inPipe: Pipe? = stdinData != nil ? Pipe() : nil
        proc.standardOutput = outPipe
        proc.standardError = errPipe ?? FileHandle.nullDevice
        if let inPipe { proc.standardInput = inPipe }

        registerProcess(proc)
        defer { unregisterProcess(proc) }

        do {
            try proc.run()
        } catch {
            return (-1, Data(), Data(), false, false)
        }

        // Close parent's copies of child write ends so readers observe EOF cleanly
        try? outPipe.fileHandleForWriting.close()
        try? errPipe?.fileHandleForWriting.close()
        try? inPipe?.fileHandleForReading.close()

        if let stdinData, let inPipe {
            DispatchQueue.global(qos: .userInitiated).async {
                // Older mmdr versions can reject -c and close stdin before reading.
                try? inPipe.fileHandleForWriting.write(contentsOf: stdinData)
                try? inPipe.fileHandleForWriting.close()
            }
        }

        let stateLock = NSLock()
        var timedOut = false
        let deadlineTimer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        deadlineTimer.schedule(deadline: .now() + timeoutSec)
        deadlineTimer.setEventHandler {
            stateLock.lock()
            timedOut = true
            stateLock.unlock()
            self.terminateProcessWithEscalation(proc)
            try? outPipe.fileHandleForReading.close()
            try? errPipe?.fileHandleForReading.close()
        }
        deadlineTimer.resume()
        defer { deadlineTimer.cancel() }

        let group = DispatchGroup()
        var outData = Data()
        var outTrunc = false
        var errData = Data()

        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            let res = drainFileHandleBounded(outPipe.fileHandleForReading, maxBytes: maxStdout)
            stateLock.lock()
            outData = res.0
            outTrunc = res.1
            stateLock.unlock()
            try? outPipe.fileHandleForReading.close()
            group.leave()
        }

        if let errPipe {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                let res = drainFileHandleBounded(errPipe.fileHandleForReading, maxBytes: maxStderr).0
                stateLock.lock()
                errData = res
                stateLock.unlock()
                try? errPipe.fileHandleForReading.close()
                group.leave()
            }
        }

        let exitSem = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            proc.waitUntilExit()
            exitSem.signal()
        }

        let exitedInTime = exitSem.wait(timeout: .now() + timeoutSec + 0.6) == .success
        if !exitedInTime {
            stateLock.lock()
            timedOut = true
            stateLock.unlock()
            let pid = proc.processIdentifier
            if proc.isRunning && pid > 0 {
                _ = kill(pid, SIGKILL)
            }
            try? outPipe.fileHandleForReading.close()
            try? errPipe?.fileHandleForReading.close()
            _ = exitSem.wait(timeout: .now() + 0.4)
        }

        if group.wait(timeout: .now() + 0.5) == .timedOut {
            try? outPipe.fileHandleForReading.close()
            try? errPipe?.fileHandleForReading.close()
            _ = group.wait(timeout: .now() + 0.25)
        }

        stateLock.lock()
        let finalTimedOut = timedOut
        let finalOut = outData
        let finalErr = errData
        let finalTrunc = outTrunc
        stateLock.unlock()
        let status: Int32 = proc.isRunning ? -1 : proc.terminationStatus
        return (status, finalOut, finalErr, finalTimedOut, finalTrunc)
    }

    private func basePayload(kind k: String, filePath: String, version: String, label: String) -> [String: Any] {
        let docId = currentLogicalId.isEmpty ? filePath : currentLogicalId
        let logicalBase: String
        if !currentLogicalPath.isEmpty {
            logicalBase = URL(fileURLWithPath: currentLogicalPath).deletingLastPathComponent().path
        } else {
            logicalBase = URL(fileURLWithPath: filePath).deletingLastPathComponent().path
        }
        return [
            "kind": k,
            "docGen": currentGens().load,
            "filePath": filePath,
            "baseDir": URL(fileURLWithPath: filePath).deletingLastPathComponent().path,
            "logicalId": docId,
            "logicalPath": currentLogicalPath.isEmpty ? filePath : currentLogicalPath,
            "logicalBaseDir": logicalBase,
            "remoteMachine": currentRemoteMachine,
            "docVersion": version,
            "label": label,
            "isRemote": isRemoteFile,
        ]
    }

    private func showErrorPayload(kind k: String, filePath: String, version: String, label: String, message: String) {
        loadError = message
        lastDocInfo = ["ready": false, "error": message, "docGen": currentGens().load]
        var payload = basePayload(kind: k, filePath: filePath, version: version, label: label)
        payload["error"] = message
        pendingPayload = payload
        if shellLoaded { flushRender() }
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func showLoadingPayload(filePath: String, version: String, label: String, format: String? = nil) {
        var payload = basePayload(kind: kind, filePath: filePath, version: version, label: label)
        payload["loading"] = true
        payload["format"] = format
        pendingPayload = payload
        if shellLoaded { flushRender() }
    }

    func load(filePath: String, version: String, label: String, access: PreviewFileAccess = .direct) {
        let docIdentity = currentLogicalId.isEmpty ? filePath : currentLogicalId
        if filePath == currentPath && version == currentVersion && docIdentity == lastDocIdentity
            && forceSource == lastLoadedForceSource && self.access == access && currentRoot == lastLoadedRoot
            && currentGens().load > 0 {
            return
        }

        dismissLightbox()
        let sameDoc = !lastDocIdentity.isEmpty && docIdentity == lastDocIdentity && self.access == access
        self.access = access
        lastLoadedRoot = currentRoot
        // Bound restarts to this load. Only a new revision (including Retry) resets the budget.
        webCrashRetries = 0
        let switchingDocument = !sameDoc || forceSource != lastLoadedForceSource
        if !sameDoc {
            preferredRichSheet = nil
            preferredRichSheetName = nil
            preferredRichTable = nil
            lastRenderedPayload = nil
            lastRenderedDocIdentity = ""
            lastRenderedGen = 0
        }
        lastDocIdentity = docIdentity

        // Immediately invalidate prior generations & state so stale content can never linger
        let gen = bumpLoadAndWorkers()
        let ext = URL(fileURLWithPath: filePath).pathExtension.lowercased()
        let isText = ["markdown", "notebook", "code", "table", "tree"].contains(kind)
        let isRichTable = kind == "table" && ["xlsx", "xls", "ods", "sqlite", "sqlite3", "db", "db3", "parquet"].contains(ext)
        let isRichPlist = kind == "tree" && ext == "plist"
        let eagerLoading = isRemoteFile || (kind == "code" && ext == "plist")
        var fastText: String?
        if access == .direct && shellLoaded && isText && !isRichTable && !isRichPlist && !eagerLoading,
           case .ok(let data, _)? = readSmallLocalRegularFile(path: filePath) {
            fastText = String(data: data, encoding: .utf8)
        }
        if switchingDocument && shellLoaded && fastText == nil {
            webView.evaluateJavaScript("window.__herdrClearForSwitch && window.__herdrClearForSwitch(\(gen), \(findOpen ? "true" : "false"))", completionHandler: nil)
        }
        mermaidAdmittedIds.removeAll()
        mermaidRenderedKeys.removeAll()
        cancelRunningProcesses()

        currentPath = filePath
        currentVersion = version
        currentLabel = label
        lastLoadedForceSource = forceSource
        effectiveKind = kind
        loadError = nil
        detectedDatabricks = false
        lastDocInfo = ["ready": false, "docGen": gen]
        if kind == "code" {
            lastDocInfo["language"] = initialCodeLanguage(fileExtension: ext)
            lastDocInfo["lineCount"] = 0
            lastDocInfo["truncated"] = false
            lastDocInfo["expandableHunks"] = 0
        }
        pendingPayload = nil
        updateAllowedDirs()
        if !shellLoaded { loadTrustedShell() }
        if fastText == nil { onStateChanged?() }

        guard !filePath.isEmpty else {
            showErrorPayload(kind: kind, filePath: filePath, version: version, label: label, message: "No file path provided.")
            return
        }

        if access != .direct && schemeHandler.allowedDirs.isEmpty {
            showErrorPayload(kind: kind, filePath: filePath, version: version, label: label, message: "Invalid preview root.")
            return
        }

        let lowerPath = filePath.lowercased()

        // M4 rich binary files (XLSX/XLS/ODS, SQLite, Parquet, ZIP/TAR, Plist) load via read_rich_file.py async
        if isRichTable {
            showLoadingPayload(filePath: filePath, version: version, label: label, format: ext.uppercased())
            let args: [String]
            let isWorkbook = ["xlsx", "xls", "ods"].contains(ext)
            if isWorkbook {
                let sheetIdx = preferredRichSheet ?? 0
                args = ["--sheet", filePath, String(sheetIdx)]
            } else if ["sqlite", "sqlite3", "db", "db3"].contains(ext) {
                if let tbl = preferredRichTable, !tbl.isEmpty {
                    args = ["--sqlite", filePath, tbl]
                } else {
                    args = ["--sqlite", filePath]
                }
            } else {
                args = ["--parquet", filePath]
            }
            loadRichDataAsync(args: args, kind: "table", filePath: filePath, version: version, label: label, docGen: gen, preserveSheetByName: isWorkbook && sameDoc)
            return
        }
        if isRichPlist {
            showLoadingPayload(filePath: filePath, version: version, label: label, format: "PLIST")
            loadRichDataAsync(args: ["--structured", filePath], kind: "tree", filePath: filePath, version: version, label: label, docGen: gen)
            return
        }
        if kind == "archive" {
            showLoadingPayload(filePath: filePath, version: version, label: label,
                               format: lowerPath.hasSuffix(".zip") ? "ZIP" : "TAR")
            loadRichDataAsync(args: ["--archive", filePath], kind: "archive", filePath: filePath, version: version, label: label, docGen: gen)
            return
        }

        if kind == "image" {
            guard access != .direct || FileManager.default.fileExists(atPath: filePath) else {
                showErrorPayload(kind: kind, filePath: filePath, version: version, label: label, message: "Image file no longer exists on disk.")
                return
            }
            pendingPayload = basePayload(kind: kind, filePath: filePath, version: version, label: label)
            if shellLoaded { flushRender() }
            return
        }

        if isText {
            if let fastText {
                renderText(fastText)
                return
            }
            let maxBytes: Int
            if kind == "notebook" || lowerPath.hasSuffix(".ipynb") { maxBytes = 32 * 1024 * 1024 }
            else if kind == "table" { maxBytes = 16 * 1024 * 1024 }
            else if kind == "tree" { maxBytes = 8 * 1024 * 1024 }
            else { maxBytes = 4 * 1024 * 1024 }

            if eagerLoading {
                if switchingDocument { showLoadingPayload(filePath: filePath, version: version, label: label) }
            } else if switchingDocument {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                    guard let self, self.currentGens().load == gen, self.lastRenderedGen != gen,
                          self.loadError == nil, self.pendingPayload == nil else { return }
                    self.showLoadingPayload(filePath: filePath, version: version, label: label)
                }
            }

            let targetKind = kind
            ioQueue.async { [weak self] in
                guard let self, self.currentGens().load == gen else { return }
                let readRes = access.read(filePath, maxBytes: maxBytes)
                DispatchQueue.main.async {
                    guard self.currentGens().load == gen, self.currentPath == filePath else { return }
                    switch readRes {
                    case .notFound:
                        self.showErrorPayload(kind: targetKind, filePath: filePath, version: version, label: label, message: "File no longer exists on disk.")
                    case .notRegularFile:
                        self.showErrorPayload(kind: targetKind, filePath: filePath, version: version, label: label, message: "Cannot preview non-regular file.")
                    case .tooLarge:
                        self.showErrorPayload(kind: targetKind, filePath: filePath, version: version, label: label, message: "File exceeds native preview size limit.")
                    case .forbidden, .unreadable:
                        self.showErrorPayload(kind: targetKind, filePath: filePath, version: version, label: label, message: "Unable to read file.")
                    case .ok(let data, _):
                        if let text = String(data: data, encoding: .utf8) {
                            self.renderText(text)
                        } else if targetKind == "code" && ext == "plist" {
                            self.loadBinaryPlistCodeAsync(filePath: filePath, version: version, label: label, docGen: gen)
                        } else {
                            self.showErrorPayload(kind: targetKind, filePath: filePath, version: version, label: label, message: "Unable to read UTF-8 file.")
                        }
                    }
                }
            }
            return
        }

        pendingPayload = basePayload(kind: kind, filePath: filePath, version: version, label: label)
        if shellLoaded { flushRender() }
    }

    private func renderText(_ text: String) {
        if currentPath.lowercased().hasSuffix(".py") && (kind == "code" || kind == "notebook") {
            let firstLine = text.prefix(128).split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            if firstLine.range(of: #"^\s*#\s*Databricks notebook source\b"#, options: .regularExpression) != nil {
                detectedDatabricks = true
                effectiveKind = lastLoadedForceSource ? "code" : "notebook"
            }
        }
        var payload = basePayload(kind: effectiveKind, filePath: currentPath, version: currentVersion, label: currentLabel)
        payload["text"] = text
        pendingPayload = payload
        if shellLoaded { flushRender() }
    }

    private func flushRender() {
        guard shellLoaded, var payload = pendingPayload else { return }
        pendingPayload = nil
        payload["findOpen"] = findOpen
        let gen = currentGens().load
        if (payload["loading"] as? Bool) != true {
            lastRenderedPayload = payload
            lastRenderedDocIdentity = lastDocIdentity
            lastRenderedGen = gen
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let pathForGit = currentPath
        let versionForGit = currentVersion
        let rootForGit = currentRoot
        let wantGit = (effectiveKind == "code" && !isRemoteFile && (payload["error"] == nil) && (payload["loading"] as? Bool != true))
        webView.evaluateJavaScript("window.__herdrRender(\(json));") { [weak self] _, err in
            guard let self, self.currentGens().load == gen else { return }
            if let err {
                let msg = "Preview render failed: \(err.localizedDescription)"
                self.loadError = msg
                self.lastDocInfo = ["ready": false, "error": msg, "docGen": gen]
                if let errJson = self.jsonLiteral(msg), let lblJson = self.jsonLiteral(self.currentLabel) {
                    self.webView.evaluateJavaScript("if (window.__herdrRenderError) window.__herdrRenderError(\(lblJson), \(errJson));", completionHandler: nil)
                }
                self.onSnapshotDirty?()
                self.onStateChanged?()
                return
            }
            if self.findOpen && !self.findQuery.isEmpty {
                self.runWebFind(self.findQuery, stepDelta: 0, reset: true)
            }
            if wantGit {
                self.loadGitHunksAsync(filePath: pathForGit, fileRoot: rootForGit, expectedPath: pathForGit, expectedVersion: versionForGit)
            }
            self.onSnapshotDirty?()
        }
    }

    func applyTheme(_ theme: PreviewTheme) {
        view.layer?.backgroundColor = theme.surface.cgColor
        pendingTheme = theme
        findBar.applyTheme(theme)
        syncFindBarState()

        let dict: [String: Any] = [
            "dark": theme.dark,
            "contrast": theme.contrast,
            "solid": theme.solid,
            "reduceMotion": theme.reduceMotion,
            "windowActive": theme.windowActive,
            "surface": theme.surfaceHex,
            "raised": theme.raisedHex,
            "popover": theme.popoverHex,
            "chrome": theme.chromeHex,
            "border": theme.borderHex,
            "accent": theme.accentHex,
            "accentFg": theme.accentFgHex,
            "foreground": theme.foregroundHex,
            "muted": theme.mutedHex,
            "dim": theme.dimHex,
            "hover": theme.hoverHex,
            "selected": theme.selectedHex,
            "ansi1": theme.ansi1Hex,
            "ansi2": theme.ansi2Hex,
            "ansi3": theme.ansi3Hex,
            "ansi4": theme.ansi4Hex,
            "ansi5": theme.ansi5Hex,
            "ansi6": theme.ansi6Hex,
            "codeFont": theme.codeFont,
            "codeSize": Double(theme.codeSize),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8) else { return }
        guard shellLoaded, json != lastThemeJSON else { return }
        // The shell resubmits diagrams only when the light/dark palette changes.
        if let lastMermaidDark, lastMermaidDark != theme.dark {
            _ = bumpMermaidGen()
            mermaidRenderedKeys.removeAll()
        }
        lastMermaidDark = theme.dark
        lastThemeJSON = json
        webView.evaluateJavaScript("window.__herdrApplyTheme(\(json));", completionHandler: nil)
    }

    func handleCommand(_ cmd: SlotCommand) -> Bool {
        switch cmd.name {
        case "web.findOpen":
            openFind(focusField: true)
            if let q = cmd.str, !q.isEmpty {
                findQuery = q
                syncFindBarState(setQuery: q)
                runWebFind(q, stepDelta: 0, reset: true)
            }
        case "web.findQuery":
            let q = cmd.str ?? ""
            if !findOpen && !q.isEmpty { openFind(focusField: false) }
            findQuery = q
            syncFindBarState(setQuery: q)
            runWebFind(q, stepDelta: 0, reset: true)
        case "web.findNext":
            if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: 1, reset: false) }
        case "web.findPrev":
            if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: -1, reset: false) }
        case "web.findClose":
            closeFind()
        case "web.findToggleCase":
            findCaseSensitive.toggle()
            syncFindBarState()
            if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: 0, reset: true) }
        case "web.findToggleRegex":
            findRegex.toggle()
            syncFindBarState()
            if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: 0, reset: true) }
        case "table.selectSheet":
            guard !currentPath.isEmpty else { return false }
            if let idx = cmd.num {
                let sheetIdx = max(0, Int(idx))
                preferredRichSheet = sheetIdx
                if let sName = cmd.str, !sName.isEmpty {
                    preferredRichSheetName = sName
                } else if let sheets = lastDocInfo["sheets"] as? [String], sheetIdx < sheets.count {
                    preferredRichSheetName = sheets[sheetIdx]
                }
                loadRichDataAsync(args: ["--sheet", currentPath, String(sheetIdx)], kind: "table", filePath: currentPath, version: currentVersion, label: currentLabel, docGen: currentGens().load)
            }
        case "table.selectTable":
            guard !currentPath.isEmpty else { return false }
            if let tbl = cmd.str, !tbl.isEmpty {
                preferredRichTable = tbl
                loadRichDataAsync(args: ["--sqlite", currentPath, tbl], kind: "table", filePath: currentPath, version: currentVersion, label: currentLabel, docGen: currentGens().load)
            }
        case "image.fit", "image.actual", "image.zoomIn", "image.zoomOut", "image.toggleBackdrop",
             "web.copyAll", "web.scrollAnchor", "notebook.toggleToc", "notebook.collapseAll", "notebook.expandAll",
             "code.toggleWrap", "code.toggleAllHunks", "code.foldAll", "code.unfoldAll", "code.copySelected",
             "table.copyTsv", "table.copyMarkdown", "table.copyRow", "table.clearSort", "table.sortCol",
             "tree.expandAll", "tree.collapseAll", "tree.copyPath", "tree.copyValue",
             "archive.toggleView", "archive.setView", "archive.expandAll", "archive.collapseAll", "archive.copyListing":
            if loadError != nil { return true }
            let gen = currentGens().load
            guard shellLoaded, lastDocInfo["ready"] as? Bool == true,
                  lastDocInfo["docGen"] as? Int == gen,
                  let jsStr = jsonLiteral(cmd.name) else { return false }
            // The host publishes the acknowledgement before WebKit can report its new state.
            if cmd.name == "notebook.toggleToc" {
                lastDocInfo["tocOpen"] = cmd.flag ?? !(lastDocInfo["tocOpen"] as? Bool ?? false)
                onSnapshotDirtyDeferred?(0.18)
            } else if cmd.name == "code.toggleWrap" {
                lastDocInfo["wrap"] = cmd.flag ?? !(lastDocInfo["wrap"] as? Bool ?? false)
            }
            let argJson: String
            if let s = cmd.str, let enc = jsonLiteral(s) { argJson = enc }
            else if let n = cmd.num { argJson = String(n) }
            else if let flag = cmd.flag { argJson = flag ? "true" : "false" }
            else { argJson = "null" }
            webView.evaluateJavaScript("window.__herdrCommand(\(jsStr), \(argJson));") { [weak self] _, error in
                guard error != nil, let self, self.currentGens().load == gen else { return }
                self.onSnapshotDirty?()
            }
            return true
        default:
            break
        }
        onSnapshotDirty?()
        return true
    }

    func handleKeyShortcut(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .shift, .control, .option])
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        if lightboxOpen {
            if consumesLightboxClose(keyCode: event.keyCode, key: key, mods: mods) {
                dismissLightbox()
                return true
            }
            if let action = PreviewZoomShortcut(event) {
                webView.evaluateJavaScript("window.__herdrCommand('zoom.\(action.rawValue)')", completionHandler: nil)
                return true
            }
            // The host owns these, including Find. Never fall through to document Find.
            if mods.contains(.command) || (mods.contains(.control) && event.keyCode == 48) {
                dismissLightbox()
            }
            return false
        }
        if kind != "image" {
            if mods == .command && key == "f" {
                openFind(focusField: true)
                return true
            }
            if mods == .command && key == "g" && findOpen {
                if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: 1, reset: false) }
                return true
            }
            if mods == [.command, .shift] && key == "g" && findOpen {
                if !findQuery.isEmpty { runWebFind(findQuery, stepDelta: -1, reset: false) }
                return true
            }
            if event.keyCode == 53 && findOpen {
                closeFind()
                return true
            }
        } else if let action = PreviewZoomShortcut(event), action != .actual {
            let command = action == .zoomIn ? "zoomIn" : action == .zoomOut ? "zoomOut" : "fit"
            webView.evaluateJavaScript("window.__herdrCommand('image.\(command)')", completionHandler: nil)
            return true
        }
        // For virtualized data views (table/tree/archive), route Cmd+A / Cmd+C to model-aware handler
        // ONLY when the native GlassFindBar text field does NOT have focus.
        let findFieldHasFocus = findOpen && (view.window?.firstResponder as? NSView)?.isDescendant(of: findBar) == true
        if !findFieldHasFocus && (effectiveKind == "table" || effectiveKind == "tree" || effectiveKind == "archive") {
            if mods == .command && key == "a" {
                webView.evaluateJavaScript("window.__herdrVirtualSelectAll && window.__herdrVirtualSelectAll();", completionHandler: nil)
                return true
            }
            if mods == .command && key == "c" {
                webView.evaluateJavaScript("window.__herdrVirtualCopy && window.__herdrVirtualCopy();", completionHandler: nil)
                return true
            }
        }
        return false
    }

    private func openFind(focusField: Bool) {
        dismissLightbox()
        findOpen = true
        findBar.presentAnimated(focusField: focusField)
        webView.evaluateJavaScript("document.body.classList.add('find-open');", completionHandler: nil)
        onStateChanged?()
    }

    private func closeFind(switchingKind: Bool = false) {
        findOpen = false
        findQuery = ""
        findCurrent = 0
        findTotal = 0
        findInvalidRegex = false
        findUnsafeRegex = false
        findTruncated = false
        findBar.dismiss()
        syncFindBarState(setQuery: "")
        if !switchingKind {
            webView.evaluateJavaScript("document.body.classList.remove('find-open'); window.__herdrFindClear();", completionHandler: nil)
        }
        if !switchingKind || (view.window?.firstResponder as? NSView)?.isDescendant(of: findBar) == true {
            view.window?.makeFirstResponder(webView)
        }
        if !switchingKind {
            onSnapshotDirty?()
            onStateChanged?()
        }
    }

    private func runWebFind(_ query: String, stepDelta: Int, reset: Bool) {
        findQuery = query
        guard let qJson = jsonLiteral(query) else { return }
        let optsJson = "{\"caseSensitive\":\(findCaseSensitive ? "true" : "false"),\"regex\":\(findRegex ? "true" : "false")}"
        let js = "window.__herdrFind(\(qJson), \(stepDelta), \(reset ? "true" : "false"), \(optsJson));"
        let gen = currentGens().load
        webView.evaluateJavaScript(js) { [weak self] result, _ in
            guard let self, self.currentGens().load == gen, self.findQuery == query else { return }
            if let dict = result as? [String: Any] {
                self.findCurrent = dict["current"] as? Int ?? 0
                self.findTotal = dict["total"] as? Int ?? 0
                self.findInvalidRegex = dict["invalidRegex"] as? Bool ?? false
                self.findUnsafeRegex = dict["unsafeRegex"] as? Bool ?? false
                self.findTruncated = dict["truncated"] as? Bool ?? false
                self.syncFindBarState()
            }
            self.onSnapshotDirty?()
            self.onStateChanged?()
        }
    }

    // MARK: - Background Git Diff Hunk Loader (for Code Viewer)

    private func loadGitHunksAsync(filePath: String, fileRoot: String, expectedPath: String, expectedVersion: String) {
        // Git's working-tree diff reopens the document by name. A linked file
        // may only be read through the directory-constrained descriptor.
        guard access == .direct else { return }
        let gen = bumpGitGen()
        let cwd = !fileRoot.isEmpty ? fileRoot : URL(fileURLWithPath: filePath).deletingLastPathComponent().path
        gitQueue.async { [weak self] in
            guard let self, self.currentGens().git == gen else { return }
            let stRes = self.runProcessBounded(
                executable: "/usr/bin/git",
                arguments: ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--", filePath],
                cwd: cwd,
                maxStdout: 64 * 1024,
                captureStderr: false,
                timeoutSec: 6.0,
                shouldCancel: { self.currentGens().git != gen }
            )
            guard self.currentGens().git == gen else { return }
            let statusOut = (stRes.status == 0 && !stRes.timedOut) ? String(data: stRes.stdout, encoding: .utf8) : nil
            guard let statusOut, !statusOut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                DispatchQueue.main.async { self.deliverGitHunks([], gen: gen, path: expectedPath, version: expectedVersion) }
                return
            }
            if statusOut.hasPrefix("??") {
                let added: [[String: Any]] = [["line": 0, "count": 1_000_000, "kind": "added", "oldStart": 0, "old": [String]()]]
                DispatchQueue.main.async { self.deliverGitHunks(added, gen: gen, path: expectedPath, version: expectedVersion) }
                return
            }
            let diffRes = self.runProcessBounded(
                executable: "/usr/bin/git",
                arguments: ["--no-optional-locks", "-c", "core.fsmonitor=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", filePath],
                cwd: cwd,
                maxStdout: 4 * 1024 * 1024,
                captureStderr: false,
                timeoutSec: 8.0,
                shouldCancel: { self.currentGens().git != gen }
            )
            guard self.currentGens().git == gen else { return }
            let diffOut = (diffRes.status == 0 && !diffRes.timedOut) ? (String(data: diffRes.stdout, encoding: .utf8) ?? "") : ""
            let hunks = parseUnifiedDiffHunks(diffOut)
            DispatchQueue.main.async { self.deliverGitHunks(hunks, gen: gen, path: expectedPath, version: expectedVersion) }
        }
    }

    private func deliverGitHunks(_ hunks: [[String: Any]], gen: Int, path: String, version: String) {
        guard gen == currentGens().git, path == currentPath, version == currentVersion, effectiveKind == "code", shellLoaded else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: hunks),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__herdrCodeHunks(\(json));", completionHandler: nil)
    }

    // MARK: - WKNavigationDelegate (Strict Zero-Network & Trusted Shell Boundary)

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, navigation === shellNavigation, webView.url == PreviewWebView.shellURL else { return }
        shellNavigation = nil
        shellLoaded = true
        lastThemeJSON = ""
        if let theme = pendingTheme { applyTheme(theme) }
        flushRender()
    }

    private func shellFailed(_ message: String) {
        shellNavigation = nil
        shellLoaded = false
        awaitingCleanFrame = false
        dismissLightbox(notifyPage: false)
        loadError = message
        lastDocInfo = ["ready": false, "error": message, "docGen": currentGens().load]
        onStateChanged?()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard let navigation, navigation === shellNavigation else { return }
        shellFailed("Unable to load the preview shell.")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard let navigation, navigation === shellNavigation else { return }
        shellFailed("Unable to finish loading the preview shell.")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        shellLoaded = false
        awaitingCleanFrame = false
        shellNavigation = nil
        dismissLightbox(notifyPage: false)
        lastThemeJSON = ""
        _ = bumpMermaidGen()
        mermaidRenderedKeys.removeAll()
        let curGen = currentGens().load
        lastDocInfo = ["ready": false, "docGen": curGen]
        guard webCrashRetries < 3 else {
            shellFailed("Preview renderer terminated repeatedly.")
            return
        }
        webCrashRetries += 1
        // A running reader will deliver its pending payload to the replacement shell.
        if pendingPayload == nil, lastRenderedDocIdentity == lastDocIdentity, lastRenderedGen == curGen {
            pendingPayload = lastRenderedPayload
        }
        loadTrustedShell()
        onStateChanged?()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // ONLY allow main-frame document navigation to the exact bundled shell entry point.
        // Passive image loads (`herdr-preview://file/...`) never trigger top-level navigation.
        if url.scheme == "herdr-preview" && url.host == "shell" && url.path == "/index.html" &&
            (navigationAction.targetFrame?.isMainFrame ?? true) {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated,
           previewAllowsExternalLink(url) {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    static func validatedPayload(_ body: [String: Any]) -> [String: String]? {
        guard let kind = body["mediaKind"] as? String else { return nil }
        let title = String((body["title"] as? String ?? "Image").prefix(512))
        switch kind {
        case "image":
            guard let src = body["src"] as? String, src.utf8.count <= 16 * 1024 * 1024 else { return nil }
            if src.hasPrefix("herdr-preview://file/") {
                guard let url = URL(string: src), url.host == "file", url.path.count > 1,
                      !url.path.contains("\0") else { return nil }
            } else {
                guard let comma = src.firstIndex(of: ","),
                      ["data:image/png;base64", "data:image/jpeg;base64", "data:image/gif;base64",
                       "data:image/webp;base64"].contains(String(src[..<comma])),
                      let bytes = Data(base64Encoded: String(src[src.index(after: comma)...])), !bytes.isEmpty else { return nil }
            }
            return ["mediaKind": kind, "src": src, "title": title]
        case "svg":
            guard let svg = body["svg"] as? String, svg.utf8.count <= 2 * 1024 * 1024,
                  svg.range(of: #"^\s*<svg(?:\s|/?>)"#, options: .regularExpression) != nil else { return nil }
            // The shell rebuilds the vector with sanitizeSvgElement before inserting it.
            return ["mediaKind": kind, "svg": svg, "title": title]
        default:
            return nil
        }
    }

    private func matchesDocument(_ body: [String: Any]) -> Bool {
        guard let generation = body["docGen"] as? NSNumber,
              CFGetTypeID(generation) != CFBooleanGetTypeID() else { return false }
        return generation == NSNumber(value: currentGens().load)
    }

    private func openLightbox(_ body: [String: Any]) {
        let gen = currentGens().load
        guard visible, view.window?.isVisible == true, shellLoaded, !lightboxOpen,
              lastRenderedGen == gen, loadError == nil, matchesDocument(body),
              let payload = Self.validatedPayload(body) else { return }
        lightboxID &+= 1
        let id = lightboxID
        lightboxOpen = true
        if findOpen { findBar.isHidden = true }
        view.window?.makeFirstResponder(webView)
        webView.callAsyncJavaScript("return window.__herdrOpenLightbox(payload, docGen, id)",
                                    arguments: ["payload": payload, "docGen": gen, "id": id],
                                    in: nil, in: .page) { [weak self] result in
            guard let self, self.lightboxID == id, self.currentGens().load == gen else { return }
            if (try? result.get() as? Bool) != true { self.dismissLightbox() }
        }
    }

    private func dismissLightbox(notifyPage: Bool = true) {
        guard lightboxOpen else { return }
        lightboxOpen = false
        lightboxID &+= 1
        findBar.isHidden = !findOpen
        guard shellLoaded else { awaitingCleanFrame = false; return }
        let id = lightboxID
        awaitingCleanFrame = true
        // A hidden WebKit page may suspend animation frames. Keep the old clean
        // stand-in until this exact dismissal has painted, even on warm return.
        webView.callAsyncJavaScript("""
            if (closeDialog) window.__herdrCloseLightbox();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            return true;
            """, arguments: ["closeDialog": notifyPage], in: nil, in: .page) { [weak self] result in
            guard let self, self.lightboxID == id, case .success = result else { return }
            self.awaitingCleanFrame = false
            self.onSnapshotDirty?()
        }
    }

    // MARK: - WKScriptMessageHandler (Origin-Verified Bridge)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard PreviewWebView.isTrustedShellFrame(message.frameInfo) else { return }
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        guard shellLoaded else { return }
        switch type {
        case "openMediaWindow":
            openLightbox(body)
        case "lightboxState":
            guard matchesDocument(body), body["id"] as? Int == lightboxID,
                  let open = body["open"] as? Bool else { return }
            if !open { dismissLightbox(notifyPage: false) }
        case "copy":
            if let text = body["text"] as? String {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            }
        case "copyRefused":
            if let msgGen = body["docGen"] as? Int, msgGen != currentGens().load { break }
            lastDocInfo["copyRefused"] = (body["reason"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                ?? "Value exceeds copy limit."
            onSnapshotDirty?()
            onStateChanged?()
        case "openExternal":
            if let raw = body["url"] as? String, let url = URL(string: raw),
               previewAllowsExternalLink(url) {
                NSWorkspace.shared.open(url)
            }
        case "openFile", "openLink":
            guard matchesDocument(body), visible, view.window?.isVisible == true,
                  !lightboxOpen, loadError == nil, lastRenderedGen == currentGens().load else { return }
            let docForConfinement = isRemoteFile ? currentLogicalPath : currentPath
            let rootForConfinement: String
            if case let .confined(root, _) = access { rootForConfinement = root }
            else { rootForConfinement = isRemoteFile ? currentLogicalRoot : currentRoot }
            if let raw = body["path"] as? String,
               let path = confinedPreviewLink(raw, document: docForConfinement, root: rootForConfinement,
                                              isRemote: isRemoteFile, confinedToRoot: access != .direct,
                                              logicalRoot: currentLogicalRoot) {
                let anchor = body["anchor"] as? String
                let srcId = (body["sourceLogicalId"] as? String).flatMap({ $0.isEmpty ? nil : $0 }) ?? lastDocIdentity
                guard srcId == lastDocIdentity else { return }
                onOpenFileLink?(path, anchor, srcId)
            }
        case "renderMermaid":
            if let msgGen = body["docGen"] as? Int, msgGen != currentGens().load { break }
            if let id = body["id"] as? String, let source = body["source"] as? String {
                let dark = body["dark"] as? Bool ?? true
                renderMermaidAsync(id: id, source: source, dark: dark)
            }
        case "loadRichTarget":
            if let msgGen = body["docGen"] as? Int, msgGen != currentGens().load { break }
            if !currentPath.isEmpty {
                if let idx = body["sheetIndex"] as? Int {
                    let sIdx = max(0, idx)
                    preferredRichSheet = sIdx
                    if let sName = body["sheetName"] as? String, !sName.isEmpty {
                        preferredRichSheetName = sName
                    } else if let sheets = lastDocInfo["sheets"] as? [String], sIdx < sheets.count {
                        preferredRichSheetName = sheets[sIdx]
                    }
                    loadRichDataAsync(args: ["--sheet", currentPath, String(sIdx)], kind: "table", filePath: currentPath, version: currentVersion, label: currentLabel, docGen: currentGens().load)
                } else if let tbl = body["tableName"] as? String, !tbl.isEmpty {
                    preferredRichTable = tbl
                    loadRichDataAsync(args: ["--sqlite", currentPath, tbl], kind: "table", filePath: currentPath, version: currentVersion, label: currentLabel, docGen: currentGens().load)
                }
            }
        case "findSync":
            if let msgGen = body["docGen"] as? Int, msgGen != currentGens().load { break }
            self.findCurrent = body["current"] as? Int ?? 0
            self.findTotal = body["total"] as? Int ?? 0
            self.findInvalidRegex = body["invalidRegex"] as? Bool ?? false
            self.findUnsafeRegex = body["unsafeRegex"] as? Bool ?? false
            self.findTruncated = body["truncated"] as? Bool ?? false
            self.syncFindBarState()
            self.onStateChanged?()
        case "docState":
            let curGen = currentGens().load
            if let msgGen = body["docGen"] as? Int, msgGen != curGen { break }
            var info = body
            if info["docGen"] == nil { info["docGen"] = curGen }
            lastDocInfo = info
            if let err = body["error"] as? String {
                dismissLightbox()
                loadError = err
            } else if (body["ready"] as? Bool) == true {
                loadError = nil
                if let sheets = body["sheets"] as? [String],
                   let active = body["activeSheet"] as? Int,
                   active >= 0, active < sheets.count {
                    preferredRichSheet = active
                    preferredRichSheetName = sheets[active]
                }
            }
            if body["animating"] as? Bool == true {
                onSnapshotDirtyDeferred?(0.18)
            } else {
                onSnapshotDirty?()
            }
            onStateChanged?()
        case "snapshotDirty":
            if let msgGen = body["docGen"] as? Int, msgGen != currentGens().load { break }
            if let ms = body["delayMs"] as? Double ?? (body["delayMs"] as? Int).map(Double.init), ms > 0 {
                onSnapshotDirtyDeferred?(min(max(ms / 1000.0, 0.025), 0.5))
            } else {
                onSnapshotDirty?()
            }
        default:
            break
        }
    }

    // MARK: - Trusted Local mmdr Vector SVG Renderer

    static func mermaidArguments(dark: Bool, configPath: String?) -> [String] {
        var args = ["-i", "-", "-e", "svg", "-t", dark ? "dark" : "modern"]
        if let configPath, !configPath.isEmpty { args += ["-c", configPath] }
        return args
    }

    static func mermaidConfigPath(dark: Bool, resourceURL: URL? = Bundle.main.resourceURL) -> String? {
        guard let resourceURL, resourceURL.isFileURL else { return nil }
        let web = resourceURL.appendingPathComponent("web")
        let path = web.appendingPathComponent("mermaid-\(dark ? "dark" : "light").json").path
        var st = stat()
        guard lstat(web.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR,
              lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG,
              FileManager.default.isReadableFile(atPath: path) else { return nil }
        return path
    }

    private static func findMmdrBinary() -> String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [
            home + "/.local/bin/mmdr",
            "/opt/homebrew/bin/mmdr",
            "/usr/local/bin/mmdr",
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    private func renderMermaidAsync(id: String, source: String, dark: Bool) {
        let gen = currentGens().mermaid
        if !mermaidAdmittedIds.contains(id) {
            guard mermaidAdmittedIds.count < WebSlotView.maxMermaidPerDoc else {
                deliverMermaid(id: id, svg: nil, error: "Diagram cap (16 per file) reached.", gen: gen)
                return
            }
            mermaidAdmittedIds.insert(id)
        }
        let renderKey = "\(id)|\(dark ? "d" : "l")"
        guard !mermaidRenderedKeys.contains(renderKey) else { return }
        mermaidRenderedKeys.insert(renderKey)

        guard source.utf8.count <= 32 * 1024, source.split(separator: "\n").count <= 512 else {
            deliverMermaid(id: id, svg: nil, error: "Mermaid diagram exceeds size limit.", gen: gen)
            return
        }
        let range = NSRange(source.startIndex..<source.endIndex, in: source)
        if let re = WebSlotView.mermaidForbidden, re.firstMatch(in: source, range: range) != nil {
            deliverMermaid(id: id, svg: nil, error: "Diagram contains disallowed external resource directive.", gen: gen)
            return
        }
        guard let bin = WebSlotView.findMmdrBinary() else {
            deliverMermaid(id: id, svg: nil, error: "Local mmdr binary not found.", gen: gen)
            return
        }
        mermaidQueue.async { [weak self] in
            guard let self, self.currentGens().mermaid == gen else { return }
            let input = Data(source.utf8)
            let run = { (cfgPath: String?) in
                self.runProcessBounded(
                    executable: bin,
                    arguments: WebSlotView.mermaidArguments(dark: dark, configPath: cfgPath),
                    stdinData: input,
                    maxStdout: WebSlotView.maxMermaidSvgBytes,
                    captureStderr: false,
                    timeoutSec: 6.0,
                    shouldCancel: { self.currentGens().mermaid != gen }
                )
            }
            let cfgPath = WebSlotView.mermaidConfigPath(dark: dark)
            var res = run(cfgPath)
            if cfgPath != nil, !res.timedOut, self.currentGens().mermaid == gen,
               res.status != 0 || res.stdout.range(of: Data("<svg".utf8)) == nil {
                res = run(nil)
            }
            guard self.currentGens().mermaid == gen else { return }
            if res.timedOut {
                DispatchQueue.main.async { self.deliverMermaid(id: id, svg: nil, error: "Mermaid renderer timed out.", gen: gen) }
            } else if res.stdoutTruncated {
                DispatchQueue.main.async { self.deliverMermaid(id: id, svg: nil, error: "Mermaid SVG exceeds output size limit.", gen: gen) }
            } else if res.status == 0, let rawSvg = String(data: res.stdout, encoding: .utf8), rawSvg.contains("<svg") {
                let clean = WebSlotView.sanitizeSvg(rawSvg)
                DispatchQueue.main.async { self.deliverMermaid(id: id, svg: clean, error: nil, gen: gen) }
            } else {
                DispatchQueue.main.async { self.deliverMermaid(id: id, svg: nil, error: "Mermaid diagram syntax could not be rendered.", gen: gen) }
            }
        }
    }

    private static func sanitizeSvg(_ svg: String) -> String {
        var s = svg
        s = s.replacingOccurrences(of: #"<script[\s\S]*?</script>"#, with: "", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"<foreignObject[\s\S]*?</foreignObject>"#, with: "", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"\son[a-z]+\s*=\s*"[^"]*""#, with: "", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"\son[a-z]+\s*=\s*'[^']*'"#, with: "", options: [.regularExpression, .caseInsensitive])
        return s
    }

    private func deliverMermaid(id: String, svg: String?, error: String?, gen: Int) {
        guard gen == currentGens().mermaid, shellLoaded else { return }
        guard let idJson = jsonLiteral(id),
              let svgJson = svg.flatMap({ jsonLiteral($0) }) ?? Optional("null"),
              let errJson = error.flatMap({ jsonLiteral($0) }) ?? Optional("null") else { return }
        webView.evaluateJavaScript("window.__herdrMermaidResult(\(idJson), \(svgJson), \(errJson));", completionHandler: nil)
    }

    private func jsonLiteral(_ str: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [str]),
              let arr = String(data: data, encoding: .utf8),
              arr.count >= 2 else { return nil }
        return String(arr.dropFirst().dropLast())
    }

    // MARK: - Background M4 Rich File Loader (read_rich_file.py)

    private func richHelperScriptPath() -> String? {
        guard !homePath.isEmpty else { return nil }
        let p = homePath + "/mods/echo-files/read_rich_file.py"
        return FileManager.default.fileExists(atPath: p) ? p : nil
    }

    private func runRichHelper(args: [String], access: PreviewFileAccess, shouldCancel: (() -> Bool)? = nil) -> ([String: Any]?, String?) {
        guard let script = richHelperScriptPath() else {
            return (nil, "Rich file helper script not found.")
        }
        guard args.count >= 2, let reader = PreviewReaderFile(args[1], access: access, sqlite: args[0] == "--sqlite")
        else { return (nil, "Unable to read the linked document within its preview root.") }
        defer { withExtendedLifetime(reader) {} }
        var safeArgs = args
        safeArgs[1] = reader.path
        let res = runProcessBounded(
            executable: "/usr/bin/python3",
            arguments: [script] + safeArgs,
            maxStdout: 32 * 1024 * 1024,
            maxStderr: 64 * 1024,
            captureStderr: true,
            timeoutSec: 20.0,
            shouldCancel: shouldCancel
        )
        if res.timedOut {
            return (nil, "Timed out reading file.")
        }
        if res.stdoutTruncated {
            return (nil, "File preview output exceeds size limit.")
        }
        if let obj = (try? JSONSerialization.jsonObject(with: res.stdout)) as? [String: Any] {
            if let errMsg = obj["error"] as? String, !errMsg.isEmpty {
                return (nil, errMsg)
            }
            if res.status == 0 {
                return (obj, nil)
            }
        }
        let errStr = String(data: res.stderr, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return (nil, errStr.isEmpty ? "Unable to preview this file." : errStr)
    }

    private func loadRichDataAsync(args: [String], kind: String, filePath: String, version: String, label: String, docGen: Int, preserveSheetByName: Bool = false) {
        // A sheet/table switch can be followed by Copy in the same command batch.
        lastDocInfo["ready"] = false
        let gen = bumpRichGen()
        let access = self.access
        richQueue.async { [weak self] in
            guard let self, self.currentGens().rich == gen, self.currentGens().load == docGen else { return }
            let (dict, errMsg) = self.runRichHelper(args: args, access: access, shouldCancel: {
                let g = self.currentGens()
                return g.rich != gen || g.load != docGen
            })
            DispatchQueue.main.async {
                let g = self.currentGens()
                guard gen == g.rich, docGen == g.load, filePath == self.currentPath else { return }
                if let dict,
                   preserveSheetByName,
                   let wantedName = self.preferredRichSheetName,
                   let sheets = dict["sheets"] as? [String],
                   let active = dict["activeSheet"] as? Int,
                   let movedIdx = sheets.firstIndex(of: wantedName),
                   movedIdx != active {
                    self.preferredRichSheet = movedIdx
                    self.loadRichDataAsync(args: ["--sheet", filePath, String(movedIdx)], kind: kind, filePath: filePath, version: version, label: label, docGen: docGen, preserveSheetByName: false)
                    return
                }
                var payload = self.basePayload(kind: kind, filePath: filePath, version: version, label: label)
                if let dict {
                    if let sheets = dict["sheets"] as? [String],
                       let active = dict["activeSheet"] as? Int,
                       active >= 0, active < sheets.count {
                        self.preferredRichSheet = active
                        self.preferredRichSheetName = sheets[active]
                    }
                    payload["richData"] = dict
                    self.loadError = nil
                } else {
                    let msg = errMsg ?? "Unable to preview this file."
                    payload["error"] = msg
                    self.loadError = msg
                }
                self.pendingPayload = payload
                if self.shellLoaded { self.flushRender() }
            }
        }
    }

    private func loadBinaryPlistCodeAsync(filePath: String, version: String, label: String, docGen: Int) {
        let gen = bumpRichGen()
        let access = self.access
        richQueue.async { [weak self] in
            guard let self, self.currentGens().rich == gen, self.currentGens().load == docGen else { return }
            let (dict, errMsg) = self.runRichHelper(args: ["--structured", filePath], access: access, shouldCancel: {
                let g = self.currentGens()
                return g.rich != gen || g.load != docGen
            })
            DispatchQueue.main.async {
                let g = self.currentGens()
                guard gen == g.rich, docGen == g.load, filePath == self.currentPath else { return }
                if let codeText = dict?["codeText"] as? String {
                    var payload = self.basePayload(kind: "code", filePath: filePath, version: version, label: label)
                    payload["text"] = codeText
                    self.loadError = nil
                    self.pendingPayload = payload
                    if self.shellLoaded { self.flushRender() }
                } else {
                    self.showErrorPayload(kind: "code", filePath: filePath, version: version, label: label, message: errMsg ?? "Unable to read binary plist.")
                }
            }
        }
    }

    func onHide() {
        visible = false
        webView.endInactiveHover()
        dismissLightbox()
        if shellLoaded { webView.evaluateJavaScript("window.__herdrPreviewHidden()", completionHandler: nil) }
    }

    func onShow() { visible = true }

    func onClose() {
        if visible { onHide() }
        shellNavigation = nil
        shellLoaded = false
        schemeHandler.allowedFilePath = ""
        schemeHandler.allowedDirs = []
        webView.navigationDelegate = nil
        _ = bumpLoadAndWorkers()
        cancelRunningProcesses()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "herdr")
        webView.stopLoading()
    }

    func docState() -> [String: Any] {
        var out: [String: Any] = [
            "kind": effectiveKind,
            "ready": (lastDocInfo["ready"] as? Bool ?? shellLoaded) && loadError == nil,
            "error": loadError ?? NSNull(),
            "filePath": currentPath,
            "isDatabricks": detectedDatabricks || (lastDocInfo["isDatabricks"] as? Bool ?? false),
        ]
        if effectiveKind == "markdown" {
            out["headings"] = lastDocInfo["headings"] as? Int ?? 0
            out["mermaidCount"] = lastDocInfo["mermaidCount"] as? Int ?? 0
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        } else if effectiveKind == "notebook" {
            out["format"] = lastDocInfo["format"] as? String ?? "jupyter"
            out["language"] = lastDocInfo["language"] as? String ?? ""
            out["cellCount"] = lastDocInfo["cellCount"] as? Int ?? 0
            out["tocCount"] = lastDocInfo["tocCount"] as? Int ?? 0
            out["tocOpen"] = lastDocInfo["tocOpen"] as? Bool ?? false
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        } else if effectiveKind == "code" {
            out["language"] = lastDocInfo["language"] as? String
                ?? initialCodeLanguage(fileExtension: URL(fileURLWithPath: currentPath).pathExtension.lowercased())
            out["lineCount"] = lastDocInfo["lineCount"] as? Int ?? 0
            out["truncated"] = lastDocInfo["truncated"] as? Bool ?? false
            out["wrap"] = lastDocInfo["wrap"] as? Bool ?? false
            out["hunkCount"] = lastDocInfo["hunkCount"] as? Int ?? 0
            out["expandableHunks"] = lastDocInfo["expandableHunks"] as? Int ?? 0
            out["allHunksOpen"] = lastDocInfo["allHunksOpen"] as? Bool ?? false
            out["foldCount"] = lastDocInfo["foldCount"] as? Int ?? 0
            out["foldedCount"] = lastDocInfo["foldedCount"] as? Int ?? 0
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        } else if effectiveKind == "image" {
            out["naturalWidth"] = lastDocInfo["naturalWidth"] as? Int ?? 0
            out["naturalHeight"] = lastDocInfo["naturalHeight"] as? Int ?? 0
            out["zoom"] = lastDocInfo["zoom"] as? Double ?? 1.0
            out["fitMode"] = lastDocInfo["fitMode"] as? Bool ?? true
            out["checker"] = lastDocInfo["checker"] as? Bool ?? false
        } else if effectiveKind == "table" {
            out["format"] = lastDocInfo["format"] as? String ?? "TABLE"
            out["rowCount"] = lastDocInfo["rowCount"] as? Int ?? 0
            out["totalRows"] = lastDocInfo["totalRows"] as? Int ?? 0
            out["colCount"] = lastDocInfo["colCount"] as? Int ?? 0
            out["truncated"] = lastDocInfo["truncated"] as? Bool ?? false
            out["sortCol"] = lastDocInfo["sortCol"] as? Int ?? -1
            out["sortColName"] = lastDocInfo["sortColName"] as? String ?? ""
            out["sortDir"] = lastDocInfo["sortDir"] as? String ?? "none"
            out["sheets"] = lastDocInfo["sheets"] as? [String] ?? []
            out["activeSheet"] = lastDocInfo["activeSheet"] as? Int ?? 0
            out["tables"] = lastDocInfo["tables"] as? [String] ?? []
            out["activeTable"] = lastDocInfo["activeTable"] as? String ?? ""
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        } else if effectiveKind == "tree" {
            out["format"] = lastDocInfo["format"] as? String ?? "TREE"
            out["nodeCount"] = lastDocInfo["nodeCount"] as? Int ?? 0
            out["visibleNodes"] = lastDocInfo["visibleNodes"] as? Int ?? 0
            out["truncated"] = lastDocInfo["truncated"] as? Bool ?? false
            out["selectedPath"] = lastDocInfo["selectedPath"] as? String ?? "$"
            if let reason = lastDocInfo["copyRefused"] as? String {
                out["copyRefused"] = reason
            }
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        } else if effectiveKind == "archive" {
            out["format"] = lastDocInfo["format"] as? String ?? "ARCHIVE"
            out["entryCount"] = lastDocInfo["entryCount"] as? Int ?? 0
            out["fileCount"] = lastDocInfo["fileCount"] as? Int ?? 0
            out["dirCount"] = lastDocInfo["dirCount"] as? Int ?? 0
            out["totalSize"] = lastDocInfo["totalSize"] as? Int ?? 0
            out["compressedSize"] = lastDocInfo["compressedSize"] as? Int ?? 0
            out["truncated"] = lastDocInfo["truncated"] as? Bool ?? false
            out["viewMode"] = lastDocInfo["viewMode"] as? String ?? "tree"
            out["findOpen"] = findOpen
            out["findQuery"] = findQuery
            out["findCaseSensitive"] = findCaseSensitive
            out["findRegex"] = findRegex
            out["findCurrent"] = findCurrent
            out["findTotal"] = findTotal
            out["findInvalid"] = findInvalidRegex
            out["findUnsafe"] = findUnsafeRegex
            out["findTruncated"] = findTruncated
        }
        return out
    }
}
