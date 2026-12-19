import AppKit
import AVFoundation
import PDFKit
import CoreGraphics
import Foundation

// Native Swift unit tests for HerdrPreviewHost core docking, coordinate math,
// toast hole masking, overlay classification, hex color parsing, and filename hygiene.

var passed = 0

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    precondition(condition(), "FAIL: \(message)")
    passed += 1
}

#if WEB_SLOT_TESTS
import WebKit

// native-dock.test.mjs links the WebKit sources separately from the Host.swift-only runner.
do {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    // Exercise real click dispatch without ever requesting the desktop keyboard.
    final class TestPanel: PreviewPanel {
        var sequence: [String] = []
        var simulatedKey = false
        var ordered = false
        override var isVisible: Bool { ordered }
        override var isKeyWindow: Bool { simulatedKey }
        override func makeKey() { sequence.append("key"); simulatedKey = true }
    }
    let dock = TestPanel(slotId: "cursor", content: NSView())
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = PreviewWebView(frame: .zero, configuration: config)
    let peer = TestPanel(slotId: "peer", content: web)
    let rect = NSRect(x: -50000, y: -50000, width: 600, height: 400)
    let options: NSTrackingArea.Options = [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect]
    final class MoveReceiver: NSView {
        var moves = 0
        override var acceptsFirstResponder: Bool { true }
        override func mouseMoved(with event: NSEvent) { moves += 1 }
    }
    dock.beforeKey = { [weak dock] in dock?.sequence.append("announce") }
    dock.onReannounceKey = { [weak dock] in dock?.sequence.append("reannounce") }
    expect(dock.level == .normal && !dock.isFloatingPanel, "docked previews stay at normal level")
    expect(dock.styleMask.contains(.nonactivatingPanel) && !dock.becomesKeyOnlyIfNeeded, "nonactivating dock takes key on click")
    dock.keyAuthorized = { true }
    expect(web.acceptsFirstMouse(for: nil) && PreviewPDFView().acceptsFirstMouse(for: nil), "first click reaches content")
    for panel in [dock as NSPanel, peer] {
        panel.setFrame(rect, display: false)
        expect(panel.acceptsMouseMovedEvents, "panel accepts motion")
        let areas = panel.contentView!.trackingAreas.filter { $0.options == options }
        expect(areas.count == 1 && areas.first?.owner != nil, "one live, resize-aware inactive tracker")
        let receiver = MoveReceiver(frame: panel.contentView!.bounds)
        panel.contentView!.addSubview(receiver)
        expect(panel.makeFirstResponder(receiver), "panel accepts a local first responder")
        let move = NSEvent.mouseEvent(with: .mouseMoved, location: NSPoint(x: 10, y: 10), modifierFlags: [],
            timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 0, pressure: 0)!
        panel.sendEvent(move)
        expect(receiver.moves == 1, "panel delivers one move to its first responder")
        receiver.removeFromSuperview()
        expect(dock.sequence.isEmpty && !panel.isKeyWindow && !panel.isVisible && !app.isActive, "motion keeps focus outside")
    }
    for type in [NSEvent.EventType.leftMouseDown, .rightMouseDown] {
        dock.sequence = []
        let click = NSEvent.mouseEvent(with: type, location: NSPoint(x: 10, y: 10), modifierFlags: [],
            timestamp: 0, windowNumber: dock.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 1)!
        dock.ordered = false
        dock.simulatedKey = false
        dock.sendEvent(click)
        expect(dock.sequence.isEmpty, "hidden panels cannot take key")
        dock.ordered = true
        dock.sendEvent(click)
        expect(dock.sequence == ["announce", "key"], "announce keyboard synchronously before requesting key")
        dock.sendEvent(click)
        expect(dock.sequence == ["announce", "key", "reannounce"], "already-key click only reannounces")
        dock.keyAuthorized = { false }
        dock.sendEvent(click)
        expect(dock.sequence.count == 3, "unauthorized clicks cannot renew the claim")
        dock.keyAuthorized = { true }
        expect(!app.isActive, "docked click keeps helper inactive")
    }
    let bar = GlassFindBar(placeholder: "Find", showToggles: false)
    dock.contentView!.addSubview(bar)
    dock.simulatedKey = false
    dock.sequence = []
    dock.ordered = false
    bar.presentAnimated(focusField: true)
    expect(dock.sequence.isEmpty, "hidden Find does not claim keyboard")
    dock.ordered = true
    dock.keyAuthorized = { false }
    bar.presentAnimated(focusField: true)
    expect(dock.sequence.isEmpty, "unauthorized Find does not claim keyboard")
    dock.keyAuthorized = { true }
    bar.presentAnimated(focusField: true)
    expect(dock.sequence == ["announce", "key"], "Find announces before making the ordered pane key")
    bar.dismiss()
    dock.ordered = false
    dock.simulatedKey = false

    let session = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: session, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: session) }
    let host = PreviewHostApp(session: session, home: session.path)
    func state() throws -> [String: Any] {
        let data = try Data(contentsOf: session.appendingPathComponent("state.json"))
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    let hostPID = getpid() + 1
    for (pid, sibling) in [(hostPID, false), (hostPID + 1, true), (hostPID + 2, false), (getpid(), false)] {
        host.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: dock))
        let claimed = try state()
        expect(claimed["keyboardClaimed"] as? Bool == true && claimed["focusedSlot"] as? String == dock.slotId,
               "key panel claims keyboard")
        let allowed = isAuthorizedForeground(frontPID: pid, hostPID: hostPID, selfPID: getpid(), isSibling: sibling)
        host.finishKeyHandoff(from: dock, front: (pid, allowed))
        let resigned = try state()
        expect(resigned["focusedSlot"] is NSNull && resigned["keyboardClaimed"] as? Bool == (pid == getpid()),
               "resignation publishes keyboard release to host, sibling or foreign app")
    }
    dock.simulatedKey = true
    host.finishKeyHandoff(from: peer, front: (hostPID, true))
    let transferred = try state()
    expect(transferred["keyboardClaimed"] as? Bool == true, "another key preview keeps the keyboard")
    dock.simulatedKey = false
    host.finishKeyHandoff(from: peer, front: (hostPID, true))
    let released = try state()
    expect(released["keyboardClaimed"] as? Bool == false, "last pane resignation clears the claim")
    host.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: peer))
    host.finishKeyHandoff(from: peer, front: (getpid(), true))
    host.finishKeyHandoff(from: nil, front: (hostPID, true))
    let delayed = try state()
    expect(delayed["keyboardClaimed"] as? Bool == false, "delayed host activation clears the previous claim")

    let field = NSTextField(frame: NSRect(x: 12, y: 12, width: 120, height: 24))
    peer.contentView!.addSubview(field)
    expect(peer.previewHit(at: field.convert(NSPoint(x: 6, y: 6), to: nil)) === field, "find field wins over underlying page")
    field.removeFromSuperview()
    expect(peer.previewHit(at: NSPoint(x: 25, y: 25))?.isDescendant(of: web) == true, "content receives re-entry")
    for (css, cursor) in [("default", NSCursor.arrow), ("text", .iBeam), ("pointer", .pointingHand),
                          ("grab", .openHand), ("grabbing", .closedHand), ("unknown", .arrow)] {
        expect(PreviewWebView.cursor(for: css) == cursor, "inactive cursor for \(css)")
    }
    if #available(macOS 15, *) {
        expect(PreviewWebView.cursor(for: "zoom-in") == .zoomIn, "image zoom cursor")
        expect(PreviewWebView.cursor(for: "col-resize") == .columnResize, "table divider cursor")
    }

    // Run the actual hit test in a hidden, local page without setting the desktop cursor.
    web.loadHTMLString("""
        <style>body{margin:0;font:20px/40px monospace} header{cursor:default;user-select:none}</style>
        <div>text</div><header>header</header><a href="#link">link</a>
        """, baseURL: nil)
    let deadline = Date().addingTimeInterval(10)
    while web.isLoading && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    var results: [String]?
    web.callAsyncJavaScript("""
        let moves = 0;
        window.addEventListener("pointermove", () => moves++);
        function hit(x,y) { \(PreviewWebView.inactiveHoverScript) }
        return [hit(6,20), hit(300,20), hit(6,60), hit(6,100), String(moves)];
        """, arguments: [:], in: nil, in: .page) { result in
        results = (try? result.get() as? [String]) ?? []
    }
    while results == nil && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    expect(results == ["text", "default", "default", "pointer", "4"], "text, margin, header, link and pointer moves")

    // Use the production nonpersistent scheme, page, delegate and script bridge.
    let handler = PreviewSchemeHandler()
    let slot = WebSlotView(kind: "markdown", schemeHandler: handler)
    let page = slot.view.subviews.compactMap { $0 as? PreviewWebView }.first!
    let doc = session.appendingPathComponent("reading.md")
    try Data("# Reading\n\n[Next](reading.md)".utf8).write(to: doc)
    let root = posixRealPath(session.path)!
    let access = PreviewFileAccess.confined(root: root, session: session)
    dock.contentView!.addSubview(slot.view)
    slot.view.frame = dock.contentView!.bounds
    dock.ordered = true
    slot.onShow()
    defer { slot.onClose() }
    func waitUntil(_ ready: () -> Bool) -> Bool {
        let limit = Date().addingTimeInterval(6)
        while !ready() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        return ready()
    }
    @discardableResult
    func js(_ script: String, in target: PreviewWebView = page) -> Any? {
        var value: Any?
        var done = false
        target.evaluateJavaScript(script) { result, error in
            precondition(error == nil, "script failed \(script.prefix(120)) \(String(describing: error))")
            value = result
            done = true
        }
        precondition(waitUntil { done }, "page failed to answer")
        return value
    }
    func reload(_ version: String) {
        slot.load(filePath: doc.path, version: version, label: "Reading", access: access)
    }
    reload("1")
    expect(waitUntil { slot.docState()["ready"] as? Bool == true }, "trusted shell loads a real confined document")
    expect(handler.allowedFilePath.isEmpty && handler.allowedDirs == [root], "production scheme has no exact linked path")
    expect(!page.configuration.websiteDataStore.isPersistent, "preview data store stays ephemeral")
    page.updateInactiveHover(at: NSPoint(x: 12, y: 12))
    let firstHit = page.hoverSequence
    page.updateInactiveHover(at: NSPoint(x: 44, y: 16))
    expect(!page.acceptsHover(firstHit) && page.acceptsHover(page.hoverSequence), "old hover result discarded before applying cursor")
    dock.simulatedKey = true
    expect(!page.acceptsHover(page.hoverSequence), "key window cancels inactive hover")
    dock.simulatedKey = false
    page.endInactiveHover()
    expect(!page.acceptsHover(page.hoverSequence), "hover exit invalidates pending point")
    var links: [String] = []
    slot.onOpenFileLink = { path, _, _ in links.append(path) }
    js("""
        window.postTest = msg => window.webkit.messageHandlers.herdr.postMessage(msg);
        window.mediaTest = { type: 'openMediaWindow', mediaKind: 'svg', title: 'Diagram',
            svg: '<svg width="80" height="40"><path id="node" d="M0 0"/></svg>' };
        postTest(mediaTest);
        postTest({ type: 'openFile', path: 'reading.md' });
        for (const docGen of [0, 2, true, '1']) {
            postTest({ ...mediaTest, docGen });
            postTest({ type: 'openFile', docGen, path: 'reading.md' });
        }
        postTest({type: 'openFile', path: 'reading.md', docGen: 1}); true
        """)
    expect(waitUntil { !links.isEmpty } && links == [root + "/reading.md"], "only a matching typed link generation is delivered")
    expect(!slot.lightboxOpen, "missing, stale and nonnumeric generations cannot zoom")
    let panelCount = NSApp.windows.count
    func open() {
        js("postTest({ ...mediaTest, docGen: 1 }); true")
        expect(waitUntil { slot.lightboxOpen }, "native bridge opened in the originating pane")
        expect(js("document.querySelector('#lightbox-stage svg')?.id.startsWith('mmd-svg-zoom-') === true") as? Bool == true,
               "validated vector arrived in the same trusted WebView")
    }
    func event(_ text: String, _ flags: NSEvent.ModifierFlags = .command, _ code: UInt16 = 24) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
                         windowNumber: dock.windowNumber, context: nil, characters: text,
                         charactersIgnoringModifiers: text, isARepeat: false, keyCode: code)!
    }
    var forwards: [String] = []
    func route(_ key: NSEvent) -> Bool {
        PreviewHostApp.routeShortcut(key, backend: slot) { name, _ in forwards.append(name); return true }
    }
    final class Pinch: NSEvent {
        var delta: CGFloat = 0
        var point = NSPoint.zero
        var gestureType: NSEvent.EventType = .magnify
        var gesturePhase: NSEvent.Phase = .changed
        override var type: NSEvent.EventType { gestureType }
        override var phase: NSEvent.Phase { gesturePhase }
        override var locationInWindow: NSPoint { point }
        override var magnification: CGFloat { delta }
    }
    let pinch = Pinch()
    var pinchResults: [Bool] = []
    dock.onMagnify = { event in
        let handled = slot.handleMagnify(event)
        pinchResults.append(handled)
        return handled
    }
    dock.onSmartMagnify = slot.handleSmartMagnify
    let smart = Pinch()
    smart.gestureType = .smartMagnify
    func checkPinch(lightbox: Bool) {
        dock.contentView!.layoutSubtreeIfNeeded()
        js("""
            window.imageTransform = () => {
                const layer = document.querySelector('.img-canvas-layer');
                const rect = layer.parentElement.getBoundingClientRect();
                const m = new DOMMatrix(layer.style.transform);
                return [rect.left + m.e, rect.top + m.f, parseFloat(layer.firstChild.style.width) / \(lightbox ? 80 : 800)];
            }; true
            """)
        func transform() -> [Double] { js("imageTransform()") as! [Double] }
        func magnify(_ delta: CGFloat, count: Int = 1) {
            pinch.delta = delta
            pinchResults.removeAll()
            for _ in 0..<count { dock.sendEvent(pinch) }
            expect(pinchResults == Array(repeating: true, count: count), "panel consumes each pinch exactly once")
        }
        let fit = transform()
        for phase: NSEvent.Phase in [.began, .ended] {
            pinch.gesturePhase = phase
            magnify(0)
        }
        pinch.gesturePhase = .changed
        js("window.__herdrPinchZoom(1, 90, 110); true")
        smart.point = NSPoint(x: 90, y: dock.contentView!.bounds.height - 110)
        dock.sendEvent(smart)
        expect(transform()[2] == (lightbox ? 2 : 1), "zero deltas preserve Fit for smart magnify to 2× or actual size")
        dock.sendEvent(smart)
        expect(transform() == fit, "second smart magnify restores Fit")
        for zoom: CGFloat in [1, 1.25, 1.5] {
            slot.setZoom(zoom)
            js("window.__herdrCommand('\(lightbox ? "zoom" : "image").actual'); true")
            let before = transform()
            pinch.point = NSPoint(x: 90 * zoom, y: dock.contentView!.bounds.height - 110 * zoom)
            magnify(log(1.25))
            let after = transform()
            expect(abs(after[2] - 1.25) < 0.001, "inactive panel delivers pinch in at \(zoom): \(before) -> \(after)")
            expect(abs(after[0] - (90 + (before[0] - 90) * 1.25)) < 0.01 &&
                   abs(after[1] - (110 + (before[1] - 110) * 1.25)) < 0.01, "pinch preserves cursor at \(zoom): \(before) -> \(after)")
            magnify(-log(1.25))
            expect(abs(transform()[2] - 1) < 0.001, "pinch out undoes pinch in")
        }
        magnify(2, count: 6)
        expect(transform()[2] == (lightbox ? 8 : 16), "pinch clamps to maximum")
        magnify(-2, count: 12)
        expect(transform()[2] == (lightbox ? 0.2 : 0.05), "pinch clamps to minimum")
        expect(!dock.isKeyWindow && !app.isActive, "hover pinch leaves keyboard alone")
        slot.setZoom(1)
    }
    open()
    checkPinch(lightbox: true)
    expect(slot.snapshotBlocked && NSApp.windows.count == panelCount && !app.isActive,
           "lightbox blocks transient captures without creating windows or activating")
    js("""
        window.steps = [];
        const dispatchZoom = window.__herdrCommand;
        window.__herdrCommand = cmd => { steps.push(cmd); dispatchZoom(cmd); };
        true
        """)
    for (key, action) in [(event("="), "in"), (event("+"), "in"), (event("+", [.command, .shift]), "in"),
                          (event("-", .command, 27), "out"), (event("0", .command, 29), "fit"),
                          (event("1", .command, 18), "actual")] {
        expect(route(key) && slot.lightboxOpen && forwards.isEmpty, "per-slot zoom consumes \(action)")
        expect(js("steps.splice(0).join(',')") as? String == "zoom." + action, "one JS zoom step for \(action)")
    }
    let other = DockedSlot.makeBackend(kind: "markdown", slotId: "other") as! WebSlotView
    expect(!other.lightboxOpen && !other.handleKeyShortcut(event("1")), "other slot has no modal tab shortcut")
    other.onClose()
    expect(route(event("\u{1b}", [], 53)) && !slot.lightboxOpen && forwards.isEmpty, "Escape closes modal before Find or host")
    expect(slot.snapshotBlocked, "the last composited modal frame cannot be captured synchronously")
    expect(page.onMagnify?(0.25, .zero) == false, "plain Markdown leaves magnification to WebKit")
    js("window.savedPinch = window.__herdrPinchZoom; window.__herdrPinchZoom = () => window.unexpectedPinch = true; true")
    pinch.delta = 0.25
    pinchResults.removeAll()
    dock.sendEvent(pinch)
    expect(pinchResults == [false] && !slot.handleSmartMagnify(smart), "plain Markdown passes gestures through")
    expect(js("window.__herdrPinchZoom = window.savedPinch; !window.unexpectedPinch") as? Bool == true,
           "pinch after closing the lightbox skips the image bridge")
    open()
    let closeKey = event("w", .command, 13)
    expect(route(closeKey) && !slot.lightboxOpen && forwards.isEmpty, "Command-W closes only the open lightbox")
    expect(route(closeKey) && forwards == ["echo-tabs.request-close"], "next Command-W closes the tab")
    for (key, command) in [(event("2", .command, 19), "tab.select"), (event("t"), "tab.new"), (event("\t", .control, 48), "tab.next")] {
        open()
        forwards = []
        expect(route(key) && !slot.lightboxOpen && forwards == [command], "lightbox releases \(command) to the host")
    }
    open()
    expect(!slot.handleKeyShortcut(event("w", [.command, .shift], 13)) && !slot.lightboxOpen,
           "Shift-Command-W dismisses and falls through to the host")
    for (key, command) in [("p", "open-search"), ("f", "request-find"), ("k", "open-palette")] {
        open()
        forwards = []
        expect(route(event(key)) && !slot.lightboxOpen && forwards == ["echo-tabs." + command],
               "unhandled \(key) dismisses then forwards exactly once")
    }
    open()
    js("document.getElementById('lightbox-close').click(); true")
    expect(waitUntil { !slot.lightboxOpen }, "the header close synchronizes native state independently of media decode")
    open()
    slot.onHide()
    expect(!slot.lightboxOpen && !app.isActive, "hide clears per-slot state")
    js("postTest({ ...mediaTest, docGen: 1 }); true")
    expect(!slot.lightboxOpen, "late open after hide is ignored")
    slot.onShow()
    open()
    reload("2")
    expect(!slot.lightboxOpen && waitUntil { slot.docState()["ready"] as? Bool == true }, "same-file reload closes the lightbox")
    for _ in 0..<4 { slot.webViewWebContentProcessDidTerminate(page) }
    expect(slot.webCrashRetries == 3 && slot.docState()["error"] is String, "termination retry budget exhausted")
    reload("2")
    expect(slot.webCrashRetries == 3, "identical dock heartbeat does not start another crash loop")
    reload("3")
    expect(slot.webCrashRetries == 0 && waitUntil { slot.docState()["ready"] as? Bool == true },
           "new epoch/version recovers the trusted shell and resets retries")
    let outside = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data("OUTSIDE".utf8).write(to: outside)
    defer { try? FileManager.default.removeItem(at: outside) }
    try FileManager.default.removeItem(at: doc)
    try FileManager.default.createSymbolicLink(at: doc, withDestinationURL: outside)
    reload("4")
    expect(waitUntil { slot.docState()["error"] is String }, "same-path WebKit reload refuses an escaped symlink")
    expect(handler.allowedFilePath.isEmpty && handler.allowedDirs == [root], "escaped reload never grants the new parent")

    let imageURL = session.appendingPathComponent("pinch.svg")
    try Data(#"<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"></svg>"#.utf8).write(to: imageURL)
    slot.setKind("image")
    slot.load(filePath: imageURL.path, version: "1", label: "Image", access: access)
    expect(waitUntil { slot.docState()["ready"] as? Bool == true }, "standalone image loads")
    checkPinch(lightbox: false)

    let pdf = PdfSlotView()
    defer { pdf.onClose() }
    let pdfURL = session.appendingPathComponent("one.pdf")
    var box = CGRect(x: 0, y: 0, width: 100, height: 100)
    let ctx = CGContext(pdfURL as CFURL, mediaBox: &box, nil)!
    ctx.beginPDFPage(nil)
    ctx.endPDFPage()
    ctx.closePDF()
    pdf.setLogicalId("a")
    pdf.load(filePath: pdfURL.path, version: "1", label: "a", access: access)
    expect(pdf.docState()["ready"] as? Bool == true, "PDFKit reads the verified private copy")
    let query = try JSONDecoder().decode(SlotCommand.self, from: Data(#"{"seq":1,"name":"pdf.findOpen","str":"needle"}"#.utf8))
    _ = pdf.handleCommand(query)
    let pdfField = pdf.view.subviews.compactMap { $0 as? GlassFindBar }.first!.textField
    pdf.load(filePath: pdfURL.path, version: "2", label: "a", access: access)
    expect(pdf.docState()["findQuery"] as? String == "needle" && pdfField.stringValue == "needle", "same PDF retains query")
    pdf.setLogicalId("b")
    pdf.load(filePath: pdfURL.path, version: "2", label: "b", access: access)
    let pdfView = pdf.view.subviews.compactMap { $0 as? PreviewPDFView }.first!
    expect(pdf.docState()["findQuery"] as? String == "" && pdfField.stringValue.isEmpty &&
           pdf.docState()["findTotal"] as? Int == 0 && pdfView.highlightedSelections?.isEmpty != false,
           "new PDF clears field, model, highlights and selection")
    let rail = pdf.view.subviews.compactMap { $0 as? NSVisualEffectView }.first!
    for active in [false, true] {
        let spec = try JSONDecoder().decode(SlotSpec.self, from: Data("""
        {"id":"pane","host":{"x":0,"y":0,"width":800,"height":600},"width":500,"height":400,
         "right":0,"bottom":0,"radius":10,"windowActive":\(active)}
        """.utf8))
        pdf.applyTheme(host.themeFromSpec(spec))
        expect(rail.state == (active ? .active : .inactive), "PDF thumbnail material follows active state")
    }
    let plus = event("+", [.command, .shift])
    let image = WebSlotView(kind: "image")
    expect(image.handleKeyShortcut(plus) && pdf.handleKeyShortcut(plus), "standalone image and PDF both consume shifted plus")
    image.onClose()

    final class WaitingPlayer: AVPlayer {
        var pauses = 0
        override var timeControlStatus: AVPlayer.TimeControlStatus { .waitingToPlayAtSpecifiedRate }
        override func pause() { pauses += 1 }
    }
    let player = WaitingPlayer()
    let media = MediaSlotView(makePlayer: { _ in player })
    var changes = 0
    media.onStateChanged = { changes += 1 }
    let audio = session.appendingPathComponent("example.wav")
    media.load(filePath: audio.path, version: "1", label: "", access: access)
    media.load(filePath: audio.path, version: "1", label: "", access: access)
    expect(waitUntil { changes == 1 } && media.docState()["error"] as? String == "Unable to read a non-empty regular media file.",
           "unreadable confined media keeps the generic error")
    media.load(filePath: audio.path, version: "1", label: "", access: access)
    expect(changes == 1 && media.docState()["error"] is String, "early media failure cached by path and version")
    try Data("RIFF".utf8).write(to: audio)
    media.load(filePath: audio.path, version: "2", label: "", access: access)
    expect(waitUntil { changes > 1 }, "new media version retries staging")
    let pauses = player.pauses
    media.onHide()
    expect(player.pauses == pauses + 1, "hide cancels waiting playback intent after retry")
    media.onClose()

    // Pad a real H.264 movie with a sparse MP4 free box without changing its duration.
    let movie = session.appendingPathComponent("movie.mp4")
    let writer = try AVAssetWriter(outputURL: movie, fileType: .mp4)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64
    ])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
    ])
    writer.add(input)
    precondition(writer.startWriting())
    writer.startSession(atSourceTime: .zero)
    var frame: CVPixelBuffer?
    precondition(CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &frame) == kCVReturnSuccess)
    for i in 0..<2 {
        precondition(waitUntil { input.isReadyForMoreMediaData })
        precondition(adaptor.append(frame!, withPresentationTime: CMTime(value: Int64(i), timescale: 1)))
    }
    input.markAsFinished()
    writer.endSession(atSourceTime: CMTime(value: 2, timescale: 1))
    writer.finishWriting {}
    precondition(waitUntil { writer.status == .completed })
    let file = try FileHandle(forWritingTo: movie)
    let original = try file.seekToEnd()
    func padMovie(_ mib: UInt64) throws {
        let length = mib * 1024 * 1024
        try file.seek(toOffset: original)
        try file.write(contentsOf: withUnsafeBytes(of: UInt32(length - original).bigEndian) { Data($0) })
        try file.write(contentsOf: Data("free".utf8))
        try file.truncate(atOffset: length)
    }
    try padMovie(260)
    if case .failure(.tooLarge(let limit)) = PreviewReaderFile.open(movie.path, access: access) {
        expect(limit == 256 * 1024 * 1024, "reader reports the confined byte limit")
    } else { preconditionFailure("oversized linked movie was not rejected by size") }
    var attachments = 0
    let video = MediaSlotView(makePlayer: { item in
        attachments += 1
        return AVPlayer(playerItem: item)
    })
    func ready() -> Bool { video.docState()["ready"] as? Bool == true }
    video.load(filePath: movie.path, version: "1", label: "", access: .direct)
    expect(attachments == 1 && waitUntil(ready), "direct large movie attaches synchronously and plays")
    var invalidations = 0, stateChanges = 0
    video.onSnapshotDirty = { invalidations += 1 }
    video.onStateChanged = { stateChanges += 1 }
    video.load(filePath: movie.path, version: "1", label: "", access: access)
    expect(waitUntil { video.docState()["error"] is String } && invalidations == 1 && stateChanges == 1 &&
           (video.docState()["error"] as? String)?.contains("256 MB confined preview limit") == true,
           "same linked movie reports the specific size limit and invalidates its snapshot")
    try padMovie(64)
    try file.close()
    func readers() -> [String] {
        try! FileManager.default.contentsOfDirectory(atPath: session.path).filter { $0.hasPrefix("reader-") }
    }
    let started = ProcessInfo.processInfo.systemUptime
    video.load(filePath: movie.path, version: "2", label: "", access: access)
    let elapsed = (ProcessInfo.processInfo.systemUptime - started) * 1000
    print("Confined 64 MiB load returned in \(elapsed) ms")
    expect(attachments == 1 && !ready() && readers().isEmpty, "load returns before staging 64 MiB and attaching a player")
    video.load(filePath: movie.path, version: "2", label: "", access: access)
    let pause = try JSONDecoder().decode(SlotCommand.self, from: Data(#"{"seq":1,"name":"media.pause"}"#.utf8))
    expect(!video.handleCommand(pause), "commands wait for in-flight staging")
    expect(waitUntil(ready) && attachments == 2 && readers().count == 1 && video.handleCommand(pause),
           "identical heartbeat keeps one staged reader and reaches playback")
    video.load(filePath: movie.path, version: "3", label: "", access: access)
    video.onClose()
    // Hold main-queue delivery until the worker has created its private directory.
    let deadlineForCopy = Date().addingTimeInterval(6)
    while readers().isEmpty && Date() < deadlineForCopy { Thread.sleep(forTimeInterval: 0.005) }
    expect(readers().count == 1 && waitUntil { readers().isEmpty } && attachments == 2 && !ready(),
           "close discards the late staged file without attaching another player")

    let reused = DockedSlot(id: "reuse", initialKind: "pdf")
    reused.panel.alphaValue = 0
    reused.panel.setFrame(rect, display: false)
    let alias = session.appendingPathComponent("alias-ws")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: session)
    var dirty = 0
    func display(_ kind: String, _ file: URL) {
        let wasVisible = reused.panel.isVisible
        let hostChanged = reused.lastWindow != 42
        expect(kind == "pdf" || (wasVisible && !hostChanged), "replacement keeps the visible panel and host")
        reused.ensureBackend(kind: kind, onState: {}, onDirty: { dirty += 1 })
        (reused.backend as? WebSlotView)?.setLogicalIdentity(id: nil, logicalPath: file.path, logicalRoot: alias.path, remoteMachine: nil)
        reused.backend.load(filePath: file.path, version: "1", label: "", access: access)
        if !wasVisible {
            reused.panel.orderFront(nil)
            reused.lastWindow = 42
        }
        expect(reused.showBackendIfNeeded(wasVisible: wasVisible, hostChanged: hostChanged, now: 1),
               "\(kind) receives onShow on its first approved frame")
        expect(!reused.showBackendIfNeeded(wasVisible: true, hostChanged: false, now: 2),
               "\(kind) receives no duplicate show on the next tick")
        expect(waitUntil { reused.backend.docState()["ready"] as? Bool == true }, "\(kind) ready on reused panel")
    }
    display("pdf", pdfURL)
    let linkedDoc = alias.appendingPathComponent("b.md")
    try Data("[Next](c.md)".utf8).write(to: linkedDoc)
    try Data("# Next".utf8).write(to: alias.appendingPathComponent("c.md"))
    display("markdown", linkedDoc)
    let markdown = reused.backend as! WebSlotView
    let replacementPage = markdown.view.subviews.compactMap { $0 as? PreviewWebView }.first!
    var opened: String?
    markdown.onOpenFileLink = { path, _, _ in opened = path }
    js("""
        window.webkit.messageHandlers.herdr.postMessage({type: 'openFile', docGen: 1, path: 'c.md'});
        window.webkit.messageHandlers.herdr.postMessage({type: 'openMediaWindow', docGen: 1,
            mediaKind: 'svg', svg: '<svg width="80" height="40"><path d="M0 0"/></svg>'}); true
        """, in: replacementPage)
    expect(waitUntil { opened != nil && markdown.lightboxOpen },
           "visible PDF to Markdown replacement accepts both bridge actions without re-show")
    expect(opened == alias.path + "/c.md", "WebKit returns a confined Markdown link under the logical alias")

    let rtf = session.appendingPathComponent("example.rtf")
    try Data(#"{\rtf1 example}"#.utf8).write(to: rtf)
    display("quicklook", rtf)
    let quick = reused.backend as! QuickLookSlotView
    dirty = 0
    expect(waitUntil { dirty == 1 }, "visible Markdown to Quick Look replacement fires the settled snapshot")
    quick.load(filePath: rtf.path, version: "2", label: "", access: access)
    quick.load(filePath: rtf.path, version: "3", label: "", access: access)
    dirty = 0
    RunLoop.main.run(until: Date().addingTimeInterval(0.55))
    expect(dirty == 1, "only current visible Quick Look generation publishes delayed capture")
    quick.load(filePath: rtf.path, version: "4", label: "", access: access)
    reused.hide()
    dirty = 0
    RunLoop.main.run(until: Date().addingTimeInterval(0.55))
    expect(dirty == 0, "hidden Quick Look generation cannot publish delayed capture")
    reused.close()
    expect(readers().isEmpty, "all path-backed private copies retired")

}

do {
    func accepts(_ src: String) -> Bool {
        WebSlotView.validatedPayload(["mediaKind": "image", "src": src]) != nil
    }
    expect(accepts("herdr-preview://file/repo/a%20plot.gif?v=2"), "confined file image")
    for mime in ["png", "jpeg", "gif", "webp"] {
        expect(accepts("data:image/\(mime);base64,R0lGODlh"), "inline \(mime) image")
    }
    for src in ["http://example.com/x", "https://example.com/x", "file:///tmp/a", "javascript:alert(1)",
                "herdr-preview://file@evil/plot", "herdr-preview://shell/index.html",
                "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,invalid!"] {
        expect(!accepts(src), "rejects \(src)")
    }
    let prefix = "data:image/webp;base64,"
    let maxBody = (16 * 1024 * 1024 - prefix.utf8.count) / 4 * 4
    expect(accepts(prefix + String(repeating: "A", count: maxBody)), "largest aligned WebP under the source limit")
    expect(!accepts(prefix + String(repeating: "A", count: maxBody + 4)), "source limit includes the data URL prefix")
    let svg = #"<svg viewBox="0 0 80 40"><rect width="80" height="40"/></svg>"#
    let payload = WebSlotView.validatedPayload(["mediaKind": "svg", "svg": svg, "src": "file:///tmp/a"])
    expect(payload?["svg"] == svg && payload?["src"] == nil, "vector retains dimensions and drops extraneous keys")
    expect(WebSlotView.validatedPayload(["mediaKind": "html", "svg": svg]) == nil, "invalid media kind")
    let title = String(repeating: "é", count: 513)
    expect(WebSlotView.validatedPayload(["mediaKind": "svg", "svg": svg, "title": title])?["title"]?.count == 512,
           "validated title is limited to 512 characters")
    let atLimit = "<svg>" + String(repeating: " ", count: 2 * 1024 * 1024 - 11) + "</svg>"
    expect(WebSlotView.validatedPayload(["mediaKind": "svg", "svg": atLimit]) != nil, "2 MiB SVG accepted at limit")
    let large = "<svg>" + String(repeating: "é", count: 1024 * 1024) + "</svg>"
    expect(WebSlotView.validatedPayload(["mediaKind": "svg", "svg": large]) == nil, "SVG limit counts bytes")
}

do {
    let doc: [String: Any] = ["ready": true, "kind": "notebook", "isDatabricks": true,
                              "cellCount": 3, "tocOpen": false, "wrap": false]
    func summary(_ fields: [String: Any], ack: Int = 1) -> PreviewHostApp.DockStateSummary {
        PreviewHostApp.DockStateSummary(doc: fields, snapshotPath: nil, ackSeq: ack)
    }
    let baseline = summary(doc)
    expect(baseline == summary(doc), "stable state needs no sync")
    let changes: [String: Any] = ["viewerEpoch": 1, "logicalId": "b", "error": "failed", "kind": "code", "isDatabricks": false, "cellCount": 4, "tocOpen": true, "wrap": true]
    for (key, value) in changes {
        var changed = doc
        changed[key] = value
        expect(baseline != summary(changed), "sync when \(key) changes")
    }
    expect(baseline != summary(doc, ack: 2), "sync on command acknowledgement")
    func published(visible: [String] = [], claimed: Bool = false, count: Int = 1, seq: Int = 1) -> PreviewHostApp.PublishedSummary {
        PreviewHostApp.PublishedSummary(documents: ["v": baseline], visibleSlots: visible, keyboardClaimed: claimed,
                                        focusedSlot: nil, linkCount: count, latestLink: seq)
    }
    expect(published() != published(visible: ["v"]), "sync visibility immediately")
    expect(published() != published(claimed: true), "sync keyboard claim immediately")
    expect(published() != published(count: 2) && published() != published(seq: 2), "sync new or replaced pending link")
    func batch(_ epoch: Int) throws -> SlotBatch {
        try JSONDecoder().decode(SlotBatch.self, from: Data("""
        {"slots":[{"id":"pane","host":{"x":0,"y":0,"width":800,"height":600},"width":500,"height":400,
                   "right":0,"bottom":0,"radius":10,"viewerEpoch":\(epoch)}]}
        """.utf8))
    }
    let initial = try batch(1), updated = try batch(2)
    let suppression = PreviewHostApp.ShortcutSuppression(start: 10, tab: "a", batch: initial)
    expect(suppression.waiting(now: 10.1, batch: initial, activeTab: "a", overlays: ["echo-toast"]),
           "unchanged host and toasts keep shortcut suppression")
    expect(!suppression.waiting(now: 10.1, batch: initial, activeTab: "b", overlays: []), "confirmed tab ends suppression")
    expect(!suppression.waiting(now: 10.1, batch: updated, activeTab: "a", overlays: []), "new document epoch ends suppression")
    expect(!suppression.waiting(now: 10.1, batch: initial, activeTab: "a", overlays: ["echo-tabs"]),
           "host menu ends shortcut delay")
    expect(!suppression.waiting(now: 10.351, batch: initial, activeTab: "a", overlays: []), "350 ms fallback remains bounded")
}

do {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? fm.removeItem(at: root) }
    let web = root.appendingPathComponent("web")
    try fm.createDirectory(at: web, withIntermediateDirectories: true)
    expect(WebSlotView.mermaidConfigPath(dark: true, resourceURL: nil) == nil, "missing resource directory")
    for (dark, theme, file) in [(true, "dark", "mermaid-dark.json"), (false, "modern", "mermaid-light.json")] {
        let config = web.appendingPathComponent(file)
        let args = ["-i", "-", "-e", "svg", "-t", theme]
        expect(WebSlotView.mermaidArguments(dark: dark, configPath: nil) == args, "\(theme) without config")
        expect(WebSlotView.mermaidArguments(dark: dark, configPath: "") == args, "\(theme) ignores empty path")
        expect(WebSlotView.mermaidArguments(dark: dark, configPath: config.path) == args + ["-c", config.path],
               "\(theme) passes config to mmdr")
        expect(WebSlotView.mermaidConfigPath(dark: dark, resourceURL: root) == nil, "missing \(file)")
        try Data("{}".utf8).write(to: config)
        expect(WebSlotView.mermaidConfigPath(dark: dark, resourceURL: root) == config.path, "finds \(file)")
    }
    let dark = web.appendingPathComponent("mermaid-dark.json")
    let outside = root.appendingPathComponent("outside")
    try fm.moveItem(at: dark, to: outside)
    try fm.createSymbolicLink(at: dark, withDestinationURL: outside)
    expect(WebSlotView.mermaidConfigPath(dark: true, resourceURL: root) == nil, "rejects symlinked config")
    try fm.removeItem(at: dark)
    try fm.createDirectory(at: dark, withIntermediateDirectories: false)
    expect(WebSlotView.mermaidConfigPath(dark: true, resourceURL: root) == nil, "rejects directory as config")
    let resources = root.appendingPathComponent("Resources")
    try fm.createDirectory(at: resources, withIntermediateDirectories: false)
    try fm.createSymbolicLink(at: resources.appendingPathComponent("web"), withDestinationURL: web)
    expect(WebSlotView.mermaidConfigPath(dark: false, resourceURL: resources) == nil, "rejects symlinked web directory")
    if geteuid() != 0 {
        try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: web.appendingPathComponent("mermaid-light.json").path)
        expect(WebSlotView.mermaidConfigPath(dark: false, resourceURL: root) == nil, "rejects unreadable config")
    }
}
#else
expect(consumesLightboxClose(keyCode: 13, key: "w", mods: .command), "plain Command-W is a lightbox close")
expect(consumesLightboxClose(keyCode: 53, key: "", mods: []), "Escape is a lightbox close")
expect(!consumesLightboxClose(keyCode: 13, key: "w", mods: [.command, .shift]), "Shift-Command-W belongs to the host")
expect(!consumesLightboxClose(keyCode: 40, key: "k", mods: .command), "Command-K belongs to the host")

