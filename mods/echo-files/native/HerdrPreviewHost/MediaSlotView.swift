import AVFoundation
import AVKit
import AppKit
import Foundation
import QuartzCore

/// Liquid Glass pill scrubber for audio playback (aligned with bilalgursen/liquid-glass RangeSlider).
private final class AudioScrubberView: NSView {
    var progress: CGFloat = 0 { didSet { needsDisplay = true } }
    var accentColor: NSColor = .controlAccentColor { didSet { needsDisplay = true } }
    var trackColor: NSColor = NSColor.white.withAlphaComponent(0.16) { didSet { needsDisplay = true } }
    var thumbColor: NSColor = .white { didSet { needsDisplay = true } }
    var darkMode: Bool = true { didSet { needsDisplay = true } }
    var highContrast: Bool = false { didSet { needsDisplay = true } }
    var onSeek: ((CGFloat) -> Void)?

    private var dragging = false

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let b = bounds
        let trackH: CGFloat = 6
        let thumbW: CGFloat = dragging ? 26 : 22
        let thumbH: CGFloat = dragging ? 16 : 14
        let padX: CGFloat = thumbW * 0.5
        let trackW = max(1, b.width - padX * 2)
        let trackY = (b.height - trackH) * 0.5
        let clamped = max(0, min(1, progress))

        let trackRect = CGRect(x: padX, y: trackY, width: trackW, height: trackH)
        let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: trackH * 0.5, yRadius: trackH * 0.5)
        trackColor.setFill()
        trackPath.fill()

        let fillW = max(trackH, trackW * clamped)
        if clamped > 0.002 {
            let fillRect = CGRect(x: padX, y: trackY, width: min(trackW, fillW), height: trackH)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: trackH * 0.5, yRadius: trackH * 0.5)
            accentColor.setFill()
            fillPath.fill()
        }

        let thumbCX = padX + trackW * clamped
        let thumbRect = CGRect(x: thumbCX - thumbW * 0.5, y: (b.height - thumbH) * 0.5, width: thumbW, height: thumbH)
        let thumbPath = NSBezierPath(roundedRect: thumbRect, xRadius: thumbH * 0.5, yRadius: thumbH * 0.5)

        if !highContrast {
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow()
            shadow.shadowColor = NSColor.black.withAlphaComponent(darkMode ? 0.45 : 0.22)
            shadow.shadowBlurRadius = 6
            shadow.shadowOffset = NSSize(width: 0, height: -1.5)
            shadow.set()
            thumbColor.setFill()
            thumbPath.fill()
            NSGraphicsContext.restoreGraphicsState()
        } else {
            thumbColor.setFill()
            thumbPath.fill()
        }

        let rim = NSBezierPath(roundedRect: thumbRect.insetBy(dx: 0.5, dy: 0.5), xRadius: (thumbH - 1) * 0.5, yRadius: (thumbH - 1) * 0.5)
        (darkMode ? NSColor.white.withAlphaComponent(0.75) : NSColor.black.withAlphaComponent(0.18)).setStroke()
        rim.lineWidth = 1
        rim.stroke()
    }

    private func reportLocation(_ event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let padX: CGFloat = 12
        let usable = max(1, bounds.width - padX * 2)
        let frac = max(0, min(1, (pt.x - padX) / usable))
        progress = frac
        onSeek?(frac)
    }

    override func mouseDown(with event: NSEvent) {
        dragging = true
        needsDisplay = true
        reportLocation(event)
    }

    override func mouseDragged(with event: NSEvent) {
        reportLocation(event)
    }

    override func mouseUp(with event: NSEvent) {
        dragging = false
        needsDisplay = true
    }
}

/// Host view for the audio stage so radial ambient glow & artwork/capsule layers track bounds cleanly.
private final class AudioStageContainerView: NSView {
    let auraLayer = CAGradientLayer()
    var layoutTransport: ((CGFloat) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        auraLayer.type = .radial
        auraLayer.startPoint = CGPoint(x: 0.5, y: 0.5)
        auraLayer.endPoint = CGPoint(x: 1.0, y: 1.0)
        auraLayer.locations = [0.0, 0.45, 1.0]
        layer?.addSublayer(auraLayer)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not implemented")
    }

    override func layout() {
        super.layout()
        layoutTransport?(bounds.width)
        let side = min(bounds.width, bounds.height) * 0.92
        auraLayer.frame = CGRect(
            x: (bounds.width - side) * 0.5,
            y: (bounds.height - side) * 0.5 + 36,
            width: side,
            height: side
        )
    }
}

/// Sculpted Liquid Glass card/capsule wrapper with NSVisualEffectView, dome sheen, and specular rim.
private final class GlassCapsuleView: NSView {
    let cornerRadius: CGFloat
    let blurView = NSVisualEffectView()
    private let domeLayer = CAGradientLayer()
    private let rimLayer = CAShapeLayer()
    private let innerCatchLayer = CAShapeLayer()

