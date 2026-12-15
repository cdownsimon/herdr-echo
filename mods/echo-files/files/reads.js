// Modified for cdownsimon/herdr-echo; local changes are documented in AGENTS.md.
// Reading the folder tree, and Git's view of it, for the focused pane's folder.
import { spaces, panes, focused, watchFolder, shared } from "herdr";
import { PER_FOLDER, TOTAL_ROWS, parentOf, parseStatus, sortEntries } from "./model.js";
import { viewerEntries } from "../actions/open.js";
import { windowVisible, visibleExec, checkInspectorMachine, directoryMissing, FOREGROUND_READ_MS, inspectorShown, InspectorSnapshots, knownFolder, MISSING_FOLDER,
  machineLayout, observeInspectorSettlement, PHYSICAL_FOLDER, readBefore, rememberFolder, settleInspector, stopScrollThumbs, workspaceFocus } from "../hig-ui.js";

const TREE_REFRESH_BATCH_MS = 750;
// A cold first read stays quiet this long before the "Loading" hint appears.
const HINT_MS = 300;
// Warm listings for inactive local spaces, at most one read per tick.
export const WARM_MS = 1500;
// Kept folder listings from visits and warm reads, for instant revisits.
const TREE_SNAPSHOT_MAX = 8;

// Each read of a folder is bounded, and the names come back null-separated, so no file name
// can break the list. Adapted from Herdr's shipped Files mod.
// shortcut: needs `sh`, so a Windows machine shows an error; add a PowerShell listing if one is used.
async function directory(path, on, run = visibleExec) {
  const script = `${PHYSICAL_FOLDER} || exit 1
    test -r . && test -x . || exit 1
    n=0
    for p in ./* ./.[!.]* ./..?*; do
      [ -e "$p" ] || [ -L "$p" ] || continue
      name=\${p##*/}
      if [ -d "$p" ]; then kind=d; else kind=f; fi
      printf "%s\\0%s\\0" "$kind" "$name"
      n=$((n+1))
      [ "$n" -gt ${PER_FOLDER} ] && break
    done
    test -d .`;
  const r = await run("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) {
    if (await directoryMissing(path, on, run)) throw Error(MISSING_FOLDER);
    throw Error(r.stderr || "Cannot list this folder.");
  }
  const fields = r.stdout.split("\0");
  const root = fields.shift();
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2)
    entries.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return { root, entries };
}

function visibleFolder(path, folders) {
  while (path) {
    if (!folders.has(path)) return false;
    path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  }
  return true;
}

const sameList = (a, b) =>
  a?.length === b?.length && a.every((e, i) => e.name === b[i].name && e.dir === b[i].dir
    && e.size === b[i].size && e.mtime === b[i].mtime);

function treeLocation(space, fallback, all = panes()) {
  if (!space) return { cwd: undefined, on: null, space: undefined };
  const { f, pane } = workspaceFocus(space, all, space.active ? focused() : null);
  const registry = pane?.mod === "echo-files" ? viewerEntries()
    : pane?.mod === "better-files" ? shared("better-files.viewers") ?? {} : null;
  if (registry) {
    const candidates = Object.values(registry).filter(entry => entry.tab === pane.tab && entry.space === space.id && entry.file?.path);
    const filesPanes = all.filter(p => p.tab === pane.tab && p.mod === pane.mod);
    const entry = candidates.find(entry => entry.pane === pane.pane)
      ?? (filesPanes.length === 1 ? candidates.find(entry => !entry.pane) : undefined);
    if (entry) return { cwd: entry.file.root || parentOf(entry.file.path), on: entry.file.on ?? null, space: space.id };
  }
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space.machine ?? null;
  const cwd = pane?.cwd || f?.cwd;
  if (!cwd && fallback?.space === space.id && fallback.cwd) return fallback;
  return { cwd: cwd || space.folder, on, space: space.id };
}

const fileSnapshotSignal = "echo.files-snapshot-revision";
const fileKey = ({ cwd, on, space }, root = knownFolder(cwd, on)) =>
  JSON.stringify({ cwd: root, on, space });

