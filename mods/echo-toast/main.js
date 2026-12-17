import { View, div, svg } from "gpui-kit";
import { Scrollbar, ScrollHandle, v_flex, h_flex } from "gpui-base";
import { agents, checking, closeOverlay, focused, layout, openOverlay, panes, props, setShared, shared, spaces, terminals } from "herdr";

import {
  focusedTabPane, TAB_FOCUS, Crossfade, DISMISS_MS, OverlayMotion, crystalPill, findLayoutNode, glassLook, glassMaterial, glassSurface,
  isScrollThumbActive, palette, pillScrollbar, prime, programGlyph, reduceMotion, resolveProgram,
  rubberBand, runWithInspector, safeZoom, clearScrollHover, scrollHover, setScrollbarHover, springMotion, stopScrollThumbs, trackScrollThumb,
} from "./hig-ui.js";

const TOAST_WIDTH = 340, CAPSULE_HEIGHT = 60, CAPSULE_RADIUS = 30, BANNER_RADIUS = 22;
const SHADOW_PAD = 14, EDGE_MARGIN = 18, STACK_GAP = 10;
const HEADER_HEIGHT = 28, SCROLL_TOP_PAD = 6, MAX_EXPANDED = 64;
const INSPECTOR_TABS_HEIGHT = 40, INSPECTOR_HEAD_HEIGHT = 30;
const EXPANDED_MAX_SHARE = 0.58, EXPANDED_CAP_MIN_VIEWPORT = 520;
const DEFAULT_TIMEOUT_MS = 6000;
const HOVER_RESUME_MIN_MS = 800;
const STACK_KEY = "echo-toast.stack";
const QUEUE_KEY = "echo-toast.queue";
const SESSION_KEY = "echo-toast.session";
const EXPANDED_KEY = "echo-toast.expanded";
const CLEAR_ALL_KEY = "echo-toast.clear-seq";
const VISIT_KEY = "echo-toast.visit";
const SESSION_ID = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const QUEUE_LIMIT = 32;
const PILE_MIN = 5, PILE_PEEK = 10;
const SWIPE_OUT_MS = 160;
const SWIPE_THRESHOLD = 6;
const SWIPE_SPRING = { response: 200, damping: 0.82 };
const EXPAND_SPRING = { response: 340, damping: 0.84 };
const COLLAPSE_SPRING = { response: 230, damping: 0.96 };
const REFLOW_SPRING = { response: 260, damping: 0.92 };
const COLLAPSE_MS = 180;
const REFLOW_MS = 220;
const HEADER_FADE_MS = 140;
const CHECK = "mods/echo-git/icons/check.svg";
const CLOSE = "mods/echo-pane/close.svg";
const MACHINE_LOGIN = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/;

