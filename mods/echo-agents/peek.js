import { View, div, svg } from "gpui-kit";
import { Popup, h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import {
  agents, appHome, checking, closeOverlay, exec, focused, hc, nextCommand,
  openOverlay, panes, props, run, settings, spaces, terminals,
} from "herdr";
import { withAlpha, windowVisible, afterRender, whenWindowVisible,
  activityIndicator, cleanAgentTitle, focusHalo, focusMainPane, glassLook, glassMaterial,
  openAgentPeek, palette, peekSheetLayout, prime, programGlyph, reduceMotion, renderLook,
  resolveProgram, runWithInspector, safeZoom, selectWithInspector,
} from "./hig-ui.js";

const COPY_ICON = "mods/echo-git/icons/copy.svg";
const CHECK_ICON = "mods/echo-agents/check.svg";
const PEEK_DIM = "#00000059";
const PEEK_WIDTH_RATIO = 0.82;
const PEEK_HEIGHT_RATIO = 0.90;
const HEADER_HEIGHT_PX = 36;
const CARD_BORDER_PX = 1.5;
// Measured sub-pixel baseline offset between GPUI flex rows and Ghostty's terminal cell grid.
const SNAPSHOT_BASELINE_Y_PX = 3;

const OPEN_SNAPSHOT_CAP_MS = 65;
const SUBAGENT_PREWARM_WAIT_MS = 122;
const SUBAGENT_SNAPSHOT_CAP_MS = 185;
const OPEN_SLIDE_MS = 165;
const OPEN_FADE_MS = 160;
const OPEN_SCRIM_MS = 195;
const OPEN_HANDOFF_MS = 95;
const SUBAGENT_PREWARM_HOLD_MS = 520;
const SNAPSHOT_BRIDGE_MS = 28;
const SNAPSHOT_FADE_MS = 16;
const VEIL_HOLD_MS = 45;
const SNAPSHOT_REFRESH_MS = 3500;
const CLOSE_SNAPSHOT_CAP_MS = 65;
const CLOSE_SLIDE_MS = 135;
const CLOSE_FADE_MS = 130;
const CLOSE_FINISH_MS = 135;
const REDUCED_MS = 100;
const MAX_PLAIN_SNAPSHOT_LINES = 200;

export function peekLiveLayout(terminal) {
  return peekSheetLayout(terminal);
}

function logicalSize(size) {
  if (!size) return null;
  const zoom = safeZoom();
  return { width: size.width / zoom, height: size.height / zoom };
}

export function peekPopupRect(rootSize, cardSize) {
  const rw = Number.isFinite(rootSize?.width) && rootSize.width > 0 ? rootSize.width : null;
  const rh = Number.isFinite(rootSize?.height) && rootSize.height > 0 ? rootSize.height : null;
  if (!rw || !rh) return { width: PEEK_WIDTH_RATIO, height: PEEK_HEIGHT_RATIO };
  const cw = Number.isFinite(cardSize?.width) && cardSize.width > 0 ? cardSize.width : rw * PEEK_WIDTH_RATIO;
  const ch = Number.isFinite(cardSize?.height) && cardSize.height > 0 ? cardSize.height : rh * PEEK_HEIGHT_RATIO;
  // openOverlay scales popup dimensions, but expects its origin in window-relative pixels.
  const scale = safeZoom();
  return {
    width: Math.round(cw),
    height: Math.round(ch),
    at: {
      x: Math.round(((rw - cw) / 2) * scale),
      y: Math.round(((rh - ch) / 2) * scale),
    },
  };
}

export function peekTerminalMetrics(cardSize = null) {
  const cfg = settings() ?? {};
  const font = cfg.font_family ?? cfg.font ?? "Hack Nerd Font Mono";
  const fontSize = Number.isFinite(cfg.font_size) ? cfg.font_size : 15;
  const lineScale = Number.isFinite(cfg.terminal_line_height) ? cfg.terminal_line_height : 1.08;
  const cellScale = Number.isFinite(cfg.terminal_cell_width) ? cfg.terminal_cell_width : 1;
  // Exact float row pitch matching Ghostty's 1.18 * terminal_line_height cell geometry.
  const lineH = fontSize * 1.18 * lineScale;
  const cellW = fontSize * 0.60 * cellScale;
  const pad = Array.isArray(cfg.terminal_padding) ? cfg.terminal_padding : [10, 12];
  const padX = Number.isFinite(pad[0]) ? pad[0] : 10;
  const padY = Number.isFinite(pad[1]) ? pad[1] : 12;
  const cw = Number.isFinite(cardSize?.width) && cardSize.width > 0 ? cardSize.width : 1240;
  const ch = Number.isFinite(cardSize?.height) && cardSize.height > 0 ? cardSize.height : 792;
  const bodyW = Math.max(1, cw - CARD_BORDER_PX * 2 - padX * 2);
  const bodyH = Math.max(1, ch - CARD_BORDER_PX * 2 - HEADER_HEIGHT_PX - padY * 2);
  const cols = Math.max(20, Math.floor(bodyW / cellW));
  const rows = Math.max(5, Math.floor(bodyH / lineH));
  return { font, fontSize, lineH, cellW, padX, padY, cols, rows };
}

export function openLivePeekOverlay(terminal, rootSize = null, cardSize = null, veil = null) {
  const rect = peekPopupRect(rootSize, cardSize);
  const layout = peekSheetLayout(terminal);
  if (veil && layout?.children?.[0]?.content?.props) {
    layout.children[0].content.props.veil = veil;
  }
  return openOverlay({
    kind: "popup",
    ...rect,
    frame: "none",
    layout,
  });
}

export function parseAnsiSnapshot(stdout) {
  if (typeof stdout !== "string" || !stdout.length) return null;
  try {
    const parsed = JSON.parse(stdout);
    if (!parsed?.ok || !Array.isArray(parsed.rows)) return null;
    return {
      rows: parsed.rows,
      actualCols: Number.isFinite(parsed.actualCols) ? parsed.actualCols : null,
      actualRows: Number.isFinite(parsed.actualRows) ? parsed.actualRows : null,
    };
  } catch {
    return null;
  }
}

export function parsePlainSnapshot(stdout, targetRows = 38) {
  if (typeof stdout !== "string" || !stdout.length) return null;
  let text = stdout;
  try {
    const parsed = JSON.parse(stdout);
    if (typeof parsed?.text === "string") text = parsed.text;
  } catch {}
  let lines = text.replace(/\r/g, "").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > MAX_PLAIN_SNAPSHOT_LINES) lines = lines.slice(-MAX_PLAIN_SNAPSHOT_LINES);
  if (lines.length > targetRows) lines = lines.slice(-targetRows);
  return {
    rows: lines.map((line) => (line.length ? [[0, line.length, line, null, null, 0]] : [])),
    actualCols: null,
    actualRows: null,
  };
}

