import AppKit

let slot = Slot(host: WindowBox(x: 40, y: 50, width: 960, height: 700), width: 352, height: 590, right: 118, bottom: 8, radius: 12, tab: "browser-tab", pane: "browser-pane", tabCapture: nil, dark: true, holes: nil)
let top: CGFloat = 1000
for display in [CGRect(x: 0, y: 0, width: 1500, height: 1000),
                CGRect(x: -1500, y: 70, width: 1500, height: 1100),
                CGRect(x: 200, y: 1000, width: 1800, height: 1200)] {
    let host = CGRect(x: display.minX + 40, y: top - display.maxY + 50, width: 960, height: 700)
    precondition(slot.matches(host, display: display, desktopTop: top))
    precondition(!slot.matches(host.offsetBy(dx: 100, dy: 0), display: display, desktopTop: top))
    precondition(slot.target(in: host, desktopTop: top) == CGRect(x: host.maxX - 470, y: top - host.maxY + 8, width: 352, height: 590))
}
precondition(slot.target(in: CGRect(x: 0, y: 0, width: 352, height: 300), desktopTop: top) == nil)

// WindowServer order is front to back, with bounds measured from the desktop's top left.
do {
    let display = CGRect(x: 0, y: 0, width: 1500, height: top)
    let frame = CGRect(x: 40, y: 50, width: 960, height: 700)
    let page = CGRect(x: 530, y: 152, width: 352, height: 590)
    let popover = CGRect(x: 800, y: 24, width: 310, height: 320)
    func window(_ id: Int, _ pid: pid_t, _ rect: CGRect, layer: Int = 0, alpha: Double = 1, onScreen: Bool = true) -> [String: Any] {
        [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: NSNumber(value: pid),
         kCGWindowBounds as String: rect.dictionaryRepresentation, kCGWindowLayer as String: layer,
         kCGWindowAlpha as String: alpha, kCGWindowIsOnscreen as String: onScreen]
    }
    func dock(_ windows: [[String: Any]], in target: Slot = slot) -> HostWindow? {
        target.hostWindow(pid: 10, panelPID: 20, panelID: 2, windows: windows, screens: [display])
    }
    let host = window(1, 10, frame), panel = window(2, 20, page), pop = window(3, 30, popover)
    let helper = window(4, 20, frame), dialog = window(5, 10, popover)
    precondition(browserPanelLevel == .normal && browserPanelLevel.rawValue == 0)
    precondition(dock([host])?.id == 1 && dock([host])?.needsOrder == true)
    precondition(dock([panel, host])?.needsOrder == false)
    precondition(dock([host, panel])?.needsOrder == true, "same host raised after a click")
    precondition(dock([helper, host, panel])?.needsOrder == true, "a second helper window is not the panel")
    precondition(dock([panel, helper, host])?.needsOrder == false)
    precondition(dock([panel, pop, host])?.needsOrder == true, "lower the panel under an interposed menu app")
    precondition(dock([pop, panel, host])?.needsOrder == false, "leave a correctly stacked popover alone")
    precondition(dock([pop, host, panel])?.needsOrder == true, "repair below the popover")
    precondition(dock([panel, host, pop])?.needsOrder == false)
    precondition(dock([panel, window(3, 30, frame), host])?.needsOrder == true, "same bounds, foreign PID")
    precondition(dock([panel, dialog, host]) == nil && dock([dialog, panel, host]) == nil)
    precondition(dock([panel, host, dialog])?.needsOrder == false)
    precondition(dock([panel, host, window(6, 10, frame)]) == nil, "ambiguous host")
    precondition(dock([panel, window(1, 10, frame, layer: 3)]) == nil)
    precondition(dock([panel, window(1, 10, frame, alpha: 0)]) == nil)
    precondition(dock([panel, window(1, 10, frame, onScreen: false)]) == nil)
    // The left display's top is 170 pt above the primary display in AppKit coordinates.
    let left = CGRect(x: -1500, y: 70, width: 1500, height: 1100)
    let offsetHost = window(1, 10, frame.offsetBy(dx: -1500, dy: -170))
    let offsetPanel = window(2, 20, page.offsetBy(dx: -1500, dy: -170))
    let corner = window(3, 30, CGRect(x: -970, y: -18, width: 4, height: 4))
    precondition(slot.hostWindow(pid: 10, panelPID: 20, panelID: 2, windows: [offsetPanel, corner, offsetHost],
                                 screens: [display, left])?.needsOrder == true)
    // WindowServer keeps these levels out of the normal-level ordering decision.
    for layer in [-1, 1, 3, 24, 25, 101, 1000] {
        let app = window(7, 30, popover, layer: layer)
        precondition(dock([panel, app, host])?.needsOrder == false, "only same-level windows can be interposed")
        precondition(dock([app, panel, host])?.needsOrder == false)
        precondition(dock([app, host, panel])?.needsOrder == true)
    }
    for pid: pid_t in [10, 30] {
        for ignored in [window(8, pid, popover, alpha: 0), window(8, pid, popover, onScreen: false),
                        window(8, pid, CGRect(x: 600, y: 250, width: 0, height: 20)),
                        window(8, pid, CGRect(x: 0, y: 0, width: 1500, height: 24)),
                        window(8, pid, CGRect(x: 50, y: 150, width: 200, height: 400))] {
            precondition(dock([panel, ignored, host])?.needsOrder == false)
        }
    }
    let full = Slot(host: WindowBox(x: 0, y: 0, width: 1500, height: top), width: 1400, height: 920,
                    right: 0, bottom: 0, radius: 0, tab: nil, pane: nil, tabCapture: nil, dark: true, holes: nil)
    let fullscreen = window(1, 10, display)
    precondition(dock([fullscreen, panel], in: full)?.needsOrder == true)
    precondition(dock([panel, pop, fullscreen], in: full)?.needsOrder == true)
    precondition(dock([pop, panel, fullscreen], in: full)?.needsOrder == false)
}

