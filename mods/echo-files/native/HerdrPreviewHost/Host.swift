import AppKit
import AVFoundation
import PDFKit
import CoreGraphics
import Foundation

struct HostReply {
    let pid: pid_t
    let content: [String: Any]
}

/// Direct client for Herdr's Unix socket protocol (`herdr-app.sock`), one JSON line each way.
/// `LOCAL_PEERPID` binds strictly to the owning Herdr.app instance (including isolated test homes).
func hostRequest(_ home: String, _ command: [String: Any], timeoutMicros: Int32 = 1_000_000) -> HostReply? {
    var address = sockaddr_un()
    let path = Array((home + "/herdr-app.sock").utf8CString)
    guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { dst in
        dst.copyBytes(from: path.map { UInt8(bitPattern: $0) })
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var receiveTimeout = timeval(tv_sec: Int(timeoutMicros / 1_000_000), tv_usec: timeoutMicros % 1_000_000)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &receiveTimeout, socklen_t(MemoryLayout.size(ofValue: receiveTimeout)))
    let connected = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var pid: pid_t = 0
    var len = socklen_t(MemoryLayout<pid_t>.size)
    guard connected == 0,
          getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) == 0,
          var bytes = try? JSONSerialization.data(withJSONObject: command) else { return nil }
    bytes.append(10)
    guard bytes.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == bytes.count else { return nil }
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 8192)
    while data.count < 1024 * 1024 {
        let count = Darwin.read(fd, &buf, buf.count)
        guard count > 0 else { return nil }
        data.append(contentsOf: buf.prefix(count))
        if data.last == 10 { break }
    }
    guard let content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    return HostReply(pid: pid, content: content)
}

struct WindowBox: Decodable, Equatable {
    let x, y, width, height: CGFloat
}

/// A floating notification cutout in window coordinates from the window's top-left.
struct Hole: Decodable, Equatable {
    let x, y, width, height, radius: CGFloat
}

struct SlotCommand: Decodable, Equatable {
    let seq: Int
    let name: String
    let str: String?
    let num: Double?
    let flag: Bool?
    let docId: String?
    let viewerEpoch: Int?
}

struct SlotSpec: Decodable, Equatable {
    let id: String
    let pane: String?
    let tab: String?
    let host: WindowBox
    let width, height, right, bottom, radius: CGFloat
    let label: String?
    let kind: String?
    let filePath: String?
    let fileRoot: String?
    let confinedToRoot: Bool?
    let logicalId: String?
    let logicalPath: String?
    let logicalRoot: String?
    let remoteMachine: String?
    let docVersion: String?
    let gitEpoch: String?
    let forceSource: Bool?
    let isRemote: Bool?
    let popoverOpen: Bool?
    let viewerEpoch: Int?
    let command: SlotCommand?
    let commands: [SlotCommand]?
    let surfaceHex: String?
    let raisedHex: String?
    let popoverHex: String?
    let chromeHex: String?
    let accentHex: String?
    let accentFgHex: String?
    let borderHex: String?
    let foregroundHex: String?
    let mutedHex: String?
    let dimHex: String?
    let hoverHex: String?
    let selectedHex: String?
    let ansi1Hex: String?
    let ansi2Hex: String?
    let ansi3Hex: String?
    let ansi4Hex: String?
    let ansi5Hex: String?
    let ansi6Hex: String?
    let codeFont: String?
    let codeSize: CGFloat?
    let zoom: CGFloat?
    let dark: Bool?
    let contrast: Bool?
    let solid: Bool?
    let reduceMotion: Bool?
    let windowActive: Bool?
    let tabCapture: Bool?
    let holes: [Hole]?

    func fileAccess(session: URL) -> PreviewFileAccess {
        confinedToRoot == true ? .confined(root: fileRoot ?? "", session: session) : .direct
    }

    var documentIdentity: String { logicalId.flatMap { $0.isEmpty ? nil : $0 } ?? filePath ?? "" }

    var backendKind: String {
        guard let kind else { return "m0-probe" }
        return isWebPreviewKind(kind) || ["pdf", "media", "quicklook"].contains(kind) ? kind : "m0-probe"
    }

    /// Acknowledge stale commands, but never pass a command waiting for its document.
    func dispatchCommands(after highWater: Int, docIdentity: String, handle: (SlotCommand) -> Bool) -> Int {
        var queued = commands ?? []
        if let command, !queued.contains(where: { $0.seq == command.seq }) {
            queued.append(command)
        }
        queued.sort { $0.seq < $1.seq }
        var settled = highWater
        for cmd in queued where cmd.seq > settled {
            let staleEpoch = cmd.viewerEpoch != nil && viewerEpoch != nil && cmd.viewerEpoch != viewerEpoch
            let staleDoc = cmd.docId.map { !$0.isEmpty && $0 != docIdentity } ?? false
            if !staleEpoch && !staleDoc && !handle(cmd) { break }
            settled = cmd.seq
        }
        return settled
    }

    /// Holes intersecting this slot, converted into the panel's own bottom-left AppKit coordinates.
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
        guard width >= 100, height >= 72, right >= -1, bottom >= -1,
              width + max(0, right) <= frame.width + 2,
              height + max(0, bottom) <= frame.height + 2 else { return nil }
        let x = frame.maxX - right - width
        let y = desktopTop - frame.maxY + bottom
        return CGRect(x: x.rounded(), y: y.rounded(),
                      width: (x + width).rounded() - x.rounded(),
                      height: (y + height).rounded() - y.rounded())
    }
}

struct SlotBatch: Decodable {
    let slots: [SlotSpec]
    let liveSlotIds: [String]?
    let tabCapture: Bool?
    let time: Double?
    let seq: Int?

    var activeIds: Set<String> { Set(slots.map(\.id)) }
    var keepIds: Set<String> { liveSlotIds.map(Set.init) ?? activeIds }
}

struct HostWindowMatch {
    let id: Int
    let frame: CGRect
    let desktopTop: CGFloat
    let aboveFrames: [CGRect]
    let abovePanelIDs: Set<Int>
    let betweenFramesByPanel: [Int: [CGRect]]

    func needsOrder(forPanelID panelID: Int, slotCG: CGRect) -> Bool {
        !abovePanelIDs.contains(panelID) || betweenFramesByPanel[panelID]?.contains { $0.intersects(slotCG) } == true
    }

    func slotRect(inCG target: CGRect) -> CGRect {
        CGRect(x: target.minX, y: desktopTop - target.maxY, width: target.width, height: target.height)
    }
}

func clampedPreviewZoom(_ raw: CGFloat?) -> CGFloat {
    guard let raw, raw.isFinite, raw > 0 else { return 1.0 }
    return min(2.5, max(0.5, raw))
}

func panelNeedsFrameReset(current: CGRect, target: CGRect, approvedTarget: CGRect?, approvedFrame: CGRect?) -> Bool {
    guard approvedTarget == target, approvedFrame == current else { return true }
    // AppKit rounding is stable, but Auto Layout can expand even a previously approved frame.
    return abs(current.width - target.width) > 1 || abs(current.height - target.height) > 1 ||
        abs(current.minX - target.minX) > 1 || abs(current.minY - target.minY) > 1
}

