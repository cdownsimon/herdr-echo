// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
import { View, div, svg } from "gpui-kit";
import { h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, closeOverlay, shared, setShared, layout, settings, props, checking, nextCommand, focused, terminals, notify, keys } from "herdr";
import { activeWindow, activityIndicator, afterRender, agentTitleIsPath, cleanAgentTitle, Crossfade, crystalPill, findLayoutNode, focusHalo, focusMainPane, followInspector, glassLook, glassMaterial,
  GlassTransition, clearScrollHover, scrollToItem, scrollHover, isScrollThumbActive, menuInset, migrateInspectors, palette, pillScrollbar, programGlyph, reduceMotion, RefreshRows, renderLook, resolveProgram, rubberBand, runTerminal, safeZoom, specularHighlight, springMotion, stopScrollThumbs, trackScrollThumb, workspaceFocus, focusedTabPane, TAB_FOCUS } from "./hig-ui.js";
import { CloseTabPrompt } from "./close-tab.js";
import { RenameDialog } from "./rename.js";

// Stock tabs behavior: a tab Herdr named (unnamed, or after its program)
// follows its agent's live session title; a name the person gave stays. The
// last focused agent pane wins in a split tab, the first agent otherwise; file
// tabs always keep their filename. Titles that are a path, the raw terminal
// id, the program name or a user@host prompt tell nothing and fall back.
function tabPresentation(tab, local, fileTab, saved) {
  const focus = focusedTabPane(local, saved);
  const lead = resolveProgram(focus)?.agent ? focus : local.find(p => resolveProgram(p)?.agent) ?? focus ?? local[0];
  const program = lead?.mod === "echo-browser"
    ? { name: "Browser", icon: "mods/echo-icons/ui/globe.svg", tint: true } : resolveProgram(lead);
  const legacyAuto = !tab.named && /^tb\d+$/.test(tab.name);
  const fallback = legacyAuto ? program?.name ?? "Terminal" : tab.name;
  const auto = tab.named === false || legacyAuto || tab.name === program?.name || tab.name === lead?.program?.name;
  if (fileTab || !program?.agent || !auto) return { name: fallback, program };
  const raw = lead.title ?? "";
  const live = cleanAgentTitle(raw, program, lead.app);
  const path = agentTitleIsPath(raw, program, lead.app);
  const useful = live && live !== lead.terminal && live !== program.name && !path && !live.includes("@") && live.toLowerCase() !== program.key;
  return { name: useful ? live : program.name ?? fallback, program };
}

const ZOOM_SIZE = 12, ACTIVITY_SIZE = 12, DOT_SIZE = 6, SYMBOL_GAP = 3;
const zoomGlyph = t => div().size(ZOOM_SIZE).flex_none().role("image").accessibility_label("Zoomed")
  .child(svg("mods/echo-pane/zoom.svg").size(ZOOM_SIZE).text_color(t.muted));
const TAB_GAP = 4;
const MENTIONS_OVERLAY = "echo-files.mentions-overlay";
const PICKER_SESSION = "echo-picker.session";
const PICKER_MODE = "echo-picker.mode";
const PICKER_OPEN = "echo-picker.overlay";
const NEW_MENU_OPEN = "echo-new-menu.overlay";
const NEW_MENU_PENDING = "echo-new-menu.pending";
const NEEDS_YOU_OPEN = "echo-chrome.needs-you-overlay";
const NEEDS_YOU_EXITING = "echo-chrome.needs-you-exiting";
const NEEDS_YOU_SUPPRESS = "echo-chrome.needs-you-suppress";
const TOAST_SESSION = "echo-toast.session";
const pickerCommands = new Map([
  ["open-search", "search"], ["open-palette", "commands"], ["open-keybinds", "keybinds"], ["open-layouts", "layouts"],
]);

function overlayId(state) {
  return typeof state === "string" ? state : state?.overlay ?? state?.id;
}

function closeChooser(key, state) {
  const id = overlayId(state);
  // mod.open may still be queued. Let its overlay discard itself on mount.
  if (state) setShared(key, state.opening && !id ? { ...state, cancelled: true } : null);
  if (id) closeOverlay(id);
}

function closeChooserPopovers() {
  if (shared(NEW_MENU_PENDING)) setShared(NEW_MENU_PENDING, null);
  closeChooser(NEW_MENU_OPEN, shared(NEW_MENU_OPEN));
  const open = shared(NEEDS_YOU_OPEN);
  const exiting = shared(NEEDS_YOU_EXITING);
  const ids = [...new Set([open === "opening" ? null : open, exiting].filter(Boolean))];
  if (!ids.length) return;
  const suppressed = shared(NEEDS_YOU_SUPPRESS);
  setShared(NEEDS_YOU_SUPPRESS, [...new Set([...(Array.isArray(suppressed) ? suppressed : []), ...ids])]);
  if (open && open !== "opening") setShared(NEEDS_YOU_OPEN, null);
  if (exiting) setShared(NEEDS_YOU_EXITING, null);
  for (const id of ids) closeOverlay(id);
}
const DRAG_THRESHOLD = 6;
const SELECTION_SPRING = { response: 230, damping: 1.0 };
const NEIGHBOR_SPRING = { response: 220, damping: 0.85 };
const WIDTH_SPRING = { response: 240, damping: 0.84 };
const PILL_BOOST_HOLD_MS = 65;
const DRAG_CLIP_PADDING = 24;
const STRIP_HEIGHT = 36;
const STRIP_INSET = 4;
const NEW_TAB_SIZE = 28;
const TAB_HEIGHT = 28;
const INSPECTOR_PREFERENCES = "echo-tabs.inspectors";
const TAB_RADIUS = 14;
const DRAG_KEY = "echo-tabs.drag";
const tabIds = tabs => tabs.map(tab => tab.id);
const sameIds = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

function tabWidths(ids, selected, viewport) {
  const room = viewport - Math.max(0, ids.length - 1) * TAB_GAP;
  const equal = room / Math.max(ids.length, 1);
  const compact = Number.isFinite(viewport) && ids.length > 1 && equal < 96;
  const remaining = room - 36 * (ids.length - 1);
  const activeWidth = Math.min(160, remaining >= 96 ? remaining : Math.max(96, viewport));
  return Object.fromEntries(ids.map(id => [id, compact
    ? (selected === id ? activeWidth : 36)
    : Math.min(200, Math.max(96, equal))]));
}

function tabSymbol(c, program, t, fallback = false) {
  if (c.status === "working") return activityIndicator(t).size(12).flex_none();
  if (c.status === "blocked" || c.status === "done") return div().size(7).rounded(4).bg(t[c.status]).flex_none();
  if (c.zoomed) return zoomGlyph(t);
  if (program?.icon) return programGlyph(program, t);
  return fallback ? svg("mods/echo-files/icons/file.svg").size(12).flex_none() : null;
}

function symbolKeyOf(status, zoomed) {
  return `${status ?? ""}\0${zoomed ? "1" : "0"}`;
}

function parseSymbolKey(key) {
  const sep = key.indexOf("\0");
  return [sep >= 0 ? key.slice(0, sep) : key, sep >= 0 && key.charCodeAt(sep + 1) === 49];
}

function symbolWidth(key) {
  const [status, zoomed] = parseSymbolKey(key);
  const statusWidth = status === "working" ? ACTIVITY_SIZE : status === "blocked" || status === "done" ? DOT_SIZE : 0;
  return statusWidth + (zoomed ? ZOOM_SIZE + (statusWidth ? SYMBOL_GAP : 0) : 0);
}

function tabStarts(ids, widths) {
  let x = 0;
  return Object.fromEntries(ids.map(id => {
    const at = x;
    x += (widths[id] ?? 0) + TAB_GAP;
    return [id, at];
  }));
}

