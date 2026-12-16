import AppKit

final class ToolbarButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

func processUID(_ pid: pid_t) -> uid_t? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard Darwin.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return info.pbi_uid
}

func isVerifiedPreviewHost(bundleIdentifier: String?, bundleURL: URL?, uid: uid_t?, home: String, currentUID: uid_t = getuid()) -> Bool {
    guard bundleIdentifier == "com.github.cdownsimon.echo.preview-host", uid == currentUID, let bundleURL else { return false }
    let expected = URL(fileURLWithPath: home).appendingPathComponent("cache/echo-files/HerdrPreviewHost.app")
    return bundleURL.resolvingSymlinksInPath().standardizedFileURL == expected.resolvingSymlinksInPath().standardizedFileURL
}

func isForegroundAllowed(frontmost: NSRunningApplication?, hostPID: pid_t, home: String, allowSelf: Bool = false) -> Bool {
    guard let frontmost else { return false }
    if frontmost.processIdentifier == hostPID { return true }
    if allowSelf && frontmost.processIdentifier == getpid() { return true }
    return isVerifiedPreviewHost(bundleIdentifier: frontmost.bundleIdentifier, bundleURL: frontmost.bundleURL,
                                 uid: processUID(frontmost.processIdentifier), home: home)
}

func shouldRestoreHostOnHide(wasKey: Bool, paneDragActive: Bool, hostForeground: Bool) -> Bool {
    wasKey && !paneDragActive && hostForeground
}

enum BrowserShortcut {
    case edit(String)
    case host(String, args: [String: Any] = [:], hidePanel: Bool = true)
}

func browserShortcut(key: String, keyCode: UInt16, mods: NSEvent.ModifierFlags) -> BrowserShortcut? {
    let tabs = "echo-tabs.", chrome = "echo-chrome.", spaces = "echo-spaces."
    if mods == .command {
        let editing = ["a": "selectAll:", "c": "copy:", "v": "paste:", "x": "cut:", "z": "undo:"]
        if let action = editing[key] { return .edit(action) }
        if let index = Int(key), (1...9).contains(index) { return .host("tab.select", args: ["index": index]) }
        switch key {
        case "b": return .host(chrome + "toggle-sidebar", hidePanel: false)
        case "d": return .host("pane.split", args: ["direction": "right"], hidePanel: false)
        case "t": return .host(tabs + "new-tab")
        case "w": return .host(tabs + "request-close")
        case "p": return .host(tabs + "open-search")
        case "/": return .host(tabs + "open-keybinds")
        case ",": return .host("app.settings")
        default: return nil
        }
    }
    if mods == [.command, .shift] {
        if keyCode == 36 { return .host("pane.zoom", hidePanel: false) }
        switch key {
        case "z": return .edit("redo:")
        case "d": return .host("pane.split", args: ["direction": "down"], hidePanel: false)
        case "p": return .host(tabs + "open-palette")
        case "l": return .host(tabs + "open-layouts")
        case "o": return .host(tabs + "open-mentioned")
        case "/", "?": return .host(tabs + "open-keybinds")
        case "]", "}": return .host("tab.next")
        case "[", "{": return .host("tab.prev")
        default: return nil
        }
    }
    if mods == [.command, .option] {
        if key == "[" { return .host(spaces + "previous-space") }
        if key == "]" { return .host(spaces + "next-space") }
        let inspectors = ["0": "hide-inspector", "1": "show-files", "2": "show-source-control", "3": "show-browser", "i": "toggle-inspector"]
        if let action = inspectors[key] { return .host(chrome + action, hidePanel: false) }
    }
    if mods == [.command, .option, .shift], key == "t" { return .host(chrome + "toggle-reduce-transparency", hidePanel: false) }
    if mods == .control, let index = Int(key), (1...9).contains(index) { return .host(spaces + "select-space:\(index)") }
    if keyCode == 48, mods == .control { return .host("tab.next") }
    if keyCode == 48, mods == [.control, .shift] { return .host("tab.prev") }
    return nil
}

struct HostReply {
    let pid: pid_t
    let content: [String: Any]
}

