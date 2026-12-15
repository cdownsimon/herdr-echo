import Foundation

// The mod's side of slot.json beyond the dock geometry. An older mod writes no
// pages; the helper then keeps one unnamed page, as it always has.
struct PageSpec: Decodable, Equatable {
    let id: String
    let url: String?
    var fileFolder: URL? = nil
}

struct Report: Decodable {
    let slot: Slot?
    let time: Double?
    let seq: Int?
    let active: String?
    let pages: [PageSpec]?
    /// Changes when the inspector asks for the cursor in the address field.
    let focus: Double?
    /// Changes when Files opens a page and asks for its content to take the keyboard.
    let pageFocus: Double?

    static let legacyPage = ""

    /// The pages to keep and the one to show.
    var plan: (pages: [PageSpec], active: String?) {
        guard let pages else { return ([PageSpec(id: Report.legacyPage, url: nil)], Report.legacyPage) }
        let ids = Set(pages.map(\.id))
        return (pages, active.flatMap { ids.contains($0) ? $0 : nil })
    }
}

/// What a page is doing, as pages.json tells the mod. `icon` is a PNG path inside the app home.
struct PageState: Encodable, Equatable {
    var url: String?
    var title: String
    var loading: Bool
    var live: Bool
    var icon: String? = nil
    var fileFolder: URL? = nil

    // A failed first load keeps its address for Reload, but has no document to draw.
    func showsWebView(selected: Bool, hasDocument: Bool) -> Bool {
        selected && live && (loading || (url != nil && hasDocument))
    }
}

/// A link that asked for a new window. The mod adds it as a page beside its opener.
struct Opened: Encodable, Equatable {
    let n: Int
    let url: String
    let opener: String
}

struct PagesReport: Encodable, Equatable {
    let ack: Int?
    /// One value per helper launch, so the mod knows `opened` numbering started again.
    let run: String
    let pages: [String: PageState]
    let opened: [Opened]
    /// True while the page window has the keyboard; left out otherwise.
    var key: Bool? = nil
    var standin: String? = nil
    var standinPage: String? = nil
    var standinFull: Bool? = nil
    var standinWidth: Int? = nil
    var standinHeight: Int? = nil
}

/// The most recent new-window requests, numbered from 1 for this launch.
func appendOpened(_ list: [Opened], url: String, opener: String, keep: Int = 20) -> [Opened] {
    Array((list + [Opened(n: (list.last?.n ?? 0) + 1, url: url, opener: opener)]).suffix(keep))
}

struct PoolEntry {
    let id: String
    let live: Bool
    let lastShown: Double
}

/// At most `cap` pages keep a web view. The shown page always stays; hidden
/// pages are freed least recently shown first.
func evictions(_ entries: [PoolEntry], active: String?, cap: Int) -> [String] {
    let live = entries.filter(\.live)
    guard live.count > cap else { return [] }
    let hidden = live.filter { $0.id != active }.sorted { ($0.lastShown, $0.id) < ($1.lastShown, $1.id) }
    return hidden.prefix(live.count - max(cap, 1)).map(\.id)
}

/// Pages to create and to drop when the mod's list changes.
func reconcile(_ specs: [PageSpec], existing: Set<String>) -> (add: [PageSpec], remove: [String]) {
    let wanted = Set(specs.map(\.id))
    var seen = Set<String>()
    let add = specs.filter { !existing.contains($0.id) && seen.insert($0.id).inserted }
    return (add, existing.subtracting(wanted).sorted())
}

/// Whether the mod stopped writing slot.json. It rewrites the file at least every 10 s, so two
/// minutes of silence means its controller is gone, for example after a reload stranded it.
/// `now` and `freshAt` are system uptime, which pauses while the Mac sleeps.
func controllerGone(freshAt: TimeInterval, now: TimeInterval, after: TimeInterval = 120) -> Bool {
    now - freshAt > after
}

func hostExited(_ pid: pid_t?) -> Bool {
    guard let pid else { return false }
    return kill(pid, 0) != 0 && errno == ESRCH
}

func cleanSession(_ session: URL, retired: Bool) {
    try? FileManager.default.removeItem(at: session.appendingPathComponent("pid"))
    guard retired else { return }
    for name in ["slot.json", "pages.json"] { try? FileManager.default.removeItem(at: session.appendingPathComponent(name)) }
    _ = rmdir(session.path)
}
