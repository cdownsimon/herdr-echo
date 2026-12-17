// Native macOS preview host docking controller & geometry solver (Option A M1).
// Compiles HerdrPreviewHost.app once into appHome()/cache/echo-files/
// on macOS, docks 1..N borderless NSPanels precisely below each FileViewer's GPUI
// toolbar, routes PDF (PDFKit), Video/Audio (AVKit), and Office/iWork/3D (Quick Look)
// to native Apple backends, keeps Liquid Glass chrome active via keyboard-on/off,
// cuts toast holes, and serves cached stand-in PNGs on drag or overlay.

import * as herdr from "herdr";
import { palette, isDark, renderLook, safeZoom } from "./hig-ui.js";

const appHome = () => herdr.appHome?.() ?? "";
const checking = () => Boolean(herdr.checking?.());
const exec = (...args) => herdr.exec(...args);
const layout = () => herdr.layout?.() ?? null;
const panes = () => herdr.panes?.() ?? [];
const readTextFile = (...args) => herdr.readTextFile(...args);
const settings = () => herdr.settings?.() ?? {};
const setShared = (...args) => herdr.setShared?.(...args);
const shared = (...args) => herdr.shared?.(...args);
const spaces = () => herdr.spaces?.() ?? [];
const appWindow = () => herdr.window?.() ?? null;
const writeTextFile = (...args) => herdr.writeTextFile?.(...args);

export const hostAppHome = appHome;
export const hostWindow = appWindow;

export const MOD_NAME = "echo-files";
export const NATIVE_PREVIEW_KEY = `${MOD_NAME}.native-preview`;
export const NATIVE_PROBE_KEY = `${MOD_NAME}.native-probe`;
export const NATIVE_KEYBOARD_KEY = `${MOD_NAME}.has-keyboard`;
export const DOCK_SLOTS_KEY = `${MOD_NAME}.dock-slots`;
export const DOCK_STATE_KEY = `${MOD_NAME}.dock-state`;
export const DOCK_ERROR_KEY = `${MOD_NAME}.native-error`;
export const NATIVE_QUEUE_BUSY_MSG = "Preview command queue is busy; try again in a moment.";
export const DOCK_SESSION_KEY = `${MOD_NAME}.native-session`;
export const DOCK_CORNER_KEY = `${MOD_NAME}.tab-corner`;

const TAB_CAPTURE = "echo-tabs.drag";
const TOAST_STACK = "echo-toast.stack";
const TOAST_SESSION = "echo-toast.session";
const BROWSER_INSPECTOR_WIDTH = "echo-browser.inspector-width";
const TOAST = { width: 340, shadow: 14, margin: 18, capsule: 60, capsuleRadius: 30, bannerRadius: 22 };
const HOLE_PAD = 2;

const NATIVE_PDF_RE = /\.pdf$/i;
const NATIVE_MEDIA_RE = /\.(?:mp4|mov|webm|mkv|m4v|avi|mp3|m4a|wav|flac|ogg|aac|aiff|aif|caf)$/i;
const NATIVE_MARKDOWN_RE = /\.(?:md|markdown)$/i;
const NATIVE_IMAGE_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tiff?|avif|heic)$/i;
const NATIVE_NOTEBOOK_RE = /\.ipynb$/i;
const OFFICE_DOC_RE = /\.(?:docx|doc|rtf|odt)$/i;
const OFFICE_SLIDE_RE = /\.(?:pptx|ppt|odp)$/i;
const APPLE_QUICKLOOK_RE = /\.(?:pages|numbers|key|usdz|obj|stl|dae)$/i;
const M4_TABLE_TEXT_RE = /\.(?:csv|tsv|tab)$/i;
const M4_TREE_TEXT_RE = /\.(?:json|jsonc|jsonl|ndjson|xml|yaml|yml|toml|plist)$/i;
const M4_TABLE_BIN_RE = /\.(?:xlsx|xls|ods|sqlite|sqlite3|db|parquet)$/i;
const M4_ARCHIVE_RE = /\.(?:zip|tar|tgz|tar\.gz|tar\.bz2|tar\.xz)$/i;
const NON_TEXT_BINARY_RE = /\.(?:7z|rar|dmg|pkg|iso|exe|dll|so|dylib|a|o|wasm|pyc|class|jar|ttf|otf|woff|woff2|eot|icns|app|bin)$/i;

export const isOfficeQuickLookFile = (path) => OFFICE_DOC_RE.test(path ?? "") || OFFICE_SLIDE_RE.test(path ?? "");
export const isOfficeDocQuickLook = (path) => OFFICE_DOC_RE.test(path ?? "");
export const isOfficeSlideQuickLook = (path) => OFFICE_SLIDE_RE.test(path ?? "");
export const isQuickLookFile = (path) => isOfficeQuickLookFile(path) || APPLE_QUICKLOOK_RE.test(path ?? "");
export const isNativeMarkdownFile = (path) => NATIVE_MARKDOWN_RE.test(path ?? "");
export const isNativeImageFile = (path) => NATIVE_IMAGE_RE.test(path ?? "");
export const isNativeNotebookFile = (path) => NATIVE_NOTEBOOK_RE.test(path ?? "");
export const isNativeTableFile = (path) => M4_TABLE_TEXT_RE.test(path ?? "") || M4_TABLE_BIN_RE.test(path ?? "");
export const isNativeTreeFile = (path) => M4_TREE_TEXT_RE.test(path ?? "");
export const isNativeArchiveFile = (path) => M4_ARCHIVE_RE.test(path ?? "");
export const isNativeM4File = (path) => isNativeTableFile(path) || isNativeTreeFile(path) || isNativeArchiveFile(path);
export const isNativeCodeEligibleFile = (path) =>
  Boolean(path) &&
  !NATIVE_PDF_RE.test(path) &&
  !NATIVE_MEDIA_RE.test(path) &&
  !isQuickLookFile(path) &&
  !NATIVE_IMAGE_RE.test(path) &&
  !M4_TABLE_BIN_RE.test(path) &&
  !M4_ARCHIVE_RE.test(path) &&
  !NON_TEXT_BINARY_RE.test(path);

const HOST_SOURCE_FILES = [
  "Info.plist",
  "build.sh",
  "Host.swift",
  "GlassFindBar.swift",
  "PdfSlotView.swift",
  "MediaSlotView.swift",
  "QuickLookSlotView.swift",
  "WebSlotView.swift",
  "main.swift",
  "web/index.html",
  "web/preview.css",
  "web/preview.js",
  "web/notebook-code.js",
  "web/data-views.js",
  "web/mermaid-dark.json",
  "web/mermaid-light.json",
];

let nextCommandSeq = 1;

export function nativePreviewEnabled() {
  if (appWindow()?.platform !== "macos") return false;
  const flag = shared(NATIVE_PREVIEW_KEY);
  if (flag === false) return false;
  if (flag === true) return true;
  const s = settings();
  return s?.nativePreview !== false && s?.["echo-files.nativePreview"] !== false;
}

/**
 * Determines which native M1–M5 backend owns a file, or null to render in GPUI.
 * Both local and remote SSH (`file.on`) files route to native previews (remote files are
 * staged locally via RemoteStageController into a private 0700 cache dir). Opaque binaries stay on GPUI.
 */
