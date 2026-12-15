import { CONTENT_FADE_MS, Crossfade, Disclosure, ENTER_MS, EXIT_MS, findLayoutNode, hierarchyFill,
  hierarchyGuides, inspectorScrollbarPhase, InspectorSurface, isScrollThumbActive, loadingFade, MISSING_FOLDER, palette, pillScrollbar, prime, radius, reduceMotion, RefreshRows, renderLook, safeZoom, scrollBottomInset, scrollCornerInset, scrollSideInset, scrollTopInset,
  ScrollEdges, setScrollbarHover, shortcut, snapshotSkeleton, stopScrollThumbs, trackScrollThumb } from "../hig-ui.js";
// Modified for cdownsimon/herdr-echo; local changes are documented in AGENTS.md.
// The sidebar: the folder tree, and the box for a prompt to an agent.
import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, layout, openOverlay, run, settings, shared, spaces } from "herdr";
import { baseName, changedDirectories, TOTAL_ROWS } from "../files/model.js";
import { isLight } from "../files/file-icons.js";
import { viewerEntries } from "../actions/open.js";
import { foundEditors } from "../actions/outside.js";
import { agentName } from "../actions/agents.js";
import { TEXT, Button, Chevron, editorIcon, FileIcon, Icon, markColor, IconButton, Message, InspectorFrame, InspectorHeader, StatusLetter, TextBox } from "./ui.js";
import { glassMaterial } from "../material.js";
import { EmptyState } from "../empty-state.js";
import { rowMenuHeight, MAX_MENU_HEIGHT, MENU_WIDTH } from "./context-menu.js";

const INDENT = 14;
const FOLDER_LABEL = 28;
const ROW_INSET = 1;
const TREE_ROW_HEIGHT = 24;
const ROW_PITCH = TREE_ROW_HEIGHT + 2 * ROW_INSET;
const TRUNCATED_ROW_HEIGHT = 44;
const MIN_VIRTUAL_HEIGHT = 0.001;
const BULK_RESIZE_THRESHOLD = 8;
const PRESS_MISS = "";
const openFilePaths = () => new Set(Object.values(viewerEntries()).map(v => v?.file?.path).filter(Boolean));
const disclosureProgress = (at, duration, now, exiting) => {
  const time = at === undefined ? 0 : Math.max(0, Math.min(1, (now - at) / duration));
  return exiting ? time ** 3 : 1 - (1 - time) ** 3;
};
// Quantize only repaint requests. Layout and reversal snapshots keep the exact eased height.
const heightChanged = (height, at, duration, exiting, previous, now) =>
  Math.round(4 * height * disclosureProgress(at, duration, previous, exiting)) !==
  Math.round(4 * height * disclosureProgress(at, duration, now, exiting));