do {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? fm.removeItem(at: root) }
    let home = root.appendingPathComponent("home")
    let mod = home.appendingPathComponent("mods/echo-browser")
    let source = root.appendingPathComponent("development")
    let browser = source.appendingPathComponent("Browser.app")
    try fm.createDirectory(at: browser, withIntermediateDirectories: true)
    try fm.createDirectory(at: mod.deletingLastPathComponent(), withIntermediateDirectories: true)
    try fm.createSymbolicLink(at: mod, withDestinationURL: source)
    let linked = mod.appendingPathComponent("Browser.app")
    func verified(_ url: URL?, id: String? = "com.github.cdownsimon.echo.browser", uid: uid_t? = getuid()) -> Bool {
        isVerifiedSiblingBrowser(bundleIdentifier: id, bundleURL: url, uid: uid, currentUID: getuid(), home: home.path)
    }
    expect(processUID(getpid()) == getuid(), "read current process UID")
    expect(processUID(-1) == nil, "unknown process has no UID")
    expect(verified(browser) && verified(linked), "canonicalize the complete path through a linked browser mod")
    expect(!verified(browser, id: "dev.herdr.app") && !verified(browser, id: nil), "reject wrong or missing bundle ID")
    expect(!verified(browser, uid: getuid() + 1) && !verified(browser, uid: nil), "reject wrong or unavailable UID")
    expect(!verified(nil), "reject missing bundle URL")
    let other = root.appendingPathComponent("other/mods/echo-browser/Browser.app")
    try fm.createDirectory(at: other, withIntermediateDirectories: true)
    expect(!verified(other), "same identifier in another app home is foreign")
    let escape = home.appendingPathComponent("Browser.app")
    try fm.createSymbolicLink(at: escape, withDestinationURL: other)
    expect(!verified(escape), "an alias escaping to another home is foreign")
    let local = home.appendingPathComponent("LocalBrowser.app")
    try fm.moveItem(at: browser, to: local)
    try fm.createSymbolicLink(at: browser, withDestinationURL: local)
    expect(verified(linked) && verified(local), "allow the configured bundle link within the same home")
    try fm.removeItem(at: browser)
    try fm.createSymbolicLink(at: browser, withDestinationURL: other)
    expect(!verified(linked) && !verified(other), "reject a configured bundle link escaping to another home")
}

