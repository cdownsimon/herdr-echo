import AppKit
import Foundation
import PDFKit

final class PreviewPDFView: PDFView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// Native macOS PDFKit preview backend with continuous smooth scrolling, native text
/// selection/copy, clickable links, collapsible thumbnail rail, live Cmd+F search with
/// match highlighting, and scroll-preserving hot reload on file change.
final class PdfSlotView: NSObject, PreviewBackendView, PDFDocumentDelegate, PDFViewDelegate {
    let view: NSView
    let kind = "pdf"
    var onStateChanged: (() -> Void)?
    var onSnapshotDirty: (() -> Void)?

    private let pdfView = PreviewPDFView()
    private let thumbContainer = NSVisualEffectView()
    private let thumbView = PDFThumbnailView()
    private let dividerView = NSView()
    private let errorLabel = NSTextField(labelWithString: "")
    private var sidebarWidthConstraint: NSLayoutConstraint!

    private let findBar = GlassFindBar(placeholder: "Find in PDF…", showToggles: false)

    private var currentPath: String = ""
    private var currentVersion: String = ""
    private var currentLabel: String = ""
    private var currentLogicalId: String = ""
    private var lastAttemptIdentity: String?
    private var currentAccess: PreviewFileAccess = .direct
    private var currentTheme: PreviewTheme?
    private var sidebarOpen = false
    private var findOpen = false
    private var findQuery = ""
    private var findMatches: [PDFSelection] = []
    private var findIndex = -1
    private var findGen = 0
    private var findDebounce: DispatchWorkItem?
    private var activeFindJump = false
    private var activeFindGen = 0
    private var activeFindRunning = false
    private weak var activeFindDoc: PDFDocument?
    private var loadError: PDFLoadError?
    private var observers: [NSObjectProtocol] = []

    override init() {
        self.view = NSView()
        super.init()
        setupViews()
        setupNotifications()
    }

