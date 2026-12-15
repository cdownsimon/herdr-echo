import AppKit
import QuartzCore

/// Shared Liquid Glass floating Find capsule used by WebSlotView (with Aa / .* toggles)
/// and PdfSlotView. Aligns with Herdr's `glassSurface(..., "popover")` and
/// `bilalgursen/liquid-glass` GlassInput / GlassSearch (frosted translucency, top specular
/// dome & catchlight, recessed pill input well with clear droplet, SF Symbol nav icons,
/// 200 ms horizontal error shake, and strict Contrast / Solid / Reduce-Motion fallbacks).
final class GlassFindBar: NSView, NSTextFieldDelegate {
    let showToggles: Bool

    var onQueryChanged: ((String) -> Void)?
    var onStep: ((Int) -> Void)?
    var onClose: (() -> Void)?
    var onToggleCase: (() -> Void)?
    var onToggleRegex: (() -> Void)?

    private let blurView = NSVisualEffectView()
    private let domeLayer = CAGradientLayer()
    private let rimLayer = CAShapeLayer()
    private let bottomCatchLayer = CAShapeLayer()

    private let fieldWell = NSView()
    private let searchIcon = NSImageView()
    let textField = NSTextField()
    private let clearBtn = NSButton()
    private let controlsStack = NSStackView()

    private let toggleWell = NSView()
    private let caseBtn = NSButton(title: "Aa", target: nil, action: nil)
    private let regexBtn = NSButton(title: ".*", target: nil, action: nil)

    private let countLabel = NSTextField(labelWithString: "")
    private let prevBtn = NSButton()
    private let nextBtn = NSButton()
    private let closeBtn = NSButton()
    private var searchIconWidth: NSLayoutConstraint!
    private var searchIconGap: NSLayoutConstraint!
    private var clearBtnWidth: NSLayoutConstraint!

    private var currentTheme: PreviewTheme?
    private var caseActive = false
    private var regexActive = false
    private var invalidRegex = false
    private var truncatedSearch = false
    private var matchTotal = 0

    init(placeholder: String, showToggles: Bool) {
        self.showToggles = showToggles
        super.init(frame: .zero)
        setupView(placeholder: placeholder)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not implemented")
    }

