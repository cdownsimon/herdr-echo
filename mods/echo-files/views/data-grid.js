import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { glassLook, palette, pillScrollbar, scrollCornerInset, scrollSideInset, scrollTopInset, stopScrollThumbs, trackScrollThumb } from "../hig-ui.js";
import { isLight } from "../files/file-icons.js";
import { Badge, SelectableText, TEXT, TextButton, codeFont, codeSize } from "./ui.js";

const ROW_H = 28;
const HEADER_H = 30;
const INDEX_W = 54;
const MIN_COL_W = 84;
const MAX_COL_W = 300;
const MAX_COPY_ROWS = 5000;
const NUMERIC_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/;

function cellString(value) {
  if (value === null || value === undefined) return "";
  return String(value);
}

function cellSearchText(value) {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return String(value).replace(/[\t\r\n]/g, " ");
}

function escapeTsv(value) {
  const s = cellString(value);
  if (/[\t\r\n"]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function escapeMd(value) {
  return cellString(value).replace(/\|/g, "\\|").replace(/\r\n|\r|\n/g, " ");
}

const EXACT_DEC_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;

function parseExactDecimal(raw) {
  const cleaned = raw.replace(/,/g, "");
  const isPct = cleaned.endsWith("%");
  const core = isPct ? cleaned.slice(0, -1) : cleaned;
  const m = EXACT_DEC_RE.exec(core);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2].replace(/^0+/, "") || "0";
  const fracPart = (m[3] || "").replace(/0+$/, "");
  const isZero = intPart === "0" && fracPart === "";
  return { neg: isZero ? false : neg, intPart, fracPart };
}

function compareExactDecimal(a, b) {
  if (a.neg !== b.neg) return a.neg ? -1 : 1;
  const sign = a.neg ? -1 : 1;
  if (a.intPart.length !== b.intPart.length) {
    return (a.intPart.length - b.intPart.length) * sign;
  }
  if (a.intPart !== b.intPart) {
    return (a.intPart < b.intPart ? -1 : 1) * sign;
  }
  if (a.fracPart !== b.fracPart) {
    return (a.fracPart < b.fracPart ? -1 : 1) * sign;
  }
  return 0;
}

function sortKeyOf(value, numeric) {
  const s = cellString(value).trim();
  if (!s) return { empty: true, s: "" };
  if (numeric) {
    const dec = parseExactDecimal(s);
    if (dec) return { empty: false, kind: 1, dec, s };
    const n = Number(s.replace(/[,%]/g, ""));
    if (Number.isFinite(n)) return { empty: false, kind: 2, n, s };
  }
  return { empty: false, kind: 3, s };
}

function compareSortKeys(a, b) {
  if (a.empty && b.empty) return 0;
  if (a.empty) return 1;
  if (b.empty) return -1;
  if (a.kind === 1 && b.kind === 1) return compareExactDecimal(a.dec, b.dec);
  if ((a.kind === 1 || a.kind === 2) && (b.kind === 1 || b.kind === 2)) {
    const na = a.kind === 2 ? a.n : Number(a.s.replace(/[,%]/g, ""));
    const nb = b.kind === 2 ? b.n : Number(b.s.replace(/[,%]/g, ""));
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  }
  return a.s.localeCompare(b.s, undefined, { numeric: true, sensitivity: "base" });
}

function sortRowsByColumn(rows, colIndex, numeric, dir) {
  const keyed = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    keyed[i] = { row: rows[i], key: sortKeyOf(rows[i]?.[colIndex], numeric) };
  }
  keyed.sort((a, b) => compareSortKeys(a.key, b.key) * dir);
  const out = new Array(rows.length);
  for (let i = 0; i < keyed.length; i++) out[i] = keyed[i].row;
  return out;
}

export class DataGridState {
  constructor(data = {}) {
    this.scroll = VirtualListScrollHandle.new();
    this.hScroll = ScrollHandle.new();
    this.closed = false;
    this.sortCol = -1;
    this.sortDir = 0; // 0 none, 1 asc, -1 desc
    this.selectedRow = -1;
    this.selectedRowSig = null;
    this.findHeader = false;
    this.findRow = -1;
    this.findCol = -1;
    this.findQuery = "";
    this.pendingHScroll = null;
    this.onSortChange = null;
    this.colsTruncated = false;
    this.inputTruncated = false;
    this.copiedKind = null;
    this.copyTimer = null;
    this.copyReceipt = null;
    this.update(data);
  }