    init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        layer?.cornerRadius = cornerRadius
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.36
        layer?.shadowRadius = 18
        layer?.shadowOffset = CGSize(width: 0, height: -6)

        blurView.translatesAutoresizingMaskIntoConstraints = false
        blurView.blendingMode = .withinWindow
        blurView.material = .hudWindow
        blurView.state = .active
        blurView.wantsLayer = true
        blurView.layer?.cornerRadius = cornerRadius
        blurView.layer?.masksToBounds = true
        addSubview(blurView)

        domeLayer.startPoint = CGPoint(x: 0.5, y: 1.0)
        domeLayer.endPoint = CGPoint(x: 0.5, y: 0.0)
        domeLayer.cornerRadius = cornerRadius
        blurView.layer?.addSublayer(domeLayer)

        rimLayer.fillColor = NSColor.clear.cgColor
        rimLayer.lineWidth = 1.0
        blurView.layer?.addSublayer(rimLayer)

        innerCatchLayer.fillColor = NSColor.clear.cgColor
        innerCatchLayer.lineWidth = 1.0
        blurView.layer?.addSublayer(innerCatchLayer)

        NSLayoutConstraint.activate([
            blurView.leadingAnchor.constraint(equalTo: leadingAnchor),
            blurView.trailingAnchor.constraint(equalTo: trailingAnchor),
            blurView.topAnchor.constraint(equalTo: topAnchor),
            blurView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not implemented")
    }

    override func layout() {
        super.layout()
        let b = blurView.bounds
        let r = min(cornerRadius, min(b.width, b.height) * 0.5)
        blurView.layer?.cornerRadius = r
        layer?.cornerRadius = r
        domeLayer.frame = b
        domeLayer.cornerRadius = r
        rimLayer.frame = b
        innerCatchLayer.frame = b
        rimLayer.path = CGPath(roundedRect: b.insetBy(dx: 0.5, dy: 0.5), cornerWidth: r, cornerHeight: r, transform: nil)
        innerCatchLayer.path = CGPath(roundedRect: b.insetBy(dx: 1.5, dy: 1.5), cornerWidth: max(0, r - 1), cornerHeight: max(0, r - 1), transform: nil)
    }

    func applyTheme(_ theme: PreviewTheme) {
        let dark = theme.dark
        let opaque = theme.solid || theme.contrast
        let active = theme.windowActive
        blurView.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        if opaque {
            blurView.material = .windowBackground
            blurView.state = .inactive
            blurView.layer?.backgroundColor = theme.popover.withAlphaComponent(1.0).cgColor
            domeLayer.isHidden = true
        } else {
            blurView.material = dark ? .hudWindow : .popover
            blurView.state = active ? .active : .inactive
            blurView.layer?.backgroundColor = (dark ? theme.popover.withAlphaComponent(0.68) : theme.popover.withAlphaComponent(0.78)).cgColor
            domeLayer.isHidden = !active
            domeLayer.colors = dark
                ? [NSColor.white.withAlphaComponent(0.13).cgColor, NSColor.white.withAlphaComponent(0.02).cgColor, NSColor(srgbRed: 0.66, green: 0.80, blue: 1.0, alpha: 0.05).cgColor]
                : [NSColor.white.withAlphaComponent(0.76).cgColor, NSColor.white.withAlphaComponent(0.18).cgColor, NSColor.white.withAlphaComponent(0.05).cgColor]
        }
        rimLayer.strokeColor = theme.contrast
            ? (dark ? NSColor.white.withAlphaComponent(0.45).cgColor : theme.border.cgColor)
            : (dark ? NSColor.white.withAlphaComponent(active ? 0.16 : 0.10).cgColor : NSColor.black.withAlphaComponent(active ? 0.11 : 0.08).cgColor)
        innerCatchLayer.strokeColor = (opaque || !active)
            ? NSColor.clear.cgColor
            : (dark ? NSColor.white.withAlphaComponent(0.18).cgColor : NSColor.white.withAlphaComponent(0.85).cgColor)
        let baseShadow: Float = theme.contrast ? 0.0 : (dark ? 0.42 : 0.14)
        layer?.shadowOpacity = active ? baseShadow : baseShadow * 0.55
    }
}

/// Native macOS AVKit media backend supporting hardware-decoded VideoToolbox video
/// and a layered Liquid Glass audio stage with sculpted artwork tile, radial ambient glow,
/// floating frosted transport capsule, Space/arrow shortcuts, and pause-on-hide safety.
final class MediaSlotView: NSObject, PreviewBackendView {
    let view: NSView
    let kind = "media"
    var onStateChanged: (() -> Void)?
    var onSnapshotDirty: (() -> Void)?

    private let playerView = AVPlayerView()
    private let audioStage = AudioStageContainerView()
    private let artworkCard = GlassCapsuleView(cornerRadius: 28)
    private let artworkView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let metaStack = NSStackView()