const owners = new Set();
const foregroundOwners = new Set();
const backgroundOwners = new Set();
const backgroundItems = new Map();
const activeReads = new Set();
let epoch = 0;
let foregroundEpoch = 0;
let backgroundEpoch = 0;

export function acquireFileSnapshots(owner, lane) {
  if (!owner) return;
  owners.add(owner);
  if (lane === "foreground") foregroundOwners.add(owner);
  else if (lane === "background") backgroundOwners.add(owner);
}

export function releaseFileSnapshots(owner, { lane, items } = {}) {
  if (owner) {
    owners.delete(owner);
    foregroundOwners.delete(owner);
    backgroundOwners.delete(owner);
  }
  const itemList = [...(items ?? [])].filter(Boolean);
  const cancelledPromises = [];
  const cancelMatching = predicate => {
    for (const entry of [...activeReads]) {
      if (predicate(entry)) {
        entry.cancel();
        cancelledPromises.push(entry.done);
        activeReads.delete(entry);
      }
    }
  };
  const protectedWatches = new Set();
  if (backgroundOwners.size > 0) {
    for (const bgItem of backgroundItems.values()) {
      protectedWatches.add(bgItem.key);
      protectedWatches.add(fileSnapshots.keyOf(bgItem));
    }
  }
  if (foregroundOwners.size > 0) {
    for (const fgOwner of foregroundOwners) {
      for (const fgItem of fgOwner.foregroundSnapshotItems?.values() ?? []) {
        protectedWatches.add(fgItem.key);
        protectedWatches.add(fileSnapshots.keyOf(fgItem));
      }
      if (fgOwner.key) protectedWatches.add(fgOwner.key);
    }
  }
  if (lane === "foreground") {
    if (foregroundOwners.size === 0) {
      foregroundEpoch++;
      fileSnapshots.foreground = null;
      fileSnapshots.selectedKey = null;
      cancelMatching(entry => entry.foreground);
    }
    for (const item of itemList) {
      const resolvedKey = fileSnapshots.keyOf(item);
      if (!protectedWatches.has(item.key) && !protectedWatches.has(resolvedKey)) {
        fileSnapshots.stopWatch(item.key);
        fileSnapshots.stopWatch(resolvedKey);
      }
    }
  } else if (lane === "background") {
    if (backgroundOwners.size === 0) {
      backgroundEpoch++;
      fileSnapshots.warmItems = [];
      fileSnapshots.background = null;
      cancelMatching(entry => !entry.foreground);
      for (const item of backgroundItems.values()) {
        const resolvedKey = fileSnapshots.keyOf(item);
        if (!protectedWatches.has(item.key) && !protectedWatches.has(resolvedKey)) {
          fileSnapshots.stopWatch(item.key);
          fileSnapshots.stopWatch(resolvedKey);
        }
      }
      backgroundItems.clear();
    }
  }
  if (owners.size === 0) {
    epoch++;
    foregroundEpoch++;
    backgroundEpoch++;
    fileSnapshots.foreground = null;
    fileSnapshots.background = null;
    fileSnapshots.selectedKey = null;
    cancelMatching(() => true);
    backgroundItems.clear();
    for (const key of [...fileSnapshots.watches.keys()]) fileSnapshots.stopWatch(key);
  }
  if (!cancelledPromises.length) return Promise.resolve();
  return Promise.allSettled(cancelledPromises).then(() => Promise.resolve());
}