const disclosureExtent = (phase, fullH, now) => {
  if (!phase) return fullH;
  const targetH = phase.opening ? fullH : 0;
  const hasSurplus = Boolean(phase.opening && phase.prevGhosts?.length);
  const startH = phase.fromHeight !== undefined
    ? Math.max(0, hasSurplus ? phase.fromHeight : Math.min(fullH, phase.fromHeight))
    : (phase.from ?? (phase.opening ? 0 : 1)) * fullH;
  if (phase.seed) return startH;
  const duration = (!phase.opening && phase.childDuration !== undefined)
    ? phase.childDuration
    : (phase.duration ?? (phase.opening ? ENTER_MS : EXIT_MS));
  if (duration <= 0) return targetH;
  return startH + (targetH - startH) * disclosureProgress(phase.at, duration, now, !phase.opening);
};
const disclosureOpacity = (phase, now) => {
  if (!phase) return 1;
  const target = phase.opening ? 1 : 0;
  const from = phase.fromOpacity ?? phase.from ?? (phase.opening ? 0 : 1);
  if (phase.seed) return from;
  const duration = (!phase.opening && phase.childDuration !== undefined)
    ? phase.childDuration
    : (phase.duration ?? (phase.opening ? ENTER_MS : EXIT_MS));
  if (duration <= 0) return target;
  return from + (target - from) * disclosureProgress(phase.at, duration, now, !phase.opening);
};
const reattachedParentMetrics = (phase, now) => {
  const dur = phase.parentDuration ?? ENTER_MS;
  const at = phase.parentAt ?? phase.at;
  const p = phase.seed || dur <= 0 ? 0 : disclosureProgress(at, dur, now, false);
  const fromH = phase.parentFromHeight ?? ROW_PITCH;
  const fromOp = phase.parentFromOpacity ?? 1;
  const height = fromH + (ROW_PITCH - fromH) * p;
  const opacity = fromOp + (1 - fromOp) * p;
  const remaining = dur <= 0 ? 0 : Math.max(0, dur - Math.max(0, at === undefined ? 0 : now - at));
  return { height, opacity, clipped: height < ROW_PITCH - 1e-3, remaining };
};
const reattachedParentSlot = (row, phase, now, forSnapshot = false) => {
  const { height, opacity, clipped } = reattachedParentMetrics(phase, now);
  if (height < MIN_VIRTUAL_HEIGHT) return null;
  if (forSnapshot) {
    return { row, live: true, height, innerHeight: ROW_PITCH, opacity, clipped };
  }
  return {
    vkey: "files-row-" + row.key,
    kind: "row",
    row,
    live: true,
    height,
    innerHeight: ROW_PITCH,
    opacity,
    clipped,
  };
};
const incomingReplacedFileSlot = (row, phase, now, forSnapshot = false) => {
  const q = phase.seed ? 0 : disclosureProgress(phase.at, EXIT_MS, now, true);
  const inH = ROW_PITCH * q;
  if (inH < MIN_VIRTUAL_HEIGHT) return null;
  const clipped = inH < ROW_PITCH - 1e-3;
  return forSnapshot
    ? { row, live: true, height: inH, innerHeight: ROW_PITCH, opacity: q, clipped }
    : { vkey: "files-row-" + row.key, kind: "row", row, live: true, height: inH, innerHeight: ROW_PITCH, opacity: q, clipped };
};
const clipSlots = (slots, budget, opacity, ghostSerial = null, sharedUsedKeys = null) => {
  if (budget < MIN_VIRTUAL_HEIGHT || !slots.length) return [];
  const out = [];
  const usedKeys = ghostSerial !== null ? (sharedUsedKeys ?? new Set()) : null;
  let used = 0;
  for (let i = 0; i < slots.length; i++) {
    const rem = budget - used;
    if (rem < MIN_VIRTUAL_HEIGHT) break;
    const slot = slots[i];
    const nextOpacity = (slot.opacity ?? 1) * opacity;
    const isClipped = rem < slot.height;
    const height = isClipped ? rem : slot.height;
    const clipped = Boolean(slot.clipped || isClipped);
    if (ghostSerial !== null) {
      let vkey = "files-ghost-" + ghostSerial + "-" + (slot.row.entry?.dir ? "d-" : "") + slot.row.key;
      if (usedKeys.has(vkey)) {
        vkey = "files-ghost-" + ghostSerial + "-" + usedKeys.size + "-" + slot.row.key;
      }
      usedKeys.add(vkey);
      out.push({
        vkey,
        kind: slot.kind === "spacer" ? "spacer" : "ghost",
        row: slot.row,
        live: false,
        height,
        innerHeight: slot.kind === "spacer" ? height : (slot.innerHeight ?? ROW_PITCH),
        opacity: slot.kind === "spacer" ? 0 : nextOpacity,
        clipped: slot.kind === "spacer" ? false : clipped,
      });
    } else if (isClipped || opacity < 1) {
      out.push({
        ...slot,
        height,
        opacity: nextOpacity,
        clipped,
      });
    } else {
      out.push(slot);
    }
    used += height;
    if (isClipped) break;
  }
  return out;
};
const rowEffectHeight = (row, fx, prevHeights, nextHeights, now, reduced) => {
  if (!reduced && fx?.resizing && fx.kind !== "change") {
    const leaving = fx.kind === "remove";
    fx.fromHeight ??= prevHeights?.get(row.key) ?? (leaving ? ROW_PITCH : 0);
    const progress = fx.start ? 0 : disclosureProgress(fx.at, leaving ? EXIT_MS : ENTER_MS, now, leaving);
    const h = fx.fromHeight + ((leaving ? 0 : ROW_PITCH) - fx.fromHeight) * progress;
    nextHeights?.set(row.key, h);
    return h;
  }
  if (!reduced && fx?.collapse) {
    const progress = disclosureProgress(fx.until - EXIT_MS, EXIT_MS, now, true);
    const h = ROW_PITCH * (1 - progress);
    nextHeights?.set(row.key, h);
    return h;
  }
  return ROW_PITCH;
};
const rowEffectOpacity = (fx, now) => {
  if (!fx) return 1;
  if (fx.kind === "remove") {
    if (fx.collapse) return 0;
    if (fx.seed) return 1;
    const ms = fx.until !== undefined && fx.at !== undefined
      ? Math.max(0, fx.until - fx.at)
      : (fx.resizing ? EXIT_MS : CONTENT_FADE_MS);
    return ms > 0 ? Math.max(0, 1 - disclosureProgress(fx.at, ms, now, true)) : 0;
  }
  if (fx.kind === "add") {
    if (fx.seed) return 0;
    const ms = fx.until !== undefined && fx.at !== undefined
      ? Math.max(0, fx.until - fx.at)
      : (fx.resizing ? ENTER_MS : CONTENT_FADE_MS);
    return ms > 0 ? disclosureProgress(fx.at, ms, now, false) : 1;
  }
  if (fx.seed) return 0.6;
  const ms = fx.until !== undefined && fx.at !== undefined ? Math.max(0, fx.until - fx.at) : CONTENT_FADE_MS;
  return ms > 0 ? 0.6 + 0.4 * disclosureProgress(fx.at, ms, now, false) : 1;
};
const heightFxCategory = (fx, reduced) => {
  if (reduced || !fx) return null;
  if (fx.resizing && fx.kind !== "change") return fx.kind === "remove" ? "resizing-remove" : "resizing-add";
  if (fx.collapse) return "collapse";
  return null;
};
const hasDetachedContent = (phase) => Boolean(phase.ghosts?.length || phase.fxRuns?.length);
const resolveDetachedAnchor = (phase, logicalPath, visibleRows, visibleIdxByKey, activeDirSet, rootFallback = null) => {
  const raw = phase.anchorBeforeKey ?? null;
  let anchor;
  if (raw === null) {
    anchor = rootFallback;
  } else if (visibleIdxByKey.has(raw)) {
    anchor = raw;
  } else {
    anchor = rootFallback;
    let slash = raw.lastIndexOf("/");
    let foundAnc = false;
    while (slash > 0) {
      const anc = raw.slice(0, slash);
      if (visibleIdxByKey.has(anc)) { anchor = anc; foundAnc = true; break; }
      slash = anc.lastIndexOf("/");
    }
    if (!foundAnc && phase.prevOrder?.size) {
      const limit = phase.anchorOrder ?? Number.MAX_SAFE_INTEGER;
      let bestKey = rootFallback;
      let bestOrd = -1;
      for (const [k, ord] of phase.prevOrder) {
        if (ord >= limit) break;
        if (visibleIdxByKey.has(k) && ord > bestOrd) {
          bestOrd = ord;
          bestKey = k;
        }
      }
      anchor = bestKey;
    }
  }
  if (anchor !== null && anchor !== rootFallback) {
    const ancIdx = visibleIdxByKey.get(anchor);
    if (ancIdx !== undefined && visibleRows[ancIdx].entry?.dir) {
      const ancPrefix = anchor + "/";
      const isDescendant = logicalPath.startsWith(ancPrefix);
      const isSettledSelf = logicalPath === anchor && !activeDirSet.has(anchor);
      if (!isDescendant && (logicalPath !== anchor || isSettledSelf)) {
        const ancDepth = visibleRows[ancIdx].depth;
        let subEnd = ancIdx + 1;
        while (subEnd < visibleRows.length && visibleRows[subEnd].depth > ancDepth && visibleRows[subEnd].key.startsWith(ancPrefix)) subEnd++;
        if (subEnd > ancIdx + 1) anchor = visibleRows[subEnd - 1].key;
      }
    }
  }
  return anchor;
};
const sortDetachedEntries = (anchor, list, getPath, getPhase) => {
  if (list.length <= 1) return;
  const anchorPrefix = anchor ? anchor + "/" : null;
  const isOwned = (item) => {
    if (!anchor) return false;
    const lp = getPath(item);
    return lp === anchor || lp.startsWith(anchorPrefix);
  };
  list.sort((a, b) => {
    const oa = isOwned(a) ? 0 : 1;
    const ob = isOwned(b) ? 0 : 1;
    if (oa !== ob) return oa - ob;
    const pa = getPhase(a), pb = getPhase(b);
    return ((pa.anchorOrder ?? 0) - (pb.anchorOrder ?? 0)) || ((pa.serial ?? 0) - (pb.serial ?? 0));
  });
};
const evalDetachedRemovalRuns = (phase, now, forSnapshot = false) => {
  const out = [];
  const usedKeys = forSnapshot ? null : new Set();
  const makeGhostVkey = (row, tag = "") => {
    let vkey = "files-ghost-" + phase.serial + "-" + tag + (row.entry?.dir ? "d-" : "") + row.key;
    if (usedKeys.has(vkey)) vkey = "files-ghost-" + phase.serial + "-" + usedKeys.size + "-" + row.key;
    usedKeys.add(vkey);
    return vkey;
  };
  for (let r = 0; r < phase.fxRuns.length; r++) {
    const run = phase.fxRuns[r];
    if (run.mode === "fade-collapse") {
      if (now >= run.collapseUntil) continue;
      if (now >= run.collapseAt) {
        const p = disclosureProgress(run.collapseAt, EXIT_MS, now, true);
        const budget = run.rows.length * ROW_PITCH * (1 - p);
        if (budget < MIN_VIRTUAL_HEIGHT) continue;
        const lead = run.rows[0];
        if (forSnapshot) {
          out.push({ kind: "spacer", row: lead, live: false, height: budget, innerHeight: budget, opacity: 0, clipped: false, detachedGhost: true });
        } else {
          out.push({
            vkey: makeGhostVkey(lead, "c-"),
            kind: "spacer",
            row: lead,
            live: false,
            height: budget,
            innerHeight: budget,
            opacity: 0,
            clipped: false,
          });
        }
      } else {
        const fadeDuration = run.fadeUntil - run.fadeAt;
        const op = fadeDuration > 0
          ? Math.max(0, 1 - disclosureProgress(run.fadeAt, fadeDuration, now, true))
          : 0;
        for (let k = 0; k < run.rows.length; k++) {
          const row = run.rows[k];
          if (forSnapshot) {
            out.push({ row, live: false, height: ROW_PITCH, innerHeight: ROW_PITCH, opacity: op, clipped: false, detachedGhost: true });
          } else {
            out.push({
              vkey: makeGhostVkey(row),
              kind: "ghost",
              row,
              live: false,
              height: ROW_PITCH,
              innerHeight: ROW_PITCH,
              opacity: op,
              clipped: false,
            });
          }
        }
      }
    } else {
      if (now >= run.endUntil) continue;
      const p = disclosureProgress(run.startAt, EXIT_MS, now, true);
      const op = Math.max(0, 1 - p);
      if (run.rows.length > BULK_RESIZE_THRESHOLD) {
        let budget = 0;
        for (let k = 0; k < run.rows.length; k++) budget += run.fromHeights[k] * (1 - p);
        if (budget < MIN_VIRTUAL_HEIGHT) continue;
        const needed = Math.min(run.rows.length, Math.ceil(budget / ROW_PITCH) + 1);
        const prefix = new Array(needed);
        for (let k = 0; k < needed; k++) {
          prefix[k] = { row: run.rows[k], live: false, height: ROW_PITCH, innerHeight: ROW_PITCH, opacity: op, clipped: false, detachedGhost: true };
        }
        const clipped = clipSlots(prefix, budget, 1, forSnapshot ? null : phase.serial, usedKeys);
        for (let k = 0; k < clipped.length; k++) out.push(clipped[k]);
      } else {
        for (let k = 0; k < run.rows.length; k++) {
          const h = run.fromHeights[k] * (1 - p);
          if (h < MIN_VIRTUAL_HEIGHT) continue;
          const row = run.rows[k];
          if (forSnapshot) {
            out.push({ row, live: false, height: h, innerHeight: h, opacity: op, clipped: h < ROW_PITCH, detachedGhost: true });
          } else {
            out.push({
              vkey: makeGhostVkey(row),
              kind: "ghost",
              row,
              live: false,
              height: h,
              innerHeight: h,
              opacity: op,
              clipped: h < ROW_PITCH,
            });
          }
        }
      }
    }
  }
  return out;
};
const rowIdentityKey = (row) => (row.entry?.dir ? "d:" : "f:") + row.key;
const emitFxRun = (runRows, category, effects, prevHeights, nextHeights, now, reduced, forSnapshot = false) => {
  if (category === "collapse") {
    let budget = 0;
    for (let k = 0; k < runRows.length; k++) {
      const r = runRows[k];
      budget += rowEffectHeight(r, effects?.get(r.key), prevHeights, nextHeights, now, reduced);
    }
    if (budget < MIN_VIRTUAL_HEIGHT) return [];
    const lead = runRows[0];
    const collapsedKeys = new Set(runRows.map(rowIdentityKey));
    if (forSnapshot) {
      return [{
        kind: "spacer",
        row: lead,
        live: false,
        height: budget,
        innerHeight: budget,
        opacity: 0,
        clipped: false,
        collapsedKeys,
      }];
    }
    return [{
      vkey: (runRows.length === 1 ? "files-departing-" : "files-collapse-") + lead.key,
      kind: "spacer",
      row: lead,
      live: false,
      height: budget,
      innerHeight: budget,
      opacity: 0,
      clipped: false,
      collapsedKeys,
    }];
  }
  if (runRows.length > BULK_RESIZE_THRESHOLD) {
    let budget = 0;
    for (let k = 0; k < runRows.length; k++) {
      const r = runRows[k];
      budget += rowEffectHeight(r, effects?.get(r.key), prevHeights, nextHeights, now, reduced);
    }
    if (budget < MIN_VIRTUAL_HEIGHT) return [];
    const needed = Math.min(runRows.length, Math.ceil(budget / ROW_PITCH) + 1);
    const prefix = new Array(needed);
    for (let k = 0; k < needed; k++) {
      const r = runRows[k];
      const live = effects?.get(r.key)?.kind !== "remove";
      if (forSnapshot) {
        prefix[k] = { row: r, live, height: ROW_PITCH, innerHeight: ROW_PITCH, opacity: rowEffectOpacity(effects?.get(r.key), now), clipped: false };
      } else {
        prefix[k] = {
          vkey: (live ? "files-row-" : "files-departing-") + r.key,
          kind: "row",
          row: r,
          live,
          height: ROW_PITCH,
          innerHeight: ROW_PITCH,
          opacity: 1,
          clipped: false,
        };
      }
    }
    return clipSlots(prefix, budget, 1);
  }
  const items = new Array(runRows.length);
  for (let k = 0; k < runRows.length; k++) {
    const r = runRows[k];
    const fx = effects?.get(r.key);
    const h = Math.max(MIN_VIRTUAL_HEIGHT, rowEffectHeight(r, fx, prevHeights, nextHeights, now, reduced));
    const live = fx?.kind !== "remove";
    if (forSnapshot) {
      items[k] = { row: r, live, height: h, innerHeight: h, opacity: rowEffectOpacity(fx, now), clipped: h < ROW_PITCH };
    } else {
      items[k] = {
        vkey: (live ? "files-row-" : "files-departing-") + r.key,
        kind: "row",
        row: r,
        live,
        height: h,
        innerHeight: h,
        opacity: 1,
        clipped: false,
      };
    }
  }
  return items;
};
const isHiddenPath = (path) => typeof path === "string" && path.split("/").some(seg => seg.charCodeAt(0) === 46);
const normalizeTreeVisibleRows = (liveRows, reconciled, effects, prevVisibleRows = null) => {
  if (!effects?.size || reconciled.length === liveRows.length) return reconciled;
  let hasRemove = false;
  for (const fx of effects.values()) if (fx.kind === "remove") { hasRemove = true; break; }
  if (!hasRemove) return reconciled;
  const L = liveRows.length;
  let prevOrder = null;
  let livePrevOrd = null;
  let prevAnchor = null;
  let nextAnchor = null;
  let anchorIdx = null;
  let anchorOrd = null;
  let anchorRank = null;
  let nonMonoAtRank = null;
  if (prevVisibleRows?.length) {
    prevOrder = new Map();
    for (let i = 0; i < prevVisibleRows.length; i++) prevOrder.set(rowIdentityKey(prevVisibleRows[i]), i);
    livePrevOrd = new Int32Array(L).fill(-1);
    prevAnchor = new Int32Array(L);
    nextAnchor = new Int32Array(L);
    anchorIdx = [];
    anchorOrd = [];
    anchorRank = new Int32Array(L + 1);
    nonMonoAtRank = [];
    let lastAnc = -1;
    let lastAncOrd = -1;
    let inversions = 0;
    for (let i = 0; i < L; i++) {
      anchorRank[i] = anchorIdx.length;
      const ord = prevOrder.get(rowIdentityKey(liveRows[i]));
      if (ord !== undefined) {
        livePrevOrd[i] = ord;
        if (lastAnc >= 0 && ord <= lastAncOrd) inversions++;
        lastAnc = i;
        lastAncOrd = ord;
        anchorIdx.push(i);
        anchorOrd.push(ord);
        nonMonoAtRank.push(inversions);
      }
      prevAnchor[i] = lastAnc;
    }
    anchorRank[L] = anchorIdx.length;
    let nextAnc = L;
    for (let i = L - 1; i >= 0; i--) {
      if (livePrevOrd[i] >= 0) nextAnc = i;
      nextAnchor[i] = nextAnc;
    }
  }
  const placeByPrevOrder = (slot, minSlot, maxSlot, rPrev) => {
    if (!prevOrder || rPrev === undefined) return slot;
    const loRank = anchorRank[minSlot];
    const hiRank = anchorRank[maxSlot];
    if (loRank === hiRank) return slot;
    if (nonMonoAtRank[hiRank - 1] === nonMonoAtRank[loRank]) {
      const splitRank = anchorRank[slot];
      if (splitRank > loRank && anchorOrd[splitRank - 1] > rPrev) {
        let lo = loRank, hi = splitRank - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (anchorOrd[mid] > rPrev) hi = mid;
          else lo = mid + 1;
        }
        return anchorIdx[lo];
      }
      if (splitRank < hiRank && anchorOrd[splitRank] < rPrev) {
        let lo = splitRank, hi = hiRank;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (anchorOrd[mid] < rPrev) lo = mid + 1;
          else hi = mid;
        }
        return anchorIdx[lo - 1] + 1;
      }
      return slot;
    }
    let scan = slot > minSlot ? prevAnchor[slot - 1] : -1;
    let movedBack = false;
    while (scan >= minSlot) {
      if (livePrevOrd[scan] > rPrev) { slot = scan; movedBack = true; scan = scan > minSlot ? prevAnchor[scan - 1] : -1; }
      else break;
    }
    if (!movedBack) {
      let fwd = slot < maxSlot ? nextAnchor[slot] : L;
      while (fwd < maxSlot) {
        if (livePrevOrd[fwd] < rPrev) { slot = fwd + 1; fwd = fwd + 1 < maxSlot ? nextAnchor[fwd + 1] : L; }
        else break;
      }
    }
    return slot;
  };
  const livePosByKey = new Map();
  const subtreeEnd = new Int32Array(L);
  const parentLiveIdx = new Int32Array(L).fill(-1);
  const stack = [];
  for (let i = 0; i < L; i++) {
    if (liveRows[i].entry.dir) livePosByKey.set(liveRows[i].key, i);
    const d = liveRows[i].depth;
    while (stack.length && liveRows[stack[stack.length - 1]].depth >= d) {
      subtreeEnd[stack.pop()] = i;
    }
    if (stack.length) parentLiveIdx[i] = stack[stack.length - 1];
    stack.push(i);
  }
  while (stack.length) subtreeEnd[stack.pop()] = L;

  const departingRows = [];
  const departingByKey = new Map();
  let liveSeen = 0;
  for (let i = 0; i < reconciled.length; i++) {
    const r = reconciled[i];
    const fx = effects.get(r.key);
    if (!fx || fx.kind !== "remove") {
      liveSeen++;
      continue;
    }
    const prevOrd = prevOrder ? prevOrder.get(rowIdentityKey(r)) : undefined;
    const rec = { row: r, liveSeen, order: i, prevOrd };
    departingRows.push(rec);
    if (r.entry.dir) departingByKey.set(r.key, rec);
  }
  const buckets = new Array(L + 1);
  const placementByKey = new Map();
  const resolvePlacement = (rec) => {
    const cached = placementByKey.get(rec.row.key);
    if (cached) return cached;
    let ancIdx = -1;
    let ancDepth = -1;
    let depAnc = null;
    let slash = rec.row.key.lastIndexOf("/");
    while (slash > 0) {
      const candidate = rec.row.key.slice(0, slash);
      const idx = livePosByKey.get(candidate);
      if (idx !== undefined) {
        ancIdx = idx;
        ancDepth = liveRows[idx].depth;
        break;
      }
      if (!depAnc && departingByKey.has(candidate)) {
        depAnc = departingByKey.get(candidate);
      }
      slash = candidate.lastIndexOf("/");
    }
    let placement;
    const recPrevOrd = rec.prevOrd ?? Number.MAX_SAFE_INTEGER;
    if (depAnc) {
      const parentPlace = resolvePlacement(depAnc);
      placement = {
        slot: parentPlace.slot,
        ancDepth: parentPlace.ancDepth,
        branchPrevOrd: parentPlace.branchPrevOrd,
        branchOrder: parentPlace.branchOrder,
        subOrder: depAnc.order,
      };
    } else if (ancIdx >= 0) {
      const spanStart = ancIdx + 1;
      const spanEnd = subtreeEnd[ancIdx];
      let slot = placeByPrevOrder(Math.max(spanStart, Math.min(spanEnd, rec.liveSeen)), spanStart, spanEnd, rec.prevOrd);
      if (slot < spanEnd && liveRows[slot].depth > ancDepth + 1) {
        let cur = slot;
        while (cur >= 0 && liveRows[cur].depth > ancDepth + 1) cur = parentLiveIdx[cur];
        if (cur >= 0 && liveRows[cur].depth === ancDepth + 1) slot = subtreeEnd[cur];
      }
      placement = { slot, ancDepth, branchPrevOrd: recPrevOrd, branchOrder: rec.order, subOrder: rec.order };
    } else {
      let slot = placeByPrevOrder(Math.max(0, Math.min(L, rec.liveSeen)), 0, L, rec.prevOrd);
      if (slot < L && liveRows[slot].depth > 0) {
        let cur = slot;
        while (cur >= 0 && liveRows[cur].depth > 0) cur = parentLiveIdx[cur];
        if (cur >= 0 && liveRows[cur].depth === 0) slot = subtreeEnd[cur];
      }
      placement = { slot, ancDepth: -1, branchPrevOrd: recPrevOrd, branchOrder: rec.order, subOrder: rec.order };
    }
    placementByKey.set(rec.row.key, placement);
    return placement;
  };
  for (let i = 0; i < departingRows.length; i++) {
    const rec = departingRows[i];
    const p = resolvePlacement(rec);
    let list = buckets[p.slot];
    if (!list) { list = []; buckets[p.slot] = list; }
    list.push({
      row: rec.row,
      ancDepth: p.ancDepth,
      branchPrevOrd: p.branchPrevOrd,
      branchOrder: p.branchOrder,
      prevOrd: rec.prevOrd ?? Number.MAX_SAFE_INTEGER,
      order: rec.order,
    });
  }
  const out = [];
  for (let i = 0; i <= L; i++) {
    const list = buckets[i];
    if (list) {
      if (list.length > 1) {
        // Group same-gap departures by deepest enclosing live ancestor first, then keep each departing branch contiguous in prior order.
        list.sort((a, b) =>
          (b.ancDepth - a.ancDepth)
          || (a.branchPrevOrd - b.branchPrevOrd)
          || (a.branchOrder - b.branchOrder)
          || (a.prevOrd - b.prevOrd)
          || (a.order - b.order));
        // Within a single departing branch (same ancDepth & branch), ensure a departing parent always precedes its children.
        for (let k = 1; k < list.length; k++) {
          const item = list[k];
          if (!item.row.entry.dir) continue;
          const pref = item.row.key + "/";
          let insertAt = k;
          while (insertAt > 0
              && list[insertAt - 1].ancDepth === item.ancDepth
              && list[insertAt - 1].branchPrevOrd === item.branchPrevOrd
              && list[insertAt - 1].branchOrder === item.branchOrder
              && list[insertAt - 1].row.key.startsWith(pref)) {
            insertAt--;
          }
          if (insertAt < k) {
            list.splice(k, 1);
            list.splice(insertAt, 0, item);
          }
        }
      }
      for (let k = 0; k < list.length; k++) out.push(list[k].row);
    }
    if (i < L) out.push(liveRows[i]);
  }
  return out;
};
const orderCompatibleRetained = (pairs) => {
  const m = pairs.length;
  const keep = new Set();
  if (m === 0) return keep;
  let sorted = true;
  for (let i = 1; i < m; i++) {
    if (pairs[i].liveIdx <= pairs[i - 1].liveIdx) { sorted = false; break; }
  }
  if (sorted) {
    for (let i = 0; i < m; i++) keep.add(pairs[i].prevIdx);
    return keep;
  }
  const tails = [];
  const prev = new Int32Array(m).fill(-1);
  for (let i = 0; i < m; i++) {
    const target = pairs[i].liveIdx;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[tails[mid]].liveIdx < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) {
    keep.add(pairs[k].prevIdx);
  }
  return keep;
};
const composeOpeningSlots = (sub, phase, now, forSnapshot = false) => {
  let fullH = 0;
  for (let k = 0; k < sub.length; k++) fullH += sub[k].height;
  if (!forSnapshot) phase.lastFullHeight = fullH;
  const extent = disclosureExtent(phase, fullH, now);
  const opacity = disclosureOpacity(phase, now);
  if (!phase.prevGhosts?.length) {
    return clipSlots(sub, extent, opacity);
  }
  const liveByKey = new Map();
  const collapseSpacerByLead = new Map();
  const collapseLeadByMember = new Map();
  for (let k = 0; k < sub.length; k++) {
    const s = sub[k];
    if (!s.row) continue;
    const idKey = rowIdentityKey(s.row);
    if (s.kind === "spacer" && s.collapsedKeys?.size) {
      collapseSpacerByLead.set(idKey, { idx: k, slot: s });
      for (const mk of s.collapsedKeys) collapseLeadByMember.set(mk, idKey);
    } else {
      liveByKey.set(idKey, { idx: k, slot: s });
    }
  }
  const hasLivePrevCopy = new Set();
  for (let k = 0; k < phase.prevGhosts.length; k++) {
    const g = phase.prevGhosts[k];
    if (!g.row || g.detachedGhost || g.outgoingGhost) continue;
    hasLivePrevCopy.add(rowIdentityKey(g.row));
  }
  const collapseStartH = collapseLeadByMember.size ? new Map() : null;
  const collapseAnchorPrevIdx = collapseLeadByMember.size ? new Map() : null;
  if (collapseStartH) {
    for (let k = 0; k < phase.prevGhosts.length; k++) {
      const g = phase.prevGhosts[k];
      if (!g.row || g.detachedGhost) continue;
      const idKey = rowIdentityKey(g.row);
      if (g.outgoingGhost && hasLivePrevCopy.has(idKey)) continue;
      const lead = collapseLeadByMember.get(idKey);
      if (!lead) continue;
      collapseStartH.set(lead, (collapseStartH.get(lead) ?? 0) + g.height);
      if (!collapseAnchorPrevIdx.has(lead)) collapseAnchorPrevIdx.set(lead, k);
    }
  }
  const candidatePairs = [];
  for (let k = 0; k < phase.prevGhosts.length; k++) {
    const g = phase.prevGhosts[k];
    if (!g.row || g.detachedGhost) continue;
    const idKey = rowIdentityKey(g.row);
    if (g.outgoingGhost && hasLivePrevCopy.has(idKey)) continue;
    const collapseLead = collapseLeadByMember.get(idKey);
    if (collapseLead) {
      if (collapseAnchorPrevIdx.get(collapseLead) !== k) continue;
      const found = collapseSpacerByLead.get(collapseLead);
      if (found) candidatePairs.push({ prevIdx: k, liveIdx: found.idx, g, live: found.slot, key: collapseLead });
      continue;
    }
    const found = liveByKey.get(idKey);
    if (found) {
      candidatePairs.push({ prevIdx: k, liveIdx: found.idx, g, live: found.slot, key: idKey });
    }
  }
  const keptPrevIdx = orderCompatibleRetained(candidatePairs);
  const retainedLiveIdx = new Set();
  for (let i = 0; i < candidatePairs.length; i++) {
    if (keptPrevIdx.has(candidatePairs[i].prevIdx)) retainedLiveIdx.add(candidatePairs[i].liveIdx);
  }

  const duration = phase.duration ?? ENTER_MS;
  const p = phase.seed || duration <= 0 ? 0 : disclosureProgress(phase.at, duration, now, false);

  const retained = [];
  const outgoingLeading = [];
  const outgoingAfter = new Map();
  let lastRetained = null;
  const pushOutgoing = (entry) => {
    if (lastRetained === null) {
      outgoingLeading.push(entry);
    } else {
      let bucket = outgoingAfter.get(lastRetained);
      if (!bucket) { bucket = []; outgoingAfter.set(lastRetained, bucket); }
      bucket.push(entry);
    }
  };
  for (let k = 0; k < phase.prevGhosts.length; k++) {
    const g = phase.prevGhosts[k];
    const idKey = g.row ? rowIdentityKey(g.row) : null;
    const isSurplusOutgoing = Boolean(idKey && g.outgoingGhost && hasLivePrevCopy.has(idKey));
    const collapseLead = idKey && !g.detachedGhost && !isSurplusOutgoing ? collapseLeadByMember.get(idKey) : null;
    if (collapseLead) {
      if (collapseAnchorPrevIdx.get(collapseLead) !== k) continue;
      const live = collapseSpacerByLead.get(collapseLead).slot;
      const startH = collapseStartH.get(collapseLead);
      if (keptPrevIdx.has(k)) {
        retained.push({ g, live, key: collapseLead, startH, startOp: 0, isCollapse: true });
        lastRetained = collapseLead;
      } else {
        pushOutgoing({ collapseSpacer: true, live, startH });
      }
      continue;
    }
    if (keptPrevIdx.has(k)) {
      const live = liveByKey.get(idKey).slot;
      retained.push({ g, live, key: idKey, startH: g.height, startOp: g.opacity ?? 1, isCollapse: false });
      lastRetained = idKey;
    } else {
      pushOutgoing(g);
    }
  }

  const incomingLeading = [];
  const incomingAfter = new Map();
  let lastSubRetained = null;
  for (let k = 0; k < sub.length; k++) {
    const s = sub[k];
    const idKey = s.row ? rowIdentityKey(s.row) : null;
    if (retainedLiveIdx.has(k)) {
      lastSubRetained = idKey;
    } else if (s.live === false && s.kind !== "ghost" && !s.outgoingGhost) {
      continue;
    } else if (lastSubRetained === null) {
      incomingLeading.push(s);
    } else {
      let bucket = incomingAfter.get(lastSubRetained);
      if (!bucket) { bucket = []; incomingAfter.set(lastSubRetained, bucket); }
      bucket.push(s);
    }
  }

  const usedGhostKeys = forSnapshot ? null : new Set();
  const emitOutgoingRun = (list) => {
    if (!list?.length) return [];
    let runH = 0;
    for (let i = 0; i < list.length; i++) runH += list[i].height;
    const slots = clipSlots(list, runH * (1 - p), 1 - p, forSnapshot ? null : phase.serial, usedGhostKeys);
    if (forSnapshot) {
      for (let i = 0; i < slots.length; i++) slots[i] = { ...slots[i], live: false, outgoingGhost: true };
    }
    return slots;
  };
  const emitIncomingRun = (list) => {
    if (!list?.length || p <= 0) return [];
    let runH = 0;
    for (let i = 0; i < list.length; i++) runH += list[i].height;
    return clipSlots(list, runH * p, opacity);
  };

  const out = [];
  const appendAll = (arr) => { for (let i = 0; i < arr.length; i++) out.push(arr[i]); };
  const emitOutgoingEntries = (entries) => {
    if (!entries?.length) return;
    let ghostRun = null;
    const flushGhosts = () => {
      if (!ghostRun?.length) return;
      appendAll(emitOutgoingRun(ghostRun));
      ghostRun = null;
    };
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.collapseSpacer) {
        flushGhosts();
        const { live, startH } = entry;
        const h = startH + (live.height - startH) * p;
        if (h >= MIN_VIRTUAL_HEIGHT) {
          out.push({
            ...live,
            height: h,
            innerHeight: h,
            opacity: 0,
            clipped: false,
          });
        }
      } else {
        (ghostRun ??= []).push(entry);
      }
    }
    flushGhosts();
  };
  emitOutgoingEntries(outgoingLeading);
  appendAll(emitIncomingRun(incomingLeading));
  for (let k = 0; k < retained.length; k++) {
    const { live, key, startH, startOp, isCollapse } = retained[k];
    const h = startH + (live.height - startH) * p;
    if (h >= MIN_VIRTUAL_HEIGHT) {
      const endOp = isCollapse ? 0 : (live.opacity ?? 1);
      const effOp = isCollapse ? 0 : (startOp + (endOp - startOp) * p);
      const clipped = isCollapse ? false : Boolean(h < (live.innerHeight ?? live.height) - 1e-3);
      out.push({
        ...live,
        height: h,
        innerHeight: isCollapse ? h : live.innerHeight,
        opacity: effOp,
        clipped,
      });
    }
    emitOutgoingEntries(outgoingAfter.get(key));
    appendAll(emitIncomingRun(incomingAfter.get(key)));
  }
  return out;
};
const getStaticSlot = (plan, visibleRows, origIdx, effects) => {
  let slot = plan.staticSlots[origIdx];
  if (!slot) {
    const row = visibleRows[origIdx];
    const live = effects?.get(row.key)?.kind !== "remove";
    slot = {
      vkey: (live ? "files-row-" : "files-departing-") + row.key,
      kind: "row",
      row,
      live,
      height: ROW_PITCH,
      innerHeight: ROW_PITCH,
      opacity: 1,
      clipped: false,
    };
    plan.staticSlots[origIdx] = slot;
  }
  return slot;
};

