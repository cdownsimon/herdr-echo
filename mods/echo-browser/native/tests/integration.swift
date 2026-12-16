// From the mod directory on an unlocked Mac:
// swiftc -D BROWSER_INTEGRATION -target arm64-apple-macos13.0 native/{Host,Pool,main,tests/integration}.swift -o /tmp/browser-integration && /tmp/browser-integration
import AppKit
import Network
import WebKit

private struct Failure: Error { let reason: String }

private func check(_ condition: Bool, _ reason: String) throws {
    if !condition { throw Failure(reason: reason) }
}

private func wait(_ reason: String, until ready: () -> Bool) throws {
    let end = Date(timeIntervalSinceNow: 5)
    while !ready() {
        try check(Date() < end, reason)
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.005))
    }
}

private func visibleWindows() -> [[String: Any]] {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return rows.filter { ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0 && $0[kCGWindowLayer as String] as? Int == 0 }
}

// A separate process owns both the window and the socket, just as LOCAL_PEERPID requires.
private func runHost(_ home: String) throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let expected = CGRect(x: 80, y: 80, width: 960, height: 340)
    var frame = expected
    frame.origin.y = NSScreen.screens[0].frame.maxY - expected.maxY
    let host = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    host.level = .normal
    host.hidesOnDeactivate = false
    host.animationBehavior = .none
    // A translucent host lets the test control when callbacks run, even when it covers the panel.
    host.isOpaque = false
    host.backgroundColor = NSColor.darkGray.withAlphaComponent(0.95)
    host.orderFrontRegardless()
    // Wait out any initial resize. A changed frame deliberately invalidates the previous approval.
    try wait("test host did not settle") {
        guard let row = visibleWindows().first(where: { $0[kCGWindowNumber as String] as? Int == host.windowNumber }),
              let bounds = row[kCGWindowBounds as String] as? [String: Any] else { return false }
        return CGRect(dictionaryRepresentation: bounds as CFDictionary) == expected
    }

    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let path = (home + "/herdr-app.sock").utf8CString
    try check(path.count <= MemoryLayout.size(ofValue: address.sun_path), "socket path too long")
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.map { UInt8(bitPattern: $0) }) }
    let bound = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    try check(bound == 0 && listen(listener, 16) == 0, "listen")
    var pending: Int32 = -1
    print(host.windowNumber)
    while let command = readLine() {
        switch command {
        case "move", "restore":
            host.setFrameOrigin(CGPoint(x: command == "move" ? 132 : 80, y: frame.minY))
            try wait("move host") {
                guard let row = visibleWindows().first(where: { $0[kCGWindowNumber as String] as? Int == host.windowNumber }),
                      let bounds = row[kCGWindowBounds as String] as? [String: Any] else { return false }
                return CGRect(dictionaryRepresentation: bounds as CFDictionary)?.minX == host.frame.minX
            }
        case "hold", Browser.keyboardToHerdr, Browser.keyboardOff:
            alarm(5)
            var handoffs: [String] = []
            while pending < 0 {
                let fd = accept(listener, nil, nil)
                try check(fd >= 0, "accept")
                var bytes = [UInt8](repeating: 0, count: 1024)
                let count = Darwin.read(fd, &bytes, bytes.count)
                guard count > 0 else { Darwin.close(fd); continue }
                let request = try JSONSerialization.jsonObject(with: Data(bytes.prefix(count))) as? [String: Any]
                if request?["status"] as? Bool == true { pending = fd; break }
                Darwin.close(fd)
                guard let name = request?["do"] as? String else { continue }
                if name == "end-keyboard-check" { break }
                if name == Browser.keyboardToHerdr || name == Browser.keyboardOff { handoffs.append(name) }
            }
            alarm(0)
            if command == "hold" { try check(pending >= 0, "missing status request") }
            else { try check(pending < 0 && handoffs == [command], "expected \(command), got \(handoffs)") }
        case "reply", "tabs", "drop":
            if command != "drop" {
                let overlays = command == "tabs" ? "\"echo-tabs\"" : ""
                let status = Data("{\"layout\":\"echo\",\"tab\":\"test\",\"overlays\":[\(overlays)]}\n".utf8)
                let count = status.withUnsafeBytes { Darwin.write(pending, $0.baseAddress, $0.count) }
                try check(count == status.count, "status reply timed out")
            }
            Darwin.close(pending)
            pending = -1
        case "opaque":
            host.isOpaque = true
            host.backgroundColor = .darkGray
            host.display()
        default:
            let panelID = Int(command)!
            host.order(.above, relativeTo: panelID)
            try wait("raise host") {
                let ids = visibleWindows().compactMap { $0[kCGWindowNumber as String] as? Int }
                return ids.filter { $0 == host.windowNumber || $0 == panelID } == [host.windowNumber, panelID]
            }
        }
        print("ok")
    }
}