// Herdr's own CLI protocol: one JSON line each way over the app home's Unix socket.
// LOCAL_PEERPID binds the panel to this instance, including an isolated test app.
func hostRequest(_ home: String, _ command: [String: Any], timeoutMicros: Int32 = 1_000_000) -> HostReply? {
    var address = sockaddr_un()
    let path = Array((home + "/herdr-app.sock").utf8CString)
    guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.map { UInt8(bitPattern: $0) }) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var receiveTimeout = timeval(tv_sec: Int(timeoutMicros / 1_000_000), tv_usec: timeoutMicros % 1_000_000)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &receiveTimeout, socklen_t(MemoryLayout.size(ofValue: receiveTimeout)))
    let connected = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    var pid: pid_t = 0, len = socklen_t(MemoryLayout<pid_t>.size)
    guard connected == 0, getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) == 0,
          var bytes = try? JSONSerialization.data(withJSONObject: command) else { return nil }
    bytes.append(10)
    guard bytes.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == bytes.count else { return nil }
    var data = Data(), buf = [UInt8](repeating: 0, count: 8192)
    while data.count < 1024 * 1024 {
        let count = Darwin.read(fd, &buf, buf.count)
        guard count > 0 else { return nil }
        data.append(contentsOf: buf.prefix(count))
        if data.last == 10 { break }
    }
    guard let content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    return HostReply(pid: pid, content: content)
}

struct WindowBox: Decodable, Equatable { let x, y, width, height: CGFloat }

// Share Herdr's level so ordering directly above it leaves other apps in front.
let browserPanelLevel = NSWindow.Level.normal

struct HostWindow {
    let id: Int
    let frame, target: CGRect
    let needsOrder: Bool
}

func focusAddressOnClick(at point: CGPoint, pageArea: CGRect, webHidden: Bool) -> Bool {
    webHidden && pageArea.contains(point)
}

struct ChromeInsets: Decodable, Equatable {
    let top, left, right: CGFloat
    var inspectorHeader: CGFloat? = nil
}

func shouldRepairOrderOnClick(mouseAppKit point: CGPoint, hostFrameCG frame: CGRect, panelFrameAppKit panel: CGRect,
                              desktopTop: CGFloat, zoom: CGFloat = 1, chrome: ChromeInsets? = nil) -> Bool {
    let host = CGRect(x: frame.minX, y: desktopTop - frame.maxY, width: frame.width, height: frame.height)
    let workspaceTop = host.maxY - (chrome?.top ?? 78 * zoom)
    guard host.contains(point), !panel.contains(point), point.y < workspaceTop else { return false }
    if let chrome {
        if chrome.left > 0 && point.x < host.minX + chrome.left { return false }
        if chrome.right > 0 && point.x >= host.maxX - chrome.right {
            return point.y < workspaceTop - (chrome.inspectorHeader ?? 40 * zoom)
        }
    } else {
        // Older controllers omit the side widths.
        if point.x < panel.minX && panel.minX > host.minX + 100 * zoom { return point.x >= host.minX + 254 * zoom }
        if point.x >= panel.maxX { return point.x < host.maxX - 362 * zoom }
    }
    return true
}

func isPaneHeaderPoint(mouseAppKit point: CGPoint, hostFrameCG frame: CGRect, panelFrameAppKit panel: CGRect,
                       desktopTop: CGFloat, zoom: CGFloat = 1, chrome: ChromeInsets? = nil) -> Bool {
    let host = CGRect(x: frame.minX, y: desktopTop - frame.maxY, width: frame.width, height: frame.height)
    let workspaceTop = host.maxY - (chrome?.top ?? 78 * zoom)
    let left = chrome?.left ?? min(254 * zoom, panel.minX - host.minX)
    let right = chrome?.right ?? min(362 * zoom, host.maxX - panel.maxX)
    guard host.contains(point), !panel.contains(point), point.y < workspaceTop,
          point.x >= host.minX + left, point.x < host.maxX - right else { return false }
    let ownHeader = point.y >= panel.maxY && point.y <= panel.maxY + 36 * zoom &&
                    point.x >= panel.minX - 10 * zoom && point.x <= panel.maxX + 10 * zoom
    return ownHeader || point.y >= workspaceTop - 36 * zoom ||
           (point.y <= panel.minY && point.y >= panel.minY - 40 * zoom)
}

/// A notification over the page, in window px from the window's top left.
struct Hole: Decodable, Equatable { let x, y, width, height, radius: CGFloat }
struct Slot: Decodable, Equatable {
    let host: WindowBox
    let width, height, right, bottom, radius: CGFloat
    let tab: String?
    let pane: String?
    let tabCapture: Bool?
    let dark: Bool?
    let holes: [Hole]?
    var zoom: CGFloat? = nil
    var chrome: ChromeInsets? = nil
    var surface: String? = nil

    var paneColor: NSColor {
        guard let surface, surface.count == 7, surface.first == "#", let rgb = UInt32(surface.dropFirst(), radix: 16) else {
            return .windowBackgroundColor
        }
        return NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                       blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }

    /// The holes that cross the page window, in its own coordinates (origin at its bottom left, as
    /// AppKit layers use), clipped to it.
    func localHoles(windowWidth: CGFloat, windowHeight: CGFloat) -> [(CGRect, CGFloat)] {
        let panel = CGRect(x: windowWidth - right - width, y: windowHeight - bottom - height, width: width, height: height)
        return (holes ?? []).compactMap { hole in
            let box = CGRect(x: hole.x, y: hole.y, width: hole.width, height: hole.height)
            guard box.intersects(panel) else { return nil }
            let local = CGRect(x: box.minX - panel.minX, y: panel.maxY - box.maxY, width: box.width, height: box.height)
            return (local, min(hole.radius, min(box.width, box.height) / 2))
        }
    }

    func target(in frame: CGRect, desktopTop: CGFloat) -> CGRect? {
        guard width >= 120, height >= 90, right >= 0, bottom >= 0,
              width + right <= frame.width + 1, height + bottom <= frame.height + 1 else { return nil }
        return CGRect(x: frame.maxX - right - width, y: desktopTop - frame.maxY + bottom, width: width, height: height)
    }

    // GPUI window bounds are relative to the window's display. Core Graphics
    // gives desktop coordinates relative to the primary display's top left.
    func matches(_ frame: CGRect, display: CGRect, desktopTop: CGFloat) -> Bool {
        abs(frame.width - host.width) <= 2 && abs(frame.height - host.height) <= 2 &&
        abs(frame.minX - display.minX - host.x) <= 2 &&
        abs(frame.minY - (desktopTop - display.maxY) - host.y) <= 2
    }