function movedIds(ids, id, index) {
  const out = ids.filter(other => other !== id);
  out.splice(Math.max(0, Math.min(index, out.length)), 0, id);
  return out;
}

function insertionX(p, target, viewport) {
  const starts = tabStarts(movedIds(p.ids, p.id, target), p.widths);
  return Math.max(0, Math.min(p.origin - viewport.x / p.zoom + starts[p.id],
    Math.max(0, viewport.width / p.zoom - 2)));
}

function dragGhostLeft(rawLeft, maxLeft) {
  if (rawLeft < 0) return rubberBand(rawLeft, 22, 0.55);
  if (rawLeft > maxLeft) return maxLeft + rubberBand(rawLeft - maxLeft, 22, 0.55);
  return rawLeft;
}

function insertionMark(x, top, t) {
  return div().id("tab-drop-indicator").absolute().left(x).top(top)
    .w(2).h(TAB_HEIGHT - 2).rounded(1).bg(t.accent);
}

// A transparent full-window layer owns the pointer for the whole press, so a
// fast move straight out of the strip is not lost before the drag threshold.
// It reports only sparse {phase, dragging, target} changes on DRAG_KEY; pixel
// motion stays local to this overlay. The owner view commits the tab.move.
class TabDragCapture {
  init(p, cx) {
    this.overlay = p.overlay;
    this.token = p.token;
    this.model = p.press;
    this.tab = p.tab;
    this.meta = p.meta;
    this.viewport = p.viewport;
    this.target = this.model.target;
    this.dragging = false;
    this.originX = 0;
    this.originY = 0;
    this.finished = false;
    this.focus = cx.focus_handle();
    if (!checking()) this.focus.focus();
  }

  report(phase) {
    const current = shared(DRAG_KEY);
    if (current?.token !== this.token) return;
    if (current.phase === phase && current.dragging === this.dragging && current.target === this.target) return;
    setShared(DRAG_KEY, {
      token: this.token, seq: current.seq + 1, phase,
      dragging: this.dragging, target: this.target,
    });
  }

  move(e, cx, releasing = false) {
    if (!releasing && e.pressed_button !== undefined && e.pressed_button !== "left")
      return this.finish("cancel", cx);
    cx.stop_propagation();
    if (this.finished) return;
    const p = this.model, z = p.zoom, v = this.viewport;
    const x = e.position.x / z, y = e.position.y / z;
    if (e.bounds) {
      this.originX = e.bounds.x / z;
      this.originY = e.bounds.y / z;
    }
    if (this.dragging || Math.hypot(x - p.downX, y - p.downY) >= DRAG_THRESHOLD) {
      const center = x - p.origin - p.grab + p.widths[p.id] / 2;
      const target = p.ids.filter(id => id !== p.id && center > p.starts[id] + p.widths[id] / 2).length;
      const ghostLeft = dragGhostLeft(x - p.grab - v.x / z, Math.max(0, v.width / z - p.widths[p.id]));
      const changed = !this.dragging || this.target !== target;
      if (!releasing && !changed && Math.abs(ghostLeft - this.ghostLeft) < 0.5) return;
      this.dragging = true;
      this.target = target;
      this.ghostLeft = ghostLeft;
      if (changed && !releasing) this.report("tracking");
    }
    if (this.dragging || releasing) cx.notify();
  }

  finish(phase, cx) {
    cx.stop_propagation();
    if (this.finished) return;
    this.finished = true;
    this.report(phase);
    closeOverlay(this.overlay);
  }

  release(e, cx) {
    this.move(e, cx, true); // catches a coalesced final move before mouse-up
    const b = this.model.sourceBounds;
    const insideSource = b && e.position.x >= b.x && e.position.x <= b.x + b.width
      && e.position.y >= b.y && e.position.y <= b.y + b.height;
    this.finish(this.dragging || insideSource ? "drop" : "cancel", cx);
  }

  close() {
    if (!this.finished) this.report("cancel");
    this.finished = true;
    this.focus?.release();
  }

  render() {
    if (this.finished) return null;
    const t = palette(), c = this.tab, m = this.meta;
    const root = div().id("tab-drag-capture").size_full().relative().cursor_default()
      .track_focus(this.focus)
      .on_mouse_move((e, cx) => this.move(e, cx))
      .on_mouse_up("left", (e, cx) => this.release(e, cx))
      .on_mouse_down("left", (_e, cx) => this.finish("cancel", cx))
      .on_mouse_down("right", (_e, cx) => this.finish("cancel", cx))
      .on_hover((hovered, cx) => { if (!hovered) this.finish("cancel", cx); })
      .on_scroll_wheel((_e, cx) => this.finish("cancel", cx))
      .on_key_down((e, cx) => { if (e.key === "escape") this.finish("cancel", cx); });
    if (!this.dragging) return root;
    const z = this.model.zoom, v = this.viewport;
    const width = v.width / z, height = v.height / z;
    const ghost = h_flex().id("tab-captured-ghost").absolute()
      .left(this.ghostLeft + DRAG_CLIP_PADDING)
      .top(Math.max(0, (height - TAB_HEIGHT) / 2))
      .w(this.model.widths[c.id]).h(TAB_HEIGHT).px(8).gap(6).rounded(TAB_RADIUS)
      .items_center().flex_none().text_size(13)
      .bg(glassMaterial(t).fill).child(specularHighlight(t, TAB_RADIUS)).text_color(t.foreground).opacity(0.96).cursor_default()
      .when(this.model.widths[c.id] <= 36, el => el.justify_center().child(tabSymbol(c, m.program, t, true)))
      .when(this.model.widths[c.id] > 36, el => el
      .when(Boolean(m.program?.icon), el => el.child(programGlyph(m.program, t)))
      .child(div().flex_1().min_w(0).truncate().text_color(m.preview ? t.muted : t.foreground)
        .when(m.preview, el => el.italic()).child(m.name))
      .when(c.zoomed, el => el.child(zoomGlyph(t)))
      .when(c.status === "working", el => el.child(activityIndicator(t).size(12).flex_none()))
      .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
      .child(div().size(20).flex_none().flex().items_center().justify_center()
        .text_color(t.dim).child(svg("mods/echo-pane/close.svg").size(12))));
    // Leave room for elastic overhang while still clipping oversized ghosts.
    return root.child(div().id("tab-capture-rail").absolute()
      .left(v.x / z - this.originX - DRAG_CLIP_PADDING).top(v.y / z - this.originY)
      .w(width + 2 * DRAG_CLIP_PADDING).h(height).overflow_hidden().child(ghost)
      .child(insertionMark(insertionX(this.model, this.target, v) + DRAG_CLIP_PADDING,
        Math.max(0, (height - TAB_HEIGHT) / 2) + 1, t)));
  }
}