do {
    func allowed(_ front: pid_t?, sibling: Bool = false) -> Bool {
        isAuthorizedForeground(frontPID: front, hostPID: 41, selfPID: 42, isSibling: sibling)
    }
    expect(allowed(41) && allowed(42) && allowed(43, sibling: true), "host, helper and verified browser are authorized")
    expect(!allowed(43) && !allowed(nil), "reject foreign or missing foreground")
    func restore(front: pid_t? = 42, host: pid_t? = 41, panel: Bool = false, foreign: Bool = false) -> Bool {
        shouldRestoreHostActivation(frontPID: front, selfPID: 42, hostPID: host, hasVisiblePanel: panel,
                                    hidingForForeignApp: foreign)
    }
    expect(restore(), "return activation after empty slots or a blocking overlay")
    expect(!restore(foreign: true), "never restore during an external hide or space switch")
    expect(!restore(panel: true), "visible panels retain activation")
    expect(!restore(front: 41) && !restore(front: 43) && !restore(front: nil), "restore only while the helper is frontmost")
    expect(!restore(host: nil), "never restore before handshake")
    func restoreKey(_ front: pid_t?, key: Bool = true, hidden: Bool = false) -> Bool {
        shouldRestoreHostFocus(wasKey: key, frontPID: front, hostPID: 41, hiddenForWorkspaceChange: hidden)
    }
    expect(restoreKey(41), "hiding a key panel restores the foreground host window")
    expect(!restoreKey(41, key: false) && !restoreKey(41, hidden: true), "non-key and workspace hides skip activation")
    expect(!restoreKey(43) && !restoreKey(nil), "never activate over a foreign or unknown app")
}

