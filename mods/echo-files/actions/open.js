// Opening a file in the centre: one shared tab per space for browsing, and tabs you keep.
// Every viewer has an ID in a shared registry, because a copy of a mod can't name its own
// tab: it records the tab it was opened in, and the sidebar and menus act through that.
import { openOverlay, panes, run, shared, setShared, spaces } from "herdr";
import { baseName } from "../files/model.js";

const VIEWERS = "echo-files.viewers";
const OPENING_MS = 1500;
const PRUNE_AFTER_MS = 15000;

export const viewerEntries = () => shared(VIEWERS) ?? {};

export function navigation(file, options = {}, navId = 1) {
  return {
    file, navId, fromLink: options.fromLink === true, approvedRoot: options.fromLink === true ? options.approvedRoot ?? null : null,
    back: options.back ?? [], landing: options.landing ?? null, landingAnchor: options.landingAnchor ?? null,
  };
}

export function sameNavigation(a, b) {
  return Boolean(a?.file && b?.file &&
    (a.navId ?? 0) === (b.navId ?? 0) && (a.fromLink === true) === (b.fromLink === true) &&
    (a.approvedRoot ?? null) === (b.approvedRoot ?? null) &&
    a.file.path === b.file.path && (a.file.on ?? null) === (b.file.on ?? null) &&
    (a.file.root ?? null) === (b.file.root ?? null));
}

