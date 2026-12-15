import { div, image } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { appHome } from "herdr";
import { glassLook, palette, pillScrollbar, safeZoom, scrollCornerInset, scrollSideInset, scrollTopInset, trackScrollThumb, visibleExec } from "./hig-ui.js";
import { baseName, markdownBlocks, parentOf } from "./files/model.js";
import { isLight } from "./files/file-icons.js";
import { releasePreview } from "./files/viewer-reads.js";
import { DataGridState } from "./views/data-grid.js";
import { PdfViewport } from "./views/pdf-viewport.js";
import { PdfPages } from "./views/pdf-pages.js";
import { segmented } from "./material.js";
import { Badge, FileIcon, Markdown, Message, PreviewLoading, PreviewNotice, SelectableText, TEXT, TextButton, codeFont, codeSize } from "./views/ui.js";

const HELPER = () => `${appHome()}/mods/echo-files/read_rich_file.py`;
const SESSION_RE = /^rich-view-[A-Za-z0-9_-]{8,32}$/;
const MAX_SLIDE_CACHE = 10;
const MAX_SLIDE_CARDS = 200;
const makeRichSessionToken = () =>
  `rich-view-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const escapeMdText = (text) => String(text ?? "").replace(/([\\*_[\]<>`~])/g, "\\$1");