// Order behind the panel so no occlusion notification can repair the stack before status completes.
private func popover(above hostID: Int) throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let frame = CGRect(x: 720, y: NSScreen.screens[0].frame.maxY - 300, width: 140, height: 100)
    let pop = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    pop.level = .normal
    pop.hidesOnDeactivate = false
    pop.animationBehavior = .none
    print(pop.windowNumber)
    while let command = readLine() {
        if command == "show" { pop.order(.above, relativeTo: hostID) } else { pop.orderOut(nil) }
        try wait("popover \(command)") {
            visibleWindows().contains { $0[kCGWindowNumber as String] as? Int == pop.windowNumber } == (command == "show")
        }
        print("ok")
    }
}

private func peer(_ argument: String) throws -> (id: Int, pid: pid_t, send: (String) throws -> Void, close: () -> Void) {
    let child = Process(), input = Pipe(), output = Pipe()
    child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    child.arguments = [argument]
    child.standardInput = input
    child.standardOutput = output
    try child.run()
    func close() { input.fileHandleForWriting.closeFile(); child.waitUntilExit() }
    func receive() -> String {
        var line = Data()
        while let byte = output.fileHandleForReading.readData(ofLength: 1).first, byte != 10 { line.append(byte) }
        return String(decoding: line, as: UTF8.self)
    }
    func send(_ command: String) throws {
        try input.fileHandleForWriting.write(contentsOf: Data((command + "\n").utf8))
        try check(receive() == "ok", "fixture failed: \(command)")
    }
    guard let id = Int(receive()) else { close(); throw Failure(reason: "missing fixture window") }
    return (id, child.processIdentifier, send, close)
}