// 1. matchesWindowBox: primary + secondary displays, ±3 px tolerance
do {
    let primary = CGRect(x: 0, y: 0, width: 1728, height: 1117)
    let secondary = CGRect(x: 1728, y: 117, width: 2560, height: 1440)
    let desktopTop = primary.maxY

    // Primary display match (exact and within ±3 px)
    let host1 = WindowBox(x: 100, y: 80, width: 1200, height: 800)
    let frame1 = CGRect(x: 101, y: 81, width: 1200, height: 799)
    expect(matchesWindowBox(host1, frame: frame1, display: primary, desktopTop: desktopTop), "primary display window match within tolerance")

    // Out of tolerance (> 3 px)
    let farFrame = CGRect(x: 110, y: 80, width: 1200, height: 800)
    expect(!matchesWindowBox(host1, frame: farFrame, display: primary, desktopTop: desktopTop), "rejects window offset > 3 px")

    // Secondary display coordinate translation
    let host2 = WindowBox(x: 50, y: 60, width: 1400, height: 900)
    let expectedMinX = secondary.minX + 50
    let expectedMinY = (desktopTop - secondary.maxY) + 60
    let frame2 = CGRect(x: expectedMinX, y: expectedMinY, width: 1400, height: 900)
    expect(matchesWindowBox(host2, frame: frame2, display: secondary, desktopTop: desktopTop), "secondary display window match")
}

do {
    let hostFrame = CGRect(x: 40, y: 50, width: 1200, height: 800)
    let host = WindowBox(x: 40, y: 50, width: 1200, height: 800)
    let screens = [CGRect(x: 0, y: 0, width: 1600, height: 1000)]
    let slot = CGRect(x: 400, y: 300, width: 600, height: 400)
    let dialog = CGRect(x: 500, y: 350, width: 100, height: 100)
    let away = CGRect(x: 0, y: 0, width: 70, height: 70)
    func window(_ id: Int, _ owner: pid_t, _ frame: CGRect, layer: Int = 0,
                onscreen: Bool = true, alpha: Double = 1) -> [String: Any] {
        [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: owner,
         kCGWindowLayer as String: layer, kCGWindowIsOnscreen as String: onscreen,
         kCGWindowAlpha as String: alpha, kCGWindowBounds as String: frame.dictionaryRepresentation]
    }
    let windows = [
        window(90, 99, slot),
        window(11, 22, slot), window(91, 99, slot, layer: 1), window(92, 99, slot, onscreen: false),
        window(93, 99, slot, alpha: 0), window(94, 99, dialog),
        window(12, 22, slot), window(95, 99, away), window(15, 22, slot),
        window(20, 10, dialog), window(21, 10, hostFrame),
        window(13, 22, slot), window(96, 99, slot), window(23, 10, away),
    ]
    func match(_ windows: [[String: Any]]) -> HostWindowMatch? {
        locateHostWindow(host: host, windows: windows, screens: screens, pid: 10, panelPID: 22, panelIDs: [11, 12, 13])
    }
    let found = match(windows)!
    expect(found.id == 21 && found.abovePanelIDs == [11, 12], "records tracked panels above the host")
    expect(found.aboveFrames == [dialog], "records only host-owned dialogs ahead of the match")
    expect(found.betweenFramesByPanel[11] == [dialog, away], "tracks only normal onscreen foreign frames between panel and host")
    expect(found.betweenFramesByPanel[12] == [away], "tracks intervening frames per panel")
    expect(found.needsOrder(forPanelID: 11, slotCG: slot), "repair when a foreign window intersects between panel and host")
    expect(!found.needsOrder(forPanelID: 12, slotCG: slot), "no repair for a non-intersecting foreign window")
    expect(found.needsOrder(forPanelID: 13, slotCG: slot), "repair when panel is below the host")
    expect(match(windows + [window(24, 10, hostFrame)]) == nil, "ambiguous host window match fails closed")
}

do {
    let invalid: [CGFloat?] = [nil, .nan, .infinity, -.infinity, 0, -1]
    for raw in invalid {
        expect(clampedPreviewZoom(raw) == 1, "invalid page zoom falls back to 100%")
    }
    expect(clampedPreviewZoom(0.1) == 0.5, "page zoom has a 50% minimum")
    expect(clampedPreviewZoom(1.25) == 1.25, "fractional page zoom is preserved")
    expect(clampedPreviewZoom(3) == 2.5, "page zoom has a 250% maximum")

}

// 2. SlotSpec decoding & target(in:desktopTop:) coordinate math + bounds guards
do {
    let json = """
    {
      "id": "v-pdf",
      "pane": "p1",
      "tab": "t1",
      "host": {"x": 40, "y": 50, "width": 1200, "height": 800},
      "width": 860,
      "height": 680,
      "right": 12,
      "bottom": 10,
      "radius": 16,
      "kind": "pdf",
      "filePath": "/tmp/a.pdf",
      "isRemote": true,
      "holes": [
        {"x": 850, "y": 710, "width": 340, "height": 64, "radius": 32},
        {"x": 10, "y": 10, "width": 80, "height": 30, "radius": 8}
      ]
    }
    """
    let spec = try JSONDecoder().decode(SlotSpec.self, from: Data(json.utf8))
    expect(spec.id == "v-pdf" && spec.kind == "pdf" && spec.isRemote == true, "SlotSpec decodes all M5 fields cleanly")

    let hostFrame = CGRect(x: 40, y: 50, width: 1200, height: 800)
    let desktopTop: CGFloat = 1117
    let target = spec.target(in: hostFrame, desktopTop: desktopTop)
    expect(target != nil, "valid slot resolves AppKit target rect")
    expect(target!.origin.x == (hostFrame.maxX - 12 - 860).rounded(), "target.minX aligns right edge cleanly")
    expect(target!.origin.y == (desktopTop - hostFrame.maxY + 10).rounded(), "target.minY converts to AppKit bottom-left origin")
    expect(target!.width == 860 && target!.height == 680, "target dimensions preserved")

    let fractionalJSON = json.replacingOccurrences(of: "\"width\": 860", with: "\"width\": 860.4")
                             .replacingOccurrences(of: "\"height\": 680", with: "\"height\": 680.4")
    let fractional = try JSONDecoder().decode(SlotSpec.self, from: Data(fractionalJSON.utf8))
    let fractionalHost = hostFrame.offsetBy(dx: -0.2, dy: 0.6)
    let snapped = fractional.target(in: fractionalHost, desktopTop: desktopTop)!
    expect(snapped == CGRect(x: 367, y: 276, width: 861, height: 681), "rounds both dock edges onto whole backing pixels")

    let batch = try JSONDecoder().decode(SlotBatch.self, from: Data("""
    {"slots":[\(json)],"liveSlotIds":["v-pdf","warm","older","oldest"]}
    """.utf8))
    let empty = try JSONDecoder().decode(SlotBatch.self, from: Data("""
    {"slots":[],"liveSlotIds":["v-pdf","warm"]}
    """.utf8))
    let legacy = try JSONDecoder().decode(SlotBatch.self, from: Data("{\"slots\":[\(json)]}".utf8))
    expect(batch.activeIds == ["v-pdf"] && batch.keepIds == ["v-pdf", "warm", "older", "oldest"], "keeps inactive live viewers")
    expect(empty.activeIds.isEmpty && empty.keepIds == ["v-pdf", "warm"], "keeps pooled viewers when no Files tab is active")
    expect(legacy.keepIds == legacy.activeIds, "old slot batches keep only active viewers")
    let lastShown: [String: TimeInterval] = ["v-pdf": 0, "warm": 4, "older": 2, "oldest": 1, "v2": 5, "v3": 6, "v4": 7]
    expect(pooledSlotEvictions(lastShown: lastShown, activeIds: batch.activeIds, cap: 6) == ["oldest"], "six-slot cap evicts the least recent hidden slot")
    expect(pooledSlotEvictions(lastShown: lastShown, activeIds: batch.activeIds, cap: 0) == ["oldest", "older", "warm", "v2", "v3", "v4"], "memory pressure clears the hidden pool and keeps active slots")

    // Toast holes: only intersecting hole is returned in panel-local bottom-left coordinates
    let localHoles = spec.localHoles(windowWidth: 1200, windowHeight: 800)
    expect(localHoles.count == 1, "only toast hole intersecting the slot is kept")
    let (hRect, hRad) = localHoles[0]
    let panelMinX: CGFloat = 1200 - 12 - 860 // 328
    let panelMaxY: CGFloat = 800 - 10        // 790
    expect(abs(hRect.minX - (850 - panelMinX)) < 0.01, "hole local minX matches panel offset")
    expect(abs(hRect.minY - (panelMaxY - (710 + 64))) < 0.01, "hole local minY flips cleanly to bottom-left coords")
    expect(hRad == 32, "hole radius preserved within capsule limit")

    // Reject undersized slots (< 100 x 72)
    let tinyJson = """
    {"id":"tiny","host":{"x":0,"y":0,"width":800,"height":600},"width":60,"height":40,"right":8,"bottom":8,"radius":12}
    """
    let tiny = try JSONDecoder().decode(SlotSpec.self, from: Data(tinyJson.utf8))
    expect(tiny.target(in: CGRect(x: 0, y: 0, width: 800, height: 600), desktopTop: 900) == nil, "undersized slot rejected")
}

do {
    let target = CGRect(x: 280, y: 160, width: 665, height: 638)
    func needsReset(_ current: CGRect) -> Bool {
        panelNeedsFrameReset(current: current, target: target, approvedTarget: target, approvedFrame: current)
    }
    expect(!needsReset(target), "an aligned approved panel stays put")
    expect(!needsReset(CGRect(x: 281, y: 159, width: 664, height: 639)), "allow approved rounding within one point")
    expect(needsReset(CGRect(x: 280, y: 160, width: 696, height: 638)), "repair an approved media panel overhanging by 31 points")
    expect(needsReset(CGRect(x: 280, y: 160, width: 665, height: 636)), "repair height drift")
    expect(needsReset(target.offsetBy(dx: -1.5, dy: 0)), "repair horizontal drift")
    expect(needsReset(target.offsetBy(dx: 0, dy: 1.5)), "repair vertical drift")
    expect(panelNeedsFrameReset(current: target, target: target, approvedTarget: nil, approvedFrame: nil),
           "apply the target after replacing a backend")
    expect(panelNeedsFrameReset(current: target.offsetBy(dx: 1, dy: 0), target: target, approvedTarget: target, approvedFrame: target),
           "only tolerate rounding for the approved frame")
}

do {
    let host = CGRect(x: 40, y: 50, width: 1200, height: 800)
    let panel = CGRect(x: 280, y: 160, width: 700, height: 638)
    func repair(_ x: CGFloat, _ y: CGFloat) -> Bool {
        shouldRepairOrderOnClick(mouseAppKit: CGPoint(x: x, y: y), hostFrameCG: host,
                                 panelFrameAppKit: panel, desktopTop: 1000)
    }
    expect(repair(1100, 700), "right Files inspector click repairs the panel")
    expect(repair(100, 700), "left sidebar click repairs the panel")
    expect(!repair(400, 920), "top tab bar defers to live status")
    expect(!repair(950, 819), "Open In strip defers to live status")
    expect(!repair(400, 700), "a click in the panel needs no repair")
    expect(!repair(1300, 700), "a click outside the host never repairs the panel")
    expect(!repair(100, 149), "AppKit host bottom excludes clicks below the window")
}