for (input, expected) in [("localhost:3000", "http://localhost:3000"), ("[::1]:9000", "http://[::1]:9000"),
                          ("example.com", "https://example.com"), ("HTTP://example.com", "HTTP://example.com")] {
    precondition(browserURL(input)?.absoluteString == expected)
}
for input in ["", "file:relative", "file://remote/a", "file:////remote/a", "file:///a%00", "data:text/html,test", "https://user:pwd@example.com", "bad address"] {
    precondition(browserURL(input) == nil)
}
precondition(browserURL("file:///private/tmp/a%20%23.htm")?.absoluteString == "file:///private/tmp/a%20%23.htm")
precondition(addressText(browserURL("file:///private/tmp/a%20%23.htm")) == "file:///private/tmp/a%20%23.htm")
// The address field searches Google for anything that isn't an address.
for (input, expected) in [
    ("searching some keyword", "https://www.google.com/search?q=searching%20some%20keyword"),
    ("  herdr  ", "https://www.google.com/search?q=herdr"), ("1.5", "https://www.google.com/search?q=1.5"),
    ("c++ tips", "https://www.google.com/search?q=c%2B%2B%20tips"), ("a&b=c", "https://www.google.com/search?q=a%26b%3Dc"),
    ("中文 搜尋", "https://www.google.com/search?q=%E4%B8%AD%E6%96%87%20%E6%90%9C%E5%B0%8B"),
    ("user@example.com", "https://www.google.com/search?q=user%40example.com"),
    ("javascript:alert(1)", "https://www.google.com/search?q=javascript%3Aalert%281%29"),
    ("example.com", "https://example.com"), ("docs.rs/serde?x=1", "https://docs.rs/serde?x=1"),
    ("localhost:3000", "http://localhost:3000"), ("app.localhost/x", "https://app.localhost/x"),
    ("127.0.0.1:8000/a", "http://127.0.0.1:8000/a"), ("192.168.1.10", "https://192.168.1.10"),
    ("devbox:8080", "https://devbox:8080"), ("[::1]:9000", "http://[::1]:9000"),
    ("HTTP://example.com", "HTTP://example.com"), ("see http://a.io now", "https://www.google.com/search?q=see%20http%3A%2F%2Fa.io%20now"),
    ("http://localhost:3000/a b", "http://localhost:3000/a%20b"),
] {
    precondition(addressFieldURL(input)?.absoluteString == expected, "\(input) -> \(addressFieldURL(input)?.absoluteString ?? "nil")")
}
for input in ["", "   ", "file:///private/tmp/a", "https://user:pwd@example.com", "ftp://example.com",
              "/Users/demo/Private/index.html", "~/private mockup.html", "./private.htm", "../report.html",
              "//host/local.html", "file://host/private.html", "file:relative", "file:///tmp/%00.html"] {
    precondition(addressFieldURL(input) == nil, input)
}

