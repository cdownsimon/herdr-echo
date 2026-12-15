// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// Better Changes: a Git sidebar, and the diff tab it opens in the centre. One
// class plays both roles; shared("echo-git.*") connects the copies.
// The class is built from separate files, so a method used here may live in any of:
//   git/repository.js   following the repository, the index, history, commit and amend
//   views/sidebar.js    the tabs, options menu, file groups and commit views
//   views/diff.js       opening a file in the centre tab, reading it, and drawing it
//   views/pane-header.js  the header row above a pane
// git/reads.js reads from Git, git/model.js parses its output, views/ui.js holds every look
// but the token colours: syntax.js colours a diff's code, and Better Files has the same file.
import { View } from "gpui-kit";
import * as base from "gpui-base";
import { TextareaState } from "gpui-base";
import { checking, props, shared, setShared, nextCommand, layout, run, notify, closeOverlay } from "herdr";
import { afterRender, findLayoutNode, InputShake, inspectorSelection, inspectorShown, OverlayMotion, showInspector, stopScrollThumbs } from "../hig-ui.js";
import { loadSettings, duration } from "./settings.js";
import { followFileIcons } from "./file-icons.js";
import { panelCommands } from "./panel.js";
import { gitMethods } from "./git/repository.js";
import { sidebarMethods } from "./views/sidebar.js";
import { bindMenuConfirm, COMMIT_FIELD, COMMIT_DRAFT, BLUR_DRAFT } from "./views/ui.js";
import { diffMethods } from "./views/diff.js";
import { paneHeaderMethods } from "./views/pane-header.js";

const CONTEXT_POLL_MS = 300;
const STATUS_POLL_MS = 10000;
// Preferences a person may change in the installed mod.json under `settings`.
const DEFAULT_SETTINGS = {
  refresh: { status: "10s" },
  limits: { files: 1000, diff_lines: 1500, line_length: 4000, commits_per_page: 50 },
  default: { view: "tree", diff: "inline" },
  panel: { toggle: false },
};

class BetterChanges extends View {
  init(given, cx) {
    this.isClosed = false;
    const p = given ?? props() ?? {};
    this.embedded = p.embedded === true;
    this.bordered = p.bordered !== false;
    this.glassInspector = p.glassInspector === true;
    this.hoverScrollbars = p.hoverScrollbars === true;
    // Herdr hands a pane header its pane. One copy runs per pane, so it reads no Git.
    if (p.pane) {
      this.mode = "pane-header";
      this.hovered = false;
      return;
    }
    if (p.overlay && p.mode !== "diff") {
      this.mode = "panel-key";
      if (!checking()) this.runPanelKey(p.overlay, cx);
      return;
    }
    this.mode = p.mode ?? "sidebar";
    if (!this.embedded) bindMenuConfirm(cx);
    this.diffSpace = p.space;
    this.source = p.source;
    this.settings = DEFAULT_SETTINGS;
    if (!checking()) this.restoreDiffSelection(p);
    // Better Tabs draws this on the diff tab.
    const modIcons = shared("echo.mod-icons");
    if (!checking() && modIcons?.["echo-git"] !== "mods/echo-git/changes/icons/file.svg") {
      setShared("echo.mod-icons", {
        ...(modIcons ?? {}),
        "echo-git": "mods/echo-git/changes/icons/file.svg",
      });
    }
    if (!checking()) followFileIcons(this, cx);

    this.tab = localStorage.getItem("echo-git.tab") === "commit" ? "commit" : "changes";
    this.view = localStorage.getItem("echo-git.view") === "flat" ? "flat" : "tree";
    this.diffLayout =
      shared("echo-git.diff-layout") ??
      (localStorage.getItem("echo-git.diff-layout") === "split" ? "split" : "inline");
    if (!checking() && this.mode === "sidebar" && shared("echo-git.diff-layout") !== this.diffLayout)
      setShared("echo-git.diff-layout", this.diffLayout);
    this.menuOpen = false;
    this.menuMotion = new OverlayMotion();
    this.changesScroll = base.ScrollHandle?.new?.() ?? null;
    this.commitScroll = base.ScrollHandle?.new?.() ?? null;
    this.diffScroll = base.VirtualListScrollHandle?.new?.() ?? null;
    this.menuFocus = cx.focus_handle();
    this.menuTriggerFocus = cx.focus_handle();
    this.sectionFocus = new Map(["conflict", "staged", "unstaged"].map((s) => [s, cx.focus_handle()]));
    this.commitFocus = new Map();
    this.closed = new Set();
    this.groupPreferenceKey = this.embedded ? `echo-git.collapsed:${shared("layout") ?? "default"}` : "echo-git.collapsed";
    this.collapsed = new Set(JSON.parse(localStorage.getItem(this.groupPreferenceKey)
      ?? localStorage.getItem("echo-git.collapsed") ?? "[]"));
    this.files = [];
    this.rows = [];
    this.splitOffset = 0;
    this.diffToken = 0;
    this.resetCommits();
    if (this.mode === "sidebar") this.initCommitBox(cx);

    if (checking()) return;
    this.syncPollTimers(cx);
    this.applySettings(cx);
    if (this.mode === "sidebar") cx.spawn(async (cx) => {
      while (!this.isClosed) {
        const cmd = await nextCommand();
        if (this.isClosed) break;
        this.command(cmd, cx);
      }
    });
    if (!this.refreshInspector) this.refresh(cx, true);
  }