function blendHex(fg, bg) {
  if (!/^#[0-9a-f]{8}$/i.test(fg) || !/^#[0-9a-f]{6}$/i.test(bg)) return fg;
  const a = Number.parseInt(fg.slice(7, 9), 16) / 255;
  const ch = (s, i) => Number.parseInt(s.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => Math.round(ch(fg, i) * a + ch(bg, i) * (1 - a)).toString(16).padStart(2, "0")).join("");
}

function isPersistentSuccess(p) {
  return effectiveLevel(p) === "success";
}

function resolveTimeout(p, autoDismissSuccess = false) {
  if (p.timeout === 0 || (isPersistentSuccess(p) && !autoDismissSuccess)) return 0;
  return Number.isFinite(p.timeout) && p.timeout > 0 ? p.timeout : DEFAULT_TIMEOUT_MS;
}

function visitSequence() {
  return shared(VISIT_KEY)?.seq ?? 0;
}

// Direct targets used find (first match), while tab and space lookups used Maps (last match).
function byAddress(entries) {
  const first = new Map(), last = new Map();
  for (const entry of entries) {
    if (!first.has(entry.address)) first.set(entry.address, entry);
    last.set(entry.address, entry);
  }
  return { first, last };
}

function createHostSnapshot() {
  let focus, visit, agentList, agentIndex, focusedAgent, liveTerminals, paneIndex, allSpaces, activeTabs, cachedFocusTarget, tabFocus;
  return {
    get focus() {
      if (focus === undefined) focus = typeof focused === "function" ? focused() ?? null : null;
      return focus;
    },
    get visit() {
      if (visit === undefined) visit = shared(VISIT_KEY) ?? null;
      return visit;
    },
    get agentList() {
      return agentList ??= typeof agents === "function" ? agents() : [];
    },
    get agents() { return agentIndex ??= byAddress(this.agentList); },
    get focusedAgent() {
      if (focusedAgent === undefined) focusedAgent = this.agentList.find(a => a.focused)?.address ?? null;
      return focusedAgent;
    },
    get liveTerminals() {
      return liveTerminals ??= byAddress((typeof terminals === "function" ? terminals() : []).filter(t => t.state !== "finished"));
    },
    get tabFocus() { return tabFocus ??= shared(TAB_FOCUS) ?? {}; },
    get panes() {
      if (paneIndex) return paneIndex;
      const byId = new Map(), byTerminal = new Map(), byTab = new Map();
      for (const pane of (typeof panes === "function" ? panes() : [])) {
        if (!byId.has(pane.pane)) byId.set(pane.pane, pane);
        if (!byTerminal.has(pane.terminal)) byTerminal.set(pane.terminal, pane);
        if (!byTab.has(pane.tab)) byTab.set(pane.tab, []);
        byTab.get(pane.tab).push(pane);
      }
      return paneIndex = { byId, byTerminal, byTab };
    },
    get spaces() { return allSpaces ??= typeof spaces === "function" ? spaces() : []; },
    get activeTabs() { return activeTabs ??= this.spaces.find(s => s.active)?.tabs ?? []; },
    get focusTarget() {
      if (cachedFocusTarget !== undefined) return cachedFocusTarget;
      const f = this.focus;
      if (!f) return cachedFocusTarget = null;
      const agent = this.focusedAgent
        ?? (f.terminal ? f.terminal : (f.pane == null ? (f.agent ?? null) : null));
      return cachedFocusTarget = {
        terminal: f.terminal ?? null,
        shown: f.shown ?? null,
        agent,
        pane: f.pane ?? null,
        tab: f.tab ?? null,
        space: f.space ?? null,
      };
    },
  };
}

function resolveTabId(args, spaceId, snap) {
  if (args.id) return args.id;
  const index = Number.isInteger(args.index) && args.index > 0 ? args.index : null;
  if (!index) return null;
  const space = (spaceId && snap.spaces.find(s => s.id === spaceId)) || null;
  const tabs = space ? (space.tabs ?? []) : snap.activeTabs;
  return (tabs.find(t => t.index === index) ?? tabs[index - 1])?.id ?? null;
}

function targetDoneAgent(p, snap = createHostSnapshot()) {
  if (!isPersistentSuccess(p)) return null;
  const action = p.action, args = action?.args;
  if (!action?.name || !args) return null;
  const list = snap.agentList;
  if (!list.length) return null;
  const terminalArg = args.terminal ?? args.agent ?? args.address;
  if (terminalArg) {
    const match = snap.agents.first.get(terminalArg);
    return match?.status === "done" ? match.address : null;
  }
  if (args.pane) {
    const match = list.find(a => a.pane === args.pane);
    return match?.status === "done" ? match.address : null;
  }
  if (action.name === "tab.select") {
    const tabId = resolveTabId(args, null, snap);
    if (!tabId) return null;
    const match = list.find(a => a.tab === tabId && a.status === "done");
    return match ? match.address : null;
  }
  return null;
}

function targetMatchesTarget(p, target, snap) {
  if (!isPersistentSuccess(p) || !target) return false;
  const action = p.action, args = action?.args;
  if (!action?.name || !args) return false;
  const terminalArg = args.terminal ?? args.agent ?? args.address;
  if (terminalArg) {
    if (target.terminal === terminalArg || target.shown === terminalArg || target.agent === terminalArg)
      return true;
    const pane = snap.panes.byTerminal.get(terminalArg);
    return Boolean(pane && target.pane && target.pane === pane.pane);
  }
  if (args.pane) {
    if (target.pane === args.pane) return true;
    const pane = snap.panes.byId.get(args.pane);
    return Boolean(pane?.terminal && (target.terminal === pane.terminal || target.shown === pane.terminal || target.agent === pane.terminal));
  }
  if (action.name === "tab.select") {
    const tabId = resolveTabId(args, target.space, snap);
    return Boolean(tabId && target.tab === tabId);
  }
  if (action.name === "space.select") {
    if (args.id) return target.space === args.id;
    const index = Number.isInteger(args.index) && args.index > 0 ? args.index : null;
    if (!index) return false;
    const all = snap.spaces;
    const space = all.find(s => s.index === index) ?? all[index - 1];
    return Boolean(space && target.space === space.id);
  }
  return false;
}

function targetVisited(p, { watchVisit = true, visitSeq = 0, watchDone = null } = {}, snap = createHostSnapshot()) {
  if (!isPersistentSuccess(p)) return false;
  const visit = snap.visit;
  if (visit && visit.seq > visitSeq && targetMatchesTarget(p, visit, snap)) return true;
  if (watchDone) {
    const ag = snap.agents.first.get(watchDone);
    if (ag && ag.status === "idle") return true;
  }
  if (!watchVisit) return false;
  return targetMatchesTarget(p, snap.focusTarget, snap);
}

function clearSequence(session) {
  const signal = shared(CLEAR_ALL_KEY);
  return signal?.session === session ? signal.seq : 0;
}

function dismissDelay(p, autoDismissSuccess = false) {
  const timeout = resolveTimeout(p, autoDismissSuccess);
  return timeout > DISMISS_MS ? timeout - DISMISS_MS : timeout;
}

function stackFor(session, stack = shared(STACK_KEY)) {
  return Array.isArray(stack) ? stack.filter(item => item.session === session) : [];
}

const STACK_FIELDS = [
  "session", "id", "order", "bottom", "height", "peek", "pileBadge", "measuring", "exiting", "expandedPanel", "stackPanel",
  "naturalHeight", "watchVisit", "visitSeq", "watchDone", "remainingMs", "deadline", "paused", "props",
];

function sameStackEntry(a, b) {
  if (a === b) return true;
  const left = a.cardHeights, right = b.cardHeights;
  return a.at?.x === b.at?.x && a.at?.y === b.at?.y && STACK_FIELDS.every(key => a[key] === b[key])
    && (left === right || (Array.isArray(left) && left.length === right?.length && left.every((h, i) => h === right[i])));
}

function updateEntry(session, id, changes) {
  if (shared(SESSION_KEY) !== session) return;
  const stack = stackFor(session);
  const index = stack.findIndex(item => item.id === id);
  if (index < 0) return;
  stack[index] = { ...stack[index], ...changes };
  setShared(STACK_KEY, stack);
}

function queued(session) {
  const queue = shared(QUEUE_KEY);
  return queue?.session === session
    ? [...(queue.items ?? []), ...(queue.parked ?? []), ...(queue.stacked ?? []), ...(queue.expanded ?? [])]
    : [];
}

function expandedItems(session) {
  const queue = shared(QUEUE_KEY);
  return queue?.session === session && Array.isArray(queue.expanded) ? queue.expanded : [];
}

function stackedItems(session) {
  const queue = shared(QUEUE_KEY);
  return queue?.session === session && Array.isArray(queue.stacked) ? queue.stacked : [];
}

function allToasts(session) {
  return [...stackFor(session).filter(item => !item.expandedPanel && !item.stackPanel), ...queued(session)]
    .sort((a, b) => a.order - b.order);
}

function isExpanded(session) {
  const state = shared(EXPANDED_KEY);
  return state?.session === session && state.expanded;
}

function remaining(item) {
  return item.deadline == null ? item.remainingMs : Math.max(1, item.deadline - Date.now());
}

function openPlaced(item, vp, at, height, peek, { fromCollapse = false, settled = false, retireIds = null } = {}) {
  const nextProps = { ...item.props, custom: true, toastSession: item.session, parentViewport: vp };
  const clearSeq = clearSequence(item.session);
  if (clearSeq) nextProps.toastClearSeq = clearSeq;
  if (item.props.fitHeight) nextProps.cardHeight = height - peek;
  if (peek) nextProps.pilePeek = peek;
  if (fromCollapse) nextProps.fromCollapse = true;
  if (settled) nextProps.settled = true;
  if (retireIds?.length) nextProps.retireIds = retireIds;
  return openOverlay({
    mod: "echo-toast", kind: "window", frame: "none",
    width: TOAST_WIDTH + SHADOW_PAD * 2, height: height + SHADOW_PAD * 2, at, props: nextProps,
  });
}

function topClearance() {
  const root = typeof layout === "function" ? layout() : null;
  const toolbar = findLayoutNode(root, "toolbar");
  const inspector = findLayoutNode(root, "inspector");
  const hasToolbar = Boolean(toolbar && !toolbar.hidden);
  const hasInspector = Boolean(inspector && !inspector.hidden);
  if (!hasToolbar && !hasInspector) return 0;
  const pad = Number.isFinite(root?.padding) ? root.padding : 4;
  const gap = Number.isFinite(findLayoutNode(root, "work")?.gap) ? findLayoutNode(root, "work").gap : 4;
  let clear = pad;
  if (hasToolbar) clear += (Number.isFinite(toolbar.size?.px) ? toolbar.size.px : 30) + gap;
  if (hasInspector) {
    const tabs = findLayoutNode(root, "inspector-tabs");
    const tabsH = Number.isFinite(tabs?.size?.px) ? tabs.size.px : INSPECTOR_TABS_HEIGHT;
    clear += tabsH + INSPECTOR_HEAD_HEIGHT;
  }
  return clear + 8;
}

function openExpandedPanel(session, vp, at, height, retireIds = null) {
  const nextProps = { custom: true, expandedStack: true, toastSession: session, parentViewport: vp, panelHeight: height };
  const clearSeq = clearSequence(session);
  if (clearSeq) nextProps.toastClearSeq = clearSeq;
  if (retireIds?.length) nextProps.retireIds = retireIds;
  return openOverlay({
    mod: "echo-toast", kind: "popup", frame: "none",
    width: TOAST_WIDTH + SHADOW_PAD * 2, height: height + SHADOW_PAD * 2, at, props: nextProps,
  });
}

function openStackPanel(session, vp, at, height, settledOrders, retireIds = null) {
  const nextProps = {
    custom: true, stackPanel: true, toastSession: session, parentViewport: vp,
    panelHeight: height, settledOrders: [...settledOrders],
  };
  const clearSeq = clearSequence(session);
  if (clearSeq) nextProps.toastClearSeq = clearSeq;
  if (retireIds?.length) nextProps.retireIds = retireIds;
  return openOverlay({
    mod: "echo-toast", kind: "window", frame: "none",
    width: TOAST_WIDTH + SHADOW_PAD * 2, height: height + SHADOW_PAD * 2, at, props: nextProps,
  });
}

function expandedContentHeight(items) {
  const cards = items.reduce((sum, item) => sum + item.naturalHeight + STACK_GAP, 0);
  return cards + SHADOW_PAD;
}

function uncollapsedStackHeight(items) {
  return items.reduce((sum, item) => sum + item.naturalHeight, 0) + Math.max(0, items.length - 1) * STACK_GAP;
}

function layoutToasts(session, vp, items, expanded = isExpanded(session), settledHandoffId = null) {
  if (shared(SESSION_KEY) !== session) return;
  const active = items.filter(item => !item.measuring && !item.exiting);
  const pile = active.length >= PILE_MIN;
  const collapsed = pile && !expanded;
  const expandedMode = pile && expanded;
  const zoom = safeZoom();
  const logicalHeight = vp.height / zoom;
  const ceiling = Math.floor(logicalHeight - EDGE_MARGIN - SHADOW_PAD);
  // Herdr scales overlay dimensions, but expects the origin in window pixels.
  const x = Math.max(0, vp.width - (TOAST_WIDTH + EDGE_MARGIN + SHADOW_PAD) * zoom);
  const position = height => ({ x, y: (ceiling - height) * zoom });
  const peek = collapsed ? Math.min(PILE_PEEK, Math.max(0, ceiling - CAPSULE_HEIGHT)) : 0;
  const rawStack = shared(STACK_KEY) ?? null;
  const prevStack = stackFor(session, rawStack);
  const existingPanel = prevStack.find(item => item.expandedPanel);
  const existingStack = prevStack.find(item => item.stackPanel);
  const visibleOrders = new Set([
    ...prevStack.filter(item => !item.measuring && !item.exiting && !item.expandedPanel && !item.stackPanel).map(item => item.order),
    ...stackedItems(session).filter(item => !item.exiting).map(item => item.order),
    ...expandedItems(session).filter(item => !item.exiting).map(item => item.order),
  ]);

  // Only real windows own intervals in STACK_KEY. Browser uses these to cut holes in its page.
  const stack = [], parked = [], pending = [], retire = new Set();
  let expandedList = [], stackedList = [], handedOff = false;
  const collectRetire = ids => {
    const out = [], seen = new Set();
    const push = id => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    };
    for (const id of ids) {
      push(id);
      if (id === settledHandoffId) continue;
      const prev = prevStack.find(item => item.id === id);
      if (prev?.pendingRetire?.length > 0) {
        for (const chained of prev.pendingRetire) push(chained);
      }
    }
    return out;
  };
  const snapshot = item => {
    const { props, order, naturalHeight, watchVisit, visitSeq, watchDone } = item;
    return {
      session, props, order, naturalHeight,
      watchVisit: Boolean(watchVisit), visitSeq: visitSeq ?? 0, watchDone: watchDone ?? null,
      remainingMs: remaining(item),
    };
  };

  if (expandedMode) {
    if (existingStack) retire.add(existingStack.id);
    for (const item of items) {
      if (item.measuring) stack.push(item);
      else if (item.id) retire.add(item.id);
    }
    const listItems = active.slice(-MAX_EXPANDED);
    const minPanel = CAPSULE_HEIGHT + STACK_GAP + SHADOW_PAD;
    const topMargin = Math.min(topClearance(), Math.max(0, ceiling - minPanel));
    const clearCap = Math.max(0, ceiling - topMargin);
    const heightCap = logicalHeight >= EXPANDED_CAP_MIN_VIEWPORT ? Math.floor(logicalHeight * EXPANDED_MAX_SHARE) : clearCap;
    const maxHeight = Math.max(Math.min(minPanel, clearCap), Math.min(clearCap, heightCap));
    const keepPanel = Boolean(existingPanel && !existingPanel.exiting && existingPanel.at.x === x
      && existingPanel.height <= maxHeight && existingPanel.at.y === position(existingPanel.height).y);
    const desiredHeight = Math.min(expandedContentHeight(listItems), maxHeight);
    const panelHeight = Math.max(Math.min(minPanel, maxHeight), desiredHeight);
    if (keepPanel) {
      stack.push(existingPanel);
    } else {
      if (existingPanel) retire.add(existingPanel.id);
      const at = position(panelHeight);
      const retireIds = collectRetire(retire);
      const id = openExpandedPanel(session, vp, at, panelHeight, retireIds);
      const nextEntry = { session, id, expandedPanel: true, bottom: 0, height: panelHeight, peek: 0, at };
      if (retireIds.length) {
        nextEntry.pendingRetire = retireIds;
        handedOff = true;
      }
      stack.push(nextEntry);
    }
    const keepSet = new Set(listItems);
    expandedList = items
      .filter(item => !item.measuring && (keepSet.has(item) || (keepPanel && item.exiting && !item.id)))
      .map(item => (keepPanel && !item.id && (item.exiting || item.deadline !== undefined || item.paused))
        ? item : snapshot(item));
  } else if (collapsed) {
    const fromCollapse = Boolean(existingPanel);
    if (existingPanel) retire.add(existingPanel.id);
    if (existingStack) retire.add(existingStack.id);
    // Reserve expanded slots (newest first) so Show less never evicts queued cards.
    const fits = new Set();
    let used = 0;
    const newest = active.at(-1);
    for (let i = active.length - 1; i >= 0; i--) {
      const item = active[i];
      const height = Math.min(item.naturalHeight, ceiling);
      if (height < CAPSULE_HEIGHT || used + height > ceiling) break;
      fits.add(item);
      used += height + STACK_GAP;
    }
    let openNewest = null;
    for (const item of items) {
      if (item.measuring) {
        stack.push(item);
        continue;
      }
      if (item.exiting) {
        if (item.id) retire.add(item.id);
        continue;
      }
      if (item === newest && fits.has(item)) {
        const height = Math.min(item.naturalHeight + peek, ceiling);
        const at = position(height);
        if (item.id && item.bottom === 0 && item.height === height
            && item.peek === peek && item.at.x === x && item.at.y === at.y) {
          stack.push(item.pileBadge ? item : { ...item, pileBadge: true });
        } else {
          if (item.id) retire.add(item.id);
          openNewest = { item, height, at };
        }
      } else {
        if (item.id) retire.add(item.id);
        (fits.has(item) ? parked : pending).push(snapshot(item));
      }
    }
    if (openNewest) {
      const saved = snapshot(openNewest.item);
      const retireIds = !fromCollapse ? collectRetire(retire) : [];
      const settled = !fromCollapse && prevStack.some(item => !item.measuring && !item.exiting && (item.peek > 0 || item.stackPanel));
      const id = openPlaced(saved, vp, openNewest.at, openNewest.height, peek, { fromCollapse, settled, retireIds });
      const nextEntry = { ...saved, id, bottom: 0, height: openNewest.height, peek, pileBadge: true, at: openNewest.at };
      if (retireIds.length) {
        nextEntry.pendingRetire = retireIds;
        handedOff = true;
      }
      stack.push(nextEntry);
    }
  } else {
    if (existingPanel) retire.add(existingPanel.id);
    for (const item of items) {
      if (item.measuring) stack.push(item);
    }
    // Keep already-visible cards first so new arrivals queue rather than evicting open toasts on short viewports.
    const fits = new Set();
    let used = 0;
    const take = item => {
      const height = Math.min(item.naturalHeight, ceiling);
      if (height < CAPSULE_HEIGHT || used + height > ceiling) return false;
      fits.add(item);
      used += height + STACK_GAP;
      return true;
    };
    for (const item of active) if (visibleOrders.has(item.order)) take(item);
    const additions = active.filter(item => !fits.has(item));
    const pick = additions.length > 1 ? [...additions].reverse() : additions;
    for (const item of pick) take(item);
    const visible = active.filter(item => fits.has(item));
    const overflow = active.filter(item => !fits.has(item));
    for (const item of overflow) {
      if (item.id) retire.add(item.id);
      pending.push(snapshot(item));
    }
    if (visible.length >= 2) {
      for (const item of items) {
        if (!item.measuring && item.id) retire.add(item.id);
      }
      // Browser counts up from the bottom: oldest first, logical heights excluding the 10 pt STACK_GAP.
      const cardHeights = visible.map(item => Math.min(item.naturalHeight, ceiling));
      const stackHeight = uncollapsedStackHeight(visible);
      const at = position(stackHeight);
      const hasExitingInStack = Boolean(existingStack && stackedItems(session).some(item => item.exiting));
      const keepStack = Boolean(existingStack && !existingStack.exiting && !hasExitingInStack
        && existingStack.at.x === x && existingStack.at.y === at.y && existingStack.height === stackHeight);
      if (keepStack) {
        stack.push({ ...existingStack, cardHeights });
      } else {
        if (existingStack) retire.add(existingStack.id);
        const settledOrders = new Set(visible.filter(item => visibleOrders.has(item.order)).map(item => item.order));
        const retireIds = collectRetire(retire);
        const id = openStackPanel(session, vp, at, stackHeight, settledOrders, retireIds);
        const nextEntry = { session, id, stackPanel: true, cardHeights, bottom: 0, height: stackHeight, peek: 0, at };
        if (retireIds.length) {
          nextEntry.pendingRetire = retireIds;
          handedOff = true;
        }
        stack.push(nextEntry);
      }
      stackedList = visible.map(item => (keepStack && !item.id && (item.deadline !== undefined || item.paused))
        ? item : snapshot(item));
    } else if (visible.length === 1) {
      if (existingStack) retire.add(existingStack.id);
      const item = visible[0];
      for (const other of items) {
        if (!other.measuring && other !== item && other.id) retire.add(other.id);
      }
      const height = Math.min(item.naturalHeight, ceiling);
      const at = position(height);
      if (item.id && item.bottom === 0 && item.peek === 0 && item.height === height
          && item.at.x === x && item.at.y === at.y) {
        stack.push(item.pileBadge ? { ...item, pileBadge: false } : item);
      } else {
        if (item.id) retire.add(item.id);
        const saved = snapshot(item);
        const settled = visibleOrders.has(item.order);
        const retireIds = collectRetire(retire);
        const id = openPlaced(saved, vp, at, height, 0, { settled, retireIds });
        const nextEntry = { ...saved, id, bottom: 0, height, peek: 0, at };
        if (retireIds.length) {
          nextEntry.pendingRetire = retireIds;
          handedOff = true;
        }
        stack.push(nextEntry);
      }
    } else {
      if (existingStack) retire.add(existingStack.id);
      for (const item of items) {
        if (!item.measuring && item.id) retire.add(item.id);
      }
    }
  }
  if (expandedList.length) setShared(QUEUE_KEY, { session, items: [], parked: [], stacked: [], expanded: expandedList });
  else if (stackedList.length || pending.length || parked.length) {
    setShared(QUEUE_KEY, { session, items: pending.slice(-QUEUE_LIMIT), parked, stacked: stackedList, expanded: [] });
  } else if (shared(QUEUE_KEY)) setShared(QUEUE_KEY, null);
  if (expandedMode) {
    if (!isExpanded(session)) setShared(EXPANDED_KEY, { session, expanded: true });
  } else if (shared(EXPANDED_KEY)) setShared(EXPANDED_KEY, null);
  if (!Array.isArray(rawStack) || rawStack.length !== stack.length || stack.some((item, i) => !sameStackEntry(item, rawStack[i])))
    setShared(STACK_KEY, stack);
  // Hand off live-to-live retirement until the replacement paints Frame 1; otherwise close immediately.
  if (!handedOff) {
    for (const id of collectRetire(retire)) closeOverlay(id);
  }
}

