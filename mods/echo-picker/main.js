// One Spotlight overlay owns Search, Commands, Keybinds and their choice lists.
// Search groups tabs and agents by space and folds quiet spaces into Earlier.

import * as fs from "fs/promises";
import { PathBuilder, View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, appHome, commands, keys, layouts, themes, window as appWindow, focused, panes, spaces, terminals, run, checking, settings, props, closeOverlay, openOverlay, shared, setShared } from "herdr";

import { withAlpha, windowVisible, whenWindowVisible, visibleHc, activityIndicator, agentTitleIsPath, avatarMaterial, cleanAgentTitle, fadeOpacity, focusHalo, focusMainPane, glassLook, glassMaterial, glassSurface, gradient, menuHover, openAgentPeek, OverlayMotion, palette, prime, programGlyph, reduceMotion, renderLook, resolveProgram, runTerminal, safeZoom, searchPopupLayout, scrollSideInset, scrollThumbWidth, scrollTopInset, selectWithInspector, SlidingHighlight, springMotion, workspaceFocus, focusedTabPane, TAB_FOCUS } from "./hig-ui.js";

import { choiceRows, commandCatalog, commandRows, discoverMods, keybindingRows, pickerModes,
  recentCommands, recentKey, rememberCommand, shortcutRows } from "./palette.js";

const PICKER_SESSION = "echo-picker.session";
const PICKER_MODE = "echo-picker.mode";
const PICKER_OPEN = "echo-picker.overlay";
const CONNECTED_MACHINES = "echo.connected-machines";
const FILE_MODS = new Set(["better-files", "echo-files", "echo-git"]);
const FADE_H = 14;
const FADE_CLEAR = FADE_H + 2;
const LIST_INSET = 8;
const WHEEL_HOVER_GUARD_MS = 160;
const VIEWPORT_SPRING = { response: 200, damping: 1 };
const VIEWPORT_EPS = 1;
const VIEWPORT_SETTLE_MS = 260;
const LIST_OUT_MS = 40;
const LIST_IN_MS = 90;
const NUDGE_PX = 6;
const SCOPES = ["all", "tabs", "agents", "commands"];
const PICKER_RADIUS = 22;
const ROW_RADIUS = 14;
const SEARCH_BAR_HEIGHT = 46;
const SCOPE_CHIPS_HEIGHT = 28;
const BLOCKED_IN_FOCUS = new Set(["pane.split", "echo-chrome.split-right", "echo-chrome.split-down", "app.palette"]);
const NO_RESTORE_FOCUS = new Set([
  "echo-chrome.split-right", "echo-chrome.split-down",
  "app.check_updates", "app.feedback", "app.hide", "app.palette", "app.quit", "app.settings",
  "app.welcome", "app.whats_new", "layout.clone", "layout.reset", "mod.clone", "mod.open",
  "pane.close", "pane.go", "pane.rename", "pane.split", "space.close", "space.new",
  "space.rename", "space.select", "tab.close", "tab.new", "tab.next", "tab.prev",
  "tab.rename", "tab.select", "terminal.search", "window.minimize",
  "echo-spaces.next-agent", "echo-spaces.previous-agent",
  "echo-spaces.next-space", "echo-spaces.previous-space",
  "echo-spaces.select-space",
  "echo-tabs.confirm-close-space", "echo-tabs.open-keybinds",
  "echo-tabs.open-layouts",
  "echo-tabs.open-palette", "echo-tabs.open-search",
  "echo-tabs.rename-space", "echo-tabs.rename-tab",
  "echo-tabs.request-close", "echo-tabs.request-close-pane", "echo-tabs.request-find",
]);

function blendHex(fg, bg) {
  if (!/^#[0-9a-f]{8}$/i.test(fg) || !/^#[0-9a-f]{6}$/i.test(bg)) return fg;
  const a = Number.parseInt(fg.slice(7, 9), 16) / 255;
  const ch = (s, i) => Number.parseInt(s.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => Math.round(ch(fg, i) * a + ch(bg, i) * (1 - a)).toString(16).padStart(2, "0")).join("");
}

function preferredProgram(lead, leadAgent) {
  const paneProgram = resolveProgram(lead), agentProgram = resolveProgram(leadAgent);
  return paneProgram?.key && paneProgram.key !== "agent" && paneProgram.key !== "program"
    ? paneProgram : agentProgram ?? paneProgram;
}

function byTab(items) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.tab)) groups.set(item.tab, []);
    groups.get(item.tab).push(item);
  }
  return groups;
}

function tabDetails(tab, local, mine, fileTab, saved) {
  const isAgent = p => Boolean(resolveProgram(p)?.agent || p?.status || p?.app);
  const focus = focusedTabPane(local, saved);
  const lead = isAgent(focus) ? focus : local.find(isAgent) ?? focus ?? local[0];
  const leadAgent = mine.find(a => a.focused) ?? (lead?.terminal && mine.find(a => a.address === lead.terminal)) ?? mine[0];
  const program = preferredProgram(lead, leadAgent);
  const tabName = String(tab?.name ?? "");
  const legacyAuto = !tab?.named && /^tb\d+$/.test(tabName);
  const fallback = legacyAuto ? program?.name ?? "Terminal" : (tabName || program?.name || "Terminal");
  const auto = tab?.named === false || legacyAuto || (Boolean(program?.name) && tabName === program.name)
    || tabName === lead?.program?.name || tabName === leadAgent?.program?.name;
  if (fileTab || !auto) return { title: String(fallback), program };

  const raw = lead?.title ?? leadAgent?.title ?? "";
  const live = cleanAgentTitle(raw, program, lead?.app ?? leadAgent?.app);
  const path = agentTitleIsPath(raw, program, lead?.app ?? leadAgent?.app);
  const terminal = lead?.terminal ?? leadAgent?.address;
  const useful = Boolean(live && live !== terminal && live !== program?.name
    && !path && !live.includes("@") && live.toLowerCase() !== program?.key);
  return { title: String(useful ? live : program?.name ?? fallback), program };
}

function displayTitle(row) {
  const title = row?.title ?? row?.label ?? "";
  if (row?.kind !== "ctx" || !row.w.name) return title;
  for (const separator of [" | ", " · "]) {
    const suffix = separator + row.w.name;
    if (title.length > suffix.length && title.endsWith(suffix)) return title.slice(0, -suffix.length);
  }
  return title;
}

function ghostCompletion(title, query) {
  const queryLower = query.toLowerCase();
  if (!queryLower || !title.toLowerCase().startsWith(queryLower)) return "";
  // Match the whole string's casing (including final sigma), then map its length back to the title.
  let offset = 0, foldedLength = 0;
  for (const ch of title) {
    offset += ch.length;
    foldedLength += ch.toLowerCase().length;
    if (foldedLength === queryLower.length) return title.slice(offset);
    if (foldedLength > queryLower.length) break;
  }
  return "";
}

function clonePlain(v) {
  if (v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(clonePlain);
  const out = {};
  for (const k of Object.keys(v)) out[k] = clonePlain(v[k]);
  return out;
}

function samePlain(a, b) {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!samePlain(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a), bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i];
    if (!Object.hasOwn(b, k) || !samePlain(a[k], b[k])) return false;
  }
  return true;
}

function snapshotExtras(list) {
  if (!Array.isArray(list)) return null;
  return list.map(item => item && typeof item === "object" ? {
    title: item.title,
    command: item.command,
    group: item.group,
    words: item.words,
    args: clonePlain(item.args),
  } : item);
}

function sameExtras(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || typeof x !== "object" || typeof y !== "object") return false;
    if (x.title !== y.title || x.command !== y.command || x.group !== y.group || x.words !== y.words
        || !samePlain(x.args, y.args)) return false;
  }
  return true;
}

function snapshotDefs(list) {
  if (!Array.isArray(list)) return null;
  return list.map(d => d && typeof d === "object" ? {
    name: d.name,
    about: d.about,
    args: Array.isArray(d.args) ? d.args.map(a => ({ name: a?.name, required: Boolean(a?.required) })) : null,
  } : d);
}