const MAX_SNAPSHOT_RUN_COLS = 12;

function isSimpleAsciiSingleCell(text, spanCols) {
  if (spanCols !== text.length || spanCols <= 0) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function coalesceSnapshotRuns(runs) {
  if (!Array.isArray(runs) || !runs.length) return [];
  const out = [];
  let cursorCol = 0;
  for (let i = 0; i < runs.length; i++) {
    const runItem = runs[i];
    const anchored = runItem.length >= 6 && typeof runItem[0] === "number";
    const col = anchored ? runItem[0] : cursorCol;
    const rawText = anchored ? runItem[2] : runItem[0];
    const text = typeof rawText === "string" && rawText.length ? rawText : " ";
    const spanCols = anchored ? runItem[1] : (rawText ? rawText.length : 1);
    const fgCode = (anchored ? runItem[3] : runItem[1]) ?? null;
    const bgCode = (anchored ? runItem[4] : runItem[2]) ?? null;
    const flags = (anchored ? runItem[5] : runItem[3]) ?? 0;
    cursorCol = col + spanCols;
    const prev = out.length ? out[out.length - 1] : null;
    const hasBg = bgCode !== null || Boolean(flags & 4);
    const blankPlainBoundary = !hasBg && (text.trim() === "" || Boolean(prev && prev[2].trim() === ""));
    const multiSpaceBoundary = !hasBg && prev && prev[2].endsWith(" ") && text.startsWith(" ");
    if (prev && col === prev[0] + prev[1]
        && prev[3] === fgCode && prev[4] === bgCode && prev[5] === flags
        && !blankPlainBoundary
        && !multiSpaceBoundary
        && prev[1] + spanCols <= MAX_SNAPSHOT_RUN_COLS
        && isSimpleAsciiSingleCell(prev[2], prev[1])
        && isSimpleAsciiSingleCell(text, spanCols)) {
      prev[1] += spanCols;
      prev[2] += text;
    } else {
      out.push([col, spanCols, text, fgCode, bgCode, flags]);
    }
  }
  return out;
}

function hasNonBlankCell(row, maxCols = null) {
  const cells = Array.isArray(row?.cells) ? row.cells : [];
  const limit = Number.isFinite(maxCols) ? Math.max(0, Math.floor(maxCols)) : Infinity;
  let col = 0;
  for (let i = 0; i < cells.length && col < limit; i++) {
    const cell = cells[i];
    if (cell?.wide) return true;
    if (typeof cell?.text === "string" && cell.text.length && cell.text !== " ") return true;
    col += 1;
  }
  return false;
}

export function parseTerminalRowsSnapshot(result, targetRows = 38, { truncatedHead = false, maxCols = null } = {}) {
  if (!result || !Array.isArray(result.rows)) return null;
  const limit = Number.isFinite(maxCols) ? Math.max(0, Math.floor(maxCols)) : Infinity;
  let rows = result.rows;
  let lastNonEmpty = -1;
  for (let idx = rows.length - 1; idx >= 0; idx--) {
    if (hasNonBlankCell(rows[idx], limit)) { lastNonEmpty = idx; break; }
  }
  const neededRows = Math.max(1, Number.isFinite(targetRows) ? Math.floor(targetRows) : 38);
  if (truncatedHead && lastNonEmpty < neededRows - 1) return null;
  if (rows.length > targetRows) {
    if (lastNonEmpty >= 0) {
      const start = Math.max(0, lastNonEmpty - targetRows + 1);
      rows = rows.slice(start, start + targetRows);
    } else {
      rows = rows.slice(-targetRows);
    }
  }
  return {
    rows: rows.map((row) => {
      const cells = Array.isArray(row?.cells) ? row.cells : [];
      if (!cells.length) return [];
      const runs = [];
      let i = 0;
      let col = 0;
      while (i < cells.length && col < limit) {
        const cell = cells[i];
        const ch = typeof cell?.text === "string" && cell.text.length ? cell.text : " ";
        const wide = Boolean(cell?.wide);
        if (!wide && ch === " ") {
          col += 1;
          i += 1;
          continue;
        }
        if (wide) {
          runs.push([col, 2, ch, null, null, 0]);
          col += 2;
          i += 1;
          continue;
        }
        const startCol = col;
        let text = "";
        let span = 0;
        let lastLen = 0;
        let lastSpan = 0;
        const firstNonAscii = ch.charCodeAt(0) > 0x7e;
        while (i < cells.length && col < limit && span < MAX_SNAPSHOT_RUN_COLS) {
          const cur = cells[i];
          if (cur?.wide) break;
          const cCh = typeof cur?.text === "string" && cur.text.length ? cur.text : " ";
          if (cCh === " ") {
            const next = i + 1 < cells.length ? cells[i + 1] : null;
            const nextText = typeof next?.text === "string" && next.text.length ? next.text : " ";
            if (!next || (!next.wide && nextText === " ")) break;
          }
          const curNonAscii = cCh.charCodeAt(0) > 0x7e;
          if (text.length && curNonAscii !== firstNonAscii) break;
          text += cCh;
          span += 1;
          col += 1;
          i += 1;
          if (cCh !== " ") {
            lastLen = text.length;
            lastSpan = span;
          }
        }
        if (lastLen) runs.push([startCol, lastSpan, text.slice(0, lastLen), null, null, 0]);
      }
      return runs;
    }),
    actualCols: null,
    actualRows: rows.length,
  };
}

const coalescedRowsCache = new WeakMap();
function getCoalescedSnapshotRows(snapshotRows) {
  if (!Array.isArray(snapshotRows) || !snapshotRows.length) return [];
  let cached = coalescedRowsCache.get(snapshotRows);
  if (!cached) {
    cached = snapshotRows.map(coalesceSnapshotRuns);
    coalescedRowsCache.set(snapshotRows, cached);
  }
  return cached;
}

function resolveAnsiColor(code, t, fallback = null) {
  if (code == null) return fallback;
  if (typeof code === "number" && code >= 0 && code <= 15) return t[`ansi${code}`] ?? fallback;
  if (typeof code === "string" && code.startsWith("#")) return code;
  return fallback;
}

function renderSnapshotRow(t, runs, lineH, cellW, cols) {
  const rowW = cols * cellW;
  const row = div()
    .relative()
    .w(rowW)
    .flex_none()
    .h(lineH)
    .overflow_hidden();
  if (!Array.isArray(runs) || !runs.length) {
    return row;
  }
  return row.children(runs.map(([col, spanCols, text, fgCode, bgCode, flags = 0]) => {
    const inverse = Boolean(flags & 4);
    const fg = resolveAnsiColor(fgCode, t, inverse ? t.surface : t.foreground);
    const bg = resolveAnsiColor(bgCode, t, inverse ? t.foreground : null);
    let span = div()
      .absolute()
      .top(0)
      .left(col * cellW)
      .h(lineH)
      .flex()
      .items_center()
      .whitespace_nowrap()
      .text_color(fg);
    if (bg) span = span.w(Math.min(rowW - col * cellW, spanCols * cellW + 0.5)).bg(bg);
    if (flags & 1) span = span.font_bold();
    else span = span.font_medium();
    if (flags & 2) span = span.opacity(0.55);
    return span.child(text && text.length ? text : " ");
  }));
}

function renderSnapshotBody(t, snapshotRows, opacity, fadeMs, cardSize = null) {
  const { font, fontSize, lineH, cellW, padX, padY, cols, rows } = peekTerminalMetrics(cardSize);
  const coalesced = getCoalescedSnapshotRows(snapshotRows);
  const shown = coalesced.length > rows ? coalesced.slice(-rows) : coalesced;
  const body = v_flex()
    .id("peek-snapshot-body")
    .size_full()
    .overflow_hidden()
    .px(padX)
    .pt(padY + SNAPSHOT_BASELINE_Y_PX)
    .pb(Math.max(0, padY - SNAPSHOT_BASELINE_Y_PX))
    .font_family(font)
    .text_size(fontSize)
    .text_color(t.foreground)
    .opacity(opacity)
    .transition("opacity", { duration: fadeMs, easing: "ease-out" });
  if (shown.length) {
    body.children(shown.map((runs) => renderSnapshotRow(t, runs, lineH, cellW, cols)));
  }
  return body;
}

export function keepSpace(terminal, parent) {
  const machine = terminal?.includes("/") ? terminal.split("/")[0] : null;
  const all = spaces();
  const shown = all.find((s) => s.active) ?? all[0];
  if ((shown?.machine ?? null) === machine) return shown;
  const there = all.filter((s) => (s.machine ?? null) === machine);
  if (there.length < 2) return there[0];
  const allPanes = panes();
  const allTerminals = terminals();
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const tab = allPanes.find((p) => p.terminal === parent)?.tab;
    const space = there.find((s) => s.tabs.some((c) => c.id === tab));
    if (space) return space;
    parent = allTerminals.find((t) => t.address === parent)?.parent;
  }
  return there[0];
}

