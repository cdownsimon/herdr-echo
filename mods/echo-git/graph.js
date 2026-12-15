import { afterRender, windowVisible, visibleExec, visibleKnownAgents, CROSSFADE_MS, directoryMissing, Disclosure, ENTER_MS, EXIT_MS, fadeOpacity, findLayoutNode, focusHalo, glassLook, hierarchyFill, hierarchyGuides,
  inspectorScrollbarPhase, InspectorSurface, isScrollThumbActive, MISSING_FOLDER, palette, pillScrollbar, prime, radius, reduceMotion, RefreshRows, resolveProgram, safeZoom, scrollBottomInset, scrollCornerInset, scrollSideInset, scrollThumbWidth, scrollTopInset, ScrollEdges, setScrollbarHover, spacePane, stopScrollThumbs, trackScrollThumb, workspaceFocus } from "./hig-ui.js";
// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// The graph itself: Git Graph's table (graph, description, date, author,
// commit) for the focused pane's repository, or `props.folder` when opened as
// a pane. A click opens commit details. Checkout is available in context menus.
import { div, svg, PathBuilder } from "gpui-kit";
import * as base from "gpui-base";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, layout, watchFolder, settings, props, shared, setShared, openOverlay, home, notify, updates } from "herdr";
import { layoutLanes } from "./lanes.js";
import { READ, STATUS, UNCOMMITTED, LABEL, logArgs, parseLog, parseStatus, withUncommitted, labelsOf, hitLabel,
  menuFor, fileArgs, joinFiles, gitError, missingRepository, repositoryTop } from "./git.js";
import { perform, openDialog, showChanges, openFileDiff, openWorkingFile } from "./act.js";
import { icon, menuHeight } from "./menu.js";
import { diffRegistry } from "./preview.js";
import { fileTree } from "./changes/git/model.js";
import { readCommitFiles } from "./changes/git/reads.js";
import { DiffStat, FILE_STATUS_WIDTH, FileIcon, FileRowStats, ROW_PADDING, SOURCE_ROW_MARGIN } from "./changes/views/ui.js";
import { available, check, openUpdate, newer } from "./update.js";
import { depthOf, unsearched, findArgs, parseFound, REPO_STATUS, LATEST_TAG, FETCH, REMOTES, fetchable, parseRepoStatus, parseRemotes, webUrl, syncOf } from "./repos.js";
import { glassMaterial, segmented } from "./material.js";
import { EmptyState } from "./empty-state.js";

// The frame the shown tab's panes are drawn in, so the inspector beside them takes the
// same corner radius; Herdr's own pane mod walks the same one (mods/pane/main.js).
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab) return node.content.pane ?? null;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    children = [visible.find((child) => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) { const frame = paneFrame(child); if (frame) return frame; }
  return null;
}

export function location(folder, space = spaces().find(s => s.active), all = panes()) {
  if (folder) return { cwd: folder, on: null };
  const { f, pane } = workspaceFocus(space, all, space?.active ? focused() : null);
  const entry = shared(diffRegistry)?.[space?.id];
  if (entry?.tab && pane?.tab === entry.tab && pane.mod === "echo-git") {
    if (entry.selection?.graphLocation) return entry.selection.graphLocation;
    if (entry.source) return entry.source;
  }
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}

const PAGE = 300, ROW = 24, LANE = 12, PAD = 6;
const INLINE_DATE_WIDTH = 40, INLINE_HASH_WIDTH = 58, VIEWPORT_MARGIN = 1;
const GRAPH_RIGHT_INSET = SOURCE_ROW_MARGIN + scrollSideInset + scrollThumbWidth;
const REF_TEXT_SIZE = 10, REF_BADGE_WIDTH = 27, REF_MIN_CHARS = 6;
const REF_SUBJECT_TARGET = 72;
const REF_CHAR_WIDTH = LABEL.CHAR * REF_TEXT_SIZE / LABEL.FONT;
const refTextWidth = chars => 2 * (LABEL.PAD + 1) + Math.ceil(chars * REF_CHAR_WIDTH) + 1;
const disclosureProgress = (at, duration, now, exiting) => {
  const time = at === undefined ? 0 : Math.max(0, Math.min(1, (now - at) / duration));
  return exiting ? time ** 3 : 1 - (1 - time) ** 3;
};
const detailSize = (phase, now) => !phase ? 1 : phase.exit
  ? phase.from * (1 - disclosureProgress(phase.at, EXIT_MS, now, true))
  : disclosureProgress(phase.at, ENTER_MS, now, false);
// Herdr 0.1.12 zooms a list itself ("Lists in mods follow the zoom"): its row
// heights and the lines painted in its rows are layout units there, where before
// they were screen pixels. Asked once: the version doesn't change while running.
let zoomedLists;
const listsZoom = () => zoomedLists ??= (() => { try { const v = updates()?.app?.version; return Boolean(v) && !newer("0.1.12", v); } catch { return false; } })();
// The graph column's default keeps room for its "Graph" heading (and a lane or two) in narrow repos.
const GRAPH_MIN = 56;
// The commit details strip: a height the person dragged to, or (before any drag) the room the
// commit list leaves, so a short history doesn't leave the strip a fixed 320 with a gap above it.
// It always leaves the list room for DETAIL_ROWS commits.
const DETAIL_DEFAULT = 320, DETAIL_MIN = 120, DETAIL_ROWS = 3;
// Above the list and the strip: the header (42), the toolbar (34) and the column headings (24), plus the border.
const CHROME_H = 102;
// side: which way a drag widens it. Graph's handle is on its right edge, the others' on their left.
const COLUMNS = { graph: { width: null, min: 24, side: 1 }, date: { width: 62, min: 36, max: 240, side: -1 },
  author: { width: 120, min: 50, max: 400, side: -1 }, hash: { width: 66, min: 40, max: 200, side: -1 } };
const withDefaults = (saved) => ({ ...Object.fromEntries(Object.entries(COLUMNS).map(([k, c]) => [k, c.width])), ...saved });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");
const laneColors = (t) => [t.ansi4, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi13, t.ansi11, t.ansi14, t.ansi9];
const isRefChange = (p) => /\/(HEAD|packed-refs)$|\/refs\//.test(p);
const inGitDir = (p) => p.includes("/.git/") || p.endsWith("/.git");

