import AppKit
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import QuartzCore

class PreviewTrackingPanel: NSPanel {
    private let hover = PreviewHover()

    init(styleMask: NSWindow.StyleMask, content: NSView) {
        super.init(contentRect: .zero, styleMask: styleMask, backing: .buffered, defer: false)
        acceptsMouseMovedEvents = true
        contentView = content
        // AppKit doesn't deliver cursorUpdate with activeAlways. Keep native key-window tracking intact.
        content.addTrackingArea(NSTrackingArea(rect: .zero,
            options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited, .mouseMoved],
            owner: hover, userInfo: nil))
    }

    func previewHit(at point: NSPoint) -> NSView? {
        guard let contentView, let frame = contentView.superview else { return nil }
        return contentView.hitTest(frame.convert(point, from: nil))
    }

    override func becomeKey() {
        super.becomeKey()
        hover.leaveWeb()
        if let contentView { invalidateCursorRects(for: contentView) }
    }

    override func orderOut(_ sender: Any?) {
        hover.leaveWeb()
        super.orderOut(sender)
    }
}

private final class PreviewHover: NSResponder {
    private weak var web: PreviewWebView?

    func leaveWeb() {
        web?.endInactiveHover()
        web = nil
    }

    override func mouseEntered(with event: NSEvent) {
        guard let window = event.window, let content = window.contentView else { return }
        if window.isKeyWindow { window.invalidateCursorRects(for: content) }
        else { mouseMoved(with: event) }
    }

    override func mouseExited(with event: NSEvent) {
        leaveWeb()
        guard NSEvent.pressedMouseButtons == 0 else { return }
        // AppKit can deliver the next panel's entry before this exit.
        let next = NSWindow.windowNumber(at: NSEvent.mouseLocation, belowWindowWithWindowNumber: 0)
        if NSApp.window(withWindowNumber: next) == nil { NSCursor.arrow.set() }
    }

    override func mouseMoved(with event: NSEvent) {
        guard let window = event.window as? PreviewTrackingPanel, !window.isKeyWindow else { return }
        let hit = window.previewHit(at: event.locationInWindow)
        if let web, hit?.isDescendant(of: web) != true { leaveWeb() }
        var view = hit
        while let target = view {
            if let page = target as? PreviewWebView {
                web = page
                page.updateInactiveHover(at: page.convert(event.locationInWindow, from: nil))
                return
            }
            if let pdf = target as? PreviewPDFView {
                pdf.setCursorFor(pdf.areaOfInterest(forMouse: event))
                return
            }
            if (target as? NSTextView)?.isSelectable == true || (target as? NSTextField)?.isSelectable == true {
                NSCursor.iBeam.set()
                return
            }
            if target === window.contentView { break }
            view = target.superview
        }
        NSCursor.arrow.set()
        if event.type == .mouseMoved { hit?.mouseMoved(with: event) }
    }
}

/// Borderless NSPanel docked over one GPUI FileViewer preview slot.
/// Calls `beforeKey` synchronously before becoming key so Herdr's `hig-ui.js` keeps
/// Liquid Glass chrome active without a single dimmed frame.
class PreviewPanel: PreviewTrackingPanel {
    let slotId: String
    var beforeKey: (() -> Void)?
    var onReannounceKey: (() -> Void)?
    var keyAuthorized: (() -> Bool)?
    var onMagnify: ((NSEvent) -> Bool)?
    var onSmartMagnify: ((NSEvent) -> Bool)?

    @discardableResult
    func makeKeyAnnounced(reannounce: Bool = false) -> Bool {
        guard isVisible, windowNumber > 0, keyAuthorized?() == true else { return false }
        if !isKeyWindow {
            beforeKey?()
            makeKey()
        } else if reannounce {
            onReannounceKey?()
        }
        return isKeyWindow
    }

    init(slotId: String, content: NSView) {
        self.slotId = slotId
        super.init(styleMask: [.borderless, .nonactivatingPanel], content: content)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isFloatingPanel = false
        becomesKeyOnlyIfNeeded = false
        hidesOnDeactivate = false
        level = .normal
        animationBehavior = .none
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        title = "Echo Preview (\(slotId))"
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        // Consume image gestures before WebKit's recognizers see them.
        if event.type == .magnify, onMagnify?(event) == true { return }
        if event.type == .smartMagnify, onSmartMagnify?(event) == true { return }
        if event.type == .leftMouseDown || event.type == .rightMouseDown {
            makeKeyAnnounced(reannounce: true)
        }
        super.sendEvent(event)
    }
}

/// M0 alignment probe backend (retained for diagnostic/probe testing).
final class M0ProbeView: NSView {
    var slotId: String = ""
    var label: String = ""
    var paneId: String = ""
    var zoomFactor: CGFloat = 1.0
    var surfaceColor: NSColor = NSColor(srgbRed: 0.13, green: 0.14, blue: 0.16, alpha: 1.0)
    var accentColor: NSColor = NSColor(srgbRed: 0.35, green: 0.62, blue: 1.0, alpha: 1.0)
    var darkMode: Bool = true
    var panelKey: Bool = false
    var scrollOffset: CGFloat = 0
    var clickCount: Int = 0
    var onInteraction: (() -> Void)?

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func scrollWheel(with event: NSEvent) {
        scrollOffset = max(0, scrollOffset - event.scrollingDeltaY)
        needsDisplay = true
        onInteraction?()
    }

    override func mouseDown(with event: NSEvent) {
        clickCount += 1
        needsDisplay = true
        onInteraction?()
        super.mouseDown(with: event)
    }

    override func draw(_ dirtyRect: NSRect) {
        surfaceColor.setFill()
        dirtyRect.fill()

        let lineColor = (darkMode ? NSColor.white : NSColor.black).withAlphaComponent(0.06)
        lineColor.setStroke()
        let step: CGFloat = 32
        let offset = scrollOffset.truncatingRemainder(dividingBy: step)
        var y = 132 - offset
        while y < bounds.height {
            let p = NSBezierPath()
            p.move(to: NSPoint(x: 16, y: y))
            p.line(to: NSPoint(x: bounds.width - 16, y: y))
            p.lineWidth = 1
            p.stroke()
            y += step
        }

        let border = NSBezierPath(rect: bounds.insetBy(dx: 0.5, dy: 0.5))
        border.lineWidth = 1
        accentColor.withAlphaComponent(panelKey ? 0.95 : 0.60).setStroke()
        border.stroke()

        let tick: CGFloat = 14
        let corners = NSBezierPath()
        corners.move(to: NSPoint(x: 0.5, y: tick)); corners.line(to: NSPoint(x: 0.5, y: 0.5)); corners.line(to: NSPoint(x: tick, y: 0.5))
        corners.move(to: NSPoint(x: bounds.width - tick, y: 0.5)); corners.line(to: NSPoint(x: bounds.width - 0.5, y: 0.5)); corners.line(to: NSPoint(x: bounds.width - 0.5, y: tick))
        corners.lineWidth = 2
        accentColor.setStroke()
        corners.stroke()

        let fg = darkMode ? NSColor.white.withAlphaComponent(0.92) : NSColor.black.withAlphaComponent(0.88)
        let muted = darkMode ? NSColor.white.withAlphaComponent(0.62) : NSColor.black.withAlphaComponent(0.56)
        let titleAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: fg]
        let badgeAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .medium), .foregroundColor: accentColor]
        let monoAttrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular), .foregroundColor: muted]

        ("M0 NATIVE DOCK PROBE  ·  \(label)" as NSString).draw(at: NSPoint(x: 18, y: 16), withAttributes: titleAttrs)
        ("NSPanel · LSUIElement=1 · key=\(panelKey ? "YES" : "NO") · zoom=\(String(format: "%.2fx", zoomFactor))" as NSString).draw(at: NSPoint(x: 18, y: 38), withAttributes: badgeAttrs)

        let frame = window?.frame ?? .zero
        let lines = [
            "slot:   \(slotId)   (pane: \(paneId))",
            "screen: x=\(Int(frame.minX)) y=\(Int(frame.minY)) w=\(Int(frame.width)) h=\(Int(frame.height))",
            String(format: "scroll: %.1f px", scrollOffset),
            "clicks: \(clickCount)",
        ]
        for (idx, line) in lines.enumerated() {
            (line as NSString).draw(at: NSPoint(x: 18, y: 66 + CGFloat(idx) * 20), withAttributes: monoAttrs)
        }
    }
}

final class ProbeSlotBackend: PreviewBackendView {
    let probe = M0ProbeView()
    var view: NSView { probe }
    let kind = "m0-probe"
    var onStateChanged: (() -> Void)?
    var onSnapshotDirty: (() -> Void)?

