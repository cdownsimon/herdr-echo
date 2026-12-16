import AppKit
import CoreServices
import CryptoKit
import UniformTypeIdentifiers
import WebKit

final class BrowserPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    /// Runs before a click gives the panel the keyboard, so Herdr hears of it before its own window loses it.
    var beforeKey: (() -> Void)?
    var clickBackground: ((NSPoint) -> Bool)?
    var pageChanged: (() -> Void)?

    override func sendEvent(_ event: NSEvent) {
        if [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event.type) {
            beforeKey?()
            if !isKeyWindow { makeKey() }
        }
        if event.type == .leftMouseDown, clickBackground?(event.locationInWindow) == true { return }
        super.sendEvent(event)
        if [.scrollWheel, .leftMouseUp, .keyDown].contains(event.type) { pageChanged?() }
    }
}

/// The first click after working in Herdr goes straight to the page.
final class PageView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class FileWatch {
    let file: URL
    private let reload: () -> Void
    private var stream: FSEventStreamRef?
    private var pending: DispatchWorkItem?

    init?(file: URL, reload: @escaping () -> Void) {
        self.file = file
        self.reload = reload
        var context = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(),
                                           retain: nil, release: nil, copyDescription: nil)
        let folder = file.deletingLastPathComponent().path
        let flags = kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagUseCFTypes
        guard let stream = FSEventStreamCreate(nil, { _, info, _, paths, _, _ in
            guard let info else { return }
            let watch = Unmanaged<FileWatch>.fromOpaque(info).takeUnretainedValue()
            let changed = unsafeBitCast(paths, to: CFArray.self) as? [String] ?? []
            if changed.contains(watch.file.path) { watch.scheduleReload() }
        }, &context, [folder] as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.05, UInt32(flags)) else { return nil }
        FSEventStreamSetDispatchQueue(stream, .main)
        guard FSEventStreamStart(stream) else {
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
            return nil
        }
        self.stream = stream
    }

    private func scheduleReload() {
        pending?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.reload() }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: work)
    }

    deinit {
        pending?.cancel()
        if let stream {
            FSEventStreamStop(stream)
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
        }
    }
}

struct StandinMetadata: Encodable {
    struct Chrome: Encodable {
        let height: CGFloat
        let findOpen, noticeVisible, webVisible: Bool
        let noticeID: String?
    }
    let standinChrome: Chrome
    let standinPrevious: String?
    let standinReplacedAt = Int(Date().timeIntervalSince1970 * 1000)
}

private struct BrowserReport: Encodable {
    let pages: PagesReport
    let snapshot: StandinMetadata?

    func encode(to encoder: Encoder) throws {
        try pages.encode(to: encoder)
        try snapshot?.encode(to: encoder)
    }
}

/// One page of the mod's list. It has a web view only while it is live; an
/// asleep page keeps its URL and title and loads again when it is shown.
final class Page {
    let id: String
    var url: URL?
    var title = ""
    var icon: String?
    var document = 0
    var snapshotGeneration = 0
    var standin: String?
    var standinFull = false
    var standinSize: CGSize?
    var standinMetadata: StandinMetadata?
    var retainedStandins: Set<String> = []
    var inFlightStandin: String?
    func nextStandinPath() -> String? {
        guard !id.isEmpty, id.utf8.count <= 128, id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        snapshotGeneration += 1
        return "cache/echo-browser/standin-\(id)-\(snapshotGeneration).png"
    }
    var message: String?
    var web: WKWebView?
    var fileFolder: URL?
    var requestedFile: String?
    var fileWatch: FileWatch?
    var lastShown = Date.distantPast
    var observations: [NSKeyValueObservation] = []

    init(id: String, url: URL?, fileFolder: URL?) {
        self.id = id
        self.url = url
        if let url, let target = resolvedFileURL(url), let folder = fileFolder.flatMap(resolvedFileURL), folder.hasDirectoryPath,
           allowsFileNavigation(to: target.path, from: nil, within: folder.path, requested: target.path) {
            self.fileFolder = folder
        } else {
            self.fileFolder = url.flatMap { resolvedFileURL($0.deletingLastPathComponent()) }
        }
    }

    var state: PageState {
        let current = web?.url ?? url
        return PageState(url: current?.absoluteString, title: title, loading: web?.isLoading ?? false, live: web != nil,
                         icon: icon, fileFolder: current?.isFileURL == true ? fileFolder : nil)
    }
}

final class Browser: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, NSTextFieldDelegate {
    /// Live pages kept at once, the shown one included.
    static let liveCap = 4
    static let emptyNotice = "⌘L to search or enter an address"

    let session: URL, home: String
    private let frontmost: () -> NSRunningApplication?
    let panel = BrowserPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let content = NSView(), chrome = NSView(), pageArea = NSView()
    let field = NSTextField(), back = ToolbarButton(), forward = ToolbarButton(), reload = ToolbarButton(), openFile = ToolbarButton()
    let findBar = NSStackView(), findField = NSTextField()
    private var chromeHeight: NSLayoutConstraint!, pageTop: NSLayoutConstraint!
    private var zoom: CGFloat = 1
    let notice = NSTextField(wrappingLabelWithString: "")
    private var addressError = false
    private var pages: [String: Page] = [:]
    private var shown: Page?
    private var appliedSeq: Int?
    private var reported: PagesReport?
    private var opened: [Opened] = []
    private var focusAsked: Double?, focusDone: Double?
    private var pageFocusAsked: Double?, pageFocusDone: Double?
    private var wantsAddress: Bool { focusAsked != nil && focusAsked != focusDone }
    private var wantsPage: Bool { pageFocusAsked != nil && pageFocusAsked != pageFocusDone }
    private var icons: [URL: String] = [:]
    private let run = UUID().uuidString
    private var radius: CGFloat = 12
    private var reportTime: Double?, freshAt = ProcessInfo.processInfo.systemUptime
    private var hostPID: pid_t?
    private var dialogActive = false
    private var selfActivateGraceUntil: TimeInterval = 0
    private var pendingKeyOnHostActivateUntil: TimeInterval = 0
    private var lastChromeClickAt: TimeInterval = 0, lastStatusAt: TimeInterval = 0
    private(set) var orderRepairItems: [DispatchWorkItem] = []
    private var hasOverlays = false
    private var lastHostFrame: CGRect?, lastHostID: Int?
    private var settleUntil: TimeInterval = 0
    private var sessionWatch: DispatchSourceFileSystemObject?
    private var pendingSnapshot: (item: DispatchWorkItem, delay: TimeInterval)?
    private var snapshotInFlight: Page?
    private let snapshotWriter = DispatchQueue(label: "Echo Browser snapshots", qos: .utility)
    private var approvedDock: (slot: Slot, window: HostWindow, panelFrame: CGRect, time: TimeInterval)?
    private var tabsOverlayAt: TimeInterval?
    private var firstShow = true, retired = false
    private(set) var polling = false
    private(set) var timer: Timer?
    private var suppressUntil = Date.distantPast
    private var keys: Any?, outsideClicks: Any?
    private var paneDragOrigin: CGPoint?
    private var paneDragActive = false
    private var paneDragEndMonitor: Any?
    var monitorOutsideClicks = NSEvent.addGlobalMonitorForEvents(matching:handler:)
    var mouseLocation = { NSEvent.mouseLocation }
    var leftMousePressed = { NSEvent.pressedMouseButtons & 1 != 0 }
    private var workspaceObservers: [NSObjectProtocol] = []
    private let hostCommands = DispatchQueue(label: "Echo Browser commands")
    private var pressure: DispatchSourceMemoryPressure?
    private var maskKey = ""

