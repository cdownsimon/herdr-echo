// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// Unified workspace sidebar: Machine -> Space -> Agents -> Subagents in a single
// scrollable Liquid Glass tree, with highlighted Machine headers,
// same-level Machine/Space alignment, straight vertical indent guides, a single
// gliding selection lens, and a Pinned Radar card at the top.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle, Scrollbar } from "gpui-base";
import {
  agents, appHome, checking, focused, nextCommand, props, readTextFile, spaces,
  machines, panes, run, openOverlay, shared, setShared, watchFolder, window as appWindow,
} from "herdr";
import {
  activeWindow, classifyGitCheckout, withAlpha, afterRender, windowVisible, visibleExec, visibleHc,
  avatarMaterial, Crossfade, crystalPill, directoryMissing, ENTER_MS, EXIT_MS, focusHalo, focusMainPane, glassLook,
  glassMaterial, GlassTransition, hierarchyFill, isScrollThumbActive, menuInset, palette, pillScrollbar,
  radius, recessedTrack, reduceMotion, RefreshRows, runTerminal, safeZoom, travelSpring, SidebarSurface,
  sidebarBlocked, sidebarMotionKey, stopScrollThumbs, trackScrollThumb, WORKTREE_PARENTS,
  ScrollEdges, scrollDistance, scrollToItem, clearScrollHover, scrollHover, scrollBottomInset, scrollCornerInset, scrollSideInset,
  scrollTopInset, setScrollbarHover, selectWithInspector, SpaceHover, spaceLens, springMotion, renderLook,
} from "./hig-ui.js";

import AgentsList, {
  AGENT_HEIGHT, WORKTREE_AGENT_HEIGHT, SUBAGENT_HEIGHT, ROW_RIGHT_PAD, PILL_ICON_PAD,
  GROUP_PAD, PILL_RADIUS, GROUP_RADIUS, ROW_GAP, OUTER_LEFT, OUTER_RIGHT, contrastSafeFocusColor,
  kidStatus, paintGlassDome, pillLeftForDepth, guideXForDepth,
} from "./agents-list.js";
import { focusedAgent, resizingRows, SmoothReveal } from "./smooth-reveal.js";

function showMenu(target, git) {
  const rows = git === undefined || git === "linked" ? 6 : git === "main" ? 5 : 3;
  return openOverlay({
    mod: "echo-menu", kind: "popup", frame: "none", width: 220,
    height: 2 * menuInset + rows * 30 + 9,
    props: { tab: "space", target, ...(git === undefined ? {} : { git }) },
  });
}

function spacesByTab(sp) {
  const byTab = new Map();
  for (const space of sp) for (const tab of space.tabs ?? []) byTab.set(tab.id, space);
  return byTab;
}

// The focused pane with a live folder wins, else the first pane in the host's pane order.
function foldersBySpace(spaceOf, ps) {
  const folders = new Map();
  for (const pane of ps) {
    const space = spaceOf.get(pane.tab);
    if (!space || !pane.cwd) continue;
    if (pane.focused || !folders.has(space.id)) folders.set(space.id, pane.cwd);
  }
  return folders;
}

const INTER_GROUP_GAP = 6;
const TOP_INSET = 4;
const BOTTOM_INSET = 8;
const MACHINE_HEIGHT = 28;
const SPACE_HEIGHT = 31;
const WORKTREE_HEIGHT = 28;
const LENS_SPRING = { response: 170, damping: 0.94 };
const groupGap = (row, hasPreceding = true) =>
  ((row.kind === "space" && !row.worktree) || (row.kind === "machine" && hasPreceding)) ? INTER_GROUP_GAP : 0;
const rowHeight = ({ tree }) => (tree ? WORKTREE_HEIGHT : SPACE_HEIGHT);
const DRAG_THRESHOLD = 6;
const NEIGHBOR_SPRING = { response: 220, damping: 0.85 };
const FILTERS = [
  { id: "all", label: "All", icon: "grid", width: 56, text: 20 },
  { id: "working", label: "Running", icon: "pulse", width: 98, text: 51,
    ink: "working", dark: "#303136", light: "#f1f1f3", empty: "No agents running" },
  { id: "blocked", label: "Needs You", icon: "warning", width: 110, text: 65,
    ink: "ansi3", dark: "#42321b", light: "#fff8e9", empty: "No agents need you" },
  { id: "done", label: "Done", icon: "done", width: 80, text: 35,
    ink: "ansi2", dark: "#193a2c", light: "#f2fff5", empty: "No finished agents" },
];
const FILTER_KEY = "echo-spaces.filter";
const SEGMENT_SPRING = { response: 230, damping: 1.0 };
const SCRUB_SPRING = { response: 90, damping: 0.98 };
const LIFT_SPRING = { response: 170, damping: 0.84 };
const FOLDED_SPACES_KEY = "echo-spaces.spaces.folded";

function insideBounds(pos, bounds) {
  return Boolean(pos && bounds
    && pos.x >= bounds.x && pos.x <= bounds.x + bounds.width
    && pos.y >= bounds.y && pos.y <= bounds.y + bounds.height);
}