  rowSignature(row) {
    if (!row) return null;
    const len = this.columns.length;
    if (len === 0) return "";
    const parts = new Array(len);
    for (let ci = 0; ci < len; ci++) parts[ci] = JSON.stringify(row[ci] ?? "");
    return parts.join("\u001f");
  }

  resolveUniqueRowIndex(sig) {
    if (!sig) return -1;
    const sep = sig.indexOf("\u001f");
    const firstPart = sep >= 0 ? sig.slice(0, sep) : sig;
    let matched = -1;
    let count = 0;
    for (let i = 0; i < this.sortedRows.length; i++) {
      const row = this.sortedRows[i];
      if (!row || JSON.stringify(row[0] ?? "") !== firstPart) continue;
      if (this.rowSignature(row) === sig) {
        matched = i;
        if (++count > 1) return -1;
      }
    }
    return count === 1 ? matched : -1;
  }

  update(data = {}, options = {}) {
    const preserve = Boolean(options.preserveState);
    const prevSortCol = preserve ? this.sortCol : -1;
    const prevSortDir = preserve ? this.sortDir : 0;
    const prevSelectedSig = preserve ? this.selectedRowSig : null;
    const prevFindHeader = preserve ? this.findHeader : false;
    const prevFindRow = preserve ? this.findRow : -1;
    const prevFindCol = preserve ? this.findCol : -1;
    const prevFindQuery = preserve ? this.findQuery : "";

    this.title = data.title ?? "";
    this.subtitle = data.subtitle ?? "";
    this.badge = data.badge ?? "";
    this.tabs = Array.isArray(data.tabs) ? data.tabs : [];
    this.activeTab = data.activeTab ?? 0;
    this.onSelectTab = data.onSelectTab ?? null;
    this.onSortChange = data.onSortChange ?? null;
    this.columns = Array.isArray(data.columns) ? data.columns.map(cellString) : [];
    this.columnTypes = Array.isArray(data.columnTypes) ? data.columnTypes : [];
    this.rawRows = Array.isArray(data.rows) ? data.rows : [];
    this.totalRows = Number.isFinite(data.totalRows) ? data.totalRows : this.rawRows.length;
    this.truncated = Boolean(data.truncated);
    this.colsTruncated = Boolean(data.colsTruncated);
    this.inputTruncated = Boolean(data.inputTruncated);
    this.numericCols = this.detectNumericColumns();
    this.colWidths = this.computeColumnWidths();
    let totalW = INDEX_W;
    for (let ci = 0; ci < this.colWidths.length; ci++) totalW += this.colWidths[ci];
    this.totalWidth = totalW;

    if (preserve && prevSortDir !== 0 && prevSortCol >= 0 && prevSortCol < this.columns.length) {
      this.sortCol = prevSortCol;
      this.sortDir = prevSortDir;
      this.sortedRows = sortRowsByColumn(this.rawRows, prevSortCol, this.numericCols[prevSortCol], prevSortDir);
    } else {
      this.sortCol = -1;
      this.sortDir = 0;
      this.sortedRows = this.rawRows;
    }
    const restoredRow = preserve ? this.resolveUniqueRowIndex(prevSelectedSig) : -1;
    this.selectedRow = restoredRow;
    this.selectedRowSig = restoredRow >= 0 ? prevSelectedSig : null;
    this.findHeader = preserve && prevFindHeader && prevFindCol >= 0 && prevFindCol < this.columns.length;
    this.findRow = !this.findHeader && preserve && prevFindRow >= 0 && prevFindRow < this.sortedRows.length ? prevFindRow : -1;
    this.findCol = preserve && (this.findHeader || this.findRow >= 0) && prevFindCol >= 0 && prevFindCol < this.columns.length ? prevFindCol : -1;
    this.findQuery = preserve && (this.findHeader || this.findRow >= 0) ? prevFindQuery : "";
    this.pendingHScroll = null;
  }

