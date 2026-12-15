import { View, div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar, ScrollHandle, VirtualListScrollHandle } from "gpui-base";
import { ENTER_MS, EXIT_MS, isScrollThumbActive, palette, pillScrollbar, prime, reduceMotion, safeZoom, scrollCornerInset, scrollSideInset, scrollTopInset, setScrollbarHover, stopScrollThumbs, trackScrollThumb } from "./hig-ui.js";
import { codeLines, expandTabs } from "./notebook-code.js";
import { buildTableOfContents, visibleTableOfContents, tableOfContentsPath } from "./notebook-toc.js";
import { syntaxColors } from "./syntax.js";
import { isLight } from "./files/file-icons.js";
import { splitFindRuns } from "./files/file-find.js";
import { Icon, Markdown, TextButton, codeFont, codeSize } from "./views/ui.js";

const plainCodeMarkdown = (source) => {
  const runs = source.match(/`+/g) ?? [];
  const fence = "`".repeat(runs.reduce((n, run) => Math.max(n, run.length + 1), 3));
  return `${fence}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}`;
};

const PAGE_SIZE = 25;
const CELL_GAP = 8;
const CELL_PADDING = 8;
const HEADER_H = 32;
const HEADER_ROW_H = CELL_GAP + HEADER_H;
const CODE_PAD_TOP = 6;
const CODE_PAD_BOT = 8;
const EMPTY_BODY_H = 42;
const NBSP = "\u00a0";
const CODE_RUN_CHARS = 48;
const CHAR_WIDTH_RATIO = 0.62;
const MIN_BODY_MEASURED_H = 28;

// Pack consecutive same-kind tokens up to CODE_RUN_CHARS so long comments,
// strings, and plain expressions emit a handful of elements instead of two per word.
// Keywords stay unmerged across spaces (keeping markdown `# Title` heading tokens intact).
const compactCodeText = (text) =>
  text.replace(/ +/g, (run, off) =>
    off > 0 && off + run.length < text.length ? ` ${NBSP.repeat(run.length - 1)}` : NBSP.repeat(run.length),
  );

function compactFragments(fragments) {
  if (!fragments.length) return fragments;
  const out = [];
  for (let i = 0; i < fragments.length; i++) {
    const f = fragments[i];
    const last = out[out.length - 1];
    if (
      last &&
      last.kind === f.kind &&
      f.kind !== "keyword" &&
      last.text.length + f.text.length <= CODE_RUN_CHARS
    ) {
      last.text += f.text;
    } else {
      out.push({ text: f.text, kind: f.kind });
    }
  }
  return out;
}

function charDisplayWidth(cp) {
  if (cp < 0x1100) return 1;
  if (
    cp <= 0x115f ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f300
  ) return 2;
  return 1;
}

function textDisplayWidth(text) {
  let w = 0;
  for (let i = 0; i < text.length; i++) {
    const cu = text.charCodeAt(i);
    if (cu < 0x1100) {
      w += 1;
    } else {
      const cp = text.codePointAt(i);
      w += charDisplayWidth(cp);
      if (cp > 0xffff) i++;
    }
  }
  return w;
}

// Wrap one lexed line into fixed-height visual sub-lines of at most `maxCols`
// display columns. Preserves exact UTF-16 [colStart, colEnd) offsets so Find
// marks highlight accurately across wrapped continuations.
export function wrapLineFragments(line, maxCols) {
  const limit = Math.max(16, maxCols | 0);
  const rawFrags = line.fragments ?? [];
  if (!rawFrags.length) {
    return [{ subIndex: 0, colStart: 0, colEnd: 0, frags: [] }];
  }
  const fullText = line.text ?? "";
  if (fullText.length * 2 <= limit || textDisplayWidth(fullText) <= limit) {
    return [{
      subIndex: 0,
      colStart: 0,
      colEnd: fullText.length,
      frags: line.compact ?? compactFragments(rawFrags),
    }];
  }
  const rows = [];
  let cur = [];
  let curW = 0;
  let rowStart = 0;
  let charPos = 0;

  const flushRow = () => {
    rows.push({
      subIndex: rows.length,
      colStart: rowStart,
      colEnd: charPos,
      frags: compactFragments(cur),
    });
    cur = [];
    curW = 0;
    rowStart = charPos;
  };

  for (let i = 0; i < rawFrags.length; i++) {
    const f = rawFrags[i];
    const fw = textDisplayWidth(f.text);
    if (curW + fw <= limit) {
      cur.push({ text: f.text, kind: f.kind });
      curW += fw;
      charPos += f.text.length;
      continue;
    }
    // Break cleanly before this token if the current row already has content
    // and the token fits on a fresh row.
    if (cur.length > 0 && fw <= limit) {
      flushRow();
      cur.push({ text: f.text, kind: f.kind });
      curW = fw;
      charPos += f.text.length;
      continue;
    }
    // Single token wider than `limit`: slice cleanly along code-point boundaries.
    let segStart = 0;
    let idx = 0;
    while (idx < f.text.length) {
      const cp = f.text.codePointAt(idx);
      const cw = charDisplayWidth(cp);
      const step = cp > 0xffff ? 2 : 1;
      if (curW + cw > limit && (curW > 0 || idx > segStart)) {
        if (idx > segStart) {
          const piece = f.text.slice(segStart, idx);
          cur.push({ text: piece, kind: f.kind });
          charPos += piece.length;
          segStart = idx;
        }
        flushRow();
      }
      curW += cw;
      idx += step;
    }
    if (idx > segStart) {
      const tail = f.text.slice(segStart, idx);
      cur.push({ text: tail, kind: f.kind });
      charPos += tail.length;
    }
  }
  if (cur.length > 0 || rows.length === 0) flushRow();
  return rows;
}

function estimateMarkdownHeight(source, availWidth) {
  const text = String(source ?? "").trim();
  if (!text) return EMPTY_BODY_H;
  const cols = Math.max(36, Math.floor(Math.max(320, availWidth - 48) / 8.2));
  let visualLines = 0;
  const rawLines = text.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const ln = rawLines[i];
    if (!ln.trim()) {
      visualLines += 0.6;
    } else if (/^#{1,3}\s/.test(ln)) {
      visualLines += Math.max(1.8, Math.ceil(ln.length / Math.max(24, cols * 0.68)) * 1.45);
    } else {
      visualLines += Math.max(1, Math.ceil(ln.length / cols));
    }
  }
  return Math.max(56, Math.round(visualLines * 22 + 32));
}

function estimateCodeMdHeight(source, maxCols, lineHeight) {
  const lines = String(source ?? "").split("\n");
  const limit = Math.max(24, maxCols);
  let visual = 0;
  for (let i = 0; i < lines.length; i++) {
    const len = lines[i].length;
    visual += len <= limit ? 1 : Math.ceil(len / limit);
  }
  return Math.max(52, Math.round(visual * lineHeight + 28));
}

