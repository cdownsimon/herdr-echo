// Modified for cdownsimon/herdr-echo. See RECIPE.md.
import { View, div, svg } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import {
  checking, closeOverlay, layout, nextCommand, openOverlay, panes, props, run, settings, setShared, setWindowTitle,
  shared, spaces, updates, window as appWindow,
} from "herdr";
import { afterRender, windowVisible, visibleExec, visibleKnownAgents,
  activeWindow, attentionGlass, belowButton, CONTENT_FADE_MS, ControlHints, Crossfade, crystalPill, DISMISS_MS,
  fadeOpacity, findLayoutNode, focusHalo, focusMainPane, glassLook, glassMaterial, GlassTransition, SidebarSurface,
  inspectorItems, inspectorOpen, inspectorSelection, inspectorStack, InspectorSurface, newMenuCache, newMenuHeight, palette, prefs, PressLight, prime,
  radius, recessedTrack, reduceMotion, renderLook, resetInspectorSettlement, safeZoom, schedulePanelFinish, showInspector, sidebarMotionKey, sidebarTime,
  systemKey, transparencyKey, springMotion, toggleInspector,
} from "./hig-ui.js";
import { activateBlocked, liveBlocked, NEEDS_YOU_WIDTH, needsYouExitingKey, NeedsYouMenu, needsYouMenuHeight, needsYouOverlayKey, needsYouSuppressKey } from "./needs-you.js";

const LAYOUT = "echo";
const FOCUS_MODE = "echo.focus-mode";
const INSPECTOR_WIDTH = "echo-browser.inspector-width";
const DRAWER_SPRING = { response: 290, damping: 0.86 };
const NEW_MENU_OPEN = "echo-new-menu.overlay";
const NEW_MENU_PENDING = "echo-new-menu.pending";
const PICKER_SESSION = "echo-picker.session";
const PICKER_OPEN = "echo-picker.overlay";
const PICKER_MODE = "echo-picker.mode";
const MENTIONS_OVERLAY = "echo-files.mentions-overlay";
const CONTROL_SIZE = 30, GROUP_RADIUS = CONTROL_SIZE / 2, GROUP_GAP = 8, CONTROL_GAP = 2;
const CONTROL_INSET = 3, INNER_CONTROL_SIZE = CONTROL_SIZE - 2 * CONTROL_INSET;
const ACTIONS_RADIUS = radius, ACTIONS_BUTTON_RADIUS = ACTIONS_RADIUS - CONTROL_INSET;
const TRAFFIC_ROOM = 76, ACTION_DIVIDER_WIDTH = 1, ACTION_DIVIDER_MARGIN = 1;
const TOOLBAR_IDS = ["tab-new", "sidebar-toggle", "inspector-toggle", "settings"];
const ACTION_DIVIDER_SPACE = ACTION_DIVIDER_WIDTH + 2 * ACTION_DIVIDER_MARGIN + CONTROL_GAP;
const ACTIONS_WIDTH = 2 * CONTROL_INSET + TOOLBAR_IDS.length * INNER_CONTROL_SIZE
  + (TOOLBAR_IDS.length - 1) * CONTROL_GAP + 2 * ACTION_DIVIDER_SPACE;
const NEW_MENU_WIDTH = 260;
const RECHECK = 30000;
const ACCESS = "com.apple.universalaccess";
const TAB_H = 24, TAB_R = 12, TAB_GAP = 2, COMPACT_W = 30, ICON_SIZE = 13;
const TAB_PADDING = 9, TAB_ICON_GAP = 5;
const SEGMENT_SPRING = { response: 230, damping: 1.0 };
const SCRUB_SPRING = { response: 90, damping: 0.98 };
const LIFT_SPRING = { response: 170, damping: 0.84 };
const stateKey = appearance => `${LAYOUT}.automatic-theme.${appearance}`;

function closeChoosers() {
  const picker = shared(PICKER_OPEN);
  if (picker && picker.session === (shared(PICKER_SESSION) ?? null)) {
    if (shared(PICKER_MODE)) setShared(PICKER_MODE, null);
    setShared(PICKER_OPEN, picker.opening && !picker.overlay ? { ...picker, cancelled: true } : null);
    if (picker.overlay) closeOverlay(picker.overlay);
  }
  const mentions = shared(MENTIONS_OVERLAY);
  if (mentions) {
    const id = typeof mentions === "string" ? mentions : mentions.overlay ?? mentions.id;
    setShared(MENTIONS_OVERLAY, mentions.opening && !id ? { ...mentions, cancelled: true } : null);
    if (id) closeOverlay(id);
  }
}
// defaults indents dictionary entries, including any nested dictionaries.
function accessibilityPrefs(result) {
  const output = result?.stdout?.trim();
  if (!output?.startsWith("{") || !output.endsWith("}") || result.code) return null;
  const indent = output.match(/\n([ \t]*)\S/)?.[1] ?? "";
  const enabled = key => new RegExp(`^${indent}"?${key}"?[ \\t]*=[ \\t]*"?(?:1|true|yes)"?[ \\t]*;`, "im").test(output);
  return { reduceTransparency: enabled("reduceTransparency"), increaseContrast: enabled("increaseContrast"),
    reduceMotion: enabled("reduceMotion") };
}

function naturalTabWidth(label) {
  const text = [...label].reduce((width, glyph) => {
    if (/\s/u.test(glyph)) return width + 3.4;
    if (/[ilIjtfr.,:]/u.test(glyph)) return width + 4.2;
    if (/[mMwW@%]/u.test(glyph) || /[^\p{ASCII}]/u.test(glyph)) return width + 10.5;
    return width + (/\p{Lu}/u.test(glyph) ? 8.2 : 6.6);
  }, 0);
  return Math.min(168, Math.max(56, Math.ceil(text + 2 * TAB_PADDING + ICON_SIZE + TAB_ICON_GAP + 4)));
}

function distribute(bases, target) {
  if (!bases.length) return [];
  const slack = target - bases.reduce((sum, width) => sum + width, 0);
  const share = Math.floor(slack / bases.length);
  const remainder = slack - share * bases.length;
  return bases.map((width, index) => width + share + (index < remainder ? 1 : 0));
}

function inspectorTabWidths(natural, activeIndex, available) {
  const count = Math.max(0, natural.length - 1);
  const room = Math.max(0, available - count * TAB_GAP);
  const compact = natural.reduce((sum, width) => sum + width, 0) > room;
  if (!compact || activeIndex < 0) {
    const equal = compact || natural.every(width => width <= Math.floor(room / natural.length));
    return { widths: distribute(equal ? natural.map(() => 1) : natural, room), compact, overflow: false };
  }

  const activeNatural = natural[activeIndex];
  const neighbours = count * COMPACT_W;
  const activeWidth = Math.min(activeNatural, Math.max(72, room - neighbours));
  const overflow = activeWidth + neighbours > room;
  const inactive = natural.filter((_, index) => index !== activeIndex).map(() => COMPACT_W);
  const widths = overflow ? inactive : distribute(inactive, room - activeWidth);
  widths.splice(activeIndex, 0, overflow ? Math.min(activeNatural, Math.max(72, available - 64)) : activeWidth);
  return { widths, compact, overflow };
}