  detectNumericColumns() {
    const limit = Math.min(120, this.rawRows.length);
    return this.columns.map((_col, ci) => {
      const declared = String(this.columnTypes[ci] ?? "").toLowerCase();
      if (/(int|float|double|real|dec|num|bool)/.test(declared)) return true;
      let seen = 0, numeric = 0;
      for (let ri = 0; ri < limit; ri++) {
        const s = cellString(this.rawRows[ri]?.[ci]).trim();
        if (!s) continue;
        seen++;
        if (NUMERIC_RE.test(s)) numeric++;
      }
      return seen > 0 && numeric / seen >= 0.75;
    });
  }

  computeColumnWidths() {
    const limit = Math.min(150, this.rawRows.length);
    return this.columns.map((col, ci) => {
      let chars = Math.max(col.length + 3, (this.columnTypes[ci]?.length ?? 0) + 1);
      for (let ri = 0; ri < limit; ri++) {
        const len = cellString(this.rawRows[ri]?.[ci]).length;
        if (len > chars) chars = len;
      }
      return Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(chars * 7.8 + 26)));
    });
  }

  toggleSort(colIndex, cx) {
    if (this.closed || colIndex < 0 || colIndex >= this.columns.length) return;
    if (this.sortCol !== colIndex) {
      this.sortCol = colIndex;
      this.sortDir = 1;
    } else if (this.sortDir === 1) {
      this.sortDir = -1;
    } else {
      this.sortCol = -1;
      this.sortDir = 0;
    }
    if (this.sortDir === 0) {
      this.sortedRows = this.rawRows;
    } else {
      this.sortedRows = sortRowsByColumn(this.rawRows, colIndex, this.numericCols[colIndex], this.sortDir);
    }
    const nextSel = this.resolveUniqueRowIndex(this.selectedRowSig);
    this.selectedRow = nextSel;
    if (nextSel < 0) this.selectedRowSig = null;
    this.findHeader = false;
    this.findRow = -1;
    this.findCol = -1;
    this.pendingHScroll = null;
    this.onSortChange?.(cx);
    cx?.notify?.();
  }

  selectRow(index, cx) {
    if (this.closed) return;
    if (this.selectedRow === index || index < 0 || index >= this.sortedRows.length) {
      this.selectedRow = -1;
      this.selectedRowSig = null;
    } else {
      this.selectedRow = index;
      this.selectedRowSig = this.rowSignature(this.sortedRows[index]);
    }
    cx?.notify?.();
  }

  rowAsTsv(index) {
    const row = this.sortedRows[index];
    if (!row) return "";
    return this.columns.map((_c, ci) => escapeTsv(row[ci])).join("\t");
  }

  tableAsTsv() {
    const lines = [this.columns.map(escapeTsv).join("\t")];
    const limit = Math.min(this.sortedRows.length, MAX_COPY_ROWS);
    for (let i = 0; i < limit; i++) lines.push(this.rowAsTsv(i));
    return lines.join("\n");
  }

  tableAsMarkdown() {
    if (!this.columns.length) return "";
    const head = `| ${this.columns.map(escapeMd).join(" | ")} |`;
    const sep = `| ${this.columns.map((_c, ci) => (this.numericCols[ci] ? "---:" : "---")).join(" | ")} |`;
    const lines = [head, sep];
    const limit = Math.min(this.sortedRows.length, MAX_COPY_ROWS);
    for (let i = 0; i < limit; i++) {
      const row = this.sortedRows[i];
      lines.push(`| ${this.columns.map((_c, ci) => escapeMd(row?.[ci])).join(" | ")} |`);
    }
    return lines.join("\n");
  }

  selectedText() {
    if (this.selectedRow >= 0 && this.selectedRow < this.sortedRows.length) return this.rowAsTsv(this.selectedRow);
    return this.tableAsTsv();
  }

  hasSelection() {
    return this.selectedRow >= 0 && this.selectedRow < this.sortedRows.length;
  }

  hasCopyableData() {
    return this.columns.length > 0;
  }

  flashCopy(kind, text, cx) {
    if (this.closed || !text) return;
    cx.write_to_clipboard(text);
    this.copiedKind = kind;
    const receipt = (this.copyReceipt = {});
    this.copyTimer?.cancel?.();
    this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTimer = null;
      if (this.copyReceipt === receipt && !this.closed) {
        this.copiedKind = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  }

  searchParts() {
    const parts = [];
    if (this.columns.length > 0) {
      parts.push({
        kind: "grid-header",
        rowIndex: -1,
        text: this.columns.map((c) => cellSearchText(c)).join("\t"),
      });
    }
    for (let rowIndex = 0; rowIndex < this.sortedRows.length; rowIndex++) {
      const row = this.sortedRows[rowIndex];
      parts.push({
        kind: "grid-row",
        rowIndex,
        text: this.columns.map((_c, ci) => cellSearchText(row?.[ci])).join("\t"),
      });
    }
    return parts;
  }

  columnForOffset(rowText, offset) {
    if (!Number.isFinite(offset) || offset < 0) return -1;
    let col = 0;
    const limit = Math.min(offset, rowText.length);
    for (let i = 0; i < limit; i++) {
      if (rowText[i] === "\t") col++;
    }
    return col < this.columns.length ? col : -1;
  }

  revealHeader(colIndex, query, cx) {
    if (this.closed) return;
    this.findHeader = true;
    this.findRow = -1;
    this.findCol = colIndex >= 0 && colIndex < this.columns.length ? colIndex : -1;
    this.findQuery = query ?? "";
    if (this.findCol >= 0) {
      this.pendingHScroll = { col: this.findCol };
      this.hScroll?.scroll_to_item(1);
    } else {
      this.pendingHScroll = null;
    }
    cx?.notify?.();
  }

  revealRow(rowIndex, query, cx, colIndex = -1) {
    if (this.closed) return;
    this.findHeader = false;
    this.findRow = rowIndex;
    this.findCol = colIndex >= 0 && colIndex < this.columns.length ? colIndex : -1;
    this.findQuery = query ?? "";
    if (rowIndex >= 0 && rowIndex < this.sortedRows.length) {
      this.scroll?.scroll_to_item(rowIndex, "center");
    }
    if (this.findCol >= 0) {
      this.pendingHScroll = { col: this.findCol };
      this.hScroll?.scroll_to_item(1);
    } else {
      this.pendingHScroll = null;
    }
    cx?.notify?.();
  }

  clearFind(cx) {
    if (!this.findHeader && this.findRow === -1 && this.findCol === -1 && !this.findQuery) return;
    this.findHeader = false;
    this.findRow = -1;
    this.findCol = -1;
    this.findQuery = "";
    this.pendingHScroll = null;
    cx?.notify?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    stopScrollThumbs(this);
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyReceipt = null;
    this.pendingHScroll = null;
    this.scroll?.release?.();
    this.scroll = null;
    this.hScroll?.release?.();
    this.hScroll = null;
  }

  renderRow(index, t, light, contrast, rowCtx = null) {
    const row = this.sortedRows[index] ?? [];
    const selected = index === this.selectedRow;
    const isHit = index === this.findRow;
    const zebra = index % 2 === 1;
    const q = isHit && this.findQuery ? this.findQuery.toLowerCase() : "";
    const cf = rowCtx ? rowCtx.cf : codeFont();
    const cellPx = rowCtx ? rowCtx.cellPx : Math.min(13, codeSize());
    const borderCol = rowCtx ? rowCtx.borderCol : (light ? "#0000000d" : "#ffffff0c");
    const hitRowBg = rowCtx ? rowCtx.hitRowBg : (light ? "#ffe4a044" : "#76551f44");
    const zebraBg = rowCtx ? rowCtx.zebraBg : (light ? "#00000005" : "#ffffff05");
    const matchBg = rowCtx ? rowCtx.matchBg : (contrast ? t.accent : (light ? "#ffe4a0" : "#76551f"));
    const matchFg = rowCtx ? rowCtx.matchFg : (contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"));

    const rowEl = h_flex()
      .h(ROW_H)
      .w_full()
      .items_center()
      .border_b(1)
      .border_color(borderCol);
    if (selected) rowEl.bg(t.selected);
    else if (isHit) rowEl.bg(hitRowBg);
    else if (zebra) rowEl.bg(zebraBg);

    rowEl.child(
      div()
        .w(INDEX_W)
        .flex_none()
        .px(8)
        .text_right()
        .text_size(TEXT.caption)
        .font_family(cf)
        .text_color(t.dim)
        .child(String(index + 1)),
    );

    const colCount = this.columns.length;
    const cells = new Array(colCount);
    for (let ci = 0; ci < colCount; ci++) {
      const raw = row[ci];
      const empty = raw === null || raw === undefined || raw === "";
      let text;
      if (empty) text = raw === null ? "NULL" : "";
      else {
        const s = cellString(raw);
        text = s.includes("\n") || s.includes("\r") ? s.replace(/\r\n|\r|\n/g, " ↵ ") : s;
      }
      const activeCell = isHit && this.findCol === ci;
      const matched = activeCell || (q !== "" && text.toLowerCase().includes(q));
      const numeric = this.numericCols[ci];
      const cell = div()
        .w(this.colWidths[ci])
        .flex_none()
        .h_full()
        .px(10)
        .flex()
        .items_center()
        .border_l(1)
        .border_color(borderCol);
      if (numeric) cell.justify_end();
      if (matched) cell.bg(matchBg).text_color(matchFg);
      const label = div().min_w(0).truncate().text_size(cellPx);
      if (numeric) label.font_family(cf);
      if (!matched) label.text_color(empty ? t.dim : t.foreground);
      if (raw === null) label.italic();
      cells[ci] = cell.child(label.child(text));
    }
    return rowEl.children(cells);
  }

  render(viewerId, t = palette(), opts = {}) {
    const look = glassLook(t);
    const light = isLight(t.surface);
    const cf = codeFont();
    const cellPx = Math.min(13, codeSize());
    const rowCtx = {
      cf,
      cellPx,
      borderCol: light ? "#0000000d" : "#ffffff0c",
      hitRowBg: light ? "#ffe4a044" : "#76551f44",
      zebraBg: light ? "#00000005" : "#ffffff05",
      matchBg: look.contrast ? t.accent : (light ? "#ffe4a0" : "#76551f"),
      matchFg: look.contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"),
    };
    const totalWidth = this.totalWidth ?? (INDEX_W + this.colWidths.reduce((sum, w) => sum + w, 0));
    const listId = `dg-list-${viewerId}-${this.activeTab}`;
    const colCountLabel = this.colsTruncated
      ? `${this.columns.length}+ cols`
      : `${this.columns.length} ${this.columns.length === 1 ? "col" : "cols"}`;
    const countLabel = this.inputTruncated
      ? `First ${this.rawRows.length.toLocaleString()} rows (400 KB limit) · ${colCountLabel}`
      : this.truncated && this.totalRows > this.rawRows.length
        ? `Showing ${this.rawRows.length.toLocaleString()} of ${this.totalRows.toLocaleString()} rows · ${colCountLabel}`
        : this.truncated
          ? `Showing ${this.rawRows.length.toLocaleString()} rows (truncated) · ${colCountLabel}`
          : `${this.rawRows.length.toLocaleString()} ${this.rawRows.length === 1 ? "row" : "rows"} · ${colCountLabel}`;

    const bar = v_flex()
      .id(`dg-bar-${viewerId}`)
      .flex_none()
      .w_full()
      .px(12)
      .pt(10)
      .pb(6)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .min_h(26)
          .gap(8)
          .items_center()
          .when(Boolean(this.badge), (el) => el.child(Badge(this.badge, t)))
          .child(div().text_size(TEXT.small).text_color(t.muted).truncate().child(countLabel))
          .when(Boolean(this.subtitle), (el) => el.child(div().text_size(TEXT.caption).text_color(t.dim).truncate().child(this.subtitle))),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .when(this.hasSelection(), (el) =>
            el.child(
              TextButton({
                id: `dg-copy-row-${viewerId}`,
                label: this.copiedKind === "row" ? "Copied" : "Copy Row",
                onClick: (cx) => this.flashCopy("row", this.rowAsTsv(this.selectedRow), cx),
              }),
            ),
          )
          .child(
            TextButton({
              id: `dg-copy-tsv-${viewerId}`,
              label: this.copiedKind === "tsv" ? "Copied" : "Copy TSV",
              disabled: !this.columns.length,
              onClick: (cx) => this.flashCopy("tsv", this.tableAsTsv(), cx),
            }),
          )
          .child(
            TextButton({
              id: `dg-copy-md-${viewerId}`,
              label: this.copiedKind === "md" ? "Copied" : "Copy Markdown",
              disabled: !this.columns.length,
              onClick: (cx) => this.flashCopy("md", this.tableAsMarkdown(), cx),
            }),
          ),
      );

    const tabsBar = this.tabs.length > 1
      ? h_flex()
          .id(`dg-tabs-${viewerId}`)
          .flex_none()
          .h(32)
          .px(10)
          .gap(4)
          .items_center()
          .overflow_x_scrollbar()
          .border_b(1)
          .border_color(t.border)
          .bg(light ? "#00000005" : "#ffffff05")
          .children(
            this.tabs.map((tab, idx) => {
              const label = typeof tab === "string" ? tab : tab.label;
              const active = idx === this.activeTab;
              return TextButton({
                id: `dg-tab-${viewerId}-${idx}`,
                label,
                active,
                onClick: (cx) => this.onSelectTab?.(idx, cx),
              });
            }),
          )
      : null;

    if (!this.columns.length) {
      return v_flex()
        .id(`dg-root-${viewerId}`)
        .flex_1()
        .min_w(0)
        .min_h(0)
        .child(bar)
        .when(Boolean(tabsBar), (el) => el.child(tabsBar))
        .child(div().p(16).text_size(TEXT.small).text_color(t.dim).child("This table is empty."));
    }

    const header = h_flex()
      .id(`dg-head-${viewerId}`)
      .h(HEADER_H)
      .w_full()
      .flex_none()
      .items_center()
      .bg(look.contrast ? t.raised : (light ? "#f1f3f6" : "#22242b"))
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .w(INDEX_W)
          .flex_none()
          .px(8)
          .text_right()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .child("#"),
      )
      .children(
        this.columns.map((col, ci) => {
          const arrow = this.sortCol === ci ? (this.sortDir === 1 ? " ↑" : " ↓") : "";
          const typeHint = this.columnTypes[ci] ? ` (${this.columnTypes[ci]})` : "";
          const headerHit = this.findHeader && this.findCol === ci;
          return h_flex()
            .id(`dg-col-${viewerId}-${ci}`)
            .w(this.colWidths[ci])
            .flex_none()
            .h_full()
            .px(10)
            .gap(4)
            .items_center()
            .when(this.numericCols[ci], (el) => el.justify_end())
            .border_l(1)
            .border_color(t.border)
            .cursor_pointer()
            .when(headerHit, (el) =>
              el.bg(look.contrast ? t.accent : (light ? "#ffe4a0" : "#76551f")),
            )
            .when(!headerHit, (el) => el.hover((s) => s.bg(t.hover)))
            .tooltip(`Sort by ${col}${typeHint}`)
            .on_click((_e, cx) => this.toggleSort(ci, cx))
            .child(
              div()
                .min_w(0)
                .truncate()
                .text_size(TEXT.caption)
                .font_semibold()
                .text_color(
                  headerHit
                    ? (look.contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"))
                    : (this.sortCol === ci ? t.accent : t.foreground),
                )
                .child(`${col}${arrow}`),
            );
        }),
      );

    const selKey = `dg-sel-${viewerId}`;
    const list = v_virtual_list(
      listId,
      this.sortedRows.length,
      ROW_H,
      (i) => `dg-r-${i}`,
      (range) => {
        const out = [];
        for (let i = range.start; i < range.end; i++) out.push(this.renderRow(i, t, light, look.contrast, rowCtx));
        return out;
      },
    )
      .on_item_click((key, cx) => {
        const idx = Number(String(key).slice(5));
        opts.onSelectionChange?.(selKey, { text: "" }, cx);
        opts.onFocus?.();
        if (Number.isInteger(idx)) this.selectRow(idx, cx);
      })
      .track_scroll(this.scroll)
      .size_full();

    const selectedRowPreview = this.selectedRow >= 0 && this.selectedRow < this.sortedRows.length
      ? (() => {
          const row = this.sortedRows[this.selectedRow] ?? [];
          const summary = this.columns
            .map((col, ci) => `${col}: ${cellSearchText(row[ci]) || "—"}`)
            .join(" · ");
          const text = summary.length > 500 ? `${summary.slice(0, 499)}…` : summary;
          return h_flex()
            .id(`dg-selected-bar-${viewerId}`)
            .flex_none()
            .min_h(26)
            .px(12)
            .py(3)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .bg(light ? "#00000004" : "#ffffff04")
            .child(
              SelectableText(selKey, text)
                .font_family(cf)
                .text_size(TEXT.caption)
                .text_color(t.muted)
                .on_selection_change((sel, cx) => opts.onSelectionChange?.(selKey, sel, cx)),
            );
        })()
      : null;

    const hasHAnchor = this.findCol >= 0 && this.findCol < this.colWidths.length;
    const hAnchorLeft = hasHAnchor
      ? INDEX_W + this.colWidths.slice(0, this.findCol).reduce((sum, w) => sum + w, 0)
      : 0;
    const hAnchorWidth = hasHAnchor ? (this.colWidths[this.findCol] ?? MIN_COL_W) : 1;

    const xScrollId = `dg-x-${viewerId}`;
    const hasHorizPill = typeof Scrollbar?.horizontal === "function";
    return v_flex()
      .id(`dg-root-${viewerId}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .child(bar)
      .when(Boolean(tabsBar), (el) => el.child(tabsBar))
      .when(Boolean(selectedRowPreview), (el) => el.child(selectedRowPreview))
      .child(
        div()
          .id(`dg-viewport-${viewerId}`)
          .relative()
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", () => opts.onFocus?.())
          .on_scroll_wheel((e, cx) => {
            if (this.closed) return;
            if (!e?.delta || e.delta.y) trackScrollThumb(this, listId, this.scroll, cx);
            if (hasHorizPill && e?.delta?.x) trackScrollThumb(this, xScrollId, this.hScroll, cx, null, "horizontal");
          })
          .child(
            div()
              .id(xScrollId)
              .size_full()
              .relative()
              .when(hasHorizPill, (el) => el.overflow_x_scroll())
              .when(!hasHorizPill, (el) => el.overflow_x_scrollbar())
              .when(Boolean(this.hScroll), (el) => el.track_scroll(this.hScroll))
              .child(
                v_flex()
                  .w_full()
                  .min_w(Math.max(320, totalWidth))
                  .h_full()
                  .child(header)
                  .child(div().flex_1().min_h(0).w_full().child(list)),
              )
              .when(hasHAnchor, (el) =>
                el.child(
                  div()
                    .id(`dg-hanchor-${viewerId}-${this.findCol}`)
                    .absolute()
                    .top(0)
                    .left(hAnchorLeft)
                    .w(hAnchorWidth)
                    .h(1)
                    .on_size_change((_size, cx) => {
                      if (this.closed || this.pendingHScroll?.col !== this.findCol) return;
                      this.pendingHScroll = null;
                      this.hScroll?.scroll_to_item(1);
                      cx?.notify?.();
                    }),
                ),
              ),
          )
          .child(pillScrollbar(Scrollbar.vertical(listId), {
            id: listId, handle: this.scroll, t,
            top: HEADER_H + scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
          }))
          .when(hasHorizPill, (el) => el.child(pillScrollbar(Scrollbar.horizontal(xScrollId), {
            id: xScrollId, handle: this.hScroll, t,
            axis: "horizontal", left: scrollTopInset, right: scrollCornerInset, bottom: scrollSideInset, view: this,
          }))),
      );
  }
}