class NotebookRootView extends View {
  init(p) {
    this.preview = p.preview;
  }

  render(cx) {
    return this.preview.render(cx);
  }
}

class NotebookHeaderView extends View {
  init(p) {
    this.preview = p.preview;
    this.cell = p.cell;
  }

  render() {
    return this.preview.closed ? div() : this.preview.renderCellHeader(this.cell, palette());
  }
}

class NotebookBodyView extends View {
  init(p) {
    this.preview = p.preview;
    this.cell = p.cell;
  }

  render() {
    return this.preview.closed ? div() : this.preview.renderCellBody(this.cell, palette());
  }
}

function badge(text, t, color) {
  return div().flex_none().px(6).py(1).rounded(5).bg(t.hover)
    .text_size(10).font_semibold().text_color(color ?? t.muted).child(text);
}

export class NotebookPreview {
  constructor(notebook, options = {}) {
    this.notebook = notebook;
    this.onSelectionChange = options.onSelectionChange ?? null;
    this.copiedCell = null;
    this.copyTimer = null;
    this.copyReceipt = null;
    this.page = 0;
    this.codeCache = new Map();
    this.wrapCache = new Map();
    this.bodyHeights = new Map();
    this.collapsed = new Set();
    this.rawMarkdown = new Set();
    this.selectAllCode = false;
    this.selectCodeCells = new Set();
    this._pageCellsPage = -1;
    this._pageCellsList = [];
    this._rowsCache = null;
    this._rowsKey = null;
    this.toc = buildTableOfContents(notebook);
    this.tocCollapsed = new Set();
    this.tocSelected = this.toc[0]?.id ?? null;
    this.tocOpen = false;
    this.tocMounted = false;
    this.tocRailOpen = undefined;
    this.tocSeeding = false;
    this.tocRevealed = false;
    this.tocSerial = 0;
    this.tocTimer = null;
    this.width = 0;
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.jumpTarget = null;
    this.jumpSerial = 0;
    this.jumpPending = false;
    this.jumpPhase = 0;
    this.root = null;
    // Retained per-page cell header entities (exposed as `cellViews` for compatibility)
    // and per-page rich/selectable body entities. Never allocated during render.
    this.cellViews = new Map();
    this.bodyViews = new Map();
    // Persistent virtual list never swaps into a separate measuring pass.
    this.measuring = false;
    this.measureGeneration = 0;
    this.refreshBodies = false;
    this.firstVisible = 0;
    this.fontKey = null;
    this.measuredZoom = undefined;
    this.closed = false;
    this.scroll = null;
    this.tocScroll = null;
    this.findHit = null;
    this.findNeedsReveal = false;
    this.findRevealSerial = 0;
    this.findTargetRow = null;
  }

  init(cx) {
    this.scroll = VirtualListScrollHandle.new();
    this.tocScroll = ScrollHandle.new();
    this.root = cx.new(NotebookRootView, { preview: this });
    this.fontKey = `${codeFont()}\0${codeSize()}`;
    this.preparePage(cx);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    stopScrollThumbs(this);
    this.tocTimer?.cancel();
    this.tocTimer = null;
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyReceipt = null;
    this.copiedCell = null;
    this.onSelectionChange = null;
    this.tocSerial++;
    this.tocMounted = false;
    this.tocRevealed = false;
    this.jumpSerial++;
    this.jumpPending = false;
    for (const view of this.cellViews.values()) view.release();
    for (const view of this.bodyViews.values()) view.release();
    this.cellViews.clear();
    this.bodyViews.clear();
    this.codeCache.clear();
    this.wrapCache.clear();
    this.bodyHeights.clear();
    this.selectCodeCells.clear();
    this._rowsCache = null;
    this._rowsKey = null;
    this.root?.release();
    this.scroll?.release();
    this.tocScroll?.release?.();
    this.root = null;
    this.scroll = null;
    this.tocScroll = null;
  }

  notify(cx) {
    if (!this.closed) cx.notify(this.root ?? undefined);
  }

  invalidateRows() {
    this._rowsCache = null;
    this._rowsKey = null;
  }

  queueJump(cellIndex) {
    const cells = this.pageCells();
    if (!cells.length) {
      this.jumpPending = false;
      this.jumpTarget = null;
      return;
    }
    const clamped = cells[Math.max(0, Math.min(cells.length - 1, cellIndex - this.page * PAGE_SIZE))].index;
    this.jumpSerial++;
    this.jumpPhase = 0;
    this.jumpTarget = clamped;
    // Jumping to the top cell of the page needs no viewport-height override.
    this.jumpPending = clamped !== cells[0].index;
    if (!this.jumpPending) {
      this.scroll?.scroll_to_item(0, "top");
    }
  }

  cellChanged(index, cx) {
    if (this.closed) return;
    const header = this.cellViews.get(index);
    if (header) cx.notify(header);
    const body = this.bodyViews.get(index);
    if (body) cx.notify(body);
    this.invalidateRows();
    this.notify(cx);
  }

  cellsChanged(cx) {
    if (this.closed) return;
    for (const view of this.cellViews.values()) cx.notify(view);
    for (const view of this.bodyViews.values()) cx.notify(view);
    this.invalidateRows();
    this.notify(cx);
  }

  pageCells() {
    if (this._pageCellsPage !== this.page) {
      this._pageCellsPage = this.page;
      this._pageCellsList = this.notebook.cells.slice(this.page * PAGE_SIZE, this.page * PAGE_SIZE + PAGE_SIZE);
    }
    return this._pageCellsList;
  }

  isCellSelectable(index) {
    return this.selectAllCode ? !this.selectCodeCells.has(index) : this.selectCodeCells.has(index);
  }

  pageCount() {
    return Math.max(1, Math.ceil((this.notebook?.cells.length ?? 0) / PAGE_SIZE));
  }

  preparePage(cx) {
    if (this.cellViews.size > 0) this.onSelectionChange?.(null, { text: "", clearAll: true }, cx);
    const cells = this.pageCells();
    const next = new Map();
    for (const cell of cells) {
      // Skip markdown cells until the user toggles Source or Find reveals raw markdown.
      if (cell.source && (cell.kind !== "markdown" || this.rawMarkdown.has(cell.index))) {
        next.set(cell.index, this.lexCell(cell));
      }
    }
    this.codeCache = next;
    this.wrapCache.clear();
    this.bodyHeights.clear();
    for (const view of this.cellViews.values()) view.release();
    for (const view of this.bodyViews.values()) view.release();
    this.cellViews = new Map(cells.map((cell) => [cell.index, cx.new(NotebookHeaderView, { preview: this, cell })]));
    this.bodyViews = new Map(cells.map((cell) => [cell.index, cx.new(NotebookBodyView, { preview: this, cell })]));
    this.firstVisible = this.page * PAGE_SIZE;
    this.jumpPending = false;
    this.jumpTarget = null;
    this.invalidateRows();
  }