    private func setupView(placeholder: String) {
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        layer?.cornerRadius = 18
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.34
        layer?.shadowRadius = 14
        layer?.shadowOffset = CGSize(width: 0, height: -4)

        blurView.translatesAutoresizingMaskIntoConstraints = false
        blurView.blendingMode = .withinWindow
        blurView.material = .popover
        blurView.state = .active
        blurView.wantsLayer = true
        blurView.layer?.cornerRadius = 18
        blurView.layer?.masksToBounds = true
        addSubview(blurView)

        domeLayer.startPoint = CGPoint(x: 0.5, y: 1.0)
        domeLayer.endPoint = CGPoint(x: 0.5, y: 0.0)
        domeLayer.cornerRadius = 18
        blurView.layer?.addSublayer(domeLayer)

        rimLayer.fillColor = NSColor.clear.cgColor
        rimLayer.lineWidth = 1.0
        blurView.layer?.addSublayer(rimLayer)

        bottomCatchLayer.fillColor = NSColor.clear.cgColor
        bottomCatchLayer.lineWidth = 1.0
        blurView.layer?.addSublayer(bottomCatchLayer)

        // Recessed pill input well
        fieldWell.translatesAutoresizingMaskIntoConstraints = false
        fieldWell.wantsLayer = true
        fieldWell.layer?.cornerRadius = 13
        fieldWell.layer?.borderWidth = 1.0

        searchIcon.translatesAutoresizingMaskIntoConstraints = false
        if let img = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: "Find") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)
            searchIcon.image = img.withSymbolConfiguration(cfg)
        }
        searchIcon.imageScaling = .scaleProportionallyDown

        textField.translatesAutoresizingMaskIntoConstraints = false
        textField.placeholderString = placeholder
        textField.font = NSFont.systemFont(ofSize: 12)
        textField.isBordered = false
        textField.drawsBackground = false
        textField.focusRingType = .none
        textField.lineBreakMode = .byTruncatingTail
        textField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textField.delegate = self

        clearBtn.translatesAutoresizingMaskIntoConstraints = false
        clearBtn.isBordered = false
        clearBtn.bezelStyle = .inline
        clearBtn.title = ""
        clearBtn.toolTip = "Clear"
        clearBtn.target = self
        clearBtn.action = #selector(clearAction)
        clearBtn.isHidden = true
        if let img = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Clear") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11.5, weight: .regular)
            clearBtn.image = img.withSymbolConfiguration(cfg)
        }

        fieldWell.addSubview(searchIcon)
        fieldWell.addSubview(textField)
        fieldWell.addSubview(clearBtn)
        blurView.addSubview(fieldWell)

        // Recessed Aa / .* toggle track (WebSlotView only)
        toggleWell.translatesAutoresizingMaskIntoConstraints = false
        toggleWell.wantsLayer = true
        toggleWell.layer?.cornerRadius = 12
        toggleWell.isHidden = !showToggles

        for (btn, sel, tip) in [
            (caseBtn, #selector(toggleCaseClicked), "Match Case"),
            (regexBtn, #selector(toggleRegexClicked), "Use Regular Expression"),
        ] {
            btn.translatesAutoresizingMaskIntoConstraints = false
            btn.bezelStyle = .inline
            btn.isBordered = false
            btn.wantsLayer = true
            btn.layer?.cornerRadius = 10
            btn.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold)
            btn.toolTip = tip
            btn.target = self
            btn.action = sel
            toggleWell.addSubview(btn)
        }

        countLabel.translatesAutoresizingMaskIntoConstraints = false
        countLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        countLabel.alignment = .right
        countLabel.setContentHuggingPriority(.required, for: .horizontal)
        countLabel.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(440), for: .horizontal)

        configureNavButton(prevBtn, symbol: "chevron.up", fallback: "‹", tip: "Previous Match (⇧⌘G)", action: #selector(prevClicked))
        configureNavButton(nextBtn, symbol: "chevron.down", fallback: "›", tip: "Next Match (⌘G)", action: #selector(nextClicked))
        configureNavButton(closeBtn, symbol: "xmark", fallback: "×", tip: "Close Find (⎋)", action: #selector(closeClicked))

        controlsStack.translatesAutoresizingMaskIntoConstraints = false
        controlsStack.orientation = .horizontal
        controlsStack.alignment = .centerY
        controlsStack.spacing = 4
        controlsStack.detachesHiddenViews = true
        controlsStack.setContentHuggingPriority(.required, for: .horizontal)
        controlsStack.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(490), for: .horizontal)
        if showToggles {
            controlsStack.addArrangedSubview(toggleWell)
        }
        controlsStack.addArrangedSubview(countLabel)
        controlsStack.addArrangedSubview(prevBtn)
        controlsStack.addArrangedSubview(nextBtn)
        controlsStack.addArrangedSubview(closeBtn)
        blurView.addSubview(controlsStack)

        // Hidden bars still participate in layout. Keep width preferences below windowSizeStayPut.
        let preferredWidth = widthAnchor.constraint(equalToConstant: showToggles ? 388 : 316)
        preferredWidth.priority = NSLayoutConstraint.Priority(400)
        let minWidth = widthAnchor.constraint(greaterThanOrEqualToConstant: 64)
        minWidth.priority = NSLayoutConstraint.Priority(400)
        let minFieldWidth = fieldWell.widthAnchor.constraint(greaterThanOrEqualToConstant: 40)
        minFieldWidth.priority = NSLayoutConstraint.Priority(450)

        searchIconWidth = searchIcon.widthAnchor.constraint(equalToConstant: 13)
        searchIconGap = textField.leadingAnchor.constraint(equalTo: searchIcon.trailingAnchor, constant: 5)
        clearBtnWidth = clearBtn.widthAnchor.constraint(equalToConstant: 16)

        var constraints: [NSLayoutConstraint] = [
            heightAnchor.constraint(equalToConstant: 36),
            preferredWidth,
            minWidth,
            minFieldWidth,
            widthAnchor.constraint(lessThanOrEqualToConstant: showToggles ? 388 : 316),

            blurView.leadingAnchor.constraint(equalTo: leadingAnchor),
            blurView.trailingAnchor.constraint(equalTo: trailingAnchor),
            blurView.topAnchor.constraint(equalTo: topAnchor),
            blurView.bottomAnchor.constraint(equalTo: bottomAnchor),

            fieldWell.leadingAnchor.constraint(equalTo: blurView.leadingAnchor, constant: 5),
            fieldWell.centerYAnchor.constraint(equalTo: blurView.centerYAnchor),
            fieldWell.heightAnchor.constraint(equalToConstant: 26),
            fieldWell.trailingAnchor.constraint(equalTo: controlsStack.leadingAnchor, constant: -5),

            controlsStack.centerYAnchor.constraint(equalTo: blurView.centerYAnchor),
            controlsStack.trailingAnchor.constraint(equalTo: blurView.trailingAnchor, constant: -6),

            searchIcon.leadingAnchor.constraint(equalTo: fieldWell.leadingAnchor, constant: 6),
            searchIcon.centerYAnchor.constraint(equalTo: fieldWell.centerYAnchor),
            searchIconWidth,
            searchIcon.heightAnchor.constraint(equalToConstant: 13),

            searchIconGap,
            textField.centerYAnchor.constraint(equalTo: fieldWell.centerYAnchor),
            textField.trailingAnchor.constraint(equalTo: clearBtn.leadingAnchor, constant: -2),

            clearBtn.trailingAnchor.constraint(equalTo: fieldWell.trailingAnchor, constant: -4),
            clearBtn.centerYAnchor.constraint(equalTo: fieldWell.centerYAnchor),
            clearBtnWidth,
            clearBtn.heightAnchor.constraint(equalToConstant: 16),

            prevBtn.widthAnchor.constraint(equalToConstant: 24),
            prevBtn.heightAnchor.constraint(equalToConstant: 24),

            nextBtn.widthAnchor.constraint(equalToConstant: 24),
            nextBtn.heightAnchor.constraint(equalToConstant: 24),

            closeBtn.widthAnchor.constraint(equalToConstant: 24),
            closeBtn.heightAnchor.constraint(equalToConstant: 24),
        ]

        if showToggles {
            constraints += [
                toggleWell.heightAnchor.constraint(equalToConstant: 24),
                toggleWell.widthAnchor.constraint(equalToConstant: 54),

                caseBtn.leadingAnchor.constraint(equalTo: toggleWell.leadingAnchor, constant: 2),
                caseBtn.centerYAnchor.constraint(equalTo: toggleWell.centerYAnchor),
                caseBtn.widthAnchor.constraint(equalToConstant: 24),
                caseBtn.heightAnchor.constraint(equalToConstant: 20),

                regexBtn.leadingAnchor.constraint(equalTo: caseBtn.trailingAnchor, constant: 2),
                regexBtn.centerYAnchor.constraint(equalTo: toggleWell.centerYAnchor),
                regexBtn.widthAnchor.constraint(equalToConstant: 24),
                regexBtn.heightAnchor.constraint(equalToConstant: 20),
            ]
        }

        NSLayoutConstraint.activate(constraints)
    }

    private func configureNavButton(_ btn: NSButton, symbol: String, fallback: String, tip: String, action: Selector) {
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.bezelStyle = .inline
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 12
        btn.toolTip = tip
        btn.target = self
        btn.action = action
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: tip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
            btn.image = img.withSymbolConfiguration(cfg)
            btn.title = ""
        } else {
            btn.title = fallback
            btn.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        }
    }

    private func updateCountVisibility() {
        // Reserve the controls, insets and 40 points of editable text before showing the count.
        let reserved: CGFloat = toggleWell.isHidden ? 186 : 244
        countLabel.isHidden = countLabel.stringValue.isEmpty || bounds.width < reserved + countLabel.intrinsicContentSize.width
    }

    override func layout() {
        super.layout()
        let b = blurView.bounds
        let w = b.width
        if showToggles {
            toggleWell.isHidden = w > 0 && w < 290
        }
        updateCountVisibility()
        prevBtn.isHidden = w > 0 && w < 175
        nextBtn.isHidden = w > 0 && w < 175
        let hideIcon = w > 0 && w < 120
        searchIcon.isHidden = hideIcon
        searchIconWidth.constant = hideIcon ? 0 : 13
        searchIconGap.constant = hideIcon ? 0 : 5
        let hideClear = (w > 0 && w < 105) || textField.stringValue.isEmpty
        clearBtn.isHidden = hideClear
        clearBtnWidth.constant = (w > 0 && w < 105) ? 0 : 16

        domeLayer.frame = b
        rimLayer.frame = b
        bottomCatchLayer.frame = b
        let insetRect = b.insetBy(dx: 0.5, dy: 0.5)
        let r = min(18, insetRect.height * 0.5)
        rimLayer.path = CGPath(roundedRect: insetRect, cornerWidth: r, cornerHeight: r, transform: nil)
        let innerRect = b.insetBy(dx: 1.5, dy: 1.5)
        let ir = max(0, r - 1)
        bottomCatchLayer.path = CGPath(roundedRect: innerRect, cornerWidth: ir, cornerHeight: ir, transform: nil)
    }

    func applyTheme(_ theme: PreviewTheme) {
        currentTheme = theme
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
            blurView.layer?.backgroundColor = (dark ? theme.popover.withAlphaComponent(0.68) : theme.popover.withAlphaComponent(0.76)).cgColor
            domeLayer.isHidden = !active
            domeLayer.colors = dark
                ? [NSColor.white.withAlphaComponent(0.11).cgColor, NSColor.white.withAlphaComponent(0.015).cgColor, NSColor(srgbRed: 0.66, green: 0.80, blue: 1.0, alpha: 0.04).cgColor]
                : [NSColor.white.withAlphaComponent(0.68).cgColor, NSColor.white.withAlphaComponent(0.16).cgColor, NSColor.white.withAlphaComponent(0.04).cgColor]
        }

        let baseShadow: Float = theme.contrast ? 0.14 : (dark ? 0.38 : 0.16)
        layer?.shadowOpacity = active ? baseShadow : baseShadow * 0.55
        bottomCatchLayer.strokeColor = (opaque || !active)
            ? NSColor.clear.cgColor
            : (dark ? NSColor.white.withAlphaComponent(0.16).cgColor : NSColor.white.withAlphaComponent(0.78).cgColor)

        // Recessed pill well & toggle track
        fieldWell.layer?.backgroundColor = theme.contrast
            ? (dark ? NSColor(srgbRed: 0.07, green: 0.07, blue: 0.09, alpha: 1).cgColor : NSColor.white.cgColor)
            : (dark ? NSColor.black.withAlphaComponent(0.32).cgColor : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.14, alpha: 0.08).cgColor)
        toggleWell.layer?.backgroundColor = theme.contrast
            ? (dark ? NSColor(srgbRed: 0.08, green: 0.08, blue: 0.10, alpha: 1).cgColor : NSColor(srgbRed: 0.86, green: 0.87, blue: 0.90, alpha: 1).cgColor)
            : (dark ? NSColor.black.withAlphaComponent(0.28).cgColor : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.14, alpha: 0.075).cgColor)

        textField.textColor = theme.foreground
        searchIcon.contentTintColor = theme.muted
        clearBtn.contentTintColor = theme.muted
        countLabel.textColor = theme.muted
        closeBtn.contentTintColor = theme.muted
        updateDynamicAppearance()
    }

    func updateState(query: String? = nil, countText: String, total: Int, caseSensitive: Bool = false, regex: Bool = false, invalidRegex: Bool = false, truncated: Bool = false) {
        if let q = query, textField.stringValue != q {
            textField.stringValue = q
        }
        let wasInvalid = self.invalidRegex
        self.matchTotal = total
        self.caseActive = caseSensitive
        self.regexActive = regex
        self.invalidRegex = invalidRegex
        self.truncatedSearch = !invalidRegex && truncated
        countLabel.stringValue = countText
        countLabel.toolTip = self.truncatedSearch
            ? "Search stopped early on a large document — narrow your query for complete results"
            : nil
        updateCountVisibility()
        clearBtn.isHidden = textField.stringValue.isEmpty
        updateDynamicAppearance()
        if invalidRegex && !wasInvalid {
            shake()
        }
    }

    private func updateDynamicAppearance() {
        guard let theme = currentTheme else { return }
        let dark = theme.dark
        let baseRim: NSColor = theme.contrast
            ? (dark ? NSColor.white.withAlphaComponent(0.50) : theme.border)
            : (dark ? NSColor.white.withAlphaComponent(0.18) : NSColor.black.withAlphaComponent(0.14))
        rimLayer.strokeColor = (invalidRegex ? NSColor.systemRed : baseRim).cgColor

        fieldWell.layer?.borderColor = invalidRegex
            ? NSColor.systemRed.withAlphaComponent(0.85).cgColor
            : (theme.contrast ? baseRim.cgColor : theme.accent.withAlphaComponent(0.45).cgColor)

        let navEnabled = matchTotal >= 2
        for btn in [prevBtn, nextBtn] {
            btn.isEnabled = navEnabled
            btn.contentTintColor = navEnabled ? theme.foreground : theme.muted
            btn.alphaValue = navEnabled ? 1.0 : 0.36
        }
        countLabel.textColor = invalidRegex
            ? NSColor.systemRed
            : (truncatedSearch ? NSColor.systemOrange : theme.muted)

        for (btn, active) in [(caseBtn, caseActive), (regexBtn, regexActive)] {
            if active {
                btn.layer?.backgroundColor = theme.accent.withAlphaComponent(dark ? 0.38 : 0.20).cgColor
                btn.layer?.borderWidth = 1
                btn.layer?.borderColor = theme.accent.withAlphaComponent(0.55).cgColor
                btn.contentTintColor = dark ? NSColor.white : theme.accent
            } else {
                btn.layer?.backgroundColor = NSColor.clear.cgColor
                btn.layer?.borderWidth = 0
                btn.contentTintColor = theme.muted
            }
        }
    }

    func presentAnimated(focusField: Bool) {
        let wasHidden = isHidden
        isHidden = false
        clearBtn.isHidden = textField.stringValue.isEmpty
        if wasHidden && currentTheme?.reduceMotion != true {
            alphaValue = 0
            layer?.transform = CATransform3DMakeTranslation(0, 5, 0)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
                animator().alphaValue = 1
                layer?.transform = CATransform3DIdentity
            }
        } else {
            alphaValue = 1
            layer?.transform = CATransform3DIdentity
        }
        if focusField, let panel = window as? PreviewPanel, panel.makeKeyAnnounced(),
           panel.makeFirstResponder(textField) {
            textField.selectText(nil)
        }
    }

    func dismiss() {
        isHidden = true
        textField.stringValue = ""
        clearBtn.isHidden = true
        countLabel.stringValue = ""
        countLabel.toolTip = nil
        invalidRegex = false
        truncatedSearch = false
        matchTotal = 0
        updateDynamicAppearance()
    }

    /// 200 ms horizontal shake matching bilalgursen/liquid-glass INPUT_SHAKE & Herdr InputShake.
    func shake() {
        guard currentTheme?.reduceMotion != true, let l = layer else { return }
        let anim = CAKeyframeAnimation(keyPath: "transform.translation.x")
        anim.values = [0, -3, 3, -2, 2, 0]
        anim.duration = 0.20
        anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.42, 0.0, 1.0, 1.0)
        l.add(anim, forKey: "herdr-find-shake")
    }

    // MARK: - NSTextFieldDelegate & Actions

    func controlTextDidChange(_ obj: Notification) {
        clearBtn.isHidden = textField.stringValue.isEmpty
        onQueryChanged?(textField.stringValue)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let shift = NSApp.currentEvent?.modifierFlags.contains(.shift) == true
            if matchTotal == 0 && !textField.stringValue.isEmpty { shake() }
            onStep?(shift ? -1 : 1)
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            onClose?()
            return true
        }
        return false
    }

    @objc private func clearAction() {
        textField.stringValue = ""
        clearBtn.isHidden = true
        onQueryChanged?("")
        window?.makeFirstResponder(textField)
    }

    @objc private func toggleCaseClicked() { onToggleCase?() }
    @objc private func toggleRegexClicked() { onToggleRegex?() }
    @objc private func prevClicked() { onStep?(-1) }
    @objc private func nextClicked() { onStep?(1) }
    @objc private func closeClicked() { onClose?() }
}