export default class Tabs extends View {
  init(_props, cx) {
    const p = props() ?? _props ?? {};
    if (p.role === "tab-drag-capture") {
      this.captureLayer = new TabDragCapture();
      this.captureLayer.init(p, cx);
      return;
    }
    if (p.role === "rename-tab" || p.role === "rename-space") {
      this.renameDialog = new RenameDialog(p, cx, (tab, all, fileTab) => tabPresentation(tab, all.filter(pane => pane.tab === tab.id), fileTab));
      return;
    }
    // All other overlay copies are tab or space close prompts.
    if (p.overlay) {
      this.closePrompt = new CloseTabPrompt(p, cx, (tab, all, fileTab) => tabPresentation(tab, all.filter(p => p.tab === tab.id), fileTab));
      return;
    }
    this.capture = null;
    this.mentionsOpened = false;
    this.pressed = null;
    this.dropPreview = null;
    this.suppressClick = false;
    this.widths = new Map();
    this.material = new GlassTransition();
    this.rowMotion = new RefreshRows();
    this.symbolMotion = new Map((spaces().find(s => s.active)?.tabs ?? []).map(tab => [tab.id, new Crossfade()]));
    this.compactMotion = new Map();
    this.focus = cx.focus_handle();
    this.newTabFocus = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    let choices;
    try { choices = JSON.parse(localStorage.getItem(INSPECTOR_PREFERENCES) ?? "{}") ?? {}; }
    catch { choices = {}; }
    if (!checking()) migrateInspectors(choices);
    this.stripHovered = false;
    this.frozenWidths = null;
    this.viewportWidth = Infinity;
    this.lastWheelAt = 0;
    this.hoveredTab = null;
    this.hoveredClose = null;
    this.newTabHovered = false;
    // The strip's own command channel: "request-close" arrives from the
    // layout-scoped Cmd+W binding. Only this copy listens — drag-capture and
    // prompt overlays returned above — and only while the HIG
    // layout is actually shown, so a queued key cannot act elsewhere.
    // Inside a file viewer's input the native editor would take Cmd+F for its
    // own Search first; a deeper-context binding wins. Install it only when
    // the user's keys actually route Cmd+F here, so a remapping is respected.
    if (!checking() && keys().some((k) => k.section === "layout:echo" && k.keys === "cmd-f" && k.action === "echo-tabs.request-find")) {
      cx.bind_keys([{ keystroke: "cmd-f", context: "EchoFileViewer > Input", action: "echo-tabs.request-find" }]);
    }
    if (checking()) return;
    this.pickerSession = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    this.pickerSeq = 0;
    setShared(PICKER_SESSION, this.pickerSession);
    // Every toast window has its own JS context. The layout strip supplies their common lifetime.
    setShared(TOAST_SESSION, this.pickerSession);
    if (shared(PICKER_MODE)) setShared(PICKER_MODE, null);
    cx.spawn(async taskCx => {
      for (;;) {
        const cmd = await nextCommand();
        if (this.closed) break;
        if (this.capture || shared("layout") !== "echo") continue;
        if (pickerCommands.has(cmd)) {
          const mode = pickerCommands.get(cmd);
          const open = shared(PICKER_OPEN);
          if (shared(PICKER_SESSION) !== this.pickerSession) continue;
          const owned = open?.session === this.pickerSession;
          const requested = shared(PICKER_MODE)?.mode ?? open?.mode;
          if (owned && open.opening && !open.cancelled && requested === mode) continue;
          if (owned && open.overlay && !open.exiting && requested === mode) {
            setShared(PICKER_OPEN, null);
            setShared(PICKER_MODE, null);
            run("mod.open", { name: "echo-picker" });
            focusMainPane();
          } else {
            closeChooser(MENTIONS_OVERLAY, shared(MENTIONS_OVERLAY));
            this.mentionsOpened = false;
            closeChooserPopovers();
            setShared(PICKER_MODE, { mode, seq: ++this.pickerSeq });
            if (!owned) {
              setShared(PICKER_OPEN, { session: this.pickerSession, opening: true });
              run("mod.open", { name: "echo-picker" });
            } else if (open.cancelled) {
              setShared(PICKER_OPEN, { session: this.pickerSession, opening: true });
            } else if (open.exiting) {
              setShared(PICKER_OPEN, { ...open, exiting: false, opening: true });
            }
          }
          continue;
        }
        if (cmd === "copy-terminal-id") {
          const space = spaces().find(s => s.active), all = panes(), focus = focused();
          const terminal = focus?.terminal ?? workspaceFocus(space, all, focus).pane?.terminal;
          if (terminal) {
            taskCx.write_to_clipboard(terminal);
            const pane = all.find(p => p.terminal === terminal);
            const tab = space?.tabs.find(tab => tab.id === pane?.tab);
            const icon = resolveProgram(terminals().find(t => t.address === terminal))?.icon ?? resolveProgram(pane)?.icon;
            notify({ title: `Copied ${terminal}`, body: space?.name && tab?.name ? `${space.name} / ${tab.name} · Terminal ID` : "Terminal ID",
              level: "success", timeout: 2200, ...(icon ? { icon } : {}) });
          }
          continue;
        }
        if (cmd === "request-find") {
          this.routeFind();
          continue;
        }
        if (cmd === "open-mentioned") {
          const mentionsState = shared(MENTIONS_OVERLAY);
          const mentionsOpening = Boolean(
            mentionsState && typeof mentionsState === "object" && mentionsState.opening
            && (!mentionsState.session || mentionsState.session === this.pickerSession)
          );
          if (mentionsOpening && !mentionsState.cancelled) continue;
          const mentionsId = overlayId(mentionsState);
          const mentionsExiting = Boolean(mentionsState && typeof mentionsState === "object" && mentionsState.exiting);
          if (this.mentionsOpened && mentionsId && !mentionsExiting) {
            this.mentionsOpened = false;
            setShared(MENTIONS_OVERLAY, null);
            run("mod.open", { name: "echo-files" });
            focusMainPane();
            continue;
          }
          const open = shared(PICKER_OPEN);
          if (open?.session === this.pickerSession) {
            if (shared(PICKER_MODE)) setShared(PICKER_MODE, null);
            closeChooser(PICKER_OPEN, open);
          }
          closeChooserPopovers();
          if (mentionsExiting && mentionsId) closeChooser(MENTIONS_OVERLAY, mentionsState);
          this.mentionsOpened = true;
          setShared(MENTIONS_OVERLAY, { session: this.pickerSession, opening: true });
          if (!mentionsOpening) run("mod.open", { name: "echo-files" });
          continue;
        }
        if (cmd === "rename-tab") {
          const s = spaces().find(space => space.active), tab = s?.tabs.find(item => item.active);
          if (s && tab) this.openRename("rename-tab", s.id, tab.id);
          continue;
        }
        if (cmd === "rename-space") {
          const s = spaces().find(space => space.active);
          if (s) this.openRename("rename-space", s.id);
          continue;
        }
        if (cmd === "new-tab") {
          runTerminal("tab.new");
          continue;
        }
        const closePane = /^request-close-pane(?::(.+))?$/.exec(cmd);
        if (closePane) {
          this.requestPaneClose(closePane[1] ?? focused()?.pane);
          continue;
        }
        if (cmd !== "request-close") continue;
        const s = spaces().find(s => s.active), tab = s?.tabs.find(t => t.active);
        if (tab) this.requestClose(s.id, tab.id, true);
      }
    });
  }

  // Route a bare Cmd+F: a focused terminal keeps native search, and only an
  // exact focused pane of the cloned Files mod is asked to open its find bar.
  routeFind() {
    const f = focused();
    if (f?.terminal) { run("terminal.search"); return; }
    const p = f && panes().find(p => (p.pane ?? p.id) === f.pane);
    if (p && p.mod === "echo-files" && p.tab === f.tab) {
      run("echo-files.find");
    }
  }

  openRename(role, spaceId, tabId) {
    if (this.closed) return;
    openOverlay({
      mod: "echo-tabs", kind: "dialog", modal: true,
      frame: "none", width: 484,
      props: tabId ? { role, spaceId, tabId } : { role, spaceId },
    });
  }

  requestPaneClose(pane) {
    if (!pane) return;
    const space = spaces().find(s => s.active);
    const tab = space?.tabs.find(t => t.active);
    if (!tab) return;
    // Recheck the clicked pane after menu dismissal, including hidden siblings when zoomed.
    const local = panes().filter(p => p.tab === tab.id);
    if (!local.some(p => p.pane === pane)) return;
    if (typeof tab.panes === "number" && tab.panes !== local.length) return;
    if (local.length === 1) this.requestClose(space.id, tab.id);
    else run("pane.close", { pane });
  }