  cellLanguage(cell) {
    return cell.kind === "raw" ? "text" : cell.language;
  }

  lexCell(cell) {
    const lines = codeLines(cell.source, this.cellLanguage(cell));
    for (let i = 0; i < lines.length; i++) {
      lines[i].compact = compactFragments(lines[i].fragments);
    }
    return lines;
  }

  linesFor(cell) {
    let lines = this.codeCache.get(cell.index);
    if (!lines) {
      lines = cell.source ? this.lexCell(cell) : [];
      if (cell.source) this.codeCache.set(cell.index, lines);
    }
    return lines;
  }

  maxColsFor(gutter, cs) {
    const vw = this.viewportWidth > 0 ? this.viewportWidth : (this.width > 0 ? this.width : 840);
    const availW = Math.max(180, vw - 2 * CELL_PADDING - gutter - 24);
    return Math.max(20, Math.floor(availW / (cs * CHAR_WIDTH_RATIO)));
  }

  wrappedLinesFor(cell, maxCols) {
    const lines = this.linesFor(cell);
    const cached = this.wrapCache.get(cell.index);
    if (cached && cached.lines === lines && cached.maxCols === maxCols) {
      return cached.visual;
    }
    const visual = [];
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const subs = wrapLineFragments(line, maxCols);
      for (let si = 0; si < subs.length; si++) {
        visual.push({
          lineNumber: line.number,
          subIndex: subs[si].subIndex,
          colStart: subs[si].colStart,
          colEnd: subs[si].colEnd,
          frags: subs[si].frags,
        });
      }
    }
    this.wrapCache.set(cell.index, { lines, maxCols, visual });
    return visual;
  }

  bodyKeyFor(cellIndex, mode) {
    return `${mode}:${cellIndex}`;
  }

  // Updates an asynchronously laid-out Markdown / Select-Code body's height
  // IN PLACE without unmounting v_virtual_list or resetting TextView.markdown.
  recordBodySize(cellIndex, mode, page, size, cx) {
    if (this.closed || page !== this.page || !this.bodyViews.has(cellIndex)) return;
    const z = safeZoom();
    const height = Math.ceil(size.height / z);
    if (!Number.isFinite(height) || height <= 0) return;
    const cell = this.notebook?.cells[cellIndex];
    // TextView.markdown parses asynchronously and reports only padding (<= 28 px)
    // on frame 0 before content settles. Keep the estimate until real height lands.
    if (cell?.source?.trim() && height <= MIN_BODY_MEASURED_H) return;
    const key = this.bodyKeyFor(cellIndex, mode);
    const curW = Math.round(this.viewportWidth || this.width || 840);
    const prev = this.bodyHeights.get(key);
    if (prev && Math.abs(prev.height - height) <= 1 && Math.abs(prev.width - curW) <= 1) return;
    this.bodyHeights.set(key, { height, width: curW });
    this.invalidateRows();
    this.notify(cx);
  }

  showPage(page, cx) {
    if (this.closed) return;
    page = Math.max(0, Math.min(this.pageCount() - 1, page));
    if (page !== this.page) {
      this.page = page;
      this.preparePage(cx);
    }
    this.scroll?.scroll_to_item(0, "top");
    this.notify(cx);
  }

  jumpTo(cellIndex, cx) {
    if (this.closed) return;
    cellIndex = Math.max(0, Math.min((this.notebook?.cells.length ?? 1) - 1, cellIndex));
    const page = Math.floor(cellIndex / PAGE_SIZE);
    if (page !== this.page) {
      this.page = page;
      this.preparePage(cx);
    }
    if (this.collapsed.has(cellIndex)) {
      this.collapsed.delete(cellIndex);
      const header = this.cellViews.get(cellIndex);
      if (header) cx.notify(header);
      const body = this.bodyViews.get(cellIndex);
      if (body) cx.notify(body);
      this.invalidateRows();
    }
    this.queueJump(cellIndex);
    this.notify(cx);
  }

  // The Files find bar marks its active hit inside a cell's source. Unlike a
  // TOC jump it never disturbs layout for a hit already on screen: same-page
  // cells scroll directly to the exact line row and range refinements repaint in place.
  setFindHit(cellIndex, range, cx) {
    if (this.closed) return;
    const prev = this.findHit?.cellIndex;
    const prevLine = prev === cellIndex ? this.findHitMark()?.line : null;
    const needsLayout = this.page !== Math.floor(cellIndex / PAGE_SIZE) || this.collapsed.has(cellIndex);
    if (!needsLayout && prev === cellIndex && this.findHit.start === range.start && this.findHit.end === range.end) return;
    this.findHit = { cellIndex, ...range };
    const nextLine = this.findHitMark()?.line ?? 1;
    const moved = prev !== cellIndex || nextLine !== prevLine;
    if (moved || needsLayout) {
      this.findNeedsReveal = true;
      this.findRevealSerial++;
    }
    if (needsLayout) {
      const page = Math.floor(cellIndex / PAGE_SIZE);
      if (page !== this.page) {
        this.page = page;
        this.preparePage(cx);
      }
      if (this.collapsed.has(cellIndex)) {
        this.collapsed.delete(cellIndex);
        this.invalidateRows();
      }
      this.jumpPending = false;
      this.jumpTarget = null;
      this.notify(cx);
    } else if (moved) {
      this.notify(cx);
    }
    for (const i of new Set([prev, cellIndex])) {
      if (i == null) continue;
      const header = this.cellViews.get(i);
      if (header) cx.notify(header);
      const body = this.bodyViews.get(i);
      if (body) cx.notify(body);
    }
  }

  clearFindHit(cx) {
    if (this.closed || this.findHit == null) return;
    const prev = this.findHit.cellIndex;
    this.findHit = null;
    this.findNeedsReveal = false;
    this.findTargetRow = null;
    const header = this.cellViews.get(prev);
    if (header) cx.notify(header);
    const body = this.bodyViews.get(prev);
    if (body) cx.notify(body);
    this.notify(cx);
  }

  // Display-column span of the find hit inside its own line, matching the
  // tab-stop expansion codeLines already applied to the fragments.
  findHitMark() {
    const fh = this.findHit;
    if (!fh) return null;
    const source = this.notebook?.cells[fh.cellIndex]?.source;
    if (typeof source !== "string" || fh.start >= source.length) return null;
    const ls = source.lastIndexOf("\n", fh.start - 1) + 1;
    const le0 = source.indexOf("\n", fh.start);
    const le = le0 < 0 ? source.length : le0;
    const raw = source.slice(ls, le);
    const col = (end) => expandTabs(raw.slice(0, end)).length;
    return { line: source.slice(0, fh.start).split("\n").length, lo: col(fh.start - ls), hi: col(Math.min(fh.end, le) - ls) };
  }

  measureViewport(size, cx) {
    if (this.closed || !(size.width > 0 && size.height > 0)) return;
    const z = safeZoom();
    const width = size.width / z;
    const height = size.height / z;
    const widthChanged = Math.abs(width - this.viewportWidth) > 1;
    const heightChanged = Math.abs(height - this.viewportHeight) > 1;
    if (!widthChanged && !heightChanged) return;
    this.viewportWidth = width;
    this.viewportHeight = height;
    if (widthChanged) this.invalidateRows();
    if (this.jumpPending) {
      this.jumpSerial++;
      this.jumpPhase = 0;
    }
    this.notify(cx);
  }

  jumpStage(serial, phase, rowIndex, cx) {
    const current = () => !this.closed && this.jumpPending && serial === this.jumpSerial && phase === this.jumpPhase;
    if (!current()) return;
    cx.timer.after(0, (nextCx) => {
      if (!current()) return;
      if (phase === 0) {
        this.scroll?.scroll_to_item(rowIndex, "top");
        this.jumpPhase = 1;
      } else {
        this.jumpPending = false;
        this.jumpPhase = 0;
      }
      this.notify(nextCx);
    });
  }

  tocVisible() {
    return this.toc.length > 0 && this.tocOpen;
  }

  findToc(id, nodes = this.toc) {
    for (const node of nodes) {
      if (node.id === id) return node;
      const found = this.findToc(id, node.children ?? []);
      if (found) return found;
    }
    return null;
  }

  tocForCell(cellIndex, nodes = this.toc, out = []) {
    for (const node of nodes) {
      if (node.cellIndex === cellIndex) out.push(node);
      this.tocForCell(cellIndex, node.children ?? [], out);
    }
    return out;
  }

  selectToc(node, cx) {
    if (this.closed) return;
    this.tocSelected = node.id;
    for (const id of tableOfContentsPath(this.toc, node.id)) this.tocCollapsed.delete(id);
    this.jumpTo(node.cellIndex, cx);
  }

  selectCell(cellIndex, cx) {
    if (this.closed || this.findToc(this.tocSelected)?.cellIndex === cellIndex) return;
    const first = this.tocForCell(cellIndex)[0];
    if (!first) return;
    this.tocSelected = first.id;
    for (const id of tableOfContentsPath(this.toc, first.id)) this.tocCollapsed.delete(id);
    this.notify(cx);
  }

  // Flat virtual row descriptors for the current page:
  // - 1 fixed-height header row per cell (retained NotebookHeaderView)
  // - 1 in-place-sized body row per expanded Markdown or Select-Code cell (retained NotebookBodyView)
  // - 1 fixed-height visual row per wrapped code line for Highlighted code cells (O(viewport) layout!)
  buildRows(cs) {
    const vw = Math.round(this.viewportWidth || this.width || 840);
    const cacheKey = `${this.page}|${vw}|${cs}|${this.selectAllCode ? 1 : 0}`;
    if (this._rowsCache && this._rowsKey === cacheKey) return this._rowsCache;
    const cells = this.pageCells();
    const lineHeight = Math.round(cs * 1.5);
    const rows = [];
    const headerRowByCell = new Map();
    const cellFirstBodyRow = new Map();

    for (let ci = 0; ci < cells.length; ci++) {
      const cell = cells[ci];
      headerRowByCell.set(cell.index, rows.length);
      rows.push({
        kind: "header",
        key: cell.id,
        cellIndex: cell.index,
        h: HEADER_ROW_H,
      });
      if (this.collapsed.has(cell.index)) continue;

      const isMarkdown = cell.kind === "markdown";
      if (isMarkdown && !this.rawMarkdown.has(cell.index)) {
        cellFirstBodyRow.set(cell.index, rows.length);
        if (!cell.source.trim()) {
          rows.push({
            kind: "empty",
            key: `${cell.id}-empty`,
            cellIndex: cell.index,
            label: "Empty markdown cell",
            h: EMPTY_BODY_H,
          });
        } else {
          const bKey = this.bodyKeyFor(cell.index, "md");
          const measured = this.bodyHeights.get(bKey);
          const h = measured
            ? (Math.abs(measured.width - vw) > 4 && vw > 0
                ? Math.max(48, Math.round(measured.height * (measured.width / vw)))
                : measured.height)
            : estimateMarkdownHeight(cell.source, vw);
          rows.push({
            kind: "body",
            mode: "md",
            key: `${cell.id}-body-md`,
            cellIndex: cell.index,
            h,
          });
        }
        continue;
      }

      if (!cell.source.trim()) {
        cellFirstBodyRow.set(cell.index, rows.length);
        rows.push({
          kind: "empty",
          key: `${cell.id}-empty`,
          cellIndex: cell.index,
          label: cell.kind === "raw" ? "Empty raw cell" : "Empty cell",
          h: EMPTY_BODY_H,
        });
        continue;
      }

      if (!isMarkdown && this.isCellSelectable(cell.index)) {
        cellFirstBodyRow.set(cell.index, rows.length);
        const bKey = this.bodyKeyFor(cell.index, "code-md");
        const maxCols = this.maxColsFor(0, cs);
        const measured = this.bodyHeights.get(bKey);
        const h = measured
          ? (Math.abs(measured.width - vw) > 4 && vw > 0
              ? Math.max(52, Math.round(measured.height * (measured.width / vw)))
              : measured.height)
          : estimateCodeMdHeight(cell.source, maxCols, lineHeight);
        rows.push({
          kind: "body",
          mode: "code-md",
          key: `${cell.id}-body-sel`,
          cellIndex: cell.index,
          h,
        });
        continue;
      }

      const lines = this.linesFor(cell);
      const gutter = Math.max(32, String(lines.length).length * cs * 0.7 + 14);
      const maxCols = this.maxColsFor(gutter, cs);
      const visual = this.wrappedLinesFor(cell, maxCols);
      const total = visual.length;
      cellFirstBodyRow.set(cell.index, rows.length);
      for (let vi = 0; vi < total; vi++) {
        const v = visual[vi];
        const isFirst = vi === 0;
        const isLast = vi === total - 1;
        rows.push({
          kind: "code-line",
          key: `${cell.id}-l-${v.lineNumber}-${v.subIndex}`,
          cellIndex: cell.index,
          lineNumber: v.lineNumber,
          subIndex: v.subIndex,
          colStart: v.colStart,
          colEnd: v.colEnd,
          frags: v.frags,
          gutter,
          isFirst,
          isLast,
          h: lineHeight + (isFirst ? CODE_PAD_TOP : 0) + (isLast ? CODE_PAD_BOT : 0),
        });
      }
    }

    const built = { rows, headerRowByCell, cellFirstBodyRow, lineHeight };
    this._rowsCache = built;
    this._rowsKey = cacheKey;
    return built;
  }

  // Composite helper for isolated single-cell inspection/testing.
  renderCell(cell, t = palette()) {
    const out = v_flex().w_full().min_w(0).child(this.renderCellHeader(cell, t));
    if (this.collapsed.has(cell.index)) return out;
    const isMarkdown = cell.kind === "markdown";
    if ((isMarkdown && !this.rawMarkdown.has(cell.index)) || (!isMarkdown && Boolean(cell.source.trim()) && this.isCellSelectable(cell.index))) {
      return out.child(this.renderCellBody(cell, t));
    }
    if (!cell.source.trim()) {
      return out.child(div().p(12).text_size(12).text_color(t.dim).child(cell.kind === "raw" ? "Empty raw cell" : "Empty cell"));
    }
    const cf = codeFont();
    const cs = codeSize();
    const lineHeight = Math.round(cs * 1.5);
    const light = isLight(t.surface);
    const lines = this.linesFor(cell);
    const gutter = Math.max(32, String(lines.length).length * cs * 0.7 + 14);
    const maxCols = this.maxColsFor(gutter, cs);
    const visual = this.wrappedLinesFor(cell, maxCols);
    const rowCtx = {
      t,
      colors: syntaxColors(t),
      cf,
      cs,
      lineHeight,
      findBg: light ? "#ffe4a0" : "#76551f",
      findFg: light ? "#352408" : "#f6e7c8",
      findCell: this.findHit?.cellIndex ?? -1,
      findMark: this.findHit ? this.findHitMark() : null,
    };
    const total = visual.length;
    for (let vi = 0; vi < total; vi++) {
      const v = visual[vi];
      const isFirst = vi === 0;
      const isLast = vi === total - 1;
      out.child(this.renderCodeLineRow({
        kind: "code-line",
        cellIndex: cell.index,
        lineNumber: v.lineNumber,
        subIndex: v.subIndex,
        colStart: v.colStart,
        colEnd: v.colEnd,
        frags: v.frags,
        gutter,
        isFirst,
        isLast,
        h: lineHeight + (isFirst ? CODE_PAD_TOP : 0) + (isLast ? CODE_PAD_BOT : 0),
      }, rowCtx));
    }
    return out;
  }

  renderCellHeader(cell, t) {
    const collapsed = this.collapsed.has(cell.index);
    const isMarkdown = cell.kind === "markdown";
    const languageLabel = isMarkdown ? "MARKDOWN" : cell.kind === "raw" ? "RAW" : cell.language.toUpperCase();
    const findCell = this.findHit?.cellIndex === cell.index;
    const borderCol = findCell ? t.accent : t.border;
    const header = h_flex()
      .id(cell.id)
      .flex_none()
      .w_full()
      .min_w(0)
      .h(HEADER_H)
      .px(8)
      .gap(6)
      .items_center()
      .overflow_hidden()
      .bg(t.raised)
      .border_color(borderCol)
      .when(collapsed, (el) => el.rounded(10).border_1())
      .when(!collapsed, (el) => el.rounded_t(10).border_t(1).border_l(1).border_r(1).border_b(1))
      .on_click((_e, cx) => this.selectCell(cell.index, cx))
      .child(div().id(`${cell.id}-fold`).flex_none().w(14).text_size(11).text_color(t.dim).cursor_pointer()
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          if (this.collapsed.has(cell.index)) this.collapsed.delete(cell.index);
          else {
            this.collapsed.add(cell.index);
            this.onSelectionChange?.(isMarkdown ? `nb-${cell.index}` : `nb-code-${cell.index}`, { text: "" }, cx);
          }
          this.cellChanged(cell.index, cx);
        })
        .child(collapsed ? "▸" : "▾"))
      .child(badge(languageLabel, t, isMarkdown ? t.ansi4 : cell.kind === "raw" ? t.dim : t.accent))
      .when(cell.magic, (el) => el.child(badge(cell.magic, t, t.ansi5)))
      .when(cell.title, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().child(cell.title)))
      .child(div().flex_1().min_w(0))
      .when(cell.executionCount !== null, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`[${cell.executionCount}]`)))
      .when(isMarkdown, (el) => el.child(div().id(`${cell.id}-view`).flex_none().px(6).py(1).rounded(5).text_size(10).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          if (this.rawMarkdown.has(cell.index)) this.rawMarkdown.delete(cell.index);
          else this.rawMarkdown.add(cell.index);
          this.onSelectionChange?.(`nb-${cell.index}`, { text: "" }, cx);
          this.cellChanged(cell.index, cx);
        })
        .child(this.rawMarkdown.has(cell.index) ? "Preview" : "Source")))
      .when(!isMarkdown && Boolean(cell.source.trim()), (el) => {
        const selectable = this.isCellSelectable(cell.index);
        return el.child(TextButton({
          id: `${cell.id}-select`,
          label: "Select text",
          active: selectable,
          onClick: (cx) => {
            if (this.closed) return;
            cx.stop_propagation();
            const wasSelectable = this.isCellSelectable(cell.index);
            if (this.selectCodeCells.has(cell.index)) this.selectCodeCells.delete(cell.index);
            else this.selectCodeCells.add(cell.index);
            if (wasSelectable) this.onSelectionChange?.(`nb-code-${cell.index}`, { text: "" }, cx);
            this.cellChanged(cell.index, cx);
          },
        }));
      })
      .child(TextButton({
        id: `${cell.id}-copy`,
        label: this.copiedCell === cell.index ? "Copied" : "Copy",
        onClick: (cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          cx.write_to_clipboard(cell.source);
          const prevCopied = this.copiedCell;
          this.copiedCell = cell.index;
          const receipt = (this.copyReceipt = {});
          this.copyTimer?.cancel?.();
          if (prevCopied !== null && prevCopied !== cell.index) {
            const prevView = this.cellViews.get(prevCopied);
            if (prevView) cx.notify(prevView);
          }
          const cellView = this.cellViews.get(cell.index);
          if (cellView) cx.notify(cellView);
          this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
            this.copyTimer = null;
            if (this.copyReceipt === receipt && !this.closed) {
              this.copiedCell = null;
              const liveView = this.cellViews.get(cell.index);
              if (liveView) nextCx.notify(liveView);
              this.notify(nextCx);
            }
          }) ?? null;
        },
      }))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(`Cell ${cell.index + 1}`));
    return header;
  }

  renderCellBody(cell, t) {
    if (this.collapsed.has(cell.index)) return div();
    const isMarkdown = cell.kind === "markdown";
    const page = this.page;
    const findCell = this.findHit?.cellIndex === cell.index;
    const borderCol = findCell ? t.accent : t.border;
    const mode = isMarkdown && !this.rawMarkdown.has(cell.index) ? "md" : "code-md";

    const card = v_flex()
      .id(`${cell.id}-body`)
      .flex_none()
      .w_full()
      .min_w(0)
      .rounded_b(10)
      .border_l(1)
      .border_r(1)
      .border_b(1)
      .border_color(borderCol)
      .bg(t.surface)
      .overflow_hidden()
      .on_click((_e, cx) => this.selectCell(cell.index, cx))
      .on_size_change((size, cx) => this.recordBodySize(cell.index, mode, page, size, cx));

    if (mode === "md") {
      if (!cell.source.trim()) {
        return card.child(div().p(12).text_size(12).text_color(t.dim).child("Empty markdown cell"));
      }
      return card.child(
        Markdown(`md-${cell.index}`, cell.source)
          .p(12)
          .on_link_click(() => {})
          .on_selection_change((sel, cx) => this.onSelectionChange?.(`nb-${cell.index}`, sel, cx)),
      );
    }

    const fenced = plainCodeMarkdown(cell.source);
    const md = Markdown(`code-md-${cell.index}`, fenced)
      .px(8)
      .pt(4)
      .pb(8)
      .text_size(codeSize())
      .on_selection_change((sel, cx) => this.onSelectionChange?.(`nb-code-${cell.index}`, sel, cx));
    if (
      findCell &&
      this.findHit &&
      this.findHit.start >= 0 &&
      this.findHit.end > this.findHit.start &&
      this.findHit.end <= cell.source.length &&
      typeof md.highlight_range === "function"
    ) {
      const light = isLight(t.surface);
      const prefixLen = fenced.indexOf("\n") + 1;
      md.highlight_range(
        prefixLen + this.findHit.start,
        prefixLen + this.findHit.end,
        light ? "#ffe4a0" : "#76551f",
      );
    }
    return card.child(md);
  }

  renderCodeLineRow(row, rowCtx) {
    const { t, colors, cf, cs, lineHeight, findBg, findFg, findCell, findMark } = rowCtx;
    const isHitCell = findCell === row.cellIndex;
    const borderCol = isHitCell ? t.accent : t.border;
    const inner = h_flex()
      .w_full()
      .min_w(0)
      .h_full()
      .px(10)
      .items_start()
      .bg(t.surface)
      .border_l(1)
      .border_r(1)
      .border_color(borderCol)
      .font_family(cf)
      .text_size(cs)
      .line_height(`${lineHeight}px`);
    if (row.isFirst) inner.pt(CODE_PAD_TOP);
    if (row.isLast) inner.pb(CODE_PAD_BOT).rounded_b(10).border_b(1);

    const gutterEl = div()
      .flex_none()
      .w(row.gutter)
      .pr(10)
      .text_right()
      .text_color(t.dim)
      .child(row.subIndex === 0 ? String(row.lineNumber) : "");

    const content = h_flex()
      .flex_1()
      .min_w(0)
      .h(lineHeight)
      .items_center()
      .overflow_hidden()
      .whitespace_nowrap();

    const frags = row.frags;
    const lineMarked = isHitCell && findMark !== null && findMark.line === row.lineNumber &&
      findMark.lo < row.colEnd && findMark.hi > row.colStart;
    if (!lineMarked) {
      for (let i = 0; i < frags.length; i++) {
        const f = frags[i];
        content.child(
          div()
            .flex_none()
            .whitespace_nowrap()
            .text_color(colors[f.kind] ?? t.foreground)
            .child(compactCodeText(f.text)),
        );
      }
    } else {
      let pos = row.colStart;
      for (let i = 0; i < frags.length; i++) {
        const f = frags[i];
        const start = pos;
        pos += f.text.length;
        const pieces = findMark.lo < pos && findMark.hi > start
          ? splitFindRuns([f], findMark.lo - start, findMark.hi - start)
          : [f];
        for (let p = 0; p < pieces.length; p++) {
          const piece = pieces[p];
          const el = div().flex_none().whitespace_nowrap();
          if (piece.findActive) el.bg(findBg).underline().text_color(findFg);
          else el.text_color(colors[piece.kind] ?? t.foreground);
          content.child(el.child(compactCodeText(piece.text)));
        }
      }
    }

    return div()
      .w_full()
      .min_w(0)
      .h(row.h)
      .px(CELL_PADDING)
      .child(inner.child(gutterEl).child(content));
  }

  renderTocRow(node, t) {
    const selected = node.id === this.tocSelected;
    return h_flex().id(node.id).h(30).flex_none().pl(8 + node.depth * 18).pr(6).gap(6).rounded(6)
      .items_center().min_w(0).w_full().cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => this.selectToc(node, cx))
      .child(node.hasChildren
        ? div().id(`${node.id}-arrow`).flex_none().w(14).items_center().justify_center().cursor_pointer()
            .on_click((_e, cx) => {
              if (this.closed) return;
              cx.stop_propagation();
              if (this.tocCollapsed.has(node.id)) this.tocCollapsed.delete(node.id);
              else this.tocCollapsed.add(node.id);
              this.notify(cx);
            })
            .child(Icon(this.tocCollapsed.has(node.id) ? "chevron-right" : "chevron-down", 12).text_color(t.muted))
        : div().flex_none().w(14))
      .child(div().flex_1().min_w(0).truncate().text_size(13).tooltip(node.title)
        .text_color(node.unnamed ? t.dim : t.foreground)
        .child(node.title));
  }

  renderToc(t, tocWidth = Math.min(280, Math.max(160, Math.round(this.width * 0.4)))) {
    const rows = visibleTableOfContents(this.toc, this.tocCollapsed);
    return v_flex().id("notebook-toc-panel").flex_none()
      .w(tocWidth)
      .h_full().min_h(0).min_w(0).border_r(1).border_color(t.border).bg(t.chrome)
      .child(v_flex().id("notebook-toc-viewport").relative().flex_1().min_h(0).min_w(0).overflow_hidden()
        .on_hover((hovered, cx) => { if (!this.closed) setScrollbarHover(this, "notebook-toc-list", hovered, cx); })
        .child(v_flex().id("notebook-toc-list").flex_1().min_h(0).overflow_y_scroll().pl(8).pr(10).py(6)
          .when(Boolean(this.tocScroll), (el) => el.track_scroll(this.tocScroll))
          .on_scroll_wheel((_e, cx) => { if (!this.closed) trackScrollThumb(this, "notebook-toc-list", this.tocScroll, cx); })
          .children(rows.map((node) => this.renderTocRow(node, t))))
        .when(this.hoveredScrollbars?.has("notebook-toc-list") || isScrollThumbActive(this, "notebook-toc-list"), (el) => el.child(
          pillScrollbar(Scrollbar.vertical("notebook-toc-list"), {
            id: "notebook-toc-list", handle: this.tocScroll, t,
            top: scrollTopInset, bottom: scrollTopInset, right: scrollSideInset, mode: "always", view: this,
          }))));
  }

  renderTocRail(t) {
    const available = !this.closed && this.toc.length > 0;
    if (!available) {
      this.tocTimer?.cancel();
      this.tocTimer = null;
      this.tocSerial++;
      this.tocMounted = false;
      this.tocRailOpen = false;
      this.tocSeeding = false;
      this.tocRevealed = false;
      return null;
    }
    const open = this.tocVisible();
    if (this.tocRailOpen === undefined) {
      this.tocRailOpen = open;
      this.tocMounted = open;
      this.tocSeeding = false;
      this.tocRevealed = open;
    } else if (open !== this.tocRailOpen) {
      this.tocTimer?.cancel();
      this.tocTimer = null;
      this.tocSerial++;
      this.tocRailOpen = open;
      if (open) {
        this.tocSeeding = !this.tocMounted;
        this.tocMounted = true;
      } else if (!this.tocRevealed) {
        this.tocMounted = false;
        this.tocSeeding = false;
      } else {
        this.tocSeeding = false;
      }
    }
    if (!this.tocMounted) return null;
    const tocWidth = Math.min(280, Math.max(160, Math.round(this.width * 0.4)));
    const reduced = reduceMotion();
    const ms = open ? ENTER_MS : EXIT_MS;
    const widthMs = this.tocSeeding || reduced ? 0 : ms;
    const opacityMs = this.tocSeeding ? 0 : (reduced ? Math.min(ms, 100) : ms);
    const visible = open && !this.tocSeeding;
    const rail = div()
      .id("notebook-toc-rail")
      .h_full()
      .min_h(0)
      .flex_none()
      .relative()
      .overflow_hidden()
      .w(visible ? tocWidth : 0)
      .transition("width", { duration: widthMs, easing: open ? "ease-out" : "ease-in" })
      .child(
        this.renderToc(t, tocWidth)
          .absolute()
          .top(0)
          .bottom(0)
          .left(0)
          .opacity(visible ? 1 : 0)
          .transition("opacity", { duration: opacityMs, easing: open ? "ease-out" : "ease-in" }),
      );
    if (this.tocSeeding || (!open && !this.tocTimer)) {
      const serial = this.tocSerial;
      rail.child(prime(`notebook-toc-rail-phase-${serial}`, (cx) => {
        if (this.closed || this.tocSerial !== serial) return;
        if (open) {
          this.tocSeeding = false;
          this.tocRevealed = true;
          this.notify(cx);
        } else {
          this.tocTimer?.cancel();
          this.tocTimer = cx.timer.after(reduced ? Math.min(EXIT_MS, 100) : EXIT_MS, (done) => {
            if (this.closed || this.tocSerial !== serial) return;
            this.tocTimer = null;
            this.tocMounted = false;
            this.tocRevealed = false;
            this.notify(done);
          });
        }
      }));
    }
    return rail;
  }

  resolveFindRow(built) {
    if (!this.findHit) return null;
    const cellIndex = this.findHit.cellIndex;
    const mark = this.findHitMark();
    if (mark) {
      for (let i = 0; i < built.rows.length; i++) {
        const r = built.rows[i];
        if (r.kind === "code-line" && r.cellIndex === cellIndex && r.lineNumber === mark.line) {
          if (mark.lo < r.colEnd || r.subIndex === 0) return i;
        }
      }
    }
    return built.cellFirstBodyRow.get(cellIndex) ?? built.headerRowByCell.get(cellIndex) ?? null;
  }

  renderViewport(cx, t = palette()) {
    const cf = codeFont();
    const cs = codeSize();
    const key = `${cf}\0${cs}`;
    if (key !== this.fontKey) {
      this.fontKey = key;
      this.wrapCache.clear();
      this.bodyHeights.clear();
      this.invalidateRows();
      this.refreshBodies = true;
      this.measureGeneration++;
    }
    const z = safeZoom();
    if (this.measuredZoom !== undefined && this.measuredZoom !== z) {
      this.measuredZoom = z;
      this.bodyHeights.clear();
      this.invalidateRows();
      this.measureGeneration++;
    }
    this.measuredZoom = z;

    const built = this.buildRows(cs);
    const { rows, headerRowByCell, lineHeight } = built;
    const rowCount = rows.length;
    const endSpaceH = Math.max(160, Math.round(this.viewportHeight || 400));
    const sizes = new Array(rowCount + 1);
    for (let i = 0; i < rowCount; i++) sizes[i] = rows[i].h;
    sizes[rowCount] = endSpaceH;

    // Only explicit TOC jumps to non-zero rows advertise viewport height for 1 frame
    // so nearest-reveal top-aligns the header. Open, Expand All, Collapse All,
    // mode toggles, and scrolling never inflate rows or blank cells below.
    let jumpRow = -1;
    if (this.jumpPending && this.jumpTarget !== null) {
      const idx = headerRowByCell.get(this.jumpTarget);
      if (idx !== undefined && idx > 0 && this.viewportHeight > 0) {
        jumpRow = idx;
        sizes[jumpRow] = this.viewportHeight;
      } else {
        this.jumpPending = false;
      }
    }

    const light = isLight(t.surface);
    const rowCtx = {
      t,
      colors: syntaxColors(t),
      cf,
      cs,
      lineHeight,
      findBg: light ? "#ffe4a0" : "#76551f",
      findFg: light ? "#352408" : "#f6e7c8",
      findCell: this.findHit?.cellIndex ?? -1,
      findMark: this.findHit ? this.findHitMark() : null,
    };

    const host = v_flex()
      .id("notebook-cells")
      .relative()
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_hidden()
      .on_size_change((size, nextCx) => this.measureViewport(size, nextCx))
      .on_scroll_wheel((_e, c) => {
        if (!this.closed) trackScrollThumb(this, "notebook-virtual-cells", this.scroll, c);
      });

    const list = v_virtual_list(
      "notebook-virtual-cells",
      rowCount + 1,
      sizes,
      (index) => (index === rowCount ? "notebook-end-space" : rows[index].key),
      (range) => {
        const first = Math.min(range.start, rowCount - 1);
        if (!this.jumpPending && first >= 0 && rows[first]) {
          this.firstVisible = rows[first].cellIndex;
        }
        const out = new Array(range.end - range.start);
        for (let offset = 0; offset < out.length; offset++) {
          const index = range.start + offset;
          if (index === rowCount) {
            out[offset] = div().id("notebook-end-space").w_full().h(endSpaceH);
            continue;
          }
          const row = rows[index];
          if (row.kind === "header") {
            out[offset] = v_flex()
              .w_full()
              .min_w(0)
              .h(row.h)
              .px(CELL_PADDING)
              .pt(CELL_GAP)
              .child(this.cellViews.get(row.cellIndex));
          } else if (row.kind === "body") {
            // Unconstrained wrapper lets NotebookBodyView measure its exact natural height.
            out[offset] = v_flex()
              .w_full()
              .min_w(0)
              .px(CELL_PADDING)
              .child(this.bodyViews.get(row.cellIndex));
          } else if (row.kind === "empty") {
            const borderCol = rowCtx.findCell === row.cellIndex ? t.accent : t.border;
            out[offset] = div()
              .w_full()
              .min_w(0)
              .h(row.h)
              .px(CELL_PADDING)
              .child(
                div()
                  .w_full()
                  .h_full()
                  .px(12)
                  .py(10)
                  .rounded_b(10)
                  .border_l(1)
                  .border_r(1)
                  .border_b(1)
                  .border_color(borderCol)
                  .bg(t.surface)
                  .text_size(12)
                  .text_color(t.dim)
                  .child(row.label),
              );
          } else {
            out[offset] = this.renderCodeLineRow(row, rowCtx);
          }
        }
        return out;
      },
    )
      .on_item_click((itemKey, clickCx) => {
        if (this.closed) return;
        const m = /^cell-(\d+)/.exec(String(itemKey));
        if (m) this.selectCell(Number(m[1]), clickCx);
      })
      .flex_1()
      .min_h(0)
      .min_w(0)
      .w_full()
      .track_scroll(this.scroll);

    host
      .child(list)
      .child(pillScrollbar(Scrollbar.vertical("notebook-virtual-cells"), {
        id: "notebook-virtual-cells", handle: this.scroll, t,
        top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
      }));

    if (this.jumpPending && jumpRow >= 0) {
      const serial = this.jumpSerial, phase = this.jumpPhase;
      host.child(
        div()
          .id(`notebook-jump-${serial}-${phase}`)
          .absolute()
          .top(0)
          .left(0)
          .w(1)
          .h(1)
          .on_size_change((_size, nextCx) => this.jumpStage(serial, phase, jumpRow, nextCx)),
      );
    } else if (this.findNeedsReveal && this.findHit) {
      const serial = this.findRevealSerial;
      const targetRow = this.resolveFindRow(built);
      this.findTargetRow = targetRow;
      if (targetRow !== null) {
        host.child(
          div()
            .id(`notebook-find-reveal-${serial}`)
            .absolute()
            .top(0)
            .left(0)
            .w(1)
            .h(1)
            .on_size_change((_size, nextCx) => {
              if (this.closed || !this.findNeedsReveal || serial !== this.findRevealSerial || this.jumpPending) return;
              this.findNeedsReveal = false;
              this.scroll?.scroll_to_item(targetRow, "center");
              this.notify(nextCx);
            }),
        );
      }
    }
    if (this.refreshBodies) {
      const gen = this.measureGeneration;
      host.child(
        div()
          .id(`notebook-refresh-${gen}`)
          .absolute()
          .top(0)
          .left(0)
          .w(1)
          .h(1)
          .on_size_change((_size, nextCx) => {
            if (this.closed || !this.refreshBodies || gen !== this.measureGeneration) return;
            this.refreshBodies = false;
            for (const view of this.bodyViews.values()) nextCx.notify(view);
            this.notify(nextCx);
          }),
      );
    }
    return host;
  }

  render(cx) {
    if (this.closed) return div();
    const t = palette();
    const nb = this.notebook;
    const cellCount = nb?.cells.length ?? 0;
    const pageCells = this.pageCells();
    const first = this.page * PAGE_SIZE + 1;
    const last = this.page * PAGE_SIZE + pageCells.length;
    const root = v_flex().id("notebook-preview").flex_1().min_h(0).min_w(0).w_full()
      .on_size_change((size, nextCx) => {
        if (this.closed) return;
        const width = Math.round(size.width / safeZoom());
        if (Number.isFinite(width) && width > 0 && width !== this.width) {
          this.width = width;
          this.invalidateRows();
          this.notify(nextCx);
        }
      });
    root.child(div().flex_none().px(10).py(5).text_size(11).text_color(t.dim)
      .child(`${cellCount} cells · ${nb?.format} · Read only`));
    const controls = h_flex().flex_none().flex_wrap().px(10).pb(6).gap(6);
    if (this.toc.length) controls.child(TextButton({
      id: "notebook-toc",
      label: "Table of Contents",
      active: this.tocVisible(),
      onClick: (nextCx) => {
        if (this.closed) return;
        this.tocOpen = !this.tocVisible();
        this.notify(nextCx);
      },
    }));
    controls.child(TextButton({
      id: "notebook-collapse",
      label: "Collapse All",
      onClick: (nextCx) => {
        if (this.closed) return;
        this.collapsed = new Set(nb.cells.map((c) => c.index));
        this.onSelectionChange?.(null, { text: "", clearAll: true }, nextCx);
        this.cellsChanged(nextCx);
      },
    }));
    controls.child(TextButton({
      id: "notebook-expand",
      label: "Expand All",
      onClick: (nextCx) => {
        if (this.closed) return;
        this.collapsed = new Set();
        this.cellsChanged(nextCx);
      },
    }));
    if (nb?.cells.some((c) => c.kind !== "markdown" && c.source.trim())) {
      controls.child(TextButton({
        id: "notebook-select-code",
        label: "Select Code",
        active: this.selectAllCode,
        onClick: (nextCx) => {
          if (this.closed) return;
          this.selectAllCode = !this.selectAllCode;
          this.selectCodeCells.clear();
          if (!this.selectAllCode) this.onSelectionChange?.(null, { text: "", clearAll: true }, nextCx);
          this.cellsChanged(nextCx);
        },
      }));
    }
    root.child(controls);
    const body = h_flex().flex_1().min_h(0).min_w(0).w_full().items_stretch();
    const tocRail = this.renderTocRail(t);
    if (tocRail) body.child(tocRail);
    if (!pageCells.length) {
      body.child(v_flex().flex_1().min_h(0).min_w(0).items_center().justify_center()
        .child(div().text_size(13).text_color(t.dim).child("Empty notebook")));
    } else {
      body.child(this.renderViewport(cx, t));
    }
    root.child(body);
    if (cellCount > PAGE_SIZE) {
      root.child(h_flex().flex_none().flex_wrap().px(10).py(5).gap(6).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(`Cells ${first}–${last} of ${cellCount}`))
        .child(TextButton({ id: "notebook-prev", label: "Previous", disabled: this.page === 0, onClick: (nextCx) => this.showPage(this.page - 1, nextCx) }))
        .child(TextButton({ id: "notebook-next", label: "Next", disabled: this.page >= this.pageCount() - 1, onClick: (nextCx) => this.showPage(this.page + 1, nextCx) })));
    }
    root.child(div().flex_none().px(10).py(5).text_size(10).text_color(t.dim)
      .child("Code + Markdown only · No execution or saved outputs"));
    return root;
  }
}