  // `mod.open:echo-git` from a key. `<mod>.<command>` can't reach a hidden
  // panel, so a copy opens as an overlay for a moment and acts on the layout.
  runPanelKey(overlay, cx) {
    cx.spawn(async () => {
      try {
        const { settings } = await loadSettings("echo-git", DEFAULT_SETTINGS);
        if (this.isClosed) return;
        const root = layout();
        const inspector = findLayoutNode(root, "inspector");
        if (shared("layout") === "echo" && findLayoutNode(inspector, "source-control")?.content?.mod === "echo-git") {
          showInspector(settings.panel.toggle && inspectorSelection(inspector) === "source-control" ? null : "source-control");
          return;
        }
        const commands = panelCommands(root, "echo-git", settings.panel.toggle);
        if (commands) for (const [name, args] of commands) run(name, args);
        else notify({ title: "Source Control isn't in this layout" });
      } finally {
        closeOverlay(overlay);
      }
    });
  }

  initCommitBox(cx) {
    this.commitShake = new InputShake();
    this.message = "";
    this.messageRevision = 0;
    this.commitMode = "commit";
    this.commitMenuOpen = false;
    this.commitMenuMotion = new OverlayMotion();
    this.commitMenuFocus = cx.focus_handle();
    this.commitMenuTriggerFocus = cx.focus_handle();
    this.amendToken = 0;
    this.amendLoading = false;
    this.amendHead = null;
    this.typing = false;
    this.input = TextareaState.new({ placeholder: this.embedded ? "" : "Commit message", rows: this.embedded ? 1 : 4 });
    if (this.embedded) {
      this.input.set_auto_grow(1, 6);
      this.commitFieldFocus = cx.focus_handle();
      if (!checking()) cx.bind_keys([
        { keystroke: "cmd-enter", context: `${COMMIT_FIELD} > Input`, action: COMMIT_DRAFT },
        { keystroke: "escape", context: `${COMMIT_FIELD} > Input`, action: BLUR_DRAFT },
      ]);
    }
    this.input.on("change", (_e, cx) => {
      if (this.isClosed) return;
      this.message = this.input.value();
      this.messageRevision++;
      cx.notify();
    });
    this.input.on("focus", (_e, cx) => {
      if (this.isClosed) return;
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      if (this.isClosed) return;
      this.typing = false;
      cx.notify();
    });
  }

  // Read the installed mod.json once, then start the status poll at its pace.
  // The view and diff defaults apply only where nothing was chosen before.
  applySettings(cx) {
    cx.spawn(async (cx) => {
      const { settings, problems } = await loadSettings("echo-git", DEFAULT_SETTINGS);
      if (this.isClosed) return;
      for (const problem of problems) console.warn(`echo-git mod.json settings: ${problem}`);
      // A limit of zero would empty the panel, so it falls back like a bad value.
      for (const key of Object.keys(settings.limits))
        if (!(settings.limits[key] > 0)) settings.limits[key] = DEFAULT_SETTINGS.limits[key];
      this.settings = settings;
      if (localStorage.getItem("echo-git.view") === null && ["tree", "flat"].includes(settings.default.view))
        this.view = settings.default.view;
      if (
        this.mode === "sidebar" &&
        localStorage.getItem("echo-git.diff-layout") === null &&
        ["inline", "split"].includes(settings.default.diff)
      ) {
        this.diffLayout = settings.default.diff;
        if (shared("echo-git.diff-layout") !== this.diffLayout)
          setShared("echo-git.diff-layout", this.diffLayout);
      }
      // A floor, so a bare number read as milliseconds cannot spin Git.
      this.statusPollMs = Math.max(1000, duration(settings.refresh.status, STATUS_POLL_MS));
      this.statusTimer?.cancel?.();
      this.statusTimer = null;
      // Sleeping views install the configured interval on wake. Leave any initial read intact.
      if (this.followTimer) this.syncPollTimers(cx);
      cx.notify();
    });
  }

  // `echo-git.<command>`, for keys.
  command(command, cx) {
    if (this.isClosed) return;
    if (command === "refresh") this.refreshAll(cx);
    if (command === "changes" || command === "commit") {
      if (this.revealSection) this.revealSection(command === "commit" ? "graph" : "changes", cx);
      else this.setTab(command, cx);
    }
    if (command === "flat" || command === "tree") this.setView(command, cx);
    if (command === "inline" || command === "split") this.setDiffLayout(command, cx);
    if (command.startsWith("open:")) {
      const file = this.files.find((f) => f.path === command.slice(5));
      if (file)
        this.pick(file, file.conflict ? "conflict" : file.unstaged ? "unstaged" : "staged", cx);
    }
  }