func shouldHideForApplication(hostPID: pid_t?, hiddenPID: pid_t?) -> Bool {
    hostPID == nil || hiddenPID == hostPID
}

private let siblingBrowserID = "com.github.cdownsimon.echo.browser"
private let siblingBrowserMod = "mods/echo-browser"

func expectedSiblingBrowserBundleURL(home: String) -> URL {
    URL(fileURLWithPath: home).appendingPathComponent("\(siblingBrowserMod)/Browser.app")
        .resolvingSymlinksInPath().standardizedFileURL
}

func processUID(_ pid: pid_t) -> uid_t? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return info.pbi_uid
}

func isVerifiedSiblingBrowser(bundleIdentifier: String?, bundleURL: URL?, uid: uid_t?, currentUID: uid_t, home: String) -> Bool {
    guard bundleIdentifier == siblingBrowserID, uid == currentUID,
          let bundleURL, bundleURL.isFileURL else { return false }
    let expected = expectedSiblingBrowserBundleURL(home: home)
    let actual = bundleURL.resolvingSymlinksInPath().standardizedFileURL
    // Foundation can drop the trailing directory slash when resolving a bundle symlink.
    guard actual == expected || actual.absoluteString == expected.absoluteString + "/" ||
          expected.absoluteString == actual.absoluteString + "/" else { return false }
    // A linked development mod is valid, but a bundle link must stay in that mod or the app home.
    let root = URL(fileURLWithPath: home)
    return [root, root.appendingPathComponent(siblingBrowserMod)].contains {
        expected.path.hasPrefix($0.resolvingSymlinksInPath().standardizedFileURL.path + "/")
    }
}

func isVerifiedSiblingBrowser(_ app: NSRunningApplication?, home: String) -> Bool {
    guard let app, app.bundleIdentifier == siblingBrowserID else { return false }
    return isVerifiedSiblingBrowser(bundleIdentifier: app.bundleIdentifier, bundleURL: app.bundleURL,
                                    uid: processUID(app.processIdentifier), currentUID: getuid(), home: home)
}

func isAuthorizedForeground(frontPID: pid_t?, hostPID: pid_t?, selfPID: pid_t, isSibling: Bool) -> Bool {
    guard let frontPID else { return false }
    return frontPID == hostPID || frontPID == selfPID || isSibling
}

func shouldRestoreHostFocus(wasKey: Bool, frontPID: pid_t?, hostPID: pid_t?, hiddenForWorkspaceChange: Bool) -> Bool {
    wasKey && !hiddenForWorkspaceChange && hostPID != nil && frontPID == hostPID
}

func shouldRestoreHostActivation(frontPID: pid_t?, selfPID: pid_t, hostPID: pid_t?, hasVisiblePanel: Bool,
                                 hidingForForeignApp: Bool) -> Bool {
    hostPID != nil && frontPID == selfPID && !hidingForForeignApp && !hasVisiblePanel
}

func shouldRepairOrderOnClick(mouseAppKit: CGPoint, hostFrameCG: CGRect, panelFrameAppKit: CGRect, desktopTop: CGFloat) -> Bool {
    let hostAppKit = CGRect(x: hostFrameCG.minX, y: desktopTop - hostFrameCG.maxY,
                            width: hostFrameCG.width, height: hostFrameCG.height)
    return hostAppKit.contains(mouseAppKit) && !panelFrameAppKit.contains(mouseAppKit)
        && mouseAppKit.y <= panelFrameAppKit.maxY
}

func shouldReplacePendingSnapshot(existingDeadline: TimeInterval?, candidateDeadline: TimeInterval) -> Bool {
    guard let existingDeadline else { return true }
    return existingDeadline > candidateDeadline + 0.002
}

func nextSnapshotDeadline(now: TimeInterval, delay: TimeInterval, holdUntil: TimeInterval?,
                          pendingAt: TimeInterval?, replaceExisting: Bool = false) -> TimeInterval? {
    let deadline = max(now + delay, holdUntil ?? 0)
    guard replaceExisting || shouldReplacePendingSnapshot(existingDeadline: pendingAt, candidateDeadline: deadline) else { return nil }
    return deadline
}

func snapshotOrigin(panelFrame: CGRect, hostFrame: CGRect, desktopTop: CGFloat) -> CGPoint {
    CGPoint(x: panelFrame.minX - hostFrame.minX, y: (desktopTop - panelFrame.maxY) - hostFrame.minY)
}

func pooledSlotEvictions(lastShown: [String: TimeInterval], activeIds: Set<String>, cap: Int) -> [String] {
    let excess = lastShown.count - cap
    guard excess > 0 else { return [] }
    return Array(lastShown.filter { !activeIds.contains($0.key) }.sorted {
        $0.value == $1.value ? $0.key < $1.key : $0.value < $1.value
    }.prefix(excess).map(\.key))
}

struct PreviewSnapshot {
    let path, logicalId, docVersion, kind, fingerprint: String
    let forceSource: Bool
    let width, height: Int
    let scale: CGFloat
    let relX, relY: CGFloat?

    init(path: String, logicalId: String, docVersion: String, kind: String, fingerprint: String,
         forceSource: Bool, width: Int, height: Int, scale: CGFloat, relX: CGFloat? = nil, relY: CGFloat? = nil) {
        self.path = path
        self.logicalId = logicalId
        self.docVersion = docVersion
        self.kind = kind
        self.fingerprint = fingerprint
        self.forceSource = forceSource
        self.width = width
        self.height = height
        self.scale = scale
        self.relX = relX
        self.relY = relY
    }

    var state: [String: Any] {
        var result: [String: Any] = [
            "path": path, "logicalId": logicalId, "docVersion": docVersion, "kind": kind,
            "forceSource": forceSource, "width": width, "height": height, "scale": Double(scale),
        ]
        if let relX { result["relX"] = Double(relX) }
        if let relY { result["relY"] = Double(relY) }
        return result
    }
}

func snapshotMatchesSlot(_ snapshot: PreviewSnapshot?, logicalId: String, docVersion: String, fingerprint: String,
                         forceSource: Bool, kind: String, expectedPixelWidth: Int, expectedPixelHeight: Int) -> Bool {
    guard let snapshot else { return false }
    return snapshot.logicalId == logicalId && snapshot.docVersion == docVersion && snapshot.fingerprint == fingerprint
        && snapshot.forceSource == forceSource && snapshot.kind == kind
        && abs(snapshot.width - expectedPixelWidth) <= 2 && abs(snapshot.height - expectedPixelHeight) <= 2
}

final class RetiredSnapshots {
    private var unlinks: [String: DispatchWorkItem] = [:]

    func keepBriefly(_ path: String) {
        // GPUI may still be decoding the preceding file after the new state is published.
        let unlink = DispatchWorkItem { [weak self] in
            _ = unlinkRegularFile(path)
            self?.unlinks.removeValue(forKey: path)
        }
        unlinks[path] = unlink
        DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: unlink)
    }

    func removeAll() {
        for (path, work) in unlinks {
            work.cancel()
            _ = unlinkRegularFile(path)
        }
        unlinks.removeAll()
    }
}