do {
    expect(shouldReplacePendingSnapshot(existingDeadline: nil, candidateDeadline: 1.025), "schedule the first capture")
    expect(!shouldReplacePendingSnapshot(existingDeadline: 1.025, candidateDeadline: 1.065), "trailing scroll keeps the earlier capture")
    expect(!shouldReplacePendingSnapshot(existingDeadline: 1.025, candidateDeadline: 1.025), "equal deadlines keep the timer")
    expect(!shouldReplacePendingSnapshot(existingDeadline: 1.026, candidateDeadline: 1.025), "ignore sub-2 ms timer jitter")
    expect(!shouldReplacePendingSnapshot(existingDeadline: 1.002, candidateDeadline: 1), "keep the timer at exactly 2 ms")
    expect(shouldReplacePendingSnapshot(existingDeadline: 1.280, candidateDeadline: 1.025), "dirty scroll advances a pending background capture")

    let toggle = nextSnapshotDeadline(now: 0, delay: 0.18, holdUntil: 0.18, pendingAt: 0.025, replaceExisting: true)
    expect(toggle == 0.18, "TOC command replaces even an earlier pending capture")
    let safety = nextSnapshotDeadline(now: 0.005, delay: 0.18, holdUntil: 0.185, pendingAt: toggle, replaceExisting: true)
    expect(safety == 0.185, "WebKit animation start extends the safety deadline")
    expect(nextSnapshotDeadline(now: 0.08, delay: 0.04, holdUntil: safety, pendingAt: safety) == nil,
           "a stale write retry cannot advance the safety timer")
    expect(nextSnapshotDeadline(now: 0.08, delay: 0.04, holdUntil: safety, pendingAt: nil) == safety,
           "a retry after a popover cancelled the timer still observes the hold")
    expect(nextSnapshotDeadline(now: 0.15, delay: 0.025, holdUntil: nil, pendingAt: safety) == 0.175,
           "settled paint advances the safety capture")

    expect(shouldHideForApplication(hostPID: 41, hiddenPID: 41), "hide when Herdr hides")
    expect(!shouldHideForApplication(hostPID: 41, hiddenPID: 42), "ignore a background application hide")
    expect(!shouldHideForApplication(hostPID: 41, hiddenPID: nil), "ignore missing application info for a known host")
    expect(shouldHideForApplication(hostPID: nil, hiddenPID: 42), "allow hide during initial handshake")
    let snapshot = PreviewSnapshot(path: "/tmp/snap-p1.png", logicalId: "local:code.html", docVersion: "3",
                                   kind: "code", fingerprint: "3|disk", forceSource: true, width: 1600, height: 1200, scale: 2)
    let state = snapshot.state
    expect(state["relX"] == nil && state["relY"] == nil, "a snapshot without an approved dock omits its origin")
    let origin = snapshotOrigin(panelFrame: CGRect(x: 46, y: 315, width: 800, height: 600),
                                hostFrame: CGRect(x: 40, y: 50, width: 1200, height: 800), desktopTop: 1117)
    expect(origin == CGPoint(x: 6, y: 152), "panel origin uses the snapped AppKit frame relative to the CG host")
    let fractionalOrigin = snapshotOrigin(panelFrame: CGRect(x: -114, y: 315, width: 800, height: 600),
                                          hostFrame: CGRect(x: -120.5, y: 49.5, width: 1200, height: 800), desktopTop: 1117)
    expect(fractionalOrigin == CGPoint(x: 6.5, y: 152.5), "preserve fractional offsets on a secondary display")
    let aligned = PreviewSnapshot(path: snapshot.path, logicalId: snapshot.logicalId, docVersion: snapshot.docVersion,
                                  kind: snapshot.kind, fingerprint: snapshot.fingerprint, forceSource: true,
                                  width: 1600, height: 1200, scale: 2, relX: origin.x, relY: origin.y)
    expect(aligned.state["relX"] as? Double == 6 && aligned.state["relY"] as? Double == 152,
           "snapshot state includes both window-relative coordinates")
    expect(state["width"] as? Int == 1600 && state["height"] as? Int == 1200 && state["scale"] as? Double == 2,
           "snapshot state records actual pixel dimensions and backing scale")
    expect(state["kind"] as? String == "code" && state["forceSource"] as? Bool == true, "snapshot state describes rendering mode")
    expect(state["path"] as? String == snapshot.path && state["logicalId"] as? String == snapshot.logicalId
           && state["docVersion"] as? String == snapshot.docVersion, "snapshot remains tagged with its captured revision")
    func matches(_ candidate: PreviewSnapshot? = snapshot, id: String = "local:code.html", version: String = "3",
                 fingerprint: String = "3|disk", forceSource: Bool = true, kind: String = "code",
                 width: Int = 1600, height: Int = 1200) -> Bool {
        snapshotMatchesSlot(candidate, logicalId: id, docVersion: version, fingerprint: fingerprint, forceSource: forceSource,
                            kind: kind, expectedPixelWidth: width, expectedPixelHeight: height)
    }
    expect(matches(), "an unchanged warm slot keeps its snapshot")
    expect(matches(width: 1602, height: 1198), "snapshot dimensions allow two pixels of backing rounding")
    expect(!matches(width: 1603) && !matches(height: 1197), "snapshot dimensions reject actual size drift")
    expect(!matches(nil), "a cold slot needs a snapshot")
    expect(!matches(id: "local:other.html"), "snapshot cannot transfer to another document")
    expect(!matches(version: "4"), "snapshot cannot transfer to another version")
    expect(!matches(fingerprint: "3|edited"), "a disk edit invalidates the snapshot even at the same document version")
    expect(!matches(forceSource: false), "snapshot cannot transfer across source mode changes")
    expect(!matches(kind: "markdown"), "snapshot cannot transfer across WebView kind changes")
    expect(["markdown", "image", "notebook", "code", "table", "tree", "archive"].allSatisfy(isWebPreviewKind),
           "all seven renderer kinds share the warm web backend")
    expect(!["pdf", "media", "quicklook", "m0-probe", ""].contains(where: isWebPreviewKind),
           "native backends cannot reuse the web slot")
    expect(initialCodeLanguage(fileExtension: "htm") == "html" && initialCodeLanguage(fileExtension: "mjs") == "js"
           && initialCodeLanguage(fileExtension: "py") == "python" && initialCodeLanguage(fileExtension: "") == "text",
           "pending code metadata derives language from the file extension")
    expect(initialCodeLanguage(fileExtension: "scss") == "scss", "SCSS is reported while the web document loads")
}