export function resolveNativeDocKind(file, options = {}) {
  if (!file?.path || checking() || !nativePreviewEnabled()) return null;
  if (file.on && options?.allowRemote === false) return null;
  if (shared(NATIVE_PROBE_KEY) === true) return "m0-probe";
  if (options?.gpuiFallback === true) return null;
  if (NATIVE_PDF_RE.test(file.path)) return "pdf";
  if (NATIVE_MEDIA_RE.test(file.path)) return "media";
  if (isQuickLookFile(file.path)) return "quicklook";
  if (NATIVE_IMAGE_RE.test(file.path)) return "image";
  if (NATIVE_NOTEBOOK_RE.test(file.path)) return options?.notebookMode === "source" ? "code" : "notebook";
  if (NATIVE_MARKDOWN_RE.test(file.path)) return options?.markdownMode === "code" ? "code" : "markdown";
  if (M4_TABLE_TEXT_RE.test(file.path)) return options?.structuredMode === "code" ? "code" : "table";
  if (M4_TREE_TEXT_RE.test(file.path)) return options?.structuredMode === "code" ? "code" : "tree";
  if (M4_TABLE_BIN_RE.test(file.path)) return "table";
  if (M4_ARCHIVE_RE.test(file.path)) return "archive";
  if (NON_TEXT_BINARY_RE.test(file.path)) return null;
  return "code";
}

export function isNativeEligibleForToggle(file, options = {}) {
  if (!file?.path || !nativePreviewEnabled()) return false;
  return resolveNativeDocKind(file, { ...options, gpuiFallback: false }) !== null;
}

export function hostWindowKey(host) {
  if (!host || !Number.isFinite(host.x) || !Number.isFinite(host.y) || !Number.isFinite(host.width) || !Number.isFinite(host.height)) {
    return null;
  }
  return `${Math.round(host.x)},${Math.round(host.y)},${Math.round(host.width)},${Math.round(host.height)}`;
}

export function readDockDocState(viewerId, expected = null) {
  if (!viewerId) return null;
  const state = shared(DOCK_STATE_KEY);
  const doc = state?.docs?.[viewerId] ?? null;
  if (!expected || !doc) return doc;
  if (expected.logicalId && doc.logicalId && doc.logicalId !== expected.logicalId) return null;
  if (Number.isFinite(expected.viewerEpoch) && Number.isFinite(doc.viewerEpoch) && doc.viewerEpoch !== expected.viewerEpoch) return null;
  if (expected.kind && doc.kind && doc.kind !== expected.kind && !(expected.kind === "code" && doc.kind === "notebook")) return null;
  return doc;
}

export function flushNativeDock() {
  try { herdr.run?.(`${MOD_NAME}.dock-flush`); } catch {}
}

const COALESCEABLE_COMMANDS = new Set(["web.findQuery", "pdf.findQuery", "pdf.zoomSet", "web.scrollAnchor"]);

export function pendingDockCommandCount(viewerId) {
  if (!viewerId) return 0;
  const existing = shared(DOCK_SLOTS_KEY)?.[viewerId];
  if (!existing) return 0;
  const ack = shared(DOCK_STATE_KEY)?.ackSeq?.[viewerId] ?? 0;
  const docId = existing.logicalId ?? existing.filePath ?? "";
  const viewerEpoch = Number.isFinite(existing.viewerEpoch) ? existing.viewerEpoch : 0;
  if (Array.isArray(existing.commands)) {
    return existing.commands.filter(
      (c) => c && c.seq > ack && (c.docId == null || c.docId === docId) && (c.viewerEpoch == null || c.viewerEpoch === viewerEpoch),
    ).length;
  }
  return existing.command && existing.command.seq > ack ? 1 : 0;
}

export function reconcileSharedBusyError(excludeSlotId = null) {
  if (shared(DOCK_ERROR_KEY) !== NATIVE_QUEUE_BUSY_MSG) return false;
  const anyFull = Object.keys(shared(DOCK_SLOTS_KEY) ?? {}).some(
    (id) => id !== excludeSlotId && pendingDockCommandCount(id) >= 16,
  );
  if (!anyFull) {
    setShared(DOCK_ERROR_KEY, null);
    return true;
  }
  return false;
}

export function clearDockCommands(viewerId) {
  if (!viewerId) return;
  const prev = shared(DOCK_SLOTS_KEY);
  if (prev && typeof prev === "object" && prev[viewerId]) {
    const existing = prev[viewerId];
    if (existing.commandsSuspended || (Array.isArray(existing.commands) && existing.commands.length > 0) || existing.command) {
      setShared(DOCK_SLOTS_KEY, {
        ...prev,
        [viewerId]: { ...existing, command: null, commands: [], commandsSuspended: false },
      });
    }
  }
  reconcileSharedBusyError();
}

function matchesViewer(entry, viewer) {
  if (entry.navId == null) return !viewer;
  if (!viewer?.file) return false;
  const { file } = viewer;
  const confined = viewer.fromLink === true && !file.on;
  return entry.navId === (viewer.navId ?? 0) && entry.fromLink === (viewer.fromLink === true) &&
    entry.logicalPath === file.path && entry.remoteMachine === (file.on ?? null) &&
    entry.logicalRoot === (file.root && file.root !== "/" ? file.root : null) &&
    entry.confinedToRoot === confined && (file.on || entry.filePath === file.path) &&
    (!confined || (entry.fileRoot && entry.fileRoot !== "/" && entry.fileRoot === viewer.approvedRoot));
}

export function sendDockCommand(viewerId, name, opts = {}) {
  if (!viewerId || !name) return { queued: false, overflow: false };
  const prev = shared(DOCK_SLOTS_KEY);
  const map = prev && typeof prev === "object" ? { ...prev } : {};
  const existing = map[viewerId];
  const viewer = shared(`${MOD_NAME}.viewers`)?.[viewerId];
  if (!(existing?.kind || existing?.filePath) || !matchesViewer(existing, viewer)) return { queued: false, overflow: false };
  const ack = shared(DOCK_STATE_KEY)?.ackSeq?.[viewerId] ?? 0;
  const docId = existing.logicalId ?? existing.filePath ?? "";
  const viewerEpoch = Number.isFinite(existing.viewerEpoch) ? existing.viewerEpoch : 0;
  let priorQueue = (Array.isArray(existing.commands) ? existing.commands : [existing.command]).filter(
    (c) => c && c.seq > ack && (c.docId == null || c.docId === docId) && (c.viewerEpoch == null || c.viewerEpoch === viewerEpoch),
  );
  // A reloaded module can inherit commands already in flight, including ones we coalesce below.
  const highestQueued = priorQueue.reduce((m, c) => (Number.isFinite(c?.seq) && c.seq > m ? c.seq : m), 0);
  const seq = Math.max(nextCommandSeq, Number.isFinite(ack) ? ack + 1 : 1, highestQueued + 1);
  nextCommandSeq = seq + 1;
  const command = {
    seq,
    name,
    docId,
    viewerEpoch,
    ...(typeof opts.str === "string" ? { str: opts.str } : {}),
    ...(Number.isFinite(opts.num) ? { num: opts.num } : {}),
    ...(typeof opts.flag === "boolean" ? { flag: opts.flag } : {}),
  };
  if (COALESCEABLE_COMMANDS.has(name)) {
    priorQueue = priorQueue.filter((c) => c.name !== name);
  }
  if (priorQueue.length >= 16) {
    // Do not silently evict earlier unacknowledged commands; surface overflow explicitly.
    return { queued: false, overflow: true };
  }
  const commands = [...priorQueue, command];
  map[viewerId] = { ...existing, command, commands, updatedAt: Date.now() };
  setShared(DOCK_SLOTS_KEY, map);
  flushNativeDock();
  return { queued: true, overflow: false, seq };
}

const child = (node, id) => node?.children?.find((n) => n.id === id);
const shellOf = (root) => child(root, "shell");
const workOf = (root) => child(shellOf(root), "work");
const rowOf = (root) => child(workOf(root), "work-body");
const paneFrame = (root) => child(child(rowOf(root), "center"), "main")?.content?.pane;