let scope = "/private/tmp/site", first = scope + "/index.html", second = scope + "/sub/second.htm"
precondition(allowsFileNavigation(to: second, from: first, within: scope))
precondition(allowsFileNavigation(to: first, from: second, within: scope))
precondition(!allowsFileNavigation(to: second, from: nil, within: scope))
precondition(!allowsFileNavigation(to: second, from: "/private/tmp/other/index.html", within: scope))
precondition(!allowsFileNavigation(to: "/private/tmp/site-other/second.htm", from: first, within: scope))
precondition(!allowsFileNavigation(to: "/private/tmp/parent.txt", from: first, within: scope))
precondition(!allowsFileNavigation(to: scope, from: first, within: scope))
precondition(allowsFileNavigation(to: first, from: nil, within: scope, requested: first))
precondition(!allowsFileNavigation(to: second, from: nil, within: scope, requested: first))

do {
    let fs = FileManager.default
    let temp = fs.temporaryDirectory.appendingPathComponent("browser-navigation-" + UUID().uuidString, isDirectory: true)
    let folder = temp.appendingPathComponent("site", isDirectory: true)
    try fs.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? fs.removeItem(at: temp) }
    let source = folder.appendingPathComponent("index #+ 測試.html")
    let sibling = folder.appendingPathComponent("sibling.htm")
    let outside = temp.appendingPathComponent("outside.htm")
    let symlink = folder.appendingPathComponent("symlink.htm")
    for file in [source, sibling, outside] { try Data().write(to: file) }
    try fs.createSymbolicLink(at: symlink, withDestinationURL: outside)
    let root = resolvedFileURL(folder)!
    let decorated = URL(string: source.absoluteString + "?mode=small%20screen#heading")!
    precondition(addressFieldURL(source.path) == source)
    precondition(addressFieldURL(addressText(decorated)) == decorated)
    precondition(addressFieldURL(addressText(decorated), from: sibling, within: root) == decorated)
    precondition(addressFieldURL(symlink.path) == nil)
    precondition(addressFieldURL(folder.path) == nil)
    let other = folder.appendingPathComponent("private.txt")
    try Data().write(to: other)
    precondition(addressFieldURL(other.path) == nil)
    precondition(addressFieldURL(other.absoluteString) == nil)
    precondition(addressFieldURL(addressText(source), from: source, within: root) == source)
    precondition(addressFieldURL(sibling.absoluteString, from: source, within: root) == sibling)
    precondition(addressFieldURL(outside.absoluteString, from: source, within: root) == nil)
    precondition(addressFieldURL(symlink.absoluteString, from: source, within: root) == nil)
    precondition(addressFieldURL(sibling.absoluteString, from: URL(string: "https://example.com"), within: root) == nil)
}