    func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
        if previewAllowsExternalLink(url) { NSWorkspace.shared.open(url) }
    }

    private func setupViews() {
        pdfView.delegate = self
        view.wantsLayer = true

        thumbContainer.wantsLayer = true
        thumbContainer.blendingMode = .withinWindow
        thumbContainer.material = .sidebar
        thumbContainer.state = .active
        thumbContainer.translatesAutoresizingMaskIntoConstraints = false
        thumbView.translatesAutoresizingMaskIntoConstraints = false
        thumbView.pdfView = pdfView
        thumbView.thumbnailSize = NSSize(width: 112, height: 146)
        thumbContainer.addSubview(thumbView)
        NSLayoutConstraint.activate([
            thumbView.leadingAnchor.constraint(equalTo: thumbContainer.leadingAnchor, constant: 8),
            thumbView.trailingAnchor.constraint(equalTo: thumbContainer.trailingAnchor, constant: -8),
            thumbView.topAnchor.constraint(equalTo: thumbContainer.topAnchor, constant: 8),
            thumbView.bottomAnchor.constraint(equalTo: thumbContainer.bottomAnchor, constant: -8),
        ])

        dividerView.wantsLayer = true
        dividerView.translatesAutoresizingMaskIntoConstraints = false
        dividerView.isHidden = true

        pdfView.translatesAutoresizingMaskIntoConstraints = false
        pdfView.displayMode = .singlePageContinuous
        pdfView.displaysPageBreaks = true
        pdfView.pageBreakMargins = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        pdfView.displaysAsBook = false
        pdfView.autoScales = true
        pdfView.interpolationQuality = .high
        pdfView.pageShadowsEnabled = true

        view.addSubview(thumbContainer)
        view.addSubview(dividerView)
        view.addSubview(pdfView)

        errorLabel.translatesAutoresizingMaskIntoConstraints = false
        errorLabel.alignment = .center
        errorLabel.lineBreakMode = .byWordWrapping
        errorLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        errorLabel.maximumNumberOfLines = 4
        errorLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        errorLabel.isHidden = true
        view.addSubview(errorLabel)

        sidebarWidthConstraint = thumbContainer.widthAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            thumbContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            thumbContainer.topAnchor.constraint(equalTo: view.topAnchor),
            thumbContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            sidebarWidthConstraint,

            dividerView.leadingAnchor.constraint(equalTo: thumbContainer.trailingAnchor),
            dividerView.topAnchor.constraint(equalTo: view.topAnchor),
            dividerView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            dividerView.widthAnchor.constraint(equalToConstant: 1),

            pdfView.leadingAnchor.constraint(equalTo: dividerView.trailingAnchor),
            pdfView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            pdfView.topAnchor.constraint(equalTo: view.topAnchor),
            pdfView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            errorLabel.centerXAnchor.constraint(equalTo: pdfView.centerXAnchor),
            errorLabel.centerYAnchor.constraint(equalTo: pdfView.centerYAnchor),
            errorLabel.leadingAnchor.constraint(greaterThanOrEqualTo: pdfView.leadingAnchor, constant: 24),
            errorLabel.trailingAnchor.constraint(lessThanOrEqualTo: pdfView.trailingAnchor, constant: -24),
        ])

        setupFindBar()
    }

    private func setupFindBar() {
        findBar.isHidden = true
        findBar.onQueryChanged = { [weak self] q in
            self?.scheduleFind(q, jumpToFirst: true, immediate: false)
        }
        findBar.onStep = { [weak self] delta in
            self?.stepFind(delta)
        }
        findBar.onClose = { [weak self] in
            self?.closeFind()
        }
        view.addSubview(findBar)
        let clearSidebar = findBar.leadingAnchor.constraint(greaterThanOrEqualTo: pdfView.leadingAnchor, constant: 8)
        clearSidebar.priority = NSLayoutConstraint.Priority(480)
        NSLayoutConstraint.activate([
            findBar.topAnchor.constraint(equalTo: view.topAnchor, constant: 10),
            clearSidebar,
            findBar.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 8),
            findBar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
        ])
    }

    private func setupNotifications() {
        view.postsFrameChangedNotifications = true
        let nc = NotificationCenter.default
        observers = [
            nc.addObserver(forName: NSView.frameDidChangeNotification, object: view, queue: .main) { [weak self] _ in
                self?.syncSidebarLayout()
            },
            nc.addObserver(forName: .PDFViewPageChanged, object: pdfView, queue: .main) { [weak self] _ in
                self?.onSnapshotDirty?()
                self?.onStateChanged?()
            },
            nc.addObserver(forName: .PDFViewScaleChanged, object: pdfView, queue: .main) { [weak self] _ in
                self?.onSnapshotDirty?()
                self?.onStateChanged?()
            },
        ]
    }

    func setLogicalId(_ id: String?) {
        currentLogicalId = id ?? ""
    }

    func load(filePath: String, version: String, label: String, access: PreviewFileAccess = .direct) {
        let identity = currentLogicalId.isEmpty ? filePath : currentLogicalId
        if identity == lastAttemptIdentity && filePath == currentPath && version == currentVersion && access == currentAccess {
            return
        }
        lastAttemptIdentity = identity
        let sameFile = pdfView.document != nil && identity == lastLoadedLogicalId && access == currentAccess
        currentAccess = access
        let prevPageIdx: Int? = sameFile ? pdfView.currentPage.flatMap { pdfView.document?.index(for: $0) } : nil
        let prevAutoScales = pdfView.autoScales
        let prevScale = pdfView.scaleFactor

        cancelActiveFind()
        pdfView.document?.delegate = nil
        currentPath = filePath
        currentVersion = version
        currentLabel = label
        loadError = nil
        errorLabel.isHidden = true

        let doc: PDFDocument
        // PDFKit is initialized from Data. The private copy may retire as soon as loading finishes.
        let loaded = PreviewReaderFile(filePath, access: access).map { loadPreviewPDF($0.path) }
        switch loaded ?? .failure(.unreadable) {
        case .failure(let error):
            findOpen = false
            findBar.dismiss()
            clearFindHighlights()
            pdfView.document = nil
            lastLoadedLogicalId = ""
            loadError = error
            errorLabel.stringValue = error.rawValue
            errorLabel.isHidden = false
            onSnapshotDirty?()
            onStateChanged?()
            return
        case .success(let document):
            doc = document
        }
        doc.delegate = self
        lastLoadedLogicalId = identity
        pdfView.document = doc
        thumbView.pdfView = pdfView
        if sameFile {
            if prevAutoScales {
                pdfView.autoScales = true
            } else {
                pdfView.autoScales = false
                pdfView.scaleFactor = prevScale
            }
            if let idx = prevPageIdx, idx >= 0, idx < doc.pageCount, let p = doc.page(at: idx) {
                pdfView.go(to: p)
            }
            if findOpen && !findQuery.isEmpty {
                scheduleFind(findQuery, jumpToFirst: false, immediate: true)
            }
        } else {
            findOpen = false
            findBar.dismiss()
            clearFindHighlights()
            pdfView.autoScales = true
            if let first = doc.page(at: 0) {
                pdfView.go(to: first)
            }
        }
        onSnapshotDirty?()
        onStateChanged?()
    }

    private var lastLoadedLogicalId: String = ""

    func applyTheme(_ theme: PreviewTheme) {
        currentTheme = theme
        view.layer?.backgroundColor = theme.surface.cgColor
        pdfView.backgroundColor = theme.surface
        errorLabel.textColor = theme.muted

        // Calm plain panel tone matching Herdr's inspector sidebar (not harsh #3a3a40 --raised)
        let panelTint: NSColor = theme.surface.blended(
            withFraction: theme.dark ? 0.045 : 0.035,
            of: theme.dark ? .white : .black
        ) ?? theme.surface
        let opaque = theme.solid || theme.contrast
        thumbContainer.appearance = NSAppearance(named: theme.dark ? .darkAqua : .aqua)
        thumbContainer.state = !opaque && theme.windowActive ? .active : .inactive
        thumbContainer.layer?.backgroundColor = (opaque ? panelTint : panelTint.withAlphaComponent(0.76)).cgColor
        thumbView.backgroundColor = .clear
        dividerView.layer?.backgroundColor = theme.border.cgColor

        findBar.applyTheme(theme)
    }

    func handleCommand(_ cmd: SlotCommand) -> Bool {
        guard let doc = pdfView.document else { return true }
        switch cmd.name {
        case "pdf.prevPage":
            if pdfView.canGoToPreviousPage { pdfView.goToPreviousPage(nil) }
        case "pdf.nextPage":
            if pdfView.canGoToNextPage { pdfView.goToNextPage(nil) }
        case "pdf.gotoPage":
            if let pNum = cmd.num {
                let idx = max(0, min(doc.pageCount - 1, Int(pNum) - 1))
                if let page = doc.page(at: idx) { pdfView.go(to: page) }
            }
        case "pdf.zoomIn":
            pdfView.autoScales = false
            pdfView.zoomIn(nil)
        case "pdf.zoomOut":
            pdfView.autoScales = false
            pdfView.zoomOut(nil)
        case "pdf.zoomReset":
            pdfView.autoScales = true
        case "pdf.zoomSet":
            if let scale = cmd.num, scale >= 0.25, scale <= 8.0 {
                pdfView.autoScales = false
                pdfView.scaleFactor = CGFloat(scale)
            }
        case "pdf.toggleOutline":
            setSidebarOpen(!sidebarOpen)
        case "pdf.findOpen":
            openFind(focusField: true)
            if let q = cmd.str, !q.isEmpty {
                findBar.updateState(query: q, countText: "", total: 0)
                scheduleFind(q, jumpToFirst: true, immediate: true)
            }
        case "pdf.findQuery":
            let q = cmd.str ?? ""
            if !findOpen && !q.isEmpty { openFind(focusField: false) }
            findBar.updateState(query: q, countText: "", total: 0)
            scheduleFind(q, jumpToFirst: true, immediate: true)
        case "pdf.findNext":
            stepFind(1)
        case "pdf.findPrev":
            stepFind(-1)
        case "pdf.findClose":
            closeFind()
        default:
            break
        }
        onSnapshotDirty?()
        onStateChanged?()
        return true
    }

    func handleKeyShortcut(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .shift, .control, .option])
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        if mods == .command && key == "f" {
            openFind(focusField: true)
            return true
        }
        if mods == .command && key == "g" && findOpen {
            stepFind(1)
            return true
        }
        if mods == [.command, .shift] && key == "g" && findOpen {
            stepFind(-1)
            return true
        }
        switch PreviewZoomShortcut(event) {
        case .zoomIn:
            pdfView.autoScales = false
            pdfView.zoomIn(nil)
            return true
        case .zoomOut:
            pdfView.autoScales = false
            pdfView.zoomOut(nil)
            return true
        case .fit:
            pdfView.autoScales = true
            return true
        default: break
        }
        if event.keyCode == 53 && findOpen { // Escape
            closeFind()
            return true
        }
        return false
    }

    private func syncSidebarLayout() {
        let showRail = sidebarOpen && (view.bounds.width == 0 || view.bounds.width >= 260)
        let targetW: CGFloat = showRail ? 156 : 0
        if sidebarWidthConstraint.constant != targetW || dividerView.isHidden == showRail {
            sidebarWidthConstraint.constant = targetW
            dividerView.isHidden = !showRail
        }
    }

    private func setSidebarOpen(_ open: Bool) {
        sidebarOpen = open
        syncSidebarLayout()
        view.layoutSubtreeIfNeeded()
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func openFind(focusField: Bool) {
        findOpen = true
        findBar.presentAnimated(focusField: focusField)
        onStateChanged?()
    }

    private func closeFind() {
        findOpen = false
        findBar.dismiss()
        clearFindHighlights()
        view.window?.makeFirstResponder(pdfView)
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func cancelActiveFind() {
        findDebounce?.cancel()
        findDebounce = nil
        findGen += 1
        activeFindRunning = false
        let prevDoc = activeFindDoc
        activeFindDoc = nil
        prevDoc?.cancelFindString()
        pdfView.document?.cancelFindString()
    }

    private func clearFindHighlights() {
        cancelActiveFind()
        findQuery = ""
        findMatches = []
        findIndex = -1
        findBar.updateState(query: "", countText: "", total: 0)
        pdfView.highlightedSelections = nil
        pdfView.clearSelection()
    }

    private func scheduleFind(_ query: String, jumpToFirst: Bool, immediate: Bool) {
        findQuery = query
        cancelActiveFind()
        guard !query.isEmpty, pdfView.document != nil else {
            findMatches = []
            findIndex = -1
            findBar.updateState(countText: "", total: 0)
            pdfView.highlightedSelections = nil
            pdfView.clearSelection()
            onStateChanged?()
            return
        }
        let gen = findGen
        if immediate {
            startAsyncFind(query: query, jumpToFirst: jumpToFirst, gen: gen)
            return
        }
        let item = DispatchWorkItem { [weak self] in
            self?.startAsyncFind(query: query, jumpToFirst: jumpToFirst, gen: gen)
        }
        findDebounce = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: item)
    }

    private func startAsyncFind(query: String, jumpToFirst: Bool, gen: Int) {
        guard gen == findGen, let doc = pdfView.document else { return }
        activeFindGen = gen
        activeFindDoc = doc
        activeFindRunning = true
        activeFindJump = jumpToFirst
        findMatches = []
        findIndex = -1
        pdfView.highlightedSelections = nil
        doc.beginFindString(query, withOptions: [.caseInsensitive])
    }

    func documentDidFindMatch(_ notification: Notification) {
        guard activeFindRunning,
              activeFindGen == findGen,
              let srcDoc = notification.object as? PDFDocument,
              srcDoc === pdfView.document,
              srcDoc === activeFindDoc,
              let sel = notification.userInfo?["PDFDocumentFoundSelection"] as? PDFSelection else { return }
        findMatches.append(sel)
        if findMatches.count == 1 && activeFindJump {
            findIndex = 0
            pdfView.highlightedSelections = findMatches
            focusMatch(at: 0)
            onStateChanged?()
        } else if findMatches.count % 25 == 0 {
            pdfView.highlightedSelections = findMatches
            let cur = findIndex >= 0 ? findIndex + 1 : 1
            findBar.updateState(countText: "\(cur) / \(findMatches.count)", total: findMatches.count)
        }
    }

    func documentDidEndDocumentFind(_ notification: Notification) {
        guard activeFindRunning,
              activeFindGen == findGen,
              let srcDoc = notification.object as? PDFDocument,
              srcDoc === pdfView.document,
              srcDoc === activeFindDoc else { return }
        activeFindRunning = false
        pdfView.highlightedSelections = findMatches.isEmpty ? nil : findMatches
        if findMatches.isEmpty {
            findIndex = -1
            findBar.updateState(countText: "0 / 0", total: 0)
            pdfView.clearSelection()
        } else {
            findIndex = activeFindJump ? 0 : min(max(0, findIndex), findMatches.count - 1)
            focusMatch(at: findIndex)
        }
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func stepFind(_ delta: Int) {
        guard !findMatches.isEmpty else { return }
        findIndex = (findIndex + delta + findMatches.count) % findMatches.count
        focusMatch(at: findIndex)
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func focusMatch(at idx: Int) {
        guard idx >= 0 && idx < findMatches.count else { return }
        let sel = findMatches[idx]
        let animate = !(currentTheme?.reduceMotion ?? false)
        pdfView.setCurrentSelection(sel, animate: animate)
        pdfView.go(to: sel)
        findBar.updateState(countText: "\(idx + 1) / \(findMatches.count)", total: findMatches.count)
    }

    func onHide() {}
    func onShow() {}

    func onClose() {
        cancelActiveFind()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        pdfView.document?.delegate = nil
        pdfView.document = nil
    }

    func docState() -> [String: Any] {
        let doc = pdfView.document
        let pageIdx = pdfView.currentPage.flatMap { doc?.index(for: $0) } ?? 0
        let total = doc?.pageCount ?? 0
        let hasOutline = (doc?.outlineRoot?.numberOfChildren ?? 0) > 0
        return [
            "kind": "pdf",
            "filePath": currentPath,
            "ready": doc != nil && loadError == nil,
            "locked": loadError == .locked,
            "error": loadError?.rawValue ?? NSNull(),
            "page": total > 0 ? pageIdx + 1 : 0,
            "total": total,
            "zoom": Double(pdfView.scaleFactor),
            "autoScales": pdfView.autoScales,
            "hasOutline": hasOutline,
            "sidebarOpen": sidebarOpen,
            "findOpen": findOpen,
            "findQuery": findQuery,
            "findCurrent": findIndex >= 0 ? findIndex + 1 : 0,
            "findTotal": findMatches.count,
        ]
    }
}