function releaseSlot(id, session, vp) {
  const current = stackFor(session);
  const owned = current.find(item => item.id === id);
  if (!id || !owned) return;
  if (owned.expandedPanel) {
    setShared(STACK_KEY, current.filter(item => item.id !== id));
    const items = allToasts(session);
    // External close of the expanded popup (clicking outside or pressing Escape) collapses like Show less.
    if (!owned.exiting && vp && items.filter(item => !item.measuring && !item.exiting).length) {
      layoutToasts(session, vp, items, false);
      return;
    }
    if (shared(EXPANDED_KEY)?.session === session) setShared(EXPANDED_KEY, null);
    if (shared(QUEUE_KEY)?.session === session && shared(QUEUE_KEY)?.expanded?.length) setShared(QUEUE_KEY, null);
    return;
  }
  if (owned.stackPanel) {
    setShared(STACK_KEY, current.filter(item => item.id !== id));
    const queue = shared(QUEUE_KEY);
    if (queue?.session === session && queue.stacked?.length) {
      const next = { ...queue, stacked: [] };
      setShared(QUEUE_KEY, next.items?.length || next.parked?.length || next.expanded?.length ? next : null);
    }
    return;
  }
  layoutToasts(session, vp, allToasts(session).filter(item => item.id !== id));
}

function relayToast(p, vp, session) {
  if (shared(SESSION_KEY) !== session) return false;
  const items = allToasts(session);
  const order = (items.at(-1)?.order ?? 0) + 1;
  const { overlay, ...props } = p;
  const visitSeq = visitSequence();
  const snap = createHostSnapshot();
  const alreadyFocused = isPersistentSuccess(props) && targetVisited(props, { watchVisit: true, visitSeq }, snap);
  const watchVisit = isPersistentSuccess(props) && !alreadyFocused;
  const watchDone = watchVisit ? targetDoneAgent(props, snap) : null;
  const item = {
    session, order, props, watchVisit, visitSeq, watchDone,
    remainingMs: dismissDelay(props, alreadyFocused), naturalHeight: CAPSULE_HEIGHT,
  };
  if (p.fitHeight) {
    setShared(STACK_KEY, [...stackFor(session), { ...item, id: overlay, measuring: true }]);
    return true;
  }
  items.push(item);
  layoutToasts(session, vp, items);
  return false;
}

function effectiveLevel(p) {
  const title = (p.title ?? "").trim();
  const status = /^(?:codex|claude(?: code)?|antigravity|agy|devin|agent|build|job)\b[:\s]+(.+)$/i.exec(title)?.[1];
  if (/^(?:failed|error|finished with (?:an? )?errors?)$/i.test(status ?? "")) {
    return p.level === "success" || p.level === "warning" ? p.level : "error";
  }
  const needsAttention = MACHINE_LOGIN.test(p.body ?? "")
    || /^(?:[\w.-]+ )?needs (?:a )?login(?:: run)?$/i.test(title)
    || /^(?:needs you|(?:is )?blocked|(?:is )?waiting(?: for approval)?)$/i.test(status ?? "")
    || /\bneeds you$/i.test(title);
  // Herdr's host posts agent "needs you" and login alerts with level: "error" (stock toast maps error -> blocked).
  if (needsAttention && (!p.level || p.level === "info" || p.level === "error")) return "warning";
  if (p.level === "success" || p.level === "warning" || p.level === "error") return p.level;
  if (/^(?:finished|done|completed)$/i.test(status ?? "")) return "success";
  return p.level;
}

function notificationStatus(level, t, look, m) {
  switch (level) {
    case "success": return { color: t.done, ink: look.dark ? "#131c17" : "#ffffff" };
    case "warning": return { color: t.blocked, ink: look.dark ? "#1c160d" : "#ffffff" };
    case "error": return { color: m.danger, fill: m.dangerFill, ink: m.dangerForeground };
    case "info": return { color: t.accent, ink: t.accent_foreground };
    default: return { color: t.muted };
  }
}

function statusGlyph(level, ink, small) {
  switch (level) {
    case "success": return svg(CHECK).size(small ? 8 : 15).text_color(ink);
    case "error": return svg(CLOSE).size(small ? 7 : 13).text_color(ink);
    case "warning": return v_flex().gap(1).items_center()
      .child(div().w(small ? 1.5 : 2).h(small ? 4.5 : 7).rounded(1).bg(ink))
      .child(div().size(small ? 1.5 : 2.5).rounded_full().bg(ink));
    default: return div().size(small ? 4 : 8).rounded_full().bg(ink);
  }
}

function toastTargetEntries(action, snap = createHostSnapshot()) {
  const args = action?.args;
  if (!args) return [];
  if (args.terminal) {
    return [
      snap.agents.first.get(args.terminal),
      snap.panes.byTerminal.get(args.terminal),
      snap.liveTerminals.first.get(args.terminal),
    ];
  }
  if (args.pane) {
    const pane = snap.panes.byId.get(args.pane);
    if (!pane?.terminal) return [pane];
    return [
      snap.agents.first.get(pane.terminal),
      snap.liveTerminals.first.get(pane.terminal),
      pane,
    ];
  }

  const forSpace = action.name === "space.select";
  if (!forSpace && action.name !== "tab.select") return [];
  const index = Number.isInteger(args.index) && args.index > 0 ? args.index : null;
  let tab = args.id;
  if (forSpace) {
    const all = snap.spaces;
    const space = args.id ? all.find(s => s.id === args.id)
      : index && (all.find(s => s.index === index) ?? all[index - 1]);
    tab = space?.tabs?.find(t => t.active)?.id;
  } else if (!tab && index) {
    const tabs = snap.activeTabs;
    tab = (tabs.find(t => t.index === index) ?? tabs[index - 1])?.id;
  }
  if (!tab) return [];
  const local = snap.panes.byTab.get(tab) ?? [];
  const byAgent = snap.agents.last;
  const byTerminal = snap.liveTerminals.last;
  const agentPanes = local.filter(p => byAgent.has(p.terminal) || resolveProgram(p)?.agent
    || resolveProgram(byTerminal.get(p.terminal))?.agent || p.status || p.app);
  const focus = focusedTabPane(local, snap.tabFocus);
  const lead = agentPanes.includes(focus) ? focus : agentPanes[0] ?? (!forSpace && (focus?.terminal ? focus : local.find(p => p.terminal)));
  if (!lead) return [];
  return [byAgent.get(lead.terminal), byTerminal.get(lead.terminal), lead];
}