do {
    let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("preview-snapshots-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: scratch) }
    let retired = RetiredSnapshots()
    let previous = scratch.appendingPathComponent("snap-previous.png")
    let newer = scratch.appendingPathComponent("snap-newer.png")
    let png = Data([1])
    try png.write(to: previous)
    retired.keepBriefly(previous.path)
    expect(access(previous.path, F_OK) == 0, "a replaced snapshot remains available to GPUI during its grace window")
    let deadline = Date().addingTimeInterval(4)
    while access(previous.path, F_OK) == 0 && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    expect(access(previous.path, F_OK) != 0, "the grace timer removes replaced snapshots")
    try png.write(to: previous)
    try png.write(to: newer)
    retired.keepBriefly(previous.path)
    retired.keepBriefly(newer.path)
    retired.removeAll()
    expect(access(previous.path, F_OK) != 0 && access(newer.path, F_OK) != 0,
           "invalidation removes every retired snapshot immediately")
}

// 3. classifyOverlays: toast stays clear, tabCapture stays clear, picker/menu/peek block
do {
    expect(classifyOverlays([], tabCapture: false) == .clear, "no overlays -> clear")
    expect(classifyOverlays(["echo-toast"], tabCapture: false) == .clear, "toast-only -> clear (masked via holes)")
    expect(classifyOverlays(["echo-tabs"], tabCapture: true) == .clear, "tabs drag with tabCapture -> clear")
    expect(classifyOverlays(["echo-tabs"], tabCapture: false) == .unmarkedTabs, "unmarked tabs overlay -> debounce")
    expect(classifyOverlays(["echo-picker"], tabCapture: false) == .blocking, "Cmd+P picker -> blocking")
    expect(classifyOverlays(["echo-toast", "echo-menu"], tabCapture: true) == .blocking, "toast + context menu -> blocking")
}

do {
    expect(slotMatchesActiveTab("files", activeTab: "files"), "bound slot accepts matching active tab")
    expect(!slotMatchesActiveTab("files", activeTab: "terminal"), "bound slot rejects another tab")
    expect(!slotMatchesActiveTab("files", activeTab: nil), "bound slot requires an active tab")
    expect(slotMatchesActiveTab(nil, activeTab: "terminal"), "unbound slot accepts any active tab")
    expect(slotMatchesActiveTab(nil, activeTab: nil), "unbound slot accepts missing active tab")
}

// 4. keepDuringStatusFailure: transient socket hiccup tolerance (< 1.5 s)
do {
    expect(!keepDuringStatusFailure(lastSuccess: nil, now: 100), "never keeps without prior status")
    expect(keepDuringStatusFailure(lastSuccess: 100.0, now: 101.2), "keeps during brief < 1.5s hiccup")
    expect(!keepDuringStatusFailure(lastSuccess: 100.0, now: 101.6), "hides after >= 1.5s status outage")
}

// 5. parseHexColor: 6-digit RGB, 8-digit RGBA, invalid strings
do {
    let c6 = parseHexColor("#4c8dff")
    expect(c6 != nil && abs(c6!.alphaComponent - 1.0) < 0.01, "parses 6-digit hex color")
    let c8 = parseHexColor("#0a84ff80")
    expect(c8 != nil && abs(c8!.alphaComponent - (128.0 / 255.0)) < 0.01, "parses 8-digit hex color with alpha")
    expect(parseHexColor("not-a-color") == nil, "rejects invalid hex color")
    expect(parseHexColor(nil) == nil, "handles nil hex color")
}

// 6. safeSlotFilename: sanitizes arbitrary IDs cleanly
do {
    expect(safeSlotFilename("v-pdf_1") == "v-pdf_1", "preserves safe identifier")
    expect(safeSlotFilename("../evil/slot?id=1") == "___evil_slot_id_1", "strips path traversal & unsafe chars")
    expect(safeSlotFilename("") == "slot", "empty id falls back to 'slot'")
    expect(safeSlotFilename(String(repeating: "a", count: 80)).count == 48, "caps filename length at 48 chars")
}

// 7. SlotSpec Liquid Glass accessibility & material token decoding
do {
    let json = """
    {
      "id": "v-lg",
      "host": {"x": 0, "y": 0, "width": 1200, "height": 800},
      "width": 900, "height": 700, "right": 10, "bottom": 10, "radius": 16,
      "surfaceHex": "#191a1e", "popoverHex": "#23252bf2", "chromeHex": "#25272d6e",
      "accentFgHex": "#0b1626", "dark": true, "contrast": true, "solid": true,
      "reduceMotion": true, "windowActive": false
    }
    """
    let spec = try? JSONDecoder().decode(SlotSpec.self, from: Data(json.utf8))
    expect(spec != nil, "decodes SlotSpec with Liquid Glass accessibility fields")
    expect(spec?.popoverHex == "#23252bf2", "decodes popoverHex")
    expect(spec?.chromeHex == "#25272d6e", "decodes chromeHex")
    expect(spec?.accentFgHex == "#0b1626", "decodes accentFgHex")
    expect(spec?.contrast == true && spec?.solid == true && spec?.reduceMotion == true && spec?.windowActive == false,
           "decodes contrast/solid/reduceMotion/windowActive flags")
}

// 8. Codex review 1.3: session directory & owned artifact guards
do {
    let fm = FileManager.default
    let home = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
    defer { try? fm.removeItem(atPath: home) }
    let validDir = URL(fileURLWithPath: "\(home)/cache/echo-files/native-session-abc123")
    try fm.createDirectory(at: validDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let parent = validDir.deletingLastPathComponent()
    let link = parent.appendingPathComponent("native-session-link")
    try fm.createSymbolicLink(at: link, withDestinationURL: validDir)
    expect(!isValidSessionDir(link, home: home), "rejects session symlink even to an approved directory")
    let dots = parent.appendingPathComponent("native-session-a..b")
    try fm.createDirectory(at: dots, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    expect(!isValidSessionDir(dots, home: home), "rejects double dots in session name")
    let fake = parent.appendingPathComponent("native-session-file")
    try Data().write(to: fake)
    expect(!isValidSessionDir(fake, home: home), "rejects file as session")
    try fm.setAttributes([.posixPermissions: 0o710], ofItemAtPath: validDir.path)
    expect(!isValidSessionDir(validDir, home: home), "rejects group access")
    try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: validDir.path)
    expect(isValidSessionDir(validDir, home: home), "accepts owned native-session-* dir under cache")
    expect(!isValidSessionDir(URL(fileURLWithPath: "/tmp/unrelated"), home: home), "rejects unrelated directory")
    expect(!isValidSessionDir(URL(fileURLWithPath: "\(home)/cache/echo-files/other-dir"), home: home), "rejects non-native-session basename")
    expect(!isValidSessionDir(URL(fileURLWithPath: "\(home)/cache/echo-files/native-session-"), home: home), "rejects empty session suffix")
    expect(!isValidSessionDir(URL(fileURLWithPath: "\(home)/cache/echo-files/native-session-abc/sub"), home: home), "rejects nested subdirectory")

    expect(isOwnedSessionArtifact("slots.json"), "allows slots.json")
    expect(isOwnedSessionArtifact("state.json"), "allows state.json")
    expect(isOwnedSessionArtifact("pid"), "allows pid")
    expect(isOwnedSessionArtifact("snap-v1-3.png"), "allows snap-*.png")
    expect(!isOwnedSessionArtifact("important-user-file.txt"), "refuses arbitrary user file")
    expect(!isOwnedSessionArtifact("subdir"), "refuses subdirectory name")
}

// 9. Codex review 3.4: unified diff parser preserves deleted lines starting with '--' ('---')
do {
    let diff = """
    diff --git a/query.sql b/query.sql
    --- a/query.sql
    +++ b/query.sql
    @@ -1,3 +1,2 @@
    --- keep SQL comment that was deleted
    -SELECT 1;
    +SELECT 2;
    """
    let hunks = parseUnifiedDiffHunks(diff)
    let crlf = parseUnifiedDiffHunks(diff.replacingOccurrences(of: "\n", with: "\r\n"))
    expect(NSArray(array: hunks).isEqual(to: crlf), "CRLF and LF diffs parse identically")
    let mixed = parseUnifiedDiffHunks("@@ -1 +1 @@\n-OLD\r\n+NEW\r\n@@ -3 +3 @@\n-前\r\n+後\r\n")
    expect(mixed.count == 2 && (mixed[0]["old"] as? [String]) == ["OLD"] &&
           (mixed[1]["old"] as? [String]) == ["前"], "Git LF headers with CRLF data preserve individual lines")
    expect(hunks.count == 1, "parses one hunk")
    let oldLines = hunks[0]["old"] as? [String] ?? []
    expect(oldLines.count == 2, "preserves deleted line beginning with two hyphens")
    expect(oldLines.first == "-- keep SQL comment that was deleted", "keeps exact '-- ...' payload")
}

// 10. Codex review 2.3 & 2.7/2.8/2.27: SlotSpec new metadata fields + PreviewTheme Equatable
do {
    let json = """
    {
      "id": "v-code",
      "host": {"x": 0, "y": 0, "width": 1200, "height": 800},
      "width": 800, "height": 600, "right": 10, "bottom": 10, "radius": 16,
      "logicalId": "devbox:/srv/app.py",
      "logicalPath": "/srv/app.py",
      "remoteMachine": "devbox",
      "gitEpoch": "abc123| M app.py",
      "popoverOpen": true,
      "viewerEpoch": 4,
      "commands": [
        {"seq": 10, "name": "pdf.nextPage"},
        {"seq": 11, "name": "pdf.nextPage"}
      ]
    }
    """
    let spec = try JSONDecoder().decode(SlotSpec.self, from: Data(json.utf8))
    expect(spec.confinedToRoot == nil && spec.fileAccess(session: URL(fileURLWithPath: "/")) == .direct, "legacy slot remains direct")
    let linked = try JSONDecoder().decode(SlotSpec.self, from: Data(json.replacingOccurrences(of: #""id": "v-code""#, with: #""id": "v-code", "confinedToRoot": true"#).utf8))
    expect(linked.confinedToRoot == true && linked.fileAccess(session: URL(fileURLWithPath: "/")) != .direct,
           "missing fileRoot on a linked slot never falls back to direct access")
    expect(spec.logicalId == "devbox:/srv/app.py", "decodes logicalId")
    expect(spec.logicalPath == "/srv/app.py" && spec.remoteMachine == "devbox", "decodes remote logical path")
    expect(spec.gitEpoch == "abc123| M app.py", "decodes gitEpoch")
    expect(spec.popoverOpen == true && spec.viewerEpoch == 4, "decodes popoverOpen & viewerEpoch")
    expect(spec.commands?.count == 2 && spec.commands?[1].seq == 11, "decodes queued commands")
}

// 11. Codex re-review 1.3, 1.4, 2.7: typed regular-file unlink, openat+F_GETPATH confinement, and command identity
do {
    let fm = FileManager.default
    let base = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("herdr-host-test-\(UUID().uuidString)")
    let allowedDir = base.appendingPathComponent("allowed")
    let subDir = allowedDir.appendingPathComponent("sub")
    let outsideDir = base.appendingPathComponent("outside")
    try fm.createDirectory(at: subDir, withIntermediateDirectories: true)
    try fm.createDirectory(at: outsideDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: base) }

    // 1.3: unlinkRegularFile deletes regular files only, never directories or symlinks
    let regFile = base.appendingPathComponent("pid")
    try Data("123".utf8).write(to: regFile)
    let dirNamedPid = outsideDir.appendingPathComponent("pid")
    try fm.createDirectory(at: dirNamedPid, withIntermediateDirectories: true)
    let symFile = outsideDir.appendingPathComponent("sym-pid")
    try fm.createSymbolicLink(atPath: symFile.path, withDestinationPath: regFile.path)

    expect(unlinkRegularFile(dirNamedPid.path) == false, "unlinkRegularFile refuses directory named pid")
    expect(fm.fileExists(atPath: dirNamedPid.path), "directory named pid remains intact")
    expect(unlinkRegularFile(symFile.path) == false, "unlinkRegularFile refuses symlink")
    expect(unlinkRegularFile(regFile.path) == true, "unlinkRegularFile removes regular file")
    expect(!fm.fileExists(atPath: regFile.path), "regular file removed")

    // 1.4: readConfinedRegularFile enforces pinned directory traversal, extension allowlist, and byte cap
    let okImg = subDir.appendingPathComponent("ok.png")
    let bigImg = subDir.appendingPathComponent("big.png")
    let txtFile = subDir.appendingPathComponent("secret.txt")
    let outsideImg = outsideDir.appendingPathComponent("escape.png")
    let escapeLink = subDir.appendingPathComponent("link.png")
    try Data("PNGDATA".utf8).write(to: okImg)
    try Data(repeating: 0x41, count: 128).write(to: bigImg)
    try Data("secret".utf8).write(to: txtFile)
    try Data("OUTSIDE".utf8).write(to: outsideImg)
    try fm.createSymbolicLink(atPath: escapeLink.path, withDestinationPath: outsideImg.path)

    let okRes = readConfinedRegularFile(rawPath: okImg.path, allowedFilePath: "", allowedDirs: [allowedDir.path], maxBytes: 64, allowedExtensions: ["png"])
    expect(okRes == .ok(Data("PNGDATA".utf8), path: posixRealPath(okImg.path)!), "reads confined regular image inside allowed dir")

    let bigRes = readConfinedRegularFile(rawPath: bigImg.path, allowedFilePath: "", allowedDirs: [allowedDir.path], maxBytes: 64, allowedExtensions: ["png"])
    expect(bigRes == .tooLarge, "rejects image exceeding maxBytes cap")

    let extRes = readConfinedRegularFile(rawPath: txtFile.path, allowedFilePath: "", allowedDirs: [allowedDir.path], maxBytes: 64, allowedExtensions: ["png"])
    expect(extRes == .forbidden, "rejects disallowed file extension")

    let escRes = readConfinedRegularFile(rawPath: escapeLink.path, allowedFilePath: "", allowedDirs: [allowedDir.path], maxBytes: 64, allowedExtensions: ["png"])
    expect(escRes == .forbidden, "rejects symlink escaping allowed directory")

    let exactRes = readConfinedRegularFile(rawPath: outsideImg.path, allowedFilePath: outsideImg.path, allowedDirs: [], maxBytes: 64, allowedExtensions: ["png"])
    expect(exactRes == .ok(Data("OUTSIDE".utf8), path: posixRealPath(outsideImg.path)!), "allows exact primary allowedFilePath")

    let alias = subDir.appendingPathComponent("alias.jpg")
    try fm.createSymbolicLink(at: alias, withDestinationURL: okImg)
    let aliasRes = readConfinedRegularFile(rawPath: alias.path, allowedFilePath: "", allowedDirs: [allowedDir.path], maxBytes: 64, allowedExtensions: ["jpg", "png"])
    expect(aliasRes == okRes, "reports opened .png path for MIME even through a .jpg alias")
    expect(readConfinedRegularFile(rawPath: okImg.path + "\0.jpg", allowedFilePath: okImg.path, allowedDirs: [], maxBytes: 64) == .forbidden, "rejects embedded NUL before realpath")
    expect(readConfinedRegularFile(rawPath: outsideImg.path, allowedFilePath: "", allowedDirs: ["/"], maxBytes: 64) == .forbidden, "filesystem root never grants image access")
    let canonical = posixRealPath(allowedDir.path)!
    let access = PreviewFileAccess.confined(root: canonical, session: base)
    expect(access.read(okImg.path, maxBytes: 64) == okRes, "linked document bytes are directory-constrained")
    expect(access.read(escapeLink.path, maxBytes: 64) == .forbidden, "no exact-file exception for an escaped document")
    expect(access.read(okImg.path, maxBytes: 1) == .tooLarge, "linked document retains bounded reads")
    expect(previewAllowedDirs(document: escapeLink.path, root: canonical, confinedToRoot: true) == [canonical],
           "resolved document parent cannot widen embedded-image access")
    for invalid in ["", "/", "relative", canonical + "/missing", okImg.path] {
        expect(PreviewFileAccess.confined(root: invalid, session: base).read(okImg.path, maxBytes: 64) == .forbidden,
               "invalid linked root fails closed")
        expect(previewAllowedDirs(document: okImg.path, root: invalid, confinedToRoot: true).isEmpty, "no fallback root")
    }
    let mutable = subDir.appendingPathComponent("mutable.png")
    try fm.createSymbolicLink(at: mutable, withDestinationURL: okImg)
    var copy = PreviewReaderFile(mutable.path, access: access)
    let copyPath = copy!.path
    let privateDir = (copyPath as NSString).deletingLastPathComponent
    var st = stat()
    expect(privateDir.hasPrefix(base.path + "/") && stat(privateDir, &st) == 0 && st.st_mode & 0o777 == 0o700,
           "private reader folder stays in the owned session")
    expect(stat(copyPath, &st) == 0 && st.st_mode & 0o777 == 0o700, "reader file is owner-only")
    let initialStamp = previewDiskFingerprint(mutable.path, access: access)
    try fm.removeItem(at: mutable)
    try fm.createSymbolicLink(at: mutable, withDestinationURL: outsideImg)
    expect(previewDiskFingerprint(mutable.path, access: access) != initialStamp, "poll detects containment loss")
    expect(access.read(mutable.path, maxBytes: 64) == .forbidden && PreviewReaderFile(mutable.path, access: access) == nil,
           "reload of a changed link cannot access its new target")
    expect(readRegularFileBounded(path: copyPath, maxBytes: 64) == .ok(Data("PNGDATA".utf8)),
           "path readers retain only verified bytes after a swap")
    copy = nil
    expect(!fm.fileExists(atPath: privateDir), "retiring a reader removes the private file and directory")

    let replacement = base.appendingPathComponent("replacement")
    try fm.createDirectory(at: replacement, withIntermediateDirectories: false)
    let pinned = posixRealPath(replacement.path)!
    try fm.removeItem(at: replacement)
    try fm.createSymbolicLink(at: replacement, withDestinationURL: outsideDir)
    expect(readConfinedRegularFile(rawPath: outsideImg.path, allowedFilePath: "", allowedDirs: [pinned],
                                    maxBytes: 64, requireCanonicalRoot: true) == .forbidden,
           "changing a pinned directory to a symlink cannot retarget an old image grant")
    expect(previewAllowedDirs(document: outsideImg.path, root: pinned, confinedToRoot: true).isEmpty,
           "a changed root is never re-canonicalized into a new grant")
    expect(confinedPreviewLink(outsideImg.path, document: mutable.path, root: canonical, confinedToRoot: true) == nil,
           "a moved linked source cannot supply a new link parent")
    let db = subDir.appendingPathComponent("example.sqlite")
    try Data("db".utf8).write(to: db)
    let wal = db.path + "-wal"
    try Data("wal".utf8).write(to: URL(fileURLWithPath: wal))
    var snapshot = PreviewReaderFile(db.path, access: access, sqlite: true)
    expect(readRegularFileBounded(path: snapshot!.path + "-wal", maxBytes: 3) == .ok(Data("wal".utf8)),
           "SQLite helper sees a confined copy of its WAL")
    snapshot = nil
    try fm.removeItem(atPath: wal)
    try fm.createSymbolicLink(atPath: wal, withDestinationPath: outsideImg.path)
    expect(PreviewReaderFile(db.path, access: access, sqlite: true) == nil, "linked WAL symlinks are refused")
    expect(try! fm.contentsOfDirectory(atPath: base.path).allSatisfy { !$0.hasPrefix("reader-") },
           "failed linked reads retire partial snapshots")
    let rootLink = subDir.appendingPathComponent("root")
    try fm.createSymbolicLink(atPath: rootLink.path, withDestinationPath: "/")
    expect(previewAllowedDirs(document: okImg.path, root: rootLink.path) == [posixRealPath(subDir.path)!], "root alias grants only document directory")
    expect(previewAllowedDirs(document: "", root: "/").isEmpty, "no root directory permission")
    expect(confinedPreviewLink(alias.path, document: okImg.path, root: "") == okImg.path, "resolves same-directory link preserving lexical prefix")
    expect(confinedPreviewLink(escapeLink.path, document: okImg.path, root: allowedDir.path) == nil, "rejects link escaping workspace via symlink")
    expect(confinedPreviewLink(outsideImg.path, document: okImg.path, root: "/") == nil, "root falls back to document directory")
    let sibling = allowedDir.appendingPathComponent("peer.md")
    try Data().write(to: sibling)
    expect(confinedPreviewLink("../peer.md", document: okImg.path, root: allowedDir.path) == sibling.path, "allows relative links inside workspace preserving lexical root")
    expect(confinedPreviewLink("../peer.md", document: okImg.path, root: "") == nil, "unconfigured root confines link to document directory")
    // R2: Aliased workspace root (e.g. symlinked project dir or /tmp -> /private/tmp) preserves caller's lexical prefix while still blocking escaping symlinks.
    let aliasRoot = base.appendingPathComponent("alias-root")
    try fm.createSymbolicLink(at: aliasRoot, withDestinationURL: allowedDir)
    let aliasedDoc = aliasRoot.appendingPathComponent("sub/ok.png").path
    expect(
        confinedPreviewLink("../peer.md", document: aliasedDoc, root: aliasRoot.path) == aliasRoot.appendingPathComponent("peer.md").path,
        "R2: aliased workspace root preserves lexical alias prefix"
    )
    expect(
        confinedPreviewLink("escape.png", document: aliasedDoc, root: aliasRoot.path) == nil,
        "R2: aliased workspace root still rejects escaping symlink"
    )

    for name in ["a.md", "b.md", "c.md"] {
        try Data().write(to: allowedDir.appendingPathComponent(name))
    }
    let a = aliasRoot.path + "/a.md"
    let b = confinedPreviewLink("b.md", document: a, root: aliasRoot.path)
    expect(b == aliasRoot.path + "/b.md", "first Markdown hop retains the workspace alias")
    expect(confinedPreviewLink("b.md", document: a, root: canonical, confinedToRoot: true, logicalRoot: aliasRoot.path) == b,
           "already-confined first hop also retains the alias")
    func linked(_ path: String, logicalRoot: String) -> String? {
        confinedPreviewLink(path, document: b!, root: canonical, confinedToRoot: true, logicalRoot: logicalRoot)
    }
    expect(linked("c.md", logicalRoot: aliasRoot.path + "/.") == aliasRoot.path + "/c.md",
           "confined second hop restores the normalized alias")
    expect(linked("sub/link.png", logicalRoot: aliasRoot.path) == nil, "an alias cannot authorize a symlink escape")
    expect(linked("c.md", logicalRoot: outsideDir.path) == canonical + "/c.md", "unrelated logical root falls back to the pinned path")

    // Compare actual descriptors against the path approved before the parent changed.
    let approved = posixRealPath(okImg.path)!
    let otherImg = outsideDir.appendingPathComponent(okImg.lastPathComponent)
    try Data("OTHER".utf8).write(to: otherImg)
    let other = try FileHandle(forReadingFrom: otherImg)
    defer { try? other.close() }
    expect(!descriptorMatchesCanonicalPath(other.fileDescriptor, approved),
           "a same-named file from a different parent fails the exact-file check")
    let parentFd = open(outsideDir.path, O_RDONLY | O_DIRECTORY)
    precondition(parentFd >= 0)
    defer { close(parentFd) }
    expect(!descriptorMatchesCanonicalPath(parentFd, posixRealPath(subDir.path)!),
           "the opened parent must match the approved canonical parent")

    // 2.7: SlotCommand decodes docId and viewerEpoch
    let cmdJson = """
    {"seq": 9, "name": "code.copySelected", "docId": "local:/repo/a.js", "viewerEpoch": 3}
    """
    let cmd = try JSONDecoder().decode(SlotCommand.self, from: Data(cmdJson.utf8))
    expect(cmd.docId == "local:/repo/a.js" && cmd.viewerEpoch == 3, "decodes SlotCommand docId and viewerEpoch")
}

// 12. Stale commands settle, a loading document stops the queue, and the next tick resumes in order.
do {
    let json = """
    {
      "id": "v-code", "host": {"x":0,"y":0,"width":800,"height":600},
      "width":500, "height":400, "right":8, "bottom":8, "radius":12, "viewerEpoch":4,
      "commands": [
        {"seq":4,"name":"code.copySelected"},
        {"seq":1,"name":"code.foldAll","viewerEpoch":3},
        {"seq":2,"name":"code.unfoldAll","docId":"local:/old.js"},
        {"seq":3,"name":"code.toggleWrap","flag":false,"docId":"local:/new.js","viewerEpoch":4}
      ],
      "command":{"seq":4,"name":"code.copySelected"}
    }
    """
    let spec = try JSONDecoder().decode(SlotSpec.self, from: Data(json.utf8))
    let doc = "local:/new.js"
    var attempted: [Int] = []
    let loading = spec.dispatchCommands(after: 0, docIdentity: doc) { cmd in
        attempted.append(cmd.seq)
        return false
    }
    expect(loading == 2 && attempted == [3], "prunes stale identities but stops at the first deferred command")
    attempted.removeAll()
    let ready = spec.dispatchCommands(after: loading, docIdentity: doc) { cmd in
        attempted.append(cmd.seq)
        if cmd.name == "code.toggleWrap" { expect(cmd.flag == false, "dispatch preserves an explicit wrap-off request") }
        return true
    }
    expect(ready == 4 && attempted == [3, 4], "retries in order and deduplicates the legacy command")
    let repeated = spec.dispatchCommands(after: ready, docIdentity: doc) { _ in
        preconditionFailure("acknowledged command replayed")
    }
    expect(repeated == ready, "unchanged slot batch never replays settled commands")
}

// I/O failures must neither suppress publication nor renew an old batch.
do {
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? fm.removeItem(at: dir) }
    let state = dir.appendingPathComponent("state.json")
    var writer = PreviewStateWriter()
    let data = Data("{}".utf8)
    do {
        try writer.publish(data, to: state)
        preconditionFailure("missing state parent unexpectedly succeeded")
    } catch {}
    try fm.createDirectory(at: dir, withIntermediateDirectories: false)
    try writer.publish(data, to: state)
    expect((try? Data(contentsOf: state)) == data, "identical state retries after a failed write")

    var cache = SlotBatchCache()
    let file = dir.appendingPathComponent("slots.json")
    try Data("{".utf8).write(to: file)
    expect(cache.read(file).mtime == nil, "malformed first batch has no freshness")
    try Data(#"{"slots":[],"seq":1}"#.utf8).write(to: file, options: .atomic)
    try fm.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -300)], ofItemAtPath: file.path)
    let first = cache.read(file)
    expect(first.batch?.seq == 1 && first.mtime! < Date(timeIntervalSinceNow: -120), "cache retains valid batch mtime")
    try Data("{".utf8).write(to: file, options: .atomic)
    let stale = cache.read(file)
    expect(stale.batch?.seq == 1 && stale.mtime == first.mtime, "a truncated rewrite cannot renew the watchdog")
    try Data(#"{"slots":[],"seq":2}"#.utf8).write(to: file, options: .atomic)
    let next = cache.read(file)
    expect(next.batch?.seq == 2 && next.mtime! > first.mtime!, "subsequent valid batch advances freshness")

    let db = dir.appendingPathComponent("example.db").path
    try data.write(to: URL(fileURLWithPath: db))
    let before = previewDiskFingerprint(db)
    try data.write(to: URL(fileURLWithPath: db + "-shm"))
    expect(previewDiskFingerprint(db) == before, "shm changes do not trigger SQLite reload")
    try data.write(to: URL(fileURLWithPath: db + "-wal"))
    expect(previewDiskFingerprint(db) != before, "WAL changes still trigger SQLite reload")
}

// Exercise native loader policies without creating any views or windows.
do {
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try fm.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: dir) }
    let pipe = dir.appendingPathComponent("pipe")
    precondition(mkfifo(pipe.path, 0o600) == 0)
    let empty = dir.appendingPathComponent("empty")
    try Data().write(to: empty)
    for path in [dir.path, pipe.path, empty.path, "/dev/zero", dir.path + "/missing"] {
        if case .failure(.unreadable) = loadPreviewPDF(path) { passed += 1 }
        else { preconditionFailure("invalid PDF input accepted") }
        expect(previewMediaAsset(path) == nil, "rejects invalid media input \(path)")
        expect(!validQuickLookFile(path), "rejects invalid Quick Look input \(path)")
    }
    let media = dir.appendingPathComponent("a.mp4")
    let fixture = Data("fixture".utf8)
    try fixture.write(to: media)
    expect(readSmallLocalRegularFile(path: media.path) == .ok(fixture), "reads a small local regular file")
    expect(readSmallLocalRegularFile(path: media.path, maxBytes: fixture.count) == .ok(fixture), "accepts the byte cap exactly")
    expect(readSmallLocalRegularFile(path: media.path, maxBytes: fixture.count - 1) == nil, "falls back above the byte cap")
    expect(readSmallLocalRegularFile(path: empty.path) == .ok(Data()), "reads an empty regular file")
    for path in ["", dir.path, pipe.path, dir.path + "/missing", media.path + "\0.md"] {
        expect(readSmallLocalRegularFile(path: path) == nil, "falls back for invalid fast-read path \(path)")
    }
    expect(previewMediaAsset(media.path)?.referenceRestrictions == .forbidAll, "all media assets forbid external references")
    for scheme in ["http", "HTTPS", "mailto", "file", "smb", "ssh", "javascript"] {
        let url = URL(string: "\(scheme)://example.com")!
        expect(previewAllowsExternalLink(url) == ["http", "HTTPS", "mailto"].contains(scheme), "PDF link scheme \(scheme)")
    }
    let pdf = dir.appendingPathComponent("test.pdf")
    for locked in [false, true] {
        var box = CGRect(x: 0, y: 0, width: 100, height: 100)
        let info = locked ? [kCGPDFContextUserPassword: "secret", kCGPDFContextOwnerPassword: "owner"] as CFDictionary : nil
        let ctx = CGContext(pdf as CFURL, mediaBox: &box, info)!
        ctx.beginPDFPage(nil)
        ctx.endPDFPage()
        ctx.closePDF()
        switch loadPreviewPDF(pdf.path) {
        case .success(let doc): expect(!locked && doc.pageCount == 1, "unlocked PDF is ready")
        case .failure(let error): expect(locked && error == .locked, "password-protected PDF refused explicitly")
        }
    }
    // Give Swift the byte type up front instead of resolving long chains of overloaded + operators.
    func zipRecord(_ fields: [UInt8]...) -> [UInt8] { fields.flatMap { $0 } }
    func makeStoredZip(_ members: [(String, Data)]) -> Data {
        func le16(_ v: Int) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff)] }
        func le32(_ v: Int) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 24) & 0xff)] }
        var body = Data()
        var cd = Data()
        for (name, payload) in members {
            let nameBytes = Array(name.utf8)
            let localOff = body.count
            body.append(contentsOf: zipRecord([0x50, 0x4b, 3, 4], le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(payload.count), le32(payload.count), le16(nameBytes.count), le16(0), nameBytes))
            body.append(payload)
            cd.append(contentsOf: zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(payload.count), le32(payload.count), le16(nameBytes.count), le16(0), le16(0), le16(0), le16(0), le32(0), le32(localOff), nameBytes))
        }
        let cdOff = body.count
        var out = body
        out.append(cd)
        out.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(members.count), le16(members.count), le32(cd.count), le32(cdOff), le16(0)))
        return out
    }
    let samplePayload = Data("<doc/>".utf8)
    let zipMemberFixtures: [String: [String]] = [
        "docx": ["[Content_Types].xml", "word/document.xml"],
        "xlsx": ["[Content_Types].xml", "xl/workbook.xml"],
        "pptx": ["[Content_Types].xml", "ppt/presentation.xml"],
        "odt": ["content.xml"],
        "ods": ["content.xml"],
        "odp": ["content.xml"],
        "pages": ["Index/Document.iwa"],
        "numbers": ["Index/Document.iwa"],
        "key": ["Index/Document.iwa"],
    ]
    for ext in ["docx", "xlsx", "pptx", "odt", "ods", "odp", "pages", "numbers", "key", "doc", "xls", "ppt", "rtf"] {
        let file = dir.appendingPathComponent("test." + ext)
        try Data("plain text".utf8).write(to: file)
        expect(!validQuickLookFile(file.path), "rejects invalid \(ext) header")
        if let required = zipMemberFixtures[ext] {
            // R8 & F7: Reject 4-byte PK prefix, empty ZIP, unrelated ZIP, and 0-byte required members
            try Data([0x50, 0x4b, 3, 4]).write(to: file)
            expect(!validQuickLookFile(file.path), "R8: rejects 4-byte PK prefix for \(ext)")
            try makeStoredZip([]).write(to: file)
            expect(!validQuickLookFile(file.path), "R8: rejects empty ZIP for \(ext)")
            try makeStoredZip([("unrelated.txt", samplePayload)]).write(to: file)
            expect(!validQuickLookFile(file.path), "R8: rejects unrelated ZIP for \(ext)")
            try makeStoredZip(required.map { ($0, Data()) }).write(to: file)
            expect(!validQuickLookFile(file.path), "F7: rejects empty required members for \(ext)")
            try makeStoredZip(required.map { ($0, samplePayload) }).write(to: file)
            expect(validQuickLookFile(file.path), "R8/F7: accepts valid \(ext) package with non-empty required members")
        } else if ["doc", "xls", "ppt"].contains(ext) {
            try Data([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).write(to: file)
            expect(!validQuickLookFile(file.path), "R8: rejects truncated 8-byte OLE2 \(ext)")
            var ole = Data([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
            ole.append(Data(repeating: 0, count: 504))
            try ole.write(to: file)
            expect(validQuickLookFile(file.path), "accepts full 512-byte OLE2 \(ext) header")
        } else if ext == "rtf" {
            try Data("{\\rtf1".utf8).write(to: file)
            expect(validQuickLookFile(file.path), "accepts expected \(ext) header")
        }
    }
    // F7: Metadata-only iWork package without document payload is rejected
    let metaOnly = dir.appendingPathComponent("meta.numbers")
    try makeStoredZip([("Metadata/Properties.plist", samplePayload)]).write(to: metaOnly)
    expect(!validQuickLookFile(metaOnly.path), "F7: rejects metadata-only Numbers package without document payload")

    // F1/NEW-3: Short 46-byte and 55-byte ZIP64-locator files return .invalid cleanly without UInt64 underflow trap
    for padLen in [0, 4, 13] {
        var shortZ64 = Data([0x50, 0x4b, 3, 4])
        shortZ64.append(Data(repeating: 0, count: padLen))
        shortZ64.append(contentsOf: [0x50, 0x4b, 6, 7] + [UInt8](repeating: 0, count: 16))
        shortZ64.append(contentsOf: [0x50, 0x4b, 5, 6] + [UInt8](repeating: 0, count: 18))
        let shortDocx = dir.appendingPathComponent("short-\(shortZ64.count).docx")
        try shortZ64.write(to: shortDocx)
        expect(validateQuickLookFile(shortDocx.path) == .invalid, "F1/NEW-3: \(shortZ64.count)-byte ZIP64 locator rejects without trapping")
    }

    // NEW-4: 65,520-byte comment hiding a ZIP64 locator with oversized counts is still caught (.limitExceeded)
    do {
        func le16(_ v: Int) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff)] }
        func le32(_ v: UInt32) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 24) & 0xff)] }
        func readU32(_ d: Data, _ o: Int) -> UInt32 {
            UInt32(d[o]) | (UInt32(d[o + 1]) << 8) | (UInt32(d[o + 2]) << 16) | (UInt32(d[o + 3]) << 24)
        }
        func le64(_ v: UInt64) -> [UInt8] { (0..<8).map { UInt8((v >> ($0 * 8)) & 0xff) } }
        var z64Doc = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        // Strip the trailing 22-byte EOCD and replace with ZIP64 EOCD (999,999 entries) + locator + EOCD with 65,520-byte comment
        let stdEocd = Array(z64Doc.suffix(22))
        z64Doc.removeLast(22)
        let z64Off = UInt64(z64Doc.count)
        z64Doc.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(44), le16(45), le16(45), le32(0), le32(0), le64(999_999), le64(999_999), le64(500 * 1024 * 1024), le64(0)))
        z64Doc.append(contentsOf: [0x50, 0x4b, 6, 7] + le32(0) + le64(z64Off) + le32(1))
        var longEocd = Array(stdEocd.prefix(20))
        let commentLen = 65520
        longEocd.append(contentsOf: le16(commentLen))
        z64Doc.append(contentsOf: longEocd)
        z64Doc.append(Data(repeating: 0x41, count: commentLen))
        let longCommentDocx = dir.appendingPathComponent("long-comment.docx")
        try z64Doc.write(to: longCommentDocx)
        expect(validateQuickLookFile(longCommentDocx.path) == .limitExceeded, "NEW-4: 65,520-byte comment cannot hide oversized ZIP64 locator")
    }

    // F2: Required DOCX members placed after 20,005 leading directory entries still pass (order-independent within 100k/8 MiB limit)
    do {
        var manyMembers: [(String, Data)] = []
        manyMembers.reserveCapacity(20_007)
        for idx in 0..<20_005 {
            manyMembers.append(("d\(idx)/", Data()))
        }
        manyMembers.append(("[Content_Types].xml", samplePayload))
        manyMembers.append(("word/document.xml", samplePayload))
        let lateDocx = dir.appendingPathComponent("late.docx")
        try makeStoredZip(manyMembers).write(to: lateDocx)
        expect(validateQuickLookFile(lateDocx.path) == .ok, "F2: DOCX with required members after 20,005 entries passes regardless of order")
    }
    // Spoofed totalEntries=1 hiding >100,000 CD entries after early required members still returns .limitExceeded
    do {
        func le16(_ v: Int) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff)] }
        func le32(_ v: UInt32) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 24) & 0xff)] }
        func readU32(_ d: Data, _ o: Int) -> UInt32 {
            UInt32(d[o]) | (UInt32(d[o + 1]) << 8) | (UInt32(d[o + 2]) << 16) | (UInt32(d[o + 3]) << 24)
        }
        var spoof = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let origCdOff = readU32(spoof, spoof.count - 6)
        let origCdSize = readU32(spoof, spoof.count - 10)
        let existingCd = spoof[Int(origCdOff)..<Int(origCdOff + origCdSize)]
        spoof.removeLast(22)
        let fillerEntry = Data(zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), le32(0), le16(1), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), [0x61]))
        var fullCd = Data(capacity: existingCd.count + fillerEntry.count * 100_005)
        fullCd.append(existingCd)
        for _ in 0..<100_005 { fullCd.append(fillerEntry) }
        spoof.replaceSubrange(Int(origCdOff)..<spoof.count, with: fullCd)
        spoof.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(1), le16(1), le32(UInt32(fullCd.count)), le32(origCdOff), le16(0)))
        let spoofDocx = dir.appendingPathComponent("spoof-100k.docx")
        try spoof.write(to: spoofDocx)
        expect(validateQuickLookFile(spoofDocx.path) == .limitExceeded, "spoofed totalEntries=1 hiding >100k CD entries after early required members is rejected")
    }
    // F7: Deflated zero-byte required member (compSize=2, uncompSize=0) must be rejected; ZIP64 sentinel valid small DOCX passes (NEW-7)
    do {
        func le16(_ v: Int) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff)] }
        func le32(_ v: UInt32) -> [UInt8] { [UInt8(v & 0xff), UInt8((v >> 8) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 24) & 0xff)] }
        func le64(_ v: UInt64) -> [UInt8] { (0..<8).map { UInt8((v >> ($0 * 8)) & 0xff) } }
        // Build DOCX where word/document.xml is deflated 0-byte payload (compSize=2, uncompSize=0)
        var defEmpty = Data()
        var cd = Data()
        let members: [(String, Data, UInt16, UInt32)] = [
            ("[Content_Types].xml", samplePayload, 0, UInt32(samplePayload.count)),
            ("word/document.xml", Data([0x03, 0x00]), 8, 0),
        ]
        for (name, body, method, uncomp) in members {
            let off = UInt32(defEmpty.count)
            let nb = Array(name.utf8)
            defEmpty.append(contentsOf: zipRecord([0x50, 0x4b, 3, 4], le16(20), le16(0), le16(Int(method)), le16(0), le16(0), le32(0), le32(UInt32(body.count)), le32(uncomp), le16(nb.count), le16(0), nb))
            defEmpty.append(body)
            cd.append(contentsOf: zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(Int(method)), le16(0), le16(0), le32(0), le32(UInt32(body.count)), le32(uncomp), le16(nb.count), le16(0), le16(0), le16(0), le16(0), le32(0), le32(off), nb))
        }
        let cdOff = UInt32(defEmpty.count)
        defEmpty.append(cd)
        defEmpty.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(2), le16(2), le32(UInt32(cd.count)), le32(cdOff), le16(0)))
        let defEmptyDocx = dir.appendingPathComponent("deflated-empty.docx")
        try defEmpty.write(to: defEmptyDocx)
        expect(validateQuickLookFile(defEmptyDocx.path) == .invalid, "F7: deflated 0-byte word/document.xml (compSize=2, uncompSize=0) is rejected")

        // NEW-7: Valid small ZIP64 DOCX with 0xFFFF/0xFFFFFFFF sentinels returns .ok
        func readU32(_ d: Data, _ o: Int) -> UInt32 {
            UInt32(d[o]) | (UInt32(d[o + 1]) << 8) | (UInt32(d[o + 2]) << 16) | (UInt32(d[o + 3]) << 24)
        }
        var z64Valid = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let zCdSize = UInt64(readU32(z64Valid, z64Valid.count - 10))
        let zCdOff = UInt64(readU32(z64Valid, z64Valid.count - 6))
        z64Valid.removeLast(22)
        let z64Pos = UInt64(z64Valid.count)
        z64Valid.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(44), le16(45), le16(45), le32(0), le32(0), le64(2), le64(2), le64(zCdSize), le64(zCdOff)))
        z64Valid.append(contentsOf: [0x50, 0x4b, 6, 7] + le32(0) + le64(z64Pos) + le32(1))
        z64Valid.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(0xFFFF), le16(0xFFFF), le32(0xFFFFFFFF), le32(0xFFFFFFFF), le16(0)))
        let z64ValidDocx = dir.appendingPathComponent("valid-z64-sentinel.docx")
        try z64Valid.write(to: z64ValidDocx)
        expect(validateQuickLookFile(z64ValidDocx.path) == .ok, "NEW-7: valid small ZIP64 DOCX using 0xFFFF/0xFFFFFFFF sentinels returns .ok")

        // SEC-10 Swift parity: PK\x06\x07 locator tucked inside last CD entry comment pointing to decoy PK\x06\x06
        var decoyDoc = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let dCdSize = UInt64(readU32(decoyDoc, decoyDoc.count - 10))
        let dCdOff = UInt64(readU32(decoyDoc, decoyDoc.count - 6))
        decoyDoc.removeLast(22)
        let decoyZ64Off = UInt64(decoyDoc.count)
        decoyDoc.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(44), le16(45), le16(45), le32(0), le32(0), le64(2), le64(2), le64(dCdSize), le64(dCdOff)))
        let fillerCd = Data(zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), le32(0), le16(1), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), [0x61]))
        let tuckedLoc = Data([0x50, 0x4b, 6, 7] + le32(0) + le64(decoyZ64Off) + le32(1))
        let lastEntryWithLoc = Data(zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), le32(0), le16(1), le16(0), le16(20), le16(0), le16(0), le32(0), le32(0), [0x7a])) + tuckedLoc
        let realCdStart = UInt32(decoyDoc.count)
        var realCd = Data(capacity: fillerCd.count * 200 + lastEntryWithLoc.count)
        for _ in 0..<200 { realCd.append(fillerCd) }
        realCd.append(lastEntryWithLoc)
        decoyDoc.append(realCd)
        decoyDoc.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(201), le16(201), le32(UInt32(realCd.count)), le32(realCdStart), le16(0)))
        let tuckedDocx = dir.appendingPathComponent("tucked-locator-decoy.docx")
        try decoyDoc.write(to: tuckedDocx)
        expect(validateQuickLookFile(tuckedDocx.path) != .ok, "SEC-10 Swift: locator tucked in last CD comment cannot substitute decoy CD")

        // SEC-10 Swift R6: Forged z64RecSize = (locatorOff - z64Off) - 12 pretending real CD is ZIP64 extensible sector (both V1 & V2 layouts)
        var forgedV2 = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let fCdSize = UInt64(readU32(forgedV2, forgedV2.count - 10))
        let fCdOff = UInt64(readU32(forgedV2, forgedV2.count - 6))
        forgedV2.removeLast(22)
        let forgedZ64Off = UInt64(forgedV2.count)
        let realCdForForged = Data(repeating: 0, count: 0)
        var rCd = Data(capacity: fillerCd.count * 200 + lastEntryWithLoc.count)
        for _ in 0..<200 { rCd.append(fillerCd) }
        let forgedLoc = Data([0x50, 0x4b, 6, 7] + le32(0) + le64(forgedZ64Off) + le32(1))
        let forgedLast = Data(zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), le32(0), le16(1), le16(0), le16(20), le16(0), le16(0), le32(0), le32(0), [0x7a])) + forgedLoc
        rCd.append(forgedLast)
        _ = realCdForForged
        let forgedLocatorOff = forgedZ64Off + 56 + UInt64(rCd.count) - 20
        let forgedRecSize = forgedLocatorOff - forgedZ64Off - 12
        forgedV2.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(forgedRecSize), le16(45), le16(45), le32(0), le32(0), le64(2), le64(2), le64(fCdSize), le64(fCdOff)))
        let forgedRealCdOff = UInt32(forgedV2.count)
        forgedV2.append(rCd)
        forgedV2.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(201), le16(201), le32(UInt32(rCd.count)), le32(forgedRealCdOff), le16(0)))
        let forgedV2Docx = dir.appendingPathComponent("forged-extensible-z64.docx")
        try forgedV2.write(to: forgedV2Docx)
        expect(validateQuickLookFile(forgedV2Docx.path) == .invalid, "SEC-10 Swift R6: forged extensible-sector z64RecSize wrapping real CD returns .invalid")

        // Mismatched non-sentinel standard totalEntries vs z64Entries at eocd-76 is rejected
        var mismatchZ64 = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let mCdSize = UInt64(readU32(mismatchZ64, mismatchZ64.count - 10))
        let mCdOff = UInt64(readU32(mismatchZ64, mismatchZ64.count - 6))
        mismatchZ64.removeLast(22)
        let mZ64Pos = UInt64(mismatchZ64.count)
        mismatchZ64.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(44), le16(45), le16(45), le32(0), le32(0), le64(2), le64(2), le64(mCdSize), le64(mCdOff)))
        mismatchZ64.append(contentsOf: [0x50, 0x4b, 6, 7] + le32(0) + le64(mZ64Pos) + le32(1))
        mismatchZ64.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(99), le16(99), le32(UInt32(mCdSize)), le32(UInt32(mCdOff)), le16(0)))
        let mismatchDocx = dir.appendingPathComponent("mismatch-std-z64.docx")
        try mismatchZ64.write(to: mismatchDocx)
        expect(validateQuickLookFile(mismatchDocx.path) == .invalid, "SEC-10 Swift R6: non-sentinel standard EOCD disagreeing with ZIP64 EOCD returns .invalid")

        // SEC-10 Swift R7: Concat-shifted dual-CD (.docx with decoy DOCX CD at cdOffset and real CD at cdLimitEnd - cdSize) rejected for BOTH non-ZIP64 and standard 56B ZIP64
        var concatStd = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        let cCdSize = readU32(concatStd, concatStd.count - 10)
        let cCdOff = readU32(concatStd, concatStd.count - 6)
        concatStd.removeLast(22)
        // Append a second CD of identical byte length containing non-DOCX entries immediately before EOCD
        let fakeCdEntry = Data(zipRecord([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), le32(0), le16(1), le16(0), le16(Int(cCdSize) - 47), le16(0), le16(0), le32(0), le32(0), [0x61])) + Data(repeating: 0x42, count: Int(cCdSize) - 47)
        concatStd.append(fakeCdEntry)
        concatStd.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(2), le16(2), le32(cCdSize), le32(cCdOff), le16(0)))
        let concatStdDocx = dir.appendingPathComponent("concat-dual-cd-std.docx")
        try concatStd.write(to: concatStdDocx)
        expect(validateQuickLookFile(concatStdDocx.path) == .invalid, "SEC-10 Swift R7: non-ZIP64 concat-shifted dual-CD returns .invalid")

        var concatZ64 = makeStoredZip([("[Content_Types].xml", samplePayload), ("word/document.xml", samplePayload)])
        concatZ64.removeLast(22)
        concatZ64.append(fakeCdEntry)
        let cz64Pos = UInt64(concatZ64.count)
        concatZ64.append(contentsOf: zipRecord([0x50, 0x4b, 6, 6], le64(44), le16(45), le16(45), le32(0), le32(0), le64(2), le64(2), le64(UInt64(cCdSize)), le64(UInt64(cCdOff))))
        concatZ64.append(contentsOf: [0x50, 0x4b, 6, 7] + le32(0) + le64(cz64Pos) + le32(1))
        concatZ64.append(contentsOf: zipRecord([0x50, 0x4b, 5, 6], le16(0), le16(0), le16(0xFFFF), le16(0xFFFF), le32(0xFFFFFFFF), le32(0xFFFFFFFF), le16(0)))
        let concatZ64Docx = dir.appendingPathComponent("concat-dual-cd-z64.docx")
        try concatZ64.write(to: concatZ64Docx)
        expect(validateQuickLookFile(concatZ64Docx.path) == .invalid, "SEC-10 Swift R7: standard 56B ZIP64 concat-shifted dual-CD returns .invalid")

        // R6-4: Conflicting single-disk and ZIP64 disk / diskEntries fields return .invalid
        let baseZ64 = z64Valid
        let mutSpecs: [(String, Int, [UInt8])] = [
            ("std disk=1", baseZ64.count - 18, le16(1)),
            ("std cdDisk=1", baseZ64.count - 16, le16(1)),
            ("std diskEntries=3", baseZ64.count - 14, le16(3)),
            ("z64 diskEntries=3", Int(z64Pos) + 24, le64(3)),
            ("z64 locator totalDisks=0", baseZ64.count - 26, le32(0)),
        ]
        for (idx, (label, off, patch)) in mutSpecs.enumerated() {
            var mut = baseZ64
            mut.replaceSubrange(off..<(off + patch.count), with: patch)
            let p = dir.appendingPathComponent("r6-4-mut-\(idx).docx")
            try mut.write(to: p)
            expect(validateQuickLookFile(p.path) == .invalid, "R6-4: \(label) returns .invalid")
        }
    }
    let doc = dir.appendingPathComponent("rtf.doc")
    try Data("{\\rtf1".utf8).write(to: doc)
    expect(validQuickLookFile(doc.path), "accepts RTF saved as doc")

    // R1/NEW-1: SlotSpec decodes logicalRoot independently from fileRoot and remote Markdown links confine to logicalRoot.
    let remoteSpecJson = """
    {"id":"v-rem","host":{"x":0,"y":0,"width":800,"height":600},"width":500,"height":400,"right":8,"bottom":8,"radius":12,
     "filePath":"/tmp/cache/remote-stage-1/local.md","fileRoot":"/tmp/cache/remote-stage-1",
     "logicalPath":"/srv/proj/docs/local.md","logicalRoot":"/srv/proj","isRemote":true}
    """
    let remoteSpec = try JSONDecoder().decode(SlotSpec.self, from: Data(remoteSpecJson.utf8))
    expect(remoteSpec.fileRoot == "/tmp/cache/remote-stage-1" && remoteSpec.logicalRoot == "/srv/proj", "R1: SlotSpec separates local staging fileRoot from remote logicalRoot")
    expect(
        confinedPreviewLink("./guide.md", document: remoteSpec.logicalPath!, root: remoteSpec.logicalRoot!, isRemote: true) == "/srv/proj/docs/guide.md",
        "accepts confined remote relative link"
    )
    expect(
        confinedPreviewLink("../CHANGELOG.md", document: remoteSpec.logicalPath!, root: remoteSpec.logicalRoot!, isRemote: true) == "/srv/proj/CHANGELOG.md",
        "accepts remote parent link inside root"
    )
    expect(
        confinedPreviewLink("../../etc/passwd", document: remoteSpec.logicalPath!, root: remoteSpec.logicalRoot!, isRemote: true) == nil,
        "rejects remote traversal escaping root"
    )
    expect(
        confinedPreviewLink("/tmp/cache/remote-stage-1/secret.md", document: remoteSpec.logicalPath!, root: remoteSpec.logicalRoot!, isRemote: true) == nil,
        "R1/NEW-1: rejects local staging path against remote logicalRoot"
    )
    expect(
        confinedPreviewLink("/etc/passwd", document: "/README.md", root: "/", isRemote: true) == nil,
        "rejects remote link when root is filesystem root"
    )
}

#endif
print("HerdrPreviewHost Swift tests passed (\(passed) assertions)")