func isWebPreviewKind(_ kind: String) -> Bool {
    switch kind {
    case "markdown", "image", "notebook", "code", "table", "tree", "archive": return true
    default: return false
    }
}

func initialCodeLanguage(fileExtension ext: String) -> String {
    switch ext {
    case "html", "htm": return "html"
    case "md", "markdown": return "markdown"
    case "js", "mjs", "cjs": return "js"
    case "ts", "mts", "cts": return "ts"
    case "py": return "python"
    case "rs": return "rust"
    case "sh", "bash": return "bash"
    case "yml", "yaml": return "yaml"
    case "ipynb": return "json"
    case "swift", "json", "css", "scss", "go", "toml", "xml", "sql": return ext
    default: return "text"
    }
}

struct PreviewTheme: Equatable {
    let dark: Bool
    let contrast: Bool
    let solid: Bool
    let reduceMotion: Bool
    let windowActive: Bool
    let surface: NSColor
    let raised: NSColor
    let popover: NSColor
    let chrome: NSColor
    let border: NSColor
    let accent: NSColor
    let foreground: NSColor
    let muted: NSColor
    let surfaceHex: String
    let raisedHex: String
    let popoverHex: String
    let chromeHex: String
    let borderHex: String
    let accentHex: String
    let accentFgHex: String
    let foregroundHex: String
    let mutedHex: String
    let dimHex: String
    let hoverHex: String
    let selectedHex: String
    let ansi1Hex: String
    let ansi2Hex: String
    let ansi3Hex: String
    let ansi4Hex: String
    let ansi5Hex: String
    let ansi6Hex: String
    let codeFont: String
    let codeSize: CGFloat

    static func == (lhs: PreviewTheme, rhs: PreviewTheme) -> Bool {
        lhs.dark == rhs.dark &&
        lhs.contrast == rhs.contrast &&
        lhs.solid == rhs.solid &&
        lhs.reduceMotion == rhs.reduceMotion &&
        lhs.windowActive == rhs.windowActive &&
        lhs.surfaceHex == rhs.surfaceHex &&
        lhs.raisedHex == rhs.raisedHex &&
        lhs.popoverHex == rhs.popoverHex &&
        lhs.chromeHex == rhs.chromeHex &&
        lhs.borderHex == rhs.borderHex &&
        lhs.accentHex == rhs.accentHex &&
        lhs.accentFgHex == rhs.accentFgHex &&
        lhs.foregroundHex == rhs.foregroundHex &&
        lhs.mutedHex == rhs.mutedHex &&
        lhs.dimHex == rhs.dimHex &&
        lhs.hoverHex == rhs.hoverHex &&
        lhs.selectedHex == rhs.selectedHex &&
        lhs.ansi1Hex == rhs.ansi1Hex &&
        lhs.ansi2Hex == rhs.ansi2Hex &&
        lhs.ansi3Hex == rhs.ansi3Hex &&
        lhs.ansi4Hex == rhs.ansi4Hex &&
        lhs.ansi5Hex == rhs.ansi5Hex &&
        lhs.ansi6Hex == rhs.ansi6Hex &&
        lhs.codeFont == rhs.codeFont &&
        lhs.codeSize == rhs.codeSize
    }
}

func consumesLightboxClose(keyCode: UInt16, key: String, mods: NSEvent.ModifierFlags) -> Bool {
    keyCode == 53 || (mods == .command && key == "w")
}

protocol PreviewBackendView: AnyObject {
    var view: NSView { get }
    var kind: String { get }
    var onStateChanged: (() -> Void)? { get set }
    var onSnapshotDirty: (() -> Void)? { get set }
    func load(filePath: String, version: String, label: String, access: PreviewFileAccess)
    func applyTheme(_ theme: PreviewTheme)
    /// Return false to retry this command before any later commands on the next dock tick.
    func handleCommand(_ cmd: SlotCommand) -> Bool
    func handleKeyShortcut(_ event: NSEvent) -> Bool
    func onHide()
    func onShow()
    func onClose()
    func docState() -> [String: Any]
}

// GPUI window bounds are relative to the window's display. Core Graphics
// gives desktop coordinates relative to the primary display's top-left.
func matchesWindowBox(_ host: WindowBox, frame: CGRect, display: CGRect, desktopTop: CGFloat) -> Bool {
    abs(frame.width - host.width) <= 3 && abs(frame.height - host.height) <= 3 &&
    abs(frame.minX - display.minX - host.x) <= 3 &&
    abs(frame.minY - (desktopTop - display.maxY) - host.y) <= 3
}

func locateHostWindow(pid: pid_t, host: WindowBox, panelIDs: Set<Int>) -> HostWindowMatch? {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return nil }
    return locateHostWindow(host: host, windows: windows, screens: NSScreen.screens.map(\.frame),
                            pid: pid, panelPID: getpid(), panelIDs: panelIDs)
}

// Core Graphics lists the windows front to back, so only accumulate occluders before the match.
func locateHostWindow(host: WindowBox, windows: [[String: Any]], screens: [CGRect],
                      pid: pid_t, panelPID: pid_t, panelIDs: Set<Int>) -> HostWindowMatch? {
    guard let top = screens.first?.maxY else { return nil }
    var above: [CGRect] = []
    var abovePanels: Set<Int> = []
    var between: [Int: [CGRect]] = [:]
    var match: HostWindowMatch?
    for w in windows {
        guard w[kCGWindowLayer as String] as? Int == 0,
              let owner = w[kCGWindowOwnerPID as String] as? pid_t, match == nil || owner == pid,
              w[kCGWindowIsOnscreen as String] as? Bool != false,
              (w[kCGWindowAlpha as String] as? Double ?? 1) > 0,
              let id = w[kCGWindowNumber as String] as? Int,
              let bounds = w[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary), !frame.isEmpty
        else { continue }
        if owner == panelPID {
            if panelIDs.contains(id) { abovePanels.insert(id) }
        } else if owner != pid {
            for panelID in abovePanels { between[panelID, default: []].append(frame) }
        } else if screens.contains(where: { matchesWindowBox(host, frame: frame, display: $0, desktopTop: top) }) {
            guard match == nil else { return nil }
            match = HostWindowMatch(id: id, frame: frame, desktopTop: top, aboveFrames: above,
                                    abovePanelIDs: abovePanels, betweenFramesByPanel: between)
        } else if match == nil {
            above.append(frame)
        }
    }
    return match
}

enum PreviewOverlays {
    case clear, unmarkedTabs, blocking
}

/// Only the floating Toast mod can stay visible over docked previews via CAShapeLayer holes;
/// all other Herdr or Echo overlays hide the docked panels and reveal the GPUI stand-in PNG.
func classifyOverlays(_ overlays: [String], tabCapture: Bool) -> PreviewOverlays {
    let others = overlays.filter { $0 != "echo-toast" }
    if others.isEmpty { return .clear }
    if others == ["echo-tabs"] { return tabCapture ? .clear : .unmarkedTabs }
    return .blocking
}

