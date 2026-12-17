// Modified for cdownsimon/herdr-echo; local changes are documented in AGENTS.md.
// A file in the centre pane, read-only, following the file as it changes on disk. Editing
// belongs in the code editor it can open.
import { div, image } from "gpui-kit";
import { h_flex, v_flex, Editor, EditorState, Scrollbar, ScrollHandle, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { checking, exec, focused, layout, panes, readTextFile, run, setShared, settings, shared, spaces, watchFolder } from "herdr";
import {
  baseName,
  buildRows,
  fileLinesOf,
  hunkKey,
  isImage,
  isMarkdown,
  isValidPosixPath,
  languageOf,
  markdownBlocks,
  parentOf,
  parseHunks,
  resolvePath,
  viewable,
} from "../files/model.js";
import { WHOLE_FILE_LINES, highlightLines, languageOf as lexerLanguage, syntaxColors, tokenizeLine } from "../syntax.js";
import { codeLanguage, codeMarkdown, expandTabs } from "../notebook-code.js";
import { viewerRead } from "../files/viewer-reads.js";
import { navigation, sameNavigation, viewerEntries } from "../actions/open.js";
import { foundEditors } from "../actions/outside.js";
import { fileIcon, isLight } from "../files/file-icons.js";
import { canReadNotebook, notebookFileKey } from "../notebook-support.js";
import { BROWSER_GLOBE } from "../open-apps.js";
import { PREVIEW_LOADING_GRACE_MS, TEXT, editorIcon, FileIcon, IconButton, Markdown, Message, MenuButton, PreviewLoading, PreviewNotice, SelectableText, TextButton, codeFont, codeSize } from "./ui.js";
import { ImageViewport } from "./image-viewport.js";
import { chunkBlockText } from "./file-find.js";
import { markFindText, splitFindRuns } from "../files/file-find.js";
import { isPdf, PdfPreview } from "../files/pdf-preview.js";
import { MAX_MERMAID } from "../files/mermaid-preview.js";
import { isPythonStructuredFile, isStructuredTextFile } from "../structured-preview.js";
import { isDocReaderFile, isRichBinaryFile } from "../rich-preview.js";
import { isMediaPreviewFile } from "../media-preview.js";
import { segmented, opaqueContent, previewFrame } from "../material.js";
import {
  DOCK_ERROR_KEY,
  DOCK_SLOTS_KEY,
  DOCK_STATE_KEY,
  NATIVE_QUEUE_BUSY_MSG,
  clearDockCommands,
  flushNativeDock,
  forgetDockSlot,
  geometryKeys,
  hashSources,
  hostAppHome,
  hostWindow,
  hostWindowKey,
  isNativeEligibleForToggle,
  isNativeNotebookFile,
  isOfficeDocQuickLook,
  isOfficeQuickLookFile,
  isOfficeSlideQuickLook,
  nativePreviewEnabled,
  paneOrder,
  pendingDockCommandCount,
  readDockDocState,
  reconcileSharedBusyError,
  rememberDockSlot,
  resolveNativeDocKind,
  sendDockCommand,
} from "../native-dock.js";
import { activeWindow, whenWindowVisible, glassLook, glassMaterial, glassSurface, palette, pillScrollbar, runTerminal, safeZoom, scrollCornerInset, scrollSideInset, scrollTopInset, stopScrollThumbs, trackScrollThumb, withAlpha } from "../hig-ui.js";
import { RemoteStageController, remoteStageKey } from "../remote-stage.js";

const CHAR_WIDTH = 0.62; // Of the code font's size, to size the sideways scroll.
const LINE_COLUMNS = 6; // The number column and a margin, in the same units.
const VIEWER_WIDTH_BREAKPOINTS = [270, 380, 420, 440, 460, 540, 560, 640, 760];
const SQLITE_WATCH_RE = /\.(?:sqlite|sqlite3|db|db3)$/i;
const rowHeight = () => Math.round(codeSize() * 1.6);
const REMOVED_ROW = 8;
const NBSP = " ";
const CODE_CARD_LINES = 200; // Past this a fence falls back to native Markdown.
const CODE_CARD_CHARS = 16000;
const LINK_BACK_MAX = 24;
const MARKDOWN_IMAGE_MAX_SIDE = 2400; // Caps huge inline rasters (e.g. 4320x4632) so they don't thrash GPUI's texture cache.

// A `+---+`/`|…|` ASCII wireframe in a plain-text fence is a fixed-width
// picture: wrapping its rows would misalign the columns.
const isBoxDrawing = (b) =>
  (b.language === "text" || b.language === "txt" || !b.language) &&
  /^\+(?:[-=]{3,}\+)+[ \t]*\r?$/m.test(b.source) &&
  /^\|[^\n]*\|[ \t]*\r?$/m.test(b.source);

// A fragment of lexed code is at most this wide: same-kind runs merge, then
// pack at word boundaries, so a row is a handful of children — not one per
// word — and still wraps inside narrow splits.
const CODE_RUN_CHARS = 48;
const compactRuns = (runs) => {
  const merged = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && last.kind === run.kind) last.text += run.text;
    else merged.push({ text: run.text, kind: run.kind });
  }
  if (merged.length === 1) return merged; // a single-kind line is one text node
  const fragments = [];
  for (const run of merged) {
    for (const part of run.text.match(/\s+|\S+/gu) ?? []) {
      const last = fragments[fragments.length - 1];
      if (last && last.kind === run.kind && last.text.length + part.length <= CODE_RUN_CHARS) last.text += part;
      else fragments.push({ text: part, kind: run.kind });
    }
  }
  return fragments;
};

// A run of spaces keeps its full width; only its first stays a breakable
// space, so interior gaps wrap without turning long comments into one
// unbreakable NBSP token.
const codeText = (text) =>
  text.replace(/ +/g, (run, off) =>
    off > 0 && off + run.length < text.length ? ` ${NBSP.repeat(run.length - 1)}` : NBSP.repeat(run.length),
  );