const escapeMdLines = (text) =>
  String(text ?? "")
    .split("\n")
    .map((line) =>
      escapeMdText(line)
        .replace(/^(\s*)(#{1,6})(?=\s|$)/, "$1\\$2")
        .replace(/^(\s*)([-+])(?=\s|-*$)/, "$1\\$2")
        .replace(/^(\s*\d+)\.(\s)/, "$1\\.$2"),
    )
    .join("\n");

const DOC_RE = /\.(?:docx|doc|rtf|odt)$/i;
const SLIDE_RE = /\.(?:pptx|ppt|odp)$/i;
const SHEET_RE = /\.(?:xlsx|xls|ods)$/i;
const SQLITE_RE = /\.(?:sqlite|sqlite3|db)$/i;
const PARQUET_RE = /\.parquet$/i;
const ARCHIVE_RE = /\.(?:zip|tar|tgz|tar\.gz|tar\.bz2|tar\.xz)$/i;

export const isDocReaderFile = (path) => DOC_RE.test(path ?? "");
export const isSlideDeckFile = (path) => SLIDE_RE.test(path ?? "");
export const isSheetFile = (path) => SHEET_RE.test(path ?? "");
export const isSqliteFile = (path) => SQLITE_RE.test(path ?? "");
export const isParquetFile = (path) => PARQUET_RE.test(path ?? "");
export const isArchiveFile = (path) => ARCHIVE_RE.test(path ?? "");
export const isRichBinaryFile = (path) =>
  isDocReaderFile(path) || isSlideDeckFile(path) || isSheetFile(path)
  || isSqliteFile(path) || isParquetFile(path) || isArchiveFile(path);

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Adapter compatible with PdfViewport & PdfPages for PPTX/ODP visual slide playback.
class SlideDeckController {
  constructor(owner, file, cx) {
    this.owner = owner;
    this.file = file;
    this.page = 1;
    this.total = 0;
    this.shown = 0;
    this.shownVersion = "";
    this.asset = null;
    this.decode = null;
    this.version = "";
    this.renderEpoch = 0;
    this.staleRetryVersion = null;
    this.error = null;
    this.pending = false;
    this.closed = false;
    this.cache = new Map();
    this.slidesMeta = [];
    this.hasSoffice = false;
    this.mode = "slides"; // "slides" | "text"
    this.activeTextSlide = 1;
    this.viewport = new PdfViewport(this, cx);
    this.pages = new PdfPages(this);
    this.sizes = new Map();
    this.assetSize = null;
    this.textScroll = ScrollHandle.new();
    this.copiedSlide = null;
    this.copyTimer = null;
    this.copyReceipt = null;
  }

  busy() {
    return (
      this.mode === "slides" &&
      !this.error &&
      (!this.asset || this.shown !== this.page || (Boolean(this.version) && this.shownVersion !== this.version))
    );
  }

  activeSlideNumber() {
    if (this.mode === "text" || !this.hasSoffice) return this.activeTextSlide || this.page || 1;
    return this.shown || this.page || 1;
  }

  releaseAsset(asset) {
    if (!asset || asset === this.asset || asset === this.decode?.asset) return;
    releasePreview(asset).catch(() => {});
  }

  rememberSlide(page, asset) {
    if (!asset) return;
    if (this.cache.has(page)) {
      const prev = this.cache.get(page);
      this.cache.delete(page);
      if (prev && prev !== asset) this.releaseAsset(prev);
    }
    this.cache.set(page, asset);
    while (this.cache.size > MAX_SLIDE_CACHE) {
      let evicted = false;
      for (const [k, v] of this.cache) {
        if (k !== page && v !== this.asset && v !== this.decode?.asset) {
          this.cache.delete(k);
          releasePreview(v).catch(() => {});
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  clearRasters(keepAsset = null, cx = null) {
    const assets = new Set();
    for (const v of this.cache.values()) if (v && v !== keepAsset) assets.add(v);
    if (this.asset && this.asset !== keepAsset) assets.add(this.asset);
    if (this.decode?.asset && this.decode.asset !== keepAsset) assets.add(this.decode.asset);
    this.cache.clear();
    if (this.asset !== keepAsset) {
      this.asset = null;
      this.assetSize = null;
      this.sizes.clear();
      this.shown = 0;
      this.shownVersion = "";
      this.viewport?.setContent?.(null, null, cx);
    }
    if (this.decode?.asset !== keepAsset) this.decode = null;
    for (const asset of assets) releasePreview(asset).catch(() => {});
  }

  updateMeta(out, cx) {
    if (this.closed) return;
    const prevVersion = this.version;
    this.version = out.version ?? this.version;
    if (this.version !== prevVersion) {
      this.renderEpoch++;
      this.decode = null;
      this.staleRetryVersion = null;
    }
    this.slidesMeta = out.slides ?? [];
    this.hasSoffice = Boolean(out.hasSoffice);
    const nextTotal = this.slidesMeta.length || this.total;
    if (nextTotal > 0) this.total = nextTotal;
    if (!this.hasSoffice) this.mode = "text";
    if (this.total > 0) {
      this.page = Math.min(this.total, Math.max(1, this.page));
      this.activeTextSlide = Math.min(this.total, Math.max(1, this.activeTextSlide));
    }
    this.error = null;
    this.clearRasters(null, cx);
    if (this.mode === "slides" && this.hasSoffice) this.renderSlide(this.page, cx);
  }

  go(page, cx) {
    if (this.closed) return;
    const wanted = Math.floor(page);
    if (!Number.isFinite(wanted)) return;
    const total = this.total || this.slidesMeta.length;
    const target = total > 0 ? Math.min(total, Math.max(1, wanted)) : Math.max(1, wanted);
    if (target === this.page && this.shown === target && this.asset && !this.error && (!this.version || this.shownVersion === this.version)) return;
    this.page = target;
    this.activeTextSlide = target;
    this.error = null;
    this.decode = null;
    if (this.cache.has(target)) {
      const cached = this.cache.get(target);
      this.cache.delete(target);
      this.cache.set(target, cached);
      this.decode = { page: target, asset: cached, epoch: this.renderEpoch, version: this.version };
      cx?.notify?.();
      return;
    }
    cx?.notify?.();
    if (this.mode === "slides" && this.hasSoffice) this.renderSlide(target, cx);
  }

  finishDecode(candidate, size, cx) {
    if (this.closed || !candidate || this.decode !== candidate) return;
    if (candidate.epoch !== this.renderEpoch || (this.version && candidate.version && candidate.version !== this.version)) {
      this.decode = null;
      return;
    }
    if (!(size?.width > 0 && size?.height > 0)) return;
    const prevAsset = this.asset;
    this.decode = null;
    this.asset = candidate.asset;
    const dims = { width: size.width, height: size.height };
    this.sizes.set(candidate.page, dims);
    this.assetSize = dims;
    this.shown = candidate.page;
    this.shownVersion = candidate.version || this.version;
    this.activeTextSlide = candidate.page;
    if (prevAsset && prevAsset !== this.asset && !Array.from(this.cache.values()).includes(prevAsset)) {
      releasePreview(prevAsset).catch(() => {});
    }
    this.viewport.reset();
    this.viewport.setContent(this.asset, { intrinsicSize: this.assetSize }, cx);
    this.pages?.reveal?.();
    cx?.notify?.();
  }

  renderSlide(page, cx) {
    if (this.closed || this.pending) return;
    const requestedPage = page;
    const expectedVersion = this.version;
    const expectedEpoch = this.renderEpoch;
    let needsReRender = false;
    this.pending = true;
    const run = async (taskCx) => {
      try {
        const generation = this.owner.richGeneration;
        let session = await this.owner.ensureRichSession?.(generation);
        if (this.closed || !session) return;
        if (this.renderEpoch !== expectedEpoch || this.version !== expectedVersion) {
          needsReRender = true;
          return;
        }
        let res = await visibleExec(
          "python3",
          ["-B", HELPER(), "--pptx-slide", this.file.path, String(requestedPage), expectedVersion || "", session],
          { timeout: 40000 },
        );
        if (this.closed) return;
        if (res.code !== 0 && /preview session is no longer available/i.test(res.stderr || "")) {
          if (this.renderEpoch !== expectedEpoch || this.version !== expectedVersion) {
            needsReRender = true;
            return;
          }
          this.owner.richSession = null;
          this.owner.richSessionReady = false;
          session = await this.owner.ensureRichSession?.(generation);
          if (this.closed || !session) return;
          if (this.renderEpoch !== expectedEpoch || this.version !== expectedVersion) {
            needsReRender = true;
            return;
          }
          res = await visibleExec(
            "python3",
            ["-B", HELPER(), "--pptx-slide", this.file.path, String(requestedPage), expectedVersion || "", session],
            { timeout: 40000 },
          );
          if (this.closed) return;
        }
        if (res.code !== 0) {
          if (this.renderEpoch !== expectedEpoch || this.version !== expectedVersion) {
            needsReRender = true;
            return;
          }
          if (/changed on disk/i.test(res.stderr || "") && this.staleRetryVersion !== expectedVersion) {
            this.staleRetryVersion = expectedVersion;
            this.owner.readRichFile?.(taskCx, { force: true });
            return;
          }
          this.error = res.stderr.trim() || "Slide preview failed.";
          if (this.slidesMeta.length) this.mode = "text";
          taskCx?.notify?.();
          return;
        }
        const out = JSON.parse(res.stdout);
        const versionChanged = this.renderEpoch !== expectedEpoch || this.version !== expectedVersion;
        const payloadMismatch = Boolean(this.version) && Boolean(out.version) && out.version !== this.version;
        if (versionChanged || payloadMismatch) {
          if (out.asset) releasePreview(out.asset).catch(() => {});
          if (versionChanged) {
            needsReRender = true;
          } else if (this.staleRetryVersion !== expectedVersion) {
            this.staleRetryVersion = expectedVersion;
            this.owner.readRichFile?.(taskCx, { force: true });
          }
          return;
        }
        this.error = null;
        this.staleRetryVersion = null;
        this.version = out.version ?? this.version;
        if (Number.isInteger(out.total) && out.total > 0) this.total = out.total;
        if (this.total > 0 && this.page > this.total) this.page = this.total;
        if (out.clamped && requestedPage === this.page && Number.isInteger(out.page) && out.page > 0) {
          this.page = out.page;
        }
        this.rememberSlide(out.page, out.asset);
        if (out.page === this.page) {
          this.decode = { page: out.page, asset: out.asset, epoch: expectedEpoch, version: this.version };
        }
        taskCx?.notify?.();
      } catch {
        if (!this.closed) {
          if (this.renderEpoch !== expectedEpoch || this.version !== expectedVersion) {
            needsReRender = true;
            return;
          }
          this.error = "Could not render slide image.";
          if (this.slidesMeta.length) this.mode = "text";
          taskCx?.notify?.();
        }
      } finally {
        this.pending = false;
        const stalePending =
          needsReRender ||
          this.page !== requestedPage ||
          this.version !== expectedVersion ||
          this.renderEpoch !== expectedEpoch;
        const needsDisplay = !this.asset || this.shown !== this.page || this.shownVersion !== this.version;
        if (
          !this.closed &&
          this.mode === "slides" &&
          this.hasSoffice &&
          !this.error &&
          stalePending &&
          needsDisplay &&
          !this.decode
        ) {
          this.renderSlide(this.page, taskCx);
        }
      }
    };
    if (typeof cx?.spawn === "function") cx.spawn((taskCx) => run(taskCx));
    else run(cx);
  }

  hasCurrentSlideText() {
    const idx = Math.max(0, this.activeSlideNumber() - 1);
    const slide = this.slidesMeta[idx];
    return Boolean(slide && (slide.title || slide.text || slide.notes));
  }

  hasAnySlideText() {
    return this.slidesMeta.length > 0;
  }

  currentSlideText() {
    const idx = Math.max(0, this.activeSlideNumber() - 1);
    const slide = this.slidesMeta[idx];
    if (!slide) return "";
    return [slide.title, slide.text, slide.notes ? `Notes:\n${slide.notes}` : ""].filter(Boolean).join("\n\n");
  }

  allSlidesText() {
    return this.slidesMeta
      .map((s) => [`# Slide ${s.number}: ${s.title}`, s.text, s.notes ? `> Notes: ${s.notes}` : ""].filter(Boolean).join("\n\n"))
      .join("\n\n---\n\n");
  }

  flashCopy(kind, text, cx) {
    if (this.closed || !text) return;
    cx.write_to_clipboard(text);
    this.copiedSlide = kind;
    const receipt = (this.copyReceipt = {});
    this.copyTimer?.cancel?.();
    this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTimer = null;
      if (this.copyReceipt === receipt && !this.closed) {
        this.copiedSlide = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.pages?.close();
    this.viewport?.close?.();
    this.textScroll?.release?.();
    this.clearRasters();
  }
}

export const richPreviewMethods = {
  isRichCandidate() {
    return Boolean(this.file && isRichBinaryFile(this.file.path));
  },

  resetRich() {
    this.richGeneration = (this.richGeneration ?? 0) + 1;
    this.richReading = false;
    this.richLoadedKey = null;
    this.richVersion = null;
    this.richFailedVersion = null;
    this.richActiveSheet = 0;
    this.richActiveTable = null;
    this.richDesiredSheet = 0;
    this.richDesiredTable = null;
    this.richQueuedReq = null;
    this.richKind = null;
    this.richError = null;
    this.richDocMarkdown = null;
    this.richDocFormat = null;
    this.richDocAssets = new Set();
    this.richDocAssetDims = {};
    this.richGrid?.close();
    this.richGrid = null;
    this.richSlides?.close();
    this.richSlides = null;
    this.richArchive = null;
    this.richArchiveSelected = -1;
    this.richArchiveSelectedPath = null;
    this.richArchiveFindRow = -1;
    this.richArchiveScroll?.release?.();
    this.richArchiveScroll = null;
    this.richCopied = null;
    this.richCopyTimer?.cancel?.();
    this.richCopyTimer = null;
    const oldSession = this.richSession;
    this.richSession = null;
    this.richSessionReady = false;
    if (oldSession && SESSION_RE.test(oldSession)) return releasePreview(oldSession).catch(() => {});
    return Promise.resolve();
  },

  async ensureRichSession(generation) {
    if (this.richSession && this.richSessionReady) return this.richSession;
    const hint = this.richSession || makeRichSessionToken();
    this.richSession = hint;
    const res = await visibleExec("python3", ["-B", HELPER(), "--new", hint], { timeout: 6000 });
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch {}
    const returned = parsed?.session;
    const stale = this.isClosed || this.notebookClosed || generation !== this.richGeneration;
    if (stale || parsed?.retired) {
      if (returned && SESSION_RE.test(returned) && !parsed?.retired) releasePreview(returned).catch(() => {});
      return null;
    }
    if (res.code !== 0) throw new Error(res.stderr.trim() || "Could not create preview session.");
    if (!SESSION_RE.test(returned ?? "")) throw new Error("Invalid preview session.");
    this.richSession = returned;
    this.richSessionReady = true;
    return this.richSession;
  },

  readRichFile(cx, options = {}) {
    const file = this.file;
    if (!file || !isRichBinaryFile(file.path)) return;
    if (this.isUnverifiedLocalLink?.()) return this.readFile?.(cx, options);
    if (file.on) {
      this.richError = "Rich document, spreadsheet, database, and archive previews are available for local files only.";
      cx.notify();
      return;
    }
    if (Number.isInteger(options.sheet)) this.richDesiredSheet = options.sheet;
    if (typeof options.table === "string" && options.table) this.richDesiredTable = options.table;
    const sheetIdx = Number.isInteger(this.richDesiredSheet) ? this.richDesiredSheet : 0;
    const tableName = this.richDesiredTable ?? "";
    if (this.richReading) {
      if (options.force || Number.isInteger(options.sheet) || (typeof options.table === "string" && options.table)) {
        this.richQueuedReq = { sheet: sheetIdx, table: tableName, force: Boolean(options.force) };
      }
      return;
    }
    const reqKey = `${file.path}|${sheetIdx}|${tableName}`;
    const isPoll = !options.force && this.richLoadedKey === reqKey;
    const knownVersion = !options.force
      ? (this.richError ? (this.richFailedVersion || "") : (isPoll && this.richVersion ? this.richVersion : ""))
      : "";
    if (options.force) this.richFailedVersion = null;
    const generation = this.richGeneration;
    this.richReading = true;
    const stale = () => this.isClosed || this.notebookClosed || generation !== this.richGeneration;
    const recordError = (res, fallback) => {
      let errPayload = null;
      try { errPayload = JSON.parse(res.stdout); } catch {}
      if (errPayload?.version) this.richFailedVersion = errPayload.version;
      return new Error(res.stderr?.trim() || errPayload?.error || fallback);
    };

    cx.spawn(async (taskCx) => {
      try {
        if (isDocReaderFile(file.path)) {
          let session = await this.ensureRichSession(generation);
          if (stale() || !session) return;
          const runDoc = (sess) => {
            const args = ["-B", HELPER(), "--doc", file.path, sess];
            if (knownVersion) args.push(knownVersion);
            return visibleExec("python3", args, { timeout: 20000 });
          };
          let res = await runDoc(session);
          if (stale()) return;
          if (res.code !== 0 && /preview session is no longer available/i.test(res.stderr || "")) {
            this.richSession = null;
            this.richSessionReady = false;
            session = await this.ensureRichSession(generation);
            if (stale() || !session) return;
            res = await runDoc(session);
            if (stale()) return;
          }
          if (res.code !== 0) throw recordError(res, "Could not read this document.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          this.richKind = "doc";
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          this.richDocFormat = out.format ?? "DOC";
          this.richDocMarkdown = out.markdown ?? "";
          this.richDocAssets = new Set(out.assets ?? []);
          this.richDocAssetDims = out.assetDims && typeof out.assetDims === "object" ? out.assetDims : {};
          this.clearPreviewSelections?.();
          this.text = this.richDocMarkdown;
          this.richError = null;
          this.richLoadedKey = reqKey;
          if (!this.mdScroll) this.mdScroll = ScrollHandle.new();
          this.previewParts?.();
          this.syncFind?.(taskCx);
          taskCx.notify();
          return;
        }

        if (isSlideDeckFile(file.path)) {
          const session = await this.ensureRichSession(generation);
          if (stale() || !session) return;
          const args = ["-B", HELPER(), "--pptx-meta", file.path];
          if (knownVersion) args.push(knownVersion);
          const res = await visibleExec("python3", args, { timeout: 15000 });
          if (stale()) return;
          if (res.code !== 0) throw recordError(res, "Could not read this presentation.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          this.richKind = "slides";
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          if (this.richSlides && this.richSlides.file?.path === file.path && !this.richSlides.closed) {
            this.richSlides.updateMeta(out, taskCx);
          } else {
            this.richSlides?.close();
            const deck = new SlideDeckController(this, file, taskCx);
            deck.version = out.version ?? "";
            deck.slidesMeta = out.slides ?? [];
            deck.total = deck.slidesMeta.length;
            deck.hasSoffice = Boolean(out.hasSoffice);
            deck.mode = deck.hasSoffice ? "slides" : "text";
            this.richSlides = deck;
            if (deck.mode === "slides") deck.renderSlide(1, taskCx);
          }
          this.clearPreviewSelections?.();
          this.richError = null;
          this.richLoadedKey = reqKey;
          this.syncFind?.(taskCx);
          taskCx.notify();
          return;
        }

        if (isSheetFile(file.path)) {
          const args = ["-B", HELPER(), "--sheet", file.path, String(sheetIdx)];
          if (knownVersion) args.push(knownVersion);
          const res = await visibleExec("python3", args, { timeout: 25000 });
          if (stale()) return;
          if (res.code !== 0) throw recordError(res, "Could not read this spreadsheet.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          // Drop stale poll result if user switched sheets while we were in flight.
          if (Number.isInteger(this.richDesiredSheet) && this.richDesiredSheet !== sheetIdx) return;
          this.richKind = "grid";
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          this.richActiveSheet = out.activeSheet ?? sheetIdx;
          this.richDesiredSheet = this.richActiveSheet;
          const data = {
            badge: out.format ?? "SHEET",
            tabs: out.sheets ?? [],
            activeTab: this.richActiveSheet,
            onSelectTab: (nextIdx, clickCx) => this.readRichFile(clickCx, { sheet: nextIdx, force: true }),
            onSortChange: (sortCx) => this.syncFind?.(sortCx),
            columns: out.columns ?? [],
            columnTypes: out.columnTypes ?? [],
            rows: out.rows ?? [],
            totalRows: out.totalRows ?? 0,
            truncated: Boolean(out.truncated),
            colsTruncated: Boolean(out.colsTruncated),
          };
          if (this.richGrid) this.richGrid.update(data, { preserveState: isPoll });
          else this.richGrid = new DataGridState(data);
          this.richError = null;
          this.richLoadedKey = `${file.path}|${this.richActiveSheet}|${tableName}`;
          this.syncFind?.(taskCx);
          taskCx.notify();
          return;
        }

        if (isSqliteFile(file.path)) {
          const args = ["-B", HELPER(), "--sqlite", file.path, tableName];
          if (knownVersion) args.push(knownVersion);
          const res = await visibleExec("python3", args, { timeout: 15000 });
          if (stale()) return;
          if (res.code !== 0) throw recordError(res, "Could not read this SQLite database.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          if (this.richDesiredTable && this.richDesiredTable !== tableName && this.richDesiredTable !== out.activeTable) return;
          this.richKind = "grid";
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          this.richActiveTable = out.activeTable || tableName;
          this.richDesiredTable = this.richActiveTable;
          const tables = out.tables ?? [];
          const activeIdx = Math.max(0, tables.findIndex((tb) => tb.name === out.activeTable));
          const data = {
            badge: "SQLITE",
            subtitle: tables.length ? `${tables.length} ${tables.length === 1 ? "object" : "objects"}` : "",
            tabs: tables.map((tb) => ({
              label: tb.rows != null ? `${tb.name} (${tb.rows > 10000 ? "10000+" : tb.rows})` : tb.name,
              name: tb.name,
            })),
            activeTab: activeIdx,
            onSelectTab: (nextIdx, clickCx) => {
              const target = tables[nextIdx]?.name;
              if (target) this.readRichFile(clickCx, { table: target, force: true });
            },
            onSortChange: (sortCx) => this.syncFind?.(sortCx),
            columns: out.columns ?? [],
            columnTypes: out.columnTypes ?? [],
            rows: out.rows ?? [],
            totalRows: out.totalRows ?? 0,
            truncated: Boolean(out.truncated),
            colsTruncated: Boolean(out.colsTruncated),
          };
          if (this.richGrid) this.richGrid.update(data, { preserveState: isPoll });
          else this.richGrid = new DataGridState(data);
          this.richError = null;
          this.richLoadedKey = `${file.path}|${sheetIdx}|${this.richActiveTable}`;
          this.syncFind?.(taskCx);
          taskCx.notify();
          return;
        }

        if (isParquetFile(file.path)) {
          const args = ["-B", HELPER(), "--parquet", file.path];
          if (knownVersion) args.push(knownVersion);
          const res = await visibleExec("python3", args, { timeout: 15000 });
          if (stale()) return;
          if (res.code !== 0) throw recordError(res, "Could not read this Parquet file.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          this.richKind = "grid";
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          const data = {
            badge: "PARQUET",
            subtitle: out.rowGroups ? `${out.rowGroups} row ${out.rowGroups === 1 ? "group" : "groups"}` : "",
            onSortChange: (sortCx) => this.syncFind?.(sortCx),
            columns: out.columns ?? [],
            columnTypes: out.columnTypes ?? [],
            rows: out.rows ?? [],
            totalRows: out.totalRows ?? 0,
            truncated: Boolean(out.truncated),
            colsTruncated: Boolean(out.colsTruncated),
          };
          if (this.richGrid) this.richGrid.update(data, { preserveState: isPoll });
          else this.richGrid = new DataGridState(data);
          this.richError = null;
          this.richLoadedKey = reqKey;
          this.syncFind?.(taskCx);
          taskCx.notify();
          return;
        }

        if (isArchiveFile(file.path)) {
          const args = ["-B", HELPER(), "--archive", file.path];
          if (knownVersion) args.push(knownVersion);
          const res = await visibleExec("python3", args, { timeout: 15000 });
          if (stale()) return;
          if (res.code !== 0) throw recordError(res, "Could not read this archive.");
          const out = JSON.parse(res.stdout);
          if (out?.same === true) return;
          const prevPath = isPoll ? this.richArchiveSelectedPath : null;
          this.richArchive = out;
          this.richVersion = out.version ?? null;
          this.richFailedVersion = null;
          let nextSelected = -1;
          let nextSelectedPath = null;
          if (prevPath) {
            const entries = out.entries ?? [];
            let matches = 0;
            let matchedIdx = -1;
            for (let i = 0; i < entries.length; i++) {
              if (entries[i]?.path === prevPath) {
                matches++;
                matchedIdx = i;
              }
            }
            if (matches === 1) {
              nextSelected = matchedIdx;
              nextSelectedPath = prevPath;
            }
          }
          this.richArchiveSelected = nextSelected;
          this.richArchiveSelectedPath = nextSelectedPath;
          this.richArchiveFindRow = -1;
          this.richArchiveScroll ??= VirtualListScrollHandle.new();
          this.richKind = "archive";
          this.richError = null;
          this.richLoadedKey = reqKey;
          this.syncFind?.(taskCx);
          taskCx.notify();
        }
      } catch (err) {
        if (stale()) return;
        this.richError = String(err?.message ?? "This file could not be previewed.");
        taskCx.notify();
      } finally {
        if (generation === this.richGeneration) {
          this.richReading = false;
          const queued = this.richQueuedReq;
          this.richQueuedReq = null;
          if (queued && !stale()) this.readRichFile(taskCx, queued);
        }
      }
    });
  },

  flashRichCopy(kind, text, cx) {
    if (this.isClosed || this.notebookClosed || !text) return;
    cx.write_to_clipboard(text);
    this.richCopied = kind;
    const receipt = (this.richCopyReceipt = {});
    this.richCopyTimer?.cancel?.();
    this.richCopyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.richCopyTimer = null;
      if (this.richCopyReceipt === receipt && !this.isClosed && !this.notebookClosed) {
        this.richCopied = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  },

  richSlidesView(t) {
    const deck = this.richSlides;
    if (!deck) return PreviewLoading("Loading presentation…", t);
    const total = deck.total || deck.slidesMeta.length;
    const bar = v_flex()
      .id(`slides-bar-${this.viewerId}`)
      .flex_none()
      .w_full()
      .px(12)
      .pt(10)
      .pb(6)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .text_size(TEXT.small)
      .child(
        h_flex()
          .min_h(26)
          .gap(8)
          .items_center()
          .child(Badge("SLIDES", t))
          .child(
            div()
              .text_color(t.muted)
              .truncate()
              .child(total ? `Slide ${deck.activeSlideNumber()} of ${total}` : `${deck.slidesMeta.length} slides`),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .when(deck.hasSoffice, (el) =>
            el.child(
              segmented(`slides-mode-${this.viewerId}`, t, 26, 56, deck.mode === "slides" ? 0 : 1)
                .child(TextButton({
                  id: `slides-mode-visual-${this.viewerId}`,
                  segmentWidth: 56,
                  label: "Slides",
                  active: deck.mode === "slides",
                  onClick: (cx) => {
                    this.clearPreviewSelections?.();
                    deck.mode = "slides";
                    if (deck.activeTextSlide > 0 && deck.activeTextSlide !== deck.page) {
                      deck.go(deck.activeTextSlide, cx);
                    } else if (!deck.asset && !deck.decode && !deck.error) {
                      deck.renderSlide(deck.page, cx);
                    } else {
                      deck.viewport?.notifyCanvas?.(cx);
                    }
                    if (this.findOpen && this.findHits?.length) this.revealFindHit?.(cx);
                    cx.notify();
                  },
                }))
                .child(TextButton({
                  id: `slides-mode-text-${this.viewerId}`,
                  segmentWidth: 56,
                  label: "Text",
                  active: deck.mode === "text",
                  onClick: (cx) => {
                    this.clearPreviewSelections?.();
                    deck.activeTextSlide = deck.shown || deck.page || 1;
                    deck.mode = "text";
                    if (this.findOpen && this.findHits?.length) this.revealFindHit?.(cx);
                    cx.notify();
                  },
                })),
            ),
          )
          .when(deck.mode === "slides", (el) =>
            el
              .child(TextButton({ id: "slides-pages-toggle", label: "Rail", active: deck.pages.open, disabled: !total, onClick: (cx) => deck.pages.toggle(cx) }))
              .child(TextButton({ id: "slides-prev", label: "Previous", disabled: deck.page <= 1, onClick: (cx) => deck.go(deck.page - 1, cx) }))
              .child(TextButton({ id: "slides-next", label: "Next", disabled: total <= 0 || deck.page >= total, onClick: (cx) => deck.go(deck.page + 1, cx) })),
          )
          .when(deck.hasCurrentSlideText(), (el) =>
            el.child(
              TextButton({
                id: `slides-copy-one-${this.viewerId}`,
                label: deck.copiedSlide === "one" ? "Copied" : "Copy Slide",
                onClick: (cx) => deck.flashCopy("one", deck.currentSlideText(), cx),
              }),
            ),
          )
          .when(deck.hasAnySlideText(), (el) =>
            el.child(
              TextButton({
                id: `slides-copy-all-${this.viewerId}`,
                label: deck.copiedSlide === "all" ? "Copied" : "Copy All",
                onClick: (cx) => deck.flashCopy("all", deck.allSlidesText(), cx),
              }),
            ),
          ),
      );

    if (deck.mode === "text" || !deck.hasSoffice) {
      const scrollId = `slides-text-${this.viewerId}`;
      if (deck._slideCardsMeta !== deck.slidesMeta) {
        deck._slideCardsMeta = deck.slidesMeta;
        deck._slideCardsPrepared = deck.slidesMeta.slice(0, MAX_SLIDE_CARDS).map((slide) => {
          const safeBody = escapeMdLines(slide.text);
          const safeNotes = slide.notes
            ? `> **Speaker notes:** ${escapeMdLines(slide.notes).replace(/\n/g, "\n> ")}`
            : "";
          return {
            slide,
            md: [safeBody, safeNotes].filter(Boolean).join("\n\n") || "*Empty slide*",
            fullText: [slide.title, slide.text, slide.notes ? `Notes:\n${slide.notes}` : ""].filter(Boolean).join("\n\n"),
          };
        });
      }
      const preparedSlides = deck._slideCardsPrepared ?? [];
      const cards = preparedSlides.length
        ? preparedSlides.map(({ slide, md, fullText }) => {
            const key = `slide-card-${this.viewerId}-${slide.number}`;
            return v_flex()
              .id(key)
              .w_full()
              .min_w(0)
              .rounded(10)
              .border_1()
              .border_color(deck.activeTextSlide === slide.number ? t.accent : t.border)
              .bg(t.surface)
              .overflow_hidden()
              .on_mouse_down("left", (_e, cx) => {
                if (deck.activeTextSlide !== slide.number) {
                  deck.activeTextSlide = slide.number;
                  cx.notify();
                }
              })
              .child(
                h_flex()
                  .h(30)
                  .px(10)
                  .gap(8)
                  .items_center()
                  .bg(t.raised)
                  .border_b(1)
                  .border_color(t.border)
                  .child(Badge(`Slide ${slide.number}`, t))
                  .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(TEXT.small).child(slide.title))
                  .child(TextButton({
                    id: `${key}-copy`,
                    label: deck.copiedSlide === key ? "Copied" : "Copy",
                    onClick: (cx) => {
                      deck.activeTextSlide = slide.number;
                      deck.flashCopy(key, fullText, cx);
                    },
                  })),
              )
              .child(
                Markdown(`${key}-md`, md)
                  .p(12)
                  .text_size(13)
                  .on_link_click((url, cx) => this.followLink(url, cx))
                  .on_selection_change((sel, cx) => {
                    if (sel?.text) deck.activeTextSlide = slide.number;
                    this.handlePreviewSelection(key, sel, cx);
                  }),
              );
          })
        : [
            PreviewNotice(
              {
                id: `slides-empty-${this.viewerId}`,
                tone: deck.error ? "error" : "neutral",
                title: deck.error ? "Unable to Read Slides" : "No Slide Text",
                body: deck.error || "No slide text could be extracted. Use Open in above to view this presentation.",
              },
              t,
            ),
          ];
      if (deck.slidesMeta.length > MAX_SLIDE_CARDS) {
        cards.push(Message(`Showing first ${MAX_SLIDE_CARDS} of ${deck.slidesMeta.length} slides. Use Copy All or Open in above for the full deck.`));
      }
      return v_flex()
        .id(`slides-reader-${this.viewerId}`)
        .flex_1()
        .min_w(0)
        .min_h(0)
        .child(bar)
        .child(
          div()
            .relative()
            .flex_1()
            .min_w(0)
            .min_h(0)
            .child(
              v_flex()
                .id(scrollId)
                .size_full()
                .overflow_y_scroll()
                .track_scroll(deck.textScroll)
                .on_scroll_wheel((_e, cx) => {
                  if (!this.isClosed && !this.notebookClosed) trackScrollThumb(this, scrollId, deck.textScroll, cx);
                })
                .px(24)
                .py(16)
                .gap(12)
                .children(cards),
            )
            .child(pillScrollbar(Scrollbar.vertical(scrollId), {
              id: scrollId, handle: deck.textScroll, t,
              top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
            })),
        );
    }

    const candidate = deck.decode;
    const rail = deck.pages.renderRail(t);
    const look = glassLook(t);
    const light = isLight(t.surface);
    const slideBorder = look.contrast ? t.border : (light ? "#00000026" : "#ffffff22");
    const canvas = h_flex()
      .id(`slides-canvas-${this.viewerId}`)
      .relative()
      .h_full()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .p(16)
      .when(light, (el) => el.bg(look.contrast ? t.raised : "#f1f3f7"))
      .child(
        deck.error && !deck.asset
          ? PreviewNotice(
              {
                id: `slides-error-${this.viewerId}`,
                tone: "error",
                title: "Slide Rendering Failed",
                body: deck.error,
                actions: [
                  {
                    id: `slides-retry-${this.viewerId}`,
                    label: "Retry",
                    primary: true,
                    onClick: (cx) => {
                      deck.error = null;
                      cx.notify();
                      deck.renderSlide(deck.page, cx);
                    },
                  },
                ],
              },
              t,
            )
          : deck.viewport.render(
              deck.asset,
              PreviewLoading("Rendering slides…", t, { id: "slides-loading", opaque: false }),
              { pageBorder: slideBorder, intrinsicSize: deck.assetSize },
            ),
      )
      .when(Boolean(candidate), (el) =>
        el.child(
          div()
            .id("slide-decode")
            .absolute()
            .top(0)
            .left(0)
            .size(1)
            .opacity(0)
            .overflow_hidden()
            .child(
              div()
                .id(`slide-decode-${candidate.asset}`)
                .absolute()
                .top(0)
                .left(0)
                .on_size_change((size, cx) => deck.finishDecode(candidate, size, cx))
                .child(image(candidate.asset)),
            ),
        ),
      );

    return v_flex()
      .id(`slides-reader-${this.viewerId}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .on_size_change(({ width }, cx) => deck.pages.measure(width / safeZoom(), cx))
      .child(bar)
      .child(
        h_flex()
          .items_stretch()
          .flex_1()
          .min_w(0)
          .min_h(0)
          .when(Boolean(rail), (el) => el.child(rail))
          .child(canvas),
      );
  },

  richArchiveView(t) {
    const ar = this.richArchive;
    if (!ar) return PreviewLoading("Reading archive…", t);
    const light = isLight(t.surface);
    const look = glassLook(t);
    const entries = ar.entries ?? [];
    const savedPct = ar.totalSize > 0 && ar.compressedSize > 0 && ar.compressedSize < ar.totalSize
      ? ` (${Math.round((1 - ar.compressedSize / ar.totalSize) * 100)}% saved)`
      : "";
    const partialTag = ar.scanCapped ? " (partial scan)" : ar.truncated ? ` (first ${entries.length.toLocaleString()} shown)` : "";
    const summary = `${ar.fileCount.toLocaleString()} files${ar.dirCount ? ` · ${ar.dirCount.toLocaleString()} dirs` : ""} · ${formatBytes(ar.totalSize)} → ${formatBytes(ar.compressedSize)}${savedPct}${partialTag}`;
    const listId = `ar-list-${this.viewerId}`;
    const selectedEntry = this.richArchiveSelected >= 0 ? entries[this.richArchiveSelected] : null;

    const bar = v_flex()
      .id(`ar-bar-${this.viewerId}`)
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
          .child(Badge(ar.format ?? "ARCHIVE", t))
          .child(div().text_size(TEXT.small).text_color(t.muted).truncate().child(summary)),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .when(Boolean(selectedEntry), (el) =>
            el.child(
              TextButton({
                id: `ar-copy-path-${this.viewerId}`,
                label: this.richCopied === "path" ? "Copied" : "Copy Path",
                onClick: (cx) => this.flashRichCopy("path", selectedEntry.path, cx),
              }),
            ),
          )
          .child(
            TextButton({
              id: `ar-copy-list-${this.viewerId}`,
              label: this.richCopied === "list" ? "Copied" : "Copy File List",
              disabled: !entries.length,
              onClick: (cx) => this.flashRichCopy("list", entries.map((e) => e.path).join("\n"), cx),
            }),
          ),
      );

    const isUtcArchive = ar.timeBasis === "UTC" || /^TAR/i.test(String(ar.format ?? ""));
    const modColW = isUtcArchive ? 152 : 132;
    const modHeading = isUtcArchive ? "Modified (UTC)" : "Modified (No TZ)";
    const modTooltip = isUtcArchive
      ? "Unix timestamps stored in UTC"
      : "ZIP headers store local wall-clock timestamps without a time zone offset";

    const head = h_flex()
      .h(28)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(look.contrast ? t.raised : (light ? "#f1f3f6" : "#22242b"))
      .text_size(TEXT.caption)
      .font_semibold()
      .text_color(t.muted)
      .child(div().flex_1().min_w(0).child("Path"))
      .child(div().w(84).flex_none().text_right().child("Size"))
      .child(div().w(modColW).flex_none().text_right().whitespace_nowrap().tooltip(modTooltip).child(modHeading));

    const arSelKey = `ar-sel-${this.viewerId}`;
    const cf = codeFont();
    const rowPx = Math.min(13, codeSize());
    const rowBorder = light ? "#0000000a" : "#ffffff0a";
    const hitRowBg = light ? "#ffe4a044" : "#76551f44";
    const list = v_virtual_list(
      listId,
      entries.length,
      28,
      (i) => `ar-r-${i}`,
      (range) => {
        const rows = [];
        for (let i = range.start; i < range.end; i++) {
          const item = entries[i];
          const selected = i === this.richArchiveSelected;
          const isHit = i === this.richArchiveFindRow;
          const row = h_flex()
            .h(28)
            .w_full()
            .px(12)
            .gap(8)
            .items_center()
            .border_b(1)
            .border_color(rowBorder);
          if (selected) row.bg(t.selected);
          else if (isHit) row.bg(hitRowBg);
          rows.push(
            row
              .child(FileIcon({ icons: this.fileIcons, path: item.path.replace(/\/$/, ""), dir: item.dir, color: t.dim, t, size: 14 }))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .font_family(cf)
                  .text_size(rowPx)
                  .text_color(item.dir ? t.muted : t.foreground)
                  .child(item.path),
              )
              .child(
                div()
                  .w(84)
                  .flex_none()
                  .text_right()
                  .font_family(cf)
                  .text_size(TEXT.caption)
                  .text_color(t.dim)
                  .child(item.dir ? "—" : formatBytes(item.size)),
              )
              .child(
                div()
                  .w(modColW)
                  .flex_none()
                  .text_right()
                  .whitespace_nowrap()
                  .font_family(cf)
                  .text_size(TEXT.caption)
                  .text_color(t.dim)
                  .child(item.modified ?? ""),
              ),
          );
        }
        return rows;
      },
    )
      .on_item_click((key, cx) => {
        const idx = Number(String(key).slice(5));
        this.handlePreviewSelection?.(arSelKey, { text: "" }, cx);
        this.focusViewerForCopy?.();
        if (Number.isInteger(idx)) {
          this.richArchiveSelected = this.richArchiveSelected === idx ? -1 : idx;
          this.richArchiveSelectedPath = this.richArchiveSelected >= 0 ? (entries[this.richArchiveSelected]?.path ?? null) : null;
          cx.notify();
        }
      })
      .when(Boolean(this.richArchiveScroll), (el) => el.track_scroll(this.richArchiveScroll))
      .size_full();

    const selectedStrip = selectedEntry
      ? h_flex()
          .id(`ar-selected-${this.viewerId}`)
          .flex_none()
          .min_h(26)
          .px(12)
          .py(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(light ? "#00000004" : "#ffffff04")
          .child(
            SelectableText(arSelKey, selectedEntry.path)
              .font_family(codeFont())
              .text_size(TEXT.caption)
              .text_color(t.muted)
              .on_selection_change((sel, cx) => this.handlePreviewSelection?.(arSelKey, sel, cx)),
          )
      : null;

    return v_flex()
      .id(`ar-root-${this.viewerId}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .child(bar)
      .when(Boolean(selectedStrip), (el) => el.child(selectedStrip))
      .child(head)
      .child(
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", () => this.focusViewerForCopy?.())
          .on_scroll_wheel((_e, cx) => {
            if (!this.isClosed && !this.notebookClosed) trackScrollThumb(this, listId, this.richArchiveScroll, cx);
          })
          .child(list)
          .child(pillScrollbar(Scrollbar.vertical(listId), {
            id: listId, handle: this.richArchiveScroll, t,
            top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
          })),
      );
  },

  richView(t = palette()) {
    if (this.richError) {
      const name = this.file?.path ? baseName(this.file.path) : "";
      const ext = name.includes(".") ? name.split(".").pop().toUpperCase() : null;
      const remote = /local files only/i.test(this.richError);
      const actions = remote
        ? []
        : [
            {
              id: "rich-retry",
              label: "Retry",
              primary: true,
              onClick: (cx) => {
                if (this.isUnverifiedLocalLink?.()) {
                  this.readFile?.(cx);
                  return;
                }
                this.richError = null;
                this.richFailedVersion = null;
                this.readRichFile(cx, { force: true });
              },
            },
          ];
      return PreviewNotice(
        {
          id: "rich-error",
          tone: remote ? "caution" : "error",
          title: remote ? "Local Files Only" : (ext ? `Unable to Preview ${ext}` : "Unable to Preview File"),
          body: this.richError,
          actions,
        },
        t,
      );
    }
    if (this.richKind === "doc") {
      const docBar = h_flex()
        .id(`doc-bar-${this.viewerId}`)
        .flex_none()
        .w_full()
        .min_h(34)
        .px(12)
        .py(6)
        .gap(8)
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .child(Badge(`${this.richDocFormat ?? "DOC"} READER`, t))
        .child(div().text_size(TEXT.small).text_color(t.dim).truncate().child("Reflowable text preview"));
      return v_flex()
        .id(`doc-reader-${this.viewerId}`)
        .flex_1()
        .min_w(0)
        .min_h(0)
        .child(docBar)
        .child(this.previewView());
    }
    if (this.richKind === "slides") return this.richSlidesView(t);
    if (this.richKind === "grid" && this.richGrid) {
      return this.richGrid.render(this.viewerId, t, {
        onFocus: () => this.focusViewerForCopy?.(),
        onSelectionChange: (key, sel, cx) => this.handlePreviewSelection?.(key, sel, cx),
      });
    }
    if (this.richKind === "archive") return this.richArchiveView(t);
    return PreviewLoading("Loading preview…", t);
  },
};