function ago(seconds) {
  const s = Date.now() / 1000 - seconds;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d`;
  const d = new Date(seconds * 1000);
  return d.getFullYear() === new Date().getFullYear() ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function stamp(seconds) {
  const d = new Date(seconds * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const tilde = (path, on) => (!on && path?.startsWith(home()) ? "~" + path.slice(home().length) : path);
const brief = (c) => ({ hash: c.hash, subject: c.subject, parents: c.parents });
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sameFiles = (a, b) => a.length === b.length && a.every((f, i) => f.path === b[i].path && f.status === b[i].status);
const scopeOf = ({ all, remotes, remoteOnly }) => `${all} ${remotes} ${Boolean(remoteOnly)}`;
// Folders kept as they were last read, and commits' details (a commit never changes).
const SEEN = 24, DETAILS = 200;
const DETAIL_DWELL = 150, DETAIL_WAIT = 250, DETAIL_PAGE = 8;
const keep = (map, key, value, max) => { map.delete(key); map.set(key, value); if (map.size > max) map.delete(map.keys().next().value); };

// What belongs to one folder: a new folder starts from this, and leaving one keeps it.
// workspace: the repositories under a folder that isn't one (Manygit), their
// statuses, and the one opened from that list (its graph shows until Back).
const folderState = () => ({
  state: "loading", root: null, on: null, cwd: null, error: null,
  workspace: null, statuses: new Map(), opened: null, skipped: false,
  base: [], commits: [], rows: [], lanes: 1, labels: new Map(), index: new Map(), hasMore: false, limit: PAGE, files: [], ctx: null,
  head: null, current: null, branches: [], remoteNames: [], signature: null, scope: null, moreAsked: null,
  selected: null, details: null, detailClosed: null, detailFrame: null, tracking: null, markers: new Map(),
});

// Everything the table shows for a folder, in one round of git calls: each
// answers from any subfolder, and status names paths from the repository root.
// status: false leaves the working tree unread. `git status` runs the clean
// filters a repository's own config defines, so a folder is only read ahead
// (warm) for its history and refs; its uncommitted row comes when it's shown.
export async function readFolder(cwd, on, { all, remotes, remoteOnly, limit, status: withStatus = true,
  tracking: withTracking = withStatus, git = args => visibleExec("git", [...READ, ...args], { cwd, on }),
  top = null }) {
  top ??= await repositoryTop(visibleExec, cwd, on);
  if (missingRepository(top)) return { state: "norepo", cwd, on };
  if (top.code !== 0) throw new Error(gitError(top));
  const [log, head, current, branches, remoteNames, status, upstream] = await Promise.all([
    // One commit past the page says whether there are more, as Git Graph asks.
    git(logArgs({ all, remotes, remoteOnly, limit: limit + 1 })),
    git(["rev-parse", "--verify", "-q", "HEAD"]), git(["symbolic-ref", "-q", "--short", "HEAD"]),
    git(["for-each-ref", "--format=%(refname)", "refs/heads"]), git(["remote"]),
    withStatus ? git(STATUS) : null, withTracking ? git(REPO_STATUS.slice(READ.length)) : null]);
  const failed = [branches, remoteNames, status, upstream].find(result => result && result.code !== 0)
    ?? [head, current].find(result => result.code !== 0 && result.code !== 1)
    ?? (log.code !== 0 && head.code === 0 ? log : null);
  if (failed) throw new Error(gitError(failed));
  const base = log.code === 0 ? parseLog(log.stdout) : [];
  const tracking = upstream?.code === 0 ? parseRepoStatus(upstream.stdout) : null;
  const markers = new Map();
  if (tracking?.upstream && !tracking.gone && (tracking.ahead || tracking.behind)) {
    const refs = await git(["rev-list", "--left-right", `--max-count=${limit * 2}`, "HEAD...@{upstream}"]);
    if (refs.code === 0) for (const row of refs.stdout.trim().split("\n")) {
      if (row[0] === "<" || row[0] === ">") markers.set(row.slice(1), row[0] === "<" ? "Outgoing" : "Incoming");
    }
  }
  return {
    tracking, markers, root: top.stdout.trim(), on, cwd, base: base.slice(0, limit), limit, hasMore: base.length > limit,
    head: head.code === 0 ? head.stdout.trim() : null, current: current.code === 0 ? current.stdout.trim() : null,
    branches: branches.stdout.split("\n").filter(Boolean).map((r) => r.replace(/^refs\/heads\//, "")),
    remoteNames: remoteNames.stdout.split("\n").filter(Boolean),
    files: status?.code === 0 ? parseStatus(status.stdout) : [],
    signature: [log.stdout, head.stdout, current.stdout, branches.stdout, remoteNames.stdout, upstream?.stdout].join("\0"), scope: scopeOf({ all, remotes, remoteOnly }),
  };
}

// A row's status: one git call (with the newest tag beside it when tags show),
// and `git remote` only when the branch has no upstream.
async function readRepo(path, on, tags) {
  const [r, tag] = await Promise.all([visibleExec("git", REPO_STATUS, { cwd: path, on }), tags ? visibleExec("git", LATEST_TAG, { cwd: path, on }) : null]);
  if (r.code !== 0) return { error: (r.stderr || "git status failed").trim().split("\n").pop() };
  const st = parseRepoStatus(r.stdout);
  if (tag?.code === 0 && tag.stdout.trim()) st.tag = tag.stdout.trim();
  if (!st.upstream) st.hasRemote = Boolean((await visibleExec("git", [...READ, "remote"], { cwd: path, on })).stdout.trim());
  return st;
}

// Runs fn over items, at most `limit` at a time (manygit's 8).
async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}
const depthSetting = () => depthOf(shared("echo-git.depth"));
const tagsShown = () => shared("echo-git.tags") === true;


export class Graph {
  init(cx) {
    this.closed = false;
    this.folder = props()?.folder ?? null;
    // A scrollbar finds its list by name: each copy (panel, pane) needs its own.
    this.listId = `graph-rows-${Math.random().toString(36).slice(2)}`;
    this.all = true; this.remotes = true; this.wide = false; this.graphMax = 160; this.scale = null;
    this.watchToken = 0; this.seenChange = shared("echo-git.changed");
    this.cols = withDefaults(); this.drag = null;
    this.detail = Number(shared("echo-git.details")) || 0; this.seenDetail = this.detail;
    this.seen = new Map(); this.commitDetails = new Map();
    this.detailReads = new Map();
    // Fetch all: its progress for one Manygit folder, and each repository's last failure.
    this.fetchAll = null; this.fetchErrors = new Map();
    // Manygit's .git watchers, one per repository, kept while it's listed (see watchRepos).
    this.watched = new Map();
    this.scrollHandle = base.VirtualListScrollHandle?.new?.();
    this.reposScroll = base.ScrollHandle?.new?.() ?? null;
    this.pickerScroll = base.ScrollHandle?.new?.() ?? null;
    this.detailsScroll = base.ScrollHandle?.new?.() ?? null;
    this.pendingWatches = new Set();
    this.hoveredButtons = new Set();
    this.pickerDisclosure = new Disclosure();
    this.detailsPaneDisclosure = new Disclosure();
    // Herdr's agents per machine, for a row's "New … tab" (as its + menu lists them).
    this.agents = new Map();
    this.handle = cx.focus_handle();
    this.buttonFocus = new Map(
      ["graph-fetch", "graph-fetch-all", "graph-refresh", "graph-settings", "graph-details-close"]
        .map(id => [id, cx.focus_handle()]),
    );
    this.hoverScrollbars = props()?.hoverScrollbars === true;
    this.glassInspector = props()?.glassInspector === true;
    this.edges = new ScrollEdges();
    this.reset();
    if (this.atomicInspector) return;
    this.refresh(cx);
    this.warmTimer = cx.timer.after(1500, (cx) => { if (!this.closed) this.warm(cx); });
    // Remote spaces can't be watched: poll them gently. New folders get read ahead.
    // The Manygit list re-reads too: edits in a working tree don't touch .git.
    this.pollTimer = cx.timer.every(15000, (cx) => {
      if (this.closed) return;
      if (!this.watching || this.state === "workspace") this.refresh(cx, true, true);
      else if (this.refreshOnShow && windowVisible()) this.refresh(cx, this.refreshOnShow === "full");
      this.warm(cx);
      check();
    });
    check();
  }

  key() { return JSON.stringify(location(this.folder)); }

  reset(keepWorkspaceWatches = false) {
    Object.assign(this, folderState());
    this.descriptorCache = this.listGeometry = null;
    this.graphHeights = new Map();
    this.edges.offset = 0;
    this.showReadHint = false;
    this.detailSelection = null;
    this.workingDetailRead = null;
    this.closingDetail = null;
    this.detailWaitTimer?.cancel?.();
    this.detailWaitTimer = null;
    this.detailMotion?.timer?.cancel();
    this.detailMotion = null;
    this.detailProgress = 1;
    this.graphFrames?.cancel();
    this.graphFrames = null;
    this.hoveredButtons?.clear?.();
    this.clearDetailHover();
    this.watchToken++; this.watching = null; this.picking = false;
    if (!keepWorkspaceWatches) this.watchRepos([], null);
    for (const entry of [...(this.pendingWatches ?? [])]) {
      if (entry.repo) {
        entry.pending?.cancel?.();
        this.pendingWatches.delete(entry);
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.watchToken = (this.watchToken ?? 0) + 1;
    this.warmTimer?.cancel?.();
    this.warmTimer = null;
    this.pollTimer?.cancel?.();
    this.pollTimer = null;
    this.readHintTimer?.cancel?.();
    this.readHintTimer = null;
    this.statusTimer?.cancel?.();
    this.statusTimer = null;
    this.detailWaitTimer?.cancel?.();
    this.detailWaitTimer = null;
    this.detailMotion?.timer?.cancel?.();
    this.detailMotion = null;
    this.closingDetail = null;
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.graphFrames?.cancel?.();
    this.graphFrames = null;
    if (this.graphMotion) {
      this.graphMotion.timer?.cancel?.();
      this.graphMotion.token = (this.graphMotion.token ?? 0) + 1;
    }
    this.clearDetailHover();
    for (const entry of this.pendingWatches ?? []) entry.pending?.cancel?.();
    this.pendingWatches?.clear?.();
    for (const sub of this.watched?.values() ?? []) sub.pending?.cancel?.();
    this.watched?.clear?.();
    this.hoveredButtons?.clear?.();
    this._cellPathCache?.clear?.();
    this._contPathCache?.clear?.();
    this.pickerDisclosure?.close?.();
    this.detailsPaneDisclosure?.close?.();
    this.inspectorSurface?.close?.();
    stopScrollThumbs(this);
    this.scrollHandle?.release?.();
    this.scrollHandle = null;
    this.reposScroll?.release?.();
    this.reposScroll = null;
    this.pickerScroll?.release?.();
    this.pickerScroll = null;
    this.detailsScroll?.release?.();
    this.detailsScroll = null;
    this.handle?.release?.();
    this.handle = null;
    for (const h of this.buttonFocus?.values?.() ?? []) h?.release?.();
    this.buttonFocus?.clear?.();
  }

  // Leaving a folder keeps it as it was; coming back shows that at once, while refresh reads it again.
  enter(context) {
    if (this.context && ["ready", "empty", "norepo", "workspace"].includes(this.state)) {
      const snapshot = Object.fromEntries(Object.keys(folderState()).map(k => [k, this[k]]));
      if (this.inlineDetails && (!snapshot.details || this.detailMotion?.exit))
        Object.assign(snapshot, { selected: null, details: null, detailFrame: null, detailClosed: null });
      keep(this.seen, this.context, snapshot, SEEN);
    }
    this.context = context; this.reset(); this.loading = null;
    const kept = this.seen.get(context);
    if (kept && (kept.state === "workspace" || (kept.state === "norepo" ? !kept.warmed : kept.scope === scopeOf(this)))) {
      Object.assign(this, kept);
      // A folder read ahead has its history but no table yet.
      if (this.root && !this.commits.length) this.build();
    }
  }

  // Like manygit: read the folders open in other spaces ahead, one at a time, so switching to one shows it at once.
  warm(cx) {
    if (this.closed || this.folder || this.warming || !windowVisible()) return;
    const machineOf = new Map(spaces().flatMap((s) => s.tabs.map((tab) => [tab.id, s.machine ?? null])));
    const todo = new Map();
    for (const p of panes()) {
      if (!p.cwd) continue;
      const where = { cwd: p.cwd, on: machineOf.get(p.tab) ?? null };
      todo.set(JSON.stringify(where), where);
    }
    // Other machines answer slower, and may not answer at all: last.
    const order = [...todo].filter(([key]) => key !== this.context && !this.seen.has(key)).sort(([, a], [, b]) => (a.on ? 1 : 0) - (b.on ? 1 : 0));
    if (!order.length) return;
    this.warming = true;
    cx.spawn(async () => {
      try {
        for (const [key, { cwd, on }] of order) {
          if (this.closed) return;
          const scope = scopeOf(this);
          const read = await readFolder(cwd, on, { all: this.all, remotes: this.remotes, remoteOnly: this.remoteOnly, limit: PAGE, status: false }).catch(() => null);
          if (this.closed) return;
          if (read && key !== this.context && !this.seen.has(key) && scope === scopeOf(this)) {
            // A folder that isn't a repository may hold some: entering it searches (Manygit).
            keep(this.seen, key, { ...folderState(), state: read.state ?? "ready", ...read, warmed: read.state === "norepo" }, SEEN);
          }
        }
      } finally { this.warming = false; }
    });
  }
  // A load belongs to its folder: a new folder starts at once, and a slower
  // load for the old one finds itself stale and drops its result.
  // timer: the 15 s re-read, which doesn't search a folder again that held no repositories.
  refresh(cx, full = true, timer = false) {
    if (this.closed) return;
    if (!windowVisible()) {
      this.statusTimer?.cancel?.();
      this.statusTimer = null;
      this.refreshOnShow = this.refreshOnShow === "full" || full ? "full" : "status";
      return;
    }
    full ||= this.refreshOnShow === "full";
    this.refreshOnShow = null;
    const { cwd, on } = location(this.folder), context = this.key();
    if (context !== this.context) { this.enter(context); full = true; }
    if (!cwd) { this.state = "nofolder"; return; }
    // A repository opened from the Manygit list loads in place of the folder.
    const { all, remotes, remoteOnly, limit } = this, opened = this.opened;
    const loadKey = JSON.stringify([context, opened]);
    if (this.loading?.key === loadKey) { this.again = this.again === "full" || full ? "full" : "status"; return; }
    // Each load has its own id: opening a repository and coming back can't revive an older one.
    const id = this.loadSeq = (this.loadSeq ?? 0) + 1;
    this.loading = { key: loadKey, id };
    this.again = null;
    if (this.state === "loading" && !this.showReadHint) {
      this.readHintTimer?.cancel?.();
      this.readHintTimer = cx.timer.after(300, cx => {
        this.readHintTimer = null;
        if (this.closed || this.loading?.id !== id || this.state !== "loading" || this.key() !== context) return;
        this.showReadHint = true;
        cx.notify();
      });
    }
    const stale = () => this.closed || this.loadSeq !== id || this.key() !== context;
    cx.spawn(async (cx) => {
      try {
        if (full || !this.root) {
          const read = await readFolder(opened ?? cwd, on, { all, remotes, remoteOnly, limit });
          if (stale()) return;
          if (read.state === "norepo") {
            if (opened) { this.state = "error"; this.error = `${tilde(opened, on)} isn't a git repository any more.`; return; }
            await this.scan(cwd, on, stale, cx, timer); return;
          }
          if (!opened && this.workspace) { this.workspace = null; this.watchRepos([], cx); }
          if (!on) this.watch(read.root, context, cx);
          // A second look that finds nothing new leaves the table as it is.
          const shown = this.state === "ready" || this.state === "empty";
          if (shown && read.signature === this.signature && read.scope === this.scope && sameFiles(read.files, this.files)) return;
          Object.assign(this, read);
        } else {
          const status = await visibleExec("git", [...READ, ...STATUS], { cwd: this.root, on: this.on });
          if (stale()) return;
          if (status.code !== 0) throw new Error(gitError(status));
          const files = parseStatus(status.stdout);
          if (sameFiles(files, this.files)) return;
          this.files = files;
        }
        this.build();
        if (this.selected === UNCOMMITTED && this.details) this.loadWorkingDetails(cx);
      } catch (e) {
        const missing = !stale() && await directoryMissing(opened ?? cwd, on, visibleExec);
        if (!stale()) {
          if (missing) {
            const { workspace, statuses } = this;
            this.reset(Boolean(opened));
            Object.assign(this, { opened, limit, ...(opened ? { workspace, statuses } : {}) });
          }
          Object.assign(this, { state: "error", error: missing ? MISSING_FOLDER : String(e?.message ?? e), cwd: opened ?? cwd, on });
        }
      } finally {
        if (!this.closed && this.loading?.id === id) {
          this.loading = null; cx.notify();
          if (this.again) this.refresh(cx, this.again === "full");
        }
      }
    });
  }

  // Manygit: find the repositories under cwd, then read each one's status.
  async scan(cwd, on, stale, cx, timer) {
    if (this.closed) return;
    const depth = depthSetting();
    if (timer && this.state === "norepo" && this.cwd === cwd) return;
    if (unsearched(cwd, on ? null : home())) { this.reset(); Object.assign(this, { state: "norepo", cwd, on, skipped: true }); return; }
    const found = await visibleExec("find", findArgs(cwd, depth), { on });
    if (this.closed || stale()) return;
    const repos = parseFound(cwd, found.stdout);
    if (!repos.length && found.code !== 0) throw new Error(found.stderr?.trim() || "Cannot search this folder.");
    if (!repos.length) { this.reset(); Object.assign(this, { state: "norepo", cwd, on }); return; }
    // The same list keeps its rows' statuses while they're read again.
    const same = this.workspace?.root === cwd, statuses = same ? this.statuses : new Map();
    if (!same) this.reset();
    this.workspace = { root: cwd, depth, repos }; this.statuses = statuses; this.cwd = cwd; this.on = on; this.state = "workspace";
    if (!on) { this.watching = "workspace"; this.watchRepos(repos, cx); }
    cx.notify();
    await pool(repos, 8, (repo) => this.readStatus(repo.path, on, stale, cx));
  }

  // on: the machine the list was read on, never whatever the panel shows by the time it runs.
  async readStatus(path, on, stale, cx) {
    if (this.closed || stale()) return;
    const subscription = this.watched?.get(path);
    if (subscription) subscription.dirty = false;
    const st = await readRepo(path, on, tagsShown()).catch((e) => ({ error: String(e?.message ?? e) }));
    if (this.closed || stale() || !this.workspace) return;
    if (JSON.stringify(st) !== JSON.stringify(this.statuses.get(path))) { this.statuses.set(path, st); cx.notify(); }
  }

  watchVisible() { return windowVisible(); }

  refreshWatchedRepos(cx) {
    if (!this.watched?.size || this.loading || !this.watchVisible()) return;
    for (const [path, sub] of this.watched) {
      if (!sub.dirty) continue;
      sub.dirty = false;
      cx.spawn(c => this.readStatus(path, null, () => this.watched.get(path) !== sub, c));
    }
  }

  // Keep exactly one pending subscription per listed repository.
  watchRepos(repos, cx) {
    if (this.closed || !this.watched) return;
    const live = new Set(repos.map(repo => repo.path));
    for (const [path, subscription] of this.watched) {
      if (live.has(path)) continue;
      this.watched.delete(path);
      subscription.pending?.cancel?.();
    }
    for (const path of live) {
      if (this.watched.has(path)) continue;
      const subscription = { path, pending: null };
      this.watched.set(path, subscription);
      const current = () => !this.closed && this.watched.get(path) === subscription;
      cx.spawn(async c => {
        try {
          while (current()) {
            subscription.pending = watchFolder(path + "/.git");
            const paths = await subscription.pending;
            if (!current() || !paths.length) break;
            if (paths.some(p => isRefChange(p.replace(/\\/g, "/")) || /[/\\]index$/.test(p))) {
              if (this.watchVisible()) await this.readStatus(path, null, () => !current(), c);
              else subscription.dirty = true;
            }
          }
        } catch { /* A linked worktree's .git is a file. The poll still refreshes its row. */ }
        finally { if (current()) this.watched.delete(path); }
      });
    }
  }

  // Manygit's fetch: every repository with a remote, 8 at a time, each row
  // updated as its fetch ends. It goes on in the background if you open a repository.
  fetchEvery(cx) {
    if (this.closed) return;
    const ws = this.workspace;
    if (!ws || this.fetchAll?.root === ws.root) return;
    const repos = ws.repos.filter((r) => fetchable(this.statuses.get(r.path))), on = this.on;
    const run = this.fetchAll = { root: ws.root, done: 0, total: repos.length, failed: 0 };
    const stale = () => this.closed || this.workspace?.root !== run.root;
    cx.spawn(async (cx) => {
      await pool(repos, 8, async (r) => {
        if (this.closed) return;
        const out = await visibleExec("env", FETCH, { cwd: r.path, on }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
        if (this.closed) return;
        if (out.code === 0) this.fetchErrors.delete(r.path);
        else { run.failed++; this.fetchErrors.set(r.path, (out.stderr || "git fetch failed").trim().split("\n").pop()); }
        run.done++;
        await this.readStatus(r.path, on, stale, cx);
        if (!this.closed) cx.notify();
      });
      if (this.closed) return;
      if (this.fetchAll === run) this.fetchAll = null;
      const repositories = (n) => `${n} ${n === 1 ? "repository" : "repositories"}`;
      notify(run.failed ? { title: `Fetched ${run.total - run.failed} of ${repositories(run.total)}`, body: "The failed ones show git's error on their row.", level: "warning" }
        : { title: `Fetched ${repositories(run.total)}`, level: "success", timeout: 3000 });
      cx.notify();
    });
    cx.notify();
  }

  // A row's right-click: its remotes and the machine's agents are read first
  // (one quick git call), then the menu opens at the pointer.
  repoMenu(r, cx) {
    if (this.closed) return;
    const seq = this.repoMenuSeq = (this.repoMenuSeq ?? 0) + 1;
    const context = this.context ?? this.key();
    const wsRoot = this.workspace?.root;
    const wasWorkspace = this.state === "workspace";
    const opened = this.opened;
    const st = this.statuses.get(r.path), on = this.on, where = on ?? "";
    const isStale = () => this.closed
      || seq !== this.repoMenuSeq
      || this.key() !== context
      || this.workspace?.root !== wsRoot
      || (wasWorkspace ? this.state !== "workspace" : (!this.picking || this.opened !== opened));
    cx.spawn(async () => {
      const [remotes, agents] = await Promise.all([
        visibleExec("git", REMOTES, { cwd: r.path, on }).then((o) => parseRemotes(o.stdout)).catch(() => []),
        // Herdr's + menu keeps the same list: use it at once rather than wait for the shell.
        this.agents.get(where) ?? shared("echo-new-menu.agents")?.[where] ?? visibleKnownAgents({ on }).catch(() => []),
      ]);
      if (isStale()) return;
      const installed = agents.filter((a) => a.installed).map(program => resolveProgram({ program }));
      this.agents.set(where, agents);
      const web = webUrl((remotes.find((x) => x.name === "origin") ?? remotes[0])?.url ?? "");
      const ctx = { root: r.path, on, current: st?.detached ? null : st?.branch ?? null, head: st?.head ?? null, branches: [], remotes: remotes.map((x) => x.name) };
      const target = { kind: "repo", path: r.path, status: st, agents: installed, web };
      openOverlay({ mod: "echo-git", kind: "popup", frame: "none", at: "pointer", width: 268, height: menuHeight(menuFor(target, ctx)), props: { role: "menu", target, ctx } });
      // Ask again in the background, so a newly installed agent shows next time.
      visibleKnownAgents({ on }).then((a) => { if (!isStale()) this.agents.set(where, a); }).catch(() => {});
    });
  }

  open(path, cx) {
    if (this.closed) return;
    const { workspace, statuses, cwd, on } = this;
    this.reset(true); Object.assign(this, { workspace, statuses, cwd, on, opened: path, state: "loading" });
    this.refresh(cx); cx.notify();
  }

  back(cx) {
    if (this.closed) return;
    const { workspace, statuses, cwd, on } = this;
    this.reset(true); Object.assign(this, { workspace, statuses, cwd, on, state: "workspace" });
    this.refresh(cx); cx.notify();
  }

  build() {
    const commits = withUncommitted(this.base, this.files.length, this.head);
    const { rows, width } = layoutLanes(commits);
    this.commits = commits; this.rows = rows; this.lanes = width;
    this.labels = new Map(commits.map((c) => [c.hash, labelsOf(c, this.remotes)]));
    this.index = new Map(commits.map((c, i) => [c.hash, i]));
    this.ctx = { root: this.root, on: this.on, current: this.current, head: this.head, branches: this.branches, remotes: this.remoteNames };
    this.state = commits.length ? "ready" : "empty"; this.error = null;
    if (this.detailSelection && !this.index.has(this.detailSelection.hash)) this.detailSelection = null;
    if (this.selected && !this.index.has(this.selected)) {
      this.selected = null;
      this.details = null;
      this.detailMotion?.timer?.cancel();
      this.detailMotion = null;
      this.detailFrame = null;
    }
  }

  // Ref moves reload the history; other edits only the uncommitted row, at most every 1.5 s.
  watch(root, context, cx) {
    if (this.closed || this.watching === root) return;
    this.watching = root;
    const token = this.watchToken;
    const loop = (dir, gitDir) => cx.spawn(async (cx) => {
      try {
        while (!this.closed && token === this.watchToken) {
          // Windows reports backslashes; the ref checks read slashes.
          const pending = watchFolder(dir);
          const entry = { pending, repo: true };
          this.pendingWatches?.add(entry);
          let paths;
          try {
            paths = (await pending).map((p) => p.replace(/\\/g, "/"));
          } finally {
            this.pendingWatches?.delete(entry);
          }
          if (this.closed || token !== this.watchToken) return;
          if (!paths.length) break;
          if (paths.some((p) => (gitDir || inGitDir(p)) && isRefChange(p))) this.refresh(cx, true);
          else if (paths.some((p) => !gitDir && !inGitDir(p))) {
            if (windowVisible()) this.statusSoon(cx);
            else this.refresh(cx, false);
          }
        }
      } catch { /* The periodic refresh remains available. */ }
      finally { if (!this.closed && token === this.watchToken) this.watching = null; }
    });
    loop(root, false);
    // A linked worktree keeps its refs in the main checkout's .git.
    cx.spawn(async () => {
      const result = await visibleExec("git", [...READ, "rev-parse", "--git-common-dir"], { cwd: root }).catch(() => null);
      const common = result?.code === 0 && result.stdout.trim();
      if (!common) return;
      const dir = /^([a-zA-Z]:)?[\\/]/.test(common) ? common : `${root}/${common}`;
      if (!this.closed && token === this.watchToken && this.key() === context && !dir.startsWith(`${root}/`)) loop(dir, true);
    });
  }

  statusSoon(cx) {
    if (this.closed || this.statusTimer) return;
    let active = true;
    const timer = cx.timer.after(Math.max(0, 1500 - (Date.now() - (this.lastStatus ?? 0))), (cx) => {
      active = false;
      this.statusTimer = null;
      if (this.closed) return;
      this.lastStatus = Date.now();
      this.refresh(cx, false);
    });
    if (active) this.statusTimer = timer ?? { cancel() {} };
  }

  loadMore(cx) { if (this.closed) return; this.limit += PAGE; this.refresh(cx); cx.notify(); }
  setScope(all, cx) { if (this.closed) return; if (this.all !== all) { this.all = all; this.limit = PAGE; this.refresh(cx); } cx.notify(); }
  setRemotes(cx) { if (this.closed) return; this.remotes = !this.remotes; this.refresh(cx); cx.notify(); }

  fetch(cx) {
    if (this.closed || this.fetching || !this.ctx) return;
    this.fetching = true;
    const ctx = this.ctx;
    cx.spawn(async (cx) => {
      await perform({ type: "fetch" }, {}, ctx).catch(() => {});
      this.fetching = false;
      if (this.closed) return;
      this.refresh(cx);
      cx.notify();
    });
    cx.notify();
  }

  graphWidth() {
    const lanesWidth = PAD * 2 + this.lanes * LANE;
    if (this.inlineDetails) return Math.min(lanesWidth, this.graphMax);
    return this.cols.graph ? this.clampColumn("graph", this.cols.graph)
      : Math.min(Math.max(GRAPH_MIN, lanesWidth), this.graphMax);
  }
  trailing() { return this.wide ? ["date", "author", "hash"] : ["date"]; }

  clampColumn(key, w) {
    const { min, max = (this.width ?? Infinity) * 0.7 } = COLUMNS[key];
    return Math.round(Math.max(min, Math.min(max, w)));
  }

  startDrag(key, e, cx) {
    if (this.closed) return;
    cx.stop_propagation();
    if (e.click_count < 2) { this.drag = { key, x: e.position.x, from: key === "graph" ? this.graphWidth() : this.cols[key] }; return; }
    if (this.cols[key] !== COLUMNS[key].width) { this.cols = { ...this.cols, [key]: COLUMNS[key].width }; this.saveColumns(); cx.notify(); }
  }

  moveDrag(e, cx) {
    if (this.closed) return;
    const d = this.drag;
    if (!d) return;
    if (d.axis === "y") {
      const h = this.clampDetail(d.from - (e.position.y - d.y) / this.unit());
      if (h !== this.detail) { this.detail = h; d.moved = true; cx.notify(); }
      return;
    }
    const w = this.clampColumn(d.key, d.from + COLUMNS[d.key].side * (e.position.x - d.x) / this.unit());
    if (w !== this.cols[d.key]) { this.cols = { ...this.cols, [d.key]: w }; d.moved = true; cx.notify(); }
  }

  endDrag(cx) {
    if (this.closed) return;
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.moved) { if (d.axis === "y") this.saveDetail(); else this.saveColumns(); }
    cx.notify();
  }

  saveColumns() { this.seenCols = JSON.stringify(this.cols); setShared("echo-git.columns", this.cols); }

  // The details strip's height (it holds the diff too): a dragged height, else what the list leaves.
  clampDetail(h) {
    const room = Math.max(DETAIL_MIN, (this.height ?? 900) - CHROME_H - DETAIL_ROWS * this.rowH());
    return Math.round(Math.max(DETAIL_MIN, Math.min(room, h)));
  }
  detailHeight() {
    if (this.detail > 0) return this.clampDetail(this.detail);
    // The room the history leaves: a short history hands it all to the strip, a long one keeps 320
    // and a short pane gets whatever fits rather than clipping the list.
    const rows = (this.commits.length + (this.hasMore ? 1 : 0)) * this.rowH();
    return this.clampDetail(Math.max(DETAIL_DEFAULT, (this.height ?? 900) - CHROME_H - rows));
  }
  startDetailDrag(e, cx) {
    if (this.closed) return;
    cx.stop_propagation();
    if (e.click_count >= 2) { this.detail = 0; this.seenDetail = 0; setShared("echo-git.details", 0); cx.notify(); return; }
    this.drag = { axis: "y", y: e.position.y, from: this.detailHeight() };
  }
  saveDetail() { this.seenDetail = this.detail; setShared("echo-git.details", this.detail); }
  rowTextRight() {
    return (this.width ?? Infinity) - (this.glassInspector ? VIEWPORT_MARGIN : 0) - GRAPH_RIGHT_INSET - ROW_PADDING;
  }
  // Where the description column ends: labels past it are clipped, so not clickable.
  labelLimit() {
    if (!this.width) return Infinity;
    if (this.inlineDetails) return this.rowTextRight() - INLINE_DATE_WIDTH - LABEL.GAP;
    return this.rowTextRight() - (props()?.bordered === false ? 0 : 2)
      - this.trailing().reduce((n, k) => n + this.cols[k] + LABEL.GAP, 0);
  }
  // Pointer positions come in window units; layout sizes are these units times the zoom.
  unit() {
    const zoom = safeZoom();
    if (this.scale !== null && this.scaleZoom !== zoom) {
      this.scale = null;
      this.scaleZoom = undefined;
    }
    return this.scale ?? zoom;
  }

  // A row is a whole number of screen pixels (21.6 at zoom 0.9 leaves hairline gaps between rows): rowPx is that,
  // rowH the same in the units an element's h() takes (the zoom scales it back).
  rowPx(zoom = safeZoom()) {
    const z = safeZoom(zoom);
    return Math.max(1, Math.round((this.inlineDetails ? 26 : ROW) * z));
  }
  rowH(zoom = safeZoom()) {
    const z = safeZoom(zoom);
    return this.rowPx(z) / z;
  }
  // The list's row height: units where Herdr zooms lists (rowH, still a whole number
  // of pixels once zoomed), screen pixels before.
  listRow() { return listsZoom() ? this.rowH() : this.rowPx(); }
  // What the lines' coordinates are multiplied by: nothing where Herdr zooms them itself.
  pathScale() { return listsZoom() ? 1 : this.unit(); }

  clicked(key, cx) {
    if (this.closed) return;
    const press = this.press;
    this.press = null;
    if (key === "more") return this.loadMore(cx);
    const commit = this.commits[this.index.get(key)];
    if (commit && (press?.count ?? 1) < 2) this.pick(commit, cx);
  }

  openContext(commit, ref = null) {
    if (this.closed || !this.ctx || this.context !== this.key()) return;
    const summary = brief(commit);
    const target = commit.uncommitted
      ? { kind: "uncommitted", commit: summary, staged: this.files.some(file => file.staged) }
      : ref && ref.kind !== "head" && ref.kind !== "detached"
        ? { kind: ref.kind, name: ref.name, commit: summary }
        : { kind: "commit", commit: summary };
    const items = menuFor(target, this.ctx);
    openOverlay({ mod: "echo-git", kind: "popup", frame: "none", at: "pointer", width: 268,
      height: menuHeight(items), props: { role: "menu", target, ctx: this.ctx } });
  }

  contextMenu(key, event) {
    if (this.closed) return;
    const commit = this.commits[this.index.get(key)];
    if (!commit) return;
    if (event.bounds?.height) {
      const zoom = safeZoom();
      this.scaleZoom = zoom;
      this.cachedZoom = this.scale = event.bounds.height / this.rowH(zoom);
    }
    const x = (event.local_position?.x ?? 0) / this.unit(), width = this.graphWidth();
    let ref;
    if (this.inlineDetails) {
      const { first, primary } = this.refLayout(commit, width);
      const start = width + LABEL.GAP + ROW_PADDING;
      if (x >= start && x < start + primary) ref = first;
    } else ref = hitLabel(this.labels.get(key), x, width, this.labelLimit())?.part;
    this.openContext(commit, ref);
  }

  pick(commit, cx) {
    if (this.closed) return;
    if (this.detailSelection?.hash === commit.hash || this.selected === commit.hash) {
      this.closeDetail(cx);
      return;
    }
    this.handle?.focus?.();
    if (commit.uncommitted) {
      this.detailSelection = null;
      const outline = this.inlineDetails ? joinFiles(this.files.slice(0, 500), "") : null;
      this.showDetail({ hash: commit.hash, read: { details: null, outline } }, cx);
      this.loadWorkingDetails(cx);
      return;
    }
    const read = this.loadDetails(commit, cx);
    if (!read) return;
    const selection = this.detailSelection = { hash: commit.hash, read };
    if (read.details || !this.inlineDetails) this.showDetail(selection, cx);
    else {
      this.detailWaitTimer?.cancel?.();
      this.detailWaitTimer = cx.timer.after(DETAIL_WAIT, cx => {
        this.detailWaitTimer = null;
        if (!this.closed && this.detailSelection === selection && this.selected !== selection.hash && this.detailIsCurrent(read))
          this.showDetail(selection, cx);
      });
    }
  }

  detailIsCurrent(read) {
    return this.root === read.root && this.on === read.on && this.key() === this.context;
  }

  showDetail(selection, cx) {
    const { hash, read } = selection;
    this.selected = hash;
    this.details = read.details;
    this.detailClosed = new Set();
    this.detailFrame = read.details ? null : { outline: read.outline, page: 0 };
    this.detailProgress = 0;
    this.animateDetail(1, cx);
  }

  closeDetail(cx) {
    if (this.closed) return;
    this.detailSelection = null;
    this.workingDetailRead = null;
    this.detailWaitTimer?.cancel?.();
    this.detailWaitTimer = null;
    if (this.selected && !this.detailMotion?.exit) this.animateDetail(0, cx);
  }

  animateDetail(to, cx) {
    const previous = this.detailMotion;
    previous?.timer?.cancel();
    this.detailMotion = null;
    const clear = cx => {
      this.detailProgress = 0;
      this.detailMotion = this.selected = this.details = this.detailFrame = null;
      cx.notify();
    };
    if (to) {
      this.detailProgress = 1;
      if (this.inlineDetails && !reduceMotion()) this.detailMotion = { seed: true, hash: this.selected };
      cx.notify();
    } else if (!this.inlineDetails || reduceMotion() || !this.detailProgress) clear(cx);
    else {
      const at = Date.now();
      const phase = this.detailMotion = { exit: true, at, from: detailSize(previous, at) };
      phase.timer = cx.timer.after(reduceMotion() ? Math.min(EXIT_MS, 100) : EXIT_MS, cx => { if (!this.closed && this.detailMotion === phase) clear(cx); });
      cx.notify();
    }
  }

  loadWorkingDetails(cx) {
    if (this.closed) return;
    const { root, on, files, head, context } = this;
    const read = this.workingDetailRead = {};
    cx.spawn(async (cx) => {
      let details;
      try {
        const result = head ? await visibleExec("git", [...READ, "diff", "--no-renames", "--no-ext-diff", "--numstat", "-z", "HEAD"], { cwd: root, on }) : { stdout: "" };
        const stats = joinFiles(files, result.stdout);
        details = { files: stats.slice(0, 500), more: Math.max(0, stats.length - 500) };
      } catch (e) { details = { error: String(e?.message ?? e) }; }
      if (!this.closed && this.workingDetailRead === read && this.context === context && this.key() === context
          && this.selected === UNCOMMITTED && !this.detailMotion?.exit) {
        this.details = details;
        cx.notify();
      }
    });
  }

  loadDetails(commit, cx) {
    const { root, on } = this;
    if (this.closed || !root || !commit || commit.uncommitted || this.key() !== this.context) return null;
    const hash = commit.hash;
    const key = JSON.stringify([on, root, hash]);
    const known = this.commitDetails.get(key);
    if (known) return { root, on, details: known };
    if (this.detailReads.has(key)) return this.detailReads.get(key);
    const read = { root, on, outline: null, details: null };
    const git = (args) => visibleExec("git", [...READ, ...args], { cwd: root, on });
    this.detailReads.set(key, read);
    cx.spawn(async (cx) => {
      try {
        const args = fileArgs(commit);
        const [body, files] = await Promise.all([
          git(["show", "-s", "--format=%an%x1f%ae%x1f%cn%x1f%ct%x1f%B", hash]),
          this.inlineDetails ? readCommitFiles(git, hash, outline => { read.outline = outline; })
            : Promise.all([git(args.status), git(args.numstat)]).then(([status, numstat]) => joinFiles(status.stdout, numstat.stdout)),
        ]);
        if (body.code !== 0) throw new Error(body.stderr.trim());
        const [author, email, committer, committed, message] = body.stdout.split("\x1f");
        read.details = { author, email, committer, committed: Number(committed), message: (message ?? "").trim(),
          files: this.inlineDetails ? files : files.slice(0, 500), more: this.inlineDetails ? 0 : Math.max(0, files.length - 500) };
        keep(this.commitDetails, key, read.details, DETAILS);
      } catch (e) { read.details = { error: String(e?.message ?? e) }; }
      this.detailReads.delete(key);
      const selection = this.detailSelection;
      if (this.closed || selection?.read !== read || !this.detailIsCurrent(read)) return;
      if (this.selected === hash) { this.details = read.details; cx.notify(); }
      else this.showDetail(selection, cx);
    });
    return read;
  }

  // ---- drawing

  graphCell(row, commit, colors, t, width) {
    const rowH = this.rowH();
    const x = (lane) => PAD + lane * LANE + LANE / 2;
    // Elements are scaled by the zoom; before Herdr 0.1.12 a list's paint_path wasn't, so the lines scale to match the dots.
    const z = this.pathScale();
    const cacheKey = `${rowH}|${z}|${t.dim}|${colors.join(",")}`;
    const cache = this._cellPathCache ??= new Map();
    const cached = cache.get(row);
    let built = cached?.key === cacheKey && cached.segments === row.segments ? cached.items : null;
    if (built) {
      cache.delete(row);
      cache.set(row, cached);
    } else {
      const paths = new Map(), px = (lane) => x(lane) * z, py = (v) => v * rowH * z;
      // One stroked path per color: a row is a handful of paints, however many lanes cross it.
      for (const [a, ya, b, yb, c, dashed] of row.segments) {
        const color = dashed ? t.dim : colors[c % colors.length], key = `${color}${dashed ? "-" : ""}`;
        let p = paths.get(key)?.p ?? (dashed ? PathBuilder.stroke(1.5 * z).dash_array([3 * z, 3 * z]) : PathBuilder.stroke(1.5 * z));
        p = p.move_to(px(a), py(ya));
        if (a === b) p = p.line_to(px(b), py(yb));
        else { const mid = (py(ya) + py(yb)) / 2; p = p.cubic_bezier_to(px(b), py(yb), px(a), mid, px(b), mid); }
        paths.set(key, { p, color });
      }
      built = [...paths.values()].map(({ p, color }) => ({ path: p.build(), color }));
      cache.delete(row);
      if (cache.size >= 256) cache.delete(cache.keys().next().value);
      cache.set(row, { key: cacheKey, segments: row.segments, items: built });
    }
    const color = commit.uncommitted ? t.dim : colors[row.lane % colors.length];
    const dot = div().absolute().left(x(row.lane) - 4).top(rowH / 2 - 4).size(8).rounded(4);
    return div().relative().flex_none().w(width).h(rowH).overflow_hidden()
      .children(built.map(({ path, color }) => window.paint_path(path, color).absolute().top(0).left(0).size_full()))
      // HEAD is a ring, as in Git Graph; uncommitted changes a gray one.
      .child(commit.head || commit.uncommitted ? dot.bg(t.background.slice(0, 7)).border(2).border_color(color) : dot.bg(color));
  }

  label(label, color, t, mono) {
    const current = label.kind === "branch" && label.head;
    const edge = label.kind === "tag" ? t.ansi3 : label.kind === "head" ? t.muted : color;
    return h_flex().flex_none().w(label.width).h(18).rounded(9).border_1().border_color(edge).overflow_hidden()
      .when(current, (e) => e.bg(color)).when(label.kind === "head", (e) => e.bg(t.muted))
      .children(label.parts.map((part, i) => {
        const fg = current || part.kind === "head" ? t.background.slice(0, 7) : part.kind === "tag" ? t.ansi3 : i > 0 ? t.muted : t.foreground;
        const glyph = part.kind === "branch" ? (part.head ? "check" : "branch") : part.kind === "tag" ? "tag" : "cloud";
        return h_flex().w(part.width).h_full().flex_none().px(LABEL.PAD).gap(3).items_center().overflow_hidden()
          .when(i > 0, (e) => e.border_l(1).border_color(edge).bg(current ? t.background.slice(0, 7) + "33" : edge + "1f"))
          .when(Boolean(part.icon), (e) => e.child(svg(icon(glyph)).size(10).flex_none().text_color(fg)))
          .child(div().font_family(mono).text_size(LABEL.FONT).when(current, (e) => e.font_semibold()).text_color(fg).child(part.text));
      }));
  }

  refLayout(commit, width) {
    const refs = [...commit.refs].sort((a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head)));
    const first = refs[0];
    if (!first) return { refs, first, primary: 0, rest: 0 };
    const rest = refs.length > 1 ? REF_BADGE_WIDTH + LABEL.GAP : 0;
    const length = Array.from(first.name).length;
    const minimum = refTextWidth(Math.min(length, REF_MIN_CHARS + 1));
    const full = refTextWidth(Math.min(length, LABEL.MAX)) + LABEL.ICON;
    const space = this.labelLimit() - width - LABEL.GAP - ROW_PADDING - rest;
    const primary = Math.max(minimum, Math.min(full, space - LABEL.GAP - REF_SUBJECT_TARGET));
    return { refs, first, primary, rest, glyph: primary >= full };
  }

  refPill(ref, width, color, t, mono, tooltip = ref.name, showGlyph = width >= 52) {
    const edge = ref.kind === "tag" ? t.ansi3 : color;
    const glyph = ref.kind === "tag" ? "tag" : ref.kind === "remote" ? "cloud" : "branch";
    return h_flex().w(width).h(18).px(LABEL.PAD).gap(3).flex_none().items_center().rounded(9).border_1()
      .border_color(edge).tooltip(tooltip)
      .when(Boolean(ref.head), el => el.bg(edge)).text_color(ref.head ? t.background.slice(0, 7) : t.muted)
      .when(showGlyph, el => el.child(svg(icon(glyph)).size(10).flex_none()))
      .child(div().min_w(0).truncate().font_family(mono).text_size(REF_TEXT_SIZE).child(ref.name));
  }

  commitRefs(commit, width, color, t, mono) {
    const { refs, first, primary, rest, glyph } = this.refLayout(commit, width);
    if (!primary || !first) return [];
    const names = refs.map(ref => ref.name).join("\n");
    const badges = [this.refPill(first, primary, color, t, mono, names, glyph)];
    if (rest) badges.push(div().w(REF_BADGE_WIDTH).h(18).flex_none().flex().items_center().justify_center()
      .rounded(9).bg(t.hover).text_size(10).text_color(t.muted).tooltip(names).child(`+${refs.length - 1}`));
    return badges;
  }

  continuation(row, width, height, colors, t) {
    const rails = row.segments.filter(segment => segment[3] === 1);
    const scale = this.pathScale();
    const cache = this._contPathCache ??= new Map();
    return div().w(width).h(height).relative().flex_none().overflow_hidden()
      .children(rails.map(([, , end, , color, dashed]) => {
        const key = `${end}|${height}|${scale}|${dashed ? 1 : 0}`;
        let built = cache.get(key);
        if (!built) {
          const x = (PAD + end * LANE + LANE / 2) * scale;
          const path = PathBuilder.stroke(1.5 * scale);
          if (dashed) path.dash_array([3 * scale, 3 * scale]);
          built = path.move_to(x, 0).line_to(x, height * scale).build();
          if (cache.size >= 256) cache.delete(cache.keys().next().value);
          cache.set(key, built);
        }
        return window.paint_path(built, dashed ? t.dim : colors[color % colors.length]).absolute().top(0).left(0).size_full();
      }));
  }

  graphDetails(commit, index, width, h = this.rowH(), labelLimit = this.labelLimit()) {
    if (this.selected !== commit.hash) return [];
    const key = commit.hash, details = this.details;
    const rows = commit.uncommitted ? [] : [
      { id: "subject", kind: "subject", height: h * 2 },
      { id: "author", kind: "author", height: h },
    ];
    const limit = Math.max(56, labelLimit - width - 16);
    for (const ref of commit.refs) rows.push({ id: `ref:${ref.kind}:${ref.name}`, kind: "ref", height: h, ref, limit });
    const frame = this.detailFrame;
    const fileList = details?.files ?? frame?.outline ?? [];
    const count = fileList.length;
    if (count) {
      const add = fileList.reduce((sum, file) => sum + file.add, 0);
      const del = fileList.reduce((sum, file) => sum + file.del, 0);
      rows.push({ id: "summary", kind: details?.error ? "message" : details ? "summary" : "skeleton",
        height: h, count, add, del, text: details?.error });
      const tree = this.changes?.view === "tree";
      const entries = tree ? fileTree(fileList, this.detailClosed ?? new Set()) : fileList;
      // If even the outline was late, keep a fixed eight-row page after filling.
      if (frame && !frame.outline) {
        frame.pages = Math.ceil(entries.length / DETAIL_PAGE);
        frame.page = Math.min(frame.page, Math.max(0, frame.pages - 1));
      }
      const files = frame && !frame.outline ? entries.slice(frame.page * DETAIL_PAGE, (frame.page + 1) * DETAIL_PAGE) : entries;
      for (const entry of files) {
        const folder = entry.kind === "folder", path = folder ? entry.path : (entry.file ?? entry).path;
        const kind = details?.error ? "blank" : !details ? "skeleton" : folder ? "folder" : "file";
        rows.push({ id: `${folder ? "dir" : "file"}:${path}`, kind, height: h,
          file: folder ? null : (entry.file ?? entry), path, name: entry.name, tree, depth: entry.depth ?? 0 });
      }
    } else rows.push({ id: "summary", kind: details ? "message" : "skeleton", height: h,
      text: details?.error ?? "No changed files" });
    if (frame && !frame.outline) {
      const slots = rows.findIndex(row => row.id === "summary") + 1 + DETAIL_PAGE;
      while (rows.length < slots)
        rows.push({ id: `slot:${rows.length}`, kind: details ? "blank" : "skeleton", height: h });
      rows.push({ id: "page", kind: "page", height: h, frame });
    }
    const extent = rows.reduce((sum, row) => sum + row.height, 0);
    let remaining = extent * this.detailProgress;
    return rows.flatMap((row, i) => {
      const height = Math.min(row.height, remaining);
      remaining -= height;
      return height < 0.5 ? [] : [{ ...row, height, fullHeight: row.height, key: `detail:${key}:${row.id}`,
        commit, detailIndex: index, first: i === 0, last: i === rows.length - 1 }];
    });
  }

  detailRow(row, t, mono, width, colors) {
    const { commit, height } = row, lane = this.rows[row.detailIndex];
    const color = colors[lane.lane % colors.length];
    const shell = h_flex().id(row.key).w_full().min_w(0).overflow_hidden().h(height).gap(LABEL.GAP)
      .child(this.continuation(lane, width, height, colors, t));
    const body = h_flex().flex_1().min_w(0).h(row.fullHeight).gap(6).items_center().px(ROW_PADDING).text_size(12)
      .bg(t.hover).when(row.first, el => el.rounded_t(9)).when(row.last, el => el.rounded_b(9));
    if (row.kind === "subject") body.items_start().pt(5).child(div().flex_1().min_w(0).h(36).overflow_hidden()
      .whitespace_normal().line_height("18px").font_semibold().text_color(t.foreground).tooltip(commit.subject).child(commit.subject));
    if (row.kind === "author") {
      const hash = commit.hash.slice(0, 8), copied = this.copiedHash === commit.hash;
      // Virtual rows stay callback-free. Retain both labels so GPUI can
      // retarget their opacity on copy, expiry or a repeat click.
      const label = (id, text, shown) => fadeOpacity(div().id(`${id}-${commit.hash}`)
        .truncate().opacity(shown ? 1 : 0).child(text), CROSSFADE_MS, !shown);
      body.child(div().w(INLINE_HASH_WIDTH).flex_none().relative().rounded(5).text_size(10).text_color(t.muted)
        .font_family(mono).cursor_pointer().tooltip(copied ? "Copied" : "Copy commit hash")
        .hover(el => el.bg(t.raised))
        .child(label("commit-hash", hash, !copied))
        .child(label("commit-copied", "Copied", copied).absolute().inset_0()))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(this.details?.author ?? commit.author))
        .child(div().flex_none().text_color(t.dim).child(ago(commit.time)));
    }
    if (row.kind === "ref") body.child(this.refPill(row.ref, Math.min(row.limit, 28 + row.ref.name.length * 6), color, t, mono));
    if (row.kind === "summary") body.text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(`${row.count} ${row.count === 1 ? "file" : "files"} changed`))
      .child(DiffStat(row, t));
    if (row.kind === "message") body.text_color(t.muted).child(div().truncate().child(row.text));
    if (row.kind === "skeleton") body.pl(10 + Math.min(row.depth ?? 0, 2) * 8)
      .child(div().w(row.id === "summary" ? 67 : 110).max_w("75%").h(8).rounded(4).bg(t.dim).opacity(0.28));
    if (row.kind === "page" && row.frame.pages > 1) body.text_color(t.muted).text_size(11)
      .child(div().flex_1().truncate().text_left().child(row.frame.page > 0 ? "‹ Previous" : ""))
      .child(div().flex_none().child(`${row.frame.page + 1} of ${row.frame.pages}`))
      .child(div().flex_1().truncate().text_right().child(row.frame.page + 1 < row.frame.pages ? "Next ›" : ""));
    // Allow for the frame, row padding, icon and gaps before using space for an indent.
    const spaceForIndent = (this.width ?? 292) - width - LABEL.GAP - 44 - FILE_STATUS_WIDTH - 120;
    const step = Math.min(10, spaceForIndent / 3);
    const level = step >= 4 ? Math.min(row.depth ?? 0, 3) : 0;
    const indent = level * step;
    const isTreeRow = row.kind === "folder" || row.kind === "file";
    const open = row.kind === "folder" && !this.detailClosed?.has(row.path);
    if (isTreeRow) body.relative().child(hierarchyFill({
      inset: level ? indent + Math.max(4, 13 - step) : 0, corner: row.fullHeight / 2, hover: t.raised, pressed: t.selected,
    }));
    if (row.kind === "folder") {
      body.pl(ROW_PADDING + indent).cursor_pointer()
        .child(svg(`mods/echo-git/changes/icons/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none())
        .child(FileIcon({ icons: this.changes?.fileIcons, path: `${this.root}/${row.path}`, dir: true, open, t }))
        .child(div().flex_1().min_w(0).text_ellipsis_start().whitespace_nowrap()
          .text_color(t.muted).tooltip(row.path).child(row.name));
    }
    if (row.kind === "file") {
      const { file } = row, parts = file.path.split("/"), name = parts.pop();
      const directory = row.tree ? "" : parts.join("/");
      const action = (glyph, tip) => div().size(20).flex_none().flex().items_center().justify_center()
        .rounded(5).role("button").accessibility_label(tip).tooltip(tip).hover(el => el.bg(t.selected))
        .child(svg(`mods/echo-git/changes/icons/${glyph}.svg`).size(13).text_color(t.muted));
      // The hover target covers the row. Fading the subtree reveals both SVG
      // masks and covers just the metadata, without a per-item JS handler.
      const actions = fadeOpacity(h_flex().id(`actions-${row.key}`).absolute().inset_0().pr(ROW_PADDING)
        .justify_end().items_center().opacity(0).hover(el => el.opacity(1)), CROSSFADE_MS)
        .child(h_flex().w(FILE_STATUS_WIDTH).h_full().rounded_r(row.fullHeight / 2).bg(t.raised).justify_end().items_center()
          .child(action("diff-inline", "Open Diff"))
          .child(file.status === "D" ? div().w(20) : action("file", "Open File")));
      body.pl(ROW_PADDING + indent).cursor_pointer()
        .child(FileIcon({ icons: this.changes?.fileIcons, path: `${this.root}/${file.path}`, color: t.muted, t }))
        .child(h_flex().flex_1().min_w(0).gap(4).items_center()
          .child(div().min_w(0).truncate().text_color(t.foreground).tooltip(file.path).child(name))
          .when(Boolean(directory), el => el.child(div().max_w("25%").min_w(0).text_ellipsis_start()
            .whitespace_nowrap().text_color(t.dim).child(directory))))
        .child(h_flex().w(FILE_STATUS_WIDTH).flex_none().min_w(0).items_center().child(FileRowStats(file, file.status)))
        .child(actions);
    }
    if (isTreeRow && row.tree && step >= 4)
      body.children(hierarchyGuides(level, 11.5, step, t.border, open && level < 3 ? 7 : 0));
    const phase = this.detailMotion;
    const alpha = phase?.exit || phase?.seed ? 0 : 1;
    return shell.child(fadeOpacity(body.id(`${row.key}-card`).opacity(alpha),
      !phase || phase.seed ? 0 : phase.exit ? EXIT_MS : ENTER_MS, Boolean(phase?.exit)));
  }

  clickDetail(row, cx) {
    if (this.closed) return;
    const press = this.press;
    this.press = null;
    if (this.selected !== row.commit.hash || this.context !== this.key()) return;
    if (row.kind === "folder") {
      const closed = new Set(this.detailClosed);
      if (!closed.delete(row.path)) closed.add(row.path);
      this.detailClosed = closed;
      cx.notify();
    }
    if (row.kind === "page" && press && row.frame.pages > 1) {
      const step = press.x < this.width / 2 ? -1 : 1;
      row.frame.page = Math.max(0, Math.min(row.frame.pages - 1, row.frame.page + step));
      cx.notify();
    }
    const hashLeft = this.graphWidth() + LABEL.GAP + ROW_PADDING;
    if (row.kind === "author" && press?.x >= hashLeft && press.x < hashLeft + INLINE_HASH_WIDTH) {
      cx.write_to_clipboard(row.commit.hash);
      this.copiedHash = row.commit.hash;
      cx.notify();
      this.copyTimer?.cancel();
      this.copyTimer = cx.timer.after(1600, cx => {
        if (this.closed || this.copiedHash !== row.commit.hash) return;
        this.copiedHash = null;
        cx.notify();
      });
    }
    if (row.kind === "file") {
      // The list delivers the stable row key. The viewport's preceding press
      // identifies which fixed action slot was under the pointer.
      const rightEdge = this.rowTextRight();
      if (row.file.status !== "D" && press?.x >= rightEdge - 20 && press.x < rightEdge)
        openWorkingFile(this.root, this.on, row.file);
      else openFileDiff(this.root, this.on, JSON.parse(this.context), row.commit, row.file);
    }
  }

  row(i, t, colors, mono, width) {
    const commit = this.commits[i], row = this.rows[i], color = colors[row.lane % colors.length];
    // Merge commits are muted, as Git Graph does by default.
    const fg = commit.uncommitted ? t.muted : commit.parents.length > 1 ? t.muted : t.foreground;
    const selected = this.selected === commit.hash, height = this.rowH();
    return h_flex().id(`c-${commit.hash}`).relative().w_full().min_w(0).h(height).flex_none().pr(ROW_PADDING)
      .gap(LABEL.GAP).items_center().overflow_hidden()
      .child(hierarchyFill({ inset: width + LABEL.GAP, corner: height / 2,
        rest: selected ? glassMaterial(t).selected : commit.head ? color + "14" : null,
        hover: selected ? glassMaterial(t).selected : t.hover, pressed: t.selected }))
      .child(this.graphCell(row, commit, colors, t, width))
      // Labels and description clip together, so many labels never push the fixed columns out.
      .child(h_flex().flex_1().min_w(0).h_full().gap(LABEL.GAP).items_center().overflow_hidden()
        .when(this.inlineDetails, el => el.pl(ROW_PADDING))
        .children(this.inlineDetails ? this.commitRefs(commit, width, color, t, mono)
          : this.labels.get(commit.hash).map(l => this.label(l, color, t, mono)))
        .when(this.markers.has(commit.hash), e => {
          const marker = this.markers.get(commit.hash);
          return e.child(div().flex_none().text_color(t.muted).tooltip(marker)
            .child(marker === "Outgoing" ? "↑" : "↓"));
        })
        .child(div().flex_1().min_w(0).truncate().text_color(fg).when(commit.head, (e) => e.font_semibold()).child(commit.subject)))
      .child(div().w(this.inlineDetails ? INLINE_DATE_WIDTH : this.cols.date).flex_none().text_right().truncate().text_color(t.dim).child(commit.uncommitted ? "*" : ago(commit.time)))
      .when(!this.inlineDetails && this.wide, (e) => e
        .child(div().w(this.cols.author).flex_none().truncate().text_color(t.muted).child(commit.uncommitted ? "*" : commit.author))
        .child(div().w(this.cols.hash).flex_none().font_family(mono).text_size(11).text_color(t.dim).child(commit.uncommitted ? "*" : commit.hash.slice(0, 8))));
  }

  iconButton(id, glyph, tip, active, action, t) {
    const names = { close: "Close", fetch: "Fetch", refresh: "Refresh", settings: "Git Settings" };
    const label = tip ?? names[glyph] ?? glyph;
    const focus = this.buttonFocus?.get(id);
    const hovered = Boolean(this.hoveredButtons?.has(id));
    const isClose = glyph === "close";
    const look = isClose ? glassLook(t) : null;
    const solidClose = isClose && (look.contrast || look.solid);
    const closeInk = solidClose ? t.foreground : (look?.dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
    const closeActive = s => s.bg(solidClose ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff36" : "#00000022"));
    const btn = h_flex().id(id)
      .when(!tip, el => el.size(24).justify_center())
      .when(Boolean(tip), el => el.h(24).px(6).gap(5))
      .flex_none().items_center()
      .text_size(12).cursor_pointer().role("button").accessibility_label(label).tooltip(label).tab_stop(true)
      .when(Boolean(focus), el => el.track_focus(focus))
      .on_hover((over, cx) => {
        if (this.closed) return;
        this.hoveredButtons ??= new Set();
        if (over === this.hoveredButtons.has(id)) return;
        if (over) this.hoveredButtons.add(id);
        else this.hoveredButtons.delete(id);
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => {
        if (this.closed) return;
        cx.stop_propagation();
        this.pointerFocusButton = id;
        cx.notify();
      })
      .on_key_down((e, cx) => {
        if (this.closed) return;
        if (this.pointerFocusButton === id) this.pointerFocusButton = null;
        if (!e.is_held && ["enter", "space"].includes(e.keystroke ?? e.key)) {
          cx.stop_propagation();
          action(e, cx);
        }
      })
      .on_click((e, cx) => { if (!this.closed) action(e, cx); })
      .child(svg(isClose ? "mods/echo-pane/close.svg" : icon(glyph))
        .size(isClose ? 12 : 13).flex_none()
        .text_color(isClose ? (hovered ? closeInk : t.dim) : (hovered || active ? t.foreground : t.muted)))
      .when(Boolean(tip), el => el.child(tip));
    if (this.pointerFocusButton === id && !this.buttonFocus?.get(id)?.is_focused?.()) this.pointerFocusButton = null;
    const halo = focusHalo(btn, t, 12, { showFocus: !(hovered || this.pointerFocusButton === id) });
    if (isClose) {
      return halo
        .text_color(hovered ? closeInk : t.dim)
        .when(hovered, closeHover)
        .hover(closeHover)
        .active(closeActive);
    }
    return halo
      .text_color(hovered || active ? t.foreground : t.muted)
      .when(active, el => el.bg(t.selected))
      .hover(style => style.bg(t.hover).text_color(t.foreground))
      .active(style => style.bg(t.selected));
  }

  header(t) {
    const ready = this.state === "ready" || this.state === "empty", ws = this.workspace;
    const where = this.current ?? (this.head ? `detached at ${this.head.slice(0, 8)}` : null);
    // Opened from the Manygit list: "‹ Manygit" goes back to it, the repository's name
    // drops the same rows down over the graph to switch to another.
    const repo = ws && this.opened ? ws.repos.find((r) => r.path === this.opened) : null;
    const settingsShown = this.state === "workspace" || (this.state === "norepo" && !this.skipped);
    return h_flex().h(42).flex_none().px(12).gap(8).items_center()
      .when(!repo, (e) => e.child(div().text_size(13).font_semibold().child(ws ? "Manygit" : "Git")))
      .when(Boolean(repo), (e) => e
        .child(h_flex().id("graph-back").h(24).pl(2).pr(6).gap(3).flex_none().items_center().rounded(12).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.back(cx))
          .child(svg(icon("back")).size(14).flex_none().text_color(t.muted)).child(div().text_size(13).font_semibold().child("Manygit")))
        .child(h_flex().id("graph-repository").h(22).px(7).gap(5).min_w(0).items_center().rounded(11).cursor_pointer()
          .bg(this.picking ? glassMaterial(t).selected : t.raised).text_color(t.foreground).hover((s) => s.bg(this.picking ? glassMaterial(t).selected : t.hover)).on_click((_e, cx) => this.togglePicker(cx))
          .child(svg(icon("folder")).size(12).flex_none()).child(div().min_w(0).truncate().text_size(12).font_semibold().child(repo.name))))
      .when(ready && Boolean(where), (e) => e.child(h_flex().h(22).px(7).gap(5).min_w(0).items_center().rounded(11).bg(t.raised).text_color(t.muted)
        .child(svg(icon(this.current ? "branch" : "commit")).size(12).flex_none()).child(div().min_w(0).truncate().text_size(12).font_semibold().child(where))))
      .when(this.state === "workspace", (e) => e.child(div().flex_none().text_size(12).text_color(t.dim).child(count(ws.repos.length, "repo"))))
      .child(div().flex_1())
      // A newer release: a dot, and the update window on click.
      .when(Boolean(available()), (e) => e.child(h_flex().id("graph-update").h(24).px(7).gap(5).flex_none().items_center().rounded(12).text_size(12)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => { if (!this.closed) cx.stop_propagation(); })
        .on_click(() => { if (!this.closed) openUpdate(); }).child(div().size(6).rounded(3).bg(t.muted)).child("Update Graph")))
      .when(ready && this.remoteNames?.length > 0, (e) => e.child(this.iconButton("graph-fetch", "fetch", this.fetching ? "Fetching…" : null, false, (_e, cx) => this.fetch(cx), t)))
      .when(this.state === "workspace", (e) => {
        const run = this.fetchAll?.root === ws.root ? this.fetchAll : null;
        return e.child(this.iconButton("graph-fetch-all", "fetch", run ? `Fetching ${run.done}/${run.total}…` : "Fetch All", Boolean(run), (_e, cx) => this.fetchEvery(cx), t));
      })
      .when(this.state !== "nofolder", (e) => e.child(this.iconButton("graph-refresh", "refresh", null, false, (_e, cx) => this.refresh(cx), t)))
      .when(settingsShown, (e) => e.child(this.iconButton("graph-settings", "settings", null, false, () => this.openSettings(), t)));
  }

  openSettings() {
    if (this.closed) return;
    openOverlay({ mod: "echo-git", kind: "popup", frame: "none", at: "pointer", width: 240, height: 88, props: { role: "settings" } });
  }

  // Manygit's repository pane: grouped by folder, each row its branch, uncommitted
  // changes and how it stands against its upstream. A click opens its graph.
  repoRows(t) {
    const repos = this.workspace.repos, grouped = repos.some((r) => r.group);
    const rows = [];
    let height = 8;
    repos.forEach((r, i) => {
      if (grouped && r.group !== repos[i - 1]?.group) {
        rows.push(div().h(26).flex_none().px(14).pt(9).text_size(11).text_color(t.dim).truncate().child(r.group ? `${r.group}/` : "./"));
        height += 26;
      }
      rows.push(this.repoRow(r, i, grouped, t));
      height += 34;
    });
    return { rows, height };
  }

  sectionScroll(content, id, height = null, scroll = null, t = palette()) {
    if (!this.hoverScrollbars) return content;
    if (scroll) {
      content.track_scroll(scroll).on_scroll_wheel((_e, cx) => {
        if (!this.closed) trackScrollThumb(this, id, scroll, cx);
      });
    }
    return v_flex().id(`${id}-viewport`).relative().w_full().min_h(0).min_w(0).overflow_x_hidden()
      .when(height === null, el => el.flex_1())
      .when(height !== null, el => el.h(height).flex_none())
      .child(content)
      .on_hover((hovered, cx) => { if (!this.closed) setScrollbarHover(this, id, hovered, cx); })
      .when(!this.inspectorAnimating && (this.hoveredScrollbars?.has(id) || isScrollThumbActive(this, id)), el => el.child(
        pillScrollbar(Scrollbar.vertical(id), {
          id, handle: scroll, t,
          top: 4, bottom: 4, right: this.glassInspector ? scrollSideInset : 1, mode: "always", view: this,
        })));
  }

  workspaceList(t) {
    const owner = v_flex().id(`${this.listId}-repos`).w_full().min_w(0).overflow_x_hidden().flex_1().min_h(0).py(4)
      .when(this.hoverScrollbars, el => el.pr(8).overflow_y_scroll())
      .when(!this.hoverScrollbars, el => el.overflow_y_scrollbar())
      .children(this.repoRows(t).rows);
    return this.sectionScroll(owner, `${this.listId}-repos`, null, this.reposScroll, t);
  }

  // The dropdown under the header while a repository is open: at most 260px, scrolling.
  picker(t) {
    const { rows, height } = this.repoRows(t);
    const owner = v_flex().id(`${this.listId}-picker`).w_full().min_w(0).overflow_x_hidden().h(Math.min(height, 260)).flex_none().py(4)
      .when(this.hoverScrollbars, el => el.pr(8).overflow_y_scroll())
      .when(!this.hoverScrollbars, el => el.overflow_y_scrollbar())
      .bg(t.raised).border_b(1).border_color(t.border).children(rows);
    return this.sectionScroll(owner, `${this.listId}-picker`, Math.min(height, 260), this.pickerScroll, t);
  }

  // Opening it reads every row again, since the list stopped watching while the graph showed.
  togglePicker(cx) {
    if (this.closed) return;
    this.picking = !this.picking;
    if (this.picking) {
      const { repos, root } = this.workspace, on = this.on;
      cx.spawn((cx) => pool(repos, 8, (r) => this.readStatus(r.path, on, () => this.closed || this.workspace?.root !== root, cx)));
    }
    cx.notify();
  }

  // The name with its status right after it, the branch on the right (as PR #2's
  // picker). Under a folder heading the row steps in, to read as inside it.
  repoRow(r, i, indent, t) {
    const st = this.statuses.get(r.path), fetchError = this.fetchErrors.get(r.path), sync = syncOf(st, fetchError), here = r.path === this.opened;
    // ↑ and ↓ as Herdr's Spaces list draws them (ansi2, ansi1); in sync shows nothing.
    const counts = ["ahead", "behind", "diverged"].includes(sync.kind) && !fetchError;
    const color = { loading: t.dim, error: t.ansi1, unpushed: t.ansi1, gone: t.ansi1, local: t.dim }[sync.kind];
    const label = counts || sync.kind === "ok" ? null : fetchError ? sync.text : { unpushed: "not pushed", error: "error" }[sync.kind] ?? sync.text;
    // A failure (reading it, or its last fetch) shows git's words where the branch goes.
    const problem = st?.error ?? fetchError;
    const branch = st && !problem ? (st.detached ? "detached" : st.branch) : null, tag = !problem && tagsShown() && st?.tag;
    const height = 34, selection = here ? glassMaterial(t).selected : null;
    return h_flex().id(`graph-repo-${i}`).relative().h(height).flex_none().pl(indent ? 28 : 14).pr(14).gap(10).items_center().cursor_pointer()
      .child(hierarchyFill({ inset: indent ? 20 : 6, corner: height / 2, rest: selection, hover: selection ?? t.hover }).right(6))
      .on_click((_e, cx) => { if (this.closed) return; if (here) { this.picking = false; cx.notify(); } else this.open(r.path, cx); })
      .on_mouse_down("right", (_e, cx) => { if (this.closed) return; cx.stop_propagation(); if (st && !st.error) this.repoMenu(r, cx); })
      .child(div().min_w(0).truncate().text_size(12).text_color(here ? t.muted : t.foreground).child(r.name))
      .child(h_flex().flex_none().gap(5).items_center().text_size(12)
        .when(st?.dirty > 0, (e) => e.child(h_flex().mr(2).gap(4).items_center().text_color(t.blockedText)
          .child(div().size(6).rounded(3).bg(t.blocked)).child(String(st.dirty))))
        .when(counts && st.ahead > 0, (e) => e.child(div().text_color(t.ansi2).child(`\u2191${st.ahead}`)))
        .when(counts && st.behind > 0, (e) => e.child(div().text_color(t.ansi1).child(`\u2193${st.behind}`)))
        .when(Boolean(label), (e) => e.child(div().text_color(color).child(label))))
      .child(div().flex_1())
      // The newest tag, just before the branch (Show tags).
      .when(Boolean(tag), (e) => e.child(h_flex().min_w(0).max_w(96).gap(4).items_center().text_color(t.dim)
        .child(svg(icon("tag")).size(11).flex_none()).child(div().min_w(0).truncate().text_size(11).child(tag))))
      .when(Boolean(branch), (e) => e.child(h_flex().min_w(0).max_w(130).gap(5).items_center().text_color(t.muted)
        .child(svg(icon("branch")).size(12).flex_none()).child(div().min_w(0).truncate().text_size(11).child(branch))))
      .when(Boolean(problem), (e) => e.child(div().min_w(0).max_w(130).truncate().text_size(11).text_color(t.ansi1).child(problem)));
  }


  toolbar(t) {
    const segment = (id, text, on, action) => div().id(id).h(24).w(82).flex().items_center().justify_center().rounded(12).text_size(12).cursor_pointer()
      .role("tab").aria_selected(on).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click(action).child(text);
    return h_flex().h(36).flex_none().px(10).gap(8).items_center()
      .child(segmented("graph-scope", t, 28, 82, this.all ? 0 : 1)
        .child(segment("graph-all", "All Branches", this.all, (_e, cx) => this.setScope(true, cx)))
        .child(segment("graph-current", "Current", !this.all, (_e, cx) => this.setScope(false, cx))))
      .child(h_flex().id("graph-remotes").h(24).px(6).gap(6).items_center().rounded(12).cursor_pointer().text_size(12).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.setRemotes(cx))
        .child(div().size(13).rounded(3).border_1().border_color(this.remotes ? t.muted : t.input).when(this.remotes, (e) => e.bg(t.selected)).flex().items_center().justify_center()
          .when(this.remotes, (e) => e.child(svg(icon("check")).size(10).text_color(t.foreground))))
        .child("Remotes"));
  }

  columns(t, width) {
    const head = (text, w) => div().when(w !== undefined, (e) => e.w(w).flex_none()).truncate().child(text);
    const titles = { date: "Date", author: "Author", hash: "Commit" };
    // Handles stand in for the rows' gaps, 1px wider each side.
    const handle = (key) => div().id(`graph-col-${key}`).w(LABEL.GAP + 2).mx(-1).h_full().flex_none().flex().justify_center().cursor_col_resize()
      .on_mouse_down("left", (e, cx) => this.startDrag(key, e, cx))
      .child(div().w(1).h_full().when(this.drag?.key === key, (e) => e.bg(t.accent)))
      .hover((s) => s.bg(t.border));
    return h_flex().h(24).flex_none().pr(GRAPH_RIGHT_INSET + ROW_PADDING).items_center().text_size(11).text_color(t.dim)
      .child(head("Graph", width).pl(PAD)).child(handle("graph")).child(div().flex_1().min_w(0).child("Description"))
      .children(this.trailing().flatMap((k) => [handle(k), head(titles[k], this.cols[k]).when(k === "date", (e) => e.text_right())]));
  }

  clearDetailHover() {
    this.detailHover?.timer?.cancel?.();
    this.detailHover = null;
  }

  commitAtPointer(event, rows) {
    if (!this.inlineDetails || !event.local_position) return null;
    const y = event.local_position.y / (this.cachedZoom || 1) + (this.scrollHandle?.offset?.()?.y ?? this.edges.offset);
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].bottom <= y) lo = mid + 1;
      else hi = mid;
    }
    return rows[lo]?.index === undefined ? null : this.commits[rows[lo].index];
  }

  prefetchOnHover(commit, cx) {
    if (this.closed || this.detailHover?.hash === commit?.hash) return;
    this.clearDetailHover();
    if (!commit || commit.uncommitted) return;
    const hover = this.detailHover = { hash: commit.hash, context: this.context };
    hover.timer = cx.timer.after(DETAIL_DWELL, cx => {
      if (!this.closed && this.detailHover === hover && this.context === hover.context && this.detailReads.size < 4)
        this.loadDetails(commit, cx);
    });
  }

  graphGeometry(descriptors, roundedBottom, scale) {
    const motion = this.graphMotion, reduced = reduceMotion();
    const scope = JSON.stringify([this.context, this.selected, this.detailProgress > 0, this.detailFrame?.page]);
    const tail = this.glassInspector ? (roundedBottom ? 2 : 6) : 0;
    let geometry = this.listGeometry;
    if (!geometry || geometry.descriptors !== descriptors || geometry.scope !== scope || geometry.scale !== scale
        || geometry.tail !== tail || geometry.effectCount !== motion.effects.size || reduced !== motion.reduced) {
      const reconciled = motion.reconcile(scope, descriptors, JSON.stringify([...(this.detailClosed ?? [])]));
      const rows = reconciled.map(row => ({ ...row, ...(motion.removed(row) ? { index: undefined, removed: true } : {}) }));
      const rowCount = rows.length;
      if (tail) rows.push({ key: "scroll-tail", height: tail, tail: true });
      const byKey = new Map(), sizes = [], details = [];
      let bottom = 0;
      rows.forEach((row, index) => {
        byKey.set(row.key, row);
        sizes.push(row.height * scale);
        row.bottom = bottom += row.height;
        if (row.commit) details.push({ row, index, baseHeight: row.height });
      });
      geometry = this.listGeometry = { descriptors, scope, tail, scale, effectCount: motion.effects.size,
        rows, rowCount, byKey, sizes, details };
    }
    const { rows, sizes, details } = geometry;
    const now = Date.now(), ratio = detailSize(this.detailMotion, now);
    const heights = new Map();
    let first = rows.length;
    for (const { row, baseHeight, index } of details) {
      const fx = motion.effects.get(row.key);
      let height = baseHeight;
      if (!reduced && fx?.resizing && fx.kind !== "change") {
        const leaving = fx.kind === "remove";
        fx.fromHeight ??= this.graphHeights?.get(row.key) ?? (leaving ? baseHeight : 0);
        const progress = fx.start ? 0 : disclosureProgress(fx.at, leaving ? EXIT_MS : ENTER_MS, now, leaving);
        height = fx.fromHeight + ((leaving ? 0 : baseHeight) - fx.fromHeight) * progress;
        heights.set(row.key, height);
      }
      height = reduced ? baseHeight : Math.max(0.001, height * ratio);
      if (height === row.height) continue;
      row.height = height;
      sizes[index] = height * scale;
      first = Math.min(first, index);
    }
    this.graphHeights = heights;
    for (let i = first; i < rows.length; i++) rows[i].bottom = (rows[i - 1]?.bottom ?? 0) + rows[i].height;
    return geometry;
  }

  startGraphFrames(cx) {
    if (this.closed || this.graphFrames) return;
    this.graphFrames = cx.timer.every(16, cx => {
      const resizing = [...this.graphMotion.effects.values()].some(fx => fx.resizing && fx.kind !== "change");
      if (this.closed || reduceMotion() || (!this.detailMotion && !resizing)) {
        this.graphFrames?.cancel();
        this.graphFrames = null;
        return;
      }
      cx.notify();
    });
  }

  listDescriptors(width) {
    const height = this.rowH(), labelLimit = this.labelLimit();
    const inputs = [this.commits, this.selected, this.details, this.detailFrame,
      this.loading, this.hasMore, this.markers, width, this.inlineDetails, this.detailClosed,
      this.detailClosed?.size, this.detailProgress, this.changes?.view, height, labelLimit];
    const cache = this.descriptorCache;
    if (cache && this.detailFrame?.page === cache.page
        && inputs.every((value, index) => value === cache.inputs[index])) return cache.descriptors;
    const descriptors = this.commits.flatMap((commit, index) => [
      { key: commit.hash, index, height, description: commit.subject,
        signature: JSON.stringify([commit.subject, commit.refs, commit.head, this.markers.get(commit.hash)]) },
      ...(this.inlineDetails && commit.hash === this.selected
        ? this.graphDetails(commit, index, width, height, labelLimit).map(row => ({
          ...row, signature: JSON.stringify([row.kind, row.text, row.count, row.add, row.del, row.file?.status]),
          description: row.name ?? row.file?.path ?? row.text,
        })) : []),
    ]);
    if (this.hasMore) {
      const text = this.loading ? "Loading more commits…" : `Load ${PAGE} more commits`;
      descriptors.push({ key: "more", height, text, signature: text });
    }
    // graphDetails can clamp the page when a late file list arrives.
    this.descriptorCache = { inputs, page: this.detailFrame?.page, descriptors };
    return descriptors;
  }

  list(t, mono) {
    const colors = laneColors(t), width = this.graphWidth();
    const descriptors = this.listDescriptors(width);
    this.graphMotion ??= new RefreshRows();
    const phase = this.detailMotion;
    const roundedBottom = this.glassInspector && (this.inlineDetails || !this.selected);
    const extents = this.glassInspector || (this.selected && this.inlineDetails);
    const scale = extents && !listsZoom() ? this.unit() : 1;
    const { rows, rowCount, byKey, sizes, tail } = this.graphGeometry(descriptors, roundedBottom, scale);
    if (tail) this.edges.bottomInset = tail;
    const driver = this.graphMotion.driver("graph");
    const detailStart = phase?.seed ? prime(`detail-enter-${phase.hash}`, cx => {
      if (this.closed || this.detailMotion !== phase) return;
      if (reduceMotion()) {
        this.detailMotion = null;
        cx.notify();
        return;
      }
      phase.seed = false;
      phase.at = Date.now();
      phase.timer = cx.timer.after(ENTER_MS, done => {
        if (this.closed || this.detailMotion !== phase) return;
        this.detailMotion = null;
        done.notify();
      });
      this.startGraphFrames(cx);
      cx.notify();
    }) : null;
    const heightStart = !reduceMotion() && !this.graphFrames && (phase?.exit || this.graphHeights.size)
      ? prime(`graph-heights-${this.graphMotion.token}`, cx => this.startGraphFrames(cx)) : null;
    // Before the first graph rows arrive there is no inner height to pair with the handle.
    if (!rows.length && this.edges.lastEstimatedContent == null) this.edges.peekHandle(this.scrollHandle);
    else this.edges.setContent(rows.at(-1)?.bottom ?? 0, this.scrollHandle);
    return div().id("graph-list-viewport").flex_1().min_w(0).min_h(0).relative().overflow_hidden()
      .when(this.glassInspector, el => el.mx(VIEWPORT_MARGIN))
      .pr(GRAPH_RIGHT_INSET - (this.glassInspector ? VIEWPORT_MARGIN : 0))
      .on_size_change((size, cx) => { if (!this.closed) this.edges.measureViewport(size, cx, roundedBottom ? scrollBottomInset : 0); })
      .on_scroll_wheel((event, cx) => {
        if (this.closed) return;
        if (this.detailHover) this.clearDetailHover();
        this.edges.trackWheel(event, cx, this, this.listId, this.scrollHandle);
      })
      .on_hover((hovered, cx) => {
        if (this.closed) return;
        if (!hovered && this.detailHover) this.clearDetailHover();
        if (this.hoverScrollbars) setScrollbarHover(this, this.listId, hovered, cx);
      })
      .on_mouse_move((event, cx) => {
        if (this.closed || this.edges.scrolling()) return;
        this.prefetchOnHover(this.commitAtPointer(event, rows), cx);
      })
      .on_mouse_down("left", (e, cx) => {
        if (this.closed) return;
        this.press = { x: (e.local_position?.x ?? 0) / this.unit(), count: e.click_count };
        const commit = this.commitAtPointer(e, rows);
        if (commit && commit.hash !== this.selected) this.loadDetails(commit, cx);
      })
      .child(v_virtual_list(this.listId, rows.length, extents
        ? sizes : this.listRow(), i => rows[i].key, (range, cx) => {
        if (range.end >= rowCount && this.hasMore && !this.loading && this.moreAsked !== this.limit) {
          this.moreAsked = this.limit;
          cx.spawn(async (cx) => { if (!this.closed) this.loadMore(cx); });
        }
        return rows.slice(range.start, range.end).map(row => {
          if (row.tail) return div().h(row.height);
          const removed = row.removed;
          const element = !removed && row.index !== undefined ? this.row(row.index, t, colors, mono, width)
            : row.commit ? this.detailRow(row, t, mono, width, colors)
            : div().id(row.key).h(row.height).flex_none()
              .pl(width + LABEL.GAP + (this.inlineDetails ? ROW_PADDING : 0)).pr(ROW_PADDING)
              .flex().items_center().text_color(t.muted).truncate().child(row.text ?? row.description ?? "");
          return this.graphMotion.paint("graph-refresh", row, element);
        });
      })
        .when(Boolean(this.scrollHandle), el => el.track_scroll(this.scrollHandle))
        .on_item_click((key, cx) => {
          if (this.closed) return;
          const row = byKey.get(key);
          if (!row || row.removed) return;
          if (row?.commit) this.clickDetail(row, cx);
          else if (key === "more" || row?.index !== undefined) this.clicked(key, cx);
        })
        .on_item_secondary_click((key, event) => {
          if (this.closed) return;
          const row = byKey.get(key);
          if (!row || row.removed) return;
          if (row?.ref) this.openContext(row.commit, row.ref);
          else if (row?.index !== undefined) this.contextMenu(key, event);
        }).size_full().min_w(0).overflow_x_hidden())
      .when(Boolean(driver), el => el.child(driver))
      .when(Boolean(detailStart), el => el.child(detailStart))
      .when(Boolean(heightStart), el => el.child(heightStart))
      .when(this.glassInspector, el => this.edges.fade(el, t, roundedBottom ? radius : 0))
      .when(!this.hoverScrollbars || (!this.inspectorAnimating && (this.hoveredScrollbars?.has(this.listId) || isScrollThumbActive(this, this.listId))), el => el.child(
        pillScrollbar(Scrollbar.vertical(this.listId), {
          id: this.listId, handle: this.scrollHandle, edges: this.edges, t,
          top: scrollTopInset,
          bottom: this.glassInspector && roundedBottom ? scrollCornerInset : scrollTopInset,
          right: this.glassInspector ? scrollSideInset : 1,
          mode: this.hoverScrollbars ? "always" : null,
          view: this,
          viewportExtra: this.glassInspector && roundedBottom ? scrollBottomInset : 0,
        })));
  }

  detailsPane(t, mono, fallback = null) {
    const selected = this.selected ?? fallback?.selected;
    const commit = this.commits[this.index.get(selected)], d = this.selected ? this.details : fallback?.details;
    if (!commit) return div();
    // The strip's top edge: drag to set its height, double-click for the automatic one.
    const grip = div().id("graph-details-grip").h(6).w_full().flex_none().border_t(1).border_color(t.border).cursor_row_resize()
      .on_mouse_down("left", (e, cx) => this.startDetailDrag(e, cx))
      .hover((s) => s.bg(t.muted));
    const top = h_flex().h(32).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).text_size(12);
    const close = this.iconButton("graph-details-close", "close", null, false, (_e, cx) => this.closeDetail(cx), t)
      .accessibility_label("Close Commit Details").tooltip("Close commit details");
    const title = commit.uncommitted ? "Uncommitted changes" : `Commit ${commit.hash.slice(0, 8)}`;
    const detailId = `${this.listId}-details`;
    const body = v_flex().id(detailId).w_full().min_w(0).overflow_x_hidden().flex_1().min_h(0)
      .when(this.hoverScrollbars, el => el.overflow_y_scroll())
      .when(!this.hoverScrollbars, el => el.overflow_y_scrollbar())
      .px(14).py(10).gap(4);
    const pane = (content) => v_flex().flex_none().h(this.detailHeight())
      .when(this.glassInspector, el => el.mx(1).pb(scrollBottomInset))
      .child(grip)
      .child(top.child(div().flex_1().text_color(t.muted).child(title))
        .when(Boolean(commit.uncommitted), (e) => e.child(div().id("graph-open-changes").px(6).py(1).rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => { if (!this.closed) showChanges(); }).child("Open Changes")))
        .child(close))
      .child(this.sectionScroll(content, detailId, null, this.detailsScroll, t));
    if (d?.error) return pane(body.child(div().text_color(t.ansi1).child(d.error)));
    const meta = (k, v, color) => h_flex().gap(8).text_size(12).child(div().w(64).flex_none().text_color(t.dim).child(k)).child(div().flex_1().min_w(0).truncate().text_color(color ?? t.muted).child(v));
    // The history already has the header: it shows at once, and what git adds lands below it.
    const head = commit.uncommitted ? body : body
      .child(div().font_semibold().child(commit.subject))
      .child(meta("Commit", commit.hash, t.muted).font_family(mono))
      .child(meta("Parents", commit.parents.map((p) => p.slice(0, 8)).join(", ") || "none"))
      .child(meta("Author", `${commit.author} <${commit.email}>`))
      .child(meta("Date", `${stamp(commit.time)} · ${ago(commit.time)}`));
    if (!d) return pane(head.child(div().pt(8).text_size(12).text_color(t.dim).child(commit.uncommitted ? "Loading…" : "Loading files…")));
    const add = d.files.reduce((n, f) => n + f.add, 0), del = d.files.reduce((n, f) => n + f.del, 0);
    const lines = commit.uncommitted ? "" : d.message.split("\n").slice(1).join("\n").trim();
    return pane(head
      .when(Boolean(d.committer && d.committer !== d.author), (el) => el.child(meta("Committer", d.committer)))
      .when(Boolean(lines), (el) => el.child(v_flex().pt(6).children(lines.split("\n").map((line) => div().text_color(t.muted).child(line || " ")))))
      .child(h_flex().pt(8).pb(2).gap(8).items_center().text_size(12)
        .child(div().text_color(t.muted).child(count(d.files.length + d.more, "file")))
        .when(add > 0 || del > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${add}`)).child(div().text_color(t.ansi1).child(`−${del}`))))
      .children(d.files.map((f, i) => {
        const parts = f.path.split("/"), name = parts.pop();
        const sc = f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blockedText;
        const height = 24;
        return h_flex().id(`gf-${i}`).h(height).flex_none().px(6).gap(8).items_center().rounded(height / 2).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => {
            if (!this.closed && this.details === d && this.selected === commit.hash && this.context === this.key())
              openFileDiff(this.root, this.on, JSON.parse(this.context), commit, f);
          })
          .child(div().w(12).flex_none().text_size(11).text_color(sc).child(f.status))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().min_w(0).truncate().child(name)))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
          .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
      }))
      .when(d.more > 0, (e) => e.child(div().text_size(11).text_color(t.dim).child(`and ${d.more} more`))));
  }

  empty(t) {
    const s = this.state, where = tilde(this.cwd, this.on);
    if (s === "error" && this.error === MISSING_FOLDER)
      return EmptyState({ id: "graph-missing-folder", title: "Folder Unavailable", folder: this.cwd, body: MISSING_FOLDER });
    const [glyph, title, body] = s === "nofolder" ? ["folder", "No folder", "Focus a terminal to see the history of the repository it's in."]
      : s === "norepo" && this.skipped ? ["folder", "Not a git repository", `${where ?? "This folder"} isn't a repository, and is too big to search for them. Focus a terminal in a repository, or in a folder that holds some.`]
      : s === "norepo" ? ["folder", "Not a git repository", `${where ?? "This folder"} isn't inside a git repository, and holds none within ${count(depthSetting(), "level")}. Focus a terminal in one, or search deeper in settings.`]
      : s === "empty" ? ["commit", "No commits yet", "Make the first commit and it shows up here."]
      : s === "error" ? ["graph", "Can't read the history", this.error]
      : ["graph", "Loading history…", ""];
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(10).px(28).pb(40)
      .child(div().size(46).rounded(23).bg(glassMaterial(t).track).flex().items_center().justify_center()
        .child(svg(icon(glyph)).size(22).text_color(s === "error" ? t.ansi1 : t.muted)))
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(body), (e) => e.child(div().max_w(280).text_center().text_size(12).text_color(t.muted).child(body)));
  }

  renderContents(surface, t, mono, ready) {
    const detailOpen = ready && Boolean(this.selected && this.commits[this.index.get(this.selected)]);
    if (detailOpen) this.closingDetail = { selected: this.selected, details: this.details };
    else if (!this.detailsPaneDisclosure?.mounted) this.closingDetail = null;
    const detailTarget = detailOpen ? { selected: this.selected, details: this.details } : this.closingDetail;
    const detailsDisclosure = () => {
      this.detailsPaneDisclosure ??= new Disclosure();
      return this.detailsPaneDisclosure.render(
        "graph-details-disclosure",
        detailOpen ? this.detailHeight() : 0,
        () => div().size_full().child(this.detailsPane(t, mono, detailTarget)),
        this.context,
        Boolean(this.drag?.axis === "y"),
      );
    };
    return surface
      .child(this.header(t))
      .when(this.state === "workspace", (e) => e.child(this.workspaceList(t)))
      .when(Boolean(this.workspace && this.opened), (e) => {
        this.pickerDisclosure ??= new Disclosure();
        const height = this.picking ? Math.min(this.repoRows(t).height, 260) : 0;
        return e.child(this.pickerDisclosure.render(
          "graph-picker-disclosure",
          height,
          () => div().size_full().child(this.picker(t)),
          JSON.stringify([this.context, this.workspace?.root, this.opened]),
        ));
      })
      .when(ready, (e) => e.child(this.toolbar(t)).child(this.columns(t, this.graphWidth())).child(this.list(t, mono))
        .when(Boolean(detailOpen || detailTarget), (el) => el.child(detailsDisclosure())))
      .when(!ready && this.state !== "workspace", (e) => e.child(this.empty(t)));
  }

  scheduleRenderRefresh(cx, full = false) {
    this.renderFullRefresh ||= full;
    afterRender(this, cx, c => {
      const refresh = this.renderFullRefresh;
      this.renderFullRefresh = false;
      if (this.atomicInspector) this.selectSource(c, refresh);
      else if (refresh || this.refreshOnShow) this.refresh(c, refresh || this.refreshOnShow === "full");
      this.refreshWatchedRepos(c);
    });
  }

  render(cx) {
    if (this.closed) return null;
    if (this.detailMotion && reduceMotion()) {
      if (this.detailMotion.seed) this.detailMotion = null;
      else if (this.detailMotion.exit) {
        this.detailMotion.timer?.cancel();
        this.detailMotion = null;
        this.detailProgress = 0;
        this.selected = this.details = this.detailFrame = null;
      } else {
        this.detailMotion.timer?.cancel();
        this.detailMotion = null;
        this.detailProgress = 1;
      }
    }
    if (!this.loading && [...(this.watched?.values() ?? [])].some(sub => sub.dirty) && this.watchVisible())
      this.scheduleRenderRefresh(cx);
    this.cachedZoom = this.unit();
    if (!this.atomicInspector && windowVisible()) {
      const context = this.key();
      if (context !== this.context) {
        this.enter(context);
        this.scheduleRenderRefresh(cx, true);
      } else if (this.refreshOnShow) this.scheduleRenderRefresh(cx);
    }
    const changed = shared("echo-git.changed");
    const savedCols = shared("echo-git.columns"), seen = JSON.stringify(savedCols ?? null);
    if (!this.drag && seen !== this.seenCols) { this.seenCols = seen; this.cols = withDefaults(savedCols); }
    const savedDetail = Number(shared("echo-git.details")) || 0;
    if (!this.drag && savedDetail !== this.seenDetail) { this.seenDetail = savedDetail; this.detail = savedDetail; }
    const fetched = shared("echo-git.fetched");
    if (fetched?.at !== this.seenFetched) { this.seenFetched = fetched?.at; if (fetched?.root) this.fetchErrors.delete(fetched.root); }
    // After an action (here, or from a Manygit row's menu) the graph or the list reads again.
    if (!this.atomicInspector && changed !== this.seenChange) { this.seenChange = changed; if (this.root || this.state === "workspace" || (this.inlineDetails && this.state === "norepo")) this.scheduleRenderRefresh(cx, true); }
    // New settings: a depth searches again, tags read every row again.
    const setting = `${depthSetting()} ${tagsShown()}`;
    if (setting !== this.seenSetting) { const first = this.seenSetting === undefined; this.seenSetting = setting; if (!first && !this.opened) this.scheduleRenderRefresh(cx, true); }
    const t = palette(), mono = settings().font_family ?? "JetBrains Mono", ready = this.state === "ready";
    const inspectorPhase = this.glassInspector ? inspectorScrollbarPhase() : null;
    if (inspectorPhase?.kind === "exit" && inspectorPhase.serial !== this.lastInspectorExit) {
      this.lastInspectorExit = inspectorPhase.serial;
      this.hoveredScrollbars?.clear();
      stopScrollThumbs(this, cx);
    }
    this.inspectorAnimating = Boolean(inspectorPhase);
    if (!ready && this.detailHover) this.clearDetailHover();
    const surface = v_flex().id("echo-git").size_full().min_w(0).min_h(0).overflow_hidden()
      .when(props()?.bordered !== false, el => el.border_1().border_color(t.border))
      .text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_mouse_move((e, cx) => this.moveDrag(e, cx))
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .on_hover((hovered, cx) => {
        if (!this.closed && !hovered) this.endDrag(cx);
      })
      .on_key_down((e, cx) => {
        if (this.closed || e.key !== "escape" || !(this.selected || this.detailSelection || this.opened)) return;
        if (this.picking) this.picking = false; else if (this.selected || this.detailSelection) this.closeDetail(cx); else this.back(cx);
        cx.stop_propagation(); cx.notify();
      })
      .on_size_change((size, cx) => {
        if (this.closed) return;
        const width = size.width / this.unit(), wide = width >= 600, graphMax = Math.max(60, Math.round(width * 0.4));
        this.width = width;
        // The details strip fills what the history leaves, so it needs the pane's height too.
        const height = size.height / this.unit(), resized = height !== this.height && Boolean(this.selected || this.inlineDetails);
        this.height = height;
        if (wide !== this.wide || graphMax !== this.graphMax || resized) { this.wide = wide; this.graphMax = graphMax; cx.notify(); }
      });
    this.renderContents(surface, t, mono, ready, cx);
    if (!this.glassInspector) return surface.rounded(paneFrame(layout())?.radius ?? 0).bg(t.surface);
    this.inspectorSurface ??= new InspectorSurface();
    const tabbed = Boolean(findLayoutNode(layout(), "inspector-body"));
    return this.inspectorSurface.render(surface, "source-control", t, { part: tabbed ? "bottom" : "full" });
  }
}