function sameIds(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameRecord(a, b) {
  const keysA = Object.keys(a), keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function gitSignature(g) {
  return g ? `${g.name ?? ""}\0${g.branch ?? ""}\0${g.ahead ?? 0}\0${g.behind ?? 0}\0${g.linked ? 1 : 0}` : "";
}

const SPACE_ORDER = "echo.space-order";

function dragPlan(rows, from, over) {
  const source = rows.find(row => row.w.id === from);
  const target = rows.find(row => row.w.id === over);
  if (!source || !target || (source.w.machine ?? null) !== (target.w.machine ?? null)) return null;
  if (source.parent && source.parent !== target.parent) return null;
  const root = source.parent ? over : target.parent ?? over;
  if (root === from) return null;
  const moving = rows.filter(row => row.w.id === from || row.parent === from).map(row => row.w.id);
  const targetBlock = rows.filter(row => row.w.id === root || row.parent === root);
  const after = rows.indexOf(source) < rows.indexOf(targetBlock[0]);
  return { moving, anchor: (after ? targetBlock.at(-1) : targetBlock[0]).w.id, after };
}

// Apply exactly the same insertion to native indices and to the row preview.
function moveBlock(order, plan, dispatch) {
  let anchor = plan.anchor;
  for (const id of plan.moving) {
    const from = order.indexOf(id);
    order.splice(from, 1);
    const to = order.indexOf(anchor) + Number(plan.after);
    order.splice(to, 0, id);
    if (from !== to) dispatch?.(id, to + 1);
    if (plan.after) anchor = id;
  }
  return order;
}

// Authentic Liquid Glass row-only highlight painted on every Machine header.
// Uses luminous frosted white glass on dark themes (and crisp elevated white glass on light themes)
// so every Machine header stands out clearly above the sidebar across all 18 themes,
// Reduce Transparency, Increase Contrast, and inactive windows.
function paintMachineRowPill(base, t, look, corner, _m, { focused = true, connected = true } = {}) {
  const { dark, active, contrast, solid } = look;
  if (!connected || !active) {
    const rim = contrast ? (dark ? "#ffffff59" : (look.border ?? t.border)) : (dark ? "#ffffff1a" : "#00000016");
    return base.bg(dark ? "#ffffff0d" : "#0000000b").border_1().border_color(rim);
  }
  if (!focused) {
    if (contrast) {
      return base.bg(dark ? "#ffffff24" : "#ffffffd6")
        .border_1().border_color(dark ? "#ffffff66" : (look.border ?? t.border));
    }
    if (solid) {
      return base.bg(dark ? "#ffffff1c" : "#ffffffb8")
        .border_1().border_color(dark ? "#ffffff3d" : "#0000001c");
    }
    base.bg(dark ? "#ffffff16" : "#ffffff94")
      .border_1().border_color(dark ? "#ffffff33" : "#00000014");
    return paintGlassDome(base, look, corner, dark ? "#ffffff10" : "#ffffff4a");
  }
  if (contrast) {
    return base.bg(dark ? "#ffffff33" : "#ffffff")
      .border_1().border_color(dark ? "#ffffff99" : (look.border ?? t.border));
  }
  if (solid) {
    return base.bg(dark ? "#ffffff2b" : "#ffffffeb")
      .border_1().border_color(dark ? "#ffffff5c" : "#00000024");
  }
  base.bg(dark ? "#ffffff26" : "#ffffffe0")
    .border_1().border_color(dark ? "#ffffff52" : "#0000001c");
  return paintGlassDome(base, look, corner, dark ? "#ffffff1c" : "#ffffff66");
}

// G1 · Frosted Liquid Glass card wrapping the active Space + its visible Agents, Subagents, and Worktrees.
// Uses theme-adaptive foreground tinting so warm dark themes (e.g. Ember), Light themes, Reduce Transparency,
// Increase Contrast, and inactive windows all harmonize with the sidebar surface and curved-wedge glass domes.
function paintSpaceGroupCard(base, t, look, corner) {
  const { dark, active, contrast, solid, sculpted } = look;
  const fg = dark ? t.foreground : "#ffffff";
  if (!active) {
    const bg = dark ? withAlpha(fg, contrast ? "0e" : "08") : (contrast ? "#ffffff96" : "#ffffff4c");
    const rim = contrast ? (dark ? "#ffffff44" : (look.border ?? t.border)) : (dark ? "#ffffff12" : "#0000000e");
    return base.bg(bg).border_1().border_color(rim);
  }
  if (contrast) {
    const bg = dark ? withAlpha(fg, "12") : "#ffffffc4";
    const rim = dark ? "#ffffff52" : (look.border ?? t.border);
    return base.bg(bg).border_1().border_color(rim);
  }
  if (solid) {
    const bg = dark ? withAlpha(fg, "10") : "#ffffffad";
    const rim = dark ? "#ffffff22" : "#00000016";
    return base.bg(bg).border_1().border_color(rim);
  }
  const bg = dark ? withAlpha(fg, "0d") : "#ffffff68";
  const rim = dark ? withAlpha(fg, "1c") : "#00000012";
  const el = base.bg(bg).border_1().border_color(rim);
  if (sculpted) paintGlassDome(el, look, corner, dark ? withAlpha(fg, "0c") : "#ffffff44");
  return el;
}

// M1 · Whisper-soft Concentric Ghost preview wrapping an inactive expanded Space group on hover.
function paintSpaceGroupHover(base, t, look) {
  const { dark, contrast, solid } = look;
  const fg = dark ? t.foreground : "#ffffff";
  const bg = contrast
    ? (dark ? withAlpha(fg, "0f") : "#ffffff96")
    : solid
      ? (dark ? withAlpha(fg, "0c") : "#ffffff82")
      : (dark ? withAlpha(fg, "0a") : "#ffffff48");
  const rim = contrast
    ? (dark ? "#ffffff3d" : (look.border ?? t.border))
    : (dark ? withAlpha(fg, "16") : "#00000010");
  return base.bg(bg).border_1().border_color(rim);
}

// Reserve room for short Space names even when a long branch has to disappear.
const SIDE_MIN = 48;
const where = (s, folders) => JSON.stringify([s.machine ?? null, folders.get(s.id) || s.folder]);
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (up to three Git reads each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 5;

const MACHINE_OS_KEY = "echo-spaces.machines.os";
const OS_LABELS = {
  macos: "macOS", ubuntu: "Ubuntu", debian: "Debian", arch: "Arch Linux", fedora: "Fedora",
  nixos: "NixOS", linux: "Linux", windows: "Windows", unknown: "Remote",
};
const OS_ALIASES = {
  darwin: "macos", win32: "windows", raspbian: "debian", kali: "debian", manjaro: "arch",
  endeavouros: "arch", cachyos: "arch", rhel: "fedora", centos: "fedora", rocky: "fedora", almalinux: "fedora",
};

export function normalizeMachineOs(raw, pretty) {
  const id = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const os = /^(?:mingw|msys|cygwin|(?:microsoft )?windows\b)/.test(id) ? "windows"
    : Object.hasOwn(OS_ALIASES, id) ? OS_ALIASES[id] : Object.hasOwn(OS_LABELS, id) ? id : "unknown";
  const label = ["macos", "windows", "unknown"].includes(os) ? OS_LABELS[os] : pretty?.trim() || OS_LABELS[os];
  return { os, label };
}

export function parseMachineOs(stdout) {
  const [kernel, id, pretty] = stdout.trim().split(/\r?\n/);
  const base = normalizeMachineOs(kernel);
  if (base.os !== "linux") return base;
  const distro = normalizeMachineOs(id, pretty);
  return distro.os === "unknown" ? normalizeMachineOs("linux", pretty) : distro;
}

function advertisedOs(machine) {
  const candidates = [machine?.os, machine?.platform, machine?.distro].map(raw => normalizeMachineOs(raw));
  return candidates.find(info => info.os !== "unknown" && info.os !== "linux")
    ?? candidates.find(info => info.os === "linux");
}

function loadMachineOs() {
  try {
    const data = JSON.parse(localStorage.getItem(MACHINE_OS_KEY));
    if (!data || typeof data !== "object" || Array.isArray(data)) return new Map();
    return new Map(Object.entries(data).filter(([, info]) => info && typeof info.os === "string" && Object.hasOwn(OS_LABELS, info.os)
      && typeof info.label === "string" && info.label.trim()
      && (info.machineId === null || typeof info.machineId === "string")));
  } catch { return new Map(); }
}

const sameOs = (a, b) => a.os === b.os && a.label === b.label;
const interruptedProbe = message => /timed?\s*out|timeout|cancel(?:l?ed|lation)|abort|unreachable|not connected/i.test(message);

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find(d => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map(d => d.value);
}

export default class Spaces extends View {
  init(_props, cx) {
    this.closed = false;
    this.navigationOnly = (props() ?? _props)?.role === "navigation";
    if (this.navigationOnly) {
      if (!checking()) cx.spawn(async () => {
        for (;;) {
          const command = await nextCommand();
          if (this.closed) return;
          if (shared("layout") === "echo") this.navigate(command);
        }
      });
      return;
    }
    this.agentsList = new AgentsList();
    this.sidebarSurface = new SidebarSurface();
    this.material = new GlassTransition();
    this.loginFeedback = new Map();
    this.edges = new ScrollEdges({ topInset: TOP_INSET, bottomInset: BOTTOM_INSET });
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.readingFolders = new Set();
    this.watchTimers = new Map();
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map(s => s.id));
    this.keyboardModality = false;
    this.filterFocus = Object.fromEntries(FILTERS.map(({ id }) => [id, cx?.focus_handle?.()]));
    this.searchFocus = cx?.focus_handle?.();
    this.resetFocus = cx?.focus_handle?.();
    this.search = InputState.new({ placeholder: "Search" });
    this.search.on("change", (_e, c) => { if (!this.closed) c.notify(); });
    this.search.on("submit", () => {
      if (this.closed || !this.firstMatch || sidebarBlocked()
          || this.filterKey !== this.activeFilter() + ":" + this.search.value().trim().toLowerCase()) return;
      const { kind, data } = this.firstMatch;
      if (kind === "agent") this.agentsList.activateAgent(data.a);
      else if (kind === "subagent") this.agentsList.activateSubagent(data.terminal, data.space);
      else selectWithInspector(data.w.id);
    });
    for (const event of ["focus", "blur"]) this.search.on(event, (_e, c) => {
      if (this.closed) return;
      this.searchFocused = event === "focus";
      c.notify();
    });
    this.inspectorHover = new SpaceHover();
    this.hoveredSlotKey = null;
    this.rowFocus = new Map();
    this.syncRowFocus(spaces(), cx);
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.dragAnchor = null;
    this.dragTargets = null;
    this.hoveredSpace = null;
    this.pointerFocusSpace = null;
    this.lastOrigTops = new Map();
    this.scroll = ScrollHandle.new();
    this.reveal = new SmoothReveal({ scrollId: "glass-spaces-list", targetId: "space-target", progressId: "space-progress", targetIndex: 0 });
    this.lastCheckNewAt = Date.now();
    this.hasRendered = false;
    this.activeAt = -1;
    this.machines = [];
    this.machineOs = loadMachineOs();
    this.probingOs = new Set();
    this.probedOs = new Map();
    this.hoveredMachineRow = null;
    this.hoveredMachineBtn = null;
    this.activeGroupSlot = 0;
    this.groupSlotState = [null, null];
    this.activeHoverSlot = 0;
    this.hoverSlotState = [null, null];
    this.guidePoses = new Map();
    this.reconnecting = Object.create(null);
    try {
      const saved = JSON.parse(localStorage.getItem("echo-spaces.machines.reconnecting") ?? "{}");
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        for (const [name, state] of Object.entries(saved)) {
          if (state?.machine?.name === name) this.reconnecting[name] = { ...state, busy: false };
        }
      }
    } catch {}
    try {
      this.folded = new Set(JSON.parse(localStorage.getItem("echo-spaces.machines.folded") ?? "[]"));
    } catch { this.folded = new Set(); }
    try {
      const savedFoldedSpaces = JSON.parse(localStorage.getItem(FOLDED_SPACES_KEY) ?? "[]");
      this.foldedTrees = new Set(Array.isArray(savedFoldedSpaces) ? savedFoldedSpaces.filter(id => typeof id === "string") : []);
    } catch { this.foldedTrees = new Set(); }
    this.agentsList.init(_props, cx, { foldedMachines: this.folded, foldedSpaces: this.foldedTrees });
    if (checking()) return;
    let adopted = false;
    try { adopted = localStorage.getItem("echo-spaces.adopted-agent-tracking") === "true"; } catch {}
    if (!adopted) {
      cx.spawn(async cx => {
        try {
          const previous = await readTextFile(`${appHome()}/data/echo-agents/store.json`);
          if (this.closed) return;
          if (previous) this.agentsList.adoptTracking(JSON.parse(previous));
          localStorage.setItem("echo-spaces.adopted-agent-tracking", "true");
          cx.notify();
        } catch { /* Ignore unreadable historical caches. */ }
      });
    }
    this.refreshMachines(cx);
    this.machineTimer = cx.timer.every(15000, cx => {
      if (!this.closed) this.refreshMachines(cx);
    });
    this.checkTimer = cx.timer.every(250, cx => {
      if (!this.closed) this.checkNew(cx);
    });
  }

  navigate(command) {
    const index = /^select-space:([1-9])$/.exec(command);
    const direction = command.startsWith("previous-") || command === "prev-space" ? -1 : 1;
    if (index || command === "next-space" || command === "previous-space" || command === "prev-space") {
      const all = spaces();
      const byId = new Map(all.map(space => [space.id, space]));
      const order = shared(SPACE_ORDER);
      const filtered = !index && (this.activeFilter() !== "all" || Boolean(this.search?.value().trim()));
      const visible = Array.isArray(order) ? order : [];
      const ranked = filtered ? this.nextOrder?.visible ?? visible : [...visible, ...byId.keys()];
      const list = [...new Set(ranked)].map(id => byId.get(id)).filter(Boolean);
      const active = list.findIndex(space => space.active);
      const next = index ? list[Number(index[1]) - 1]
        : list[active < 0 ? direction > 0 ? 0 : list.length - 1 : (active + direction + list.length) % list.length];
      if (next) selectWithInspector(next.id);
    } else if (command === "next-agent" || command === "previous-agent") {
      const list = agents();
      if (!list.length) return;
      const byAddress = new Map(list.map(agent => [agent.address, agent]));
      const saved = shared("echo.agent-order");
      const order = Array.isArray(saved) ? saved : [];
      const ranked = [...new Set([...order, ...byAddress.keys()])].map(id => byAddress.get(id)).filter(Boolean);
      const address = focusedAgent(focused(), list);
      const active = ranked.findIndex(agent => agent.address === address);
      const next = ranked[active < 0 ? direction > 0 ? 0 : ranked.length - 1
        : (active + direction + ranked.length) % ranked.length];
      selectWithInspector(next.space, "agent.focus", { terminal: next.address });
    }
  }

  checkNew(cx) {
    if (this.closed || !windowVisible()) return;
    const now = Date.now();
    if (this.dragSettleUntil && now >= this.dragSettleUntil) {
      this.dragSettleUntil = 0;
      cx.notify();
    }
    const expired = this.reveal.expireStale(cx);
    if (!expired && now - this.lastCheckNewAt < 500
        && (this.reveal.isAutoScrolling() || this.edges.scrolling(now) || isScrollThumbActive(this, "glass-spaces-list"))) {
      return;
    }
    this.lastCheckNewAt = now;
    const sp = spaces();
    this.syncRowFocus(sp, cx);
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const previous = this.at;
    const due = this.due(now, sp, panes());
    if (due.size || this.pending.size) this.refreshGit(due, cx);
    if (expired) return;
    if (this.orderingDue(now) || sp.some(s => !this.shown.has(s.id) || (s.id in previous && previous[s.id] !== this.at[s.id]))) cx.notify();
  }

  syncRowFocus(list, cx) {
    if (list.length === this.rowFocus.size && list.every(item => this.rowFocus.has(item.id))) return;
    const ids = new Set(list.map(item => item.id));
    for (const [id, handle] of this.rowFocus) {
      if (ids.has(id)) continue;
      handle?.release?.();
      this.rowFocus.delete(id);
    }
    for (const id of ids) {
      if (!this.rowFocus.has(id)) {
        const handle = cx?.focus_handle?.();
        if (handle) this.rowFocus.set(id, handle);
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.machineTimer?.cancel?.();
    this.machineTimer = null;
    this.checkTimer?.cancel?.();
    this.checkTimer = null;
    this.inspectorHover?.clear?.();
    this.hoveredMachineBtn = null;
    this.hoveredMachineRow = null;
    this.hoveredSpace = null;
    this.hoveredSlotKey = null;
    this.activeGroupSlot = 0;
    this.groupSlotState = [null, null];
    this.activeHoverSlot = 0;
    this.hoverSlotState = [null, null];
    this.guidePoses?.clear?.();
    this.pointerFocusSpace = null;
    this.filterScrub = null;
    this.filterBoostTimer?.cancel();
    this.filterBoostTimer = null;
    this.dragAnchor = null;
    this.dragTargets = null;
    this.dragSettleUntil = 0;
    for (const fade of this.loginFeedback?.values() ?? []) fade?.clear?.();
    this.loginFeedback?.clear?.();
    this.gitTailMotion?.cancel?.();
    this.spaceRows?.cancel?.();
    this.material?.clear?.();
    for (const pending of this.watching?.values() ?? []) pending?.cancel?.();
    this.watching?.clear?.();
    for (const timer of this.watchTimers?.values() ?? []) timer.cancel();
    this.watchTimers?.clear();
    this.dropPreview?.timer.cancel();
    this.reveal?.close?.();
    stopScrollThumbs(this);
    this.scroll?.release?.();
    for (const handle of this.rowFocus?.values() ?? []) handle?.release?.();
    this.rowFocus?.clear?.();
    for (const handle of Object.values(this.filterFocus ?? {})) handle?.release?.();
    this.filterFocus = null;
    this.searchFocus?.release?.();
    this.resetFocus?.release?.();
    this.search?.release();
    this.firstMatch = null;
    this.agentsList?.close?.();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    const spaceOf = spacesByTab(sp);
    const cwdBySpace = foldersBySpace(spaceOf, ps);
    const at = {};
    const locations = new Map();
    for (const s of sp) {
      const machine = s.machine ?? null, cwd = cwdBySpace.get(s.id) || s.folder;
      const key = at[s.id] = JSON.stringify([machine, cwd]);
      if (cwd) locations.set(key, machine);
    }
    const keys = new Set(locations.keys());
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map(g => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
      this.watchTimers.get(repo)?.cancel();
      this.watchTimers.delete(repo);
    }
    for (const key of this.pending) if (!keys.has(key)) this.pending.delete(key);
    const due = new Set([...keys].filter(k => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf.has(p.tab)) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf.get(p.tab).id], keys).forEach(k => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const [key, machine] of locations) if (machine === m.name) due.add(key);
      this.ready[m.name] = ready;
    }
    if (activeWindow()) {
      for (const [k, machine] of locations) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(machine) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter(k => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    if (this.closed || this.readingMachines) return;
    this.readingMachines = true;
    cx.spawn(async cx => {
      try {
        const r = await visibleHc(["machine", "ls", "--json"]);
        if (this.closed) return;
        if (r.code === 0) {
          const list = (JSON.parse(r.stdout).machines ?? []).filter(m => !m.temporary);
          const signature = JSON.stringify(list.map(m => [m.name, m.state, m.why, m.via, m.target, m.session, m.keeps_running_after_logout])
            .sort(([a], [b]) => a.localeCompare(b)));
          const changed = signature !== (this.machineSignature ?? "[]") || list.some(m =>
            !sameOs(this.machineOsFor(m.name, this.machines.find(old => old.name === m.name)), this.machineOsFor(m.name, m)));
          this.machines = list;
          this.machineSignature = signature;
          const known = new Set([...list.map(m => m.name), ...Object.keys(this.reconnecting), ...spaces().map(s => s.machine)]);
          let cacheChanged = false;
          for (const name of this.machineOs.keys()) {
            if (known.has(name)) continue;
            this.machineOs.delete(name);
            cacheChanged = true;
          }
          for (const m of list) {
            const info = advertisedOs(m);
            if (info) {
              if (this.cacheMachineOs(m, info)) cacheChanged = true;
            } else if (m.id != null && this.machineOs.get(m.name)?.machineId !== m.id && this.machineOs.delete(m.name)) {
              cacheChanged = true;
            }
          }
          if (cacheChanged) this.saveMachineOs();
          const key = "echo.connected-machines";
          const connected = this.machines.filter(m => m.state === "connected").map(m => m.name);
          if (JSON.stringify(shared(key)) !== JSON.stringify(connected)) setShared(key, connected);
          if (changed) cx.notify();
          for (const m of list) this.probeMachineOs(m, cx);
        }
      } catch {} finally { this.readingMachines = false; }
    });
  }

  machineOsFor(name, machine, platform) {
    if (name === null) {
      const info = normalizeMachineOs(platform !== undefined ? platform : appWindow()?.platform);
      return info.os === "unknown" ? normalizeMachineOs("macos") : info;
    }
    const cached = this.machineOs.get(name);
    return advertisedOs(machine)
      ?? (cached && (machine?.id == null || machine.id === cached.machineId) ? cached : normalizeMachineOs("unknown"));
  }

  cacheMachineOs(machine, info) {
    const machineId = machine.id ?? null;
    const old = this.machineOs.get(machine.name);
    if (old && old.machineId === machineId && sameOs(old, info)) return false;
    this.machineOs.set(machine.name, { ...info, machineId });
    return true;
  }

  saveMachineOs() {
    try { localStorage.setItem(MACHINE_OS_KEY, JSON.stringify(Object.fromEntries(this.machineOs))); } catch {}
  }

  saveFoldedMachines() {
    if (this.unfiltered) return;
    try { localStorage.setItem("echo-spaces.machines.folded", JSON.stringify([...this.folded])); } catch {}
  }

  saveFoldedSpaces() {
    if (this.unfiltered) return;
    try { localStorage.setItem(FOLDED_SPACES_KEY, JSON.stringify([...this.foldedTrees])); } catch {}
  }

  probeMachineOs(machine, cx) {
    const { name, id, state } = machine;
    if (this.closed || checking() || state !== "connected" || advertisedOs(machine) || !windowVisible()
      || this.probingOs.has(name) || (this.probedOs.has(name) && this.probedOs.get(name) === id)) return;
    this.probingOs.add(name);
    this.probedOs.set(name, id);
    const current = () => this.machines.find(m => m.name === name);
    const valid = () => {
      const active = current();
      return !this.closed && !checking() && active && active.id === id;
    };
    cx.spawn(async cx => {
      try {
        const options = { on: name, timeout: 4000 };
        let result;
        try {
          result = await visibleExec("sh", ["-c", "uname -s || exit; if [ -r /etc/os-release ]; then . /etc/os-release && printf '%s\\n%s\\n' \"${ID:-}\" \"${PRETTY_NAME:-}\"; fi"], options);
        } catch (error) {
          if (interruptedProbe(String(error))) return;
          result = { code: 1 };
        }
        if (!valid() || !result) return;
        if (result.code !== 0) {
          if (current().state !== "connected" || result.code < 0 || result.timed_out || result.cancelled
            || interruptedProbe(result.stderr) || !windowVisible()) return;
          result = await visibleExec("cmd", ["/c", "ver"], options);
        }
        if (!valid() || result?.code !== 0 || advertisedOs(current())) return;
        const info = parseMachineOs(result.stdout);
        if (info.os === "unknown") return;
        const before = this.machineOsFor(name, current());
        if (this.cacheMachineOs(machine, info)) this.saveMachineOs();
        if (!sameOs(before, info)) cx.notify();
      } catch {} finally {
        this.probingOs.delete(name);
        const next = current();
        if (!this.closed && next && next.id !== id) this.probeMachineOs(next, cx);
      }
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    if (this.closed) return;
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("echo-spaces.machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await visibleHc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          if (this.closed) return;
          state.removed = true;
          localStorage.setItem("echo-spaces.machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        if (this.closed) return;
        this.folded.delete(name);
        this.saveFoldedMachines();
        delete this.reconnecting[name];
      } catch (e) {
        if (this.closed) return;
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      if (this.closed) return;
      localStorage.setItem("echo-spaces.machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx, watched = false) {
    if (this.closed) return;
    for (const key of keys) if (watched || !this.readingFolders.has(key)) this.pending.add(key);
    if (!windowVisible() || this.refreshing || !this.pending.size) return;
    this.refreshing = true;
    cx.spawn(async cx => {
      while (this.pending.size && !this.closed && windowVisible()) {
        const batch = [...this.pending];
        this.pending.clear();
        for (const key of batch) this.readingFolders.add(key);
        let changed = false;
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, batch.length) }, async () => {
          while (next < batch.length && !this.closed) {
            const key = batch[next++];
            const previous = JSON.stringify(this.git[key]), unsure = this.unsure.has(key);
            await this.check(key, cx);
            this.readingFolders.delete(key);
            if (unsure !== this.unsure.has(key) || previous !== JSON.stringify(this.git[key])) changed = true;
          }
        }));
        if (changed && !this.closed) cx.notify();
      }
      this.refreshing = false;
    });
  }

  async check(key, cx) {
    if (this.closed) return;
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    try {
      const checkout = await classifyGitCheckout(visibleExec, cwd, on);
      if (this.closed) return;
      if (!checkout) {
        this.unsure.delete(key);
        this.git[key] = null;
        return;
      }
      const { commonDir: repo, name, linked } = checkout;
      const [branch, counts] = await both(
        visibleExec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        visibleExec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      if (this.closed) return;
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked };
      this.unsure.delete(key);
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      if (this.closed) return;
      const missing = await directoryMissing(cwd, on, visibleExec);
      if (this.closed) return;
      if (missing) {
        this.git[key] = null;
        this.unsure.delete(key);
      } else {
        this.git[key] ??= null;
        this.unsure.add(key);
      }
    }
  }

  watch(repo, cx) {
    if (this.closed || this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async cx => {
      let current = pending;
      try {
        for (;;) {
          const paths = await current;
          if (this.closed || this.watching.get(repo) !== current) return;
          if (!paths.length) break;
          this.watchTimers.get(repo)?.cancel();
          const refresh = c => {
            this.watchTimers.delete(repo);
            if (this.closed || !this.watching.has(repo)) return;
            const mine = JSON.stringify([null, repo]);
            this.refreshGit(Object.keys(this.git).filter(k => this.git[k]?.repo === mine), c, true);
          };
          if (windowVisible()) this.watchTimers.set(repo, cx.timer.after(500, refresh));
          else refresh(cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  unfoldMachine(machine) {
    if (!this.folded.delete(machine)) return;
    this.saveFoldedMachines();
  }

  unfoldForAgent(spaceId, ownerAddress, targetAddress, isDeep = false) {
    const target = spaceId && spaces().find(s => s.id === spaceId);
    if (target) {
      const space = this.treeRows?.find(r => r.w.id === spaceId);
      this.unfoldMachine(target.machine ?? null);
      let changed = this.foldedTrees.delete(spaceId);
      if (space?.parent) changed = this.foldedTrees.delete(space.parent) || changed;
      if (changed) this.saveFoldedSpaces();
    }
    if (ownerAddress) {
      this.agentsList.folded.delete(ownerAddress);
      if (isDeep && targetAddress && targetAddress !== ownerAddress) {
        this.agentsList.deepFamilies.add(ownerAddress);
      }
    }
  }

  ordered(sp = spaces(), ps = panes()) {
    const folders = foldersBySpace(spacesByTab(sp), ps);
    const now = Date.now(), roots = new Map();
    const rows = sp.map((w, i) => {
      const key = where(w, folders);
      if (!this.shown.has(w.id) && (key in this.git || now - (this.born[w.id] ??= now) > 1500)) this.shown.add(w.id);
      const g = this.git[key] ?? null;
      const repoKey = g && JSON.stringify([w.machine ?? null, g.repo]);
      const row = { w, i, g, repoKey };
      if (g && !g.linked && !roots.has(repoKey)) roots.set(repoKey, row);
      return row;
    });
    const children = new Map();
    const main = rows.filter(row => {
      const parent = row.g?.linked && roots.get(row.repoKey);
      if (!parent) return true;
      if (!children.has(parent.w.id)) children.set(parent.w.id, []);
      children.get(parent.w.id).push({ ...row, tree: true, parent: parent.w.id });
      return false;
    });
    this.treeRows = main.flatMap(row => [row, ...(children.get(row.w.id) ?? [])]);
    const active = this.treeRows.find(row => row.w.active);
    if (this.lastActiveSpaceId && this.lastActiveParent && this.lastActiveSpaceId !== active?.w.id
        && !sp.some(s => s.id === this.lastActiveSpaceId)
        && sp.some(s => s.id === this.lastActiveParent)
        && active?.w.id !== this.lastActiveParent) {
      this.pendingParentSelect = this.lastActiveParent;
    }
    if (active?.parent && (this.lastActiveSpaceId !== active.w.id || this.lastActiveParent !== active.parent)) {
      if (this.foldedTrees.delete(active.parent)) this.saveFoldedSpaces();
    }
    if (active && active.w.id !== this.lastActiveSpaceId) this.unfoldMachine(active.w.machine ?? null);
    this.lastActiveSpaceId = active?.w.id;
    this.lastActiveParent = active?.parent;
    return {
      main: main.filter(row => this.shown.has(row.w.id)),
      childrenByParent: new Map(
        [...children.entries()].map(([id, kids]) => [id, kids.filter(k => this.shown.has(k.w.id))]),
      ),
    };
  }

  orderingDue(now, hostMachines) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => !name || (hostMachines ??= machines()).some(m => m.name === name && m.layout === "ready"));
  }

  scheduleOrder(cx, sp, grouped, hostMachines) {
    if (!cx?.timer) return;
    const visible = grouped.filter(row => row.kind === "space").map(row => row.key);
    const order = sp.map(space => space.id);
    const desired = this.treeRows.map(row => row.w.id);
    const isChecking = checking();
    const needsMoves = !isChecking && this.pressed === null && !this.dropPreview && !sameIds(order, desired);
    if (!needsMoves) this.ordering = null;
    const key = needsMoves ? JSON.stringify([order, desired]) : null;
    const move = needsMoves && (key !== this.ordering?.key || this.orderingDue(Date.now(), hostMachines));
    const parents = {};
    for (const row of this.treeRows) if (row.parent) parents[row.w.id] = row.parent;
    const publish = !sameIds(visible, shared(SPACE_ORDER));
    const publishParents = !sameRecord(parents, shared(WORKTREE_PARENTS) ?? {});
    const selectParent = !isChecking ? this.pendingParentSelect ?? null : null;
    this.nextOrder = { visible, parents, order, desired, key, move, publish, publishParents, selectParent };
    if ((!move && !publish && !publishParents && !selectParent) || this.orderPending) return;
    this.orderPending = true;
    Promise.resolve().then(() => {
      this.orderPending = false;
      if (this.closed) return;
      const { visible, parents, order, desired, key, move, publish, publishParents, selectParent } = this.nextOrder;
      const current = spaces();
      if (selectParent && this.pendingParentSelect === selectParent) {
        this.pendingParentSelect = null;
        if (current.some(w => w.id === selectParent) && current.find(w => w.active)?.id !== selectParent) {
          selectWithInspector(selectParent);
        }
      }
      if (!sameIds(current.map(w => w.id), order)) return;
      if (publish && !sameIds(visible, shared(SPACE_ORDER))) setShared(SPACE_ORDER, visible);
      if (publishParents && !sameRecord(parents, shared(WORKTREE_PARENTS) ?? {})) setShared(WORKTREE_PARENTS, parents);
      if (!move || this.pressed !== null || this.dropPreview) return;
      this.ordering = { key, at: Date.now(), machines: [] };
      for (const [i, id] of desired.entries()) {
        const at = order.indexOf(id);
        if (at === i) continue;
        this.ordering.machines.push(current.find(w => w.id === id)?.machine);
        try { run("space.move", { id, index: i + 1 }); } catch { break; }
        order.splice(i, 0, order.splice(at, 1)[0]);
      }
    });
  }

  activeFilter() {
    const stored = shared(FILTER_KEY);
    return FILTERS.some(item => item.id === stored) ? stored : "all";
  }

  // Filtered views get temporary disclosures. Clearing the last constraint restores the original viewport.
  syncFilter(query, mode) {
    const key = mode + ":" + query;
    if (key === this.filterKey) return;
    this.filterKey = key;
    const filtering = query || mode !== "all";
    if (!filtering && !this.unfiltered) return;
    this.reveal.interrupt();
    if (filtering) {
      this.unfiltered ??= {
        machines: this.folded, spaces: this.foldedTrees, agents: this.agentsList.folded,
        offset: scrollDistance(this.scroll, this.scroll.offset()?.y ?? this.edges.offset),
      };
      this.folded = new Set();
      this.foldedTrees = new Set();
      this.agentsList.folded = new Set();
      this.filterOffset = 0;
    } else {
      this.folded = this.unfiltered.machines;
      this.foldedTrees = this.unfiltered.spaces;
      this.agentsList.folded = this.unfiltered.agents;
      this.filterOffset = this.unfiltered.offset;
      this.unfiltered = null;
    }
  }

  boostFilterPill(cx) {
    this.filterBoostTimer?.cancel();
    this.filterBoostTimer = null;
    if (reduceMotion()) return;
    const timer = this.filterBoostTimer = cx.timer.after(65, done => {
      if (this.closed || this.filterBoostTimer !== timer) return;
      this.filterBoostTimer = null;
      done.notify();
    });
  }

  setFilter(mode, cx, keyboard = false) {
    if (this.closed || mode === this.activeFilter()) return;
    this.boostFilterPill(cx);
    setShared(FILTER_KEY, mode);
    if (!keyboard) this.restorePaneFocus();
    cx.notify();
  }

  // Build the unified preorder tree:
  //   Machine (L0, always shown) -> Root Space (L1) -> Agents (L2) -> Subagents (L3+)
  //                                                  -> Worktrees (L2) -> Worktree Agents (L3) -> Subagents (L4)
  buildUnifiedRows(t, sp, ps, frame, snapshot, buttons, hostMachines, material) {
    const { main, childrenByParent } = this.ordered(sp, ps);
    const allVisibleSpaces = main.flatMap(row => [row, ...(childrenByParent.get(row.w.id) ?? [])]);
    this.gitTailMotion ??= new RefreshRows();
    const gitBySpace = new Map(allVisibleSpaces.map(({ w, g }) => [w.id, g]));
    this.gitTailMotion.reconcile("git-tail", sp.map(w => ({
      key: w.id, signature: gitSignature(gitBySpace.get(w.id) ?? null),
    })), undefined, undefined, frame ? frame.reduced : reduceMotion());

    const activeSpace = sp.find(s => s.active) ?? null;
    const activeMachine = activeSpace?.machine ?? null;

    // Auto-unfold Machine, Space, and parent Agent when focused agent changes (e.g. via Cmd+], Toast, Pinned).
    const shown = snapshot.shown;
    const ownerAgent = snapshot.ownerAgent;
    const activeSpaceId = activeSpace?.id ?? null;
    const shownInActiveSpace = Boolean(shown && (!activeSpaceId || !ownerAgent?.space || ownerAgent.space === activeSpaceId));
    if (shownInActiveSpace && (shown !== this.lastFocusedAgent || ownerAgent?.address !== this.lastFocusedOwner)) {
      this.lastFocusedAgent = shown;
      this.lastFocusedOwner = ownerAgent?.address ?? null;
      if (ownerAgent) {
        const ownerSpace = this.treeRows.find(r => r.w.id === ownerAgent.space);
        if (ownerSpace) {
          this.unfoldMachine(ownerSpace.w.machine ?? null);
          let spaceChanged = this.foldedTrees.delete(ownerSpace.w.id);
          if (ownerSpace.parent) spaceChanged = this.foldedTrees.delete(ownerSpace.parent) || spaceChanged;
          if (spaceChanged) this.saveFoldedSpaces();
        }
        if (ownerAgent.address !== shown) {
          this.agentsList.folded.delete(ownerAgent.address);
          const subs = snapshot.trees.get(ownerAgent.address) ?? [];
          if (subs.some(child => child.t.address === shown && child.depth > 2)) {
            this.agentsList.deepFamilies.add(ownerAgent.address);
          }
        }
      }
    } else if (!shownInActiveSpace) {
      this.lastFocusedAgent = null;
      this.lastFocusedOwner = null;
    }

    const remote = [...new Set([
      ...allVisibleSpaces.map(r => r.w.machine).filter(Boolean),
      ...this.machines.map(m => m.name),
      ...Object.keys(this.reconnecting),
    ])].sort();
    for (const machine of this.loginFeedback.keys()) if (!remote.includes(machine)) {
      this.loginFeedback.get(machine).clear();
      this.loginFeedback.delete(machine);
    }
    this.hasRemoteMachines = remote.length > 0;
    const layouts = new Map(hostMachines.map(m => [m.name, m.layout]));
    const loading = m => {
      const state = layouts.get(m);
      return state === "loading" || (!state && this.machines.some(k => k.name === m && k.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };

    const { visibleAgents: bySpace = snapshot.bySpace, trees, familyStatus, descendantStatus, listed, now, treeTitleOf, summaryForSpaces } = snapshot;
    const placedSpaces = new Set(allVisibleSpaces.map(r => r.w.id));
    const agentOrder = new Set();
    const addFamily = ({ address }) => {
      if (agentOrder.has(address)) return;
      agentOrder.add(address);
      for (const { t } of trees.get(address)) {
        if (listed.has(t.address)) agentOrder.add(t.address);
      }
    };
    const focusKeys = [];
    for (const item of snapshot.radarItems) focusKeys.push(`radar:${item.address}`);

    const pushAgentFamily = (out, agent, baseDepth, ownerSpaceId, ownerRootSpaceId) => {
      const subs = snapshot.visibleChildren?.(agent.address) ?? trees.get(agent.address) ?? [];
      const folded = this.agentsList.folded.has(agent.address);
      const showDeep = Boolean(snapshot.matches) || this.agentsList.deepFamilies.has(agent.address);
      const childStatus = descendantStatus.get(agent.address);
      const rowTitle = treeTitleOf(agent);
      const height = baseDepth === 2 ? AGENT_HEIGHT : WORKTREE_AGENT_HEIGHT;
      focusKeys.push(`ag:${agent.address}`);
      out.push({
        key: `ag:${agent.address}`,
        kind: "agent",
        depth: baseDepth,
        height,
        signature: `${rowTitle}\0${agent.pinned ? 1 : 0}`,
        ownerSpace: ownerSpaceId,
        ownerRootSpace: ownerRootSpaceId,
        data: {
          a: agent,
          rowTitle,
          status: familyStatus(agent),
          since: this.agentsList.since(agent),
          now,
          subs,
          childStatus,
          folded,
          depth: baseDepth,
          height,
          selected: false,
        },
      });
      if (folded || !subs.length) return;
      const visibleSubs = subs.filter(child => showDeep || child.depth <= 2);
      for (const child of visibleSubs) {
        const subDepth = baseDepth + child.depth;
        focusKeys.push(`sub:${child.t.address}`);
        out.push({
          key: `sub:${child.t.address}`,
          kind: "subagent",
          depth: subDepth,
          height: SUBAGENT_HEIGHT,
          signature: child.t.name ?? "",
          ownerSpace: ownerSpaceId,
          ownerRootSpace: ownerRootSpaceId,
          data: {
            terminal: child.t,
            depth: subDepth,
            status: kidStatus(child.t, listed),
            since: this.agentsList.since(child.t),
            now,
            space: agent.space,
            owner: agent.address,
            selected: false,
          },
        });
      }
      const hidden = subs.filter(child => child.depth > 2).length;
      if (hidden > 0 && !snapshot.matches) {
        focusKeys.push(`more:${agent.address}`);
        out.push({
          key: `more:${agent.address}`,
          kind: "more",
          depth: baseDepth + 1,
          height: SUBAGENT_HEIGHT,
          signature: showDeep ? "less" : String(hidden),
          ownerSpace: ownerSpaceId,
          ownerRootSpace: ownerRootSpaceId,
          data: {
            ownerAddress: agent.address,
            label: showDeep ? "Show Fewer" : `+${hidden} more`,
            depth: baseDepth + 1,
          },
        });
      }
    };

    const machineButton = (id, label, action, square = false) => {
      buttons?.add(id);
      return h_flex().id(id).when(square, el => el.size(20)).when(!square, el => el.h(20).px(6)).rounded(10).flex_none()
        .items_center().justify_center().role("button").accessibility_label(label).tooltip(label)
        .cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground)).active(s => s.bg(t.selected))
        .on_hover(scrollHover(this, "glass-spaces-list", id, (over, cx) => {
          if (this.closed) return;
          if (this.reveal.deferHover(id, over)) return;
          const next = over ? id : this.hoveredMachineBtn === id ? null : this.hoveredMachineBtn;
          if (this.hoveredMachineBtn === next) return;
          this.hoveredMachineBtn = next;
          cx.notify();
        }, true, null, () => sidebarBlocked()))
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx?.stop_propagation?.();
          action(cx);
        });
    };

    const item = (key, kind, depth, height, extra) => ({ key, kind, depth, height, ...extra });
    const loadingRow = (key = "") => item(`loading-${key}`, "control", 1, 28, {
      element: h_flex().id(`machine-loading-${key}`).h(28).flex_none()
        .px(8).items_center().text_size(12).text_color(t.dim).child("Loading…"),
      label: "Loading…",
    });

    const result = [];
    const visibleSpace = row => !snapshot.matches || bySpace.has(row.w.id) || snapshot.spaceMatches.has(row.w.id);
    const machineList = [null, ...remote];
    for (const m of machineList) {
      // The empty machine name is reserved for this computer so peers named "null" or "local" never collide.
      const key = m ?? "";
      const headingKey = `heading-${key}`;
      const focusedMachine = m === activeMachine;
      const mineRoots = main.filter(r => (r.w.machine ?? null) === m);
      const allMachineSpaceIds = mineRoots.flatMap(r => [r.w.id, ...(childrenByParent.get(r.w.id) ?? []).map(k => k.w.id)]);
      for (const id of allMachineSpaceIds) snapshot.bySpace.get(id)?.forEach(addFamily);
      const visibleRoots = snapshot.matches
        ? mineRoots.filter(row => visibleSpace(row) || childrenByParent.get(row.w.id)?.some(visibleSpace))
        : mineRoots;
      if (snapshot.matches && !visibleRoots.length) continue;
      const repair = m !== null && Object.hasOwn(this.reconnecting, m) ? this.reconnecting[m] : null;
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const rebuilt = this.rebuilt(machine) || !!repair;
      const connected = m === null || (!rebuilt && machine?.state === "connected");
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const name = m ?? "This Mac";
      const disclosure = folded ? `Show Spaces on ${name}` : `Hide Spaces on ${name}`;
      const toggle = cx => {
        if (!this.folded.delete(m)) this.folded.add(m);
        this.saveFoldedMachines();
        cx.notify();
      };
      const state = machine?.state ?? "offline";
      const connecting = repair?.busy || (!connected && !rebuilt && !login && (state === "connecting" || layouts.get(m) === "loading"));
      const stateLabel = connecting ? "Connecting" : state === "asleep" ? "Asleep"
        : ["unreachable", "disconnected", "offline"].includes(state) ? "Offline" : state.replace(/_/g, " ");
      const statusColor = connecting ? t.ansi3 : connected ? t.ansi2 : rebuilt || login ? t.blocked ?? t.ansi1 : null;
      const status = connecting ? "Connecting…" : connected ? "Online" : rebuilt ? "Needs connection" : login ? "Needs login" : "Offline";
      const reason = machine?.why ? [state, machine.why].join(": ") : state;
      const detail = !connected && (machine?.why || (status === "Offline" && state !== "offline")) ? ` (${reason})` : "";
      const { os, label } = this.machineOsFor(m, machine, frame?.platform);
      const badge = div().id(`machine-status-${key}`).absolute().bottom(0).right(0).size(7).rounded(4).border(1.5)
        .bg(statusColor ?? t.surface).border_color(statusColor ? t.surface : t.dim);

      const machineRollup = folded
        ? this.agentsList.rollupPill(summaryForSpaces(allMachineSpaceIds), `machine-rollup-${key}`, t, frame.look, frame.reduced, material)
        : null;

      const connectLabel = repair?.busy ? "Connecting…" : repair?.error ? "Retry" : "Connect";
      const actions = h_flex().flex_none().gap(2).items_center()
        .when(Boolean(machineRollup), el => el.child(machineRollup))
        .when(!connected && !rebuilt && !login, el => el.child(div().id(`machine-state-${key}`).flex_none().h(16).px(5).rounded(8)
          .flex().items_center().bg(withAlpha(t.dim, "22")).text_size(10).text_color(t.dim).tooltip(reason).child(stateLabel)))
        .when(machine?.keeps_running_after_logout === false, el => el.child(machineButton(`machine-logout-${key}`,
          "Agents Stop at Logout", () => openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }))
          .child(svg("mods/echo-spaces/warning.svg").size(14).text_color(t.blocked))))
        .when(rebuilt, el => el.child(machineButton(`machine-connect-${key}`, connectLabel, cx => this.reconnect(repair?.machine ?? machine, cx))
          .child(connectLabel)));
      const addId = `machine-add-${key}`, foldId = `machine-fold-${key}`;
      const addButton = connected ? machineButton(addId, `New Space on ${name}`, () => runTerminal("space.new", { machine: key }), true) : null;
      const foldButton = rebuilt && !mineRoots.length ? null : machineButton(foldId, disclosure, toggle, true);

      const corner = 9.5;
      const makeHead = () => {
        // Reveal clears or restores hover after the button IDs have been collected.
        const rowHovered = this.hoveredMachineRow === key;
        const ink = focusedMachine ? t.foreground : (connected ? (rowHovered ? t.foreground : t.muted) : t.dim);
        const icon = div().id(`machine-os-${key}`).size(18).relative().flex_none().flex().items_center().justify_center()
          .tooltip(`${label} · ${status}${detail}`).accessibility_label(`${label} · ${status}${detail}`)
          .child(svg(os === "unknown" ? "mods/echo-icons/ui/server.svg" : `mods/echo-spaces/icons/os-${os}.svg`)
            .size(os === "unknown" ? 13 : 14).flex_none().text_color(ink)).child(badge);
        if (addButton) actions.child(addButton.child(svg("mods/echo-icons/ui/plus.svg").size(13)
          .text_color(this.hoveredMachineBtn === addId ? t.foreground : t.muted)));
        if (foldButton) actions.child(foldButton.child(svg(`mods/echo-icons/ui/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none()
          .text_color(this.hoveredMachineBtn === foldId || rowHovered || focusedMachine ? t.foreground : t.muted)));
        const pill = paintMachineRowPill(
          div().id(`machine-pill-${key}`).absolute().inset_0().rounded(corner).overflow_hidden(),
          t, frame.look, corner, material, { focused: focusedMachine, connected },
        );
        if (rowHovered) pill.child(div().absolute().inset_0().bg(frame.dark ? "#ffffff12" : "#ffffff28"));
        return h_flex().id(`machine-${key}`).relative().h(MACHINE_HEIGHT).flex_none()
          .pl(7).pr(9).gap(8).items_center().rounded(corner).text_size(11.5)
          .when(focusedMachine, rowEl => rowEl.font_semibold())
          .when(!focusedMachine, rowEl => rowEl.font_medium())
          .text_color(ink).when(Boolean(foldButton), el => el.cursor_pointer().active(s => s.bg(t.selected)))
          .on_hover(scrollHover(this, "glass-spaces-list", headingKey, (over, cx) => {
            if (this.closed) return;
            if (this.reveal.deferHover(headingKey, over)) return;
            const next = over ? key : this.hoveredMachineRow === key ? null : this.hoveredMachineRow;
            if (next === this.hoveredMachineRow) return;
            this.hoveredMachineRow = next;
            cx.notify();
          }, false, null, () => sidebarBlocked()))
          .when(Boolean(foldButton), el => el.on_click((_e, cx) => { if (!this.closed) toggle(cx); }))
          .child(pill)
          .child(icon)
          .child(div().flex_1().min_w(44).truncate().text_color(ink).child(name))
          .child(actions);
      };

      result.push(item(headingKey, "machine", 0, MACHINE_HEIGHT, {
        machine: m,
        machineKey: key,
        focusedMachine,
        renderElement: makeHead,
        label: name,
        signature: name,
      }));
      if (repair?.error) {
        result.push(item(`repair-${key}`, "control", 1, 24, {
          element: div().id(`machine-error-${key}`).h(24).px(7).truncate().text_size(11)
            .text_color(t.blocked ?? t.ansi1).tooltip(repair.error).child(repair.error),
          label: repair.error,
        }));
      }
      if (rebuilt) continue;
      if (login && !folded) {
        result.push(item(`login-${m}`, "control", 1, 30, {
          element: h_flex().h(30).flex_none().px(8).gap(5).items_center()
            .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
            .child(machineButton(`machine-login-copy-${m}`, "Copy Login Command",
              cx => { cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); }).child(this.loginCopyLabel(m, login))),
          label: login,
        }));
      }
      if (folded) continue;
      if (!visibleRoots.length) {
        if (loading(m)) result.push(loadingRow(key));
        continue;
      }

      for (const root of visibleRoots) {
        const directAgents = bySpace.get(root.w.id) ?? [];
        const allKids = childrenByParent.get(root.w.id) ?? [];
        const kids = snapshot.matches ? allKids.filter(visibleSpace) : allKids;
        const hasChildren = directAgents.length > 0 || kids.length > 0;
        const spaceFolded = hasChildren && this.foldedTrees.has(root.w.id);
        const rollup = spaceFolded
          ? summaryForSpaces([root.w.id, ...kids.map(k => k.w.id)])
          : null;
        const foldedActive = spaceFolded && kids.some(kid => kid.w.active);

        result.push(item(root.w.id, "space", 1, SPACE_HEIGHT, {
          signature: root.w.name,
          active: root.w.active,
          worktree: false,
          ownerSpace: root.w.id,
          ownerRootSpace: root.w.id,
          data: {
            ...root,
            hasKids: hasChildren,
            folded: spaceFolded,
            foldedActive,
            rollup,
            selected: false,
          },
        }));

        if (spaceFolded) continue;

        for (const a of directAgents) {
          pushAgentFamily(result, a, 2, root.w.id, root.w.id);
        }

        for (const kid of kids) {
          const kidAgents = bySpace.get(kid.w.id) ?? [];
          const kidHasChildren = kidAgents.length > 0;
          const kidFolded = kidHasChildren && this.foldedTrees.has(kid.w.id);
          const kidRollup = kidFolded ? summaryForSpaces([kid.w.id]) : null;
          result.push(item(kid.w.id, "space", 2, WORKTREE_HEIGHT, {
            signature: kid.w.name,
            active: kid.w.active,
            worktree: true,
            ownerSpace: kid.w.id,
            ownerRootSpace: root.w.id,
            data: {
              ...kid,
              hasKids: kidHasChildren,
              folded: kidFolded,
              foldedActive: false,
              rollup: kidRollup,
              selected: false,
            },
          }));
          if (kidFolded) continue;
          for (const a of kidAgents) {
            pushAgentFamily(result, a, 3, kid.w.id, root.w.id);
          }
        }
      }
    }

    // Defensive fallback: if any reporting agents belong to a Space not yet present in spaces(),
    // surface them under a lightweight group at the end so no live agent is ever hidden.
    for (const [spaceId, orphanAgents] of bySpace.entries()) {
      if (placedSpaces.has(spaceId) || !orphanAgents.length) continue;
      const label = orphanAgents[0].space_name || spaceId || "Agents";
      result.push(item(`orphan-${spaceId}`, "control", 1, 26, {
        element: h_flex().id(`sp-${spaceId}`).h(26).flex_none().pl(6).pr(6).items_center()
          .text_size(11).font_medium().text_color(t.muted).child(label),
        label,
      }));
      for (const a of orphanAgents) {
        addFamily(a);
        pushAgentFamily(result, a, 2, spaceId, spaceId);
      }
    }

    snapshot.topAgents.forEach(addFamily);
    for (const address of listed.keys()) agentOrder.add(address);
    this.agentsList.publishOrder([...agentOrder]);

    // Sync agent/subagent/radar FocusHandles asynchronously (never calling cx.focus_handle() inside render).
    this.agentsList.desiredFocusKeys = focusKeys;

    return { rows: result, activeMachine, focusKeys };
  }

  // Only what's unusual, after the name: "herdr · spike ↑2 ↓1".
  gitTail(g, tree, name, t, narrow) {
    const same = a => a.toLowerCase() === (name ?? "").toLowerCase();
    const repo = tree || same(g.name) ? "" : g.name;
    const whereText = repo || "";
    return h_flex()
      .flex_auto()
      .min_w(whereText && !narrow ? SIDE_MIN : 0)
      .when(narrow, el => el.overflow_hidden())
      .gap(4)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(whereText), el => el.child(div().min_w(0).truncate().child(whereText)))
      .when(g.ahead > 0, el => el.child(div().flex_none().text_color(t.dim).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, el => el.child(div().flex_none().text_color(t.dim).child(`\u2193${g.behind}`)));
  }

  toggleWorktree(id, cx) {
    if (!this.foldedTrees.delete(id)) this.foldedTrees.add(id);
    this.saveFoldedSpaces();
    cx.notify();
  }

  loginCopyLabel(machine, command) {
    let fade = this.loginFeedback.get(machine);
    if (!fade) {
      fade = new Crossfade();
      this.loginFeedback.set(machine, fade);
    }
    const copied = this.copiedLogin === command;
    const label = c => div().w(40).text_center().child(c ? "Copied" : "Copy");
    return fade.render(`machine-login-feedback-${machine}`, copied, label(copied), label, { scope: command });
  }

  restorePaneFocus(spaceId) {
    if (this.searchFocused || this.searchFocus?.is_focused?.() || this.resetFocus?.is_focused?.()
        || Object.values(this.filterFocus).some(handle => handle?.is_focused?.())
        || [...this.rowFocus.values()].some(handle => handle?.is_focused?.())) focusMainPane(spaceId);
    else this.agentsList.restorePaneFocus();
  }

  cancelDrag(cx) {
    if (this.closed || this.pressed === null) return;
    this.pressed = null;
    this.over = null;
    this.dragged = false;
    this.dragAnchor = null;
    this.dragTargets = null;
    this.restorePaneFocus();
    cx?.notify?.();
  }

  dragTarget(event) {
    const anchor = this.dragAnchor;
    const targets = this.dragTargets;
    if (!targets?.length) return null;
    const z = safeZoom();
    const scrollY = Math.abs(this.scroll.offset?.()?.y ?? this.edges.offset ?? 0);
    let y;
    if (anchor && event?.position) {
      const { x, width } = anchor.sourceBounds;
      if (Number.isFinite(event.position.x) && (event.position.x < x - 28 * z || event.position.x > x + width + 28 * z)) return null;
      y = anchor.origTop + (event.position.y - anchor.sourceBounds.y) / z + scrollY - anchor.scrollY;
    } else {
      const pos = event?.local_position ?? event?.position;
      if (!pos || !Number.isFinite(pos.y)) return this.over;
      if (Number.isFinite(pos.x) && (pos.x < -28 * z || (this.edges.width > 0 && pos.x > (this.edges.width + 28) * z))) return null;
      y = pos.y / z + scrollY - TOP_INSET;
    }
    const first = this.blockSpans.get(targets[0]), last = this.blockSpans.get(targets.at(-1));
    if (!first || !last) return null;
    if (y < first.top) return targets[0];
    if (y >= last.bottom) return targets.at(-1);
    return targets.find(id => y < this.blockSpans.get(id)?.bottom) ?? targets.at(-1);
  }

  updateDrag(event, cx, fromWindow = false) {
    if (this.closed || this.pressed === null) return;
    if (fromWindow && event?.pressed_button !== "left") {
      this.cancelDrag(cx);
      return;
    }
    const over = this.dragTarget(event);
    if (!this.dragged && over !== null && this.dragAnchor && event?.position
        && Math.abs(event.position.y / safeZoom() - this.dragAnchor.downY) < DRAG_THRESHOLD) return;
    if (over === this.over && this.dragged) return;
    if (!this.dragged) this.rowFocus.get(this.pressed)?.focus?.();
    this.dragged = true;
    this.over = over;
    cx.notify();
  }

  finishDrag(cx, clicked, event = null) {
    const from = this.pressed, anchor = this.dragAnchor;
    if (this.closed || from === null) return;
    const over = this.dragged && this.over !== null && event ? this.dragTarget(event) : this.over;
    if (clicked === undefined && !this.dragged && insideBounds(event?.position, anchor?.sourceBounds)) {
      clicked = from;
    }
    this.pressed = null;
    this.over = null;
    this.dragAnchor = null;
    this.dragTargets = null;
    let focusSpace;
    if (this.dragged && over !== null && over !== from) {
      const current = spaces();
      const order = current.map(s => s.id);
      this.ordered(current);
      const plan = dragPlan(this.treeRows, from, over);
      if (plan && order.includes(from) && order.includes(over)) {
        const preview = { from, over, order: JSON.stringify(order) };
        this.dropPreview = preview;
        preview.timer = cx.timer.after(1200, c => {
          if (this.closed || this.dropPreview !== preview) return;
          this.dropPreview = null;
          c.notify();
        });
        moveBlock(order, plan, (id, index) => run("space.move", { id, index }));
      }
    } else if (!this.dragged && clicked === from && over === from) {
      selectWithInspector(from);
      focusSpace = from;
    }
    this.dragged = false;
    this.restorePaneFocus(focusSpace);
    cx.notify();
  }

  row({ w, g, tree, parent, hasKids, folded, foldedActive, rollup, selected }, t, avatar, live = true, frame, inlineSelection, material, narrow, highlighted = Boolean(w.active)) {
    const disclosure = folded ? "Expand Space" : "Collapse Space";
    const focus = live ? this.rowFocus.get(w.id) : null;
    const borderInset = Boolean(live && focus) ? 2 : 0;
    const height = rowHeight({ tree });
    const corner = PILL_RADIUS;
    const fillCorner = Math.max(0, corner - borderInset);
    const pillLeft = pillLeftForDepth(tree ? 2 : 1);
    const name = String(w.name ?? "");
    const tail = g && !rollup?.count ? this.gitTail(g, tree, name, t, narrow) : div().flex_1();
    const rowLook = frame?.look ?? glassLook(t);
    const look = selected ? rowLook : null;
    const isDragged = live && Boolean(this.dragged && this.pressed === w.id);
    const isDraggedChild = live && Boolean(this.dragged && parent && this.pressed === parent);

    const row = v_flex()
      .relative()
      .id(`space-${live ? "" : "departing-"}${w.id}`)
      .ml(pillLeft).mr(GROUP_PAD)
      .pl((tree ? PILL_ICON_PAD : 4) - borderInset)
      .pr((hasKids ? 6 : ROW_RIGHT_PAD) - borderInset)
      .h(height)
      .flex_none()
      .justify_center();
    if (!focus) row.rounded(corner);
    if (live) {
      const suppressFocus = this.pressed === w.id || this.hoveredSpace === w.id || this.pointerFocusSpace === w.id;
      row.role("button").aria_selected(Boolean(selected))
        .accessibility_label(foldedActive ? `${name}, collapsed, contains the active Space`
          : folded && selected ? `${name}, collapsed, active` : name);
      if (focus) {
        focusHalo(row.track_focus(focus).tab_stop(true), t, corner, {
          showFocus: this.keyboardModality || !suppressFocus, dark: rowLook.dark, active: rowLook.active,
          color: contrastSafeFocusColor(t, rowLook),
        });
      }
      if (!selected && this.pressed === null) {
        row.child(hierarchyFill({ corner: fillCorner, hover: t.hover, pressed: t.selected }));
      } else if (!selected && this.pressed === w.id && !isDragged) {
        row.child(div().absolute().inset_0().rounded(fillCorner).bg(t.selected));
      }
      if (isDragged) {
        row.child(
          div().id("space-drag-highlight").absolute().inset_0().rounded(fillCorner)
            .bg(withAlpha(t.accent, rowLook.dark ? "30" : "1e"))
            .border(1.5).border_color(withAlpha(t.accent, rowLook.dark ? "cc" : "a6"))
            .shadow_md(),
        );
      }
      if (isDraggedChild) {
        row.child(
          div().id(`space-drag-group-${w.id}`).absolute().inset_0().rounded(fillCorner)
            .bg(withAlpha(t.accent, rowLook.dark ? "18" : "10"))
            .border_1().border_color(withAlpha(t.accent, rowLook.dark ? "55" : "44")),
        );
      }
      row
        .on_hover(scrollHover(this, "glass-spaces-list", w.id, (hovered, cx) => {
          if (this.closed) return;
          if (hovered) this.setKeyboardModality(false, cx);
          if (this.reveal.deferHover(w.id, hovered)) return;
          if (this.pressed === null) this.updateInspectorHover(w.id, hovered, cx, Boolean(w.active));
          const next = hovered ? w.id : this.hoveredSpace === w.id ? null : this.hoveredSpace;
          if (next !== this.hoveredSpace) {
            this.hoveredSpace = next;
            cx?.notify?.();
          }
        }, false, null, () => sidebarBlocked()))
        .on_key_down((e, cx) => {
          if (this.closed) return;
          this.setKeyboardModality(true, cx);
          const key = (e.keystroke ?? e.key)?.replace(/^arrow/, "");
          clearScrollHover(this);
          if (key === "escape" && this.pressed !== null) {
            cx?.stop_propagation?.();
            this.cancelDrag(cx);
            return;
          }
          if (this.pointerFocusSpace === w.id) this.pointerFocusSpace = null;
          if (hasKids && (key === "left" || key === "right")) {
            cx?.stop_propagation?.();
            if (folded !== (key === "left")) this.toggleWorktree(w.id, cx);
          } else if ((key === "enter" || key === "space") && !e.is_held) {
            cx?.stop_propagation?.();
            selectWithInspector(w.id);
          }
        })
        .on_mouse_down("left", (e, cx) => {
          if (this.closed) return;
          this.keyboardModality = false;
          this.reveal.cancel();
          this.reveal.pendingHover = null;
          this.dropPreview?.timer.cancel();
          this.dropPreview = null;
          this.inspectorHover?.clear();
          this.dragged = false;
          this.pressed = w.id;
          // Root spans include their Worktrees. Only siblings can exchange positions.
          this.dragTargets = this.treeRows.filter(r => r.parent === parent
            && (r.w.machine ?? null) === (w.machine ?? null) && this.blockSpans.has(r.w.id)).map(r => r.w.id);
          this.over = w.id;
          this.pointerFocusSpace = w.id;
          const z = safeZoom();
          const origTop = this.lastOrigTops?.get(w.id);
          const scrollY = Math.abs(this.scroll.offset?.()?.y ?? this.edges.offset ?? 0);
          this.dragAnchor = e?.position && e?.bounds && Number.isFinite(origTop)
            ? {
                downY: e.position.y / z,
                origTop,
                scrollY,
                sourceBounds: { ...e.bounds },
              }
            : null;
          cx.notify();
        })
        .on_mouse_up("left", (e, cx) => {
          if (this.closed) return;
          cx?.stop_propagation?.();
          this.finishDrag(cx, w.id, e);
        })
        .on_mouse_down("right", () => {
          if (this.closed) return;
          this.keyboardModality = false;
          this.pointerFocusSpace = w.id;
          const key = where(w, foldersBySpace(spacesByTab([w]), panes()));
          const known = key in this.git && !this.unsure.has(key);
          const git = known ? (this.git[key] ? (this.git[key].linked ? "linked" : "main") : null) : undefined;
          this.restorePaneFocus();
          const [machine, folder] = JSON.parse(key);
          showMenu({ id: w.id, folder, machine }, git);
        });
    }
    if (live && selected && inlineSelection) {
      const fill = div().absolute().inset(-borderInset).rounded(corner).overflow_hidden();
      row.child(spaceLens(fill, look, corner));
    }

    const content = h_flex().gap(tree ? 5 : 8).items_center();
    if (tree) {
      content.child(div().size(16).flex_none().flex().items_center().justify_center()
        .child(svg("mods/echo-icons/ui/branch.svg").size(13).flex_none()
          .text_color(w.active ? t.accent : t.dim)));
    } else {
      const badge = h_flex().size(18).flex_none().rounded(5).bg(avatar.fill)
        .items_center().justify_center().text_size(11).font_bold().text_color(avatar.glyph)
        .child([...(name || "?")][0]?.toUpperCase() ?? "?");
      if (highlighted && rowLook.sculpted) badge.border_1().border_color(withAlpha(t.accent, "55"));
      content.child(badge);
    }
    const titleEl = div().flex_initial().min_w(SIDE_MIN).truncate()
      .text_color(w.active ? t.foreground : (tree ? t.muted : t.foreground))
      .when(w.active || isDragged, el => el.font_medium())
      .child(name);
    content.child(titleEl);
    content.child(live && g && !rollup?.count ? this.gitTailMotion.paintInline("git-tail", { key: w.id }, tail) : tail);
    if (rollup?.count > 0) {
      const pill = this.agentsList.rollupPill(rollup, `space-rollup-${w.id}`, t, rowLook, frame?.reduced, material);
      if (pill) content.child(pill);
    }
    if (foldedActive) {
      content.child(div().id(`worktree-active-${w.id}`).size(5).rounded(3).bg(t.accent).accessibility_label("Contains the active Space"));
    }
    if (hasKids) {
      const foldBtn = h_flex().size(20).rounded(10).flex_none().items_center().justify_center().text_color(t.muted);
      if (live) {
        foldBtn.id(`worktree-fold-${w.id}`).role("button").accessibility_label(disclosure).tooltip(disclosure).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
          .on_mouse_up("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
          .on_click((_e, cx) => {
            if (this.closed) return;
            cx.stop_propagation();
            this.restorePaneFocus();
            this.toggleWorktree(w.id, cx);
          });
      }
      foldBtn.child(svg(`mods/echo-icons/ui/chevron-${folded ? "right" : "down"}.svg`).size(12));
      content.child(foldBtn);
    }
    return row.child(content);
  }

  // Keep inspector hover dwell steady across a Space's rows & 3 px gaps without microtask lag.
  updateInspectorHover(spaceId, hovered, cx, active) {
    if (hovered) return this.inspectorHover.update(spaceId, true, cx, active);
    const slotOwner = this.hoveredSlotKey ? this.spaceRows?.rows?.get(this.hoveredSlotKey)?.ownerSpace : null;
    if (slotOwner === spaceId) return;
    this.inspectorHover.update(spaceId, false, cx, active);
  }

  // Agent rows report pointer and keyboard events through the same host flag.
  get keyboardFocus() { return this.keyboardModality; }
  set keyboardFocus(value) { this.keyboardModality = value; }

  setKeyboardModality(keyboard, cx) {
    if (this.closed || this.keyboardModality === keyboard) return;
    this.keyboardModality = keyboard;
    cx?.notify?.();
  }

  clearSearch(cx) {
    if (this.closed) return;
    this.search.set_value("");
    this.search.focus();
    cx.notify();
  }

  renderSearch(t, frame) {
    const clear = Boolean(this.search.value());
    const label = clear ? "Clear search" : "Search tabs, spaces and agents (⌘P)";
    const activate = (_e, cx) => {
      if (this.closed || sidebarBlocked()) return;
      cx.stop_propagation();
      if (clear) this.clearSearch(cx);
      else run("echo-tabs.open-search");
    };
    const action = h_flex().id(clear ? "sidebar-clear" : "command-center").h(20).px(6).rounded(10)
      .items_center().justify_center().flex_none().cursor_pointer().role("button").accessibility_label(label).tooltip(label)
      .text_size(10).text_color(t.muted).bg(glassMaterial(t, frame.look).badge)
      .hover(s => s.text_color(t.foreground).bg(t.hover))
      .when(Boolean(this.searchFocus), el => el.track_focus(this.searchFocus).tab_stop(true)
        .focus(s => s.border_1().border_color(contrastSafeFocusColor(t, frame.look))))
      .on_click(activate).on_key_down((e, c) => {
        if (!e.is_held && ["enter", "space"].includes(e.keystroke ?? e.key)) activate(e, c);
      })
      .child(clear ? svg("mods/echo-icons/ui/x.svg").size(12) : "⌘P");
    return recessedTrack(h_flex().id("sidebar-search").h(28).flex_none().pl(8).pr(4).gap(6).items_center(), t, 10, frame.look)
      .border_1().border_color(this.searchFocused ? contrastSafeFocusColor(t, frame.look) : t.border)
      .child(svg("mods/echo-icons/ui/search.svg").size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).h_full()
        .on_key_down((e, c) => {
          if (this.closed || !this.firstMatch || !["down", "arrowdown"].includes(e.keystroke ?? e.key)) return;
          const { kind, key } = this.firstMatch;
          const focus = (kind === "space" ? this.rowFocus : this.agentsList.rowFocus).get(key);
          if (!focus) return;
          c.stop_propagation();
          this.setKeyboardModality(true, c);
          focus.focus();
        })
        .child(Input.new(this.search).size_full().text_size(12).text_color(t.foreground)
          .accessibility_label("Search workspaces and agents")))
      .child(action);
  }

  cancelFilterDrag() {
    const drag = this.filterScrub;
    this.filterScrub = null;
    this.suppressFilterClick = true;
    if (drag.focus?.is_focused?.()) this.restorePaneFocus();
  }

  renderFilterToggle(t, frame, mode, counts) {
    const width = this.edges.width || 244;
    const compact = width < 232, wide = width >= 368;
    const labels = FILTERS.map(item => wide || (!compact && item.id === mode));
    const widths = FILTERS.map((item, i) => labels[i] ? item.width : i ? 44 : 30);
    const extra = (width - OUTER_LEFT - OUTER_RIGHT - 4 - widths.reduce((a, b) => a + b)) / widths.length;
    let x = 2;
    const segments = widths.map(w => {
      const left = x;
      x += w + extra;
      return { left, width: w + extra, center: (left + x) / 2 };
    });
    const selected = FILTERS.findIndex(item => item.id === mode);
    const { zoom, reduced } = frame;
    const pending = this.filterScrub;
    if (pending && (!frame.active || pending.mode !== mode || pending.width !== width || pending.zoom !== zoom)) {
      this.cancelFilterDrag();
    }
    const scrub = this.filterScrub;
    // Keep labels and the tree fixed until release. Interpolate the lens between unequal tab centers.
    const follow = (drag, event) => {
      const dx = (event.position?.x - drag.startX) / zoom;
      if (!Number.isFinite(dx) || (!drag.pill && Math.abs(dx) < 4)) return false;
      const pointer = Number.isFinite(event.local_position?.x) ? event.local_position.x / zoom : drag.origin + dx;
      if (drag.pointer === pointer) return false;
      drag.pointer = pointer;
      const target = segments.findIndex(s => pointer < s.left + s.width);
      drag.target = target < 0 ? segments.length - 1 : target;
      const right = segments.findIndex(s => pointer < s.center);
      if (reduced || right <= 0) {
        drag.pill = segments[drag.target];
      } else {
        const a = segments[right - 1], b = segments[right];
        const fraction = (pointer - a.center) / (b.center - a.center);
        drag.pill = { left: a.left + (b.left - a.left) * fraction, width: a.width + (b.width - a.width) * fraction };
      }
      this.suppressFilterClick = true;
      return true;
    };
    const spring = (el, prop, motion = SEGMENT_SPRING) => springMotion(el, prop, motion, reduced, reduced);
    const track = recessedTrack(h_flex().id("sidebar-filter").h(28).flex_none().p(2).items_center()
      .role("tab_list").accessibility_label("Filter workspaces"), t, 14, frame.look)
      .when(Boolean(scrub), el => el.on_window_mouse_move((event, c) => {
        if (this.closed || this.filterScrub !== scrub) return;
        if (event.pressed_button !== "left" || !activeWindow()) {
          this.cancelFilterDrag();
          c.notify();
        } else {
          const firstMove = !scrub.pill;
          if (!follow(scrub, event)) return;
          // Escape travels the focus path. Keep an active search input in that path.
          if (firstMove && !this.searchFocused) scrub.focus?.focus?.();
          c.notify();
        }
      }))
      .on_window_mouse_up("left", (event, c) => {
        const drag = this.filterScrub;
        if (this.closed || !drag) return;
        const valid = activeWindow() && !sidebarBlocked() && drag.mode === this.activeFilter();
        if (valid) follow(drag, event);
        if (!valid || (drag.pill && drag.target === selected)) {
          if (valid) this.boostFilterPill(c);
          this.cancelFilterDrag();
        } else {
          this.filterScrub = null;
          if (drag.pill) this.setFilter(FILTERS[drag.target].id, c);
        }
        c.notify();
      });
    const pill = scrub?.pill ?? segments[selected];
    const lifted = Boolean(scrub) && !reduced;
    const boosted = !reduced && Boolean(scrub || this.filterBoostTimer);
    const thumb = crystalPill(div().id("sidebar-filter-selection").absolute().top(lifted ? 1 : 2).left(pill.left)
      .w(pill.width).h(lifted ? 26 : 24), t, lifted ? 13 : 12, { look: frame.look, elevated: lifted, boosted });
    const motion = scrub?.pill ? SCRUB_SPRING : SEGMENT_SPRING;
    spring(spring(thumb, "top", LIFT_SPRING), "height", LIFT_SPRING);
    track.child(spring(spring(thumb, "left", motion), "width", motion));
    FILTERS.forEach(({ id, label, icon, text, ink, dark, light }, i) => {
      const focus = this.filterFocus[id], count = counts[id];
      const tip = count == null ? label : `${label} (${count})`;
      const tab = h_flex().id(`sidebar-filter-${id}`).w(segments[i].width).h(24).flex_none().overflow_hidden()
        .items_center().justify_center().rounded(12).role("tab").aria_selected(mode === id)
        .accessibility_label(tip).when(!scrub, el => el.tooltip(tip)).cursor_pointer().text_size(11.5)
        .text_color(mode === id ? t.foreground : t.muted)
        .when(mode !== id, el => el.hover(s => s.bg(t.hover).text_color(t.foreground))
          .active(s => s.bg(t.selected)))
        .when(Boolean(focus), el => el.track_focus(focus).tab_stop(true)
          .when(!scrub, tab => tab.focus(s => s.border_1().border_color(contrastSafeFocusColor(t, frame.look)))))
        .on_key_down((e, c) => {
          if (this.closed) return;
          const key = (e.keystroke ?? e.key)?.replace(/^arrow/, "");
          if (!["left", "right", "enter", "space"].includes(key)) return;
          c.stop_propagation();
          this.setKeyboardModality(true, c);
          const delta = key === "left" ? -1 : key === "right" ? 1 : 0;
          const next = FILTERS[(i + delta + FILTERS.length) % FILTERS.length].id;
          this.filterFocus[next]?.focus?.();
          this.setFilter(next, c, true);
        })
        .on_mouse_down("left", (e, c) => {
          if (this.closed || sidebarBlocked()) return;
          c.stop_propagation();
          this.suppressFilterClick = false;
          const startX = e.position?.x;
          const local = e.local_position?.x ?? (startX - e.bounds?.x);
          if (!Number.isFinite(startX) || !Number.isFinite(local) || !activeWindow()) return;
          this.keyboardModality = false;
          this.filterScrub = { startX, origin: segments[i].left + local / zoom, width, mode, zoom, focus };
          c.notify();
        })
        .on_click((_e, c) => {
          if (this.closed || this.suppressFilterClick || sidebarBlocked()) return;
          this.keyboardModality = false;
          this.setFilter(id, c);
        })
        .child(svg(`mods/echo-spaces/${icon}.svg`).size(15).flex_none())
        .child(spring(div().id(`filter-label-${id}`).w(labels[i] ? text : 0).flex_none().overflow_hidden()
          .opacity(labels[i] ? 1 : 0).transition("opacity", { duration: frame.reduced ? 0 : 120 })
          .child(div().ml(4).font_medium().whitespace_nowrap().child(label)), "width"));
      if (count != null) {
        tab.child(h_flex().ml(4).h(14).min_w(14).px(1).flex_none().items_center().justify_center()
          .rounded(7).text_size(9).font_semibold().text_color(count ? t[ink] : t.foreground)
          .bg(count ? (frame.dark ? dark : light) : t.selected).child(count > 9 ? "9+" : String(count)));
      }
      track.child(spring(tab, "width"));
    });
    return track;
  }

  render(cx) {
    if (this.closed) return div();
    if (this.navigationOnly) return div().h(0);
    if (windowVisible() && this.pending.size) afterRender(this, cx, c => this.refreshGit([], c));
    const phase = shared(sidebarMotionKey);
    if (sidebarBlocked(phase) && (!this.lastSidebarExit || phase.serial !== this.lastSidebarExit.serial)) {
      this.lastSidebarExit = phase;
      this.reveal.pendingHover = null;
      this.hoveredScrollbars?.clear();
      stopScrollThumbs(this, cx);
      this.inspectorHover?.clear();
      this.hoveredSpace = null;
      this.pressed = null;
      this.over = null;
      this.dragged = false;
      this.dragAnchor = null;
      this.dragTargets = null;
      this.dragSettleUntil = 0;
      this.hoveredMachineBtn = null;
      this.hoveredMachineRow = null;
      this.agentsList.hovered = null;
      this.agentsList.hoveredRadar = null;
      this.agentsList.hoveredFocusKey = null;
      if (phase.kind === "exit") this.restorePaneFocus();
    }
    const t = palette(), frame = renderLook(t), spaceList = spaces(), paneList = panes();
    const p = props();
    const unified = !p?.continuousTop;
    const sidebar = v_flex().size_full().min_h(0).overflow_hidden();
    if (unified && p?.trafficClearance !== false) {
      sidebar.child(div().id("sidebar-traffic-clearance").h(38).flex_none());
    }
    sidebar.child(this.renderSpaces(t, spaceList, paneList, cx, phase, frame));
    return this.sidebarSurface.render(
      this.material.render("sidebar", sidebar, t, radius, "fill", unified ? "full" : "bottom", false, frame.look, frame.reduced).id("hig-sidebar"),
      { lead: unified, phase, reduced: frame.reduced },
    );
  }

  revealBounds() {
    const { activeTop, activeHeight, activeSpanTop, activeGroupVisible } = this;
    if (!activeGroupVisible || activeTop <= activeSpanTop) return { top: activeTop, height: activeHeight };
    const bottom = activeTop + activeHeight;
    const viewport = this.edges.viewport;
    const header = Math.max(TOP_INSET, activeSpanTop - GROUP_PAD);
    if (viewport > 0 && bottom - header <= viewport) return { top: header, height: bottom - header };
    return { top: activeTop, height: activeHeight };
  }

  revealActive(cx) {
    if (this.activeAt < 0 || this.pressed || this.dropPreview) return;
    const { top, height } = this.revealBounds();
    this.reveal.snapTo(this, top, height, cx);
  }

  renderSpaces(t, sp = spaces(), ps = panes(), cx, sidebarPhase = shared(sidebarMotionKey), frame = renderLook(t)) {
    const hostMachines = machines();
    const material = glassMaterial(t, frame.look);
    const hidden = sidebarBlocked(sidebarPhase);
    if (hidden) {
      this.filterScrub = null;
      if (this.reveal.isAutoScrolling()) this.resumeReveal = true;
      this.reveal.cancel();
      this.hoveredSpace = null;
      this.hoveredSlotKey = null;
      clearScrollHover(this);
      clearScrollHover(this.agentsList);
      this.reveal.pendingHover = null;
      this.hoveredMachineRow = null;
      this.hoveredMachineBtn = null;
      this.inspectorHover?.clear();
      this.agentsList.hovered = null;
      this.agentsList.hoveredRadar = null;
      this.agentsList.hoveredFocusKey = null;
    }
    if (this.agentsList.pointerFocusKey && !this.agentsList.rowFocus?.get(this.agentsList.pointerFocusKey)?.is_focused?.()) {
      this.agentsList.pointerFocusKey = null;
    }
    const ids = new Set(sp.map(p => p.id));
    const existingColors = shared("space.colors") ?? {};
    const existingKeys = Object.keys(existingColors);
    const changed = existingKeys.some(id => !ids.has(id)) || sp.some(p => p.name !== "~" && !existingColors[p.id]);
    if (changed) {
      const projectColors = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
      const kept = {};
      const colorCounts = Object.fromEntries(projectColors.map(c => [c, 0]));
      for (const [id, color] of Object.entries(existingColors)) {
        if (!ids.has(id)) continue;
        kept[id] = color;
        if (Object.hasOwn(colorCounts, color)) colorCounts[color]++;
      }
      for (const p of sp) {
        if (kept[p.id] || p.name === "~") continue;
        let best = projectColors[0];
        for (let i = 1; i < projectColors.length; i++) {
          const c = projectColors[i];
          if (colorCounts[c] < colorCounts[best]) best = c;
        }
        kept[p.id] = best;
        colorCounts[best]++;
      }
      setShared("space.colors", kept);
    }

    const hostMachinesKey = JSON.stringify(hostMachines.map(m => m.name).sort());
    if (this.lastHostMachinesKey !== undefined && hostMachinesKey !== this.lastHostMachinesKey && windowVisible()) {
      afterRender(this, cx, c => this.refreshMachines(c));
    }
    this.lastHostMachinesKey = hostMachinesKey;

    const query = this.search.value().trim().toLowerCase(), mode = this.activeFilter();
    this.syncFilter(query, mode);
    const snapshot = this.agentsList.prepare(sp, ps);
    this.agentsList.filterTree(snapshot, sp, query, mode);
    const buttons = this.hoveredMachineBtn != null || this._scrollButtonHover?.key != null
      || this.reveal.pendingHover?.startsWith("machine-") ? new Set() : null;
    const { rows: grouped, focusKeys } = this.buildUnifiedRows(t, sp, ps, frame, snapshot, buttons, hostMachines, material);
    if (this.agentsList.needsFocusSync(focusKeys)) this.agentsList.primeFocus(cx);

    this.firstMatch = snapshot.matches && grouped.find(row => {
      if (row.kind === "space") return snapshot.spaceMatches?.has(row.key);
      if (row.kind === "agent") return snapshot.matches.has(row.data.a.address);
      if (row.kind === "subagent") return snapshot.matches.has(row.data.terminal.address);
      return false;
    });
    const groupedKeySet = new Set(grouped.map(r => r.key));
    clearScrollHover(this, null, key => buttons?.has(key) || groupedKeySet.has(key));
    if (!groupedKeySet.has(this.hoveredSpace)) this.hoveredSpace = null;
    if (this.hoveredMachineRow != null && !groupedKeySet.has(`heading-${this.hoveredMachineRow}`)) this.hoveredMachineRow = null;
    if (!buttons?.has(this.hoveredMachineBtn)) this.hoveredMachineBtn = null;
    const agentsList = this.agentsList;
    if (agentsList.hovered && !groupedKeySet.has(`ag:${agentsList.hovered}`)) agentsList.hovered = null;
    const hoverKey = agentsList.hoveredFocusKey;
    if (hoverKey && !(hoverKey.startsWith("radar:") ? focusKeys.includes(hoverKey) : groupedKeySet.has(hoverKey))) {
      agentsList.hoveredFocusKey = null;
    }
    if (this.hoveredSlotKey && !groupedKeySet.has(this.hoveredSlotKey)) this.hoveredSlotKey = null;
    const dwellSpace = this.inspectorHover.id;
    if (dwellSpace && !groupedKeySet.has(dwellSpace)) this.inspectorHover.clear();
    this.scheduleOrder(cx, sp, grouped, hostMachines);

    const rowLook = frame.look, reduced = frame.reduced;
    const activeSpaceId = sp.find(s => s.active)?.id ?? null;
    const activeAvatar = avatarMaterial(t, true, rowLook), inactiveAvatar = avatarMaterial(t, false, rowLook);
    const controls = new Map(grouped.filter(row => row.element || row.renderElement).map(row => [row.key, row.renderElement ?? row.element]));

    // Determine the single active selection target across the entire unified tree:
    //   Subagent > Agent > parent Agent (if subagent folded) > active Space (plain terminal / Space folded).
    // Guard against stale/fallback focusedAgent values belonging to a non-active Space.
    const shown = snapshot.shown;
    const ownerAgent = snapshot.ownerAgent;
    const ownerAddr = ownerAgent?.address ?? null;
    const agentInActiveSpace = Boolean(shown && (!activeSpaceId || !ownerAgent?.space || ownerAgent.space === activeSpaceId));
    let activeKey = null;
    if (agentInActiveSpace && groupedKeySet.has(`sub:${shown}`)) activeKey = `sub:${shown}`;
    else if (agentInActiveSpace && groupedKeySet.has(`ag:${shown}`)) activeKey = `ag:${shown}`;
    else if (agentInActiveSpace && ownerAddr && groupedKeySet.has(`ag:${ownerAddr}`)) activeKey = `ag:${ownerAddr}`;
    else if (activeSpaceId && groupedKeySet.has(activeSpaceId)) activeKey = activeSpaceId;
    else if (activeSpaceId && this.lastActiveParent && groupedKeySet.has(this.lastActiveParent)) activeKey = this.lastActiveParent;

    this.spaceRows ??= new RefreshRows();
    const disclosure = JSON.stringify([
      [...this.folded],
      [...this.foldedTrees],
      [...this.agentsList.folded],
      [...this.agentsList.deepFamilies],
    ]);
    const rows = grouped.map(({ element, renderElement, ...row }) => row);
    let list = this.spaceRows.reconcile(this.filterKey, rows, disclosure, undefined, reduced);
    if (reduced && this.spaceRows.effects.size) {
      this.spaceRows.cancel();
      this.spaceRows.effects.clear();
      list = rows;
    }
    const keep = id => ids.has(id) || this.spaceRows.effects.has(id);
    for (const id of this.shown) if (!keep(id)) this.shown.delete(id);
    for (const id of Object.keys(this.born)) if (!keep(id)) delete this.born[id];
    const readyMachines = new Set(hostMachines.filter(m => m.layout === "ready").map(m => m.name));
    const connectedMachines = new Set(this.machines.filter(m => m.state === "connected").map(m => m.name));
    for (const id of this.foldedTrees) {
      if (keep(id)) continue;
      const slash = id.indexOf("/");
      if (slash > 0) {
        const machineName = id.slice(0, slash);
        if (connectedMachines.has(machineName) && readyMachines.has(machineName)) this.foldedTrees.delete(id);
      } else if (sp.length > 0) {
        this.foldedTrees.delete(id);
      }
    }

    const driver = this.gitTailMotion.driver("spaces");
    const rowDriver = this.spaceRows.driver("space-rows");
    // Logical active row keeps aria_selected=true even on its 0-height seed frame,
    // while lensTarget walks up to the nearest painted ancestor so the lens never flashes blank.
    const activeTarget = activeKey ? this.spaceRows.rows.get(activeKey) ?? null : null;
    let lensTarget = activeTarget;
    while (lensTarget && !this.spaceRows.height(lensTarget, lensTarget.height)) {
      const parent = lensTarget.kind === "subagent" ? `ag:${lensTarget.data.owner}`
        : lensTarget.kind === "agent" ? lensTarget.ownerSpace : lensTarget.data.parent;
      lensTarget = this.spaceRows.rows.get(parent) ?? null;
    }
    this.activeAt = -1;
    let lensAt = -1;

    // Single O(N) layout pass: compute row offsets, Space group spans, active lens pose,
    // and straight vertical indent guides spanning the visible children.
    let offset = TOP_INSET, top = TOP_INSET, lensOffset = TOP_INSET;
    const origTops = new Map();
    const rowSlots = new Map();
    const groupSpans = new Map(); // ownerRootSpace -> { top, bottom, count, hasRoot }
    const liveKeys = [];
    const openGuides = new Map(); // level -> { start, end, ownerRootSpace, ownerKey, seeded }
    const finishedGuides = [];
    const closeGuidesFrom = minLevel => {
      for (let level = 3; level >= minLevel; level--) {
        const g = openGuides.get(level);
        if (!g) continue;
        openGuides.delete(level);
        if (g.start !== null && g.end !== null && (g.end > g.start + 1 || g.seeded)) {
          finishedGuides.push({
            level, start: g.start, end: g.end,
            ownerRootSpace: g.ownerRootSpace, ownerKey: g.ownerKey, seeded: Boolean(g.seeded && g.end <= g.start + 1),
          });
        }
      }
    };

    const rowGaps = new Map();
    let seenVisible = false;
    for (const [index, row] of list.entries()) {
      const slot = this.spaceRows.height(row, row.height + ROW_GAP);
      const removed = this.spaceRows.removed(row);
      if (!removed) liveKeys.push(row.key);
      const gap = slot > 0 ? groupGap(row, seenVisible) : 0;
      rowGaps.set(row.key, gap);
      offset += gap;
      if (slot > 0) seenVisible = true;
      const rowTop = offset - TOP_INSET;
      row.selected = !removed && row === activeTarget;
      if (row.data) row.data.selected = row.selected;
      if (row.selected) {
        this.activeAt = index;
        top = offset;
      }
      if (!removed && row === lensTarget) {
        lensAt = index;
        lensOffset = offset;
      }
      origTops.set(row.key, rowTop);
      rowSlots.set(row.key, slot);

      if (slot > 0) {
        const depth = row.depth ?? 0;
        const liveH = Math.max(0, slot - ROW_GAP);
        if (liveH > 0 && row.ownerRootSpace) {
          const liveBot = rowTop + liveH;
          const existing = groupSpans.get(row.ownerRootSpace);
          const isRoot = row.kind === "space" && row.key === row.ownerRootSpace;
          if (!existing) {
            groupSpans.set(row.ownerRootSpace, { top: rowTop, bottom: liveBot, count: 1, hasRoot: isRoot });
          } else {
            if (rowTop < existing.top) existing.top = rowTop;
            if (liveBot > existing.bottom) existing.bottom = liveBot;
            existing.count++;
            if (isRoot) existing.hasRoot = true;
          }
        }
        const maxGuideLvl = Math.min(depth - 1, 3);
        if (removed) {
          if (liveH > 0) {
            for (let lvl = 1; lvl <= maxGuideLvl; lvl++) {
              const g = openGuides.get(lvl);
              if (!g) continue;
              if (g.start === null) g.start = offset;
              g.end = Math.max(g.end ?? offset, offset + liveH);
            }
          }
        } else if (depth === 0) {
          closeGuidesFrom(1);
        } else {
          closeGuidesFrom(depth);
          if (liveH > 0) {
            for (let lvl = 1; lvl <= maxGuideLvl; lvl++) {
              const g = openGuides.get(lvl);
              if (!g) continue;
              if (g.start === null) g.start = offset;
              g.end = Math.max(g.end ?? offset, offset + liveH);
            }
          }
          // Indentation stops at depth 4, so depth 3 owns the last guide.
          if ((row.kind === "space" || row.kind === "agent" || row.kind === "subagent") && depth >= 1 && depth <= 3) {
            openGuides.set(depth, { start: null, end: null, ownerRootSpace: row.ownerRootSpace ?? null, ownerKey: row.key, seeded: false });
          }
        }
      } else if (!removed) {
        const fx = this.spaceRows.effects.get(row.key);
        if (fx?.kind === "add" && fx.resizing && fx.seed) {
          // Unfold Frame 0 (seed): anchor incoming guides at height 0 so Frame 1 tweens 1:1 with RefreshRows.
          const depth = row.depth ?? 0;
          const maxGuideLvl = Math.min(depth - 1, 3);
          for (let lvl = 1; lvl <= maxGuideLvl; lvl++) {
            const g = openGuides.get(lvl);
            if (!g) continue;
            if (g.start === null) { g.start = offset; g.end = offset; g.seeded = true; }
          }
          if ((row.kind === "space" || row.kind === "agent" || row.kind === "subagent") && depth >= 1 && depth <= 3) {
            openGuides.set(depth, { start: null, end: null, ownerRootSpace: row.ownerRootSpace ?? null, ownerKey: row.key, seeded: false });
          }
        }
      }
      offset += slot;
    }
    closeGuidesFrom(1);

    if (this.pointerFocusSpace && this.pressed !== this.pointerFocusSpace
        && !this.rowFocus.get(this.pointerFocusSpace)?.is_focused?.()) {
      this.pointerFocusSpace = null;
    }
    this.lastOrigTops = origTops;
    const activeRow = this.activeAt >= 0 ? list[this.activeAt] : null;
    const lensRow = lensAt >= 0 ? list[lensAt] : activeRow;
    const height = activeRow?.height ?? 0;
    const activeGroupRootId = activeRow?.ownerRootSpace ?? null;
    const activeSpan = groupSpans.get(activeGroupRootId);
    const activeGroupVisible = Boolean(activeSpan?.hasRoot && activeSpan.count >= 2);
    this.activeTop = top;
    this.activeHeight = height;
    this.activeSpanTop = activeSpan?.hasRoot ? TOP_INSET + activeSpan.top : top;
    this.activeGroupVisible = activeGroupVisible;
    this.edges.setContent(offset + BOTTOM_INSET, this.scroll);

    // Compute Space block vertical spans for drag-and-drop hit-testing across Spaces + nested Agents/Worktrees.
    const liveSpaceRows = list.filter(r => r.kind === "space" && !this.spaceRows.removed(r));
    const blockSpans = new Map();
    this.blockSpans = blockSpans;
    for (const row of list) {
      if (this.spaceRows.removed(row)) continue;
      const rTop = origTops.get(row.key) ?? 0;
      const rBot = rTop + (rowSlots.get(row.key) ?? 0);
      if (row.ownerRootSpace) {
        const existing = blockSpans.get(row.ownerRootSpace);
        if (!existing) blockSpans.set(row.ownerRootSpace, { top: rTop, bottom: rBot });
        else blockSpans.set(row.ownerRootSpace, { top: Math.min(existing.top, rTop), bottom: Math.max(existing.bottom, rBot) });
      }
      if (row.ownerSpace && row.ownerSpace !== row.ownerRootSpace) {
        const existing = blockSpans.get(row.ownerSpace);
        if (!existing) blockSpans.set(row.ownerSpace, { top: rTop, bottom: rBot });
        else blockSpans.set(row.ownerSpace, { top: Math.min(existing.top, rTop), bottom: Math.max(existing.bottom, rBot) });
      }
    }

    const rowOrder = JSON.stringify(liveKeys);
    const disclosureChanged = this.lastDisclosure !== undefined && this.lastDisclosure !== disclosure;
    const orderChanged = this.lastRowOrder !== undefined && this.lastRowOrder !== rowOrder;
    this.lastDisclosure = disclosure;
    this.lastRowOrder = rowOrder;
    if (this.dropPreview && (orderChanged || disclosureChanged || this.dropPreview.order !== JSON.stringify(sp.map(s => s.id)))) {
      this.dropPreview.timer.cancel();
      this.dropPreview = null;
    }

    // Drag preview shifts: shift each Space/Worktree together with its entire visible subtree (agents + subagents).
    const shifts = new Map();
    const from = this.pressed ?? this.dropPreview?.from, over = this.over ?? this.dropPreview?.over;
    const fromRow = from != null && liveSpaceRows.find(r => r.key === from);
    const overRow = over != null && liveSpaceRows.find(r => r.key === over);
    if (fromRow && overRow && fromRow !== overRow
        && (fromRow.data.w.machine ?? null) === (overRow.data.w.machine ?? null)) {
      const machine = fromRow.data.w.machine ?? null;
      const groupSpaceIds = new Set(liveSpaceRows.filter(r => (r.data.w.machine ?? null) === machine).map(r => r.key));
      const plan = dragPlan(this.treeRows, from, over);
      if (plan) {
        const previewIds = moveBlock(this.treeRows.map(row => row.w.id), plan);
        const rowsByDirectSpace = new Map();
        for (const r of list) {
          if (this.spaceRows.removed(r) || !r.ownerSpace || !groupSpaceIds.has(r.ownerSpace)) continue;
          let bucket = rowsByDirectSpace.get(r.ownerSpace);
          if (!bucket) {
            bucket = [];
            rowsByDirectSpace.set(r.ownerSpace, bucket);
          }
          bucket.push(r);
        }
        const firstGroupRow = liveSpaceRows.find(r => groupSpaceIds.has(r.key));
        let py = firstGroupRow ? origTops.get(firstGroupRow.key) - groupGap(firstGroupRow) : 0;
        for (const id of previewIds) {
          const bucket = rowsByDirectSpace.get(id);
          if (!bucket) continue;
          for (const row of bucket) {
            py += groupGap(row);
            shifts.set(row.key, py - (origTops.get(row.key) ?? 0));
            py += rowSlots.get(row.key) ?? 0;
          }
        }
      }
    }

    const wasDragging = Boolean(this.wasDragging);
    const snapDrag = orderChanged || disclosureChanged || reduced;
    const now = Date.now();
    if (snapDrag) this.dragSettleUntil = 0;
    else if (wasDragging && !shifts.size && this.dropPreview == null) {
      this.dragSettleUntil = now + 350;
    }
    const dragMotion = this.dragged || this.dropPreview != null || shifts.size > 0 || this.dragSettleUntil > now;

    // Single gliding selection lens (#space-selection)
    const lensHeight = lensRow ? this.spaceRows.height(lensRow, lensRow.height) : 0;
    const lensVisible = Boolean(lensRow && lensHeight > 0);
    const blocked = hidden || this.pressed !== null || Boolean(this.dropPreview);
    const destination = activeKey ?? activeSpaceId;
    const switched = destination !== this.revealed;
    if (switched) {
      clearScrollHover(this);
      this.reveal.clearManual(this);
    }
    if (!blocked) this.revealed = destination;
    const dragSpring = shifts.size || wasDragging;
    const lensTop = (lensRow === activeRow ? top : lensOffset) - TOP_INSET + (shifts.get(lensRow?.key) ?? 0);
    const lensLeft = lensRow ? pillLeftForDepth(lensRow.depth ?? 1) : 0;
    const previous = this.lastLens;
    const sameActive = previous && previous.key === lensRow?.key;
    const tracking = sameActive && !dragSpring;
    const sameActiveShifted = tracking && (lensTop !== previous.top || lensLeft !== previous.left);
    const immediate = (this.wheelSnap && !this.edges.maximum) || this.edges.scrolling() || reduced;
    const resizing = resizingRows(this.spaceRows);
    const inlineSelection = resizing && !dragMotion && lensRow === activeRow;
    const lensFrom = this.reveal.lensFrom(previous);
    const lensDistance = !sameActive && lensFrom ? Math.hypot(lensTop - lensFrom.top, lensLeft - lensFrom.left) : 0;
    const snap = !this.hasRendered || (switched ? immediate : this.resumeReveal) || orderChanged || disclosureChanged || sameActiveShifted;
    if (!hidden) this.resumeReveal = false;
    if (hidden) {
      const nativeY = this.scroll?.offset?.()?.y;
      if (Number.isFinite(nativeY)) this.edges.setOffset(this.edges.maximum > 0 ? Math.abs(nativeY) : 0);
    }
    // A refresh of the agent rows can consume the first reveal before the new list
    // is measured. Keep a nonzero restore target for one more layout pass.
    const retry = !switched && !blocked && !isScrollThumbActive(this, "glass-spaces-list");
    const resetOffset = this.filterOffset ?? (retry ? this.filterRetry : null);
    this.filterRetry = this.filterOffset > 0 ? this.filterOffset : null;
    this.filterOffset = null;
    if (resetOffset != null) {
      this.reveal.interrupt();
      // The native handle can still describe the previous filter's shorter list.
      this.edges.content = this.edges.lastEstimatedContent;
    }
    const travel = hidden || resetOffset != null ? null : this.reveal.render(this, {
      activeKey: lensVisible ? lensRow.key : null, ...this.revealBounds(),
      changed: switched || !previous, snap, reduced, zoomScale: frame.zoom,
      lensDistance, lensFrom, blocked, resizing,
    });
    if (this.reveal.isAutoScrolling()) {
      const treeAgentFocus = this.agentsList.hoveredFocusKey && !this.agentsList.hoveredFocusKey.startsWith("radar:")
        ? this.agentsList.hoveredFocusKey : null;
      if (this.hoveredSpace) this.reveal.deferHover(this.hoveredSpace, true);
      else if (treeAgentFocus) this.reveal.deferHover(treeAgentFocus, true);
      else if (this.hoveredSlotKey) this.reveal.deferHover(this.hoveredSlotKey, true);
      else if (this.hoveredMachineBtn != null) this.reveal.deferHover(this.hoveredMachineBtn, true);
      else if (this.hoveredMachineRow != null) this.reveal.deferHover(`heading-${this.hoveredMachineRow}`, true);
      this.hoveredSpace = null;
      this.hoveredSlotKey = null;
      this.hoveredMachineRow = null;
      this.hoveredMachineBtn = null;
      this.agentsList.hovered = null;
      if (treeAgentFocus) this.agentsList.hoveredFocusKey = null;
      this.inspectorHover?.clear();
      for (const [id, fade] of this.agentsList.pinFades ?? []) {
        fade?.clear?.();
        this.agentsList.pinFades.delete(id);
      }
    } else {
      const landing = this.reveal.takeHover();
      if (buttons?.has(landing)) this.hoveredMachineBtn = landing;
      else if (landing && groupedKeySet.has(landing)) {
        if (landing.startsWith("heading-")) this.hoveredMachineRow = landing.slice(8);
        else if (ids.has(landing)) this.hoveredSpace = landing;
        else if (landing.startsWith("ag:") || landing.startsWith("sub:") || landing.startsWith("more:")) {
          this.agentsList.hoveredFocusKey = landing;
          this.agentsList.hovered = landing.startsWith("ag:") ? landing.slice(3) : null;
        }
        const owner = this.spaceRows.rows.get(landing)?.ownerSpace;
        if (owner && cx?.timer) this.inspectorHover.update(owner, true, cx, owner === activeSpaceId);
      }
    }

    // GPUI keeps each fading cross-Space card in place (opacity only).
    // During same-Space fold/unfold (resizing), geometry tweens 1:1 with RefreshRows (ENTER_MS/EXIT_MS).
    const suppressCards = dragMotion || hidden;
    const snapCards = !this.hasRendered || immediate || reduced || checking();
    const prevSlotStates = [this.groupSlotState[0], this.groupSlotState[1]];
    const previousGroup = this.groupSlotState[this.activeGroupSlot];
    if (suppressCards || (orderChanged && !resizing)) {
      this.groupSlotState.fill(null);
      this.hoverSlotState.fill(null);
    }
    const groupPose = (id, span, prev = null) => {
      const top = span.top - GROUP_PAD;
      const height = span.bottom - span.top + GROUP_PAD * 2;
      let geoMotion = null;
      if (resizing && !snapCards && prev && prev.id === id) {
        const dt = top - prev.top, dh = height - prev.height;
        geoMotion = {
          top: dt !== 0 ? { duration: dt > 0 ? ENTER_MS : EXIT_MS, easing: dt > 0 ? "ease-out" : "ease-in" }
            : prev.geoMotion?.top ?? null,
          height: dh !== 0 ? { duration: dh > 0 ? ENTER_MS : EXIT_MS, easing: dh > 0 ? "ease-out" : "ease-in" }
            : prev.geoMotion?.height ?? null,
        };
      }
      return { id, top, height, geoMotion };
    };
    const showGroup = activeGroupVisible && !suppressCards;
    if (showGroup) {
      const switchingGroup = Boolean(previousGroup && previousGroup.id !== activeGroupRootId);
      if (switchingGroup) this.activeGroupSlot ^= 1;
      const slotPrev = switchingGroup ? null : prevSlotStates[this.activeGroupSlot];
      this.groupSlotState[this.activeGroupSlot] = groupPose(activeGroupRootId, activeSpan, slotPrev);
    } else if (!suppressCards && resizing && activeSpan?.hasRoot) {
      // Active Space collapsed to 1 row (fold shrink or unfold seed): anchor 1-row pose so height tweens 1:1 with RefreshRows.
      const slotPrev = previousGroup?.id === activeGroupRootId ? previousGroup : null;
      this.groupSlotState[this.activeGroupSlot] = groupPose(activeGroupRootId, activeSpan, slotPrev);
    }
    // Keep any inactive dissolving G1 slot aligned if rows above folded/unfolded.
    const inactiveIdx = this.activeGroupSlot ^ 1;
    const inactivePose = this.groupSlotState[inactiveIdx];
    if (inactivePose && !suppressCards && (!orderChanged || resizing)) {
      const inactiveSpan = groupSpans.get(inactivePose.id);
      if (inactiveSpan?.hasRoot) {
        this.groupSlotState[inactiveIdx] = groupPose(inactivePose.id, inactiveSpan, inactivePose);
      } else if (disclosureChanged) {
        this.groupSlotState[inactiveIdx] = null;
      }
    }

    const hoverSuppressed = suppressCards || this.pressed !== null || this.reveal.isAutoScrolling() || this.edges.scrolling();
    const treeHover = agentsList.hoveredFocusKey?.startsWith("radar:") ? null : agentsList.hoveredFocusKey;
    const hoverTarget = this.hoveredSpace ?? treeHover ?? this.hoveredSlotKey ?? (agentsList.hovered ? `ag:${agentsList.hovered}` : null);
    const hoverRow = hoverSuppressed ? null : this.spaceRows.rows.get(hoverTarget);
    const hoverRoot = hoverRow?.ownerRootSpace;
    const hoverSpan = hoverRoot !== activeGroupRootId && groupSpans.get(hoverRoot);
    let hoverOpacity = 0;
    if (hoverSpan?.hasRoot && hoverSpan.count >= 2) {
      const previousHover = this.hoverSlotState[this.activeHoverSlot];
      const switchingHover = Boolean(previousHover && previousHover.id !== hoverRoot);
      if (switchingHover) this.activeHoverSlot ^= 1;
      this.hoverSlotState[this.activeHoverSlot] = groupPose(hoverRoot, hoverSpan, switchingHover ? null : previousHover);
      hoverOpacity = hoverRow.kind === "space" && !hoverRow.worktree ? 1 : 0.55;
    }
    const cardSlot = (pose, index, ghost) => {
      if (ghost && pose?.id === activeGroupRootId) {
        this.hoverSlotState[index] = null;
        pose = null;
      }
      const opacity = ghost ? (index === this.activeHoverSlot ? hoverOpacity : 0)
        : Number(showGroup && index === this.activeGroupSlot);
      const duration = !pose || snapCards ? 0 : ghost ? (opacity ? 120 : 90) : (opacity ? 160 : 140);
      const topMotion = !pose || snapCards ? null : pose.geoMotion?.top;
      const heightMotion = !pose || snapCards ? null : pose.geoMotion?.height;
      let base = div().id(`space-group-${ghost ? "hover" : "slot"}-${index}`).absolute()
        .ml(OUTER_LEFT).mr(OUTER_RIGHT).mt(TOP_INSET).left(0).right(0)
        .top(pose?.top ?? 0).h(pose?.height ?? 0).rounded(GROUP_RADIUS).overflow_hidden()
        .opacity(opacity)
        .transition("opacity", { duration, easing: opacity ? "ease-out" : "ease-in" })
        .transition("top", topMotion ?? { duration: 0, easing: "ease-out" })
        .transition("height", heightMotion ?? { duration: 0, easing: "ease-out" });
      if (!pose) return base;
      if (!ghost) return paintSpaceGroupCard(base, t, rowLook, GROUP_RADIUS);
      const spineTop = GROUP_PAD + SPACE_HEIGHT + ROW_GAP + 2;
      return paintSpaceGroupHover(base, t, rowLook)
        .child(div().absolute().left(guideXForDepth(1) - 1).top(spineTop - 1).w(1)
          .h(Math.max(0, pose.height - spineTop - GROUP_PAD - 2))
          .bg(withAlpha(t.foreground, rowLook.contrast ? "99" : rowLook.dark ? "38" : "2a")));
    };

    this.hasRendered = true;
    this.lastLens = lensVisible ? { key: lensRow.key, top: lensTop, left: lensLeft, height: lensHeight } : null;

    let lens = null;
    if (lensVisible) {
      const snapLens = !previous || snap || immediate || travel?.hold || checking() || (switched && this.reveal.manuallyScrolled);
      const activeDragged = Boolean(this.dragged && (
        this.pressed === lensRow.key
        || lensRow.ownerSpace === this.pressed
        || lensRow.ownerRootSpace === this.pressed
      ));
      const pose = travel?.hold ?? this.lastLens;
      const lensBase = div().id("space-selection").absolute().ml(OUTER_LEFT).mr(OUTER_RIGHT).mt(TOP_INSET)
        .top(pose.top).left(pose.left).right(GROUP_PAD).h(pose.height).rounded(PILL_RADIUS).overflow_hidden();
      lens = activeDragged || inlineSelection ? lensBase.opacity(0) : spaceLens(lensBase, rowLook, PILL_RADIUS);
      const synced = !dragSpring && travel?.scrollMotion?.duration > 0;
      const policy = travelSpring(lensDistance, LENS_SPRING);
      for (const prop of ["top", "left", "height"]) {
        const spring = prop === "top" && dragSpring ? NEIGHBOR_SPRING : policy;
        lens = springMotion(lens, prop, spring, snapLens || synced || inlineSelection, reduced);
        if (synced) lens = lens.transition(prop, travel?.scrollMotion);
      }
    }
    this.wasDragging = shifts.size > 0;
    this.wheelSnap = false;

    const heading = v_flex().id("sidebar-heading").ml(OUTER_LEFT).mr(OUTER_RIGHT).pt(6).pb(5).gap(6).flex_none()
      .child(this.renderSearch(t, frame))
      .child(this.renderFilterToggle(t, frame, mode, snapshot.counts));

    const radarCard = this.agentsList.renderRadar(snapshot, t, frame, this, cx, activeSpaceId, material);

    // Keep both ends of each guide clear of the card corners.
    const guideInk = rowLook.contrast
      ? withAlpha(t.dim, "80")
      : withAlpha(t.foreground, rowLook.dark ? "1a" : "15");
    const activeGuideInk = rowLook.active
      ? withAlpha(t.accent, rowLook.contrast ? "cc" : (rowLook.dark ? "84" : "94"))
      : withAlpha(t.foreground, rowLook.dark ? "2e" : "28");
    const prevGuidePoses = this.guidePoses ?? new Map();
    const nextGuidePoses = new Map();
    const guides = [];
    if (!dragMotion && !hidden) {
      const resetGuides = orderChanged && !resizing;
      for (const g of finishedGuides) {
        const key = `${g.level}:${g.ownerKey ?? g.ownerRootSpace ?? ""}`;
        const guideTop = g.start + 2;
        const guideH = g.seeded ? 0 : Math.max(0, g.end - g.start - 4);
        const guideOpacity = guideH > 0 ? 1 : 0;
        const prev = resetGuides ? null : prevGuidePoses.get(key);
        let topMotion = null, heightMotion = null, opacityMotion = null;
        if (resizing && !snapCards && prev) {
          const dt = guideTop - prev.top, dh = guideH - prev.height;
          topMotion = dt !== 0 ? { duration: dt > 0 ? ENTER_MS : EXIT_MS, easing: dt > 0 ? "ease-out" : "ease-in" } : prev.topMotion ?? null;
          heightMotion = dh !== 0 ? { duration: dh > 0 ? ENTER_MS : EXIT_MS, easing: dh > 0 ? "ease-out" : "ease-in" } : prev.heightMotion ?? null;
          if (guideOpacity !== prev.opacity) opacityMotion = { duration: guideOpacity ? ENTER_MS : EXIT_MS, easing: guideOpacity ? "ease-out" : "ease-in" };
        }
        nextGuidePoses.set(key, {
          level: g.level, ownerRootSpace: g.ownerRootSpace, ownerKey: g.ownerKey,
          top: guideTop, height: guideH, opacity: guideOpacity, topMotion, heightMotion,
        });
        const isActiveSpine = activeGroupVisible && g.level === 1 && g.ownerRootSpace === activeGroupRootId;
        const el = div().id(`tree-guide-${g.level}-${g.ownerKey ?? g.ownerRootSpace ?? guides.length}`).absolute()
          .left(OUTER_LEFT + guideXForDepth(g.level)).top(guideTop).w(1).h(guideH)
          .bg(isActiveSpine ? activeGuideInk : guideInk)
          .opacity(guideOpacity)
          .transition("top", topMotion ?? { duration: 0, easing: "ease-out" })
          .transition("height", heightMotion ?? { duration: 0, easing: "ease-out" })
          .transition("opacity", opacityMotion ?? { duration: 0, easing: "ease-out" });
        guides.push(el);
      }
      if (resizing && !snapCards && !resetGuides) {
        for (const [key, prev] of prevGuidePoses) {
          if (nextGuidePoses.has(key) || prev.height <= 0) continue;
          const isActiveSpine = prev.level === 1 && prev.ownerRootSpace === activeGroupRootId;
          const collapseMotion = { duration: EXIT_MS, easing: "ease-in" };
          nextGuidePoses.set(key, { ...prev, height: 0, opacity: 0, heightMotion: collapseMotion });
          guides.push(
            div().id(`tree-guide-${prev.level}-${prev.ownerKey ?? prev.ownerRootSpace ?? guides.length}`).absolute()
              .left(OUTER_LEFT + guideXForDepth(prev.level)).top(prev.top).w(1).h(0).opacity(0)
              .bg(isActiveSpine ? activeGuideInk : guideInk)
              .transition("top", { duration: 0, easing: "ease-out" })
              .transition("height", collapseMotion)
              .transition("opacity", collapseMotion),
          );
        }
      }
    }
    this.guidePoses = nextGuidePoses;

    const narrow = this.edges.width > 0 && this.edges.width < 215;
    const listView = v_flex().id("glass-spaces-list").relative().flex_1().min_h(0)
      .pl(OUTER_LEFT).pr(OUTER_RIGHT)
      .overflow_y_scroll().track_scroll(this.scroll)
      .on_scroll_wheel((event, cx) => {
        if (this.closed || !event?.delta?.y) return;
        this.filterRetry = null;
        this.wheelSnap = true;
        const slotKey = this.hoveredSlotKey ?? this.reveal.pendingHover;
        const shrinkTarget = this.reveal.interrupt();
        this.hoveredSlotKey = null;
        this.inspectorHover.clear();
        const scrolls = this.edges.maximum > 0;
        const focusKey = agentsList.hoveredFocusKey;
        const treeKey = focusKey?.startsWith("radar:") ? null : focusKey;
        const landing = this.hoveredSpace ?? treeKey ?? slotKey ?? (agentsList.hovered ? `ag:${agentsList.hovered}` : null)
          ?? (this.hoveredMachineRow != null ? `heading-${this.hoveredMachineRow}` : null);
        const button = this.hoveredMachineBtn ?? (buttons?.has(slotKey) ? slotKey : null);
        const clear = scrolls && Boolean(landing || button);
        if (clear) {
          this.hoveredSpace = null;
          this.hoveredMachineRow = null;
          this.hoveredMachineBtn = null;
          agentsList.hovered = null;
          if (treeKey) agentsList.hoveredFocusKey = null;
        }
        this.edges.trackWheel(event, cx, scrolls ? this : null, "glass-spaces-list", this.scroll, shrinkTarget || clear);
        // A small wheel delta may never generate a fresh enter. A real leave cancels this landing.
        if (clear) {
          const key = button ?? landing;
          scrollHover(this, "glass-spaces-list", key, (_over, c) => {
            this.reveal.pendingHover = key;
            c.notify();
          }, Boolean(button), null, () => sidebarBlocked())(true, cx);
        }
      })
      .on_size_change((size, cx) => {
        if (this.closed) return;
        const prevViewport = this.edges.viewport, prevWidth = this.edges.width;
        const scrollable = this.edges.maximum > 0;
        this.edges.measureViewport(size, cx);
        if (scrollable !== (this.edges.maximum > 0) || prevWidth !== this.edges.width) cx.notify();
        if (travel && prevViewport !== this.edges.viewport) this.reveal.snapResize(this, cx);
      })
      .on_mouse_up("left", (event, cx) => this.finishDrag(cx, undefined, event));

    if (this.pressed !== null) {
      listView.on_mouse_move((event, cx) => this.updateDrag(event, cx));
    }
    if (resetOffset != null) {
      this.edges.setOffset(resetOffset);
      listView.child(div().id("filter-scroll-target").absolute().left(0).w(1).top(this.edges.offset)
        .h(this.edges.offset ? this.edges.viewport : 1)
        .when(this.filterRetry != null, el => el.on_size_change((_size, c) => {
          if (!this.closed && this.filterRetry != null) c.notify();
        })));
      scrollToItem(this.scroll, 0);
    }
    if (travel) listView.child(travel.target).child(travel.progress);
    this.hoverSlotState.forEach((pose, index) => listView.child(cardSlot(pose, index, true)));
    this.groupSlotState.forEach((pose, index) => listView.child(cardSlot(pose, index, false)));
    if (lens) listView.child(lens);

    // GPUI adds scroll-container padding to the viewport even when every row fits.
    // Keep the reveal target at child zero and put the insets in the row flow.
    listView.child(div().h(TOP_INSET).flex_none());
    const seenSubs = new Set();
    listView.children(list.map(row => {
      const removed = this.spaceRows.removed(row);
      let content = null;
      if (row.kind === "space" && row.data) {
        const highlighted = row.data.w.active || (!row.worktree && row.key === activeGroupRootId);
        content = this.row(row.data, t, highlighted ? activeAvatar : inactiveAvatar, !removed, frame, inlineSelection, material, narrow, highlighted);
      } else if ((row.kind === "agent" || row.kind === "subagent") && row.data) {
        const dragged = Boolean(this.dragged && (row.ownerSpace === this.pressed || row.ownerRootSpace === this.pressed));
        const options = {
          live: !removed, activeSpaceId, inlineSelection, compact: narrow, inDraggedSpace: dragged,
        };
        content = row.kind === "agent"
          ? agentsList.renderAgentRow(row.data, t, frame, this, options)
          : agentsList.renderSubagentRow(row.data, t, frame, this, { ...options, seenSubs });
      } else if (row.kind === "more" && row.data) {
        content = agentsList.renderMoreRow(row.data.ownerAddress, row.data.label, row.data.depth, t, !removed,
          this, activeSpaceId, row.ownerSpace, frame);
      } else if (!removed) {
        const control = controls.get(row.key);
        content = typeof control === "function" ? control(inlineSelection) : control;
      }
      const ghost = () => h_flex().h(row.height).px(8).items_center().text_size(12)
        .text_color(t.muted).truncate().child(row.label ?? "");
      let slot = this.spaceRows.paint("space-row", row, content || ghost(), row.height + ROW_GAP);
      const topGap = rowGaps.get(row.key) ?? 0;
      if (topGap > 0) slot.mt(topGap);
      if (!removed && (row.kind === "space" || row.kind === "agent" || row.kind === "subagent" || row.kind === "more")) {
        if (!this.spaceRows.effects.has(row.key)) {
          if (row.kind === "space") slot.id(`space-row-${row.key}`);
          else slot.id(`tree-slot-${row.key}-${row.data.owner ?? ""}`);
        }
        // The slot owns the gap and side gutters. Pin and press affordances stay on the inner pill.
        if (rowSlots.get(row.key) > 0) slot.pb(ROW_GAP);
        slot.on_hover(scrollHover(this, "glass-spaces-list", row.key, (over, c) => {
          if (this.reveal.deferHover(row.key, over) || this.pressed !== null) return;
          if (over === (this.hoveredSlotKey === row.key)) return;
          if (over) this.keyboardModality = false;
          this.hoveredSlotKey = over ? row.key : null;
          this.inspectorHover.update(row.ownerSpace, over, c, row.ownerSpace === activeSpaceId);
          if (this.hoveredSpace !== row.key && agentsList.hoveredFocusKey !== row.key) c.notify();
        }, false, null, () => sidebarBlocked()));
        if (dragMotion) {
          const shift = shifts.get(row.key) ?? 0;
          slot = springMotion(slot.relative().top(shift), "top", NEIGHBOR_SPRING, snapDrag, reduced);
        }
      }
      return slot;
    }));

    listView.child(div().h(BOTTOM_INSET).flex_none());
    if (guides.length) listView.children(guides);
    if (driver) listView.child(driver);
    if (rowDriver) listView.child(rowDriver);
    const thumb = !hidden && resizing && this.reveal.trackRows(this);
    if (thumb) listView.child(thumb);
    if (travel?.seedDriver) listView.child(travel.seedDriver);

    const viewport = this.edges.fade(v_flex().relative().flex_1().min_h(0).overflow_hidden().child(listView), t, radius, frame.zoom, rowLook)
      .id("glass-spaces-list-viewport")
      .on_hover((hovered, cx) => {
        if (this.closed || sidebarBlocked()) return;
        const hadScrollbar = Boolean(this.hoveredScrollbars?.has("glass-spaces-list"));
        setScrollbarHover(this, "glass-spaces-list", hovered, cx);
        if (!hovered) {
          const dirty = this.hoveredSpace != null
            || this.hoveredSlotKey != null
            || this.hoveredMachineRow != null
            || this.hoveredMachineBtn != null
            || this.agentsList.hovered != null
            || this.agentsList.hoveredFocusKey != null;
          this.reveal.pendingHover = null;
          this.hoveredSpace = null;
          this.hoveredSlotKey = null;
          this.hoveredMachineRow = null;
          this.hoveredMachineBtn = null;
          this.agentsList.hovered = null;
          this.agentsList.hoveredFocusKey = null;
          this.inspectorHover?.clear();
          if (dirty && !hadScrollbar) cx.notify();
        }
        if (hovered && this.reveal.isAnimating() && !checking()) trackScrollThumb(this, "glass-spaces-list", this.scroll, cx, this.edges);
      });

    if (this.pressed !== null) {
      viewport
        .on_window_mouse_move((event, cx) => this.updateDrag(event, cx, true))
        .on_window_mouse_up("left", (event, cx) => this.finishDrag(cx, undefined, event));
    }
    if (this.edges.maximum > 0 && (this.hoveredScrollbars?.has("glass-spaces-list") || isScrollThumbActive(this, "glass-spaces-list"))
        && !hidden
        && !(sidebarPhase?.kind === "enter" && sidebarPhase?.seed)) {
      viewport.child(pillScrollbar(Scrollbar.vertical("glass-spaces-list"), {
        id: "glass-spaces-list", handle: this.scroll, edges: this.edges, t,
        top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, mode: "always", view: this, viewportExtra: scrollBottomInset,
      }));
    }

    const section = v_flex()
      .id("glass-spaces-section").accessibility_label("Workspaces")
      .on_key_down((e, c) => {
        if (this.closed) return;
        const key = e?.keystroke ?? e?.key;
        if (key === "escape" && this.filterScrub) {
          c.stop_propagation();
          this.cancelFilterDrag();
          c.notify();
          return;
        }
        if (key === "escape" && this.pressed !== null) {
          c?.stop_propagation?.();
          this.cancelDrag(c);
          return;
        }
        if (key === "escape" && this.search.value()) {
          c.stop_propagation();
          this.clearSearch(c);
          return;
        }
        this.setKeyboardModality(true, c);
      })
      .when(this.keyboardModality, el => el.on_mouse_move((_e, c) => this.setKeyboardModality(false, c)))
      .w_full().flex_1().min_h(105).relative().pt(3).text_size(13)
      .child(heading);
    if (radarCard) section.child(radarCard);
    if (snapshot.matches && !grouped.length) {
      const message = query ? "No matches" : FILTERS.find(item => item.id === mode).empty;
      const reset = (_e, c) => {
        if (this.closed || sidebarBlocked()) return;
        c.stop_propagation();
        if (query) this.clearSearch(c);
        else this.setFilter("all", c);
      };
      // Keep the viewport height stable so returning to All restores the same offset.
      viewport.child(v_flex().id("sidebar-empty").absolute().left(0).right(0).top(32).items_center().gap(6).text_size(12).text_color(t.muted)
        .child(message).child(h_flex().id("sidebar-reset").role("button").cursor_pointer().h(24).px(6)
          .text_color(t.accent).rounded(6).hover(s => s.bg(t.hover))
          .when(Boolean(this.resetFocus), el => el.track_focus(this.resetFocus).tab_stop(true)
            .focus(s => s.border_1().border_color(contrastSafeFocusColor(t, frame.look))))
          .on_click(reset).on_key_down((e, c) => {
            if (!e.is_held && ["enter", "space"].includes(e.keystroke ?? e.key)) reset(e, c);
          }).child(query ? "Clear search" : "Show all")));
    }
    return section.child(viewport);
  }
}