// Embedded image syntax stays text: only cache-backed local image blocks may
// load pictures — TextView would otherwise hand them to its URI loader.
const inertImages = (text) => text.replace(/!\[/g, "&#33;[").replace(/<img\b/gi, "&lt;img");

// Language-free fenced Markdown for native selectable code cards so TextView
// does not draw a redundant "text" or language badge inside our headered card.
const plainCodeMarkdown = (source) => {
  const runs = source.match(/`+/g) ?? [];
  const fence = "`".repeat(runs.reduce((n, run) => Math.max(n, run.length + 1), 3));
  return `${fence}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}`;
};

const isPythonPath = (p) => /\.py$/i.test(String(p || ""));
const DATABRICKS_PATH_CACHE = new Map();
function cacheDatabricksPath(logicalId, isDatabricks) {
  if (!logicalId) return;
  if (DATABRICKS_PATH_CACHE.has(logicalId)) DATABRICKS_PATH_CACHE.delete(logicalId);
  DATABRICKS_PATH_CACHE.set(logicalId, Boolean(isDatabricks));
  if (DATABRICKS_PATH_CACHE.size > 256) {
    const oldest = DATABRICKS_PATH_CACHE.keys().next().value;
    if (oldest !== undefined) DATABRICKS_PATH_CACHE.delete(oldest);
  }
}

export function parseMarkdownTableToTsv(text) {
  const lines = String(text ?? "").trim().split(/\r\n|\r|\n/).filter((l) => l.trim());
  const rawRows = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let inner = lines[lineIdx].trim();
    if (inner.startsWith("|")) inner = inner.slice(1);
    if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);
    const cells = [];
    let cur = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\" && inner[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (ch === "|") {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    if (lineIdx === 1 && cells.length && cells.every((c) => /^:?-{1,}:?$/.test(c))) continue;
    rawRows.push(
      cells.map((c) => c.replace(/&vert;|&#124;|&#x7c;/gi, "|").replace(/[\t\r\n]/g, " ")),
    );
  }
  if (!rawRows.length) return "";
  const headerWidth = rawRows[0].length;
  return rawRows
    .map((r, idx) =>
      (idx === 0 || !headerWidth ? r : Array.from({ length: headerWidth }, (_, ci) => r[ci] ?? "")).join("\t"),
    )
    .join("\n");
}

// Keep in sync with remote-stage.js, which the upstream test harness omits.
const LOCAL_STRICT_REALPATH_PY = `import os, stat, sys
def strict_realpath(p):
    if sys.version_info >= (3, 10):
        return os.path.realpath(p, strict=True)
    st = os.stat(p)
    r = os.path.realpath(p)
    ls = os.lstat(r)
    if stat.S_ISLNK(ls.st_mode) or not os.path.samestat(st, ls):
        sys.exit(1)
    return r
`;

// Resolve both the document and its inline assets against the original boundary.
async function verifyLinkedPath(path, root, pinned) {
  let approvedRoot = null;
  let error = "This linked file points outside the workspace root.";
  if (isValidPosixPath(path) && path.startsWith("/") && isValidPosixPath(root) && root.startsWith("/") && root !== "/") {
    try {
      const rp = await exec("/usr/bin/python3", [
        "-c",
        LOCAL_STRICT_REALPATH_PY +
        "path, root = map(strict_realpath, sys.argv[1:])\n" +
        "if root == '/' or not os.path.isdir(root) or not os.path.isfile(path) or not os.access(path, os.R_OK): sys.exit(1)\n" +
        "sys.stdout.write(path + '\\0' + root)",
        path, root,
      ], { timeout: 3000 });
      const parts = rp?.code === 0 && typeof rp.stdout === "string" ? rp.stdout.split("\0") : [];
      const [target, realRoot] = parts;
      if (parts.length !== 2 || !isValidPosixPath(target) || !isValidPosixPath(realRoot)) {
        error = "This file can't be shown: linked target could not be verified.";
      } else if (realRoot.startsWith("/") && realRoot !== "/" && target.startsWith(realRoot + "/") &&
                 (!pinned || pinned === realRoot)) {
        approvedRoot = realRoot;
      }
    } catch {
      error = "This file can't be shown: linked target could not be verified.";
    }
  }
  return { approvedRoot, error };
}

export const viewerMethods = {
  // What this tab shows: the registry, then what it was opened with, after a restart.
  viewerEntry() {
    return viewerEntries()[this.viewerId] ?? null;
  },

  // The sidebar runs in a different mod instance and must be able to retry a failed open.
  syncViewerFailure(entry = this.viewerEntry()) {
    if (!entry || entry.fromLink || !sameNavigation(this.navigation, entry)) return;
    const failed = this.activeNativeKind()
      ? Boolean(this._nativeStalled || this.remoteStage?.error || this.nativeDocState()?.error)
      : Boolean(this.problem || this.notebookProblem || this.notebookSourceError || this.pdf?.error ||
          this.media?.error || this.richError || (this.showsStructuredPreview?.() && this.structuredError) ||
          (isImage(this.file.path) && this.previewImages?.state(this.file.path) === false));
    if (failed !== Boolean(entry.failed)) this.setViewer(this.viewerId, { failed });
  },

  // The pane a registry entry belongs to: the recorded one when bound, else the
  // tab's single Files pane when exactly one fits (a companion excludes the panes
  // that predate its split). An ambiguous list stays unbound — never a first().
  ownedPane(entry) {
    if (!entry?.tab) return null;
    if (entry.pane)
      return panes().some((p) => p.pane === entry.pane && p.tab === entry.tab && p.mod === "echo-files")
        ? entry.pane
        : null;
    // Panes another entry already owns are off-limits; for a companion so are
    // the panes that predate its split. Only an unambiguous remainder binds.
    const bound = new Set(
      Object.entries(viewerEntries())
        .filter(([id, other]) => id !== this.viewerId && other.pane)
        .map(([, other]) => other.pane),
    );
    const mine = panes().filter(
      (p) =>
        p.tab === entry.tab &&
        p.mod === "echo-files" &&
        !bound.has(p.pane) &&
        !(entry.companion && (entry.priorPanes ?? []).includes(p.pane)),
    );
    return mine.length === 1 ? mine[0].pane : null;
  },

  // Runs as the tab opens, which is when the focused tab is its own.
  claimTab() {
    const entry = this.viewerEntry();
    if (entry?.tab) {
      // A companion binds the one new pane its split created; a standalone
      // entry binds its tab's single Files pane. Either may expire unclaimed.
      if (!entry.pane) {
        const pane = this.ownedPane(entry);
        if (pane) this.setViewer(this.viewerId, { pane, pending: null, others: null });
      }
      return;
    }
    const focus = focused();
    const space = entry?.space ?? this.viewerSpace;
    if (space && focus?.space !== space) return;
    const tab = focus?.tab;
    const filesPanes = tab ? panes().filter((p) => p.tab === tab && p.mod === "echo-files") : [];
    if (!tab || !filesPanes.length) return;
    // A tab reopened behind another one must not take that one's place.
    if (Object.values(viewerEntries()).some((other) => other.tab === tab)) return;
    if (entry?.others?.includes(tab)) return;
    const pane = filesPanes.length === 1 ? filesPanes[0].pane : null;
    this.setViewer(this.viewerId, {
      tab,
      pane,
      others: pane ? null : entry?.others,
      space,
      ...(entry ? {} : this.navigation),
      preview: entry?.preview ?? false,
    });
  },

  currentNavigation(nav = this.navigation) {
    return !this.isClosed && !this.notebookClosed && nav === this.navigation &&
      sameNavigation(nav, this.viewerEntry()) && notebookFileKey(nav.file) === notebookFileKey(this.file);
  },

  holdingDisplay(entry = this.viewerEntry()) {
    return Boolean(entry?.fromLink && !entry.file?.on && !this.linkBlocked &&
      sameNavigation(this.navigation, entry.previous) && this.file &&
      notebookFileKey(this.file) === notebookFileKey(this.navigation.file) &&
      (!this.navigation.fromLink || this.navigation.file.on ||
        this.navigation.approvedRoot && this.verifiedLinkGen === this.notebookGeneration));
  },

  freezingDisplay() {
    return this.holdingDisplay() || Boolean(this.currentNavigation() && this.linkVerifyingKey &&
      this.verifiedLinkGen === this.notebookGeneration);
  },

  canRead(nav = this.navigation) {
    return this.currentNavigation(nav) && !this.linkBlocked && !this.linkVerifyingKey &&
      (!nav.fromLink || Boolean(nav.file.on) || Boolean(nav.approvedRoot && this.verifiedLinkGen === this.notebookGeneration));
  },

  actionsEnabled(nav = this.navigation, epoch = this.nativeDocRev) {
    return this.canRead(nav) && this.nativeDocRev === epoch &&
      (!this.file.on || !this.activeNativeKind() || (this.isDockActive() && !this.staging));
  },

  stopFileWatch() {
    this.fileWatchToken = null;
    this.fileWatchDir = null;
    try {
      this.fileWatch?.cancel?.();
    } catch {}
    this.fileWatch = null;
  },

  startFileWatch(file, cx) {
    const nav = this.navigation;
    if (!this.canRead(nav) || notebookFileKey(file) !== notebookFileKey(this.file) || !file || file.on || checking() || typeof watchFolder !== "function" || typeof cx?.spawn !== "function") {
      this.stopFileWatch();
      return;
    }
    const dir = parentOf(file.path);
    if (!dir) {
      this.stopFileWatch();
      return;
    }
    if (this.fileWatchDir === dir && this.fileWatch) return;
    this.stopFileWatch();
    this.fileWatchDir = dir;
    const token = (this.fileWatchToken = {});
    cx.spawn(async (taskCx) => {
      while (this.canRead(nav) && this.fileWatchToken === token) {
        let watch;
        try {
          watch = watchFolder(dir);
          this.fileWatch = watch;
          const changed = await watch;
          if (this.fileWatch === watch) this.fileWatch = null;
          if (!this.canRead(nav) || this.fileWatchToken !== token) break;
          if (!Array.isArray(changed) || changed.length === 0) break;
          const cur = this.file;
          if (!cur || cur.on) break;
          const imgSlots = this.previewImages?.slots;
          const curBase = baseName(cur.path);
          const isSqlite = SQLITE_WATCH_RE.test(cur.path ?? "");
          const relevant = changed.some(
            (p) =>
              p === cur.path ||
              p === dir ||
              (curBase && baseName(p) === curBase) ||
              (isSqlite && (p === `${cur.path}-wal` || p === `${cur.path}-shm` || (curBase && (baseName(p) === `${curBase}-wal` || baseName(p) === `${curBase}-shm`)))) ||
              (imgSlots && imgSlots.has(p)),
          );
          if (!relevant) continue;
          if (this.viewerVisible?.() === false) {
            this.needsReadOnShow = true;
            this.nativeDiskDirty = true;
            continue;
          }
          this.readFile(taskCx, { forceImages: true });
          this.readHunks(taskCx);
        } catch {
          if (this.fileWatch === watch) this.fileWatch = null;
          break;
        }
      }
    });
  },

  activeNativeKind() {
    const mdMode = this.file && isMarkdown(this.file.path) ? (this.showsPreview() ? "preview" : "code") : null;
    const nbMode = this.file && isNativeNotebookFile(this.file.path)
      ? (this.nativeNotebookSource ? "source" : "notebook")
      : null;
    const stMode = this.isStructuredCandidate?.() ? (this.showsStructuredPreview?.() ? "preview" : "code") : null;
    return resolveNativeDocKind(this.file, {
      gpuiFallback: Boolean(this.nativeGpuiOverride),
      markdownMode: mdMode,
      notebookMode: nbMode,
      structuredMode: stMode,
    });
  },

  nativeSlotId() {
    return this.viewerId || this.viewerEntry()?.pane || "viewer";
  },

  nativeDocState() {
    const file = this.file;
    if (!file) return null;
    const expected = {
      logicalId: `${file.on ?? "local"}:${file.path}`,
      viewerEpoch: this.nativeDocRev ?? 1,
      kind: this.activeNativeKind?.() ?? null,
    };
    const doc = readDockDocState(this.nativeSlotId(), expected);
    if (doc?.ready && isPythonPath(file.path)) {
      if (doc.isDatabricks === true || doc.kind === "notebook") {
        cacheDatabricksPath(expected.logicalId, true);
      } else if (doc.kind === "code" && !this.nativeNotebookSource) {
        cacheDatabricksPath(expected.logicalId, false);
      }
    }
    return doc;
  },

  nativeToolbarAsDatabricks(file, nativeKind, doc) {
    if (!file?.path || nativeKind !== "code" || !isPythonPath(file.path)) return false;
    if (doc?.ready) return doc.isDatabricks === true || doc.kind === "notebook";
    const logicalId = `${file.on ?? "local"}:${file.path}`;
    if (DATABRICKS_PATH_CACHE.has(logicalId)) return DATABRICKS_PATH_CACHE.get(logicalId) === true;
    return this._prevNativeDatabricks === true;
  },

  clearNativeCommandNotice(cx, { excludeSelf = false } = {}) {
    const hadLocal = Boolean(this.nativeCommandNotice);
    this.nativeCommandNotice = null;
    reconcileSharedBusyError(excludeSelf ? this.nativeSlotId() : null);
    if (hadLocal) cx?.notify?.();
    return hadLocal;
  },

  reconcileNativeCommandNotice(cx) {
    if (this.nativeCommandNotice && (!this.activeNativeKind?.() || pendingDockCommandCount(this.nativeSlotId()) < 16)) {
      this.nativeCommandNotice = null;
      cx?.notify?.();
    }
    reconcileSharedBusyError();
  },

  sendNativeCommand(name, opts, cx) {
    const slot = shared(DOCK_SLOTS_KEY)?.[this.nativeSlotId()];
    if (!this.actionsEnabled() || !this.isDockActive() || slot?.viewerEpoch !== this.nativeDocRev ||
        slot.kind !== this.activeNativeKind()) return { queued: false, overflow: false };
    const res = sendDockCommand(this.nativeSlotId(), name, opts);
    if (res?.overflow) {
      this.nativeCommandNotice = NATIVE_QUEUE_BUSY_MSG;
      const curErr = shared(DOCK_ERROR_KEY);
      if (!curErr || curErr === NATIVE_QUEUE_BUSY_MSG) {
        setShared(DOCK_ERROR_KEY, NATIVE_QUEUE_BUSY_MSG);
      }
      cx?.notify?.();
    } else if (res?.queued) {
      this.clearNativeCommandNotice(cx);
    }
    return res;
  },

  consumeNativePendingLink(cx) {
    const state = shared(DOCK_STATE_KEY);
    const id = this.nativeSlotId();
    const link = state?.pendingLinks?.[id];
    if (!link || !Number.isFinite(link.seq) || !this.actionsEnabled() || !this.isDockActive()) return;
    const epoch = this.nativeDocRev ?? 1;
    if (link.viewerEpoch !== epoch) return;
    if (link.sourceLogicalId !== `${this.file.on ?? "local"}:${this.file.path}`) return;
    const scope = JSON.stringify([state.run, id, epoch]);
    if (scope === this._nativeLinkScope && link.seq <= this._lastNativeLinkSeq) return;
    this._nativeLinkScope = scope;
    this._lastNativeLinkSeq = link.seq;
    // Native WebKit already decoded the filesystem path and split #anchor separately.
    // Preserve literal '#' and '%20' characters in filenames by never splitting/decoding again.
    const rawPath = String(link.path ?? "");
    const anchor = String(link.anchor ?? "").trim();
    if (!rawPath) return;
    this.followLink(rawPath, cx, -1, anchor, { literalPath: true, sourceAnchor: link.sourceAnchor });
  },

  consumeLandingAnchor(cx) {
    const entry = this.viewerEntry?.();
    if (!this.actionsEnabled()) return;
    const la = entry?.landingAnchor;
    if (!la || !la.anchor || !this.file) return;
    if (la.path !== this.file.path || (la.on ?? null) !== (this.file.on ?? null)) return;
    const nativeKind = this.activeNativeKind?.();
    if (nativeKind === "markdown") {
      const doc = this.nativeDocState?.();
      const targetPath = this.file.on ? this.remoteStage?.stagedPath : this.file.path;
      if (doc?.ready && targetPath && doc.filePath === targetPath && (shared(DOCK_STATE_KEY)?.visibleSlots ?? [this.nativeSlotId()]).includes(this.nativeSlotId())) {
        const res = this.sendNativeCommand("web.scrollAnchor", { str: la.anchor }, cx);
        if (res?.queued) {
          this.sourceAnchor = la.anchor;
          this.setViewer(this.viewerId, { landingAnchor: null });
        }
      }
      return;
    }
    if (!nativeKind && this.showsPreview?.() && typeof this.text === "string") {
      const parts = this.previewParts?.() ?? [];
      // Match W/preview.js Unicode-aware slugify + percent-decoded anchor rules verbatim
      const slugify = (s) => {
        const base = String(s ?? "")
          .normalize("NFC")
          .toLowerCase()
          .replace(/<[^>]+>/g, "");
        try {
          return base.replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-") || "section";
        } catch {
          return base.replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-") || "section";
        }
      };
      let decodedAnchor = String(la.anchor ?? "");
      try { decodedAnchor = decodeURIComponent(decodedAnchor); } catch {}
      const wantedRaw = decodedAnchor.normalize("NFC").toLowerCase();
      const wantedSlug = slugify(decodedAnchor);
      const seen = new Map();
      const usedSlugs = new Set();
      const nextSlug = (raw) => {
        const base = slugify(raw);
        if (!usedSlugs.has(base)) {
          usedSlugs.add(base);
          seen.set(base, seen.get(base) || 0);
          return base;
        }
        let count = (seen.get(base) || 0) + 1;
        while (usedSlugs.has(`${base}-${count}`)) count++;
        seen.set(base, count);
        const slug = `${base}-${count}`;
        usedSlugs.add(slug);
        return slug;
      };
      let idx = -1;
      for (let i = 0; i < parts.length && idx < 0; i++) {
        const part = parts[i];
        if (!part || part.type !== "text" || typeof part.text !== "string") continue;
        const lines = part.text.replace(/\r\n?/g, "\n").split("\n");
        let fenceChar = null;
        let fenceLen = 0;
        for (let k = 0; k < lines.length; k++) {
          const line = lines[k];
          if (fenceChar) {
            if (new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(line)) {
              fenceChar = null;
              fenceLen = 0;
            }
            continue;
          }
          // Match W/preview.js:410 fence opener rule verbatim (character + length)
          const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(line);
          if (fenceOpen) {
            fenceChar = fenceOpen[1][0];
            fenceLen = fenceOpen[1].length;
            continue;
          }
          const atx = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
          if (atx) {
            const sl = nextSlug(atx[2]);
            if (sl === wantedRaw || sl === wantedSlug) { idx = i; break; }
            continue;
          }
          // Setext heading: non-empty paragraph line immediately followed by === or ---
          if (
            line.trim() &&
            !line.includes("|") &&
            !/^\s{0,3}(?:>|[-*+]\s|\d+[.)]\s|---+|\*\*\*+|___+)\s*$/.test(line) &&
            k + 1 < lines.length &&
            /^\s{0,3}(?:===+|---+)\s*$/.test(lines[k + 1])
          ) {
            const sl = nextSlug(line);
            if (sl === wantedRaw || sl === wantedSlug) { idx = i; break; }
            k++;
          }
        }
      }
      if (idx >= 0) this.revealMarkdownBlock?.(idx);
      this.setViewer(this.viewerId, { landingAnchor: null });
    }
  },

  reconcileNativeEngineTransition(cx) {
    if (!this.canRead()) return;
    const kind = this.activeNativeKind();
    const nowNative = Boolean(kind);
    const prevNative = this._lastEffectiveNative;
    this._lastEffectiveNative = nowNative;
    if (prevNative === nowNative && kind && this._lastNativeKind !== kind) return this.switchNativeMode(cx);
    this._lastNativeKind = kind;
    if (prevNative === undefined || prevNative === nowNative) return;
    if (!nowNative) {
      this.staging = null;
      this.invalidateNativeDocument();
      this.syncDockSlotFast();
      this.remoteStage?.reset?.();
      if (!this.file.on && isPdf(this.file.path) && !this.pdf) {
        this.pdf = new PdfPreview(this.file, cx);
      }
      if (!this.file.on && isImage(this.file.path) && !this.imageViewport) {
        this.imageViewport = new ImageViewport(cx);
      }
      this.readFile(cx, { forceImages: true });
      this.readHunks(cx);
    } else {
      this.pauseMedia?.(cx);
      this.pdf?.close();
      this.pdf = null;
      this.imageViewport?.close?.();
      this.imageViewport = null;
      return this.switchNativeMode(cx);
    }
    this.reconcileNativePending?.(cx, { restart: nowNative });
    cx.notify();
  },

  clearLinkVerifySlowTimer() {
    this.linkVerifySlowTimer?.cancel?.();
    this.linkVerifySlowTimer = null;
    this.linkVerifySlow = false;
  },

  clearNativePendingTimer() {
    this._nativePendingTimer?.cancel?.();
    this._nativePendingTimer = null;
    this._nativePendingTimerKey = null;
    this._nativePendingToken = null;
  },

  clearLoadingRevealTimer() {
    this._loadingRevealTimer?.cancel?.();
    this._loadingRevealTimer = null;
    this._loadingRevealTimerKey = null;
    this._loadingRevealToken = null;
  },

  reconcileLoadingReveal(cx, loadingKey) {
    if (!loadingKey || this.isClosed || this.notebookClosed || checking()) {
      this.clearLoadingRevealTimer();
      this._loadingRevealKey = null;
      this._loadingRevealed = false;
      return;
    }
    if (this._loadingRevealKey !== loadingKey) {
      this.clearLoadingRevealTimer();
      this._loadingRevealKey = loadingKey;
      this._loadingRevealed = false;
    }
    if (this._loadingRevealed) return;
    if (this._loadingRevealTimer && this._loadingRevealTimerKey === loadingKey) return;
    if (typeof cx?.timer?.after !== "function") {
      this._loadingRevealed = true;
      return;
    }
    this.clearLoadingRevealTimer();
    const token = (this._loadingRevealToken = {});
    this._loadingRevealTimerKey = loadingKey;
    this._loadingRevealTimer = cx.timer.after(PREVIEW_LOADING_GRACE_MS, (nextCx) => {
      if (this._loadingRevealToken !== token || this.isClosed || this.notebookClosed) return;
      this._loadingRevealTimer = null;
      this._loadingRevealTimerKey = null;
      this._loadingRevealToken = null;
      if (this._loadingRevealKey !== loadingKey) return;
      this._loadingRevealed = true;
      nextCx?.notify?.();
    });
  },

  nativePendingKey() {
    if (!this.isDockActive?.()) return null;
    const nativeKind = this.activeNativeKind?.();
    if (!nativeKind || nativeKind === "m0-probe") return null;
    return `${this.file?.on ?? "local"}:${this.file?.path ?? ""}:${this.nativeDocRev ?? 1}:${nativeKind}`;
  },

  canWaitForNativePreview(dockState = shared(DOCK_STATE_KEY)) {
    if (this.isClosed || this.notebookClosed || checking()) return false;
    if (this.openMenu) return false;
    if (!activeWindow() || hostWindow()?.visible === false) return false;
    const owner = shared(DOCK_SLOTS_KEY)?.[this.nativeSlotId()]?.windowKey;
    if (owner && owner !== this.dockLayout().owner.windowKey) return false;
    if (this.viewerVisible?.() === false) return false;
    const rawOverlays = Array.isArray(dockState?.overlays) ? dockState.overlays : [];
    const nonToastOverlays = rawOverlays.filter((name) => name !== "echo-toast");
    if (nonToastOverlays.length > 0) return false;
    if (shared("echo-tabs.drag")?.token) return false;
    return true;
  },

  nativeReady(state) {
    const doc = this.nativeDocState();
    return doc?.ready === true && doc.logicalId === `${this.file.on ?? "local"}:${this.file.path}` &&
      doc.viewerEpoch === this.nativeDocRev &&
      (!doc.filePath || doc.filePath === (this.file.on ? this.remoteStage?.stagedPath : this.file.path)) &&
      state?.visibleSlots?.includes(this.nativeSlotId());
  },

  reconcileNativePending(cx, options = {}) {
    const pendingKey = this.nativePendingKey();
    if (!pendingKey) {
      this.clearNativePendingTimer();
      this._nativePendingKey = null;
      this._nativeStalled = false;
      return;
    }
    if (this._nativePendingKey !== pendingKey || options.restart) {
      this.clearNativePendingTimer();
      this._nativePendingKey = pendingKey;
      this._nativeStalled = false;
    }
    const dockState = shared(DOCK_STATE_KEY);
    if (this.nativeReady(dockState)) {
      if (this.file.on && dockState.docs[this.nativeSlotId()].filePath === this.remoteStage?.stagedPath) {
        this.remoteStage?.retirePrevious?.();
      }
      this.clearNativePendingTimer();
      this._nativeStalled = false;
      this.syncViewerFailure();
      return;
    }
    if (!this.canWaitForNativePreview(dockState)) {
      this.clearNativePendingTimer();
      return;
    }
    if (this._nativeStalled) return;
    if (this._nativePendingTimer && this._nativePendingTimerKey === pendingKey) return;
    if (typeof cx?.timer?.after !== "function") return;
    this.clearNativePendingTimer();
    const token = (this._nativePendingToken = {});
    this._nativePendingTimerKey = pendingKey;
    // Allow extra grace on cold helper build/boot (before HerdrPreviewHost reports a live pid) while keeping 3.5s warm stall detection.
    const timeoutMs = dockState?.pid ? 3500 : 30000;
    this._nativePendingTimer = cx.timer.after(timeoutMs, (nextCx) => {
      if (this._nativePendingToken !== token || this.isClosed || this.notebookClosed) return;
      this._nativePendingTimer = null;
      this._nativePendingTimerKey = null;
      this._nativePendingToken = null;
      if (this.nativePendingKey() !== pendingKey) return;
      const liveState = shared(DOCK_STATE_KEY);
      if (!this.canWaitForNativePreview(liveState)) return;
      if (this.nativeReady(liveState)) return;
      this._nativeStalled = true;
      this.syncViewerFailure();
      nextCx?.notify?.();
    });
  },

  syncDockPopoverState(isOpen, cx) {
    this.reconcileNativePending?.(cx);
    if (checking() || !this.actionsEnabled() || !this.isDockActive?.()) return;
    const dockSlotId = this.nativeSlotId();
    const existing = (shared(DOCK_SLOTS_KEY) ?? {})[dockSlotId];
    if (!existing) return;
    rememberDockSlot(dockSlotId, { popoverOpen: Boolean(isOpen) });
    flushNativeDock?.();
  },

  preFlushDockSlot(slotId, nav) {
    const entry = viewerEntries()[slotId];
    const previous = shared(DOCK_SLOTS_KEY)?.[slotId];
    if (checking() || !previous?.kind || !sameNavigation(entry, nav) || nav.fromLink || nav.file.on) return;
    if (isMarkdown(nav.file.path) && !entry.markdown && !previous.mdDefault) return;
    const kind = resolveNativeDocKind(nav.file, {
      markdownMode: entry.markdown ?? previous.mdDefault,
      structuredMode: entry.structured,
    });
    if (!kind) return;
    const openRev = (previous.viewerEpoch ?? 0) + 1;
    this.setViewer(slotId, { openRev });
    rememberDockSlot(slotId, this.dockDocument(nav, kind, openRev, true));
    flushNativeDock();
  },

  dockDocument(nav, kind, viewerEpoch, opening = false) {
    const { file } = nav;
    const isRemote = Boolean(file.on && kind !== "m0-probe");
    const confinedToRoot = nav.fromLink && !file.on;
    const root = isRemote ? this.remoteStage.dirPath : confinedToRoot ? nav.approvedRoot : file.root ?? parentOf(file.path);
    const docVersion = isRemote ? `${this.remoteStage.version}:${viewerEpoch}`
      : confinedToRoot ? `${viewerEpoch}:linked:${nav.navId}:${hashSources([root])}` : String(viewerEpoch);
    return {
      navId: nav.navId, fromLink: nav.fromLink, confinedToRoot,
      label: baseName(file.path), kind,
      filePath: isRemote ? this.remoteStage.stagedPath : file.path,
      fileRoot: root && root !== "/" ? root : null,
      logicalId: `${file.on ?? "local"}:${file.path}`,
      logicalPath: file.path, logicalRoot: file.root && file.root !== "/" ? file.root : null,
      remoteMachine: file.on ?? null, isRemote,
      docVersion,
      gitEpoch: opening ? null : this.nativeGitEpoch ?? null,
      forceSource: !opening && Boolean(this.nativeNotebookSource),
      popoverOpen: !opening && Boolean(this.openMenu),
      viewerEpoch,
      ...(!opening && { mdDefault: this.settingsLoaded ? this.markdownDefault : null }),
    };
  },

  dockLayout() {
    const entry = this.viewerEntry();
    const active = spaces().find(s => s.active);
    const tab = entry?.tab ?? active?.tabs?.find(t => t.active)?.id ?? null;
    const space = entry?.space ?? this.viewerSpace ?? active?.id ?? null;
    const localPanes = tab ? panes().filter(p => p.tab === tab) : [];
    const order = paneOrder(localPanes);
    const zoom = safeZoom(settings()?.zoom);
    let hostWin = null;
    try { hostWin = window.bounds(); } catch {}
    const { key } = geometryKeys(layout(), {
      host: hostWin, zoom, fullscreen: hostWindow()?.fullscreen,
      inspectorWidth: shared("echo-browser.inspector-width") ?? null, order,
    });
    const pane = this.ownedPane({ ...entry, tab }) ?? entry?.pane ?? null;
    const owner = { tab, space, pane, windowKey: hostWindowKey(hostWin), layoutKey: key };
    return { owner, order, zoom, hostWin, key };
  },

  syncDockSlotFast() {
    if (checking() || !this.currentNavigation()) return;
    const id = this.nativeSlotId();
    const existing = shared(DOCK_SLOTS_KEY)?.[id];
    const kind = this.activeNativeKind();
    if (!kind || this.linkBlocked) {
      if (existing || this._hadNativeDockSlot || this.linkBlocked) {
        forgetDockSlot(id);
        flushNativeDock();
      }
      this._hadNativeDockSlot = false;
      this._lastDockMetaKey = null;
      return;
    }
    if (this.linkVerifyingKey && this.verifiedLinkGen === this.notebookGeneration) return;
    const { owner } = this.dockLayout();
    const drawable = this.isDockActive();
    const meta = drawable ? { ...owner, ...this.dockDocument(this.navigation, kind, this.nativeDocRev) } : owner;
    this._hadNativeDockSlot = true;
    this._lastDockMetaKey = JSON.stringify(meta);
    rememberDockSlot(id, meta, !drawable);
    const size = shared(DOCK_SLOTS_KEY)?.[id]?.size;
    if (!(size?.width >= 100 && size?.height >= 72) && this.measurementEpoch !== this._dockEpoch) {
      this.measurementEpoch = this._dockEpoch;
      this.measurementId = (this.measurementId ?? 0) + 1;
    }
    flushNativeDock();
  },

  invalidateNativeDocument() {
    this._dockEpoch = (this._dockEpoch ?? 0) + 1;
    this.nativeDocRev = (this.nativeDocRev ?? 0) + 1;
    this._optimisticWrap = this._optimisticToc = this._lastDockMetaKey = null;
    this._shownDockSnap = this._prevDockSnap = null;
    this._prevDockSnapTimer?.cancel?.();
    this._prevDockSnapTimer = null;
    clearDockCommands(this.nativeSlotId());
    this.clearNativeCommandNotice();
  },

  switchNativeMode(cx) {
    this.invalidateNativeDocument();
    const kind = this.activeNativeKind();
    this._lastNativeKind = kind;
    if (this.file.on) this.syncRemoteNativeStage(cx, kind, { fromSwitch: true });
    this.syncDockSlotFast();
    this.reconcileNativePending(cx, { restart: true });
    cx.notify();
  },

  retryNative(cx) {
    if (!this.actionsEnabled()) return;
    this.invalidateNativeDocument();
    this.syncDockSlotFast();
    this.reconcileNativePending(cx, { restart: true });
    cx.notify();
  },

  setNativeFallback(useGpui, cx) {
    if (!this.canRead()) return;
    const next = Boolean(useGpui);
    if (Boolean(this.nativeGpuiOverride) === next) return;
    this.nativeGpuiOverride = next;
    this.reconcileNativeEngineTransition(cx);
  },

  showsGutterLines() {
    const file = this.file;
    if (!file || !this.gutterOn) return false;
    if (isImage(file.path) || isPdf(file.path) || isRichBinaryFile(file.path) || isMediaPreviewFile(file.path) || this.notebookCandidate) return false;
    if (this.showsPreview() || this.showsStructuredPreview?.()) return false;
    return true;
  },

  syncViewer(cx, reread = false, options = {}) {
    this.claimTab();
    const entry = this.viewerEntry();
    const file = entry?.file;
    if (!file || this.isClosed || this.notebookClosed) return;
    if (this.holdingDisplay(entry)) {
      this.verifyLocalLinkAndRead(cx, navigation({ ...file }, entry, entry.navId), { fromSwitch: true });
      return;
    }
    const changed = Boolean(options.denied) || !this.currentNavigation();
    const needsMdScroll = isMarkdown(file.path) || isDocReaderFile(file.path);
    if (changed || (needsMdScroll && !this.mdScroll)) {
      const scroll = needsMdScroll ? ScrollHandle.new() : null;
      this.mdScroll?.release?.();
      this.mdScroll = scroll;
      if (!changed) cx.notify();
    }
    if (changed || !this.linesScroll) {
      this.linesScroll?.release?.();
      this.linesScroll = VirtualListScrollHandle.new();
    }
    if (changed) {
      const prevNativeDoc = this.nativeDocState?.();
      const prevLogicalId = this.file ? `${this.file.on ?? "local"}:${this.file.path}` : null;
      const wasDatabricks = Boolean(
        isPythonPath(this.file?.path) && (
          prevNativeDoc?.isDatabricks === true ||
          prevNativeDoc?.kind === "notebook" ||
          (prevLogicalId && DATABRICKS_PATH_CACHE.get(prevLogicalId) === true) ||
          this._prevNativeDatabricks === true
        ),
      );
      if (prevNativeDoc?.ready && typeof prevNativeDoc.tocOpen === "boolean") {
        this._lastKnownTocOpen = prevNativeDoc.tocOpen;
      }
      this._prevNativeDatabricks = isPythonPath(file.path) ? wasDatabricks : false;
      this._optimisticToc = null;
      this._optimisticWrap = null;
      stopScrollThumbs(this);
      this.stopFileWatch();
      this.navigation = navigation({ ...file }, entry, entry.navId ?? 0);
      this.sourceAnchor = null;
      this.file = file;
      this.resetNotebook();
      this.resetStructured?.();
      this.resetRich?.();
      this.resetMedia?.();
      this.resetOpenApps?.();
      this.staging = null;
      if (!file.on || !this.activeNativeKind()) this.remoteStage?.reset?.();
      this.codeSelect = new Set();
      this.codeHighlight = new Set();
      this.copiedCode = null;
      this.copyReceipt = null;
      this.copyTimer?.cancel?.();
      this.copyTimer = null;
      this.previewSelection = null;
      this.previewSelections = new Map();
      this.selectedLines = null;
      this.lastLineClickShift = false;
      this.copiedAction = null;
      this.copyActionReceipt = null;
      this.copyActionTimer?.cancel?.();
      this.copyActionTimer = null;
      this.copiedTable = null;
      this.copyTableReceipt = null;
      this.copyTableTimer?.cancel?.();
      this.copyTableTimer = null;
      this.backPrepared = null;
      this.previewImages?.retain([]);
      this.imageViewport?.close?.();
      this.nativeGpuiOverride = false;
      this.nativeNotebookSource = false;
      clearDockCommands(this.nativeSlotId());
      this.clearNativeCommandNotice?.(undefined, { excludeSelf: true });
      const entryOpenRev = Number(this.viewerEntry()?.openRev);
      this.nativeDocRev = Number.isFinite(entryOpenRev) && entryOpenRev > (this.nativeDocRev ?? 0)
        ? entryOpenRev
        : (this.nativeDocRev ?? 0) + 1;
      this.nativeDiskDirty = false;
      this._dockEpoch = (this._dockEpoch ?? 0) + 1;
      this._lastDockMetaKey = null;
      this.clearNativePendingTimer?.();
      this._nativePendingKey = null;
      this._nativeStalled = false;
      this.clearLoadingRevealTimer?.();
      this._loadingRevealKey = null;
      this._loadingRevealed = false;
      this._shownDockSnap = null;
      this._prevDockSnap = null;
      this._prevDockSnapTimer?.cancel?.();
      this._prevDockSnapTimer = null;
      this._lastNativeKind = this.activeNativeKind();
      this._lastEffectiveNative = Boolean(this._lastNativeKind);
      this.nativeGitEpoch = null;
      this.imageViewport = !file.on && isImage(file.path) && this.activeNativeKind() !== "image" ? new ImageViewport(cx) : null;
      if (!this.pdf || notebookFileKey(this.pdf.file) !== notebookFileKey(file) || this.activeNativeKind() === "pdf" ||
          this.pdf.asset || this.pdf.pending || this.pdf.decode || this.pdf.session) {
        this.pdf?.close();
        this.pdf = !file.on && isPdf(file.path) && this.activeNativeKind() !== "pdf" ? new PdfPreview(file, cx) : null;
      }
      this.mermaid?.retire();
      this.diagramGesture = null;
      this.mdReadingBlock = null;
      this.mdPaneWidth = null;
      this.find?.release?.();
      this.find = null;
      this.findRows = null;
      this.text = undefined;
      this.textTruncated = false;
      this.problem = null;
      this.linkVerifySeq = (this.linkVerifySeq ?? 0) + 1;
      this.clearLinkVerifySlowTimer();
      this.linkBlocked = options.denied ?? null;
      if (this.linkBlocked) {
        this.problem = this.linkBlocked;
        this.text = this.lines = this.runs = this.blocks = this.readingParts = null;
        this.linesOf = this.runsFor = this.blocksText = this.partsBlocks = this.warmedParts = undefined;
      }
      this.verifiedLinkGen = sameNavigation(options.verified, entry) ? this.notebookGeneration : -1;
      this.linkVerifyingKey = null;
      this.code?.release();
      this.code = null;
      this.hunks = [];
      this.openHunks = new Set();
      this.openHunksVersion = (this.openHunksVersion ?? 0) + 1;
      this._linesLayoutCache = null;
      this._publishedHeadKey = null;
      this.imagePollCount = 0;
      if (!this.linkBlocked) {
        this.startFileWatch(file, cx);
        this.readFile(cx, { fromSwitch: true });
        this.readHunks(cx);
      }
      this.syncDockSlotFast();
      cx.notify();
    } else if (reread) {
      this.readFile(cx, { forceImages: true, resume: Boolean(options.resume) });
      this.readHunks(cx);
    }
    if (!this.canRead()) return;
    this.reconcileNativeEngineTransition(cx);
    this.reconcileNativePending(cx);
    this.syncViewerFailure(entry);
    this.reconcileNativeCommandNotice?.(cx);
    this.syncOpenApps?.(cx);
    this.consumeNativePendingLink?.(cx);
    if (!this.canRead()) return;
    this.consumeLandingAnchor?.(cx);
    this.syncEditorTheme(cx);
    const vpTheme = palette();
    const vpThemeKey = `${vpTheme.surface}|${vpTheme.border}|${vpTheme.accent}`;
    if (this._viewportThemeKey !== vpThemeKey) {
      this._viewportThemeKey = vpThemeKey;
      this.imageViewport?.notifyCanvas?.(cx);
      this.pdf?.viewport?.notifyCanvas?.(cx);
      this.richSlides?.viewport?.notifyCanvas?.(cx);
      this.media?.notifySelf?.(cx);
    }
    if (this.showsStructuredPreview?.() && typeof this.text === "string" && !(isPythonStructuredFile(this.file?.path) && !this.file?.on)) {
      this.ensureStructuredModel?.();
    }
    this.syncMermaid(cx);
    this.syncFind(cx);
    this.publishHead();
    // Give the destination one frame with its own children before scrolling.
    // Herdr does not retain JS fields written while describing a render.
    const landing = this.viewerEntry()?.landing;
    if (landing && this.file.path === landing.path && (this.file.on ?? null) === landing.on &&
        typeof this.text === "string" && this.showsPreview()) {
      if (this.backPrepared !== landing.token) this.backPrepared = landing.token;
      else {
        const n = this.previewParts().length;
        if (n) this.revealMarkdownBlock(Math.max(0, Math.min(landing.block, n - 1)));
        this.setViewer(this.viewerId, { landing: null });
        this.backPrepared = null;
      }
      cx.notify();
    }
  },

  // Asked on every check, not just when the text changes: a commit clears marks without
  // touching the file. Skipped when git gutter rows aren't rendered (Preview, Editor, etc.).
  readHunks(cx) {
    const file = this.file;
    const nav = this.navigation;
    const epochAtStart = this.nativeDocRev;
    const verification = this.linkVerifySeq;
    const current = () => this.canRead(nav) && epochAtStart === this.nativeDocRev && verification === this.linkVerifySeq;
    const git = args => whenWindowVisible(() => current() && exec("git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      { cwd: nav.approvedRoot ?? file.root, on: file.on }).catch(() => null));
    if (!current()) return;
    const nativeKind = this.activeNativeKind?.();
    if (nativeKind) {
      if (nativeKind !== "code" || !file || file.on || this.diffing) return;
      const generation = this.notebookGeneration;
      const token = {};
      this.diffing = token;
      cx.spawn(async (cx) => {
        const epoch = await viewerRead(this, file, "gitEpoch", async () => {
          const [headRes, stRes] = await Promise.all([
            git(["rev-parse", "HEAD"]),
            git(["status", "--porcelain=v1", "--", file.path]),
          ]);
          const h = (headRes?.stdout ?? "").trim();
          const s = (stRes?.stdout ?? "").trim();
          return `${h}|${s}`;
        });
        if (this.diffing === token) this.diffing = false;
        if (!current() || this.notebookGeneration !== generation) return;
        if (typeof epoch === "string" && epoch !== this.nativeGitEpoch) {
          this.nativeGitEpoch = epoch;
          cx.notify();
        }
      });
      return;
    }
    if (!this.showsGutterLines() || this.settingsLoaded === false || this.diffing) return;
    const generation = this.notebookGeneration;
    const token = {};
    this.diffing = token;
    cx.spawn(async (cx) => {
      const marks = await viewerRead(this, file, "hunks", async () => {
        const status = await git(["status", "--porcelain=v1", "--", file.path]);
        if (status?.code !== 0 || !status.stdout.trim()) return [];
        if (status.stdout.startsWith("??")) return [{ line: 0, count: Infinity, kind: "added", oldStart: 0, old: [] }];
        const diff = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", file.path]);
        return diff?.code === 0 ? parseHunks(diff.stdout) : [];
      });
      if (this.diffing === token) this.diffing = false;
      if (
        this.notebookGeneration !== generation ||
        !current() ||
        this.notebookCandidate ||
        notebookFileKey(this.file) !== notebookFileKey(file)
      ) return;
      if (JSON.stringify(marks) !== JSON.stringify(this.hunks)) {
        this.hunks = marks;
        cx.notify();
      }
    });
  },

  suspendDockCommands(suspended) {
    const id = this.nativeSlotId();
    const slot = shared(DOCK_SLOTS_KEY)?.[id];
    if (!slot || Boolean(slot.commandsSuspended) === suspended) return;
    if (suspended && !slot.command && !slot.commands?.length) return;
    rememberDockSlot(id, { commandsSuspended: suspended });
    if (!suspended) flushNativeDock();
  },

  syncRemoteNativeStage(cx, kind, options = {}) {
    const file = this.file;
    const nav = this.navigation;
    if (!this.canRead(nav) || !file.on || !kind || kind === "m0-probe" || checking()) return;
    const stage = (this.remoteStage ??= new RemoteStageController());
    const key = remoteStageKey(file, kind);
    if (options.poll && this.staging?.key === key) return;
    const op = this.staging = { key };
    const current = () => this.staging === op && this.remoteStage === stage && this.canRead(nav) &&
      this.activeNativeKind() === kind && remoteStageKey(this.file, kind) === key;
    if (options.fromSwitch || !this.isDockActive()) clearDockCommands(this.nativeSlotId());
    else this.suspendDockCommands(true);
    cx.spawn(async (taskCx) => {
      if (!current()) return;
      const transfer = stage.sync(file, kind, { poll: Boolean(options.poll), current, confined: nav.fromLink });
      const generation = stage.gen;
      const res = await transfer;
      if (!current() || stage.gen !== generation) return;
      this.staging = null;
      if (res?.changed && !options.fromSwitch) this.invalidateNativeDocument();
      this.stagedNavigation = !stage.error && stage.stagedKey === key ? nav : null;
      if (!res?.unchanged || options.fromSwitch) this.syncDockSlotFast();
      if (res?.unchanged) this.suspendDockCommands(false);
      this.reconcileNativePending(taskCx);
      this.syncViewerFailure();
      taskCx.notify();
    });
  },

  isDockActive() {
    const kind = this.activeNativeKind();
    if (!kind || !this.canRead()) return false;
    if (!this.file.on || kind === "m0-probe") return true;
    const stage = this.remoteStage;
    return Boolean(this.stagedNavigation === this.navigation && !stage?.error && stage?.stagedPath &&
      stage.stagedKey === remoteStageKey(this.file, kind) && parentOf(stage.stagedPath) === stage.dirPath);
  },

  isUnverifiedLocalLink() {
    if (!this.file || this.file.on) return false;
    if (this.isClosed || this.notebookClosed) return true;
    const entry = this.viewerEntry();
    if (!this.linkVerifyingKey && !this.navigation?.fromLink && !entry?.fromLink && !this.fromLink && !this.file?.fromLink) return false;
    return !this.canRead();
  },

  verifyLocalLinkAndRead(cx, request, options = {}) {
    const { file } = request;
    const key = JSON.stringify([request.navId, notebookFileKey(file), request.approvedRoot, this.notebookGeneration]);
    if (this.linkVerifyingKey === key) {
      if (options.forceImages) this.linkRefreshQueued = true;
      return;
    }
    const source = this.navigation;
    const generation = this.notebookGeneration;
    const seq = this.linkVerifySeq = (this.linkVerifySeq ?? 0) + 1;
    const current = () => !this.isClosed && !this.notebookClosed && this.linkVerifySeq === seq &&
      generation === this.notebookGeneration && source === this.navigation && sameNavigation(request, this.viewerEntry()) &&
      (this.currentNavigation(source) || this.holdingDisplay());
    this.linkVerifyingKey = key;
    this.linkRefreshQueued = false;
    this.reading = this.diffing = false;
    this.stopFileWatch();
    if (this.currentNavigation(source) && this.verifiedLinkGen === generation) this.suspendDockCommands(true);
    else clearDockCommands(this.nativeSlotId());
    this.clearNativePendingTimer();
    this.clearLinkVerifySlowTimer();
    if (this.holdingDisplay()) {
      // Retire the previous frame's Open In chooser before the next repaint.
      this._selectGen = (this._selectGen ?? 0) + 1;
      if (typeof cx?.timer?.after === "function") {
        this.linkVerifySlowTimer = cx.timer.after(250, (slowCx) => {
          if (!current() || !this.holdingDisplay()) return;
          this.linkVerifySlow = true;
          slowCx.notify();
        });
      }
    }
    cx.spawn(async (nextCx) => {
      if (!current()) return;
      const { approvedRoot, error } = await verifyLinkedPath(file.path, request.approvedRoot ?? file.root, request.approvedRoot);
      if (!current()) return;
      this.clearLinkVerifySlowTimer();
      const replacing = this.holdingDisplay();
      const first = this.verifiedLinkGen !== this.notebookGeneration;
      this.linkVerifyingKey = null;
      if (replacing || first) {
        const entry = this.viewerEntry();
        const rename = entry.renameOnApproval || (entry.previous && !this.sameFile(entry.previous.file, file));
        this.setViewer(this.viewerId, {
          previous: null, approvedRoot: approvedRoot ?? request.approvedRoot, renameOnApproval: !approvedRoot && Boolean(rename),
        });
        if (approvedRoot && rename && entry.tab && entry.preview && this.ownsTab(entry))
          run("tab.rename", { id: entry.tab, name: baseName(file.path) });
      }
      if (replacing || !approvedRoot) {
        this.syncViewer(nextCx, false, approvedRoot ? { verified: this.viewerEntry() } : { denied: error });
        return;
      }
      this.navigation.approvedRoot = approvedRoot;
      this.verifiedLinkGen = this.notebookGeneration;
      this.linkBlocked = this.problem = null;
      this.startFileWatch(file, nextCx);
      this.readFile(nextCx, { ...options, linkVerified: true, forceImages: options.forceImages || this.linkRefreshQueued });
      this.readHunks(nextCx);
      this.suspendDockCommands(false);
      if (first || this.linkRefreshQueued || options.forceImages) {
        this.syncDockSlotFast();
        this.publishHead();
      }
      nextCx.notify();
    });
  },

  // Only a real change touches the view, so the place you're reading stays put.
  readFile(cx, options = {}) {
    const nav = this.navigation;
    if (!this.currentNavigation(nav) || this.linkBlocked) return;
    const file = this.file;
    if (nav.fromLink && !file.on && !options.linkVerified &&
        (options.poll || options.forceImages || !this.canRead(nav))) {
      return this.verifyLocalLinkAndRead(cx, nav, options);
    }
    if (!this.canRead(nav)) return;
    const nativeKind = this.activeNativeKind?.();
    if (
      nativeKind === "pdf" ||
      nativeKind === "media" ||
      nativeKind === "quicklook" ||
      nativeKind === "markdown" ||
      nativeKind === "image" ||
      nativeKind === "notebook" ||
      nativeKind === "code" ||
      nativeKind === "table" ||
      nativeKind === "tree" ||
      nativeKind === "archive"
    ) {
      if (file?.on) {
        this.syncRemoteNativeStage(cx, nativeKind, options);
        return;
      }
      const isCleanResume = Boolean(options?.resume) && !this.nativeDiskDirty;
      const skipRevBump = Boolean(options?.fromSwitch) || Boolean(options?.poll && !options?.forceImages) || isCleanResume;
      if (!skipRevBump) {
        this.nativeDiskDirty = false;
        this.invalidateNativeDocument();
        this.syncDockSlotFast();
        cx?.notify?.();
      } else if (isCleanResume) {
        flushNativeDock?.();
      }
      return;
    }
    if (canReadNotebook(file)) return this.readNotebook(cx, options);
    if (file && isImage(file.path)) return this.readImage(cx);
    if (file && isPdf(file.path)) return this.pdf?.refresh(cx);
    if (file && isMediaPreviewFile(file.path)) return this.readMedia?.(cx);
    if (file && isRichBinaryFile(file.path)) return this.readRichFile?.(cx);
    if (file && isPythonStructuredFile(file.path) && !file.on) {
      this.readStructuredPython?.(cx);
    }
    if (!file || this.reading) return;
    const verification = this.linkVerifySeq;
    const isLocalPlist = /\.plist$/i.test(file.path) && !file.on;
    const generation = this.notebookGeneration;
    const token = {};
    this.reading = token;
    cx.spawn(async (cx) => {
      let shown;
      let truncated = false;
      try {
        if (!this.canRead(nav) || verification !== this.linkVerifySeq) return;
        const read = () => readTextFile(file.path, { on: file.on });
        const raw = await (nav.fromLink ? read() : viewerRead(this, file, "text", read));
        shown = viewable(raw);
        truncated = typeof raw === "string" && typeof shown.text === "string" && shown.text !== raw;
      } catch {
        shown = { problem: "This file can't be shown: it's too large, or can't be read." };
      }
      if (this.reading === token) this.reading = false;
      if (verification !== this.linkVerifySeq) return;
      if (
        this.notebookGeneration !== generation ||
        !this.canRead(nav) ||
        notebookFileKey(this.file) !== notebookFileKey(file)
      ) return;
      if (isLocalPlist) {
        if (shown.problem) {
          if (typeof this.structuredCodeText === "string" || this.structuredReading) return;
          if (this.structuredError) shown = { problem: this.structuredError };
        } else {
          this.structuredCodeText = null;
        }
      }
      // An unchanged file costs nothing: pictures still re-check (their own
      // refresh notifies independently), but text, editor and notify stay put.
      const changed = shown.problem
        ? shown.problem !== this.problem || this.text !== undefined
        : shown.text !== this.text || truncated !== Boolean(this.textTruncated) || Boolean(this.problem);
      if (!changed) {
        if (options?.poll && !options?.forceImages) {
          this.imagePollCount = (this.imagePollCount ?? 0) + 1;
          this.readMarkdownImages(cx, { pendingOnly: this.imagePollCount % 3 !== 0 });
        } else {
          this.readMarkdownImages(cx);
        }
        return;
      }
      this.clearPreviewSelections();
      this.selectedLines = null;
      this.lastLineClickShift = false;
      if (shown.problem) {
        this.problem = shown.problem;
        this.text = undefined;
        this.textTruncated = false;
        this.code?.release();
        this.code = null;
      } else {
        this.problem = null;
        this.text = shown.text;
        this.backPrepared = this.viewerEntry()?.landing?.token ?? null;
        this.textTruncated = truncated;
        if (!this.gutterOn) {
          if (this.code) this.code.set_value(shown.text);
          else this.code = this.newCode(file, shown.text);
        }
        if (this.isStructuredCandidate?.() && !(isPythonStructuredFile(file.path) && !file.on)) {
          this.ensureStructuredModel?.();
        }
      }
      this.syncViewerFailure();
      this.readMarkdownImages(cx);
      cx.notify();
    });
  },

  editorSyntax() {
    const t = palette();
    return {
      keyword: t.ansi5,
      string: t.ansi2,
      comment: t.dim,
      function: t.ansi4,
      type: t.ansi3,
      number: t.ansi1,
      constant: t.ansi6,
      boolean: t.ansi6,
      operator: t.ansi6,
      "string.escape": t.ansi6,
    };
  },

  editorStyleKey() {
    const t = palette();
    return `${t.ansi1}|${t.ansi2}|${t.ansi3}|${t.ansi4}|${t.ansi5}|${t.ansi6}|${t.dim}|${codeFont()}|${codeSize()}`;
  },

  newCode(file, value, language) {
    const syntax = this.editorSyntax();
    const lang = language ?? languageOf(file.path);
    const code = EditorState.new({
      language: lang,
      readonly: true,
      value,
      font_family: codeFont(),
      font_size: codeSize(),
      syntax,
    });
    const style = { key: this.editorStyleKey(), language: lang, focused: false };
    (this.editorStyles ??= new WeakMap()).set(code, style);
    code.on("focus", () => { style.focused = true; });
    code.on("blur", () => { style.focused = false; });
    return code;
  },

  // Editor syntax is fixed at creation. Refresh from retained text in the
  // existing follow timer, never allocate native state while rendering.
  // Selection/focus survive; Herdr exposes no editor scroll-position API.
  syncEditorTheme(cx) {
    if (!this.code && !this.notebookSourceCode) return;
    const key = this.editorStyleKey();
    for (const slot of ["code", "notebookSourceCode"]) {
      const previous = this[slot];
      const style = previous && this.editorStyles?.get(previous);
      if (!style || style.key === key) continue;
      const selection = previous.selected_range();
      const focused = style.focused;
      const next = this.newCode(this.file, previous.value(), style.language);
      next.set_selected_range(selection);
      this[slot] = next;
      previous.release();
      if (focused) next.focus();
      cx.notify();
    }
  },

  // What the pane's header row says, the same row a diff uses: file and folder.
  // The italic tab title already indicates a reusable preview tab; repeating "Preview"
  // here collides with Markdown/structured [Preview | Code] mode toggles.
  viewerHead() {
    const file = this.file ?? this.viewerEntry()?.file ?? this.viewerFile;
    if (!file) return null;
    const name = baseName(file.path);
    const relative = typeof file.root === "string" && file.root && file.path.startsWith(file.root + "/")
      ? file.path.slice(file.root.length + 1) : "";
    const folder = relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
    const picture = fileIcon(this.fileIcons, file.path, { light: isLight(palette().surface) });
    return {
      title: name,
      detail: folder,
      // color: a full-colour picture, which Better Changes' pane header draws untinted.
      ...(picture ? { icon: picture, color: true } : { icon: "mods/echo-files/icons/file.svg" }),
    };
  },

  claimedDockPanes(dockSlotId = this.nativeSlotId()) {
    return new Set([
      ...Object.entries(viewerEntries())
        .filter(([id]) => id !== this.viewerId)
        .map(([, e]) => e?.pane)
        .filter(Boolean),
      ...Object.entries(shared("echo-files.dock-slots") ?? {})
        .filter(([id]) => id !== dockSlotId)
        .map(([, s]) => s?.pane)
        .filter(Boolean),
    ]);
  },

  publishHead() {
    const entry = this.viewerEntry();
    const claimed = this.claimedDockPanes();
    const validFallback =
      this.fallbackDockPane &&
      !(entry?.companion && (entry?.priorPanes ?? []).includes(this.fallbackDockPane)) &&
      !claimed.has(this.fallbackDockPane) &&
      panes().some((p) => p.pane === this.fallbackDockPane && p.mod === "echo-files" && (!entry?.tab || p.tab === entry.tab))
        ? this.fallbackDockPane
        : null;
    if (this.fallbackDockPane && !validFallback) this.fallbackDockPane = null;
    // Bound pane, or the tab's only unclaimed Files pane, or a validated companion split pane.
    const pane = this.ownedPane(entry) ?? validFallback ?? null;
    const file = this.file;
    if (!pane || !file) return;
    const light = isLight(palette().surface);
    const heads = shared("echo.pane-heads") ?? {};
    const fastKey = `${pane}\0${file.path}\0${file.root ?? ""}\0${Boolean(entry?.preview)}\0${light}\0${this.fileIcons === null ? "n" : typeof this.fileIcons}`;
    if (this._publishedHeadKey === fastKey && this._publishedIconsRef === this.fileIcons && heads[pane]) return;
    const head = this.viewerHead();
    if (!head) return;
    this._publishedHeadKey = fastKey;
    this._publishedIconsRef = this.fileIcons;
    const prev = heads[pane];
    if (!prev || prev.title !== head.title || prev.detail !== head.detail || prev.icon !== head.icon || prev.color !== head.color)
      setShared("echo.pane-heads", { ...heads, [pane]: head });
  },

  viewerPaneCount() {
    const entry = this.viewerEntry();
    const tab = entry?.tab;
    return tab ? panes().filter(pane => pane.tab === tab).length : 0;
  },

  headerShowsTitle(panesInTab = this.viewerPaneCount()) {
    const mod = previewFrame(panesInTab).header?.content.mod;
    return mod === "echo-pane" || mod === "echo-git";
  },

  // The file as rows, the way Better Changes draws a diff. Herdr's editor can't mark a line,
  // and marks laid over it slid as it scrolled, but here a line's colour is part of its row.
  linesView() {
    const t = palette();
    const cs = codeSize();
    const height = Math.round(cs * 1.6);
    const lines = this.fileLines();
    const runs = this.lineRuns(lines);
    const hunks = this.hunks ?? [];
    const openVer = this.openHunksVersion ?? 0;
    const openSize = this.openHunks?.size ?? 0;
    let layoutCache = this._linesLayoutCache;
    if (
      !layoutCache ||
      layoutCache.lines !== lines ||
      layoutCache.hunks !== hunks ||
      layoutCache.openHunks !== this.openHunks ||
      layoutCache.openVer !== openVer ||
      layoutCache.openSize !== openSize ||
      layoutCache.height !== height
    ) {
      const rows = buildRows(lines, hunks, this.openHunks);
      const sized = rows.some((row) => row.type === "removed")
        ? rows.map((row) => (row.type === "removed" ? REMOVED_ROW : height))
        : height;
      let widest = 0;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > widest) widest = lines[i].length;
      }
      layoutCache = { lines, hunks, openHunks: this.openHunks, openVer, openSize, height, rows, sized, widest };
      this._linesLayoutCache = layoutCache;
    }
    const { rows, sized, widest } = layoutCache;
    this.findRows = rows;
    // A find hit that arrived before this list existed scrolls once it does.
    const d = this.find?.open ? this.findDetail() : null;
    this.findLineMark = d && { line: d.line, lo: d.dStart, hi: d.dEnd };
    const rowCtx = { t, syntax: syntaxColors(t), light: isLight(t.surface), rh: height, cs };
    const listId = `viewer-lines-${this.viewerId}-${this.file.path}`;
    const linesHandle = this.find?.open ? this.find.gutter : this.linesScroll;
    const list = v_virtual_list(
      listId,
      rows.length,
      sized,
      (i) => rows[i].key,
      (range) => rows.slice(range.start, range.end).map((row) => this.fileRow(row, runs, rowCtx)),
    )
      // A handler per list, not per row: Herdr's virtual lists allow no handlers in a row.
      .on_item_click((key, cx) => this.clickFileRow(rows.find((row) => row.key === key), cx))
      // Find drives the list through its own handle while searching; otherwise track for pill thumb metrics.
      .when(Boolean(linesHandle), (el) => el.track_scroll(linesHandle))
      .size_full();
    const st = this.find;
    const align = d?.dStart !== undefined;
    const prefix = align ? lines[d.line - 1]?.slice(0, d.dStart) ?? "" : "";
    // Measure the prefix using the same native font as the row, rather than
    // guessing a pixel per column for long JSON strings, tabs or wide glyphs.
    const prefixWidth = st?.prefix === prefix ? st.prefixWidth : 0;
    return div()
      .id("viewer-lines")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .relative()
      .on_mouse_down("left", (e) => {
        if (!this.isClosed && !this.notebookClosed) {
          this.lastLineClickShift = Boolean(e?.modifiers?.shift);
          this.findFocus?.focus?.();
        }
      })
      .on_scroll_wheel((_e, cx) => {
        if (!this.isClosed && !this.notebookClosed) trackScrollThumb(this, listId, linesHandle, cx);
      })
      .on_size_change((_size, cx) => {
        if (this.isClosed || this.notebookClosed) return;
        if (this.find === st && st?.open && st.pendingRow != null) {
          const target = st.pendingRow;
          st.pendingRow = null;
          const row = this.findRows?.findIndex((r) => r.type === "line" && r.number === target) ?? -1;
          if (row >= 0) st.gutter.scroll_to_item(row, "center");
        }
      })
      .font_family(codeFont())
      .text_size(cs)
      .child(
        div()
          .id("viewer-x")
          .size_full()
          .relative()
          .overflow_x_scrollbar()
          .when(align, (el) => el.track_scroll(st.horizontal))
          .child(
            div()
              .w_full()
              .min_w(Math.max(300, (widest * CHAR_WIDTH + LINE_COLUMNS) * cs))
              .h_full()
              .child(list),
          )
          .when(align, (el) => el
            .child(div().absolute().top(0).left(3 + cs * 3.5 + prefixWidth)
              .w(Math.min(160, Math.max(48, (d.dEnd - d.dStart + 3) * cs * CHAR_WIDTH))).h(1))
            .child(div().id(`find-prefix-${this.viewerId}-${d.start}`).absolute().top(0).left(0)
              .h(1).opacity(0).whitespace_nowrap().child(prefix)
              .on_size_change(({ width }, cx) => {
                if (this.isClosed || this.notebookClosed) return;
                if (this.find !== st || !st.open || st.detail !== d) return;
                const logical = width / safeZoom();
                if (!Number.isFinite(logical) || logical < 0) return;
                if (st.prefix === prefix && st.prefixWidth === logical) return;
                st.prefix = prefix;
                st.prefixWidth = logical;
                st.horizontal.scroll_to_item(1);
                cx.notify();
              }))),
      )
      .child(pillScrollbar(Scrollbar.vertical(listId), {
        id: listId, handle: linesHandle, t,
        top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
      }));
  },

  // Only a change that replaced something has anything to open.
  toggleChange(row, cx) {
    if (this.isClosed || this.notebookClosed) return;
    if (!row?.hunk?.old.length) return;
    const key = hunkKey(row.hunk);
    if (!this.openHunks.delete(key)) this.openHunks.add(key);
    this.openHunksVersion = (this.openHunksVersion ?? 0) + 1;
    cx.notify();
  },

  clickFileRow(row, cx) {
    if (this.isClosed || this.notebookClosed || !row) return;
    const shift = Boolean(this.lastLineClickShift);
    this.lastLineClickShift = false;
    if (row.hunk?.old.length && !shift) return this.toggleChange(row, cx);
    if (row.type !== "line") return;
    if (shift && this.selectedLines?.anchor) {
      this.selectedLines = {
        anchor: this.selectedLines.anchor,
        start: Math.min(this.selectedLines.anchor, row.number),
        end: Math.max(this.selectedLines.anchor, row.number),
      };
    } else if (this.selectedLines && this.selectedLines.start === row.number && this.selectedLines.end === row.number) {
      this.selectedLines = null;
    } else {
      this.selectedLines = { anchor: row.number, start: row.number, end: row.number };
    }
    cx.notify();
  },

  // Split once per version of the text: visible gutter rows are redrawn on scroll.
  fileLines() {
    if (!Array.isArray(this.lines) || this.linesOf !== this.text) {
      this.linesOf = this.text;
      this.lines = fileLinesOf(this.text ?? "");
    }
    return this.lines;
  },

  // Coloured once per version too, top to bottom, so a comment or string opened on one
  // line is still one on the next. A huge file, or one the lexer fails on, gets no runs
  // here: its rows are coloured one at a time as they're drawn (`rowRuns`). The runs are
  // kept only once they're complete, so a row never shows another file's text.
  lineRuns(lines) {
    // Keyed on the path too: two files with the same text share `lines`, not a language.
    if (this.runsFor !== lines || this.runsPath !== this.file.path) {
      let runs = null;
      if (lines.length <= WHOLE_FILE_LINES) {
        try {
          runs = highlightLines(lines, lexerLanguage(this.file.path));
        } catch {}
      }
      this.runs = runs;
      this.runsFor = lines;
      this.runsPath = this.file.path;
    }
    return this.runs;
  },

  // One row's runs: from the whole-file pass when there is one, else that line on its own.
  rowRuns(row, lineRuns) {
    const runs = lineRuns?.[row.number - 1];
    if (runs) return runs;
    try {
      return tokenizeLine(row.text, lexerLanguage(this.file.path)).runs;
    } catch {
      return [{ text: row.text, kind: null }];
    }
  },

  fileRow(row, lineRuns, ctx = null) {
    const t = ctx?.t ?? palette();
    if (row.type === "removed")
      return h_flex()
        .id(`viewer-${row.key}`)
        .h(REMOVED_ROW)
        .w_full()
        .items_center()
        .cursor_pointer()
        .child(div().h(2).w_full().bg(t.ansi1));
    const old = row.type === "old";
    const open = row.hunk && this.openHunks.has(hunkKey(row.hunk));
    // A line whose old version is showing reads as what replaced it.
    const color = old
      ? t.ansi1
      : row.hunk
        ? { added: t.ansi2, changed: open ? t.ansi2 : t.ansi3 }[row.hunk.kind]
        : null;
    const SYNTAX = ctx?.syntax ?? syntaxColors(t);
    const light = ctx?.light ?? isLight(t.surface);
    const rh = ctx?.rh ?? rowHeight();
    const cs = ctx?.cs ?? codeSize();
    const mark = this.findLineMark;
    let runs = old ? [{ text: row.text, kind: "old" }] : this.rowRuns(row, lineRuns);
    // The active find hit is marked inside its own line, even mid-token;
    // same-line duplicates stay untouched.
    if (row.type === "line" && mark?.line === row.number) runs = splitFindRuns(runs, mark.lo, mark.hi);
    const lineSelected = row.type === "line" && Boolean(this.selectedLines && row.number >= this.selectedLines.start && row.number <= this.selectedLines.end);
    return h_flex()
      .id(`viewer-${row.key}`)
      .h(rh)
      .w_full()
      .items_center()
      .when(lineSelected, (el) => el.bg(t.selected))
      .when(!lineSelected && Boolean(color), (el) => el.bg(`${color?.slice(0, 7)}26`))
      .when(Boolean(row.hunk?.old.length), (el) => el.cursor_pointer())
      .child(
        div()
          .id(color && !old ? `viewer-mark-${row.number - 1}` : `viewer-bar-${row.key}`)
          .w(3)
          .h_full()
          .flex_none()
          .when(Boolean(color), (el) => el.bg(color)),
      )
      .child(
        div()
          .w(cs * 3.5)
          .pr(cs)
          .flex_none()
          .text_right()
          .text_color(t.dim)
          .child(String(row.number)),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .whitespace_nowrap()
          .children(
            runs.map((run) =>
              run.findActive
                ? div()
                    .flex_none()
                    .whitespace_nowrap()
                    .bg(light ? "#ffe4a0" : "#76551f")
                    .underline()
                    .text_color(light ? "#352408" : "#f6e7c8")
                    .child(run.text || " ")
                : div()
                    .flex_none()
                    .whitespace_nowrap()
                    .text_color(run.kind === "old" ? t.ansi1 : (SYNTAX[run.kind] ?? t.foreground))
                    .child(run.text || " "),
            ),
          ),
      );
  },

  // Herdr only loads images from under its own folder, so the file is shown through a
  // copy the viewer's PreviewImages makes in the cache. A changed source gets a fresh
  // name, which is what puts the new bytes on screen.
  readImage(cx) {
    const file = this.file;
    if (!file || file.on || !isImage(file.path)) return;
    if (this.isUnverifiedLocalLink()) return this.readFile(cx);
    this.refreshPicture(file.path, file, cx);
  },

  // One cache read per source at a time; only an actual change repaints.
  refreshPicture(path, file, cx, options = {}) {
    const nav = this.navigation;
    const cache = this.previewImages;
    if (!this.canRead(nav) || !cache || cache.busy(path)) return;
    const verification = this.linkVerifySeq;
    const current = () => this.canRead(nav) && this.linkVerifySeq === verification &&
      notebookFileKey(file) === notebookFileKey(nav.file);
    cx.spawn(async (cx) => {
      if (!current()) return;
      if (nav.fromLink && path !== file.path) {
        const { approvedRoot } = await verifyLinkedPath(path, nav.approvedRoot, nav.approvedRoot);
        if (!approvedRoot || !current()) return;
      }
      const changed = await cache.read(path, options);
      if (!current()) return;
      if (changed) {
        if (this.imageViewport && this.file?.path === path) {
          this.imageViewport.setContent(cache.state(path), null, cx);
        }
        cx.notify();
      }
    });
  },

  // Another machine's file isn't on this one to load.
  imageView(renderLoading = null) {
    const t = palette();
    if (this.file.on) {
      return PreviewNotice({
        id: "image-notice",
        tone: "caution",
        title: "Local Files Only",
        body: "Images on another machine can't be shown here.",
      }, t);
    }
    if (this.problem) {
      return PreviewNotice({
        id: "image-notice",
        tone: "error",
        title: "Unable to Preview Image",
        body: this.problem,
      }, t);
    }
    const shown = this.previewImages?.state(this.file.path);
    if (shown === false) {
      return PreviewNotice({
        id: "image-notice",
        tone: "error",
        title: "Image Unavailable",
        body: "This file is no longer available.",
      }, t);
    }
    if (!shown) {
      return typeof renderLoading === "function"
        ? renderLoading(`image:${notebookFileKey(this.file)}:${this.notebookGeneration ?? 0}`, "Loading…")
        : PreviewLoading("Loading…", t);
    }
    return h_flex()
      .id("viewer-image")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .p(16)
      .child(this.imageViewport.render(shown));
  },

  // One raster page at a time: the helper renders it into the cache, and the
  // shared viewport gives it the same zoom/pan/double-click-fit as a picture.
  pdfView() {
    const t = palette();
    const look = glassLook(t);
    const light = isLight(t.surface);
    const pdf = this.pdf;
    if (!pdf) {
      return PreviewNotice({
        id: "pdf-notice",
        tone: "caution",
        title: "Local Files Only",
        body: "PDF previews are available for local files only.",
      }, t);
    }
    const bar = h_flex()
      .id("pdf-bar")
      .flex_none()
      .min_h(34)
      .px(12)
      .py(4)
      .gap(6)
      .flex_wrap()
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .text_size(TEXT.small)
      .child(
        TextButton({
          id: "pdf-pages-toggle",
          label: "Pages",
          active: pdf.pages.open,
          disabled: !pdf.total || Boolean(pdf.error),
          onClick: (cx) => pdf.pages.toggle(cx),
        }),
      )
      .child(
        TextButton({
          id: "pdf-prev",
          label: "Previous",
          disabled: pdf.busy() || Boolean(pdf.error) || pdf.page <= 1,
          onClick: (cx) => {
            this.clearPreviewSelections?.();
            pdf.go(pdf.page - 1, cx);
          },
        }),
      )
      .child(
        div()
          .flex_none()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(pdf.error ? "PDF" : pdf.asset && pdf.shown > 0 ? `Page ${pdf.shown} of ${pdf.total}` : "Loading…"),
      )
      .child(
        TextButton({
          id: "pdf-next",
          label: "Next",
          disabled: pdf.busy() || Boolean(pdf.error) || pdf.total <= 0 || pdf.page >= pdf.total,
          onClick: (cx) => {
            this.clearPreviewSelections?.();
            pdf.go(pdf.page + 1, cx);
          },
        }),
      )
      .child(
        TextButton({
          id: "pdf-text-toggle",
          label: pdf.textMode ? "Page" : "Select text",
          active: pdf.textMode,
          disabled: Boolean(pdf.error) || !pdf.asset,
          onClick: (cx) => {
            this.clearPreviewSelections?.();
            pdf.toggleTextMode(cx);
          },
        }),
      )
      .child(
        TextButton({
          id: "pdf-copy-page",
          label: pdf.copiedPage ?? (pdf.copyingText ? "Copying…" : "Copy Page"),
          disabled: pdf.copyingText || Boolean(pdf.error) || !pdf.asset,
          onClick: (cx) => pdf.copyPageText(cx),
        }),
      )
      .when(pdf.waitingHint && pdf.asset && pdf.shown !== pdf.page && !pdf.error, (el) =>
        el.child(
          div()
            .id("pdf-turn-status")
            .min_w(0)
            .truncate()
            .text_color(t.muted)
            .child(`Loading page ${pdf.page}…`),
        ),
      );
    let body;
    if (pdf.error) {
      const locked = /password/i.test(pdf.error);
      body = PreviewNotice(
        {
          id: "pdf-notice",
          tone: locked ? "caution" : "error",
          title: locked ? "Password-Protected PDF" : "Unable to Preview PDF",
          body: pdf.error,
          hint: "Right-click the file in the sidebar for more choices.",
          actions: [
            { id: "pdf-retry", label: "Retry", primary: true, onClick: (cx) => (this.isUnverifiedLocalLink() ? this.readFile(cx) : pdf.retry(cx)) },
          ],
        },
        t,
      );
    } else if (pdf.textMode) {
      const activePage = pdf.shown > 0 ? pdf.shown : pdf.page;
      const scrollId = `pdf-text-scroll-${this.viewerId}`;
      const selKey = `pdf-text-${this.viewerId}-${activePage}`;
      const extracted = pdf.textCache.has(activePage) ? pdf.textCache.get(activePage) : null;
      let inner;
      if (pdf.textError) {
        inner = Message(pdf.textError);
      } else if (pdf.loadingText && extracted === null) {
        inner = Message("Extracting page text…");
      } else if (!extracted) {
        inner = Message("No selectable text on this page.");
      } else {
        inner = SelectableText(selKey, extracted)
          .font_family(codeFont())
          .text_size(13)
          .text_color(t.foreground)
          .on_selection_change((sel, cx) => this.handlePreviewSelection(selKey, sel, cx));
      }
      body = div()
        .id("viewer-pdf-text")
        .relative()
        .flex_1()
        .min_w(0)
        .min_h(0)
        .on_mouse_down("left", () => this.focusViewerForCopy?.())
        .on_scroll_wheel((_e, cx) => {
          if (!this.isClosed && !this.notebookClosed && !pdf.closed) trackScrollThumb(pdf, scrollId, pdf.textScroll, cx);
        })
        .child(
          v_flex()
            .id(scrollId)
            .size_full()
            .overflow_y_scroll()
            .when(Boolean(pdf.textScroll), (el) => el.track_scroll(pdf.textScroll))
            .px(24)
            .py(18)
            .child(inner),
        )
        .child(pillScrollbar(Scrollbar.vertical(scrollId), {
          id: scrollId, handle: pdf.textScroll, t,
          top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: pdf,
        }));
    } else {
      // One persistent canvas: the same node holds the keyboard focus across
      // page loads, so scroll and arrow paging survive the render gap. The
      // last raster keeps painting through a turn — the placeholder is only
      // for a first open or an invalidated source, not a normal page miss.
      // A staged raster gets an invisible 1 px probe instead: the host only
      // reports a decoded image's real size, and only that positive report
      // lets finishDecode swap it in — an undecoded PNG never blanks a page.
      const candidate = pdf.decode;
      const pageBorder = look.contrast ? t.border : (light ? "#00000026" : "#ffffff22");
      body = h_flex()
        .id("viewer-pdf")
        .relative()
        .h_full()
        .flex_1()
        .min_w(0)
        .min_h(0)
        .p(16)
        .when(light, (el) => el.bg(look.contrast ? t.raised : "#f1f3f7"))
        .child(
          pdf.viewport.render(
            pdf.asset,
            PreviewLoading("Rendering page…", t, { id: "viewer-pdf-loading", opaque: false }),
            { pageBorder, intrinsicSize: pdf.assetSize },
          ),
        )
        .when(candidate, (el) =>
          el.child(
            div()
              .id("pdf-decode")
              .absolute()
              .top(0)
              .left(0)
              .size(1)
              .opacity(0)
              .overflow_hidden()
              .child(
                div()
                  .absolute()
                  .top(0)
                  .left(0)
                  .id(`pdf-decode-${candidate.asset}`)
                  .on_size_change((size, c) => pdf.finishDecode(candidate, size, c))
                  .child(image(candidate.asset)),
              ),
          ),
        );
    }
    const pdfRail = pdf.pages.renderRail(t);
    return v_flex()
      .id("pdf-reader")
      .flex_1()
      .min_w(0)
      .min_h(0)
      .on_size_change(({ width }, cx) => pdf.pages.measure(width / safeZoom(), cx))
      .when(!pdf.error, (el) => el.child(bar))
      .child(
        h_flex()
          .items_stretch()
          .flex_1()
          .min_w(0)
          .min_h(0)
          .when(!pdf.error && Boolean(pdfRail), (el) => el.child(pdfRail))
          .child(body),
      );
  },

  // Preview or Code, chosen per tab and kept in the registry, else the setting.
  markdownView() {
    return this.viewerEntry()?.markdown ?? this.markdownDefault ?? "preview";
  },

  showsPreview() {
    return Boolean(this.file && isMarkdown(this.file.path)) && this.markdownView() === "preview";
  },

  // Split once per version of the file, like the code view's lines: the
  // path and text compare as references, so an unchanged poll is free.
  previewBlocks() {
    const path = this.file.path, text = this.text;
    if (path !== this.blocksPath || text !== this.blocksText) {
      this.blocksPath = path;
      this.blocksText = text;
      this.blocks = markdownBlocks(text ?? "", parentOf(path));
    }
    return this.blocks;
  },

  // The children the preview mounts and the parts Find searches: one array for
  // both, memoized on the blocks array, so render, Back and search can never
  // disagree about what child index a piece of Markdown lives at.
  previewParts(blocks = this.previewBlocks()) {
    if (blocks !== this.partsBlocks) {
      const parts = [];
      for (const b of blocks) {
        if (b.type === "text") {
          for (const text of chunkBlockText(b.text)) parts.push({ type: "text", text, prose: inertImages(text) });
        } else if (b.type === "table" || b.type === "alert") parts.push({ ...b, prose: inertImages(b.text) });
        else parts.push(b);
      }
      this.partsBlocks = blocks;
      this.readingParts = parts;
    }
    return this.readingParts;
  },

  revealMarkdownBlock(i) {
    this.mdReadingBlock = this.previewParts()[i];
    this.mdScroll?.scroll_to_item(i);
  },

  // A Markdown file's pictures use the same per-viewer cache. Checked whenever the file
  // is; a picture the text stops referencing retires on the same pass.
  readMarkdownImages(cx, { pendingOnly = false } = {}) {
    const file = this.file;
    if (!this.canRead() || !file || !isMarkdown(file.path)) return;
    // The read path warms the memoized block/part split — remote text too —
    // so the first render after a change never parses inside layout. Only
    // ASCII box-drawing wireframes eagerly lex; normal fences render as native
    // selectable TextView.markdown with zero JS token-div overhead.
    if (typeof this.text === "string") {
      const parts = this.previewParts();
      if (parts !== this.warmedParts) {
        this.warmedParts = parts;
        for (const b of parts) {
          if (b.type !== "code" || this.codeCardBig(b)) continue;
          if (isBoxDrawing(b)) this.boxDrawingCols(b);
        }
      }
    }
    if (file.on) return;
    const paths = this.previewBlocks().flatMap((block) => {
      if (block.type === "image") return [block.path];
      if (block.type === "images") return block.items.map((item) => item.path);
      if (block.type === "carousel") return block.slides.map((item) => item.path);
      return [];
    });
    this.previewImages?.retain(paths);
    for (const path of paths) {
      if (pendingOnly && typeof this.previewImages?.state(path) === "string") continue;
      this.refreshPicture(path, file, cx, { maxSide: MARKDOWN_IMAGE_MAX_SIDE });
    }
    this.syncMermaid(cx);
  },

  // Diagrams wait for Preview mode and local text; an unchanged file, palette
  // and block list resolves to three reference compares inside the manager.
  syncMermaid(cx) {
    if (!this.mermaid || !this.canRead()) return;
    if (!this.file || this.file.on || !this.showsPreview() || typeof this.text !== "string") {
      // Code mode, a remote or broken file: pending wants are retired once.
      if (this.mermaid.path !== null) this.mermaid.retire();
      return;
    }
    this.mermaid.sync(this.file, this.previewBlocks(), isLight(palette().surface), cx);
  },

  // A web link opens in the browser, and a link to a file here opens it like a click in
  // the tree. Anchors and other schemes do nothing. A followed link to a Markdown file
  // leaves its return spot on the *destination's* registry entry, so Back works no
  // matter which viewer the link opened in.
  followLink(url, cx, blockIndex = -1, anchor = "", options = {}) {
    if (!this.actionsEnabled()) return;
    if (!options?.literalPath && /^https?:\/\//i.test(url)) return cx.open_url(url);
    const file = this.file;
    const rawUrl = String(url ?? "");
    let path = null;
    let resolvedAnchor = String(anchor ?? "").trim();
    if (options?.literalPath) {
      if (!rawUrl || rawUrl.includes("\0") || rawUrl.startsWith("//")) return;
      const parts = rawUrl.startsWith("/") ? [""] : parentOf(file.path).split("/");
      for (const part of rawUrl.split("/")) {
        if (part === "..") parts.length > 1 && parts.pop();
        else if (part && part !== ".") parts.push(part);
      }
      path = parts.join("/") || "/";
    } else {
      const hashIdx = rawUrl.indexOf("#");
      const cleanUrl = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
      resolvedAnchor = resolvedAnchor || (hashIdx >= 0 ? rawUrl.slice(hashIdx + 1).trim() : "");
      path = resolvePath(parentOf(file.path), cleanUrl);
    }
    if (!path || path === file.path) return;
    const root = (file.root && file.root !== "/" ? file.root : parentOf(file.path))?.replace(/\/+$/, "");
    if (!isValidPosixPath(path) || !isValidPosixPath(root) || !root.startsWith("/") ||
        !file.path.startsWith(root + "/") || !path.startsWith(root + "/")) return;
    const next = { path, root, on: file.on ?? null };
    const self = this.viewerEntry();
    const step = {
      file, fromLink: self.fromLink === true, approvedRoot: self.approvedRoot ?? null, navId: self.navId ?? 0,
      block: blockIndex, viewerId: this.viewerId, anchor: options.sourceAnchor || this.sourceAnchor || null,
    };
    return this.openFile(next, cx, {
      viewerId: self.companion ? this.viewerId : null,
      fromLink: true, approvedRoot: self.approvedRoot,
      back: [...(self.back ?? []), step].slice(-LINK_BACK_MAX),
      landingAnchor: resolvedAnchor ? { path, on: next.on, anchor: resolvedAnchor } : null,
    });
  },

  goBack(cx) {
    if (this.isClosed || this.notebookClosed) return;
    const entry = this.viewerEntry();
    if (this.holdingDisplay(entry)) {
      this.clearLinkVerifySlowTimer();
      this.linkVerifySeq++;
      this.linkVerifyingKey = null;
      this.navigation = { ...entry.previous, navId: entry.navId + 1 };
      this.setViewer(this.viewerId, { ...this.navigation, previous: null });
      this.startFileWatch(this.file, cx);
      this.syncDockSlotFast();
      cx.notify();
      return;
    }
    if (!this.currentNavigation()) return;
    const back = entry.back ?? [];
    const step = back[back.length - 1];
    if (!step) return;
    const rest = back.slice(0, -1);
    const dest = viewerEntries()[step.viewerId];
    const reusable = dest && (this.sameFile(dest.file, step.file) ||
      (step.viewerId === this.viewerId && (dest.companion || dest.preview)));
    const { path, on = null } = step.file;
    const target = this.openFile(step.file, cx, {
      viewerId: reusable ? step.viewerId : null, back: rest, fromLink: step.fromLink, approvedRoot: step.approvedRoot,
      landing: step.block >= 0 ? { path, on, block: step.block, token: `b${entry.navId}:${back.length}` } : null,
      landingAnchor: step.anchor ? { path, on, anchor: step.anchor } : null,
    });
    if (target && target !== this.viewerId) this.setViewer(this.viewerId, { back: rest });
  },

  resolvedPreviewAsset(blockPath) {
    if (this.richKind === "doc" && this.richDocAssets?.size && typeof blockPath === "string") {
      const marker = "cache/echo-files/";
      const idx = blockPath.indexOf(marker);
      if (idx >= 0) {
        const rel = blockPath.slice(idx);
        if (this.richDocAssets.has(rel)) return rel;
      }
    }
    return this.previewImages?.state(blockPath);
  },

  resolvedPreviewDims(blockPath) {
    if (this.richKind === "doc" && this.richDocAssetDims && typeof blockPath === "string") {
      const marker = "cache/echo-files/";
      const idx = blockPath.indexOf(marker);
      if (idx >= 0) {
        const rel = blockPath.slice(idx);
        const dims = this.richDocAssetDims[rel];
        if (dims?.width > 0 && dims?.height > 0) return dims;
      }
    }
    return this.previewImages?.dimensions?.(blockPath) ?? null;
  },

  // Reserves a responsive aspect-ratio frame around an inline Markdown image
  // once its natural pixel dimensions are known, so initial decode or host
  // texture eviction can never collapse the image to 0px and jump the page.
  framedPreviewImage(shown, name, dims, explicitWidth = 0) {
    if (dims?.width > 0 && dims?.height > 0) {
      const ratioPct = `${((dims.height / dims.width) * 100).toFixed(4)}%`;
      const targetW = explicitWidth > 0 ? explicitWidth : dims.width;
      return div()
        .w(targetW)
        .max_w_full()
        .flex_none()
        .child(
          div()
            .relative()
            .w_full()
            .pb(ratioPct)
            .child(image(shown).absolute().inset_0().size_full().accessibility_label(name || "Image")),
        );
    }
    return image(shown)
      .flex_none()
      .accessibility_label(name || "Image")
      .when(explicitWidth > 0, (el) => el.w(explicitWidth).max_w_full())
      .when(!explicitWidth, (el) => el.max_w_full());
  },

  previewImage(block, { fill = false } = {}) {
    const name = block.alt || baseName(block.path);
    if (this.file.on) return Message(`${name}: images on another machine can't be shown here.`);
    const shown = this.resolvedPreviewAsset(block.path);
    if (shown === false) return Message(`${name} isn't available.`);
    if (!shown) return Message("Loading…");
    if (fill) return image(shown).max_w_full().flex_none().accessibility_label(name || "Image");
    return this.framedPreviewImage(shown, name, this.resolvedPreviewDims(block.path));
  },

  previewCarousel(block, i, t) {
    const n = block.slides.length, index = block.current ?? 0, slide = block.slides[index];
    const id = `viewer-gallery-${this.viewerId}-${block.startLine}`;
    const caption = slide.alt || baseName(slide.path);
    const path = this.file.path;
    const move = (delta) => (cx) => this.stepCarousel(i, path, block.startLine, delta, cx);
    const hit = this.findHitBlock() === i && this.find?.parts[this.findDetail().part]?.slide === index;
    return v_flex().id(id).w_full().min_w(0).gap(6)
      .child(h_flex().w_full().items_center().gap(8)
        .child(div().flex_1().min_w(0).text_color(t.muted).text_size(TEXT.small).child(`Slide ${index + 1} of ${n}`))
        .when(n > 1, el => el
          .child(TextButton({ id: `${id}-prev`, label: "Previous", onClick: move(-1) }))
          .child(TextButton({ id: `${id}-next`, label: "Next", onClick: move(1) }))))
      // Reserve a responsive frame before decode: a new slide must not
      // collapse the page and clamp its scroll offset while loading.
      .child(div().relative().w_full().flex_none().pb("56.25%")
        .child(this.previewImage(slide, { fill: true }).absolute().inset_0().size_full()))
      .child(div().text_size(13).text_color(t.foreground).when(hit, el => el.bg(t.hover).underline()).child(caption));
  },

  stepCarousel(i, path, line, delta, cx) {
    if (this.isClosed || this.notebookClosed) return;
    if (this.file?.path !== path || !this.showsPreview()) return;
    const live = this.previewParts()[i];
    if (live?.type !== "carousel" || live.startLine !== line) return;
    const n = live.slides.length;
    live.current = ((live.current ?? 0) + delta + n) % n;
    this.mdReadingBlock = live;
    cx.notify();
  },

  // One line that is only local images, drawn as a wrapping row. A linked item
  // keeps its safe followLink; a remote file reports each picture instead.
  previewImageRow(block, i) {
    const nav = this.navigation;
    const epoch = this.nativeDocRev;
    const row = h_flex().flex_wrap().gap(8).max_w_full().items_start();
    for (const item of block.items) {
      const name = item.alt || baseName(item.path);
      let view;
      if (this.file.on) view = Message(`${name}: images on another machine can't be shown here.`);
      else {
        const shown = this.resolvedPreviewAsset(item.path);
        if (shown === false) view = Message(`${name} isn't available.`);
        else if (!shown) view = Message("Loading…");
        else view = this.framedPreviewImage(shown, name, this.resolvedPreviewDims(item.path), item.width);
      }
      if (item.href) view = div().max_w_full().cursor_pointer().on_click((_e, cx) => this.actionsEnabled(nav, epoch) && this.followLink(item.href, cx, i)).child(view);
      row.child(view);
    }
    return row;
  },

  // Lexed lines for a parsed code block, cached on the block itself so Find and
  // rendering share one pass per version. Fragments are compact same-kind
  // groups, not a div per word — a wide preview lays out far fewer elements.
  codeCardLines(block) {
    // Visual rows normalise CRLF; Copy still writes the block's exact bytes.
    if (block._lines === undefined) {
      const lines = block.source.replace(/\r\n/g, "\n").split("\n").map((line) => expandTabs(line));
      const runs = highlightLines(lines, codeLanguage(block.language || "text"));
      block._lines = lines.map((text, index) => ({ number: index + 1, text, fragments: compactRuns(runs[index]) }));
    }
    return block._lines;
  },

  // The "too big for the fragment view" test — a bounded newline scan, so a
  // giant source never pays a split array it will not use.
  codeCardBig(block) {
    if (block._big === undefined) {
      if (block.source.length > CODE_CARD_CHARS) block._big = true;
      else {
        let count = 0;
        for (let at = block.source.indexOf("\n"); at >= 0 && count <= CODE_CARD_LINES; at = block.source.indexOf("\n", at + 1)) count++;
        block._big = count >= CODE_CARD_LINES;
      }
    }
    return block._big;
  },

  // The column count an ASCII wireframe card really needs, cached on the block
  // like the lexed lines. The render path derives it cold so a fixture that
  // never saw the read-time warm still gets its strip.
  boxDrawingCols(block) {
    if (block.boxCols === undefined) {
      block.boxCols =
        !this.codeCardBig(block) && isBoxDrawing(block)
          ? this.codeCardLines(block).reduce((n, l) => Math.max(n, Array.from(l.text).length), 0)
          : 0;
    }
    return block.boxCols;
  },

  // The active Find occurrence inside a code block as a display {line, lo, hi},
  // tab-expanded like codeLines expanded them — or null when Find is elsewhere.
  findCodeMark(block) {
    const detail = this.find?.open ? this.findDetail() : null;
    if (!detail || detail.start < 0 || detail.start > block.source.length) return null;
    const source = block.source;
    const ls = source.lastIndexOf("\n", detail.start - 1) + 1;
    const le0 = source.indexOf("\n", detail.start);
    const le = le0 < 0 ? source.length : le0;
    const raw = source.slice(ls, le);
    const col = (end) => expandTabs(raw.slice(0, end)).length;
    return { line: source.slice(0, detail.start).split("\n").length, lo: col(detail.start - ls), hi: col(Math.min(detail.end, le) - ls) };
  },

  // A fenced code block: header with its language, a Syntax/Select toggle and a
  // Copy of the exact bytes. Renders as native drag-selectable Markdown by
  // default (1 Rust TextView instead of hundreds of token divs, plus inline
  // Find highlight_range); ASCII box-drawing wireframes keep horizontal panning
  // unless switched to Select text, and users can toggle Syntax highlighting on
  // any card under the size limits.
  previewCodeCard(block, i, t, light, codePx, boxWidth, shared = null) {
    const key = `viewer-code-${this.viewerId}-${block.startLine}`;
    const look = shared?.look ?? glassLook(t);
    const m = shared?.material ?? glassMaterial(t, look);
    const colors = shared?.colors ?? syntaxColors(t);
    const big = this.codeCardBig(block);
    const useNative = big || (boxWidth > 0 ? Boolean(this.codeSelect?.has(block.startLine)) : !this.codeHighlight?.has(block.startLine));
    const copy = TextButton({
      id: `${key}-copy`,
      label: this.copiedCode === block.startLine ? "Copied" : "Copy",
      onClick: (cx) => {
        if (this.isClosed || this.notebookClosed) return;
        cx.write_to_clipboard(block.source);
        this.copiedCode = block.startLine;
        const receipt = (this.copyReceipt = {});
        this.copyTimer?.cancel?.();
        this.copyTimer = cx.timer?.after(1500, (nextCx) => {
          this.copyTimer = null;
          if (this.copyReceipt === receipt && !this.isClosed && !this.notebookClosed) {
            this.copiedCode = null;
            nextCx.notify();
          }
        }) ?? null;
        cx.notify();
      },
    });
    const select = TextButton({
      id: `${key}-select`,
      label: boxWidth > 0 ? "Select text" : "Syntax",
      active: boxWidth > 0 ? useNative : !useNative,
      onClick: (cx) => {
        if (this.isClosed || this.notebookClosed) return;
        if (boxWidth > 0) {
          (this.codeSelect ??= new Set());
          if (useNative) {
            this.codeSelect.delete(block.startLine);
            this.handlePreviewSelection(`${key}-md`, { text: "" }, cx);
          } else {
            this.codeSelect.add(block.startLine);
          }
        } else {
          (this.codeHighlight ??= new Set());
          if (useNative) {
            this.codeHighlight.add(block.startLine);
            this.handlePreviewSelection(`${key}-md`, { text: "" }, cx);
          } else {
            this.codeHighlight.delete(block.startLine);
          }
        }
        cx.notify();
      },
    });
    const head = h_flex()
      .w_full()
      .min_w(0)
      .items_center()
      .px(10)
      .py(5)
      .gap(8)
      .when(look.contrast, (el) => el.bg(t.raised).border_b(1).border_color(m.popoverEdge))
      .child(
        div().flex_1().min_w(0).truncate().text_size(TEXT.caption).text_color(t.dim)
          .child(block.language ? block.language.toUpperCase() : "CODE"),
      )
      // Past the size limit the body is always native selectable text.
      .when(!big, (el) => el.child(select))
      .child(copy);
    const detail = i === this.findHitBlock() && this.find?.open ? this.findDetail() : null;
    const mark = detail ? this.findCodeMark(block) : null;
    let content;
    if (useNative) {
      // Omit fence language tag so TextView does not draw a duplicate language
      // or "text" badge inside our headered card; widen fence past any backtick run.
      const fenced = plainCodeMarkdown(block.source);
      const md = Markdown(`${key}-md`, fenced)
        .px(8)
        .pt(2)
        .pb(6)
        .text_size(codePx)
        .on_selection_change((sel, cx) => this.handlePreviewSelection(`${key}-md`, sel, cx));
      if (detail && detail.start >= 0 && detail.end > detail.start && detail.end <= block.source.length && typeof md.highlight_range === "function") {
        const prefixLen = fenced.indexOf("\n") + 1;
        md.highlight_range(
          prefixLen + detail.start,
          prefixLen + detail.end,
          look.contrast ? t.accent : (light ? "#ffe4a0" : "#76551f"),
        );
      }
      content = md;
    } else {
      const rowHeight = Math.round(codePx * 1.5);
      content = v_flex()
        .id(`${key}-body`)
        .flex_none()
        .min_w(0)
        .when(boxWidth > 0, (el) => el.w(boxWidth))
        .when(!boxWidth, (el) => el.w_full())
        .px(10)
        .py(8)
        .font_family(codeFont())
        .text_size(codePx)
        .children(
          this.codeCardLines(block).map((line) => {
            const wrap = h_flex().items_start().content_start().w_full().min_w(0).flex_none().min_h(rowHeight);
            if (boxWidth > 0) wrap.flex_nowrap();
            else wrap.flex_wrap().gap(0);
            const frags = mark?.line === line.number ? splitFindRuns(line.fragments, mark.lo, mark.hi) : line.fragments;
            frags.forEach((f) => {
              const el = div().flex_none().min_w(0).max_w_full();
              if (boxWidth > 0) el.whitespace_nowrap();
              else el.whitespace_normal();
              if (f.findActive) {
                el.bg(look.contrast ? t.accent : (light ? "#ffe4a0" : "#76551f")).underline()
                  .text_color(look.contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"));
              } else {
                el.text_color(f.kind === "comment" ? (look.contrast ? t.dim : (light ? "#535b67" : "#a3a9b4")) : (colors[f.kind] ?? t.foreground));
              }
              wrap.child(el.child(boxWidth > 0 ? f.text.replace(/ /g, NBSP) : codeText(f.text)));
            });
            return wrap;
          }),
        );
    }
    const card = v_flex()
      .id(key)
      .flex_none()
      .w_full()
      .min_w(0)
      .rounded(8)
      .border_1()
      .border_color(look.contrast ? m.popoverEdge : t.border)
      .bg(look.contrast ? t.surface : (light ? "#f6f7f9" : "#1c1f26"))
      .child(head)
      .child(
        // Below the fixed header the strip owns a horizontal scroller; the
        // wheel router keeps a clearly vertical gesture on the page.
        boxWidth > 0 && !useNative
          ? div()
              .w_full()
              .min_w(0)
              .on_scroll_wheel((e, cx) => this.routeDiagramWheel(key, boxWidth, e, cx))
              .child(div().id(`${key}-pan`).w_full().min_w(0).overflow_x_scrollbar().child(content))
          : content,
      );
    return mark && useNative
      ? div().id(`viewer-md-hit-${this.viewerId}-${i}`).rounded(8).bg(t.hover).child(card)
      : card;
  },

  // The fixed-width parent outside a wide diagram's native scroller decides
  // which axis owns a wheel gesture: the diagram's horizontal scroll stays
  // native (including its scrollbar), while a gesture that is clearly
  // vertical keeps bubbling so the page scrolls and can't remap X to Y.
  routeDiagramWheel(key, width, e, cx) {
    if (this.isClosed || this.notebookClosed) return;
    const viewWidth = e.bounds?.width;
    if (!(viewWidth > 0 && width * safeZoom() > viewWidth + 0.5)) {
      this.diagramGesture = null;
      return;
    }
    const { x = 0, y = 0 } = e.delta ?? {};
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const phase = e.touch_phase;
    let g = this.diagramGesture;
    const ax = Math.abs(x), ay = Math.abs(y), now = Date.now();
    if (phase === 'cancelled') { this.diagramGesture = null; return; }
    if (phase === 'started') g = this.diagramGesture = null;
    if (!ax && !ay) return;
    const fresh = !g || g.key !== key || now < g.at || now - g.at >= 90 || e.delta_lines;
    let horizontal = fresh ? ax > ay : g.horizontal;
    // Modest cross-axis noise keeps its owner. Intentional turns take effect
    // on the current packet, without a re-arm timer.
    if (!fresh && Math.max(ax, ay) >= 6) {
      if (ax > ay * 1.9) horizontal = true;
      else if (ay > ax * 1.9) horizontal = false;
    }
    this.diagramGesture = { key, at: now, horizontal };
    // Native diagram scroll already ran. Don't let the page remap leftover X to Y.
    if (horizontal || (!ay && ax)) cx.stop_propagation();
  },

  // A diagram block is a bounded local raster when mmdr can draw it; every
  // fallback keeps the fence itself legible as source.
  previewMermaid(block, ordinal) {
    const nav = this.navigation;
    const epoch = this.nativeDocRev;
    const t = palette();
    const fallback = (note) =>
      v_flex()
        .gap(4)
        .child(div().text_size(TEXT.small).text_color(t.dim).child(note))
        .child(
          Markdown(`viewer-md-${this.viewerId}-m${block.startLine}`, block.text)
            .on_link_click((url, cx) => this.actionsEnabled(nav, epoch) && this.followLink(url, cx))
            .on_selection_change((sel, cx) => this.handlePreviewSelection(`m-${block.startLine}`, sel, cx)),
        );
    if (ordinal >= MAX_MERMAID) return fallback("This file has more diagrams than it can preview.");
    if (this.file.on) return fallback("Diagrams on another machine can't be shown here.");
    const shown = this.mermaid?.state(block, isLight(t.surface) ? "modern" : "dark");
    if (shown?.error) return fallback(shown.error);
    if (!shown) return fallback("Rendering diagram…");
    // width/height are the diagram's logical size: the PNG is a denser
    // raster, shown at natural size inside a horizontal scroll owner so a
    // wide chart scrolls sideways instead of crushing its type to fit.
    const id = `viewer-mermaid-${this.viewerId}-${block.startLine}`;
    return div()
      .id(`${id}-gesture`)
      // Give the parent Markdown scroller the diagram's vertical extent too.
      .h(shown.height)
      .w_full()
      .min_w(0)
      .flex_none()
      .on_scroll_wheel((e, cx) => this.routeDiagramWheel(id, shown.width, e, cx))
      .child(div().id(id).size_full().min_w(0).overflow_x_scrollbar()
        .child(image(shown.asset).w(shown.width).h(shown.height).flex_none().accessibility_label("Mermaid diagram")));
  },

  previewView() {
    const nav = this.navigation;
    const epoch = this.nativeDocRev;
    let diagrams = 0;
    const t = palette();
    const hitBlock = this.findHitBlock();
    const hitDetail = hitBlock >= 0 ? this.findDetail() : null;
    const hitStart = hitDetail?.start ?? -1;
    const hitEnd = hitDetail?.end ?? -1;
    const light = isLight(t.surface);
    const look = glassLook(t);
    const codeCardCtx = { look, material: glassMaterial(t, look), colors: syntaxColors(t) };
    const codePx = Math.max(15, codeSize());
    const scrollId = `viewer-md-scroll-${this.viewerId}`;
    // Find sees the same children it searches: while it's open a plain text
    // block renders its safe paragraph chunks so a hit lands on a small piece
    // of the document instead of one giant view.
    const parts = this.previewParts();
    const flat = parts.map((block, i) => {
      if (block.type === "carousel") return this.previewCarousel(block, i, t);
      if (block.type === "image") return this.previewImage(block);
      if (block.type === "images") return this.previewImageRow(block, i);
      if (block.type === "mermaid") return this.previewMermaid(block, diagrams++);
      if (block.type === "code") {
        const cols = this.boxDrawingCols(block);
        const width = cols ? Math.ceil(cols * codePx * CHAR_WIDTH) + 22 : 0;
        return this.previewCodeCard(block, i, t, light, codePx, width, codeCardCtx);
      }
      const marked = i === hitBlock ? markFindText(block.text, hitStart, hitEnd, light) : null;
      const mdKey = `viewer-md-${this.viewerId}-${i}`;
      const md = Markdown(mdKey, marked ? inertImages(marked) : block.prose)
        .on_link_click((url, cx) => this.actionsEnabled(nav, epoch) && this.followLink(url, cx, i))
        .on_selection_change((sel, cx) => this.handlePreviewSelection(mdKey, sel, cx))
        .text_size(13);
      // An inline-marked chunk needs no block cue; unsafe chunks keep it.
      const body = i === hitBlock && !marked
        ? div().id(`viewer-md-hit-${this.viewerId}-${i}`).rounded(4).bg(t.hover).child(md)
        : md;
      if (block.type === "table") {
        const tblKey = `viewer-table-${this.viewerId}-${i}`;
        const copiedMd = this.copiedTable?.key === tblKey && this.copiedTable.kind === "md";
        const copiedTsv = this.copiedTable?.key === tblKey && this.copiedTable.kind === "tsv";
        return v_flex()
          .id(tblKey)
          .w_full()
          .min_w(0)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .overflow_hidden()
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .px(10)
              .py(4)
              .gap(6)
              .flex_wrap()
              .items_center()
              .bg(light ? "#f6f7f9" : "#1c1f26")
              .border_b(1)
              .border_color(t.border)
              .child(div().flex_none().whitespace_nowrap().text_size(TEXT.caption).text_color(t.dim).child("TABLE"))
              .child(
                h_flex()
                  .gap(6)
                  .flex_none()
                  .items_center()
                  .ml_auto()
                  .child(TextButton({
                    id: `${tblKey}-copy-tsv`,
                    label: copiedTsv ? "Copied" : "Copy TSV",
                    onClick: (cx) => this.flashTableCopy(tblKey, "tsv", parseMarkdownTableToTsv(block.text), cx),
                  }))
                  .child(TextButton({
                    id: `${tblKey}-copy-md`,
                    label: copiedMd ? "Copied" : "Copy Markdown",
                    onClick: (cx) => this.flashTableCopy(tblKey, "md", block.text, cx),
                  })),
              ),
          )
          .child(div().p(8).child(body));
      }
      return block.type === "alert" ? div().w_full().min_w(0).p(12).rounded(6).bg(t.hover).child(body) : body;
    });
    // A plain scroll owner clamps its offset when reflow makes the document shorter.
    const body = v_flex()
      .id(scrollId)
      .flex_1()
      .min_h(0)
      .min_w(0)
      .overflow_y_scroll()
      // One retained handle for the viewer's life: attaching or detaching it
      // when the popup toggles would restructure the owner and jump the page.
      .when(Boolean(this.mdScroll), el => el.track_scroll(this.mdScroll))
      .px(24)
      .py(16)
      .gap(12)
      // Size every block alike, including unloaded images. One direct child
      // per part preserves the native scroll indices used by Find and Back.
      .children(flat.map((child, i) => div().w_full().min_w(0).flex_none()
        .on_scroll_wheel(e => {
          if (!this.isClosed && !this.notebookClosed && e.delta?.y) this.mdReadingBlock = parts[i];
        })
        .child(child)));
    return v_flex()
      .id("viewer-preview")
      .relative()
      .flex_1()
      .min_h(0)
      .min_w(0)
      .on_size_change(({ width }, cx) => {
        if (this.isClosed || this.notebookClosed || !(width > 0) || this.mdScroll == null || parts !== this.readingParts) return;
        const logical = width / safeZoom();
        const previous = this.mdPaneWidth;
        this.mdPaneWidth = logical;
        if (previous == null || Math.abs(previous - logical) < 1 || !this.mdReadingBlock) return;
        const i = parts.indexOf(this.mdReadingBlock);
        // Nothing above the first block can reflow; revealing it would
        // needlessly scroll away the document's top padding.
        if (i > 0) {
          this.mdScroll.scroll_to_item(i);
          cx.notify();
        }
      })
      .on_scroll_wheel((_e, cx) => {
        if (!this.isClosed && !this.notebookClosed) trackScrollThumb(this, scrollId, this.mdScroll, cx);
      })
      .on_mouse_up("left", e => {
        // A scrollbar drag supersedes the last wheel/Find location.
        if (!this.isClosed && !this.notebookClosed && e.bounds && e.local_position && e.local_position.x >= e.bounds.width - 16) this.mdReadingBlock = null;
      })
      .child(body)
      .child(pillScrollbar(Scrollbar.vertical(scrollId), {
        id: scrollId, handle: this.mdScroll, t,
        top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
      }));
  },

  usesNativeEditor() {
    if (!this.file) return false;
    if (this.notebookCandidate) return this.notebookView() === "source" && Boolean(this.notebookSourceCode);
    if (isImage(this.file.path) || isPdf(this.file.path) || isMediaPreviewFile(this.file.path) || isRichBinaryFile(this.file.path)) return false;
    if (this.showsStructuredPreview?.() || this.showsPreview()) return false;
    if (this.problem || this.text === undefined) return false;
    return !this.gutterOn && Boolean(this.code);
  },

  focusViewerForCopy() {
    if (this.isClosed || this.notebookClosed || this.find?.open) return;
    this.findFocus?.focus?.();
  },

  clearPreviewSelections() {
    this.previewSelections?.clear?.();
    this.previewSelection = null;
  },

  orderedPreviewSelectionText() {
    const map = this.previewSelections;
    if (!map) return this.previewSelection?.text ?? "";
    if (map.size === 0) return "";
    if (map.size === 1) return map.values().next().value ?? "";
    const out = [];
    const seen = new Set();
    const pushKey = (k) => {
      const val = map.get(k);
      if (val && !seen.has(k)) {
        seen.add(k);
        out.push(val);
      }
    };
    if (this.file && (isMarkdown(this.file.path) || this.richKind === "doc") && typeof this.text === "string") {
      const parts = this.previewParts();
      for (let i = 0; i < parts.length; i++) {
        const block = parts[i];
        if (block.type === "code") pushKey(`viewer-code-${this.viewerId}-${block.startLine}-md`);
        else if (block.type === "mermaid") pushKey(`m-${block.startLine}`);
        else pushKey(`viewer-md-${this.viewerId}-${i}`);
      }
    } else if (this.notebookCandidate && this.notebookPreview?.notebook?.cells) {
      for (const cell of this.notebookPreview.notebook.cells) {
        pushKey(`nb-${cell.index}`);
        pushKey(`nb-code-${cell.index}`);
      }
    } else if (this.richKind === "slides" && this.richSlides?.slidesMeta) {
      for (const slide of this.richSlides.slidesMeta) {
        pushKey(`slide-card-${this.viewerId}-${slide.number}`);
      }
    }
    for (const [k, v] of map.entries()) {
      if (v && !seen.has(k)) {
        seen.add(k);
        out.push(v);
      }
    }
    return out.join("\n\n");
  },

  handlePreviewSelection(key, sel, cx) {
    if (this.isClosed || this.notebookClosed) return;
    this.previewSelections ??= new Map();
    if (sel?.clearAll) {
      if (this.previewSelection || this.previewSelections.size > 0) {
        this.previewSelections.clear();
        this.previewSelection = null;
        cx?.notify?.();
        this.notifyViewer?.();
      }
      return;
    }
    const text = typeof sel?.text === "string" ? sel.text : "";
    const prev = this.previewSelection?.text ?? "";
    if (text) {
      this.previewSelections.set(key, text);
      this.focusViewerForCopy();
    } else {
      this.previewSelections.delete(key);
    }
    const combined = this.orderedPreviewSelectionText();
    if (combined) {
      this.previewSelection = { key: text ? key : (this.previewSelections.keys().next().value ?? key), text: combined };
      if (!prev) {
        cx?.notify?.();
        this.notifyViewer?.();
      }
    } else {
      this.previewSelection = null;
      if (prev) {
        cx?.notify?.();
        this.notifyViewer?.();
      }
    }
  },

  previewSelectionLive() {
    if (!this.previewSelection?.text || !this.file) return false;
    if (this.notebookCandidate) return this.notebookView() === "notebook";
    if (this.isRichCandidate?.()) {
      return this.richKind === "doc" || this.richKind === "grid" || this.richKind === "archive" ||
        (this.richKind === "slides" && this.richSlides?.mode === "text");
    }
    if (this.showsStructuredPreview?.()) return true;
    if (isPdf(this.file.path)) return Boolean(this.pdf?.textMode);
    return isMarkdown(this.file.path) && this.showsPreview();
  },

  hasActiveSelection() {
    if (this.previewSelectionLive()) return true;
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid?.hasSelection?.()) return true;
      if (this.structuredTree?.hasSelection?.()) return true;
    }
    if (this.isRichCandidate?.()) {
      if (this.richKind === "grid" && this.richGrid?.hasSelection?.()) return true;
      if (this.richKind === "archive" && this.richArchiveSelected >= 0 && Boolean(this.richArchive?.entries?.[this.richArchiveSelected])) {
        return true;
      }
    }
    if (this.selectedLines && !this.showsPreview() && !this.showsStructuredPreview?.() && this.gutterOn && typeof this.text === "string" && this.text.length > 0) {
      return this.selectedLines.end >= this.selectedLines.start;
    }
    return false;
  },

  activeSelectionText() {
    if (this.previewSelectionLive()) return this.previewSelection.text;
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid?.hasSelection?.()) return this.structuredGrid.selectedText();
      if (this.structuredTree?.hasSelection?.()) return this.structuredTree.selectedText();
    }
    if (this.isRichCandidate?.()) {
      if (this.richKind === "grid" && this.richGrid?.hasSelection?.()) return this.richGrid.selectedText();
      if (this.richKind === "archive" && this.richArchiveSelected >= 0) {
        return this.richArchive?.entries?.[this.richArchiveSelected]?.path ?? "";
      }
    }
    if (this.selectedLines && !this.showsPreview() && !this.showsStructuredPreview?.() && this.gutterOn && typeof this.text === "string") {
      const lines = this.fileLines();
      const s = Math.max(1, this.selectedLines.start);
      const e = Math.min(lines.length, this.selectedLines.end);
      if (e >= s) return lines.slice(s - 1, e).join("\n");
    }
    return "";
  },

  copyableFullText() {
    if (!this.file || this.problem) return "";
    if (isImage(this.file.path)) return "";
    if (isPdf(this.file.path)) return "";
    if (isMediaPreviewFile(this.file.path)) return this.media?.infoText?.() ?? "";
    if (this.isRichCandidate?.()) {
      if (this.richKind === "doc") return this.richDocMarkdown ?? "";
      if (this.richKind === "slides") return this.richSlides?.currentSlideText?.() || this.richSlides?.allSlidesText?.() || "";
      if (this.richKind === "grid") return this.richGrid?.tableAsTsv?.() ?? "";
      if (this.richKind === "archive") return (this.richArchive?.entries ?? []).map((e) => e.path).join("\n");
      return "";
    }
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid) return this.structuredGrid.tableAsTsv();
      if (this.structuredTree) return this.structuredTree.selectedText();
      return "";
    }
    if (this.notebookCandidate && this.notebookView() === "notebook") {
      return (this.notebookPreview?.notebook?.cells ?? []).map((c) => c.source).filter(Boolean).join("\n\n");
    }
    return typeof this.text === "string" ? this.text : "";
  },

  canCopyPreview() {
    if (!this.file || this.usesNativeEditor() || isImage(this.file.path) || this.problem) return false;
    if (isPdf(this.file.path)) return !this.file.on && Boolean(this.pdf?.asset) && !this.pdf?.error;
    if (isMediaPreviewFile(this.file.path)) return Boolean(this.media?.meta && !this.media?.error);
    if (this.hasActiveSelection()) return true;
    if (this.isRichCandidate?.()) {
      if (this.richKind === "doc") return Boolean(this.richDocMarkdown);
      if (this.richKind === "slides") return Boolean(this.richSlides?.hasCurrentSlideText?.() || this.richSlides?.hasAnySlideText?.());
      if (this.richKind === "grid") return Boolean(this.richGrid?.hasCopyableData?.());
      if (this.richKind === "archive") return Boolean(this.richArchive?.entries?.length);
      return false;
    }
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid) return Boolean(this.structuredGrid.hasCopyableData?.());
      if (this.structuredTree) return Boolean(this.structuredTree.hasCopyableData?.());
      return false;
    }
    if (this.notebookCandidate && this.notebookView() === "notebook") {
      return Boolean(this.notebookPreview?.notebook?.cells?.some((c) => Boolean(c.source)));
    }
    return typeof this.text === "string" && this.text.length > 0;
  },

  clearCopiedAction() {
    this.copiedAction = null;
    this.copyActionReceipt = {};
    this.copyActionTimer?.cancel?.();
    this.copyActionTimer = null;
  },

  copyPreview(cx, options = {}) {
    if (this.isClosed || this.notebookClosed || this.usesNativeEditor()) return;
    const selectionOnly = Boolean(options?.selectionOnly);
    if (this.file && isPdf(this.file.path) && !this.hasActiveSelection()) {
      if (selectionOnly) return;
      this.pdf?.copyPageText?.(cx);
      return;
    }
    if (
      !this.previewSelectionLive() &&
      this.showsStructuredPreview?.() &&
      this.structuredTree &&
      (!selectionOnly || this.structuredTree.hasSelection?.())
    ) {
      const outcome = this.structuredTree.copySelectedValue(cx);
      if (outcome === "empty") {
        this.clearCopiedAction();
        cx?.notify?.();
        return;
      }
      this.copiedAction = outcome === "limit" ? "Copy Limit" : "Copied";
      const receipt = (this.copyActionReceipt = {});
      this.copyActionTimer?.cancel?.();
      this.copyActionTimer = cx?.timer?.after(outcome === "limit" ? 2500 : 1500, (nextCx) => {
        this.copyActionTimer = null;
        if (this.copyActionReceipt === receipt && !this.isClosed && !this.notebookClosed) {
          this.copiedAction = null;
          nextCx.notify();
        }
      }) ?? null;
      cx?.notify?.();
      return;
    }
    const text = selectionOnly
      ? (this.hasActiveSelection() ? this.activeSelectionText() : "")
      : (this.activeSelectionText() || this.copyableFullText());
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedAction = "Copied";
    const receipt = (this.copyActionReceipt = {});
    this.copyActionTimer?.cancel?.();
    this.copyActionTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyActionTimer = null;
      if (this.copyActionReceipt === receipt && !this.isClosed && !this.notebookClosed) {
        this.copiedAction = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  },

  flashTableCopy(key, kind, text, cx) {
    if (this.isClosed || this.notebookClosed || !text) return;
    cx.write_to_clipboard(text);
    this.copiedTable = { key, kind };
    const receipt = (this.copyTableReceipt = {});
    this.copyTableTimer?.cancel?.();
    this.copyTableTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTableTimer = null;
      if (this.copyTableReceipt === receipt && !this.isClosed && !this.notebookClosed) {
        this.copiedTable = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  },

  viewerLeadingMeta(t = palette()) {
    const nav = this.navigation;
    const epoch = this.nativeDocRev;
    const file = this.file;
    const nativeKind = this.activeNativeKind?.();
    if (!file || !nativeKind || nativeKind === "m0-probe") return null;
    const doc = this.nativeDocState?.() ?? {};
    const look = glassLook(t);
    const narrow = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 540;
    const veryNarrow = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 380;
    const fileBase = baseName(file.path);
    const dotIdx = fileBase.lastIndexOf(".");
    const ext = dotIdx > 0 && dotIdx < fileBase.length - 1 ? fileBase.slice(dotIdx + 1).toUpperCase() : "";
    const fmtBytes = (n) => {
      if (!Number.isFinite(n) || n <= 0) return "";
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    };
    const fmtDur = (sec) => {
      if (!Number.isFinite(sec) || sec <= 0) return "";
      const s = Math.round(sec);
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    };

    let badge = "";
    let stat = "";
    let chip = null;
    let warn = "";

    if (nativeKind === "markdown") {
      badge = narrow ? "MD" : "MARKDOWN";
      if (!narrow && doc.ready) {
        const parts = [];
        if (doc.headings > 0) parts.push(`${doc.headings} ${doc.headings === 1 ? "section" : "sections"}`);
        if (doc.mermaidCount > 0) parts.push(`${doc.mermaidCount} ${doc.mermaidCount === 1 ? "diagram" : "diagrams"}`);
        stat = parts.join(" · ");
      }
    } else if (nativeKind === "pdf") {
      badge = "PDF";
      if (doc.total > 0 && !narrow) stat = `Page ${doc.page || 1} of ${doc.total}`;
    } else if (nativeKind === "image") {
      badge = ext || "IMG";
      if (doc.naturalWidth > 0 && doc.naturalHeight > 0 && !veryNarrow) {
        const pct = Number.isFinite(doc.zoom) ? `${Math.round(doc.zoom * 100)}%` : "";
        stat = narrow ? `${doc.naturalWidth}×${doc.naturalHeight}` : [`${doc.naturalWidth} × ${doc.naturalHeight}`, pct].filter(Boolean).join(" · ");
      }
    } else if (nativeKind === "media") {
      badge = ext || "MEDIA";
      if (doc.ready && !narrow) {
        stat = [fmtDur(doc.duration), doc.isAudio ? "Audio" : "Video"].filter(Boolean).join(" · ");
      }
    } else if (nativeKind === "quicklook") {
      badge = ext || "DOC";
      if (!narrow) stat = "Quick Look";
    } else if (
      nativeKind === "notebook" ||
      (nativeKind === "code" && (doc.kind === "notebook" || this.nativeToolbarAsDatabricks?.(file, nativeKind, doc)))
    ) {
      const showDatabricks = doc.isDatabricks === true || (nativeKind === "code" && isPythonPath(file.path));
      badge = narrow ? (showDatabricks ? "DBX" : "NB") : (showDatabricks ? "DATABRICKS" : "JUPYTER");
      if (doc.cellCount > 0 && !narrow) {
        stat = `${doc.cellCount} ${doc.cellCount === 1 ? "cell" : "cells"}${doc.language ? ` · ${doc.language}` : ""}`;
      }
    } else if (nativeKind === "table") {
      badge = String(doc.format || ext || "TABLE").toUpperCase();
      if (doc.ready) {
        if (narrow) {
          stat = `${doc.rowCount ?? 0} × ${doc.colCount ?? 0}`;
        } else {
          const rowCount = doc.rowCount ?? 0;
          const colCount = doc.colCount ?? 0;
          const rows = doc.totalRows > rowCount
            ? `${Number(rowCount).toLocaleString()} / ${Number(doc.totalRows).toLocaleString()} rows`
            : `${Number(rowCount).toLocaleString()} ${rowCount === 1 ? "row" : "rows"}`;
          stat = `${rows} · ${colCount} ${colCount === 1 ? "col" : "cols"}`;
        }
        if (doc.truncated) warn = "Capped";
        if (doc.sortCol >= 0 && doc.sortDir && doc.sortDir !== "none" && !narrow) {
          const colLabel = doc.sortColName ? `${doc.sortColName} ` : "";
          chip = {
            id: "viewer-native-table-clear-sort",
            label: `${colLabel}${doc.sortDir === "asc" ? "▲" : "▼"} ×`,
            onClick: (cx) => this.actionsEnabled(nav, epoch) && this.sendNativeCommand("table.clearSort", undefined, cx),
          };
        }
      }
    } else if (nativeKind === "tree") {
      badge = String(doc.format || ext || "TREE").toUpperCase();
      if (doc.ready) {
        const treeNarrow = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 760;
        stat = treeNarrow
          ? ""
          : [
              `${Number(doc.nodeCount ?? 0).toLocaleString()} nodes`,
              doc.selectedPath && doc.selectedPath !== "$" ? doc.selectedPath : "",
            ].filter(Boolean).join(" · ");
        if (doc.truncated) warn = "Partial";
      }
    } else if (nativeKind === "archive") {
      badge = String(doc.format || ext || "ARCHIVE").toUpperCase();
      if (doc.ready) {
        if (narrow) {
          stat = `${Number(doc.fileCount ?? 0).toLocaleString()} files`;
        } else {
          const ratio = doc.totalSize > 0 && doc.compressedSize > 0 && doc.compressedSize <= doc.totalSize
            ? `${Math.round((1 - doc.compressedSize / doc.totalSize) * 100)}% saved`
            : "";
          stat = [
            `${Number(doc.fileCount ?? 0).toLocaleString()} files`,
            `${Number(doc.dirCount ?? 0).toLocaleString()} folders`,
            fmtBytes(doc.totalSize),
            ratio,
          ].filter(Boolean).join(" · ");
        }
        if (doc.truncated) warn = "Partial";
      }
    } else if (nativeKind === "code") {
      const CODE_BADGE_BY_EXT = {
        HTM: "HTML", HTML: "HTML", CSS: "CSS", SCSS: "SCSS", LESS: "LESS",
        JS: "JS", MJS: "JS", CJS: "JS", JSX: "JSX", TS: "TS", MTS: "TS", TSX: "TSX",
        PY: "PYTHON", RB: "RUBY", RS: "RUST", GO: "GO", SWIFT: "SWIFT", KT: "KOTLIN",
        SH: "BASH", ZSH: "ZSH", BASH: "BASH", MD: "MARKDOWN", MARKDOWN: "MARKDOWN",
        YML: "YAML", YAML: "YAML", JSON: "JSON", TOML: "TOML", XML: "XML", SQL: "SQL",
        TXT: "TEXT", LOG: "TEXT",
      };
      const fallbackBadge = CODE_BADGE_BY_EXT[ext] || ext || "TEXT";
      const docLang = doc.ready && doc.language ? String(doc.language).toUpperCase() : "";
      badge = (docLang && !(docLang === "TEXT" && fallbackBadge !== "TEXT")) ? docLang : fallbackBadge;
      if (doc.ready) {
        if (!narrow && doc.lineCount > 0) {
          stat = `${Number(doc.lineCount).toLocaleString()} ${doc.lineCount === 1 ? "line" : "lines"}`;
        }
        if (doc.truncated) warn = "Partial";
      }
    }

    if (nativeKind === "tree" && doc.copyRefused) warn = "Copy Limit";
    if (this.nativeCommandNotice) warn = "Busy";
    if (veryNarrow && !warn && !chip && (nativeKind === "notebook" || nativeKind === "markdown" || nativeKind === "table" || nativeKind === "tree" || nativeKind === "archive" || nativeKind === "pdf" || (nativeKind === "code" && this.nativeToolbarAsDatabricks?.(file, nativeKind, doc)))) {
      return null;
    }
    if (!badge) return null;
    const badgeBg = look.contrast ? glassMaterial(t, look).badge : withAlpha(t.accent, look.dark ? "2e" : "1c");
    const badgeEdge = look.contrast ? t.border : withAlpha(t.accent, look.dark ? "52" : "38");
    const badgeFg = look.contrast ? t.foreground : (look.dark ? "#9ec5ff" : "#1a52ad");

    return h_flex()
      .id("viewer-leading-meta")
      .flex_1()
      .min_w(0)
      .gap(8)
      .items_center()
      .overflow_hidden()
      .child(
        div()
          .flex_none()
          .h(22)
          .px(8)
          .flex()
          .items_center()
          .rounded(11)
          .bg(badgeBg)
          .border_1()
          .border_color(badgeEdge)
          .text_size(TEXT.badge)
          .font_semibold()
          .text_color(badgeFg)
          .child(badge),
      )
      .when(Boolean(stat), (el) =>
        el.child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(TEXT.small)
            .text_color(t.dim)
            .child(stat),
        ),
      )
      .when(Boolean(warn), (el) =>
        el.child(
          div()
            .flex_none()
            .h(20)
            .px(7)
            .flex()
            .items_center()
            .rounded(10)
            .bg(withAlpha(t.ansi3, look.dark ? "28" : "1c"))
            .border_1()
            .border_color(withAlpha(t.ansi3, "55"))
            .text_size(TEXT.badge)
            .text_color(t.ansi3)
            .child(warn),
        ),
      )
      .when(Boolean(chip), (el) =>
        el.child(
          div()
            .id(chip.id)
            .flex_none()
            .h(22)
            .px(8)
            .flex()
            .items_center()
            .rounded(11)
            .bg(badgeBg)
            .border_1()
            .border_color(badgeEdge)
            .text_size(TEXT.badge)
            .font_medium()
            .text_color(badgeFg)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected))
            .on_click((_e, cx) => { cx.stop_propagation(); chip.onClick(cx); })
            .child(chip.label),
        ),
      );
  },

  viewerActions(t = palette(), opts = {}) {
    const singleRow = opts.singleRow === true;
    const ultraNarrow = singleRow && Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 270;
    const file = this.file;
    const editors = file?.on ? [] : foundEditors();
    const markdown = Boolean(file && isMarkdown(file.path));
    const previewing = this.showsPreview();
    const structured = Boolean(this.isStructuredCandidate?.());
    const structuredPreviewing = Boolean(this.showsStructuredPreview?.());
    const nav = this.navigation;
    const request = this.viewerEntry();
    const epoch = this.nativeDocRev;
    const enabled = () => this.actionsEnabled(nav, epoch);
    const command = (...args) => enabled() && this.sendNativeCommand(...args);
    const showView = (view) => (cx) => {
      if (!enabled() || view === this.markdownView()) return;
      this.mdPaneWidth = null;
      this.mdReadingBlock = null;
      this.clearPreviewSelections();
      this.selectedLines = null;
      this.setViewer(this.viewerId, { markdown: view });
      this.syncMermaid(cx);
      if (nativeKind) this.switchNativeMode(cx);
      else {
        if (view === "code" && this.text === undefined) this.readFile(cx, { forceImages: true });
        cx.notify();
      }
      if (view === "code") this.readHunks(cx);
    };
    const showStructured = (mode) => (cx) => {
      if (!enabled() || mode === this.structuredViewMode()) return;
      this.clearPreviewSelections();
      this.selectedLines = null;
      this.setStructuredViewMode(mode, cx);
      if (mode === "code") this.readHunks(cx);
    };
    const showNotebook = (source) => (cx) => {
      if (!enabled() || Boolean(this.nativeNotebookSource) === source) return;
      this.nativeNotebookSource = source;
      this.switchNativeMode(cx);
    };
    const nativeKind = this.activeNativeKind?.();
    const nativeDoc = nativeKind ? this.nativeDocState?.() : null;
    // Only changes that replaced something have old lines to show (GPUI mode only).
    const openable =
      !nativeKind && this.gutterOn && !previewing && !structuredPreviewing && !this.notebookCandidate && !this.isRichCandidate?.() && !this.isMediaCandidate?.()
        ? (this.hunks ?? []).filter((hunk) => hunk.old.length).map(hunkKey)
        : [];
    const linkGated = !enabled();
    // Sidebar navigation publishes the destination before sync-viewers commits it.
    // Keep the displayed file’s controls in place, with the same guards as a pending link.
    const holding = this.freezingDisplay() || Boolean(file && nav && request?.file && !request.fromLink &&
      !this.linkBlocked && !this.linkVerifyingKey && !sameNavigation(nav, request));
    const hideActions = linkGated && !holding;
    const uiNativeKind = hideActions ? null : nativeKind;
    const showBack = Boolean((request?.previous ?? request)?.back?.length || (holding && this.linkVerifySlow));
    const allOpen = openable.length > 0 && openable.every((key) => this.openHunks.has(key));
    const canCopy = !hideActions && !uiNativeKind && this.canCopyPreview() && !isPdf(file?.path) && !isMediaPreviewFile(file?.path);
    const hasSelection = this.hasActiveSelection();
    const copyLabel = this.copiedAction ?? (hasSelection ? "Copy Selection" : "Copy");
    const compact = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 380;
    const narrowPdf = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 640;
    const veryNarrowPdf = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 460;
    const segW = ultraNarrow ? 48 : (compact ? 54 : 62);
    const nbSegW = compact ? 62 : 70;
    const qlSegW = compact ? 70 : 78;
    const nativeEligibleOffice = Boolean(!hideActions && file && nativePreviewEnabled() && isOfficeQuickLookFile(file.path));
    const mdModeForToggle = file && isMarkdown(file.path) ? (previewing ? "preview" : "code") : null;
    const nbModeForToggle = file && isNativeNotebookFile(file.path) ? (this.nativeNotebookSource ? "source" : "notebook") : null;
    const stModeForToggle = structured ? (structuredPreviewing ? "preview" : "code") : null;
    const canToggleEngineInMenu = Boolean(
      !hideActions &&
      !nativeEligibleOffice &&
      isNativeEligibleForToggle(file, {
        markdownMode: mdModeForToggle,
        notebookMode: nbModeForToggle,
        structuredMode: stModeForToggle,
      }),
    );
    const asDatabricks = this.nativeToolbarAsDatabricks?.(file, uiNativeKind, nativeDoc);
    const nativeIsNotebook = Boolean(
      uiNativeKind === "notebook" ||
      (uiNativeKind === "code" && (nativeDoc?.kind === "notebook" || (asDatabricks && !this.nativeNotebookSource))),
    );
    const nativeHasNotebookToggle = Boolean(
      uiNativeKind && (isNativeNotebookFile(file?.path) || nativeDoc?.isDatabricks === true || asDatabricks),
    );
    const nativeIsCodeView = Boolean(uiNativeKind === "code" && !nativeIsNotebook);
    const dockAckSeq = shared(DOCK_STATE_KEY)?.ackSeq?.[this.nativeSlotId()] ?? 0;
    const tocActive = this._optimisticToc && this._optimisticToc.seq > dockAckSeq
      ? this._optimisticToc.open
      : (nativeDoc?.ready && typeof nativeDoc.tocOpen === "boolean"
          ? nativeDoc.tocOpen
          : Boolean(this._lastKnownTocOpen));
    const wrapActive = this._optimisticWrap && this._optimisticWrap.seq > dockAckSeq
      ? this._optimisticWrap.wrap
      : Boolean(nativeDoc?.wrap);
    const pdfPageLabel = nativeDoc?.total > 0 ? `${nativeDoc.page || 1} / ${nativeDoc.total}` : "PDF";
    const pdfZoomLabel = Number.isFinite(nativeDoc?.zoom) && !nativeDoc?.autoScales
      ? `${Math.round(nativeDoc.zoom * 100)}%`
      : "Fit";
    const compactOpenIn = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 440;
    const baseOpenSpec = hideActions ? null : typeof this.viewerOpenSpec === "function"
      ? this.viewerOpenSpec(t, { compact: compactOpenIn })
      : (editors.length > 0
          ? {
              triggerLabel: "Open in",
              accessibilityLabel: "Open in an editor",
              width: 184,
              choices: editors.map((e) => ({
                id: e.bundle,
                label: e.name,
                iconSpec: editorIcon(e, { light: isLight(t.background), hasBetterIcons: Boolean(this.fileIcons) }),
              })),
              runChoice: (bundle) => {
                if (this.isClosed || this.notebookClosed) return;
                this.openInEditor(editors.find((e) => e.bundle === bundle), file.path);
              },
            }
          : null);
    const ENGINE_TOGGLE_ID = "__herdr_toggle_engine__";
    const openSpec = canToggleEngineInMenu
      ? (baseOpenSpec
          ? {
              ...baseOpenSpec,
              width: Math.max(baseOpenSpec.width ?? 196, 212),
              choices: [
                ...baseOpenSpec.choices,
                {
                  id: ENGINE_TOGGLE_ID,
                  label: this.nativeGpuiOverride ? "Use Native Preview Engine" : "Use Legacy GPUI Engine",
                  icon: "layers",
                  divided: true,
                },
              ],
              runChoice: (choiceId, cx) => {
                if (choiceId === ENGINE_TOGGLE_ID) {
                  this.setNativeFallback(!this.nativeGpuiOverride, cx);
                  return;
                }
                baseOpenSpec.runChoice(choiceId, cx);
              },
            }
          : {
              triggerLabel: "Options",
              accessibilityLabel: "Preview engine options",
              width: 212,
              choices: [
                {
                  id: ENGINE_TOGGLE_ID,
                  label: this.nativeGpuiOverride ? "Use Native Preview Engine" : "Use Legacy GPUI Engine",
                  icon: "layers",
                },
              ],
              runChoice: (choiceId, cx) => {
                if (choiceId === ENGINE_TOGGLE_ID) this.setNativeFallback(!this.nativeGpuiOverride, cx);
              },
            })
      : baseOpenSpec;
    const showBrowser = !hideActions && Boolean(this.browserOpenRequest?.());
    const hairlineSep = () => div().w(1).h(12).flex_none().bg(t.border);
    return h_flex()
      .id("viewer-actions")
      .gap(compact ? 4 : 6)
      .flex_wrap()
      .justify_end()
      .max_w_full()
      .min_w(0)
      .items_center()
      .when(showBack, (el) =>
        el.child(
          IconButton({
            id: `viewer-back-${this.viewerId}`,
            icon: "chevron-left",
            label: "Back to the section the link left",
            small: true,
            size: 24,
            focus: this.backFocus,
            hovered: this.hoveredAction === "back",
            onHover: (hovered, cx) => {
              if (this.isClosed || this.notebookClosed) return;
              const next = hovered ? "back" : this.hoveredAction === "back" ? null : this.hoveredAction;
              if (next === this.hoveredAction) return;
              this.hoveredAction = next;
              cx.notify();
            },
            onClick: (cx) => {
              if (sameNavigation(request, this.viewerEntry()) || !request?.file) this.goBack(cx);
            },
          }),
        ),
      )
      .when(holding && this.linkVerifySlow, (el) =>
        el.child(div().text_size(TEXT.small).text_color(t.muted).px(4).child("Verifying…")),
      )
      .when(this._nativeStalled && Boolean(uiNativeKind), (el) => el
        .child(TextButton({ id: "viewer-header-retry", label: "Retry", onClick: c => enabled() && this.retryNative(c) }))
        .child(TextButton({ id: "viewer-header-legacy", label: "Use Legacy", onClick: c => enabled() && this.setNativeFallback(true, c) })))
      .when(uiNativeKind === "pdf", (el) =>
        el
          .child(
            TextButton({
              id: "viewer-native-pdf-pages",
              icon: "list",
              label: compact ? "" : "Pages",
              active: Boolean(nativeDoc?.sidebarOpen),
              onClick: (cx) => command("pdf.toggleOutline", undefined, cx),
            }),
          )
          .when(!veryNarrowPdf, (inner) =>
            inner
              .child(IconButton({ id: "viewer-native-pdf-prev", icon: "chevron-left", label: "Previous page", small: true, onClick: (cx) => command("pdf.prevPage", undefined, cx) }))
              .child(
                div()
                  .px(4)
                  .text_size(TEXT.small)
                  .text_color(t.muted)
                  .whitespace_nowrap()
                  .child(pdfPageLabel),
              )
              .child(IconButton({ id: "viewer-native-pdf-next", icon: "chevron-right", label: "Next page", small: true, onClick: (cx) => command("pdf.nextPage", undefined, cx) })),
          )
          .when(!narrowPdf, (inner) =>
            inner
              .child(hairlineSep())
              .child(IconButton({ id: "viewer-native-pdf-zout", icon: "minus", label: "Zoom out", small: true, onClick: (cx) => command("pdf.zoomOut", undefined, cx) }))
              .child(TextButton({ id: "viewer-native-pdf-zfit", label: pdfZoomLabel, onClick: (cx) => command("pdf.zoomReset", undefined, cx) }))
              .child(IconButton({ id: "viewer-native-pdf-zin", icon: "plus", label: "Zoom in", small: true, onClick: (cx) => command("pdf.zoomIn", undefined, cx) })),
          ),
      )
      .when(uiNativeKind === "markdown" && !veryNarrowPdf, (el) =>
        el.child(
          TextButton({
            id: "viewer-native-md-copy",
            icon: "copy",
            label: compact ? "" : "Copy",
            onClick: (cx) => command("web.copyAll", undefined, cx),
          }),
        ),
      )
      .when(uiNativeKind === "table" && !veryNarrowPdf, (el) =>
        el
          .child(
            h_flex()
              .items_center()
              .gap(1)
              .child(TextButton({ id: "viewer-native-table-tsv", icon: "copy", label: narrowPdf ? "" : "TSV", onClick: (cx) => command("table.copyTsv", undefined, cx) }))
              .when(!narrowPdf, (inner) =>
                inner
                  .child(hairlineSep())
                  .child(TextButton({ id: "viewer-native-table-md", label: "MD", onClick: (cx) => command("table.copyMarkdown", undefined, cx) })),
              ),
          ),
      )
      .when(uiNativeKind === "archive" && !veryNarrowPdf, (el) =>
        el.child(
          TextButton({
            id: "viewer-native-arc-copy",
            icon: "copy",
            label: compact ? "" : "Copy",
            onClick: (cx) => command("archive.copyListing", undefined, cx),
          }),
        ),
      )
      .when(nativeIsNotebook, (el) =>
        el.child(
          TextButton({
            id: "viewer-native-nb-toc",
            icon: "list",
            label: compact ? "" : "TOC",
            tooltip: "Table of Contents",
            active: tocActive,
            onClick: (cx) => {
              const nextOpen = !tocActive;
              const res = command("notebook.toggleToc", { flag: nextOpen }, cx);
              if (res?.queued) {
                this._optimisticToc = { open: nextOpen, seq: res.seq };
                this._lastKnownTocOpen = nextOpen;
                cx.notify();
              }
            },
          }),
        ),
      )
      .when(nativeHasNotebookToggle, (el) =>
        el.child(
          segmented("viewer-native-notebook", t, 28, nbSegW, this.nativeNotebookSource ? 1 : 0)
            .child(TextButton({
              id: "viewer-native-nb-view",
              segmentWidth: nbSegW,
              label: "Notebook",
              active: !this.nativeNotebookSource,
              onClick: showNotebook(false),
            }))
            .child(TextButton({
              id: "viewer-native-nb-source",
              segmentWidth: nbSegW,
              label: "Source",
              active: Boolean(this.nativeNotebookSource),
              onClick: showNotebook(true),
            })),
        ),
      )
      .when(nativeIsCodeView, (el) =>
        el
          .child(
            TextButton({
              id: "viewer-native-code-wrap",
              label: "Wrap",
              tooltip: wrapActive ? "Word Wrap: On (click for horizontal scrolling)" : "Word Wrap: Off (click to wrap long lines)",
              active: wrapActive,
              onClick: (cx) => {
                const nextWrap = !wrapActive;
                const res = command("code.toggleWrap", { flag: nextWrap }, cx);
                if (res?.queued) {
                  this._optimisticWrap = { wrap: nextWrap, seq: res.seq };
                  cx.notify();
                }
              },
            }),
          )
          .when(Boolean(nativeDoc?.expandableHunks > 0) && !veryNarrowPdf, (inner) =>
            inner.child(
              TextButton({
                id: "viewer-native-code-hunks",
                label: nativeDoc?.allHunksOpen ? "Hide Hunks" : "Expand Hunks",
                active: Boolean(nativeDoc?.allHunksOpen),
                onClick: (cx) => command("code.toggleAllHunks", undefined, cx),
              }),
            ),
          )
          .child(
            TextButton({
              id: "viewer-native-code-copy",
              icon: "copy",
              label: compact ? "" : "Copy",
              onClick: (cx) => command("code.copySelected", undefined, cx),
            }),
          ),
      )
      .when(uiNativeKind === "tree" && !veryNarrowPdf, (el) =>
        el
          .child(TextButton({ id: "viewer-native-tree-expand", label: "Expand", onClick: (cx) => command("tree.expandAll", undefined, cx) }))
          .child(TextButton({ id: "viewer-native-tree-collapse", label: "Collapse", onClick: (cx) => command("tree.collapseAll", undefined, cx) }))
          .when(!narrowPdf, (inner) =>
            inner
              .child(hairlineSep())
              .child(TextButton({ id: "viewer-native-tree-copy-path", icon: "copy", label: "Path", onClick: (cx) => command("tree.copyPath", undefined, cx) }))
              .child(TextButton({ id: "viewer-native-tree-copy-val", label: "Value", onClick: (cx) => command("tree.copyValue", undefined, cx) })),
          ),
      )
      .when(uiNativeKind === "archive", (el) =>
        el.child(
          segmented("viewer-native-archive", t, 28, segW, nativeDoc?.viewMode === "flat" ? 1 : 0)
            .child(TextButton({ id: "viewer-native-arc-tree", segmentWidth: segW, label: "Tree", active: nativeDoc?.viewMode !== "flat", onClick: (cx) => command("archive.setView", { str: "tree" }, cx) }))
            .child(TextButton({ id: "viewer-native-arc-flat", segmentWidth: segW, label: "Flat", active: nativeDoc?.viewMode === "flat", onClick: (cx) => command("archive.setView", { str: "flat" }, cx) })),
        ),
      )
      .when(nativeEligibleOffice, (el) =>
        el.child(
          segmented("viewer-native-office", t, 28, qlSegW, this.nativeGpuiOverride ? 1 : 0)
            .child(TextButton({ id: "viewer-office-ql", segmentWidth: qlSegW, label: "Quick Look", active: !this.nativeGpuiOverride, onClick: (cx) => enabled() && this.setNativeFallback(false, cx) }))
            .child(TextButton({
              id: "viewer-office-gpui",
              segmentWidth: qlSegW,
              label: isOfficeSlideQuickLook(file.path) ? "Slides" : (isOfficeDocQuickLook(file.path) ? "Reader" : "GPUI"),
              active: Boolean(this.nativeGpuiOverride),
              onClick: (cx) => enabled() && this.setNativeFallback(true, cx),
            })),
        ),
      )
      .when(Boolean(uiNativeKind === "media" && nativeDoc?.error), (el) =>
        el.child(
          TextButton({
            id: "viewer-media-fallback-gpui",
            label: "Use GPUI Player",
            active: true,
            onClick: (cx) => enabled() && this.setNativeFallback(true, cx),
          }),
        ),
      )
      .when(Boolean(this.notebookCandidate && !nativeHasNotebookToggle && !hideActions), (el) =>
        el.child(
          segmented("viewer-notebook", t, 28, nbSegW, this.notebookView() === "notebook" ? 0 : 1)
            .child(TextButton({ id: "viewer-view-notebook", segmentWidth: nbSegW, label: "Notebook", active: this.notebookView() === "notebook", onClick: (cx) => enabled() && this.notebookView() !== "notebook" && this.setNotebookView("notebook", cx) }))
            .child(TextButton({ id: "viewer-view-source", segmentWidth: nbSegW, label: "Source", active: this.notebookView() === "source", onClick: (cx) => enabled() && this.notebookView() !== "source" && this.setNotebookView("source", cx) })),
        ),
      )
      .when(markdown && !hideActions, (el) =>
        el.child(
          segmented("viewer-view", t, 28, segW, previewing ? 0 : 1)
            .child(TextButton({ id: "viewer-view-preview", segmentWidth: segW, label: "Preview", active: previewing, onClick: showView("preview") }))
            .child(TextButton({ id: "viewer-view-code", segmentWidth: segW, label: "Code", active: !previewing, onClick: showView("code") })),
        ),
      )
      .when(structured && !hideActions, (el) =>
        el.child(
          segmented("viewer-structured-view", t, 28, segW, structuredPreviewing ? 0 : 1)
            .child(TextButton({ id: "viewer-view-preview", segmentWidth: segW, label: "Preview", active: structuredPreviewing, onClick: showStructured("preview") }))
            .child(TextButton({ id: "viewer-view-code", segmentWidth: segW, label: "Code", active: !structuredPreviewing, onClick: showStructured("code") })),
        ),
      )
      .when(canCopy, (el) =>
        el.child(
          TextButton({
            id: "viewer-copy",
            label: copyLabel,
            active: hasSelection && !this.copiedAction,
            onClick: (cx) => enabled() && this.copyPreview(cx),
          }),
        ),
      )
      .when(openable.length > 0 && !hideActions, (el) =>
        el.child(
          TextButton({
            id: "viewer-show-old",
            label: "Expand All",
            active: allOpen,
            onClick: (cx) => {
              if (!enabled()) return;
              this.openHunks = new Set(allOpen ? [] : openable);
              this.openHunksVersion = (this.openHunksVersion ?? 0) + 1;
              cx.notify();
            },
          }),
        ),
      )
      .when(showBrowser || Boolean(openSpec), (el) => {
        const hasLeadingActions = Boolean(
          showBack ||
          uiNativeKind === "pdf" ||
          (uiNativeKind === "markdown" && !veryNarrowPdf) ||
          (uiNativeKind === "table" && !veryNarrowPdf) ||
          (uiNativeKind === "archive" && !veryNarrowPdf) ||
          nativeIsNotebook ||
          nativeHasNotebookToggle ||
          nativeIsCodeView ||
          (uiNativeKind === "tree" && !veryNarrowPdf) ||
          uiNativeKind === "archive" ||
          nativeEligibleOffice ||
          (uiNativeKind === "media" && nativeDoc?.error) ||
          (this.notebookCandidate && !nativeHasNotebookToggle) ||
          markdown ||
          structured ||
          canCopy ||
          openable.length > 0,
        );
        return el.when(hasLeadingActions, (inner) => inner.child(hairlineSep()));
      })
      .when(showBrowser, (el) =>
        el.child(TextButton({ id: "viewer-open-browser", icon: BROWSER_GLOBE, label: "Open in Browser", onClick: () => enabled() && this.openInBrowser() })),
      )
      .when(!ultraNarrow && Boolean(openSpec), (el) => {
        if (holding) return el.child(MenuButton({ id: "viewer-open-in-trigger", label: openSpec.triggerLabel, hovered: false }));
        return el.child(
          this.chooser({
            id: "viewer-open-in",
            accessibilityLabel: openSpec.accessibilityLabel,
            width: openSpec.width,
            offsetTop: this.headerShowsTitle(this.viewerPaneCount()) ? 12 : 6,
            staggerRows: false,
            triggerFocus: this.openInTriggerFocus,
            trigger: MenuButton({
              id: "viewer-open-in-trigger",
              label: openSpec.triggerLabel,
              hovered: this.hoveredAction === "open-in",
              onHover: (hovered, cx) => {
                if (this.isClosed || this.notebookClosed) return;
                const next = hovered ? "open-in" : this.hoveredAction === "open-in" ? null : this.hoveredAction;
                if (next === this.hoveredAction) return;
                this.hoveredAction = next;
                cx.notify();
              },
            }),
            choices: openSpec.choices,
            onChoose: (choiceId, cx) => enabled() && openSpec.runChoice(choiceId, cx),
          }),
        );
      })
      // The magnifier stays last so its popup anchors at the pane's right edge.
      // Hide Find magnifier for empty tabs, non-searchable native kinds (image, media, quicklook), and blocked links.
      .when(Boolean(file) && !hideActions && nativeKind !== "image" && nativeKind !== "media" && nativeKind !== "quicklook", (el) =>
        el.child(this.findPopup()),
      );
  },

  viewerView(cx) {
    const t = palette();
    const head = this.viewerHead();
    const nav = this.navigation;
    const rev = this.nativeDocRev;
    const panesInTab = this.viewerPaneCount();
    const inHeader = this.headerShowsTitle(panesInTab);
    const root = opaqueContent(
      v_flex()
        .id("echo-files-viewer")
        .relative()
        .size_full()
        .min_w(0)
        .min_h(0)
        .overflow_hidden()
        .text_color(t.foreground)
        .text_size(TEXT.body)
        .track_focus(this.findFocus)
        // Deep Input scope, so a bound Cmd+F reaches this viewer before the
        // native editor's own Search; only under the Liquid Glass layout.
        .when(shared("layout") === "echo", (el) => el.key_context("EchoFileViewer"))
        .on_size_change(({ width }, cx) => {
          if (!this.currentNavigation(nav) || this.nativeDocRev !== rev) return;
          const logical = width / safeZoom();
          if (!Number.isFinite(logical) || logical <= 0 || this.findWidth === logical) return;
          const prev = this.findWidth;
          this.findWidth = logical;
          const crossed =
            prev == null ||
            VIEWER_WIDTH_BREAKPOINTS.some((bp) => (prev < bp) !== (logical < bp));
          if (this.find?.open || crossed) cx.notify();
        })
        .when((this.find?.open && !this.find?.motion?.exiting) || (shared("layout") !== "echo" && !this.usesNativeEditor()), (el) =>
          el.on_key_down((e, cx) => {
            if (!this.actionsEnabled(nav, rev)) return;
            if (this.find?.open && !this.find?.motion?.exiting) {
              if (e.keystroke === "escape") {
                cx.stop_propagation();
                this.closeFind(cx);
                return;
              } else if (e.keystroke === "cmd-g" || e.keystroke === "cmd-shift-g") {
                cx.stop_propagation();
                this.stepFind(e.keystroke === "cmd-shift-g" ? -1 : 1, cx);
                return;
              }
            }
            if (shared("layout") !== "echo" && !this.find?.open && !this.usesNativeEditor() && e.keystroke === "cmd-c" && this.hasActiveSelection()) {
              cx.stop_propagation();
              this.copyPreview(cx, { selectionOnly: true });
            }
          }),
        )
        .when(!this.usesNativeEditor(), (el) =>
          el.on_action("echo-files.copy-preview", (_e, cx) => {
            if (!this.actionsEnabled(nav, rev) || this.usesNativeEditor() || !this.hasActiveSelection()) return;
            cx.stop_propagation();
            this.copyPreview(cx, { selectionOnly: true });
          }),
        )
        .on_action("echo-files.new-tab", (_e, cx) => {
          if (this.isClosed || this.notebookClosed) return;
          cx.stop_propagation();
          runTerminal("tab.new");
        })
        .on_action("echo-tabs.request-find", (_e, cx) => {
          if (this.isClosed || this.notebookClosed) return;
          cx.stop_propagation();
          if (this.actionsEnabled(nav, rev)) this.openFind(cx);
        }),
      t, panesInTab,
    );
    const narrowBar = Number.isFinite(this.findWidth) && this.findWidth > 0 && this.findWidth < 560;
    if (!inHeader && head)
      root.child(
        h_flex()
          .id("viewer-bar")
          .when(!narrowBar, (el) => el.h(30))
          .when(narrowBar, (el) => el.min_h(30).py(3).flex_wrap())
          .flex_none()
          .px(10)
          .gap(narrowBar ? 6 : 8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .text_size(TEXT.small)
          .child(
            FileIcon({ icons: this.fileIcons, path: (this.file ?? this.viewerEntry()?.file ?? this.viewerFile)?.path ?? "", color: t.dim, t }),
          )
          .child(
            div()
              .min_w(120)
              .flex_1()
              .truncate()
              .font_medium()
              .tooltip(head.detail ? `${head.title} — ${head.detail}` : head.title)
              .child(head.title),
          )
          .when(Boolean(head.detail) && !narrowBar, (el) =>
            el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(head.detail)),
          )
          .child(
            div()
              .flex_none()
              .ml_auto()
              .max_w_full()
              .child(this.viewerActions(t)),
          ),
      );
    // Dedicated non-overlapping top strip for the Liquid Glass actions capsule when the pane
    // header carries the file title: leading edge carries quiet file context (no empty strip),
    // trailing edge holds the sculpted 34px (radius 17) Liquid Glass actions capsule.
    if (inHeader) {
      const leadingMeta = this.viewerLeadingMeta(t);
      root.child(
        h_flex()
          .id("viewer-actions-row")
          .flex_none()
          .w_full()
          .min_w(0)
          .px(12)
          .py(5)
          .gap(10)
          .when(Boolean(leadingMeta), (el) => el.justify_between())
          .when(!leadingMeta, (el) => el.justify_end())
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .when(Boolean(leadingMeta), (el) => el.child(leadingMeta))
          .child(
            div()
              .id("viewer-actions-capsule")
              .flex_none()
              .max_w_full()
              .min_w(0)
              .rounded(17)
              .bg(t.surface)
              .child(
                glassSurface(
                  h_flex().min_h(34).px(3).py(1).items_center().max_w_full(),
                  t,
                  17,
                  "toolbar",
                  (surface) => surface.child(this.viewerActions(t, { singleRow: true })),
                ),
              ),
          ),
      );
    }
    const nativeKind = this.activeNativeKind();
    const isRemoteNative = Boolean(this.file?.on && nativeKind && nativeKind !== "m0-probe");
    const remoteStageErr = isRemoteNative ? this.remoteStage?.error : null;
    const current = () => this.currentNavigation(nav) && this.nativeDocRev === rev && this.activeNativeKind() === nativeKind;
    const holding = this.freezingDisplay();
    const dockSlotId = this.nativeSlotId();
    const registered = shared(DOCK_SLOTS_KEY)?.[dockSlotId];
    const dockActive = this.isDockActive() || Boolean(holding && nativeKind && registered?.kind);
    const pathless = !dockActive && nativeKind && current() && !this.linkBlocked;
    let bodyHost = root;
    let dockSnap = null;
    let dockSnapKey = null;
    let dockSnapBox = null;
    if (!holding && !dockActive && !pathless && registered && !checking()) {
      cx.spawn(async () => {
        if (current() && !this.isDockActive()) this.syncDockSlotFast();
      });
    }
    if (dockActive || pathless) {
      if (!this.viewerEntry()?.tab && !this._dockClaimTimer && typeof cx?.timer?.after === "function") {
        cx.spawn(async c => {
          if (!current() || this._dockClaimTimer) return;
          this._dockClaimTimer = c.timer.after(120, nextCx => {
            this._dockClaimTimer = null;
            if (!current()) return;
            this.claimTab();
            nextCx.notify();
          });
        });
      }
      const { owner, order, zoom, hostWin, key } = this.dockLayout();
      const ownerKey = JSON.stringify(owner);
      const snapDockEpoch = this._dockEpoch;
      const snapPopoverOpen = Boolean(this.openMenu);
      const isCurrentCallback = () => {
        if (holding || !current() || this._dockEpoch !== snapDockEpoch || this.linkBlocked ||
            Boolean(this.openMenu) !== snapPopoverOpen || this.isDockActive() !== dockActive) return false;
        const active = spaces().find(s => s.active);
        const tab = active?.tabs?.find(t => t.active)?.id;
        return (!tab || tab === owner.tab) && (!owner.space || active?.id === owner.space) &&
          (!owner.pane || this.ownedPane({ ...this.viewerEntry(), tab: owner.tab }) === owner.pane) &&
          JSON.stringify(this.dockLayout().owner) === ownerKey;
      };
      const baseMeta = holding ? registered : pathless ? owner : { ...owner, ...this.dockDocument(nav, nativeKind, rev) };
      const metaKey = JSON.stringify(baseMeta);
      if (!holding && (metaKey !== this._lastDockMetaKey || !registered)) {
        cx.spawn(async () => {
          if (!isCurrentCallback()) return;
          this._hadNativeDockSlot = true;
          this._lastDockMetaKey = metaKey;
          rememberDockSlot(dockSlotId, baseMeta, pathless);
          flushNativeDock();
        });
      }
      const measure = (size, bounds, cx) => {
        if (!isCurrentCallback() || !(size?.width > 0 && size?.height > 0)) return;
        cx.spawn(async () => {
          if (!isCurrentCallback()) return;
          if (size.width >= 100 && size.height >= 72) this.measurementEpoch = null;
          const patch = { ...baseMeta, size: { width: size.width, height: size.height }, ...(bounds && { bounds }) };
          if (rememberDockSlot(dockSlotId, patch, pathless)) flushNativeDock();
        });
      };
      const reportBounds = (event, cx) => {
        if (!hostWin || !event?.bounds) return;
        const { x, y, width, height } = event.bounds;
        measure(event.bounds, { x, y, width, height, window: { width: hostWin.width, height: hostWin.height }, order, key }, cx);
      };
      const dockState = shared(DOCK_STATE_KEY);
      const snapDoc = dockState?.snapshotDocs?.[dockSlotId];
      const slotDoc = dockState?.docs?.[dockSlotId];
      let rawSnap = null;
      const snapKindOk = (!nav.fromLink && !snapDoc?.kind) || snapDoc?.kind === baseMeta.kind;
      const snapSourceOk = (!nav.fromLink && snapDoc?.forceSource == null) || snapDoc?.forceSource === baseMeta.forceSource;
      let snapSizeOk = true;
      const curSlotEntry = registered?.windowKey === owner.windowKey && registered.pane === owner.pane ? registered : null;
      const curBounds = curSlotEntry?.bounds ?? null;
      const curSize = curSlotEntry?.size ?? curBounds ?? null;
      if (snapDoc && curSize?.width > 0 && curSize?.height > 0 && snapDoc.width > 0 && snapDoc.height > 0) {
        const scale = snapDoc.scale > 0 ? snapDoc.scale : 1;
        const snapW = snapDoc.width / scale;
        const snapH = snapDoc.height / scale;
        const wDrift = Math.abs(snapW - curSize.width) / Math.max(curSize.width, 1);
        const hDrift = Math.abs(snapH - curSize.height) / Math.max(curSize.height, 1);
        const aspectSnap = snapW / Math.max(snapH, 1);
        const aspectCur = curSize.width / Math.max(curSize.height, 1);
        const aspectDrift = Math.abs(aspectSnap - aspectCur) / Math.max(aspectCur, 0.01);
        if (wDrift > 0.12 || hDrift > 0.12 || aspectDrift > 0.08) snapSizeOk = false;
        else if (
          curBounds &&
          Number.isFinite(curBounds.x) &&
          Number.isFinite(curBounds.y) &&
          Number.isFinite(snapDoc.relX) &&
          Number.isFinite(snapDoc.relY) &&
          Math.abs(snapDoc.relX - curBounds.x) <= 2 &&
          Math.abs(snapDoc.relY - curBounds.y) <= 2 &&
          Math.abs(snapW - curBounds.width) <= 2 &&
          Math.abs(snapH - curBounds.height) <= 2
        ) {
          const z = zoom > 0 ? zoom : 1;
          dockSnapBox = {
            left: (snapDoc.relX - curBounds.x) / z,
            top: (snapDoc.relY - curBounds.y) / z,
            width: snapW / z,
            height: snapH / z,
          };
        }
      }
      if (dockActive && snapDoc && snapDoc.logicalId === baseMeta.logicalId && snapDoc.docVersion === baseMeta.docVersion && snapKindOk && snapSourceOk && snapSizeOk) {
        rawSnap = snapDoc.path;
      } else if (dockActive && !nav.fromLink && !dockState?.snapshotDocs && slotDoc?.ready === true && slotDoc?.filePath === baseMeta.filePath) {
        rawSnap = dockState?.snapshots?.[dockSlotId] ?? null;
      }
      const homeDir = hostAppHome();
      if (homeDir && typeof rawSnap === "string" && rawSnap.startsWith(`${homeDir}/`)) {
        dockSnap = rawSnap.slice(homeDir.length + 1);
      }
      dockSnapKey = `${nav.navId}|${baseMeta.fileRoot}|${baseMeta.logicalId}|${baseMeta.docVersion}|${baseMeta.kind}|${baseMeta.forceSource ? "1" : "0"}|${snapDoc?.width ?? 0}x${snapDoc?.height ?? 0}`;
      if (dockSnap && (!this._shownDockSnap || this._shownDockSnap.key !== dockSnapKey || this._shownDockSnap.path !== dockSnap)) {
        const nextSnapPath = dockSnap;
        const nextSnapKey = dockSnapKey;
        const nextSnapBox = dockSnapBox;
        cx.spawn(async (taskCx) => {
          if (!isCurrentCallback()) return;
          if (this._shownDockSnap && this._shownDockSnap.key === nextSnapKey && this._shownDockSnap.path !== nextSnapPath) {
            this._prevDockSnap = { key: nextSnapKey, path: this._shownDockSnap.path, box: this._shownDockSnap.box ?? null };
            this._prevDockSnapTimer?.cancel?.();
            if (typeof taskCx?.timer?.after === "function") {
              this._prevDockSnapTimer = taskCx.timer.after(350, (doneCx) => {
                this._prevDockSnapTimer = null;
                this._prevDockSnap = null;
                if (!this.isClosed && !this.notebookClosed) doneCx?.notify?.();
              });
            }
          } else if (!this._shownDockSnap || this._shownDockSnap.key !== nextSnapKey) {
            this._prevDockSnap = null;
            this._prevDockSnapTimer?.cancel?.();
            this._prevDockSnapTimer = null;
          }
          this._shownDockSnap = { key: nextSnapKey, path: nextSnapPath, box: nextSnapBox ?? null };
        });
      }
      bodyHost = v_flex()
        .id(`preview-dock-slot:${dockSlotId}:${ownerKey}:${this.measurementId ?? 0}`)
        .flex_1()
        .min_h(0)
        .relative()
        .overflow_hidden()
        .on_window_mouse_move(reportBounds)
        .on_mouse_down("left", reportBounds)
        .on_mouse_down_out(reportBounds)
        .on_size_change((size, cx) => measure(size, null, cx));
    }
    let activeLoadingKey = null;
    const renderLoading = (loadingKey, label = "Loading…") => {
      activeLoadingKey = loadingKey;
      if (this._loadingRevealed && this._loadingRevealKey === loadingKey) {
        return PreviewLoading(label, t);
      }
      return div().id("viewer-loading-grace").flex_1().min_h(0).bg(t.surface);
    };
    if (holding && dockActive) {
      bodyHost.child(div().flex_1().min_h(0).bg(t.surface));
    } else if (dockActive && nativeKind !== "m0-probe") {
      const dockState = shared(DOCK_STATE_KEY);
      const pendingKey = this.nativePendingKey();
      const dockVisibleForCurrent = this.nativeReady(dockState);
      const canWait = this.canWaitForNativePreview(dockState);
      const needsReconcile = !checking() && (
        this._nativePendingKey !== pendingKey ||
        (dockVisibleForCurrent && (Boolean(this._nativePendingTimer) || Boolean(this._nativeStalled))) ||
        (!dockVisibleForCurrent && canWait && !this._nativeStalled && this._nativePendingTimerKey !== pendingKey) ||
        (!dockVisibleForCurrent && !canWait && Boolean(this._nativePendingTimer))
      );
      if (needsReconcile && typeof cx?.spawn === "function") {
        cx.spawn(async (taskCx) => {
          if (current()) this.reconcileNativePending(taskCx);
        });
      }
      const stalled = Boolean(
        !dockVisibleForCurrent &&
        !dockSnap &&
        canWait &&
        this._nativeStalled &&
        this._nativePendingKey === pendingKey,
      );
      if (dockVisibleForCurrent || dockSnap) {
        bodyHost.child(div().flex_1().min_h(0).bg(t.surface));
      } else if (stalled) {
        bodyHost.child(
          PreviewNotice(
            {
              id: "viewer-native-stalled",
              tone: "caution",
              title: "Native Preview Unavailable",
              body: "The native preview did not appear in time.",
              actions: [
                {
                  id: "viewer-native-retry",
                  label: "Retry",
                  primary: true,
                  onClick: retryCx => current() && this.retryNative(retryCx),
                },
                {
                  id: "viewer-native-use-legacy",
                  label: "Use Legacy Preview",
                  onClick: fallbackCx => current() && this.setNativeFallback(true, fallbackCx),
                },
              ],
            },
            t,
          ),
        );
      } else {
        bodyHost.child(renderLoading(`native:${pendingKey ?? `${this.file?.path ?? ""}:${this.nativeDocRev ?? 1}`}`, "Loading…"));
      }
    }
    else if (isRemoteNative && remoteStageErr) {
      bodyHost.child(
        PreviewNotice(
          {
            id: "viewer-remote-stage-error",
            tone: "caution",
            title: "Remote Preview Unavailable",
            body: remoteStageErr,
            actions: [{
              id: "viewer-remote-retry", label: "Retry", primary: true,
              onClick: retryCx => {
                if (!current() || this.staging) return;
                this.syncRemoteNativeStage(retryCx, nativeKind);
                retryCx.notify();
              },
            }],
          },
          t,
        ),
      );
    }
    else if (isRemoteNative) {
      bodyHost.child(
        renderLoading(
          `remote:${this.file.on}:${this.file.path}:${this.notebookGeneration ?? 0}`,
          `Staging ${baseName(this.file.path)} from ${this.file.on}…`,
        ),
      );
    }
    else if (this.linkBlocked) {
      bodyHost.child(
        PreviewNotice(
          {
            id: "viewer-link-blocked",
            tone: "error",
            title: "Unable to Preview File",
            body: this.linkBlocked,
            actions: [
              {
                id: "viewer-link-retry",
                label: "Retry",
                primary: true,
                onClick: (retryCx) => {
                  if (!current() || !this.linkBlocked) return;
                  this._dockEpoch = (this._dockEpoch ?? 0) + 1;
                  this.linkBlocked = null;
                  this.problem = null;
                  this.readFile(retryCx);
                  this.syncDockSlotFast();
                  retryCx?.notify?.();
                },
              },
            ],
          },
          t,
        ),
      );
    }
    else if (this.isUnverifiedLocalLink() && !holding && this.file) {
      bodyHost.child(renderLoading(`link:${notebookFileKey(this.file)}:${this.linkVerifySeq ?? 0}`, "Loading…"));
    }
    else if (this.file && isImage(this.file.path)) bodyHost.child(this.imageView(renderLoading));
    else if (this.file && isPdf(this.file.path)) bodyHost.child(this.pdfView());
    else if (this.file && isMediaPreviewFile(this.file.path)) bodyHost.child(this.mediaView(t));
    else if (this.file && isRichBinaryFile(this.file.path)) bodyHost.child(this.richView(t));
    else if (this.notebookCandidate) bodyHost.child(this.notebookBody(cx));
    else if (
      this.showsStructuredPreview?.() &&
      (!this.problem || (Boolean(this.structuredError) && /\.plist$/i.test(this.file.path) && !this.file.on)) &&
      (this.structuredTree || this.structuredGrid || this.structuredError || this.structuredEmpty || typeof this.text === "string" || (isPythonStructuredFile(this.file.path) && !this.file.on))
    )
      bodyHost.child(this.structuredPreviewView(t));
    else if (this.problem) {
      const unavailable = /no longer available|not found|deleted/i.test(this.problem);
      const caution = /too large|binary|limit|local files only|another machine/i.test(this.problem);
      bodyHost.child(
        PreviewNotice(
          {
            id: "viewer-problem",
            tone: caution ? "caution" : "error",
            title: unavailable ? "File Unavailable" : caution ? "Preview Unavailable" : "Unable to Preview File",
            body: this.problem,
          },
          t,
        ),
      );
    } else if (this.text === undefined) {
      bodyHost.child(
        head
          ? renderLoading(`text:${notebookFileKey(this.file ?? this.viewerFile)}:${this.notebookGeneration ?? 0}`, "Loading…")
          : PreviewNotice({ id: "viewer-empty", tone: "neutral", title: "No File Open", body: "This tab has no file." }, t),
      );
    }
    else if (this.showsPreview()) bodyHost.child(this.previewView());
    else if (this.gutterOn) bodyHost.child(this.linesView());
    else bodyHost.child(v_flex().flex_1().min_h(0).child(Editor.new(this.code).flex_1().min_h(0)));
    const loadingDeferredForResume = Boolean(
      this.needsReadOnShow &&
      !dockActive &&
      !isRemoteNative &&
      !this.isUnverifiedLocalLink() &&
      !this.reading,
    );
    const effectiveLoadingKey = loadingDeferredForResume ? null : activeLoadingKey;
    const needsLoadingReconcile = !checking() && (
      effectiveLoadingKey
        ? (this._loadingRevealKey !== effectiveLoadingKey || (!this._loadingRevealed && this._loadingRevealTimerKey !== effectiveLoadingKey))
        : (Boolean(this._loadingRevealTimer) || this._loadingRevealKey !== null || this._loadingRevealed)
    );
    if (needsLoadingReconcile && typeof cx?.spawn === "function") {
      cx.spawn(async (taskCx) => {
        if (current()) this.reconcileLoadingReveal(taskCx, effectiveLoadingKey);
      });
    }
    // Pre-mount the verified Retina stand-in underneath the native PreviewPanel at all times
    // so hiding the panel for menus, deactivation, drags, or overlays has 0 ms blank flash.
    // Retain the previously decoded same-size snapshot briefly underneath a refreshed path
    // while GPUI decodes the replacement PNG asynchronously.
    if (dockActive && dockSnap) {
      const mountSnap = (snapPath, box) => (
        box
          ? image(snapPath).absolute().left(box.left).top(box.top).w(box.width).h(box.height)
          : image(snapPath).absolute().inset_0().size_full()
      );
      const underlayEntry =
        this._prevDockSnap && this._prevDockSnap.key === dockSnapKey && this._prevDockSnap.path !== dockSnap
          ? this._prevDockSnap
          : this._shownDockSnap && this._shownDockSnap.key === dockSnapKey && this._shownDockSnap.path !== dockSnap
            ? this._shownDockSnap
            : null;
      if (underlayEntry?.path) {
        bodyHost.child(mountSnap(underlayEntry.path, underlayEntry.box ?? dockSnapBox));
      }
      bodyHost.child(mountSnap(dockSnap, dockSnapBox));
    }
    if (bodyHost !== root) root.child(bodyHost);
    return root;
  },
};