function statusIndicator(t, status) {
  if (status === "working") {
    return h_flex().flex_none().gap(4).items_center()
      .child(activityIndicator(t).id("working-activity").size(12).flex_none())
      .child(div().text_size(11).text_color(t.muted).child("Working"));
  }
  if (status === "blocked") {
    return h_flex().flex_none().px(6).h(18).rounded(9).items_center().bg(withAlpha(t.blocked, "26"))
      .text_size(10).font_semibold().text_color(t.blockedText).child("Needs You");
  }
  if (status === "done") {
    return h_flex().flex_none().gap(5).items_center()
      .child(div().size(7).rounded(4).bg(t.done))
      .child(div().text_size(11).text_color(t.done).child("Finished"));
  }
  if (status === "idle") {
    return h_flex().flex_none().gap(5).items_center()
      .child(div().size(7).rounded(4).border(1.5).border_color(t.idle ?? t.dim))
      .child(div().text_size(11).text_color(t.dim).child("Idle"));
  }
  return null;
}

export function renderPeekHeader(terminal, { interactive = true, onClose = null, onKeep = null, idCopy = null } = {}) {
  const t = palette();
  const { look, reduced } = renderLook(t), solid = look.contrast || look.solid;
  const cfg = settings() ?? {};
  const k = terminals().find((term) => term.address === terminal);
  const program = resolveProgram(k);
  const status = agents().find((agent) => agent.address === terminal)?.status ?? k?.status ?? null;
  const home = panes().some((pane) => pane.terminal === terminal);
  const space = home ? null : keepSpace(terminal, k?.parent);
  const pic = programGlyph(program, t, 14, t.foreground);
  const raw = k?.name || k?.template || program?.name || terminal || "";
  const title = cleanAgentTitle(raw, program, k?.app) || program?.name || terminal || "";
  const close = (cx) => {
    if (idCopy?.closed) return;
    cx.stop_propagation();
    if (onClose) return onClose(cx);
    sendPeekCommand("dismiss", props()?.overlay);
  };
  const keepAction = (cx) => {
    if (idCopy?.closed) return;
    cx.stop_propagation();
    if (onKeep) return onKeep(cx, { home, space });
    sendPeekCommand(home ? "go" : "keep", props()?.overlay);
  };
  const header = h_flex()
    .relative()
    .size_full()
    .rounded_t(16.5)
    .overflow_hidden()
    .px(12)
    .gap(8)
    .items_center()
    .text_size(12)
    .bg(glassMaterial(t, look).fill)
    .border_b(1)
    .border_color(t.border);
  if (pic) header.child(pic);
  header.child(div().truncate().font_semibold().text_color(t.foreground).child(title));
  const badge = statusIndicator(t, status);
  if (badge) header.child(badge);
  header.child(div().flex_1());
  const controls = h_flex().flex_none().gap(6).items_center();
  if (typeof terminal === "string" && terminal.length) {
    const copied = idCopy?.copiedTerminal === terminal, hovered = Boolean(idCopy?.idHovered);
    const motion = { duration: reduced ? 0 : copied ? 140 : 160, easing: "ease-out" };
    const id = interactive ? "peek-terminal-id" : "peek-sheet-terminal-id";
    const key = `${id}-${terminal}`;
    const chip = focusHalo(h_flex().id(id).relative()
      .h(24).px(9).gap(4).max_w(130).flex_none().items_center()
      .font_family(cfg.font_family ?? cfg.font ?? "monospace").text_size(11)
      .bg(t.raised).text_color(copied || solid ? t.foreground : t.muted), t, 12);
    const hover = s => s.bg(t.hover).text_color(t.foreground);
    if (!interactive) {
      chip.child(div().size(10).flex_none().opacity(solid ? 1 : 0.72).child(svg(COPY_ICON).size(10)))
        .child(div().min_w(0).truncate().child(terminal));
    } else {
      chip.child(div().id(`${key}-fill`).absolute().inset_0().rounded(12)
        .bg(solid ? t.selected : look.dark ? "#7fb59930" : "#38755622")
        .opacity(copied ? 1 : 0).transition("opacity", motion))
        .child(div().relative().size(10).flex_none()
          .child(div().id(`${key}-copy`).size(10).opacity(copied ? 0 : hovered || solid ? 1 : 0.72)
            .transition("opacity", { duration: reduced ? 0 : 80, easing: "ease-out" })
            .when(!copied, el => el.child(svg(COPY_ICON).size(10))))
          .child(div().id(`${key}-check`).absolute().top(0).left(0).h(10).w(copied ? 10 : 0).overflow_hidden()
            .transition("width", copied ? motion : 0)
            .when(copied, el => el.role("status").accessibility_label(`Copied Terminal ID ${terminal}`)
              .child(svg(CHECK_ICON).size(10).flex_none()
                .text_color(solid ? t.done : look.dark ? "#a3e5b7" : "#24733e")))))
        .child(div().min_w(0).truncate().child(terminal));
      if (!copied) chip.when(hovered, hover).hover(hover);
      if (idCopy) {
        chip.role("button").accessibility_label(`Copy Terminal ID ${terminal}`).tooltip(`Copy ${terminal}`).cursor_pointer()
          .active(s => s.bg(t.selected))
          .on_hover((over, cx) => { if (idCopy.closed || idCopy.idHovered === over) return; idCopy.idHovered = over; cx.notify(); })
          .on_mouse_down("left", (_e, cx) => { if (!idCopy.closed) cx.stop_propagation(); })
          .on_click((_e, cx) => { if (idCopy.closed) return; cx.stop_propagation(); idCopy.copyId(terminal, cx); });
      }
    }
    controls.child(chip);
  }
  if (home || space) {
    const label = home ? "Go to Pane" : "Keep as Tab";
    const keepEl = focusHalo(h_flex()
      .id(interactive ? "peek-keep" : "peek-sheet-keep")
      .h(24)
      .px(9)
      .gap(5)
      .flex_none()
      .items_center()
      .bg(t.raised)
      .text_color(t.foreground)
      .when(interactive, (el) => el
        .hover((s) => s.bg(t.hover))
        .active((s) => s.bg(t.selected))
        .role("button")
        .accessibility_label(label)
        .tooltip(label)
        .cursor_pointer()
        .on_click((_event, cx) => keepAction(cx)))
      .child(svg("mods/echo-agents/arrow-up-right.svg").size(12).flex_none())
      .child(div().text_size(11).child(label)), t, 12);
    controls.child(keepEl);
  }
  const closeHovered = Boolean(interactive && idCopy?.closeHovered);
  const closeInk = solid ? t.foreground : (look.dark ? "#f5f5f7" : "#1d1d1f");
  const closeHover = s => s.bg(solid ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
    .border_color(solid ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
  const closeActive = s => s.bg(solid ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
    .border_color(solid ? t.border : (look.dark ? "#ffffff36" : "#00000022"));
  controls.child(focusHalo(h_flex()
    .id(interactive ? "peek-close" : "peek-sheet-close")
    .size(24)
    .flex_none()
    .items_center()
    .justify_center()
    .when(interactive, (el) => el
      .hover(closeHover)
      .active(closeActive)
      .role("button")
      .accessibility_label("Close Peek")
      .tooltip("Close")
      .cursor_pointer()
      .on_hover((over, cx) => {
        if (!idCopy || idCopy.closed || idCopy.closeHovered === over) return;
        idCopy.closeHovered = over;
        cx.notify();
      })
      .on_mouse_down("left", (_event, cx) => { if (!idCopy?.closed) cx.stop_propagation(); })
      .on_click((_event, cx) => close(cx)))
    .child(svg("mods/echo-pane/close.svg").size(12).flex_none()
      .text_color(closeHovered ? closeInk : t.dim)), t, 12)
    .when(closeHovered, closeHover));
  return header.child(controls);
}

export function extractCell00Veil(snapshotRows, cardSize = null) {
  const row0 = Array.isArray(snapshotRows) && Array.isArray(snapshotRows[0]) ? snapshotRows[0] : [];
  const runs = [];
  let cursorCol = 0;
  for (const runItem of row0) {
    const anchored = runItem.length >= 6 && typeof runItem[0] === "number";
    const col = anchored ? runItem[0] : cursorCol;
    const text = anchored ? runItem[2] : runItem[0];
    const spanCols = anchored ? runItem[1] : (text ? text.length : 1);
    const fgCode = (anchored ? runItem[3] : runItem[1]) ?? null;
    const bgCode = (anchored ? runItem[4] : runItem[2]) ?? null;
    const flags = (anchored ? runItem[5] : runItem[3]) ?? 0;
    cursorCol = col + spanCols;
    if (col >= 2) break;
    const keepCols = Math.min(spanCols, 2 - col);
    if (keepCols <= 0) continue;
    const clipped = typeof text === "string" ? text.slice(0, keepCols) : " ";
    runs.push([col, keepCols, clipped, fgCode, bgCode, flags]);
  }
  return { runs, cardSize };
}

// Herdr broadcasts mod commands to every shown copy. Include the popup ID so
// cleanup from a replaced header cannot dismiss or disown a newer popup.
function sendPeekCommand(action, overlay) {
  if (overlay) run(`echo-agents.peek-${action}:${overlay}`);
}

export class PeekHeader extends View {
  init(_props, cx) {
    this.closed = false;
    this.dismissSent = false;
    const p = props() ?? {};
    this.terminal = p.terminal ?? null;
    this.idHovered = false;
    this.closeHovered = false;
    this.copiedTerminal = null;
    this.idCopyTimer = null;
    this.overlay = p.overlay ?? null;
    this.veil = p.veil ?? null;
    this.veilActive = !checking() && Boolean(this.veil);
    this.veilTimer = null;
    if (this.veilActive && cx?.timer?.after) {
      this.veilTimer = cx.timer.after(VEIL_HOLD_MS, (doneCx) => {
        this.veilTimer = null;
        if (this.closed) return;
        this.veilActive = false;
        doneCx?.notify?.();
      });
    }
  }

  copyId(terminal, cx) {
    if (this.closed) return;
    cx.write_to_clipboard(terminal);
    this.copiedTerminal = terminal;
    this.idCopyTimer?.cancel();
    this.idCopyTimer = cx.timer.after(1200, doneCx => {
      this.idCopyTimer = null;
      if (this.closed) return;
      this.copiedTerminal = null;
      doneCx.notify();
    });
    cx.notify();
  }

  clearCopy() {
    this.idCopyTimer?.cancel();
    this.idCopyTimer = null;
    this.copiedTerminal = null;
    this.idHovered = false;
    this.closeHovered = false;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearCopy();
    this.veilTimer?.cancel?.();
    this.veilTimer = null;
    if (!this.dismissSent && !checking()) {
      this.dismissSent = true;
      sendPeekCommand("outside-closed", this.overlay);
    }
  }

  render() {
    if (this.closed) return div();
    const p = props();
    const terminal = p && Object.hasOwn(p, "terminal") ? p.terminal : this.terminal;
    if (terminal !== this.terminal) {
      this.clearCopy();
      this.terminal = terminal;
    }
    const header = renderPeekHeader(terminal, {
      idCopy: this,
      onClose: () => {
        if (this.closed) return;
        this.dismissSent = true;
        sendPeekCommand("dismiss", this.overlay);
      },
      onKeep: (_cx, { home }) => {
        if (this.closed) return;
        this.dismissSent = true;
        sendPeekCommand(home ? "go" : "keep", this.overlay);
      },
    });
    if (!this.veilActive || !this.veil) return header;
    const t = palette();
    const { font, fontSize, lineH, cellW, padX, padY } = peekTerminalMetrics(this.veil.cardSize ?? null);
    const patchW = Math.ceil(cellW * 2) + 1;
    const patchH = Math.ceil(lineH) + SNAPSHOT_BASELINE_Y_PX + 1;
    const patch = div()
      .id("peek-attach-veil")
      .relative()
      .w(patchW)
      .h(patchH)
      .overflow_hidden()
      .bg(t.surface)
      .font_family(font)
      .text_size(fontSize)
      .text_color(t.foreground);
    const runs = Array.isArray(this.veil.runs) ? this.veil.runs : [];
    if (runs.length) {
      patch.children(runs.map(([col, spanCols, text, fgCode, bgCode, flags = 0]) => {
        const inverse = Boolean(flags & 4);
        const fg = resolveAnsiColor(fgCode, t, inverse ? t.surface : t.foreground);
        const bg = resolveAnsiColor(bgCode, t, inverse ? t.foreground : null);
        let span = div()
          .absolute()
          .top(SNAPSHOT_BASELINE_Y_PX)
          .left(1 + col * cellW)
          .h(lineH)
          .flex()
          .items_center()
          .whitespace_nowrap()
          .text_color(fg);
        if (bg) span = span.w(spanCols * cellW + 0.5).bg(bg);
        if (flags & 1) span = span.font_bold();
        else span = span.font_medium();
        if (flags & 2) span = span.opacity(0.55);
        return span.child(text && text.length ? text : " ");
      }));
    }
    return div()
      .size_full()
      .relative()
      .child(header)
      .child(div()
        .absolute()
        .left(Math.max(0, padX - 1))
        .bottom(0)
        .size(1)
        .child(Popup.new("peek-attach-veil-popup", div().size(1))
          .anchor("top_left")
          .content(div().pt(padY).child(patch))));
  }
}

function snapshotHelperPath() {
  const base = typeof appHome === "function" ? appHome() : null;
  return base ? `${base}/mods/echo-agents/peek-snapshot.py` : null;
}

export class PeekSheetMotion extends View {
  init(_props, cx) {
    this.phase = "seeding";
    this.primed = false;
    this.layoutReady = false;
    this.snapshotReady = false;
    this.snapshotGeneration = 0;
    this.prewarmed = false;
    this.closed = false;
    this.liveOverlay = null;
    this.closeAction = "dismiss";
    this.openCapTimer = null;
    this.prewarmWaitTimer = null;
    this.handoffTimer = null;
    this.snapshotClearTimer = null;
    this.snapshotHideTimer = null;
    this.finishTimer = null;
    this.snapshotCapTimer = null;
    this.refreshTimer = null;
    this.rootSize = null;
    this.cardSize = null;
    this.rawRootSize = null;
    this.rawCardSize = null;
    this.snapshotRows = [];
    this.snapshotOpacity = 1;
    this.snapshotFadeMs = 0;
    this.snapshotSettledHidden = false;
    const p = props() ?? {};
    this.terminal = p.terminal ?? null;
    this.overlay = p.overlay ?? null;
    this.detachedSubagent = Boolean(this.terminal) && !panes().some((pane) => pane.terminal === this.terminal);
    this.handle = cx?.focus_handle?.();
    if (!checking()) this.handle?.focus?.();
    if (checking() || !this.terminal) return;

    const openCapMs = this.detachedSubagent ? SUBAGENT_SNAPSHOT_CAP_MS : OPEN_SNAPSHOT_CAP_MS;
    this.openCapTimer = cx?.timer?.after?.(openCapMs, (capCx) => {
      this.openCapTimer = null;
      this.snapshotReady = true;
      this.maybeBegin(capCx);
    });
    if (this.detachedSubagent) {
      // Prewarm detached headless subagents at exact Peek dimensions immediately so their
      // SIGWINCH redraw completes before we capture the opening 135x38 snapshot.
      this.startSubagentPrewarm(cx);
      this.prewarmWaitTimer = cx?.timer?.after?.(SUBAGENT_PREWARM_WAIT_MS, (waitCx) => {
        this.prewarmWaitTimer = null;
        if (this.closed || this.phase !== "seeding") return;
        this.loadSnapshot(waitCx, { initial: true });
      });
    } else {
      this.loadSnapshot(cx, { initial: true });
    }
    cx?.spawn?.(async (taskCx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (this.closed) return;
        const [command, overlay] = cmd.split(":");
        if (!this.liveOverlay || overlay !== this.liveOverlay) continue;
        if (command === "peek-dismiss") this.requestClose(taskCx, "dismiss");
        else if (command === "peek-keep") this.requestClose(taskCx, "keep");
        else if (command === "peek-go") this.requestClose(taskCx, "go");
        else if (command === "peek-outside-closed") this.handlePopupAlreadyClosed(taskCx);
      }
    });
  }

  async captureSnapshot(maxMs = 55) {
    const generation = this.snapshotGeneration;
    const capture = work => whenWindowVisible(() => !this.closed && generation === this.snapshotGeneration ? work() : null);
    const { cols, rows } = peekTerminalMetrics(this.cardSize);
    const script = snapshotHelperPath();
    if (script && typeof exec === "function") {
      try {
        const res = await capture(() => exec("python3", [script, "observe", this.terminal, String(cols), String(rows), "4", String(maxMs)], { timeout: 1500 }));
        if (res?.code === 0) {
          const parsed = parseAnsiSnapshot(res.stdout);
          if (parsed) return parsed;
        }
      } catch {}
    }
    if (this.closed || generation !== this.snapshotGeneration) return null;
    if (typeof herdr.terminalRows === "function") {
      try {
        const nativeSnap = await capture(() => {
          const probe = herdr.terminalRows(this.terminal, 0, 0);
          if (!probe || !Number.isFinite(probe.total)) return null;
          const total = Math.max(0, Math.floor(probe.total));
          if (total === 0) return { rows: [], actualCols: null, actualRows: 0 };
          const take = Math.min(128, total);
          const from = Math.max(0, total - take);
          return parseTerminalRowsSnapshot(
            herdr.terminalRows(this.terminal, from, take),
            rows,
            { truncatedHead: from > 0, maxCols: cols },
          );
        });
        if (nativeSnap) return nativeSnap;
      } catch {}
    }
    if (this.closed || generation !== this.snapshotGeneration) return null;
    try {
      const res = await capture(() => hc(["read", "--json", this.terminal]));
      if (res?.code === 0 && typeof res.stdout === "string") {
        return parsePlainSnapshot(res.stdout, rows);
      }
    } catch {}
    return null;
  }

  startSubagentPrewarm(cx) {
    if (this.prewarmed || this.closed || !this.detachedSubagent || checking()) return;
    const script = snapshotHelperPath();
    if (!script || typeof exec !== "function") return;
    this.prewarmed = true;
    const { cols, rows } = peekTerminalMetrics(this.cardSize);
    cx?.spawn?.(async () => {
      try {
        await whenWindowVisible(() => {
          if (!this.closed && this.phase === "seeding")
            return exec("python3", [script, "prewarm", this.terminal, String(cols), String(rows), String(SUBAGENT_PREWARM_HOLD_MS)], { timeout: 2000 });
        });
      } catch {}
    });
  }

  loadSnapshot(cx, { silent = false, initial = false } = {}) {
    if (!this.terminal || this.closed) return;
    if (silent) {
      if (this.phase !== "live") return;
      if (!windowVisible()) { this.snapshotOnShow = true; return; }
      this.snapshotOnShow = false;
      if (this.silentInFlight) {
        this.silentPending = true;
        return;
      }
      this.silentInFlight = true;
    }
    const generation = ++this.snapshotGeneration;
    cx.spawn(async taskCx => {
      const snap = await this.captureSnapshot();
      if (silent) this.silentInFlight = false;
      if (this.closed || generation !== this.snapshotGeneration) return;
      if (snap && (silent || this.phase !== "live")) {
        this.snapshotRows = snap.rows;
      }
      if (initial) {
        this.openCapTimer?.cancel?.();
        this.openCapTimer = null;
        this.snapshotReady = true;
        if (!this.maybeBegin(taskCx) && !silent) taskCx?.notify?.();
      } else if (silent && this.silentPending) {
        this.silentPending = false;
        this.loadSnapshot(taskCx, { silent: true });
      } else if (!silent && this.phase !== "live") {
        taskCx?.notify?.();
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.openCapTimer?.cancel?.();
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.prewarmWaitTimer?.cancel?.();
    this.handoffTimer?.cancel?.();
    this.snapshotClearTimer?.cancel?.();
    this.snapshotHideTimer?.cancel?.();
    this.finishTimer?.cancel?.();
    this.snapshotCapTimer?.cancel?.();
    this.refreshTimer?.cancel?.();
    this.closeLiveOverlay();
    this.handle?.release?.();
  }

  closeLiveOverlay() {
    const id = this.liveOverlay;
    this.liveOverlay = null;
    if (id) closeOverlay(id);
    return Boolean(id);
  }

  onLayoutPrimed(cx) {
    this.layoutReady = true;
    this.maybeBegin(cx);
  }

  maybeBegin(cx) {
    if (this.closed || this.phase !== "seeding" || !this.layoutReady || !this.snapshotReady) return false;
    this.begin(cx);
    return true;
  }

  begin(cx) {
    if (this.closed || this.phase !== "seeding") return;
    this.openCapTimer?.cancel?.();
    this.openCapTimer = null;
    this.prewarmWaitTimer?.cancel?.();
    this.prewarmWaitTimer = null;
    this.phase = "opening";
    const delay = reduceMotion() ? REDUCED_MS : OPEN_HANDOFF_MS;
    this.handoffTimer = cx.timer.after(delay, (timerCx) => this.mountLive(timerCx));
    cx.notify();
  }

  mountLive(cx) {
    if (this.closed || this.phase !== "opening") return;
    this.handoffTimer = null;
    const live = terminals().some((term) => term.address === this.terminal && term.state === "live");
    if (!live) {
      this.startClosingSlide(cx);
      return;
    }
    this.phase = "live";
    this.placeLive(cx);
    if (!checking() && cx?.timer?.every) {
      this.refreshTimer = cx.timer.every(SNAPSHOT_REFRESH_MS, (tickCx) => {
        if (this.phase === "live" && !this.closed) this.loadSnapshot(tickCx, { silent: true });
      });
    }
  }

  placementKey() {
    return JSON.stringify([safeZoom(), peekPopupRect(this.rootSize, this.cardSize)]);
  }

  placeLive(cx) {
    this.livePlacement = this.placementKey();
    this.closeLiveOverlay();
    this.snapshotClearTimer?.cancel?.();
    this.snapshotHideTimer?.cancel?.();
    this.snapshotHideTimer = null;
    this.snapshotSettledHidden = false;
    const veil = extractCell00Veil(this.snapshotRows, this.cardSize);
    this.liveOverlay = openLivePeekOverlay(this.terminal, this.rootSize, this.cardSize, veil);
    // Keep the underlying header and pixel-aligned snapshot visible while Ghostty attaches,
    // while PeekHeader's lightweight cell-(0,0) Popup patch masks the temporary (0,0) cursor.
    this.snapshotOpacity = 1;
    this.snapshotFadeMs = 0;
    this.snapshotClearTimer = cx.timer.after(SNAPSHOT_BRIDGE_MS, (clearCx) => {
      this.snapshotClearTimer = null;
      if (this.closed || this.phase !== "live") return;
      const reduced = reduceMotion();
      this.snapshotFadeMs = reduced ? 0 : SNAPSHOT_FADE_MS;
      this.snapshotOpacity = 0;
      if (reduced) {
        this.snapshotSettledHidden = true;
      } else if (clearCx?.timer?.after) {
        this.snapshotHideTimer?.cancel?.();
        this.snapshotHideTimer = clearCx.timer.after(SNAPSHOT_FADE_MS, (hideCx) => {
          this.snapshotHideTimer = null;
          if (this.closed || this.phase !== "live" || this.snapshotOpacity !== 0) return;
          this.snapshotSettledHidden = true;
          hideCx?.notify?.();
        });
      }
      clearCx?.notify?.();
    });
    cx?.notify?.();
  }

  handlePopupAlreadyClosed(cx) {
    this.liveOverlay = null;
    if (this.phase === "preparing-close" || this.phase === "closing") return;
    this.closeAction = "dismiss";
    this.startClosingSlide(cx);
  }

  requestClose(cx, action = "dismiss") {
    if (this.closed || this.phase === "preparing-close" || this.phase === "closing") return;
    this.snapshotGeneration++;
    this.closeAction = action;
    this.openCapTimer?.cancel?.();
    this.openCapTimer = null;
    this.prewarmWaitTimer?.cancel?.();
    this.prewarmWaitTimer = null;
    this.refreshTimer?.cancel?.();
    this.refreshTimer = null;
    this.snapshotClearTimer?.cancel?.();
    this.snapshotClearTimer = null;
    this.snapshotHideTimer?.cancel?.();
    this.snapshotHideTimer = null;
    if (this.phase !== "live") {
      this.handoffTimer?.cancel?.();
      this.handoffTimer = null;
      this.startClosingSlide(cx);
      return;
    }
    this.phase = "preparing-close";
    let proceeded = false;
    const proceed = (nextCx, rows = null) => {
      if (proceeded || this.closed) return;
      proceeded = true;
      this.snapshotCapTimer?.cancel?.();
      this.snapshotCapTimer = null;
      if (Array.isArray(rows)) this.snapshotRows = rows;
      this.startClosingSlide(nextCx);
    };
    this.snapshotCapTimer = cx.timer.after(CLOSE_SNAPSHOT_CAP_MS, (capCx) => proceed(capCx));
    cx?.spawn?.(async (taskCx) => {
      const snap = await this.captureSnapshot(CLOSE_SNAPSHOT_CAP_MS);
      proceed(taskCx, snap?.rows ?? null);
    });
  }

  startClosingSlide(cx) {
    if (this.closed || this.phase === "closing") return;
    this.snapshotClearTimer?.cancel?.();
    this.snapshotClearTimer = null;
    this.snapshotHideTimer?.cancel?.();
    this.snapshotHideTimer = null;
    this.refreshTimer?.cancel?.();
    this.refreshTimer = null;
    this.snapshotGeneration++;
    const hadLive = this.closeLiveOverlay();
    const beginSlide = (slideCx) => {
      if (this.closed || this.phase === "closing") return;
      this.snapshotFadeMs = 0;
      this.snapshotOpacity = 1;
      this.snapshotSettledHidden = false;
      this.phase = "closing";
      const delay = reduceMotion() ? REDUCED_MS : CLOSE_FINISH_MS;
      this.finishTimer = slideCx.timer.after(delay, (doneCx) => this.finish(doneCx));
      slideCx?.notify?.();
    };
    if (hadLive && cx?.timer?.after) {
      this.snapshotCapTimer = cx.timer.after(0, (slideCx) => {
        this.snapshotCapTimer = null;
        beginSlide(slideCx);
      });
    } else {
      beginSlide(cx);
    }
  }

  finish(cx) {
    if (this.closed) return;
    this.finishTimer = null;
    const terminal = this.terminal;
    const action = this.closeAction;
    if (action === "go") {
      runWithInspector("pane.focus", { terminal });
    } else if (action === "keep") {
      const k = terminals().find((term) => term.address === terminal);
      const space = keepSpace(terminal, k?.parent);
      if (space && !space.active) selectWithInspector(space.id);
      run("terminal.keep", { terminal });
    } else {
      const f = focused();
      if (f?.terminal === terminal || f?.pane === null) focusMainPane();
    }
    this.close();
    if (this.overlay) closeOverlay(this.overlay);
    cx?.notify?.();
  }

  render(cx) {
    if (this.closed) return div();
    if (windowVisible() && this.snapshotOnShow && this.phase === "live") afterRender(this, cx, c => {
      if (this.snapshotOnShow) this.loadSnapshot(c, { silent: true });
    });
    if (this.rawRootSize) this.rootSize = logicalSize(this.rawRootSize);
    if (this.rawCardSize) this.cardSize = logicalSize(this.rawCardSize);
    const t = palette();
    const reduced = reduceMotion();
    const closing = this.phase === "closing";
    const seeding = this.phase === "seeding";
    const live = this.phase === "live";
    const placement = live && this.placementKey();
    const moving = live && placement !== this.livePlacement;
    const top = reduced ? 0 : seeding ? 16 : closing ? 14 : 0;
    const opacity = seeding || closing ? 0 : 1;
    const scrimDuration = reduced ? REDUCED_MS : closing ? CLOSE_FADE_MS : OPEN_SCRIM_MS;
    const slideDuration = reduced ? 0 : closing ? CLOSE_SLIDE_MS : OPEN_SLIDE_MS;
    const fadeDuration = reduced ? REDUCED_MS : closing ? CLOSE_FADE_MS : OPEN_FADE_MS;
    const root = div()
      .id("peek-sheet-root")
      .size_full()
      .relative()
      .on_size_change((size, cx) => {
        this.rawRootSize = size;
        this.rootSize = logicalSize(size);
        if (this.phase === "live" && this.placementKey() !== this.livePlacement) cx.notify();
      });
    if (this.handle && !live) {
      root.track_focus(this.handle).on_key_down((event, keyCx) => {
        if ((event.key ?? event.keystroke) !== "escape") return;
        keyCx.stop_propagation();
        if (this.phase === "seeding" || this.phase === "opening") this.requestClose(keyCx, "dismiss");
      });
    }
    root.child(div()
      .id("peek-sheet-scrim")
      .absolute()
      .inset_0()
      .bg(PEEK_DIM)
      .opacity(opacity)
      .transition("opacity", { duration: scrimDuration, easing: "ease-out" })
      .on_mouse_down("left", (_event, mouseCx) => {
        mouseCx.stop_propagation();
        if (this.phase === "seeding" || this.phase === "opening" || live) {
          this.requestClose(mouseCx, "dismiss");
        }
      }));
    const card = div()
      .id("peek-sheet-card")
      .w(`${Math.round(PEEK_WIDTH_RATIO * 100)}%`)
      .h(`${Math.round(PEEK_HEIGHT_RATIO * 100)}%`)
      .relative()
      .top(top)
      .opacity(opacity)
      .rounded(18)
      .overflow_hidden()
      .bg(t.surface)
      .border(1.5)
      .border_color(t.border)
      .shadow_xl()
      .on_size_change((size, cx) => {
        this.rawCardSize = size;
        this.cardSize = logicalSize(size);
        if (this.phase === "live" && this.placementKey() !== this.livePlacement) cx.notify();
      })
      .transition("top", { duration: slideDuration, easing: "ease-out" })
      .transition("opacity", { duration: fadeDuration, easing: "ease-out" })
      .on_mouse_down("left", (_event, mouseCx) => mouseCx.stop_propagation())
      .child(v_flex().size_full()
        .child((() => {
          const snapshotHidden = live && !moving && this.snapshotOpacity === 0;
          const omitHiddenBody = snapshotHidden && this.snapshotSettledHidden;
          return div().h(HEADER_HEIGHT_PX).flex_none().opacity(snapshotHidden ? 0 : 1)
            .when(!omitHiddenBody, el => el.child(renderPeekHeader(this.terminal, { interactive: false })));
        })())
        .child(v_flex().flex_1().min_h(0).w_full().bg(t.surface)
          .child(renderSnapshotBody(
            t,
            live && !moving && this.snapshotOpacity === 0 && this.snapshotSettledHidden ? [] : this.snapshotRows,
            moving ? 1 : this.snapshotOpacity,
            moving ? 0 : this.snapshotFadeMs,
            this.cardSize,
          ))));
    root.child(div()
      .id("peek-sheet-center")
      .absolute()
      .inset_0()
      .flex()
      .items_center()
      .justify_center()
      .child(card));
    if (moving) root.child(prime(`peek-replace-${placement}`, cx => {
      if (!this.closed && this.phase === "live" && this.placementKey() === placement && this.livePlacement !== placement)
        this.placeLive(cx);
    }));
    if (!this.primed) {
      this.primed = true;
      root.child(prime("peek-sheet-seed", (primeCx) => this.onLayoutPrimed(primeCx)));
    }
    return root;
  }
}

export { openAgentPeek };