  // Close a tab directly only when live data proves it is disposable: a
  // single-pane Files preview or a file diff opened from Changes in a space
  // with another tab. Closing the last tab also closes the space.
  requestClose(spaceId, tabId, fromShortcut = false) {
    if (this.closed) return;
    const space = spaces().find(s => s.id === spaceId);
    const tab = space?.tabs.find(t => t.id === tabId);
    if (!tab) return;
    const all = panes(), own = all.filter(p => p.tab === tabId);
    if (space.tabs.length > 1 && own.length === 1 && !own[0].terminal && (typeof tab.panes !== "number" || tab.panes === 1)
      && (this.previewTab(own[0].mod, spaceId, tabId) || this.changesDiffTab(own[0].mod, space, tab, own[0], all))) {
      const idx = space.tabs.findIndex(item => item.id === tabId);
      if (tab.active && idx > 0) run("tab.select", { id: space.tabs[idx - 1].id });
      run("tab.close", { id: tabId });
      return;
    }
    if (fromShortcut) run("mod.open", { name: "echo-tabs" });
    else openOverlay({
      mod: "echo-tabs", kind: "dialog", modal: true,
      frame: "none", width: 420,
      props: { role: "confirm-close", spaceId, tabId },
    });
  }

  previewTab(mod, spaceId, tabId) {
    if (mod !== "better-files" && mod !== "echo-files") return false;
    const records = Object.values(shared(mod + ".viewers") ?? {}).filter(e => e?.tab === tabId);
    return records.length === 1 && records[0].space === spaceId && records[0].preview === true;
  }

  // A file diff opened from Changes is disposable when the space's registry
  // entry holds the picked path, the pane is the only pane of that Changes
  // clone in the space. Merged Source Control needs the exact pane and its
  // published head because a regular Graph pane uses the same mod ID.
  changesDiffTab(mod, space, tab, pane, all) {
    if (mod !== "better-changes" && mod !== "echo-git") return false;
    const entry = shared(mod + ".diff-tabs")?.[space?.id];
    const path = entry?.selection?.path;
    if (typeof path !== "string" || !path) return false;
    const ids = new Set((space?.tabs ?? []).map(t => t.id));
    const head = shared(mod === "better-changes" ? "pane-heads" : "echo.pane-heads")?.[pane.pane];
    const proven = typeof head?.add === "number" && typeof head?.del === "number";
    if (mod === "echo-git")
      return entry.tab === tab.id && entry.pane === pane.pane && proven;
    if (all.filter(p => p.mod === mod && ids.has(p.tab)).length !== 1) return false;
    if (proven) return true;
    return typeof entry?.pending === "number"
      && entry.pending <= Date.now() && Date.now() - entry.pending <= 1500
      && tab.name === path.split("/").pop();
  }

  close() {
    if (this.captureLayer) { this.captureLayer.close(); return; }
    if (this.renameDialog) { this.renameDialog.close(); return; }
    if (this.closePrompt) { this.closePrompt.close(); return; }
    if (this.closed) return;
    this.closed = true;
    this.newTabHovered = false;
    this.hoveredTab = null;
    this.hoveredClose = null;
    this.stripHovered = false;
    this.tabScrollbarHovered = false;
    stopScrollThumbs(this);
    const open = shared(PICKER_OPEN);
    if (this.pickerSession && shared(TOAST_SESSION) === this.pickerSession) setShared(TOAST_SESSION, null);
    if (this.pickerSession && shared(PICKER_SESSION) === this.pickerSession) setShared(PICKER_SESSION, null);
    if (this.pickerSession && open?.session === this.pickerSession) {
      setShared(PICKER_OPEN, null);
      setShared(PICKER_MODE, null);
      if (open.overlay) closeOverlay(open.overlay);
    }
    const mentionsState = shared(MENTIONS_OVERLAY);
    const ownedOpening = Boolean(
      mentionsState && typeof mentionsState === "object" && mentionsState.opening
      && (!mentionsState.session || mentionsState.session === this.pickerSession)
    );
    const id = this.mentionsOpened
      ? (typeof mentionsState === "string" ? mentionsState : (mentionsState?.overlay ?? mentionsState?.id ?? null))
      : null;
    if (id) {
      setShared(MENTIONS_OVERLAY, null);
      closeOverlay(id);
    } else if (ownedOpening) {
      setShared(MENTIONS_OVERLAY, null);
    }
    this.mentionsOpened = false;
    this.clearPillBoost();
    this.clearCapture();
    this.pressed = null;
    this.dropPreview?.timer?.cancel();
    this.material.clear();
    this.rowMotion.timer?.cancel();
    this.measureTimer?.cancel();
    for (const fade of this.symbolMotion.values()) fade.clear();
    this.symbolMotion.clear();
    for (const fade of this.compactMotion.values()) fade.clear();
    this.compactMotion.clear();
    this.scroll?.release();
    this.focus?.release();
    this.newTabFocus?.release();
  }

  syncInspector(space, inspector) {
    if (!checking()) this.inspectorSpace = followInspector(space, inspector, this.inspectorSpace);
  }

  measureTab(id, i, active, size, cx) {
    if (this.closed) return;
    const newSymbol = !this.symbolMotion.has(id);
    if (newSymbol) this.symbolMotion.set(id, new Crossfade());
    let reveal = false;
    if (!this.pressed && !this.dropPreview) {
      const width = size.width / this.unit();
      if (width > 0 && width !== this.widths.get(id)) {
        this.widths.set(id, width);
        reveal = i <= active;
      }
    }
    if (!newSymbol && !reveal) return;
    if (reveal) this.measureReveal = true;
    this.measureTimer ??= cx.timer.after(0, done => {
      this.measureTimer = null;
      if (this.closed) return;
      if (this.measureReveal && this.selectedIndex >= 0 && !this.pressed && !this.dropPreview)
        scrollToItem(this.scroll, this.selectedIndex + 1);
      this.measureReveal = false;
      done.notify();
    });
  }

  unit() { return safeZoom(); }

  validPress(p) {
    const space = spaces().find(s => s.active);
    return Boolean(p && space?.id === p.space && p.zoom === this.unit()
      && sameIds(p.ids, tabIds(space.tabs)));
  }

  restoreTabFocus(p, force = false) {
    const space = spaces().find(s => s.active);
    const active = space?.tabs.find(tab => tab.active);
    if (space?.id === p.space && active && activeWindow()
      && (force || this.focus.is_focused()))
      run("tab.select", { id: active.id });
  }

  cancelPress(cx, forceFocus = false) {
    if (this.closed) { this.clearCapture(); this.pressed = null; return; }
    const p = this.pressed;
    const captured = Boolean(this.capture);
    this.clearCapture();
    if (!p) return;
    this.pressed = null;
    this.selectedIndex = undefined;
    if (p.dragging || captured || forceFocus) {
      this.suppressClick = true;
      this.restoreTabFocus(p, captured || forceFocus);
    }
    cx?.notify();
  }

  beginCapture(bounds, cx) {
    if (this.closed) return;
    const p = this.pressed;
    if (!p?.ready || this.capture || !bounds || bounds.width <= 0 || bounds.height <= 0) return;
    const space = spaces().find(s => s.active);
    const tab = space?.tabs.find(t => t.id === p.id);
    if (!tab) return;
    const all = panes();
    const fileTab = all.some(v => v.tab === p.id && (v.mod === "better-files" || v.mod === "echo-files"));
    const { name, program } = tabPresentation(tab, all.filter(pane => pane.tab === tab.id), fileTab);
    const meta = {
      name,
      program: program?.icon ? { icon: program.icon, tint: program.tint } : null,
      fileTab,
      preview: fileTab && [
        ["better-files", shared("better-files.viewers") ?? {}],
        ["echo-files", shared("echo-files.viewers") ?? {}],
      ].some(([mod, registry]) =>
        all.some(v => v.tab === p.id && v.mod === mod)
        && Object.values(registry).some(v => v?.tab === p.id && v.preview === true)),
    };
    const capture = {
      token: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      overlay: null, timer: null, seen: -1, viewport: { ...bounds },
    };
    this.capture = capture; // set before opening; hover exit must not cancel
    setShared(DRAG_KEY, {
      token: capture.token, seq: 0, phase: "tracking", dragging: false, target: p.target,
    });
    capture.overlay = openOverlay({
      mod: "echo-tabs", kind: "window", frame: "none",
      width: 1, height: 1, at: { x: 0, y: 0 },
      props: { role: "tab-drag-capture", token: capture.token,
        press: JSON.parse(JSON.stringify(p)), tab: { ...tab }, meta,
        viewport: { ...bounds } },
    });
    capture.timer = cx.timer.every(250, nextCx => this.pollCapture(nextCx));
    cx.notify();
  }