export const fileSnapshots = new InspectorSnapshots("files", fileSnapshotSignal, async (place, _cx, { run, foreground }) => {
  const myEpoch = epoch;
  const myLaneEpoch = foreground ? foregroundEpoch : backgroundEpoch;
  const stale = () => epoch !== myEpoch
    || (foreground ? foregroundEpoch !== myLaneEpoch : backgroundEpoch !== myLaneEpoch)
    || (foreground ? foregroundOwners.size === 0 : backgroundOwners.size === 0);
  if (stale()) return null;
  if (!foreground && place?.key) backgroundItems.set(place.key, place);
  let cancelRead;
  const cancelled = new Promise(resolve => { cancelRead = () => resolve(null); });
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const entry = { foreground: Boolean(foreground), cancel: cancelRead, done };
  activeReads.add(entry);
  const race = promise => {
    const guarded = promise.catch(err => {
      if (stale()) return null;
      throw err;
    });
    return Promise.race([guarded, cancelled]);
  };
  try {
    const first = await race(directory(place.cwd, place.on, run)).catch(error => {
      if (error.message === MISSING_FOLDER) return { missing: true };
      throw error;
    });
    if (!first || stale()) return null;
    if (first.missing) return { state: "error", error: MISSING_FOLDER, on: place.on, watchRoots: [] };
    const resolvedKey = fileKey(place, first.root);
    if (!foreground) backgroundItems.set(resolvedKey, { ...place, key: resolvedKey });
    const prior = fileSnapshots.get(resolvedKey) ?? fileSnapshots.get(place.key);
    const folders = new Set(prior?.folders ?? []);
    const entries = new Map([["", sortEntries(first.entries)]]);
    let count = entries.get("").length;
    for (const path of [...folders].sort((a, b) => a.length - b.length)) {
      if (!visibleFolder(path, folders)) continue;
      if (count >= TOTAL_ROWS) break;
      const slash = path.lastIndexOf("/");
      const parent = slash < 0 ? "" : path.slice(0, slash);
      const name = path.split("/").at(-1);
      if (!entries.get(parent)?.some(entry => entry.dir && entry.name === name)) continue;
      try {
        const read = await race(directory(`${first.root}/${path}`, place.on, run));
        if (stale()) return null;
        if (!read) continue;
        const children = sortEntries(read.entries);
        entries.set(path, children);
        count += children.length;
      }
      catch {
        if (stale()) return null;
        /* A deleted or inaccessible child doesn't invalidate the root listing. */
      }
    }
    if (stale()) return null;
    return { root: first.root, on: place.on, folders, entries, marks: prior?.marks ?? {}, top: prior?.top ?? null };
  } finally {
    activeReads.delete(entry);
    resolveDone();
  }
}, {
  keyOf(place, value) {
    if (value?.root) rememberFolder(place.cwd, place.on, value.root);
    return fileKey(place);
  },
  same(a, b) {
    if (a.root !== b.root || a.state !== b.state || a.error !== b.error || a.on !== b.on || a.top !== b.top
        || a.folders?.size !== b.folders?.size || a.entries?.size !== b.entries?.size) return false;
    for (const path of a.folders ?? []) if (!b.folders.has(path)) return false;
    for (const [path, entries] of a.entries ?? []) {
      if (!sameList(entries, b.entries.get(path))) return false;
    }
    if (a.marks === b.marks) return true;
    const paths = Object.keys(a.marks ?? {});
    return paths.length === Object.keys(b.marks ?? {}).length && paths.every(path =>
      a.marks[path].mark === b.marks?.[path]?.mark && a.marks[path].staged === b.marks?.[path]?.staged);
  },
});

export function warmFileSnapshots(cx) {
  if (backgroundOwners.size === 0) return;
  const myEpoch = epoch;
  const myBgEpoch = backgroundEpoch;
  const all = panes();
  const items = spaces().map(space => {
    const place = treeLocation(space, null, all);
    return { ...place, key: fileKey(place) };
  });
  const live = new Set(items.map(item => fileSnapshots.keyOf(item)));
  for (const [key, item] of backgroundItems) {
    if (!live.has(fileSnapshots.keyOf(item))) backgroundItems.delete(key);
  }
  fileSnapshots.update(items, cx);
  const bgItem = fileSnapshots.background?.item;
  if (bgItem && epoch === myEpoch && backgroundEpoch === myBgEpoch) {
    backgroundItems.set(bgItem.key, bgItem);
  }
}