    // Floating inset Liquid Glass audio transport capsule
    private let transportBar = GlassCapsuleView(cornerRadius: 27)
    private let backBtn = NSButton()
    private let playBtn = NSButton()
    private let fwdBtn = NSButton()
    private let elapsedLabel = NSTextField(labelWithString: "00:00")
    private let scrubber = AudioScrubberView()
    private let durationLabel = NSTextField(labelWithString: "00:00")
    private let muteBtn = NSButton()
    private let rateBtn = NSButton(title: "1×", target: nil, action: nil)

    private let errorBanner = NSTextField(labelWithString: "")

    private let makePlayer: (AVPlayerItem) -> AVPlayer
    private var player: AVPlayer?
    private var statusObs: NSKeyValueObservation?
    private var rateObs: NSKeyValueObservation?
    private var timeObserver: Any?
    private var currentPath = ""
    private var currentVersion = ""
    private var mediaLoadGen = 0
    private var metadataTask: Task<Void, Never>?
    private var isAudioOnly = false
    private var isReady = false
    private var isPlaying = false
    private var currentTimeSec: Double = 0
    private var durationSec: Double = 0
    private var playbackRate: Float = 1.0
    private var loadError: String?
    private var currentTheme: PreviewTheme?

    private static let audioExts: Set<String> = ["mp3", "m4a", "wav", "flac", "ogg", "aac", "aiff", "aif", "caf"]
    private static let rates: [Float] = [1.0, 1.25, 1.5, 2.0, 0.5]

    init(makePlayer: @escaping (AVPlayerItem) -> AVPlayer = { AVPlayer(playerItem: $0) }) {
        self.makePlayer = makePlayer
        self.view = NSView()
        super.init()
        setupViews()
    }

    private func setupViews() {
        view.wantsLayer = true

        audioStage.translatesAutoresizingMaskIntoConstraints = false
        audioStage.isHidden = true

        artworkView.translatesAutoresizingMaskIntoConstraints = false
        artworkView.imageScaling = .scaleProportionallyUpOrDown
        artworkView.wantsLayer = true
        artworkView.layer?.cornerRadius = 26
        artworkView.layer?.masksToBounds = true
        artworkCard.blurView.addSubview(artworkView)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 20, weight: .semibold)
        titleLabel.alignment = .center
        titleLabel.lineBreakMode = .byTruncatingTail

        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false
        subtitleLabel.font = NSFont.systemFont(ofSize: 13.5, weight: .regular)
        subtitleLabel.alignment = .center
        subtitleLabel.lineBreakMode = .byTruncatingTail

        metaStack.translatesAutoresizingMaskIntoConstraints = false
        metaStack.orientation = .horizontal
        metaStack.spacing = 6
        metaStack.alignment = .centerY