    // Front to back. Higher levels (including menu bar chrome) already sit above both windows.
    func hostWindow(pid: pid_t, panelPID: pid_t, panelID: Int, windows: [[String: Any]], screens: [CGRect]) -> HostWindow? {
        guard let top = screens.first?.maxY else { return nil }
        var panelAbove = false
        var dialogs: [CGRect] = [], between: [CGRect] = []
        var hostWindow: HostWindow?
        for w in windows {
            guard w[kCGWindowLayer as String] as? Int == browserPanelLevel.rawValue,
                  let owner = w[kCGWindowOwnerPID as String] as? pid_t,
                  hostWindow == nil || owner == pid,
                  w[kCGWindowIsOnscreen as String] as? Bool != false,
                  (w[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let id = w[kCGWindowNumber as String] as? Int,
                  let bounds = w[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary), !frame.isEmpty
            else { continue }
            if owner == panelPID {
                if id == panelID { panelAbove = true }
            } else if owner != pid {
                if panelAbove { between.append(frame) }
            } else if screens.contains(where: { matches(frame, display: $0, desktopTop: top) }) {
                guard hostWindow == nil, let target = target(in: frame, desktopTop: top) else { return nil }
                let page = CGRect(x: target.minX, y: top - target.maxY, width: width, height: height)
                guard !dialogs.contains(where: { $0.intersects(page) }) else { return nil }
                // An app can insert a popover between us and Herdr without becoming frontmost.
                let needsOrder = !panelAbove || between.contains { $0.intersects(page) }
                hostWindow = HostWindow(id: id, frame: frame, target: target, needsOrder: needsOrder)
            } else {
                dialogs.append(frame)
            }
        }
        return hostWindow
    }
}

enum BrowserOverlays {
    case clear, unmarkedTabs, blocking
}

/// A lone tabs overlay can be the drag capture while its token is reaching the slot.
func browserOverlays(_ overlays: [String], tabCapture: Bool) -> BrowserOverlays {
    let others = overlays.filter { $0 != "echo-toast" }
    if others.isEmpty { return .clear }
    if others == ["echo-tabs"] { return tabCapture ? .clear : .unmarkedTabs }
    return .blocking
}

func keepDuringStatusFailure(lastSuccess: TimeInterval?, now: TimeInterval) -> Bool {
    lastSuccess.map { now - $0 < 0.6 } ?? false
}

func browserURL(_ text: String) -> URL? {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !value.contains(where: { $0.isWhitespace }) else { return nil }
    if value.lowercased().hasPrefix("file:") {
        guard let url = URL(string: value), localFilePath(url) != nil else { return nil }
        return url
    }
    let local = value.lowercased().range(of: #"^(localhost|127\.\d+\.\d+\.\d+|\[::1\])([:/?#]|$)"#, options: .regularExpression) != nil
    let candidate = value.contains("://") ? value : (local ? "http://" : "https://") + value
    guard let url = URL(string: candidate), ["http", "https"].contains(url.scheme?.lowercased()),
          url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
    return url
}

func localFilePath(_ url: URL) -> String? {
    guard url.absoluteString.lowercased().hasPrefix("file:///"),
          let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
          let path = parts.percentEncodedPath.removingPercentEncoding,
          path.hasPrefix("/"), !path.hasPrefix("//"),
          !path.contains("\\"), !path.unicodeScalars.contains(where: { $0.value < 32 }) else { return nil }
    return path
}

func resolvedFileURL(_ url: URL) -> URL? {
    guard let path = localFilePath(url), let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    return URL(fileURLWithPath: String(cString: resolved))
}

func addressText(_ url: URL?) -> String {
    url?.absoluteString ?? ""
}

/// The helper can initiate a load or restore a history entry. Links need a local source too.
func allowsFileNavigation(to target: String, from source: String?, within folder: String, requested: String? = nil) -> Bool {
    let prefix = folder == "/" ? folder : folder + "/"
    return target != folder && target.hasPrefix(prefix)
        && (requested == target || (source?.hasPrefix(prefix) == true && source != folder))
}

func looksLikeFile(_ value: String) -> Bool {
    value.lowercased().hasPrefix("file:") || ["/", "~/", "./", "../", "\\"].contains(where: value.hasPrefix)
}

/// A user can start a local page with a readable HTML file, never a directory or an escaping symlink.
func htmlFolder(_ url: URL) -> URL? {
    guard ["htm", "html"].contains(url.pathExtension.lowercased()),
          let target = resolvedFileURL(url), ["htm", "html"].contains(target.pathExtension.lowercased()),
          (try? target.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
          FileManager.default.isReadableFile(atPath: target.path),
          let folder = resolvedFileURL(url.deletingLastPathComponent()), folder.path != "/",
          allowsFileNavigation(to: target.path, from: nil, within: folder.path, requested: target.path) else { return nil }
    return folder
}

/// Classify local input before search, even when it is malformed or the file is missing.
func addressFieldURL(_ text: String, from source: URL? = nil, within folder: URL? = nil) -> URL? {
    let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return nil }
    if looksLikeFile(value) {
        let url: URL
        if value.lowercased().hasPrefix("file:") {
            guard let parsed = browserURL(value.replacingOccurrences(of: " ", with: "%20")) else { return nil }
            url = parsed
        } else {
            guard (value.hasPrefix("/") && !value.hasPrefix("//")) || value.hasPrefix("~/") else { return nil }
            url = URL(fileURLWithPath: (value as NSString).expandingTildeInPath)
        }
        guard let folder else { return htmlFolder(url) == nil ? nil : url }
        guard let source, let origin = resolvedFileURL(source), let target = resolvedFileURL(url), !target.hasDirectoryPath,
              allowsFileNavigation(to: target.path, from: origin.path, within: folder.path) else { return nil }
        return url
    }
    if value.lowercased().hasPrefix("http://") || value.lowercased().hasPrefix("https://") {
        return browserURL(value.replacingOccurrences(of: " ", with: "%20"))
    }
    if value.contains("://"), !value.contains(where: { $0.isWhitespace }) { return browserURL(value) }
    if looksLikeAddress(value), let url = browserURL(value) { return url }
    return searchURL(value)
}

/// One word naming a host: localhost, an IP address, `name:port`, or dotted labels ending in a
/// name of letters (`example.com`, `docs.rs/serde`). Words, numbers like `1.5` and `herdr` are searches.
func looksLikeAddress(_ value: String) -> Bool {
    guard !value.contains(where: { $0.isWhitespace }) else { return false }
    let host = value.lowercased().split(maxSplits: 1, whereSeparator: { "/?#".contains($0) }).first.map(String.init) ?? ""
    if host.hasPrefix("[") { return true }
    let parts = host.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let name = String(parts.first ?? "")
    if parts.count == 2, !(parts[1].allSatisfy(\.isASCII) && parts[1].allSatisfy(\.isNumber) && !parts[1].isEmpty) { return false }
    if name == "localhost" || name.hasSuffix(".localhost") { return true }
    if name.range(of: #"^\d{1,3}(\.\d{1,3}){3}$"#, options: .regularExpression) != nil { return true }
    if parts.count == 2, !name.isEmpty, name.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) { return true }
    let labels = name.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2, labels.allSatisfy({ !$0.isEmpty }), let last = labels.last else { return false }
    return last.count >= 2 && last.allSatisfy { $0.isASCII && $0.isLetter }
}

/// A Google search for the text, every character outside the unreserved ASCII set percent-encoded
/// (so `c++` stays `c++`, not `c  `).
func searchURL(_ query: String) -> URL? {
    let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    guard let q = query.addingPercentEncoding(withAllowedCharacters: unreserved) else { return nil }
    return URL(string: "https://www.google.com/search?q=" + q)
}