function resolveToastProgram(p, snap) {
  const entries = toastTargetEntries(p.action, snap).filter(Boolean);
  for (const entry of entries) {
    const program = resolveProgram(entry);
    if (program?.icon) return program;
  }
  const icon = typeof p.icon === "string" && p.icon.trim();
  if (icon) return { icon, tint: icon.endsWith("devin.svg") };
  if (entries.length) return null;

  const title = p.title ?? "";
  if (/^(antigravity|agy)\b/i.test(title))
    return { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  if (/^codex\b/i.test(title)) return { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  if (/^claude(?:\s+code)?\b/i.test(title)) return { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false };
  if (/^devin\b/i.test(title)) return resolveProgram({ app: "devin" });
  return null;
}

function iconWell(p, t, look, tileRadius, snap, m) {
  const program = resolveToastProgram(p, snap);
  const glyph = program ? programGlyph(program, t, 20, t.foreground, look.active) : null;
  const level = effectiveLevel(p);
  const status = notificationStatus(level, t, look, m);
  const solidWell = look.contrast || look.solid;
  const tintedRim = !glyph || ["success", "warning", "error"].includes(level);
  const rim = tintedRim
    ? (solidWell ? status.color : status.color + (look.dark ? "44" : "3a"))
    : (solidWell ? m.pillActiveEdge : (look.dark ? "#ffffff24" : "#00000014"));
  const tile = h_flex().relative().size(36).rounded(tileRadius).items_center().justify_center().border_1().border_color(rim);
  if (glyph) {
    tile.when(look.sculpted, el => crystalPill(el, t, tileRadius, { look }))
      .bg(solidWell ? m.pillActive : (look.dark ? "#ffffff16" : "#ffffffd8")).border_color(rim)
      .child(glyph);
  } else {
    const tint = status.color + (look.dark ? "24" : "18");
    tile.bg(solidWell ? (look.dark ? m.track : m.pillActive) : blendHex(tint, m.field.slice(0, 7)))
      .child(statusGlyph(level, status.color, false));
  }
  const cutout = /^#[0-9a-f]{6}/i.test(t.popover) ? t.popover.slice(0, 7) : t.surface;
  return div().id("notification-icon-well").relative().size(36).flex_none().child(tile)
    .when(Boolean(glyph && status.ink), el => el.child(h_flex().id("notification-status-badge").absolute()
      .bottom(-1).right(-1).size(14).rounded_full().items_center().justify_center()
      .bg(status.fill ?? status.color).border(1.5).border_color(cutout).child(statusGlyph(level, status.ink, true))));
}

function textLine(value, fitHeight) {
  const text = value ?? "";
  return div().when(!fitHeight, el => el.truncate()).child(fitHeight ? text : text.split(/\r\n|[\r\n]/, 1)[0]);
}

const copyLabel = copied => div().w(40).text_center().child(copied ? "Copied" : "Copy");

function pileButton(id, label, t, look, m, click) {
  return crystalPill(h_flex().id(id).h(20).px(8).items_center().justify_center(), t, 10, { look })
    .role("button").accessibility_label(label).cursor_pointer().text_size(10.5).font_medium().text_color(t.foreground)
    .hover(s => s.bg(blendHex(t.selected, m.pillActive)))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); click(cx); });
}