// The folder on show, short enough to leave the refresh button room.
const folderLabel = (root) => {
  const name = root ? baseName(root) : "";
  if (!name) return null;
  return name.length > FOLDER_LABEL ? `${name.slice(0, FOLDER_LABEL)}…` : name;
};

export const treeMethods = {
  // What a menu or an agent needs to know about a row, all of it plain data: it crosses to
  // the menu's own copy of this mod.
  targetOf(relative, dir) {
    const path = `${this.root}/${relative}`;
    const change = this.marks[path];
    return {
      path,
      root: this.root,
      on: this.on ?? null,
      top: this.top,
      dir,
      relative: this.top && path.startsWith(`${this.top}/`) ? path.slice(this.top.length + 1) : relative,
      changed: Boolean(change),
      staged: Boolean(change?.staged),
    };
  },

  showRowMenu(target) {
    const spaceId = spaces().find(space => space.active)?.id;
    const groups = this.menuItems(target, spaceId);
    const height = Math.min(MAX_MENU_HEIGHT, rowMenuHeight(groups));
    openOverlay({
      mod: "echo-files",
      kind: "popup",
      frame: "none",
      width: MENU_WIDTH,
      height,
      props: { mode: "menu", target, spaceId, height, hasBetterIcons: Boolean(this.fileIcons) },
    });
  },

  fileOf(relative) {
    return { path: `${this.root}/${relative}`, root: this.root, on: this.on ?? null };
  },

  clickFile(relative, event, cx) {
    const file = this.fileOf(relative);
    if (event?.click_count === 2) this.keepFile(file, cx);
    else this.openFile(file, cx);
  },

  row(relative, name, dir, depth, t, model, live, hasVisibleChildren, {
    openPaths = openFilePaths(), mat = glassMaterial(t), changedDirs = changedDirectories(model.marks),
    light = isLight(t.background), interactive = true,
  } = {}) {
    const path = `${model.root}/${relative}`;
    const open = model.folders.has(relative);
    const change = model.marks[path];
    const dirty = dir && changedDirs.has(path);
    const color = dir ? (dirty ? t.blockedText : null) : markColor(change?.mark, t);
    const selected = !dir && openPaths.has(path);
    const level = Math.min(depth, 8), inset = level * INDENT;
    // A row captured by a frame that outlived its location must go inert:
    // after a space switch it could open the old folder's name in the new one.
    const row = h_flex()
      .id(`files-${live ? "row" : "departing"}-${relative}`)
      .relative()
      .h(ROW_PITCH)
      .py(ROW_INSET)
      .w_full().min_w(0).overflow_hidden()
      .flex_none()
      .pl(8 + inset)
      .pr(8)
      .gap(6)
      .items_center()
      .rounded(TREE_ROW_HEIGHT / 2)
      .text_size(TEXT.small)
      .when(live || selected, el => el.child(hierarchyFill({ inset: level ? inset + 3 : 0, corner: TREE_ROW_HEIGHT / 2,
        rest: selected ? mat.selected : null, hover: live && (selected ? mat.selected : t.hover), pressed: live && t.selected })
        .top(ROW_INSET).bottom(ROW_INSET)))
      .child(dir ? Chevron(open, t) : div().w(14).flex_none())
      .child(FileIcon({ icons: this.fileIcons, path, dir, open, color: t.muted, t, light }))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .when(Boolean(color), (el) => el.text_color(color))
          .child(name),
      )
      .when(Boolean(change), (el) => el.child(StatusLetter(change.mark, t)))
      .when(dirty, (el) =>
        el.child(div().size(6).flex_none().rounded(3).bg(t.blocked)),
      )
      .children(hierarchyGuides(level, 14.5, INDENT, t.border, dir && open && level < 8 && hasVisibleChildren ? 6 + ROW_INSET : 0));
    if (!live) return row;
    row.cursor_pointer();
    if (!interactive) return row;
    const key = this.key, session = this.treeSession;
    const isCurrent = () => !this.treeClosed && this.treeSession === session && this.placeKey() === key;
    return row
      .on_click((event, cx) => {
        if (!isCurrent()) return;
        if (!dir) this.clickFile(relative, event, cx);
        else if (event?.click_count !== 2) this.toggleFolder(relative, cx);
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        if (!isCurrent()) return;
        this.showRowMenu(this.targetOf(relative, dir));
      });
  },

  treeRows(prefix, depth, out, model, changedDirs) {
    const list = model.entries.get(prefix);
    if (!list) return;
    const showHidden = this.showHidden;
    const marks = model.marks;
    const folders = model.folders;
    const rootSlash = model.root + "/";
    const prefixSlash = prefix ? prefix + "/" : "";
    const dirDirty = changedDirs.size > 0 && (model.root === "/" || changedDirs.has(prefix ? rootSlash + prefix : model.root));
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const name = entry.name;
      if (!showHidden && name.charCodeAt(0) === 46) continue;
      if (out.length >= TOTAL_ROWS) return;
      const relative = prefixSlash ? prefixSlash + name : name;
      let signature;
      if (dirDirty) {
        const path = rootSlash + relative;
        signature = entry.dir ? changedDirs.has(path) : marks[path]?.mark;
      } else {
        signature = entry.dir ? false : undefined;
      }
      const row = { key: relative, entry, depth, model, changedDirs, signature, hasVisibleChildren: false };
      out.push(row);
      if (entry.dir && folders.has(relative)) {
        const afterParent = out.length;
        this.treeRows(relative, depth + 1, out, model, changedDirs);
        row.hasVisibleChildren = out.length > afterParent;
      }
    }
  },

  isRowCurrentlyListed(relative, dir, showHidden = this.showHidden) {
    if (!relative || !this.entries?.has("")) return false;
    const parts = relative.split("/");
    let prefix = "";
    for (let i = 0; i < parts.length; i++) {
      const segment = parts[i];
      if (!segment || (!showHidden && segment.charCodeAt(0) === 46)) return false;
      const list = this.entries.get(prefix);
      if (!list) return false;
      if (i < parts.length - 1) {
        if (!list.some(entry => entry.dir && entry.name === segment)) return false;
        prefix = prefix ? prefix + "/" + segment : segment;
        if (!this.folders?.has(prefix)) return false;
      } else {
        for (let j = 0; j < list.length; j++) {
          const entry = list[j];
          if (entry.name === segment && Boolean(entry.dir) === Boolean(dir)) return true;
        }
        return false;
      }
    }
    return false;
  },

  readNativeVerticalMetrics() {
    try {
      const contentH = Number(this.treeScroll?.content_size?.()?.height);
      const viewH = Number(this.treeScroll?.viewport_size?.()?.height);
      const offY = Number(this.treeScroll?.offset?.()?.y);
      if (Number.isFinite(contentH) && contentH > 0 && Number.isFinite(viewH) && viewH > 0 && Number.isFinite(offY)) {
        return { offset: Math.max(0, Math.abs(offY)), content: contentH, viewport: viewH };
      }
    } catch {}
    return null;
  },

  startDefaultEdgeTrack(cx) {
    if (this.isClosed || this.treeClosed || !this.glassInspector || this.hoverScrollbars || checking()) return;
    if (!this.treeEdgeDragging) this.treeDefaultDragSeq = (this.treeDefaultDragSeq ?? 0) + 1;
    this.treeEdgeDragging = true;
    this.treeEdgeLastAt = Date.now();
    const sampleKey = m => m ? `${Math.round(m.offset * 2)}:${Math.round(m.content * 2)}:${Math.round(m.viewport * 2)}` : null;
    const initial = this.readNativeVerticalMetrics();
    if (initial && this.treeEdges) this.treeEdges.syncHandle(initial, cx);
    if (this.treeEdgeDrag || !cx?.timer?.every) return this.treeDefaultDragSeq;
    this.treeEdgeLastKey = sampleKey(initial);
    this.treeEdgeDrag = cx.timer.every(16, c => {
      if (this.isClosed || this.treeClosed || !this.glassInspector || this.hoverScrollbars
          || (typeof this.sidebarVisible === "function" && !this.sidebarVisible())) {
        this.stopDefaultEdgeTrack();
        return;
      }
      const cur = this.readNativeVerticalMetrics();
      const key = sampleKey(cur);
      if (key !== null && key !== this.treeEdgeLastKey) {
        this.treeEdgeLastKey = key;
        this.treeEdgeLastAt = Date.now();
        this.treeEdges?.syncHandle(cur, c);
        return;
      }
      if (!this.treeEdgeDragging && Date.now() - (this.treeEdgeLastAt ?? 0) >= 180) {
        this.stopDefaultEdgeTrack();
      }
    });
    return this.treeDefaultDragSeq;
  },

  stopDefaultEdgeTrack() {
    this.treeEdgeDragging = false;
    this.treeEdgeDrag?.cancel?.();
    this.treeEdgeDrag = null;
    this.treeEdgeLastKey = null;
  },

  snapshotSubtree(path, now, { includeSelfOpening = false } = {}) {
    const visibleRows = this.treeRowCache?.visibleRows ?? [];
    const effects = this.treeMotion?.effects;
    const reduced = reduceMotion();
    const prevHeights = this.treeRowHeights;
    const prefix = path + "/";
    const seen = new Set();
    const slotSeenKey = (slot) => (slot.kind === "spacer" ? "s:" : (slot.row.entry?.dir ? "d:" : "f:")) + slot.row.key;
    const pushUnique = (out, slot) => {
      if (slot.row) {
        const sk = slotSeenKey(slot);
        if (seen.has(sk)) return;
        seen.add(sk);
      }
      out.push(slot);
    };
    const parentIdx = visibleRows.findIndex(r => r.key === path);
    let stop = parentIdx >= 0 ? parentIdx + 1 : 0;
    if (parentIdx >= 0) {
      const parentDepth = visibleRows[parentIdx].depth;
      while (stop < visibleRows.length && visibleRows[stop].depth > parentDepth && visibleRows[stop].key.startsWith(prefix)) stop++;
    }
    const snapshotVisibleIdx = new Map();
    if (parentIdx >= 0) {
      snapshotVisibleIdx.set(path, parentIdx);
      for (let i = parentIdx + 1; i < stop; i++) snapshotVisibleIdx.set(visibleRows[i].key, i);
      if (effects?.size) {
        for (let i = 0; i < parentIdx; i++) if (visibleRows[i].key.startsWith(prefix)) snapshotVisibleIdx.set(visibleRows[i].key, i);
        for (let i = stop; i < visibleRows.length; i++) if (visibleRows[i].key.startsWith(prefix)) snapshotVisibleIdx.set(visibleRows[i].key, i);
      }
    }
    const activeNonDetachedDirs = new Set();
    if (this.disclosures?.size) {
      for (const [mapKey, childPhase] of this.disclosures) {
        if (!childPhase.detached) activeNonDetachedDirs.add(childPhase.folderPath ?? mapKey);
      }
    }
    const detachedByAnchor = new Map();
    const replacedByPath = new Map();
    if (this.disclosures?.size) {
      for (const [mapKey, childPhase] of this.disclosures) {
        const child = childPhase.folderPath ?? mapKey;
        if (childPhase.replacedByFile && child.startsWith(prefix)) {
          replacedByPath.set(child, childPhase);
        }
        if (!childPhase.detached || !hasDetachedContent(childPhase) || !child.startsWith(prefix)) continue;
        const anchor = parentIdx >= 0
          ? resolveDetachedAnchor(childPhase, child, visibleRows, snapshotVisibleIdx, activeNonDetachedDirs, path)
          : (childPhase.anchorBeforeKey ?? path);
        let list = detachedByAnchor.get(anchor);
        if (!list) { list = []; detachedByAnchor.set(anchor, list); }
        list.push([child, childPhase]);
      }
      for (const [anchor, list] of detachedByAnchor) {
        sortDetachedEntries(anchor, list, item => item[0], item => item[1]);
      }
    }
    const emitDetachedPhase = (out, dp) => {
      if (dp.fxRuns?.length) {
        const slots = evalDetachedRemovalRuns(dp, now, true);
        for (let m = 0; m < slots.length; m++) out.push(slots[m]);
        return;
      }
      const extent = disclosureExtent(dp, dp.fullHeight, now);
      const opacity = disclosureOpacity(dp, now);
      const clipped = clipSlots(dp.ghosts, extent, opacity);
      for (let m = 0; m < clipped.length; m++) out.push({ ...clipped[m], detachedGhost: true });
    };
    const pendingDetached = [];
    const enqueueDetached = (anchorKey) => {
      const list = detachedByAnchor.get(anchorKey);
      if (!list) return;
      for (let k = 0; k < list.length; k++) pendingDetached.push(list[k][1]);
      detachedByAnchor.delete(anchorKey);
    };
    const shouldFlushDetachedBefore = (dp, row) => {
      const rowOrd = dp.prevOrder?.get(row.key);
      return rowOrd !== undefined && (dp.anchorOrder ?? 0) < rowOrd;
    };
    const flushPendingBefore = (out, row) => {
      if (!pendingDetached.length) return;
      const isRemove = effects?.get(row.key)?.kind === "remove";
      if (!isRemove) {
        while (pendingDetached.length) emitDetachedPhase(out, pendingDetached.shift());
        return;
      }
      while (pendingDetached.length && shouldFlushDetachedBefore(pendingDetached[0], row)) {
        emitDetachedPhase(out, pendingDetached.shift());
      }
    };
    const flushAllPending = (out) => {
      while (pendingDetached.length) emitDetachedPhase(out, pendingDetached.shift());
    };
    const hasRowDisclosure = (r) => Boolean(r.entry.dir ? this.disclosures?.has(r.key) : replacedByPath.has(r.key));
    const collectRange = (start, end) => {
      const out = [];
      for (let i = start; i < end; i++) {
        const row = visibleRows[i];
        flushPendingBefore(out, row);
        const fx = effects?.get(row.key);
        const replacedPhase = !row.entry.dir ? replacedByPath.get(row.key) : null;
        const childPhase = replacedPhase ?? (row.entry.dir ? this.disclosures?.get(row.key) : null);
        const fxCat = !childPhase ? heightFxCategory(fx, reduced) : null;
        if (fxCat) {
          let j = i + 1;
          while (j < end && !hasRowDisclosure(visibleRows[j])
              && !detachedByAnchor.has(visibleRows[j - 1].key)
              && !(pendingDetached.length && shouldFlushDetachedBefore(pendingDetached[0], visibleRows[j]))
              && heightFxCategory(effects?.get(visibleRows[j].key), reduced) === fxCat) {
            j++;
          }
          const emitted = emitFxRun(visibleRows.slice(i, j), fxCat, effects, prevHeights, null, now, reduced, true);
          for (let k = 0; k < emitted.length; k++) pushUnique(out, emitted[k]);
          if (detachedByAnchor.has(visibleRows[j - 1].key)) enqueueDetached(visibleRows[j - 1].key);
          i = j - 1;
          continue;
        }
        if (replacedPhase) {
          const repSlot = incomingReplacedFileSlot(row, replacedPhase, now, true);
          if (repSlot) pushUnique(out, repSlot);
          if (detachedByAnchor.has(row.key)) enqueueDetached(row.key);
          continue;
        }
        if (childPhase?.reattachedParent) {
          const pSlot = reattachedParentSlot(row, childPhase, now, true);
          if (pSlot) pushUnique(out, pSlot);
        } else {
          const h = Math.max(MIN_VIRTUAL_HEIGHT, rowEffectHeight(row, fx, prevHeights, null, now, reduced));
          const op = rowEffectOpacity(fx, now);
          pushUnique(out, { row, live: fx?.kind !== "remove", height: h, innerHeight: h, opacity: op, clipped: h < ROW_PITCH });
        }
        if (!childPhase || childPhase.detached) {
          if (detachedByAnchor.has(row.key)) enqueueDetached(row.key);
          continue;
        }
        let stop = i + 1;
        const childPrefix = row.key + "/";
        while (stop < end && visibleRows[stop].depth > row.depth && visibleRows[stop].key.startsWith(childPrefix)) stop++;
        const afterChildDetached = [];
        if (detachedByAnchor.size) {
          for (let k = i + 1; k < stop; k++) {
            const nk = visibleRows[k].key;
            const list = detachedByAnchor.get(nk);
            if (!list) continue;
            if (childPhase.opening) {
              const inside = [];
              for (let m = 0; m < list.length; m++) {
                if (list[m][0].startsWith(childPrefix)) inside.push(list[m]);
                else afterChildDetached.push(list[m][1]);
              }
              if (inside.length) detachedByAnchor.set(nk, inside);
              else detachedByAnchor.delete(nk);
            } else {
              for (let m = 0; m < list.length; m++) afterChildDetached.push(list[m][1]);
              detachedByAnchor.delete(nk);
            }
          }
        }
        if (childPhase.opening) {
          if (stop > i + 1 || (childPhase.prevGhosts?.length && (childPhase.fromHeight ?? 0) >= MIN_VIRTUAL_HEIGHT)) {
            const sub = stop > i + 1 ? collectRange(i + 1, stop) : [];
            const composed = composeOpeningSlots(sub, childPhase, now, true);
            for (let k = 0; k < composed.length; k++) {
              if (composed[k].row && !composed[k].detachedGhost) seen.add(slotSeenKey(composed[k]));
              out.push(composed[k]);
            }
          }
        } else if (childPhase.ghosts?.length) {
          const extent = disclosureExtent(childPhase, childPhase.fullHeight, now);
          const opacity = disclosureOpacity(childPhase, now);
          const clipped = clipSlots(childPhase.ghosts, extent, opacity);
          for (let k = 0; k < clipped.length; k++) {
            if (clipped[k].detachedGhost) out.push(clipped[k]);
            else pushUnique(out, clipped[k]);
          }
        }
        if (detachedByAnchor.has(row.key)) enqueueDetached(row.key);
        for (let m = 0; m < afterChildDetached.length; m++) pendingDetached.push(afterChildDetached[m]);
        i = stop - 1;
      }
      return out;
    };
    if (parentIdx >= 0) {
      const sub = [];
      enqueueDetached(path);
      const collected = collectRange(parentIdx + 1, stop);
      for (let k = 0; k < collected.length; k++) sub.push(collected[k]);
      flushAllPending(sub);
      if (effects?.size) {
        const collectDisplaced = (lo, hi) => {
          for (let i = lo; i < hi; i++) {
            if (!visibleRows[i].key.startsWith(prefix)) continue;
            let j = i + 1;
            while (j < hi && visibleRows[j].key.startsWith(prefix)) j++;
            const span = collectRange(i, j);
            for (let k = 0; k < span.length; k++) sub.push(span[k]);
            i = j - 1;
          }
        };
        collectDisplaced(0, parentIdx);
        collectDisplaced(stop, visibleRows.length);
      }
      for (const anchor of [...detachedByAnchor.keys()]) {
        enqueueDetached(anchor);
        flushAllPending(sub);
      }
      const selfPhase = this.disclosures?.get(path);
      if (selfPhase?.opening && (includeSelfOpening || selfPhase.prevGhosts?.length)) {
        return composeOpeningSlots(sub, selfPhase, now, true);
      }
      return sub;
    }
    const fallback = [];
    for (const row of this.treeMotion?.rows?.values() ?? []) {
      if (row.key.startsWith(prefix)) {
        const fx = effects?.get(row.key);
        const h = Math.max(MIN_VIRTUAL_HEIGHT, rowEffectHeight(row, fx, prevHeights, null, now, reduced));
        const op = rowEffectOpacity(fx, now);
        pushUnique(fallback, { row, live: fx?.kind !== "remove", height: h, innerHeight: h, opacity: op, clipped: h < ROW_PITCH });
      }
    }
    for (const anchor of [...detachedByAnchor.keys()]) {
      enqueueDetached(anchor);
      flushAllPending(fallback);
    }
    return fallback;
  },

  beginFolderDisclosure(path, opening) {
    this.disclosures ??= new Map();
    const now = Date.now();
    const previous = this.disclosures.get(path);
    previous?.timer?.cancel();
    const prefix = path + "/";
    let prevExtent;
    let prevFullH = 0;
    let prevOpacity = opening ? 0 : 1;
    if (previous) {
      prevOpacity = disclosureOpacity(previous, now);
      if (!previous.opening) {
        prevFullH = previous.fullHeight ?? 0;
        prevExtent = disclosureExtent(previous, prevFullH, now);
      } else {
        prevFullH = previous.lastFullHeight ?? 0;
        if (prevFullH <= 0 && previous.mounted && !previous.prevGhosts?.length) {
          const snap = this.snapshotSubtree(path, now);
          for (let i = 0; i < snap.length; i++) prevFullH += snap[i].height;
        }
        prevExtent = (prevFullH > 0 || (previous.fromHeight ?? 0) > 0)
          ? disclosureExtent(previous, prevFullH, now)
          : 0;
      }
    }
    const prevParent = previous?.reattachedParent ? reattachedParentMetrics(previous, now) : null;
    const carryParent = Boolean(prevParent && prevParent.remaining > 0);
    // Coalesced unmounted reversal back to the starting state: drop without snapping.
    const unchangedSnapshotSource = Boolean(
      previous
      && !previous.clippedSnapshot
      && !carryParent
      && previous.listingVersion === this.listingVersion
      && previous.showHidden === this.showHidden,
    );
    if (previous && !previous.mounted && !carryParent) {
      const atClosed = !opening && (prevExtent ?? 0) < MIN_VIRTUAL_HEIGHT;
      const atOpen = opening && prevFullH > 0 && Math.abs((prevExtent ?? 0) - prevFullH) < 1e-3 && unchangedSnapshotSource;
      if (atClosed || atOpen) {
        if (!opening) {
          for (const [childKey, childPhase] of this.disclosures) {
            if ((childPhase.folderPath ?? childKey).startsWith(prefix)) {
              childPhase.timer?.cancel();
              this.disclosures.delete(childKey);
            }
          }
        }
        this.disclosures.delete(path);
        this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
        return;
      }
    }
    let ghosts = [];
    let groupedKeys = null;
    let fullHeight = 0;
    const hadNested = !opening && this.hasNestedDisclosureUnder(prefix);
    let hadDescendantHeightFx = false;
    if (!opening) {
      ghosts = this.snapshotSubtree(path, now, { includeSelfOpening: true });
      if (!ghosts.length && previous?.prevGhosts?.length && (prevExtent ?? 0) >= MIN_VIRTUAL_HEIGHT) {
        ghosts = previous.prevGhosts;
        groupedKeys = previous.prevGroupedKeys ? new Set(previous.prevGroupedKeys) : new Set(ghosts.map(g => g.row.key));
        fullHeight = previous.prevFullHeight ?? 0;
      } else {
        groupedKeys = new Set();
        for (const row of this.treeMotion?.rows?.values() ?? []) {
          if (row.key.startsWith(prefix)) groupedKeys.add(row.key);
        }
        for (const row of this.treeRowCache?.visibleRows ?? []) {
          if (row.key.startsWith(prefix)) groupedKeys.add(row.key);
        }
        for (const g of ghosts) if (g.row) groupedKeys.add(g.row.key);
      }
      for (const [key, fx] of this.treeMotion?.effects ?? []) {
        if (!key.startsWith(prefix)) continue;
        groupedKeys.add(key);
        if (fx.kind === "remove" || (fx.resizing && fx.kind !== "change") || fx.collapse) {
          hadDescendantHeightFx = true;
        }
      }
      for (const [childKey, childPhase] of this.disclosures) {
        if (!(childPhase.folderPath ?? childKey).startsWith(prefix)) continue;
        for (const key of childPhase.groupedKeys ?? []) groupedKeys.add(key);
        childPhase.timer?.cancel();
        this.disclosures.delete(childKey);
      }
      if (!fullHeight) for (let i = 0; i < ghosts.length; i++) fullHeight += ghosts[i].height;
    } else if (!previous || (!previous.opening && !previous.ghosts?.length)) {
      this.detachPendingRemovalsUnder(path, now);
    }
    this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
    const wasMounted = Boolean(previous?.mounted);
    const startHeight = opening
      ? (previous ? (prevExtent ?? 0) : 0)
      : fullHeight;
    const alreadyAtTarget = wasMounted && !carryParent && (
      opening
        ? (previous.opening === false && previous.fullHeight > 0 && Math.abs(startHeight - previous.fullHeight) < 1e-3 && unchangedSnapshotSource)
        : startHeight < MIN_VIRTUAL_HEIGHT
    );
    const seed = !wasMounted && !carryParent;
    const childMs = opening ? ENTER_MS : EXIT_MS;
    const ms = carryParent ? Math.max(childMs, prevParent.remaining) : childMs;
    const displayedPrevGhosts = opening && previous?.ghosts?.length
      ? (startHeight >= MIN_VIRTUAL_HEIGHT ? clipSlots(previous.ghosts, startHeight, prevOpacity) : [])
      : null;
    const phase = {
      folderPath: path,
      opening,
      reattachedParent: carryParent,
      parentFromHeight: carryParent ? prevParent.height : undefined,
      parentFromOpacity: carryParent ? prevParent.opacity : undefined,
      parentAt: carryParent ? now : undefined,
      parentDuration: carryParent ? prevParent.remaining : undefined,
      childDuration: !opening && carryParent ? childMs : undefined,
      ghosts,
      groupedKeys,
      fullHeight,
      lastFullHeight: 0,
      clippedSnapshot: !opening && (hadNested || hadDescendantHeightFx || Boolean(previous)),
      listingVersion: this.listingVersion,
      showHidden: this.showHidden,
      prevGhosts: displayedPrevGhosts?.length ? displayedPrevGhosts : null,
      prevGroupedKeys: opening && previous?.groupedKeys ? previous.groupedKeys : null,
      prevFullHeight: opening ? (previous?.fullHeight ?? 0) : 0,
      seed,
      fromHeight: startHeight,
      fromOpacity: opening ? prevOpacity : 1,
      at: seed ? undefined : now,
      duration: alreadyAtTarget ? 0 : ms,
      mounted: wasMounted || carryParent,
      scope: this.key,
      serial: this.disclosureSerial,
    };
    this.disclosures.set(path, phase);
  },

  hasNestedDisclosureUnder(prefix) {
    if (!this.disclosures?.size) return false;
    for (const [mapKey, phase] of this.disclosures) {
      if ((phase.folderPath ?? mapKey).startsWith(prefix)) return true;
    }
    return false;
  },

  disclosureKeys(rows, model, key) {
    if (!this.disclosures?.size) return;
    const grouped = new Set();
    const parents = new Set();
    const rowKeys = new Set();
    for (let i = 0; i < rows.length; i++) {
      rowKeys.add(rows[i].key);
      if (rows[i].entry.dir) parents.add(rows[i].key);
    }
    for (const [mapKey, phase] of this.disclosures) {
      const path = phase.folderPath ?? mapKey;
      const prefix = path + "/";
      if (phase.scope !== key) {
        phase.timer?.cancel();
        this.disclosures.delete(mapKey);
        continue;
      }
      if (phase.detached && phase.replacedByFile && !rowKeys.has(path)) {
        phase.replacedByFile = false;
        phase.detachReason = "removed";
        if (phase.consumedGrouped) {
          phase.groupedKeys = new Set([path]);
          phase.consumedGrouped = false;
        }
      }
      if (!phase.opening && !hasDetachedContent(phase) && !phase.reattachedParent && !phase.replacedByFile) {
        if (!phase.consumedGrouped) {
          for (const k of phase.groupedKeys ?? []) grouped.add(k);
          for (const k of this.treeMotion?.effects?.keys() ?? []) {
            if (k.startsWith(prefix) || (phase.detached && k === path)) grouped.add(k);
          }
        }
        phase.timer?.cancel();
        this.disclosures.delete(mapKey);
        continue;
      }
      if (!phase.detached && !(phase.replacedByFile ? rowKeys.has(path) : parents.has(path))) {
        phase.timer?.cancel();
        this.disclosures.delete(mapKey);
        continue;
      }
      if (!phase.opening) {
        if (phase.detached && phase.detachReason === "removed") {
          if (!phase.consumedGrouped) {
            if (phase.groupedKeys) {
              for (const k of phase.groupedKeys) if (!rowKeys.has(k)) grouped.add(k);
            } else {
              for (const slot of phase.ghosts) if (slot.row && !rowKeys.has(slot.row.key)) grouped.add(slot.row.key);
            }
            for (const k of this.treeMotion?.effects?.keys() ?? []) {
              if ((k === path || k.startsWith(prefix)) && !rowKeys.has(k)) grouped.add(k);
            }
            phase.consumedGrouped = true;
          }
          continue;
        }
        if (phase.detached && phase.replacedByFile) {
          if (!phase.consumedGrouped) {
            if (phase.groupedKeys) for (const k of phase.groupedKeys) grouped.add(k);
            else for (const slot of phase.ghosts) if (slot.row) grouped.add(slot.row.key);
            for (const k of this.treeMotion?.effects?.keys() ?? []) {
              if (k === path || k.startsWith(prefix)) grouped.add(k);
            }
            phase.consumedGrouped = true;
          } else {
            grouped.add(path);
          }
          continue;
        }
        if (phase.detached && !phase.replacedByFile && rowKeys.has(path)) phase.groupedKeys?.delete(path);
        if (phase.groupedKeys) for (const k of phase.groupedKeys) grouped.add(k);
        else for (const slot of phase.ghosts) if (slot.row) grouped.add(slot.row.key);
        if (phase.reattachedParent) grouped.add(path);
        for (const k of this.treeMotion?.effects?.keys() ?? []) {
          if (k.startsWith(prefix) || (phase.reattachedParent && k === path)) grouped.add(k);
        }
        continue;
      }
      if (phase.reattachedParent) grouped.add(path);
      if (phase.prevGroupedKeys) {
        for (const k of phase.prevGroupedKeys) grouped.add(k);
      }
      let count = 0;
      for (let i = 0; i < rows.length; i++) if (rows[i].key.startsWith(prefix)) {
        grouped.add(rows[i].key);
        count++;
      }
      if (!count && !phase.prevGhosts?.length && !phase.reattachedParent && model.entries.has(path)) {
        phase.timer?.cancel();
        this.disclosures.delete(mapKey);
      }
    }
    return grouped;
  },

  hasTreeHeightMotion(previous, now = Date.now()) {
    if (this.disclosures?.size) {
      for (const phase of this.disclosures.values()) {
        const duration = phase.duration ?? (phase.opening ? ENTER_MS : EXIT_MS);
        if (!phase.mounted || phase.seed || duration <= 0 || now >= phase.at + duration) continue;
        // Replacements and detached runs can move several independent edges at once.
        if (previous === undefined || phase.detached || phase.reattachedParent || phase.prevGhosts?.length || phase.replacedByFile) return true;
        const height = phase.opening ? phase.lastFullHeight : phase.fullHeight;
        if (heightChanged(Math.max(ROW_PITCH, height) * this.disclosures.size, phase.at,
          duration, !phase.opening, previous, now)) return true;
      }
    }
    const effects = this.treeMotion?.effects;
    for (const fx of effects?.values() ?? []) {
      if (!fx.collapse && (!fx.resizing || fx.kind === "change" || fx.start)) continue;
      const exiting = fx.kind === "remove";
      const at = fx.collapse ? fx.until - EXIT_MS : fx.at;
      const duration = exiting ? EXIT_MS : ENTER_MS;
      if (now >= (fx.until ?? at + duration)) continue;
      if (previous === undefined || heightChanged(ROW_PITCH * effects.size, at, duration, exiting, previous, now)) return true;
    }
    return false;
  },

  startTreeFrames(cx) {
    if (this.isClosed || this.treeClosed || this.treeFrames || reduceMotion() || checking()) return;
    const session = this.treeSession;
    let previous = Date.now();
    const frames = this.treeFrames = cx.timer.every(8, c => {
      if (this.treeFrames !== frames) return;
      if (!this.isClosed && !this.treeClosed && this.treeSession === session && !reduceMotion() && !checking()) {
        const now = Date.now();
        // Reversals start immediately, even if their replacement layout prime never arrives.
        let settled = false;
        for (const [key, phase] of this.disclosures ?? []) {
          if (phase.timer || phase.seed || phase.at === undefined || phase.scope !== this.key) continue;
          if (now < phase.at + (phase.duration ?? (phase.opening ? ENTER_MS : EXIT_MS))) continue;
          this.disclosures.delete(key);
          settled = true;
        }
        const changed = now !== previous && this.hasTreeHeightMotion(previous, now);
        if (changed || settled) {
          previous = now;
          c.notify();
        }
        if (changed || this.hasTreeHeightMotion(undefined, now)) return;
      }
      frames.cancel();
      this.treeFrames = null;
    });
  },

  buildVirtualTree(cache, { topInset, bottomInset, truncated, reduced, displayed }) {
    const { visibleRows } = cache;
    const effects = this.treeMotion?.effects;
    const effectsSize = effects?.size ?? 0;
    const hasEffects = effectsSize > 0;
    let hasHeightFx = false, hasCollapsingFx = false;
    let collapsingCount = 0, resizingAddCount = 0, resizingRemoveCount = 0;
    if (!reduced && hasEffects) {
      for (const fx of effects.values()) {
        if (fx.resizing && fx.kind !== "change") {
          hasHeightFx = true;
          if (fx.kind === "remove") resizingRemoveCount++;
          else resizingAddCount++;
        }
        if (fx.collapse) {
          hasHeightFx = true;
          hasCollapsingFx = true;
          collapsingCount++;
        }
      }
    }
    let hasActiveDisclosure = false;
    if (this.disclosures?.size) {
      for (const [mapKey, phase] of this.disclosures) {
        const path = phase.folderPath ?? mapKey;
        if (phase.reattachedParent || phase.replacedByFile || (!phase.opening ? hasDetachedContent(phase) : (phase.mounted || displayed?.entries?.has(path)))) {
          hasActiveDisclosure = true;
          break;
        }
      }
    }
    const animating = hasActiveDisclosure || hasHeightFx;
    const cached = cache.virtual;
    if (!animating && cached
        && cached.topInset === topInset
        && cached.bottomInset === bottomInset
        && cached.truncated === truncated) {
      if (!hasEffects) this.treeRowHeights = null;
      return cached;
    }
    const rowsMap = this.treeMotion.rows;
    const lookupLive = (key) => {
      if (typeof key !== "string" || !key.startsWith("files-row-")) return null;
      const row = rowsMap?.get(key.slice(10));
      return row ? { kind: "row", row, live: true, height: ROW_PITCH, innerHeight: ROW_PITCH, opacity: 1, clipped: false } : null;
    };
    // Fast steady-state path: no active disclosures or RefreshRows effects.
    if (!animating && !hasEffects) {
      const hasTop = topInset > 0 ? 1 : 0;
      const hasTrunc = truncated ? 1 : 0;
      const hasBottom = bottomInset > 0 ? 1 : 0;
      const n = visibleRows.length;
      const count = hasTop + n + hasTrunc + hasBottom;
      const sizes = new Array(count).fill(ROW_PITCH);
      if (hasTop) sizes[0] = topInset;
      if (hasTrunc) sizes[hasTop + n] = TRUNCATED_ROW_HEIGHT;
      if (hasBottom) sizes[count - 1] = bottomInset;
      const totalHeight = topInset + n * ROW_PITCH + (hasTrunc ? TRUNCATED_ROW_HEIGHT : 0) + bottomInset;
      this.treeRowHeights = null;
      const built = {
        topInset, bottomInset, truncated,
        count, sizes, totalHeight,
        pendingDisclosures: [], hasHeightFx: false, hasCollapsingFx: false,
        keyAt(i) {
          if (hasTop && i === 0) return "files-spacer-top";
          const rowIdx = i - hasTop;
          if (rowIdx < n) return "files-row-" + visibleRows[rowIdx].key;
          if (hasTrunc && rowIdx === n) return "files-notice-truncated";
          return "files-spacer-bottom";
        },
        itemAt(i) {
          if (hasTop && i === 0) return { vkey: "files-spacer-top", kind: "spacer", height: topInset, innerHeight: topInset, opacity: 1, clipped: false, live: false };
          const rowIdx = i - hasTop;
          if (rowIdx < n) return { kind: "row", row: visibleRows[rowIdx], live: true, height: ROW_PITCH, innerHeight: ROW_PITCH, opacity: 1, clipped: false };
          if (hasTrunc && rowIdx === n) return { vkey: "files-notice-truncated", kind: "truncated", height: TRUNCATED_ROW_HEIGHT, innerHeight: TRUNCATED_ROW_HEIGHT, opacity: 1, clipped: false, live: false };
          return { vkey: "files-spacer-bottom", kind: "spacer", height: bottomInset, innerHeight: bottomInset, opacity: 1, clipped: false, live: false };
        },
        get: lookupLive,
      };
      cache.virtual = built;
      return built;
    }

    // Segment-planned dynamic/effect path: unaffected static spans are never scanned or reallocated on 16ms frames.
    const planKey = [topInset, bottomInset, truncated, reduced, this.disclosureSerial ?? 0,
      this.disclosures?.size ?? 0, this.treeMotion.token, collapsingCount, resizingAddCount, resizingRemoveCount, effectsSize];
    let plan = cache.animPlan;
    if (!plan || planKey.some((v, i) => v !== plan.key[i])) {
      const segments = [];
      let staticStart = -1;
      const flushStatic = (end) => {
        if (staticStart >= 0 && end > staticStart) segments.push({ kind: "static", start: staticStart, end });
        staticStart = -1;
      };
      const detachedByAnchor = new Map();
      const nestedDetachedByAnchor = new Map();
      const replacedByPath = new Map();
      if (hasActiveDisclosure) {
        let visibleIdxByKey = null;
        let activeDirSet = null;
        const getVisibleIdxByKey = () => {
          if (!visibleIdxByKey) {
            visibleIdxByKey = new Map();
            for (let k = 0; k < visibleRows.length; k++) visibleIdxByKey.set(visibleRows[k].key, k);
          }
          return visibleIdxByKey;
        };
        const getActiveDirSet = () => {
          if (!activeDirSet) {
            activeDirSet = new Set();
            for (const [f, p] of this.disclosures) if (!p.detached) activeDirSet.add(p.folderPath ?? f);
          }
          return activeDirSet;
        };
        for (const [folder, phase] of this.disclosures) {
          if (phase.replacedByFile) {
            replacedByPath.set(phase.folderPath ?? folder, [folder, phase]);
          }
          if (!phase.detached || !hasDetachedContent(phase)) continue;
          const anchor = resolveDetachedAnchor(phase, phase.folderPath ?? folder, visibleRows, getVisibleIdxByKey(), getActiveDirSet(), null);
          let list = detachedByAnchor.get(anchor);
          if (!list) { list = []; detachedByAnchor.set(anchor, list); }
          list.push([folder, phase]);
        }
        for (const [anchor, list] of detachedByAnchor) {
          sortDetachedEntries(anchor, list, item => item[1].folderPath ?? item[0], item => item[1]);
        }
      }
      const pendingDetached = [];
      const enqueueDetached = (anchorKey) => {
        const list = detachedByAnchor.get(anchorKey);
        if (!list) return;
        for (let k = 0; k < list.length; k++) pendingDetached.push(list[k]);
        detachedByAnchor.delete(anchorKey);
      };
      const shouldFlushDetachedBefore = (entry, row) => {
        const rowOrd = entry[1].prevOrder?.get(row.key);
        return rowOrd !== undefined && (entry[1].anchorOrder ?? 0) < rowOrd;
      };
      const flushPendingBefore = (row, idx) => {
        if (!pendingDetached.length) return;
        const isRemove = hasEffects && effects.get(row.key)?.kind === "remove";
        if (!isRemove) {
          flushStatic(idx);
          while (pendingDetached.length) {
            const [folder, phase] = pendingDetached.shift();
            segments.push({ kind: "disclosure", folder, phase, parentRow: null, start: 0, stop: 0 });
          }
          return;
        }
        while (pendingDetached.length && shouldFlushDetachedBefore(pendingDetached[0], row)) {
          flushStatic(idx);
          const [folder, phase] = pendingDetached.shift();
          segments.push({ kind: "disclosure", folder, phase, parentRow: null, start: 0, stop: 0 });
        }
      };
      const flushAllPending = (endIdx) => {
        if (!pendingDetached.length) return;
        flushStatic(endIdx);
        while (pendingDetached.length) {
          const [folder, phase] = pendingDetached.shift();
          segments.push({ kind: "disclosure", folder, phase, parentRow: null, start: 0, stop: 0 });
        }
      };
      enqueueDetached(null);
      const n = visibleRows.length;
      for (let i = 0; i < n; i++) {
        const row = visibleRows[i];
        flushPendingBefore(row, i);
        const fx = hasEffects ? effects.get(row.key) : null;
        const fxCat = heightFxCategory(fx, reduced);
        const replacedEntry = hasActiveDisclosure && !row.entry.dir ? replacedByPath.get(row.key) : null;
        if (replacedEntry) {
          flushStatic(i);
          segments.push({ kind: "replaced-file", folder: replacedEntry[0], phase: replacedEntry[1], row });
          if (detachedByAnchor.has(row.key)) enqueueDetached(row.key);
          continue;
        }
        const phase = hasActiveDisclosure && row.entry.dir ? this.disclosures.get(row.key) : null;
        if (phase && !phase.detached) {
          let stop = i + 1;
          const phasePrefix = row.key + "/";
          while (stop < n && visibleRows[stop].depth > row.depth && visibleRows[stop].key.startsWith(phasePrefix)) stop++;
          let hasNestedDetached = false;
          const afterSubtreeDetached = [];
          if (detachedByAnchor.size) {
            for (let k = i + 1; k < stop; k++) {
              const nk = visibleRows[k].key;
              const list = detachedByAnchor.get(nk);
              if (!list) continue;
              if (phase.opening) {
                const inside = [];
                for (let m = 0; m < list.length; m++) {
                  const [df, dp] = list[m];
                  if ((dp.folderPath ?? df).startsWith(phasePrefix)) inside.push(list[m]);
                  else afterSubtreeDetached.push(list[m]);
                }
                if (inside.length) {
                  nestedDetachedByAnchor.set(nk, inside);
                  hasNestedDetached = true;
                }
              } else {
                for (let m = 0; m < list.length; m++) afterSubtreeDetached.push(list[m]);
              }
              detachedByAnchor.delete(nk);
            }
          }
          const hasWork = Boolean(phase.reattachedParent) || (phase.opening
            ? (stop > i + 1 || hasNestedDetached || Boolean(phase.prevGhosts?.length && (phase.fromHeight ?? 0) >= MIN_VIRTUAL_HEIGHT))
            : phase.ghosts.length > 0);
          if (phase.reattachedParent) {
            flushStatic(i);
            segments.push({ kind: "disclosure", folder: row.key, phase, parentRow: row, start: i + 1, stop });
          } else {
            if (fxCat) {
              flushStatic(i);
              segments.push({ kind: "fx-run", rows: [row], category: fxCat });
            } else {
              if (staticStart < 0) staticStart = i;
              flushStatic(i + 1);
            }
            if (hasWork) {
              segments.push({ kind: "disclosure", folder: row.key, phase, parentRow: null, start: i + 1, stop });
            }
          }
          if (detachedByAnchor.has(row.key)) enqueueDetached(row.key);
          for (let m = 0; m < afterSubtreeDetached.length; m++) pendingDetached.push(afterSubtreeDetached[m]);
          i = stop - 1;
          continue;
        }
        if (fxCat) {
          flushStatic(i);
          const runRows = [row];
          let j = i + 1;
          while (j < n) {
            const nextRow = visibleRows[j];
            if (hasActiveDisclosure && (nextRow.entry.dir ? this.disclosures.has(nextRow.key) : replacedByPath.has(nextRow.key))) break;
            if (detachedByAnchor.has(visibleRows[j - 1].key)) break;
            if (pendingDetached.length && shouldFlushDetachedBefore(pendingDetached[0], nextRow)) break;
            const nextCat = heightFxCategory(hasEffects ? effects.get(nextRow.key) : null, reduced);
            if (nextCat !== fxCat) break;
            runRows.push(nextRow);
            j++;
          }
          segments.push({
            kind: "fx-run",
            rows: runRows,
            category: fxCat,
          });
          if (detachedByAnchor.has(runRows.at(-1).key)) enqueueDetached(runRows.at(-1).key);
          i = j - 1;
          continue;
        }
        if (staticStart < 0) staticStart = i;
        if (detachedByAnchor.has(row.key)) {
          flushStatic(i + 1);
          enqueueDetached(row.key);
        }
      }
      flushStatic(n);
      flushAllPending(n);
      for (const list of detachedByAnchor.values()) {
        for (let k = 0; k < list.length; k++) {
          segments.push({ kind: "disclosure", folder: list[k][0], phase: list[k][1], parentRow: null, start: 0, stop: 0 });
        }
      }
      plan = cache.animPlan = { key: planKey, segments, staticSlots: new Array(n), replacedByPath, nestedDetachedByAnchor };
    }

    const now = animating ? Date.now() : 0;
    const prevHeights = this.treeRowHeights;
    const nextHeights = (!reduced && hasEffects) ? new Map() : null;
    if (nextHeights) {
      for (const [k, fx] of effects) {
        if (fx.kind === "remove" && !fx.resizing && !fx.collapse) nextHeights.set(k, ROW_PITCH);
      }
    }
    const pendingDisclosures = [];
    const queuedDisclosures = new Set();
    const enqueuePendingDisclosure = (folder, phase) => {
      if (phase.timer || checking() || queuedDisclosures.has(phase)) return;
      queuedDisclosures.add(phase);
      pendingDisclosures.push([folder, phase]);
    };
    const runs = [];
    const nonPitch = [];
    let totalCount = 0;
    let totalHeight = 0;

    const maxRowHeight = TOTAL_ROWS * ROW_PITCH;
    let rowHeight = 0;
    let clippedByCap = false;
    const pushSpecial = (slot) => {
      runs.push({ kind: "items", items: [slot], offset: totalCount, count: 1 });
      if (slot.height !== ROW_PITCH) nonPitch.push([totalCount, slot.height]);
      totalCount += 1;
      totalHeight += slot.height;
    };
    const pushItemsRun = (items, alreadyCapped = false) => {
      if (!items.length) return;
      let emitted = items;
      if (!alreadyCapped) {
        const rem = maxRowHeight - rowHeight;
        if (rem < MIN_VIRTUAL_HEIGHT) { clippedByCap = true; return; }
        let runH = 0;
        for (let k = 0; k < items.length; k++) runH += items[k].height;
        if (runH > rem + 1e-6) {
          clippedByCap = true;
          emitted = clipSlots(items, rem, 1);
          if (!emitted.length) return;
        }
      }
      runs.push({ kind: "items", items: emitted, offset: totalCount, count: emitted.length });
      for (let k = 0; k < emitted.length; k++) {
        const h = emitted[k].height;
        if (h !== ROW_PITCH) nonPitch.push([totalCount + k, h]);
        totalHeight += h;
        rowHeight += h;
      }
      totalCount += emitted.length;
    };
    const pushStaticRun = (start, len) => {
      if (len <= 0) return;
      const rem = maxRowHeight - rowHeight;
      if (rem < MIN_VIRTUAL_HEIGHT) { clippedByCap = true; return; }
      const runH = len * ROW_PITCH;
      if (runH <= rem + 1e-6) {
        runs.push({ kind: "static", start, offset: totalCount, count: len });
        totalCount += len;
        totalHeight += runH;
        rowHeight += runH;
        return;
      }
      clippedByCap = true;
      const full = Math.floor(rem / ROW_PITCH);
      if (full > 0) {
        const fullH = full * ROW_PITCH;
        runs.push({ kind: "static", start, offset: totalCount, count: full });
        totalCount += full;
        totalHeight += fullH;
        rowHeight += fullH;
      }
      const tailRem = maxRowHeight - rowHeight;
      if (tailRem >= MIN_VIRTUAL_HEIGHT && full < len) {
        const base = getStaticSlot(plan, visibleRows, start + full, effects);
        pushItemsRun([{ ...base, height: tailRem, clipped: true }], true);
      }
    };
    const makeRowSlot = (row) => {
      const fx = hasEffects ? effects.get(row.key) : null;
      const live = fx?.kind !== "remove";
      const h = Math.max(MIN_VIRTUAL_HEIGHT, rowEffectHeight(row, fx, prevHeights, nextHeights, now, reduced));
      return {
        vkey: (live ? "files-row-" : "files-departing-") + row.key,
        kind: "row",
        row,
        live,
        height: h,
        innerHeight: h,
        opacity: 1,
        clipped: false,
      };
    };
    const collectSubtreeSlots = (start, end) => {
      const slots = [];
      const replacedByPath = plan.replacedByPath;
      const nestedDetached = plan.nestedDetachedByAnchor;
      const pendingNested = [];
      const emitNestedDetached = (entry) => {
        const [df, dp] = entry;
        dp.mounted = true;
        enqueuePendingDisclosure(df, dp);
        const revealed = dp.fxRuns?.length
          ? evalDetachedRemovalRuns(dp, now, false)
          : clipSlots(dp.ghosts, disclosureExtent(dp, dp.fullHeight, now), disclosureOpacity(dp, now), dp.serial);
        for (let m = 0; m < revealed.length; m++) slots.push(revealed[m]);
      };
      const enqueueNested = (anchorKey) => {
        const list = nestedDetached?.get(anchorKey);
        if (!list) return;
        for (let k = 0; k < list.length; k++) pendingNested.push(list[k]);
      };
      const shouldFlushNestedBefore = (entry, row) => {
        const rowOrd = entry[1].prevOrder?.get(row.key);
        return rowOrd !== undefined && (entry[1].anchorOrder ?? 0) < rowOrd;
      };
      const flushNestedBefore = (row) => {
        if (!pendingNested.length) return;
        const isRemove = hasEffects && effects.get(row.key)?.kind === "remove";
        if (!isRemove) {
          while (pendingNested.length) emitNestedDetached(pendingNested.shift());
          return;
        }
        while (pendingNested.length && shouldFlushNestedBefore(pendingNested[0], row)) {
          emitNestedDetached(pendingNested.shift());
        }
      };
      for (let i = start; i < end; i++) {
        const row = visibleRows[i];
        flushNestedBefore(row);
        const replacedEntry = hasActiveDisclosure && !row.entry.dir ? replacedByPath.get(row.key) : null;
        if (replacedEntry) {
          const [repFolder, repPhase] = replacedEntry;
          repPhase.mounted = true;
          enqueuePendingDisclosure(repFolder, repPhase);
          const repSlot = incomingReplacedFileSlot(row, repPhase, now, false);
          if (repSlot) slots.push(repSlot);
          if (nestedDetached?.has(row.key)) enqueueNested(row.key);
          continue;
        }
        const phase = hasActiveDisclosure && row.entry.dir ? this.disclosures.get(row.key) : null;
        const fxCat = !phase && hasEffects ? heightFxCategory(effects.get(row.key), reduced) : null;
        if (fxCat) {
          let j = i + 1;
          while (j < end && !(hasActiveDisclosure && (visibleRows[j].entry.dir ? this.disclosures.has(visibleRows[j].key) : replacedByPath.has(visibleRows[j].key)))
              && !(nestedDetached?.has(visibleRows[j - 1].key))
              && !(pendingNested.length && shouldFlushNestedBefore(pendingNested[0], visibleRows[j]))
              && heightFxCategory(effects.get(visibleRows[j].key), reduced) === fxCat) {
            j++;
          }
          const emitted = emitFxRun(visibleRows.slice(i, j), fxCat, effects, prevHeights, nextHeights, now, reduced, false);
          for (let k = 0; k < emitted.length; k++) slots.push(emitted[k]);
          if (nestedDetached?.has(visibleRows[j - 1].key)) enqueueNested(visibleRows[j - 1].key);
          i = j - 1;
          continue;
        }
        if (phase?.reattachedParent) {
          const pSlot = reattachedParentSlot(row, phase, now, false);
          if (pSlot) slots.push(pSlot);
        } else {
          const selfCat = hasEffects ? heightFxCategory(effects.get(row.key), reduced) : null;
          if (selfCat) {
            const emitted = emitFxRun([row], selfCat, effects, prevHeights, nextHeights, now, reduced, false);
            for (let k = 0; k < emitted.length; k++) slots.push(emitted[k]);
          } else {
            slots.push(makeRowSlot(row));
          }
        }
        if (!phase || phase.detached) {
          if (nestedDetached?.has(row.key)) enqueueNested(row.key);
          continue;
        }
        let stop = i + 1;
        const childPrefix = row.key + "/";
        while (stop < end && visibleRows[stop].depth > row.depth && visibleRows[stop].key.startsWith(childPrefix)) stop++;
        if (phase.reattachedParent) {
          phase.mounted = true;
          enqueuePendingDisclosure(row.key, phase);
        }
        if (phase.opening) {
          if (stop > i + 1 || (phase.prevGhosts?.length && (phase.fromHeight ?? 0) >= MIN_VIRTUAL_HEIGHT)) {
            phase.mounted = true;
            enqueuePendingDisclosure(row.key, phase);
            const sub = stop > i + 1 ? collectSubtreeSlots(i + 1, stop) : [];
            const revealed = composeOpeningSlots(sub, phase, now, false);
            for (let k = 0; k < revealed.length; k++) slots.push(revealed[k]);
          }
        } else if (phase.ghosts.length) {
          phase.mounted = true;
          enqueuePendingDisclosure(row.key, phase);
          const extent = disclosureExtent(phase, phase.fullHeight, now);
          const opacity = disclosureOpacity(phase, now);
          const revealed = clipSlots(phase.ghosts, extent, opacity, phase.serial);
          for (let k = 0; k < revealed.length; k++) slots.push(revealed[k]);
        }
        if (nestedDetached?.has(row.key)) enqueueNested(row.key);
        i = stop - 1;
      }
      while (pendingNested.length) emitNestedDetached(pendingNested.shift());
      return slots;
    };

    if (topInset > 0) {
      pushSpecial({ vkey: "files-spacer-top", kind: "spacer", height: topInset, innerHeight: topInset, opacity: 1, clipped: false, live: false });
    }
    const segs = plan.segments;
    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s];
      if (seg.kind === "static") {
        pushStaticRun(seg.start, seg.end - seg.start);
      } else if (seg.kind === "replaced-file") {
        const { folder, phase, row } = seg;
        phase.mounted = true;
        enqueuePendingDisclosure(folder, phase);
        const repSlot = incomingReplacedFileSlot(row, phase, now, false);
        if (repSlot) pushItemsRun([repSlot]);
      } else if (seg.kind === "disclosure") {
        const { folder, phase, parentRow, start, stop } = seg;
        phase.mounted = true;
        enqueuePendingDisclosure(folder, phase);
        if (parentRow) {
          const pSlot = reattachedParentSlot(parentRow, phase, now, false);
          if (pSlot) pushItemsRun([pSlot]);
        }
        if (phase.opening) {
          if (stop > start || (phase.prevGhosts?.length && (phase.fromHeight ?? 0) >= MIN_VIRTUAL_HEIGHT)) {
            const sub = stop > start ? collectSubtreeSlots(start, stop) : [];
            pushItemsRun(composeOpeningSlots(sub, phase, now, false));
          }
        } else if (phase.fxRuns?.length) {
          pushItemsRun(evalDetachedRemovalRuns(phase, now, false));
        } else if (phase.ghosts.length) {
          const extent = disclosureExtent(phase, phase.fullHeight, now);
          const opacity = disclosureOpacity(phase, now);
          pushItemsRun(clipSlots(phase.ghosts, extent, opacity, phase.serial));
        }
      } else if (seg.kind === "fx-run") {
        pushItemsRun(emitFxRun(seg.rows, seg.category, effects, prevHeights, nextHeights, now, reduced, false));
      }
    }
    if (truncated || clippedByCap) {
      pushSpecial({ vkey: "files-notice-truncated", kind: "truncated", height: TRUNCATED_ROW_HEIGHT, innerHeight: TRUNCATED_ROW_HEIGHT, opacity: 1, clipped: false, live: false });
    }
    if (bottomInset > 0) {
      pushSpecial({ vkey: "files-spacer-bottom", kind: "spacer", height: bottomInset, innerHeight: bottomInset, opacity: 1, clipped: false, live: false });
    }

    const sizes = new Array(totalCount).fill(ROW_PITCH);
    for (let k = 0; k < nonPitch.length; k++) sizes[nonPitch[k][0]] = nonPitch[k][1];

    const resolveAt = (index) => {
      let lo = 0, hi = runs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const run = runs[mid];
        if (index < run.offset) hi = mid - 1;
        else if (index >= run.offset + run.count) lo = mid + 1;
        else {
          const local = index - run.offset;
          return run.kind === "static"
            ? getStaticSlot(plan, visibleRows, run.start + local, effects)
            : run.items[local];
        }
      }
      return null;
    };

    this.treeRowHeights = nextHeights;
    const built = {
      topInset, bottomInset, truncated,
      count: totalCount, sizes, totalHeight,
      pendingDisclosures, hasHeightFx, hasCollapsingFx,
      keyAt(i) { return resolveAt(i).vkey; },
      itemAt(i) { return resolveAt(i); },
      get: lookupLive,
    };
    cache.virtual = animating ? null : built;
    return built;
  },

  detachDisclosure(path, phase, now, visibleRows, effects, nextShow, isLeaving, prevOrder = null, replacedByFile = false, detachReason = "removed") {
    const prefix = path + "/";
    const rowIdx = visibleRows.findIndex(r => r.key === path);
    const parentRow = rowIdx >= 0 ? visibleRows[rowIdx] : this.treeMotion?.rows?.get(path);
    if (!parentRow) return;
    let parentSlot = null;
    if (phase.reattachedParent) {
      parentSlot = reattachedParentSlot(parentRow, phase, now, true);
    } else {
      const parentFx = effects?.get(path);
      const parentH = Math.max(MIN_VIRTUAL_HEIGHT, rowEffectHeight(parentRow, parentFx, this.treeRowHeights, null, now, false));
      parentSlot = { row: parentRow, height: parentH, innerHeight: parentH, opacity: rowEffectOpacity(parentFx, now), clipped: parentH < ROW_PITCH };
    }
    const subSlots = phase.opening
      ? this.snapshotSubtree(path, now, { includeSelfOpening: true })
      : clipSlots(phase.ghosts, disclosureExtent(phase, phase.fullHeight, now), disclosureOpacity(phase, now));
    const detachedGhosts = parentSlot ? [parentSlot, ...subSlots] : subSlots;
    let fullHeight = 0;
    for (let i = 0; i < detachedGhosts.length; i++) fullHeight += detachedGhosts[i].height;
    let anchorBeforeKey = null;
    for (let i = rowIdx - 1; i >= 0; i--) {
      if (!isLeaving(visibleRows[i].key)) { anchorBeforeKey = visibleRows[i].key; break; }
    }
    const groupedKeys = new Set([path]);
    for (const k of phase.groupedKeys ?? []) groupedKeys.add(k);
    for (const r of this.treeMotion?.rows?.values() ?? []) if (r.key.startsWith(prefix)) groupedKeys.add(r.key);
    for (const r of visibleRows) if (r.key.startsWith(prefix)) groupedKeys.add(r.key);
    for (const k of effects?.keys() ?? []) if (k === path || k.startsWith(prefix)) groupedKeys.add(k);
    for (const [childKey, childPhase] of this.disclosures) {
      const child = childPhase.folderPath ?? childKey;
      if (child.startsWith(prefix)) {
        groupedKeys.add(child);
        for (const k of childPhase.groupedKeys ?? []) groupedKeys.add(k);
        childPhase.timer?.cancel();
        this.disclosures.delete(childKey);
      } else if (childPhase.detached && childPhase.anchorBeforeKey === path) {
        childPhase.anchorBeforeKey = anchorBeforeKey;
        childPhase.anchorOrder = (rowIdx >= 0 ? rowIdx : Number.MAX_SAFE_INTEGER) + 0.5;
      }
    }
    phase.timer?.cancel();
    this.disclosures.delete(path);
    this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
    const finalReason = replacedByFile ? "replaced" : detachReason;
    const storeKey = finalReason === "hidden" ? path : `\0detached:${this.disclosureSerial}:${path}`;
    this.disclosures.set(storeKey, {
      folderPath: path,
      opening: false,
      detached: true,
      detachReason: finalReason,
      replacedByFile,
      consumedGrouped: false,
      anchorBeforeKey,
      anchorOrder: rowIdx >= 0 ? rowIdx : Number.MAX_SAFE_INTEGER,
      prevOrder,
      ghosts: detachedGhosts,
      groupedKeys,
      fullHeight,
      lastFullHeight: 0,
      clippedSnapshot: true,
      listingVersion: this.listingVersion,
      showHidden: nextShow,
      prevGhosts: null,
      prevGroupedKeys: null,
      prevFullHeight: 0,
      seed: false,
      fromHeight: fullHeight,
      fromOpacity: 1,
      at: now,
      duration: EXIT_MS,
      mounted: true,
      scope: this.key,
      serial: this.disclosureSerial,
    });
  },

  detachPendingRemovalsUnder(path, now) {
    const effects = this.treeMotion?.effects;
    if (!effects?.size || reduceMotion()) return;
    const prefix = path + "/";
    let hasRemove = false;
    for (const [k, fx] of effects) {
      if (fx.kind === "remove" && k.startsWith(prefix)) { hasRemove = true; break; }
    }
    if (!hasRemove) return;
    const visibleRows = this.treeRowCache?.visibleRows ?? [];
    const prevHeights = this.treeRowHeights;
    const fxRuns = [];
    const groupedKeys = new Set();
    let maxDeadline = now;
    for (let i = 0; i < visibleRows.length; i++) {
      const row = visibleRows[i];
      if (!row.key.startsWith(prefix)) continue;
      const fx = effects.get(row.key);
      if (!fx || fx.kind !== "remove") continue;
      groupedKeys.add(row.key);
      if (fx.resizing) {
        const startAt = fx.start ? now : (fx.at ?? now);
        const endUntil = fx.start ? now + EXIT_MS : (fx.until ?? startAt + EXIT_MS);
        if (endUntil <= now) continue;
        const fromH = fx.fromHeight ?? prevHeights?.get(row.key) ?? ROW_PITCH;
        if (endUntil > maxDeadline) maxDeadline = endUntil;
        const last = fxRuns.length ? fxRuns[fxRuns.length - 1] : null;
        if (last && last.mode === "resize" && last.startAt === startAt && last.endUntil === endUntil) {
          last.rows.push(row);
          last.fromHeights.push(fromH);
        } else {
          fxRuns.push({ mode: "resize", rows: [row], fromHeights: [fromH], startAt, endUntil });
        }
      } else {
        let fadeAt, fadeUntil, collapseAt, collapseUntil;
        if (fx.collapse) {
          collapseUntil = fx.until ?? (now + EXIT_MS);
          collapseAt = collapseUntil - EXIT_MS;
          fadeUntil = collapseAt;
          fadeAt = collapseAt - CONTENT_FADE_MS;
        } else if (fx.start) {
          fadeAt = now;
          fadeUntil = now + CONTENT_FADE_MS;
          collapseAt = fadeUntil;
          collapseUntil = fadeUntil + EXIT_MS;
        } else {
          fadeAt = fx.at ?? now;
          fadeUntil = fx.until ?? (fadeAt + CONTENT_FADE_MS);
          collapseAt = fadeUntil;
          collapseUntil = fadeUntil + EXIT_MS;
        }
        if (collapseUntil <= now) continue;
        if (collapseUntil > maxDeadline) maxDeadline = collapseUntil;
        const last = fxRuns.length ? fxRuns[fxRuns.length - 1] : null;
        if (last && last.mode === "fade-collapse"
            && last.fadeAt === fadeAt && last.fadeUntil === fadeUntil
            && last.collapseAt === collapseAt && last.collapseUntil === collapseUntil) {
          last.rows.push(row);
        } else {
          fxRuns.push({ mode: "fade-collapse", rows: [row], fadeAt, fadeUntil, collapseAt, collapseUntil });
        }
      }
    }
    for (const [k, fx] of effects) {
      if (fx.kind === "remove" && k.startsWith(prefix)) groupedKeys.add(k);
    }
    if (!fxRuns.length || maxDeadline <= now) {
      for (const k of groupedKeys) effects.delete(k);
      return;
    }
    const parentIdx = visibleRows.findIndex(r => r.key === path);
    const prevOrder = new Map();
    for (let i = 0; i < visibleRows.length; i++) prevOrder.set(visibleRows[i].key, i);
    const duration = Math.max(1, maxDeadline - now);
    this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
    const storeKey = `\0detached:${this.disclosureSerial}:${path}`;
    this.disclosures.set(storeKey, {
      folderPath: path,
      opening: false,
      detached: true,
      detachReason: "removed",
      replacedByFile: false,
      consumedGrouped: false,
      anchorBeforeKey: path,
      anchorOrder: parentIdx >= 0 ? parentIdx + 0.5 : Number.MAX_SAFE_INTEGER,
      prevOrder,
      ghosts: [],
      fxRuns,
      groupedKeys,
      fullHeight: 0,
      lastFullHeight: 0,
      clippedSnapshot: true,
      listingVersion: this.listingVersion,
      showHidden: this.showHidden,
      prevGhosts: null,
      prevGroupedKeys: null,
      prevFullHeight: 0,
      seed: false,
      fromHeight: 0,
      fromOpacity: 1,
      at: now,
      duration,
      mounted: true,
      scope: this.key,
      serial: this.disclosureSerial,
    });
  },

  detachReplacedFile(path, phase, now, visibleRows, nextShow, isLeaving, prevOrder = null) {
    const wasConsumed = Boolean(phase.consumedGrouped);
    const fileIdx = wasConsumed ? visibleRows.findIndex(r => r.key === path && !r.entry.dir) : -1;
    const motionRow = wasConsumed ? this.treeMotion?.rows?.get(path) : null;
    const fileRow = fileIdx >= 0 ? visibleRows[fileIdx] : (motionRow && !motionRow.entry.dir ? motionRow : null);
    const curFileSlot = fileRow ? incomingReplacedFileSlot(fileRow, phase, now, true) : null;
    phase.replacedByFile = false;
    phase.detachReason = "removed";
    this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
    if (!wasConsumed) {
      return;
    }
    if (!curFileSlot || curFileSlot.height < MIN_VIRTUAL_HEIGHT) {
      phase.groupedKeys = new Set([path]);
      phase.consumedGrouped = false;
      return;
    }
    phase.groupedKeys?.delete(path);
    let anchorBeforeKey = null;
    for (let i = fileIdx - 1; i >= 0; i--) {
      if (!isLeaving(visibleRows[i].key)) { anchorBeforeKey = visibleRows[i].key; break; }
    }
    const storeKey = `\0detached:${this.disclosureSerial}:${path}`;
    this.disclosures.set(storeKey, {
      folderPath: path,
      opening: false,
      detached: true,
      detachReason: "removed",
      replacedByFile: false,
      consumedGrouped: false,
      anchorBeforeKey,
      anchorOrder: fileIdx >= 0 ? fileIdx : Number.MAX_SAFE_INTEGER,
      prevOrder,
      ghosts: [curFileSlot],
      groupedKeys: new Set([path]),
      fullHeight: curFileSlot.height,
      lastFullHeight: 0,
      clippedSnapshot: true,
      listingVersion: this.listingVersion,
      showHidden: nextShow,
      prevGhosts: null,
      prevGroupedKeys: null,
      prevFullHeight: 0,
      seed: false,
      fromHeight: curFileSlot.height,
      fromOpacity: 1,
      at: now,
      duration: EXIT_MS,
      mounted: true,
      scope: this.key,
      serial: this.disclosureSerial,
    });
  },

  reanchorOpeningDisclosure(path, phase, now, visibleRows, effects, nextShow, nextListingVersion, absorbCurrentRows = true) {
    const prefix = path + "/";
    const curSlots = this.snapshotSubtree(path, now, { includeSelfOpening: true });
    const absorbedKeys = new Set(phase.prevGroupedKeys ?? []);
    if (absorbCurrentRows) {
      for (const g of curSlots) if (g.row) absorbedKeys.add(g.row.key);
      for (const r of this.treeMotion?.rows?.values() ?? []) if (r.key.startsWith(prefix)) absorbedKeys.add(r.key);
      for (const r of visibleRows) if (r.key.startsWith(prefix)) absorbedKeys.add(r.key);
      for (const k of effects?.keys() ?? []) if (k.startsWith(prefix)) absorbedKeys.add(k);
    } else {
      // Listing refresh during entrance: keep ordinary RefreshRows fades ONLY for fully painted rows;
      // group never-painted rows and partially clipped tails so deleted rows are never revealed or grown.
      const fullPaintedKeys = new Set();
      for (const g of curSlots) {
        if (g.row && !g.clipped && g.height >= ROW_PITCH - 1e-3) fullPaintedKeys.add(g.row.key);
      }
      for (const r of this.treeMotion?.rows?.values() ?? []) {
        if (r.key.startsWith(prefix) && !fullPaintedKeys.has(r.key)) absorbedKeys.add(r.key);
      }
      for (const r of visibleRows) {
        if (r.key.startsWith(prefix) && !fullPaintedKeys.has(r.key)) absorbedKeys.add(r.key);
      }
      for (const k of effects?.keys() ?? []) {
        if (k.startsWith(prefix) && !fullPaintedKeys.has(k)) absorbedKeys.add(k);
      }
    }
    for (const [childKey, childPhase] of this.disclosures) {
      const child = childPhase.folderPath ?? childKey;
      if (!child.startsWith(prefix)) continue;
      absorbedKeys.add(child);
      for (const k of childPhase.groupedKeys ?? []) absorbedKeys.add(k);
      childPhase.timer?.cancel();
      this.disclosures.delete(childKey);
    }
    if (!phase.mounted && !curSlots.length && (phase.fromHeight ?? 0) < MIN_VIRTUAL_HEIGHT) {
      phase.showHidden = nextShow;
      phase.listingVersion = nextListingVersion;
      return;
    }
    let curExtent = 0;
    for (let i = 0; i < curSlots.length; i++) curExtent += curSlots[i].height;
    const curOp = disclosureOpacity(phase, now);
    if (phase.reattachedParent) {
      const pm = reattachedParentMetrics(phase, now);
      if (pm.remaining > 0) {
        phase.parentFromHeight = pm.height;
        phase.parentFromOpacity = pm.opacity;
        phase.parentAt = now;
        phase.parentDuration = pm.remaining;
      } else {
        phase.reattachedParent = false;
      }
    }
    phase.timer?.cancel();
    this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
    phase.timer = null;
    phase.fromHeight = curExtent;
    phase.fromOpacity = curOp;
    phase.prevGhosts = curSlots.length ? curSlots : null;
    phase.prevGroupedKeys = absorbedKeys.size ? absorbedKeys : null;
    phase.prevFullHeight = curExtent;
    phase.at = now;
    phase.seed = false;
    phase.duration = ENTER_MS;
    phase.mounted = true;
    phase.showHidden = nextShow;
    phase.listingVersion = nextListingVersion;
    phase.serial = this.disclosureSerial;
  },

  retargetDisclosuresForListing(changedPath, removedDirs = [], replacedDirs = [], removedFiles = [], fileToDirPaths = []) {
    if (!this.disclosures?.size || reduceMotion()) return;
    const now = Date.now();
    const visibleRows = this.treeRowCache?.visibleRows ?? [];
    const effects = this.treeMotion?.effects;
    const nextVersion = (this.listingVersion ?? 0) + 1;
    const isRemovedPath = removedDirs.length
      ? (key) => removedDirs.some(rem => key === rem || key.startsWith(rem + "/"))
      : null;
    const replacedSet = replacedDirs.length ? new Set(replacedDirs) : null;
    const removedFileSet = removedFiles.length ? new Set(removedFiles) : null;
    const fileToDirSet = fileToDirPaths.length ? new Set(fileToDirPaths) : null;
    const isLeavingKey = (key) => Boolean(
      (isRemovedPath && isRemovedPath(key))
      || removedFileSet?.has(key)
      || fileToDirSet?.has(key),
    );
    let prevOrder = null;
    const getPrevOrder = () => {
      if (!prevOrder) {
        prevOrder = new Map();
        for (let i = 0; i < visibleRows.length; i++) prevOrder.set(visibleRows[i].key, i);
      }
      return prevOrder;
    };
    const entries = [...this.disclosures.entries()]
      .sort((a, b) => (a[1].folderPath ?? a[0]).length - (b[1].folderPath ?? b[0]).length);
    for (const [mapKey, phase] of entries) {
      if (!this.disclosures.has(mapKey) || phase.scope !== this.key) continue;
      const path = phase.folderPath ?? mapKey;
      if (phase.detached) {
        if (phase.replacedByFile && (removedFileSet?.has(path) || fileToDirSet?.has(path) || isRemovedPath?.(path))) {
          const revertedToDir = Boolean(fileToDirSet?.has(path));
          this.detachReplacedFile(path, phase, now, visibleRows, this.showHidden, isLeavingKey, getPrevOrder());
          if (revertedToDir && !this.disclosures.has(path)) {
            this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
            this.disclosures.set(path, {
              folderPath: path,
              opening: false,
              detached: false,
              reattachedParent: true,
              parentFromHeight: 0,
              parentFromOpacity: 0,
              parentAt: now,
              parentDuration: ENTER_MS,
              ghosts: [],
              groupedKeys: new Set([path]),
              fullHeight: 0,
              lastFullHeight: 0,
              clippedSnapshot: false,
              listingVersion: nextVersion,
              showHidden: this.showHidden,
              prevGhosts: null,
              prevGroupedKeys: null,
              prevFullHeight: 0,
              seed: false,
              fromHeight: 0,
              fromOpacity: 1,
              at: now,
              duration: ENTER_MS,
              mounted: true,
              scope: this.key,
              serial: this.disclosureSerial,
            });
          }
        }
        continue;
      }
      if (isRemovedPath && isRemovedPath(path)) {
        const isReplaced = Boolean(replacedSet?.has(path));
        this.detachDisclosure(path, phase, now, visibleRows, effects, this.showHidden, isLeavingKey, getPrevOrder(), isReplaced);
        continue;
      }
      if (!phase.opening) continue;
      if (changedPath === path || changedPath.startsWith(path + "/")) {
        this.reanchorOpeningDisclosure(path, phase, now, visibleRows, effects, this.showHidden, nextVersion, false);
      }
    }
  },

  toggleHidden(cx) {
    if (this.isClosed || this.treeClosed) return;
    this.treePress?.clearTimer?.cancel?.();
    this.treePress = null;
    const nextShow = !this.showHidden;
    if (this.disclosures?.size && !reduceMotion()) {
      const now = Date.now();
      const visibleRows = this.treeRowCache?.visibleRows ?? [];
      const effects = this.treeMotion?.effects;
      let prevOrder = null;
      const getPrevOrder = () => {
        if (!prevOrder) {
          prevOrder = new Map();
          for (let i = 0; i < visibleRows.length; i++) prevOrder.set(visibleRows[i].key, i);
        }
        return prevOrder;
      };
      const entries = [...this.disclosures.entries()]
        .sort((a, b) => (a[1].folderPath ?? a[0]).length - (b[1].folderPath ?? b[0]).length);
      for (const [mapKey, phase] of entries) {
        if (!this.disclosures.has(mapKey) || phase.scope !== this.key) continue;
        const path = phase.folderPath ?? mapKey;
        if (!nextShow && phase.detached && phase.replacedByFile && isHiddenPath(path)) {
          this.detachReplacedFile(path, phase, now, visibleRows, nextShow, isHiddenPath, getPrevOrder());
        } else if (!nextShow && isHiddenPath(path) && !phase.detached) {
          // Parent folder itself is leaving the filtered listing: transfer its currently painted subtree & effects to a detached exit.
          this.detachDisclosure(path, phase, now, visibleRows, effects, nextShow, isHiddenPath, getPrevOrder(), false, "hidden");
        } else if (nextShow && phase.detached && phase.detachReason === "hidden" && isHiddenPath(path) && this.isRowCurrentlyListed(path, true, nextShow)) {
          // Detached hidden folder is actually returning to the filtered listing (still present as a dir with visible open ancestors).
          const curExtent = disclosureExtent(phase, phase.fullHeight, now);
          const curOp = disclosureOpacity(phase, now);
          const displayed = curExtent >= MIN_VIRTUAL_HEIGHT ? clipSlots(phase.ghosts, curExtent, curOp) : [];
          const parentDisplayed = displayed.length > 0 && displayed[0].row?.key === path ? displayed[0] : null;
          const parentH = parentDisplayed ? parentDisplayed.height : 0;
          const parentOp = parentDisplayed ? (parentDisplayed.opacity ?? curOp) : 0;
          const childGhosts = parentDisplayed && displayed.length > 1 ? displayed.slice(1) : [];
          let childExtent = 0;
          for (let i = 0; i < childGhosts.length; i++) childExtent += childGhosts[i].height;
          phase.timer?.cancel();
          this.disclosureSerial = (this.disclosureSerial ?? 0) + 1;
          if (this.folders.has(path)) {
            this.disclosures.set(path, {
              folderPath: path,
              opening: true,
              detached: false,
              reattachedParent: true,
              parentFromHeight: parentH,
              parentFromOpacity: parentOp,
              parentAt: now,
              parentDuration: ENTER_MS,
              ghosts: [],
              groupedKeys: null,
              fullHeight: 0,
              lastFullHeight: 0,
              clippedSnapshot: false,
              listingVersion: this.listingVersion,
              showHidden: nextShow,
              prevGhosts: childGhosts.length ? childGhosts : null,
              prevGroupedKeys: phase.groupedKeys,
              prevFullHeight: childExtent,
              seed: false,
              fromHeight: childExtent,
              fromOpacity: curOp,
              at: now,
              duration: ENTER_MS,
              mounted: true,
              scope: this.key,
              serial: this.disclosureSerial,
            });
          } else {
            this.disclosures.set(path, {
              folderPath: path,
              opening: false,
              detached: false,
              reattachedParent: true,
              parentFromHeight: parentH,
              parentFromOpacity: parentOp,
              parentAt: now,
              parentDuration: ENTER_MS,
              childDuration: EXIT_MS,
              ghosts: childGhosts,
              groupedKeys: phase.groupedKeys,
              fullHeight: childExtent,
              lastFullHeight: 0,
              clippedSnapshot: true,
              listingVersion: this.listingVersion,
              showHidden: nextShow,
              prevGhosts: null,
              prevGroupedKeys: null,
              prevFullHeight: 0,
              seed: false,
              fromHeight: childExtent,
              fromOpacity: 1,
              at: now,
              duration: ENTER_MS,
              mounted: true,
              scope: this.key,
              serial: this.disclosureSerial,
            });
          }
        } else if (phase.opening && !phase.detached) {
          // Visible folder currently opening: absorb nested disclosures and preserve exact painted extent, prefix, and opacity.
          this.reanchorOpeningDisclosure(path, phase, now, visibleRows, effects, nextShow, this.listingVersion);
        }
      }
    }
    this.showHidden = nextShow;
    localStorage.setItem("echo-files.show-hidden", String(this.showHidden));
    cx.notify();
  },

  // The whole folder on show, in an editor or Finder. This computer's apps only.
  folderMenu(t, small = false) {
    const FINDER = "finder";
    const editors = foundEditors();
    const menuKey = this.key, menuSession = this.treeSession;
    return this.chooser({
      id: "files-folder",
      accessibilityLabel: "Open this folder",
      width: 208,
      triggerFocus: this.folderTriggerFocus,
      trigger: div()
        .id("files-folder-trigger")
        .size(small ? 24 : 26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(small ? 12 : 13)
        .role("button")
        .text_color(t.dim)
        .cursor_pointer()
        .accessibility_label("Open this folder")
        .tooltip("Open this folder")
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .active((el) => el.bg(t.selected))
        .on_hover((hovered, cx) => {
          if (this.isClosed || this.treeClosed) return;
          const next = hovered ? "files-folder" : this.hoveredHeader === "files-folder" ? null : this.hoveredHeader;
          if (next === this.hoveredHeader) return;
          this.hoveredHeader = next;
          cx.notify();
        })
        .child(Icon("folder", small ? 13 : 15).text_color(this.hoveredHeader === "files-folder" ? t.foreground : t.dim)),
      choices: [
        ...editors.map((e) => ({ id: e.bundle, label: `Open in ${e.name}`,
          iconSpec: editorIcon(e, { light: isLight(t.background), hasBetterIcons: Boolean(this.fileIcons) }) })),
        { id: FINDER, label: "Open in Finder", icon: "mods/echo-icons/ui/folder.svg" },
      ],
      onChoose: (id) => {
        // The chooser can outlive the location it was opened for.
        if (this.isClosed || this.treeClosed || this.treeSession !== menuSession || this.placeKey() !== menuKey) return;
        if (id === FINDER) this.openWithDefault(this.root);
        else this.openInEditor(editors.find((e) => e.bundle === id), this.root);
      },
    });
  },

  composerView(composer = this.composer) {
    if (!composer) return div();
    const t = palette();
    const { target, address, sending } = composer;
    const agent = this.agentAt(address, target.on ?? null);
    return v_flex()
      .id("files-composer")
      .flex_none()
      .p(10)
      .gap(8)
      .border_t(1)
      .border_color(t.border)
      .when(Boolean(this.composerFocus), (el) => el.track_focus(this.composerFocus))
      .key_context("EchoFilesComposer")
      .on_action("echo-files.send-composer", (_e, cx) => {
        if (this.isClosed || this.treeClosed) return;
        cx.stop_propagation();
        this.sendToAgent(cx);
      })
      .on_action("echo-files.close-composer", (_e, cx) => {
        if (this.isClosed || this.treeClosed) return;
        cx.stop_propagation();
        this.closeComposer(cx);
      })
      .on_key_down((e, cx) => {
        if (this.isClosed || this.treeClosed || e.is_held) return;
        const k = e.keystroke ?? e.key;
        if (k === "escape") {
          cx.stop_propagation();
          this.closeComposer(cx);
        } else if (k === "cmd-enter" || k === "cmd-return") {
          cx.stop_propagation();
          this.sendToAgent(cx);
        }
      })
      .child(
        div()
          .truncate()
          .text_size(TEXT.small)
          .font_medium()
          .child(agent ? `Send to ${agentName(agent)}` : "That agent is no longer running."),
      )
      .child(div().truncate().text_size(TEXT.caption).text_color(t.dim).child(target.relative))
      .child(TextBox({ id: "files-prompt", state: this.editor, label: "What should it do?" }))
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .child(
            Button({
              id: "files-prompt-close",
              label: "Close",
              onClick: (cx) => {
                if (this.isClosed || this.treeClosed) return;
                if (this.composer) this.closeComposer(cx);
              },
            }),
          )
          .child(
            Button({
              id: "files-prompt-send",
              label: sending ? "Sending…" : "Send",
              primary: true,
              disabled: !this.composer || sending || !agent || !this.editor?.value().trim(),
              onClick: (cx) => {
                if (this.isClosed || this.treeClosed) return;
                this.sendToAgent(cx);
              },
            }).tooltip(`Send (${shortcut("cmd-enter")})`),
          ),
      );
  },

  sidebarView(cx) {
    const t = palette();
    const mat = glassMaterial(t);
    // The committed tree is keyed to this.key; the live active space may have
    // already moved on. While they disagree the frame shows the destination —
    // never the old folder's rows, error, chooser or composer.
    const place = this.location();
    const targetKey = this.placeKey(place);
    const switching = targetKey !== this.key;
    const showComposer = Boolean(this.composer && !switching && (!this.composer.space || this.composer.space === place.space));
    if (switching || targetKey !== this.composerScope) {
      this.lastComposer = null;
      this.composerScope = targetKey;
    }
    if (showComposer) this.lastComposer = this.composer;
    this.composerDisclosure ??= new Disclosure();
    const isChecking = Boolean(checking());
    const composerPanel = isChecking
      ? (showComposer ? this.composerView(this.composer) : div())
      : this.composerDisclosure.render(
          "files-composer-disclosure",
          showComposer ? (this.composerHeight ?? 206) : 0,
          () => v_flex().w_full().on_size_change(({ height }, cx) => {
            if (this.isClosed || this.treeClosed) return;
            const h = Math.ceil(height / safeZoom());
            if (h > 0 && h !== this.composerHeight) {
              this.composerHeight = h;
              cx.notify();
            }
          }).child(this.composerView(this.composer ?? this.lastComposer)),
          targetKey,
        );
    const composerVisible = showComposer || (!isChecking && this.composerDisclosure.mounted);
    const rootPath = place.cwd;
    // While the committed tree lags the live space, a kept listing of the
    // destination — never the old folder — can stand in for the first frame.
    const cached = this.treeSnapshot(targetKey);
    const displayed = switching || (!this.entries.has("") && !this.treeError && cached) ? cached : this;
    const failure = switching ? null : (this.error ?? this.treeError ?? shared("echo-files.error"));
    const tabbed = this.glassInspector && Boolean(findLayoutNode(layout(), "inspector-body"));
    const action = options => IconButton({
      ...options,
      small: tabbed,
      hovered: this.hoveredHeader === options.id,
      onHover: (hovered, cx) => {
        if (this.isClosed || this.treeClosed) return;
        const next = hovered ? options.id : this.hoveredHeader === options.id ? null : this.hoveredHeader;
        if (next === this.hoveredHeader) return;
        this.hoveredHeader = next;
        cx.notify();
      },
    }, t).when(tabbed, el => el.size(24).rounded(12));
    const root = InspectorFrame({ id: "echo-files", bordered: this.bordered, glass: this.glassInspector }, t)
      .child(
      InspectorHeader().id("files-header")
        .when(tabbed, el => el.h(30).gap(6))
        .child(
          h_flex()
            .id("files-title")
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .when(!tabbed, el => el.child(div().flex_none().font_medium().child("Files")))
            .when(Boolean(folderLabel(rootPath)), (el) =>
              el.child(div().min_w(0).flex_shrink(1).truncate().font_medium().text_color(t.muted)
                .tooltip(rootPath).child(folderLabel(rootPath)))),
        )
        .when(Boolean(rootPath && !place.on && !switching), (el) => el.child(this.folderMenu(t, tabbed)))
        .child(
          action({
            id: "files-hidden",
            icon: this.showHidden ? "eye" : "eye-off",
            label: this.showHidden ? "Hide hidden files and folders" : "Show hidden files and folders",
            active: this.showHidden,
            onClick: (cx) => this.toggleHidden(cx),
          })
            .when(this.showHidden, (el) => el.bg(mat.selected)),
        )
        .child(
          action({
            id: "files-mentions",
            icon: "mods/echo-icons/ui/file-text.svg",
            label: "Open file mentioned in terminal",
            onClick: (_cx) => {
              if (this.isClosed || this.treeClosed) return;
              run("echo-tabs.open-mentioned");
            },
          }),
        )
        .child(
          action({
            id: "files-refresh",
            icon: "refresh",
            label: "Refresh",
            spinning: Boolean(!switching && this.manualRefreshing),
            onClick: (cx) => {
              if (this.isClosed || this.treeClosed) return;
              this.refresh(cx, true);
            },
          }),
        ),
    );
    const listed = displayed?.entries?.has("");
    const inputs = [targetKey, listed, Boolean(failure), displayed?.root, displayed?.entries, displayed?.listingVersion,
      displayed?.marks, displayed?.folders, displayed?.folders?.size, this.showHidden, this.disclosureSerial];
    const prevVisibleRows = this.treeRowCache?.visibleRows ?? null;
    if (!this.treeRowCache || inputs.some((v, i) => v !== this.treeRowCache.inputs[i])) {
      const rows = [];
      if (listed && !failure) this.treeRows("", 0, rows, displayed, changedDirectories(displayed.marks));
      this.treeRowCache = { inputs, rows };
    }
    const { rows } = this.treeRowCache;
    this.treeMotion ??= new RefreshRows();
    const cache = this.treeRowCache;
    const reduced = reduceMotion();
    const unprimedExpired = cache.unprimedExpiry !== undefined
      && cache.unprimedExpiry !== Infinity
      && Date.now() >= cache.unprimedExpiry;
    if (!cache.visibleRows || unprimedExpired || cache.effectCount !== this.treeMotion.effects?.size
        || cache.motionToken !== this.treeMotion.token
        || this.treeMotion.reduced !== reduced || cache.disclosures !== (this.disclosures?.size ?? 0)) {
      const scope = JSON.stringify([targetKey, Boolean(listed)]);
      const grouped = this.disclosureKeys(rows, displayed, targetKey);
      const reconciled = this.treeMotion.reconcile(scope, rows, this.showHidden, grouped, reduced);
      cache.visibleRows = normalizeTreeVisibleRows(rows, reconciled, this.treeMotion.effects, prevVisibleRows);
      if (this.disclosures?.size) {
        for (const [mapKey, phase] of this.disclosures) {
          const path = phase.folderPath ?? mapKey;
          const settledZero = phase.duration === 0;
          if ((reduced || settledZero) && (!phase.opening || displayed?.entries?.has(path) || phase.reattachedParent)) {
            phase.timer?.cancel();
            this.disclosures.delete(mapKey);
          }
        }
      }
      if (reduced && this.treeMotion.effects?.size) {
        const settledRemoved = new Set();
        for (const [key, fx] of this.treeMotion.effects) {
          if (fx.kind === "remove" && (fx.resizing || fx.collapse)) {
            this.treeMotion.effects.delete(key);
            settledRemoved.add(key);
          } else if (fx.resizing) {
            fx.resizing = false;
          }
        }
        if (settledRemoved.size) {
          cache.visibleRows = cache.visibleRows.filter(row => !settledRemoved.has(row.key));
          if (!this.treeMotion.effects.size) this.treeMotion.cancel();
        }
      }
      cache.effectCount = this.treeMotion.effects.size;
      cache.motionToken = this.treeMotion.token;
      cache.disclosures = this.disclosures?.size ?? 0;
      let unprimedExpiry = Infinity;
      for (const fx of this.treeMotion.effects?.values() ?? []) {
        if (fx.start && fx.at !== undefined) {
          const exp = fx.at + ENTER_MS + EXIT_MS;
          if (exp < unprimedExpiry) unprimedExpiry = exp;
        }
      }
      cache.unprimedExpiry = unprimedExpiry;
      cache.virtual = null;
      cache.animPlan = null;
    }
    const { visibleRows } = cache;
    const bodySlot = v_flex().flex_1().min_h(0).overflow_hidden();
    this.treeArrival ??= new Crossfade();
    let state = "tree";

    if (switching && !checking()) {
      // A real task can notify once the destination read begins.
      root.child(prime(`files-follow-${targetKey}`, c => {
        if (!this.treeClosed && !checking() && this.key !== targetKey && this.placeKey() === targetKey) this.follow(c);
      }));
    }
    const finish = () => {
      if (checking()) {
        root.child(bodySlot);
      } else {
        root.child(this.treeArrival.render("files-arrival", state, bodySlot, null,
          { scope: targetKey, duration: CONTENT_FADE_MS }).flex_1().min_h(0));
      }
      const driver = checking() ? null : this.treeMotion.driver("files");
      if (driver) root.child(driver);
      if (!this.glassInspector) return root;
      this.inspectorSurface ??= new InspectorSurface();
      return this.inspectorSurface.render(root, "files", t, { part: tabbed ? "bottom" : "full" });
    };
    let hasDrawableDetached = false;
    if (!switching && displayed === this && !reduced && !checking() && this.disclosures?.size) {
      for (const phase of this.disclosures.values()) {
        if (phase.detached && phase.scope === targetKey && !phase.opening && hasDetachedContent(phase)) {
          hasDrawableDetached = true;
          break;
        }
      }
    }
    const retry = { id: "files-try-again", label: "Try Again", primary: true, onClick: cx => { if (!this.isClosed && !this.treeClosed) this.refresh(cx, true); } };
    const emptyState = !rootPath ? {
      id: "files-no-folder", title: "No Folder", body: "Open a space with a folder to browse its files.",
    } : failure ? {
      id: "files-unavailable", title: "Folder Unavailable", folder: rootPath, caution: true,
      body: failure === MISSING_FOLDER ? MISSING_FOLDER
        : place.on ? `Herdr couldn’t read this folder on ${place.on}.` : "Herdr couldn’t read this folder.",
      detail: failure === MISSING_FOLDER ? undefined : String(failure), actions: [retry],
    } : !listed && !switching && this.treeSession?.showHint ? {
      id: "files-reading", title: place.on ? "Reading remote folder…" : "Reading folder…", loading: true,
    } : listed && !visibleRows.length && !hasDrawableDetached ? {
      id: "files-empty", title: "Empty Folder", folder: rootPath, body: "This folder is empty.",
    } : null;
    state = emptyState?.loading ? "skeleton" : emptyState?.id ?? (listed ? "tree" : "skeleton");
    if (emptyState?.loading) {
      if (this.glassInspector) bodySlot.child(snapshotSkeleton("files-switch-placeholder", t, 12, 26)
        .accessibility_label("Loading folder"));
      bodySlot.child(checking() ? EmptyState(emptyState) : loadingFade(this, EmptyState(emptyState), targetKey));
    }
    else {
      this.readFade = null;
      if (emptyState) bodySlot.child(EmptyState(emptyState));
    }
    if (!listed && !emptyState)
      bodySlot.child(snapshotSkeleton("files-switch-placeholder", t, 12, 26).accessibility_label("Loading folder"));
    if (!listed || emptyState) {
      this.hoveredScrollbars?.delete("files-list");
      this.treePress?.clearTimer?.cancel?.();
      this.treePress = null;
      this.treeViewportToken = 0;
      this.treeViewportOuterH = 0;
      this.stopDefaultEdgeTrack();
      stopScrollThumbs(this, cx, "files-list");
      this.treeFrames?.cancel?.();
      this.treeFrames = null;
      if (this.disclosures?.size) {
        for (const phase of this.disclosures.values()) phase.timer?.cancel();
        this.disclosures.clear();
      }
      if (composerVisible) bodySlot.child(composerPanel);
      return finish();
    }
    if (!switching && this.notice) bodySlot.child(Message(this.notice));
    const topInset = tabbed ? 5 : 6;
    const roundedBottom = this.glassInspector && !composerVisible;
    const bottomInset = tabbed && roundedBottom ? 2 : 6;
    const virtual = this.buildVirtualTree(cache, {
      topInset,
      bottomInset,
      truncated: rows.length >= TOTAL_ROWS,
      reduced,
      displayed,
    });
    const { count, sizes, totalHeight, pendingDisclosures } = virtual;
    const openPaths = openFilePaths();
    const light = isLight(t.background);
    const frameLook = renderLook(t);
    const renderRow = (row, live) => this.row(row.key, row.entry.name, row.entry.dir, row.depth, t, row.model, live,
      row.hasVisibleChildren, { openPaths, mat, changedDirs: row.changedDirs, light, interactive: false });
    const renderItem = (item) => {
      if (item.kind === "spacer") return div().w_full().h(item.height).flex_none();
      if (item.kind === "truncated") {
        return div().w_full().min_w(0).h(item.height).overflow_hidden().child(Message(`Showing the first ${TOTAL_ROWS} rows.`));
      }
      const opacity = item.opacity ?? 1;
      if (item.kind === "ghost" && opacity <= 0.001) {
        return div().w_full().h(item.height).flex_none();
      }
      const row = item.row;
      let node = renderRow(row, item.live);
      const fx = item.kind === "row" ? this.treeMotion.effects.get(row.key) : null;
      if (fx) {
        const innerH = item.innerHeight ?? item.height;
        const wrapped = div().w_full().min_w(0).flex_none().overflow_hidden().h(innerH).child(node);
        node = this.treeMotion.paintInline("file-refresh", row, wrapped, fx);
      }
      if (opacity < 1 || item.clipped) {
        const outer = div().w_full().min_w(0).flex_none().overflow_hidden().h(item.height);
        if (opacity < 1) outer.opacity(opacity);
        return outer.child(node);
      }
      return node;
    };
    const frameLive = !switching && displayed === this;
    if (!frameLive) {
      this.hoveredScrollbars?.delete("files-list");
      this.treePress?.clearTimer?.cancel?.();
      this.treePress = null;
      this.treeViewportToken = 0;
      this.treeViewportOuterH = 0;
      this.stopDefaultEdgeTrack();
      stopScrollThumbs(this, cx, "files-list");
    } else if (!this.treeViewportToken) {
      this.treeViewportToken = (this.treeViewportSeq = (this.treeViewportSeq ?? 0) + 1);
    }
    const frameViewport = frameLive ? this.treeViewportToken : 0;
    const frameDisplayedKey = targetKey;
    const frameKey = this.key, frameSession = this.treeSession;
    const isCurrent = () => frameLive
      && !this.isClosed
      && !this.treeClosed
      && this.treeViewportToken === frameViewport
      && this.treeSession === frameSession
      && this.key === frameKey
      && this.placeKey() === frameDisplayedKey;
    const clearOwnedPress = () => {
      if (this.treePress && this.treePress.session === frameSession && this.treePress.key === frameKey) {
        this.treePress.clearTimer?.cancel?.();
        this.treePress = null;
      }
    };
    const leftPad = 6;
    const rightPad = this.hoverScrollbars ? 10 : 6;
    const hitKeyAtPointer = (event) => {
      const rawY = event?.local_position?.y != null
        ? event.local_position.y
        : (event?.position?.y != null && event?.bounds?.y != null ? event.position.y - event.bounds.y : null);
      if (rawY === null) return null;
      const localY = Number(rawY);
      if (!Number.isFinite(localY)) return null;
      const zoom = safeZoom();
      const rawX = event?.local_position?.x != null
        ? event.local_position.x
        : (event?.position?.x != null && event?.bounds?.x != null ? event.position.x - event.bounds.x : null);
      if (rawX !== null) {
        const localX = Number(rawX);
        if (Number.isFinite(localX)) {
          const x = localX / zoom;
          if (x < leftPad) return PRESS_MISS;
          const rawW = event?.bounds?.width != null ? Number(event.bounds.width) : NaN;
          const logicalW = Number.isFinite(rawW) && rawW > 0
            ? rawW / zoom
            : (this.treeEdges?.width > 0 ? this.treeEdges.width : 0);
          if (logicalW > leftPad + rightPad && x >= logicalW - rightPad) return PRESS_MISS;
        }
      }
      const scrollY = this.readNativeVerticalMetrics()?.offset ?? this.treeEdges?.offset ?? 0;
      const y = localY / zoom + scrollY;
      if (y < 0) return PRESS_MISS;
      let acc = 0;
      for (let i = 0; i < count; i++) {
        acc += sizes[i];
        if (y < acc) return virtual.keyAt(i);
      }
      return PRESS_MISS;
    };
    const isOutsideBounds = (event) => {
      const b = event?.bounds;
      const lp = event?.local_position;
      if (lp && (lp.x != null || lp.y != null)) {
        const lx = lp.x != null ? Number(lp.x) : NaN;
        const ly = lp.y != null ? Number(lp.y) : NaN;
        if ((Number.isFinite(lx) && lx < 0) || (Number.isFinite(ly) && ly < 0)) return true;
        if (b && ((Number.isFinite(lx) && b.width != null && Number.isFinite(Number(b.width)) && lx > Number(b.width))
            || (Number.isFinite(ly) && b.height != null && Number.isFinite(Number(b.height)) && ly > Number(b.height)))) return true;
        return false;
      }
      const p = event?.position;
      if (p && b && p.x != null && p.y != null && b.x != null && b.y != null && b.width != null && b.height != null) {
        const px = Number(p.x), py = Number(p.y);
        const bx = Number(b.x), by = Number(b.y), bw = Number(b.width), bh = Number(b.height);
        if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(bx) && Number.isFinite(by)
            && Number.isFinite(bw) && Number.isFinite(bh)) {
          return px < bx || py < by || px > bx + bw || py > by + bh;
        }
      }
      return false;
    };
    const resolveLiveRow = (key) => {
      const item = virtual.get(key);
      if (!item || !item.live) return null;
      const row = item.row;
      const liveRow = this.treeMotion?.rows?.get(row.key);
      if (!liveRow || Boolean(liveRow.entry?.dir) !== Boolean(row.entry?.dir) || this.treeMotion?.removed(liveRow)) return null;
      if (!this.isRowCurrentlyListed(liveRow.key, liveRow.entry.dir)) return null;
      return liveRow;
    };
    const owner = v_virtual_list(
      "files-list",
      count,
      sizes,
      (i) => virtual.keyAt(i),
      (range) => {
        const start = Math.max(0, range.start);
        const end = Math.min(count, range.end);
        const out = [];
        for (let i = start; i < end; i++) out.push(renderItem(virtual.itemAt(i)));
        return out;
      },
    )
      .size_full()
      .min_w(0)
      .overflow_x_hidden()
      .when(Boolean(this.treeScroll), el => el.track_scroll(this.treeScroll))
      .on_item_click((key, c) => {
        if (!isCurrent()) return;
        const row = resolveLiveRow(key);
        if (!row) return;
        const press = this.treePress;
        const matched = Boolean(press && press.session === frameSession && press.key === frameKey
          && (press.itemKey === null || press.itemKey === key));
        const clickCount = matched ? press.count : 1;
        if (matched) clearOwnedPress();
        if (!row.entry.dir) this.clickFile(row.key, { click_count: clickCount }, c);
        else if (clickCount !== 2) this.toggleFolder(row.key, c);
      })
      .on_item_secondary_click((key, _event, c) => {
        if (!isCurrent()) return;
        const row = resolveLiveRow(key);
        if (!row) return;
        clearOwnedPress();
        c?.stop_propagation?.();
        this.showRowMenu(this.targetOf(row.key, row.entry.dir));
      });
    const body = v_flex()
      .id("files-list-body")
      .size_full()
      .min_w(0)
      .min_h(0)
      .pl(6)
      .pr(this.hoverScrollbars ? 10 : 6)
      .on_mouse_down("left", (e) => {
        if (!isCurrent()) return;
        clearOwnedPress();
        this.treePress = {
          session: frameSession,
          key: frameKey,
          itemKey: hitKeyAtPointer(e),
          count: e?.click_count ?? 1,
          clearTimer: null,
        };
      })
      .child(owner);
    const nativeMetrics = (this.glassInspector || this.hoverScrollbars) ? this.readNativeVerticalMetrics() : null;
    let scrollSyncPrime = null;
    let useStaleContent = false;
    if (this.glassInspector || this.hoverScrollbars) {
      if (this.glassInspector) {
        this.treeEdges ??= new ScrollEdges();
        this.treeEdges.topInset = topInset;
        this.treeEdges.bottomInset = bottomInset;
      }
      const heightChanged = this.treeLastTotalHeight !== undefined && this.treeLastTotalHeight !== totalHeight;
      this.treeLastTotalHeight = totalHeight;
      if (heightChanged) {
        if (nativeMetrics && Math.abs(nativeMetrics.content - totalHeight) > 1) {
          this.treeStaleNativeContent = nativeMetrics.content;
        } else {
          this.treeStaleNativeContent = null;
        }
      } else if (nativeMetrics && this.treeStaleNativeContent !== null && nativeMetrics.content !== this.treeStaleNativeContent) {
        this.treeStaleNativeContent = null;
      }
      if (this.glassInspector) this.treeEdges.content = totalHeight;
      if (nativeMetrics) {
        useStaleContent = this.treeStaleNativeContent !== null && nativeMetrics.content === this.treeStaleNativeContent;
        if (useStaleContent) {
          if (this.glassInspector) {
            this.treeEdges.syncHandle({ offset: nativeMetrics.offset, viewport: nativeMetrics.viewport, content: totalHeight });
          }
          if (frameLive && !isChecking) {
            scrollSyncPrime = prime(`files-scroll-sync-${frameViewport}-${Math.round(totalHeight * 10)}`, c => {
              if (!isCurrent()) return;
              const cur = this.readNativeVerticalMetrics();
              if (cur && cur.content !== this.treeStaleNativeContent) {
                this.treeStaleNativeContent = null;
                let edgesNotified = false;
                const prevContent = this.glassInspector ? this.treeEdges.content : totalHeight;
                const prevViewport = this.glassInspector ? this.treeEdges.viewport : nativeMetrics.viewport;
                if (this.glassInspector) {
                  const wasTop = this.treeEdges.top, wasBottom = this.treeEdges.bottom;
                  this.treeEdges.syncHandle(cur, c);
                  edgesNotified = wasTop !== this.treeEdges.top || wasBottom !== this.treeEdges.bottom;
                }
                const hoverShown = this.hoverScrollbars && (this.hoveredScrollbars?.has("files-list") || isScrollThumbActive(this, "files-list"));
                if (hoverShown) {
                  const thumbState = this._scrollThumbState?.get("files-list");
                  if (thumbState?.thumbEntity && !thumbState.needsMount) {
                    if (thumbState.cfg) thumbState.cfg = { ...thumbState.cfg, contentSize: null };
                    c.notify(thumbState.thumbEntity);
                  } else if (!edgesNotified && (Math.abs(cur.content - prevContent) > 1 || Math.abs(cur.viewport - prevViewport) > 1)) {
                    c.notify();
                  }
                }
              }
            });
          }
        } else if (this.glassInspector) {
          this.treeEdges.syncHandle(nativeMetrics);
        }
      } else if (this.glassInspector) {
        this.treeEdges.offset = Math.min(this.treeEdges.offset, this.treeEdges.maximum);
      }
    }
    const inspectorPhase = this.glassInspector ? inspectorScrollbarPhase() : null;
    if (inspectorPhase?.kind === "exit" && inspectorPhase.serial !== this.lastInspectorExit) {
      this.lastInspectorExit = inspectorPhase.serial;
      this.hoveredScrollbars?.clear();
      this.treePress?.clearTimer?.cancel?.();
      this.treePress = null;
      this.stopDefaultEdgeTrack();
      stopScrollThumbs(this, cx);
      this.hoveredHeader = null;
    }
    const disclosurePrimes = pendingDisclosures.map(([folder, phase]) =>
      prime(`files-disclosure-${phase.scope}-${phase.folderPath ?? folder}-start-${phase.serial}`, c => {
        if (this.isClosed || this.treeClosed || this.treeSession !== frameSession || this.key !== frameKey
            || this.disclosures?.get(folder) !== phase || phase.timer) return;
        if (reduceMotion()) {
          this.disclosures.delete(folder);
          c.notify();
          return;
        }
        const now = Date.now();
        const duration = phase.duration ?? (phase.opening ? ENTER_MS : EXIT_MS);
        if (phase.seed || phase.at === undefined) {
          phase.seed = false;
          phase.at = now;
        }
        const remaining = Math.max(0, duration - Math.max(0, now - phase.at));
        if (remaining === 0) {
          this.disclosures.delete(folder);
          c.notify();
          return;
        }
        phase.timer = c.timer.after(remaining, done => {
          if (this.isClosed || this.treeClosed || this.treeSession !== frameSession
              || this.disclosures?.get(folder) !== phase) return;
          this.disclosures.delete(folder);
          done.notify();
        });
        this.startTreeFrames(c);
        c.notify();
      }));
    const heightStart = !reduced && !checking() && !this.treeFrames && virtual.hasHeightFx && this.hasTreeHeightMotion()
      ? prime(`files-heights-start-${this.treeMotion.token}-${virtual.hasCollapsingFx ? "c" : "r"}`, c => {
        if (this.isClosed || this.treeClosed || this.treeSession !== frameSession || this.key !== frameKey) return;
        if (!this.hasTreeHeightMotion()) return;
        this.startTreeFrames(c);
      })
      : null;
    const showHoverBar = frameLive
      && this.hoverScrollbars
      && !inspectorPhase
      && (this.hoveredScrollbars?.has("files-list") || isScrollThumbActive(this, "files-list"));
    const hoverViewportExtra = this.glassInspector && roundedBottom && this.treeViewportOuterH > 0 && nativeMetrics
      ? Math.min(scrollBottomInset, Math.max(0, this.treeViewportOuterH - nativeMetrics.viewport))
      : 0;
    const defaultScrollbar = () => {
      let bar = Scrollbar.vertical("files-list");
      if (typeof bar?.viewport_from_layout === "function") bar = bar.viewport_from_layout();
      bar = bar
        .absolute()
        .inset_0()
        .top(scrollTopInset)
        .bottom(this.glassInspector && roundedBottom ? scrollCornerInset : scrollTopInset)
        .right(this.glassInspector ? scrollSideInset : 1);
      if (!this.glassInspector) return bar;
      let ownedDragSeq = 0;
      return div()
        .id("files-list-default-scrollbar")
        .absolute()
        .top(0)
        .bottom(0)
        .right(0)
        .w(12)
        .on_mouse_down("left", (_e, c) => {
          if (!isCurrent()) return;
          ownedDragSeq = this.startDefaultEdgeTrack(c) ?? 0;
        })
        .on_mouse_move((e, c) => {
          if (!isCurrent()) return;
          if (e?.pressed_button === "left") ownedDragSeq = this.startDefaultEdgeTrack(c) ?? 0;
        })
        .on_window_mouse_up("left", (_e, c) => {
          if (ownedDragSeq > 0 && this.treeDefaultDragSeq !== ownedDragSeq) return;
          const ownsActiveDrag = Boolean(ownedDragSeq > 0 && this.treeEdgeDragging && this.treeDefaultDragSeq === ownedDragSeq);
          if (!isCurrent() && !ownsActiveDrag) return;
          ownedDragSeq = 0;
          if (this.treeEdgeDragging || this.treeEdgeDrag) {
            const cur = this.readNativeVerticalMetrics();
            if (cur) this.treeEdges?.syncHandle(cur, c);
          }
          this.stopDefaultEdgeTrack();
        })
        .child(bar);
    };
    const viewport = v_flex()
      .id("files-list-viewport")
      .relative()
      .w_full()
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_hidden()
      .when(this.glassInspector, el => el.on_size_change((size, c) => {
        if (!isCurrent()) return;
        const h = Number(size?.height);
        if (Number.isFinite(h) && h > 0) this.treeViewportOuterH = h / safeZoom();
        this.treeEdges.measureViewport(size, c);
        const cur = this.readNativeVerticalMetrics();
        if (cur) {
          const stale = this.treeStaleNativeContent !== null && cur.content === this.treeStaleNativeContent;
          this.treeEdges.syncHandle(stale ? { offset: cur.offset, viewport: cur.viewport, content: this.treeLastTotalHeight } : cur, c);
        }
      }))
      .on_scroll_wheel((event, c) => {
        if (!isCurrent()) return;
        clearOwnedPress();
        if (this.glassInspector) this.treeEdges.wheel(event, c);
        if (this.hoverScrollbars) trackScrollThumb(this, "files-list", this.treeScroll, c, this.glassInspector ? this.treeEdges : null);
      })
      .on_window_mouse_up("left", (e, c) => {
        if (!isCurrent()) return;
        const press = this.treePress;
        if (!press || press.session !== frameSession || press.key !== frameKey) return;
        if (isOutsideBounds(e) || !c?.timer?.after) {
          clearOwnedPress();
          return;
        }
        if (press.clearTimer) return;
        press.clearTimer = c.timer.after(0, () => {
          if (this.treePress === press) this.treePress = null;
        });
      })
      .when(this.hoverScrollbars, el => el.on_hover((hovered, c) => {
        if (!isCurrent()) return;
        if (!hovered) clearOwnedPress();
        setScrollbarHover(this, "files-list", hovered, c);
      }))
      .child(body)
      .when(disclosurePrimes.length > 0, el => el.children(disclosurePrimes))
      .when(Boolean(heightStart), el => el.child(heightStart))
      .when(Boolean(scrollSyncPrime), el => el.child(scrollSyncPrime))
      .when(this.glassInspector, el => this.treeEdges.fade(el, t, roundedBottom ? radius : 0, frameLook.zoom, frameLook.look))
      .when(!this.hoverScrollbars, el => el.child(defaultScrollbar()))
      .when(showHoverBar, el => el.child(pillScrollbar(Scrollbar.vertical("files-list"), {
        id: "files-list", handle: this.treeScroll, edges: this.glassInspector ? this.treeEdges : null, t, look: frameLook.look,
        top: scrollTopInset,
        bottom: this.glassInspector && roundedBottom ? scrollCornerInset : scrollTopInset,
        right: this.glassInspector ? scrollSideInset : 1,
        mode: "always",
        view: this,
        viewportExtra: hoverViewportExtra,
        guard: isCurrent,
        contentSize: useStaleContent ? totalHeight : null,
      })));
    bodySlot.child(viewport);
    if (composerVisible) bodySlot.child(composerPanel);
    return finish();
  },
};