function snapshotKeys(list) {
  if (!Array.isArray(list)) return null;
  return list.map(k => k && typeof k === "object" ? {
    section: k.section,
    keys: k.keys,
    action: k.action && typeof k.action === "object"
      ? { command: k.action.command, args: clonePlain(k.action.args) }
      : k.action,
  } : k);
}

function snapshotThemes(list) {
  if (!Array.isArray(list)) return null;
  return list.map(th => th && typeof th === "object" ? {
    name: th.name,
    light: Boolean(th.light),
    background: th.background,
    colors: th.colors && typeof th.colors === "object"
      ? { surface: th.colors.surface, background: th.colors.background, accent: th.colors.accent }
      : null,
  } : th);
}

function sameStrings(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameDefs(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || typeof x !== "object" || typeof y !== "object"
        || x.name !== y.name || x.about !== y.about) return false;
    const xa = x.args, ya = y.args;
    if (xa === ya) continue;
    if (!Array.isArray(xa) || !Array.isArray(ya) || xa.length !== ya.length) return false;
    for (let j = 0; j < xa.length; j++) {
      if (xa[j]?.name !== ya[j]?.name || Boolean(xa[j]?.required) !== Boolean(ya[j]?.required)) return false;
    }
  }
  return true;
}

function sameBindingAction(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return a.command === b.command && samePlain(a.args, b.args);
}

function sameKeys(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || typeof x !== "object" || typeof y !== "object"
        || x.section !== y.section || x.keys !== y.keys || !sameBindingAction(x.action, y.action)) return false;
  }
  return true;
}

function sameThemes(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || typeof x !== "object" || typeof y !== "object"
        || x.name !== y.name || Boolean(x.light) !== Boolean(y.light)
        || x.background !== y.background || x.colors?.surface !== y.colors?.surface
        || x.colors?.background !== y.colors?.background || x.colors?.accent !== y.colors?.accent) return false;
  }
  return true;
}

function rowOrderToken(r) {
  if (r.kind === "ctx") return r.ctx.id;
  if (r.kind === "sub") return r.sub.address;
  if (r.kind === "action") return `${r.group}:${r.id}:${r.shortcut ?? ""}`;
  if (r.kind === "head") return `h:${r.w?.id ?? r.title}`;
  return `${r.kind}:${r.machine ?? ""}`;
}

function buildFadeStrip(owner, edge, color) {
  owner.fadePath ??= PathBuilder.fill().add_polygon([[0, 0], ["100%", 0], ["100%", "100%"], [0, "100%"]], true).build();
  owner.fadeGradients ??= new Map();
  const safeColor = typeof color === "string" && color ? color : "#262933";
  const key = `${edge}:${safeColor}`;
  let paint = owner.fadeGradients.get(key);
  if (!paint) {
    if (owner.fadeGradients.size >= 8) owner.fadeGradients.clear();
    paint = gradient(edge === "top" ? 180 : 0, safeColor, withAlpha(safeColor, "00"));
    owner.fadeGradients.set(key, paint);
  }
  const strip = div().id(`pk-fade-${edge}`).absolute().left(0).right(0).h(FADE_H)
    .child(window.paint_path(owner.fadePath, paint).absolute().inset_0());
  return edge === "top" ? strip.top(0) : strip.bottom(0);
}

export default class Picker extends View {
  init(_props, cx) {
    this.motion = new OverlayMotion();
    this.selectionHighlight = new SlidingHighlight();
    this.snapSelection = true;
    this.viewportSettled = false;
    this.clearHovered = false;
    this.drill = null;
    this.drillToken = 0;
    this.listHovered = false;
    this.lastWheelAt = 0;
    this.fadePath = null;
    this.fadeGradients = new Map();
    this.handle = cx.focus_handle();
    this.scopeFocus = SCOPES.map(() => cx.focus_handle());
    if (!checking() && typeof cx.bind_keys === "function") {
      cx.bind_keys([
        { keystroke: "tab", context: "EchoPicker > Input", action: "echo-picker.tab" },
      ]);
    }
    this.overlay = (props() ?? _props)?.overlay;
    this.session = shared(PICKER_SESSION) ?? null;
    const open = shared(PICKER_OPEN);
    if (!checking() && this.overlay && open?.session === this.session && open.cancelled) {
      this.cancelled = true;
      setShared(PICKER_OPEN, null);
      closeOverlay(this.overlay);
      return;
    }
    this.mods = { names: [], extras: [] };
    this.recent = recentCommands(localStorage.getItem(recentKey));
    const cached = shared(CONNECTED_MACHINES);
    this.machines = Array.isArray(cached) ? cached : [];
    this.machinesReady = Array.isArray(cached) || checking();
    const request = shared(PICKER_MODE);
    this.seq = request?.seq;
    this.switchMode(request?.mode, cx);
  }

  cancelDrill() {
    this.drill?.timer?.cancel();
    this.drill = null;
    this.drillToken = (this.drillToken ?? 0) + 1;
  }

  beginDrill(dir, cx, commit) {
    this.cancelDrill();
    const token = this.drillToken;
    this.drill = { phase: "out", dir, seeding: false, token, timer: null };
    this.drill.timer = cx.timer.after(LIST_OUT_MS, nextCx => {
      if (this.closed || this.motion.exiting || this.drillToken !== token) return;
      this.drill = { phase: "in", dir, seeding: true, token, timer: null };
      commit(nextCx);
    });
    cx.notify();
  }

  switchMode(mode, cx, { parents, prefix = "", value = "", keepDrill = false } = {}) {
    if (!keepDrill) this.cancelDrill();
    this.clearHovered = false;
    this.snapSelection = true;
    this.mode = Object.hasOwn(pickerModes, mode) ? mode : "search";
    if (this.mode === "search") this.scopeFilter = "all";
    this.dismissedSeq = null;
    this.parents = parents ?? [];
    if (!parents && this.mode !== "search") {
      this.parents.push({ mode: "search" });
      if (this.mode !== "commands" && this.mode !== "keybinds") this.parents.push({ mode: "commands" });
    }
    this.prefix = prefix;
    this.focusRetry?.cancel();
    this.input?.release();
    const input = InputState.new({ placeholder: pickerModes[this.mode][1], value });
    this.input = input;
    if (value) input.set_selected_range({ start: value.length, end: value.length });
    this.filter = value.slice(prefix.length);
    this.resetSelection();
    input.on("change", (_e, cx) => {
      if (input !== this.input || this.closed || this.motion.exiting) return;
      this.cancelDrill();
      this.snapSelection = true;
      const raw = input.value();
      if (this.mode === "search" || this.prefix) {
        const marker = /^[>?]/.exec(raw)?.[0] ?? "";
        if (marker !== this.prefix) {
          const next = marker === ">" ? "commands" : marker === "?" ? "keybinds" : "search";
          this.switchMode(next, cx, { parents: marker ? [{ mode: "search" }] : [], prefix: marker, value: raw });
          return;
        }
      }
      this.filter = raw.slice(this.prefix.length);
      if (!raw) this.clearHovered = false;
      this.resetSelection();
      cx.notify();
    });
    input.on("submit", (_e, cx) => {
      if (input === this.input && !this.closed && !this.motion.exiting)
        this.go(this.rows().filter(r => r.kind !== "head")[this.at], cx);
    });
    input.on("blur", () => {
      if (this.scopeFocus?.some(h => h?.is_focused?.())) {
        this.focusRetry?.cancel();
        this.focusRetry = null;
      }
    });
    // Only a freshly opened Search needs the cold-start placeholder. An
    // already visible card keeps the input mounted while machines load.
    this.ready = this.ready || this.mode !== "search" || this.machinesReady;
    if (checking()) return;
    if (this.overlay) {
      setShared(PICKER_OPEN, { overlay: this.overlay, mode: this.mode, session: this.session });
      const pending = shared(PICKER_MODE);
      if (pending && pending.seq === this.seq) setShared(PICKER_MODE, null);
    }
    if (this.ready) this.focusSearch(cx);
    else this.handle.focus();
    if (this.mode === "search" && !this.machineDiscovery) this.loadMachines(cx);
    if (["commands", "keybinds", "clone-mod"].includes(this.mode) && !this.modDiscovery) {
      this.modDiscovery = true;
      cx.spawn(async cx => {
        const mods = await discoverMods(fs, appHome());
        if (!this.closed) { this.mods = mods; cx.notify(); }
      });
    }
    cx.notify();
  }