export default class Notification extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    this.parentViewport = p.parentViewport ?? window?.viewport_size?.();
    this.session = p.toastSession ?? shared(SESSION_KEY) ?? SESSION_ID;
    this.clearSeq = p.toastClearSeq ?? (p.custom ? 0 : clearSequence(this.session));
    if (!checking() && !p.custom && p.overlay && typeof openOverlay === "function") {
      const vp = this.parentViewport;
      if (vp) {
        if (!shared(SESSION_KEY)) setShared(SESSION_KEY, this.session);
        if (!relayToast(p, vp, this.session)) {
          this.relayed = true;
          closeOverlay(p.overlay);
          return;
        }
        this.measuringViewport = vp;
      }
    }
    this.managed = Boolean(p.custom && p.toastSession && p.parentViewport);
    this.expandedStack = Boolean(p.expandedStack);
    this.stackPanel = Boolean(p.stackPanel);
    this.multiStack = this.expandedStack || this.stackPanel;
    this.retireIds = p.retireIds?.length > 0 ? [...p.retireIds] : [];
    this.handoffCards = null;
    this.lastCards = null;
    this.lastPileCount = 0;
    if (!checking() && this.managed && (!this.entry() || this.clearRequested())) {
      this.relayed = true;
      releaseSlot(this.overlay, this.session, this.parentViewport);
      if (this.clearRequested() || !stackFor(this.session).length) this.finishHandoff();
      closeOverlay(this.overlay);
      return;
    }
    // A fixed-size overlay receives no size event when the parent window resizes.
    if (this.managed && !checking()) {
      let zoom = safeZoom();
      this.positionTimer = cx.timer.every?.(120, () => {
        if (this.closed || this.motion.exiting || this.collapsing || this.swipe || this.cardSwipe) return;
        const vp = window.viewport_size(), nextZoom = safeZoom();
        if (!(vp.width > 0 && vp.height > 0) || (vp.width === this.parentViewport.width
            && vp.height === this.parentViewport.height && zoom === nextZoom)) return;
        if (this.clearRequested() || !this.entry()) return;
        this.parentViewport = vp;
        zoom = nextZoom;
        layoutToasts(this.session, vp, allToasts(this.session));
      });
    }
    this.motion = new OverlayMotion();
    if (checking() || p.settled || this.stackPanel) this.motion.visible = true;
    this.copyFade = new Crossfade();
    this.hovered = false;
    this.dismissHovered = false;
    this.visitSeq = checking() ? 0 : visitSequence();
    const initSnap = !this.managed && !checking() ? createHostSnapshot() : null;
    const alreadyFocused = Boolean(initSnap && isPersistentSuccess(p)
      && targetVisited(p, { watchVisit: true, visitSeq: this.visitSeq }, initSnap));
    this.watchVisit = Boolean(initSnap && isPersistentSuccess(p) && !alreadyFocused);
    this.watchDone = this.watchVisit ? targetDoneAgent(p, initSnap) : null;
    if (this.multiStack) {
      this.scroll = this.expandedStack ? ScrollHandle.new() : null;
      this.settledOrders = new Set(Array.isArray(p.settledOrders) ? p.settledOrders : []);
      this.panelHovered = false;
      this.lastWheelAt = 0;
      this.hoveredCard = null;
      this.dismissHoveredCard = null;
      this.resetCardSwipe();
      this.suppressCardClick = null;
      this.collapsing = false;
      this.collapseTimer = null;
      this.exitingCards = new Map();
      this.cardTimers = new Map();
      this.copiedCards = new Set();
      this.copyFades = new Map();
      this.syncCardTimers(cx);
      return;
    }
    this.remainingMs = dismissDelay(p, alreadyFocused);
    this.scheduleDismiss(cx);
  }

  entry() {
    return stackFor(this.session).find(item => item.id === this.overlay);
  }

  finishHandoff() {
    if (!this.retireIds?.length) return;
    const ids = this.retireIds;
    this.retireIds = [];
    for (const id of ids) closeOverlay(id);
  }

  currentItems() {
    return this.expandedStack ? expandedItems(this.session) : stackedItems(this.session);
  }

  updateMultiEntries(mutator) {
    if (shared(SESSION_KEY) !== this.session) return;
    const queue = shared(QUEUE_KEY);
    const field = this.expandedStack ? "expanded" : "stacked";
    if (queue?.session !== this.session || !Array.isArray(queue[field])) return;
    let changed = false;
    const next = queue[field].map(item => {
      const updated = mutator(item);
      if (updated !== item) changed = true;
      return updated;
    });
    if (changed) setShared(QUEUE_KEY, { ...queue, [field]: next });
  }

  syncCardTimers(cx) {
    if (checking() || this.closed || this.motion.exiting || this.panelHovered || this.cardSwipe?.dragging) return;
    const list = this.currentItems();
    const liveOrders = new Set(list.map(item => item.order));
    for (const [order, rec] of [...this.cardTimers.entries()]) {
      if (!liveOrders.has(order) || this.exitingCards.has(order)) {
        rec.timer?.cancel();
        this.cardTimers.delete(order);
      }
    }
    const updates = new Map();
    for (const item of list) {
      if (this.exitingCards.has(item.order) || this.cardTimers.has(item.order)) continue;
      const timeout = resolveTimeout(item.props, !item.watchVisit);
      const shortTimeout = timeout > 0 && timeout <= DISMISS_MS;
      let ms = timeout ? remaining(item) : 0;
      if (item.paused && ms) ms = Math.max(HOVER_RESUME_MIN_MS, ms);
      const deadline = ms ? Date.now() + ms : null;
      const timer = ms ? cx.timer.after(ms, c => this.dismissCard(item.order, c, shortTimeout)) : null;
      this.cardTimers.set(item.order, { timer, deadline, remainingMs: ms, shortTimeout });
      if (item.paused || (item.deadline ?? null) !== deadline) updates.set(item.order, { deadline, paused: false });
    }
    if (updates.size) {
      this.updateMultiEntries(item => {
        const patch = updates.get(item.order);
        return patch ? { ...item, ...patch } : item;
      });
    }
  }

  pauseCardTimers() {
    if (checking() || !this.cardTimers) return;
    const paused = new Map();
    for (const [order, rec] of this.cardTimers.entries()) {
      if (!rec.timer && rec.deadline == null && !rec.remainingMs) continue;
      rec.timer?.cancel();
      const ms = rec.deadline == null ? rec.remainingMs : Math.max(HOVER_RESUME_MIN_MS, rec.deadline - Date.now());
      paused.set(order, ms);
    }
    this.cardTimers.clear();
    if (paused.size) {
      this.updateMultiEntries(item => {
        if (!paused.has(item.order)) return item;
        return { ...item, deadline: null, remainingMs: paused.get(item.order), paused: true };
      });
    }
  }

  dismissCard(order, cx, immediate = false, swipedOut = false) {
    this.dismissCards([order], cx, immediate, swipedOut);
  }

  dismissCards(orders, cx, immediate = false, swipedOut = false) {
    if (checking() || this.closed || this.motion.exiting || this.collapsing || (this.managed && !this.entry())) return;
    const pending = new Set(orders.filter(order => !this.exitingCards.has(order)));
    if (!pending.size) return;
    const instant = immediate || (swipedOut && reduceMotion());
    if (!instant) this.updateMultiEntries(item => pending.has(item.order) ? { ...item, exiting: true } : item);
    for (const order of pending) this.startCardExit(order, cx, instant, swipedOut);
    if (!instant) cx.notify();
  }

  startCardExit(order, cx, instant, swipedOut) {
    clearScrollHover(this, null, key => key !== order);
    if (this.cardSwipe?.order === order) {
      // Disarm moves but let the passive release clear hover even after the card is gone.
      this.cardSwipe = null;
      this.cardSwipeInterrupted = true;
    }
    const rec = this.cardTimers.get(order);
    if (rec) {
      rec.timer?.cancel();
      this.cardTimers.delete(order);
    }
    if (this.dismissHoveredCard === order) this.dismissHoveredCard = null;
    if (this.hoveredCard === order) this.hoveredCard = null;
    const finish = c => {
      this.exitingCards.delete(order);
      this.copyFades.get(order)?.clear();
      this.copyFades.delete(order);
      this.copiedCards.delete(order);
      if (this.closed || this.motion.exiting || (this.managed && !this.entry())) return;
      if (this.stackPanel && this.exitingCards.size > 0) {
        const queue = shared(QUEUE_KEY);
        if (queue?.session === this.session && Array.isArray(queue.stacked)) {
          setShared(QUEUE_KEY, { ...queue, stacked: queue.stacked.filter(item => item.order !== order) });
        }
        (c ?? cx)?.notify?.();
        return;
      }
      this.handoffCards = this.currentItems().filter(item => item.order !== order && !this.exitingCards.has(item.order));
      layoutToasts(this.session, this.parentViewport, allToasts(this.session).filter(item => item.order !== order),
        isExpanded(this.session), this.overlay);
    };
    if (instant) {
      this.exitingCards.set(order, { phase: "fade", swipedOut, timer: null });
      finish();
      return;
    }
    const startCollapse = c => {
      if (this.closed || this.motion.exiting || this.collapsing) return;
      const ordered = [...this.currentItems()].reverse();
      const orderedIdx = ordered.findIndex(item => item.order === order);
      const surviving = ordered.filter(item => item.order !== order && !item.exiting && !this.exitingCards.has(item.order)).length;
      const shouldCollapse = !reduceMotion() && surviving >= 1 && (this.expandedStack || orderedIdx > 0) && Boolean(c?.timer?.after);
      if (!shouldCollapse) {
        finish();
        return;
      }
      const collapseTimer = c.timer.after(REFLOW_MS, finish);
      this.exitingCards.set(order, { phase: "collapse", swipedOut, timer: collapseTimer });
      c.notify();
    };
    const timer = cx.timer.after(swipedOut ? SWIPE_OUT_MS : DISMISS_MS, startCollapse);
    this.exitingCards.set(order, { phase: "fade", swipedOut, timer });
  }

  resetCardSwipe() {
    this.cardSwipe = null;
    this.cardSwipeInterrupted = false;
  }

  moveCardSwipe(event, cx) {
    const swipe = this.cardSwipe;
    if (!swipe || this.closed || this.motion.exiting) return;
    if (event?.pressed_button !== "left") return this.endCardSwipe(event, cx, true);
    const rawDx = event.position?.x / safeZoom() - swipe.startX;
    if (!Number.isFinite(rawDx)) return;
    if (!swipe.dragging) {
      if (Math.abs(rawDx) < SWIPE_THRESHOLD) return;
      swipe.dragging = true;
      this.pauseCardTimers();
    }
    swipe.rawDx = rawDx;
    const nextDx = rawDx < 0 ? rubberBand(rawDx, 18, 0.55) : rawDx;
    if (Math.abs(nextDx - swipe.dx) < 0.5) return;
    swipe.dx = nextDx;
    cx.notify();
  }

  endCardSwipe(event, cx, cancelled = false) {
    const swipe = this.cardSwipe;
    if ((!swipe && !this.cardSwipeInterrupted) || this.closed || this.motion.exiting) return;
    this.resetCardSwipe();
    const lp = event?.local_position, b = event?.bounds;
    const outside = lp && b && (lp.x < 0 || lp.y < 0 || lp.x > b.width || lp.y > b.height);
    if (!swipe && !outside) return;
    if (outside) {
      clearScrollHover(this);
      this.panelHovered = false;
      this.hoveredCard = null;
      this.dismissHoveredCard = null;
      this.hoveredScrollbars?.delete("notification-scroll");
    }
    if (swipe) {
      const releaseDx = event?.position?.x / safeZoom() - swipe.startX;
      const dx = Number.isFinite(releaseDx) ? releaseDx : swipe.rawDx ?? 0;
      if (swipe.dragging || (!cancelled && Math.abs(dx) >= SWIPE_THRESHOLD)) this.suppressCardClick = swipe.order;
      if (!cancelled && dx >= 90) return this.dismissCard(swipe.order, cx, false, true);
    }
    if (!this.panelHovered) this.syncCardTimers(cx);
    cx.notify();
  }

  scheduleDismiss(cx) {
    if (checking() || this.closed || this.motion.exiting || this.hovered || this.swipe?.dragging
        || !this.overlay || this.timeout || this.measuringViewport) return;
    const entry = this.managed && this.entry();
    if (this.managed && !entry) return;
    const targetProps = entry?.props ?? props();
    const watchVisit = entry ? entry.watchVisit : this.watchVisit;
    const timeout = resolveTimeout(targetProps, !watchVisit);
    this.shortTimeout = timeout > 0 && timeout <= DISMISS_MS;
    if (entry) this.remainingMs = remaining(entry);
    if (entry?.paused && this.remainingMs) this.remainingMs = Math.max(HOVER_RESUME_MIN_MS, this.remainingMs);
    this.deadline = this.remainingMs ? Date.now() + this.remainingMs : null;
    if (entry && (entry.paused || entry.deadline !== this.deadline))
      updateEntry(this.session, this.overlay, { deadline: this.deadline, paused: false });
    if (!this.remainingMs) return;
    this.timeout = cx.timer.after(this.remainingMs, c => this.dismiss(this.overlay, c, this.shortTimeout));
  }

  pauseDismiss() {
    if (checking() || this.measuringViewport) return;
    const entry = this.managed && this.entry();
    if (entry) this.remainingMs = remaining(entry);
    else if (this.timeout) this.remainingMs = remaining(this);
    if (this.remainingMs) this.remainingMs = Math.max(HOVER_RESUME_MIN_MS, this.remainingMs);
    this.timeout?.cancel();
    this.timeout = null;
    if (entry) updateEntry(this.session, this.overlay, { deadline: null, remainingMs: this.remainingMs, paused: true });
  }

  clearRequested() {
    return !checking() && clearSequence(this.session) > this.clearSeq;
  }

  collapseExpanded(cx) {
    if (checking() || this.closed || this.motion.exiting || this.collapsing || this.clearRequested() || !this.entry()) return;
    this.resetCardSwipe();
    const saved = new Map();
    for (const [order, rec] of this.cardTimers.entries()) {
      if (!rec.timer && rec.deadline == null && !rec.remainingMs) continue;
      rec.timer?.cancel();
      const ms = rec.deadline == null ? rec.remainingMs : Math.max(1, rec.deadline - Date.now());
      saved.set(order, ms);
    }
    this.cardTimers.clear();
    for (const rec of this.exitingCards.values()) rec.timer?.cancel();
    if (saved.size) {
      this.updateMultiEntries(item => saved.has(item.order)
        ? { ...item, deadline: null, remainingMs: saved.get(item.order) } : item);
    }
    stopScrollThumbs(this, cx);
    this.lastWheelAt = 0;
    const finish = () => {
      this.collapseTimer = null;
      if (this.closed || this.motion.exiting || !this.entry()) return;
      layoutToasts(this.session, this.parentViewport, allToasts(this.session), false, this.overlay);
    };
    if (reduceMotion() || !cx?.timer?.after) {
      finish();
      return;
    }
    this.collapsing = true;
    this.hoveredCard = null;
    this.dismissHoveredCard = null;
    cx.notify();
    this.collapseTimer = cx.timer.after(COLLAPSE_MS, finish);
  }

  clearAll(cx) {
    if (checking() || this.closed || this.motion.exiting || this.clearRequested()
        || shared(SESSION_KEY) !== this.session || !this.entry()) return;
    if (this.multiStack) {
      this.resetCardSwipe();
      this.collapsing = false;
      this.collapseTimer?.cancel();
      this.collapseTimer = null;
      this.clearingCards = this.currentItems();
      for (const rec of this.cardTimers.values()) rec.timer?.cancel();
      this.cardTimers.clear();
      for (const rec of this.exitingCards.values()) rec.timer?.cancel();
      this.exitingCards.clear();
      stopScrollThumbs(this, cx);
    }
    const current = stackFor(this.session);
    const measuring = current.filter(item => item.measuring);
    const pendingHandoff = current.flatMap(item => item.pendingRetire?.length > 0 ? [...item.pendingRetire] : []);
    if (shared(QUEUE_KEY)?.session === this.session) setShared(QUEUE_KEY, null);
    if (shared(EXPANDED_KEY)?.session === this.session) setShared(EXPANDED_KEY, null);
    setShared(CLEAR_ALL_KEY, { session: this.session, seq: clearSequence(this.session) + 1 });
    setShared(STACK_KEY, current.filter(item => !item.measuring).map(item => ({ ...item, exiting: true })));
    for (const item of measuring) closeOverlay(item.id);
    for (const id of pendingHandoff) closeOverlay(id);
    this.dismiss(this.overlay, cx);
  }

  moveSwipe(event, cx) {
    const swipe = this.swipe;
    if (!swipe || this.closed || this.motion.exiting) return;
    if (event?.pressed_button !== "left") return this.endSwipe(event, cx, true);
    const rawDx = event.position?.x / safeZoom() - swipe.startX;
    if (!Number.isFinite(rawDx)) return;
    if (!swipe.dragging) {
      if (Math.abs(rawDx) < SWIPE_THRESHOLD) return;
      swipe.dragging = true;
      this.pauseDismiss();
    }
    swipe.rawDx = rawDx;
    const nextDx = rawDx < 0 ? rubberBand(rawDx, 18, 0.55) : rawDx;
    if (Math.abs(nextDx - swipe.dx) < 0.5) return;
    swipe.dx = nextDx;
    cx.notify();
  }

  endSwipe(event, cx, cancelled = false) {
    const swipe = this.swipe;
    if (!swipe || this.closed || this.motion.exiting) return;
    this.swipe = null;
    const lp = event?.local_position, b = event?.bounds;
    if (lp && b && (lp.x < 0 || lp.y < 0 || lp.x > b.width || lp.y > b.height)) {
      this.hovered = false;
      this.dismissHovered = false;
    }
    const releaseDx = event?.position?.x / safeZoom() - swipe.startX;
    const dx = Number.isFinite(releaseDx) ? releaseDx : swipe.rawDx ?? 0;
    if (swipe.dragging || (!cancelled && Math.abs(dx) >= SWIPE_THRESHOLD)) this.suppressClick = true;
    if (!cancelled && dx >= 90) {
      this.swipedOut = true;
      this.dismiss(this.overlay, cx);
    } else {
      this.scheduleDismiss(cx);
      cx.notify();
    }
  }

  dismiss(overlay, cx, immediate = false) {
    if (checking() || this.closed || this.motion.exiting) return;
    clearScrollHover(this);
    if (this.managed && !this.entry()) {
      closeOverlay(overlay);
      return;
    }
    this.swipe = null;
    this.timeout?.cancel();
    this.timeout = null;
    this.remainingMs = 0;
    if (this.managed) updateEntry(this.session, this.overlay, { exiting: true });
    const finish = () => {
      if (this.closed) return;
      releaseSlot(overlay, this.session, this.parentViewport);
      closeOverlay(overlay);
    };
    if (immediate || this.swipedOut) {
      this.motion.exiting = true;
      if (immediate || reduceMotion()) finish();
      else {
        cx.notify();
        this.swipeTimer = cx.timer.after(SWIPE_OUT_MS, finish);
      }
    } else this.motion.dismiss(cx, finish);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.positionTimer?.cancel();
    this.lastWheelAt = 0;
    this.dismissHovered = false;
    if (this.relayed) return;
    const owned = !checking() && Boolean(this.entry());
    if (!checking()) releaseSlot(this.overlay, this.session, this.parentViewport);
    if (owned || this.clearRequested() || !stackFor(this.session).length) this.finishHandoff();
    this.timeout?.cancel();
    this.swipeTimer?.cancel();
    this.collapseTimer?.cancel();
    this.collapseTimer = null;
    this.timeout = null;
    this.remainingMs = 0;
    if (this.cardTimers) {
      this.resetCardSwipe();
      for (const rec of this.cardTimers.values()) rec.timer?.cancel();
      this.cardTimers.clear();
    }
    if (this.exitingCards) {
      for (const rec of this.exitingCards.values()) rec.timer?.cancel();
      this.exitingCards.clear();
    }
    if (this.copyFades) {
      for (const fade of this.copyFades.values()) fade.clear();
      this.copyFades.clear();
    }
    stopScrollThumbs(this);
    this.scroll?.release();
    this.scroll = null;
    this.motion.close();
    this.copyFade.clear();
  }

  measureBanner(pixels) {
    const height = Math.ceil(pixels / safeZoom());
    if (checking() || !Number.isFinite(height) || height <= 0 || this.relayed || this.closed || this.clearRequested()) return;
    const entry = this.entry();
    if (!entry || entry.exiting) return;
    const naturalHeight = Math.max(CAPSULE_HEIGHT, height);
    if (!entry.measuring && naturalHeight >= entry.height - entry.peek) return;
    if (entry.measuring) this.relayed = true;
    const measured = { ...entry, id: entry.measuring ? null : entry.id, measuring: false, naturalHeight };
    layoutToasts(this.session, this.parentViewport, allToasts(this.session).map(item =>
      item.id === this.overlay ? measured : item), isExpanded(this.session), entry.measuring ? null : this.overlay);
    if (entry.measuring) closeOverlay(this.overlay);
  }

  loginRow(command, t, look, order = null) {
    const copied = order == null ? Boolean(this.copied) : this.copiedCards.has(order);
    let fade = this.copyFade;
    if (order != null) {
      fade = this.copyFades.get(order);
      if (!fade) {
        fade = new Crossfade();
        this.copyFades.set(order, fade);
      }
    }
    const copyId = order == null ? "notification-login-copy" : `notification-login-copy-${order}`;
    const fadeId = order == null ? "notification-copied" : `notification-copied-${order}`;
    const copy = crystalPill(h_flex().id(copyId).relative().flex_none()
      .h(22).px(9).items_center().justify_center(), t, 11, { look })
      .role("button").accessibility_label("Copy Login Command").cursor_pointer()
      .text_size(11.5).font_medium().text_color(t.foreground).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (checking() || this.closed || this.motion.exiting) return;
        cx.stop_propagation();
        cx.write_to_clipboard(command);
        if (order == null) this.copied = true;
        else this.copiedCards.add(order);
        cx.notify();
      })
      .child(fade.render(fadeId, copied, copyLabel(copied), copyLabel));
    return h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(11.5).text_color(t.dim).child(command))
      .child(copy);
  }

  dismissButton(overlay, t, look, order = null, scrolls = false) {
    const cardExiting = order != null && this.exitingCards.has(order);
    if (this.motion.exiting || cardExiting) return div().size(24).flex_none();
    const solidClose = look.contrast || look.solid;
    const closeInk = solidClose ? t.foreground : (look.dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
    const isDismissHovered = order == null ? this.dismissHovered : this.dismissHoveredCard === order;
    const isCardHovered = order == null ? this.hovered : this.hoveredCard === order;
    const buttonId = order == null ? "notification-dismiss" : `notification-dismiss-${order}`;
    return h_flex().id(buttonId).relative().size(24).flex_none().rounded_full()
      .items_center().justify_center().cursor_pointer().role("button")
      .accessibility_label("Dismiss Notification").tooltip("Dismiss")
      .border_1().border_color("#00000000").when(isDismissHovered, closeHover).hover(closeHover)
      .active(s => s.bg(solidClose ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
        .border_color(solidClose ? t.border : (look.dark ? "#ffffff36" : "#00000022")))
      .on_hover(scrollHover(this, scrolls && "notification-scroll", order, (over, cx) => {
        if (checking() || this.closed || this.motion.exiting || cardExiting) return;
        if (order == null) {
          if (this.dismissHovered === over) return;
          this.dismissHovered = over;
        } else {
          const next = over ? order : (this.dismissHoveredCard === order ? null : this.dismissHoveredCard);
          if (this.dismissHoveredCard === next) return;
          this.dismissHoveredCard = next;
        }
        cx.notify();
      }, true, null, () => order != null && (this.collapsing || this.exitingCards.has(order))))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (this.closed || this.motion.exiting || cardExiting) return;
        if (order == null) this.dismiss(overlay, cx);
        else this.dismissCard(order, cx);
      })
      .child(svg(CLOSE).size(10).text_color(isDismissHovered ? closeInk : t.dim)
        .opacity(isDismissHovered ? 1 : isCardHovered ? 0.78 : 0.5));
  }

  pruneVisited(orders) {
    if (checking() || this.closed || this.motion.exiting || !orders.length) return;
    const drop = new Set(orders);
    layoutToasts(this.session, this.parentViewport, allToasts(this.session).filter(item => !drop.has(item.order)),
      isExpanded(this.session), this.overlay);
  }

  measureCardBanner(order, pixels) {
    const height = Math.ceil(pixels / safeZoom());
    if (checking() || !Number.isFinite(height) || height <= 0 || this.relayed || this.closed || this.clearRequested()) return;
    const target = this.currentItems().find(item => item.order === order);
    if (!target || target.exiting) return;
    const naturalHeight = Math.max(CAPSULE_HEIGHT, height);
    if (naturalHeight >= target.naturalHeight) return;
    layoutToasts(this.session, this.parentViewport, allToasts(this.session).map(item =>
      item.order === order ? { ...item, naturalHeight } : item), isExpanded(this.session), this.overlay);
  }

  renderMultiStack(t, look, p, entry, clearRequested) {
    const snap = createHostSnapshot();
    const material = glassMaterial(t, look);
    const expanded = this.expandedStack;
    const detached = this.managed && !entry;
    const list = this.clearingCards ?? (detached ? (this.handoffCards ?? this.lastCards ?? []) : this.currentItems());
    if (!detached && !this.clearingCards) this.lastCards = list.filter(item => !this.exitingCards.has(item.order));
    const ordered = [...list].reverse();
    const settledList = expanded
      ? list.filter(item => this.exitingCards.get(item.order)?.phase !== "collapse")
      : list;
    const entering = expanded && !checking() && this.motion.visible !== true && !this.motion.exiting && !this.collapsing;
    const collapsing = expanded && Boolean(this.collapsing);
    const survivingCount = list.filter(item => !this.exitingCards.has(item.order)).length;
    const exitingExpanded = expanded && !collapsing && !this.clearingCards
      && (this.exitingCards.size > 0 || detached) && survivingCount > 0 && survivingCount < PILE_MIN;
    const collapsingExpanded = expanded && !collapsing && !this.clearingCards
      && settledList.length > 0 && settledList.length < PILE_MIN;
    const actionsHeight = collapsingExpanded ? SHADOW_PAD - STACK_GAP : HEADER_HEIGHT;
    const viewportHeight = p.panelHeight ?? entry?.height ?? (expanded ? expandedContentHeight(list) : uncollapsedStackHeight(list));
    const effectiveViewport = expanded ? viewportHeight + (HEADER_HEIGHT - actionsHeight) : viewportHeight;
    const contentHeight = expanded ? expandedContentHeight(settledList) : uncollapsedStackHeight(list);
    const scrolls = expanded && contentHeight > effectiveViewport + 0.5;
    const topSlack = expanded ? Math.max(0, effectiveViewport - contentHeight) : 0;
    clearScrollHover(this, null, key => scrolls && !this.collapsing && !clearRequested && !detached &&
      list.some(item => item.order === key && !item.exiting));
    if (!scrolls && this.scroll) {
      this.lastWheelAt = 0;
      if (isScrollThumbActive(this, "notification-scroll")) stopScrollThumbs(this);
      this.hoveredScrollbars?.delete("notification-scroll");
    }
    const reduced = reduceMotion();
    const visibleSlots = Math.min(ordered.length, Math.max(1, Math.ceil(viewportHeight / (CAPSULE_HEIGHT + STACK_GAP))));
    const depthOffsets = [28, 20, 14, 8, 4];
    const depthInsets = [0, 10, 20];
    const enterOpacities = [1, 0.72, 0.48, 0.28, 0.16];
    const enteringCards = this.stackPanel && !checking() && !this.motion.exiting && !detached
      ? list.filter(item => !this.exitingCards.has(item.order) && !this.settledOrders.has(item.order)).map(item => item.order)
      : [];
    const renderCard = (item, idx) => {
      const ip = item.props;
      const order = item.order;
      const capsule = !ip.fitHeight;
      const r = capsule ? CAPSULE_RADIUS : BANNER_RADIUS;
      const exiting = this.exitingCards.get(order);
      const swipedOut = Boolean(exiting?.swipedOut);
      const collapsingSlot = exiting?.phase === "collapse";
      const cardEntering = this.stackPanel && !checking() && !this.motion.exiting && !exiting && !this.settledOrders.has(order);
      const drag = this.cardSwipe?.order === order && this.cardSwipe.dragging;
      const dx = this.cardSwipe?.order === order ? this.cardSwipe.dx : 0;
      const swipeFade = 1 - 0.38 * Math.min(1, Math.max(0, dx) / 110);
      const hovered = this.hoveredCard === order;
      const fanY = depthOffsets[Math.min(idx, depthOffsets.length - 1)];
      const fanInset = depthInsets[Math.min(idx, depthInsets.length - 1)];
      const collapseRank = Math.max(0, Math.min(visibleSlots, 5) - 1 - idx);
      const cardHeight = capsule ? CAPSULE_HEIGHT : Math.max(CAPSULE_HEIGHT, item.naturalHeight ?? CAPSULE_HEIGHT);
      const slotHeight = cardHeight + STACK_GAP;
      const login = MACHINE_LOGIN.exec(ip.body ?? "");
      const title = login ? `${login[1]} needs a login: run` : ip.title;
      const text = v_flex().relative().flex_1().min_w(0).overflow_hidden().gap(2)
        .child(textLine(title, ip.fitHeight).text_size(12.5).font_semibold().text_color(t.foreground));
      if (login) text.child(this.loginRow(`hc machine login ${login[1]}`, t, look, order));
      else if (ip.body) text.child(textLine(ip.body, ip.fitHeight).text_size(11.5).text_color(t.dim));
      const card = h_flex().id(`notification-card-${order}`).relative().px(12).gap(11).items_center().cursor_pointer()
        .when(ip.fitHeight, el => el.w_full().min_h(CAPSULE_HEIGHT).flex_none().py(10))
        .when(Boolean(ip.fitHeight && this.stackPanel), el => el
          .on_size_change(({ height }) => this.measureCardBanner(order, height)))
        .when(!ip.fitHeight, el => el.size_full())
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (checking() || this.closed || this.motion.exiting || collapsing || clearRequested || exiting || detached) return;
          this.suppressCardClick = null;
          this.cardSwipeInterrupted = false;
          const x = e.position?.x;
          this.cardSwipe = Number.isFinite(x) ? { order, startX: x / safeZoom(), dx: 0, dragging: false } : null;
          if (this.cardSwipe) cx.notify();
        })
        .on_hover(scrollHover(this, scrolls && "notification-scroll", order, (over, cx) => {
          if (checking() || this.closed || this.motion.exiting || collapsing || exiting || detached) return;
          const next = over ? order : (this.hoveredCard === order ? null : this.hoveredCard);
          if (this.hoveredCard === next && (over || this.dismissHoveredCard !== order)) return;
          this.hoveredCard = next;
          if (!over && this.dismissHoveredCard === order) this.dismissHoveredCard = null;
          cx.notify();
        }, false, null, () => this.collapsing || this.exitingCards.has(order) || Boolean(this.managed && !this.entry())))
        .on_click((_e, cx) => {
          if (checking() || this.closed || this.motion.exiting || collapsing || clearRequested || exiting || detached || this.cardSwipe?.dragging) return;
          if (this.suppressCardClick === order) {
            this.suppressCardClick = null;
            return;
          }
          if (this.exitingCards.has(order)) return;
          if (ip.action?.name) runWithInspector(ip.action.name, ip.action.args);
          this.dismissCard(order, cx);
        })
        .child(iconWell(ip, t, look, capsule ? 18 : 10, snap, material)).child(text)
        .child(this.dismissButton(null, t, look, order, scrolls).when(capsule, el => el.mr(6)));
      const cardWidth = reduced || !expanded ? TOAST_WIDTH
        : entering || collapsing ? TOAST_WIDTH - fanInset * 2 : TOAST_WIDTH;
      const cardLeft = swipedOut ? TOAST_WIDTH + 40
        : drag ? dx
        : reduced || !expanded ? dx
        : entering || collapsing ? fanInset : dx;
      const cardTop = reduced || drag || swipedOut ? 0
        : cardEntering ? 12
        : entering || collapsing ? fanY : 0;
      const surface = glassSurface(div().id(`notification-swipe-surface-${order}`), t, r, "popover", el => el
        .when(capsule, el => el.h(CAPSULE_HEIGHT))
        .when(ip.fitHeight, el => el.flex_none())
        .when(hovered && !exiting && !collapsing, el => el.child(div().absolute().inset(1).rounded(r - 1).bg(t.hover)))
        .child(card), look);
      const swipeDuration = reduced ? 0 : swipedOut ? SWIPE_OUT_MS : exiting ? DISMISS_MS : drag ? 0 : 150;
      const cardOpacity = exiting || collapsing || cardEntering ? 0
        : entering && !reduced ? enterOpacities[Math.min(idx, enterOpacities.length - 1)] : swipeFade;
      const opacityPolicy = exiting ? { duration: swipeDuration, easing: "ease-out" }
        : collapsing ? { duration: reduced ? 0 : 120 + collapseRank * 5, delay: reduced ? 0 : collapseRank * 10, easing: "ease-in" }
        : entering || cardEntering || drag ? { duration: 0, easing: "ease-out" }
        : expanded ? { duration: reduced ? 0 : 180, delay: reduced ? 0 : Math.min(idx, 6) * 16, easing: "ease-out" }
        : { duration: reduced ? 0 : HEADER_FADE_MS, easing: "ease-out" };
      const cardSpring = collapsing ? COLLAPSE_SPRING : EXPAND_SPRING;
      const leftSpring = drag || this.suppressCardClick === order || !expanded ? SWIPE_SPRING : cardSpring;
      const snapExpand = entering || cardEntering || reduced;
      surface.w(cardWidth).left(cardLeft).top(cardTop).opacity(cardOpacity).transition("opacity", opacityPolicy);
      if (swipedOut) surface.transition("left", { duration: swipeDuration, easing: "ease-out" });
      else springMotion(surface, "left", leftSpring, snapExpand || drag, reduced);
      springMotion(surface, "top", cardSpring, snapExpand || drag || swipedOut, reduced);
      springMotion(surface, "width", cardSpring, snapExpand || drag || swipedOut, reduced);
      const itemWrap = div().id(`notification-item-${order}`).relative().w_full().flex_none()
        .h(collapsingSlot ? 0 : slotHeight)
        .when(collapsingSlot, el => el.overflow_hidden())
        .child(surface);
      springMotion(itemWrap, "height", REFLOW_SPRING, !collapsingSlot || reduced, reduced);
      return itemWrap;
    };
    const missingTimers = !checking() && !this.motion.exiting && !collapsing && !clearRequested && !detached && !this.panelHovered
      && !this.cardSwipe?.dragging && !this.clearingCards
      ? list.filter(item => !this.exitingCards.has(item.order) && !this.cardTimers.has(item.order))
      : [];
    const visitedCards = !checking() && !this.motion.exiting && !collapsing && !clearRequested && !detached && !this.clearingCards
      ? list.filter(item => !this.exitingCards.has(item.order) && targetVisited(item.props, item, snap))
        .map(item => item.order)
      : [];
    const listEl = v_flex().id("notification-scroll-list").relative().w_full().flex_1().min_h(0)
      .px(SHADOW_PAD).pt(SHADOW_PAD).pb(expanded ? 0 : SHADOW_PAD - STACK_GAP)
      .when(!expanded, el => el.justify_end())
      .when(scrolls, el => el.overflow_y_scroll().track_scroll(this.scroll))
      .children(ordered.map(renderCard));
    const spacer = expanded ? div().id("notification-stack-spacer").w_full().flex_none().h(topSlack)
      .when(topSlack > 0, el => el.on_click((_e, cx) => {
        if (checking() || this.closed || this.motion.exiting || collapsing || clearRequested || detached) return;
        cx.stop_propagation();
        this.collapseExpanded(cx);
      }))
      : null;
    if (spacer) springMotion(spacer, "height", REFLOW_SPRING, entering || collapsing || reduced, reduced);
    const showThumb = scrolls && !collapsing && (isScrollThumbActive(this, "notification-scroll")
      || Boolean(this.hoveredScrollbars?.has("notification-scroll")));
    const viewport = v_flex().id("notification-scroll-viewport").relative().w_full().flex_1().min_h(0)
      .when(expanded, el => el.overflow_hidden())
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_hover((hovered, cx) => {
        if (checking() || this.closed || this.motion.exiting || collapsing || detached) return;
        if (expanded) setScrollbarHover(this, "notification-scroll", scrolls && hovered, cx);
        if (!hovered) this.cardSwipeInterrupted = false;
        if (this.panelHovered === hovered) return;
        this.panelHovered = hovered;
        if (!hovered) {
          this.hoveredCard = null;
          this.dismissHoveredCard = null;
        }
        if (hovered) this.pauseCardTimers();
        else this.syncCardTimers(cx);
        cx.notify();
      })
      .when(scrolls, el => el.on_scroll_wheel((_e, cx) => {
        if (this.closed || this.motion.exiting || collapsing) return;
        this.lastWheelAt = Date.now();
        const needNotify = this.hoveredCard != null || this.dismissHoveredCard != null;
        this.hoveredCard = null;
        this.dismissHoveredCard = null;
        const tracked = trackScrollThumb(this, "notification-scroll", this.scroll, cx, null, "vertical", false, true, _e?.delta);
        if (needNotify && !tracked) cx.notify();
      }))
      .when(Boolean(spacer), el => el.child(spacer))
      .child(listEl)
      .when(showThumb, el => el.child(pillScrollbar(Scrollbar.vertical("notification-scroll-list"), {
        id: "notification-scroll", handle: this.scroll, t, look,
        top: SHADOW_PAD, bottom: STACK_GAP, right: 2, width: 4, trackWidth: 10,
        visible: scrolls, mode: "always", view: this,
      })));
    const actions = expanded ? h_flex().id("notification-stack-actions").relative().w_full().flex_none()
      .h(actionsHeight)
      .when(collapsingExpanded, el => el.overflow_hidden())
      .pt(collapsingExpanded ? 0 : 2).pb(collapsingExpanded ? 0 : 6).pr(SHADOW_PAD + 26).justify_end().items_center().gap(5)
      .top(reduced ? 0 : entering || collapsing ? 8 : exitingExpanded ? 4 : 0)
      .opacity(entering || collapsing || exitingExpanded ? 0 : 1)
      .transition("opacity", entering ? { duration: 0, easing: "ease-out" }
        : collapsing ? { duration: reduced ? 0 : 90, easing: "ease-in" }
        : exitingExpanded ? { duration: reduced ? 0 : DISMISS_MS, easing: "ease-out" }
        : { duration: reduced ? 0 : HEADER_FADE_MS, delay: reduced ? 0 : 40, easing: "ease-out" })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(!this.motion.exiting && !clearRequested, el => el
        .child(pileButton("notification-clear-all", "Clear", t, look, material, cx => {
          if (!exitingExpanded) this.clearAll(cx);
        }).child("Clear"))
        .child(pileButton("notification-show-less", "Show less", t, look, material, cx => {
          if (!exitingExpanded) this.collapseExpanded(cx);
        }).child("Show less")))
      : null;
    if (actions) {
      springMotion(actions, "top", collapsing ? COLLAPSE_SPRING : EXPAND_SPRING, entering || reduced, reduced);
      springMotion(actions, "height", REFLOW_SPRING, !collapsingExpanded || reduced, reduced);
    }
    const wrapper = v_flex().w_full()
      .when(expanded, el => el.h(viewportHeight + SHADOW_PAD * 2))
      .when(!expanded, el => el.size_full())
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(Boolean(this.cardSwipe), el => el.on_window_mouse_move((e, cx) => this.moveCardSwipe(e, cx)))
      .on_window_mouse_up("left", (e, cx) => this.endCardSwipe(e, cx))
      .child(viewport)
      .when(Boolean(actions), el => el.child(actions))
      .when(enteringCards.length > 0, el => el.child(prime(
        `notification-enter-cards-${enteringCards.join("-")}`,
        cx => {
          for (const order of enteringCards) this.settledOrders.add(order);
          cx.notify();
        })))
      .when(clearRequested, el => el.child(prime("notification-refresh-clear", cx => {
        if (this.clearRequested()) this.dismiss(this.overlay, cx);
      })))
      .when(missingTimers.length > 0, el => el.child(prime(
        `notification-refresh-cards-${missingTimers.map(item => item.order).join("-")}`,
        cx => this.syncCardTimers(cx))))
      .when(visitedCards.length > 0, el => el.child(prime(
        `notification-refresh-visited-${visitedCards.join("-")}`,
        cx => this.dismissCards(visitedCards, cx))))
      .when(!checking() && !detached && this.retireIds.length > 0, el => el.child(prime(
        `notification-refresh-handoff-${this.overlay}`,
        () => this.finishHandoff())));
    if (expanded && !this.motion.exiting) {
      wrapper.id("notification").relative().opacity(1).top(0);
      if (entering) {
        wrapper.child(prime("notification-enter", cx => {
          if (this.closed || this.motion.exiting) return;
          this.motion.visible = true;
          cx.notify();
        }));
      }
      return wrapper;
    }
    return this.motion.render("notification", wrapper, 0, 6);
  }

  render() {
    if (this.closed || this.relayed) return div().size_0();
    const t = palette(), look = glassLook(t);
    const p = props() ?? {};
    const stack = stackFor(this.session).filter(item => !item.measuring);
    const entry = stack.find(item => item.id === this.overlay);
    const clearRequested = !this.motion.exiting && this.clearRequested();
    if (this.multiStack) return this.renderMultiStack(t, look, p, entry, clearRequested);
    const detached = this.managed && !entry;
    const snap = createHostSnapshot();
    const material = glassMaterial(t, look);
    const capsule = !p.fitHeight;
    const r = capsule ? CAPSULE_RADIUS : BANNER_RADIUS;
    const live = stack.filter(item => !item.exiting);
    const queue = queued(this.session);
    const count = live.length + queue.length;
    const topmost = live.reduce((best, item) => (!best || item.bottom > best.bottom ? item : best), null);
    const newest = entry && entry === topmost && count >= PILE_MIN && !this.motion.exiting && !clearRequested;
    if (!detached) this.lastPileCount = newest ? count : 0;
    const showPileBadge = detached ? this.lastPileCount >= PILE_MIN && !clearRequested : newest;
    const badgeCount = detached ? this.lastPileCount : count;
    const expanded = isExpanded(this.session);
    const peek = p.pilePeek ?? 0;
    const setExpanded = value => {
      if (!checking() && !this.closed && !this.motion.exiting && !clearRequested && this.entry())
        layoutToasts(this.session, this.parentViewport, allToasts(this.session), value, this.overlay);
    };
    const login = MACHINE_LOGIN.exec(p.body ?? "");
    const title = login ? `${login[1]} needs a login: run` : p.title;
    const text = v_flex().relative().flex_1().min_w(0).overflow_hidden().gap(2)
      .child(textLine(title, p.fitHeight).text_size(12.5).font_semibold().text_color(t.foreground));
    if (login) text.child(this.loginRow(`hc machine login ${login[1]}`, t, look));
    else if (p.body) text.child(textLine(p.body, p.fitHeight).text_size(11.5).text_color(t.dim));

    const limit = p.cardHeight;
    const card = h_flex().id("notification-card").relative().px(12).gap(11).items_center().cursor_pointer()
      .when(p.fitHeight, el => el.w_full().min_h(CAPSULE_HEIGHT).flex_none().py(10))
      .when(Boolean(p.fitHeight && (this.measuringViewport || limit)), el => el
        .on_size_change(({ height }) => this.measureBanner(height)))
      .when(Boolean(limit), el => el.max_h(limit).overflow_y_scroll())
      .when(!p.fitHeight, el => el.size_full())
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (checking() || this.closed || this.motion.exiting || this.clearRequested() || detached) return;
        this.suppressClick = false;
        const x = e.position?.x;
        this.swipe = Number.isFinite(x) ? { startX: x / safeZoom(), dx: 0, dragging: false } : null;
        if (this.swipe) cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (checking() || this.closed || this.motion.exiting || detached) return;
        if (this.hovered === hovered && (hovered || !this.dismissHovered)) return;
        this.hovered = hovered;
        if (!hovered) this.dismissHovered = false;
        if (hovered) this.pauseDismiss();
        else this.scheduleDismiss(cx);
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (checking() || this.closed || this.motion.exiting || this.clearRequested() || detached || this.swipe?.dragging) return;
        if (this.suppressClick) {
          this.suppressClick = false;
          return;
        }
        if (p.action?.name) runWithInspector(p.action.name, p.action.args);
        this.dismiss(p.overlay, cx);
      })
      .child(iconWell(p, t, look, capsule ? 18 : 10, snap, material)).child(text)
      .child(this.dismissButton(p.overlay, t, look).when(capsule, el => el.mr(6)));
    if (this.measuringViewport) return div().w(TOAST_WIDTH).opacity(0).child(card);
    const drag = this.swipe?.dragging;
    const dx = this.swipe?.dx ?? 0;
    const swipeFade = 1 - 0.38 * Math.min(1, Math.max(0, dx) / 110);
    const surface = glassSurface(div().id("notification-swipe-surface"), t, r, "popover", el => el
      .when(capsule, el => el.size_full())
      .when(p.fitHeight, el => el.w_full().flex_none())
      .when(this.hovered, el => el.child(div().absolute().inset(1).rounded(r - 1).bg(t.hover)))
      .child(card)
      .when(showPileBadge && !drag, el => el.child(expanded && !detached
        ? h_flex().id("notification-stack-header").absolute().top(-11).right(26).gap(5)
          .child(pileButton("notification-clear-all", "Clear", t, look, material, cx => this.clearAll(cx)).child("Clear"))
          .child(pileButton("notification-show-less", "Show less", t, look, material, () => setExpanded(false)).child("Show less"))
        : pileButton("notification-pile-badge", `Show ${badgeCount - 1} more notifications`, t, look, material, () => setExpanded(true))
          .absolute().top(-11).right(26).child(`+${badgeCount - 1}`))), look);
    const reduced = reduceMotion();
    const swipeDuration = reduced ? 0 : this.swipedOut ? SWIPE_OUT_MS : drag ? 0 : 150;
    surface.left(this.swipedOut ? TOAST_WIDTH + 40 : dx)
      .opacity(this.swipedOut ? 0 : swipeFade)
      .transition("opacity", { duration: swipeDuration, easing: "ease-out" });
    if (this.swipedOut) surface.transition("left", { duration: swipeDuration, easing: "ease-out" });
    else springMotion(surface, "left", SWIPE_SPRING, drag, reduced);
    const wrapper = (p.cardHeight ? v_flex().h(p.cardHeight + peek + SHADOW_PAD * 2).justify_end() : div())
      .when(p.custom, el => el.p(SHADOW_PAD))
      .when(p.fitHeight, el => el.w_full().flex_none()).when(capsule, el => el.size_full())
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(Boolean(this.swipe), el => el.on_window_mouse_move((e, cx) => this.moveSwipe(e, cx)))
      .on_window_mouse_up("left", (e, cx) => this.endSwipe(e, cx))
      .when(peek, el => {
        const enteringPile = !checking() && this.motion.visible !== true && !this.motion.exiting && !reduced;
        el.pb(SHADOW_PAD + peek);
        for (const layer of [2, 1]) {
          const inset = SHADOW_PAD + layer * 10;
          const restOpacity = look.contrast || look.solid ? 1 : (layer === 1 ? 0.92 : 0.76);
          el.child(div().id(`notification-pile-edge-${layer}`).absolute().left(inset).right(inset)
            .bottom(SHADOW_PAD + (2 - layer) * peek / 2).h(CAPSULE_HEIGHT).rounded(r)
            .bg(material.popover).border_1().border_color(material.popoverEdge).when(look.active, edge => edge.shadow_sm())
            .opacity(enteringPile ? 0 : restOpacity)
            .transition("opacity", enteringPile
              ? { duration: 0, easing: "ease-out" }
              : { duration: reduced ? 0 : 180, delay: reduced ? 0 : layer * 35, easing: "ease-out" }));
        }
        return el;
      })
      .child(surface)
      .when(clearRequested, el => el.child(prime("notification-refresh-clear", cx => {
        if (this.clearRequested()) this.dismiss(this.overlay, cx);
      })))
      .when(!checking() && !detached && this.retireIds.length > 0, el => el.child(prime(
        `notification-refresh-handoff-${this.overlay}`,
        () => this.finishHandoff())))
      .when(!checking() && !this.motion.exiting && !clearRequested && !detached, el => {
        const selfSpec = entry ?? { watchVisit: this.watchVisit, visitSeq: this.visitSeq, watchDone: this.watchDone };
        if (targetVisited(p, selfSpec, snap)) {
          el.child(prime("notification-refresh-visited", cx => {
            if (targetVisited(p, selfSpec)) this.dismiss(this.overlay, cx);
          }));
        }
        if (newest) {
          const orders = queue
            .filter(item => targetVisited(item.props, item, snap))
            .map(item => item.order);
          if (orders.length) {
            el.child(prime(`notification-refresh-visited-${orders.join("-")}`, () => this.pruneVisited(orders)));
          }
        }
        return el;
      });
    return this.swipedOut ? wrapper.id("notification").relative()
      : this.motion.render("notification", wrapper, p.fromCollapse ? -6 : 10, 6);
  }
}