export const openMethods = {
  setViewer(id, change) {
    const entries = viewerEntries();
    const old = entries[id];
    if (("file" in change || "fromLink" in change) && !("navId" in change)) {
      change = { ...navigation(change.file ?? old?.file, change, (old?.navId ?? 0) + 1),
        previous: null, renameOnApproval: false, openRev: null, ...change };
    }
    setShared(VIEWERS, { ...entries, [id]: { ...entries[id], ...change } });
  },

  tabIsLive(tab) {
    return panes().some((p) => p.tab === tab && p.mod === "echo-files");
  },

  paneIsLive(pane) {
    return panes().some((p) => p.pane === pane && p.mod === "echo-files");
  },

  // A companion is its own pane inside the origin tab, never the tab itself;
  // while its split is still opening, the pending flag keeps it alive briefly.
  viewerIsLive(entry) {
    if (entry.pane) return this.paneIsLive(entry.pane);
    // A pending split is alive only while it is still landing — after the
    // window, a companion whose tab hosts no Files pane is gone.
    if (entry.tab) return entry.pending ? Date.now() - (entry.at ?? 0) < OPENING_MS : this.tabIsLive(entry.tab);
    return Date.now() - (entry.at ?? 0) < OPENING_MS;
  },

  // Selecting an entry means its exact pane when one is recorded, else its tab.
  focusViewer(entry) {
    if (entry.pane) run("pane.focus", { pane: entry.pane });
    else if (entry.tab) run("tab.select", { id: entry.tab });
  },

  liveViewers(space) {
    return Object.entries(viewerEntries()).filter(
      ([, entry]) => entry.space === space && this.viewerIsLive(entry),
    );
  },

  // Tabs that have closed take their entries with them. Not at first: after a restart the
  // tabs come back a moment after this runs, and would lose their place in the registry,
  // so a click would open a file again that's already open.
  pruneViewers() {
    if (Date.now() - this.startedAt < PRUNE_AFTER_MS) return;
    const entries = viewerEntries();
    const live = Object.entries(entries).filter(([, entry]) => this.viewerIsLive(entry));
    if (live.length !== Object.keys(entries).length) setShared(VIEWERS, Object.fromEntries(live));
  },

  newViewer(file, space, preview, options) {
    const id = `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    // Tabs that aren't this one, so it can tell its own when it opens.
    const others = panes()
      .filter((p) => p.mod === "echo-files")
      .map((p) => p.tab);
    const nav = navigation(file, options);
    this.setViewer(id, { space, ...nav, preview, tab: null, others, at: Date.now() });
    run("tab.new", {
      space,
      name: baseName(file.path),
      mod: "echo-files",
      props: { mode: "viewer", viewer: id, space, ...nav },
    });
    return id;
  },

  // Two files are the same only with the same path on the same machine.
  sameFile(a, b) {
    return a?.path === b?.path && (a?.on ?? null) === (b?.on ?? null);
  },

  // A standalone entry owns its whole tab: no companion, and either still
  // claiming one or the tab's only pane is that one Files pane. Mixed splits
  // are never shared preview or reuse targets.
  ownsTab(e) {
    if (!e || e.companion) return false;
    if (!e.tab) return true;
    return panes().filter((p) => p.tab === e.tab).length === 1 && this.tabIsLive(e.tab);
  },

  // A click: already open goes to that tab, otherwise it's shown in the shared one.
  // `options.standalone` (the picker's Enter) ignores companion panes; `options.back`
  // is a link trail written with the file in one registry write, and every ordinary
  // open clears whatever trail the destination held. Returns the viewer ID it used.
  openFile(file, cx, options = {}) {
    const destination = spaces().find(s => options.space == null ? s.active : s.id === options.space);
    if (!destination) return null;
    const space = destination.id;
    let viewers = this.liveViewers(space);
    if (options.standalone) viewers = viewers.filter(([, e]) => this.ownsTab(e));
    const target = (options.viewerId && viewers.find(([id]) => id === options.viewerId))
      || viewers.find(([, entry]) => this.sameFile(entry.file, file))
      || viewers.find(([, entry]) => entry.preview && this.ownsTab(entry));
    const id = target ? this.navigateViewer(target, file, options) : this.newViewer(file, space, true, options);
    cx?.notify();
    return id;
  },

  navigateViewer([id, entry], file, options = {}) {
    if (this.sameFile(entry.file, file) && (entry.file?.root ?? null) === (file.root ?? null) &&
        !entry.previous && !entry.failed && !entry.fromLink && !options.fromLink &&
        !entry.back?.length && !options.back?.length && options.landing == null &&
        options.landingAnchor == null && options.line == null && !options.force && !options.retry) {
      this.focusViewer(entry);
      return id;
    }
    const nav = navigation(file, options, (entry.navId ?? 0) + 1);
    // Keep the last committed identity separate from the requested destination until verified.
    const previous = nav.fromLink && !file.on && entry.file
      ? entry.previous ?? navigation(entry.file, entry, entry.navId ?? 0) : null;
    this.setViewer(id, { ...nav, previous, failed: false, renameOnApproval: false, openRev: null });
    this.focusViewer(entry);
    if (!previous && entry.preview && entry.tab && this.ownsTab(entry) && !this.sameFile(entry.file, file))
      run("tab.rename", { id: entry.tab, name: baseName(file.path) });
    if (!nav.fromLink && !file.on) this.preFlushDockSlot?.(id, nav);
    try { run("echo-files.sync-viewers"); } catch {}
    return id;
  },

  // A double-click: the shared tab holding this file becomes one you keep, and the next
  // click starts a new shared tab. A double-click has already been a click, so it never
  // needs a second tab of its own.
  keepFile(file, cx) {
    const space = spaces().find((s) => s.active)?.id;
    const open = this.liveViewers(space).find(([, entry]) => this.sameFile(entry.file, file));
    if (open) this.setViewer(open[0], { preview: false });
    cx?.notify();
  },

  // From the menu: always a tab of its own.
  openInNewTab(file, cx) {
    const space = spaces().find((s) => s.active)?.id;
    if (!space) return;
    // Only a standalone viewer counts as "already open" — a companion showing
    // the file beside its agent never substitutes for a real tab.
    const open = this.liveViewers(space).find(([, entry]) => this.sameFile(entry.file, file) && this.ownsTab(entry));
    if (open) {
      this.setViewer(open[0], { preview: false });
      this.navigateViewer(open, file);
    } else this.newViewer(file, space, false);
    cx?.notify();
  },

  // The mentioned-file picker's split: one reusable Files companion pane per
  // originating tab — it never takes over or renames the agent's tab. A second
  // open while one split is still landing is ignored instead of double-splitting.
  openBeside(file, origin, cx) {
    if (!origin?.tab || shared("echo.focus-mode")) return null;
    const entries = viewerEntries();
    const existing = Object.entries(entries).find(
      ([, e]) => e.companion && e.tab === origin.tab && e.space === origin.space && this.viewerIsLive(e),
    );
    if (existing) {
      this.navigateViewer(existing, file);
      cx?.notify();
      return existing[0];
    }
    const id = `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const priorPanes = panes()
      .filter((p) => p.tab === origin.tab && p.mod === "echo-files")
      .map((p) => p.pane);
    const nav = navigation(file);
    this.setViewer(id, {
      space: origin.space,
      ...nav,
      preview: false,
      companion: true,
      tab: origin.tab,
      pane: null,
      priorPanes,
      pending: true,
      at: Date.now(),
    });
    run("pane.split", {
      pane: origin.pane,
      direction: "right",
      mod: "echo-files",
      props: { mode: "viewer", viewer: id, space: origin.space, ...nav },
    });
    cx?.notify();
    return id;
  },

  // Hands a changed file to Source Control, the way its own list does. `top` is the Git
  // root, which is what it knows a file by.
  showDiff(target, cx) {
    const space = spaces().find((s) => s.active);
    if (!space || !target.top) return;
    const source = { cwd: target.top, on: target.on ?? null };
    const selection = {
      context: JSON.stringify(source),
      root: target.top,
      on: target.on ?? null,
      path: target.path.slice(target.top.length + 1),
      scope: target.staged ? "staged" : "unstaged",
      at: Date.now(),
    };
    openOverlay({ mod: "echo-git", kind: "popup", frame: "none", width: 1, height: 1,
      props: { role: "open-diff", space: space.id, source, selection } });
    cx?.notify();
  },
};