func slotMatchesActiveTab(_ slotTab: String?, activeTab: String?) -> Bool {
    guard let slotTab else { return true }
    return activeTab == slotTab
}

func keepDuringStatusFailure(lastSuccess: TimeInterval?, now: TimeInterval) -> Bool {
    guard let lastSuccess else { return false }
    return now - lastSuccess < 1.5
}

func parseHexColor(_ hex: String?) -> NSColor? {
    guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6 || s.count == 8, let value = UInt64(s, radix: 16) else { return nil }
    if s.count == 6 {
        let r = CGFloat((value >> 16) & 0xFF) / 255.0
        let g = CGFloat((value >> 8) & 0xFF) / 255.0
        let b = CGFloat(value & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    } else {
        let r = CGFloat((value >> 24) & 0xFF) / 255.0
        let g = CGFloat((value >> 16) & 0xFF) / 255.0
        let b = CGFloat((value >> 8) & 0xFF) / 255.0
        let a = CGFloat(value & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
    }
}

func safeSlotFilename(_ id: String) -> String {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
    let cleaned = id.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    let s = String(cleaned)
    return s.isEmpty ? "slot" : String(s.prefix(48))
}

/// Validates that a session directory passed on the command line is an owned
/// `native-session-*` directory inside `<home>/cache/echo-files/`.
func isValidSessionDir(_ session: URL, home: String) -> Bool {
    var st = stat()
    guard !home.isEmpty, !session.path.contains("\0"),
          lstat(session.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR,
          st.st_uid == getuid(), st.st_mode & 0o077 == 0,
          let canonSession = posixRealPath(session.path) else { return false }
    let baseName = session.lastPathComponent
    guard !baseName.contains(".."), URL(fileURLWithPath: canonSession).lastPathComponent == baseName else { return false }
    guard baseName.hasPrefix("native-session-"), baseName.count > "native-session-".count else {
        return false
    }
    let allowedChars = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
    guard baseName.unicodeScalars.allSatisfy({ allowedChars.contains($0) }) else {
        return false
    }
    let parent = URL(fileURLWithPath: home).appendingPathComponent("cache/echo-files")
    guard let expectedParent = posixRealPath(parent.path) else { return false }
    let actualParent = URL(fileURLWithPath: canonSession).deletingLastPathComponent().path
    return actualParent == expectedParent
}

/// Only files matching HerdrPreviewHost's own session artifacts may be unlinked during retirement.
func isOwnedSessionArtifact(_ filename: String) -> Bool {
    if filename == "slots.json" || filename == "state.json" || filename == "pid" { return true }
    if filename.hasPrefix("snap-") && filename.hasSuffix(".png") { return true }
    if filename.hasPrefix("slots.json.tmp.") || filename.hasPrefix("state.json.tmp.") { return true }
    return false
}

/// Unlinks `path` only if `lstat` confirms it is a regular file (never directories or symlinks).
@discardableResult
func unlinkRegularFile(_ path: String) -> Bool {
    var st = stat()
    guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return false }
    return unlink(path) == 0
}

enum BoundedReadResult: Equatable {
    case ok(Data, path: String? = nil)
    case notFound
    case notRegularFile
    case tooLarge
    case forbidden
    case unreadable
}

private func fdRealPath(_ fd: Int32) -> String? {
    var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fcntl(fd, F_GETPATH, &buf) == 0 else { return nil }
    return String(cString: buf)
}

func descriptorMatchesCanonicalPath(_ fd: Int32, _ ownCanon: String) -> Bool {
    guard let openedPath = fdRealPath(fd) else { return false }
    return openedPath == ownCanon
}

func posixRealPath(_ path: String) -> String? {
    guard !path.isEmpty, !path.contains("\0"), let ptr = realpath(path, nil) else { return nil }
    defer { free(ptr) }
    return String(cString: ptr)
}

private func readFdBounded(_ fd: Int32, maxBytes: Int, verifiedPath: String? = nil) -> BoundedReadResult {
    var st = stat()
    guard fstat(fd, &st) == 0 else { return .unreadable }
    guard (st.st_mode & S_IFMT) == S_IFREG else { return .notRegularFile }
    if st.st_size > Int64(maxBytes) { return .tooLarge }

    var out = Data()
    out.reserveCapacity(min(Int(max(0, st.st_size)), maxBytes))
    var buf = [UInt8](repeating: 0, count: 65536)
    while true {
        let n = read(fd, &buf, buf.count)
        if n > 0 {
            if out.count + n > maxBytes { return .tooLarge }
            out.append(contentsOf: buf[0..<n])
        } else if n == 0 {
            break
        } else if errno == EINTR || errno == EAGAIN {
            continue
        } else {
            return .unreadable
        }
    }
    return .ok(out, path: verifiedPath)
}

func readRegularFileBounded(path: String, maxBytes: Int, noFollow: Bool = false) -> BoundedReadResult {
    guard !path.contains("\0") else { return .forbidden }
    var flags: Int32 = O_RDONLY | O_NONBLOCK | O_CLOEXEC
    if noFollow { flags |= O_NOFOLLOW }
    let fd = open(path, flags)
    if fd < 0 {
        return errno == ENOENT ? .notFound : .unreadable
    }
    defer { Darwin.close(fd) }
    return readFdBounded(fd, maxBytes: maxBytes)
}

func readSmallLocalRegularFile(path: String, maxBytes: Int = 256 * 1024) -> BoundedReadResult? {
    guard !path.isEmpty, !path.contains("\0") else { return nil }
    let fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var mountInfo = statfs()
    guard fstatfs(fd, &mountInfo) == 0, (mountInfo.f_flags & UInt32(MNT_LOCAL)) != 0 else { return nil }
    let result = readFdBounded(fd, maxBytes: maxBytes)
    guard case .ok = result else { return nil }
    return result
}

/// Opens a regular file confined to `allowedFilePath` or `allowedDirs` without
/// intermediate-directory TOCTOU races: pins a root directory handle, traverses every
/// relative component with `openat(..., O_NOFOLLOW)`, checks `fstat` (`S_IFREG`), and
/// revalidates the opened kernel path (`F_GETPATH`) against the pinned root and extension set.
func readConfinedRegularFile(
    rawPath: String,
    allowedFilePath: String,
    allowedDirs: [String],
    maxBytes: Int,
    allowedExtensions: Set<String>? = nil,
    requireCanonicalRoot: Bool = false
) -> BoundedReadResult {
    guard !rawPath.contains("\0"), !allowedFilePath.contains("\0"),
          !allowedDirs.contains(where: { $0.contains("\0") }) else { return .forbidden }
    guard !rawPath.isEmpty else { return .notFound }
    guard let canonical = posixRealPath(rawPath) else {
        return errno == ENOENT ? .notFound : .forbidden
    }
    if let exts = allowedExtensions {
        let ext = URL(fileURLWithPath: canonical).pathExtension.lowercased()
        guard exts.contains(ext) else { return .forbidden }
    }

    if !allowedFilePath.isEmpty, let ownCanon = posixRealPath(allowedFilePath) {
        if canonical == ownCanon {
            let parentPath = URL(fileURLWithPath: ownCanon).deletingLastPathComponent().path
            let leaf = URL(fileURLWithPath: ownCanon).lastPathComponent
            guard !leaf.isEmpty, leaf != ".", leaf != "..", !leaf.contains("/") else { return .forbidden }
            let parentFd = open(parentPath, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
            if parentFd < 0 {
                return errno == ENOENT ? .notFound : .forbidden
            }
            defer { Darwin.close(parentFd) }
            guard descriptorMatchesCanonicalPath(parentFd, parentPath) else { return .forbidden }
            let leafFd = openat(parentFd, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
            if leafFd < 0 {
                return errno == ENOENT ? .notFound : .forbidden
            }
            defer { Darwin.close(leafFd) }
            // The approved path (including its extension) must still name the opened file.
            guard let openedPath = fdRealPath(leafFd), openedPath == ownCanon else { return .forbidden }
            return readFdBounded(leafFd, maxBytes: maxBytes, verifiedPath: openedPath)
        }
    }

    for dir in allowedDirs where !dir.isEmpty {
        let rootFd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        if rootFd < 0 { continue }
        defer { Darwin.close(rootFd) }
        guard let rootReal = fdRealPath(rootFd), rootReal != "/",
              !requireCanonicalRoot || rootReal == dir else { continue }
        let rootPrefix = rootReal.hasSuffix("/") ? rootReal : rootReal + "/"
        guard canonical.hasPrefix(rootPrefix) else { continue }
        let rel = String(canonical.dropFirst(rootPrefix.count))
        let comps = rel.split(separator: "/").map(String.init)
        guard !comps.isEmpty, !comps.contains("."), !comps.contains("..") else { return .forbidden }

        var curFd = rootFd
        var ownsCur = false
        var failed = false
        for comp in comps.dropLast() {
            let nextFd = openat(curFd, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if ownsCur { Darwin.close(curFd) }
            if nextFd < 0 {
                failed = true
                break
            }
            curFd = nextFd
            ownsCur = true
        }
        if failed { return .forbidden }

        let leaf = comps.last!
        let leafFd = openat(curFd, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if ownsCur { Darwin.close(curFd) }
        if leafFd < 0 {
            return errno == ENOENT ? .notFound : .forbidden
        }
        defer { Darwin.close(leafFd) }

        guard let openedPath = fdRealPath(leafFd), openedPath.hasPrefix(rootPrefix) else {
            return .forbidden
        }
        if let exts = allowedExtensions {
            let openedExt = URL(fileURLWithPath: openedPath).pathExtension.lowercased()
            guard exts.contains(openedExt) else { return .forbidden }
        }
        return readFdBounded(leafFd, maxBytes: maxBytes, verifiedPath: openedPath)
    }

    return .forbidden
}

/// Unified diff hunk parser that respects hunk line counts so deleted lines
/// beginning with `--` (producing `---` in unified diff) are preserved faithfully.
func parseUnifiedDiffHunks(_ diff: String) -> [[String: Any]] {
    let headerRe = try? NSRegularExpression(pattern: #"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@"#)
    var hunks: [[String: Any]] = []
    var cur: [String: Any]?
    var curOld: [String] = []
    var remOld = 0
    var remNew = 0
    let flush = {
        if var c = cur {
            c["old"] = curOld
            hunks.append(c)
        }
        cur = nil
        curOld = []
        remOld = 0
        remNew = 0
    }
    // CRLF is one Swift Character, but Git delimits records with the LF byte.
    for record in diff.utf8.split(separator: 0x0A, omittingEmptySubsequences: false) {
        let line = String(decoding: record.last == 0x0D ? record.dropLast() : record, as: UTF8.self)
        if cur != nil && (remOld > 0 || remNew > 0) {
            if line.hasPrefix("-") && remOld > 0 {
                curOld.append(String(line.dropFirst()))
                remOld -= 1
                continue
            } else if line.hasPrefix("+") && remNew > 0 {
                remNew -= 1
                continue
            } else if line.hasPrefix(" ") && remOld > 0 && remNew > 0 {
                remOld -= 1
                remNew -= 1
                continue
            } else if line.hasPrefix("\\") {
                continue
            } else {
                flush()
            }
        }
        let range = NSRange(line.startIndex..<line.endIndex, in: line)
        if let m = headerRe?.firstMatch(in: line, range: range) {
            flush()
            let intAt = { (idx: Int, def: Int) -> Int in
                let r = m.range(at: idx)
                guard r.location != NSNotFound, let sr = Range(r, in: line) else { return def }
                return Int(line[sr]) ?? def
            }
            let oldStart = intAt(1, 0)
            let oldCount = intAt(2, 1)
            let newStart = intAt(3, 0)
            let newCount = intAt(4, 1)
            let hKind = oldCount == 0 ? "added" : (newCount == 0 ? "deleted" : "modified")
            cur = ["line": newStart, "count": newCount, "kind": hKind, "oldStart": oldStart]
            remOld = oldCount
            remNew = newCount
        }
    }
    flush()
    return hunks
}


// The timestamp belongs to the last successfully decoded batch, even when a
// writer replaces slots.json with an incomplete document.
struct SlotBatchCache {
    private(set) var key = ""
    private var lastValid: (batch: SlotBatch?, mtime: Date?) = (nil, nil)

    mutating func read(_ file: URL) -> (batch: SlotBatch?, mtime: Date?) {
        var st = stat()
        guard stat(file.path, &st) == 0 else {
            key = ""
            lastValid = (nil, nil)
            return lastValid
        }
        let ts = st.st_mtimespec
        let newKey = "\(st.st_ino):\(st.st_size):\(ts.tv_sec).\(ts.tv_nsec)"
        guard newKey != key, let data = try? Data(contentsOf: file),
              let batch = try? JSONDecoder().decode(SlotBatch.self, from: data) else { return lastValid }
        key = newKey
        lastValid = (batch, Date(timeIntervalSince1970: Double(ts.tv_sec) + Double(ts.tv_nsec) / 1e9))
        return lastValid
    }
}

struct PreviewStateWriter {
    private var lastStateJSON: Data?

    mutating func publish(_ data: Data, to file: URL) throws {
        guard data != lastStateJSON else { return }
        try data.write(to: file, options: .atomic)
        lastStateJSON = data
    }
}

/// Linked files have no exact-file exception, even when their approved root is missing.
enum PreviewFileAccess: Equatable {
    case direct
    case confined(root: String, session: URL)

    func read(_ path: String, maxBytes: Int) -> BoundedReadResult {
        switch self {
        case .direct:
            return readRegularFileBounded(path: path, maxBytes: maxBytes)
        case let .confined(root, _):
            guard previewDirectory(root) == root else { return .forbidden }
            return readConfinedRegularFile(rawPath: path, allowedFilePath: "", allowedDirs: [root],
                                           maxBytes: maxBytes, requireCanonicalRoot: true)
        }
    }

    // Metadata polling must not follow a changed link outside the grant either.
    fileprivate func stamp(_ path: String) -> String? {
        guard case let .confined(root, _) = self, previewDirectory(root) == root,
              let canonical = posixRealPath(path), canonical.hasPrefix(root + "/") else { return nil }
        let fd = open(canonical, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var st = stat()
        guard descriptorMatchesCanonicalPath(fd, canonical), fstat(fd, &st) == 0,
              st.st_mode & S_IFMT == S_IFREG else { return nil }
        return "\(st.st_dev):\(st.st_ino):\(st.st_size):\(st.st_ctimespec.tv_sec).\(st.st_ctimespec.tv_nsec)"
    }
}

/// Keep a stable URL for readers which can reopen it after validation. The owner
/// retains this object until the reader detaches, including across warm hides.
final class PreviewReaderFile {
    enum OpenError: Error {
        case tooLarge(maxBytes: Int)
        case unreadable
    }

    let path: String
    private let directory: URL?

    static func open(_ source: String, access: PreviewFileAccess, sqlite: Bool = false) -> Result<PreviewReaderFile, OpenError> {
        do { return .success(try PreviewReaderFile(opening: source, access: access, sqlite: sqlite)) }
        catch let error as OpenError { return .failure(error) }
        catch { return .failure(.unreadable) }
    }

    convenience init?(_ source: String, access: PreviewFileAccess, sqlite: Bool = false) {
        try? self.init(opening: source, access: access, sqlite: sqlite)
    }

    private init(opening source: String, access: PreviewFileAccess, sqlite: Bool) throws {
        guard case let .confined(_, session) = access else {
            path = source
            directory = nil
            return
        }
        let before = sqlite ? previewDiskFingerprint(source, access: access) : nil
        let maxBytes = 256 * 1024 * 1024
        let bytes: Data
        switch access.read(source, maxBytes: maxBytes) {
        case .ok(let data, _): bytes = data
        case .tooLarge: throw OpenError.tooLarge(maxBytes: maxBytes)
        default: throw OpenError.unreadable
        }
        let dir = session.appendingPathComponent("reader-" + UUID().uuidString, isDirectory: true)
        guard mkdir(dir.path, 0o700) == 0 else { throw OpenError.unreadable }
        directory = dir
        // The archive helper distinguishes .tar.gz, .tar.bz2 and .tar.xz.
        let ext = ["tar.gz", "tar.bz2", "tar.xz"].first { source.lowercased().hasSuffix("." + $0) }
            ?? (source as NSString).pathExtension
        path = dir.appendingPathComponent(ext.isEmpty ? "document" : "document." + ext).path
        try bytes.write(to: URL(fileURLWithPath: path), options: .withoutOverwriting)
        guard chmod(path, 0o700) == 0 else { throw OpenError.unreadable }
        if sqlite {
            let wal = source + "-wal"
            var st = stat()
            if lstat(wal, &st) == 0 {
                guard st.st_mode & S_IFMT == S_IFREG,
                      case let .ok(data, _) = access.read(wal, maxBytes: max(0, 64 * 1024 * 1024 - bytes.count))
                else { throw OpenError.unreadable }
                try data.write(to: URL(fileURLWithPath: path + "-wal"), options: .withoutOverwriting)
                guard chmod(path + "-wal", 0o600) == 0 else { throw OpenError.unreadable }
            } else if errno != ENOENT { throw OpenError.unreadable }
            guard before == previewDiskFingerprint(source, access: access) else { throw OpenError.unreadable }
        }
    }

    deinit {
        guard let directory else { return }
        for suffix in ["", "-wal", "-shm", "-journal"] { unlinkRegularFile(path + suffix) }
        _ = rmdir(directory.path)
    }
}

func previewDiskFingerprint(_ path: String, access: PreviewFileAccess = .direct) -> String {
    if access != .direct {
        guard let stamp = access.stamp(path) else { return "denied" }
        if ["sqlite", "sqlite3", "db", "db3"].contains((path as NSString).pathExtension.lowercased()) {
            return stamp + "|-wal:" + (access.stamp(path + "-wal") ?? "missing")
        }
        return stamp
    }
    func stamp(_ st: stat) -> String {
        "\(st.st_size):\(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }
    var st = stat()
    guard stat(path, &st) == 0 else { return "missing" }
    var fp = stamp(st)
    let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
    // SQLite readers update the shared-memory index even when no data changed.
    if ["sqlite", "sqlite3", "db", "db3"].contains(ext), lstat(path + "-wal", &st) == 0 {
        fp += "|-wal:" + stamp(st)
    }
    return fp
}

func previewAllowsExternalLink(_ url: URL) -> Bool {
    guard let scheme = url.scheme else { return false }
    return ["http", "https", "mailto"].contains(scheme.lowercased())
}

enum PDFLoadError: String, Error {
    case unreadable = "Unable to read a non-empty regular PDF file."
    case tooLarge = "PDF exceeds the 256 MiB preview limit."
    case invalid = "Unable to open PDF document."
    case locked = "Password-protected PDF — open in Preview or another app to unlock."
}

func loadPreviewPDF(_ path: String) -> Result<PDFDocument, PDFLoadError> {
    // Give PDFKit the validated bytes so it cannot reopen a replaced path.
    switch readRegularFileBounded(path: path, maxBytes: 256 * 1024 * 1024) {
    case .ok(let data, _) where !data.isEmpty:
        guard let doc = PDFDocument(data: data) else { return .failure(.invalid) }
        guard !doc.isLocked else { return .failure(.locked) }
        return .success(doc)
    case .tooLarge: return .failure(.tooLarge)
    default: return .failure(.unreadable)
    }
}

private func previewFileHeader(_ path: String) -> [UInt8]? {
    guard !path.isEmpty, !path.contains("\0") else { return nil }
    let fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size > 0 else { return nil }
    var bytes = [UInt8](repeating: 0, count: 8)
    let count = read(fd, &bytes, bytes.count)
    guard count > 0 else { return nil }
    return Array(bytes.prefix(count))
}

func previewMediaAsset(_ path: String) -> AVURLAsset? {
    guard previewFileHeader(path) != nil else { return nil }
    return AVURLAsset(url: URL(fileURLWithPath: path), options: [
        AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue
    ])
}

private func readFdExact(_ fd: Int32, offset: off_t, count: Int) -> [UInt8]? {
    guard count > 0 else { return [] }
    var buf = [UInt8](repeating: 0, count: count)
    var done = 0
    while done < count {
        let got = buf.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return pread(fd, base.advanced(by: done), count - done, offset + off_t(done))
        }
        if got < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if got == 0 { return nil }
        done += got
    }
    return buf
}

private func readLE16(_ b: [UInt8], _ o: Int) -> Int {
    Int(b[o]) | (Int(b[o + 1]) << 8)
}

private func readLE32(_ b: [UInt8], _ o: Int) -> UInt64 {
    UInt64(b[o]) | (UInt64(b[o + 1]) << 8) | (UInt64(b[o + 2]) << 16) | (UInt64(b[o + 3]) << 24)
}

private func readLE64(_ b: [UInt8], _ o: Int) -> UInt64 {
    readLE32(b, o) | (readLE32(b, o + 4) << 32)
}

enum QuickLookValidationResult: Equatable {
    case ok
    case limitExceeded
    case invalid
}

private func zipHasRequiredQuickLookMembers(_ fd: Int32, size: UInt64, ext: String) -> QuickLookValidationResult {
    guard size >= 22 else { return .invalid }
    // Cover max 65,535-byte ZIP comment + 22-byte EOCD + 20-byte ZIP64 locator + margin.
    let tailLen = Int(min(size, 65536 + 128))
    let tailStart = size - UInt64(tailLen)
    guard let tail = readFdExact(fd, offset: off_t(tailStart), count: tailLen) else { return .invalid }

    // Require one unambiguous EOCD (PK\x05\x06) whose comment ends cleanly at EOF.
    var eocdPos: Int? = nil
    if tailLen >= 22 {
        var pos = tailLen - 22
        while pos >= 0 {
            if tail[pos] == 0x50 && tail[pos + 1] == 0x4b && tail[pos + 2] == 0x05 && tail[pos + 3] == 0x06 {
                let commentLen = readLE16(tail, pos + 20)
                if pos + 22 + commentLen == tailLen {
                    if eocdPos != nil { return .invalid }
                    eocdPos = pos
                }
            }
            pos -= 1
        }
    }
    guard let eocd = eocdPos else { return .invalid }
    let eocdFileOff = tailStart + UInt64(eocd)

    let disk = readLE16(tail, eocd + 4)
    let cdDisk = readLE16(tail, eocd + 6)
    let diskEntries = readLE16(tail, eocd + 8)
    var totalEntries = UInt64(readLE16(tail, eocd + 10))
    var cdSize = readLE32(tail, eocd + 12)
    var cdOffset = readLE32(tail, eocd + 16)

    let stdTotalEntries = totalEntries
    let stdCdSize = cdSize
    let stdCdOffset = cdOffset
    let maxEntries: UInt64 = 100_000
    let maxCdBytes: UInt64 = 8 * 1024 * 1024
    let hasLocator = eocd >= 20
        && tail[eocd - 20] == 0x50 && tail[eocd - 19] == 0x4b
        && tail[eocd - 18] == 0x06 && tail[eocd - 17] == 0x07
    let hasSentinel = disk == 0xFFFF || cdDisk == 0xFFFF || diskEntries == 0xFFFF
        || totalEntries == 0xFFFF || cdSize == 0xFFFFFFFF || cdOffset == 0xFFFFFFFF
    var cdLimitEnd = eocdFileOff
    if hasLocator || hasSentinel {
        guard hasLocator, size >= 56, eocdFileOff >= 76 else { return .invalid }
        let locDisk = readLE32(tail, eocd - 16)
        let z64Off = readLE64(tail, eocd - 12)
        let locTotalDisks = readLE32(tail, eocd - 4)
        // Require a standard 56-byte ZIP64 EOCD immediately preceding the 20-byte locator
        // (matching Python zipfile._EndRecData64 and blocking forged extensible-sector records
        // that wrap a real central directory behind a decoy PK\x06\x06).
        let expectedZ64Off = eocdFileOff - 76
        guard z64Off == expectedZ64Off,
              let z64 = readFdExact(fd, offset: off_t(z64Off), count: 56),
              z64[0] == 0x50 && z64[1] == 0x4b && z64[2] == 0x06 && z64[3] == 0x06,
              readLE64(z64, 4) == 44 else {
            if stdCdSize != 0xFFFFFFFF && stdCdSize > maxCdBytes { return .limitExceeded }
            return .invalid
        }
        let z64Disk = readLE32(z64, 16)
        let z64CdDisk = readLE32(z64, 20)
        let z64DiskEntries = readLE64(z64, 24)
        let z64Entries = readLE64(z64, 32)
        let z64CdSize = readLE64(z64, 40)
        let z64CdOffset = readLE64(z64, 48)
        if z64DiskEntries > maxEntries || z64Entries > maxEntries || z64CdSize > maxCdBytes || (stdCdSize != 0xFFFFFFFF && stdCdSize > maxCdBytes) {
            return .limitExceeded
        }
        guard locDisk == 0, locTotalDisks == 1,
              z64Disk == 0, z64CdDisk == 0, z64DiskEntries == z64Entries else {
            return .invalid
        }
        if disk != 0xFFFF && UInt64(disk) != z64Disk {
            return .invalid
        }
        if cdDisk != 0xFFFF && UInt64(cdDisk) != z64CdDisk {
            return .invalid
        }
        if diskEntries != 0xFFFF && UInt64(diskEntries) != z64DiskEntries {
            return .invalid
        }
        if stdTotalEntries != 0xFFFF && stdTotalEntries != z64Entries {
            return .invalid
        }
        if stdCdSize != 0xFFFFFFFF && stdCdSize != z64CdSize {
            return .invalid
        }
        if stdCdOffset != 0xFFFFFFFF && stdCdOffset != z64CdOffset {
            return .invalid
        }
        totalEntries = (totalEntries == 0xFFFF) ? z64Entries : max(totalEntries, z64Entries)
        cdSize = (cdSize == 0xFFFFFFFF) ? z64CdSize : max(cdSize, z64CdSize)
        cdOffset = z64CdOffset
        cdLimitEnd = z64Off
    } else {
        guard disk == 0, cdDisk == 0, UInt64(diskEntries) == totalEntries else {
            return .invalid
        }
    }

    if totalEntries > maxEntries || cdSize > maxCdBytes {
        return .limitExceeded
    }
    guard totalEntries > 0, cdSize >= 46,
          cdLimitEnd >= cdSize, cdOffset == cdLimitEnd - cdSize,
          let cd = readFdExact(fd, offset: off_t(cdOffset), count: Int(cdSize)) else {
        return .invalid
    }

    let requiredAll: [String]
    let requiredAny: [String]
    switch ext {
    case "docx":
        requiredAll = ["[Content_Types].xml", "word/document.xml"]
        requiredAny = []
    case "xlsx":
        requiredAll = ["[Content_Types].xml", "xl/workbook.xml"]
        requiredAny = []
    case "pptx":
        requiredAll = ["[Content_Types].xml", "ppt/presentation.xml"]
        requiredAny = []
    case "odt", "ods", "odp":
        requiredAll = ["content.xml"]
        requiredAny = []
    case "pages", "numbers", "key":
        requiredAll = []
        requiredAny = ["Index/Document.iwa", "Index.zip", "index.xml", "index.apxl"]
    default:
        return .ok
    }

    var foundAll = Set<String>()
    var foundAny = requiredAny.isEmpty
    var cursor = 0
    var seen: UInt64 = 0
    let cdLen = cd.count
    // Scan the entire admitted directory (bounded by maxEntries & maxCdBytes) so member order never affects readiness.
    while cursor + 46 <= cdLen {
        if seen >= maxEntries { return .limitExceeded }
        guard cd[cursor] == 0x50 && cd[cursor + 1] == 0x4b
                && cd[cursor + 2] == 0x01 && cd[cursor + 3] == 0x02 else {
            return .invalid
        }
        let uncompSize32 = readLE32(cd, cursor + 24)
        let nameLen = readLE16(cd, cursor + 28)
        let extraLen = readLE16(cd, cursor + 30)
        let commentLen = readLE16(cd, cursor + 32)
        let nameStart = cursor + 46
        let next = nameStart + nameLen + extraLen + commentLen
        guard next <= cdLen else { return .invalid }
        var realUncomp = uncompSize32
        if uncompSize32 == 0xFFFFFFFF {
            realUncomp = 0
            let extraStart = nameStart + nameLen
            let extraEnd = extraStart + extraLen
            var ex = extraStart
            while ex + 4 <= extraEnd {
                let headerId = readLE16(cd, ex)
                let dataLen = readLE16(cd, ex + 2)
                let dataStart = ex + 4
                guard dataStart + dataLen <= extraEnd else { break }
                if headerId == 0x0001 && dataLen >= 8 {
                    realUncomp = readLE64(cd, dataStart)
                    break
                }
                ex = dataStart + dataLen
            }
        }
        let nonEmpty = realUncomp > 0
        if nonEmpty, nameLen > 0, let name = String(bytes: cd[nameStart..<(nameStart + nameLen)], encoding: .utf8) {
            if requiredAll.contains(name) { foundAll.insert(name) }
            if !foundAny && requiredAny.contains(name) { foundAny = true }
        }
        cursor = next
        seen += 1
    }
    guard cursor == cdLen, seen == totalEntries else { return .invalid }
    return (foundAll.count == requiredAll.count && foundAny) ? .ok : .invalid
}

func validateQuickLookFile(_ path: String) -> QuickLookValidationResult {
    guard !path.isEmpty, !path.contains("\0") else { return .invalid }
    let fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return .invalid }
    defer { Darwin.close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size > 0 else { return .invalid }
    let fileSize = UInt64(st.st_size)
    let headCount = Int(min(fileSize, 8))
    guard let header = readFdExact(fd, offset: 0, count: headCount) else { return .invalid }
    let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
    let rtf = fileSize >= 6 && header.starts(with: "{\\rtf".utf8)
    switch ext {
    case "docx", "xlsx", "pptx", "odt", "ods", "odp", "pages", "numbers", "key":
        guard header.starts(with: [0x50, 0x4b, 3, 4]) else { return .invalid }
        return zipHasRequiredQuickLookMembers(fd, size: fileSize, ext: ext)
    case "doc", "xls", "ppt":
        if ext == "doc" && rtf { return .ok }
        return (fileSize >= 512 && header == [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) ? .ok : .invalid
    case "rtf": return rtf ? .ok : .invalid
    default: return .ok
    }
}

func validQuickLookFile(_ path: String) -> Bool {
    validateQuickLookFile(path) == .ok
}

private func previewDirectory(_ path: String) -> String? {
    var st = stat()
    guard path.hasPrefix("/"), let canonical = posixRealPath(path), canonical != "/",
          stat(canonical, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { return nil }
    return canonical
}

func previewAllowedDirs(document: String, root: String, confinedToRoot: Bool = false) -> [String] {
    // The verifier supplies the canonical path. Never follow a replacement root symlink.
    if confinedToRoot { return previewDirectory(root) == root ? [root] : [] }
    var dirs: [String] = []
    if let file = posixRealPath(document),
       let dir = previewDirectory(URL(fileURLWithPath: file).deletingLastPathComponent().path) {
        dirs.append(dir)
    }
    if let dir = previewDirectory(root), !dirs.contains(dir) { dirs.append(dir) }
    return dirs
}

private func normalizeLexicalPosixPath(_ raw: String) -> String? {
    guard raw.hasPrefix("/"), !raw.contains("\0") else { return nil }
    var parts: [Substring] = []
    for seg in raw.split(separator: "/") {
        if seg.isEmpty || seg == "." { continue }
        if seg == ".." {
            if !parts.isEmpty { parts.removeLast() }
        } else {
            parts.append(seg)
        }
    }
    return "/" + parts.joined(separator: "/")
}

func confinedPreviewLink(_ path: String, document: String, root: String, isRemote: Bool = false,
                         confinedToRoot: Bool = false, logicalRoot: String? = nil) -> String? {
    guard !path.isEmpty, !path.contains("\0") else { return nil }
    if confinedToRoot {
        guard !isRemote, previewDirectory(root) == root, let file = posixRealPath(document),
              file.hasPrefix(root + "/") else { return nil }
        let target = path.hasPrefix("/") ? path : (file as NSString).deletingLastPathComponent + "/" + path
        guard let resolved = posixRealPath(target), resolved.hasPrefix(root + "/") else { return nil }
        if let logicalRoot, let normLogical = normalizeLexicalPosixPath(logicalRoot),
           normLogical != "/", previewDirectory(normLogical) == root {
            let rel = String(resolved.dropFirst(root.count + 1))
            return normLogical + "/" + rel
        }
        return resolved
    }
    if isRemote {
        guard let normDoc = normalizeLexicalPosixPath(document), normDoc != "/" else { return nil }
        let parent = URL(fileURLWithPath: normDoc).deletingLastPathComponent().path
        let base: String?
        if let normRoot = normalizeLexicalPosixPath(root), normRoot != "/" {
            base = normRoot
        } else {
            base = (parent.isEmpty || parent == "/") ? nil : parent
        }
        let target = path.hasPrefix("/") ? path : parent + "/" + path
        guard let base, let resolved = normalizeLexicalPosixPath(target),
              resolved.hasPrefix(base + "/") else { return nil }
        return resolved
    }
    guard let file = posixRealPath(document) else { return nil }
    let canonParent = URL(fileURLWithPath: file).deletingLastPathComponent().path
    let canonBase: String?
    let lexicalBase: String?
    if !root.isEmpty && posixRealPath(root) != "/" {
        canonBase = previewDirectory(root)
        lexicalBase = normalizeLexicalPosixPath(root).flatMap { $0 == "/" ? nil : $0 } ?? canonBase
    } else {
        canonBase = previewDirectory(canonParent)
        let docLexParent = normalizeLexicalPosixPath(document)
            .map { URL(fileURLWithPath: $0).deletingLastPathComponent().path }
        if let docLexParent, docLexParent != "/", posixRealPath(docLexParent) == canonBase {
            lexicalBase = docLexParent
        } else {
            lexicalBase = canonBase
        }
    }
    let target = path.hasPrefix("/") ? path : canonParent + "/" + path
    guard let canonBase, let lexicalBase, let resolved = posixRealPath(target),
          resolved.hasPrefix(canonBase + "/") else { return nil }
    let rel = String(resolved.dropFirst(canonBase.count + 1))
    return lexicalBase + "/" + rel
}