function scrubPill({ pointerX, widths, starts, railWidth }) {
  const center = index => starts[index] + widths[index] / 2;
  const next = widths.findIndex((_, index) => pointerX < center(index));
  if (next === 0) return { left: 0, width: widths[0] };
  const right = next < 0 ? widths.length - 1 : next;
  const left = Math.max(0, right - 1);
  const span = center(right) - center(left);
  const amount = span > 0 ? Math.min(1, (pointerX - center(left)) / span) : 0;
  const width = widths[left] + (widths[right] - widths[left]) * amount;
  const offset = starts[left] + (starts[right] - starts[left]) * amount;
  return { left: Math.max(0, Math.min(railWidth - width, offset)), width };
}

function applyTheme() {
  const look = settings();
  const appearance = look.dark ? "dark" : "light";
  const base = `echo-${appearance}`;
  const contrast = `echo-contrast-${appearance}`;
  const selected = look.theme;
  const key = stateKey(appearance);
  const auto = localStorage.getItem(key) === "true";
  if (selected !== contrast && auto) localStorage.removeItem(key);
  if (prefs().increaseContrast && selected === base) {
    localStorage.setItem(key, "true");
    run("app.theme", { name: contrast });
    return true;
  } else if (!prefs().increaseContrast && auto && selected === contrast) {
    localStorage.removeItem(key);
    run("app.theme", { name: base });
    return true;
  }
}