    init(slotId: String) {
        probe.slotId = slotId
        probe.onInteraction = { [weak self] in
            self?.onSnapshotDirty?()
            self?.onStateChanged?()
        }
    }

    func load(filePath: String, version: String, label: String, access: PreviewFileAccess) {
        probe.label = label
        probe.needsDisplay = true
    }

    func applyTheme(_ theme: PreviewTheme) {
        probe.darkMode = theme.dark
        probe.surfaceColor = theme.surface
        probe.accentColor = theme.accent
        probe.needsDisplay = true
    }

    func handleCommand(_ cmd: SlotCommand) -> Bool { true }
    func handleKeyShortcut(_ event: NSEvent) -> Bool { false }
    func onHide() {}
    func onShow() {}
    func onClose() {}

    func docState() -> [String: Any] {
        return [
            "kind": "m0-probe",
            "ready": true,
            "scrollOffset": Double(probe.scrollOffset),
            "clicks": probe.clickCount,
        ]
    }
}

private final class SnapshotWrite {
    static let active = DispatchGroup()
    let destination: URL
    let generation: Int
    private let lock = NSLock()
    private var cancelled = false

    init(destination: URL, generation: Int) {
        self.destination = destination
        self.generation = generation
    }

    func cancel() {
        lock.withLock { cancelled = true }
        _ = unlinkRegularFile(destination.path)
    }

    func write(_ image: CGImage, matching previous: (path: String, hash: SHA256.Digest)?) -> (hash: SHA256.Digest, written: Bool)? {
        let png = NSMutableData()
        guard let encoder = CGImageDestinationCreateWithData(png, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(encoder, image, nil)
        guard CGImageDestinationFinalize(encoder), !lock.withLock({ cancelled }) else { return nil }
        let data = png as Data
        let hash = SHA256.hash(data: data)
        if let previous, hash == previous.hash, access(previous.path, F_OK) == 0 { return (hash, false) }
        guard !lock.withLock({ cancelled }) else { return nil }
        do { try data.write(to: destination, options: .atomic) } catch { return nil }
        if lock.withLock({ cancelled }) {
            _ = unlinkRegularFile(destination.path)
            return nil
        }
        return (hash, true)
    }
}

final class DockedSlot {
    struct ApprovedDock {
        let windowId: Int
        let hostFrame, target, panelFrame: CGRect
        let desktopTop: CGFloat
        let tab, pane: String?
        let approvedAt: TimeInterval
    }

    let id: String
    let panel: PreviewPanel
    var onPanelHidden: ((Bool) -> Void)?
    let content: NSView
    var backend: PreviewBackendView
    private var backendNeedsShow = true
    var lastWindow: Int?
    var approvedDock: ApprovedDock?
    var lastShownAt: TimeInterval = 0
    var lastRadius: CGFloat = 12
    var maskKey: String = ""
    var paneId: String?
    var lastCommandSeq: Int = 0
    var lastViewerEpoch: Int = 0
    var lastAppliedTheme: PreviewTheme?
    var lastDocIdentity: String = ""
    var lastDocVersion: String = ""
    var lastAccess: PreviewFileAccess = .direct
    var lastFilePath = ""
    var lastFingerprint = ""
    var lastForceSource = false
    private(set) var snapshot: PreviewSnapshot?
    private var snapshotHash: SHA256.Digest?
    private let retiredSnapshots = RetiredSnapshots()
    private var snapshotGeneration = 0
    private var snapshotWrite: SnapshotWrite?
    private(set) var snapshotDirty: Bool = true
    var snapshotWriting: Bool { snapshotWrite != nil }
    var snapshotPending: DispatchWorkItem?
    var snapshotPendingAt: TimeInterval?
    var snapshotHoldUntil: TimeInterval?

    init(id: String, initialKind: String) {
        self.id = id
        self.content = NSView()
        self.panel = PreviewPanel(slotId: id, content: content)
        self.backend = DockedSlot.makeBackend(kind: initialKind, slotId: id)
        panel.onMagnify = { [weak self] event in
            (self?.backend as? WebSlotView)?.handleMagnify(event) ?? false
        }
        panel.onSmartMagnify = { [weak self] event in
            (self?.backend as? WebSlotView)?.handleSmartMagnify(event) ?? false
        }

        content.wantsLayer = true
        content.layer?.cornerRadius = 12
        content.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        content.layer?.masksToBounds = true
        mountBackend(backend)
    }

    static func makeBackend(kind: String, slotId: String) -> PreviewBackendView {
        if isWebPreviewKind(kind) { return WebSlotView(kind: kind) }
        switch kind {
        case "pdf": return PdfSlotView()
        case "media": return MediaSlotView()
        case "quicklook": return QuickLookSlotView()
        default: return ProbeSlotBackend(slotId: slotId)
        }
    }