  resetSelection() {
    this.showEarlier = this.mode === "search" && Boolean(this.filter);
    this.at = this.mode === "search" ? null : 0;
    if (this.showEarlier) this.at = Math.max(0, this.rows().filter(r => r.kind !== "head")
      .findIndex(r => r.kind === "ctx" || r.kind === "sub"));
    this.scroll = 0;
    this.revealSelection = true;
  }

  back(cx) {
    if (this.closed || this.motion.exiting) return;
    const parent = this.parents.at(-1);
    if (!parent || (this.drill?.phase === "out" && this.drill.dir === -1)) return;
    this.beginDrill(-1, cx, nextCx => this.switchMode(parent.mode, nextCx, {
      parents: this.parents.slice(0, -1),
      prefix: parent.prefix,
      value: parent.prefix,
      keepDrill: true,
    }));
  }

  loadMachines(cx) {
    this.machineDiscovery = true;
    const finish = (list, cx) => {
      if (this.closed) return;
      const changed = list && JSON.stringify(list) !== JSON.stringify(this.machines);
      if (changed) this.machines = list;
      this.machinesReady = true;
      this.timeout?.cancel();
      this.timeout = null;
      if (this.mode === "search" && !this.motion.exiting && (!this.ready || changed)) {
        if (!this.ready) this.focusSearch(cx);
        this.ready = true;
        cx.notify();
      }
    };
    cx.spawn(cx => whenWindowVisible(async () => {
      if (this.closed) return;
      if (!this.machinesReady) this.timeout = cx.timer.after(300, cx => finish(null, cx));
      let list = null;
      try {
        const r = await visibleHc(["machine", "ls", "--json"]);
        if (!this.closed && r.code === 0) {
          list = (JSON.parse(r.stdout).machines ?? []).filter(m => m.state === "connected" && !m.temporary).map(m => m.name);
          if (JSON.stringify(shared(CONNECTED_MACHINES)) !== JSON.stringify(list)) setShared(CONNECTED_MACHINES, list);
        }
      } catch {}
      finish(list, cx);
    }));
  }