/** Deterministic FNV-1a 64-bit-ish hex digest for Swift source cache busting (QuickJS-safe). */
export function hashSources(parts) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const part of parts) {
    const text = String(part ?? "");
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export const paneOrder = (list) => list.map((p) => p.pane + (p.zoomed ? "*" : "")).join(",");

// Keep the measured leading corner relative to the work area as the sidebar moves.
function sidebarInset(root, zoom) {
  const shell = shellOf(root);
  const sidebar = child(shell, "sidebar");
  return !sidebar || sidebar.hidden ? 0 : ((sidebar.size?.px ?? 240) + (shell?.gap ?? 0)) * zoom;
}

export function geometryKeys(root, { host, zoom, fullscreen, inspectorWidth, order }) {
  const shell = shellOf(root);
  const work = workOf(root);
  const row = rowOf(root);
  const center = child(row, "center");
  const frame = paneFrame(root);
  const placement = (node) => [node?.hidden, node?.size, node?.padding];
  const cornerKey = JSON.stringify([
    zoom, fullscreen, root?.padding, root?.gap, root?.titlebar,
    placement(shell),
    placement(work), work?.gap, placement(child(work, "toolbar")),
    placement(row), placement(center), center?.gap,
    placement(child(center, "tabs")), placement(child(center, "main")),
    frame?.border?.width, frame?.header?.position, frame?.header?.height, frame?.header?.reveal,
  ]);
  const inspector = child(row, "inspector");
  const key = JSON.stringify([
    cornerKey, sidebarInset(root, zoom),
    inspector?.hidden ? null : [inspector?.size, inspectorWidth, row?.gap],
    frame?.gap, host?.width, host?.height, order,
  ]);
  return { cornerKey, key };
}

export function toastHoles(stack, session, viewport, zoom) {
  if (!Array.isArray(stack) || !viewport || !(zoom > 0)) return [];
  const ceiling = Math.floor(viewport.height / zoom - TOAST.margin - TOAST.shadow);
  const x = Math.max(0, viewport.width / zoom - TOAST.width - TOAST.margin - TOAST.shadow) + TOAST.shadow;
  return stack
    .filter((e) => e?.session === session && Number.isFinite(e.bottom) && e.height > 0)
    .map((e) => {
      const radius = e.height > TOAST.capsule ? TOAST.bannerRadius : TOAST.capsuleRadius;
      const y = ceiling - e.bottom - e.height + TOAST.shadow;
      return {
        x: (x - HOLE_PAD) * zoom,
        y: (y - HOLE_PAD) * zoom,
        width: (TOAST.width + 2 * HOLE_PAD) * zoom,
        height: (e.height + 2 * HOLE_PAD) * zoom,
        radius: (radius + HOLE_PAD) * zoom,
      };
    });
}

function makeSlot(host, width, height, right, bottom, radius, meta) {
  const vals = [host?.x, host?.y, host?.width, host?.height, width, height, right, bottom, radius];
  if (
    !vals.every(Number.isFinite) ||
    width < 100 || height < 72 ||
    right < -1 || bottom < -1 ||
    width + Math.max(0, right) > host.width + 2 ||
    height + Math.max(0, bottom) > host.height + 2
  ) return null;
  return {
    id: meta.id,
    pane: meta.pane ?? null,
    tab: meta.tab ?? null,
    host,
    width,
    height,
    right: Math.max(0, right),
    bottom: Math.max(0, bottom),
    radius: Math.max(0, radius),
    label: meta.label ?? meta.id,
    kind: meta.kind ?? "m0-probe",
    filePath: meta.filePath ?? null,
    confinedToRoot: meta.confinedToRoot === true,
    fileRoot: meta.fileRoot && meta.fileRoot !== "/" ? meta.fileRoot : null,
    logicalId: meta.logicalId ?? null,
    logicalPath: meta.logicalPath ?? null,
    logicalRoot: meta.logicalRoot && meta.logicalRoot !== "/" ? meta.logicalRoot : null,
    remoteMachine: meta.remoteMachine ?? null,
    docVersion: meta.docVersion ?? "",
    gitEpoch: meta.gitEpoch ?? null,
    forceSource: meta.forceSource === true,
    isRemote: meta.isRemote === true,
    popoverOpen: meta.popoverOpen === true,
    viewerEpoch: Number.isFinite(meta.viewerEpoch) ? meta.viewerEpoch : 0,
    command: meta.command ?? null,
    commands: Array.isArray(meta.commands) ? meta.commands : null,
    surfaceHex: meta.surfaceHex ?? null,
    raisedHex: meta.raisedHex ?? null,
    popoverHex: meta.popoverHex ?? null,
    chromeHex: meta.chromeHex ?? null,
    accentHex: meta.accentHex ?? null,
    accentFgHex: meta.accentFgHex ?? null,
    borderHex: meta.borderHex ?? null,
    foregroundHex: meta.foregroundHex ?? null,
    mutedHex: meta.mutedHex ?? null,
    dimHex: meta.dimHex ?? null,
    hoverHex: meta.hoverHex ?? null,
    selectedHex: meta.selectedHex ?? null,
    ansi1Hex: meta.ansi1Hex ?? null,
    ansi2Hex: meta.ansi2Hex ?? null,
    ansi3Hex: meta.ansi3Hex ?? null,
    ansi4Hex: meta.ansi4Hex ?? null,
    ansi5Hex: meta.ansi5Hex ?? null,
    ansi6Hex: meta.ansi6Hex ?? null,
    codeFont: meta.codeFont ?? null,
    codeSize: meta.codeSize ?? null,
    zoom: meta.zoom ?? 1,
    dark: meta.dark ?? true,
    contrast: meta.contrast === true,
    solid: meta.solid === true,
    reduceMotion: meta.reduceMotion === true,
    windowActive: meta.windowActive !== false,
    tabCapture: meta.tabCapture === true,
    holes: meta.holes ?? [],
  };
}

/**
 * Resolves exact slot rect `{ width, height, right, bottom, radius }` for one FileViewer.
 * Prefers exact pointer-measured `event.bounds` when valid for the current layout/size;
 * otherwise falls back cleanly to frame-0 layout arithmetic for single, first-split, or last-split panes.
 */
export function resolveViewerSlot(root, entry, ctx) {
  const { host, zoom, tab, localPanes, key, cornerKey, inspectorWidth, corner, meta } = ctx;
  if (!entry?.size || !host || !root) return null;
  const { width, height } = entry.size;
  if (!(width > 0) || !(height > 0)) return null;

  const frame = paneFrame(root);
  const border = (frame?.border?.width ?? 0) * zoom;
  const radius = Math.max(0, ((frame?.radius ?? 18) - (frame?.border?.width ?? 0)) * zoom);
  const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2;

  const zoomed = localPanes.find(p => p.zoomed);
  if (zoomed && zoomed.pane !== entry.pane) return null;

  // 1. Exact pointer measurement (`on_window_mouse_move` / `on_mouse_down` / `on_mouse_down_out`)
  const m = entry.bounds;
  if (
    m &&
    m.key === key &&
    near(m.width, width) &&
    near(m.height, height) &&
    near(m.window?.width, host.width) &&
    near(m.window?.height, host.height)
  ) {
    const right = host.width - (m.x + m.width);
    const bottom = host.height - (m.y + m.height);
    return makeSlot(host, m.width, m.height, right, bottom, radius, { ...meta, tab });
  }

  // 2. Frame-0 layout arithmetic (single pane, last/right split, or first/left split)
  const row = rowOf(root);
  if (!row) return null;
  const inspector = child(row, "inspector");
  const bottom = (root.padding ?? 0) * zoom + border;
  let rightEdge = bottom;
  if (inspector && !inspector.hidden) {
    rightEdge += (inspectorWidth ?? (inspector.size?.px ?? 0) * zoom) + (row.gap ?? 0) * zoom;
  }

  const paneIndex = entry.pane ? localPanes.findIndex((p) => p.pane === entry.pane) : -1;
  const split = localPanes.length > 1 && !zoomed;

  // The first pane keeps the learned top-left corner even when a terminal opens below it.
  if (
    split &&
    paneIndex === 0 &&
    corner?.key === cornerKey &&
    Number.isFinite(corner.x) &&
    Number.isFinite(corner.y)
  ) {
    const left = corner.x + sidebarInset(root, zoom);
    const right = host.width - (left + width);
    const topBottom = host.height - (corner.y + height);
    return makeSlot(host, width, height, right, topBottom, radius, { ...meta, tab });
  }

  const firstLeftX = sidebarInset(root, zoom) +
    (corner?.key === cornerKey && Number.isFinite(corner.x) ? corner.x : (root.padding ?? 0) * zoom + border);
  const availableMainW = host.width - firstLeftX - rightEdge;

  if (!split) {
    return makeSlot(host, width, height, rightEdge, bottom, radius, { ...meta, tab });
  }
  // Without a known origin, never bottom-align an upper pane over a lower sibling.
  if (availableMainW > 120 && width >= availableMainW - 24) {
    return null;
  }
  const work = workOf(root);
  const center = child(row, "center");
  const toolbar = child(work, "toolbar");
  const tabs = child(center, "tabs");
  const titlebarH =
    root.titlebar && root.titlebar !== "none"
      ? (typeof root.titlebar === "object" ? (root.titlebar.height ?? 28) : 28) * zoom
      : 0;
  const topPad = (root.padding ?? 0) * zoom;
  const toolbarH = toolbar && !toolbar.hidden ? (toolbar.size?.px ?? 0) * zoom + (work?.gap ?? 0) * zoom : 0;
  const tabsH = tabs && !tabs.hidden ? (tabs.size?.px ?? 0) * zoom + (center?.gap ?? 0) * zoom : 0;
  const paneHdrH = (frame?.header?.height ?? 0) * zoom;
  const viewerBarH = 45 * zoom;
  const expectedFullBodyH = host.height - topPad - titlebarH - toolbarH - tabsH - paneHdrH - viewerBarH - bottom - border;
  // A full-height pane in a single horizontal row sits within ~48px of expectedFullBodyH;
  // even a minimal lower terminal pane + header + gap reduces upper body height by >= 75px.
  if (expectedFullBodyH > 160 && height < expectedFullBodyH - 48 * zoom) {
    return null;
  }
  const paneGap = (frame?.gap ?? 0) * zoom;
  if (localPanes.length > 2) {
    // 3+ pane tabs can mix vertical and horizontal splits; without measured bounds,
    // require positive single-row proof (all pane widths known and fitting a single row).
    if (!ctx.siblingWidths || ctx.siblingWidths.size < localPanes.length) return null;
    let knownWidthSum = 0;
    for (const p of localPanes) {
      const sw = ctx.siblingWidths.get(p.pane);
      if (!Number.isFinite(sw)) return null;
      knownWidthSum += sw + 2 * border;
    }
    const rowSpan = knownWidthSum + (localPanes.length - 1) * paneGap;
    if (rowSpan > availableMainW + 16 || rowSpan < availableMainW - 64 * zoom) return null;
  } else if (ctx.siblingWidths && ctx.siblingWidths.size > 1) {
    let knownWidthSum = 0;
    let knownCount = 0;
    for (const p of localPanes) {
      const sw = ctx.siblingWidths.get(p.pane);
      if (Number.isFinite(sw)) {
        knownWidthSum += sw + 2 * border;
        knownCount++;
      }
    }
    if (knownCount > 1 && knownWidthSum + (knownCount - 1) * paneGap > availableMainW + 16) {
      return null;
    }
  }
  if (paneIndex === localPanes.length - 1) {
    return makeSlot(host, width, height, rightEdge, bottom, radius, { ...meta, tab });
  }
  if (paneIndex === 0) {
    const right = host.width - (firstLeftX + width);
    return makeSlot(host, width, height, right, bottom, radius, { ...meta, tab });
  }
  // Frame-0 middle-pane calculation for 3+ horizontal splits
  if (paneIndex > 0 && paneIndex < localPanes.length - 1) {
    const siblingWidths = ctx.siblingWidths;
    let curX = firstLeftX;
    for (let i = 0; i < paneIndex; i++) {
      const prevPaneId = localPanes[i]?.pane;
      const pw = (siblingWidths && prevPaneId && Number.isFinite(siblingWidths.get(prevPaneId)))
        ? siblingWidths.get(prevPaneId)
        : width;
      curX += pw + 2 * border + paneGap;
    }
    if (curX + width > host.width - rightEdge + 6) return null;
    const right = host.width - (curX + width);
    return makeSlot(host, width, height, right, bottom, radius, { ...meta, tab });
  }
  return null;
}

export function rememberDockSlot(viewerId, patch, pathless = false) {
  const prev = shared(DOCK_SLOTS_KEY);
  const map = prev && typeof prev === "object" ? { ...prev } : {};
  const existing = map[viewerId] ?? {};
  const layoutChanged = patch.layoutKey != null && existing.layoutKey != null &&
    ["layoutKey", "windowKey", "space", "pane"].some(k => patch[k] !== existing[k]);
  const next = { ...(pathless ? {} : existing), ...patch, id: viewerId, updatedAt: Date.now() };
  for (const field of ["size", "bounds"]) {
    if (layoutChanged && !patch[field]) delete next[field];
    else if (pathless && !layoutChanged && !patch[field] && existing[field]) next[field] = existing[field];
  }
  // Drop queued commands stamped for a previous document identity or viewer epoch
  const prevDocId = existing.logicalId ?? existing.filePath ?? "";
  const nextDocId = next.logicalId ?? next.filePath ?? "";
  const docSwitched = Boolean(prevDocId && nextDocId && prevDocId !== nextDocId);
  const epochSwitched = Number.isFinite(existing.viewerEpoch) && Number.isFinite(next.viewerEpoch) && existing.viewerEpoch !== next.viewerEpoch;
  if (!pathless && (docSwitched || epochSwitched || existing.kind !== next.kind || existing.navId !== next.navId)) {
    next.command = null;
    next.commands = [];
    next.commandsSuspended = false;
  }
  const same =
    existing.pane === next.pane &&
    existing.tab === next.tab &&
    existing.space === next.space &&
    existing.windowKey === next.windowKey &&
    existing.layoutKey === next.layoutKey &&
    existing.navId === next.navId &&
    existing.mdDefault === next.mdDefault &&
    existing.fromLink === next.fromLink &&
    existing.confinedToRoot === next.confinedToRoot &&
    existing.label === next.label &&
    existing.kind === next.kind &&
    existing.filePath === next.filePath &&
    existing.fileRoot === next.fileRoot &&
    existing.logicalId === next.logicalId &&
    existing.logicalPath === next.logicalPath &&
    existing.logicalRoot === next.logicalRoot &&
    existing.remoteMachine === next.remoteMachine &&
    existing.docVersion === next.docVersion &&
    existing.gitEpoch === next.gitEpoch &&
    existing.forceSource === next.forceSource &&
    existing.isRemote === next.isRemote &&
    existing.popoverOpen === next.popoverOpen &&
    existing.viewerEpoch === next.viewerEpoch &&
    existing.commandsSuspended === next.commandsSuspended &&
    existing.command?.seq === next.command?.seq &&
    (existing.commands?.length ?? 0) === (next.commands?.length ?? 0) &&
    existing.size?.width === next.size?.width &&
    existing.size?.height === next.size?.height &&
    existing.bounds?.x === next.bounds?.x &&
    existing.bounds?.y === next.bounds?.y &&
    existing.bounds?.width === next.bounds?.width &&
    existing.bounds?.height === next.bounds?.height &&
    existing.bounds?.key === next.bounds?.key;
  if (same) return;
  map[viewerId] = next;
  setShared(DOCK_SLOTS_KEY, map);
  return true;
}

export function forgetDockSlot(viewerId) {
  const prev = shared(DOCK_SLOTS_KEY);
  if (!prev || typeof prev !== "object" || !Object.hasOwn(prev, viewerId)) {
    reconcileSharedBusyError();
    return false;
  }
  const next = { ...prev };
  delete next[viewerId];
  setShared(DOCK_SLOTS_KEY, next);
  reconcileSharedBusyError();
  return true;
}

const READY_TIMEOUT_MS = 6000;
const STATE_READ_TIMEOUT_MS = 1500;

export class NativePreviewHostController {
  constructor(timer) {
    this.timer = timer;
    this.resetGen = 0;
    this.closed = false;
    this.busy = false;
    this.publishPromise = null;
    this.pendingFlush = false;
    this.started = false;
    this.building = false;
    this.buildUnavailable = false;
    this.failedBuildHash = null;
    this.launchFailureCount = 0;
    this.awaitingReady = false;
    this.emptyWhileAwaiting = false;
    this.launchedAt = 0;
    this.sessionLaunchGen = 0;
    this.readyForLaunchGen = 0;
    this.dir = null;
    this.lastPayload = null;
    this.lastPublishedActive = false;
    this.lastPublishedEmpty = false;
    this.lastWrittenText = null;
    this.lastWrittenAt = 0;
    this.lastStateText = null;
    this.reportKey = false;
    this.reportRun = null;
    this.reportAt = 0;
    this.checkAt = 0;
    this.handoff = false;
    this.keyboardReadExpired = false;
    this.keyboardAt = 0;
    this.seq = 0;
    this.stateReadToken = null;
  }

  resetKeyboard() {
    this.reportKey = this.handoff = this.keyboardReadExpired = false;
    this.reportRun = null;
    this.reportAt = this.keyboardAt = 0;
    if (shared(NATIVE_KEYBOARD_KEY) != null) setShared(NATIVE_KEYBOARD_KEY, null);
  }

  missedKeyboardReport() {
    if (this.handoff || shared(NATIVE_KEYBOARD_KEY) !== true) return;
    if (this.reportRun && Date.now() - this.reportAt < STATE_READ_TIMEOUT_MS) return;
    if (!this.reportKey) return this.resetKeyboard();
    // Only a read fault may restore ownership from a later report of the same run.
    this.keyboardReadExpired = true;
    this.reportKey = false;
    setShared(NATIVE_KEYBOARD_KEY, null);
  }

  reconcileKeyboard(w, slots) {
    if (!this.keyboardReadExpired && shared(NATIVE_KEYBOARD_KEY) !== true) return;
    const now = Date.now();
    if (!this.started || !nativePreviewEnabled() || !w?.visible ||
        shared("echo-browser.has-keyboard") === true) {
      return this.resetKeyboard();
    }
    if (this.keyboardReadExpired) {
      if (w.active || !slots.length) return this.resetKeyboard();
      if (this.reportKey) {
        this.keyboardReadExpired = false;
        setShared(NATIVE_KEYBOARD_KEY, true);
      }
      return;
    }
    const recent = now - this.keyboardAt < 1200;
    if (this.handoff) {
      if (w.active || !recent) this.resetKeyboard();
      return;
    }
    if (!slots.length) {
      if (w.active) return this.resetKeyboard();
      this.handoff = true;
      this.keyboardAt = now;
      return;
    }
    // keyboard-on precedes makeKey(), so Herdr may still report active briefly.
    if (!recent && (w.active || !this.reportKey || !this.reportRun)) this.resetKeyboard();
  }

  needsFastPoll() {
    if (this.closed || checking()) return false;
    const w = appWindow();
    if (!w || w.platform !== "macos") return false;
    if (this.busy || this.building || this.pendingFlush || this.awaitingReady || this.handoff) return true;
    if (shared(NATIVE_KEYBOARD_KEY) != null) return true;
    // Finish evicting published slots even after the last viewer closes or opts out.
    if (this.started && this.lastPublishedActive) return true;
    if (!nativePreviewEnabled()) return false;
    const registered = shared(DOCK_SLOTS_KEY);
    if (registered && typeof registered === "object" && Object.keys(registered).length > 0) return true;
    return panes().some(p => p.mod === MOD_NAME);
  }

  handleCommand(command) {
    if (this.closed) return false;
    if (command === "dock-state-sync") {
      this.readHostState(true);
      return true;
    }
    if (command === "dock-flush") {
      if (this.busy) this.pendingFlush = true;
      else this.update();
      return true;
    }
    if (command === "native-preview-on") {
      this.resetGen += 1;
      this.buildUnavailable = false;
      this.failedBuildHash = null;
      this.launchFailureCount = 0;
      setShared(DOCK_ERROR_KEY, null);
      setShared(NATIVE_PREVIEW_KEY, true);
      return this.handleCommand("dock-flush");
    }
    if (command === "native-preview-off") {
      setShared(NATIVE_PREVIEW_KEY, false);
      this.resetKeyboard();
      return this.handleCommand("dock-flush");
    }
    if (command === "toggle-native-preview") {
      return this.handleCommand(nativePreviewEnabled() ? "native-preview-off" : "native-preview-on");
    }
    if (!["keyboard-on", "keyboard-off", "keyboard-to-herdr"].includes(command)) return false;
    if (command === "keyboard-off" || !nativePreviewEnabled()) this.resetKeyboard();
    else if (command === "keyboard-on") {
      this.keyboardAt = Date.now();
      this.handoff = this.keyboardReadExpired = false;
      if (shared(NATIVE_KEYBOARD_KEY) !== true) setShared(NATIVE_KEYBOARD_KEY, true);
    } else if (this.keyboardReadExpired) this.resetKeyboard();
    else if (!this.handoff && shared(NATIVE_KEYBOARD_KEY) === true) {
      this.keyboardAt = Date.now();
      this.handoff = true;
    }
    return true;
  }

  async ensureBuilt() {
    if (this.building || this.buildUnavailable) return null;
    this.building = true;
    try {
      const srcDir = `${appHome()}/mods/${MOD_NAME}/native/HerdrPreviewHost`;
      const modDir = `${appHome()}/mods/${MOD_NAME}`;
      // Managed installs compile and sign this bundle before activating the layout.
      // Standalone copies still build from source into the versioned cache below.
      const installed = `${modDir}/HerdrPreviewHost.app`;
      const ready = await exec("/bin/test", ["-x", `${installed}/Contents/MacOS/HerdrPreviewHost`], { timeout: 5000 }).catch(() => null);
      if (this.closed) return null;
      if (ready?.code === 0) {
        setShared(DOCK_ERROR_KEY, null);
        return installed;
      }
      const parts = await Promise.all([
        ...HOST_SOURCE_FILES.map((name) => readTextFile(`${srcDir}/${name}`).catch(() => null)),
        readTextFile(`${modDir}/yaml-toml.js`).catch(() => ""),
      ]);
      if (this.closed) return null;
      const missingSources = parts.slice(0, HOST_SOURCE_FILES.length).some((p) => !p);
      if (missingSources) {
        this.buildUnavailable = true;
        setShared(DOCK_ERROR_KEY, "Native preview host source files are missing; falling back to GPUI.");
        setShared(NATIVE_PREVIEW_KEY, false);
        return null;
      }
      const hash = hashSources(parts);
      if (this.failedBuildHash === hash) return null;
      const cacheRoot = `${appHome()}/cache/${MOD_NAME}`;
      const bundle = `${cacheRoot}/HerdrPreviewHost.app`;
      const hashFile = `${cacheRoot}/HerdrPreviewHost.hash`;
      const bin = `${bundle}/Contents/MacOS/HerdrPreviewHost`;
      const exists = await exec("/bin/test", ["-x", bin], { timeout: 5000 }).catch(() => ({ code: 1 }));
      const prevHash = await readTextFile(hashFile).catch(() => null);
      if (exists.code !== 0 || prevHash?.trim() !== hash) {
        await exec("/bin/mkdir", ["-p", "-m", "700", cacheRoot], { timeout: 5000 });
        await exec("/bin/chmod", ["700", cacheRoot], { timeout: 5000 }).catch(() => {});
        const build = await exec("/bin/sh", [`${srcDir}/build.sh`, bundle], { timeout: 60000 });
        if (this.closed) return null;
        if (build.code !== 0) {
          const msg = (build.stderr || build.stdout || "").trim().slice(0, 180);
          this.failedBuildHash = hash;
          this.buildUnavailable = true;
          setShared(DOCK_ERROR_KEY, `swiftc build failed: ${msg}`);
          setShared(NATIVE_PREVIEW_KEY, false);
          return null;
        }
        try {
          await writeTextFile(hashFile, hash, prevHash ?? null);
        } catch {
          const current = await readTextFile(hashFile).catch(() => null);
          await writeTextFile(hashFile, hash, current ?? null);
        }
        exec(
          "/bin/sh",
          ["-c", 'for d in "$1"/HerdrPreviewHost-*.app; do [ -d "$d" ] && [ ! -L "$d" ] && rm -rf -- "$d"; done', "clean", cacheRoot],
          { timeout: 5000 },
        ).catch(() => {});
      }
      this.failedBuildHash = null;
      setShared(DOCK_ERROR_KEY, null);
      return bundle;
    } catch (e) {
      this.buildUnavailable = true;
      setShared(DOCK_ERROR_KEY, String(e?.message ?? e));
      setShared(NATIVE_PREVIEW_KEY, false);
      return null;
    } finally {
      this.building = false;
    }
  }

  readHostState(sync = false) {
    if (this.closed || !this.dir) return;
    const readDir = this.dir;
    const readGen = this.sessionLaunchGen;
    const pending = this.stateReadToken;
    if (pending && pending.dir === readDir && pending.gen === readGen) {
      if (this.awaitingReady || Date.now() - pending.startedAt < STATE_READ_TIMEOUT_MS) {
        if (sync) pending.syncPending = true;
        return pending.promise;
      }
      this.missedKeyboardReport();
    }
    const token = { dir: readDir, gen: readGen, startedAt: Date.now(), syncPending: false };
    this.stateReadToken = token;
    token.promise = readTextFile(`${readDir}/state.json`)
      .catch(() => null)
      .then((text) => {
        // A timed-out read can also lose ownership within the same session.
        if (this.closed || this.stateReadToken !== token || readDir !== this.dir || readGen !== this.sessionLaunchGen) return;
        if (!text) return this.missedKeyboardReport();
        let parsed;
        try { parsed = JSON.parse(text); } catch { return this.missedKeyboardReport(); }
        const hasConfirmedParent =
          parsed &&
          Number.isFinite(parsed.pid) &&
          parsed.pid > 0 &&
          Number.isFinite(parsed.hostPid) &&
          parsed.hostPid > 0 &&
          typeof parsed.run === "string" &&
          parsed.run.length > 0;
        if (!hasConfirmedParent) return this.resetKeyboard();
        if (this.reportRun && this.reportRun !== parsed.run) this.resetKeyboard();
        this.reportRun = parsed.run;
        this.reportAt = Date.now();
        this.reportKey = parsed.keyboardClaimed === true;
        if (this.keyboardReadExpired) {
          if (this.reportKey) this.reconcileKeyboard(appWindow(), this.collectSlots());
          else this.resetKeyboard();
        }
        if (text === this.lastStateText && this.readyForLaunchGen === readGen) return;
        this.lastStateText = text;
        this.readyForLaunchGen = readGen;
        this.awaitingReady = false;
        this.emptyWhileAwaiting = false;
        this.launchFailureCount = 0;
        const previous = shared(DOCK_STATE_KEY);
        setShared(DOCK_STATE_KEY, parsed);
        if (parsed.pendingLinks && (previous?.run !== parsed.run ||
            JSON.stringify(previous?.pendingLinks) !== JSON.stringify(parsed.pendingLinks))) {
          herdr.run?.(`${MOD_NAME}.sync-viewers`);
        }
        // Prune acknowledged commands from registered slot entries
        if (parsed?.ackSeq && typeof parsed.ackSeq === "object") {
          const prev = shared(DOCK_SLOTS_KEY);
          if (prev && typeof prev === "object") {
            let changed = false;
            const next = { ...prev };
            for (const [id, entry] of Object.entries(prev)) {
              const ack = parsed.ackSeq[id];
              if (!entry || !Number.isFinite(ack)) continue;
              const q = Array.isArray(entry.commands) ? entry.commands.filter((c) => c && c.seq > ack) : null;
              const keepSingle = entry.command && entry.command.seq > ack ? entry.command : null;
              if ((q && q.length !== entry.commands.length) || (entry.command && !keepSingle)) {
                next[id] = { ...entry, command: keepSingle, ...(q ? { commands: q } : {}) };
                changed = true;
              }
            }
            if (changed) setShared(DOCK_SLOTS_KEY, next);
          }
          reconcileSharedBusyError();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.stateReadToken !== token) return;
        this.stateReadToken = null;
        if (token.syncPending) this.readHostState();
      });
    return token.promise;
  }

  collectSlots(allPanes = panes(), registered = shared(DOCK_SLOTS_KEY)) {
    const w = appWindow();
    if (!w || w.platform !== "macos" || !w.visible || shared("layout") !== "echo") return [];
    if (!nativePreviewEnabled()) return [];
    const activeSpace = spaces().find((s) => s.active);
    const activeTab = activeSpace?.tabs?.find((t) => t.active);
    if (!activeSpace || !activeTab) return [];

    const localPanes = allPanes.filter((p) => p.tab === activeTab.id);
    const filePanes = localPanes.filter((p) => p.mod === MOD_NAME);
    if (!filePanes.length) return [];

    let host;
    let viewport;
    try {
      host = window.bounds();
      viewport = window.viewport_size();
    } catch {
      return [];
    }
    if (!host || !viewport) return [];

    const root = layout();
    const s = settings();
    const zoom = safeZoom(s?.zoom);
    const codeFont = typeof s?.font_family === "string" && s.font_family.trim()
      ? s.font_family.trim()
      : (typeof s?.font === "string" && s.font.trim() ? s.font.trim() : "SF Mono");
    const codeSize = Number.isFinite(s?.font_size) && s.font_size >= 9 && s.font_size <= 28 ? s.font_size : 13;
    const order = paneOrder(localPanes);
    const inspectorWidth = shared(BROWSER_INSPECTOR_WIDTH) ?? null;
    const { key, cornerKey } = geometryKeys(root, { host, zoom, fullscreen: w.fullscreen, inspectorWidth, order });
    const corner = shared(DOCK_CORNER_KEY);
    const t = palette();
    const { look, dark, active: windowActive, reduced: reduceMotion } = renderLook(t);
    const tabCapture = Boolean(shared(TAB_CAPTURE)?.token);
    const holes = toastHoles(shared(TOAST_STACK), shared(TOAST_SESSION), viewport, zoom);

    if (!registered || typeof registered !== "object") return [];
    const myWinKey = hostWindowKey(host);

    const siblingWidths = new Map();
    for (const e of Object.values(registered)) {
      if (e && e.tab === activeTab.id && e.pane && Number.isFinite(e.size?.width)) {
        siblingWidths.set(e.pane, e.size.width);
      }
    }

    const liveFilePaneIds = new Set(filePanes.map((p) => p.pane));
    const resolved = [];
    const viewers = shared(`${MOD_NAME}.viewers`);
    for (const entry of Object.values(registered)) {
      if (!entry || entry.tab !== activeTab.id) continue;
      if (entry.space && entry.space !== activeSpace.id) continue;
      if (entry.windowKey && myWinKey && entry.windowKey !== myWinKey) continue;
      if (entry.pane && !liveFilePaneIds.has(entry.pane)) continue;
      if (!entry.kind || (entry.layoutKey && entry.layoutKey !== key)) continue;
      const viewer = viewers?.[entry.id];
      const holding = viewer?.fromLink && viewer.previous;
      const suspendCommands = holding || entry.commandsSuspended;
      if (!matchesViewer(entry, holding || viewer)) continue;
      if (viewer?.tab && (viewer.tab !== entry.tab || viewer.space !== entry.space || viewer.pane && viewer.pane !== entry.pane)) continue;
      const slot = resolveViewerSlot(root, entry, {
        host, zoom, tab: activeTab.id, localPanes, key, cornerKey, inspectorWidth, corner, siblingWidths,
        meta: {
          id: entry.id,
          pane: entry.pane,
          label: entry.label,
          kind: entry.kind,
          filePath: entry.filePath ?? null,
          confinedToRoot: entry.confinedToRoot === true,
          fileRoot: entry.fileRoot ?? null,
          logicalId: entry.logicalId ?? null,
          logicalPath: entry.logicalPath ?? null,
          logicalRoot: entry.logicalRoot ?? null,
          remoteMachine: entry.remoteMachine ?? null,
          docVersion: entry.docVersion ?? "",
          gitEpoch: entry.gitEpoch ?? null,
          forceSource: entry.forceSource === true,
          isRemote: entry.isRemote === true,
          popoverOpen: entry.popoverOpen === true,
          viewerEpoch: entry.viewerEpoch ?? 0,
          command: suspendCommands ? null : entry.command ?? null,
          commands: !suspendCommands && Array.isArray(entry.commands) ? entry.commands : null,
          surfaceHex: t.surface,
          raisedHex: t.raised,
          popoverHex: t.popover ?? null,
          chromeHex: t.chrome ?? null,
          accentHex: t.accent,
          accentFgHex: t.accent_foreground ?? null,
          borderHex: t.border,
          foregroundHex: t.foreground,
          mutedHex: t.muted,
          dimHex: t.dim,
          hoverHex: t.hover,
          selectedHex: t.selected,
          ansi1Hex: t.ansi1,
          ansi2Hex: t.ansi2,
          ansi3Hex: t.ansi3,
          ansi4Hex: t.ansi4,
          ansi5Hex: t.ansi5,
          ansi6Hex: t.ansi6,
          codeFont,
          codeSize,
          zoom,
          dark,
          contrast: look.contrast,
          solid: look.solid,
          reduceMotion,
          windowActive,
          tabCapture,
          holes,
        },
      });
      if (slot) resolved.push(slot);
    }

    if (resolved.length && (localPanes.length === 1 || resolved[0].pane === localPanes[0]?.pane)) {
      const s0 = resolved[0];
      const learned = { key: cornerKey, x: host.width - s0.width - s0.right - sidebarInset(root, zoom), y: host.height - s0.height - s0.bottom };
      if (!corner || corner.key !== cornerKey || Math.abs(corner.x - learned.x) > 0.5 || Math.abs(corner.y - learned.y) > 0.5) {
        setShared(DOCK_CORNER_KEY, learned);
      }
    }
    return resolved;
  }

  collectBatch() {
    const allPanes = panes();
    const registered = shared(DOCK_SLOTS_KEY);
    const slots = this.collectSlots(allPanes, registered);
    const filePanes = allPanes.filter(p => p.mod === MOD_NAME);
    const livePanes = new Set(filePanes.map(p => p.pane));
    const liveTabs = new Set(filePanes.map(p => p.tab));
    const liveSlotIds = nativePreviewEnabled() ? Object.keys(registered ?? {}).filter(id => {
      const entry = registered[id];
      return entry?.pane ? livePanes.has(entry.pane) : Boolean(entry?.tab && liveTabs.has(entry.tab));
    }).sort() : [];
    return { slots, liveSlotIds, tabCapture: Boolean(shared(TAB_CAPTURE)?.token) };
  }

  update() {
    if (this.closed || checking()) return;
    const w = appWindow();
    if (!w || w.platform !== "macos") return this.resetKeyboard();
    this.readHostState();
    if (this.busy && !this.keyboardReadExpired && shared(NATIVE_KEYBOARD_KEY) !== true) return;
    const body = this.collectBatch();
    const { slots } = body;
    this.reconcileKeyboard(w, slots);
    if (this.busy) return;
    // An empty batch can reach the helper before it ever sees a visible slot.
    if (slots.length > 0 && this.started && this.awaitingReady && this.emptyWhileAwaiting) {
      this.emptyWhileAwaiting = false;
      this.launchedAt = Date.now();
    }
    const payload = JSON.stringify(body);
    const unchanged = payload === this.lastPayload;
    // Retained IDs and tab capture can change while the helper still has no visible slots.
    if (slots.length === 0 && this.started && this.awaitingReady && this.lastPublishedEmpty) this.emptyWhileAwaiting = true;
    const heartbeatDue = this.started && Date.now() - this.lastWrittenAt >= (slots.length > 0 ? 4000 : 10000);
    // Empty publications skip the PID check, including after the last viewer closes.
    const abandoned = !slots.length && this.awaitingReady && Date.now() - this.launchedAt >= READY_TIMEOUT_MS;
    if (!abandoned) {
      if (unchanged && !heartbeatDue && (slots.length === 0 || this.started)) return;
      if (slots.length === 0 && !this.started) return;
    }

    const { dir, sessionLaunchGen: gen, resetGen } = this;
    this.busy = true;
    this.publishPromise = (abandoned ? this.retireAbandonedHost(dir, gen, resetGen) : this.publish(body, payload))
      .catch((e) => {
        if (!this.closed && this.resetGen === resetGen) setShared(DOCK_ERROR_KEY, String(e?.message ?? e));
      })
      .finally(() => {
        this.publishPromise = null;
        this.busy = false;
        if (this.pendingFlush && !this.closed) {
          this.pendingFlush = false;
          this.update();
        }
      });
  }

  async ensureSessionDir() {
    if (this.dir) return this.dir;
    const cacheRoot = `${appHome()}/cache/${MOD_NAME}`;
    await exec("/bin/mkdir", ["-p", "-m", "700", cacheRoot], { timeout: 5000 });
    await exec("/bin/chmod", ["700", cacheRoot], { timeout: 5000 }).catch(() => {});
    const mk = await exec("/usr/bin/mktemp", ["-d", `${cacheRoot}/native-session-XXXXXX`], { timeout: 5000 });
    if (mk.code !== 0) throw new Error("Could not create native preview session directory.");
    const created = mk.stdout.trim();
    if (this.closed) {
      await exec("/bin/rm", ["-rf", "--", created], { timeout: 5000 }).catch(() => {});
      return null;
    }
    this.resetKeyboard();
    this.dir = created;
    this.lastWrittenText = null;
    setShared(DOCK_SESSION_KEY, this.dir);
    return this.dir;
  }

  recordLaunchFailure(message) {
    this.launchFailureCount += 1;
    setShared(DOCK_ERROR_KEY, message);
    if (this.launchFailureCount >= 2) {
      this.buildUnavailable = true;
      setShared(NATIVE_PREVIEW_KEY, false);
    }
  }

  async retireAbandonedHost(dir, gen, resetGen) {
    // A queued sync and any fresh sample after an older poll share one poll interval.
    const cutoffAt = Date.now();
    const deadline = cutoffAt + 150;
    const sameSession = () => !this.closed && this.dir === dir && this.sessionLaunchGen === gen;
    let freshReadStarted = false;
    let timedOut = false;
    let timer, timeout;
    try {
      while (sameSession() && this.awaitingReady && !timedOut) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }
        const token = this.stateReadToken;
        if (!token || token.dir !== dir || token.gen !== gen) {
          if (freshReadStarted) break;
          freshReadStarted = true;
          this.readHostState();
          continue;
        }
        if (token.startedAt >= cutoffAt) freshReadStarted = true;
        timeout ??= new Promise(resolve => {
          timer = this.timer?.after(remaining, () => resolve("timeout"));
        });
        timedOut = await Promise.race([token.promise, timeout]) === "timeout";
      }
    } finally {
      timer?.cancel();
    }
    if (!sameSession()) return;
    // Re-enabling preview resets failures but keeps the same session's read deadline.
    const token = this.stateReadToken;
    if (timedOut && this.awaitingReady && token?.dir === dir && token.gen === gen) this.stateReadToken = null;
    if (!this.awaitingReady || this.resetGen !== resetGen || this.collectSlots().length > 0) {
      this.pendingFlush = true;
      return;
    }
    // The host can skip its handshake if the last slot closed before it saw it.
    await this.retire();
  }

  async publish(body, payload) {
    const resetGen = this.resetGen;
    let dir = await this.ensureSessionDir();
    if (!dir || this.closed) return;
    if (body.slots.length > 0 && this.started && Date.now() >= this.checkAt) {
      const pid = (await readTextFile(`${dir}/pid`).catch(() => null))?.trim();
      const alive = pid && /^[1-9][0-9]*$/.test(pid) && (await exec("/bin/kill", ["-0", pid], { timeout: 3000 })).code === 0;
      if (this.closed || this.resetGen !== resetGen || this.dir !== dir) return;
      const readyTimedOut = this.awaitingReady && Date.now() - this.launchedAt >= READY_TIMEOUT_MS;
      if (!alive || readyTimedOut) {
        const wasAwaiting = this.awaitingReady;
        // Retire the directory instead of signaling an unverified PID from a stale file.
        await this.retire();
        if (this.closed || this.resetGen !== resetGen) return;
        if (!nativePreviewEnabled() || this.collectSlots().length === 0) return;
        if (wasAwaiting) this.recordLaunchFailure(readyTimedOut
          ? "HerdrPreviewHost.app did not complete startup handshake; falling back to GPUI."
          : "HerdrPreviewHost.app exited during startup; falling back to GPUI.");
        if (this.buildUnavailable || this.pendingFlush) return;
        dir = await this.ensureSessionDir();
        if (!dir || this.closed) return;
      } else {
        // Keep liveness separate from readiness: a live PID alone never clears awaitingReady
        // or resets launchFailureCount; only a confirmed-parent state.json handshake does.
        this.started = true;
      }
      this.checkAt = Date.now() + 2500;
    }
    let nextText;
    const refresh = () => {
      if (this.closed || this.resetGen !== resetGen || this.dir !== dir) return false;
      body = this.collectBatch();
      payload = JSON.stringify(body);
      nextText = JSON.stringify({ ...body, seq: ++this.seq, time: Date.now() });
      return true;
    };
    const writeSlots = async (targetDir) => {
      if (!refresh()) return;
      const slotsPath = `${targetDir}/slots.json`;
      try {
        await writeTextFile(slotsPath, nextText, this.lastWrittenText ?? null);
      } catch {
        const current = await readTextFile(slotsPath).catch(() => null);
        if (refresh()) await writeTextFile(slotsPath, nextText, current ?? null);
      }
    };
    try {
      await writeSlots(dir);
    } catch (writeErr) {
      // Only allocate a replacement session dir if the prior directory actually vanished;
      // retain ownership on transient write errors so we do not leak orphan session directories.
      const stillExists = await exec("/bin/test", ["-d", dir], { timeout: 3000 }).catch(() => ({ code: 1 }));
      if (this.closed || this.resetGen !== resetGen || this.dir !== dir) return;
      if (stillExists.code === 0) {
        throw writeErr;
      }
      this.sessionLaunchGen += 1;
      this.stateReadToken = null;
      this.dir = null;
      this.resetKeyboard();
      setShared(DOCK_STATE_KEY, null);
      this.lastStateText = null;
      this.lastWrittenText = null;
      this.started = false;
      this.lastPublishedActive = false;
      this.lastPublishedEmpty = false;
      this.awaitingReady = false;
      this.emptyWhileAwaiting = false;
      const freshDir = await this.ensureSessionDir();
      if (!freshDir || this.closed) return;
      dir = freshDir;
      await writeSlots(freshDir);
    }
    if (this.closed || this.resetGen !== resetGen || this.dir !== dir) return;
    this.lastWrittenText = nextText;
    this.lastWrittenAt = Date.now();
    this.emptyWhileAwaiting = this.awaitingReady && body.slots.length === 0;

    if (body.slots.length > 0 && !this.started && !this.closed) {
      const bundle = await this.ensureBuilt();
      if (!bundle || this.closed || this.dir !== dir || this.resetGen !== resetGen) return;
      if (JSON.stringify(this.collectBatch()) !== payload) {
        this.pendingFlush = true;
        return;
      }
      this.resetKeyboard();
      const myLaunchGen = ++this.sessionLaunchGen;
      this.awaitingReady = true;
      this.launchedAt = Date.now();
      const bin = `${bundle}/Contents/MacOS/HerdrPreviewHost`;
      let launch;
      try {
        launch = await exec(
          "/bin/sh",
          ["-c", '"$1" "$2" "$3" </dev/null >/dev/null 2>&1 &', "herdr-preview-launch", bin, this.dir, appHome()],
          { timeout: 10000 },
        );
      } catch (error) {
        launch = { code: 1, stderr: String(error?.message ?? error) };
      }
      if (this.closed || this.sessionLaunchGen !== myLaunchGen) return;
      if (launch.code !== 0) {
        this.sessionLaunchGen += 1;
        this.awaitingReady = false;
        if (this.resetGen !== resetGen) return;
        const errMsg = `Could not launch HerdrPreviewHost.app: ${(launch.stderr || "").trim()}`;
        this.recordLaunchFailure(errMsg);
        throw new Error(errMsg);
      }
      // Preserve an early confirmed-parent handshake that arrived during launch.
      this.started = true;
      this.checkAt = Date.now() + 2500;
      if (this.resetGen === resetGen) setShared(DOCK_ERROR_KEY, null);
    }
    this.lastPayload = payload;
    this.lastPublishedActive = body.slots.length > 0 || body.liveSlotIds.length > 0;
    this.lastPublishedEmpty = body.slots.length === 0;
  }

  async retire() {
    this.resetKeyboard();
    this.sessionLaunchGen += 1;
    this.stateReadToken = null;
    const dir = this.dir;
    this.dir = null;
    this.started = false;
    this.lastPublishedActive = false;
    this.lastPublishedEmpty = false;
    this.lastPayload = null;
    this.awaitingReady = false;
    this.emptyWhileAwaiting = false;
    this.lastStateText = null;
    this.lastWrittenText = null;
    setShared(DOCK_SESSION_KEY, null);
    setShared(DOCK_STATE_KEY, null);
    if (dir) {
      await exec("/bin/rm", ["-rf", "--", dir], { timeout: 5000 }).catch(() => {});
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.resetKeyboard();
    await this.publishPromise?.catch(() => {});
    await this.retire();
  }
}