  pollVisible() {
    return this.diffVisible() && (this.mode !== "sidebar" || !this.glassInspector || inspectorShown("source-control"));
  }

  pausePolling() {
    this.followTimer?.cancel?.();
    this.followTimer = null;
    this.statusTimer?.cancel?.();
    this.statusTimer = null;
    if (!this.refreshInspector) this.stale = true;
  }

  syncPollTimers(cx) {
    if (this.isClosed || checking()) return false;
    if (!this.pollVisible()) {
      this.pausePolling();
      return false;
    }
    this.followTimer ??= cx.timer.every(CONTEXT_POLL_MS, c => this.follow(c));
    if (this.statusPollMs) this.statusTimer ??= cx.timer.every(this.statusPollMs, c => {
      if (!this.syncPollTimers(c)) return;
      if (!this.refreshInspector) this.refresh(c);
      else if (this.on) this.refreshInspector(c, false);
    });
    return true;
  }

  render(cx) {
    if (!this.isClosed && !checking() && this.mode === "sidebar") {
      if (!this.pollVisible()) this.pausePolling();
      else if (cx && !this.followTimer) afterRender(this, cx, c => this.follow(c));
    }
    return renderSidebar.call(this, cx);
  }

  follow(cx) {
    if (!this.syncPollTimers(cx)) return;
    if (this.stale) this.refresh(cx);
    const style = shared("echo-git.diff-layout");
    if (style && style !== this.diffLayout) {
      this.diffLayout = style;
      localStorage.setItem("echo-git.diff-layout", style);
      cx.notify();
    }
    if (!this.refreshInspector && this.contextKey() !== this.context) this.refresh(cx);
    if (this.mode === "diff") {
      this.syncSelection(cx);
      if (this.root && this.path && this.shownFull !== this.fullFile()) {
        localStorage.setItem("echo-git.full-file", this.fullFile() ? "1" : "0");
        this.loadDiff(cx);
      }
      this.publishHead();
    }
    if (this.loading || this.busy) return;
    const graphChange = shared("echo-git.changed");
    const reload = this.pendingReload();
    if (graphChange === this.graphChange && !reload) return;
    if (this.refreshInspector) return this.refreshInspector(cx, false);
    this.graphChange = graphChange;
    if (reload) this.reload = reload.at;
    this.refresh(cx);
  }

  pendingReload() {
    const reload = shared("echo-git.reload");
    if (reload && reload.at !== this.reload && reload.root === this.root && reload.on === (this.on ?? null))
      return reload;
  }

  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    stopScrollThumbs(this);
    this.changesScroll?.release?.();
    this.changesScroll = null;
    this.commitScroll?.release?.();
    this.commitScroll = null;
    this.diffScroll?.release?.();
    this.diffScroll = null;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.pausePolling();
    this.watchTimer?.cancel?.();
    this.watchTimer = null;
    this.spinTimer?.cancel?.();
    this.spinTimer = null;
    this.contextTimer?.cancel?.();
    this.contextTimer = null;
    this.contextChange = null;
    this.watched?.pending?.cancel?.();
    this.watched = null;
    for (const watch of this.retiredWatches ?? []) watch?.cancel?.();
    this.retiredWatches?.clear?.();
    this.fileIconWatch?.cancel?.();
    this.fileIconWatch = null;
    if (this.groupMotion) {
      this.groupMotion.timer?.cancel?.();
      this.groupMotion.token = (this.groupMotion.token ?? 0) + 1;
    }
    this.groupMotion = null;
    for (const m of this.fileMotion?.values?.() ?? []) {
      m?.timer?.cancel?.();
      if (m) m.token = (m.token ?? 0) + 1;
    }
    this.fileMotion?.clear?.();
    for (const f of this.actionFades?.values?.() ?? []) f?.clear?.();
    this.actionFades?.clear?.();
    this.menuMotion?.close?.();
    this.commitMenuMotion?.close?.();
    this.commitShake?.close();
    this.menuFocus?.release?.();
    this.menuFocus = null;
    this.menuTriggerFocus?.release?.();
    this.menuTriggerFocus = null;
    this.commitMenuFocus?.release?.();
    this.commitMenuFocus = null;
    this.commitMenuTriggerFocus?.release?.();
    this.commitMenuTriggerFocus = null;
    this.commitFieldFocus?.release?.();
    this.commitFieldFocus = null;
    for (const h of this.sectionFocus?.values?.() ?? []) h?.release?.();
    this.sectionFocus?.clear?.();
    for (const h of this.commitFocus?.values?.() ?? []) h?.release?.();
    this.commitFocus?.clear?.();
    this.input?.release?.();
    this.input = null;
  }
}

const { render: renderSidebar, ...sidebar } = sidebarMethods;
Object.assign(BetterChanges.prototype, gitMethods, sidebar, diffMethods, paneHeaderMethods);

export default BetterChanges;