  focusSearch(cx) {
    const input = this.input;
    input?.focus?.();
    this.focusRetry?.cancel();
    this.focusRetry = cx.timer.after(600, () => {
      this.focusRetry = null;
      if (!this.closed && this.input === input && !this.scopeFocus?.some(h => h?.is_focused?.())
          && (!this.overlay || shared(PICKER_OPEN)?.overlay === this.overlay))
        input?.focus?.();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.fadePath = null;
    this.fadeGradients?.clear();
    this._paletteCache = null;
    this._modeRowsCache = null;
    this._layoutCache = null;
    this.viewportSettleTimer?.cancel();
    this.viewportSettleTimer = null;
    this.cancelDrill();
    this.modeTimer?.cancel();
    const open = shared(PICKER_OPEN);
    if (this.overlay && open?.overlay === this.overlay && open.session === this.session) {
      setShared(PICKER_OPEN, null);
      if ((shared(PICKER_SESSION) ?? null) === this.session) setShared(PICKER_MODE, null);
    }
    this.motion.close();
    this.timeout?.cancel();
    this.focusRetry?.cancel();
    this.input?.release();
    this.handle.release();
    for (const handle of this.scopeFocus) handle.release();
  }

  rows() {
    if (this.mode === "commands" || this.mode === "keybinds") {
      const defs = commands();
      const keyList = keys();
      const mac = appWindow()?.platform === "macos";
      const extras = this.mods.extras;
      const focusMode = Boolean(shared("echo.focus-mode"));
      let pc = this._paletteCache;
      if (!pc || pc.focusMode !== focusMode || pc.mac !== mac || !sameExtras(pc.extras, extras) || !sameDefs(pc.defs, defs) || !sameKeys(pc.keyList, keyList)) {
        const available = row => !focusMode || !BLOCKED_IN_FOCUS.has(row.command);
        const catalog = commandCatalog(defs, extras).filter(available);
        const bindings = keybindingRows(keyList, catalog, defs, mac).filter(available);
        pc = this._paletteCache = { focusMode, defs: snapshotDefs(defs), extras: snapshotExtras(extras), keyList: snapshotKeys(keyList), mac, catalog, bindings };
      }
      const rc = this._modeRowsCache;
      if (rc && rc.mode === this.mode && rc.filter === this.filter && rc.catalog === pc.catalog
          && rc.bindings === pc.bindings && (this.mode !== "commands" || sameStrings(rc.recent, this.recent))) {
        return rc.rows;
      }
      const rows = this.mode === "commands"
        ? commandRows(pc.catalog, pc.bindings, this.recent, this.filter)
        : shortcutRows(pc.bindings, this.filter);
      this._modeRowsCache = {
        mode: this.mode, filter: this.filter, catalog: pc.catalog, bindings: pc.bindings,
        recent: this.mode === "commands" ? [...this.recent] : null, rows,
      };
      return rows;
    }
    if (this.mode === "themes") {
      const list = themes();
      const current = settings().theme;
      const rc = this._modeRowsCache;
      if (rc && rc.mode === "themes" && rc.filter === this.filter && rc.current === current && sameThemes(rc.items, list)) {
        return rc.rows;
      }
      const rows = choiceRows(this.mode, list, current, this.filter);
      this._modeRowsCache = { mode: "themes", filter: this.filter, current, items: snapshotThemes(list), rows };
      return rows;
    }
    if (this.mode === "clone-mod") {
      const list = this.mods.names;
      const rc = this._modeRowsCache;
      if (rc && rc.mode === "clone-mod" && rc.filter === this.filter && sameStrings(rc.items, list)) {
        return rc.rows;
      }
      const rows = choiceRows(this.mode, list, null, this.filter);
      this._modeRowsCache = { mode: "clone-mod", filter: this.filter, current: null, items: Array.isArray(list) ? [...list] : null, rows };
      return rows;
    }
    if (this.mode !== "search") {
      const list = layouts();
      const current = shared("layout");
      const rc = this._modeRowsCache;
      if (rc && rc.mode === this.mode && rc.filter === this.filter && rc.current === current && sameStrings(rc.items, list)) {
        return rc.rows;
      }
      const rows = choiceRows(this.mode, list, current, this.filter);
      this._modeRowsCache = { mode: this.mode, filter: this.filter, current, items: Array.isArray(list) ? [...list] : null, rows };
      return rows;
    }
    const f = this.filter.toLowerCase();
    const { scopeFilter } = this;
    const allSpaces = spaces();
    const allAgents = agents();
    const allPanes = panes();
    const allTerminals = terminals();
    const agentsByTab = byTab(allAgents);
    const panesByTab = byTab(allPanes);
    const saved = shared(TAB_FOCUS) ?? {};
    const children = new Map();
    for (let i = 0; i < allTerminals.length; i++) {
      const terminal = allTerminals[i];
      if (terminal.state !== "live" || !terminal.parent) continue;
      let list = children.get(terminal.parent);
      if (!list) { list = []; children.set(terminal.parent, list); }
      list.push(terminal);
    }
    const hasChildren = children.size > 0;
    let attached = null;
    if (hasChildren) {
      attached = new Set();
      for (let i = 0; i < allPanes.length; i++) attached.add(allPanes[i].terminal);
    }
    const teamOf = roots => {
      const seen = new Set(roots), team = [];
      const visit = address => {
        const kids = children.get(address);
        if (!kids) return;
        for (let i = 0; i < kids.length; i++) {
          const child = kids[i];
          if (seen.has(child.address) || attached.has(child.address)) continue;
          seen.add(child.address);
          team.push(child);
          visit(child.address);
        }
      };
      for (let i = 0; i < roots.length; i++) visit(roots[i]);
      return team;
    };
    const seenSubs = hasChildren ? new Set() : null;
    const groups = allSpaces.map(w => {
      const tabs = (w.tabs ?? []).map(ctx => {
        const mine = agentsByTab.get(ctx.id) ?? [];
        const local = panesByTab.get(ctx.id) ?? [];
        const fileTab = local.some(p => FILE_MODS.has(p.mod));
        const { title, program } = tabDetails(ctx, local, mine, fileTab, saved);
        let terminal = null;
        let addresses = null;
        if (f || hasChildren) {
          addresses = [];
          for (let i = 0; i < local.length; i++) {
            const addr = local[i].terminal;
            if (addr) addresses.push(addr);
          }
          if (f && addresses.length) {
            terminal = addresses.find(id => id.toLowerCase() === f) ?? addresses.find(id => id.toLowerCase().includes(f)) ?? null;
          }
        }
        const team = hasChildren ? teamOf([...mine.map(a => a.address), ...addresses]) : [];
        const inScope = scopeFilter !== "agents" || mine.length > 0 || program?.agent || ctx.status;
        const matches = inScope && (!f || terminal || [w.name, ctx.name, title,
          ...local.flatMap(p => [p.title, resolveProgram(p)?.name]),
          ...mine.flatMap(a => [a.title, resolveProgram(a)?.name]),
        ].join(" ").toLowerCase().includes(f));
        const subs = !team.length || scopeFilter === "tabs" ? [] : team.flatMap(sub => {
          if (!sub?.address || seenSubs.has(sub.address)) return [];
          const subProg = resolveProgram(sub);
          const label = String(cleanAgentTitle(sub.title ?? "", subProg, sub.app) || sub.name || subProg?.name || sub.address);
          if (f && ![label, sub.name, sub.address, sub.title, subProg?.name].join(" ").toLowerCase().includes(f)) return [];
          seenSubs.add(sub.address);
          return [{ kind: "sub", sub, label, program: subProg, parent: title, tabId: ctx.id }];
        });
        return [...(matches ? [{ kind: "ctx", w, ctx, title, program, fileTab, mine, terminal, team: team.length }] : []), ...subs];
      });
      return { w, ctxs: tabs.flat() };
    });
    const current = groups.find((p) => p.w.active && p.ctxs.length);
    const others = groups.filter((p) => p !== current && p.ctxs.length);
    const busy = others.filter((p) => p.w.status);
    const quiet = others.filter((p) => !p.w.status);
    busy.sort((a, b) => (b.w.status === "blocked") - (a.w.status === "blocked"));
    const out = [];
    const add = (p) => {
      out.push({ kind: "head", w: p.w });
      out.push(...p.ctxs);
    };
    if (current) add(current);
    busy.forEach(add);
    if (scopeFilter !== "all") {
      quiet.forEach(add);
      return out;
    }
    if (quiet.length) {
      out.push({ kind: "earlier", count: quiet.length });
      if (this.showEarlier) quiet.forEach(add);
    }
    out.push({ kind: "new" });
    out.push({ kind: "space", machine: null });
    const connected = shared(CONNECTED_MACHINES);
    if (Array.isArray(connected)) this.machines = connected;
    const seenMachines = new Set(["here"]);
    for (const m of this.machines) {
      if (typeof m !== "string" || !m || seenMachines.has(m)) continue;
      seenMachines.add(m);
      out.push({ kind: "space", machine: m });
    }
    return out;
  }

  go(r, cx) {
    if (!r || r.disabled || this.closed || this.motion.exiting) return;
    const launch = (command, args) => cx.spawn(c =>
      runTerminal(command, args, { dispatch: action => this.dismiss(c, action, false) }));
    if (r.kind === "action") {
      if (BLOCKED_IN_FOCUS.has(r.command) && shared("echo.focus-mode")) return;
      if (this.mode === "commands") {
        this.recent = rememberCommand(this.recent, r.id);
        localStorage.setItem(recentKey, JSON.stringify(this.recent));
      }
      if (r.mode) {
        if (this.drill?.phase === "out" && this.drill.dir === 1) return;
        this.beginDrill(1, cx, nextCx => {
          if (r.mode === "search" || r.mode === this.mode) this.switchMode(r.mode, nextCx, { keepDrill: true });
          else this.switchMode(r.mode, nextCx, { parents: [...this.parents, { mode: this.mode, prefix: this.prefix }], keepDrill: true });
        });
      } else if (r.command === "echo-tabs.open-mentioned") {
        run(r.command, r.args);
      } else if (r.command === "echo-tabs.rename-tab" || r.command === "echo-tabs.rename-space") {
        this.dismiss(cx, () => {
          const space = spaces().find(s => s.active);
          if (!space) return;
          if (r.command === "echo-tabs.rename-space") {
            openOverlay({
              mod: "echo-tabs", kind: "dialog", width: 484, frame: "none", modal: true,
              props: { role: "rename-space", spaceId: space.id },
            });
            return;
          }
          const tab = space.tabs?.find(t => t.active);
          if (tab) openOverlay({
            mod: "echo-tabs", kind: "dialog", width: 484, frame: "none", modal: true,
            props: { role: "rename-tab", spaceId: space.id, tabId: tab.id },
          });
        }, false);
      } else if (r.command === "echo-tabs.confirm-close-space") {
        this.dismiss(cx, () => {
          const space = spaces().find(s => s.active);
          if (space) openOverlay({
            mod: "echo-tabs", kind: "dialog", width: 420, frame: "none", modal: true,
            props: { role: "confirm-close-space", spaceId: space.id },
          });
        }, false);
      } else if ((r.command === "tab.new" && !r.args?.mod) || r.command === "space.new") {
        launch(r.command, r.args);
      } else this.dismiss(cx, () => run(r.command, r.args), !NO_RESTORE_FOCUS.has(r.command));
      return;
    }
    if (r.kind === "earlier") {
      this.at = this.rows().filter(r => r.kind !== "head").findIndex(r => r.kind === "earlier");
      this.showEarlier = !this.showEarlier;
      this.revealSelection = true;
      this.snapSelection = true;
      this.input.focus();
      cx.notify();
      return;
    }
    if (r.kind === "new") { launch("tab.new"); return; }
    if (r.kind === "space") { launch("space.new", { machine: r.machine ?? "" }); return; }
    this.dismiss(cx, () => {
      if (r.kind === "ctx") selectWithInspector(r.w.id, "tab.select", { id: r.ctx.id });
      else if (r.kind === "sub") openAgentPeek(r.sub.address);
    }, false);
  }

  dismiss(cx, after, restoreFocus = !after) {
    if (this.closed || this.motion.exiting) return;
    const overlay = props()?.overlay ?? this.overlay;
    this.cancelDrill();
    this.modeTimer?.cancel();
    this.modeTimer = null;
    const pendingSeq = shared(PICKER_MODE)?.seq;
    if (pendingSeq != null) this.dismissedSeq = pendingSeq;
    this.focusRetry?.cancel();
    const current = shared(PICKER_OPEN);
    const tracked = this.overlay && current?.overlay === this.overlay && current.session === this.session;
    if (tracked) setShared(PICKER_OPEN, { ...current, exiting: true });
    this.motion.dismiss(cx, doneCx => {
      if (this.closed) return;
      const open = shared(PICKER_OPEN);
      if (tracked && (open?.overlay !== this.overlay || open.session !== this.session)) return;
      const pending = shared(PICKER_MODE);
      const reopen = Boolean(
        this.overlay && open?.overlay === this.overlay && open.session === this.session && !open.exiting
        && ((pending && pending.seq !== this.seq && pending.seq !== this.dismissedSeq) || open.opening)
      );
      if (reopen) {
        const activeCx = doneCx ?? cx;
        this.motion.cancelDismiss(activeCx);
        if (pending && pending.seq !== this.seq) this.syncMode(activeCx);
        else this.input?.focus?.();
        return;
      }
      if (overlay) closeOverlay(overlay);
      after?.();
      if (restoreFocus) focusMainPane();
    });
  }

  syncMode(cx) {
    const pending = shared(PICKER_MODE);
    if (!pending || pending.seq === this.seq || pending.seq === this.dismissedSeq || this.closed || checking()) return;
    if (this.motion.exiting) this.motion.cancelDismiss();
    if (this.modeTimer) return;
    if (!cx) return div().id(`pk-mode-request-${pending.seq}`).absolute().size(1)
      .on_size_change((_size, eventCx) => this.syncMode(eventCx));
    const open = shared(PICKER_OPEN);
    if (open?.overlay === this.overlay && open.session === this.session && open.exiting) {
      setShared(PICKER_OPEN, { ...open, exiting: false });
    }
    // InputState creation needs a live callback outside render. Read again at
    // delivery so a newer shortcut or native dismissal wins the race.
    this.modeTimer = cx.timer.after(0, cx => {
      this.modeTimer = null;
      const request = shared(PICKER_MODE), open = shared(PICKER_OPEN);
      if (!request || request.seq === this.seq || request.seq === this.dismissedSeq || this.closed
          || this.motion.exiting || open?.exiting
          || !open || open.overlay !== this.overlay || open.session !== this.session
          || (shared(PICKER_SESSION) ?? null) !== this.session) return;
      this.dismissedSeq = null;
      this.seq = request.seq;
      this.switchMode(request.mode, cx);
    });
  }

  setViewportClamp(height, cx) {
    if (this.listHeight === height) return;
    this.listHeight = height;
    this.revealSelection = this.snapSelection = true;
    cx.notify();
  }

  settleViewport(target, cx) {
    this.viewportSettleTimer?.cancel();
    this.viewportSettleTimer = cx.timer.after(VIEWPORT_SETTLE_MS, done => {
      this.viewportSettleTimer = null;
      if (this.closed || this.motion.exiting || !this.viewportGrowing || this.lastTargetHeight !== target) return;
      this.viewportGrowing = false;
      const measured = this.lastMeasuredHeight;
      this.setViewportClamp(measured > 0 && measured < target - VIEWPORT_EPS ? measured : undefined, done);
    });
  }

  render(cx) {
    if (this.closed || this.cancelled) return null;
    windowVisible();
    const modeRequest = this.syncMode();
    if (!this.ready) return div().id("picker-pending").track_focus(this.handle).size_full()
      .when(Boolean(modeRequest), el => el.child(modeRequest))
      .on_mouse_down_out((_e, cx) => { if (!this.closed && !this.motion.exiting) this.dismiss(cx); })
      .on_key_down((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        const k = e.key ?? e.keystroke;
        if (k !== "escape" && k !== "cmd-.") return;
        cx.stop_propagation();
        this.dismiss(cx);
      });
    const t = palette();
    const frame = renderLook(t), { look } = frame, m = glassMaterial(t, look), { dark } = look;
    const monoFont = settings()?.font_family ?? settings()?.font ?? "monospace";
    const baseRows = this.rows();
    const earlierHeight = 34;
    const H = { head: this.mode === "search" ? 30 : 28, action: 34, empty: 34, earlier: 40, new: 34, ctx: 34, sub: 34, space: 34 };
    const rowHeight = kind => kind === "earlier" ? earlierHeight : H[kind];
    let lc = this._layoutCache;
    if (!lc || lc.baseRows !== baseRows || lc.mode !== this.mode || lc.filter !== this.filter) {
      const pickable = [];
      let hasHeadOrEarlier = false;
      for (let i = 0; i < baseRows.length; i++) {
        const r = baseRows[i];
        if (r.kind !== "head") pickable.push(r);
        if (r.kind === "head" || r.kind === "earlier") hasHeadOrEarlier = true;
      }
      const needsEmpty = !baseRows.length || Boolean(this.filter && this.mode === "search" && !hasHeadOrEarlier);
      const rows = needsEmpty ? [{ kind: "empty" }, ...baseRows] : baseRows;
      const tops = new Array(rows.length);
      const pickIdxByRow = new Int32Array(rows.length).fill(-1);
      const rowIdxByPick = new Int32Array(pickable.length);
      let y = 0;
      let pIdx = 0;
      let orderKey = "";
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        tops[i] = y;
        y += H[r.kind];
        if (i > 0) orderKey += "\0";
        orderKey += rowOrderToken(r);
        if (r.kind !== "head" && r.kind !== "empty") {
          pickIdxByRow[i] = pIdx;
          rowIdxByPick[pIdx] = i;
          pIdx++;
        }
      }
      lc = this._layoutCache = {
        baseRows, mode: this.mode, filter: this.filter,
        pickable, rows, tops, total: y, orderKey, pickIdxByRow, rowIdxByPick,
      };
    }
    const { pickable, rows, tops, total, orderKey, pickIdxByRow, rowIdxByPick } = lc;
    // Opens on where you are.
    if (this.at === null) this.at = Math.max(0, pickable.findIndex((r) => r.kind === "ctx" && r.w.active && r.ctx.active));
    this.at = pickable.length ? Math.max(0, Math.min(this.at, pickable.length - 1)) : 0;
    const sel = pickable[this.at];
    const matchTitle = displayTitle(sel && !sel.disabled ? sel : pickable.find(r => !r.disabled));
    const ghostSuffix = ghostCompletion(matchTitle, this.filter);
    const query = this.prefix + this.filter;
    // shortcut: long queries use a trailing hint until the input's scroll offset is available.
    const inlineGhost = Boolean(ghostSuffix) && query.length <= 36;
    const showScopes = this.parents.length < 2 && (this.mode === "search" || this.mode === "commands");
    const activeScope = this.mode === "commands" ? "commands" : this.scopeFilter;
    const { pad, maxWidth, maxListHeight } = searchPopupLayout(12 + 6 + SEARCH_BAR_HEIGHT + (showScopes ? SCOPE_CHIPS_HEIGHT + 6 : 0));
    // One continuous strip: each row (and the group title before it) at a fixed
    // y. Scrolling moves the strip only as far as it takes to keep the selected
    // row in view, so the arrows can't run the selection off the list.
    const targetHeight = Math.min(maxListHeight, total);
    const snapViewport = !this.motion.visible || !this.viewportSettled || maxListHeight < this.lastTargetHeight;
    if (this.motion.visible) this.viewportSettled = true;
    if (targetHeight !== this.lastTargetHeight) {
      const previous = this.lastTargetHeight;
      this.viewportGrowing = !snapViewport && !reduceMotion() && targetHeight > previous
        && !(this.listHeight < previous - VIEWPORT_EPS);
      if (this.viewportGrowing || this.listHeight >= targetHeight - VIEWPORT_EPS) this.listHeight = undefined;
      this.lastTargetHeight = targetHeight;
    }
    const height = this.listHeight < targetHeight - VIEWPORT_EPS ? this.listHeight : targetHeight;
    const fixed = total > height + VIEWPORT_EPS;
    const maxScroll = Math.max(0, total - height);
    const si = sel ? rowIdxByPick[this.at] : -1;
    if (si >= 0 && this.revealSelection) {
      this.revealSelection = false;
      let hi = -1;
      if (sel.kind === "ctx" || sel.kind === "sub" || sel.kind === "action") {
        hi = si - 1;
        while (hi >= 0 && rows[hi].kind !== "head") hi--;
      }
      const selTop = tops[si], selBottom = selTop + H[sel.kind];
      const groupTop = hi >= 0 ? tops[hi] : selTop;
      const topPad = groupTop > 0 ? FADE_CLEAR : 0;
      const bottomPad = selBottom < total ? FADE_CLEAR : 0;
      const minScroll = Math.max(0, selBottom + bottomPad - height);
      let maxTop = Math.max(0, groupTop - topPad);
      if (minScroll > maxTop) {
        // The header cannot fit. Keep the selected row clear of the top fade instead.
        maxTop = Math.max(0, selTop - (selTop > 0 ? FADE_CLEAR : 0));
      }
      this.scroll = minScroll <= maxTop
        ? Math.max(minScroll, Math.min(maxTop, this.scroll))
        : Math.max(selBottom - height, Math.min(selTop, this.scroll));
    }
    this.scroll = Number.isFinite(this.scroll) ? Math.max(0, Math.min(this.scroll, maxScroll)) : 0;
    const place = (el, i) => {
      el.h(H[rows[i].kind]).flex_none();
      return fixed ? el.absolute().left(0).right(0).top(tops[i] - this.scroll) : el;
    };
    // Keep partial rows out of the viewport so text never ends halfway through
    // a line at the list edge. Retain the wheel offset between row boundaries.
    const visible = i => !fixed || tops[i] >= this.scroll - 0.5 && tops[i] + H[rows[i].kind] <= this.scroll + height + VIEWPORT_EPS;
    const pill = () => h_flex().h(18).px(7).flex_none().items_center().justify_center().rounded(9).text_size(10);
    const accentPill = label => pill().bg(withAlpha(t.accent, dark ? "24" : "18")).border_1()
      .border_color(withAlpha(t.accent, dark ? "48" : "36")).font_medium().text_color(t.accent).child(label);
    const badge = (label, color) => pill().px(6).bg(m.badge).text_color(color).child(label);
    const scopeChips = () => h_flex().id("pk-scope-chips").h(SCOPE_CHIPS_HEIGHT).mx(LIST_INSET).px(14).gap(6).items_center().flex_none()
      .children(SCOPES.map((scope, i) => {
        const label = scope[0].toUpperCase() + scope.slice(1);
        const active = activeScope === scope;
        const activate = cx => {
          if (this.closed || this.motion.exiting) return;
          if (scope === "commands") {
            if (this.mode !== "commands") this.switchMode("commands", cx);
            else this.input.focus();
            return;
          }
          if (this.mode !== "search") this.switchMode("search", cx);
          this.cancelDrill();
          this.scopeFilter = scope;
          this.snapSelection = true;
          this.resetSelection();
          this.input.focus();
          cx.notify();
        };
        const chip = (active ? accentPill(label) : badge(label, t.muted)).h(22).px(9).text_size(11);
        return focusHalo(chip, t, 11)
          .when(active, el => el.border_color(withAlpha(t.accent, dark ? "48" : "36")))
          .id(`pk-scope-${scope}`).role("button").accessibility_label(label).cursor_pointer()
          .track_focus(this.scopeFocus[i]).tab_stop(true).aria_selected(active)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => activate(cx))
          .on_key_down((e, cx) => {
            if (this.closed || this.motion.exiting) return;
            const k = e.keystroke ?? e.key;
            if (k === "enter" || k === "space") {
              if (!e.is_held) activate(cx);
            } else if (k === "left" || k === "right") {
              this.scopeFocus[(i + (k === "left" ? SCOPES.length - 1 : 1)) % SCOPES.length].focus();
            } else if (k === "down" || k === "shift-tab") this.input.focus();
            else if (k === "escape" || k === "cmd-.") this.dismiss(cx);
            else return;
            cx.stop_propagation();
          });
      }));
    const terminalBadge = id => pill().px(6).max_w(130).font_family(monoFont)
      .bg(m.badge).text_color(t.dim).child(div().min_w(0).truncate().child(id));
    const statusPill = (color, label) => {
      const safeColor = typeof color === "string" && color.length >= 7 ? color : (t.muted ?? "#888888");
      const base = safeColor.slice(0, 7);
      const alpha = dark ? (look.contrast ? "24" : "22") : "14";
      const fieldBase = typeof m.field === "string" && m.field.length >= 7 ? m.field.slice(0, 7) : (dark ? "#1e2026" : "#ffffff");
      const bg = blendHex(withAlpha(base, alpha), fieldBase);
      const border = look.contrast ? withAlpha(base, dark ? "88" : "66") : withAlpha(base, dark ? "4c" : "3d");
      return pill().font_medium().text_color(safeColor).bg(bg).border_1().border_color(border).child(label);
    };
    const focus = this.mode === "commands" ? focused() : null;
    const copyTarget = this.mode === "commands"
      && (focus?.terminal ?? workspaceFocus(spaces().find(s => s.active), panes(), focus).pane?.terminal);
    const railColor = dark ? "#ffffff1c" : "#00000014";
    const rail = x => div().absolute().left(x).w(1).bg(railColor);
    const row = (r, i) => {
      const next = rows[i + 1];
      // Each space starts with a header, even when filtering hides the parent tab.
      const spaceContinues = next?.kind === "ctx" || next?.kind === "sub";
      if (r.kind === "empty") return h_flex().id("pk-empty").px(14).items_center()
        .text_size(12).text_color(t.muted).child(this.mode === "search" ? "No matching tabs or agents" : "No results");
      if (r.kind === "head" && this.mode !== "search") return h_flex().id(`pk-head-${r.title ?? i}`).px(14).items_center()
        .text_size(11).font_semibold().text_color(t.dim).child(String(r.title ?? ""));
      if (r.kind === "head") {
        const active = Boolean(r.w?.active), avatar = avatarMaterial(t, active);
        const name = String(r.w?.name ?? "");
        return h_flex().id(`pk-head-${r.w?.id ?? i}`).relative().px(14).gap(8).items_center().when(i > 0, el => el.pt(4))
          .child(h_flex().size(18).flex_none().rounded(5).bg(avatar.fill).items_center().justify_center()
            .when(active && look.sculpted, el => el.border_1().border_color(withAlpha(t.accent, "55")))
            .text_size(11).font_bold().text_color(avatar.glyph).child([...name][0]?.toUpperCase() ?? "?"))
          .child(div().flex_1().truncate().text_size(11).font_semibold().text_color(active ? t.foreground : t.dim).child(name))
          .when(active, el => el.child(accentPill("Current")))
          .when(spaceContinues, el => el.child(rail(22.5).bottom(0).h(4)));
      }
      const pickIdx = pickIdxByRow[i];
      // 13 px padding + 1 px transparent border aligns flat rows on the 14 px search/header rail.
      const interactive = el => el.px(13).gap(8).items_center().rounded(ROW_RADIUS).role("button").cursor_pointer()
        .border_1().border_color("#00000000")
        .when(r === sel, el => el.aria_active_descendant())
        .on_hover((hovered, cx) => !this.motion.exiting && !this.closed
          && !(Date.now() - (this.lastWheelAt ?? 0) < WHEEL_HOVER_GUARD_MS)
          && menuHover(this, pickIdx, hovered, cx))
        .on_click((_e, cx) => this.go(r, cx));
      if (r.kind === "action") return interactive(h_flex().id(`pk-action-${r.group}-${r.id}${r.shortcut ? "-" + r.shortcut : ""}`))
        .accessibility_label(String(r.title ?? ""))
        .when(Boolean(r.swatch), el => el.child(div().size(10).flex_none().rounded(5).bg(r.swatch)
          .border_1().border_color(r.accent ?? t.accent)))
        .child(div().flex_1().truncate().text_color(r.disabled ? t.dim : t.foreground).child(String(r.title ?? "")))
        .when(Boolean(r.badge), el => el.child(badge(r.badge, t.dim)))
        .when(r.current, el => el.child(accentPill("Current")))
        .when(copyTarget && r.command === "echo-tabs.copy-terminal-id", el => el.child(terminalBadge(copyTarget)))
        .when(Boolean(r.keycap), el => el.child(pill().px(6).rounded(6).bg(m.badge).font_medium().text_color(t.muted).child(r.keycap)));
      if (r.kind === "earlier") {
        return v_flex().id("pk-earlier").pt(4)
          .child(div().h(1).mx(4).flex_none().bg(t.border))
          .child(interactive(h_flex().id("pk-earlier-btn").h(earlierHeight).flex_none()).text_size(12).text_color(t.muted)
            .child(svg(`mods/echo-icons/ui/chevron-${this.showEarlier ? "down" : "right"}.svg`).size(12))
            .child(`Earlier — ${r.count} Quiet Space${r.count === 1 ? "" : "s"}`));
      }
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "New Tab" : r.machine ? `New Space on ${r.machine}` : "New Space";
        return interactive(h_flex().id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`))
          .text_color(t.muted).child(svg("mods/echo-icons/ui/plus.svg").size(12)).child(label);
      }
      const spaceGuide = rail(22.5).top(0);
      const branch = h_flex().relative().child(spaceContinues ? spaceGuide.bottom(0) : spaceGuide.h(26));
      // The 1 px selection border and 8 px padding put the 16 px icon slot 9 px into the pill.
      const item = interactive(h_flex()).pl(8).flex_1().min_w(0).h_full();
      if (r.kind === "sub") {
        const tabGuide = rail(46.5).top(0);
        const tabContinues = next?.kind === "sub" && next.tabId === r.tabId;
        const glyph = programGlyph(r.program, t, 14) ?? svg("mods/echo-pane/split-right.svg").size(14).flex_none().text_color(t.muted);
        const subLabel = String(r.label ?? r.sub?.address ?? "");
        const subParent = String(r.parent ?? "");
        return branch.child(tabContinues ? tabGuide.bottom(0) : tabGuide.h(17.5))
          .child(div().absolute().left(46.5).top(16.5).w(7).h(1).bg(railColor))
          .child(item.id(`pk-sub-${r.sub.address}`).ml(54)
            .child(glyph.mx(1))
            .child(div().id(`pk-sub-label-${r.sub.address}`).flex_1().truncate().tooltip(subLabel).text_color(t.foreground).child(subLabel))
            .child(div().max_w(190).truncate().text_size(11).text_color(t.dim).child(subParent))
            .when(Boolean(this.filter), el => el.child(terminalBadge(String(r.sub.address ?? ""))))
            .child(accentPill("Peek")));
      }
      const { status } = r.ctx;
      const file = r.fileTab && !status;
      const glyph = file ? svg("mods/echo-files/icons/file.svg").size(13).mx(1.5).flex_none().text_color(t.muted)
        : programGlyph(r.program, t, 15)?.mx(0.5) ?? svg("mods/echo-icons/ui/terminal.svg").size(13).mx(1.5).flex_none().text_color(t.muted);
      const title = displayTitle(r);
      const who = String((r.mine ?? []).map(a => resolveProgram(a)?.name ?? "agent").join(" · ") || (!file && r.program?.name) || "");
      const showWho = Boolean(who) && who.toLowerCase() !== title.toLowerCase();
      const here = Boolean(r.w?.active && r.ctx?.active);
      return branch.child(item.id(`pk-${r.ctx.id}`).ml(30)
        .child(glyph)
        .child(div().id(`pk-title-${r.ctx.id}`).flex_1().truncate().tooltip(r.title).text_color(t.foreground).when(here, el => el.font_semibold()).child(title))
        .when(Boolean(showWho), el => el.child(div().max_w(190).truncate().text_size(11).text_color(t.dim).child(who)))
        .when(Boolean(r.terminal), el => el.child(terminalBadge(String(r.terminal))))
        .when(r.team > 0, el => el.child(badge(`+${r.team}`, t.muted)))
        .when(status === "blocked", el => el.child(statusPill(t.blocked, "Needs You")))
        .when(status === "done", el => el.child(statusPill(t.done, "Done")))
        .when(status === "working", el => el.child(activityIndicator(t).id(`pk-working-${r.ctx.id}`).size(12).flex_none()))
        .when(status === "idle", el => el.child(div().size(7).flex_none().rounded(4).border(1).border_color(t.idle ?? t.dim)))
        .when(file && !showWho && !r.team, el => el.child(badge("File", t.dim))));
    };

    const orderChanged = this.lastOrderKey !== undefined && this.lastOrderKey !== orderKey;
    this.lastOrderKey = orderKey;
    const snapPill = this.snapSelection || orderChanged;
    this.snapSelection = false;
    const target = si >= 0 && visible(si) ? {
      top: tops[si] - this.scroll + (sel.kind === "earlier" ? 5 : 0),
      height: rowHeight(sel.kind),
      left: sel.kind === "sub" ? 54 : sel.kind === "ctx" ? 30 : 0,
      right: 0,
      radius: ROW_RADIUS,
      scope: this.mode,
    } : null;
    const selection = this.selectionHighlight.render("pk-selection", target, t, look, {
      snap: snapPill,
      properties: ["top", "height"],
    });

    const visibleChildren = [];
    if (!fixed) {
      for (let i = 0; i < rows.length; i++) visibleChildren.push(place(row(rows[i], i), i));
    } else if (rows.length) {
      const minTop = this.scroll - 0.5;
      const maxBottom = this.scroll + height + VIEWPORT_EPS;
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tops[mid] < minTop) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < rows.length; i++) {
        if (tops[i] + H[rows[i].kind] > maxBottom) break;
        visibleChildren.push(place(row(rows[i], i), i));
      }
    }
    const list = v_flex().id("pk-list").relative().size_full().min_h(0)
      .when(fixed, el => el.overflow_hidden())
      .when(Boolean(selection), el => el.child(selection))
      .children(visibleChildren);
    if (this.drill) {
      const reduced = reduceMotion();
      if (this.drill.phase === "out") {
        fadeOpacity(list.opacity(0), LIST_OUT_MS, true)
          .left(reduced ? 0 : -this.drill.dir * NUDGE_PX)
          .transition("left", { duration: reduced ? 0 : LIST_OUT_MS, easing: "ease-in" });
      } else if (this.drill.phase === "in") {
        if (this.drill.seeding) {
          const token = this.drill.token;
          fadeOpacity(list.opacity(0), 0)
            .left(reduced ? 0 : this.drill.dir * NUDGE_PX)
            .transition("left", { duration: 0, easing: "ease-out" })
            .child(prime(`pk-drill-fade-${token}`, primeCx => {
              if (this.closed || this.motion.exiting || this.drillToken !== token || !this.drill?.seeding) return;
              this.drill.seeding = false;
              this.drill.timer = primeCx.timer.after(LIST_IN_MS, doneCx => {
                if (this.closed || this.drillToken !== token) return;
                this.drill = null;
                doneCx.notify();
              });
              primeCx.notify();
            }));
        } else {
          fadeOpacity(list.opacity(1), LIST_IN_MS)
            .left(0)
            .transition("left", { duration: reduced ? 0 : LIST_IN_MS, easing: "ease-out" });
        }
      }
    }
    const clip = div().id("pk-list-clip").absolute().top(0).bottom(0).left(LIST_INSET).right(LIST_INSET).overflow_hidden()
      .child(list);
    if (fixed) {
      if (this.scroll > 1) clip.child(buildFadeStrip(this, "top", m.popover));
      if (this.scroll < maxScroll - 1) clip.child(buildFadeStrip(this, "bottom", m.popover));
    }
    const viewport = springMotion(div().id("pk-list-viewport").relative().h(targetHeight).min_h(0).overflow_hidden()
      .on_size_change((size, cx) => {
        if (this.closed || this.motion.exiting) return;
        const measured = size.height / safeZoom();
        if (!(measured > 0) || targetHeight !== this.lastTargetHeight) return;
        this.lastMeasuredHeight = measured;
        const clamp = measured < targetHeight - VIEWPORT_EPS ? measured : undefined;
        if (this.viewportGrowing && clamp !== undefined) {
          this.settleViewport(targetHeight, cx);
          return;
        }
        this.viewportGrowing = false;
        this.viewportSettleTimer?.cancel();
        this.viewportSettleTimer = null;
        this.setViewportClamp(clamp, cx);
      })
      // A short window can stay exactly the same size throughout a grow.
      .when(this.viewportGrowing, el => el.child(div().id(`pk-viewport-grow-${targetHeight}`).absolute().size(1)
        .on_size_change((_size, c) => {
          if (!this.closed && !this.motion.exiting && this.viewportGrowing && this.lastTargetHeight === targetHeight)
            this.settleViewport(targetHeight, c);
        })))
      .on_hover((hovered, cx) => {
        if (this.closed || this.motion.exiting || this.listHovered === hovered) return;
        this.listHovered = hovered;
        cx.notify();
      })
      .when(fixed, el => el.on_scroll_wheel((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        const dy = Number(e?.delta?.y);
        if (!Number.isFinite(dy) || dy === 0) return;
        const current = Number.isFinite(this.scroll) ? this.scroll : 0;
        const next = Math.max(0, Math.min(current - dy, maxScroll));
        this.lastWheelAt = Date.now();
        if (next === current) return;
        this.scroll = next;
        this.revealSelection = false;
        this.snapSelection = true;
        cx.notify();
      }))
      .child(clip), "height", VIEWPORT_SPRING, snapViewport);
    if (fixed) {
      if (this.listHovered && maxScroll > 0 && total > 0 && height > 0) {
        const trackH = Math.max(0, height - 2 * scrollTopInset);
        if (trackH > 0) {
          const thumbH = Math.min(trackH, Math.max(24, Math.round(trackH * (height / total))));
          const thumbTop = scrollTopInset + Math.round((Math.min(this.scroll, maxScroll) / maxScroll) * (trackH - thumbH));
          const thumbColor = look.contrast
            ? (dark ? "#ffffff66" : "#00000055")
            : (dark ? "#ffffff3d" : "#00000030");
          viewport.child(div().id("pk-scroll-thumb").absolute().right(scrollSideInset).top(thumbTop).w(scrollThumbWidth).h(thumbH)
            .rounded_full().bg(thumbColor));
        }
      }
    }

    const solidClose = look.contrast || look.solid;
    const closeInk = solidClose ? t.foreground : (dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (dark ? "#ffffff26" : "#00000014"));
    const hasQuery = Boolean(this.filter || this.prefix);
    const clearMotion = { duration: reduceMotion() ? 0 : 150, easing: "ease-out" };

    const clear = h_flex().id("picker-clear").size(22).mr(8).flex_none().rounded(11).items_center().justify_center()
      .when(hasQuery, el => el.role("button").accessibility_label("Clear search").cursor_pointer())
      .border_1().border_color("#00000000").when(this.clearHovered, closeHover).hover(closeHover)
      .active(s => s.bg(solidClose ? t.selected : (dark ? "#0000006e" : "#00000028"))
        .border_color(solidClose ? t.border : (dark ? "#ffffff36" : "#00000022")))
      .on_hover((hovered, cx) => {
        if (this.closed || this.motion.exiting || !hasQuery || this.clearHovered === hovered) return;
        this.clearHovered = hovered;
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (this.closed || this.motion.exiting || !hasQuery || !(this.filter || this.prefix)) return;
        this.clearHovered = false;
        this.snapSelection = true;
        if (this.prefix) { this.switchMode("search", cx); return; }
        this.cancelDrill();
        this.input.set_value("");
        this.filter = "";
        this.resetSelection();
        this.input.focus();
        cx.notify();
      }).child(svg("mods/echo-pane/close.svg").size(11).text_color(this.clearHovered ? closeInk : t.muted));
    const trailing = h_flex().id("pk-search-trailing").flex_none().items_center()
      .child(div().id("picker-clear-wrap").w(hasQuery ? 30 : 0).opacity(hasQuery ? 1 : 0)
        .overflow_hidden().flex_none().transition("width", clearMotion).transition("opacity", clearMotion).child(clear))
      .child(h_flex().id("picker-esc").role("button").accessibility_label("Dismiss search")
        .h(20).px(7).flex_none().items_center().justify_center().rounded(10).bg(m.badge)
        .border_1().border_color(dark ? "#ffffff1a" : "#00000012").text_size(10).font_medium().text_color(t.muted)
        .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => !this.closed && !this.motion.exiting && this.dismiss(cx)).child("ESC"));

    const card = glassSurface(v_flex().id("picker-card"), t, PICKER_RADIUS, "dialog", surface => surface
      .when(Boolean(modeRequest), el => el.child(modeRequest))
      .w_full()
      .min_h(0)
      .pt(4).pb(8)
      .gap(6)
      .text_size(13)
      .on_mouse_down_out((_e, cx) => { if (!this.closed && !this.motion.exiting) this.dismiss(cx); })
      .child(h_flex().id("pk-search-bar").h(SEARCH_BAR_HEIGHT).flex_none().mx(LIST_INSET).px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/echo-icons/ui/search.svg").size(16).flex_none().text_color(t.muted))
        .when(this.mode !== "search", el => {
          const pillEl = accentPill(pickerModes[this.mode][0]).id("picker-mode")
            .role("button").accessibility_label("Go back").cursor_pointer().on_click((_e, cx) => this.back(cx));
          if (this.drill?.phase === "out") fadeOpacity(pillEl.opacity(0), LIST_OUT_MS, true);
          else if (this.drill?.phase === "in") fadeOpacity(pillEl.opacity(this.drill.seeding ? 0 : 1), this.drill.seeding ? 0 : LIST_IN_MS);
          return el.child(pillEl);
        })
        .child(div().id("pk-input-wrap").relative().flex_1().min_w(0).h_full()
          .when(inlineGhost, el => el.child(h_flex().id("pk-ghost-inline").absolute().inset_0().items_center()
            .overflow_hidden().whitespace_nowrap().text_size(14)
            .child(div().flex_none().opacity(0).child(query))
            .child(div().min_w(0).pl(1.5).truncate().text_color(t.dim).opacity(0.62).child(ghostSuffix))))
          .child(Input.new(this.input).size_full().accessibility_label("Search").text_size(14).text_color(t.foreground)))
        .when(Boolean(ghostSuffix), el => el.child((inlineGhost ? accentPill("Tab")
          : h_flex().gap(5).flex_none().items_center().max_w(180)
            .child(div().min_w(0).truncate().text_size(10).text_color(t.dim).child(`…${ghostSuffix}`))
            .child(accentPill("Tab"))).id("pk-ghost-hint")))
        .child(trailing))
      .when(showScopes, el => el.child(scopeChips()))
      .child(viewport), look);
    const acceptGhost = () => {
      const value = this.prefix + matchTitle;
      this.input.set_value(value);
      this.input.set_selected_range({ start: value.length, end: value.length });
      this.filter = matchTitle;
      this.snapSelection = true;
      this.resetSelection();
    };
    const handleTab = cx => {
      if (this.closed || this.motion.exiting) return false;
      if (ghostSuffix) {
        acceptGhost();
        cx.stop_propagation();
        cx.notify();
        return true;
      }
      if (showScopes) {
        this.focusRetry?.cancel();
        this.focusRetry = null;
        this.scopeFocus[SCOPES.indexOf(activeScope)].focus();
        cx.stop_propagation();
        cx.notify();
        return true;
      }
      return false;
    };
    const shell = div().key_context("EchoPicker")
      .when(Boolean(maxWidth), el => el.w(maxWidth))
      .when(!maxWidth, el => el.w_full())
      .min_h(0).p(pad).track_focus(this.handle)
      .on_mouse_down_out((_e, cx) => { if (!this.closed && !this.motion.exiting) this.dismiss(cx); })
      .on_action("echo-picker.tab", (_e, cx) => { handleTab(cx); })
      .on_key_down((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        const k = e.keystroke ?? e.key;
        if (k === "escape" || k === "cmd-.") this.dismiss(cx);
        else if (!e.is_held && k === "tab") {
          handleTab(cx);
          return;
        } else if (!e.is_held && ghostSuffix && k === "right" && (() => {
          const rawVal = this.input?.value?.() ?? "";
          const range = this.input?.selected_range?.();
          return !range || (range.start === rawVal.length && range.end === rawVal.length);
        })()) {
          acceptGhost();
        } else if (k === "backspace" && !this.filter && this.parents.length) this.back(cx);
        else if ((k === "down" || k === "up") && pickable.length) {
          this.at = (this.at + (k === "down" ? 1 : pickable.length - 1)) % pickable.length;
          this.revealSelection = true;
        } else if (this.mode === "search" && (k === "ctrl-d" || k === "d" && e.modifiers?.control)) {
          if (sel?.kind === "ctx") this.dismiss(cx, () => {
            openOverlay({ mod: "echo-tabs", kind: "dialog", width: 420, frame: "none",
              modal: true, props: { role: "confirm-close", spaceId: sel.w.id, tabId: sel.ctx.id } });
          }, false);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(card);
    return this.motion.render("picker", shell);
  }
}