func runBrowserIntegration() throws {
    setbuf(stdout, nil)
    if CommandLine.arguments.count == 2 {
        let argument = CommandLine.arguments[1]
        if let id = Int(argument) { return try popover(above: id) }
        return try runHost(argument)
    }
    let root = URL(fileURLWithPath: "/private/tmp/herdr-browser." + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? FileManager.default.removeItem(at: root) }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let host = try peer(root.path)
    defer { host.close() }
    let menu = try peer(String(host.id))
    defer { menu.close() }
    // dockState for a 432 x 244 pane with the inspector hidden, plus the original integral control.
    func writeReport(zoom: Double = 1, inset: Double = 11.5, tab: String = "test", pane: String = "one",
                     focusPage: Bool? = nil, chrome: [String: Double]? = nil) throws {
        let gutter = 6 * zoom
        var slot: [String: Any] = ["host": ["x": 80, "y": 80, "width": 960, "height": 340], "zoom": zoom,
                                   "width": 432 - 2 * gutter, "height": 244 - 2 * gutter,
                                   "right": inset + (chrome?["right"] ?? 0), "bottom": inset,
                                   "radius": 18 * zoom - gutter, "tab": tab, "pane": pane, "surface": "#17181d"]
        slot["chrome"] = chrome
        var report: [String: Any] = ["time": Date().timeIntervalSince1970 * 1000, "slot": slot,
                                     "active": focusPage == nil ? "blank" : "stop",
                                     "pages": ["blank", "fail", "stop"].map { ["id": $0] }]
        if let focusPage { report[focusPage ? "pageFocus" : "focus"] = 1 }
        try JSONSerialization.data(withJSONObject: report).write(to: root.appendingPathComponent("slot.json"), options: .atomic)
    }
    try Data(#"{"pages":[]}"#.utf8).write(to: root.appendingPathComponent("slot.json"))
    // Exercise both foreground states without activating another app on the user's desktop.
    var foreground = host.pid
    let browser = Browser(session: root, home: root.path) { NSRunningApplication(processIdentifier: foreground) }
    var activations: [pid_t] = []
    browser.activateHost = { activations.append($0) }
    let panel = browser.panel
    var mouseHandler: ((NSEvent) -> Void)?, dragEndHandler: ((NSEvent) -> Void)?
    var pressed = false
    browser.leftMousePressed = { pressed }
    browser.monitorOutsideClicks = { mask, handler in
        if mask == [.leftMouseDown, .leftMouseDragged, .leftMouseUp] { mouseHandler = handler }
        if mask == .leftMouseUp { dragEndHandler = handler }
        return nil
    }
    func mouse(_ type: NSEvent.EventType, at point: CGPoint, drop: Bool = false) throws {
        guard let handler = drop ? dragEndHandler : mouseHandler else { throw Failure(reason: "missing mouse monitor") }
        browser.mouseLocation = { point }
        handler(NSEvent.mouseEvent(with: type, location: .zero, modifierFlags: [], timestamp: 0,
                                   windowNumber: host.id, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
    }
    func outsideClick(chrome: Bool = false) throws {
        try mouse(.leftMouseDown, at: CGPoint(x: 525, y: NSScreen.screens[0].frame.maxY - (chrome ? 100 : 260)))
    }
    browser.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
    defer { browser.hide(); browser.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification)) }
    try check(browser.timer?.timeInterval == 0.15 && !browser.polling, "hidden timer")
    browser.timer?.fireDate = .distantFuture
    try writeReport(inset: 22)
    try wait("directory watcher missed atomic slot replacement") { browser.polling }
    try check(browser.timer?.timeInterval == 0.016, "active timer")
    browser.stopMonitoring() // Control each status reply below.
    let panelID = panel.windowNumber
    func stack() -> [Int] {
        visibleWindows().compactMap { $0[kCGWindowNumber as String] as? Int }.filter { $0 == host.id || $0 == panelID || $0 == menu.id }
    }
    func finish(_ response: String = "reply") throws {
        try host.send("hold")
        try host.send(response)
        try wait("status \(response)") { !browser.polling }
    }
    func approve() throws {
        browser.updateDock()
        try finish()
        try wait("fresh approval") { panel.isVisible && stack() == [panelID, host.id] }
    }
    func interpose() throws {
        try menu.send("show")
        try check(stack() == [panelID, menu.id, host.id], "popover not interposed")
    }
    func checkHandoff(_ expected: String) throws {
        // A marker on the same serial queue lets the fixture reject duplicate or conflicting commands.
        browser.hostCommand("end-keyboard-check", args: [:])
        try host.send(expected)
    }
    try finish()
    for (label, zoom, inset) in [("integral control", 1.0, 22.0), ("100%", 1.0, 11.5),
                                 ("125%", 1.25, 14.375), ("150%", 1.5, 17.25)] {
        try writeReport(zoom: zoom, inset: inset)
        try approve()
        let web = browser.content.subviews.compactMap { $0 as? WKWebView }.first
        try check(web?.pageZoom == CGFloat(zoom) && browser.field.font?.pointSize == CGFloat(12 * zoom), "native zoom at \(label)")
        try check(panel.frame == panel.backingAlignedRect(panel.frame, options: .alignAllEdgesNearest) &&
                  browser.chrome.frame.width == browser.content.bounds.width && web?.frame == browser.pageArea.frame,
                  "unaligned panel or stale layout at \(label)")
        try interpose()
        try outsideClick()
        try check(browser.polling, "outside callback did not request status")
        try host.send("hold")
        try wait("repair before the first reply") { stack() == [menu.id, panelID, host.id] || !browser.polling }
        try check(browser.polling, "outside click waited for a new reply at \(label)")
        try host.send("reply")
        try wait("status after click") { !browser.polling }
        try menu.send("hide")
        for response in ["reply", "drop"] {
            browser.updateDock()
            try host.send("hold")
            try host.send(String(panelID))
            try check(stack() == [host.id, panelID], "fixture did not raise host")
            try outsideClick()
            try wait("repair before \(response)") { stack() == [panelID, host.id] || !browser.polling }
            try check(browser.polling && panel.isVisible, "repair waited for status")
            try interpose()
            try host.send(response)
            try wait("stack on \(response)") { !browser.polling && stack() == [menu.id, panelID, host.id] }
            try menu.send("hide")
        }
        print("passed held, clear and dropped status ordering at \(label)")
    }

    // Raise after mouse-down, while the status response is held.
    try approve()
    try outsideClick()
    try host.send(String(panelID))
    try wait("delayed raise was not repaired") { stack() == [panelID, host.id] }
    try finish()

    // A chrome click cancels the burst and invalidates even an already in-flight clear status.
    try outsideClick()
    try host.send("hold")
    try outsideClick(chrome: true)
    try host.send(String(panelID))
    browser.windowStackChanged()
    try host.send("reply")
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
    try check(browser.polling && stack() == [host.id, panelID], "chrome click reused pre-click approval")
    try finish("drop")
    try check(stack() == [host.id, panelID], "dropped chrome status raised stale panel")
    try approve()
    print("passed atomic slot wake, adaptive polling, delayed host raise and chrome guard")

    func closeSlot() throws {
        let report: [String: Any] = ["time": Date().timeIntervalSince1970 * 1000, "slot": NSNull(), "pages": []]
        try JSONSerialization.data(withJSONObject: report).write(to: root.appendingPathComponent("slot.json"), options: .atomic)
        let current = browser.currentReport()
        try check(current != nil && browser.dockSlot(current) == nil, "closed slot still dockable")
    }
    // Let the click repairs run after the slot closes but before the controller update is handled.
    try outsideClick()
    try host.send("hold")
    try closeSlot()
    try host.send(String(panelID))
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
    try check(browser.polling && stack() == [host.id, panelID], "repair raised panel for a closed slot")
    try host.send("reply")
    try wait("late status for closed slot") { !browser.polling }
    try check(!panel.isVisible && stack() == [host.id], "late approval reopened closed slot")

    try writeReport()
    try approve()
    panel.makeKey()
    try check(panel.isVisible && panel.isKeyWindow, "expected key panel before close")
    activations.removeAll()
    try outsideClick()
    try host.send("hold")
    let repairs = browser.orderRepairItems
    try check(!repairs.isEmpty && repairs.allSatisfy { !$0.isCancelled }, "missing pending click repairs")
    try closeSlot()
    browser.updateDock()
    try check(browser.orderRepairItems.isEmpty && repairs.allSatisfy(\.isCancelled), "hide left repairs pending")
    try check(!panel.isVisible && activations == [host.pid], "key close did not restore host exactly once")
    try host.send("reply")
    try wait("status after hide") { !browser.polling }
    try check(stack() == [host.id] && activations == [host.pid], "late approval reopened or reactivated closed panel")
    try checkHandoff(Browser.keyboardToHerdr)

    try writeReport()
    try approve()
    activations.removeAll()
    try check(panel.isVisible && !panel.isKeyWindow, "expected visible non-key panel")
    browser.hide()
    try check(activations.isEmpty, "non-key hide activated host")
    try approve()
    panel.makeKey()
    try check(panel.isKeyWindow, "expected key panel before foreground change")
    foreground = menu.pid
    browser.hide()
    try check(!panel.isVisible && activations.isEmpty, "hide stole focus from another app")
    try checkHandoff(Browser.keyboardOff)
    foreground = host.pid
    print("passed key, non-key and foreign foreground handoff, repair cancellation and late closed-slot status")

    try writeReport(chrome: ["top": 78, "left": 0, "right": 220, "inspectorHeader": 40])
    try approve()
    let header = CGPoint(x: panel.frame.midX, y: panel.frame.maxY + 4)
    let inside = CGPoint(x: header.x, y: header.y - 8)
    for missedRelease in [false, true] {
        pressed = true
        dragEndHandler = nil
        panel.makeKey()
        try check(panel.isKeyWindow, "expected key panel before pane drag")
        try mouse(.leftMouseDown, at: header)
        try mouse(.leftMouseDragged, at: CGPoint(x: header.x, y: header.y - 7))
        try check(panel.isVisible && dragEndHandler == nil, "header jitter hid panel")
        try mouse(.leftMouseDragged, at: inside)
        try check(!panel.isVisible && dragEndHandler != nil, "header drag did not yield to drop overlay")
        try check(activations.isEmpty, "pane drag activated host")
        try finish() // Even the pending clear reply must leave the panel hidden.
        browser.updateDock()
        try check(!panel.isVisible && !browser.polling && stack() == [host.id], "redocked mid-drag")
        pressed = false
        if missedRelease { browser.updateDock() }
        else { try mouse(.leftMouseUp, at: inside, drop: true) }
        try finish()
        try check(panel.isVisible && stack() == [panelID, host.id], "panel missing after drop")
    }
    for x: CGFloat in [85, 995] {
        try mouse(.leftMouseUp, at: inside)
        try check(!browser.polling, "release inside panel counted as a chrome click")
        try host.send(String(panelID))
        try mouse(.leftMouseDown, at: CGPoint(x: x, y: panel.frame.midY))
        try wait("post-drag repair at x=\(x)") { stack() == [panelID, host.id] || !browser.polling }
        try check(browser.polling, "click at x=\(x) waited for reply (frame \(panel.frame), stack \(stack()))")
        try finish()
    }
    try writeReport(zoom: 1.5, inset: 17.25)
    try approve()
    print("passed pane drag threshold, hidden status, release, missed release and post-drag click repair")

    browser.updateDock()
    try host.send("hold")
    try host.send("move")
    browser.updateDock()
    try check(!panel.isVisible, "panel spilled outside moving host while awaiting status")
    try host.send("reply")
    try wait("status during drag") { !browser.polling }
    try host.send("restore")
    browser.updateDock()
    try finish()
    try check(!panel.isVisible, "panel reappeared during settle")
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.13))
    try approve()
    print("passed live host drag and redock")

    let origin = panel.frame.origin
    panel.setFrameOrigin(CGPoint(x: origin.x + 2, y: origin.y))
    try check(panel.frame.origin != origin, "fixture did not move panel")
    try interpose()
    try outsideClick()
    try finish("drop")
    try check(stack() == [panelID, menu.id, host.id], "reused approval after panel moved")
    try menu.send("hide")
    try approve()
    browser.updateDock()
    try finish("tabs")
    try interpose()
    try outsideClick()
    try finish("drop")
    try check(stack() == [panelID, menu.id, host.id], "ignored pending tabs overlay or hid too early")
    try menu.send("hide")
    try approve()
    Thread.sleep(forTimeInterval: 0.62)
    try outsideClick()
    try check(!panel.isVisible, "reused expired approval")
    try finish("drop")

    for changeTab in [true, false] {
        try writeReport()
        try approve()
        if changeTab { try writeReport(tab: "other") }
        try interpose()
        try outsideClick()
        if changeTab {
            try check(stack() == [panelID, menu.id, host.id], "reused approval across tabs")
        } else {
            try writeReport(pane: "other")
        }
        try finish("drop")
        try check(!panel.isVisible && stack() == [menu.id, host.id], "obsolete tab or pane remained after drop")
        try menu.send("hide")
    }
    try writeReport()
    try approve()
    try host.send("opaque")
    try host.send(String(panelID))
    try check(stack() == [host.id, panelID], "opaque host did not cover panel")
    // A locked desktop can report the panel as occluded even before the host is raised.
    if !panel.occlusionState.contains(.visible) {
        panel.delegate?.windowDidChangeOcclusionState?(Notification(name: NSWindow.didChangeOcclusionStateNotification, object: panel))
    }
    try wait("occlusion callback did not repair") { browser.polling && stack() == [panelID, host.id] }
    try finish()
    foreground = menu.pid
    try outsideClick()
    try check(!panel.isVisible, "kept panel after host lost foreground")
    foreground = host.pid
    try outsideClick()
    try check(!panel.isVisible && !browser.polling, "revived a hidden panel")
    print("passed callbacks, moved panel, pending tabs, expiry, tab/pane, foreground and visibility guards")
    try approve()
    try checkPages(browser, requestFocus: { page in
        try writeReport(focusPage: page)
        browser.updateDock()
    }, reply: { try finish() })
    print("passed focus round trip, explicit focus and non-key guard")

    activations.removeAll()
    panel.makeKey()
    try check(panel.isKeyWindow, "expected key panel before close shortcut")
    let close = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
                                 windowNumber: panelID, context: nil, characters: "w", charactersIgnoringModifiers: "w",
                                 isARepeat: false, keyCode: 13)!
    try check(browser.shortcut(close) && !panel.isVisible && activations == [host.pid], "close shortcut must activate once")
    print("passed single activation on close shortcut")
}