// slot.json: an older mod sends no pages and gets one unnamed page; a newer mod's active page must be in its list.
func report(_ json: String) -> Report { try! JSONDecoder().decode(Report.self, from: Data(json.utf8)) }
let legacy = report(#"{"slot":null,"time":1}"#).plan
precondition(legacy.pages == [PageSpec(id: "", url: nil)] && legacy.active == "")
let listed = report(#"{"slot":null,"time":1,"seq":3,"active":"b","pages":[{"id":"a","url":"http://localhost:5173/"},{"id":"b"}]}"#)
precondition(listed.seq == 3 && listed.plan.pages.map(\.id) == ["a", "b"] && listed.plan.active == "b")
precondition(report(#"{"active":"gone","pages":[{"id":"a"}]}"#).plan.active == nil)
precondition(report(#"{"active":null,"pages":[]}"#).plan.pages.isEmpty)

// The pool keeps the shown page and frees hidden pages, least recently shown first.
let pool = [PoolEntry(id: "a", live: true, lastShown: 10), PoolEntry(id: "b", live: true, lastShown: 40),
            PoolEntry(id: "c", live: true, lastShown: 20), PoolEntry(id: "d", live: true, lastShown: 30),
            PoolEntry(id: "e", live: true, lastShown: 50), PoolEntry(id: "f", live: false, lastShown: 5)]
precondition(evictions(pool, active: "e", cap: 4) == ["a"])
precondition(evictions(pool, active: "a", cap: 4) == ["c"])
precondition(evictions(pool, active: "a", cap: 2) == ["c", "d", "b"])
precondition(evictions(pool, active: nil, cap: 5).isEmpty)
precondition(evictions(pool, active: "a", cap: 0) == ["c", "d", "b", "e"])

// The selected New Page owns a live view, but only the background accepts clicks.
do {
    var page = PageState(url: nil, title: "", loading: false, live: true)
    let area = CGRect(x: 0, y: 0, width: 400, height: 260)
    let center = CGPoint(x: 200, y: 130)
    for point in [center, CGPoint(x: 10, y: 10), center] {
        let hidden = !page.showsWebView(selected: true, hasDocument: false)
        precondition(hidden && focusAddressOnClick(at: point, pageArea: area, webHidden: hidden))
        precondition(!focusAddressOnClick(at: CGPoint(x: 200, y: 270), pageArea: area, webHidden: hidden))
    }
    precondition(!page.showsWebView(selected: true, hasDocument: true), "idle without any URL stays blank")
    page.loading = true
    precondition(page.showsWebView(selected: true, hasDocument: false), "navigation can start before URL observation")
    page.url = "https://example.com/"
    precondition(!page.showsWebView(selected: false, hasDocument: false), "switch away during load")
    page.loading = false
    precondition(!page.showsWebView(selected: true, hasDocument: false), "failed first load retains only the retry URL")
    page.loading = true
    precondition(page.showsWebView(selected: true, hasDocument: false), "reload")
    page.loading = false
    precondition(page.showsWebView(selected: true, hasDocument: true), "loaded or failed with a previous document")
    precondition(!focusAddressOnClick(at: center, pageArea: area, webHidden: false))
    precondition(!page.showsWebView(selected: false, hasDocument: true), "background completion cannot cover New Page")
    page.live = false
    precondition(!page.showsWebView(selected: true, hasDocument: false), "evicted")
    precondition(!page.showsWebView(selected: true, hasDocument: true), "a document cannot revive an evicted view")
    page.live = true
    page.loading = true
    precondition(page.showsWebView(selected: true, hasDocument: false), "restore URL after eviction")
}

// The mod's list decides which pages exist; repeated IDs count once.
let change = reconcile([PageSpec(id: "a", url: nil), PageSpec(id: "c", url: "http://x/"), PageSpec(id: "c", url: nil)],
                       existing: ["a", "b", "z"])
precondition(change.add == [PageSpec(id: "c", url: "http://x/")] && change.remove == ["b", "z"])

// pages.json leaves out unknown URLs and sorts its keys so an unchanged report writes the same bytes.
let encoder = JSONEncoder()
encoder.outputFormatting = [.sortedKeys]
let pagesJSON = String(decoding: try! encoder.encode(PagesReport(ack: 7, run: "r1", pages: [
    "b": PageState(url: nil, title: "", loading: false, live: false),
    "a": PageState(url: "http://localhost:5173/", title: "Vite", loading: true, live: true, icon: "cache/i.png")],
    opened: [Opened(n: 1, url: "https://vitejs.dev/", opener: "a")])), as: UTF8.self)
precondition(pagesJSON == #"{"ack":7,"opened":[{"n":1,"opener":"a","url":"https:\/\/vitejs.dev\/"}],"pages":{"a":{"icon":"cache\/i.png","live":true,"loading":true,"title":"Vite","url":"http:\/\/localhost:5173\/"},"b":{"live":false,"loading":false,"title":""}},"run":"r1"}"#)
// While the page has the keyboard, pages.json says so; otherwise it leaves `key` out.
let keyedJSON = String(decoding: try! encoder.encode(PagesReport(ack: nil, run: "r1", pages: [:], opened: [], key: true)), as: UTF8.self)
precondition(keyedJSON == #"{"key":true,"opened":[],"pages":{},"run":"r1"}"#)

// New-window requests are numbered for this launch and only the latest are kept.
var opens: [Opened] = []
for i in 1...25 { opens = appendOpened(opens, url: "http://x/\(i)", opener: "a") }
precondition(opens.count == 20 && opens.first?.n == 6 && opens.last?.n == 25 && opens.last?.url == "http://x/25")
precondition(report(#"{"focus":1765400000123}"#).focus == 1765400000123)
// A helper whose controller stopped writing slot.json quits after two minutes of uptime.
precondition(!controllerGone(freshAt: 100, now: 210))
precondition(controllerGone(freshAt: 100, now: 221))
// Notifications cut the page window where they cross it, in its bottom-left coordinates.
let withHoles = try! JSONDecoder().decode(Slot.self, from: Data(#"""
{"host":{"x":0,"y":0,"width":1280,"height":821},"width":637,"height":672,"right":375.5,"bottom":15.5,"radius":12,
 "holes":[{"x":900,"y":700,"width":352,"height":72,"radius":36},{"x":1000,"y":20,"width":100,"height":40,"radius":8}]}
"""#.utf8))
let cut = withHoles.localHoles(windowWidth: 1280, windowHeight: 821)
precondition(cut.count == 1, "only holes that cross the page window count")
precondition(cut[0].0 == CGRect(x: 900 - 267.5, y: 805.5 - 772, width: 352, height: 72) && cut[0].1 == 36)
precondition(try! JSONDecoder().decode(Slot.self, from: Data(#"{"host":{"x":0,"y":0,"width":1,"height":1},"width":1,"height":1,"right":0,"bottom":0,"radius":0}"#.utf8)).localHoles(windowWidth: 1, windowHeight: 1).isEmpty)

let tabs = "echo-tabs", toast = "echo-toast"
precondition(browserOverlays([], tabCapture: false) == .clear)
precondition(browserOverlays([toast], tabCapture: false) == .clear)
precondition(browserOverlays([tabs, toast], tabCapture: false) == .unmarkedTabs)
precondition(browserOverlays([tabs, toast], tabCapture: true) == .clear)
precondition(browserOverlays([tabs, tabs, toast], tabCapture: true) == .blocking)
precondition(browserOverlays([tabs, "picker"], tabCapture: true) == .blocking)
precondition(!keepDuringStatusFailure(lastSuccess: nil, now: 101))
precondition(keepDuringStatusFailure(lastSuccess: 100, now: 100.59))
precondition(!keepDuringStatusFailure(lastSuccess: 100, now: 100.61))
precondition(ToolbarButton().acceptsFirstMouse(for: nil))
precondition(processUID(getpid()) == getuid())
for (wasKey, dragging, foreground, restore) in [
    (false, false, false, false), (false, false, true, false),
    (false, true, false, false),  (false, true, true, false),
    (true, false, false, false),  (true, false, true, true),
    (true, true, false, false),   (true, true, true, false),
] {
    precondition(shouldRestoreHostOnHide(wasKey: wasKey, paneDragActive: dragging, hostForeground: foreground) == restore)
}
do {
    let home = "/tmp/browser-verify-" + UUID().uuidString
    let app = URL(fileURLWithPath: home + "/cache/echo-files/HerdrPreviewHost.app", isDirectory: true)
    try FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: home) }
    func verified(_ url: URL?, id: String? = "com.github.cdownsimon.echo.preview-host", uid: uid_t? = getuid()) -> Bool {
        isVerifiedPreviewHost(bundleIdentifier: id, bundleURL: url, uid: uid, home: home)
    }
    precondition(verified(app))
    precondition(verified(URL(fileURLWithPath: "/private" + app.path, isDirectory: true)))
    precondition(!verified(URL(fileURLWithPath: home + "-other/cache/echo-files/HerdrPreviewHost.app")))
    precondition(!verified(app, id: "other") && !verified(app, uid: getuid() + 1))
    precondition(!verified(nil) && !verified(app, uid: nil) && !verified(app, id: nil))
}
do {
    let host = CGRect(x: -1500, y: -120, width: 1400, height: 800)
    let panel = CGRect(x: -960, y: 340, width: 400, height: 660)
    func repair(_ x: CGFloat, _ y: CGFloat) -> Bool {
        shouldRepairOrderOnClick(mouseAppKit: CGPoint(x: x, y: y), hostFrameCG: host, panelFrameAppKit: panel, desktopTop: top)
    }
    precondition(repair(-1100, 500) && repair(-520, 500), "split content on either side")
    precondition(!repair(-1350, 500) && !repair(-220, 500), "sidebar and inspector")
    precondition(!repair(-1100, 1042) && !repair(-740, 700), "chrome and panel")
    precondition(repair(-740, 1000) && repair(-1100, 1041), "legacy pane headers")
    precondition(!repair(-1510, 500) && !repair(-1000, 300), "outside host")

    let bottom = CGRect(x: -960, y: 520, width: 400, height: 240)
    let open = ChromeInsets(top: 100, left: 300, right: 250, inspectorHeader: 45)
    let closed = ChromeInsets(top: 100, left: 0, right: 0)
    func measured(_ x: CGFloat, _ y: CGFloat, _ chrome: ChromeInsets) -> Bool {
        shouldRepairOrderOnClick(mouseAppKit: CGPoint(x: x, y: y), hostFrameCG: host, panelFrameAppKit: bottom,
                                 desktopTop: top, zoom: 1.25, chrome: chrome)
    }
    precondition(!measured(-1201, 600, open) && measured(-1200, 600, open), "measured sidebar")
    precondition(measured(-1500, 600, closed) && measured(-101, 995, closed), "collapsed sides")
    precondition(!measured(-350, 975, open) && measured(-350, 974, open) && measured(-351, 975, open), "inspector header only")
    precondition(!measured(-200, 970, ChromeInsets(top: 100, left: 0, right: 250)), "default header scales with zoom")
    precondition(measured(-700, 760, open) && measured(-700, 910, open), "pane header and upper terminal")
    precondition(!measured(-700, 1020, open) && !measured(-700, 600, open) && !measured(-100, 600, closed))
    func header(_ x: CGFloat, _ y: CGFloat, _ chrome: ChromeInsets = open) -> Bool {
        isPaneHeaderPoint(mouseAppKit: CGPoint(x: x, y: y), hostFrameCG: host, panelFrameAppKit: bottom,
                          desktopTop: top, zoom: 1.25, chrome: chrome)
    }
    precondition(header(-972.5, 805) && header(-547.5, 760) && !header(-973, 805) && !header(-700, 806), "own header")
    precondition(header(-1200, 975) && !header(-1200, 974) && !header(-1200, 1020), "top sibling header")
    precondition(header(-700, 470) && !header(-700, 469) && !header(-700, 520), "lower header excludes panel")
    precondition(!header(-1201, 980) && !header(-350, 980) && header(-1500, 980, closed), "side panels")
    precondition(!header(-1501, 980, closed) && !header(-700, 900), "outside host or between headers")
}
do {
    func command(_ key: String, _ mods: NSEvent.ModifierFlags, _ name: String, hide: Bool = true, code: UInt16 = 0,
                 direction: String? = nil) {
        guard case let .host(actual, args, hidePanel) = browserShortcut(key: key, keyCode: code, mods: mods) else {
            preconditionFailure("missing shortcut \(key)")
        }
        precondition(name == actual && hide == hidePanel && args["direction"] as? String == direction, name)
    }
    let chrome = "echo-chrome.", spaces = "echo-spaces.", tabs = "echo-tabs."
    for (index, name) in ["hide-inspector", "show-files", "show-source-control", "show-browser"].enumerated() {
        command(String(index), [.option, .command], chrome + name, hide: false)
    }
    command("b", .command, chrome + "toggle-sidebar", hide: false)
    command("i", [.option, .command], chrome + "toggle-inspector", hide: false)
    command("t", [.option, .shift, .command], chrome + "toggle-reduce-transparency", hide: false)
    command("d", .command, "pane.split", hide: false, direction: "right")
    command("d", [.shift, .command], "pane.split", hide: false, direction: "down")
    command("", [.shift, .command], "pane.zoom", hide: false, code: 36)
    command("t", .command, tabs + "new-tab")
    command(",", .command, "app.settings")
    command("l", [.command, .shift], tabs + "open-layouts")
    command("o", [.command, .shift], tabs + "open-mentioned")
    command("/", .command, tabs + "open-keybinds")
    command("?", [.command, .shift], tabs + "open-keybinds")
    command("[", [.command, .option], spaces + "previous-space")
    command("]", [.command, .option], spaces + "next-space")
    for i in 1...9 { command(String(i), .control, spaces + "select-space:\(i)") }
    precondition(browserShortcut(key: "0", keyCode: 0, mods: .control) == nil)
    guard case .edit("redo:") = browserShortcut(key: "z", keyCode: 0, mods: [.command, .shift]) else { fatalError("redo") }
}
let zoomed = report(#"{"slot":{"host":{"x":0,"y":0,"width":960,"height":640},"width":400,"height":320,"right":6,"bottom":6,"radius":15,"zoom":1.25}}"#)
precondition(zoomed.slot?.zoom == 1.25 && slot.zoom == nil && zoomed.slot?.chrome == nil)
let measured = report(#"{"slot":{"host":{"x":0,"y":0,"width":960,"height":640},"width":400,"height":320,"right":6,"bottom":6,"radius":15,"chrome":{"top":97.5,"left":0,"right":300,"inspectorHeader":50}}}"#)
precondition(measured.slot?.chrome == ChromeInsets(top: 97.5, left: 0, right: 300, inspectorHeader: 50))
let snapshot = PagesReport(ack: nil, run: "r1", pages: [:], opened: [], standin: "cache/standin-a.png", standinPage: "a")
let snapshotJSON = try JSONSerialization.jsonObject(with: encoder.encode(snapshot)) as! [String: Any]
precondition(snapshotJSON["standin"] as? String == snapshot.standin && snapshotJSON["standinPage"] as? String == "a")
precondition(snapshotJSON["standinFull"] == nil && snapshotJSON["standinWidth"] == nil && snapshotJSON["standinHeight"] == nil)
do {
    let fs = FileManager.default
    let session = fs.temporaryDirectory.appendingPathComponent("herdr-browser." + UUID().uuidString)
    try fs.createDirectory(at: session, withIntermediateDirectories: false)
    defer { try? fs.removeItem(at: session) }
    for name in ["pid", "slot.json", "pages.json"] { try Data().write(to: session.appendingPathComponent(name)) }
    precondition(!hostExited(nil) && !hostExited(getpid()))
    cleanSession(session, retired: hostExited(getpid()))
    precondition(!fs.fileExists(atPath: session.path + "/pid") && fs.fileExists(atPath: session.path + "/slot.json"))
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/true")
    try child.run()
    child.waitUntilExit()
    precondition(hostExited(child.processIdentifier))
    cleanSession(session, retired: hostExited(child.processIdentifier))
    precondition(!fs.fileExists(atPath: session.path))
    let me = NSRunningApplication.current
    precondition(!isForegroundAllowed(frontmost: me, hostPID: getpid() + 1, home: session.path, allowSelf: false))
    precondition(isForegroundAllowed(frontmost: me, hostPID: getpid() + 1, home: session.path, allowSelf: true))
}
print("native tests passed")