  captureState() {
    const c = this.capture, p = this.pressed, state = shared(DRAG_KEY);
    if (!c || !p || state?.token !== c.token || !Number.isInteger(state.seq)
      || !["tracking", "drop", "cancel"].includes(state.phase)
      || typeof state.dragging !== "boolean" || !Number.isInteger(state.target)
      || state.target < 0 || state.target >= p.ids.length) return null;
    return state;
  }

  applyCaptureState(state) {
    const c = this.capture, p = this.pressed;
    const changed = p.dragging !== state.dragging || p.target !== state.target;
    p.dragging = state.dragging;
    p.target = state.target;
    p.dropX = insertionX(p, p.target, c.viewport);
    c.seen = state.seq;
    return changed;
  }

  clearCapture() {
    const c = this.capture;
    if (!c) return;
    this.capture = null;
    c.timer?.cancel();
    c.renderTimer?.cancel();
    // Null only our own record; a newer controller may already own the key.
    if (shared(DRAG_KEY)?.token === c.token) setShared(DRAG_KEY, null);
    if (c.overlay) closeOverlay(c.overlay);
  }

  pollCapture(cx) {
    if (this.closed) { this.clearCapture(); return; }
    const c = this.capture;
    if (!c) return;
    if (!this.validPress(this.pressed)) { this.cancelPress(cx, true); return; }
    const state = this.captureState();
    if (!state) { this.cancelPress(cx, true); return; }
    // A drop already recorded by the overlay still lands; only live tracking
    // needs the window to stay active.
    if (state.phase === "tracking" && !activeWindow()) {
      this.cancelPress(cx, true);
      return;
    }
    if (state.seq <= c.seen) return;
    const changed = this.applyCaptureState(state);
    if (state.phase === "tracking") {
      if (changed) cx.notify();
      return;
    }
    const id = this.pressed.id;
    this.clearCapture();
    if (state.phase === "drop") this.finishPress(id, cx, true);
    else this.cancelPress(cx, true);
  }

  settleRecordedDrop(cx) {
    // New input can beat both the owner's redraw and its deferred finish.
    if (this.capture && this.captureState()?.phase === "drop") this.pollCapture(cx);
  }

  pressTab(id, e, cx) {
    if (this.closed) return;
    this.settleRecordedDrop(cx);
    this.cancelPress(cx);
    // A command already in flight is not another drag's starting order.
    if (this.dropPreview) return;
    this.suppressClick = false;
    const space = spaces().find(s => s.active);
    if (!space || !space.tabs.some(tab => tab.id === id)) return;
    const zoom = this.unit();
    const ids = tabIds(space.tabs);
    const widths = Object.fromEntries(ids.map(key => [key, this.widths.get(key)]));
    if (e.bounds?.width > 0) widths[id] = e.bounds.width / zoom;
    const ready = Boolean(e.bounds && ids.every(key => Number.isFinite(widths[key]) && widths[key] > 0));
    const starts = tabStarts(ids, widths);
    this.hoveredClose = null;
    this.pressed = {
      id, space: space.id, ids, widths, starts, zoom, ready,
      downX: e.position.x / zoom, downY: e.position.y / zoom,
      origin: e.bounds ? e.bounds.x / zoom - starts[id] : 0,
      grab: (e.local_position?.x ?? (e.position.x - (e.bounds?.x ?? e.position.x))) / zoom,
      grabY: (e.local_position?.y ?? (e.position.y - (e.bounds?.y ?? e.position.y))) / zoom,
      sourceBounds: e.bounds ? { ...e.bounds } : null,
      target: ids.indexOf(id), dragging: false, ghostX: 0, dropX: 0,
    };
    cx.notify();
  }

  movePress(e, cx) {
    if (this.closed || this.capture) return; // the window layer owns the pointer while captured
    const p = this.pressed;
    if (!p) return;
    if (!this.validPress(p)) { this.cancelPress(cx); return; }
    if (!p.ready) return; // An unmeasured layout must not guess a drop index.
    const x = e.position.x / p.zoom, y = e.position.y / p.zoom;
    const started = !p.dragging;
    if (started && Math.hypot(x - p.downX, y - p.downY) < DRAG_THRESHOLD) return;
    if (started) { p.dragging = true; this.focus.focus(); }
    const center = x - p.origin - p.grab + p.widths[p.id] / 2;
    const target = p.ids.filter(id => id !== p.id && center > p.starts[id] + p.widths[id] / 2).length;
    const viewportWidth = e.bounds.width / p.zoom;
    const localX = e.local_position.x / p.zoom;
    const rawLeft = localX - p.grab;
    const maxLeft = Math.max(0, viewportWidth - p.widths[p.id]);
    // Inline fallback paints inside the tab strip block; cap left elastic give to STRIP_INSET so it never clips at x=0.
    const ghostX = rawLeft < 0 ? rubberBand(rawLeft, STRIP_INSET, 0.55)
      : rawLeft > maxLeft ? maxLeft + rubberBand(rawLeft - maxLeft, Math.min(22, STRIP_INSET + NEW_TAB_SIZE), 0.55)
      : rawLeft;
    const dropX = insertionX(p, target, e.bounds);
    const changed = started || p.target !== target || p.ghostX !== ghostX || p.dropX !== dropX;
    p.target = target; p.ghostX = ghostX; p.dropX = dropX;
    if (changed) cx.notify();
  }

  finishPress(releasedId, cx, forceFocus = false) {
    if (this.closed) return;
    if (this.capture) {
      // A release can beat the owner's poll, but it must not override cancellation.
      const state = this.captureState();
      if (!state || state.phase === "cancel") {
        this.cancelPress(cx, true);
        return;
      }
      this.applyCaptureState(state);
      if (state.phase === "drop" && !state.dragging) releasedId = this.pressed.id;
      this.clearCapture();
      forceFocus = true;
    }
    const p = this.pressed;
    if (!p) return;
    const valid = this.validPress(p);
    this.pressed = null;
    this.selectedIndex = undefined;
    if (p.dragging) {
      this.suppressClick = true;
      if (valid && p.target !== p.ids.indexOf(p.id)) {
        const pending = { drag: p, until: Date.now() + 1200 };
        this.dropPreview = pending;
        run("tab.move", { id: p.id, index: p.target + 1 });
        pending.timer = cx.timer.after(1200, nextCx => {
          if (this.dropPreview !== pending) return;
          this.dropPreview = null;
          nextCx.notify();
        });
      }
      this.restoreTabFocus(p, forceFocus);
    } else if (valid && releasedId === p.id) {
      run("tab.select", { id: p.id });
    } else if (forceFocus) {
      this.restoreTabFocus(p, true);
    }
    cx.notify();
  }

  clearPillBoost() {
    this.pillBoostTimer?.cancel();
    this.pillBoostTimer = null;
  }