        // Floating transport capsule controls
        configureTransportIcon(backBtn, symbol: "gobackward.15", fallback: "−15", tip: "Back 15s", action: #selector(skipBackAction), size: 14)
        configureTransportIcon(playBtn, symbol: "play.fill", fallback: "▶", tip: "Play / Pause (Space)", action: #selector(togglePlayAction), size: 15)
        playBtn.wantsLayer = true
        playBtn.layer?.cornerRadius = 18
        playBtn.layer?.borderWidth = 1
        configureTransportIcon(fwdBtn, symbol: "goforward.15", fallback: "+15", tip: "Forward 15s", action: #selector(skipFwdAction), size: 14)
        configureTransportIcon(muteBtn, symbol: "speaker.wave.2.fill", fallback: "🔊", tip: "Mute (M)", action: #selector(toggleMuteAction), size: 13)

        rateBtn.translatesAutoresizingMaskIntoConstraints = false
        rateBtn.bezelStyle = .inline
        rateBtn.isBordered = false
        rateBtn.wantsLayer = true
        rateBtn.layer?.cornerRadius = 11
        rateBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        rateBtn.toolTip = "Playback Speed"
        rateBtn.target = self
        rateBtn.action = #selector(cycleRateAction)

        for lbl in [elapsedLabel, durationLabel] {
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
            lbl.alignment = .center
            lbl.setContentHuggingPriority(.defaultHigh, for: .horizontal)
            lbl.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(460), for: .horizontal)
        }

        scrubber.translatesAutoresizingMaskIntoConstraints = false
        scrubber.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scrubber.onSeek = { [weak self] frac in
            guard let self, let p = self.player, self.durationSec > 0 else { return }
            let sec = Double(frac) * self.durationSec
            self.currentTimeSec = sec
            self.elapsedLabel.stringValue = MediaSlotView.formatClock(sec)
            p.seek(to: CMTime(seconds: sec, preferredTimescale: 600))
            self.onStateChanged?()
        }

        for sub in [backBtn, playBtn, fwdBtn, elapsedLabel, scrubber, durationLabel, muteBtn, rateBtn] {
            transportBar.blurView.addSubview(sub)
        }

        audioStage.addSubview(artworkCard)
        audioStage.addSubview(titleLabel)
        audioStage.addSubview(subtitleLabel)
        audioStage.addSubview(metaStack)
        audioStage.addSubview(transportBar)

        playerView.translatesAutoresizingMaskIntoConstraints = false
        playerView.controlsStyle = .inline
        playerView.showsFullScreenToggleButton = false
        playerView.allowsPictureInPicturePlayback = true
        playerView.updatesNowPlayingInfoCenter = false

        errorBanner.translatesAutoresizingMaskIntoConstraints = false
        errorBanner.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        errorBanner.alignment = .center
        errorBanner.lineBreakMode = .byWordWrapping
        errorBanner.maximumNumberOfLines = 3
        errorBanner.isHidden = true

        view.addSubview(audioStage)
        view.addSubview(playerView)
        view.addSubview(errorBanner)

        for subview in [titleLabel, subtitleLabel, errorBanner, metaStack, artworkView, playerView] {
            subview.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        let preferredBarWidth = transportBar.widthAnchor.constraint(equalToConstant: 660)
        preferredBarWidth.priority = NSLayoutConstraint.Priority(400)
        let barHeight = transportBar.heightAnchor.constraint(equalToConstant: 54)
        let minTrack = scrubber.widthAnchor.constraint(greaterThanOrEqualToConstant: 56)
        minTrack.priority = NSLayoutConstraint.Priority(490)

        // Keep the button row intact and move the timeline below it in narrow panes.
        let inlineStart = elapsedLabel.leadingAnchor.constraint(equalTo: fwdBtn.trailingAnchor, constant: 10)
        let inlineEnd = durationLabel.trailingAnchor.constraint(equalTo: muteBtn.leadingAnchor, constant: -8)
        inlineStart.priority = NSLayoutConstraint.Priority(480)
        inlineEnd.priority = NSLayoutConstraint.Priority(480)
        let stackedStart = elapsedLabel.leadingAnchor.constraint(equalTo: backBtn.leadingAnchor)
        let stackedEnd = durationLabel.trailingAnchor.constraint(equalTo: rateBtn.trailingAnchor)
        audioStage.layoutTransport = { width in
            let stacked = width < 420
            guard stackedStart.isActive != stacked else { return }
            barHeight.constant = stacked ? 88 : 54
            stackedStart.isActive = stacked
            stackedEnd.isActive = stacked
        }

        NSLayoutConstraint.activate([
            audioStage.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            audioStage.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            audioStage.topAnchor.constraint(equalTo: view.topAnchor),
            audioStage.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            artworkCard.centerXAnchor.constraint(equalTo: audioStage.centerXAnchor),
            artworkCard.centerYAnchor.constraint(equalTo: audioStage.centerYAnchor, constant: -56),
            artworkCard.widthAnchor.constraint(equalToConstant: 172),
            artworkCard.heightAnchor.constraint(equalToConstant: 172),

            artworkView.leadingAnchor.constraint(equalTo: artworkCard.blurView.leadingAnchor, constant: 2),
            artworkView.trailingAnchor.constraint(equalTo: artworkCard.blurView.trailingAnchor, constant: -2),
            artworkView.topAnchor.constraint(equalTo: artworkCard.blurView.topAnchor, constant: 2),
            artworkView.bottomAnchor.constraint(equalTo: artworkCard.blurView.bottomAnchor, constant: -2),

            titleLabel.topAnchor.constraint(equalTo: artworkCard.bottomAnchor, constant: 22),
            titleLabel.leadingAnchor.constraint(equalTo: audioStage.leadingAnchor, constant: 28),
            titleLabel.trailingAnchor.constraint(equalTo: audioStage.trailingAnchor, constant: -28),

            subtitleLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 4),
            subtitleLabel.leadingAnchor.constraint(equalTo: audioStage.leadingAnchor, constant: 28),
            subtitleLabel.trailingAnchor.constraint(equalTo: audioStage.trailingAnchor, constant: -28),

            metaStack.topAnchor.constraint(equalTo: subtitleLabel.bottomAnchor, constant: 12),
            metaStack.centerXAnchor.constraint(equalTo: audioStage.centerXAnchor),
            metaStack.widthAnchor.constraint(lessThanOrEqualTo: audioStage.widthAnchor),

            transportBar.centerXAnchor.constraint(equalTo: audioStage.centerXAnchor),
            transportBar.bottomAnchor.constraint(equalTo: audioStage.bottomAnchor, constant: -20),
            barHeight,
            transportBar.leadingAnchor.constraint(greaterThanOrEqualTo: audioStage.leadingAnchor, constant: 18),
            transportBar.trailingAnchor.constraint(lessThanOrEqualTo: audioStage.trailingAnchor, constant: -18),
            preferredBarWidth,

            backBtn.leadingAnchor.constraint(equalTo: transportBar.blurView.leadingAnchor, constant: 12),
            backBtn.centerYAnchor.constraint(equalTo: playBtn.centerYAnchor),
            backBtn.widthAnchor.constraint(equalToConstant: 30),
            backBtn.heightAnchor.constraint(equalToConstant: 30),

            playBtn.leadingAnchor.constraint(equalTo: backBtn.trailingAnchor, constant: 4),
            playBtn.centerYAnchor.constraint(equalTo: transportBar.blurView.topAnchor, constant: 27),
            playBtn.widthAnchor.constraint(equalToConstant: 36),
            playBtn.heightAnchor.constraint(equalToConstant: 36),

            fwdBtn.leadingAnchor.constraint(equalTo: playBtn.trailingAnchor, constant: 4),
            fwdBtn.centerYAnchor.constraint(equalTo: playBtn.centerYAnchor),
            fwdBtn.widthAnchor.constraint(equalToConstant: 30),
            fwdBtn.heightAnchor.constraint(equalToConstant: 30),

            inlineStart,
            elapsedLabel.centerYAnchor.constraint(equalTo: scrubber.centerYAnchor),
            elapsedLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 38),

            scrubber.leadingAnchor.constraint(equalTo: elapsedLabel.trailingAnchor, constant: 10),
            scrubber.centerYAnchor.constraint(equalTo: transportBar.blurView.bottomAnchor, constant: -27),
            minTrack,
            scrubber.heightAnchor.constraint(equalToConstant: 24),
            scrubber.trailingAnchor.constraint(equalTo: durationLabel.leadingAnchor, constant: -10),

            durationLabel.centerYAnchor.constraint(equalTo: scrubber.centerYAnchor),
            inlineEnd,
            durationLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 38),

            muteBtn.centerYAnchor.constraint(equalTo: playBtn.centerYAnchor),
            muteBtn.trailingAnchor.constraint(equalTo: rateBtn.leadingAnchor, constant: -4),
            muteBtn.widthAnchor.constraint(equalToConstant: 28),
            muteBtn.heightAnchor.constraint(equalToConstant: 28),

            rateBtn.centerYAnchor.constraint(equalTo: playBtn.centerYAnchor),
            rateBtn.trailingAnchor.constraint(equalTo: transportBar.blurView.trailingAnchor, constant: -12),
            rateBtn.widthAnchor.constraint(equalToConstant: 34),
            rateBtn.heightAnchor.constraint(equalToConstant: 24),

            playerView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            playerView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            playerView.topAnchor.constraint(equalTo: view.topAnchor),
            playerView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            errorBanner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            errorBanner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorBanner.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            errorBanner.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }

    private func configureTransportIcon(_ btn: NSButton, symbol: String, fallback: String, tip: String, action: Selector, size: CGFloat) {
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.bezelStyle = .inline
        btn.isBordered = false
        btn.toolTip = tip
        btn.target = self
        btn.action = action
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: tip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: size, weight: .medium)
            btn.image = img.withSymbolConfiguration(cfg)
            btn.title = ""
        } else {
            btn.title = fallback
        }
    }