export default class Chrome extends View {
  init(given, cx) {
    const p = props() ?? given ?? {};
    this.role = p.role ?? "toolbar";
    if (this.role === "sidebar-top") return;
    if (this.role === "needs-you-menu") {
      this.needsYouMenu = new NeedsYouMenu();
      this.needsYouMenu.init(p, cx);
      return;
    }
    this.controlFocus = new Map();
    this.hints = new ControlHints();
    if (this.role === "inspector-tabs") {
      this.tabScroll = ScrollHandle.new();
      this.inspectorSurface = new InspectorSurface();
      this.syncTabFocus(inspectorItems(layout()), cx);
      return;
    }
    this.warmingAgents = new Set();
    this.warmAgentFailedAt = new Map();
    this.hoveredControl = null;
    this.controlFocus = new Map(["tab-new", "sidebar-toggle", "inspector-toggle",
      "settings", "minimize", "maximize", "close", "needs-you"].map(id => [id, cx.focus_handle()]));
    this.sidebarMaterial = new GlassTransition();
    if (this.role === "sidebar-header") {
      this.sidebarSurface = new SidebarSurface();
      return;
    }
    this.actionsMaterial = new GlassTransition();
    this.needsYouMaterial = new GlassTransition();
    this.pressLight = new PressLight();
    this.updateFade = new Crossfade();
    if (checking()) return;
    resetInspectorSettlement();
    if (shared(sidebarMotionKey)) setShared(sidebarMotionKey, null);
    if (shared(needsYouOverlayKey)) setShared(needsYouOverlayKey, null);
    if (shared(needsYouExitingKey)) setShared(needsYouExitingKey, null);
    if (shared(needsYouSuppressKey)) setShared(needsYouSuppressKey, null);
    this.syncTimer = cx.timer.every(1000, cx => this.syncSystem(cx));
    this.syncSystem(cx);
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (this.closed) break;
        if (shared("layout") !== LAYOUT) continue;
        if (command === "focus-pane" || command.startsWith("focus-pane:"))
          this.toggleFocus(command.split(":")[1], cx);
        if (command === "split-right" || command === "split-down") {
          if (!this.focusState) run("pane.split", { direction: command.slice(6) });
        }
        if (this.focusState && /^(hide-inspector|show-|run-)/.test(command)) this.restorePanels();
        if (command === "toggle-reduce-transparency") setShared(transparencyKey, shared(transparencyKey) !== true);
        if (command === "open-browser-tab") {
          const space = spaces().find(s => s.active);
          if (!space) continue;
          const all = panes();
          const existing = all.find(p => p.mod === "echo-browser" && space.tabs.some(t => t.id === p.tab));
          // The inspector's Browser view lists this space's pages, so it stays open beside the tab.
          if (existing) {
            run("tab.select", { id: existing.tab });
            const siblingZoomed = all.some(p => p.tab === existing.tab && p.pane !== existing.pane && p.zoomed);
            run(siblingZoomed ? "pane.zoom" : "pane.focus", { pane: existing.pane });
          } else run("tab.new", { space: space.id, name: "Browser", mod: "echo-browser" });
        }
        if (command === "toggle-inspector") this.toggleInspector();
        if (command === "hide-inspector") showInspector(null);
        if (typeof command === "string" && command.startsWith("show-")
            && inspectorItems(layout()).some(item => item.id === command.slice(5)))
          showInspector(command.slice(5));
        const route = typeof command === "string" && /^run-(files|git):(.+)$/.exec(command);
        if (route) {
          const view = route[1] === "files" ? "files" : "source-control";
          const root = layout(), space = spaces().find(item => item.active)?.id;
          if (space && inspectorItems(root).some(item => item.id === view)) {
            if (this.inspectorCommands?.view !== view || this.inspectorCommands.space !== space)
              this.inspectorCommands = { view, space, commands: [] };
            this.inspectorCommands.commands.push(`${LAYOUT}-${route[1]}.${route[2]}`);
            this.inspectorCommandSerial = (this.inspectorCommandSerial ?? 0) + 1;
            if (inspectorSelection(findLayoutNode(root, "inspector")) !== view) showInspector(view);
          }
        }
        if (command === "finish-panel") this.panelFinish = schedulePanelFinish(cx, this.panelFinish);
        if (command === "toggle-sidebar") this.toggleSidebar(cx);
        cx.notify();
      }
    });
  }

  warmAgents(space, cx, manual = false) {
    const machine = space?.machine, where = machine ?? "";
    if (Array.isArray(shared(newMenuCache)?.[where]) || this.warmingAgents.has(where)) return;
    const failedAt = this.warmAgentFailedAt.get(where);
    if (!manual && failedAt !== undefined && Date.now() - failedAt < 30_000) return;
    this.warmingAgents.add(where);
    cx.spawn(async cx => {
      try {
        const list = await visibleKnownAgents({ on: machine });
        if (!Array.isArray(list)) {
          this.warmAgentFailedAt.set(where, Date.now());
          return;
        }
        this.warmAgentFailedAt.delete(where);
        const cached = shared(newMenuCache) ?? {};
        if (!this.closed && !Array.isArray(cached[where])) {
          setShared(newMenuCache, { ...cached, [where]: list });
          cx.notify();
        }
      } catch {
        this.warmAgentFailedAt.set(where, Date.now());
      } finally {
        this.warmingAgents.delete(where);
        if (!this.closed && this.pendingNewMenu?.where === where)
          this.finishNewMenu(this.pendingNewMenu);
      }
    });
  }

  syncSystem(cx) {
    if (this.closed || shared("layout") !== LAYOUT || appWindow()?.platform !== "macos") return;
    if (!windowVisible()) { this.systemReadOnShow = !this.pending; return; }
    const active = activeWindow();
    const now = Date.now();
    const activation = active && this.wasActive === false;
    this.wasActive = active;
    if (!this.pending && (this.systemReadOnShow || this.lastRead === undefined || (active && (activation || now - this.lastRead >= RECHECK)))) {
      this.pending = true;
      this.systemReadOnShow = false;
      this.lastRead = now;
      cx.spawn(async cx => {
        try {
          const read = (...args) => visibleExec("/usr/bin/defaults", ["read", ...args], { timeout: 3000 }).catch(() => null);
          const [accent, access] = await Promise.all([
            read("-g", "AppleAccentColor"), read(ACCESS),
          ]);
          if (shared("layout") !== LAYOUT || this.closed) return;
          const rawAccent = accent?.stdout.trim() ?? "";
          const accentValue = /^(?:-1|[0-6])$/.test(rawAccent) ? Number(rawAccent)
            : accent ? null : prefs().accent ?? null;
          const flags = accessibilityPrefs(access);
          const prior = prefs();
          const value = {
            accent: accentValue,
            reduceTransparency: flags?.reduceTransparency ?? prior.reduceTransparency ?? false,
            increaseContrast: flags?.increaseContrast ?? prior.increaseContrast ?? false,
            reduceMotion: flags?.reduceMotion ?? prior.reduceMotion ?? false,
            verified: Boolean(accent && flags),
          };
          const changed = JSON.stringify(shared(systemKey)) !== JSON.stringify(value);
          if (changed) setShared(systemKey, value);
          if (this.syncTheme() || changed) cx.notify();
        } finally { this.pending = false; }
      });
    } else if (!this.pending && prefs().verified) {
      this.syncTheme();
    }
  }

  syncTheme() {
    const signature = JSON.stringify([settings().dark, prefs().increaseContrast]);
    if (this.themeSignature === signature) return;
    this.themeSignature = signature;
    return applyTheme();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.role === "sidebar-top") return;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    if (this.needsYouMenu) return this.needsYouMenu.close();
    const exiting = shared(needsYouExitingKey);
    if (this.needsYouOverlay != null && (this.needsYouOverlay === shared(needsYouOverlayKey) || this.needsYouOverlay === exiting))
      closeOverlay(this.needsYouOverlay);
    const newMenu = shared(NEW_MENU_OPEN);
    const newMenuId = typeof newMenu === "object" && newMenu ? (newMenu.overlay ?? newMenu.id ?? null) : newMenu;
    if (this.newMenuOverlay != null && newMenuId === this.newMenuOverlay) {
      closeOverlay(this.newMenuOverlay);
      setShared(NEW_MENU_OPEN, null);
    }
    this.focusTimer?.cancel();
    this.syncTimer?.cancel();
    this.syncTimer = null;
    this.needsYouTimer?.cancel();
    this.needsYouTimer = null;
    this.pendingNewMenu?.timeout?.cancel();
    if (this.pendingNewMenu && shared(NEW_MENU_PENDING) === this.pendingNewMenu.token) setShared(NEW_MENU_PENDING, null);
    this.panelFinish?.cancel();
    this.sidebarFinish?.cancel();
    this.tabHintTimer?.cancel();
    this.inspectorScrub = null;
    this.inspectorWidthTimer?.cancel();
    this.inspectorPillBoostTimer?.cancel();
    this.inspectorPillBoostTimer = null;
    this.pressLight?.close();
    this.tabScroll?.release();
    this.inspectorSurface?.close();
    this.sidebarMaterial?.clear();
    this.actionsMaterial?.clear();
    this.needsYouMaterial?.clear();
    this.updateFade?.clear();
    for (const handle of this.controlFocus.values()) handle.release();
    if (this.title != null) setWindowTitle(null);
  }

  control(el, t, id, label, action, { tip = label, rounding = CONTROL_SIZE / 2, onPress, trackHover = false, attentionLook,
    capsuleId, capsuleWidth } = {}) {
    const toolbarIndex = TOOLBAR_IDS.indexOf(id);
    const roving = toolbarIndex >= 0;
    const offset = CONTROL_INSET + (roving ? toolbarIndex * (INNER_CONTROL_SIZE + CONTROL_GAP)
      + (toolbarIndex === TOOLBAR_IDS.length - 1 ? 2 : Number(toolbarIndex > 0)) * ACTION_DIVIDER_SPACE : 0);
    if (roving) {
      capsuleId = "toolbar-actions";
      capsuleWidth = ACTIONS_WIDTH;
    }
    if (this.pointerFocusControl === id && !this.controlFocus.get(id)?.is_focused?.()) {
      this.pointerFocusControl = null;
    }
    const suppressFocus = this.hoveredControl === id || this.pointerFocusControl === id;
    const button = el.id(id).role("button").accessibility_label(label).tab_stop(!roving || this.toolbarActiveControl === id)
      .track_focus(this.controlFocus.get(id))
      .cursor_pointer()
      .when(!attentionLook, styleEl => styleEl
        .hover(style => style.bg(t.hover).text_color(t.foreground))
        .active(style => style.bg(t.selected)))
      .on_mouse_down("left", (event, cx) => {
        if (this.closed) return;
        cx.stop_propagation();
        this.pointerFocusControl = id;
        onPress?.(event);
        if (capsuleId) {
          const zoom = safeZoom();
          const buttonWidth = event.bounds?.width > 0 ? event.bounds.width / zoom : INNER_CONTROL_SIZE;
          const pointer = event.local_position?.x ?? (event.position?.x - event.bounds?.x);
          const localX = Number.isFinite(pointer) ? pointer / zoom : buttonWidth / 2;
          this.pressLight.trigger(capsuleId, offset + localX, capsuleWidth ?? buttonWidth + 2 * CONTROL_INSET, cx);
        }
        this.hints.press(id, cx);
      })
      .on_key_down((event, cx) => {
        if (this.closed) return;
        if (this.pointerFocusControl === id) this.pointerFocusControl = null;
        const key = event.keystroke ?? event.key;
        if (roving) {
          let next;
          if (key === "left") next = (toolbarIndex + TOOLBAR_IDS.length - 1) % TOOLBAR_IDS.length;
          else if (key === "right") next = (toolbarIndex + 1) % TOOLBAR_IDS.length;
          else if (key === "home") next = 0;
          else if (key === "end") next = TOOLBAR_IDS.length - 1;
          if (next !== undefined) {
            this.toolbarActiveControl = TOOLBAR_IDS[next];
            this.controlFocus.get(this.toolbarActiveControl)?.focus();
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (this.toolbarActiveControl !== id) {
            this.toolbarActiveControl = id;
            cx.notify();
          }
        }
        if (event.is_held || (key !== "enter" && key !== "space")) return;
        cx.stop_propagation();
        this.hints.press(id, cx);
        action(cx, true);
      })
      .on_click((_event, cx) => {
        if (this.closed) return;
        cx.stop_propagation();
        if (roving && this.toolbarActiveControl !== id) {
          this.toolbarActiveControl = id;
          cx.notify();
        }
        const focusedControl = this.controlFocus.get(id)?.is_focused?.();
        action(cx, false);
        if (focusedControl && (id === "sidebar-toggle" || id === "inspector-toggle")) focusMainPane();
      });
    let styled = focusHalo(button, t, rounding, { showFocus: !suppressFocus });
    if (attentionLook) {
      styled = attentionGlass(styled, t, attentionLook);
      if (!attentionLook.sculpted) {
        styled = styled.hover(style => style.bg(t.hover)).active(style => style.bg(t.selected));
      }
    }
    const hinted = this.hints.attach(styled, id, tip);
    if (trackHover) {
      hinted.on_hover((hovered, cx) => {
        if (this.closed) return;
        let dirty = false;
        if (!hovered && this.hints.suppressed.delete(id)) dirty = true;
        if (this.hoveredControl === id ? !hovered : hovered) {
          this.hoveredControl = hovered ? id : null;
          dirty = true;
        }
        if (dirty) cx.notify();
      });
    }
    return hinted;
  }

  button(t, mat, id, label, icon, action, options = {}) {
    const size = options.size ?? INNER_CONTROL_SIZE;
    const baseColor = options.color ?? mat.glyph;
    const ink = this.hoveredControl === id ? t.foreground : baseColor;
    return this.control(h_flex().size(size).flex_none().items_center().justify_center()
      .text_color(baseColor).child(svg(icon).size(15).text_color(ink)), t, id, label, action,
      { rounding: size / 2, trackHover: true, ...options });
  }

  toolbarCapsule(material, id, group, t, look, capsuleRadius = GROUP_RADIUS) {
    const light = this.pressLight.render(id, look, capsuleRadius);
    return material.render(id, group, t, capsuleRadius, "toolbar", "full", true).id(id)
      .when(light, el => el.child(light));
  }

  sidebarButton(t, mat, open, options = {}) {
    const label = open ? "Hide Sidebar" : "Show Sidebar";
    return this.button(t, mat, "sidebar-toggle", label,
      `mods/echo-chrome/icons/panel-left${open ? "-filled" : ""}.svg`,
      cx => this.toggleSidebar(cx), { tip: `${label} (⌘B)`, color: open ? t.foreground : t.muted, ...options })
      .aria_selected(open);
  }

  renderSidebarHeader(t) {
    const header = h_flex().id("sidebar-header-controls").size_full();
    return this.sidebarSurface.render(this.sidebarMaterial.render("sidebar-cap", header, t, radius, "fill", "top")
      .id("hig-sidebar-cap"), { lead: true });
  }

  finishNewMenu(pending) {
    if (this.pendingNewMenu !== pending) return;
    this.pendingNewMenu = null;
    pending.timeout?.cancel();
    if (shared(NEW_MENU_PENDING) !== pending.token) return;
    setShared(NEW_MENU_PENDING, null);
    const space = spaces().find(item => item.active);
    if (this.closed || shared("layout") !== LAYOUT || (space?.machine ?? "") !== pending.where) return;
    const prior = shared(NEW_MENU_OPEN);
    const priorId = typeof prior === "object" && prior ? (prior.overlay ?? prior.id ?? null) : prior;
    if (priorId != null) {
      closeOverlay(priorId);
      if (shared(NEW_MENU_OPEN) === prior) setShared(NEW_MENU_OPEN, null);
    }
    const cached = shared(newMenuCache)?.[pending.where];
    const agents = Array.isArray(cached) ? cached : [];
    this.newMenuOverlay = openOverlay({ mod: "echo-new-menu", kind: "popup", frame: "none", width: NEW_MENU_WIDTH,
      height: newMenuHeight(agents), at: pending.at, props: { agents, failed: !Array.isArray(cached) } });
    setShared(NEW_MENU_OPEN, this.newMenuOverlay);
  }

  openNewMenu(cx, root, keyboard) {
    if (this.closed) return;
    closeChoosers();
    const prior = shared(NEW_MENU_OPEN);
    const priorId = typeof prior === "object" && prior ? (prior.overlay ?? prior.id ?? null) : prior;
    if (priorId != null && (typeof prior !== "object" || prior.exiting)) {
      closeOverlay(priorId);
      if (shared(NEW_MENU_OPEN) === prior) setShared(NEW_MENU_OPEN, null);
    }
    const space = spaces().find(item => item.active);
    const where = space?.machine ?? "";
    const viewport = window.viewport_size?.();
    const scale = safeZoom();
    const nativeButtons = appWindow()?.buttons ? 3 * INNER_CONTROL_SIZE + 2 * CONTROL_GAP + GROUP_GAP : 0;
    const padding = root?.padding ?? 8;
    const toolbarHeight = findLayoutNode(root, "toolbar")?.size?.px ?? 38;
    const afterNewTab = ACTIONS_WIDTH - CONTROL_INSET - INNER_CONTROL_SIZE;
    const anchor = viewport ? {
      x: viewport.width / scale - padding - nativeButtons - afterNewTab - NEW_MENU_WIDTH,
      y: padding + (toolbarHeight + INNER_CONTROL_SIZE) / 2 + 4,
    } : "pointer";
    this.pendingNewMenu?.timeout?.cancel();
    const pending = { where, at: (keyboard ? anchor : this.newTabAnchor) ?? anchor, token: Math.random().toString(36) };
    this.pendingNewMenu = pending;
    setShared(NEW_MENU_PENDING, pending.token);
    this.newTabAnchor = null;
    if (Array.isArray(shared(newMenuCache)?.[where])) this.finishNewMenu(pending);
    else {
      pending.timeout = cx.timer.after(350, () => this.finishNewMenu(pending));
      this.warmAgents(space, cx, true);
    }
  }

  needsYouPill(blocked, t, root, look) {
    const many = blocked.length > 1;
    const label = many ? `${blocked.length} agents need you` : blocked[0].title ? `Needs you: ${blocked[0].title}` : "Needs you";
    const onPress = event => { this.needsYouAnchor = belowButton(event, true, NEEDS_YOU_WIDTH); };
    const onActivate = (_cx, keyboard) => {
      if (this.closed || this.needsYouExiting) return;
      const anchor = !keyboard && this.needsYouAnchor;
      this.needsYouAnchor = null;
      const suppressFocus = id => {
        const current = shared(needsYouSuppressKey);
        const list = Array.isArray(current) ? current : [];
        if (!list.includes(id)) setShared(needsYouSuppressKey, [...list, id]);
      };
      const open = shared(needsYouOverlayKey);
      if (open != null) {
        if (!many) {
          suppressFocus(open);
          setShared(needsYouOverlayKey, "opening");
        }
        closeOverlay(open);
        this.needsYouOverlay = null;
        if (shared(needsYouOverlayKey) === open || shared(needsYouOverlayKey) === "opening")
          setShared(needsYouOverlayKey, null);
        if (many) return;
      }
      const exiting = shared(needsYouExitingKey);
      if (exiting != null) {
        suppressFocus(exiting);
        setShared(needsYouOverlayKey, "opening");
        closeOverlay(exiting);
        if (shared(needsYouExitingKey) === exiting) setShared(needsYouExitingKey, null);
        if (shared(needsYouOverlayKey) === "opening") setShared(needsYouOverlayKey, null);
      }
      if (!many) return activateBlocked(blocked[0]);
      const viewport = window.viewport_size?.();
      const scale = safeZoom();
      const padding = root?.padding ?? 8;
      const toolbarHeight = findLayoutNode(root, "toolbar")?.size?.px ?? 38;
      const nativeButtons = appWindow()?.buttons ? 3 * INNER_CONTROL_SIZE + 2 * CONTROL_GAP + GROUP_GAP : 0;
      const at = anchor || (viewport ? {
        x: viewport.width / scale - padding - nativeButtons - ACTIONS_WIDTH - GROUP_GAP - NEEDS_YOU_WIDTH,
        y: padding + (toolbarHeight + CONTROL_SIZE) / 2 + 4,
      } : "pointer");
      closeChoosers();
      this.needsYouOverlay = openOverlay({ mod: "echo-chrome", kind: "popup", frame: "none",
        width: NEEDS_YOU_WIDTH, height: needsYouMenuHeight(blocked.length), at, props: { role: "needs-you-menu" } });
      setShared(needsYouOverlayKey, this.needsYouOverlay);
    };
    const contents = h_flex().h(INNER_CONTROL_SIZE).px(7).gap(4).flex_none().items_center().text_size(12).font_semibold()
      .child(svg("mods/echo-spaces/warning.svg").size(13).flex_none().text_color(t.blocked))
      .child(div().text_color(t.blockedText).child(String(blocked.length)))
      .when(many, el => el.child(svg("mods/echo-icons/ui/chevron-down.svg").size(10).flex_none().text_color(t.blocked).opacity(0.85)));
    const button = this.control(contents, t, "needs-you", label, onActivate,
      { rounding: INNER_CONTROL_SIZE / 2, onPress, attentionLook: look, capsuleId: "needs-you-glass" });
    const group = h_flex().h(CONTROL_SIZE).p(CONTROL_INSET).items_center().child(button);
    return this.toolbarCapsule(this.needsYouMaterial, "needs-you-glass", group, t, look)
      .h(CONTROL_SIZE).flex_none();
  }

  renderControls(t, root, mat, look) {
    this.toolbarActiveControl ??= "tab-new";
    const focused = TOOLBAR_IDS.find(id => this.controlFocus.get(id)?.is_focused?.());
    if (focused && focused !== this.toolbarFocusedControl) this.toolbarActiveControl = focused;
    this.toolbarFocusedControl = focused;
    const leftOpen = !this.focusState && !findLayoutNode(root, "sidebar")?.hidden;
    const rightOpen = !this.focusState && inspectorOpen(findLayoutNode(root, "inspector"));
    const newTab = this.button(t, mat, "tab-new", "New Tab", "mods/echo-icons/ui/plus.svg",
      (cx, keyboard) => this.openNewMenu(cx, root, keyboard),
      { rounding: ACTIONS_BUTTON_RADIUS, onPress: event => { this.newTabAnchor = belowButton(event, true, NEW_MENU_WIDTH); } });
    const sidebar = this.sidebarButton(t, mat, leftOpen, { rounding: ACTIONS_BUTTON_RADIUS });
    const inspectorLabel = rightOpen ? "Hide Inspector" : "Show Inspector";
    const inspector = this.button(t, mat, "inspector-toggle", inspectorLabel,
      `mods/echo-chrome/icons/panel-right${rightOpen ? "-filled" : ""}.svg`,
      () => this.toggleInspector(), { rounding: ACTIONS_BUTTON_RADIUS, tip: `${inspectorLabel} (⌥⌘I)`, color: rightOpen ? t.foreground : t.muted }).aria_selected(rightOpen);
    const badge = Boolean(updates().app.ready);
    const dot = shown => div().size(5).rounded_full().when(shown, el => el.bg(t.blocked));
    const settingsButton = this.button(t, mat, "settings", "Settings", "mods/echo-icons/ui/settings.svg",
      () => run("app.settings"), { rounding: ACTIONS_BUTTON_RADIUS, tip: "Settings (⌘,)" })
      .child(this.updateFade.render("update-badge", badge, dot(badge), dot).absolute().top(1).right(1).size(5));
    const divider = id => div().id(id).w(ACTION_DIVIDER_WIDTH).h(14).mx(ACTION_DIVIDER_MARGIN).flex_none().bg(t.border);
    const actions = h_flex().h(CONTROL_SIZE).px(CONTROL_INSET).gap(CONTROL_GAP).items_center()
      .child(newTab).child(divider("toolbar-action-divider"))
      .child(sidebar).child(inspector)
      .child(divider("toolbar-settings-divider")).child(settingsButton);
    return h_flex().id("toolbar-controls").flex_none().items_center().gap(GROUP_GAP)
      .child(this.toolbarCapsule(this.actionsMaterial, "toolbar-actions", actions, t, look, ACTIONS_RADIUS)
        .role("toolbar").accessibility_label("Workspace actions"));
  }

  syncTabFocus(items, cx) {
    const ids = items.map(item => item.id);
    for (const [id, handle] of this.controlFocus) if (!ids.includes(id)) {
      handle.release();
      this.controlFocus.delete(id);
    }
    for (const id of ids) if (!this.controlFocus.has(id)) this.controlFocus.set(id, cx.focus_handle());
    this.focusIds = JSON.stringify(ids);
  }

  watchTabHint(id, bounds, cx) {
    if (!bounds) return;
    this.tabHintTimer?.cancel();
    const target = { id, bounds };
    this.tabHintTarget = target;
    let ticks = 0;
    const check = context => {
      if (this.closed || this.tabHintTarget !== target) return;
      if (this.hints.suppressed.has(id)) {
        const { x, y } = window.mouse_position();
        const b = target.bounds;
        if (x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height) {
          this.tabHintTimer = context.timer.after(++ticks < 25 ? 40 : 250, check);
          return;
        }
        this.hints.suppressed.delete(id);
        context.notify();
      }
      this.tabHintTarget = null;
    };
    // Removing a live tooltip can consume the pressed tab's first hover-out event.
    this.tabHintTimer = cx.timer.after(40, check);
  }

  inspectorTab(t, item, width, compact, selected, snap, startScrub) {
    const id = item.id;
    const focus = this.controlFocus.get(id);
    if (this.pointerFocusTab === id && !focus?.is_focused?.()) this.pointerFocusTab = null;
    const suppressFocus = this.hoveredInspectorTab === id || this.pointerFocusTab === id;
    const select = (keyboard, context) => {
      if (this.closed) return;
      context.stop_propagation();
      if (!keyboard && this.suppressInspectorClick) return;
      if (!selected) showInspector(id);
      if (!keyboard && focus?.is_focused?.()) focusMainPane();
    };
    const tab = h_flex().id(`inspector-tab-${id}`).h(TAB_H).w(width).flex_none().min_w(0)
      .items_center().justify_center().overflow_hidden().text_size(12).role("tab").aria_selected(selected)
      .accessibility_label(item.label).tab_stop(true)
      .when(Boolean(focus), el => el.track_focus(focus))
      .cursor_pointer().text_color(selected ? t.foreground : t.muted)
      .when(selected, el => el.font_medium())
      .when(!selected, el => el.hover(style => style.bg(t.hover).text_color(t.foreground))
        .active(style => style.bg(t.selected)))
      .when(!compact, el => el.px(TAB_PADDING).gap(TAB_ICON_GAP))
      .child(svg(item.icon).size(ICON_SIZE).flex_none())
      .when(!compact, el => el.child(div().min_w(0).truncate().child(item.label)))
      .on_mouse_down("left", (event, context) => {
        if (this.closed) return;
        context.stop_propagation();
        this.pointerFocusTab = id;
        this.hints.press(id, context);
        this.watchTabHint(id, event.bounds, context);
        startScrub(event, context);
      })
      .on_mouse_move((event) => {
        if (this.closed) return;
        if (this.tabHintTarget?.id === id && event.bounds) this.tabHintTarget.bounds = event.bounds;
      })
      .on_click((_event, context) => select(false, context))
      .on_key_down((event, context) => {
        if (this.closed) return;
        if (this.pointerFocusTab === id) this.pointerFocusTab = null;
        if (event.is_held || (event.keystroke !== "enter" && event.keystroke !== "space")) return;
        this.hints.press(id, context);
        select(true, context);
      });
    return this.hints.attach(focusHalo(springMotion(tab, "width", SEGMENT_SPRING, snap), t, TAB_R, { showFocus: !suppressFocus }), id, item.label)
      .on_hover((hovered, cx) => {
        if (this.closed) return;
        let dirty = false;
        if (!hovered && this.hints.suppressed.delete(id)) dirty = true;
        if (this.hoveredInspectorTab === id ? !hovered : hovered) {
          this.hoveredInspectorTab = hovered ? id : null;
          dirty = true;
        }
        if (dirty) cx.notify();
      });
  }

  boostInspectorPill(cx) {
    this.inspectorPillBoostTimer?.cancel();
    this.inspectorPillBoost = true;
    const timer = this.inspectorPillBoostTimer = cx.timer.after(65, done => {
      if (this.closed || this.inspectorPillBoostTimer !== timer) return;
      this.inspectorPillBoostTimer = null;
      this.inspectorPillBoost = false;
      done.notify();
    });
  }

  pendingInspectorWidth() {
    if (shared(FOCUS_MODE)) return;
    const roundedWidth = Math.round(this.inspectorPixels), prev = shared(INSPECTOR_WIDTH);
    if (roundedWidth <= 0 || roundedWidth === prev) return;
    if (prev == null && !panes().some(p => p.mod === "echo-browser")) return;
    return roundedWidth;
  }

  scheduleInspectorWidth(cx) {
    if (!this.pendingInspectorWidth() || this.inspectorWidthTimer) return;
    // A spawned task can start inline during render.
    const timer = this.inspectorWidthTimer = cx.timer.after(0, () => {
      if (this.closed || this.inspectorWidthTimer !== timer) return;
      this.inspectorWidthTimer = null;
      const width = this.pendingInspectorWidth();
      if (width) setShared(INSPECTOR_WIDTH, width);
    });
  }

  renderInspectorTabs(t, root, cx) {
    const items = inspectorItems(root);
    const node = findLayoutNode(root, "inspector"), activeId = inspectorSelection(node);
    const activeIndex = items.findIndex(item => item.id === activeId);
    const space = spaces().find(item => item.active)?.id;
    const ids = JSON.stringify(items.map(item => item.id));
    const open = Boolean(activeId);
    const panelWidth = this.panelWidth ?? node?.size?.px ?? 352;
    // Opening the first Browser pane need not trigger another size callback.
    if (this.inspectorPixels && shared(INSPECTOR_WIDTH) == null) this.scheduleInspectorWidth(cx);
    const reset = this.tabIds !== ids || this.tabSpace !== space || this.tabOpen !== open
      || this.tabPanelWidth !== panelWidth;
    const changed = reset || this.activeInspector !== activeId;
    const canScrub = () => !reduceMotion() && activeWindow();
    if (changed || !canScrub()) this.inspectorScrub = null;
    if (reset || reduceMotion()) {
      this.inspectorPillBoostTimer?.cancel();
      this.inspectorPillBoostTimer = null;
      this.inspectorPillBoost = false;
    } else if (activeId && this.activeInspector && activeId !== this.activeInspector) {
      this.boostInspectorPill(cx);
    }
    this.tabIds = ids;
    this.tabSpace = space;
    this.tabOpen = open;
    this.tabPanelWidth = panelWidth;
    this.activeInspector = activeId;

    const available = Math.max(120, Math.round(panelWidth - 24));
    const natural = items.map(item => naturalTabWidth(item.label));
    const { widths, compact, overflow } = inspectorTabWidths(natural, activeIndex, available);
    let railWidth = 0;
    const starts = widths.map(width => {
      const left = railWidth;
      railWidth += width + TAB_GAP;
      return left;
    });
    railWidth = Math.max(0, railWidth - TAB_GAP);
    const reveal = () => { if (!this.closed && activeIndex >= 0) this.tabScroll.scroll_to_item(activeIndex + 1); };
    if (changed && overflow) reveal();

    const scrollX = () => overflow ? (this.tabScroll.offset?.()?.x ?? 0) : 0;
    const startScrub = (event, context, index) => {
      if (this.closed) return;
      this.suppressInspectorClick = false;
      this.inspectorScrub = null;
      if (!widths.length || !canScrub()) return;
      const zoom = safeZoom(), bounds = event.bounds, scroll = scrollX();
      const localX = event.local_position?.x ?? (event.position && bounds ? event.position.x - bounds.x : 0);
      const startX = event.position?.x ?? (bounds ? bounds.x + localX : null);
      if (!Number.isFinite(startX)) return;
      const base = starts[index] ?? scroll;
      // A tab press reports the tab's bounds, so undo its offset to find the rail.
      const startBounds = bounds && { x: bounds.x - (base - scroll) * zoom };
      this.inspectorScrub = { startX, pointerX: base + localX / zoom, dragging: false, pressed: true,
        activeId, startBounds, railWidth, widths, starts, targetIndex: activeIndex };
      context.notify();
    };
    const trackScrub = (event, scrub) => {
      const zoom = safeZoom();
      const position = event.position?.x;
      if (!scrub.dragging && (!Number.isFinite(position) || Math.abs(position - scrub.startX) < 4 * zoom)) return false;
      const localX = event.local_position?.x ?? (position - (event.bounds ?? scrub.startBounds)?.x);
      if (!Number.isFinite(localX)) return false;
      scrub.pointerX = localX / zoom + scrollX();
      const hovered = scrub.widths.findIndex((width, index) => scrub.pointerX < scrub.starts[index] + width + TAB_GAP / 2);
      const targetIndex = hovered < 0 ? scrub.widths.length - 1 : hovered;
      const pill = scrubPill(scrub);
      if (scrub.dragging && targetIndex === scrub.targetIndex
          && Math.abs(pill.left - scrub.pill.left) < 0.5 && Math.abs(pill.width - scrub.pill.width) < 0.5) return false;
      scrub.targetIndex = targetIndex;
      scrub.pill = pill;
      scrub.dragging = true;
      this.suppressInspectorClick = true;
      return true;
    };
    const scrub = this.inspectorScrub;
    const isScrubbing = scrub?.dragging === true;
    const elevated = isScrubbing || scrub?.pressed === true;
    const { left, width } = isScrubbing ? scrub.pill : { left: starts[activeIndex] ?? 0, width: widths[activeIndex] ?? 0 };
    const inspFrame = renderLook(t), inspLook = inspFrame.look;
    const selection = crystalPill(div().id("inspector-tab-selection").absolute().top(elevated ? -1 : 0).left(left)
      .w(width).h(elevated ? TAB_H + 2 : TAB_H).opacity(open ? 1 : 0), t, elevated ? (TAB_H + 2) / 2 : TAB_R,
      { boosted: elevated || this.inspectorPillBoost, elevated, boostId: "inspector-pill-boost", look: inspLook });
    const horizontalSpring = isScrubbing ? SCRUB_SPRING : SEGMENT_SPRING;
    springMotion(selection, "left", horizontalSpring, reset);
    springMotion(selection, "width", horizontalSpring, reset);
    springMotion(selection, "top", LIFT_SPRING, reset);
    springMotion(selection, "height", LIFT_SPRING, reset);
    const rail = h_flex().id("inspector-tab-rail").w_full().relative().h(TAB_H).min_w(0).gap(TAB_GAP).items_center()
      .when(overflow, el => el.overflow_x_scroll().track_scroll(this.tabScroll)
        .on_size_change(reveal))
      .on_mouse_down("left", (event, context) => {
        if (this.closed) return;
        context.stop_propagation();
        startScrub(event, context);
      })
      .when(Boolean(this.inspectorScrub?.pressed), el => el
        .on_window_mouse_move((event, context) => {
          const scrub = this.inspectorScrub;
          if (this.closed || !scrub?.pressed) return;
          if (event.pressed_button !== "left" || !canScrub()) {
            this.inspectorScrub = null;
            context.notify();
          } else if (trackScrub(event, scrub)) context.notify();
        }))
      .on_window_mouse_up("left", (event, context) => {
        const scrub = this.inspectorScrub;
        if (this.closed || !scrub?.pressed) return;
        this.inspectorScrub = null;
        if (canScrub()) {
          trackScrub(event, scrub);
          if (scrub.dragging) {
            const target = items[scrub.targetIndex];
            if (target && target.id !== scrub.activeId) showInspector(target.id);
            this.boostInspectorPill(context);
          }
        }
        context.notify();
      })
      .child(selection)
      .children(items.map((item, index) => this.inspectorTab(t, item, widths[index], compact && index !== activeIndex,
        index === activeIndex, reset, (event, context) => startScrub(event, context, index))));
    const track = recessedTrack(h_flex().id("inspector-tab-track").w_full().h(28).p(2).items_center(), t, 14, inspLook).child(rail);
    const header = h_flex().id("hig-inspector-tabs").size_full().px(10).pt(4).pb(8).items_center()
      .on_size_change((size, context) => {
        if (this.closed || !(size.width > 0)) return;
        this.inspectorPixels = size.width;
        this.inspectorWidthTimer?.cancel();
        this.inspectorWidthTimer = null;
        this.scheduleInspectorWidth(context);
        const width = size.width / safeZoom();
        if (this.panelWidth !== width) {
          this.panelWidth = width;
          context.notify();
        }
      })
      .child(track)
      .when(this.focusIds !== ids, el => el.child(prime(`inspector-tab-focus-${ids}`, context => {
        if (this.closed || this.focusIds === ids) return;
        this.syncTabFocus(inspectorItems(layout()), context);
        context.notify();
      })));
    return this.inspectorSurface.render(header, "inspector-tabs", t, { part: "top" });
  }

  toggleFocus(target, cx) {
    if (!this.focusState) {
      const tab = spaces().find(s => s.active)?.tabs.find(t => t.active);
      const local = panes().filter(p => p.tab === tab?.id);
      const pane = target ?? local.find(p => p.focused)?.pane ?? local[0]?.pane;
      if (!pane || !local.some(p => p.pane === pane)) return;
      if (local.length > 1) {
        run("pane.zoom", { pane });
        return;
      }

      // The inspector can become visible in another space. Preserve its width even when hidden.
      const root = layout(), saved = {};
      for (const id of ["sidebar", "inspector", "tabs"]) {
        const px = findLayoutNode(root, id)?.size?.px;
        if (Number.isFinite(px) && px > 0) saved[id] = px;
      }
      this.focusState = { saved, sizes: { ...saved }, ratio: 1, speed: 0, goal: 1 };
    }
    const f = this.focusState;
    f.goal = 1 - f.goal;
    setShared(FOCUS_MODE, { ...f.saved, active: !f.goal });
    if (this.focusTimer) return;
    f.time = Date.now();
    if (reduceMotion()) this.advanceFocus();
    else this.focusTimer = cx.timer.every(32, () => this.advanceFocus());
  }

  advanceFocus() {
    const f = this.focusState;
    if (!f || this.closed || shared("layout") !== LAYOUT) return;
    // A critically damped spring keeps its velocity when the user reverses direction.
    const now = Date.now(), dt = Math.max(0, now - f.time) / 1000;
    f.time = now;
    const rate = f.goal ? 21 : 23;
    const d = f.ratio - f.goal, b = f.speed + rate * d, decay = Math.exp(-rate * dt);
    f.ratio = f.goal + (d + b * dt) * decay;
    f.speed = (f.speed - rate * b * dt) * decay;
    const done = reduceMotion() || (Math.abs(f.ratio - f.goal) < .001 && Math.abs(f.speed) < .04);
    if (done) { f.ratio = f.goal; f.speed = 0; }
    for (const [id, px] of Object.entries(f.saved)) {
      const size = Math.round(px * f.ratio);
      if (f.sizes[id] !== size) {
        run("layout.resize", { id, px: size });
        f.sizes[id] = size;
      }
    }
    if (!done) return;
    this.focusTimer?.cancel();
    this.focusTimer = null;
    if (f.goal) {
      this.focusState = null;
      setShared(FOCUS_MODE, null);
    }
  }

  restorePanels() {
    // Herdr persists intermediate sizes. Recover them too if the layout was reloaded mid-flight.
    const saved = this.focusState?.saved ?? shared(FOCUS_MODE);
    if (!saved) return;
    this.focusTimer?.cancel();
    this.focusTimer = null;
    this.focusState = null;
    for (const id of ["sidebar", "inspector", "tabs"]) {
      const px = saved[id];
      if (Number.isFinite(px) && px > 0) run("layout.resize", { id, px });
    }
    setShared(FOCUS_MODE, null);
  }

  clampBlockWidths(root) {
    if (this.focusState) return;
    // The first frame after startup still has the collapsed sizes. Never clamp that frame.
    if (shared(FOCUS_MODE)) return this.restorePanels();
    this.pendingWidthClamps ??= new Map();
    for (const id of ["sidebar", "inspector"]) {
      const node = findLayoutNode(root, id);
      const px = node?.size?.px;
      if (!Number.isFinite(px) || !Number.isFinite(node.min) || !Number.isFinite(node.max)) continue;
      // The layout allows zero during Focus mode. Keep normal drag limits here.
      const bounded = Math.max(id === "sidebar" ? 180 : 292, Math.min(node.max, px));
      if (bounded === px) this.pendingWidthClamps.delete(id);
      else if (this.pendingWidthClamps.get(id) !== px) {
        this.pendingWidthClamps.set(id, px);
        run("layout.resize", { id, px: bounded });
      }
    }
  }

  sidebarPhase(kind, seed = false) {
    const phase = { kind, seed, serial: (shared(sidebarMotionKey)?.serial ?? 0) + 1 };
    setShared(sidebarMotionKey, phase);
    return phase;
  }

  toggleInspector() {
    if (this.focusState) {
      const open = inspectorOpen(findLayoutNode(layout(), "inspector"));
      this.restorePanels();
      if (open) return;
    }
    toggleInspector();
  }

  toggleSidebar(cx) {
    if (this.closed) return;
    const sidebar = findLayoutNode(layout(), "sidebar");
    if (!sidebar || shared("layout") !== LAYOUT) return;
    if (this.focusState) {
      this.restorePanels();
      if (!sidebar.hidden) return;
    }
    const phase = shared(sidebarMotionKey);
    this.sidebarFinish?.cancel();
    if (sidebar.hidden || phase?.kind === "exit") {
      this.sidebarPhase("enter", Boolean(sidebar.hidden));
      if (sidebar.hidden) run("layout.show", { id: "sidebar" });
      return;
    }
    const exit = this.sidebarPhase("exit");
    this.sidebarFinish = cx.timer.after(sidebarTime(true), () => {
      if (this.closed || shared("layout") !== LAYOUT || shared(sidebarMotionKey)?.serial !== exit.serial) return;
      if (findLayoutNode(layout(), "sidebar")?.hidden) return;
      run("layout.hide", { id: "sidebar" });
    });
  }

  render(cx) {
    if (this.closed) return null;
    if (this.role === "sidebar-top") return div().size_full();
    windowVisible();
    if (this.needsYouMenu) return this.needsYouMenu.render();
    const t = palette(), root = layout();
    if (this.role === "inspector-tabs") return this.renderInspectorTabs(t, root, cx);
    if (this.role === "sidebar-header") return this.renderSidebarHeader(t);
    const current = shared("layout") === LAYOUT;
    if (this.systemReadOnShow && windowVisible()) afterRender(this, cx, c => {
      if (this.systemReadOnShow) this.syncSystem(c);
    });
    if (current && !checking()) this.clampBlockWidths(root);
    const sidebar = findLayoutNode(root, "sidebar"), w = appWindow();
    const hidden = Boolean(sidebar?.hidden);
    if (current && !checking()) {
      if (hidden && this.sidebarHidden !== true) this.sidebarPhase("hidden");
      else if (!hidden && this.sidebarHidden && shared(sidebarMotionKey)?.kind === "hidden") this.sidebarPhase("enter", true);
      this.sidebarHidden = hidden;
    }
    const space = spaces().find(item => item.active);
    if (current && !checking()) this.warmAgents(space, cx);
    const name = space?.name ?? "Herdr";
    const title = current ? space?.name ?? null : null;
    if (!checking() && this.title !== title) {
      if (title !== null || this.title != null) setWindowTitle(title);
      this.title = title;
    }
    const blocked = liveBlocked();
    if (blocked.length > 0) {
      this.needsYouTimer?.cancel();
      this.needsYouTimer = null;
      if (!this.needsYouShown && this.needsYouInitialized) this.needsYouSeed = true;
      this.needsYouShown = true;
      this.needsYouExiting = false;
      this.lastBlocked = blocked;
    } else if (this.needsYouShown && !this.needsYouExiting) {
      this.needsYouExiting = true;
      this.needsYouSeed = false;
      if (cx?.timer) {
        this.needsYouTimer = cx.timer.after(DISMISS_MS, done => {
          if (this.closed) return;
          this.needsYouShown = false;
          this.needsYouExiting = false;
          this.lastBlocked = null;
          this.needsYouTimer = null;
          done.notify();
        });
      } else {
        this.needsYouShown = false;
        this.needsYouExiting = false;
        this.lastBlocked = null;
      }
    }
    this.needsYouInitialized = true;
    const frame = renderLook(t), { look } = frame, mat = glassMaterial(t, look);
    const nyList = blocked.length > 0 ? blocked : this.lastBlocked ?? [];
    const nyPill = this.needsYouShown ? (() => {
      const pill = this.needsYouPill(nyList, t, root, look);
      return fadeOpacity(pill.opacity(this.needsYouSeed || this.needsYouExiting ? 0 : 1),
        this.needsYouSeed ? 0 : this.needsYouExiting ? DISMISS_MS : CONTENT_FADE_MS, this.needsYouExiting)
        .when(this.needsYouSeed, el => el.child(prime("needs-you-enter", done => {
          if (this.closed || !this.needsYouSeed) return;
          this.needsYouSeed = false;
          done.notify();
        })));
    })() : null;
    const machine = space ? space.machine ?? "This Mac" : null;
    const branch = space?.branch ?? null;
    const place = machine !== name ? machine : null;
    const macRoom = w?.platform === "macos" && !w.fullscreen;
    const showRoom = macRoom && hidden;
    const trafficRoom = showRoom ? TRAFFIC_ROOM : macRoom && this.focusState
      ? Math.max(0, TRAFFIC_ROOM - (sidebar?.size?.px ?? 0)) : 0;
    const snapRoom = Boolean(this.focusState) || !this.trafficRoomReady || this.lastSidebarHidden !== hidden;
    this.trafficRoomReady = true;
    this.lastSidebarHidden = hidden;
    const roomSpacer = springMotion(div().id("traffic-room").h(1).flex_none().w(trafficRoom).mr(-GROUP_GAP),
      "width", DRAWER_SPRING, snapRoom);
    const pending = this.inspectorCommands;
    if (pending && (!current || space?.id !== pending.space || inspectorSelection(findLayoutNode(root, "inspector")) !== pending.view))
      this.inspectorCommands = null;
    // One line, centred with the traffic lights: the name, then the branch and machine, which
    // truncate before the name does.
    const where = h_flex().id("workspace-subtitle").min_w(0).gap(4).items_center().text_size(12).text_color(t.muted)
      .when(Boolean(branch), el => el.child(svg("mods/echo-chrome/icons/branch.svg").size(12).flex_none()
        .accessibility_label("Branch")).child(div().min_w(0).truncate().child(branch)))
      .when(Boolean(place), el => el.child(div().flex_none().child(branch ? `· ${place}` : place)));
    const windowTitle = h_flex().id("workspace-title").min_w(0).gap(6).max_w(420).ml(4).items_center()
      .child(div().flex_none().max_w(240).truncate().text_size(13).font_semibold().text_color(t.foreground).child(name))
      .when(Boolean(branch || place), el => el.child(where));
    return h_flex().id("hig-toolbar").size_full().min_w(0).gap(GROUP_GAP)
      .items_center().role("toolbar").accessibility_label("Workspace")
      // A view switch selects the stack child only after its outgoing fade.
      .when(Boolean(this.inspectorCommands && inspectorStack(root)?.active === pending.view), el =>
        el.child(prime(`inspector-command-${this.inspectorCommandSerial}`, () => {
          if (this.closed || this.inspectorCommands !== pending) return;
          this.inspectorCommands = null;
          const root = layout();
          if (shared("layout") !== LAYOUT || spaces().find(s => s.active)?.id !== pending.space
              || inspectorSelection(findLayoutNode(root, "inspector")) !== pending.view
              || inspectorStack(root)?.active !== pending.view) return;
          for (const command of pending.commands) run(command);
        })))
      .child(roomSpacer)
      .child(windowTitle)
      .child(div().flex_1().min_w(0))
      .when(Boolean(nyPill), el => el.child(nyPill))
      .child(this.renderControls(t, root, mat, look))
      .when(Boolean(w?.buttons), el => el.child(h_flex().h(CONTROL_SIZE).items_center().gap(CONTROL_GAP).flex_none()
        .child(this.button(t, mat, "minimize", "Minimize", "mods/echo-tabs/win-min.svg", () => run("window.minimize")))
        .child(this.button(t, mat, "maximize", w.maximized ? "Restore Window" : "Maximize Window",
          `mods/echo-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`, () => run("window.maximize")))
        .child(this.button(t, mat, "close", "Close Window", "mods/echo-tabs/win-close.svg", () => run("window.close")))));
  }
}