  render(cx) {
    if (this.closed) return null;
    if (this.captureLayer) return this.captureLayer.render(cx);
    if (this.renameDialog) return this.renameDialog.render(cx);
    if (this.closePrompt) return this.closePrompt.render(cx);
    const t = palette();
    const frame = renderLook(t), { look } = frame, solidClose = look.contrast || look.solid;
    const closeInk = solidClose ? t.foreground : (look.dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
    const closeActive = s => s.bg(solidClose ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff36" : "#00000022"));
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    this.syncInspector(space, findLayoutNode(layout(), "inspector"));
    const ids = tabIds(shown);
    const idSet = new Set(ids);
    const order = ids.join("\0");
    const orderChanged = this.renderOrder !== order;
    this.renderOrder = order;
    const pressValid = this.pressed && this.validPress(this.pressed);
    if (this.capture) {
      const state = this.captureState();
      if (pressValid && state?.phase === "tracking" && activeWindow()) {
        if (state.seq > this.capture.seen) this.applyCaptureState(state);
      } else if (cx?.timer) {
        // Revalidate after paint before closing the overlay or committing a move.
        afterRender(this.capture, cx, c => this.pollCapture(c));
      }
    } else if (this.pressed && !pressValid) this.cancelPress();
    if (this.dropPreview && (!this.validPress(this.dropPreview.drag) || Date.now() >= this.dropPreview.until)) {
      this.dropPreview.timer?.cancel();
      this.dropPreview = null;
    }
    const drag = pressValid && this.pressed.dragging ? this.pressed : null;
    const shifting = drag ?? this.dropPreview?.drag;
    const sizing = pressValid && this.pressed.ready ? this.pressed : this.dropPreview?.drag;
    const previewStarts = shifting ? tabStarts(movedIds(shifting.ids, shifting.id, shifting.target), shifting.widths) : null;
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const spaceChanged = this.widthSpace !== space?.id;
    if (spaceChanged || (this.hoveredClose !== null && !idSet.has(this.hoveredClose))) this.hoveredClose = null;
    const snapSelection = spaceChanged || orderChanged || Boolean(drag) || Boolean(this.dropPreview) || frame.reduced;
    if (snapSelection) this.clearPillBoost();
    if (spaceChanged) {
      this.widthSpace = space?.id;
      this.frozenWidths = null;
      this.lastWidths = null;
      this.hoveredTab = null;
    }
    if (this.stripHovered && this.lastWidths && Object.keys(this.lastWidths).some(id => !idSet.has(id)))
      this.frozenWidths ??= this.lastWidths;
    const computed = tabWidths(ids, selected, this.viewportWidth);
    const widths = Object.fromEntries(ids.map(id => [id, sizing?.widths[id] ?? this.frozenWidths?.[id] ?? computed[id]]));
    this.lastWidths = widths;
    const overflow = ids.reduce((sum, id) => sum + widths[id], Math.max(0, ids.length - 1) * TAB_GAP) > this.viewportWidth + 0.5;
    clearScrollHover(this, null, key => overflow && !spaceChanged && idSet.has(key));
    if (!overflow) this.lastWheelAt = 0;
    const filePanes = panes();
    const panesByTab = new Map();
    const betterFileTabs = new Set();
    const higFileTabs = new Set();
    const fileTabs = new Set();
    for (let i = 0; i < filePanes.length; i++) {
      const pane = filePanes[i];
      if (!idSet.has(pane.tab)) continue;
      let list = panesByTab.get(pane.tab);
      if (!list) { list = []; panesByTab.set(pane.tab, list); }
      list.push(pane);
      if (pane.mod === "better-files") { betterFileTabs.add(pane.tab); fileTabs.add(pane.tab); }
      else if (pane.mod === "echo-files") { higFileTabs.add(pane.tab); fileTabs.add(pane.tab); }
    }
    const saved = shared(TAB_FOCUS) ?? {};
    const split = panesByTab.get(selected);
    const current = split?.length > 1 && split.find(p => p.focused)?.pane;
    if (current && current !== saved[selected] && !checking()) {
      const next = {};
      for (const p of filePanes) {
        if (p.pane && saved[p.tab] === p.pane) next[p.tab] = p.pane;
      }
      next[selected] = current;
      setShared(TAB_FOCUS, next);
    }
    const previewTabs = new Set();
    const collectPreviewTabs = (tabsSet, registry) => {
      if (!tabsSet.size || !registry || typeof registry !== "object") return;
      for (const entry of Object.values(registry)) {
        if (entry?.preview === true && entry.tab && tabsSet.has(entry.tab)) previewTabs.add(entry.tab);
      }
    };
    if (betterFileTabs.size) collectPreviewTabs(betterFileTabs, shared("better-files.viewers"));
    if (higFileTabs.size) collectPreviewTabs(higFileTabs, shared("echo-files.viewers"));
    const closeLeftTabs = new Set(previewTabs);
    const diffPreviewTab = space ? shared("echo-git.diff-tabs")?.[space.id]?.tab : null;
    if (diffPreviewTab && idSet.has(diffPreviewTab)) closeLeftTabs.add(diffPreviewTab);
    const prevTabs = this.lastTabSnapshot;
    if (!checking() && prevTabs && space?.id === prevTabs.spaceId && prevTabs.selected
        && prevTabs.closeLeftTabs.has(prevTabs.selected) && !idSet.has(prevTabs.selected)) {
      const closedIdx = prevTabs.ids.indexOf(prevTabs.selected);
      const leftId = closedIdx > 0 ? prevTabs.ids[closedIdx - 1] : null;
      if (leftId && idSet.has(leftId) && selected !== leftId && this.pendingLeftSelect !== leftId) {
        this.pendingLeftSelect = leftId;
        const targetSpaceId = space.id;
        Promise.resolve().then(() => {
          if (this.pendingLeftSelect === leftId) this.pendingLeftSelect = null;
          if (this.closed) return;
          const liveSpace = spaces().find(s => s.active);
          if (liveSpace?.id !== targetSpaceId) return;
          const liveActive = liveSpace.tabs?.find(t => t.active)?.id;
          if (liveActive !== leftId && liveSpace.tabs?.some(t => t.id === leftId)) {
            run("tab.select", { id: leftId });
          }
        });
      }
    }
    this.lastTabSnapshot = { spaceId: space?.id ?? null, ids: [...ids], selected, closeLeftTabs };
    const presentations = new Map(shown.map(tab =>
      [tab.id, tabPresentation(tab, panesByTab.get(tab.id) ?? [], fileTabs.has(tab.id), saved)]));
    const starts = tabStarts(ids, widths);
    const tabRows = this.rowMotion.reconcile(space?.id, shown.map(c => ({
      key: c.id, signature: c.id, left: starts[c.id], width: widths[c.id],
      ...presentations.get(c.id), preview: previewTabs.has(c.id),
    })));
    const tabDriver = this.rowMotion.driver("tabs");
    for (const id of this.symbolMotion.keys()) if (!idSet.has(id)) {
      this.symbolMotion.get(id).clear();
      this.symbolMotion.delete(id);
    }
    for (const id of this.compactMotion.keys()) if (!idSet.has(id)) {
      this.compactMotion.get(id).clear();
      this.compactMotion.delete(id);
    }
    if (selected !== this.selected || active !== this.selectedIndex) {
      if (cx && !snapSelection && selected && this.selected && selected !== this.selected) {
        this.clearPillBoost();
        this.pillBoostTimer = cx.timer.after(PILL_BOOST_HOLD_MS, done => {
          this.pillBoostTimer = null;
          if (!this.closed) done.notify();
        });
      }
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0 && !this.pressed && !this.dropPreview && !this.frozenWidths) scrollToItem(this.scroll, active + 1);
    }
    const stop = (_e, cx) => {
      if (this.closed) return;
      this.settleRecordedDrop(cx);
      this.cancelPress(cx);
      this.suppressClick = false;
      cx.stop_propagation();
    };
    const stopCloseUp = (_e, cx) => {
      if (this.closed || this.pressed?.dragging) return; // dropping over a close glyph is still a drop
      this.cancelPress(cx);
      cx.stop_propagation();
    };
    const item = (c, i, ghost = false) => {
      const { name, program } = presentations.get(c.id);
      const compact = widths[c.id] <= 36;
      const capsule = h_flex().id(ghost ? `drag-tab-${c.id}` : `tab-${c.id}`)
        .h(TAB_HEIGHT).w(widths[c.id]).px(compact ? 0 : 8).gap(6).rounded(TAB_RADIUS).items_center().flex_none().text_size(13)
        .text_color(c.active ? t.foreground : t.muted);
      if (ghost) {
        capsule.w(drag.widths[c.id]).bg(glassMaterial(t, look).fill).child(specularHighlight(t, TAB_RADIUS, look))
          .text_color(t.foreground).opacity(0.96).cursor_default();
      } else {
        springMotion(capsule.relative().left(shifting ? previewStarts[c.id] - shifting.starts[c.id] : 0),
          "left", NEIGHBOR_SPRING, orderChanged);
        springMotion(capsule, "width", WIDTH_SPRING, Boolean(sizing || this.frozenWidths));
        const localPanes = panesByTab.get(c.id) ?? [];
        const soleTerminal = localPanes.length === 1 && localPanes[0].terminal;
        capsule.tooltip(soleTerminal ? `${name} · ${soleTerminal}` : name)
          .when(compact, el => el.on_hover(scrollHover(this, overflow && "tab-scroll", c.id, (over, cx) => {
            const oldTab = this.hoveredTab, oldClose = this.hoveredClose;
            if (over) this.hoveredTab = c.id;
            else if (this.hoveredTab === c.id) this.hoveredTab = null;
            if (!over && this.hoveredClose === c.id) this.hoveredClose = null;
            if (this.hoveredTab !== oldTab || this.hoveredClose !== oldClose) cx.notify();
          })))
          .when(Boolean(drag && c.id === drag.id), el => el.opacity(0.25).bg(t.hover))
          .role("tab").aria_selected(c.active).accessibility_label(name).cursor_default()
          .when(!c.active, el => el.hover(s => s.bg(t.hover))).active(s => s.bg(t.selected))
          .on_size_change((size, cx) => this.measureTab(c.id, i, active, size, cx))
          .on_mouse_down("left", (e, cx) => {
            if (this.closed) return;
            if (e.click_count >= 2) {
              // A rename must not bubble into a window capture.
              cx.stop_propagation();
              this.settleRecordedDrop(cx);
              this.cancelPress(cx);
              this.openRename("rename-tab", space?.id, c.id);
              return;
            }
            this.pressTab(c.id, e, cx); // bubbles to the viewport, which starts capture
            if (!this.pressed) cx.stop_propagation(); // a rejected tab press must not drag the window
          })
          .on_mouse_up("left", (_e, cx) => { if (this.closed) return; cx.stop_propagation(); this.finishPress(c.id, cx); })
          .on_mouse_down("right", (_e, cx) => {
            if (this.closed) return;
            cx.stop_propagation();
            this.settleRecordedDrop(cx);
            this.cancelPress(cx);
            const local = localPanes.filter(pane => pane.terminal);
            const lead = focusedTabPane(local, saved) ?? local.find(pane => resolveProgram(pane)?.agent) ?? local[0];
            const terminal = lead?.terminal ?? null;
            openOverlay({ mod: "echo-menu", kind: "popup", frame: "none",
              width: terminal ? 236 : 220, height: 2 * menuInset + (terminal ? 4 : 3) * 30 + 9,
              props: { tab: "tab", target: { id: c.id, space: space.id, terminal } } });
          });
      }
      const symbol = (key, compact = false) => {
        const [status, zoomed] = parseSymbolKey(key);
        if (compact) return div().size(14).flex().items_center().justify_center()
          .child(tabSymbol({ status, zoomed }, program, t, true));
        return h_flex().h(14).items_center().gap(SYMBOL_GAP)
          .when(zoomed, el => el.child(zoomGlyph(t)))
          .when(status === "working", el => el.child(activityIndicator(t).size(ACTIVITY_SIZE).flex_none()))
          .when(status === "blocked" || status === "done", el => el.child(div().size(DOT_SIZE).rounded(3).bg(t[status])));
      };
      const key = symbolKeyOf(c.status, Boolean(c.zoomed));
      const symbols = this.symbolMotion.get(c.id);
      const status = ghost || !symbols ? symbol(key, compact) : symbols.render(`tab-symbol-${c.id}`, key,
        symbol(key, compact), previous => symbol(previous, compact), { scope: compact });
      const buildClose = () => {
        const closeHovered = !ghost && this.hoveredClose === c.id;
        const close = div().size(20).flex_none().flex().items_center().justify_center()
          .rounded(10).border_1().border_color("#00000000")
          .when(closeHovered, closeHover)
          .child(svg("mods/echo-pane/close.svg").size(12).text_color(closeHovered ? closeInk : t.dim));
        if (!ghost) close.id(`close-${c.id}`).cursor_pointer().role("button")
          .accessibility_label(`Close tab ${name}`).tooltip("Close Tab (⌘W)")
          .when(!this.pressed, el => el.hover(closeHover)).active(closeActive)
          .on_hover(scrollHover(this, overflow && "tab-scroll", c.id, (over, cx) => {
            if (this.closed || this.pressed || over === (this.hoveredClose === c.id)) return;
            this.hoveredClose = over ? c.id : null;
            cx.notify();
          }, true))
          .on_mouse_down("left", stop).on_mouse_up("left", stopCloseUp)
          .on_click((_e, cx) => {
            if (this.closed) return;
            cx.stop_propagation();
            if (this.suppressClick) return;
            // Same path as the layout's Cmd+W: a provably disposable preview
            // tab closes at once, anything else gets the confirm overlay.
            this.requestClose(space?.id, c.id);
          });
        return close;
      };
      if (compact) {
        capsule.justify_center();
        if (ghost) return capsule.child(status);
        const showClose = this.hoveredTab === c.id;
        let compactFade = this.compactMotion.get(c.id);
        if (!compactFade) {
          compactFade = new Crossfade();
          this.compactMotion.set(c.id, compactFade);
        }
        const live = showClose
          ? div().size(20).flex().items_center().justify_center().child(buildClose())
          : div().size(20).flex().items_center().justify_center().child(status);
        const previous = prev => prev
          ? div().size(20).flex().items_center().justify_center()
              .rounded(10).border_1().border_color("#00000000")
              .child(svg("mods/echo-pane/close.svg").size(12).text_color(t.dim))
          : div().size(20).flex().items_center().justify_center().child(symbol(key, true));
        return capsule.child(
          compactFade.render(`tab-compact-${c.id}`, showClose, live, previous, { scope: `${c.id}:compact`, settle: false }),
        );
      } else {
        if (!ghost) {
          if (this.hoveredTab === c.id) this.hoveredTab = null;
          if (this.compactMotion.has(c.id)) {
            if (this.hoveredClose === c.id) this.hoveredClose = null;
            this.compactMotion.get(c.id).clear();
            this.compactMotion.delete(c.id);
          }
        }
        const width = Math.max(symbolWidth(key), !ghost && symbols?.old ? symbolWidth(symbols.old) : 0);
        capsule.when(Boolean(program?.icon), el => el.child(programGlyph(program, t)))
          .child(div().id(ghost ? `drag-title-${c.id}` : `tab-title-${c.id}`).flex_1().min_w(0).truncate()
            .text_color(ghost ? (previewTabs.has(c.id) ? t.muted : t.foreground)
              : (c.active && !previewTabs.has(c.id) ? t.foreground : t.muted))
            .when(previewTabs.has(c.id), el => el.italic()).child(name))
          .when(width > 0, el => el.child(status.flex_none().w(width)));
      }
      return capsule.child(buildClose());
    };
    const width = widths[selected] ?? 0;
    const selection = crystalPill(div().id("tab-selection").absolute().top(4).left(starts[selected] ?? 0)
      .w(width).h(TAB_HEIGHT).opacity(drag || !width ? 0 : 1), t, TAB_RADIUS,
      { boosted: Boolean(this.pillBoostTimer), boostId: "tab-pill-boost", look });
    springMotion(selection, "left", SELECTION_SPRING, snapSelection);
    springMotion(selection, "width", SELECTION_SPRING, snapSelection || Boolean(this.frozenWidths));
    const strip = h_flex().id("hig-tab-strip").w_full().h(STRIP_HEIGHT).min_w(0).px(STRIP_INSET).items_center().relative()
      .on_hover((hovered, cx) => {
        if (this.closed) return;
        if (!hovered) clearScrollHover(this);
        this.stripHovered = hovered;
        if (hovered || (this.frozenWidths === null && this.hoveredTab === null && this.hoveredClose === null && !this.newTabHovered)) return;
        this.frozenWidths = null;
        this.hoveredTab = null;
        this.hoveredClose = null;
        this.newTabHovered = false;
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => { if (!this.closed) this.cancelPress(cx); })
      .on_scroll_wheel((_e, cx) => {
        if (this.closed) return;
        this.settleRecordedDrop(cx);
        if (!this.pressed) return;
        this.cancelPress(cx);
        cx.stop_propagation();
      })
      .child(div().id("tab-viewport").relative().flex_1().min_w(0).h(STRIP_HEIGHT).overflow_hidden()
        .track_focus(this.focus)
        .on_mouse_down("left", (e, cx) => {
          if (this.closed) return;
          if (!this.pressed) {
            if (e.click_count !== 2) return;
            cx.stop_propagation();
            runTerminal("tab.new");
            return;
          }
          cx.stop_propagation();
          this.beginCapture(e.bounds, cx);
        })
        .on_mouse_move((e, cx) => { if (!this.closed) this.movePress(e, cx); })
        .on_mouse_up("left", (_e, cx) => { if (this.closed) return; cx.stop_propagation(); this.finishPress(null, cx); })
        // A transparent window layer covering the strip is not a cancelled press.
        .on_hover((hovered, cx) => {
          if (this.closed) return;
          if (!hovered) clearScrollHover(this);
          const cancel = !hovered && !this.capture && Boolean(this.pressed);
          if (cancel) this.cancelPress();
          const changed = Boolean(this.tabScrollbarHovered) !== hovered;
          this.tabScrollbarHovered = hovered;
          if (cancel || (changed && overflow)) cx.notify();
        })
        .on_mouse_down_out((_e, cx) => { if (!this.closed && !this.capture) this.cancelPress(cx); })
        .on_key_down((e, cx) => {
          if (this.closed) return;
          clearScrollHover(this);
          if (e.key === "escape" && this.pressed) { cx.stop_propagation(); this.cancelPress(cx); }
        })
        .child(h_flex().id("tab-scroll").relative().size_full().min_w(0).items_center().gap(TAB_GAP)
          .overflow_x_scroll().track_scroll(this.scroll)
          .on_scroll_wheel((_e, cx) => {
            if (this.closed || !overflow) return;
            this.lastWheelAt = Date.now();
            trackScrollThumb(this, "tab-scroll", this.scroll, cx, null, "horizontal", false, true, _e?.delta);
          })
          .on_size_change((size, cx) => {
            if (this.closed) return;
            const width = size.width > 0 ? size.width / this.unit() : this.viewportWidth;
            const resized = width !== this.viewportWidth, pressed = Boolean(this.pressed);
            if (!resized && !pressed) return;
            this.viewportWidth = width;
            if (pressed && this.captureState()?.phase !== "drop") this.cancelPress();
            if (active >= 0 && !this.dropPreview) scrollToItem(this.scroll, active + 1);
            cx.notify();
          })
          .child(selection)
          .children(shown.map((c, i) => this.rowMotion.effects.has(c.id)
            ? this.rowMotion.paintInline("tab-arrival", { key: c.id },
              div().flex_none().child(item(c, i))) : item(c, i)))
          .children(tabRows.filter(row => this.rowMotion.removed(row)).map(row => this.rowMotion.paintInline("tab-departure",
            row, h_flex().absolute().left(row.left).top(4).w(row.width).h(TAB_HEIGHT).px(8).gap(6).items_center()
              .when(Boolean(row.program?.icon), el => el.child(programGlyph(row.program, t)))
              .child(div().truncate().text_size(13).text_color(t.muted).when(row.preview, el => el.italic())
                .child(row.width > 36 ? row.name : "")))))
          .when(Boolean(tabDriver), el => el.child(tabDriver)))
        .when(overflow && (this.tabScrollbarHovered || isScrollThumbActive(this, "tab-scroll")), el => el.child(
          pillScrollbar(Scrollbar.horizontal("tab-scroll"), {
            id: "tab-scroll", handle: this.scroll, t, look,
            left: 1, right: 0, bottom: 0, height: 8, axis: "horizontal", mode: "always", view: this,
          }))))
      .when(Boolean(drag) && !this.capture, el => el.child(div().id("tab-inline-drag-rail").absolute().top(0)
        .left(STRIP_INSET - DRAG_CLIP_PADDING).right(2 * STRIP_INSET + NEW_TAB_SIZE - DRAG_CLIP_PADDING)
        .h(STRIP_HEIGHT).overflow_hidden()
        .child(item(shown.find(c => c.id === drag.id), shown.findIndex(c => c.id === drag.id), true)
          .absolute().left(drag.ghostX + DRAG_CLIP_PADDING).top(4))
        .child(insertionMark(drag.dropX + DRAG_CLIP_PADDING, 5, t))))
      .child(focusHalo(h_flex().id("tab-new-inline").size(NEW_TAB_SIZE).ml(STRIP_INSET).flex_none().items_center().justify_center()
        .tab_stop(true).track_focus(this.newTabFocus).role("button").accessibility_label("New Terminal Tab").tooltip("New Terminal Tab (⌘T)")
        .cursor_pointer().text_color(this.newTabHovered ? t.foreground : t.muted)
        .hover(style => style.bg(t.hover).text_color(t.foreground))
        .active(style => style.bg(t.selected))
        .on_hover((over, cx) => {
          if (this.closed || Boolean(this.newTabHovered) === over) return;
          this.newTabHovered = over;
          cx.notify();
        })
        .on_mouse_down("left", (_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          this.pointerFocusNewTab = true;
          cx.notify();
        })
        .on_click((_e, cx) => { if (this.closed) return; cx.stop_propagation(); runTerminal("tab.new"); })
        .on_key_down((event, cx) => {
          if (this.closed) return;
          clearScrollHover(this);
          this.pointerFocusNewTab = false;
          if (event.is_held || !["enter", "space"].includes(event.keystroke)) return;
          cx.stop_propagation();
          runTerminal("tab.new");
        })
        .child(svg("mods/echo-icons/ui/plus.svg").size(14).text_color(this.newTabHovered ? t.foreground : t.muted)),
        t, NEW_TAB_SIZE / 2, { showFocus: !(this.newTabHovered || (this.pointerFocusNewTab && this.newTabFocus?.is_focused?.())) }));
    return h_flex().size_full().min_w(0).items_center().relative().overflow_hidden()
      .child(this.material.render("tabs", strip, t, STRIP_HEIGHT / 2, "toolbar", "full", false, look, frame.reduced).w_full().h(STRIP_HEIGHT).min_w(0).absolute().bottom(0).left(0));
  }
}
