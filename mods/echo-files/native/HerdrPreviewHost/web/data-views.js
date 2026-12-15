(() => {
  "use strict";

  const app = document.getElementById("app");
  const H = window.__herdrShared || {};
  const escHtml = H.escHtml || ((s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"));
  const post = H.post || ((msg) => { try { window.webkit?.messageHandlers?.herdr?.postMessage(msg); } catch {} });
  const SVG_CHEVRON = H.SVG_CHEVRON || `<svg class="chev-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.75L10.25 8L6 12.25"/></svg>`;
  const SVG_SORT_ASC = H.SVG_SORT_ASC || `<svg class="sort-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 10L8 6.25L11.75 10"/></svg>`;
  const SVG_SORT_DESC = H.SVG_SORT_DESC || `<svg class="sort-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 6L8 9.75L11.75 6"/></svg>`;

  let tableState = null;
  let treeState = null;
  let archiveState = null;
  let virtualSelectAll = false;
  let modelDrag = null; // { kind: "table"|"tree"|"archive", docId, docGen, anchorPos, focusPos, active }
  let dragCollapsed = false;
  let m4RenderGen = 0;
  const savedTableView = new Map();
  const savedTreeView = new Map();
  const savedArchiveView = new Map();
  const activeDragCleanups = new Set();

  const resetDataView = () => {
    (H.setScrollTop || ((y) => window.scrollTo(0, y)))(0);
    savedTableView.clear();
    savedTreeView.clear();
    savedArchiveView.clear();
  };

  const saveSingleDocPref = (map, docId, value) => {
    map.clear();
    if (docId) map.set(docId, value);
  };

  const cancelActiveDrags = () => {
    for (const fn of Array.from(activeDragCleanups)) {
      try { fn(); } catch {}
    }
    activeDragCleanups.clear();
  };

  window.addEventListener("blur", cancelActiveDrags);

  const clearModelDrag = () => {
    cancelActiveDrags();
    modelDrag = null;
    dragCollapsed = false;
  };

  window.__herdrResetM4State = () => {
    virtualSelectAll = false;
    clearModelDrag();
    m4RenderGen++;
    tableState = null;
    treeState = null;
    archiveState = null;
  };

  const rowStableKey = (row) => {
    if (!Array.isArray(row)) return "";
    return row.map((v) => (v === null || v === undefined ? "\u0000" : String(v))).join("\u001f");
  };

  const attachVirtualDragTracking = (kind, scrollEl, bodyEl, rowSelector, posAttr) => {
    if (!scrollEl || !bodyEl) return;
    const posFromEvent = (e) => {
      const row = e.target?.closest?.(rowSelector);
      if (row) {
        const p = Number(row.getAttribute(posAttr));
        if (Number.isFinite(p)) return p;
      }
      const rect = scrollEl.getBoundingClientRect ? scrollEl.getBoundingClientRect() : { top: 0 };
      const st = kind === "table" ? tableState : (kind === "tree" ? treeState : archiveState);
      const rowH = st?.rowH || 28;
      const headOffset = kind === "table" ? 30 : 0;
      const y = (e.clientY - rect.top) + scrollEl.scrollTop - headOffset;
      const maxPos = kind === "table"
        ? (st?.displayIndices?.length || 1) - 1
        : (kind === "tree" ? (st?.visible?.length || 1) - 1 : (st?.rows?.length || 1) - 1);
      return Math.max(0, Math.min(Math.max(0, maxPos), Math.floor(y / rowH)));
    };
    bodyEl.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      virtualSelectAll = false;
      dragCollapsed = false;
      const st = kind === "table" ? tableState : (kind === "tree" ? treeState : archiveState);
      if (!st || st.loading || st.error) return;
      const anchor = posFromEvent(e);
      const dragDocId = st.docId || "";
      const dragGen = st.renderGen || 0;
      cancelActiveDrags();
      modelDrag = { kind, docId: dragDocId, renderGen: dragGen, anchorPos: anchor, focusPos: anchor, active: true };
      const onMove = (me) => {
        if (!modelDrag || !modelDrag.active || modelDrag.kind !== kind || modelDrag.renderGen !== dragGen) return;
        const p = posFromEvent(me);
        if (Number.isFinite(p)) modelDrag.focusPos = p;
      };
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        activeDragCleanups.delete(cleanup);
      };
      const onUp = () => {
        cleanup();
        if (!modelDrag || modelDrag.kind !== kind || modelDrag.renderGen !== dragGen) return;
        modelDrag.active = false;
        const multiRow = modelDrag.anchorPos !== modelDrag.focusPos;
        const hasNative = hasActiveDragSelection();
        if (!multiRow && !hasNative) {
          modelDrag = null;
        } else if (multiRow && !hasNative) {
          dragCollapsed = true;
        }
      };
      activeDragCleanups.add(cleanup);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  };

  const LOSSLESS_NUM = Symbol.for("herdr.losslessNumber");
  const JSON_NUM_EXACT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  const makeLosslessNum = (raw) => ({ [LOSSLESS_NUM]: String(raw) });
  const isLosslessNum = (v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const raw = v[LOSSLESS_NUM];
    return typeof raw === "string" && (JSON_NUM_EXACT_RE.test(raw) || raw === "Infinity" || raw === "-Infinity" || raw === "NaN");
  };
  const hasActiveDragSelection = () => {
    try {
      const sel = window.getSelection();
      return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
    } catch {
      return false;
    }
  };

  const formatBytes = (n) => {
    if (!Number.isFinite(n) || n < 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const MAX_FIND_HITS = 5000;
  const FIND_BUDGET_MS = 150;
  const VALUE_BUDGET_MS = 40;

  const buildMatcher = (query, opts) => {
    const q = String(query ?? "");
    if (!q) return { empty: true };
    const compiled = H.compileSafeFindRegex(q, Boolean(opts?.caseSensitive), Boolean(opts?.regex));
    if (compiled.invalidRegex) return compiled;
    return {
      truncated: false,
      test(text, deadline) {
        const result = H.scanFindMatches(compiled, text, deadline, VALUE_BUDGET_MS);
        this.truncated ||= result.truncated;
        return result.matched;
      },
    };
  };

  const extOf = (filePath) => {
    const base = String(filePath || "").split("/").pop() || "";
    const lower = base.toLowerCase();
    return lower.includes(".") ? lower.split(".").pop() : "";
  };

  // =========================================================================
  // 1. VIRTUALIZED DATA GRID (CSV / TSV / XLSX / XLS / ODS / SQLite / Parquet)
  // =========================================================================

  const MAX_CSV_ROWS = 20000;
  const MAX_CSV_COLS = 100;

  const parseDelimited = (text, delimiter = ",") => {
    const source = String(text ?? "").replace(/^\uFEFF/, "");
    if (!source.length) return { columns: [], rows: [], totalRows: 0, truncated: false, colsTruncated: false };
    let rawHead = null;
    const retained = [];
    let totalBodyRows = 0;
    let rawMaxCols = 0;
    const commitRow = (r) => {
      if (r.length > rawMaxCols) rawMaxCols = r.length;
      if (rawHead === null) {
        rawHead = r;
      } else {
        totalBodyRows++;
        if (retained.length < MAX_CSV_ROWS) retained.push(r);
      }
    };
    let row = [];
    let field = "";
    let inQuotes = false;
    let afterQuote = false;
    let fieldStarted = false;
    let hasRecord = false;
    const n = source.length;
    for (let i = 0; i < n; i++) {
      const ch = source[i];
      if (inQuotes) {
        if (ch === '"') {
          if (source[i + 1] === '"') { field += '"'; i++; }
          else { inQuotes = false; afterQuote = true; }
        } else {
          const start = i;
          while (i + 1 < n && source[i + 1] !== '"') i++;
          field += source.slice(start, i + 1);
        }
        continue;
      }
      if (afterQuote) {
        if (ch === delimiter) {
          row.push(field); field = ""; fieldStarted = false; afterQuote = false; hasRecord = true;
        } else if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && source[i + 1] === "\n") i++;
          row.push(field); commitRow(row);
          row = []; field = ""; fieldStarted = false; afterQuote = false; hasRecord = false;
        } else {
          // Graceful recovery for unescaped quote mid-field
          field += '"' + ch; afterQuote = false;
        }
        continue;
      }
      if (ch === '"' && !fieldStarted) {
        inQuotes = true; fieldStarted = true; hasRecord = true;
      } else if (ch === delimiter) {
        row.push(field); field = ""; fieldStarted = false; hasRecord = true;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && source[i + 1] === "\n") i++;
        row.push(field); commitRow(row);
        row = []; field = ""; fieldStarted = false; hasRecord = false;
      } else {
        const start = i;
        while (i + 1 < n) {
          const next = source[i + 1];
          if (next === delimiter || next === "\r" || next === "\n") break;
          i++;
        }
        field += source.slice(start, i + 1);
        fieldStarted = true; hasRecord = true;
      }
    }
    if (hasRecord) {
      row.push(field);
      commitRow(row);
    }
    if (!rawHead) return { columns: [], rows: [], totalRows: 0, truncated: false, colsTruncated: false };
    const colsTruncated = rawMaxCols > MAX_CSV_COLS;
    const maxCols = Math.min(MAX_CSV_COLS, rawMaxCols);
    const columns = Array.from({ length: maxCols }, (_, i) =>
      rawHead[i] !== undefined && rawHead[i] !== "" ? String(rawHead[i]) : `Col ${i + 1}`
    );
    const rows = retained.map((r) => Array.from({ length: maxCols }, (_, i) => (i < r.length ? r[i] : "")));
    return { columns, rows, totalRows: totalBodyRows, truncated: totalBodyRows > MAX_CSV_ROWS || colsTruncated, colsTruncated };
  };

  const cellToDisplay = (val) => {
    if (val === null || val === undefined) return "";
    return String(val);
  };

  const NUM_CELL_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

  const parseNumericCell = (val) => {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return null;
      val = String(val);
    } else if (typeof val !== "string") {
      return null;
    }
    const s = val.trim();
    if (!s) return null;
    const m = NUM_CELL_RE.exec(s);
    if (!m) return null;
    const exp = m[5] ? parseInt(m[5], 10) : 0;
    if (!Number.isFinite(exp) || Math.abs(exp) > 1e9) return null;
    const intP = m[2] || "";
    const fracP = m[3] || m[4] || "";
    const digits = intP + fracP;
    let start = 0;
    while (start < digits.length && digits.charCodeAt(start) === 48) start++;
    if (start === digits.length) return { sign: 0, exp: 0, sig: "" };
    let end = digits.length;
    while (end > start && digits.charCodeAt(end - 1) === 48) end--;
    return {
      sign: m[1] === "-" ? -1 : 1,
      exp: intP.length - start - 1 + exp,
      sig: digits.slice(start, end),
    };
  };

  const isNumericCell = (val) => parseNumericCell(val) !== null;

  // Strict weak ordering: partition values into stable sort categories (0 = exact real number,
  // 1 = non-empty text, 2 = null/empty) so mixed numeric/text columns are strictly transitive.
  const compareCells = (a, b) => {
    const emptyA = a === null || a === undefined || a === "";
    const emptyB = b === null || b === undefined || b === "";
    if (emptyA || emptyB) return emptyA === emptyB ? 0 : (emptyA ? 1 : -1);
    const numA = parseNumericCell(a);
    const numB = parseNumericCell(b);
    if (numA && numB) {
      if (numA.sign !== numB.sign) return numA.sign - numB.sign;
      if (numA.sign === 0) return 0;
      if (numA.exp !== numB.exp) return (numA.exp < numB.exp ? -1 : 1) * numA.sign;
      if (numA.sig !== numB.sig) return (numA.sig < numB.sig ? -1 : 1) * numA.sign;
      return 0;
    }
    if (numA || numB) return numA ? -1 : 1;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  };

  const escapeTsvCell = (v) => {
    const s = cellToDisplay(v);
    if (/[\t\r\n"]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const computeColWidths = (columns, columnTypes, rows) => {
    const sampleN = Math.min(rows.length, 80);
    return columns.map((col, ci) => {
      let maxChars = String(col || "").length + (columnTypes?.[ci] ? String(columnTypes[ci]).length + 2 : 0) + 3;
      for (let r = 0; r < sampleN; r++) {
        const s = cellToDisplay(rows[r]?.[ci]);
        if (s.length > maxChars) maxChars = s.length;
      }
      return Math.max(88, Math.min(340, Math.round(maxChars * 7.8 + 26)));
    });
  };

  const tableToTsv = (st, rowOnly = false) => {
    if (!st) return "";
    if (rowOnly && st.selectedRowPos >= 0 && st.selectedRowPos < st.displayIndices.length) {
      const row = st.rows[st.displayIndices[st.selectedRowPos]] || [];
      return row.map(escapeTsvCell).join("\t");
    }
    const out = [st.columns.map(escapeTsvCell).join("\t")];
    for (const ri of st.displayIndices) {
      out.push((st.rows[ri] || []).map(escapeTsvCell).join("\t"));
    }
    return out.join("\n");
  };

  const tableToMarkdown = (st) => {
    if (!st || !st.columns.length) return "";
    const esc = (v) => cellToDisplay(v).replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
    const out = [
      `| ${st.columns.map(esc).join(" | ")} |`,
      `| ${st.columns.map(() => "---").join(" | ")} |`,
    ];
    for (let i = 0; i < st.displayIndices.length; i++) {
      const r = st.rows[st.displayIndices[i]] || [];
      out.push(`| ${st.columns.map((_, ci) => esc(r[ci])).join(" | ")} |`);
    }
    return out.join("\n");
  };

  const emitTableState = () => {
    if (!tableState) return;
    post({
      type: "docState",
      kind: "table",
      ready: !tableState.loading && !tableState.error,
      error: tableState.error || null,
      format: tableState.format,
      rowCount: tableState.displayIndices.length,
      totalRows: tableState.totalRows,
      colCount: tableState.columns.length,
      truncated: tableState.truncated,
      sortCol: tableState.sortCol,
      sortColName: tableState.sortCol >= 0 ? (tableState.columns[tableState.sortCol] || "") : "",
      sortDir: tableState.sortDir,
      sheets: tableState.sheets || [],
      activeSheet: tableState.activeSheet ?? 0,
      tables: (tableState.tables || []).map((t) => t.name),
      activeTable: tableState.activeTable || "",
      selectedRow: tableState.selectedRowPos >= 0 ? tableState.selectedRowPos + 1 : 0,
    });
  };

  const rebuildTableIndices = () => {
    const st = tableState;
    if (!st) return;
    clearModelDrag();
    const prevOrigIdx = st.selectedRowPos >= 0 && st.selectedRowPos < st.displayIndices.length
      ? st.displayIndices[st.selectedRowPos]
      : -1;
    const prevKey = st.selectedRowKey || (prevOrigIdx >= 0 ? rowStableKey(st.rows[prevOrigIdx]) : "");
    const indices = [];
    for (let i = 0; i < st.rows.length; i++) indices.push(i);
    if (st.sortCol >= 0 && st.sortDir !== "none") {
      const col = st.sortCol;
      const mult = st.sortDir === "asc" ? 1 : -1;
      indices.sort((ia, ib) => {
        const cmp = compareCells(st.rows[ia]?.[col], st.rows[ib]?.[col]);
        return cmp !== 0 ? cmp * mult : ia - ib;
      });
    }
    st.displayIndices = indices;
    if (prevOrigIdx >= 0) {
      const nextPos = indices.indexOf(prevOrigIdx);
      st.selectedRowPos = nextPos;
      st.selectedRowKey = nextPos >= 0 ? rowStableKey(st.rows[prevOrigIdx]) : "";
    } else if (prevKey) {
      const nextPos = indices.findIndex((ri) => rowStableKey(st.rows[ri]) === prevKey);
      st.selectedRowPos = nextPos;
      if (nextPos < 0) st.selectedRowKey = "";
    } else {
      st.selectedRowPos = -1;
    }
  };

  const buildGridTemplate = (widths) => `54px ${widths.map((w) => `${w}px`).join(" ")}`;

  const recomputeTableFind = (notifySwift = false) => {
    const st = tableState;
    if (!st) return;
    st.findTruncated = false;
    if (!st.activeFindQuery) {
      st.activeFindInvalid = false;
      st.findHits = [];
      st.findHitSet = new Map();
      st.findIdx = -1;
      return;
    }
    const m = buildMatcher(st.activeFindQuery, st.activeFindOpts || {});
    if (m.empty) {
      st.activeFindInvalid = false;
      st.findHits = [];
      st.findHitSet = new Map();
      st.findIdx = -1;
      return;
    }
    if (m.invalidRegex) {
      st.activeFindInvalid = true;
      st.findHits = [];
      st.findHitSet = new Map();
      st.findIdx = -1;
      if (notifySwift) {
        post({ type: "findSync", current: 0, total: 0, invalidRegex: true, unsafeRegex: Boolean(m.unsafeRegex), truncated: Boolean(st.findTruncated) });
      }
      return;
    }
    st.activeFindInvalid = false;
    st.findHits = [];
    st.findHitSet = new Map();
    const deadline = Date.now() + FIND_BUDGET_MS;
    scanTable: for (let pos = 0; pos < st.displayIndices.length; pos++) {
      const row = st.rows[st.displayIndices[pos]] || [];
      for (let ci = 0; ci < st.columns.length; ci++) {
        if (Date.now() > deadline) {
          st.findTruncated = true;
          break scanTable;
        }
        const s = cellToDisplay(row[ci]);
        if (s && m.test(s, deadline)) {
          st.findHits.push({ rowPos: pos, colIdx: ci });
          st.findHitSet.set(`${pos}:${ci}`, true);
          if (st.findHits.length >= MAX_FIND_HITS) break scanTable;
        }
      }
    }
    st.findTruncated ||= m.truncated || st.findHits.length >= MAX_FIND_HITS;
    st.findIdx = st.findHits.length > 0 ? 0 : -1;
    if (notifySwift) {
      post({ type: "findSync", current: st.findIdx >= 0 ? st.findIdx + 1 : 0, total: st.findHits.length, invalidRegex: false, unsafeRegex: false, truncated: Boolean(st.findTruncated) });
    }
  };

  const buildTableTabsShell = (st) => {
    if (st.sheets && st.sheets.length > 0) {
      return (
        `<div class="glass-tabs-shell" id="grid-tabs" role="tablist" aria-label="Sheets">` +
          `<span class="grid-tabs-label">Sheets</span>` +
          `<div class="grid-tabs-track">` +
            st.sheets.map((name, idx) =>
              `<button class="grid-tab-btn ${idx === st.activeSheet ? "active" : ""}" role="tab" aria-selected="${idx === st.activeSheet}" data-sheet-idx="${idx}">${escHtml(name)}</button>`
            ).join("") +
          `</div>` +
        `</div>`
      );
    }
    if (st.tables && st.tables.length > 0) {
      return (
        `<div class="glass-tabs-shell" id="grid-tabs" role="tablist" aria-label="Tables">` +
          `<span class="grid-tabs-label">Tables</span>` +
          `<div class="grid-tabs-track">` +
            st.tables.map((t) =>
              `<button class="grid-tab-btn ${t.name === st.activeTable ? "active" : ""}" role="tab" aria-selected="${t.name === st.activeTable}" data-table-name="${escHtml(t.name)}">` +
                `${escHtml(t.name)}${t.type === "view" ? " <span class='grid-tab-sub'>view</span>" : ""}` +
              `</button>`
            ).join("") +
          `</div>` +
        `</div>`
      );
    }
    return "";
  };

  const wireTableTabHandlers = (st) => {
    document.querySelectorAll("[data-sheet-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-sheet-idx"));
        if (idx === st.activeSheet) return;
        st.loading = true;
        paintTableShell();
        post({ type: "loadRichTarget", kind: "table", sheetIndex: idx, sheetName: st.sheets?.[idx] || "" });
      });
    });
    document.querySelectorAll("[data-table-name]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.getAttribute("data-table-name");
        if (!name || name === st.activeTable) return;
        st.loading = true;
        paintTableShell();
        post({ type: "loadRichTarget", kind: "table", tableName: name });
      });
    });
  };

  const paintTableShell = () => {
    const st = tableState;
    if (!st) return;
    if (st.loading) {
      app.innerHTML = `<div class="data-loading"><span class="data-spinner"></span>Reading ${escHtml(st.format || "table")}…</div>`;
      emitTableState();
      return;
    }
    if (st.error) {
      app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">${escHtml(st.error)}</div>`;
      emitTableState();
      return;
    }
    const tabsShell = buildTableTabsShell(st);
    const hasDock = st.sheets.length > 1 || st.tables.length > 1;
    const shell = `<div class="data-shell grid-shell${hasDock ? " has-dock" : ""}">`;
    if (!st.columns.length) {
      const emptyDock = tabsShell
        ? `<div class="grid-tabs-dock has-tabs">${tabsShell}<span></span></div>`
        : "";
      app.innerHTML =
        shell +
          `<div class="data-empty">This ${escHtml(st.format || "table")} has no columns or rows to display.</div>` +
          emptyDock +
        `</div>`;
      if (tabsShell) wireTableTabHandlers(st);
      emitTableState();
      return;
    }

    const totalW = 54 + st.colWidths.reduce((a, b) => a + b, 0);
    const tpl = buildGridTemplate(st.colWidths);
    const headCells = [
      `<div class="grid-th grid-th-num">#</div>`,
      ...st.columns.map((col, ci) => {
        const active = st.sortCol === ci && st.sortDir !== "none";
        const arrow = active ? (st.sortDir === "asc" ? SVG_SORT_ASC : SVG_SORT_DESC) : "";
        const typ = st.columnTypes?.[ci] ? `<span class="grid-col-type">${escHtml(st.columnTypes[ci])}</span>` : "";
        return (
          `<div class="grid-th ${active ? "sorted" : ""}" data-sort-col="${ci}" title="${escHtml(col)}">` +
            `<div class="grid-th-inner">` +
              `<span class="grid-th-name">${escHtml(col)}</span>` +
              typ +
              (arrow ? `<span class="grid-sort-arrow">${arrow}</span>` : "") +
            `</div>` +
            `<span class="grid-col-resizer" data-resize-col="${ci}"></span>` +
          `</div>`
        );
      }),
    ].join("");

    const rowChip = `<button class="grid-row-pill" id="grid-copy-row" style="display:${st.selectedRowPos >= 0 ? "inline-flex" : "none"}" title="Copy selected row as TSV">` +
      `Row ${st.selectedRowPos >= 0 ? st.selectedRowPos + 1 : 1} selected · Copy Row</button>`;
    const bottomDock = `<div class="grid-tabs-dock${tabsShell ? " has-tabs" : ""}">${tabsShell || "<span></span>"}${rowChip}</div>`;

    // The docked canvas already reserves its clearance in CSS.
    const extraBottomPad = hasDock ? 0 : tabsShell ? 68 : 44;
    app.innerHTML =
      shell +
        `<div class="grid-scroll" id="grid-scroll">` +
          `<div class="grid-canvas" id="grid-canvas" style="width:${totalW}px;">` +
            `<div class="grid-head" id="grid-head" style="grid-template-columns:${tpl};">${headCells}</div>` +
            `<div class="grid-body" id="grid-body" style="height:${st.displayIndices.length * st.rowH + extraBottomPad}px;"></div>` +
          `</div>` +
        `</div>` +
        bottomDock +
      `</div>`;

    st.scrollEl = document.getElementById("grid-scroll");
    st.bodyEl = document.getElementById("grid-body");
    st.headEl = document.getElementById("grid-head");
    st.canvasEl = document.getElementById("grid-canvas");
    st.copyRowBtn = document.getElementById("grid-copy-row");
    st.renderedRange = [-1, -1];

    // Virtual scroll handler (rAF coalesced for 120 Hz)
    let raf = 0;
    st.scrollEl.addEventListener("scroll", () => {
      if (st.docId) {
        saveSingleDocPref(savedTableView, st.docId, {
          sortCol: st.sortCol,
          sortDir: st.sortDir,
          selectedRowKey: st.selectedRowKey || "",
          scrollTop: st.scrollEl.scrollTop,
          scrollLeft: st.scrollEl.scrollLeft,
        });
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        renderVisibleGridRows(false);
      });
    }, { passive: true });

    // Column sorting (preserves open Find session)
    st.headEl.querySelectorAll("[data-sort-col]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest(".grid-col-resizer")) return;
        const ci = Number(el.getAttribute("data-sort-col"));
        if (st.sortCol !== ci) { st.sortCol = ci; st.sortDir = "asc"; }
        else if (st.sortDir === "asc") st.sortDir = "desc";
        else { st.sortCol = -1; st.sortDir = "none"; }
        rebuildTableIndices();
        recomputeTableFind(true);
        paintTableShell();
        post({ type: "snapshotDirty" });
      });
    });

    // Live column drag-resizing (cleaned up automatically on mouseup, blur, or doc replacement)
    st.headEl.querySelectorAll("[data-resize-col]").forEach((handle) => {
      handle.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        cancelActiveDrags();
        const ci = Number(handle.getAttribute("data-resize-col"));
        const startX = e.clientX;
        const startW = st.colWidths[ci];
        const dragGen = st.renderGen;
        const onMove = (me) => {
          if (tableState !== st || st.renderGen !== dragGen) { cleanup(); return; }
          const nextW = Math.max(60, Math.min(640, startW + (me.clientX - startX)));
          st.colWidths[ci] = nextW;
          const nextTpl = buildGridTemplate(st.colWidths);
          const nextTotal = 54 + st.colWidths.reduce((a, b) => a + b, 0);
          st.canvasEl.style.width = `${nextTotal}px`;
          st.headEl.style.gridTemplateColumns = nextTpl;
          st.bodyEl.querySelectorAll(".grid-row").forEach((r) => { r.style.gridTemplateColumns = nextTpl; });
        };
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          activeDragCleanups.delete(cleanup);
        };
        const onUp = () => {
          cleanup();
          if (tableState === st && st.renderGen === dragGen) post({ type: "snapshotDirty" });
        };
        activeDragCleanups.add(cleanup);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    });

    attachVirtualDragTracking("table", st.scrollEl, st.bodyEl, ".grid-row", "data-row-pos");

    // Row click selection — preserve drag selections and toggle .selected class in-place
    st.bodyEl.addEventListener("click", (e) => {
      virtualSelectAll = false;
      if (hasActiveDragSelection() || (modelDrag && modelDrag.kind === "table" && modelDrag.anchorPos !== modelDrag.focusPos)) return;
      modelDrag = null;
      dragCollapsed = false;
      const rowEl = e.target.closest(".grid-row");
      if (!rowEl) return;
      const pos = Number(rowEl.getAttribute("data-row-pos"));
      st.selectedRowPos = st.selectedRowPos === pos ? -1 : pos;
      st.selectedRowKey = st.selectedRowPos >= 0 ? rowStableKey(st.rows[st.displayIndices[st.selectedRowPos]]) : "";
      if (st.docId) {
        saveSingleDocPref(savedTableView, st.docId, {
          sortCol: st.sortCol,
          sortDir: st.sortDir,
          selectedRowKey: st.selectedRowKey,
          scrollTop: st.scrollEl?.scrollTop || 0,
          scrollLeft: st.scrollEl?.scrollLeft || 0,
        });
      }
      if (st.copyRowBtn) {
        st.copyRowBtn.style.display = st.selectedRowPos >= 0 ? "inline-flex" : "none";
        if (st.selectedRowPos >= 0) st.copyRowBtn.textContent = `Row ${st.selectedRowPos + 1} selected · Copy Row`;
      }
      st.bodyEl.querySelectorAll(".grid-row").forEach((r) => {
        r.classList.toggle("selected", Number(r.getAttribute("data-row-pos")) === st.selectedRowPos);
      });
      emitTableState();
    });

    // Action buttons
    document.getElementById("grid-clear-sort")?.addEventListener("click", () => {
      st.sortCol = -1; st.sortDir = "none";
      rebuildTableIndices();
      recomputeTableFind(true);
      paintTableShell();
      post({ type: "snapshotDirty" });
    });
    const flashBtn = (btn, text) => {
      post({ type: "copy", text });
      const orig = btn.textContent;
      btn.textContent = "Copied";
      btn.classList.add("copied");
      setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1200);
    };
    document.getElementById("grid-copy-tsv")?.addEventListener("click", (e) => flashBtn(e.currentTarget, tableToTsv(st, false)));
    document.getElementById("grid-copy-md")?.addEventListener("click", (e) => flashBtn(e.currentTarget, tableToMarkdown(st)));
    st.copyRowBtn?.addEventListener("click", (e) => flashBtn(e.currentTarget, tableToTsv(st, true)));

    wireTableTabHandlers(st);
    if (st.restoreScroll) {
      const { scrollTop, scrollLeft } = st.restoreScroll;
      st.restoreScroll = null;
      st.scrollEl.scrollTop = scrollTop || 0;
      st.scrollEl.scrollLeft = scrollLeft || 0;
    }
    renderVisibleGridRows(true);
    emitTableState();
  };

  const renderVisibleGridRows = (force = false) => {
    const st = tableState;
    if (!st || !st.scrollEl || !st.bodyEl) return;
    const total = st.displayIndices.length;
    const viewH = st.scrollEl.clientHeight || 600;
    const scrollTop = st.scrollEl.scrollTop;
    const overscan = 16;
    const start = Math.max(0, Math.floor(scrollTop / st.rowH) - overscan);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / st.rowH) + overscan);
    if (!force && start === st.renderedRange[0] && end === st.renderedRange[1]) return;
    st.renderedRange = [start, end];

    const tpl = buildGridTemplate(st.colWidths);
    const activeHit = st.findIdx >= 0 ? st.findHits[st.findIdx] : null;
    const html = [];
    for (let pos = start; pos < end; pos++) {
      const ri = st.displayIndices[pos];
      const row = st.rows[ri] || [];
      const selCls = pos === st.selectedRowPos ? " selected" : "";
      const stripe = pos % 2 === 1 ? " alt" : "";
      const cells = [`<div class="grid-td grid-td-num">${pos + 1}</div>`];
      for (let ci = 0; ci < st.columns.length; ci++) {
        const val = row[ci];
        const isNull = val === null || val === undefined;
        const isNum = !isNull && isNumericCell(val);
        const key = `${pos}:${ci}`;
        const isHit = st.findHitSet.has(key);
        const isActive = activeHit && activeHit.rowPos === pos && activeHit.colIdx === ci;
        const cls = `grid-td${isNum ? " num" : ""}${isNull ? " null" : ""}${isHit ? " grid-hit" : ""}${isActive ? " grid-hit-active" : ""}`;
        const shown = isNull ? "NULL" : escHtml(String(val));
        cells.push(`<div class="${cls}" title="${isNull ? "NULL" : escHtml(String(val))}">${shown}</div>`);
      }
      html.push(
        `<div class="grid-row${stripe}${selCls}" data-row-pos="${pos}" style="top:${pos * st.rowH}px;height:${st.rowH}px;grid-template-columns:${tpl};">${cells.join("")}</div>`
      );
    }
    st.bodyEl.innerHTML = html.join("");
    if (force) H.syncScrollbars?.();
  };

  window.__herdrRenderTable = (payload, sameFile) => {
    virtualSelectAll = false;
    clearModelDrag();
    const renderGen = ++m4RenderGen;
    treeState = null;
    archiveState = null;
    const ext = extOf(payload.filePath);
    const docId = payload.logicalId || payload.filePath;
    if (tableState && tableState.docId && !tableState.loading && !tableState.error) {
      saveSingleDocPref(savedTableView, tableState.docId, {
        sortCol: tableState.sortCol,
        sortDir: tableState.sortDir,
        selectedRowKey: tableState.selectedRowKey || "",
        scrollTop: tableState.scrollEl?.scrollTop || 0,
        scrollLeft: tableState.scrollEl?.scrollLeft || 0,
      });
    }
    if (!sameFile) resetDataView();

    if (payload.loading) {
      tableState = {
        docId,
        filePath: payload.filePath,
        format: (payload.format || ext || "DATA").toUpperCase(),
        loading: true,
        error: null,
        columns: [],
        columnTypes: [],
        rows: [],
        displayIndices: [],
        totalRows: 0,
        truncated: false,
        colWidths: [],
        rowH: 30,
        sortCol: -1,
        sortDir: "none",
        selectedRowPos: -1,
        sheets: [],
        activeSheet: 0,
        tables: [],
        activeTable: "",
        activeFindQuery: "",
        activeFindOpts: {},
        findHits: [],
        findHitSet: new Map(),
        findIdx: -1,
      };
      paintTableShell();
      return;
    }

    if (payload.error) {
      tableState = {
        docId,
        filePath: payload.filePath,
        format: (payload.format || ext || "DATA").toUpperCase(),
        loading: false,
        error: payload.error,
        columns: [],
        columnTypes: [],
        rows: [],
        displayIndices: [],
        totalRows: 0,
        truncated: false,
        colWidths: [],
        rowH: 30,
        sortCol: -1,
        sortDir: "none",
        selectedRowPos: -1,
        activeFindQuery: "",
        activeFindOpts: {},
        findHits: [],
        findHitSet: new Map(),
        findIdx: -1,
      };
      paintTableShell();
      return;
    }

    let columns = [], columnTypes = [], rows = [], totalRows = 0, truncated = false, format = ext.toUpperCase() || "TABLE";
    let sheets = [], activeSheet = 0, tables = [], activeTable = "";

    if (payload.richData) {
      const rd = payload.richData;
      format = rd.format || format;
      columns = Array.isArray(rd.columns) ? rd.columns : [];
      columnTypes = Array.isArray(rd.columnTypes) ? rd.columnTypes : [];
      rows = Array.isArray(rd.rows) ? rd.rows : [];
      totalRows = Number.isFinite(rd.totalRows) ? rd.totalRows : rows.length;
      truncated = Boolean(rd.truncated);
      sheets = Array.isArray(rd.sheets) ? rd.sheets : [];
      activeSheet = Number.isFinite(rd.activeSheet) ? rd.activeSheet : 0;
      tables = Array.isArray(rd.tables) ? rd.tables : [];
      activeTable = typeof rd.activeTable === "string" ? rd.activeTable : "";
    } else {
      const delim = (ext === "tsv" || ext === "tab") ? "\t" : ",";
      format = (ext === "tsv" || ext === "tab") ? "TSV" : "CSV";
      const parsed = parseDelimited(payload.text || "", delim);
      columns = parsed.columns;
      columnTypes = [];
      rows = parsed.rows;
      totalRows = parsed.totalRows;
      truncated = parsed.truncated;
    }

    const saved = sameFile ? savedTableView.get(docId) : null;
    const prevSortCol = saved ? saved.sortCol : -1;
    const prevSortDir = saved ? saved.sortDir : "none";

    tableState = {
      docId,
      renderGen,
      filePath: payload.filePath,
      format,
      loading: false,
      error: null,
      columns,
      columnTypes,
      rows,
      displayIndices: [],
      totalRows,
      truncated,
      colWidths: computeColWidths(columns, columnTypes, rows),
      rowH: 30,
      sortCol: prevSortCol >= 0 && prevSortCol < columns.length ? prevSortCol : -1,
      sortDir: prevSortCol >= 0 && prevSortCol < columns.length ? prevSortDir : "none",
      selectedRowPos: -1,
      selectedRowKey: saved ? (saved.selectedRowKey || "") : "",
      sheets,
      activeSheet,
      tables,
      activeTable,
      restoreScroll: saved ? { scrollTop: saved.scrollTop, scrollLeft: saved.scrollLeft } : null,
      activeFindQuery: "",
      activeFindOpts: {},
      findHits: [],
      findHitSet: new Map(),
      findIdx: -1,
      renderedRange: [-1, -1],
    };
    rebuildTableIndices();
    paintTableShell();
  };

  // =========================================================================
  // 2. INTERACTIVE STRUCTURED DATA TREE (JSON / JSONC / JSONL / YAML / TOML / XML / PLIST)
  // =========================================================================

  const nextNonTriviaChar = (text, start) => {
    const n = text.length;
    for (let i = start; i < n; i++) {
      const ch = text[i], next = text[i + 1];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;
      if (ch === "/" && next === "/") {
        while (i < n && text[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
        i++;
        continue;
      }
      return ch;
    }
    return "";
  };

  // String-aware JSONC comment & trailing-comma stripper (never mutates strings like "x,]")
  const stripJsonc = (text) => {
    let out = "";
    let inStr = false;
    let esc = false;
    const n = text.length;
    for (let i = 0; i < n; i++) {
      const ch = text[i], next = text[i + 1];
      if (inStr) {
        out += ch;
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; continue; }
      if (ch === "/" && next === "/") {
        while (i < n && text[i] !== "\n") i++;
        if (i < n) out += "\n";
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        let hadNl = false;
        while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
          if (text[i] === "\n") { out += "\n"; hadNl = true; }
          i++;
        }
        if (i >= n) throw new Error("Unterminated block comment.");
        if (!hadNl) out += " ";
        i++;
        continue;
      }
      if (ch === ",") {
        const ahead = nextNonTriviaChar(text, i + 1);
        if (ahead === "}" || ahead === "]") continue;
        out += ch;
      } else {
        out += ch;
      }
    }
    return out;
  };

  const JSON_NUM_STICKY = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

  const canonicalDecimalKey = (s) => {
    const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m) return null;
    const sign = m[1];
    const intPart = m[2];
    const fracPart = m[3] || "";
    let exp = m[4] ? parseInt(m[4], 10) : 0;
    if (!Number.isSafeInteger(exp)) return null;
    const digits = (intPart + fracPart).replace(/^0+/, "");
    if (!digits) return "0";
    exp -= fracPart.length;
    const trimmed = digits.replace(/0+$/, "");
    exp += digits.length - trimmed.length;
    return `${sign}${trimmed}e${exp}`;
  };

  const jsonNumberLosesPrecision = (raw) => {
    if (raw === "-0" || /^-0(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(raw)) return true;
    const num = Number(raw);
    if (!Number.isFinite(num) || Object.is(num, -0)) return true;
    const rawKey = canonicalDecimalKey(raw);
    const numKey = canonicalDecimalKey(String(num));
    if (!rawKey || !numKey) return true;
    return rawKey !== numKey;
  };

  // Self-contained iterative lossless JSON parser (RFC 8259):
  // zero sentinel tags (immune to escaped-key collisions like "\u005f_hn0__"),
  // null-prototype objects (preserves literal "__proto__" own properties),
  // and exact token preservation for non-round-tripping integers/decimals/exponents.
  const parseJsonLossless = (source) => {
    const s = String(source ?? "");
    const n = s.length;
    let i = 0;

    const skipWs = () => {
      while (i < n) {
        const c = s.charCodeAt(i);
        if (c === 32 || c === 9 || c === 10 || c === 13) i++;
        else break;
      }
    };

    const readString = () => {
      const start = i;
      i++;
      while (i < n) {
        const c = s.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 34) {
          i++;
          return JSON.parse(s.slice(start, i));
        }
        if (c < 0x20) throw new SyntaxError(`Unescaped control character at ${i}`);
        i++;
      }
      throw new SyntaxError("Unterminated JSON string");
    };

    const readPrimitive = () => {
      const ch = s[i];
      if (ch === '"') return readString();
      if (ch === "t" && s.startsWith("true", i)) { i += 4; return true; }
      if (ch === "f" && s.startsWith("false", i)) { i += 5; return false; }
      if (ch === "n" && s.startsWith("null", i)) { i += 4; return null; }
      if (ch === "-" || (ch >= "0" && ch <= "9")) {
        JSON_NUM_STICKY.lastIndex = i;
        const m = JSON_NUM_STICKY.exec(s);
        if (!m) throw new SyntaxError(`Invalid JSON number at ${i}`);
        const raw = m[0];
        i += raw.length;
        const isShortInt = !raw.includes(".") && !raw.includes("e") && !raw.includes("E") && raw.length <= 15 && raw !== "-0";
        if (!isShortInt && jsonNumberLosesPrecision(raw)) return makeLosslessNum(raw);
        return Number(raw);
      }
      throw new SyntaxError(`Unexpected token '${ch ?? "EOF"}' at ${i}`);
    };

    const stack = [];
    let rootVal;
    let hasRoot = false;
    let expectValue = true;

    const attach = (val) => {
      if (stack.length === 0) {
        rootVal = val;
        hasRoot = true;
      } else {
        const top = stack[stack.length - 1];
        if (top.type === "arr") {
          top.val.push(val);
        } else {
          Object.defineProperty(top.val, top.key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          top.key = null;
        }
      }
    };

    while (true) {
      skipWs();
      if (expectValue) {
        if (i >= n) throw new SyntaxError("Unexpected end of JSON input");
        const ch = s[i];
        if (ch === "[") {
          i++;
          const arr = [];
          attach(arr);
          skipWs();
          if (s[i] === "]") { i++; expectValue = false; continue; }
          stack.push({ type: "arr", val: arr });
          expectValue = true;
          continue;
        }
        if (ch === "{") {
          i++;
          const obj = Object.create(null);
          attach(obj);
          skipWs();
          if (s[i] === "}") { i++; expectValue = false; continue; }
          if (s[i] !== '"') throw new SyntaxError(`Expected property name at ${i}`);
          const key = readString();
          skipWs();
          if (s[i] !== ":") throw new SyntaxError(`Expected ':' at ${i}`);
          i++;
          stack.push({ type: "obj", val: obj, key });
          expectValue = true;
          continue;
        }
        attach(readPrimitive());
        expectValue = false;
        continue;
      }

      if (stack.length === 0) break;
      const top = stack[stack.length - 1];
      const ch = s[i];
      if (top.type === "arr") {
        if (ch === ",") { i++; expectValue = true; continue; }
        if (ch === "]") { i++; stack.pop(); expectValue = false; continue; }
        throw new SyntaxError(`Expected ',' or ']' at ${i}`);
      } else {
        if (ch === ",") {
          i++;
          skipWs();
          if (s[i] !== '"') throw new SyntaxError(`Expected property name at ${i}`);
          top.key = readString();
          skipWs();
          if (s[i] !== ":") throw new SyntaxError(`Expected ':' at ${i}`);
          i++;
          expectValue = true;
          continue;
        }
        if (ch === "}") { i++; stack.pop(); expectValue = false; continue; }
        throw new SyntaxError(`Expected ',' or '}' at ${i}`);
      }
    }

    skipWs();
    if (!hasRoot || i !== n) throw new SyntaxError(`Unexpected trailing token at ${i}`);
    return rootVal;
  };

  // Decode read_rich_file.py structured wrappers ONLY at the Python plist boundary
  const decodePythonStructured = (val, depth = 0) => {
    if (depth > 96 || val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map((x) => decodePythonStructured(x, depth + 1));
    if (Object.prototype.hasOwnProperty.call(val, "__herdr_t__")) {
      const kind = val.__herdr_t__;
      if ((kind === "num" || kind === "number") && typeof val.v === "string") return makeLosslessNum(val.v);
      if ((kind === "date" || kind === "bytes") && typeof val.v === "string") return val.v;
      if (kind === "dict" && val.v && typeof val.v === "object" && !Array.isArray(val.v)) {
        const out = Object.create(null);
        for (const [k, child] of Object.entries(val.v)) {
          Object.defineProperty(out, k, { value: decodePythonStructured(child, depth + 1), enumerable: true, writable: true, configurable: true });
        }
        return out;
      }
    }
    const out = Object.create(null);
    for (const [k, child] of Object.entries(val)) {
      Object.defineProperty(out, k, { value: decodePythonStructured(child, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  };

  const parseXmlToObject = (text) => {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const err = doc.querySelector("parsererror");
    if (err) throw new Error((err.textContent || "Invalid XML").split("\n")[0].trim());
    const convert = (el, depth = 0) => {
      if (depth > 96) return "<max depth>";
      const obj = Object.create(null);
      if (el.attributes && el.attributes.length) {
        const attrs = Object.create(null);
        for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
        obj["@attributes"] = attrs;
      }
      const elemChildren = [];
      let textBuf = "";
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === Node.ELEMENT_NODE) elemChildren.push(child);
        else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
          const t = child.nodeValue?.trim();
          if (t) textBuf += (textBuf ? " " : "") + t;
        }
      }
      if (!elemChildren.length && !obj["@attributes"]) return textBuf;
      if (textBuf) obj["#text"] = textBuf;
      for (const ch of elemChildren) {
        const tag = ch.tagName;
        const val = convert(ch, depth + 1);
        if (Object.prototype.hasOwnProperty.call(obj, tag)) {
          if (!Array.isArray(obj[tag])) obj[tag] = [obj[tag]];
          obj[tag].push(val);
        } else {
          obj[tag] = val;
        }
      }
      return obj;
    };
    const root = doc.documentElement;
    const wrapped = Object.create(null);
    wrapped[root.tagName] = convert(root, 0);
    return wrapped;
  };

  const formatPathSeg = (parentPath, key, isArrayIdx) => {
    if (isArrayIdx) return `${parentPath}[${key}]`;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return parentPath ? `${parentPath}.${key}` : key;
    return `${parentPath}[${JSON.stringify(key)}]`;
  };

  const buildTreeModel = (rootVal) => {
    const nodes = [];
    const MAX_BUILD = 50000;
    const MAX_DEPTH = 64;
    let truncated = false;
    let truncatedReason = "";

    const scalarPreview = (v) => {
      if (v === null || v === undefined) return { kind: "null", text: "null" };
      if (isLosslessNum(v)) return { kind: "number", text: v[LOSSLESS_NUM] };
      if (typeof v === "boolean") return { kind: "boolean", text: v ? "true" : "false" };
      if (typeof v === "number") return { kind: "number", text: Object.is(v, -0) ? "-0" : String(v) };
      if (typeof v === "string") return { kind: "string", text: JSON.stringify(v) };
      return { kind: "string", text: String(v) };
    };

    const visit = (val, key, isIdx, parentId, depth, path) => {
      if (nodes.length >= MAX_BUILD) {
        truncated = true;
        if (!truncatedReason) truncatedReason = `node cap (${MAX_BUILD.toLocaleString()} nodes)`;
        return null;
      }
      const id = nodes.length;
      if (depth >= MAX_DEPTH && val && typeof val === "object" && !isLosslessNum(val)) {
        truncated = true;
        if (!truncatedReason) truncatedReason = `nesting cap (${MAX_DEPTH} levels)`;
        const summary = Array.isArray(val) ? `[${val.length} items — max depth]` : `{${Object.keys(val).length} keys — max depth}`;
        nodes.push({ id, parentId, depth, key, isIdx, path, kind: "string", raw: val, childIds: [], summary: "", valueText: summary });
        return id;
      }
      if (Array.isArray(val)) {
        const node = { id, parentId, depth, key, isIdx, path, kind: "array", raw: val, childIds: [], summary: `[${val.length} ${val.length === 1 ? "item" : "items"}]`, valueText: "" };
        nodes.push(node);
        for (let i = 0; i < val.length; i++) {
          const cid = visit(val[i], String(i), true, id, depth + 1, formatPathSeg(path, i, true));
          if (cid != null) node.childIds.push(cid);
          else break;
        }
        return id;
      }
      if (val && typeof val === "object" && !isLosslessNum(val)) {
        const entries = Object.entries(val);
        const node = { id, parentId, depth, key, isIdx, path, kind: "object", raw: val, childIds: [], summary: `{${entries.length} ${entries.length === 1 ? "key" : "keys"}}`, valueText: "" };
        nodes.push(node);
        for (const [k, v] of entries) {
          const cid = visit(v, k, false, id, depth + 1, formatPathSeg(path, k, false));
          if (cid != null) node.childIds.push(cid);
          else break;
        }
        return id;
      }
      const sc = scalarPreview(val);
      const node = { id, parentId, depth, key, isIdx, path, kind: sc.kind, raw: val, childIds: [], summary: "", valueText: sc.text };
      nodes.push(node);
      return id;
    };

    visit(rootVal, "$", false, -1, 0, "$");
    return { nodes, truncated, truncatedReason };
  };

  // Lossless iterative JSON serializer: counts EVERY value (scalars and containers)
  // against MAX_SERIALIZE_NODES and iterates one child at a time via O(depth) cursor frames.
  // Preserves non-round-tripping numbers and literal `__proto__` keys; declines copy cleanly
  // (returns null) if limits are exceeded rather than corrupting JSON.
  const serializeTreeValue = (raw) => {
    if (raw === null || raw === undefined) return "null";
    if (isLosslessNum(raw)) return raw[LOSSLESS_NUM];
    if (typeof raw === "string") return raw;
    if (typeof raw !== "object") return Object.is(raw, -0) ? "-0" : String(raw);

    const MAX_SERIALIZE_NODES = 250000;
    const MAX_SERIALIZE_CHARS = 16 * 1024 * 1024;
    let visitedNodes = 0;
    let charCount = 0;
    const out = [];
    const push = (s) => {
      charCount += s.length;
      if (charCount > MAX_SERIALIZE_CHARS) throw new Error("Copy size limit exceeded");
      out.push(s);
    };
    const indentOf = (d) => (d > 0 ? "  ".repeat(Math.min(d, 64)) : "");

    const activeSet = new Set();
    const stack = [];

    const emitValue = (v, depth) => {
      if (++visitedNodes > MAX_SERIALIZE_NODES) throw new Error("Copy node limit exceeded");
      if (v === null || v === undefined) { push("null"); return; }
      if (isLosslessNum(v)) {
        const rawNum = v[LOSSLESS_NUM];
        push(JSON_NUM_EXACT_RE.test(rawNum) ? rawNum : "null");
        return;
      }
      if (typeof v === "boolean") { push(v ? "true" : "false"); return; }
      if (typeof v === "number") { push(Number.isFinite(v) ? (Object.is(v, -0) ? "-0" : String(v)) : "null"); return; }
      if (typeof v === "string") { push(JSON.stringify(v)); return; }
      if (typeof v !== "object") { push(JSON.stringify(String(v))); return; }

      if (activeSet.has(v)) throw new Error("Cyclic value");
      if (Array.isArray(v)) {
        if (v.length === 0) { push("[]"); return; }
        activeSet.add(v);
        push("[\n");
        stack.push({ kind: "arr", val: v, idx: 0, depth });
        return;
      }
      const keys = Object.keys(v);
      if (keys.length === 0) { push("{}"); return; }
      activeSet.add(v);
      push("{\n");
      stack.push({ kind: "obj", val: v, keys, idx: 0, depth });
    };

    try {
      emitValue(raw, 0);
      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.kind === "arr") {
          if (frame.idx >= frame.val.length) {
            push(`\n${indentOf(frame.depth)}]`);
            activeSet.delete(frame.val);
            stack.pop();
            continue;
          }
          if (frame.idx > 0) push(",\n");
          push(indentOf(frame.depth + 1));
          const child = frame.val[frame.idx++];
          emitValue(child, frame.depth + 1);
        } else {
          if (frame.idx >= frame.keys.length) {
            push(`\n${indentOf(frame.depth)}}`);
            activeSet.delete(frame.val);
            stack.pop();
            continue;
          }
          if (frame.idx > 0) push(",\n");
          const k = frame.keys[frame.idx++];
          push(`${indentOf(frame.depth + 1)}${JSON.stringify(k)}: `);
          emitValue(frame.val[k], frame.depth + 1);
        }
      }
      return out.join("");
    } catch {
      return null;
    }
  };

  const rebuildVisibleTree = () => {
    const st = treeState;
    if (!st || !st.nodes.length) return;
    clearModelDrag();
    const vis = [];
    const walk = (id) => {
      vis.push(id);
      const n = st.nodes[id];
      if (n.childIds.length && st.expanded.has(id)) {
        for (const cid of n.childIds) walk(cid);
      }
    };
    walk(0);
    st.visible = vis;
  };

  const emitTreeState = () => {
    if (!treeState) return;
    const sel = treeState.selectedId >= 0 ? treeState.nodes[treeState.selectedId] : null;
    post({
      type: "docState",
      kind: "tree",
      ready: !treeState.loading && !treeState.error,
      error: treeState.error || null,
      format: treeState.format,
      nodeCount: treeState.nodes.length,
      visibleNodes: treeState.visible.length,
      truncated: Boolean(treeState.truncated),
      copyRefused: treeState.copyNotice || "",
      selectedPath: sel ? sel.path : "$",
    });
  };

  const clearTreeCopyNotice = (st) => {
    if (!st || !st.copyNotice) return;
    st.copyNotice = "";
    const nEl = document.getElementById("tree-copy-notice");
    if (nEl) {
      nEl.textContent = "";
      nEl.style.display = "none";
    }
    emitTreeState();
    post({ type: "snapshotDirty" });
  };

  const showTreeCopyNotice = (st, reason) => {
    if (!st) return;
    const msg = String(reason || "Value exceeds copy limit (250,000 nodes / 16 MiB).");
    st.copyNotice = msg;
    const noticeEl = document.getElementById("tree-copy-notice");
    if (noticeEl) {
      noticeEl.textContent = `Copy declined: ${msg} Clipboard unchanged.`;
      noticeEl.style.display = "block";
    } else if (app && typeof app.innerHTML === "string" && app.innerHTML.includes("tree-shell")) {
      const banner = `<div id="tree-copy-notice" class="data-copy-notice" role="status" aria-live="polite" style="padding:6px 14px;font-size:11.5px;color:var(--ansi3);border-bottom:1px solid var(--border);background:var(--raised);">Copy declined: ${escHtml(msg)} Clipboard unchanged.</div>`;
      app.innerHTML = app.innerHTML.replace(`<div class="tree-scroll"`, `${banner}<div class="tree-scroll"`);
    }
    post({ type: "copyRefused", reason: msg });
    emitTreeState();
    post({ type: "snapshotDirty" });
  };

  const paintTreeShell = () => {
    const st = treeState;
    if (!st) return;
    if (st.loading) {
      app.innerHTML = `<div class="data-loading"><span class="data-spinner"></span>Reading ${escHtml(st.format || "document")}…</div>`;
      emitTreeState();
      return;
    }
    if (st.error) {
      app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">${escHtml(st.error)}</div>`;
      emitTreeState();
      return;
    }
    const truncBanner = st.truncated
      ? `<div class="data-trunc-banner" style="padding:6px 14px;font-size:11.5px;color:var(--muted);border-bottom:1px solid var(--border);background:var(--raised);">Partial tree — showing first ${st.nodes.length.toLocaleString()} nodes (${escHtml(st.truncatedReason || "size/depth limit reached")}).</div>`
      : "";
    const copyNoticeBanner = `<div id="tree-copy-notice" class="data-copy-notice" role="status" aria-live="polite" style="display:${st.copyNotice ? "block" : "none"};padding:6px 14px;font-size:11.5px;color:var(--ansi3);border-bottom:1px solid var(--border);background:var(--raised);">${st.copyNotice ? `Copy declined: ${escHtml(st.copyNotice)} Clipboard unchanged.` : ""}</div>`;
    app.innerHTML =
      `<div class="data-shell tree-shell">` +
        truncBanner +
        copyNoticeBanner +
        `<div class="tree-scroll" id="tree-scroll" tabindex="0">` +
          `<div class="tree-body" id="tree-body" style="height:${st.visible.length * st.rowH}px;"></div>` +
        `</div>` +
      `</div>`;

    st.scrollEl = document.getElementById("tree-scroll");
    st.bodyEl = document.getElementById("tree-body");
    st.pathEl = null;
    st.renderedRange = [-1, -1];
    attachVirtualDragTracking("tree", st.scrollEl, st.bodyEl, ".tree-row", "data-tree-pos");

    let raf = 0;
    st.scrollEl.addEventListener("scroll", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; renderVisibleTreeRows(false); });
    }, { passive: true });

    st.bodyEl.addEventListener("click", (e) => {
      virtualSelectAll = false;
      if (hasActiveDragSelection()) return;
      const row = e.target.closest(".tree-row");
      if (!row) return;
      const id = Number(row.getAttribute("data-node-id"));
      const node = st.nodes[id];
      if (!node) return;
      st.selectedId = id;
      if (st.pathEl) { st.pathEl.textContent = node.path; st.pathEl.title = node.path; }
      if (node.childIds.length && (e.target.closest(".tree-chev") || e.detail === 2)) {
        if (st.expanded.has(id)) st.expanded.delete(id);
        else st.expanded.add(id);
        rebuildVisibleTree();
        st.bodyEl.style.height = `${st.visible.length * st.rowH}px`;
        post({ type: "snapshotDirty" });
        renderVisibleTreeRows(true);
      } else {
        st.bodyEl.querySelectorAll(".tree-row").forEach((r) => {
          r.classList.toggle("selected", Number(r.getAttribute("data-node-id")) === id);
        });
      }
      emitTreeState();
    });

    st.scrollEl.addEventListener("keydown", (e) => {
      const idx = st.visible.indexOf(st.selectedId);
      if (idx < 0) return;
      const node = st.nodes[st.selectedId];
      if (e.key === "ArrowDown" && idx + 1 < st.visible.length) {
        e.preventDefault(); selectTreeNode(st.visible[idx + 1], true);
      } else if (e.key === "ArrowUp" && idx > 0) {
        e.preventDefault(); selectTreeNode(st.visible[idx - 1], true);
      } else if (e.key === "ArrowRight" && node.childIds.length) {
        e.preventDefault();
        if (!st.expanded.has(node.id)) {
          st.expanded.add(node.id);
          rebuildVisibleTree();
          st.bodyEl.style.height = `${st.visible.length * st.rowH}px`;
          renderVisibleTreeRows(true);
          emitTreeState();
        } else if (node.childIds.length) {
          selectTreeNode(node.childIds[0], true);
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (node.childIds.length && st.expanded.has(node.id)) {
          st.expanded.delete(node.id);
          rebuildVisibleTree();
          st.bodyEl.style.height = `${st.visible.length * st.rowH}px`;
          renderVisibleTreeRows(true);
          emitTreeState();
        } else if (node.parentId >= 0) {
          selectTreeNode(node.parentId, true);
        }
      }
    });

    const flashBtn = (btn, text) => {
      clearTreeCopyNotice(st);
      post({ type: "copy", text });
      const orig = btn.textContent;
      btn.textContent = "Copied";
      btn.classList.add("copied");
      setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1200);
    };
    document.getElementById("tree-copy-path")?.addEventListener("click", (e) => {
      const cur = st.nodes[st.selectedId] || st.nodes[0];
      if (cur) flashBtn(e.currentTarget, cur.path);
    });
    document.getElementById("tree-copy-val")?.addEventListener("click", (e) => {
      const cur = st.nodes[st.selectedId] || st.nodes[0];
      if (cur) {
        const serialized = serializeTreeValue(cur.raw);
        if (serialized !== null) flashBtn(e.currentTarget, serialized);
        else showTreeCopyNotice(st, "Value exceeds copy limit (250,000 nodes / 16 MiB).");
      }
    });

    if (st.restoreScrollTop > 0) {
      st.scrollEl.scrollTop = st.restoreScrollTop;
      st.restoreScrollTop = 0;
    }
    renderVisibleTreeRows(true);
    emitTreeState();
  };

  const selectTreeNode = (nodeId, scrollIntoView = false) => {
    const st = treeState;
    if (!st) return;
    const node = st.nodes[nodeId];
    if (!node) return;
    // Expand ancestor chain so node is visible
    let p = node.parentId;
    let changed = false;
    while (p >= 0) {
      if (!st.expanded.has(p)) { st.expanded.add(p); changed = true; }
      p = st.nodes[p].parentId;
    }
    if (changed) {
      rebuildVisibleTree();
      if (st.bodyEl) st.bodyEl.style.height = `${st.visible.length * st.rowH}px`;
    }
    st.selectedId = nodeId;
    if (st.pathEl) { st.pathEl.textContent = node.path; st.pathEl.title = node.path; }
    if (scrollIntoView && st.scrollEl) {
      const pos = st.visible.indexOf(nodeId);
      if (pos >= 0) {
        const y = pos * st.rowH;
        const viewH = st.scrollEl.clientHeight || 500;
        if (y < st.scrollEl.scrollTop + 40 || y > st.scrollEl.scrollTop + viewH - 60) {
          st.scrollEl.scrollTop = Math.max(0, y - Math.floor(viewH * 0.38));
        }
      }
    }
    if (st.restoreScrollTop > 0) {
      st.scrollEl.scrollTop = st.restoreScrollTop;
      st.restoreScrollTop = 0;
    }
    renderVisibleTreeRows(true);
    emitTreeState();
  };

  const renderVisibleTreeRows = (force = false) => {
    const st = treeState;
    if (!st || !st.scrollEl || !st.bodyEl) return;
    const total = st.visible.length;
    const viewH = st.scrollEl.clientHeight || 600;
    const scrollTop = st.scrollEl.scrollTop;
    const overscan = 20;
    const start = Math.max(0, Math.floor(scrollTop / st.rowH) - overscan);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / st.rowH) + overscan);
    if (!force && start === st.renderedRange[0] && end === st.renderedRange[1]) return;
    st.renderedRange = [start, end];

    const activeHitId = st.findIdx >= 0 ? st.findHits[st.findIdx] : -1;
    const html = [];
    for (let pos = start; pos < end; pos++) {
      const id = st.visible[pos];
      const n = st.nodes[id];
      const hasKids = n.childIds.length > 0;
      const isExp = st.expanded.has(id);
      const isSel = id === st.selectedId;
      const isHit = st.findHitSet.has(id);
      const isActive = id === activeHitId;
      const indent = 12 + n.depth * 18;
      const chev = hasKids ? `<button class="tree-chev" type="button" aria-expanded="${isExp}">${SVG_CHEVRON}</button>` : `<span class="tree-chev-sp"></span>`;
      const keyHtml = n.isIdx
        ? `<span class="tree-idx">[${escHtml(n.key)}]</span>`
        : `<span class="tree-key">${escHtml(n.key)}</span>`;
      const valHtml = hasKids
        ? `<span class="tree-summary">${escHtml(n.summary)}</span>`
        : `<span class="tree-val tree-val-${n.kind}">${escHtml(n.valueText)}</span>`;
      const rowCls = `tree-row${isSel ? " selected" : ""}${isHit ? " tree-hit" : ""}${isActive ? " tree-hit-active" : ""}`;
      html.push(
        `<div class="${rowCls}" data-node-id="${id}" data-tree-pos="${pos}" style="top:${pos * st.rowH}px;height:${st.rowH}px;padding-left:${indent}px;">` +
          `${chev}${keyHtml}<span class="tree-colon">:</span>${valHtml}` +
        `</div>`
      );
    }
    st.bodyEl.innerHTML = html.join("");
    if (force) H.syncScrollbars?.();
  };

  window.__herdrRenderTree = (payload, sameFile) => {
    virtualSelectAll = false;
    clearModelDrag();
    const renderGen = ++m4RenderGen;
    tableState = null;
    archiveState = null;
    const ext = extOf(payload.filePath);
    const docId = payload.logicalId || payload.filePath;
    if (treeState && treeState.docId && !treeState.loading && !treeState.error) {
      const expPaths = new Set();
      for (const id of treeState.expanded) {
        if (treeState.nodes[id]) expPaths.add(treeState.nodes[id].path);
      }
      saveSingleDocPref(savedTreeView, treeState.docId, {
        expandedPaths: expPaths,
        selectedPath: treeState.nodes[treeState.selectedId]?.path || "$",
        scrollTop: treeState.scrollEl?.scrollTop || 0,
      });
    }
    if (!sameFile) resetDataView();

    if (payload.loading) {
      treeState = { docId, filePath: payload.filePath, format: (payload.format || ext || "TREE").toUpperCase(), loading: true, error: null, nodes: [], visible: [], expanded: new Set(), selectedId: 0, truncated: false, rowH: 26, findHits: [], findHitSet: new Set(), findIdx: -1 };
      paintTreeShell();
      return;
    }
    if (payload.error) {
      treeState = { docId, filePath: payload.filePath, format: (payload.format || ext || "TREE").toUpperCase(), loading: false, error: payload.error, nodes: [], visible: [], expanded: new Set(), selectedId: 0, truncated: false, rowH: 26, findHits: [], findHitSet: new Set(), findIdx: -1 };
      paintTreeShell();
      return;
    }

    let format = ext.toUpperCase() || "JSON";
    let built;
    try {
      let parsedData;
      if (payload.richData) {
        format = payload.richData.format || "PLIST";
        parsedData = decodePythonStructured(payload.richData.data);
      } else {
        const text = String(payload.text ?? "").replace(/^\uFEFF/, "");
        if (ext === "yaml" || ext === "yml") {
          format = "YAML";
          if (!window.__herdrYamlToml?.parseYaml) throw new Error("YAML parser bundle unavailable.");
          const yres = window.__herdrYamlToml.parseYaml(text);
          parsedData = yres && typeof yres === "object" && "data" in yres && "multi" in yres ? yres.data : yres;
        } else if (ext === "toml") {
          format = "TOML";
          if (!window.__herdrYamlToml?.parseToml) throw new Error("TOML parser bundle unavailable.");
          parsedData = window.__herdrYamlToml.parseToml(text);
        } else if (ext === "xml") {
          format = "XML";
          parsedData = parseXmlToObject(text);
        } else if (ext === "jsonl" || ext === "ndjson") {
          format = "JSONL";
          parsedData = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim()).map((l) => parseJsonLossless(l));
        } else {
          const isJsonc = ext === "jsonc" || /(?:tsconfig(?:\.[^/]+)?|jsconfig(?:\.[^/]+)?|\.babelrc|\.eslintrc|\.prettierrc|devcontainer)\.json$/i.test(payload.filePath || "") || /\/\.vscode\/[^/]+\.json$/i.test(payload.filePath || "");
          format = isJsonc ? "JSONC" : "JSON";
          parsedData = parseJsonLossless(isJsonc ? stripJsonc(text) : text);
        }
      }
      built = buildTreeModel(parsedData);
    } catch (err) {
      treeState = { docId, filePath: payload.filePath, format, loading: false, error: `Unable to parse ${format}: ${err?.message || err}`, nodes: [], visible: [], expanded: new Set(), selectedId: 0, truncated: false, rowH: 26, findHits: [], findHitSet: new Set(), findIdx: -1 };
      paintTreeShell();
      return;
    }

    const { nodes, truncated, truncatedReason } = built;
    const saved = sameFile ? savedTreeView.get(docId) : null;
    const expanded = new Set([0]);
    let selectedId = 0;
    if (saved) {
      for (const n of nodes) {
        if (saved.expandedPaths.has(n.path)) expanded.add(n.id);
        if (n.path === saved.selectedPath) selectedId = n.id;
      }
    } else {
      let budget = 350;
      for (const n of nodes) {
        if (n.depth <= 2 && n.childIds.length && budget > 0) {
          expanded.add(n.id);
          budget -= n.childIds.length;
        }
      }
    }

    treeState = {
      docId,
      renderGen,
      filePath: payload.filePath,
      format,
      loading: false,
      error: null,
      nodes,
      truncated,
      truncatedReason: truncatedReason || "",
      visible: [],
      expanded,
      selectedId,
      restoreScrollTop: saved ? saved.scrollTop : 0,
      rowH: 26,
      findHits: [],
      findHitSet: new Set(),
      findIdx: -1,
      renderedRange: [-1, -1],
    };
    rebuildVisibleTree();
    paintTreeShell();
  };

  // =========================================================================
  // 3. INTERACTIVE ARCHIVE EXPLORER (ZIP / TAR / TAR.GZ / TAR.BZ2 / TAR.XZ)
  // =========================================================================

  const MAX_ARCHIVE_TREE_DEPTH = 128;

  const normalizeArchiveSegments = (rawPath) => {
    const clean = String(rawPath || "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (!clean) return [];
    const parts = clean.split("/").filter((s) => s.length > 0);
    if (parts.length <= MAX_ARCHIVE_TREE_DEPTH) return parts;
    return [...parts.slice(0, MAX_ARCHIVE_TREE_DEPTH - 1), parts.slice(MAX_ARCHIVE_TREE_DEPTH - 1).join("/")];
  };

  const buildArchiveTree = (entries) => {
    const root = { id: "root", name: "", path: "", dir: true, size: 0, compressed: 0, modified: "", dirs: new Map(), files: [], memberIds: new Set(), depth: -1 };
    const allDirs = [root];
    for (let idx = 0; idx < entries.length; idx++) {
      const e = entries[idx];
      const parts = normalizeArchiveSegments(e.path);
      if (!parts.length) continue;
      let cur = root;
      const parentDirs = [];
      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i];
        const isLast = i === parts.length - 1;
        const isDir = isLast ? Boolean(e.dir) : true;
        const dirId = parts.slice(0, i + 1).join("/") + "/";
        if (isDir) {
          let node = cur.dirs.get(seg);
          if (!node) {
            node = {
              id: dirId,
              name: seg,
              path: dirId,
              dir: true,
              size: 0,
              compressed: 0,
              modified: isLast ? (e.modified || "") : "",
              dirs: new Map(),
              files: [],
              memberIds: new Set(),
              depth: i,
            };
            cur.dirs.set(seg, node);
            allDirs.push(node);
          } else if (isLast && e.modified) {
            node.modified = e.modified;
          }
          if (isLast) node.memberIds.add(idx);
          parentDirs.push(dirId);
          cur = node;
        } else {
          // Keep every archive file member as its own node (preserves duplicate paths & original path)
          cur.files.push({
            id: `m-${idx}`,
            memberId: idx,
            name: seg,
            path: String(e.path || parts.join("/")),
            dir: false,
            size: e.size || 0,
            compressed: e.compressed || 0,
            modified: e.modified || "",
            parentDirs: parentDirs.slice(),
            depth: i,
          });
        }
      }
    }
    // Iterative post-order rollup (handles arbitrarily deep trees without recursion overflow)
    const order = [];
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      order.push(n);
      for (const d of n.dirs.values()) stack.push(d);
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const n = order[i];
      let size = 0, comp = 0, files = 0;
      for (const f of n.files) {
        size += f.size || 0;
        comp += f.compressed || 0;
        files += 1;
      }
      for (const d of n.dirs.values()) {
        size += d.size || 0;
        comp += d.compressed || 0;
        files += d.fileCount || 0;
      }
      n.size = size;
      n.compressed = comp;
      n.fileCount = files;
    }
    root._dirCount = Math.max(0, allDirs.length - 1);
    return root;
  };

  const rebuildArchiveRows = () => {
    const st = archiveState;
    if (!st) return;
    clearModelDrag();
    const cmp = (a, b) => {
      if (st.viewMode === "tree" && a.dir !== b.dir) return a.dir ? -1 : 1;
      const mult = st.sortDir === "desc" ? -1 : 1;
      let diff = 0;
      if (st.sortBy === "size") diff = ((a.size || 0) - (b.size || 0)) * mult;
      else if (st.sortBy === "compressed") diff = ((a.compressed || 0) - (b.compressed || 0)) * mult;
      else if (st.sortBy === "modified") diff = String(a.modified || "").localeCompare(String(b.modified || "")) * mult;
      else diff = String(a.name || a.path).localeCompare(String(b.name || b.path), undefined, { numeric: true, sensitivity: "base" }) * mult;
      if (diff !== 0) return diff;
      return (a.memberId ?? -1) - (b.memberId ?? -1);
    };

    if (st.viewMode === "flat") {
      const flat = st.entries.map((e, idx) => ({ ...e, id: `m-${idx}`, memberId: idx, name: e.path, depth: 0 }));
      flat.sort(cmp);
      st.rows = flat;
    } else {
      const out = [];
      // Iterative DFS (immune to stack overflow on deep archives)
      const stack = [st.root];
      while (stack.length) {
        const node = stack.pop();
        if (node !== st.root) out.push(node);
        if (node === st.root || (node.dir && st.expanded.has(node.id))) {
          const kids = [...node.dirs.values(), ...node.files].sort(cmp);
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
      }
      st.rows = out;
    }
  };

  const emitArchiveState = () => {
    if (!archiveState) return;
    post({
      type: "docState",
      kind: "archive",
      ready: !archiveState.loading && !archiveState.error,
      error: archiveState.error || null,
      format: archiveState.format,
      entryCount: archiveState.entryCount,
      fileCount: archiveState.fileCount,
      dirCount: archiveState.dirCount,
      totalSize: archiveState.totalSize,
      compressedSize: archiveState.compressedSize,
      truncated: Boolean(archiveState.truncated),
      viewMode: archiveState.viewMode,
    });
  };

  const paintArchiveShell = () => {
    const st = archiveState;
    if (!st) return;
    if (st.loading) {
      app.innerHTML = `<div class="data-loading"><span class="data-spinner"></span>Scanning ${escHtml(st.format || "archive")}…</div>`;
      emitArchiveState();
      return;
    }
    if (st.error) {
      app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">${escHtml(st.error)}</div>`;
      emitArchiveState();
      return;
    }

    const ratio = st.totalSize > 0 && st.compressedSize > 0 && st.compressedSize <= st.totalSize
      ? `${Math.round((1 - st.compressedSize / st.totalSize) * 100)}% saved`
      : "";
    const arrow = (col) => st.sortBy === col ? `<span class="arc-sort-arrow">${st.sortDir === "asc" ? SVG_SORT_ASC : SVG_SORT_DESC}</span>` : "";

    const arcTruncBanner = st.truncated
      ? `<div class="data-trunc-banner" style="padding:6px 14px;font-size:11.5px;color:var(--muted);border-bottom:1px solid var(--border);background:var(--raised);">Partial archive listing — showing ${st.entries.length.toLocaleString()} of ${st.entryCount.toLocaleString()} entries.</div>`
      : "";
    app.innerHTML =
      `<div class="data-shell arc-shell">` +
        arcTruncBanner +
        `<div class="arc-head">` +
          `<div class="arc-col arc-col-name" data-arc-sort="name">${st.viewMode === "tree" ? "Name" : "Path"}${arrow("name")}</div>` +
          `<div class="arc-col arc-col-size" data-arc-sort="size">Size${arrow("size")}</div>` +
          `<div class="arc-col arc-col-comp" data-arc-sort="compressed">Packed${arrow("compressed")}</div>` +
          `<div class="arc-col arc-col-mod" data-arc-sort="modified">Modified${arrow("modified")}</div>` +
        `</div>` +
        `<div class="arc-scroll" id="arc-scroll">` +
          `<div class="arc-body" id="arc-body" style="height:${st.rows.length * st.rowH}px;"></div>` +
        `</div>` +
      `</div>`;

    st.scrollEl = document.getElementById("arc-scroll");
    st.bodyEl = document.getElementById("arc-body");
    st.renderedRange = [-1, -1];
    attachVirtualDragTracking("archive", st.scrollEl, st.bodyEl, ".arc-row", "data-arc-pos");

    let raf = 0;
    st.scrollEl.addEventListener("scroll", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; renderVisibleArchiveRows(false); });
    }, { passive: true });

    document.querySelectorAll("[data-arc-sort]").forEach((el) => {
      el.addEventListener("click", () => {
        const col = el.getAttribute("data-arc-sort");
        if (st.sortBy === col) st.sortDir = st.sortDir === "asc" ? "desc" : "asc";
        else { st.sortBy = col; st.sortDir = col === "name" ? "asc" : "desc"; }
        rebuildArchiveRows();
        paintArchiveShell();
        post({ type: "snapshotDirty" });
      });
    });

    st.bodyEl.addEventListener("click", (e) => {
      virtualSelectAll = false;
      if (hasActiveDragSelection()) return;
      const row = e.target.closest(".arc-row");
      if (!row) return;
      const pos = Number(row.getAttribute("data-arc-pos"));
      const item = st.rows[pos];
      if (!item) return;
      st.selectedId = item.id;
      st.selectedPath = item.path;
      if (st.viewMode === "tree" && item.dir) {
        if (st.expanded.has(item.id)) st.expanded.delete(item.id);
        else st.expanded.add(item.id);
        rebuildArchiveRows();
        st.bodyEl.style.height = `${st.rows.length * st.rowH}px`;
        post({ type: "snapshotDirty" });
        renderVisibleArchiveRows(true);
      } else {
        st.bodyEl.querySelectorAll(".arc-row").forEach((r) => {
          r.classList.toggle("selected", Number(r.getAttribute("data-arc-pos")) === pos);
        });
      }
    });

    const formatArchiveListing = (st) => {
      const body = st.entries.map((x) => `${x.path}\t${x.size}\t${x.modified || ""}`).join("\n");
      if (!st.truncated) return body;
      return `# Partial archive listing (${st.entries.length} of ${st.entryCount} entries shown)\n${body}`;
    };

    document.getElementById("arc-copy-list")?.addEventListener("click", (e) => {
      const text = formatArchiveListing(st);
      post({ type: "copy", text });
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.textContent = st.truncated ? "Copied (partial)" : "Copied";
      btn.classList.add("copied");
      setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1200);
    });

    if (st.restoreScrollTop > 0) {
      st.scrollEl.scrollTop = st.restoreScrollTop;
      st.restoreScrollTop = 0;
    }
    renderVisibleArchiveRows(true);
    H.syncScrollbars?.();
    emitArchiveState();
  };

  const renderVisibleArchiveRows = (force = false) => {
    const st = archiveState;
    if (!st || !st.scrollEl || !st.bodyEl) return;
    const total = st.rows.length;
    const viewH = st.scrollEl.clientHeight || 600;
    const scrollTop = st.scrollEl.scrollTop;
    const overscan = 16;
    const start = Math.max(0, Math.floor(scrollTop / st.rowH) - overscan);
    const end = Math.min(total, Math.ceil((scrollTop + viewH) / st.rowH) + overscan);
    if (!force && start === st.renderedRange[0] && end === st.renderedRange[1]) return;
    st.renderedRange = [start, end];

    const activeHit = st.findIdx >= 0 ? st.findHits[st.findIdx] : null;
    const html = [];
    for (let pos = start; pos < end; pos++) {
      const item = st.rows[pos];
      const isExp = st.expanded.has(item.id);
      const isSel = st.selectedId ? item.id === st.selectedId : item.path === st.selectedPath;
      const isHit = item.memberId != null
        ? st.findHitSet.has(item.memberId)
        : Boolean(item.memberIds && Array.from(item.memberIds).some((mid) => st.findHitSet.has(mid)));
      const isActive = Boolean(
        activeHit && (
          (item.memberId != null && item.memberId === activeHit.memberId) ||
          (item.dir && activeHit.treeDirId && item.id === activeHit.treeDirId)
        )
      );
      const indent = st.viewMode === "tree" ? 12 + item.depth * 18 : 14;
      const chev = st.viewMode === "tree"
        ? (item.dir ? `<span class="arc-chev${isExp ? " expanded" : ""}" aria-hidden="true">${SVG_CHEVRON}</span>` : `<span class="arc-chev-sp"></span>`)
        : "";
      const icon = item.dir
        ? `<svg class="arc-ic arc-ic-dir" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.2l1.4 1.6H13a1.2 1.2 0 0 1 1.2 1.2v6.2a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2z"/></svg>`
        : `<svg class="arc-ic arc-ic-file" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"/><path d="M9 2v3.5h3.5"/></svg>`;
      const countMeta = item.dir && item.fileCount != null ? ` <span class="arc-dir-cnt">(${item.fileCount})</span>` : "";
      const cls = `arc-row${pos % 2 === 1 ? " alt" : ""}${isSel ? " selected" : ""}${isHit ? " tree-hit" : ""}${isActive ? " tree-hit-active" : ""}`;
      html.push(
        `<div class="${cls}" data-arc-pos="${pos}" style="top:${pos * st.rowH}px;height:${st.rowH}px;">` +
          `<div class="arc-col arc-col-name" style="padding-left:${indent}px;" title="${escHtml(item.path)}">${chev}${icon}<span class="arc-name">${escHtml(item.name)}</span>${countMeta}</div>` +
          `<div class="arc-col arc-col-size">${item.size ? formatBytes(item.size) : (item.dir ? "—" : "0 B")}</div>` +
          `<div class="arc-col arc-col-comp">${item.compressed ? formatBytes(item.compressed) : "—"}</div>` +
          `<div class="arc-col arc-col-mod">${escHtml(item.modified || "—")}</div>` +
        `</div>`
      );
    }
    st.bodyEl.innerHTML = html.join("");
  };

  window.__herdrRenderArchive = (payload, sameFile) => {
    virtualSelectAll = false;
    clearModelDrag();
    const renderGen = ++m4RenderGen;
    tableState = null;
    treeState = null;
    const ext = extOf(payload.filePath);
    const docId = payload.logicalId || payload.filePath;
    if (archiveState && archiveState.docId && !archiveState.loading && !archiveState.error) {
      saveSingleDocPref(savedArchiveView, archiveState.docId, {
        viewMode: archiveState.viewMode,
        sortBy: archiveState.sortBy,
        sortDir: archiveState.sortDir,
        expanded: new Set(archiveState.expanded),
        selectedId: archiveState.selectedId || "",
        selectedPath: archiveState.selectedPath,
        scrollTop: archiveState.scrollEl?.scrollTop || 0,
      });
    }
    if (!sameFile) resetDataView();
    if (payload.loading) {
      archiveState = { docId, filePath: payload.filePath, format: (payload.format || ext || "ARCHIVE").toUpperCase(), loading: true, error: null, entries: [], rows: [], entryCount: 0, fileCount: 0, dirCount: 0, totalSize: 0, compressedSize: 0, truncated: false, viewMode: "tree", sortBy: "name", sortDir: "asc", expanded: new Set(), rowH: 28, findHits: [], findHitSet: new Set(), findIdx: -1 };
      paintArchiveShell();
      return;
    }
    if (payload.error || !payload.richData) {
      archiveState = { docId, filePath: payload.filePath, format: (payload.format || ext || "ARCHIVE").toUpperCase(), loading: false, error: payload.error || "Unable to read archive.", entries: [], rows: [], entryCount: 0, fileCount: 0, dirCount: 0, totalSize: 0, compressedSize: 0, truncated: false, viewMode: "tree", sortBy: "name", sortDir: "asc", expanded: new Set(), rowH: 28, findHits: [], findHitSet: new Set(), findIdx: -1 };
      paintArchiveShell();
      return;
    }
    const rd = payload.richData;
    const entries = Array.isArray(rd.entries) ? rd.entries : [];
    const root = buildArchiveTree(entries);
    const saved = sameFile ? savedArchiveView.get(docId) : null;
    const expanded = saved ? new Set(saved.expanded) : new Set();
    if (!saved) {
      for (const ch of root.dirs.values()) {
        expanded.add(ch.id);
      }
    }
    archiveState = {
      docId,
      renderGen,
      filePath: payload.filePath,
      format: rd.format || "ARCHIVE",
      loading: false,
      error: null,
      entries,
      root,
      rows: [],
      entryCount: rd.entryCount ?? entries.length,
      fileCount: rd.fileCount ?? 0,
      dirCount: Math.max(rd.dirCount ?? 0, root._dirCount || 0),
      totalSize: rd.totalSize ?? 0,
      compressedSize: rd.compressedSize ?? 0,
      truncated: Boolean(rd.truncated),
      viewMode: saved ? saved.viewMode : "tree",
      sortBy: saved ? saved.sortBy : "name",
      sortDir: saved ? saved.sortDir : "asc",
      expanded,
      selectedId: saved ? (saved.selectedId || "") : "",
      selectedPath: saved ? saved.selectedPath : "",
      restoreScrollTop: saved ? saved.scrollTop : 0,
      rowH: 28,
      findHits: [],
      findHitSet: new Set(),
      findIdx: -1,
      renderedRange: [-1, -1],
    };
    rebuildArchiveRows();
    paintArchiveShell();
  };

  // =========================================================================
  // 4. INTEGRATED VIRTUAL FIND + COMMANDS FOR M4 VIEWS
  // =========================================================================

  window.__herdrM4Find = (query, stepDelta = 0, reset = true, opts = {}) => {
    if (tableState && !tableState.loading && !tableState.error) {
      const st = tableState;
      const m = buildMatcher(query, opts);
      if (m.empty) {
        st.activeFindQuery = ""; st.activeFindOpts = {}; st.activeFindInvalid = false;
        st.findHits = []; st.findHitSet = new Map(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleGridRows(true);
        return { current: 0, total: 0, invalidRegex: false, unsafeRegex: false, truncated: false };
      }
      if (m.invalidRegex) {
        st.activeFindQuery = String(query ?? ""); st.activeFindOpts = opts || {}; st.activeFindInvalid = true;
        st.findHits = []; st.findHitSet = new Map(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleGridRows(true);
        return { current: 0, total: 0, invalidRegex: true, unsafeRegex: Boolean(m.unsafeRegex), truncated: false };
      }
      st.activeFindQuery = String(query ?? "");
      st.activeFindOpts = opts || {};
      st.activeFindInvalid = false;
      if (reset) {
        recomputeTableFind(false);
      } else if (st.findHits.length > 0 && stepDelta !== 0) {
        st.findIdx = (st.findIdx + stepDelta + st.findHits.length) % st.findHits.length;
      }
      if (st.findIdx >= 0 && st.scrollEl) {
        const hit = st.findHits[st.findIdx];
        const targetY = hit.rowPos * st.rowH;
        const viewH = st.scrollEl.clientHeight || 500;
        st.scrollEl.scrollTop = Math.max(0, targetY - Math.floor(viewH * 0.4));
        let colX = 54;
        for (let c = 0; c < hit.colIdx; c++) colX += st.colWidths[c];
        const viewW = st.scrollEl.clientWidth || 700;
        if (colX < st.scrollEl.scrollLeft + 54 || colX + st.colWidths[hit.colIdx] > st.scrollEl.scrollLeft + viewW) {
          st.scrollEl.scrollLeft = Math.max(0, colX - 100);
        }
      }
      renderVisibleGridRows(true);
      return { current: st.findIdx >= 0 ? st.findIdx + 1 : 0, total: st.findHits.length, invalidRegex: false, unsafeRegex: false, truncated: Boolean(st.findTruncated) };
    }

    if (treeState && !treeState.loading && !treeState.error) {
      const st = treeState;
      const m = buildMatcher(query, opts);
      if (m.empty) {
        st.findHits = []; st.findHitSet = new Set(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleTreeRows(true);
        return { current: 0, total: 0, invalidRegex: false, unsafeRegex: false, truncated: false };
      }
      if (m.invalidRegex) {
        st.findHits = []; st.findHitSet = new Set(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleTreeRows(true);
        return { current: 0, total: 0, invalidRegex: true, unsafeRegex: Boolean(m.unsafeRegex), truncated: false };
      }
      if (reset) {
        st.findHits = [];
        st.findHitSet = new Set();
        st.findTruncated = false;
        const deadline = Date.now() + FIND_BUDGET_MS;
        for (const n of st.nodes) {
          if (Date.now() > deadline) {
            st.findTruncated = true;
            break;
          }
          if (m.test(n.key, deadline) || (n.valueText && m.test(n.valueText, deadline))) {
            st.findHits.push(n.id);
            st.findHitSet.add(n.id);
            if (st.findHits.length >= MAX_FIND_HITS) break;
          }
        }
        st.findTruncated ||= m.truncated || st.findHits.length >= MAX_FIND_HITS;
        st.findIdx = st.findHits.length > 0 ? 0 : -1;
      } else if (st.findHits.length > 0 && stepDelta !== 0) {
        st.findIdx = (st.findIdx + stepDelta + st.findHits.length) % st.findHits.length;
      }
      if (st.findIdx >= 0) selectTreeNode(st.findHits[st.findIdx], true);
      else renderVisibleTreeRows(true);
      return { current: st.findIdx >= 0 ? st.findIdx + 1 : 0, total: st.findHits.length, invalidRegex: false, unsafeRegex: false, truncated: Boolean(st.findTruncated) };
    }

    if (archiveState && !archiveState.loading && !archiveState.error) {
      const st = archiveState;
      const m = buildMatcher(query, opts);
      if (m.empty) {
        st.findHits = []; st.findHitSet = new Set(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleArchiveRows(true);
        return { current: 0, total: 0, invalidRegex: false, unsafeRegex: false, truncated: false };
      }
      if (m.invalidRegex) {
        st.findHits = []; st.findHitSet = new Set(); st.findIdx = -1;
        st.findTruncated = false;
        renderVisibleArchiveRows(true);
        return { current: 0, total: 0, invalidRegex: true, unsafeRegex: Boolean(m.unsafeRegex), truncated: false };
      }
      if (reset) {
        st.findHits = [];
        st.findHitSet = new Set();
        st.findTruncated = false;
        const deadline = Date.now() + FIND_BUDGET_MS;
        for (let idx = 0; idx < st.entries.length; idx++) {
          if (Date.now() > deadline) {
            st.findTruncated = true;
            break;
          }
          const e = st.entries[idx];
          const raw = String(e.path || "");
          if (m.test(raw, deadline)) {
            const parts = normalizeArchiveSegments(raw);
            const parentDirs = [];
            for (let i = 1; i < parts.length; i++) parentDirs.push(parts.slice(0, i).join("/") + "/");
            const treeDirId = e.dir && parts.length ? parts.join("/") + "/" : null;
            st.findHits.push({ memberId: idx, treeDirId, parentDirs });
            st.findHitSet.add(idx);
            if (st.findHits.length >= MAX_FIND_HITS) break;
          }
        }
        st.findTruncated ||= m.truncated || st.findHits.length >= MAX_FIND_HITS;
        st.findIdx = st.findHits.length > 0 ? 0 : -1;
      } else if (st.findHits.length > 0 && stepDelta !== 0) {
        st.findIdx = (st.findIdx + stepDelta + st.findHits.length) % st.findHits.length;
      }
      if (st.findIdx >= 0) {
        const hit = st.findHits[st.findIdx];
        // Expand parent directories in tree mode so the match becomes visible
        if (st.viewMode === "tree") {
          for (const d of hit.parentDirs) st.expanded.add(d);
          rebuildArchiveRows();
          if (st.bodyEl) st.bodyEl.style.height = `${st.rows.length * st.rowH}px`;
        }
        const pos = st.rows.findIndex((r) =>
          (r.memberId != null && r.memberId === hit.memberId) ||
          (r.dir && hit.treeDirId && r.id === hit.treeDirId)
        );
        if (pos >= 0 && st.scrollEl) {
          const viewH = st.scrollEl.clientHeight || 500;
          st.scrollEl.scrollTop = Math.max(0, pos * st.rowH - Math.floor(viewH * 0.4));
        }
      }
      renderVisibleArchiveRows(true);
      return { current: st.findIdx >= 0 ? st.findIdx + 1 : 0, total: st.findHits.length, invalidRegex: false, unsafeRegex: false, truncated: Boolean(st.findTruncated) };
    }

    return null;
  };

  window.__herdrM4FindClear = () => {
    if (tableState) {
      tableState.activeFindQuery = ""; tableState.activeFindOpts = {};
      tableState.findHits = []; tableState.findHitSet = new Map(); tableState.findIdx = -1;
      tableState.findTruncated = false;
      renderVisibleGridRows(true);
      return true;
    }
    if (treeState) {
      treeState.findHits = []; treeState.findHitSet = new Set(); treeState.findIdx = -1;
      treeState.findTruncated = false;
      renderVisibleTreeRows(true);
      return true;
    }
    if (archiveState) {
      archiveState.findHits = []; archiveState.findHitSet = new Set(); archiveState.findIdx = -1;
      archiveState.findTruncated = false;
      renderVisibleArchiveRows(true);
      return true;
    }
    return false;
  };

  window.__herdrM4Command = (cmd, arg) => {
    if (tableState && !tableState.loading && !tableState.error) {
      if (cmd === "table.copyTsv") { post({ type: "copy", text: tableToTsv(tableState, false) }); return true; }
      if (cmd === "table.copyMarkdown") { post({ type: "copy", text: tableToMarkdown(tableState) }); return true; }
      if (cmd === "table.copyRow") { post({ type: "copy", text: tableToTsv(tableState, true) }); return true; }
      if (cmd === "table.clearSort") {
        tableState.sortCol = -1; tableState.sortDir = "none";
        rebuildTableIndices(); recomputeTableFind(true); paintTableShell(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "table.sortCol" && Number.isFinite(arg)) {
        const ci = Math.max(0, Math.min(tableState.columns.length - 1, Math.floor(arg)));
        if (tableState.sortCol !== ci) { tableState.sortCol = ci; tableState.sortDir = "asc"; }
        else if (tableState.sortDir === "asc") tableState.sortDir = "desc";
        else { tableState.sortCol = -1; tableState.sortDir = "none"; }
        rebuildTableIndices(); recomputeTableFind(true); paintTableShell(); post({ type: "snapshotDirty" });
        return true;
      }
    }
    if (treeState && !treeState.loading && !treeState.error) {
      if (cmd === "tree.expandAll") {
        for (const n of treeState.nodes) { if (n.childIds.length) treeState.expanded.add(n.id); }
        rebuildVisibleTree();
        if (treeState.bodyEl) treeState.bodyEl.style.height = `${treeState.visible.length * treeState.rowH}px`;
        renderVisibleTreeRows(true); emitTreeState(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "tree.collapseAll") {
        treeState.expanded = new Set([0]);
        rebuildVisibleTree();
        if (treeState.bodyEl) treeState.bodyEl.style.height = `${treeState.visible.length * treeState.rowH}px`;
        if (treeState.scrollEl) treeState.scrollEl.scrollTop = 0;
        renderVisibleTreeRows(true); emitTreeState(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "tree.copyPath") {
        const cur = treeState.nodes[treeState.selectedId] || treeState.nodes[0];
        if (cur) {
          clearTreeCopyNotice(treeState);
          post({ type: "copy", text: cur.path });
        }
        return true;
      }
      if (cmd === "tree.copyValue") {
        const cur = treeState.nodes[treeState.selectedId] || treeState.nodes[0];
        if (cur) {
          const serialized = serializeTreeValue(cur.raw);
          if (serialized !== null) {
            clearTreeCopyNotice(treeState);
            post({ type: "copy", text: serialized });
          } else {
            showTreeCopyNotice(treeState, "Value exceeds copy limit (250,000 nodes / 16 MiB).");
          }
        }
        return true;
      }
    }
    if (archiveState && !archiveState.loading && !archiveState.error) {
      if (cmd === "archive.toggleView") {
        archiveState.viewMode = archiveState.viewMode === "tree" ? "flat" : "tree";
        rebuildArchiveRows(); paintArchiveShell(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "archive.setView" && (arg === "tree" || arg === "flat")) {
        archiveState.viewMode = arg;
        rebuildArchiveRows(); paintArchiveShell(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "archive.expandAll") {
        if (archiveState.root) {
          const stack = [archiveState.root];
          while (stack.length) {
            const n = stack.pop();
            if (n.dir && n.id !== "root") archiveState.expanded.add(n.id);
            for (const c of n.dirs.values()) stack.push(c);
          }
        }
        rebuildArchiveRows(); paintArchiveShell(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "archive.collapseAll") {
        archiveState.expanded = new Set();
        rebuildArchiveRows(); paintArchiveShell(); post({ type: "snapshotDirty" });
        return true;
      }
      if (cmd === "archive.copyListing") {
        const body = archiveState.entries.map((x) => `${x.path}\t${x.size}\t${x.modified || ""}`).join("\n");
        const text = archiveState.truncated
          ? `# Partial archive listing (${archiveState.entries.length} of ${archiveState.entryCount} entries shown)\n${body}`
          : body;
        post({ type: "copy", text });
        return true;
      }
    }
    return false;
  };

  window.__herdrVirtualSelectAll = () => {
    try { window.getSelection()?.removeAllRanges(); } catch {}
    modelDrag = null;
    dragCollapsed = false;
    virtualSelectAll = true;
    return true;
  };

  window.__herdrVirtualCopy = () => {
    const sel = window.getSelection && !window.getSelection().isCollapsed ? window.getSelection().toString() : "";
    if (sel && !dragCollapsed) {
      if (treeState && !treeState.loading && !treeState.error) clearTreeCopyNotice(treeState);
      post({ type: "copy", text: sel });
      return true;
    }
    if (tableState && !tableState.loading && !tableState.error) {
      if (
        modelDrag &&
        modelDrag.kind === "table" &&
        modelDrag.docId === tableState.docId &&
        modelDrag.renderGen === tableState.renderGen &&
        modelDrag.anchorPos !== modelDrag.focusPos
      ) {
        const lo = Math.max(0, Math.min(modelDrag.anchorPos, modelDrag.focusPos));
        const hi = Math.min(tableState.displayIndices.length - 1, Math.max(modelDrag.anchorPos, modelDrag.focusPos));
        const lines = [];
        for (let p = lo; p <= hi; p++) {
          lines.push((tableState.rows[tableState.displayIndices[p]] || []).map(escapeTsvCell).join("\t"));
        }
        post({ type: "copy", text: lines.join("\n") });
        return true;
      }
      if (virtualSelectAll) {
        post({ type: "copy", text: tableToTsv(tableState, false) });
        return true;
      }
      if (tableState.selectedRowPos >= 0) {
        post({ type: "copy", text: tableToTsv(tableState, true) });
        return true;
      }
      return false;
    }
    if (treeState && !treeState.loading && !treeState.error) {
      if (
        modelDrag &&
        modelDrag.kind === "tree" &&
        modelDrag.docId === treeState.docId &&
        modelDrag.renderGen === treeState.renderGen &&
        modelDrag.anchorPos !== modelDrag.focusPos
      ) {
        const lo = Math.max(0, Math.min(modelDrag.anchorPos, modelDrag.focusPos));
        const hi = Math.min(treeState.visible.length - 1, Math.max(modelDrag.anchorPos, modelDrag.focusPos));
        const lines = [];
        for (let p = lo; p <= hi; p++) {
          const n = treeState.nodes[treeState.visible[p]];
          if (n) lines.push(`${n.path}: ${n.valueText || n.summary}`);
        }
        clearTreeCopyNotice(treeState);
        post({ type: "copy", text: lines.join("\n") });
        return true;
      }
      if (virtualSelectAll) {
        const serialized = treeState.nodes[0] ? serializeTreeValue(treeState.nodes[0].raw) : null;
        if (serialized !== null) { clearTreeCopyNotice(treeState); post({ type: "copy", text: serialized }); }
        else showTreeCopyNotice(treeState, "Value exceeds copy limit (250,000 nodes / 16 MiB).");
        return true;
      }
      const target = treeState.nodes[treeState.selectedId];
      if (target) {
        const serialized = serializeTreeValue(target.raw);
        if (serialized !== null) { clearTreeCopyNotice(treeState); post({ type: "copy", text: serialized }); }
        else showTreeCopyNotice(treeState, "Value exceeds copy limit (250,000 nodes / 16 MiB).");
        return true;
      }
      return false;
    }
    if (archiveState && !archiveState.loading && !archiveState.error) {
      if (
        modelDrag &&
        modelDrag.kind === "archive" &&
        modelDrag.docId === archiveState.docId &&
        modelDrag.renderGen === archiveState.renderGen &&
        modelDrag.anchorPos !== modelDrag.focusPos
      ) {
        const lo = Math.max(0, Math.min(modelDrag.anchorPos, modelDrag.focusPos));
        const hi = Math.min(archiveState.rows.length - 1, Math.max(modelDrag.anchorPos, modelDrag.focusPos));
        const lines = [];
        for (let p = lo; p <= hi; p++) {
          const item = archiveState.rows[p];
          if (item) lines.push(`${item.path}\t${item.size}\t${item.modified || ""}`);
        }
        post({ type: "copy", text: lines.join("\n") });
        return true;
      }
      if (virtualSelectAll) {
        const body = archiveState.entries.map((x) => `${x.path}\t${x.size}\t${x.modified || ""}`).join("\n");
        const text = archiveState.truncated
          ? `# Partial archive listing (${archiveState.entries.length} of ${archiveState.entryCount} entries shown)\n${body}`
          : body;
        post({ type: "copy", text });
        return true;
      }
      if (archiveState.selectedPath) {
        post({ type: "copy", text: archiveState.selectedPath });
        return true;
      }
      return false;
    }
    return false;
  };
})();