    init(session: URL, home: String, frontmost: @escaping () -> NSRunningApplication? = { NSWorkspace.shared.frontmostApplication }) {
        self.session = session
        self.home = home
        self.frontmost = frontmost
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        try? String(getpid()).write(to: session.appendingPathComponent("pid"), atomically: true, encoding: .utf8)
        panel.title = "Echo Browser"
        panel.delegate = self
        panel.beforeKey = { [weak self] in self?.prepareForClick() }
        panel.pageChanged = { [weak self] in self?.scheduleSnapshot() }
        panel.acceptsMouseMovedEvents = true
        panel.hasShadow = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = false
        panel.level = browserPanelLevel
        panel.animationBehavior = .none
        panel.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace, .ignoresCycle]
        content.wantsLayer = true
        content.layer?.cornerRadius = 12
        content.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        content.layer?.masksToBounds = true
        panel.contentView = content
        content.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                              owner: self, userInfo: nil))
        // Cover the cached image below the panel, including behind translucent controls.
        content.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        let bar = NSStackView()
        bar.spacing = 4
        bar.orientation = .horizontal
        func button(_ item: NSButton, _ label: String, _ symbol: String, _ action: Selector, in stack: NSStackView) {
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
            item.isBordered = false
            item.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
            item.contentTintColor = .secondaryLabelColor
            item.widthAnchor.constraint(equalToConstant: 24).isActive = true
            item.toolTip = label
            item.setAccessibilityLabel(label)
            item.target = self
            item.action = action
            stack.addArrangedSubview(item)
        }
        button(back, "Back", "chevron.left", #selector(goBack), in: bar)
        button(forward, "Forward", "chevron.right", #selector(goForward), in: bar)
        button(openFile, "Open Local File (⌘O)", "folder", #selector(chooseFile), in: bar)
        field.placeholderString = "Search Google or enter an address"
        field.setAccessibilityLabel("Search or address")
        field.bezelStyle = .roundedBezel
        field.font = .systemFont(ofSize: 12)
        field.lineBreakMode = .byTruncatingMiddle
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.target = self
        field.cell?.sendsActionOnEndEditing = false
        field.delegate = self
        field.action = #selector(navigate)
        bar.addArrangedSubview(field)
        button(reload, "Reload", "arrow.clockwise", #selector(reloadPage), in: bar)
        reload.isEnabled = false
        findBar.isHidden = true
        findBar.spacing = 4
        findField.placeholderString = "Find in page"
        findField.setAccessibilityLabel("Find in page")
        findField.bezelStyle = .roundedBezel
        findField.font = field.font
        findField.delegate = self
        findField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        findBar.addArrangedSubview(findField)
        button(ToolbarButton(), "Previous match", "chevron.up", #selector(findPrevious), in: findBar)
        button(ToolbarButton(), "Next match", "chevron.down", #selector(findNext), in: findBar)
        button(ToolbarButton(), "Close Find", "xmark", #selector(closeFind), in: findBar)
        notice.textColor = .secondaryLabelColor
        notice.alignment = .center
        notice.stringValue = Browser.emptyNotice
        panel.clickBackground = { [weak self] point in
            guard let self, let web = self.shown?.web,
                  focusAddressOnClick(at: point, pageArea: self.pageArea.frame, webHidden: web.isHidden) else { return false }
            self.panel.makeKey()
            if self.field.currentEditor() == nil { self.panel.makeFirstResponder(self.field) }
            return true
        }
        for view in [chrome, findBar, pageArea, notice] { content.addSubview(view); view.translatesAutoresizingMaskIntoConstraints = false }
        chrome.addSubview(bar)
        bar.translatesAutoresizingMaskIntoConstraints = false
        chromeHeight = chrome.heightAnchor.constraint(equalToConstant: 36)
        pageTop = pageArea.topAnchor.constraint(equalTo: chrome.bottomAnchor)
        NSLayoutConstraint.activate([
            chrome.topAnchor.constraint(equalTo: content.topAnchor), chrome.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            chrome.trailingAnchor.constraint(equalTo: content.trailingAnchor), chromeHeight,
            bar.leadingAnchor.constraint(equalTo: chrome.leadingAnchor, constant: 6), bar.trailingAnchor.constraint(equalTo: chrome.trailingAnchor, constant: -6),
            bar.centerYAnchor.constraint(equalTo: chrome.centerYAnchor),
            findBar.topAnchor.constraint(equalTo: chrome.bottomAnchor), findBar.heightAnchor.constraint(equalToConstant: 32),
            findBar.leadingAnchor.constraint(equalTo: bar.leadingAnchor), findBar.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            pageTop, pageArea.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            pageArea.trailingAnchor.constraint(equalTo: content.trailingAnchor), pageArea.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            notice.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16), notice.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            notice.centerYAnchor.constraint(equalTo: pageArea.centerYAnchor)
        ])
        keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, event.window === self.panel else { return event }
            return self.shortcut(event) ? nil : event
        }
        // Each live page has its own web content process (about 30 MB for a docs page, 185 MB for a
        // heavy app). When macOS runs low on memory, hidden pages go to sleep before anything else.
        pressure = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        pressure?.setEventHandler { [weak self] in self?.sleepHidden() }
        pressure?.resume()
        let workspace = NSWorkspace.shared.notificationCenter
        workspaceObservers = [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didDeactivateApplicationNotification,
                              NSWorkspace.didHideApplicationNotification].map { name in
            workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                guard let self, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
                guard let pid = self.hostPID else { return }
                if name == NSWorkspace.didActivateApplicationNotification {
                    if isForegroundAllowed(frontmost: app, hostPID: pid, home: self.home, allowSelf: self.allowSelfForeground) {
                        if app.processIdentifier == pid { self.selfActivateGraceUntil = 0 }
                        self.updateDock()
                        if app.processIdentifier == pid, self.pendingKeyOnHostActivateUntil > ProcessInfo.processInfo.systemUptime {
                            self.pendingKeyOnHostActivateUntil = 0
                            self.restorePanelFocus(pid)
                        }
                        return
                    }
                } else {
                    guard app.processIdentifier == pid else { return }
                    if name == NSWorkspace.didDeactivateApplicationNotification, self.foregroundAllowed(pid) { return }
                }
                self.hide()
                self.keyboardLeftHerdr()
            }
        }
        // Atomic slot replacements change the directory, not the old file.
        let fd = open(session.path, O_EVTONLY | O_CLOEXEC)
        if fd >= 0 {
            let watch = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename, .attrib, .delete], queue: .main)
            watch.setEventHandler { [weak self] in self?.updateDock() }
            watch.setCancelHandler { Darwin.close(fd) }
            sessionWatch = watch
            watch.resume()
        }
        updateDock()
    }

    private func setTimer(active: Bool) {
        let interval = active ? 0.016 : 0.15
        guard timer?.isValid != false, timer?.timeInterval != interval else { return }
        timer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in self?.updateDock() }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func stopMonitoring() {
        timer?.invalidate()
        sessionWatch?.cancel()
        sessionWatch = nil
        cancelOrderRepairBurst()
        resetPaneDrag()
    }

    // MARK: Pages

    /// Follows the mod's list: new pages start asleep, missing pages are freed,
    /// and the active page gets a view.
    func apply(_ report: Report) {
        let plan = report.plan
        let (add, remove) = reconcile(plan.pages, existing: Set(pages.keys))
        for id in remove {
            guard let page = pages.removeValue(forKey: id) else { continue }
            if page === shown { show(nil) }
            discardSnapshot(page)
            free(page)
        }
        for spec in add { pages[spec.id] = Page(id: spec.id, url: spec.url.flatMap(browserURL), fileFolder: spec.fileFolder) }
        focusAsked = report.focus
        pageFocusAsked = report.pageFocus
        let target = plan.active.flatMap { pages[$0] }
        if target !== shown { show(target) }
        appliedSeq = report.seq
        let entries = pages.values.map { PoolEntry(id: $0.id, live: $0.web != nil, lastShown: $0.lastShown.timeIntervalSince1970) }
        for id in evictions(entries, active: shown?.id, cap: Browser.liveCap) { pages[id].map(free) }
    }

    func show(_ page: Page?) {
        if let sheet = panel.attachedSheet { panel.endSheet(sheet, returnCode: .cancel) }
        let focused = panel.isKeyWindow && !wantsAddress && !wantsPage && (shown?.web.map(holdsFocus) == true || findField.currentEditor() != nil)
        if !findBar.isHidden { setFindVisible(false) }
        pendingSnapshot?.item.cancel()
        pendingSnapshot = nil
        shown?.web?.isHidden = true
        shown = page
        guard let page else { bindToolbar(nil); return }
        page.lastShown = Date()
        let web = page.web ?? makeView(for: page)
        if web.url == nil, !web.isLoading, let url = page.url { load(url, in: page, web: web) }
        updateVisibility(page)
        bindToolbar(page)
        if focused { panel.makeFirstResponder(web.isHidden ? field : web) }
    }

    func updateVisibility(_ page: Page) {
        guard let web = page.web else { return }
        web.isHidden = !page.state.showsWebView(selected: page === shown, hasDocument: web.backForwardList.currentItem != nil)
    }

    func makeView(for page: Page) -> WKWebView {
        let web = PageView()
        web.wantsLayer = true
        web.layer?.masksToBounds = true
        web.layer?.cornerRadius = radius
        web.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        web.navigationDelegate = self
        web.uiDelegate = self
        web.pageZoom = zoom
        web.allowsBackForwardNavigationGestures = true
        web.isHidden = true
        web.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(web, positioned: .below, relativeTo: notice)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: pageArea.topAnchor), web.bottomAnchor.constraint(equalTo: pageArea.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: pageArea.leadingAnchor), web.trailingAnchor.constraint(equalTo: pageArea.trailingAnchor)
        ])
        page.web = web
        page.observations = [
            web.observe(\.url, options: [.new]) { [weak self, weak page] web, _ in
                guard let self, let page else { return }
                if let url = web.url { page.url = url }
                if page === self.shown {
                    if self.field.currentEditor() == nil { self.field.stringValue = addressText(page.url) }
                    self.showLoading(web.isLoading)
                }
            },
            web.observe(\.title, options: [.new]) { [weak page] web, _ in
                if !web.isLoading || web.title?.isEmpty == false { page?.title = web.title ?? "" }
            },
            web.observe(\.canGoBack, options: [.new]) { [weak self, weak page] web, _ in
                guard let self, page === self.shown else { return }
                self.back.isEnabled = web.canGoBack
                self.scheduleSnapshot(delay: 0.05)
            },
            web.observe(\.canGoForward, options: [.new]) { [weak self, weak page] web, _ in
                guard let self, page === self.shown else { return }
                self.forward.isEnabled = web.canGoForward
                self.scheduleSnapshot(delay: 0.05)
            },
            web.observe(\.isLoading, options: [.new]) { [weak self, weak page] web, _ in
                guard let self, let page else { return }
                self.updateVisibility(page)
                if page === self.shown { self.showLoading(web.isLoading) }
            }
        ]
        return web
    }

    func load(_ url: URL, in page: Page, web: WKWebView) {
        if url.isFileURL {
            guard let target = resolvedFileURL(url), let folder = page.fileFolder,
                  allowsFileNavigation(to: target.path, from: nil, within: folder.path, requested: target.path),
                  var address = URLComponents(url: target, resolvingAgainstBaseURL: false) else {
                if page === shown { message("Could not open this file from the page's folder.") }
                return
            }
            let original = URLComponents(url: url, resolvingAgainstBaseURL: false)
            address.percentEncodedQuery = original?.percentEncodedQuery
            address.percentEncodedFragment = original?.percentEncodedFragment
            page.requestedFile = target.path
            web.loadFileURL(address.url ?? target, allowingReadAccessTo: folder)
        } else {
            page.requestedFile = nil
            web.load(URLRequest(url: url))
        }
    }

    /// Puts a page to sleep: its view goes, its URL and title stay.
    func free(_ page: Page) {
        page.requestedFile = nil
        page.fileWatch = nil
        page.observations.forEach { $0.invalidate() }
        page.observations = []
        if let web = page.web {
            if let url = web.url { page.url = url }
            web.stopLoading()
            web.navigationDelegate = nil
            web.uiDelegate = nil
            web.removeFromSuperview()
        }
        page.web = nil
    }

    func sleepHidden() {
        for page in pages.values where page !== shown && page.web != nil { free(page) }
        publish()
    }

    func page(for web: WKWebView) -> Page? { pages.values.first { $0.web === web } }

    func holdsFocus(_ web: WKWebView) -> Bool {
        guard let responder = panel.firstResponder as? NSView else { return false }
        if web.isHidden { return responder === field.currentEditor() }
        return responder === web || responder.isDescendant(of: web)
    }

    func bindToolbar(_ page: Page?) {
        if field.currentEditor() != nil { field.abortEditing() }
        field.stringValue = addressText(page?.url)
        back.isEnabled = page?.web?.canGoBack ?? false
        forward.isEnabled = page?.web?.canGoForward ?? false
        showLoading(page?.web?.isLoading ?? false)
        restoreNotice()
    }

    private func restoreNotice() {
        addressError = false
        let page = shown
        if let text = page?.message ?? (page?.url == nil ? Browser.emptyNotice : nil) {
            notice.stringValue = text
            notice.isHidden = false
        } else {
            notice.isHidden = true
        }
    }

    func showLoading(_ loading: Bool) {
        reload.isEnabled = loading || shown?.url != nil
        let label = loading ? "Stop" : "Reload"
        reload.image = NSImage(systemSymbolName: loading ? "xmark" : "arrow.clockwise", accessibilityDescription: label)
        reload.toolTip = label
        reload.setAccessibilityLabel(label)
        scheduleSnapshot(delay: 0.05)
    }

    /// Tells the mod each page's URL, title, loading state and whether it is live.
    func publish() {
        let report = PagesReport(ack: appliedSeq, run: run, pages: pages.mapValues(\.state), opened: opened,
                                 key: panel.isKeyWindow ? true : nil, standin: shown?.standin,
                                 standinPage: shown?.standin == nil ? nil : shown?.id,
                                 standinFull: shown?.standin == nil ? nil : shown?.standinFull,
                                 standinWidth: shown?.standinSize.map { Int($0.width.rounded()) },
                                 standinHeight: shown?.standinSize.map { Int($0.height.rounded()) })
        guard report != reported else { return }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(BrowserReport(pages: report, snapshot: shown?.standinMetadata)),
              (try? data.write(to: session.appendingPathComponent("pages.json"), options: .atomic)) != nil else { return }
        reported = report
    }

    // MARK: Stand-in while the panel is hidden

    private func scheduleSnapshot(delay: TimeInterval = 0.15) {
        // A key or click finishing in the panel must not postpone a toolbar update.
        if delay == 0.15, let pendingSnapshot, pendingSnapshot.delay < delay { return }
        pendingSnapshot?.item.cancel()
        guard panel.isVisible, let web = shown?.web, !web.isLoading else { pendingSnapshot = nil; return }
        let item = DispatchWorkItem { [weak self] in self?.captureSnapshot() }
        pendingSnapshot = (item, delay)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func captureSnapshot() {
        pendingSnapshot?.item.cancel()
        pendingSnapshot = nil
        guard snapshotInFlight == nil else { scheduleSnapshot(delay: 0.05); return }
        guard let page = shown, let web = page.web, !web.isLoading, !content.bounds.isEmpty,
              let path = page.nextStandinPath() else { return }
        content.layoutSubtreeIfNeeded()
        func bitmap(_ view: NSView) -> CGImage? {
            guard !view.isHidden, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
            view.cacheDisplay(in: view.bounds, to: rep)
            return rep.cgImage
        }
        guard web.isHidden || !web.bounds.isEmpty, let chromeImage = bitmap(chrome) else { return }
        let findImage = bitmap(findBar), noticeImage = bitmap(notice)
        let chromeFrame = chrome.frame, findFrame = findBar.frame, pageFrame = pageArea.frame, noticeFrame = notice.frame
        let size = content.bounds.size, scale = panel.backingScaleFactor > 0 ? panel.backingScaleFactor : 2
        let radius = self.radius, needsWeb = !web.isHidden
        let surface = content.layer?.backgroundColor ?? NSColor.windowBackgroundColor.cgColor
        // Capture geometry with the bitmaps, before WebKit and the writer finish asynchronously.
        let geometry = StandinMetadata.Chrome(height: chromeFrame.height, findOpen: !findBar.isHidden,
                                             noticeVisible: !notice.isHidden, webVisible: needsWeb,
                                             noticeID: notice.isHidden ? nil : String(notice.stringValue.hashValue))
        let document = page.document
        let file = URL(fileURLWithPath: home).appendingPathComponent(path)
        snapshotInFlight = page
        page.inFlightStandin = path
        func write(_ webImage: CGImage?) {
            guard pages[page.id] === page, page.document == document, !needsWeb || webImage != nil else {
                snapshotInFlight = nil
                page.inFlightStandin = nil
                return
            }
            snapshotWriter.async {
                let image = compositeFullStandin(contentSize: size, scale: scale, radius: radius, surface: surface,
                                                 chromeFrame: chromeFrame, chromeImage: chromeImage,
                                                 findFrame: findFrame, findImage: findImage,
                                                 pageFrame: pageFrame, webImage: webImage,
                                                 noticeFrame: noticeFrame, noticeImage: noticeImage)
                let saved = image.map { saveSnapshot($0, to: file) } ?? false
                DispatchQueue.main.async {
                    self.snapshotInFlight = nil
                    // A discard queues deletion after this write on the same serial queue.
                    guard page.inFlightStandin == path else { return }
                    page.inFlightStandin = nil
                    guard saved, self.pages[page.id] === page, page.document == document else { return }
                    self.replaceSnapshot(page, path: path, size: size, chrome: geometry)
                }
            }
        }
        if needsWeb {
            web.takeSnapshot(with: nil) { image, _ in
                write(image?.cgImage(forProposedRect: nil, context: nil, hints: nil))
            }
        } else {
            write(nil)
        }
    }

    private func replaceSnapshot(_ page: Page, path: String, size: CGSize, chrome: StandinMetadata.Chrome) {
        let previous = page.standin
        page.standin = path
        page.standinFull = true
        page.standinSize = size
        page.standinMetadata = StandinMetadata(standinChrome: chrome, standinPrevious: previous)
        publish()
        // GPUI still draws the old PNG while it decodes this generation.
        guard let previous, previous != path else { return }
        page.retainedStandins.insert(previous)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self, weak page] in
            guard let self, page?.retainedStandins.remove(previous) != nil else { return }
            let oldFile = URL(fileURLWithPath: self.home).appendingPathComponent(previous)
            self.snapshotWriter.async { try? FileManager.default.removeItem(at: oldFile) }
        }
    }

    private func discardSnapshot(_ page: Page) {
        let paths = page.retainedStandins.union([page.standin, page.inFlightStandin].compactMap { $0 })
        page.retainedStandins.removeAll()
        page.standin = nil
        page.standinFull = false
        page.standinSize = nil
        page.standinMetadata = nil
        page.inFlightStandin = nil
        guard !paths.isEmpty else { return }
        let files = paths.map { URL(fileURLWithPath: home).appendingPathComponent($0) }
        snapshotWriter.async { for file in files { try? FileManager.default.removeItem(at: file) } }
    }

    // MARK: Toolbar

    private func setZoom(_ value: CGFloat?) {
        let value = value.map { $0 > 0 && $0.isFinite ? $0 : 1 } ?? 1
        guard value != zoom else { return }
        zoom = value
        field.font = .systemFont(ofSize: min(18, max(11, 12 * zoom)))
        findField.font = field.font
        chromeHeight.constant = min(52, max(32, (36 * zoom).rounded()))
        for button in [back, forward, openFile, reload] {
            button.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: min(19, max(12, 13 * zoom)), weight: .medium)
        }
        for page in pages.values { page.web?.pageZoom = zoom }
        scheduleSnapshot(delay: 0.05)
    }

    private func focusDocument() {
        if let web = shown?.web, !web.isHidden { panel.makeFirstResponder(web) }
        else { panel.makeFirstResponder(nil) }
    }

    func controlTextDidChange(_ notification: Notification) {
        if notification.object as? NSTextField === field, addressError { restoreNotice() }
        scheduleSnapshot(delay: 0.05)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            if control === field {
                field.abortEditing()
                field.stringValue = addressText(shown?.url)
                if addressError { restoreNotice() }
                scheduleSnapshot(delay: 0.05)
                focusDocument()
            } else { closeFind() }
            return true
        }
        if control === findField, commandSelector == #selector(NSResponder.insertNewline(_:)) {
            find(backwards: NSApp.currentEvent?.modifierFlags.contains(.shift) == true)
            return true
        }
        return false
    }

    private func setFindVisible(_ visible: Bool) {
        findBar.isHidden = !visible
        pageTop.constant = visible ? 32 : 0
        if visible {
            panel.makeFirstResponder(findField)
            findField.selectText(nil)
        } else {
            findField.abortEditing()
            shown?.web?.find("", configuration: WKFindConfiguration()) { _ in }
        }
        scheduleSnapshot(delay: 0.05)
    }

    @objc func closeFind() { setFindVisible(false); focusDocument() }
    @objc func findNext() { find(backwards: false) }
    @objc func findPrevious() { find(backwards: true) }

    private func find(backwards: Bool) {
        if findBar.isHidden { setFindVisible(true) }
        let query = findField.stringValue
        guard !query.isEmpty, let web = shown?.web, !web.isHidden else { return }
        let config = WKFindConfiguration()
        config.backwards = backwards
        config.wraps = true
        web.find(query, configuration: config) { result in
            if !result.matchFound { NSSound.beep() }
        }
        scheduleSnapshot()
    }

    @objc func chooseFile() {
        guard let web = shown?.web, panel.attachedSheet == nil else { return }
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.html]
        picker.message = "Choose an HTML file. The page can read files in its folder."
        presentSheet(picker.beginSheetModal, for: web) { [weak self] accepted in
            guard accepted, let self, let page = self.shown, page.web === web, let url = picker.url else { return }
            if let current = page.fileFolder, let folder = htmlFolder(url),
               folder != current || web.url.flatMap(resolvedFileURL) == nil {
                // Keep each existing WebKit view confined to its original folder.
                self.opened = appendOpened(self.opened, url: url.absoluteString, opener: page.id)
                self.publish()
                return
            }
            self.field.abortEditing()
            self.field.stringValue = addressText(url)
            self.navigate()
        }
    }

    @objc func navigate() {
        guard let page = shown else { return }
        let value = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = addressFieldURL(value, from: page.web?.url, within: page.fileFolder) else {
            addressError = true
            if looksLikeFile(value) {
                notice.stringValue = page.fileFolder != nil && addressFieldURL(value) != nil
                    ? "Use Open Local File (⌘O) to open this file in a new page."
                    : "Can’t open this file. Choose a readable .html or .htm file with Open Local File (⌘O)."
            } else {
                notice.stringValue = "Enter a web address or search terms."
            }
            notice.isHidden = false
            scheduleSnapshot(delay: 0.05)
            return
        }
        if url.isFileURL, page.fileFolder == nil {
            page.fileFolder = resolvedFileURL(url.deletingLastPathComponent())
        }
        let web = page.web ?? makeView(for: page)
        page.url = url
        reload.isEnabled = true
        page.message = nil
        restoreNotice()
        load(url, in: page, web: web)
        scheduleSnapshot(delay: 0.05)
        if !web.isHidden { panel.makeFirstResponder(web) }
    }
    @objc func goBack() { shown?.web?.goBack() }
    @objc func goForward() { shown?.web?.goForward() }
    @objc func reloadPage() {
        guard let page = shown, let web = page.web else { return }
        if web.isLoading { web.stopLoading() }
        else if let url = web.url ?? page.url {
            if url.isFileURL || web.backForwardList.currentItem == nil { load(url, in: page, web: web) }
            else { web.reload() }
        }
    }
    func message(_ text: String) {
        shown?.message = text
        restoreNotice()
        scheduleSnapshot(delay: 0.05)
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let page = page(for: webView) else { return }
        page.message = nil
        if page === shown { addressError = false; notice.isHidden = true }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled, let page = page(for: webView) else { return }
        page.message = error.localizedDescription
        updateVisibility(page)
        if page === shown { message(error.localizedDescription) }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.targetFrame == nil {
            decisionHandler(.cancel)
            openWindow(action, from: webView)
            return
        }
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { decisionHandler(.cancel); return }
        if scheme == "file" {
            guard let page = page(for: webView) else { decisionHandler(.cancel); return }
            let history = action.navigationType == .backForward && action.targetFrame?.isMainFrame == true
            guard allowsFile(action, in: page, requested: page.requestedFile, history: history) else {
                decisionHandler(.cancel)
                if history, page === shown { message("This local file is no longer available in the page’s folder.") }
                return
            }
            page.requestedFile = nil
            decisionHandler(.allow)
            return
        }
        let localFrame = action.targetFrame?.isMainFrame == false && ["about", "blob", "data"].contains(scheme)
        decisionHandler(localFrame || ["http", "https"].contains(scheme) ? .allow : .cancel)
    }

    private func allowsFile(_ action: WKNavigationAction, in page: Page, requested: String? = nil, history: Bool = false) -> Bool {
        guard action.targetFrame?.isMainFrame != false, let folder = page.fileFolder,
              let target = action.request.url.flatMap(resolvedFileURL) else { return false }
        let source = action.sourceFrame.isMainFrame ? action.sourceFrame.request.url.flatMap(resolvedFileURL)?.path : nil
        return allowsFileNavigation(to: target.path, from: source, within: folder.path, requested: history ? target.path : requested)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        openWindow(navigationAction, from: webView)
        return nil
    }

    private func openWindow(_ action: WKNavigationAction, from webView: WKWebView) {
        guard let opener = page(for: webView), let url = action.request.url else { return }
        if url.isFileURL {
            // Keep local links in this page so they retain its read-access folder.
            if allowsFile(action, in: opener) { load(url, in: opener, web: webView) }
            return
        }
        guard ["http", "https"].contains(url.scheme?.lowercased()) else { return }
        if opener.id != Report.legacyPage {
            opened = appendOpened(opened, url: url.absoluteString, opener: opener.id)
            publish()
        } else {
            webView.load(action.request)
        }
    }

    private func dialog(_ web: WKWebView, frame: WKFrameInfo, message: String, cancel: Bool, input: NSTextField? = nil,
                        completion: @escaping (Bool) -> Void) {
        guard web === shown?.web, panel.isVisible else { completion(false); return }
        let alert = NSAlert()
        alert.messageText = frame.request.url?.host ?? "Browser"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        if cancel { alert.addButton(withTitle: "Cancel") }
        if let input {
            input.frame.size = NSSize(width: 260, height: 24)
            input.setAccessibilityLabel(message)
            alert.accessoryView = input
            alert.window.initialFirstResponder = input
        }
        presentSheet(alert.beginSheetModal, for: web, completion: completion)
    }

    private func presentSheet(_ begin: (NSWindow, @escaping (NSApplication.ModalResponse) -> Void) -> Void,
                              for web: WKWebView, completion: @escaping (Bool) -> Void) {
        let wasKey = panel.isKeyWindow
        dialogActive = true
        let activeFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if let pid = hostPID, activeFrontmost == pid {
            if #available(macOS 14, *) { NSApp.activate() }
            else { NSApp.activate(ignoringOtherApps: true) }
        }
        begin(panel) { [weak self] response in
            // AppKit does not automatically return key status to a nonactivating panel.
            DispatchQueue.main.async {
                if let self {
                    self.dialogActive = false
                    if self.panel.isVisible, web === self.shown?.web, let pid = self.hostPID {
                        if NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid() {
                            self.selfActivateGraceUntil = ProcessInfo.processInfo.systemUptime + 0.4
                            if wasKey { self.pendingKeyOnHostActivateUntil = ProcessInfo.processInfo.systemUptime + 0.5 }
                            self.activateHost(pid)
                        }
                        if wasKey, self.foregroundAllowed(pid) {
                            self.panel.makeKey()
                            self.panel.makeFirstResponder(web.isHidden ? self.field : web)
                        }
                    }
                }
                completion(response == .alertFirstButtonReturn || response == .OK)
            }
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        dialog(webView, frame: frame, message: message, cancel: false) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        dialog(webView, frame: frame, message: message, cancel: true, completion: completionHandler)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let input = NSTextField(string: defaultText ?? "")
        dialog(webView, frame: frame, message: prompt, cancel: true, input: input) { completionHandler($0 ? input.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let page = page(for: webView) else { return }
        page.document += 1
        page.title = webView.title ?? ""
        page.icon = nil
        discardSnapshot(page)
        publish()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let page = page(for: webView) else { return }
        page.title = webView.title ?? ""
        if page === shown { scheduleSnapshot(delay: 0.05) }
        if let url = webView.url, url.isFileURL {
            page.icon = nil
            if let file = resolvedFileURL(url), page.fileWatch?.file != file {
                page.fileWatch = FileWatch(file: file) { [weak self, weak page, weak webView] in
                    guard let self, let page, let webView, let current = webView.url, resolvedFileURL(current) == file else { return }
                    self.load(current, in: page, web: webView)
                }
            }
            return
        }
        page.fileWatch = nil
        // The page's own icon: an SVG one first, else the last declared, else /favicon.ico.
        let script = #"(() => { const links = [...document.querySelectorAll('link[rel~="icon"]')];"# +
            #" const pick = links.find(l => /svg/i.test(l.type || l.href)) || links[links.length - 1];"# +
            #" return pick ? pick.href : new URL('/favicon.ico', location.href).href })()"#
        let document = page.document
        webView.evaluateJavaScript(script) { [weak self, weak page] value, _ in
            guard let self, let page, page.document == document, page.url?.isFileURL != true, let href = value as? String, let url = URL(string: href),
                  ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
            self.loadIcon(url, for: page)
        }
    }

    /// Saves a site icon as a 32 px PNG in the app home's cache, where the mod can draw it.
    func loadIcon(_ url: URL, for page: Page) {
        if let known = icons[url] { page.icon = known; return }
        let document = page.document
        var request = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 5)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: request) { [weak self, weak page] data, response, _ in
            guard let data, data.count < 512 * 1024, (response as? HTTPURLResponse)?.statusCode ?? 0 < 400 else { return }
            DispatchQueue.main.async {
                guard let self, let page, page.document == document, page.url?.isFileURL != true,
                      let image = NSImage(data: data), let png = iconPNG(image) else { return }
                let name = SHA256.hash(data: Data(url.absoluteString.utf8)).prefix(10).map { String(format: "%02x", $0) }.joined()
                let relative = "cache/echo-browser/icons/\(name).png"
                let file = URL(fileURLWithPath: self.home).appendingPathComponent(relative)
                try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                guard (try? png.write(to: file, options: .atomic)) != nil else { return }
                self.icons[url] = relative
                page.icon = relative
            }
        }.resume()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard let page = page(for: webView) else { return }
        // A hidden page whose process ended sleeps and loads again when shown.
        if page !== shown { free(page); return }
        message("Page stopped responding. Reload to try again.")
    }

    // MARK: Keys and the host

    func shortcut(_ e: NSEvent) -> Bool {
        let mods = e.modifierFlags.intersection([.command, .shift, .control, .option])
        let key = e.charactersIgnoringModifiers?.lowercased() ?? ""
        if mods == .command {
            if key == "l" { panel.makeFirstResponder(field); field.selectText(nil); return true }
            if key == "o" { chooseFile(); return true }
            if key == "r" { reloadPage(); return true }
            if key == "[" { goBack(); return true }
            if key == "]" { goForward(); return true }
            if key == "f" { setFindVisible(true); return true }
        }
        if key == "g", mods == .command || mods == [.command, .shift] {
            find(backwards: mods.contains(.shift))
            return true
        }
        if !findBar.isHidden {
            if e.keyCode == 53, field.currentEditor() == nil { closeFind(); return true }
            if [36, 76].contains(e.keyCode), findField.currentEditor() != nil, mods.isEmpty || mods == .shift {
                find(backwards: mods == .shift)
                return true
            }
        }
        switch browserShortcut(key: key, keyCode: e.keyCode, mods: mods) {
        case .edit(let action): return NSApp.sendAction(NSSelectorFromString(action), to: nil, from: nil)
        case let .host(command, args, hidePanel): return sendToHost(command, args: args, hidePanel: hidePanel)
        case nil: return false
        }
    }

    private func sendToHost(_ command: String, args: [String: Any] = [:], hidePanel: Bool = true) -> Bool {
        guard let pid = hostPID else { return false }
        if hidePanel {
            suppressUntil = Date().addingTimeInterval(0.5)
            hide(restoreHost: false)
            activateHost(pid)
        }
        hostCommand(command, args: args)
        return true
    }

    private var allowSelfForeground: Bool {
        dialogActive || panel.attachedSheet != nil || selfActivateGraceUntil > ProcessInfo.processInfo.systemUptime
    }

    private func foregroundAllowed(_ pid: pid_t) -> Bool {
        isForegroundAllowed(frontmost: frontmost(), hostPID: pid, home: home, allowSelf: allowSelfForeground)
    }

    var activateHost: (pid_t) -> Void = { pid in
        let host = NSRunningApplication(processIdentifier: pid)
        if #available(macOS 14, *) { host?.activate() }
        else { host?.activate(options: []) }
    }

    private func prepareForClick() {
        guard let pid = hostPID, let app = frontmost(), app.processIdentifier != pid,
              isForegroundAllowed(frontmost: app, hostPID: pid, home: home) else {
            if !panel.isKeyWindow { announceKeyboard() }
            return
        }
        pendingKeyOnHostActivateUntil = ProcessInfo.processInfo.systemUptime + 0.5
        announceKeyboard()
        activateHost(pid)
        panel.makeKey()
    }

    private func restorePanelFocus(_ pid: pid_t) {
        guard let slot = dockSlot(currentReport()) else { return }
        repairOrder(slot, pid: pid)
        guard panel.isVisible, approvedDock?.slot == slot else { return }
        let responder = panel.firstResponder
        panel.makeKey()
        if let responder, responder !== panel { panel.makeFirstResponder(responder) }
        else if shown?.web?.isHidden == true { panel.makeFirstResponder(field) }
        else { focusDocument() }
    }

    private var pointerInside = false

    @objc func mouseEntered(with event: NSEvent) {
        guard !pointerInside else { return }
        pointerInside = true
        hostCommand("echo-browser.pointer-enter", args: [:])
    }

    @objc func mouseExited(with event: NSEvent) { pointerInside = false }

    func windowDidBecomeKey(_ notification: Notification) {
        publish()
        keyboardClaimed = true
        hostCommand(Browser.keyboardOn, args: [:])
        guard let pane = approvedDock?.slot.pane else { return }
        hostCommand("pane.focus", args: ["pane": pane])
    }

    func windowDidResignKey(_ notification: Notification) {
        publish()
        // A click back into Herdr hands it the keyboard, and Herdr reports its window active a moment
        // later; another app in front means the keyboard left Herdr altogether.
        let toHerdr = hostPID.map(foregroundAllowed) == true
        if toHerdr { hostCommand(Browser.keyboardToHerdr, args: [:]) } else { keyboardLeftHerdr() }
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        if panel.attachedSheet == nil, !panel.occlusionState.contains(.visible) { windowStackChanged() }
    }

    /// Another app came forward or Herdr hid: Herdr's window isn't in use, so drop its active look.
    func keyboardLeftHerdr() {
        guard keyboardClaimed else { return }
        keyboardClaimed = false
        hostCommand(Browser.keyboardOff, args: [:])
    }

    /// Whether Herdr was last told the page has, or just handed back, the keyboard.
    private var keyboardClaimed = false

    /// Herdr's window isn't key while the page has the keyboard; these keep its active look.
    static let keyboardOn = "echo-browser.keyboard-on"
    static let keyboardOff = "echo-browser.keyboard-off"
    static let keyboardToHerdr = "echo-browser.keyboard-to-herdr"

    /// A click is about to give the page the keyboard. Telling Herdr first, and waiting briefly for the
    /// reply, lets it keep its active look through the switch instead of flickering.
    func announceKeyboard() {
        keyboardClaimed = true
        _ = hostRequest(home, ["do": Browser.keyboardOn, "args": [String: Any]()], timeoutMicros: 50_000)
    }

    func hostCommand(_ command: String, args: [String: Any]) {
        let home = self.home
        hostCommands.async { _ = hostRequest(home, ["do": command, "args": args]) }
    }

    func orderPanel(above host: Int) {
        panel.order(.above, relativeTo: host)
        guard outsideClicks == nil else { return }
        outsideClicks = monitorOutsideClicks([.leftMouseDown, .leftMouseDragged, .leftMouseUp]) { [weak self] event in
            self?.handleOutsideClick(event)
        }
    }

    private func cancelOrderRepairBurst() {
        orderRepairItems.forEach { $0.cancel() }
        orderRepairItems.removeAll()
    }

    private func resetPaneDrag() {
        paneDragActive = false
        paneDragOrigin = nil
        if let paneDragEndMonitor { NSEvent.removeMonitor(paneDragEndMonitor); self.paneDragEndMonitor = nil }
    }

    private func handleOutsideClick(_ event: NSEvent) {
        let point = mouseLocation()
        if event.type == .leftMouseDragged {
            guard let origin = paneDragOrigin, !paneDragActive, hypot(point.x - origin.x, point.y - origin.y) >= 8 else { return }
            paneDragActive = true
            // Hiding the panel removes its regular monitor. Keep listening for the drop.
            paneDragEndMonitor = monitorOutsideClicks(.leftMouseUp) { [weak self] _ in
                guard let self, self.paneDragActive else { return }
                self.resetPaneDrag()
                self.updateDock()
            }
            hide()
            return
        }
        paneDragOrigin = nil
        guard panel.isVisible, !panel.frame.contains(point), let approved = approvedDock,
              let top = NSScreen.screens.first?.frame.maxY else { return }
        cancelOrderRepairBurst()
        if event.type == .leftMouseDown,
           isPaneHeaderPoint(mouseAppKit: point, hostFrameCG: approved.window.frame, panelFrameAppKit: panel.frame,
                             desktopTop: top, zoom: zoom, chrome: approved.slot.chrome) {
            paneDragOrigin = point
        }
        guard shouldRepairOrderOnClick(mouseAppKit: point, hostFrameCG: approved.window.frame,
                                       panelFrameAppKit: panel.frame, desktopTop: top, zoom: zoom, chrome: approved.slot.chrome) else {
            lastChromeClickAt = ProcessInfo.processInfo.systemUptime
            updateDock(recheckOrder: false)
            return
        }
        // Herdr may raise its window a few milliseconds after mouse-down.
        let start = DispatchTime.now()
        if !hasOverlays {
            for delay in [0.002, 0.006, 0.014, 0.024] {
                let item = DispatchWorkItem { [weak self] in
                    guard let self, let pid = self.hostPID, let slot = self.dockSlot(self.currentReport()) else { return }
                    self.repairOrder(slot, pid: pid)
                }
                orderRepairItems.append(item)
                DispatchQueue.main.asyncAfter(deadline: start + delay, execute: item)
            }
        }
        windowStackChanged()
    }

    func windowStackChanged() {
        if panel.isVisible && approvedDock != nil { updateDock(recheckOrder: true) }
    }

    func hide(restoreHost: Bool = true) {
        let wasKey = panel.isKeyWindow
        cancelOrderRepairBurst()
        if !paneDragActive { paneDragOrigin = nil }
        dialogActive = false
        selfActivateGraceUntil = 0
        pendingKeyOnHostActivateUntil = 0
        pointerInside = false
        if panel.isVisible, pendingSnapshot != nil { captureSnapshot() }
        pendingSnapshot?.item.cancel()
        pendingSnapshot = nil
        approvedDock = nil
        tabsOverlayAt = nil
        if let outsideClicks { NSEvent.removeMonitor(outsideClicks); self.outsideClicks = nil }
        if let sheet = panel.attachedSheet { panel.endSheet(sheet, returnCode: .cancel) }
        guard panel.isVisible else { return }
        panel.orderOut(nil)
        if restoreHost, let pid = hostPID,
           shouldRestoreHostOnHide(wasKey: wasKey, paneDragActive: paneDragActive, hostForeground: foregroundAllowed(pid)) {
            activateHost(pid)
        }
    }

    /// Masks notifications out of the page window, so they show and take clicks where they sit.
    func cutHoles(_ holes: [(CGRect, CGFloat)]) {
        let key = holes.map { "\($0.0)\($0.1)" }.joined() + "\(content.bounds.size)"
        guard key != maskKey, let layer = content.layer else { return }
        maskKey = key
        guard !holes.isEmpty else { layer.mask = nil; return }
        let path = CGMutablePath()
        path.addRect(content.bounds)
        for (rect, radius) in holes { path.addRoundedRect(in: rect, cornerWidth: radius, cornerHeight: radius) }
        let mask = CAShapeLayer()
        mask.frame = content.bounds
        mask.path = path
        mask.fillRule = .evenOdd
        layer.mask = mask
    }

    func setRadius(_ value: CGFloat) {
        guard value != radius else { return }
        radius = value
        content.layer?.cornerRadius = value
        for page in pages.values { page.web?.layer?.cornerRadius = value }
    }

    func currentReport() -> Report? {
        guard let data = try? Data(contentsOf: session.appendingPathComponent("slot.json")) else { return nil }
        return try? JSONDecoder().decode(Report.self, from: data)
    }

    func dockSlot(_ report: Report?) -> Slot? {
        if paneDragActive {
            guard !leftMousePressed() else { return nil }
            resetPaneDrag()
        }
        let now = Date()
        guard let report, now.timeIntervalSince1970 - (report.time ?? 0) / 1000 < 10,
              now >= suppressUntil else { return nil }
        return report.slot
    }

    func dockPosition(_ slot: Slot, pid: pid_t) -> HostWindow? {
        guard foregroundAllowed(pid),
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        let window = slot.hostWindow(pid: pid, panelPID: getpid(), panelID: panel.windowNumber, windows: windows,
                                     screens: NSScreen.screens.map(\.frame))
        let frame: CGRect
        if let window {
            if lastHostID != window.id { lastHostFrame = nil }
            lastHostID = window.id
            frame = window.frame
        } else {
            // During a drag, WindowServer moves before the controller can publish matching bounds.
            guard let id = lastHostID, let row = windows.first(where: {
                $0[kCGWindowNumber as String] as? Int == id && $0[kCGWindowOwnerPID as String] as? pid_t == pid
            }), let bounds = row[kCGWindowBounds as String] as? [String: Any],
                  let actual = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            frame = actual
        }
        let now = ProcessInfo.processInfo.systemUptime
        if let previous = lastHostFrame, previous != frame { settleUntil = now + 0.12 }
        lastHostFrame = frame
        return now < settleUntil ? nil : window
    }

    // Only a clear status can authorize a new placement. Reuse it briefly for ordering alone.
    private func repairOrder(_ slot: Slot, pid: pid_t) {
        guard panel.isVisible else { return }
        guard let approved = approvedDock,
              keepDuringStatusFailure(lastSuccess: approved.time, now: ProcessInfo.processInfo.systemUptime),
              let window = dockPosition(slot, pid: pid) else { hide(); return }
        guard lastStatusAt >= lastChromeClickAt, !hasOverlays, tabsOverlayAt == nil,
              slot == approved.slot, window.id == approved.window.id,
              window.frame == approved.window.frame, window.target == approved.window.target,
              panel.frame == approved.panelFrame, window.needsOrder else { return }
        panel.order(.above, relativeTo: window.id)
    }

    func updateDock(recheckOrder: Bool = false) {
        let report = currentReport()
        let slotExists = report != nil || FileManager.default.fileExists(atPath: session.appendingPathComponent("slot.json").path)
        if !slotExists || hostExited(hostPID) {
            retired = true
            NSApp.terminate(nil)
            return
        }
        guard let report else { setTimer(active: false); hide(); return }
        let uptime = ProcessInfo.processInfo.systemUptime
        if report.time != reportTime {
            reportTime = report.time
            freshAt = uptime
        } else if controllerGone(freshAt: freshAt, now: uptime) {
            // A slow controller can restart the helper in the same session while its host lives.
            retired = hostExited(hostPID)
            NSApp.terminate(nil)
            return
        }
        // Pages follow the mod even while the panel is hidden, so a hidden space keeps its live pages.
        apply(report)
        publish()
        guard let slot = dockSlot(report), hostPID.map(foregroundAllowed) != false else {
            setTimer(active: false)
            hide()
            return
        }
        setTimer(active: true)
        if let pid = hostPID, recheckOrder || polling { repairOrder(slot, pid: pid) }
        if polling { return }
        polling = true
        let home = self.home
        DispatchQueue.global(qos: .userInitiated).async {
            let reply = hostRequest(home, ["status": true], timeoutMicros: 200_000)
            DispatchQueue.main.async {
                self.polling = false
                guard !self.retired else { return }
                // A reply requested before a chrome click cannot approve the resulting tab or menu.
                if uptime < self.lastChromeClickAt { self.updateDock(); return }
                if let reply {
                    if let previous = self.hostPID, previous != reply.pid {
                        self.retired = true
                        NSApp.terminate(nil)
                        return
                    }
                    self.hostPID = reply.pid
                }
                guard let slot = self.dockSlot(self.currentReport()), let pid = self.hostPID else { self.hide(); return }
                guard let reply, let overlays = reply.content["overlays"] as? [String],
                      let layout = reply.content["layout"] as? String else {
                    guard let approved = self.approvedDock, slot.tab == approved.slot.tab, slot.pane == approved.slot.pane
                    else { self.hide(); return }
                    self.repairOrder(slot, pid: pid)
                    return
                }
                let now = ProcessInfo.processInfo.systemUptime
                let overlayState = browserOverlays(overlays, tabCapture: slot.tabCapture == true)
                self.hasOverlays = overlayState != .clear
                if self.hasOverlays { self.cancelOrderRepairBurst() }
                guard layout == "echo", slot.tab == nil || reply.content["tab"] as? String == slot.tab,
                      let window = self.dockPosition(slot, pid: pid)
                else { self.hide(); return }
                switch overlayState {
                case .clear:
                    self.tabsOverlayAt = nil
                    self.lastStatusAt = now
                case .unmarkedTabs:
                    guard self.panel.isVisible else { return }
                    if let observed = self.tabsOverlayAt {
                        if now - observed >= 0.08 { self.hide() }
                    } else {
                        self.tabsOverlayAt = now
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                            guard self.tabsOverlayAt == now else { return }
                            self.updateDock()
                        }
                    }
                    return
                case .blocking:
                    self.hide()
                    return
                }
                self.setRadius(slot.radius)
                self.setZoom(slot.zoom)
                if let dark = slot.dark {
                    let appearance: NSAppearance.Name = dark ? .darkAqua : .aqua
                    if self.panel.appearance?.name != appearance {
                        self.panel.appearance = NSAppearance(named: appearance)
                        self.scheduleSnapshot(delay: 0.05)
                    }
                }
                if self.approvedDock?.slot.surface != slot.surface || self.approvedDock == nil {
                    self.content.layer?.backgroundColor = slot.paneColor.cgColor
                    self.scheduleSnapshot(delay: 0.05)
                }
                let resized = self.approvedDock?.window.target.size != window.target.size
                if self.approvedDock?.window.target != window.target || self.approvedDock?.panelFrame != self.panel.frame {
                    let frame = self.panel.backingAlignedRect(window.target, options: .alignAllEdgesNearest)
                    self.panel.setFrame(frame, display: !resized)
                    if resized {
                        self.content.layoutSubtreeIfNeeded()
                        self.panel.displayIfNeeded()
                    }
                }
                // AppKit can round fractional dock coordinates. Compare each frame to its own baseline.
                self.approvedDock = (slot, window, self.panel.frame, now)
                self.cutHoles(slot.localHoles(windowWidth: window.frame.width, windowHeight: window.frame.height))
                if window.needsOrder || !self.panel.isVisible { self.orderPanel(above: window.id) }
                if resized { self.scheduleSnapshot(delay: 0.10) }
                if self.firstShow || self.wantsAddress || self.wantsPage {
                    let focusPage = !self.wantsAddress || self.wantsPage
                    self.firstShow = false
                    self.focusDone = self.focusAsked
                    self.pageFocusDone = self.pageFocusAsked
                    self.panel.makeKey()
                    if focusPage, let web = self.shown?.web, !web.isHidden { self.panel.makeFirstResponder(web) }
                    else {
                        self.panel.makeFirstResponder(self.field)
                        self.field.selectText(nil)
                    }
                }
            }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        stopMonitoring()
        pendingSnapshot?.item.cancel()
        for page in pages.values { page.fileWatch = nil; discardSnapshot(page) }
        pages.removeAll()
        // Drain pending writes and deletions without making the main thread wait for PNG compression.
        snapshotWriter.async {
            RunLoop.main.perform(inModes: [.common, .modalPanel]) { sender.reply(toApplicationShouldTerminate: true) }
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ note: Notification) {
        stopMonitoring()
        if let keys { NSEvent.removeMonitor(keys) }
        if let outsideClicks { NSEvent.removeMonitor(outsideClicks) }
        if keyboardClaimed { _ = hostRequest(home, ["do": Browser.keyboardOff, "args": [String: Any]()], timeoutMicros: 100_000) }
        workspaceObservers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        pressure?.cancel()
        cleanSession(session, retired: retired)
    }
}

func compositeFullStandin(contentSize: CGSize, scale: CGFloat, radius: CGFloat, surface: CGColor,
                          chromeFrame: CGRect, chromeImage: CGImage, findFrame: CGRect, findImage: CGImage?,
                          pageFrame: CGRect, webImage: CGImage?, noticeFrame: CGRect, noticeImage: CGImage?) -> CGImage? {
    guard let context = CGContext(data: nil, width: Int((contentSize.width * scale).rounded()),
                                  height: Int((contentSize.height * scale).rounded()), bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    context.scaleBy(x: scale, y: scale)
    // Match the live panel and cover the previous PNG while keeping the lower corners clear.
    let bounds = CGRect(origin: .zero, size: contentSize)
    let r = max(0, min(radius, bounds.width / 2, bounds.height / 2))
    var clip = bounds
    clip.size.height += r
    context.addPath(CGPath(roundedRect: clip, cornerWidth: r, cornerHeight: r, transform: nil))
    context.clip()
    context.setFillColor(surface)
    context.fill(bounds)
    if let webImage { context.draw(webImage, in: pageFrame) }
    context.draw(chromeImage, in: chromeFrame)
    if let findImage { context.draw(findImage, in: findFrame) }
    if let noticeImage { context.draw(noticeImage, in: noticeFrame) }
    return context.makeImage()
}

private func saveSnapshot(_ bitmap: CGImage, to file: URL) -> Bool {
    guard let png = NSBitmapImageRep(cgImage: bitmap).representation(using: .png, properties: [:]) else { return false }
    let folder = file.deletingLastPathComponent()
    let temporary = folder.appendingPathComponent("." + UUID().uuidString)
    let fs = FileManager.default
    do { try fs.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
    catch { return false }
    // A shared cache directory may already exist. Only the owner should be able to read page content.
    guard fs.createFile(atPath: temporary.path, contents: png, attributes: [.posixPermissions: 0o600]),
          rename(temporary.path, file.path) == 0 else { try? fs.removeItem(at: temporary); return false }
    return true
}

/// A site icon drawn at 32 px, for the inspector's 14 pt rows.
func iconPNG(_ image: NSImage, size: Int = 32) -> Data? {
    guard image.size.width > 0, image.size.height > 0,
          let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
                                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
    else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    image.draw(in: NSRect(x: 0, y: 0, width: size, height: size), from: .zero, operation: .copy, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])
}

signal(SIGPIPE, SIG_IGN)
#if BROWSER_INTEGRATION
do { try runBrowserIntegration() }
catch { fputs("Browser integration failed: \(error)\n", stderr); exit(1) }
#else
guard CommandLine.arguments.count == 3 else { exit(64) }
let session = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
guard session.lastPathComponent.hasPrefix("herdr-browser."), FileManager.default.fileExists(atPath: session.appendingPathComponent("slot.json").path) else { exit(64) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let browser = Browser(session: session, home: CommandLine.arguments[2])
app.delegate = browser
app.run()
#endif