    private func mountBackend(_ next: PreviewBackendView) {
        let v = next.view
        v.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(v)
        NSLayoutConstraint.activate([
            v.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            v.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            v.topAnchor.constraint(equalTo: content.topAnchor),
            v.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
    }

    func ensureBackend(kind: String, onState: @escaping () -> Void, onDirty: @escaping () -> Void) {
        if backend.kind != kind {
            invalidateSnapshot()
            if let web = backend as? WebSlotView, isWebPreviewKind(kind) {
                web.setKind(kind)
            } else {
                approvedDock = nil
                backend.onClose()
                backend.view.removeFromSuperview()
                backend = DockedSlot.makeBackend(kind: kind, slotId: id)
                backendNeedsShow = true
                mountBackend(backend)
                lastAppliedTheme = nil
            }
        }
        backend.onStateChanged = onState
        backend.onSnapshotDirty = onDirty
    }

    func setRadius(_ value: CGFloat) {
        let clamped = max(0, value)
        guard abs(clamped - lastRadius) > 0.25 else { return }
        lastRadius = clamped
        content.layer?.cornerRadius = clamped
        maskKey = ""
    }

    func cutHoles(_ holes: [(CGRect, CGFloat)]) {
        let b = content.bounds
        let key = "\(Int(b.width))x\(Int(b.height)):" + holes.map {
            "\(Int($0.0.minX)),\(Int($0.0.minY)),\(Int($0.0.width)),\(Int($0.0.height)),\(Int($0.1))"
        }.joined(separator: ";")
        guard key != maskKey else { return }
        maskKey = key
        guard !holes.isEmpty, b.width > 0, b.height > 0 else {
            content.layer?.mask = nil
            return
        }
        let path = CGMutablePath()
        path.addRect(b)
        for (rect, hr) in holes {
            let clampedHr = min(hr, min(rect.width * 0.5, rect.height * 0.5))
            path.addRoundedRect(in: rect, cornerWidth: clampedHr, cornerHeight: clampedHr)
        }
        let mask = CAShapeLayer()
        mask.frame = b
        mask.fillRule = .evenOdd
        mask.path = path
        content.layer?.mask = mask
    }

    private func cancelPendingSnapshot() {
        snapshotPending?.cancel()
        snapshotPending = nil
        snapshotPendingAt = nil
    }

    func showBackendIfNeeded(wasVisible: Bool, hostChanged: Bool, now: TimeInterval) -> Bool {
        guard panel.isVisible && (!wasVisible || hostChanged || backendNeedsShow) else { return false }
        lastShownAt = now
        backendNeedsShow = false
        backend.onShow()
        return true
    }

    func hide(restoreHostFocus: Bool = true) {
        cancelPendingSnapshot()
        lastWindow = nil
        approvedDock = nil
        if panel.isVisible {
            let wasKey = panel.isKeyWindow
            panel.orderOut(nil)
            if restoreHostFocus { onPanelHidden?(wasKey) }
            backend.onHide()
        }
    }

    func markSnapshotDirty() {
        snapshotGeneration += 1
        snapshotDirty = true
    }

    func cancelStaleSnapshotWrite() {
        guard let write = snapshotWrite, write.generation != snapshotGeneration else { return }
        write.cancel()
        snapshotWrite = nil
    }

    func invalidateSnapshot() {
        cancelPendingSnapshot()
        snapshotHoldUntil = nil
        markSnapshotDirty()
        cancelStaleSnapshotWrite()
        if let snapshot { _ = unlinkRegularFile(snapshot.path) }
        retiredSnapshots.removeAll()
        snapshot = nil
        snapshotHash = nil
    }

    func close(restoreHostFocus: Bool = true) {
        hide(restoreHostFocus: restoreHostFocus)
        backend.onClose()
        invalidateSnapshot()
    }

    /// Captures a crisp stand-in PNG for GPUI to display during drags or overlays.
    /// Prefers own-window CGWindowListCreateImage (captures GPU AVPlayerLayer & XPC
    /// QLPreviewView accurately), falling back to bitmapImageRepForCachingDisplay.
    func captureSnapshot(to session: URL, onCaptured: @escaping () -> Void, onNeedsRetry: @escaping () -> Void) {
        guard (backend as? WebSlotView)?.snapshotBlocked != true,
              !snapshotWriting, panel.isVisible, content.bounds.width >= 40, content.bounds.height >= 40 else { return }
        let state = backend.docState()
        if let ready = state["ready"] as? Bool, !ready { return }
        if let err = state["error"], !(err is NSNull) { return }
        guard !lastDocIdentity.isEmpty else { return }
        var image: CGImage?
        if panel.windowNumber > 0 {
            image = CGWindowListCreateImage(
               .null,
               .optionIncludingWindow,
               CGWindowID(panel.windowNumber),
               [.boundsIgnoreFraming, .bestResolution]
            )
        }
        if image == nil, let rep = content.bitmapImageRepForCachingDisplay(in: content.bounds) {
            content.cacheDisplay(in: content.bounds, to: rep)
            image = rep.cgImage
        }
        guard let image else { return }
        let filename = "snap-\(safeSlotFilename(id))-\(UUID().uuidString).png"
        let dst = session.appendingPathComponent(filename)
        let origin = approvedDock.map {
            snapshotOrigin(panelFrame: panel.frame, hostFrame: $0.hostFrame, desktopTop: $0.desktopTop)
        }
        let captured = PreviewSnapshot(path: dst.path, logicalId: lastDocIdentity, docVersion: lastDocVersion,
                                       kind: backend.kind, fingerprint: lastFingerprint, forceSource: lastForceSource,
                                       width: image.width, height: image.height, scale: panel.backingScaleFactor,
                                       relX: origin?.x, relY: origin?.y)
        var previous: (path: String, hash: SHA256.Digest)?
        if let snapshot, let snapshotHash, snapshot.width == captured.width, snapshot.height == captured.height,
           snapshot.scale == captured.scale, snapshot.relX == captured.relX, snapshot.relY == captured.relY,
           snapshotMatchesSlot(snapshot, logicalId: captured.logicalId, docVersion: captured.docVersion,
                               fingerprint: captured.fingerprint, forceSource: captured.forceSource, kind: captured.kind,
                               expectedPixelWidth: captured.width, expectedPixelHeight: captured.height) {
            previous = (snapshot.path, snapshotHash)
        }
        let matching = previous
        // A live pre-popover capture during a transition still needs a settled replacement on show.
        let duringTransition = (snapshotHoldUntil ?? 0) > ProcessInfo.processInfo.systemUptime
        let write = SnapshotWrite(destination: dst, generation: snapshotGeneration)
        snapshotWrite = write
        DispatchQueue.global(qos: .userInitiated).async(group: SnapshotWrite.active) { [weak self] in
            let result = write.write(image, matching: matching)
            DispatchQueue.main.async {
                guard let self, self.snapshotWrite === write else { write.cancel(); return }
                self.snapshotWrite = nil
                defer {
                    if self.snapshotDirty && self.panel.isVisible { onNeedsRetry() }
                }
                guard let result, write.generation == self.snapshotGeneration else { write.cancel(); return }
                self.snapshotDirty = duringTransition
                guard result.written else { return }
                if let old = self.snapshot?.path {
                    self.retiredSnapshots.keepBriefly(old)
                }
                self.snapshot = captured
                self.snapshotHash = result.hash
                onCaptured()
            }
        }
    }
}

final class PreviewHostApp: NSObject, NSApplicationDelegate, NSWindowDelegate {
    static let keyboardOn = "echo-files.keyboard-on"
    static let keyboardOff = "echo-files.keyboard-off"
    static let keyboardToHerdr = "echo-files.keyboard-to-herdr"
    private static let maxPooledSlots = 6

    struct DockStateSummary: Equatable {
        let ready: Bool?
        let error: String?
        let logicalId: String?
        let viewerEpoch: Int?
        let docVersion: String
        let lineCount: Int?
        let headings: Int?
        let snapshotPath: String?
        let kind: String?
        let isDatabricks: Bool?
        let cellCount: Int?
        let tocOpen: Bool?
        let wrap: Bool?
        let ackSeq: Int?

        init(doc: [String: Any], snapshotPath: String?, ackSeq: Int?) {
            ready = doc["ready"] as? Bool
            error = doc["error"] as? String
            logicalId = doc["logicalId"] as? String
            viewerEpoch = doc["viewerEpoch"] as? Int
            docVersion = doc["docVersion"] as? String ?? ""
            lineCount = doc["lineCount"] as? Int
            headings = doc["headings"] as? Int
            self.snapshotPath = snapshotPath
            kind = doc["kind"] as? String
            isDatabricks = doc["isDatabricks"] as? Bool
            cellCount = doc["cellCount"] as? Int
            tocOpen = doc["tocOpen"] as? Bool
            wrap = doc["wrap"] as? Bool
            self.ackSeq = ackSeq
        }
    }

    let session: URL
    let home: String
    let runId = UUID().uuidString

    private var slots: [String: DockedSlot] = [:]
    private var ackSeqBySlot: [String: Int] = [:]
    private var hostPID: pid_t?
    private let startedAt = Date()
    private var parentWatchdog: DispatchSourceProcess?
    private var sessionWatch: DispatchSourceFileSystemObject?
    private var slotsWatch: DispatchSourceFileSystemObject?
    private var slotsWatchInode: ino_t?
    private var lastHostFrames: [String: CGRect] = [:]
    private var settleUntilByHost: [String: TimeInterval] = [:]
    private var lastDiskStatAt: [String: TimeInterval] = [:]
    private var lastDiskFingerprints: [String: String] = [:]
    private var batchCache = SlotBatchCache()
    private var lastDockBatchKey = ""
    private var lastStatus: TimeInterval?
    private var tabsOverlayAt: TimeInterval?
    struct ShortcutSuppression {
        struct Destination: Equatable {
            let tab, pane, document, kind: String?
            let epoch: Int?
            init(_ spec: SlotSpec) {
                tab = spec.tab
                pane = spec.pane
                document = spec.documentIdentity
                kind = spec.kind
                epoch = spec.viewerEpoch
            }
        }
        let start: TimeInterval
        let tab: String?
        private let origin: [String: Destination]

        init(start: TimeInterval, tab: String?, batch: SlotBatch?) {
            self.start = start
            self.tab = tab
            origin = Self.destinations(batch)
        }

        private static func destinations(_ batch: SlotBatch?) -> [String: Destination] {
            (batch?.slots ?? []).reduce(into: [:]) { $0[$1.id] = Destination($1) }
        }

        func waiting(now: TimeInterval, batch: SlotBatch?, activeTab: String?, overlays: [String]) -> Bool {
            guard now - start < 0.35 else { return false }
            if let tab, let activeTab, tab != activeTab { return false }
            if classifyOverlays(overlays, tabCapture: false) != .clear { return false }
            if let batch, !batch.slots.isEmpty {
                if batch.slots.contains(where: { $0.popoverOpen == true }) { return false }
                if !origin.isEmpty && Self.destinations(batch) != origin { return false }
            }
            return true
        }
    }
    private var suppression: ShortcutSuppression?
    private var lastActiveTab: String?
    private var polling = false
    private var pendingDockRecheck = false
    private var applyingDock = false
    private var hiddenForWorkspaceChange = false
    private var retired = false
    private var keyboardClaimed = false
    private var focusedSlotId: String?
    private var forwardedShortcuts: [String] = []
    private var pendingLinks: [String: [String: Any]] = [:]
    private var linkSeq: Int = 0
    private var lastOverlays: [String] = []
    private var timer: Timer?
    private var timerInterval: TimeInterval = 0
    private var keyMonitor: Any?
    private var outsideClicks: Any?
    private var orderRepairItems: [DispatchWorkItem] = []
    private var lastChromeClickAt: TimeInterval = 0
    private var memoryPressure: DispatchSourceMemoryPressure?
    private var workspaceObservers: [NSObjectProtocol] = []
    private let hostCommands = DispatchQueue(label: "HerdrPreviewHost.commands")
    private var stateWriter = PreviewStateWriter()
    struct PublishedSummary: Equatable {
        let documents: [String: DockStateSummary]
        let visibleSlots: [String]
        let keyboardClaimed: Bool
        let focusedSlot: String?
        let linkCount: Int
        let latestLink: Int?
    }
    private var lastDockStateSummary: PublishedSummary?

    init(session: URL, home: String) {
        self.session = session
        self.home = home
    }

    private var foreground: (pid: pid_t?, authorized: Bool) {
        let app = NSWorkspace.shared.frontmostApplication
        let pid = app?.processIdentifier
        let sibling = pid != hostPID && pid != getpid() && isVerifiedSiblingBrowser(app, home: home)
        return (pid, isAuthorizedForeground(frontPID: pid, hostPID: hostPID, selfPID: getpid(), isSibling: sibling))
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        try? String(getpid()).write(to: session.appendingPathComponent("pid"), atomically: true, encoding: .utf8)

        let nc = NSWorkspace.shared.notificationCenter
        workspaceObservers = [
            nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                let front = self.foreground
                if self.hostPID != nil && !front.authorized {
                    self.keyboardLeftHerdr()
                    self.hideAll(restoreHostFocus: false)
                    return
                }
                if self.keyboardClaimed, self.focusedSlotId == nil, front.authorized, front.pid != getpid() {
                    self.finishKeyHandoff(from: nil, front: front)
                }
                self.updateDock(recheckOrder: true)
            },
            nc.addObserver(forName: NSWorkspace.didDeactivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                      app.processIdentifier == self.hostPID,
                      !self.foreground.authorized else { return }
                self.keyboardLeftHerdr()
                self.hideAll(restoreHostFocus: false)
            },
            nc.addObserver(forName: NSWorkspace.didHideApplicationNotification, object: nil, queue: .main) { [weak self] note in
                let hidden = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                guard let self, shouldHideForApplication(hostPID: self.hostPID, hiddenPID: hidden?.processIdentifier) else { return }
                self.keyboardLeftHerdr()
                self.hideAll(restoreHostFocus: false)
            },
            nc.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.hideAll(restoreHostFocus: false)
                self?.updateDock()
            },
        ]

        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.handleShortcut(event) else { return event }
            return nil
        }