export const readMethods = {
  // Pure: the place the tree *should* show. Never mutates, and never borrows
  // focus data from a space other than the live active one — during a space
  // switch `focused()` can still point at the old space, and its folder would
  // pin the tree back on the old location.
  location() {
    return treeLocation(spaces().find(space => space.active), this.place);
  },

  treeSnapshot(key) {
    return this.glassInspector ? fileSnapshots.get(key) : this.treeSnapshots?.get(key);
  },

  placeKey(place = this.location()) {
    return fileKey(place);
  },

  treeReadyForSettlement() {
    // A queued watch follow-up is pending but not busy during the batch delay.
    return !this.treeSession?.busy && !this.treeSession?.pending && (!this.root || this.entries.has("") || this.treeError);
  },

  stopTreeRefresh() {
    const session = this.treeSession;
    this.treeSession = null;
    for (const cancel of session?.cancels ?? []) cancel();
    session?.cancels?.clear?.();
    for (const phase of this.disclosures?.values() ?? []) phase.timer?.cancel();
    this.disclosures?.clear();
    this.treeMotion?.cancel?.();
    this.treeMotion?.effects?.clear?.();
    this.treeRowCache = null;
    this.treePress?.clearTimer?.cancel?.();
    this.treePress = null;
    this.treeFrames?.cancel?.();
    this.treeFrames = null;
    this.treeRowHeights = null;
    this.treeViewportToken = 0;
    this.treeViewportOuterH = 0;
    this.treeLastTotalHeight = undefined;
    this.treeStaleNativeContent = null;
    this.stopDefaultEdgeTrack?.();
    stopScrollThumbs(this, null, "files-list");
    session?.timer?.cancel();
    session?.watch?.cancel();
    session?.hintTask?.cancel();
    this.loading = null;
    this.manualRefreshing = false;
  },

  queueRefresh(cx, paths) {
    const session = this.treeSession;
    if (this.treeClosed || !session || !this.root) return;
    const root = this.root.replace(/\/$/, "");
    if (!paths && session.watch) {
      session.dirty.add("");
      for (const path of this.folders) if (visibleFolder(path, this.folders)) session.dirty.add(path);
    } else if (!paths || paths.some(path => typeof path !== "string" || !path || path === "." || path === "/" || path === root
        || (path.startsWith("/") && !path.startsWith(root + "/")))) {
      for (const path of [...this.entries.keys(), ...session.reads.keys(), ""]) session.dirty.add(path);
    } else {
      for (const path of paths) {
        const relative = path.startsWith("/") ? path.slice(root.length + 1) : path.replace(/^\.\//, "");
        const parent = relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
        if (this.entries.has(parent) || session.reads.has(parent)) session.dirty.add(parent);
        if (this.entries.has(relative) || session.reads.has(relative)) session.dirty.add(relative);
      }
    }
    session.pending = true;
    if (this.glassInspector) observeInspectorSettlement("files", this.place?.space);
    if (!windowVisible()) { this.treeReadOnShow = true; return; }
    if (session.busy || session.timer) return;
    // Fixed window: repeated notifications never push its deadline back.
    const task = cx.timer.after(TREE_REFRESH_BATCH_MS, (cx) => {
      if (this.treeClosed || this.treeSession !== session || session.timer !== task) return;
      session.timer = null;
      this.refresh(cx, false, true);
    });
    session.timer = task;
  },

  // A leaving location leaves its listing behind so a revisit can paint at
  // once — bounded folder metadata only, never a session, timer or watch.
  saveTreeSnapshot(key, cx, preserveFreshness = false) {
    if (this.isClosed || this.treeClosed) return;
    const entries = new Map();
    let count = 0;
    for (const [path, list] of this.entries) {
      if (count >= TOTAL_ROWS) break;
      entries.set(path, list);
      count += list.length;
    }
    const value = {
      root: this.root,
      on: this.on ?? null,
      entries,
      folders: new Set(this.folders),
      marks: this.marks,
      top: this.top,
    };
    if (this.glassInspector) {
      acquireFileSnapshots(this, "foreground");
      const item = { ...this.place, key };
      (this.foregroundSnapshotItems ??= new Map()).set(key, item);
      if (preserveFreshness && fileSnapshots.get(key)) fileSnapshots.revise(key, value);
      else fileSnapshots.publish(item, value, cx, { signal: false });
      const resolvedKey = fileSnapshots.keyOf(item, value);
      if (resolvedKey && resolvedKey !== key) {
        this.foregroundSnapshotItems.set(resolvedKey, { ...item, key: resolvedKey });
      }
    }
    else this.putTreeSnapshot(key, value);
  },

  // Bounded insert for both callers: a collapsed warm listing never moves
  // ahead of a richer kept one with expanded folders already inside.
  putTreeSnapshot(key, snap) {
    const kept = this.treeSnapshots.get(key);
    if (kept && kept.folders.size && !snap.folders?.size) {
      this.treeSnapshots.delete(key);
      this.treeSnapshots.set(key, kept);
      return;
    }
    this.treeSnapshots.delete(key);
    this.treeSnapshots.set(key, snap);
    while (this.treeSnapshots.size > TREE_SNAPSHOT_MAX)
      this.treeSnapshots.delete(this.treeSnapshots.keys().next().value);
  },

  // A folder's own state is kept, so coming back to it is where you left it.
  refresh(cx, manual = false, batched = false) {
    if (this.treeClosed || (this.glassInspector && !inspectorShown("files"))) return;
    if (!windowVisible()) {
      this.treeReadOnShow = true;
      this.manualOnShow ||= manual;
      return;
    }
    manual ||= this.manualOnShow;
    this.treeReadOnShow = this.manualOnShow = false;
    const place = this.location();
    const { cwd, on } = place;
    const key = fileKey(place);
    const fresh = key !== this.key;
    let restored = false;
    if (fresh) {
      this.stopTreeRefresh();
      if (this.key) {
        this.composer = null;
        this.saved.set(this.key, { folders: this.folders });
        if (this.root && this.entries.has("") && !this.treeError)
          this.saveTreeSnapshot(this.key, cx, true);
      }
      // The foreground entering a key still being warmed wins: the late
      // speculative reply is discarded, never reinserted behind it.
      if (this.warming === key) this.warmSuperseded = key;
      const kept = this.saved.get(key);
      const snap = this.treeSnapshot(key);
      if (snap && !this.glassInspector) this.treeSnapshots.delete(key);
      restored = Boolean(snap);
      if (this.glassInspector) {
        this.foregroundSnapshotItems?.clear();
        fileSnapshots.select(key);
      }
      this.key = key;
      this.root = knownFolder(cwd, on);
      this.on = on;
      this.entries = new Map(snap?.entries);
      this.folders = new Set(kept?.folders ?? snap?.folders);
      this.marks = snap?.marks ?? {};
      this.top = snap?.top ?? null;
      this.treeError = null;
      this.treeSession = { reads: new Map(), dirty: new Set(this.entries.keys()), pending: false,
        manual: false, busy: false, timer: null, watch: null, hintTask: null, showHint: false };
      this.watch(cx);
      // The destination painted its placeholder already; a transition with no
      // folder to fetch must still repaint the cleared tree.
      cx.notify();
    }
    this.place = place;
    const session = this.treeSession;
    if (!cwd || !session) return;
    if (manual || (!batched && !fresh)) {
      for (const path of [...this.entries.keys(), ...session.reads.keys(), ""]) session.dirty.add(path);
    }
    this.treeMachine = this.glassInspector ? machineLayout(on) : null;
    session.timer?.cancel();
    session.timer = null;
    if (session.busy) {
      session.pending = true;
      session.manual ||= manual;
      if (manual && !this.manualRefreshing) {
        this.manualRefreshing = true;
        cx.notify();
      }
      return;
    }
    session.pending = false;
    session.manual = false;
    session.busy = true;
    this.loading = key;
    this.manualRefreshing = manual;
    const hadRoot = this.entries.has("");
    if (this.glassInspector && hadRoot) observeInspectorSettlement("files", place.space);
    let changed = false;
    const priorError = this.treeError;
    if (fresh && !hadRoot) {
      if (this.glassInspector) settleInspector("files", place.space, false);
      // A cold first read stays quiet for a beat before admitting the wait.
      session.hintTask = cx.timer.after(HINT_MS, (c) => {
        if (this.treeSession === session && !this.entries.has("") && session.busy) {
          session.showHint = session.hintShown = true;
          c.notify();
        }
      });
    }
    if (manual) cx.notify();
    cx.spawn(async (cx) => {
      try {
        try {
          if (fresh || !hadRoot || session.dirty.has("") || this.treeError)
            changed = await this.loadFolder("", cwd, on, session, cx);
        } catch (e) {
          if (this.treeSession === session) {
            // A failed re-read discards what a snapshot showed: cached rows
            // must never stand in for a real error.
            if (restored || e.message === MISSING_FOLDER) {
              this.entries = new Map();
              this.marks = {};
              this.top = null;
            }
            if (e.message === MISSING_FOLDER) {
              session.watch?.cancel?.();
              if (this.glassInspector)
                fileSnapshots.publish({ ...place, key }, { state: "error", error: MISSING_FOLDER, on, watchRoots: [] }, cx, { signal: false });
              else this.treeSnapshots.delete(key);
            }
            this.treeError = e.message ?? String(e);
          }
          return;
        }
        session.hintTask?.cancel();
        session.hintTask = null;
        session.showHint = false;
        if (this.treeSession !== session) return;
        this.treeError = null;
        if (priorError === MISSING_FOLDER) this.watch(cx);
        // A fresh location paints its root listing as soon as it lands —
        // expanded folders and Git marks settle behind it.
        if (fresh && changed) cx.notify();
        for (const path of this.folders) {
          if (this.treeSession !== session) return;
          if (visibleFolder(path, this.folders) && (session.dirty.has(path) || !this.entries.has(path)))
            changed = await this.loadFolder(path, this.root, on, session, cx) || changed;
        }
        if (this.treeSession !== session) return;
        changed = await this.loadMarks(this.root, on, session, cx) || changed;
        if (this.treeSession === session) {
          this.treeError = null;
          if (this.glassInspector && (changed || !this.treeSnapshot(this.key))) this.saveTreeSnapshot(this.key, cx);
        }
      } catch (e) {
        if (this.treeSession === session) this.treeError = e.message ?? String(e);
      } finally {
        if (this.treeSession === session) {
          session.busy = false;
          session.hintTask?.cancel();
          session.hintTask = null;
          session.showHint = false;
          this.loading = null;
          this.manualRefreshing = false;
          if (session.pending) {
            if (session.manual) this.refresh(cx, true);
            else this.queueRefresh(cx, []);
          }
          if (changed || manual || priorError !== this.treeError || session.hintShown) cx.notify();
          else if (this.glassInspector && this.treeReadyForSettlement()) settleInspector("files", place.space, true, cx);
          session.hintShown = false;
        }
      }
    });
  },

  async readTree(cx, on, token, read) {
    if (!this.glassInspector) return read(visibleExec);
    checkInspectorMachine(on);
    let cancel;
    const cancelled = new Promise(resolve => { cancel = () => resolve(null); });
    (token.cancels ??= new Set()).add(cancel);
    try {
      return await readBefore(cx, FOREGROUND_READ_MS, run => Promise.race([
        read(run).catch(err => {
          if (this.treeSession !== token) return null;
          throw err;
        }),
        cancelled,
      ]), () => this.treeSession === token);
    } catch (error) {
      if (this.treeSession === token && !windowVisible()) this.treeReadOnShow = true;
      throw error;
    } finally {
      token.cancels?.delete(cancel);
    }
  },

  loadFolder(path, root, on, token, cx) {
    const active = token.reads.get(path);
    if (active) {
      if (!token.dirty.has(path)) return active;
      // A watch event arrived after the active read started.
      return active.then(changed => this.treeSession === token && token.dirty.has(path) && visibleFolder(path, this.folders)
        ? this.loadFolder(path, root, on, token, cx) : changed);
    }
    token.dirty.delete(path);
    const pending = this.readFolder(path, root, on, token, cx)
      .catch(error => {
        if (path && error.message === MISSING_FOLDER && this.treeSession === token) {
          this.queueRefresh(cx, [path]);
          return false;
        }
        token.dirty.add(path);
        throw error;
      })
      .finally(() => token.reads.delete(path));
    token.reads.set(path, pending);
    return pending;
  },

  async readFolder(path, root, on, token, cx) {
    const read = await this.readTree(cx, on, token, run => directory(path ? `${root}/${path}` : root, on, run));
    if (!read || this.treeSession !== token) return;
    if (!path) {
      if (this.warming === this.key) this.warmSuperseded = this.key;
      rememberFolder(root, on, read.root);
      this.root = read.root;
      this.key = this.loading = fileKey(this.place, read.root);
      if (this.glassInspector) fileSnapshots.select(this.key);
    }
    if (path) {
      const slash = path.lastIndexOf("/");
      if (!this.entries.get(path.slice(0, Math.max(slash, 0)))?.some(
        entry => entry.dir && entry.name === path.slice(slash + 1))) return false;
    }
    const next = sortEntries(read.entries);
    const previous = this.entries.get(path);
    if (sameList(previous, next)) return false;
    const removedDirs = [];
    const replacedDirs = [];
    const removedFiles = [];
    const fileToDirPaths = [];
    if (previous) {
      const nextDirs = new Set(next.filter(entry => entry.dir).map(entry => entry.name));
      const nextFiles = new Set(next.filter(entry => !entry.dir).map(entry => entry.name));
      for (const entry of previous) {
        if (entry.dir && !nextDirs.has(entry.name)) {
          const rel = path ? path + "/" + entry.name : entry.name;
          removedDirs.push(rel);
          if (nextFiles.has(entry.name)) replacedDirs.push(rel);
        } else if (!entry.dir && !nextFiles.has(entry.name)) {
          const rel = path ? path + "/" + entry.name : entry.name;
          if (nextDirs.has(entry.name)) fileToDirPaths.push(rel);
          else removedFiles.push(rel);
        }
      }
    }
    this.retargetDisclosuresForListing?.(path, removedDirs, replacedDirs, removedFiles, fileToDirPaths);
    for (const removed of removedDirs) {
      for (const cached of new Set([...this.folders, ...this.entries.keys()])) {
        if (cached !== removed && !cached.startsWith(removed + "/")) continue;
        this.entries.delete(cached);
        this.folders.delete(cached);
        token.dirty.delete(cached);
      }
    }
    this.listingVersion = (this.listingVersion ?? 0) + 1;
    this.entries.set(path, next);
    return true;
  },

  // Writes nothing under .git, or the folder watch would see its own read and refresh again.
  async loadMarks(root, on, token, cx) {
    const result = await this.readTree(cx, on, token, async run => {
      const top = await run("git", ["rev-parse", "--show-toplevel"], { cwd: root, on });
      if (top.code !== 0 || this.treeSession !== token) return null;
      const status = await run("git", [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
      ], { cwd: root, on });
      return { top: top.stdout.trim(), status };
    }).catch(() => null);
    if (this.treeSession !== token) return;
    const top = result?.top ?? null;
    const marks = !result ? {} : result.status.code === 0 ? parseStatus(result.status.stdout, top) : this.marks;
    if (this.top === top && JSON.stringify(this.marks) === JSON.stringify(marks)) return false;
    this.top = top;
    this.marks = marks;
    return true;
  },

  // A local folder says when it changes; another machine's is read on the timer alone.
  watch(cx) {
    const { root, on, treeSession: session } = this;
    if (on || !root || !session || this.treeClosed || this.isClosed) return;
    cx.spawn(async (cx) => {
      try {
        while (this.treeSession === session && !this.treeClosed) {
          session.watch = watchFolder(root);
          const paths = await session.watch;
          session.watch = null;
          if (this.treeSession !== session || this.treeClosed) return;
          if (!paths.length) return;
          this.queueRefresh(cx, paths);
        }
      } catch {
        // No watcher here: the periodic refresh remains available.
      } finally {
        session.watch = null;
      }
    });
  },

  toggleFolder(path, cx) {
    if (this.isClosed || this.treeClosed) return;
    const opening = !this.folders.has(path);
    this.beginFolderDisclosure(path, opening);
    if (opening) this.folders.add(path);
    else this.folders.delete(path);
    const { root, on, treeSession: session } = this;
    if (this.glassInspector) fileSnapshots.revise(this.key, { folders: new Set(this.folders) });
    if (opening && session) {
      const pending = [...this.folders].filter(folder => (folder === path || folder.startsWith(path + "/"))
        && visibleFolder(folder, this.folders) && !session.reads.has(folder)
        && (!this.entries.has(folder) || session.dirty.has(folder))).sort((a, b) => a.length - b.length);
      if (pending.length) cx.spawn(async c => {
        let changed = false;
        try {
          for (const folder of pending) {
            if (this.treeSession !== session) return;
            if (!visibleFolder(folder, this.folders)) continue;
            if (await this.loadFolder(folder, root, on, session, c)) {
              changed = true;
              if (this.treeSession === session && visibleFolder(folder, this.folders)) c.notify();
            }
          }
        } catch (error) {
          if (this.treeSession === session && visibleFolder(path, this.folders)) {
            this.treeError = error.message ?? String(error);
            c.notify();
          }
        } finally {
          if (changed && this.treeSession === session && this.glassInspector && this.entries.has(""))
            this.saveTreeSnapshot(this.key, c, true);
        }
      });
    }
    cx.notify();
  },

  // One folder per inactive local space: its reported active tab (or first
  // tab — inactive spaces may flag none), that tab's focused pane or first
  // pane with a folder, a Files pane's own registry root when the file is
  // local, else the space's folder. Remote machines never qualify.
  warmCandidates() {
    const all = panes();
    const out = [], seen = new Set();
    for (const space of spaces()) {
      if (out.length >= 6) break;
      if (space.active || (space.machine ?? null) !== null) continue;
      const tab = space.tabs.find((t) => t.active) ?? space.tabs[0];
      const tabPanes = tab ? all.filter((p) => p.tab === tab.id) : [];
      let pane = tabPanes.find((p) => p.focused) ?? tabPanes.find((p) => p.cwd);
      // A lone pane says what the space shows even without focus or a cwd —
      // its registry entry decides whether the backing file is remote.
      if (!pane && tabPanes.length === 1) pane = tabPanes[0];
      let cwd = pane?.cwd || space.folder;
      if (pane?.mod === "echo-files" || pane?.mod === "better-files") {
        const registry = pane.mod === "echo-files"
          ? viewerEntries() : (shared("better-files.viewers") ?? {});
        const entry = Object.values(registry).find(
          (e) => e.tab === tab?.id && e.space === space.id && e.file?.path);
        if (entry) {
          if ((entry.file.on ?? null) !== null) continue; // a remote file: don't guess
          cwd = entry.file.root || parentOf(entry.file.path);
        }
      }
      if (!cwd) continue;
      const key = fileKey({ cwd, on: null, space: space.id });
      if (key === this.key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, cwd, spaceId: space.id });
    }
    return out;
  },

  // Like manygit: list one inactive space's folder ahead, one read per tick,
  // so switching to it shows rows at once. Top-level names only — never
  // contents or Git, never a watcher, and never while the live read is busy.
  // A key is tried once until the candidate set changes; failures and
  // evictions are not retried. Only one read flies at a time, and a reply
  // that lands after the foreground entered its key — even if it already
  // left again — is thrown away, never reinserting a stale listing.
  warmTrees(cx) {
    if (this.treeClosed || this.warming || this.treeSession?.busy || !windowVisible()) return;
    const candidates = this.warmCandidates();
    const eligible = new Set(candidates.map((c) => c.key));
    for (const tried of [...this.warmTried]) if (!eligible.has(tried)) this.warmTried.delete(tried);
    const next = candidates.find((c) => !this.warmTried.has(c.key) && !this.treeSnapshots.has(c.key));
    if (!next) return;
    this.warmTried.add(next.key);
    this.warming = next.key;
    cx.spawn(async () => {
      try {
        const read = await directory(next.cwd, null).catch(() => null);
        const superseded = this.warmSuperseded === next.key;
        this.warming = null;
        this.warmSuperseded = null;
        if (!read || superseded) return;
        // A foreground visit or a vanished candidate wins over a late reply.
        if (this.treeClosed || this.key === next.key || this.treeSnapshots.has(next.key)) return;
        if (!this.warmCandidates().some((c) => c.key === next.key)) return;
        rememberFolder(next.cwd, null, read.root);
        const key = fileKey({ cwd: next.cwd, on: null, space: next.spaceId });
        if (this.key === key || this.treeSnapshots.has(key)) return;
        this.putTreeSnapshot(key, {
          root: read.root,
          on: null,
          entries: new Map([["", sortEntries(read.entries)]]),
          folders: new Set(),
          marks: {},
          top: null,
        });
      } finally {
        this.warming = null;
      }
    });
  },

};
