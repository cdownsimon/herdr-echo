import AppKit
import Foundation
import QuickLookUI

private final class FilePreviewItem: NSObject, QLPreviewItem {
    let url: URL
    let title: String

    init(url: URL, title: String) {
        self.url = url
        self.title = title
        super.init()
    }

    var previewItemURL: URL? { url }
    var previewItemTitle: String? { title }
}

/// Native macOS Apple Quick Look (`QLPreviewView`) backend — default renderer for
/// Office documents (.docx, .pptx, .doc, .ppt, .rtf, .odt, .odp), Apple iWork
/// (.pages, .numbers, .key), and 3D models (.usdz, .obj, .stl, .dae).
final class QuickLookSlotView: NSObject, PreviewBackendView {
    let view: NSView
    let kind = "quicklook"
    var onStateChanged: (() -> Void)?
    var onSnapshotDirty: (() -> Void)?

    private let errorLabel = NSTextField(labelWithString: "")
    private var qlView: QLPreviewView?
    private var currentPath = ""
    private var currentVersion = ""
    private var currentAccess: PreviewFileAccess?
    private var readerFile: PreviewReaderFile?
    private var currentLabel = ""
    private var loadGeneration = 0
    private var visible = false
    private var loadError: String?

    override init() {
        self.view = NSView()
        super.init()
        view.wantsLayer = true
        if let ql = QLPreviewView(frame: .zero, style: .normal) {
            ql.translatesAutoresizingMaskIntoConstraints = false
            ql.autostarts = true
            ql.shouldCloseWithWindow = false
            view.addSubview(ql)
            NSLayoutConstraint.activate([
                ql.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                ql.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                ql.topAnchor.constraint(equalTo: view.topAnchor),
                ql.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ])
            self.qlView = ql
        } else {
            self.loadError = "Quick Look preview view could not initialize."
        }
        errorLabel.translatesAutoresizingMaskIntoConstraints = false
        errorLabel.alignment = .center
        errorLabel.lineBreakMode = .byWordWrapping
        errorLabel.maximumNumberOfLines = 4
        errorLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        errorLabel.isHidden = (loadError == nil)
        errorLabel.stringValue = loadError ?? ""
        view.addSubview(errorLabel)
        NSLayoutConstraint.activate([
            errorLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            errorLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            errorLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }

    func load(filePath: String, version: String, label: String, access: PreviewFileAccess = .direct) {
        if filePath == currentPath && version == currentVersion && currentAccess == access { return }
        loadGeneration &+= 1
        currentAccess = access
        currentLabel = label
        let sameFile = filePath == currentPath && qlView?.previewItem != nil
        currentPath = filePath
        currentVersion = version
        guard let ql = qlView else {
            errorLabel.stringValue = loadError ?? "Quick Look preview unavailable."
            errorLabel.isHidden = false
            onStateChanged?()
            return
        }
        loadError = nil
        errorLabel.isHidden = true

        let reader = PreviewReaderFile(filePath, access: access)
        let check = reader.map { validateQuickLookFile($0.path) } ?? .invalid
        guard check == .ok, let reader else {
            ql.previewItem = nil
            readerFile = nil
            loadError = (check == .limitExceeded)
                ? "Document exceeds Quick Look package preview limits."
                : "File is missing, empty, or has an invalid document header."
            errorLabel.stringValue = loadError ?? ""
            errorLabel.isHidden = false
            onSnapshotDirty?()
            onStateChanged?()
            return
        }

        let item = FilePreviewItem(url: URL(fileURLWithPath: reader.path), title: label)
        if sameFile {
            ql.previewItem = item
            ql.refreshPreviewItem()
        } else {
            ql.previewItem = item
        }
        readerFile = reader
        scheduleSettledSnapshot()
        onSnapshotDirty?()
        onStateChanged?()
    }

    private func scheduleSettledSnapshot() {
        guard visible, qlView?.previewItem != nil else { return }
        let generation = loadGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
            guard let self, self.visible, self.view.window?.isVisible == true,
                  self.loadGeneration == generation else { return }
            self.onSnapshotDirty?()
            self.onStateChanged?()
        }
    }

    func applyTheme(_ theme: PreviewTheme) {
        view.layer?.backgroundColor = theme.surface.cgColor
        errorLabel.textColor = theme.muted
    }

    func handleCommand(_ cmd: SlotCommand) -> Bool {
        if cmd.name == "quicklook.refresh", let access = currentAccess {
            currentAccess = nil
            load(filePath: currentPath, version: currentVersion, label: currentLabel, access: access)
        }
        return true
    }

    func handleKeyShortcut(_ event: NSEvent) -> Bool {
        return false
    }

    func onHide() {
        visible = false
        loadGeneration &+= 1
    }

    func onShow() {
        guard !visible else { return }
        visible = true
        scheduleSettledSnapshot()
    }

    func onClose() {
        onHide()
        qlView?.previewItem = nil
        qlView?.close()
        readerFile = nil
    }

    func docState() -> [String: Any] {
        return [
            "kind": "quicklook",
            "ready": qlView?.previewItem != nil && loadError == nil,
            "filePath": currentPath,
            "error": loadError ?? NSNull(),
        ]
    }
}