        let pressure = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        pressure.setEventHandler { [weak self] in
            guard let self else { return }
            self.reconcileSlots(self.readBatchCached().batch, cap: 0)
        }
        pressure.resume()
        memoryPressure = pressure

        let fd = open(session.path, O_EVTONLY | O_CLOEXEC)
        if fd >= 0 {
            let watch = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: fd, eventMask: [.write, .rename, .delete, .extend], queue: .main
            )
            watch.setEventHandler { [weak self] in
                guard let self else { return }
                self.installSlotsWatch()
                _ = self.readBatchCached()
                // State and snapshot writes share this directory with slots.json.
                if self.batchCache.key != self.lastDockBatchKey || access(self.session.path, F_OK) != 0 {
                    self.updateDock(recheckOrder: true)
                }
            }
            watch.setCancelHandler { _ = Darwin.close(fd) }
            watch.resume()
            sessionWatch = watch
        }

        installSlotsWatch()
        setTimerInterval(0.016)
        updateDock()
    }

    private func setTimerInterval(_ interval: TimeInterval) {
        guard abs(interval - timerInterval) > 0.001 else { return }
        timer?.invalidate()
        timerInterval = interval
        let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            self?.updateDock()
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func installParentWatchdog(pid: pid_t) {
        guard parentWatchdog == nil else { return }
        let src = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        src.setEventHandler { [weak self] in
            self?.retired = true
            NSApp.terminate(nil)
        }
        src.resume()
        parentWatchdog = src
    }

    private func readBatchCached() -> (batch: SlotBatch?, mtime: Date?) {
        batchCache.read(session.appendingPathComponent("slots.json"))
    }

    private func installSlotsWatch() {
        let path = session.appendingPathComponent("slots.json").path
        var info = stat()
        let exists = stat(path, &info) == 0
        if exists && info.st_ino == slotsWatchInode { return }
        slotsWatch?.cancel()
        slotsWatch = nil
        slotsWatchInode = nil
        guard exists else { return }
        let fd = open(path, O_EVTONLY | O_CLOEXEC)
        guard fd >= 0 else { return }
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            Darwin.close(fd)
            return
        }
        let watch = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: [.write, .extend, .attrib, .rename, .delete, .revoke], queue: .main
        )
        watch.setEventHandler { [weak self] in
            guard let self, let current = self.slotsWatch, current.handle == fd else { return }
            if !current.data.intersection([.rename, .delete, .revoke]).isEmpty {
                self.slotsWatchInode = nil
                self.installSlotsWatch()
            }
            _ = self.readBatchCached()
            if self.batchCache.key != self.lastDockBatchKey {
                self.updateDock(recheckOrder: true)
            }
        }
        watch.setCancelHandler { _ = Darwin.close(fd) }
        slotsWatch = watch
        slotsWatchInode = info.st_ino
        watch.resume()
    }

    private func reconcileSlots(_ batch: SlotBatch?, cap: Int = PreviewHostApp.maxPooledSlots) {
        guard let batch else { return }
        let activeIds = batch.activeIds
        let keepIds = batch.keepIds
        let popoverIds = Set(batch.slots.filter { $0.popoverOpen == true }.map(\.id))
        if !popoverIds.isEmpty { cancelOrderRepairBurst() }
        let retained = slots.filter { keepIds.contains($0.key) }
        let hiddenEvictions = Set(pooledSlotEvictions(lastShown: retained.mapValues(\.lastShownAt), activeIds: activeIds, cap: cap))
        var changed = false
        for (id, slot) in slots {
            if !keepIds.contains(id) || hiddenEvictions.contains(id) {
                slots.removeValue(forKey: id)
                slot.close()
                pendingLinks.removeValue(forKey: id)
                lastDiskStatAt.removeValue(forKey: id)
                lastDiskFingerprints.removeValue(forKey: id)
                if focusedSlotId == id { focusedSlotId = nil }
                changed = true
            } else if !activeIds.contains(id) || popoverIds.contains(id) {
                changed = changed || slot.panel.isVisible
                if popoverIds.contains(id) { hideForPopover(slot) }
                else { slot.hide() }
            }
        }
        if changed { publishState(restoreHostFocus: true) }
    }

    private func ensureSlot(_ spec: SlotSpec) -> DockedSlot {
        if let existing = slots[spec.id] { return existing }
        let docked = DockedSlot(id: spec.id, initialKind: spec.backendKind)
        docked.lastCommandSeq = ackSeqBySlot[spec.id] ?? 0
        docked.panel.delegate = self
        docked.panel.keyAuthorized = { [weak self, weak docked] in
            guard let self, let docked, !self.retired, self.suppression == nil, self.slots[docked.id] === docked,
                  let approved = docked.approvedDock, docked.lastWindow == approved.windowId,
                  docked.paneId == approved.pane else { return false }
            return self.foreground.authorized
        }
        docked.panel.beforeKey = { [weak self] in self?.announceKeyboard() }
        docked.panel.onReannounceKey = { [weak self] in self?.reannounceKeyboard() }
        docked.onPanelHidden = { [weak self] wasKey in
            guard let self, let pid = self.hostPID,
                  shouldRestoreHostFocus(wasKey: wasKey, frontPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                                         hostPID: pid, hiddenForWorkspaceChange: self.hiddenForWorkspaceChange) else { return }
            NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        }
        slots[spec.id] = docked
        return docked
    }

    private func applySlotDocument(_ docked: DockedSlot, spec: SlotSpec, now: TimeInterval, forceDiskStat: Bool) {
        docked.ensureBackend(
            kind: spec.backendKind,
            onState: { [weak self] in self?.publishState() },
            onDirty: { [weak self, weak docked] in
                guard let self, let docked else { return }
                docked.snapshotHoldUntil = nil
                docked.markSnapshotDirty()
                self.scheduleSnapshot(for: docked, delay: 0.025)
            }
        )
        docked.paneId = spec.pane
        let theme = themeFromSpec(spec)
        let appearance: NSAppearance.Name = theme.dark ? .darkAqua : .aqua
        if docked.panel.appearance?.name != appearance {
            docked.panel.appearance = NSAppearance(named: appearance)
        }
        if docked.lastAppliedTheme != theme {
            docked.lastAppliedTheme = theme
            docked.backend.applyTheme(theme)
            docked.markSnapshotDirty()
        }
        if let probe = (docked.backend as? ProbeSlotBackend)?.probe {
            probe.paneId = spec.pane ?? "-"
            probe.zoomFactor = spec.zoom ?? 1.0
        }

        let docIdentity = spec.documentIdentity
        let docVersion = spec.docVersion ?? ""
        let path = spec.filePath ?? ""
        let pathChanged = path != docked.lastFilePath
        let access = spec.fileAccess(session: session)
        let epoch = spec.viewerEpoch ?? docked.lastViewerEpoch
        let contextChanged = access != docked.lastAccess || epoch != docked.lastViewerEpoch
        if contextChanged || pathChanged || docVersion != docked.lastDocVersion || forceDiskStat {
            lastDiskStatAt.removeValue(forKey: spec.id)
        }
        let fp = diskFingerprint(slotId: spec.id, path: path, now: now, access: access)
        let ver = "\(docVersion)|\(fp)|\(epoch)"
        let forceSource = spec.forceSource == true
        if contextChanged || docIdentity != docked.lastDocIdentity {
            pendingLinks.removeValue(forKey: spec.id)
        }
        if contextChanged || docIdentity != docked.lastDocIdentity || docVersion != docked.lastDocVersion
            || pathChanged || ver != docked.lastFingerprint || forceSource != docked.lastForceSource {
            docked.invalidateSnapshot()
        }
        docked.lastDocIdentity = docIdentity
        docked.lastDocVersion = docVersion
        docked.lastFilePath = path
        docked.lastFingerprint = ver
        docked.lastForceSource = forceSource
        docked.lastViewerEpoch = epoch
        docked.lastAccess = access

        if let web = docked.backend as? WebSlotView {
            let slotId = spec.id
            web.onSnapshotDirtyDeferred = { [weak self, weak docked] delay in
                guard let self, let docked else { return }
                docked.snapshotHoldUntil = ProcessInfo.processInfo.systemUptime + delay
                docked.markSnapshotDirty()
                docked.cancelStaleSnapshotWrite()
                self.scheduleSnapshot(for: docked, delay: delay, replaceExisting: true)
            }
            web.setHomePath(self.home)
            web.setZoom(spec.zoom ?? 1.0)
            web.onOpenFileLink = { [weak self, weak docked] targetPath, anchor, sourceLogicalId in
                guard let self else { return }
                self.linkSeq += 1
                var entry: [String: Any] = [
                    "seq": self.linkSeq,
                    "path": targetPath,
                    "sourceLogicalId": sourceLogicalId,
                ]
                if let epoch = docked?.lastViewerEpoch {
                    entry["viewerEpoch"] = epoch
                }
                if let anchor, !anchor.isEmpty { entry["anchor"] = anchor }
                self.pendingLinks[slotId] = entry
                self.publishState()
            }
            web.setFileRoot(spec.fileRoot)
            web.setForceSource(forceSource)
            web.setRemote(spec.isRemote == true)
            web.setLogicalIdentity(id: spec.logicalId, logicalPath: spec.logicalPath, logicalRoot: spec.logicalRoot, remoteMachine: spec.remoteMachine)
        } else if let pdf = docked.backend as? PdfSlotView {
            pdf.setLogicalId(spec.logicalId)
        }
        docked.backend.load(filePath: path, version: ver, label: spec.label ?? spec.id, access: access)
        (docked.backend as? WebSlotView)?.setGitEpoch(spec.gitEpoch)
    }

    private func captureSnapshot(for docked: DockedSlot) {
        docked.captureSnapshot(to: session, onCaptured: { [weak self] in
            self?.publishState(notifyHost: true)
        }, onNeedsRetry: { [weak self, weak docked] in
            guard let self, let docked else { return }
            self.scheduleSnapshot(for: docked, delay: 0.04)
        })
    }

    private func hideForPopover(_ docked: DockedSlot) {
        if docked.panel.isVisible && docked.snapshotDirty {
            docked.cancelStaleSnapshotWrite()
            captureSnapshot(for: docked)
        }
        docked.hide()
    }

    private func scheduleSnapshot(for docked: DockedSlot, delay: TimeInterval? = nil, replaceExisting: Bool = false) {
        guard docked.panel.isVisible, !docked.snapshotWriting,
              (docked.backend as? WebSlotView)?.snapshotBlocked != true else { return }
        let now = ProcessInfo.processInfo.systemUptime
        guard let targetAt = nextSnapshotDeadline(now: now, delay: delay ?? (docked.snapshot == nil ? 0.08 : 0.28),
                                                  holdUntil: docked.snapshotHoldUntil, pendingAt: docked.snapshotPendingAt,
                                                  replaceExisting: replaceExisting) else { return }
        docked.snapshotPending?.cancel()
        let item = DispatchWorkItem { [weak self, weak docked] in
            guard let self, let docked else { return }
            docked.snapshotPending = nil
            docked.snapshotPendingAt = nil
            guard docked.panel.isVisible else { return }
            self.captureSnapshot(for: docked)
        }
        docked.snapshotPending = item
        docked.snapshotPendingAt = targetAt
        DispatchQueue.main.asyncAfter(deadline: .now() + (targetAt - now), execute: item)
    }

    private func hideAll(restoreHostFocus: Bool = true) {
        cancelOrderRepairBurst()
        for slot in slots.values { slot.hide(restoreHostFocus: restoreHostFocus) }
        tabsOverlayAt = nil
        // An immediate dock refresh after a Space change must not undo the external hide.
        if !restoreHostFocus { hiddenForWorkspaceChange = true }
        publishState(restoreHostFocus: restoreHostFocus)
    }

    private func handleShortcut(_ e: NSEvent) -> Bool {
        let id = (e.window as? PreviewPanel)?.slotId ?? focusedSlotId
        guard let id, let slot = slots[id], slot.panel.isVisible, slot.panel.isKeyWindow else { return false }
        return Self.routeShortcut(e, backend: slot.backend, forward: sendToHost)
    }

    static func routeShortcut(_ e: NSEvent, backend: PreviewBackendView,
                              forward: (String, [String: Any]) -> Bool) -> Bool {
        let inLightbox = (backend as? WebSlotView)?.lightboxOpen == true
        if backend.handleKeyShortcut(e) { return true }
        let mods = e.modifierFlags.intersection([.command, .shift, .control, .option])
        let key = e.charactersIgnoringModifiers?.lowercased()
        if mods == .command {
            if key == "f" {
                return forward("echo-tabs.request-find", [:])
            }
            let editing = ["a": "selectAll:", "c": "copy:", "v": "paste:", "x": "cut:", "z": "undo:"]
            if let action = editing[key ?? ""] {
                return NSApp.sendAction(NSSelectorFromString(action), to: nil, from: nil)
            }
        }
        var command: String?
        var commandArgs: [String: Any] = [:]
        if inLightbox && mods == .command && key == "k" { command = "echo-tabs.open-palette" }
        if (key == "/" || key == "?") && (mods == .command || mods == [.command, .shift]) {
            command = "echo-tabs.open-keybinds"
        }
        if key == "l", mods == [.command, .shift] { command = "echo-tabs.open-layouts" }
        if key == "p", mods == [.command, .shift] { command = "echo-tabs.open-palette" }
        if key == "p", mods == .command { command = "echo-tabs.open-search" }
        if key == "o", mods == [.command, .shift] { command = "echo-tabs.open-mentioned" }
        if key == "w", mods == .command { command = "echo-tabs.request-close" }
        if key == "t", mods == .command { command = "tab.new" }
        if key == "b", mods == .command { command = "echo-chrome.toggle-sidebar" }
        if key == "d", mods == .command { command = "pane.split"; commandArgs = ["direction": "right"] }
        if key == "d", mods == [.command, .shift] { command = "pane.split"; commandArgs = ["direction": "down"] }
        if mods == [.command, .option] {
            command = ["0": "hide-inspector", "1": "show-files", "2": "show-source-control", "3": "show-browser"][key ?? ""]
                .map { "echo-chrome." + $0 }
        }
        if e.keyCode == 48, mods == .control { command = "tab.next" }
        if e.keyCode == 48, mods == [.control, .shift] { command = "tab.prev" }
        if mods == [.command, .shift] {
            if key == "]" || key == "}" { command = "tab.next" }
            if key == "[" || key == "{" { command = "tab.prev" }
        }
        if mods == .command, let index = Int(key ?? ""), (1...9).contains(index) {
            return forward("tab.select", ["index": index])
        }
        return command.map { forward($0, commandArgs) } ?? false
    }

    private func sendToHost(_ command: String, args: [String: Any] = [:]) -> Bool {
        guard let pid = hostPID else { return false }
        forwardedShortcuts.append(command)
        if forwardedShortcuts.count > 24 { forwardedShortcuts.removeFirst(forwardedShortcuts.count - 24) }
        publishState()
        if command != "echo-tabs.request-find" {
            suppression = ShortcutSuppression(start: ProcessInfo.processInfo.systemUptime,
                                               tab: lastActiveTab, batch: readBatchCached().batch)
            hideAll(restoreHostFocus: false) // The shortcut activates Herdr below.
        }
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        hostCommand(command, args: args)
        return true
    }

    func announceKeyboard() {
        keyboardClaimed = true
        _ = hostRequest(home, ["do": PreviewHostApp.keyboardOn, "args": [String: Any]()], timeoutMicros: 50_000)
        guard let pid = hostPID else { return }
        let front = foreground
        if front.authorized, front.pid != pid, front.pid != getpid() {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if let p = notification.object as? PreviewPanel {
            focusedSlotId = p.slotId
            if let probe = (slots[p.slotId]?.backend as? ProbeSlotBackend)?.probe {
                probe.panelKey = true
                probe.needsDisplay = true
            }
            if let pane = slots[p.slotId]?.paneId {
                hostCommand("pane.focus", args: ["pane": pane])
            }
        }
        reannounceKeyboard()
        publishState()
    }

    private func reannounceKeyboard() {
        keyboardClaimed = true
        hostCommand(PreviewHostApp.keyboardOn, args: [:])
    }

    func windowDidResignKey(_ notification: Notification) {
        guard let panel = notification.object as? PreviewTrackingPanel else { return }
        finishKeyHandoff(from: panel, front: foreground)
    }

    func finishKeyHandoff(from panel: PreviewTrackingPanel?, front: (pid: pid_t?, authorized: Bool)) {
        if let p = panel as? PreviewPanel {
            if focusedSlotId == p.slotId { focusedSlotId = nil }
            if let probe = (slots[p.slotId]?.backend as? ProbeSlotBackend)?.probe {
                probe.panelKey = false
                probe.needsDisplay = true
            }
        }
        let anotherKey = NSApp.windows.contains { $0 is PreviewTrackingPanel && $0 !== panel && $0.isKeyWindow }
        if !anotherKey && front.pid != getpid() {
            if front.authorized {
                keyboardClaimed = false
                hostCommand(PreviewHostApp.keyboardToHerdr, args: [:])
            } else {
                keyboardLeftHerdr()
            }
        }
        publishState()
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        if let panel = notification.object as? PreviewPanel,
           panel.isVisible, !panel.occlusionState.contains(.visible) {
            windowStackChanged()
        }
    }

    private func windowStackChanged() {
        guard !applyingDock, hostPID != nil, foreground.authorized else { return }
        updateDock(recheckOrder: true)
    }

    private func cancelOrderRepairBurst() {
        for item in orderRepairItems { item.cancel() }
        orderRepairItems.removeAll()
    }

    private func handleOutsideClick() {
        cancelOrderRepairBurst()
        let mouse = NSEvent.mouseLocation
        let repair = slots.values.contains { slot in
            guard slot.panel.isVisible, let approved = slot.approvedDock else { return false }
            return shouldRepairOrderOnClick(mouseAppKit: mouse, hostFrameCG: approved.hostFrame,
                                            panelFrameAppKit: slot.panel.frame, desktopTop: approved.desktopTop)
        }
        let start = DispatchTime.now()
        for delay in repair ? [0.006, 0.014, 0.024] : [0.015] {
            let item = DispatchWorkItem { [weak self] in
                guard let self, !self.retired else { return }
                guard repair else { self.updateDock(recheckOrder: false); return }
                guard !self.applyingDock, let pid = self.hostPID, self.foreground.authorized,
                      self.lastOverlays.isEmpty, let batch = self.readBatchCached().batch,
                      !batch.slots.isEmpty, !batch.slots.contains(where: { $0.popoverOpen == true }) else { return }
                self.repairOrder(batch, pid: pid, now: ProcessInfo.processInfo.systemUptime)
            }
            orderRepairItems.append(item)
            DispatchQueue.main.asyncAfter(deadline: start + delay, execute: item)
        }
        if repair {
            windowStackChanged()
        } else {
            lastChromeClickAt = ProcessInfo.processInfo.systemUptime
            updateDock(recheckOrder: false)
        }
    }

    private func keyboardLeftHerdr() {
        guard keyboardClaimed else { return }
        keyboardClaimed = false
        hostCommand(PreviewHostApp.keyboardOff, args: [:])
    }

    private func hostCommand(_ command: String, args: [String: Any]) {
        let home = self.home
        hostCommands.async { _ = hostRequest(home, ["do": command, "args": args]) }
    }

    private func diskFingerprint(slotId: String, path: String, now: TimeInterval, access: PreviewFileAccess) -> String {
        guard !path.isEmpty else { return "" }
        if let last = lastDiskStatAt[slotId], now - last < 0.35, let cached = lastDiskFingerprints[slotId] {
            return cached
        }
        lastDiskStatAt[slotId] = now
        let fp = previewDiskFingerprint(path, access: access)
        lastDiskFingerprints[slotId] = fp
        return fp
    }

    func themeFromSpec(_ spec: SlotSpec) -> PreviewTheme {
        let dark = spec.dark ?? true
        let contrast = spec.contrast ?? false
        let solid = spec.solid ?? false
        let reduceMotion = spec.reduceMotion ?? false
        let windowActive = spec.windowActive ?? true
        let surfaceHex = spec.surfaceHex ?? (dark ? "#191a1e" : "#fbfbfd")
        let raisedHex = spec.raisedHex ?? (dark ? "#3a3a40" : "#e7e8ed")
        let popoverHex = spec.popoverHex ?? (dark ? "#23252bf2" : "#fbfbfdf7")
        let chromeHex = spec.chromeHex ?? (dark ? "#25272d6e" : "#ffffff66")
        let borderHex = spec.borderHex ?? (dark ? "#ffffff22" : "#0000001f")
        let accentHex = spec.accentHex ?? (dark ? "#5a93d8" : "#2b6fd6")
        let accentFgHex = spec.accentFgHex ?? (dark ? "#0b1626" : "#ffffff")
        let fgHex = spec.foregroundHex ?? (dark ? "#e9e9ec" : "#222228")
        let mutedHex = spec.mutedHex ?? (dark ? "#c4c4ca" : "#424249")
        return PreviewTheme(
            dark: dark,
            contrast: contrast,
            solid: solid,
            reduceMotion: reduceMotion,
            windowActive: windowActive,
            surface: parseHexColor(surfaceHex) ?? (dark ? NSColor(srgbRed: 0.10, green: 0.10, blue: 0.12, alpha: 1) : .windowBackgroundColor),
            raised: parseHexColor(raisedHex) ?? (dark ? NSColor(srgbRed: 0.23, green: 0.23, blue: 0.25, alpha: 1) : .controlBackgroundColor),
            popover: parseHexColor(popoverHex) ?? (dark ? NSColor(srgbRed: 0.14, green: 0.15, blue: 0.17, alpha: 0.95) : NSColor(srgbRed: 0.98, green: 0.98, blue: 0.99, alpha: 0.97)),
            chrome: parseHexColor(chromeHex) ?? (dark ? NSColor(srgbRed: 0.15, green: 0.16, blue: 0.18, alpha: 0.43) : NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.40)),
            border: parseHexColor(borderHex) ?? (dark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.12)),
            accent: parseHexColor(accentHex) ?? .controlAccentColor,
            foreground: parseHexColor(fgHex) ?? (dark ? NSColor.white.withAlphaComponent(0.92) : NSColor.black.withAlphaComponent(0.88)),
            muted: parseHexColor(mutedHex) ?? (dark ? NSColor.white.withAlphaComponent(0.62) : NSColor.black.withAlphaComponent(0.54)),
            surfaceHex: surfaceHex,
            raisedHex: raisedHex,
            popoverHex: popoverHex,
            chromeHex: chromeHex,
            borderHex: borderHex,
            accentHex: accentHex,
            accentFgHex: accentFgHex,
            foregroundHex: fgHex,
            mutedHex: mutedHex,
            dimHex: spec.dimHex ?? mutedHex,
            hoverHex: spec.hoverHex ?? (dark ? "#ffffff12" : "#0000000b"),
            selectedHex: spec.selectedHex ?? (dark ? "#ffffff1f" : "#00000014"),
            ansi1Hex: spec.ansi1Hex ?? "#ff808b",
            ansi2Hex: spec.ansi2Hex ?? "#8bd5a2",
            ansi3Hex: spec.ansi3Hex ?? "#edcd81",
            ansi4Hex: spec.ansi4Hex ?? "#82b5f5",
            ansi5Hex: spec.ansi5Hex ?? "#c5a5ef",
            ansi6Hex: spec.ansi6Hex ?? "#83d1d5",
            codeFont: spec.codeFont ?? "SF Mono",
            codeSize: spec.codeSize ?? 13
        )
    }

    private var panelIDs: Set<Int> {
        Set(slots.values.map { $0.panel.windowNumber })
    }

    private func repairOrder(_ batch: SlotBatch, pid: pid_t, now: TimeInterval) {
        // An occlusion notification can follow a tab click before its status reply.
        guard (lastStatus ?? 0) >= lastChromeClickAt else { return }
        let tabCapture = batch.tabCapture == true || batch.slots.contains { $0.tabCapture == true }
        guard tabsOverlayAt == nil, classifyOverlays(lastOverlays, tabCapture: tabCapture) == .clear else { return }
        applyingDock = true
        defer {
            applyingDock = false
            publishState(restoreHostFocus: true)
        }
        let ownPanels = panelIDs
        for spec in batch.slots {
            guard spec.popoverOpen != true, let slot = slots[spec.id], slot.panel.isVisible else { continue }
            guard let approved = slot.approvedDock, approved.tab == spec.tab, approved.pane == spec.pane,
                  keepDuringStatusFailure(lastSuccess: approved.approvedAt, now: now),
                  let host = locateHostWindow(pid: pid, host: spec.host, panelIDs: ownPanels),
                  let target = spec.target(in: host.frame, desktopTop: host.desktopTop) else {
                slot.hide()
                continue
            }
            let slotCG = host.slotRect(inCG: target)
            if host.aboveFrames.contains(where: { $0.intersects(slotCG) }) {
                slot.hide()
                continue
            }
            guard host.id == approved.windowId, host.frame == approved.hostFrame,
                  target == approved.target, slot.panel.frame == approved.panelFrame,
                  host.needsOrder(forPanelID: slot.panel.windowNumber, slotCG: slotCG) else { continue }
            slot.panel.order(.above, relativeTo: host.id)
        }
    }

    private func updateDock(recheckOrder: Bool = false) {
        guard !retired else { return }
        // Bounded startup handshake deadline independent of slots.json mtime:
        // a heartbeating slots.json without a live parent handshake cannot keep the helper alive forever.
        if hostPID == nil && Date().timeIntervalSince(startedAt) > 20 {
            NSApp.terminate(nil)
            return
        }
        if access(session.path, F_OK) != 0 {
            NSApp.terminate(nil)
            return
        }
        let (batch, mtime) = readBatchCached()
        lastDockBatchKey = batchCache.key
        guard let mtime else {
            if hostPID != nil {
                retired = true
                NSApp.terminate(nil)
            }
            return
        }
        if Date().timeIntervalSince(mtime) > 120 {
            retired = true
            NSApp.terminate(nil)
            return
        }
        reconcileSlots(batch)
        // Keep polling while hidden so navigation or a menu can end suppression early.
        if let suppression, !suppression.waiting(now: ProcessInfo.processInfo.systemUptime, batch: batch,
                                                 activeTab: nil, overlays: []) {
            self.suppression = nil
        }
        guard let batch, !batch.slots.isEmpty else {
            hideAll()
            if hostPID != nil { setTimerInterval(0.15) }
            return
        }
        setTimerInterval(0.016)
        if hostPID != nil && !foreground.authorized {
            hideAll(restoreHostFocus: false)
            return
        }
        if hostPID != nil {
            let now = ProcessInfo.processInfo.systemUptime
            for spec in batch.slots where spec.popoverOpen != true {
                guard let docked = slots[spec.id] else { continue }
                if spec.documentIdentity != docked.lastDocIdentity || (spec.docVersion ?? "") != docked.lastDocVersion
                    || (spec.filePath ?? "") != docked.lastFilePath || (spec.forceSource == true) != docked.lastForceSource
                    || spec.fileAccess(session: session) != docked.lastAccess
                    || (spec.viewerEpoch ?? docked.lastViewerEpoch) != docked.lastViewerEpoch
                    || spec.backendKind != docked.backend.kind {
                    applySlotDocument(docked, spec: spec, now: now, forceDiskStat: false)
                }
            }
        }
        if recheckOrder, let pid = hostPID {
            repairOrder(batch, pid: pid, now: ProcessInfo.processInfo.systemUptime)
        }
        if polling {
            pendingDockRecheck = true
            return
        }
        polling = true
        let requestedAt = ProcessInfo.processInfo.systemUptime
        let home = self.home
        DispatchQueue.global(qos: .userInitiated).async {
            let reply = hostRequest(home, ["status": true], timeoutMicros: 200_000)
            DispatchQueue.main.async {
                self.polling = false
                defer {
                    if self.pendingDockRecheck {
                        self.pendingDockRecheck = false
                        DispatchQueue.main.async { self.updateDock() }
                    }
                }
                if self.retired || requestedAt < self.lastChromeClickAt { return }
                if let reply {
                    if let prev = self.hostPID, prev != reply.pid {
                        self.retired = true
                        NSApp.terminate(nil)
                        return
                    }
                    self.hostPID = reply.pid
                    self.installParentWatchdog(pid: reply.pid)
                }
                guard let pid = self.hostPID else {
                    self.hideAll()
                    return
                }
                // Revalidate foreground ownership and suppression after async status reply
                if let suppression = self.suppression, requestedAt < suppression.start { return }
                if !self.foreground.authorized {
                    self.hideAll(restoreHostFocus: false)
                    return
                }
                let (freshBatch, _) = self.readBatchCached()
                self.reconcileSlots(freshBatch)
                guard let batch = freshBatch, !batch.slots.isEmpty else {
                    self.hideAll()
                    self.setTimerInterval(0.15)
                    return
                }
                let now = ProcessInfo.processInfo.systemUptime
                guard let reply,
                      let overlays = reply.content["overlays"] as? [String],
                      let layoutName = reply.content["layout"] as? String else {
                    if keepDuringStatusFailure(lastSuccess: self.lastStatus, now: now) {
                        self.repairOrder(batch, pid: pid, now: now)
                    } else {
                        self.hideAll()
                    }
                    return
                }
                let activeTab = reply.content["tab"] as? String
                if let suppression = self.suppression {
                    guard !suppression.waiting(now: now, batch: batch, activeTab: activeTab, overlays: overlays) else { return }
                    self.suppression = nil
                }
                self.lastActiveTab = activeTab
                self.lastStatus = now
                self.lastOverlays = overlays
                if !overlays.isEmpty { self.cancelOrderRepairBurst() }
                guard layoutName == "echo" else { self.hideAll(); return }

                let tabCapture = batch.tabCapture == true || batch.slots.contains { $0.tabCapture == true }
                switch classifyOverlays(overlays, tabCapture: tabCapture) {
                case .clear:
                    self.tabsOverlayAt = nil
                case .unmarkedTabs:
                    if let seen = self.tabsOverlayAt {
                        if now - seen >= 0.08 { self.hideAll() }
                    } else {
                        self.tabsOverlayAt = now
                    }
                    return
                case .blocking:
                    self.hideAll()
                    return
                }

                // Resolve host CGWindow per unique WindowBox (multi-window isolation)
                var hostCache: [String: HostWindowMatch?] = [:]
                var settlingHosts: Set<String> = []
                let ownPanels = self.panelIDs
                for spec in batch.slots {
                    let hk = "\(Int(spec.host.x.rounded())),\(Int(spec.host.y.rounded())),\(Int(spec.host.width.rounded())),\(Int(spec.host.height.rounded()))"
                    if hostCache[hk] == nil {
                        let match = locateHostWindow(pid: pid, host: spec.host, panelIDs: ownPanels)
                        hostCache[hk] = match
                        if let match {
                            if let prevFrame = self.lastHostFrames[hk], prevFrame != match.frame {
                                let originMoved = abs(prevFrame.minX - match.frame.minX) > 0.5 || abs(prevFrame.minY - match.frame.minY) > 0.5
                                let sizeChanged = abs(prevFrame.width - match.frame.width) > 0.5 || abs(prevFrame.height - match.frame.height) > 0.5
                                self.lastHostFrames[hk] = match.frame
                                if originMoved || sizeChanged {
                                    self.settleUntilByHost[hk] = now + 0.12
                                }
                            } else if self.lastHostFrames[hk] == nil {
                                self.lastHostFrames[hk] = match.frame
                            }
                            if let until = self.settleUntilByHost[hk], now < until {
                                settlingHosts.insert(hk)
                            }
                        }
                    }
                }

                self.applyingDock = true
                defer {
                    self.applyingDock = false
                    self.publishState(restoreHostFocus: true)
                }

                for spec in batch.slots {
                    if spec.popoverOpen == true {
                        if let docked = self.slots[spec.id] { self.hideForPopover(docked) }
                        continue
                    }
                    let hk = "\(Int(spec.host.x.rounded())),\(Int(spec.host.y.rounded())),\(Int(spec.host.width.rounded())),\(Int(spec.host.height.rounded()))"
                    guard let hostWin = hostCache[hk] ?? nil, !settlingHosts.contains(hk) else {
                        self.slots[spec.id]?.hide()
                        continue
                    }
                    guard slotMatchesActiveTab(spec.tab, activeTab: activeTab) else {
                        self.slots[spec.id]?.hide()
                        continue
                    }
                    guard let target = spec.target(in: hostWin.frame, desktopTop: hostWin.desktopTop) else {
                        self.slots[spec.id]?.hide()
                        continue
                    }
                    let slotCG = hostWin.slotRect(inCG: target)
                    if hostWin.aboveFrames.contains(where: { $0.intersects(slotCG) }) {
                        self.slots[spec.id]?.hide()
                        continue
                    }

                    let docked = self.ensureSlot(spec)
                    let wasVisible = docked.panel.isVisible
                    docked.setRadius(spec.radius)
                    self.applySlotDocument(docked, spec: spec, now: now, forceDiskStat: !wasVisible)
                    let hostChanged = docked.lastWindow != hostWin.id
                    if panelNeedsFrameReset(current: docked.panel.frame, target: target,
                                            approvedTarget: docked.approvedDock?.target,
                                            approvedFrame: docked.approvedDock?.panelFrame) {
                        docked.panel.setFrame(target, display: true)
                        docked.markSnapshotDirty()
                    }
                    docked.cutHoles(spec.localHoles(windowWidth: hostWin.frame.width, windowHeight: hostWin.frame.height))
                    docked.approvedDock = DockedSlot.ApprovedDock(
                        windowId: hostWin.id, hostFrame: hostWin.frame, target: target, panelFrame: docked.panel.frame,
                        desktopTop: hostWin.desktopTop, tab: spec.tab, pane: spec.pane, approvedAt: now)
                    if hostChanged || !wasVisible || hostWin.needsOrder(forPanelID: docked.panel.windowNumber, slotCG: slotCG) {
                        docked.panel.order(.above, relativeTo: hostWin.id)
                        docked.lastWindow = hostWin.id
                    }
                    if docked.showBackendIfNeeded(wasVisible: wasVisible, hostChanged: hostChanged, now: now) {
                        let pixels = docked.panel.convertToBacking(docked.content.bounds).size
                        let hasSnapshot = docked.snapshot.map { access($0.path, F_OK) == 0 } ?? false
                        if !hasSnapshot || !snapshotMatchesSlot(docked.snapshot, logicalId: docked.lastDocIdentity,
                                                                docVersion: docked.lastDocVersion, fingerprint: docked.lastFingerprint,
                                                                forceSource: docked.lastForceSource, kind: docked.backend.kind,
                                                                expectedPixelWidth: Int(pixels.width.rounded()),
                                                                expectedPixelHeight: Int(pixels.height.rounded())) {
                            docked.markSnapshotDirty()
                        }
                    }
                    // Commands, especially Find, belong to this approved, ordered pane.
                    // No delayed focus callback can survive a hide or a changed epoch.
                    guard docked.panel.isVisible else { continue }
                    let highWater = max(docked.lastCommandSeq, self.ackSeqBySlot[spec.id] ?? 0)
                    let settled = spec.dispatchCommands(after: highWater, docIdentity: docked.lastDocIdentity,
                                                        handle: docked.backend.handleCommand)
                    if settled > highWater {
                        docked.lastCommandSeq = settled
                        self.ackSeqBySlot[spec.id] = settled
                    }

                    if docked.snapshotDirty && docked.snapshotPending == nil {
                        self.scheduleSnapshot(for: docked)
                    }
                }
                self.reconcileSlots(batch)
            }
        }
    }

    private func publishState(notifyHost: Bool = false, restoreHostFocus: Bool = false) {
        guard !applyingDock else { return }
        var visibleSlots: [String] = []
        var frames: [String: [String: Any]] = [:]
        var snapshots: [String: String] = [:]
        var snapshotDocs: [String: [String: Any]] = [:]
        var docs: [String: [String: Any]] = [:]
        var summary: [String: DockStateSummary] = [:]
        var scrollOffsets: [String: Double] = [:]
        var clicks: [String: Int] = [:]
        for (id, slot) in slots {
            let docInfo = slot.backend.docState()
            if slot.panel.isVisible {
                visibleSlots.append(id)
                let f = slot.panel.frame
                frames[id] = [
                    "x": Double(f.origin.x),
                    "y": Double(f.origin.y),
                    "width": Double(f.width),
                    "height": Double(f.height),
                ]
            }
            let docReady = (docInfo["ready"] as? Bool ?? true) && (docInfo["error"] == nil || docInfo["error"] is NSNull)
            if docReady,
               let snapshot = slot.snapshot,
               snapshot.logicalId == slot.lastDocIdentity, snapshot.docVersion == slot.lastDocVersion,
               snapshot.fingerprint == slot.lastFingerprint, snapshot.forceSource == slot.lastForceSource,
               snapshot.kind == slot.backend.kind {
                snapshots[id] = snapshot.path
                snapshotDocs[id] = snapshot.state
            }
            var doc = docInfo
            doc["logicalId"] = slot.lastDocIdentity
            doc["docVersion"] = slot.lastDocVersion
            doc["viewerEpoch"] = slot.lastViewerEpoch
            // A source backend can detect a Databricks notebook after reading it.
            doc["kind"] = docInfo["kind"] ?? slot.backend.kind
            docs[id] = doc
            summary[id] = DockStateSummary(doc: doc, snapshotPath: snapshots[id], ackSeq: ackSeqBySlot[id])
            if let probe = (slot.backend as? ProbeSlotBackend)?.probe {
                scrollOffsets[id] = Double(probe.scrollOffset)
                clicks[id] = probe.clickCount
            }
        }
        if !visibleSlots.isEmpty { hiddenForWorkspaceChange = false }
        if visibleSlots.isEmpty {
            if let outsideClicks { NSEvent.removeMonitor(outsideClicks); self.outsideClicks = nil }
            if let pid = hostPID,
               shouldRestoreHostActivation(frontPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                                           selfPID: getpid(), hostPID: pid, hasVisiblePanel: !visibleSlots.isEmpty,
                                           hidingForForeignApp: hiddenForWorkspaceChange || !restoreHostFocus) {
                NSRunningApplication(processIdentifier: pid)?.activate(options: [])
            }
        } else if outsideClicks == nil {
            outsideClicks = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { [weak self] _ in
                self?.handleOutsideClick()
            }
        }
        visibleSlots.sort()
        let obj: [String: Any] = [
            "pid": Int(getpid()),
            "hostPid": Int(hostPID ?? 0),
            "run": runId,
            "visibleSlots": visibleSlots,
            "frames": frames,
            "snapshots": snapshots,
            "snapshotDocs": snapshotDocs,
            "docs": docs,
            "focusedSlot": focusedSlotId ?? NSNull(),
            "keyboardClaimed": keyboardClaimed,
            "overlays": lastOverlays,
            "scrollOffsets": scrollOffsets,
            "clicks": clicks,
            "forwardedShortcuts": forwardedShortcuts,
            "pendingLinks": pendingLinks,
            "ackSeq": ackSeqBySlot,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
        do {
            try stateWriter.publish(data, to: session.appendingPathComponent("state.json"))
        } catch {
            return
        }
        let published = PublishedSummary(documents: summary, visibleSlots: visibleSlots,
                                         keyboardClaimed: keyboardClaimed, focusedSlot: focusedSlotId,
                                         linkCount: pendingLinks.count,
                                         latestLink: pendingLinks.values.compactMap { $0["seq"] as? Int }.max())
        if hostPID != nil && !retired && (notifyHost || published != lastDockStateSummary) {
            lastDockStateSummary = published
            hostCommand("echo-files.dock-state-sync", args: [:])
        }
    }

    func applicationWillTerminate(_ note: Notification) {
        cancelOrderRepairBurst()
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        if let outsideClicks { NSEvent.removeMonitor(outsideClicks); self.outsideClicks = nil }
        memoryPressure?.cancel()
        sessionWatch?.cancel()
        sessionWatch = nil
        slotsWatch?.cancel()
        slotsWatch = nil
        slotsWatchInode = nil
        if keyboardClaimed {
            _ = hostRequest(home, ["do": PreviewHostApp.keyboardOff, "args": [String: Any]()], timeoutMicros: 100_000)
        }
        workspaceObservers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
        timer?.invalidate()
        parentWatchdog?.cancel()
        applyingDock = true
        for slot in slots.values { slot.close(restoreHostFocus: false) }
        SnapshotWrite.active.wait()
        guard isValidSessionDir(session, home: home) else { return }
        _ = unlinkRegularFile(session.appendingPathComponent("pid").path)
        guard retired else { return }
        if let items = try? FileManager.default.contentsOfDirectory(atPath: session.path) {
            for name in items where isOwnedSessionArtifact(name) {
                let full = session.appendingPathComponent(name).path
                _ = unlinkRegularFile(full)
            }
        }
        _ = rmdir(session.path)
    }
}

guard CommandLine.arguments.count >= 3 else {
    fputs("usage: HerdrPreviewHost <session-dir> <herdr-app-home>\n", stderr)
    exit(2)
}
let sessionArgURL = URL(fileURLWithPath: CommandLine.arguments[1])
let homeArg = CommandLine.arguments[2]
guard isValidSessionDir(sessionArgURL, home: homeArg) else {
    fputs("HerdrPreviewHost: refusing invalid session directory.\n", stderr)
    exit(2)
}
signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = PreviewHostApp(
    session: sessionArgURL,
    home: homeArg
)
app.delegate = delegate
app.run()