    private func setMetaPills(_ items: [String]) {
        for sub in metaStack.arrangedSubviews {
            metaStack.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }
        let dark = currentTheme?.dark ?? true
        let pillBg = currentTheme?.contrast == true
            ? (currentTheme?.raised ?? NSColor.controlBackgroundColor)
            : (dark ? NSColor.white.withAlphaComponent(0.06) : NSColor.black.withAlphaComponent(0.055))
        let pillBorder = currentTheme?.border ?? NSColor.white.withAlphaComponent(0.12)
        let fg = currentTheme?.muted ?? NSColor.secondaryLabelColor

        for text in items where !text.isEmpty {
            let box = NSView()
            box.wantsLayer = true
            box.layer?.cornerRadius = 10
            box.layer?.borderWidth = 1
            box.layer?.backgroundColor = pillBg.cgColor
            box.layer?.borderColor = pillBorder.cgColor
            box.translatesAutoresizingMaskIntoConstraints = false

            let lbl = NSTextField(labelWithString: text)
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
            lbl.textColor = fg
            lbl.lineBreakMode = .byTruncatingTail
            lbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            box.addSubview(lbl)
            NSLayoutConstraint.activate([
                lbl.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 9),
                lbl.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -9),
                lbl.topAnchor.constraint(equalTo: box.topAnchor, constant: 3),
                lbl.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -3),
            ])
            metaStack.addArrangedSubview(box)
        }
    }

    private func setAudioLayout(_ audio: Bool) {
        isAudioOnly = audio
        audioStage.isHidden = !audio
        playerView.isHidden = audio
        view.layoutSubtreeIfNeeded()
    }

    private func updateTransportUI() {
        let playSym = isPlaying ? "pause.fill" : "play.fill"
        if let img = NSImage(systemSymbolName: playSym, accessibilityDescription: isPlaying ? "Pause" : "Play") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
            playBtn.image = img.withSymbolConfiguration(cfg)
        }
        let muted = player?.isMuted ?? false
        let volSym = muted ? "speaker.slash.fill" : "speaker.wave.2.fill"
        if let img = NSImage(systemSymbolName: volSym, accessibilityDescription: muted ? "Unmute" : "Mute") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
            muteBtn.image = img.withSymbolConfiguration(cfg)
        }
        elapsedLabel.stringValue = MediaSlotView.formatClock(currentTimeSec)
        durationLabel.stringValue = MediaSlotView.formatClock(durationSec, rounded: true)
        scrubber.progress = durationSec > 0 ? CGFloat(currentTimeSec / durationSec) : 0
        rateBtn.title = playbackRate == floor(playbackRate) ? "\(Int(playbackRate))×" : String(format: "%.2g×", playbackRate)
    }

    private static func formatClock(_ sec: Double, rounded: Bool = false) -> String {
        guard sec.isFinite && sec >= 0 else { return "00:00" }
        let total = Int(rounded ? sec.rounded() : sec.rounded(.down))
        return String(format: "%02d:%02d", total / 60, total % 60)
    }

    private var currentAccess: PreviewFileAccess?
    private var readerFile: PreviewReaderFile?

    private func teardownPlayer() {
        mediaLoadGen += 1
        currentAccess = nil
        metadataTask?.cancel()
        metadataTask = nil
        if let obs = timeObserver, let p = player {
            p.removeTimeObserver(obs)
        }
        timeObserver = nil
        statusObs?.invalidate()
        statusObs = nil
        rateObs?.invalidate()
        rateObs = nil
        player?.pause()
        playerView.player = nil
        player = nil
        readerFile = nil
        isReady = false
        isPlaying = false
        currentTimeSec = 0
        durationSec = 0
        playbackRate = 1.0
        updateTransportUI()
    }

    func load(filePath: String, version: String, label: String, access: PreviewFileAccess = .direct) {
        if filePath == currentPath && version == currentVersion && access == currentAccess { return }
        teardownPlayer()
        currentAccess = access
        currentPath = filePath
        currentVersion = version
        loadError = nil
        errorBanner.isHidden = true

        let url = URL(fileURLWithPath: filePath)
        let ext = url.pathExtension.lowercased()
        let audioByExt = MediaSlotView.audioExts.contains(ext)
        setAudioLayout(audioByExt)
        titleLabel.stringValue = label
        subtitleLabel.stringValue = ext.uppercased() + " Audio"
        setMetaPills([ext.uppercased(), "Loading…"])
        artworkView.image = defaultAudioGlyph()

        if access == .direct {
            finishLoad(PreviewReaderFile.open(filePath, access: access), label: label, ext: ext)
            return
        }
        let loadGen = mediaLoadGen
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = PreviewReaderFile.open(filePath, access: access)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.mediaLoadGen == loadGen else { return }
                self.finishLoad(result, label: label, ext: ext)
            }
        }
    }

    private func finishLoad(_ result: Result<PreviewReaderFile, PreviewReaderFile.OpenError>, label: String, ext: String) {
        guard case .success(let reader) = result, let asset = previewMediaAsset(reader.path) else {
            if case .failure(.tooLarge(let maxBytes)) = result {
                loadError = "Linked media exceeds the \(maxBytes / 1024 / 1024) MB confined preview limit. Open the file directly or use “Open in” to play it."
                setMetaPills([ext.uppercased(), "Too Large"])
            } else {
                loadError = "Unable to read a non-empty regular media file."
                setMetaPills([ext.uppercased()])
            }
            errorBanner.stringValue = loadError ?? ""
            errorBanner.isHidden = false
            onSnapshotDirty?()
            onStateChanged?()
            return
        }
        readerFile = reader
        let item = AVPlayerItem(asset: asset)
        let p = makePlayer(item)
        p.actionAtItemEnd = .pause
        self.player = p
        self.playerView.player = p
        let loadGen = self.mediaLoadGen

        statusObs = item.observe(\.status, options: [.new, .initial]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self, self.player === p else { return }
                switch observed.status {
                case .readyToPlay:
                    self.isReady = true
                    self.loadError = nil
                    self.errorBanner.isHidden = true
                    let dur = CMTimeGetSeconds(observed.duration)
                    self.durationSec = dur.isFinite && dur > 0 ? dur : 0
                    self.updateTransportUI()
                    self.inspectAssetMetadata(asset: asset, label: label, ext: ext, gen: loadGen)
                    self.onSnapshotDirty?()
                    self.onStateChanged?()
                case .failed:
                    self.isReady = false
                    let msg = observed.error?.localizedDescription ?? "Unsupported media format for native AVKit."
                    self.loadError = msg
                    self.errorBanner.stringValue = "Native AVKit cannot decode this file:\n\(msg)"
                    self.errorBanner.isHidden = false
                    self.onStateChanged?()
                default:
                    break
                }
            }
        }

        rateObs = p.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self, self.player === p else { return }
                self.isPlaying = (observed.timeControlStatus == .playing)
                self.updateTransportUI()
                self.onStateChanged?()
            }
        }

        let interval = CMTime(seconds: 0.15, preferredTimescale: 600)
        timeObserver = p.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] t in
            guard let self, self.player === p else { return }
            let sec = CMTimeGetSeconds(t)
            if sec.isFinite && sec >= 0 {
                self.currentTimeSec = sec
                self.updateTransportUI()
            }
        }

        onSnapshotDirty?()
        onStateChanged?()
    }

    private func inspectAssetMetadata(asset: AVURLAsset, label: String, ext: String, gen: Int) {
        metadataTask?.cancel()
        metadataTask = Task { @MainActor [weak self] in
            guard !Task.isCancelled else { return }
            let videoTracks = (try? await asset.loadTracks(withMediaType: .video)) ?? []
            guard !Task.isCancelled else { return }
            let hasVideo = !videoTracks.isEmpty
            let common = (try? await asset.load(.commonMetadata)) ?? []
            var title = label
            var artist = ""
            var album = ""
            var artData: Data?
            for item in common {
                if Task.isCancelled { return }
                if item.commonKey == .commonKeyTitle, let s = try? await item.load(.stringValue), !s.isEmpty { title = s }
                if item.commonKey == .commonKeyArtist, let s = try? await item.load(.stringValue), !s.isEmpty { artist = s }
                if item.commonKey == .commonKeyAlbumName, let s = try? await item.load(.stringValue), !s.isEmpty { album = s }
                if item.commonKey == .commonKeyArtwork, let data = try? await item.load(.dataValue) { artData = data }
            }
            let audioTracks = (try? await asset.loadTracks(withMediaType: .audio)) ?? []
            var kbps = 0
            if let firstAudio = audioTracks.first, let rate = try? await firstAudio.load(.estimatedDataRate), rate > 0 {
                kbps = Int(round(rate / 1000))
            }
            guard let self,
                  !Task.isCancelled,
                  self.mediaLoadGen == gen,
                  self.player?.currentItem?.asset === asset else { return }
            if !hasVideo && !self.isAudioOnly {
                self.setAudioLayout(true)
            } else if hasVideo && self.isAudioOnly {
                self.setAudioLayout(false)
            }
            guard self.isAudioOnly else { return }
            self.titleLabel.stringValue = title
            let subParts = [artist, album].filter { !$0.isEmpty }
            self.subtitleLabel.stringValue = subParts.isEmpty ? "\(ext.uppercased()) Audio" : subParts.joined(separator: " — ")
            if let artData, let img = NSImage(data: artData) {
                self.artworkView.image = img
                self.artworkView.imageScaling = .scaleProportionallyUpOrDown
            } else {
                self.artworkView.image = self.defaultAudioGlyph()
                self.artworkView.imageScaling = .scaleProportionallyDown
            }
            var tech: [String] = [ext.uppercased()]
            if self.durationSec > 0 {
                let total = Int(self.durationSec.rounded())
                tech.append(String(format: "%d:%02d", total / 60, total % 60))
            }
            if kbps > 0 { tech.append("\(kbps) kbps") }
            self.setMetaPills(tech)
            self.onSnapshotDirty?()
            self.onStateChanged?()
        }
    }

    private func defaultAudioGlyph() -> NSImage? {
        guard let base = NSImage(systemSymbolName: "waveform", accessibilityDescription: "Audio") else { return nil }
        let cfg = NSImage.SymbolConfiguration(pointSize: 72, weight: .semibold)
        return base.withSymbolConfiguration(cfg)
    }

    func applyTheme(_ theme: PreviewTheme) {
        currentTheme = theme
        let dark = theme.dark
        let opaque = theme.solid || theme.contrast

        view.layer?.backgroundColor = theme.surface.cgColor
        audioStage.layer?.backgroundColor = theme.surface.cgColor

        // Subtle radial ambient glow behind artwork (gives clear glass depth; disabled in Solid/Contrast)
        audioStage.auraLayer.isHidden = opaque
        if !opaque {
            audioStage.auraLayer.colors = [
                theme.accent.withAlphaComponent(dark ? 0.18 : 0.12).cgColor,
                theme.accent.withAlphaComponent(dark ? 0.05 : 0.03).cgColor,
                theme.accent.withAlphaComponent(0.0).cgColor,
            ]
        }

        artworkCard.applyTheme(theme)
        transportBar.applyTheme(theme)

        artworkView.contentTintColor = theme.accent
        titleLabel.textColor = theme.foreground
        subtitleLabel.textColor = theme.muted
        errorBanner.textColor = theme.muted

        for btn in [backBtn, fwdBtn, muteBtn, rateBtn] {
            btn.contentTintColor = theme.foreground
        }
        playBtn.contentTintColor = theme.contrast
            ? (parseHexColor(theme.accentFgHex) ?? .white)
            : theme.foreground
        playBtn.layer?.backgroundColor = theme.contrast
            ? theme.accent.cgColor
            : (dark ? NSColor.white.withAlphaComponent(0.18).cgColor : NSColor.white.withAlphaComponent(0.92).cgColor)
        playBtn.layer?.borderColor = theme.contrast
            ? theme.border.cgColor
            : (dark ? NSColor.white.withAlphaComponent(0.24).cgColor : NSColor.black.withAlphaComponent(0.10).cgColor)

        elapsedLabel.textColor = theme.muted
        durationLabel.textColor = theme.muted

        scrubber.accentColor = theme.accent
        scrubber.trackColor = dark ? NSColor.white.withAlphaComponent(0.15) : NSColor.black.withAlphaComponent(0.12)
        scrubber.thumbColor = dark ? NSColor.white : NSColor.white
        scrubber.darkMode = dark
        scrubber.highContrast = theme.contrast
        updateTransportUI()
    }

    @objc private func togglePlayAction() {
        guard let p = player else { return }
        if p.timeControlStatus == .playing {
            p.pause()
        } else {
            if durationSec > 0 && currentTimeSec >= durationSec - 0.05 {
                p.seek(to: .zero)
                currentTimeSec = 0
            }
            p.playImmediately(atRate: playbackRate)
        }
        updateTransportUI()
        onStateChanged?()
    }

    @objc private func skipBackAction() {
        guard let p = player else { return }
        let t = max(0, currentTimeSec - 15)
        p.seek(to: CMTime(seconds: t, preferredTimescale: 600))
        currentTimeSec = t
        updateTransportUI()
        onStateChanged?()
    }

    @objc private func skipFwdAction() {
        guard let p = player else { return }
        let t = durationSec > 0 ? min(durationSec, currentTimeSec + 15) : currentTimeSec + 15
        p.seek(to: CMTime(seconds: t, preferredTimescale: 600))
        currentTimeSec = t
        updateTransportUI()
        onStateChanged?()
    }

    @objc private func toggleMuteAction() {
        guard let p = player else { return }
        p.isMuted.toggle()
        updateTransportUI()
        onStateChanged?()
    }

    @objc private func cycleRateAction() {
        let idx = MediaSlotView.rates.firstIndex(where: { abs($0 - playbackRate) < 0.05 }) ?? 0
        playbackRate = MediaSlotView.rates[(idx + 1) % MediaSlotView.rates.count]
        if isPlaying { player?.rate = playbackRate }
        updateTransportUI()
        onStateChanged?()
    }

    func handleCommand(_ cmd: SlotCommand) -> Bool {
        // Retry commands on the next dock tick while the private copy is pending.
        guard let p = player else { return currentAccess == nil || loadError != nil }
        switch cmd.name {
        case "media.togglePlay":
            togglePlayAction()
            return true
        case "media.play":
            p.playImmediately(atRate: playbackRate)
        case "media.pause":
            p.pause()
        case "media.toggleMute":
            p.isMuted.toggle()
        case "media.seek":
            if let sec = cmd.num, sec.isFinite {
                let clamped = max(0, durationSec > 0 ? min(durationSec, sec) : sec)
                p.seek(to: CMTime(seconds: clamped, preferredTimescale: 600))
                currentTimeSec = clamped
            }
        case "media.setRate":
            if let rate = cmd.num, rate >= 0.25, rate <= 4.0 {
                playbackRate = Float(rate)
                if isPlaying { p.rate = playbackRate }
            }
        default:
            break
        }
        updateTransportUI()
        onSnapshotDirty?()
        onStateChanged?()
        return true
    }

    func handleKeyShortcut(_ event: NSEvent) -> Bool {
        guard let p = player else { return false }
        let mods = event.modifierFlags.intersection([.command, .shift, .control, .option])
        guard mods.isEmpty else { return false }
        switch event.keyCode {
        case 49: // Space
            togglePlayAction()
            return true
        case 123: // Left arrow (-5s)
            let t = max(0, currentTimeSec - 5)
            p.seek(to: CMTime(seconds: t, preferredTimescale: 600))
            currentTimeSec = t
            updateTransportUI()
            onStateChanged?()
            return true
        case 124: // Right arrow (+5s)
            let t = durationSec > 0 ? min(durationSec, currentTimeSec + 5) : currentTimeSec + 5
            p.seek(to: CMTime(seconds: t, preferredTimescale: 600))
            currentTimeSec = t
            updateTransportUI()
            onStateChanged?()
            return true
        default:
            if event.charactersIgnoringModifiers?.lowercased() == "m" {
                p.isMuted.toggle()
                updateTransportUI()
                onStateChanged?()
                return true
            }
            return false
        }
    }

    func onHide() {
        // A waiting item still has playback intent. Cancel it before it can become ready offscreen.
        if let player, player.timeControlStatus != .paused || player.rate != 0 {
            player.pause()
            isPlaying = false
            updateTransportUI()
            onStateChanged?()
        }
    }

    func onShow() {}

    func onClose() {
        teardownPlayer()
    }

    func docState() -> [String: Any] {
        return [
            "kind": "media",
            "isAudio": isAudioOnly,
            "ready": isReady,
            "playing": isPlaying,
            "muted": player?.isMuted ?? false,
            "currentTime": currentTimeSec,
            "duration": durationSec,
            "rate": Double(playbackRate),
            "error": loadError ?? NSNull(),
        ]
    }
}