private func checkPages(_ browser: Browser, requestFocus: (Bool) throws -> Void, reply: () throws -> Void) throws {
    let panel = browser.panel
    let pages = ["blank", "fail", "stop"].map { PageSpec(id: $0, url: nil) }
    func select(_ id: String) {
        browser.apply(Report(slot: nil, time: nil, seq: nil, active: id, pages: pages, focus: nil, pageFocus: nil))
    }
    func view(_ id: String) -> WKWebView {
        browser.content.subviews.compactMap { $0 as? WKWebView }.first { browser.page(for: $0)?.id == id }!
    }
    func report() -> [String: Any]? {
        guard let data = try? Data(contentsOf: browser.session.appendingPathComponent("pages.json")) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    func snapshot(_ id: String, after previous: String? = nil) throws -> String {
        let size = browser.content.bounds.size, scale = panel.backingScaleFactor
        try wait("full-panel snapshot for \(id)") {
            guard let json = report(), let path = json["standin"] as? String,
                  let chrome = json["standinChrome"] as? [String: Any] else { return false }
            return path != previous && json["standinPage"] as? String == id && json["standinFull"] as? Bool == true &&
                   chrome["height"] as? CGFloat == browser.chrome.frame.height &&
                   chrome["findOpen"] as? Bool == !browser.findBar.isHidden &&
                   chrome["noticeVisible"] as? Bool == !browser.notice.isHidden &&
                   chrome["webVisible"] as? Bool == !view(id).isHidden &&
                   (json["standinReplacedAt"] as? Int ?? 0) > 0 &&
                   json["standinWidth"] as? Int == Int(size.width.rounded()) &&
                   json["standinHeight"] as? Int == Int(size.height.rounded())
        }
        guard let path = report()?["standin"] as? String,
              let png = NSBitmapImageRep(data: try Data(contentsOf: browser.session.appendingPathComponent(path))) else {
            throw Failure(reason: "missing PNG for \(id)")
        }
        try check(png.pixelsWide == Int((size.width * scale).rounded()) &&
                  png.pixelsHigh == Int((size.height * scale).rounded()) && png.hasAlpha, "backing size or alpha")
        func alpha(_ x: CGFloat, _ y: CGFloat) -> CGFloat {
            png.colorAt(x: Int(x * scale), y: png.pixelsHigh - 1 - Int(y * scale))!.alphaComponent
        }
        let background = png.colorAt(x: Int(scale), y: Int(scale))!
        func hasInk(_ view: NSView) -> Bool {
            let frame = view.convert(view.bounds, to: browser.content)
            for y in stride(from: frame.minY, to: frame.maxY, by: 1) {
                for x in stride(from: frame.minX, to: frame.maxX, by: 1) {
                    if png.colorAt(x: Int(x * scale), y: png.pixelsHigh - 1 - Int(y * scale)) != background { return true }
                }
            }
            return false
        }
        try check(browser.content.layer?.backgroundColor?.alpha == 1 && alpha(1, browser.chrome.frame.midY) == 1 &&
                  hasInk(browser.back) && hasInk(browser.openFile) && hasInk(browser.field) &&
                  hasInk(browser.forward) && hasInk(browser.reload), "missing controls or cached text can bleed through on \(id)")
        let page = browser.pageArea.frame
        if id == "blank" {
            try check(alpha(1, 1) == 0 && alpha(page.midX, 10) == 1 && hasInk(browser.notice), "blank page background or notice")
        } else {
            try check(alpha(1, 1) == 0 && alpha(size.width - 2, 1) == 0 &&
                      alpha(1, page.maxY - 2) == 1 && alpha(size.width - 2, page.maxY - 2) == 1 &&
                      alpha(page.midX, page.midY) == 1, "webpage must have only bottom corners rounded")
            if !browser.findBar.isHidden {
                try check(alpha(1, browser.findBar.frame.midY) == 1 && hasInk(browser.findField), "missing Find bar or wrong page origin")
            }
        }
        return path
    }
    func editing() -> Bool { browser.field.currentEditor() != nil && panel.firstResponder === browser.field.currentEditor() }
    let blank = view("blank")
    let blankPath = try snapshot("blank")
    try check(!browser.reload.isEnabled && blank.uiDelegate === browser, "blank toolbar and UI delegate")
    try check(blank.layer?.maskedCorners == [.layerMinXMinYCorner, .layerMaxXMinYCorner], "web top corners")
    panel.makeKey()
    panel.makeFirstResponder(nil)
    for point in [CGPoint(x: 35, y: 40), CGPoint(x: 210, y: 98)] {
        let click = NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: 0,
                                       windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
        panel.sendEvent(click)
        try check(blank.isHidden && !browser.notice.isHidden && editing(), "blank click lost editor or revealed WebKit")
    }

    let params = NWParameters.tcp
    params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    let server = try NWListener(using: params)
    var held: NWConnection?, ready = false
    server.newConnectionHandler = { connection in
        connection.start(queue: .main)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, _ in
            let request = String(decoding: data ?? Data(), as: UTF8.self)
            if !ready && request.hasPrefix("GET /stop ") { held = connection; return }
            guard ready else { connection.cancel(); return }
            let body = request.hasPrefix("GET /notitle ") ? "Untitled" : "<title>Ready</title>OK OK"
            let html = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n" + body
            connection.send(content: Data(html.utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
    server.start(queue: .main)
    defer { held?.cancel(); server.cancel() }
    try wait("loopback server") { server.port != nil }
    for id in ["fail", "stop"] {
        select(id)
        let web = view(id)
        ready = false
        browser.field.stringValue = "http://127.0.0.1:\(server.port!)/\(id)"
        browser.navigate()
        if id == "stop" {
            try wait("first request reached server") { held != nil }
            browser.reloadPage()
        }
        try wait("first \(id) finished") { !web.isLoading && web.url == nil && (id == "stop" || browser.page(for: web)?.message != nil) }
        try check(web.isHidden && browser.page(for: web)?.url != nil, "missing retry URL")
        try check(browser.reload.isEnabled, "retry disabled")
        select("blank")
        ready = true
        select(id)
        try wait("retry on reselect: \(id)") { web.title == "Ready" && !web.isLoading && !web.isHidden }
        try check(view(id) === web, "retry replaced live view")
    }
    print("passed blank clicks and failed/stopped first-load retries")
    let loaded = view("stop")
    let firstStandin = try snapshot("stop")
    let image = browser.session.appendingPathComponent(firstStandin)
    try check(firstStandin.hasPrefix("cache/echo-browser/standin-stop-") &&
              firstStandin.hasSuffix(".png"), "invalid PNG path")
    let mode = try FileManager.default.attributesOfItem(atPath: image.path)[.posixPermissions] as? Int
    try check(mode == 0o600, "snapshot must be owner-only")
    panel.makeFirstResponder(loaded)
    try check(panel.isKeyWindow, "AppKit did not grant key focus. Run on an unlocked desktop.")
    try check(panel.firstResponder === loaded, "initial document focus")
    func shortcut(_ key: String, _ mods: NSEvent.ModifierFlags, code: UInt16 = 0) throws {
        let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: mods, timestamp: 0,
                                     windowNumber: panel.windowNumber, context: nil, characters: key,
                                     charactersIgnoringModifiers: key, isARepeat: false, keyCode: code)!
        try check(browser.shortcut(event), "shortcut \(key) not handled")
    }
    try shortcut("1", [.command, .option])
    try check(panel.isVisible && browser.dockSlot(browser.currentReport()) != nil, "inspector suppressed dock")
    try shortcut("l", .command)
    let editor = browser.field.currentEditor() as! NSTextView
    editor.string = "not submitted"
    try check(browser.control(browser.field, textView: editor, doCommandBy: #selector(NSResponder.cancelOperation(_:))),
              "address Escape not handled")
    try check(browser.field.stringValue == addressText(loaded.url) && panel.firstResponder === loaded, "address Escape")
    try shortcut("f", .command)
    try check(!browser.findBar.isHidden && browser.findField.currentEditor() != nil, "Find field focus")
    let withFind = try snapshot("stop", after: firstStandin)
    try check(FileManager.default.fileExists(atPath: image.path), "previous generation removed before decode")
    browser.findField.stringValue = "OK"
    try shortcut("g", .command)
    try shortcut("g", [.command, .shift])
    try shortcut("\r", [], code: 36)
    try shortcut("\r", .shift, code: 36)
    try shortcut("", [], code: 53)
    try check(browser.findBar.isHidden && panel.firstResponder === loaded, "Find Escape")
    try check(Page(id: "../../unsafe", url: nil, fileFolder: nil).nextStandinPath() == nil, "unsafe stand-in path")
    let withoutFind = try snapshot("stop", after: withFind)
    try wait("retained underlay did not expire") { !FileManager.default.fileExists(atPath: image.path) }
    print("passed opaque full-panel PNGs, blank notice, Find, corners and delayed cleanup")
    loaded.evaluateJavaScript("window.open('/child', '_blank'); true")
    try wait("window.open did not reach pages.json") { (report()?["opened"] as? [[String: Any]])?.first?["opener"] as? String == "stop" }
    let opened = report()?["opened"] as? [[String: Any]]
    try check(opened?.count == 1 && (opened?.first?["url"] as? String)?.hasSuffix("/child") == true, "duplicate or wrong popup")
    func dialog(_ script: String, _ response: NSApplication.ModalResponse, _ expected: String) throws {
        var result: String?
        loaded.evaluateJavaScript(script) { value, _ in result = value as? String }
        try wait("sheet for \(script)") { panel.attachedSheet != nil }
        panel.endSheet(panel.attachedSheet!, returnCode: response)
        try wait("completion for \(script)") { result == expected && panel.attachedSheet == nil }
        try check(panel.isKeyWindow && panel.firstResponder === loaded, "lost document focus after \(script)")
    }
    try dialog("alert('Test'); 'done'", .alertFirstButtonReturn, "done")
    try dialog("String(confirm('Continue?'))", .alertSecondButtonReturn, "false")
    try dialog("prompt('Input', 'initial')", .alertFirstButtonReturn, "initial")
    try dialog("String(prompt('Input'))", .alertSecondButtonReturn, "null")
    print("passed JavaScript alert, confirm, prompt and cancellation")
    browser.page(for: loaded)?.icon = "stale.png"
    loaded.load(URLRequest(url: URL(string: "http://127.0.0.1:\(server.port!)/notitle")!))
    try wait("untitled navigation") { loaded.url?.path == "/notitle" && !loaded.isLoading && browser.page(for: loaded)?.title == "" }
    try check(browser.page(for: loaded)?.icon == nil, "retained previous favicon")
    let next = try snapshot("stop", after: withoutFind)
    try check(!FileManager.default.fileExists(atPath: browser.session.appendingPathComponent(withoutFind).path),
              "previous document snapshot not cleaned up")
    print("passed toolbar, inspector, address Escape, Find, snapshot, window.open and untitled navigation")
    select("blank")
    try check(editing() && blank.isHidden, "document to blank")
    select("stop")
    try check(!loaded.isHidden && panel.firstResponder === loaded, "blank to document")
    for page in [false, true] {
        panel.makeFirstResponder(loaded)
        select("blank")
        try check(editing(), "missing outgoing editor")
        try requestFocus(page)
        try check(!loaded.isHidden && panel.firstResponder !== loaded, "premature transfer before explicit focus reply")
        try reply()
        try check(page ? panel.firstResponder === loaded : editing(), "wrong responder after explicit focus reply")
    }
    panel.resignKey()
    select("blank")
    try check(!panel.isKeyWindow && !editing(), "stole focus from host")
    let previous = try snapshot("blank", after: blankPath)
    browser.field.stringValue = "Draft address"
    browser.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: browser.field))
    let current = try snapshot("blank", after: previous)
    try check(report()?["standinPrevious"] as? String == previous, "wrong retained snapshot")
    let blankPage = browser.page(for: blank)!
    try check(blankPage.retainedStandins.contains(previous), "missing retained blank page")
    browser.apply(Report(slot: nil, time: nil, seq: nil, active: nil, pages: [], focus: nil, pageFocus: nil))
    try check(blankPage.retainedStandins.isEmpty && blankPage.standin == nil && blankPage.standinSize == nil &&
              blankPage.standinMetadata == nil,
              "close retained stand-in metadata")
    try wait("closed page left its snapshot") {
        [previous, current, next].allSatisfy { !FileManager.default.fileExists(atPath: browser.session.appendingPathComponent($0).path) }
    }
    let folder = browser.session.appendingPathComponent("site", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    let local = folder.appendingPathComponent("index.html")
    let sibling = folder.appendingPathComponent("next.html")
    let escape = folder.appendingPathComponent("outside.html")
    let outside = browser.session.appendingPathComponent("outside.html")
    try Data("<title>Local</title>".utf8).write(to: local)
    try Data("<title>Next</title>".utf8).write(to: sibling)
    try Data("<title>Outside</title>".utf8).write(to: outside)
    try FileManager.default.createSymbolicLink(at: escape, withDestinationURL: outside)
    browser.apply(Report(slot: nil, time: nil, seq: nil, active: "file", pages: [PageSpec(id: "file", url: local.absoluteString)],
                         focus: nil, pageFocus: nil))
    let file = view("file")
    try wait("local fixture") { file.title == "Local" && !file.isLoading }
    file.evaluateJavaScript("window.open('next.html'); true")
    try wait("same-folder popup") { file.title == "Next" && !file.isLoading }
    var attemptsDone = false
    file.evaluateJavaScript("window.open('outside.html'); window.open('data:text/html,test'); true") { _, _ in attemptsDone = true }
    try wait("local popup policy") { attemptsDone }
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
    try check(file.url == sibling && (report()?["opened"] as? [[String: Any]])?.count == 1, "popup escaped file scope")
    print("passed same-folder popup and blocked symlink and data URLs")

    select("blank")
    let draft = view("blank")
    let hint = try snapshot("blank")
    let hintChrome = report()?["standinChrome"] as? [String: Any]
    func rejectFile() throws {
        browser.field.stringValue = escape.path
        browser.navigate()
        try check(draft.url == nil && !draft.isLoading && browser.notice.stringValue.contains("⌘O") &&
                  !browser.notice.isHidden && !browser.reload.isEnabled, "invalid local input became a search or lost guidance")
    }
    try rejectFile()
    _ = try snapshot("blank", after: hint)
    let errorChrome = report()?["standinChrome"] as? [String: Any]
    try check(hintChrome?["noticeID"] as? String != errorChrome?["noticeID"] as? String, "hint and error share snapshot identity")
    browser.field.stringValue = "editing"
    browser.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: browser.field))
    try check(browser.notice.stringValue == Browser.emptyNotice, "stale error while editing")
    try rejectFile()
    panel.makeKey()
    panel.makeFirstResponder(browser.field)
    let draftEditor = browser.field.currentEditor() as! NSTextView
    try check(browser.control(browser.field, textView: draftEditor, doCommandBy: #selector(NSResponder.cancelOperation(_:))) &&
              browser.field.stringValue.isEmpty && browser.notice.stringValue == Browser.emptyNotice, "stale error after Escape")
    try rejectFile()
    select("fail")
    select("blank")
    try check(browser.notice.stringValue == Browser.emptyNotice, "stale error after page switch")
    try shortcut("o", .command)
    try wait("Open Local File sheet") { panel.attachedSheet is NSOpenPanel }
    (panel.attachedSheet as? NSOpenPanel)?.cancel(nil)
    try wait("file picker cancellation") { panel.attachedSheet == nil && editing() }
    try check(draft.url == nil && browser.field.stringValue.isEmpty, "picker cancellation navigated")
    let decorated = URL(string: local.absoluteString + "?mode=compact#heading")!
    let address = browser.field.currentEditor() as! NSTextView
    address.string = decorated.absoluteString
    address.insertNewline(nil)
    try wait("pasted local URL on New Page") { draft.title == "Local" && !draft.isLoading && !draft.isHidden }
    try check(draft.url == decorated && browser.field.stringValue == decorated.absoluteString &&
              browser.page(for: draft)?.fileFolder == resolvedFileURL(folder), "lost URL or folder")
    browser.field.stringValue = "http://127.0.0.1:\(server.port!)/notitle"
    browser.navigate()
    try wait("navigate away from local page") { draft.url?.scheme == "http" && !draft.isLoading && draft.canGoBack }
    browser.goBack()
    try wait("Back from web to file") { draft.url == decorated && !draft.isLoading && draft.canGoForward }
    browser.goForward()
    try wait("Forward to web") { draft.url?.scheme == "http" && !draft.isLoading }
    try FileManager.default.removeItem(at: local)
    browser.goBack()
    try wait("reported unavailable history entry") { !browser.notice.isHidden && browser.notice.stringValue.contains("no longer available") }
    try check(draft.url?.scheme == "http", "unavailable history entry replaced web page")
    print("passed local address entry, isolated file access, error dismissal, query, fragment and web history")
}
