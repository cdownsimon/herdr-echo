// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// Unified sidebar agent engine: live family indexing, elapsed-time & pin tracking,
// a card for explicitly pinned agents, status rollup badges, and indented tree rows.

import { div, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { checking, agents, terminals, panes, focused, spaces, run, shared, setShared, setAgentOrder, window as appWindow } from "herdr";

import {
  activityIndicator, agentTitleIsPath, cleanAgentTitle, ControlHints, Crossfade,
  focusHalo, focusMainPane, glassMaterial, gradient, openAgentPeek,
  programGlyph, resolveProgram, scrollHover, clearScrollHover,
  selectWithInspector, sidebarBlocked, spaceLens, withAlpha,
} from "./hig-ui.js";
import { focusedAgent } from "./smooth-reveal.js";

const TOAST_STACK_KEY = "echo-toast.stack";
const TOAST_VISIT_KEY = "echo-toast.visit";

export function notifyToastVisit(target) {
  if (checking()) return;
  const stack = shared(TOAST_STACK_KEY);
  if (!(stack?.length > 0)) return;
  const seq = (shared(TOAST_VISIT_KEY)?.seq ?? 0) + 1;
  setShared(TOAST_VISIT_KEY, { ...target, seq });
}

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!resolveProgram(current)?.agent && (resolveProgram(p)?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const program = resolveProgram(l);
  const prog = program?.name;
  const raw = l?.title ?? "";
  const live = cleanAgentTitle(raw, program, l?.app);
  const path = agentTitleIsPath(raw, program, l?.app);
  const telling = live && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

function missingTabTitle(agent) {
  const program = resolveProgram(agent);
  const raw = agent.title ?? "";
  const live = cleanAgentTitle(raw, program, agent.app);
  return live && !agentTitleIsPath(raw, program, agent.app) ? live : program?.name ?? "";
}

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
export const URGENCY = { blocked: 4, working: 3, done: 2, idle: 1 };
export const mostUrgent = (a, b) => (URGENCY[b] ?? 0) > (URGENCY[a] ?? 0) ? b : a;
export const statusLabel = { blocked: "Needs You", working: "Working", done: "Done", idle: "Idle" };

export const AGENT_HEIGHT = 28;
export const WORKTREE_AGENT_HEIGHT = 26;
export const SUBAGENT_HEIGHT = 24;
export const RADAR_ROW_HEIGHT = 26;
const RADAR_VISIBLE_ROWS = 5;
export const OUTER_LEFT = 8;
export const OUTER_RIGHT = 12;
export const GROUP_PAD = 3;
export const PILL_RADIUS = 9;
export const GROUP_RADIUS = 12;
export const ROW_GAP = 4;
export const ROW_RIGHT_PAD = 8;
export const DEPTH_STEP = 10;
export const PILL_ICON_PAD = 5;
export const pillLeftForDepth = depth => (depth <= 1 ? GROUP_PAD : 14 + (Math.min(depth, 4) - 2) * DEPTH_STEP);
export const guideXForDepth = depth => (depth <= 1 ? 7.5 : 19.5 + (Math.min(depth, 3) - 2) * DEPTH_STEP);
const TIME_WIDTH = 28;
const STATUS_WIDTH = 16;

const focusColors = new Map();

function compositeHex(fgHexWithAlpha, bgHex) {
  if (!/^#[0-9a-f]{8}$/i.test(fgHexWithAlpha) || !/^#[0-9a-f]{6}$/i.test(bgHex)) return fgHexWithAlpha;
  const channel = (hex, i) => Number.parseInt(hex.slice(i, i + 2), 16);
  const alpha = channel(fgHexWithAlpha, 7) / 255;
  return "#" + [1, 3, 5].map(i => {
    const value = channel(fgHexWithAlpha, i) * alpha + channel(bgHex, i) * (1 - alpha);
    return Math.round(value).toString(16).padStart(2, "0");
  }).join("");
}

function luminance(color) {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) return NaN;
  const channel = i => {
    const s = Number.parseInt(color.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(a, b) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function contrastSafeFocusColor(t, look) {
  const { accent, foreground } = t;
  const bg = t.sidebarBg ?? t.bg ?? t.surface;
  const dark = look?.dark, contrast = look?.contrast;
  const cacheKey = `${accent}|${bg}|${dark}|${contrast}|${foreground}`;
  const cached = focusColors.get(cacheKey);
  if (cached !== undefined) return cached;

  const background = luminance(bg);
  const level = luminance(accent);
  const threshold = contrast ? 4.5 : 3;
  let color = Number.isFinite(level) ? accent : foreground;
  if (contrastRatio(background, level) < threshold) {
    color = dark ? "#7cc4ff" : "#0040dd";
    if (contrastRatio(background, luminance(color)) < threshold) {
      color = contrastRatio(background, 0) > contrastRatio(background, 1) ? "#000000" : "#ffffff";
    }
  }
  if (focusColors.size >= 32) focusColors.delete(focusColors.keys().next().value);
  focusColors.set(cacheKey, color);
  return color;
}

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
export const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" || !s ? "idle" : s;
};

const subagentName = t => t.name || t.template || resolveProgram(t)?.name || t.address;

const TRACKING = "echo-agents.";
const MAX_GONE = 512;
const HISTORY_MS = 30 * 86400000;

function readTracking(key, store) {
  const fallback = key === "pins" ? [] : {};
  try {
    const value = JSON.parse(store ? store[TRACKING + key] : localStorage.getItem(TRACKING + key));
    if (key === "pins") return Array.isArray(value) ? value.filter(pin => typeof pin === "string") : [];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).filter(([, row]) => typeof row?.s === "string" && Number.isFinite(row.at)));
    }
  } catch {}
  return fallback;
}

function writeTracking(key, value) {
  try {
    if (value === null) localStorage.removeItem(TRACKING + key);
    else localStorage.setItem(TRACKING + key, JSON.stringify(value));
  } catch {}
}

export function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function sameOrder(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const MULTI_ROOT = Symbol("multi-root");

// Index live parent->children edges and compute all terminals strictly descending
// from at least one reporting agent in O(V + E) (at most two visits per terminal).
export function indexLiveFamilies(all, listed) {
  const byParent = new Map();
  for (const terminal of all) {
    if (!terminal.parent || terminal.state !== "live") continue;
    let kids = byParent.get(terminal.parent);
    if (!kids) {
      kids = [];
      byParent.set(terminal.parent, kids);
    }
    kids.push(terminal);
  }
  const nested = new Set();
  const reachedBy = new Map();
  const queue = [];
  let head = 0;
  const enqueue = (addr, source) => {
    if (addr === source) return;
    const prev = reachedBy.get(addr);
    if (prev === undefined) {
      reachedBy.set(addr, source);
      nested.add(addr);
      queue.push(addr, source);
    } else if (prev !== MULTI_ROOT && prev !== source) {
      reachedBy.set(addr, MULTI_ROOT);
      queue.push(addr, MULTI_ROOT);
    }
  };
  for (const root of listed.keys()) {
    const kids = byParent.get(root);
    if (!kids) continue;
    for (let i = 0; i < kids.length; i++) enqueue(kids[i].address, root);
  }
  while (head < queue.length) {
    const addr = queue[head++];
    const source = queue[head++];
    const kids = byParent.get(addr);
    if (!kids) continue;
    for (let i = 0; i < kids.length; i++) enqueue(kids[i].address, source);
  }
  return { byParent, nested };
}

const domeLeftWedges = new Map(), domeRightWedges = new Map();
const domeGradients = new Map();
let cachedDomeRect;

// Zero-corner-leak curved-wedge Liquid Glass dome matching hig-ui.js's paintCurvedDome
// (spaceLens / attentionGlass): wraps smoothly into the rounded corners with no flat horizontal bar.
export function paintGlassDome(el, look, r, tint) {
  const ir = r - 1;
  if (!look?.sculpted || ir < 3 || !tint) return el;
  if (!domeLeftWedges.has(ir)) {
    domeLeftWedges.set(ir, PathBuilder.fill().move_to(0, ir)
      .arc_to(ir, ir, 0, false, true, ir, 0).line_to(ir, ir).close().build());
    domeRightWedges.set(ir, PathBuilder.fill().move_to(0, 0)
      .arc_to(ir, ir, 0, false, true, ir, ir).line_to(0, ir).close().build());
  }
  const rect = cachedDomeRect ??= PathBuilder.fill()
    .add_polygon([[0, 0], ["100%", 0], ["100%", "100%"], [0, "100%"]], true).build();
  let paint = domeGradients.get(tint);
  if (!paint) {
    paint = gradient(180, tint, withAlpha(tint, "00"));
    if (domeGradients.size >= 24) domeGradients.delete(domeGradients.keys().next().value);
    domeGradients.set(tint, paint);
  }
  return el.child(div().absolute().inset(-1)
    .child(window.paint_path(domeLeftWedges.get(ir), paint).absolute().top(1).left(1).size(ir))
    .child(window.paint_path(rect, paint).absolute().top(1).left(r).right(r).h(ir))
    .child(window.paint_path(domeRightWedges.get(ir), paint).absolute().top(1).right(1).size(ir)));
}

function rowSelection(look, corner, borderInset) {
  return spaceLens(
    div().absolute().inset(-borderInset).rounded(corner).overflow_hidden(),
    look,
    corner,
  );
}

export default class AgentsList {
  init(_props, cx, opts = null) {
    this.closed = false;
    this.hints = new ControlHints();
    this.hovered = null;
    this.hoveredRadar = null;
    this.hoveredFocusKey = null;
    this.pointerFocusKey = null;
    this.folded = new Set();
    this.deepFamilies = new Set();
    this.rowFocus = new Map();
    this.focusPrimeTimer = null;
    this.desiredFocusKeys = null;
    this.radarScroll = ScrollHandle.new();
    this.pinFades = new Map();
    this.statusFades = new Map();
    this.listed = new Map();
    this.lastAgentOrder = null;
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = Object.assign(Object.create(null), readTracking("changed"));
    this.pendingPins = readTracking("pins");
    if (!this.pendingPins.length) writeTracking("pins", null);
    this.migratingPins = new Map();
    this.displayedDurations = new Map();
    this.refreshTimer = !checking() && cx?.timer?.every
      ? cx.timer.every(30000, c => {
        if (this.closed || appWindow()?.visible === false) return;
        const now = Date.now();
        for (const [since, label] of this.displayedDurations) {
          if (label !== duration(now - since)) { c.notify(); break; }
        }
      })
      : null;
    this.syncFocus(cx, opts);
  }

  computeFocusKeys(opts = null) {
    const list = agents();
    const listed = new Map(list.map(a => [a.address, a.status]));
    const { byParent, nested } = indexLiveFamilies(terminals(), listed);
    const topAgents = list.filter(a => !nested.has(a.address));
    const keys = [];
    for (const a of list) {
      if (a.pinned) keys.push(`radar:${a.address}`);
    }
    let foldedSpaces = opts?.foldedSpaces;
    if (opts?.foldedMachines?.size && topAgents.length) {
      foldedSpaces = new Set(foldedSpaces);
      for (const s of spaces()) {
        if (opts.foldedMachines.has(s.machine ?? null)) foldedSpaces.add(s.id);
      }
    }
    for (const a of topAgents) {
      if (foldedSpaces?.has(a.space)) continue;
      keys.push(`ag:${a.address}`);
      if (this.folded.has(a.address)) continue;
      const showDeep = this.deepFamilies.has(a.address);
      let hasDeep = false;
      for (const child of this.tree(byParent, a.address)) {
        if (child.depth > 2) hasDeep = true;
        if (showDeep || child.depth <= 2) keys.push(`sub:${child.t.address}`);
      }
      if (hasDeep) keys.push(`more:${a.address}`);
    }
    return keys;
  }

  needsFocusSync(keys) {
    this.rowFocus ??= new Map();
    const wanted = new Set(keys);
    return wanted.size !== this.rowFocus.size || [...wanted].some(key => !this.rowFocus.has(key));
  }

  syncFocus(cx, opts = null) {
    if (this.closed) return;
    const keys = this.computeFocusKeys(opts);
    this.desiredFocusKeys = keys;
    this.focusPrimeTimer?.cancel?.();
    this.focusPrimeTimer = null;
    this.syncRowFocus(keys, cx);
  }

  primeFocus(cx) {
    if (checking() || this.closed || this.focusPrimeTimer || !cx?.timer?.after) return;
    this.focusPrimeTimer = cx.timer.after(0, c => {
      this.focusPrimeTimer = null;
      if (this.closed) return;
      this.syncRowFocus(this.desiredFocusKeys ?? this.computeFocusKeys(), c);
      c?.notify?.();
    });
  }

  syncRowFocus(keys, cx) {
    if (this.closed) return;
    this.rowFocus ??= new Map();
    const wanted = new Set(keys);
    if (wanted.size === this.rowFocus.size && [...wanted].every(k => this.rowFocus.has(k))) return;
    for (const [key, handle] of this.rowFocus) {
      if (wanted.has(key)) continue;
      handle?.release?.();
      this.rowFocus.delete(key);
    }
    for (const key of wanted) {
      if (!this.rowFocus.has(key)) {
        const handle = cx?.focus_handle?.();
        if (handle) this.rowFocus.set(key, handle);
      }
    }
  }

  restorePaneFocus() {
    if ([...(this.rowFocus?.values() ?? [])].some(handle => handle?.is_focused?.())) focusMainPane();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.historyPending) writeTracking("changed", this.changed);
    this.refreshTimer?.cancel?.();
    this.refreshTimer = null;
    this.focusPrimeTimer?.cancel?.();
    this.focusPrimeTimer = null;
    clearScrollHover(this);
    this.radarScroll?.release?.();
    this.radarScroll = null;
    this.hovered = null;
    this.hoveredRadar = null;
    this.hoveredFocusKey = null;
    this.pointerFocusKey = null;
    this.lastAgentOrder = null;
    for (const fade of this.statusFades?.values() ?? []) fade?.clear?.();
    this.statusFades?.clear?.();
    for (const fade of this.pinFades?.values() ?? []) fade?.clear?.();
    this.pinFades?.clear?.();
    for (const handle of this.rowFocus?.values() ?? []) handle?.release?.();
    this.rowFocus?.clear?.();
  }

  adoptTracking(store) {
    const changed = readTracking("changed", store);
    const pins = readTracking("pins", store);
    for (const [address, previous] of Object.entries(changed)) {
      const current = this.changed[address];
      if (!Number.isFinite(previous?.at)) continue;
      if (!current || (previous.s === current.s && previous.at < current.at)) this.changed[address] = previous;
    }
    this.pendingPins = [...new Set([...this.pendingPins, ...pins.filter(pin => typeof pin === "string")])];
    writeTracking("changed", this.changed);
    if (this.pendingPins.length) writeTracking("pins", this.pendingPins);
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty && now < this.nextHistoryPrune) return;
    this.nextHistoryPrune = now + 60000;
    const live = new Set(list.map(agent => agent.address));
    const gone = Object.keys(this.changed).filter(key => !live.has(key));
    if (gone.length > MAX_GONE) gone.sort((a, b) => this.changed[b].at - this.changed[a].at);
    gone.forEach((key, i) => {
      if (i < MAX_GONE && now - this.changed[key].at <= HISTORY_MS) return;
      delete this.changed[key];
      dirty = true;
    });
    if (dirty && !this.historyPending) {
      this.historyPending = true;
      Promise.resolve().then(() => {
        this.historyPending = false;
        if (!this.closed) writeTracking("changed", this.changed);
      });
    }
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    if (!this.pendingPins.length) return;
    const listed = new Map(all.filter(t => t.state === "live").map(t => [t.address, t]));
    const pending = this.pendingPins.filter(address => {
      const terminal = listed.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.migratingPins.delete(address);
        return !terminal;
      }
      const now = Date.now();
      if (now - (this.migratingPins.get(address) ?? -Infinity) >= 5000) {
        this.migratingPins.set(address, now);
        try { run("terminal.pin", { terminal: address, pinned: true }); } catch {}
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    writeTracking("pins", pending.length ? pending : null);
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  tree(byParent, address) {
    const seen = new Set([address]), rows = [], pending = [];
    const pushChildren = (parent, depth) => {
      const children = byParent.get(parent) ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        pending.push({ t: children[i], parent, depth });
      }
    };
    pushChildren(address, 1);
    while (pending.length) {
      const row = pending.pop();
      const child = row.t.address;
      if (seen.has(child)) continue;
      seen.add(child);
      rows.push(row);
      pushChildren(child, row.depth + 1);
    }
    return rows;
  }

  glyph(terminal, t, size, tint, active) {
    return programGlyph(resolveProgram(terminal), t, size, tint, active)
      ?? svg("mods/echo-pane/split-right.svg").size(size).text_color(tint ?? t.muted);
  }

  publishOrder(order) {
    const sharedChanged = !sameOrder(order, shared("echo.agent-order") ?? []);
    if (sharedChanged || !sameOrder(order, this.lastAgentOrder)) {
      try {
        setAgentOrder(order);
        this.lastAgentOrder = order;
      } catch {
        this.lastAgentOrder = null;
        return;
      }
    }
    if (sharedChanged) setShared("echo.agent-order", order);
  }

  prepare(spaceList = spaces(), paneList = panes()) {
    const list = agents();
    this.listed = new Map(list.map(a => [a.address, a.status]));
    const all = terminals();
    const { byParent, nested } = indexLiveFamilies(all, this.listed);
    this.migratePins(all);
    const shown = focusedAgent(focused(), list, nested);
    const now = Date.now();
    this.displayedDurations.clear();
    const reportingChildren = all
      .filter(terminal => terminal.state === "live" && terminal.status && !this.listed.has(terminal.address)
        && (nested.has(terminal.address) || terminal.status === "blocked" || terminal.status === "error"))
      .map(terminal => ({ address: terminal.address, status: kidStatus(terminal, this.listed) }));
    this.track(reportingChildren.length ? [...list, ...reportingChildren] : list, now);

    // Top-level agents sit directly under their Space; nested sub-agents live under their parent.
    const topAgents = list.filter(a => !nested.has(a.address));
    const trees = new Map(topAgents.map(a => [a.address, this.tree(byParent, a.address)]));
    const descendantStatus = new Map();
    const ownerOf = new Map();
    for (const a of topAgents) {
      ownerOf.set(a.address, a);
      // Reverse preorder visits every descendant before its parent, even in deep folded families.
      const rows = trees.get(a.address);
      for (let i = rows.length - 1; i >= 0; i--) {
        const { t, parent } = rows[i];
        if (!ownerOf.has(t.address)) ownerOf.set(t.address, a);
        const status = mostUrgent(kidStatus(t, this.listed), descendantStatus.get(t.address));
        descendantStatus.set(parent, mostUrgent(descendantStatus.get(parent), status));
      }
    }
    const familyStatus = a => mostUrgent(a.status, descendantStatus.get(a.address));

    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const leads = leadPanes(paneList);
    const tabs = new Map(spaceList.flatMap(s => s.tabs ?? []).map(tab => [tab.id, tab]));
    const spaceById = new Map(spaceList.map(s => [s.id, s]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : missingTabTitle(a)];
    }));
    const labelOf = a => labels.get(a.address) ?? "";
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(labelOf(a)) ? null : labelOf(a)]));
    const seen = {};
    for (const a of list) {
      const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`;
      seen[k] = (seen[k] ?? 0) + 1;
    }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, labelOf(a));
    }

    const treeTitleOf = a => {
      const tabLabel = labelOf(a), more = detail.get(a.address);
      return more ?? (/^\d+$/.test(tabLabel) ? resolveProgram(a)?.name || tabLabel : tabLabel);
    };
    const radarTitleOf = a => {
      const tabLabel = labelOf(a), more = detail.get(a.address);
      const spaceName = a.space_name || spaceById.get(a.space)?.name || "";
      const base = spaceName && spaceName !== "~" ? spaceName : (more ?? (resolveProgram(a)?.name || tabLabel));
      return more && more !== base ? `${base} · ${more}` : (base || tabLabel);
    };

    const bySpace = new Map();
    for (const a of topAgents) {
      let group = bySpace.get(a.space);
      if (!group) {
        group = [];
        bySpace.set(a.space, group);
      }
      group.push(a);
    }

    const radarItems = [];
    const seenRadar = new Set();
    let byPane;
    const paneFor = address => {
      byPane ??= new Map(paneList.map(p => [p.terminal, p]));
      return byPane.get(address);
    };

    const pinnedAgents = list.filter(a => a.pinned);
    for (const a of pinnedAgents) {
      seenRadar.add(a.address);
      const owner = ownerOf.get(a.address) ?? a;
      radarItems.push({
        kind: "pinned",
        address: a.address,
        agent: a,
        terminal: a,
        space: a.space ?? owner.space ?? null,
        spaceName: a.space_name || spaceById.get(a.space)?.name || "",
        pane: a.pane ?? paneFor(a.address)?.pane ?? null,
        tab: a.tab ?? paneFor(a.address)?.tab ?? null,
        ownerAddress: owner.address,
        isSub: nested.has(a.address),
        pinned: true,
        status: familyStatus(a),
        since: this.since(a),
        title: radarTitleOf(a),
      });
    }

    if (this.hovered != null && !this.listed.has(this.hovered)) this.hovered = null;
    if (this.hoveredRadar != null && !seenRadar.has(this.hoveredRadar)) this.hoveredRadar = null;
    const key = this.hoveredFocusKey;
    if (key && ((key.startsWith("ag:") && !this.listed.has(key.slice(3)))
        || (key.startsWith("sub:") && !nested.has(key.slice(4)))
        || (key.startsWith("more:") && !this.listed.has(key.slice(5)))
        || (key.startsWith("radar:") && !seenRadar.has(key.slice(6))))) {
      this.hoveredFocusKey = null;
    }
    if (this.radarScroll) {
      clearScrollHover(this, "sidebar-radar-rows", key => radarItems.length > RADAR_VISIBLE_ROWS && seenRadar.has(key.slice(6)));
    }

    // Prune stale statusFades & pinFades for departed terminals.
    for (const id of this.statusFades?.keys() ?? []) {
      const raw = id.startsWith("child-") ? id.slice(6) : id.startsWith("radar-") ? id.slice(6) : id;
      if (!this.listed.has(raw) && !nested.has(raw) && !seenRadar.has(raw)) {
        this.statusFades.get(id)?.clear?.();
        this.statusFades.delete(id);
      }
    }
    for (const [id, fade] of this.pinFades ?? []) {
      const raw = id.startsWith("radar-") ? id.slice(6) : id;
      if (!this.listed.has(raw)) {
        fade?.clear?.();
        this.pinFades.delete(id);
      }
    }

    // Summary helper for collapsed Spaces / Machines: total top-level agents + most urgent status.
    const summaryForSpaces = (spaceIds, groups = bySpace, statusOf = familyStatus) => {
      let count = 0, status = null;
      for (const sid of spaceIds) {
        const group = groups.get(sid);
        if (!group?.length) continue;
        for (const a of group) {
          count++;
          status = mostUrgent(status, statusOf(a));
        }
      }
      return { count, status };
    };

    const ownerAgent = shown ? (ownerOf.get(shown) ?? null) : null;
    return {
      list, topAgents, trees, familyStatus, descendantStatus, ownerOf, ownerAgent, bySpace,
      listed: this.listed, nested, shown, now, treeTitleOf, radarTitleOf,
      radarItems, summaryForSpaces,
    };
  }

  // Match individual addresses before adding ancestors. Pins and status rollups are alternate views of the same agents.
  filterTree(snapshot, spaceList, query, mode) {
    const { topAgents, trees, listed, treeTitleOf } = snapshot;
    const counts = { working: 0, blocked: 0, done: 0 };
    snapshot.counts = counts;
    const done = mode === "done" ? new Set() : null;
    const matches = new Set(), paths = new Set(), spaces = new Set();
    const counted = new Set();
    const includes = name => name?.toLowerCase().includes(query);
    if (query) for (const space of spaceList) if (includes(space.name)) spaces.add(space.id);
    const visit = (address, status) => {
      if (counted.has(address)) return;
      counted.add(address);
      if (Object.hasOwn(counts, status)) counts[status]++;
      if (mode === "all" || mode === status || done?.has(address)) matches.add(address);
    };
    for (const agent of topAgents) {
      const whole = !query || spaces.has(agent.space) || includes(agent.space_name);
      const hit = whole || includes(treeTitleOf(agent)) || includes(agent.title);
      if (done && (agent.status === "done" || agent.status === "idle")) {
        // An idle report can refresh the timestamp without starting another run.
        if ((hit && agent.status === "done") || this.doneAgents?.has(agent.address)) done.add(agent.address);
      }
      if (hit) visit(agent.address, agent.status);
      const children = trees.get(agent.address);
      for (let i = children.length - 1; i >= 0; i--) {
        const { t, parent } = children[i];
        if (whole || includes(subagentName(t)) || includes(t.title)) visit(t.address, kidStatus(t, listed));
        if (matches.has(t.address) || paths.has(t.address)) paths.add(parent);
      }
    }
    this.doneAgents = done;
    if (!query && mode === "all") return;
    snapshot.matches = matches;
    snapshot.spaceMatches = mode === "all" ? spaces : new Set();
    const keep = address => matches.has(address) || paths.has(address);
    snapshot.radarItems = snapshot.radarItems.filter(item => matches.has(item.address));
    snapshot.visibleAgents = new Map();
    for (const [id, agents] of snapshot.bySpace) {
      const visible = agents.filter(a => keep(a.address));
      if (visible.length) snapshot.visibleAgents.set(id, visible);
    }
    snapshot.visibleChildren = address => trees.get(address).filter(({ t }) => keep(t.address));
    if (mode !== "all") {
      // A hidden blocked child must not turn its running parent's indicator into a warning.
      snapshot.familyStatus = agent => done ? agent.status : mode;
      for (const item of snapshot.radarItems) item.status = snapshot.familyStatus(item.agent);
    }
    const summarize = snapshot.summaryForSpaces;
    snapshot.summaryForSpaces = ids => summarize(ids, snapshot.visibleAgents, snapshot.familyStatus);
  }

  trailing(t, state, since, now, own = state, pin = null, id, live = true, pinFade = null, reduced) {
    const label = since ? duration(now - since) : "";
    if (live && since && !pin) this.displayedDurations.set(since, label);
    let timeBox = h_flex().w(TIME_WIDTH).h(18).flex_none().relative().items_center().justify_end()
      .text_size(10).text_color(t.dim)
      .child(pin ? pin.absolute().right(0).top(0) : label);
    if (pinFade) {
      // Fade only the incoming content. The pin and duration occupy the same pixels.
      timeBox = pinFade.render(`pin-slot-${id}`, Boolean(pin), timeBox, null,
        { scope: id, settle: false, bare: true, reduced });
      if (pinFade.old !== undefined) timeBox.w(TIME_WIDTH).h(18).flex_none();
    }
    return h_flex().flex_none().gap(5).items_center()
      .child(timeBox)
      .child(this.status(t, state, own, id, live, reduced));
  }

  status(t, state, own = state, id, live = true, reduced) {
    const label = statusLabel[own] ?? "Unknown";
    const tip = live ? (own === state ? label : `Parent: ${label} · Family: ${statusLabel[state] ?? "Unknown"}`) : null;
    const glyph = s => {
      const center = div().size(STATUS_WIDTH).flex_none().flex().items_center().justify_center();
      if (s === "working") {
        const ind = activityIndicator(t, reduced).size(12).flex_none();
        if (id) ind.id(`working-activity-${id}`);
        return center.child(ind);
      }
      if (s === "blocked") {
        return center.child(div().size(14).role("image").accessibility_label("Needs You")
          .child(svg("mods/echo-spaces/warning.svg").size(14).text_color(t.blocked)));
      }
      if (s === "idle") return center.child(div().size(8).rounded(4).border(1.5).border_color(t.idle ?? t.dim));
      if (s === "done") return center.child(div().size(8).rounded(4).bg(t.done));
      return center;
    };
    if (!id) {
      const el = glyph(state);
      if (tip) el.tooltip(tip);
      return el;
    }
    this.statusFades ??= new Map();
    let fade = this.statusFades.get(id);
    if (!fade) {
      fade = new Crossfade();
      this.statusFades.set(id, fade);
    }
    const el = fade.render(`status-${id}`, state ?? "", glyph(state), glyph, { bare: true, reduced });
    if (fade.old !== undefined) el.size(STATUS_WIDTH).flex_none();
    if (tip) el.tooltip(tip);
    return el;
  }

  // Compact Liquid Glass status rollup badge for collapsed Spaces & Machines.
  rollupPill(summary, id, t, look, reduced, material = null) {
    if (!summary || !(summary.count > 0)) return null;
    const { count, status } = summary;
    const { dark, contrast } = look;
    let bg, fg = t.muted, borderColor = null, icon = null;
    if (status === "blocked") {
      bg = withAlpha(t.blocked, contrast ? (dark ? "3a" : "2c") : (dark ? "28" : "20"));
      fg = t.blockedText;
      borderColor = contrast ? withAlpha(t.blocked, "99") : withAlpha(t.blocked, dark ? "44" : "3a");
      icon = svg("mods/echo-spaces/warning.svg").size(10).flex_none().text_color(t.blocked);
    } else if (status === "done") {
      bg = withAlpha(t.done, contrast ? (dark ? "38" : "2a") : (dark ? "26" : "1e"));
      fg = t.doneText;
      borderColor = contrast ? withAlpha(t.done, "99") : withAlpha(t.done, dark ? "44" : "3a");
      icon = div().size(6).rounded(3).flex_none().bg(t.done);
    } else {
      bg = (material ?? glassMaterial(t, look)).badge;
      if (status === "working") {
        fg = t.foreground;
        icon = activityIndicator(t, reduced).size(9).flex_none();
      }
    }
    // Keep the luminous Machine fill from washing out small status labels.
    if (dark && borderColor) bg = compositeHex(bg, t.surface);
    const pill = h_flex().id(id).h(17).px(5.5).gap(4).flex_none().rounded(8.5)
      .items_center().justify_center().bg(bg).text_size(10).font_semibold().text_color(fg)
      .tooltip(`${count} agent${count === 1 ? "" : "s"} · ${statusLabel[status] ?? "Idle"}`);
    if (borderColor) pill.border_1().border_color(borderColor);
    if (icon) pill.child(icon);
    return pill.child(String(count));
  }

  pointerDown(host, focusKey, focus, cx) {
    if (this.closed || !focus || this.pointerFocusKey === focusKey) return;
    if (host) host.keyboardFocus = false;
    this.pointerFocusKey = focusKey;
    cx.notify();
  }

  keyboardDown(host, cx) {
    const suppressed = host?.keyboardFocus === false || this.pointerFocusKey != null;
    if (host) host.keyboardFocus = true;
    this.pointerFocusKey = null;
    if (suppressed) cx.notify();
  }

  clearRadarHover(cx) {
    const radarFocus = this.hoveredFocusKey?.startsWith("radar:");
    if (this.hoveredRadar == null && !radarFocus) return;
    this.hoveredRadar = null;
    if (radarFocus) this.hoveredFocusKey = null;
    cx?.notify?.();
  }

  renderRadar(snapshot, t, frame, host, cx, activeSpaceId = null, material = null) {
    const items = snapshot.radarItems;
    if (!items?.length) return null;
    const scrolls = items.length > RADAR_VISIBLE_ROWS;
    const { look, dark, active: winActive, reduced } = frame;
    const rim = look.contrast ? (dark ? "#ffffff59" : t.border) : (dark ? "#ffffff16" : "#00000010");
    const card = v_flex().id("sidebar-radar").relative().ml(OUTER_LEFT).mr(OUTER_RIGHT).mb(6)
      .px(GROUP_PAD).pt(6).pb(GROUP_PAD).gap(2).flex_none().rounded(GROUP_RADIUS).overflow_hidden()
      .bg((material ?? glassMaterial(t, look)).track).border_1().border_color(rim)
      .on_hover((over, c) => {
        if (this.closed || over) return;
        clearScrollHover(this, "sidebar-radar-rows");
        this.clearRadarHover(c);
      });

    card.child(h_flex().id("sidebar-radar-header").h(16).px(5).flex_none().items_center().justify_between()
      .child(div().text_size(10).font_semibold().text_color(t.muted).child("Pinned"))
      .child(div().text_size(10).text_color(t.dim).child(String(items.length))));

    const rowsEl = v_flex().id("sidebar-radar-rows").gap(1).flex_none();
    if (scrolls) {
      rowsEl.max_h(RADAR_VISIBLE_ROWS * RADAR_ROW_HEIGHT + (RADAR_VISIBLE_ROWS - 1)).overflow_y_scroll();
      if (this.radarScroll) rowsEl.track_scroll(this.radarScroll);
      rowsEl.on_scroll_wheel((event, c) => {
        if (this.closed || !event?.delta?.y) return;
        this.lastWheelAt = Date.now();
        this.clearRadarHover(c);
      });
    }

    for (const item of items) {
      const selected = item.address === snapshot.shown && (!activeSpaceId || !item.space || item.space === activeSpaceId);
      const focusKey = `radar:${item.address}`;
      const focus = this.rowFocus?.get(focusKey);
      const borderInset = focus ? 2 : 0;
      const suppressFocus = this.hoveredFocusKey === focusKey || this.pointerFocusKey === focusKey;
      const showUnpin = item.pinned && this.hoveredRadar === item.address;
      const machine = item.address.includes("/") ? item.address.split("/")[0] : null;
      const pinButton = showUnpin ? div().flex_none().size(18).flex().items_center().justify_center().rounded(9)
        .text_color(t.dim).id(`radar-pin-${item.address}`).role("button").accessibility_label("Unpin Agent")
        .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Unpin")
        .on_mouse_down("left", (_e, c) => { if (!this.closed) c.stop_propagation(); })
        .on_mouse_up("left", (_e, c) => { if (!this.closed) c.stop_propagation(); })
        .on_click((_e, c) => {
          if (this.closed || sidebarBlocked()) return;
          c?.stop_propagation?.();
          this.restorePaneFocus();
          run("terminal.pin", { terminal: item.address, pinned: false });
          this.hoveredRadar = null;
          this.hoveredFocusKey = null;
          c.notify();
        })
        .child(svg("mods/echo-icons/ui/pin-off.svg").size(12)) : null;

      const activate = (_e, c) => {
        if (this.closed) return;
        const isDeepSub = Boolean(item.ownerAddress && item.address !== item.ownerAddress
          && (snapshot.trees.get(item.ownerAddress) ?? []).some(child => child.t.address === item.address && child.depth > 2));
        host?.unfoldForAgent?.(item.space, item.ownerAddress, item.address, isDeepSub);
        notifyToastVisit({ terminal: item.address, pane: item.pane, tab: item.tab, space: item.space });
        if (item.isSub && !this.listed.has(item.address)) {
          if (item.space) selectWithInspector(item.space);
          openAgentPeek(item.address);
        } else if (item.pane) {
          selectWithInspector(item.space, "pane.focus", { pane: item.pane });
        } else {
          selectWithInspector(item.space, "pane.focus", { terminal: item.address });
        }
        (c ?? cx)?.notify?.();
      };

      const row = h_flex().id(`radar-${item.address}`).relative()
        .h(RADAR_ROW_HEIGHT).pl(PILL_ICON_PAD - borderInset).pr(ROW_RIGHT_PAD - borderInset).gap(6)
        .flex_none().items_center().text_size(11.5).cursor_pointer()
        .role("button").aria_selected(selected).accessibility_label(item.title);
      if (!focus) row.rounded(PILL_RADIUS);
      if (focus) {
        focusHalo(row.track_focus(focus).tab_stop(true), t, PILL_RADIUS, {
          showFocus: Boolean(host?.keyboardFocus) || !suppressFocus, dark, active: winActive,
          color: contrastSafeFocusColor(t, look),
        });
      }
      if (selected) {
        row.bg(dark ? "#ffffff16" : "#ffffffaa");
      } else {
        row.hover(s => s.bg(t.hover));
      }
      const onHover = (over, c) => {
        if (this.closed || sidebarBlocked()) return;
        const nextKey = over ? focusKey : this.hoveredFocusKey === focusKey ? null : this.hoveredFocusKey;
        const nextRadar = over ? item.address : this.hoveredRadar === item.address ? null : this.hoveredRadar;
        if (nextKey === this.hoveredFocusKey && nextRadar === this.hoveredRadar) return;
        this.hoveredFocusKey = nextKey;
        this.hoveredRadar = nextRadar;
        c?.notify?.();
      };
      row.active(s => s.bg(t.selected))
        .on_hover(scrolls ? scrollHover(this, "sidebar-radar-rows", focusKey, onHover, false, null, () => sidebarBlocked()) : onHover)
        .on_mouse_down("left", (_e, c) => this.pointerDown(host, focusKey, focus, c))
        .on_key_down((e, c) => {
          if (this.closed) return;
          this.keyboardDown(host, c);
          if (scrolls) clearScrollHover(this, "sidebar-radar-rows");
          const key = e.keystroke ?? e.key;
          if ((key === "enter" || key === "space") && !e.is_held) {
            c?.stop_propagation?.();
            activate(e, c);
          }
        })
        .on_click(activate)
        .child(div().size(15).flex_none().flex().items_center().justify_center()
          .child(this.glyph(item.terminal, t, 14, undefined, winActive)))
        .child(div().flex_1().min_w(44).truncate()
          .text_color(selected ? t.foreground : t.muted)
          .child(item.title));

      if (machine) {
        row.child(div().flex_initial().min_w(0).max_w(46).truncate().text_size(10).text_color(t.dim).child(machine));
      }
      row.child(this.trailing(t, item.status, item.since, snapshot.now, item.agent.status, pinButton,
        `radar-${item.address}`, true, null, reduced));
      rowsEl.child(row);
    }

    return card.child(rowsEl);
  }

  foldControl(a, subs, childStatus, folded, t, winActive, live, compact = false) {
    const color = t[childStatus] ?? t.dim, open = !folded;
    const id = `fold-${a.address}`;
    const hint = open ? "Hide sub-agents" : "Show sub-agents";
    const control = h_flex().h(20).px(3).gap(3).flex_none().items_center().rounded(8)
      .text_size(10).text_color(t.muted);
    if (live) {
      control.id(id).role("button").accessibility_label(open ? "Hide Sub-Agents" : `Show ${subs.length} Sub-Agents`)
        .cursor_pointer()
        .on_mouse_down("left", (_event, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          this.hints.press(id, cx);
        })
        .on_mouse_up("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
        .hover(style => style.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          this.restorePaneFocus();
          this.hints.press(id, cx);
          if (!this.folded.delete(a.address)) this.folded.add(a.address);
          cx.notify();
        });
    }
    if (!open && !compact) {
      const icons = [...subs.filter(child => child.depth === 1), ...subs.filter(child => child.depth > 1)].slice(0, 3);
      const summary = h_flex().relative().w(16 + (icons.length - 1) * 9).h(16).flex_none();
      for (const [index, child] of icons.entries()) {
        summary.child(div().absolute().left(index * 9).size(16).rounded(8).bg(t.raised).border_1().border_color(color)
          .flex().items_center().justify_center().child(this.glyph(child.t, t, 10, color, winActive)));
      }
      control.child(summary);
    }
    if (!open) control.child(div().text_color(color).child(`+${subs.length}`));
    control.child(svg(`mods/echo-icons/ui/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none());
    return live ? this.hints.attach(control, id, hint) : control;
  }

  activateAgent(a) {
    notifyToastVisit({ terminal: a.address, pane: a.pane, tab: a.tab, space: a.space });
    selectWithInspector(a.space, "pane.focus", { pane: a.pane });
  }

  activateSubagent(terminal, space) {
    const listedPane = this.listed.has(terminal.address)
      ? panes().find(p => p.terminal === terminal.address) : null;
    notifyToastVisit({
      terminal: terminal.address,
      pane: listedPane?.pane ?? null,
      tab: listedPane?.tab ?? null,
      space,
    });
    if (this.listed.has(terminal.address)) selectWithInspector(space, "pane.focus", { terminal: terminal.address });
    else {
      selectWithInspector(space);
      openAgentPeek(terminal.address);
    }
  }

  renderAgentRow(entry, t, frame, host, { live = true, activeSpaceId, inlineSelection = false, compact = false, inDraggedSpace = false } = {}) {
    const { a, rowTitle, status, since, now, subs, childStatus, folded, selected, depth, height } = entry;
    const { look: rowLook, dark, active: winActive, reduced } = frame;
    const pillLeft = pillLeftForDepth(depth);
    const isSelected = live && selected;
    const showPin = live && this.hovered === a.address;
    const focusKey = `ag:${a.address}`;
    const focus = live ? this.rowFocus?.get(focusKey) : null;
    const borderInset = focus ? 2 : 0;
    const suppressFocus = this.hoveredFocusKey === focusKey || this.pointerFocusKey === focusKey;
    const pic = this.glyph(a, t, 15, undefined, winActive);
    const idle = a.status === "idle" && !isSelected;
    const isPinned = Boolean(a.pinned);
    let pinFade = null;
    if (live) {
      pinFade = this.pinFades?.get(a.address) ?? null;
      if (!pinFade && showPin) {
        this.pinFades ??= new Map();
        pinFade = new Crossfade();
        pinFade.scope = a.address;
        pinFade.value = false;
        this.pinFades.set(a.address, pinFade);
      }
    }
    const pin = showPin ? div().flex_none().size(18).flex().items_center().justify_center().rounded(9)
      .text_color(t.dim)
      .id(`pin-${a.address}`).role("button").accessibility_label(isPinned ? "Unpin Agent" : "Pin Agent")
      .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(isPinned ? "Unpin" : "Pin to the top")
      .on_mouse_down("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
      .on_mouse_up("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
      .on_click((_e, cx) => {
        if (this.closed || sidebarBlocked()) return;
        cx?.stop_propagation?.();
        this.restorePaneFocus();
        run("terminal.pin", { terminal: a.address, pinned: !isPinned });
        cx.notify();
      })
      .child(svg(`mods/echo-icons/ui/${isPinned ? "pin-off" : "pin"}.svg`).size(12.5)) : null;

    const row = h_flex()
      .id(`ag-${live ? "" : "departing-"}${a.address}`)
      .ml(pillLeft).mr(GROUP_PAD).pl(PILL_ICON_PAD - borderInset).pr(ROW_RIGHT_PAD - borderInset)
      .h(height).flex_none().relative().items_center().gap(5).text_size(12.5);
    if (!focus) row.rounded(PILL_RADIUS);
    if (inDraggedSpace) row.bg(dark ? "#ffffff0e" : "#0000000a");
    if (live) {
      const activate = () => {
        if (this.closed) return;
        this.activateAgent(a);
      };
      row.cursor_pointer().role("button").aria_selected(isSelected).accessibility_label(rowTitle);
      if (focus) {
        focusHalo(row.track_focus(focus).tab_stop(true), t, PILL_RADIUS, {
          showFocus: Boolean(host?.keyboardFocus) || !suppressFocus, dark, active: winActive,
          color: contrastSafeFocusColor(t, rowLook),
        });
      }
      if (!isSelected && host?.pressed === null && !inDraggedSpace) {
        row.hover(s => s.bg(t.hover)).active(s => s.bg(t.selected));
      }
      row
        .on_hover(scrollHover(host, "glass-spaces-list", focusKey, (on, cx) => {
          if (this.closed || host?.closed || host?.reveal?.deferHover(focusKey, on)) return;
          const nextKey = on ? focusKey : this.hoveredFocusKey === focusKey ? null : this.hoveredFocusKey;
          const focusDirty = nextKey !== this.hoveredFocusKey;
          this.hoveredFocusKey = nextKey;
          if (host?.updateInspectorHover) host.updateInspectorHover(a.space, on, cx, a.space === activeSpaceId);
          else host?.inspectorHover?.update(a.space, on, cx, a.space === activeSpaceId);
          const next = on ? a.address : this.hovered === a.address ? null : this.hovered;
          if (this.hovered === next && !focusDirty) return;
          this.hovered = next;
          cx?.notify?.();
        }, false, null, () => sidebarBlocked()))
        .on_mouse_down("left", (_e, cx) => this.pointerDown(host, focusKey, focus, cx))
        .on_key_down((e, cx) => {
          if (this.closed) return;
          this.keyboardDown(host, cx);
          clearScrollHover(host);
          const key = (e?.keystroke ?? e?.key ?? "").toLowerCase().replace(/^arrow/, "");
          if (subs.length && (key === "left" || key === "right")) {
            cx.stop_propagation();
            if (folded === (key === "left")) return;
            if (folded) this.folded.delete(a.address);
            else this.folded.add(a.address);
            cx.notify();
          } else if ((key === "enter" || key === "space") && !e.is_held) {
            cx?.stop_propagation?.();
            activate();
          }
        })
        .on_click(activate);
    }
    if (isSelected && inlineSelection) row.child(rowSelection(rowLook, PILL_RADIUS, borderInset));
    row
      .child(div().size(16).flex_none().flex().items_center().justify_center().child(pic))
      .child(div().flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(rowTitle));
    if (subs.length > 0) row.child(this.foldControl(a, subs, childStatus, folded, t, winActive, live, compact));
    row.child(this.trailing(t, status, since, now, a.status, pin, live ? a.address : null, live, pinFade, reduced));
    return row;
  }

  renderSubagentRow(entry, t, frame, host, { live = true, activeSpaceId, inlineSelection = false, seenSubs = null, inDraggedSpace = false } = {}) {
    const { terminal, depth, status, since, now, selected, space, owner } = entry;
    const { look: rowLook, dark, active: winActive, reduced } = frame;
    const pillLeft = pillLeftForDepth(depth);
    const isSelected = live && selected;
    const duplicate = Boolean(live && seenSubs?.has(terminal.address));
    if (live && seenSubs) seenSubs.add(terminal.address);
    const idSuffix = duplicate && owner ? `${owner}-${terminal.address}` : terminal.address;
    const name = subagentName(terminal);
    const focusKey = `sub:${terminal.address}`;
    const focus = live && !duplicate ? this.rowFocus?.get(focusKey) : null;
    const borderInset = focus ? 2 : 0;
    const suppressFocus = this.hoveredFocusKey === focusKey || this.pointerFocusKey === focusKey;

    const row = h_flex()
      .id(`sub-${live ? "" : "departing-"}${idSuffix}`)
      .relative()
      .ml(pillLeft).mr(GROUP_PAD).pl(PILL_ICON_PAD - borderInset).pr(ROW_RIGHT_PAD - borderInset).gap(4)
      .h(SUBAGENT_HEIGHT).flex_none().items_center().text_size(11.5);
    if (!focus) row.rounded(PILL_RADIUS);
    if (inDraggedSpace) row.bg(dark ? "#ffffff0e" : "#0000000a");
    if (live) {
      const activate = () => {
        if (this.closed) return;
        this.activateSubagent(terminal, space);
      };
      row.role("button").aria_selected(isSelected).accessibility_label(name).cursor_pointer();
      if (focus) {
        focusHalo(row.track_focus(focus).tab_stop(true), t, PILL_RADIUS, {
          showFocus: Boolean(host?.keyboardFocus) || !suppressFocus, dark, active: winActive,
          color: contrastSafeFocusColor(t, rowLook),
        });
      }
      if (!isSelected && host?.pressed === null && !inDraggedSpace) {
        row.hover(s => s.bg(t.hover)).active(s => s.bg(t.selected));
      }
      row
        .on_hover(scrollHover(host, "glass-spaces-list", focusKey, (hovered, cx) => {
          if (this.closed || host?.closed || host?.reveal?.deferHover(focusKey, hovered)) return;
          if (host?.updateInspectorHover) host.updateInspectorHover(space, hovered, cx, space === activeSpaceId);
          else host?.inspectorHover?.update(space, hovered, cx, space === activeSpaceId);
          if (!focus && space === activeSpaceId && this.hoveredFocusKey !== focusKey) return;
          const next = hovered ? focusKey : this.hoveredFocusKey === focusKey ? null : this.hoveredFocusKey;
          if (next !== this.hoveredFocusKey) {
            this.hoveredFocusKey = next;
            cx?.notify?.();
          }
        }, false, null, () => sidebarBlocked()))
        .on_mouse_down("left", (_e, cx) => this.pointerDown(host, focusKey, focus, cx))
        .on_key_down((e, cx) => {
          if (this.closed) return;
          this.keyboardDown(host, cx);
          clearScrollHover(host);
          const key = e.keystroke ?? e.key;
          if ((key === "enter" || key === "space") && !e.is_held) {
            cx?.stop_propagation?.();
            activate();
          }
        })
        .on_click(activate);
    }
    if (isSelected && inlineSelection) row.child(rowSelection(rowLook, PILL_RADIUS, borderInset));
    return row
      .child(div().size(16).flex_none().flex().items_center().justify_center()
        .child(this.glyph(terminal, t, 13.5, undefined, winActive)))
      .child(div().flex_1().min_w(0).truncate().text_color(isSelected ? t.foreground : t.muted).child(name))
      .child(this.trailing(t, status, since, now, status, null, live && !duplicate ? `child-${terminal.address}` : null, live, null, reduced));
  }

  renderMoreRow(ownerAddress, label, depth, t, live = true, host = null, activeSpaceId = null, ownerSpace = null, frame = null) {
    const pillLeft = pillLeftForDepth(depth);
    const moreKey = `more:${ownerAddress}`;
    const focus = live ? this.rowFocus?.get(moreKey) : null;
    const borderInset = focus ? 2 : 0;
    const el = h_flex().h(SUBAGENT_HEIGHT).flex_none()
      .ml(pillLeft).mr(GROUP_PAD).pl(PILL_ICON_PAD - borderInset).pr(ROW_RIGHT_PAD - borderInset)
      .items_center().text_size(11).text_color(t.muted).child(label);
    if (!focus) el.rounded(PILL_RADIUS);
    if (!live) return el;

    const suppressFocus = this.hoveredFocusKey === moreKey || this.pointerFocusKey === moreKey;
    const rowLook = frame?.look;
    if (focus) {
      focusHalo(el.track_focus(focus).tab_stop(true), t, PILL_RADIUS, {
        showFocus: Boolean(host?.keyboardFocus) || !suppressFocus,
        dark: frame?.dark, active: frame?.active,
        color: contrastSafeFocusColor(t, rowLook),
      });
    } else {
      el.tab_stop(true);
    }
    const toggle = (_e, cx) => {
      if (this.closed) return;
      this.restorePaneFocus();
      if (!this.deepFamilies.delete(ownerAddress)) this.deepFamilies.add(ownerAddress);
      cx.notify();
    };
    return el.id(`family-more-${ownerAddress}`).role("button").accessibility_label(label).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => this.pointerDown(host, moreKey, focus, cx))
      .on_hover(scrollHover(host, "glass-spaces-list", moreKey, (on, cx) => {
        if (this.closed || host?.closed || host?.reveal?.deferHover(moreKey, on)) return;
        if (ownerSpace != null) {
          if (host?.updateInspectorHover) host.updateInspectorHover(ownerSpace, on, cx, ownerSpace === activeSpaceId);
          else host?.inspectorHover?.update(ownerSpace, on, cx, ownerSpace === activeSpaceId);
        }
        const next = on ? moreKey : this.hoveredFocusKey === moreKey ? null : this.hoveredFocusKey;
        if (next === this.hoveredFocusKey) return;
        this.hoveredFocusKey = next;
        cx?.notify?.();
      }, false, null, () => sidebarBlocked()))
      .on_key_down((e, cx) => {
        if (this.closed) return;
        this.keyboardDown(host, cx);
        clearScrollHover(host);
        const key = e.keystroke ?? e.key;
        if ((key === "enter" || key === "space") && !e.is_held) {
          cx.stop_propagation();
          toggle(e, cx);
        }
      })
      .on_click(toggle);
  }
}
