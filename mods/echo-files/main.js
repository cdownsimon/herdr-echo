// Modified for cdownsimon/herdr-echo; local changes are documented in AGENTS.md.
// Better Files: a read-only file browser. One class plays three roles, each its own copy:
//   the sidebar        the tree, and the box for a prompt to an agent
//   a viewer           a file in a centre tab
//   the menu           a popup at the pointer on right-click
// shared("echo-files.*") connects them. The class is built from:
//   files/reads.js        the folder tree and Git's view of it
//   files/file-icons.js   Echo Icons pictures, when installed
//   actions/open.js       opening tabs, and handing a file to Better Changes
//   actions/outside.js    code editors, Finder
//   actions/agents.js     sending a file to an agent
//   actions/menus.js      popup menus
//   views/tree.js, viewer.js, context-menu.js   the drawing
// files/model.js says what the data means; views/ui.js holds every look but the token
// colours: syntax.js colours the file view's code, and Better Changes has the same file.
import { div, View } from "gpui-kit";
import { TextareaState, ScrollHandle, VirtualListScrollHandle } from "gpui-base";
import * as herdr from "herdr";
import { window as appWindow, checking, closeOverlay, nextCommand, focused, panes, props, run, setShared, shared, spaces } from "herdr";
import { loadSettings, duration } from "./settings.js";
import { followFileIcons } from "./files/file-icons.js";
import { resumeLinks } from "./link.js";
import { hasRetiredPreviews, releaseRetiredPreviews } from "./files/viewer-reads.js";
import { PreviewImages } from "./files/preview-images.js";
import { MermaidPreview } from "./files/mermaid-preview.js";
import { acquireFileSnapshots, readMethods, releaseFileSnapshots, warmFileSnapshots, WARM_MS } from "./files/reads.js";
import { navigation, openMethods, viewerEntries } from "./actions/open.js";
import { outsideMethods } from "./actions/outside.js";
import { agentMethods } from "./actions/agents.js";
import { menuMethods } from "./actions/menus.js";
import { treeMethods } from "./views/tree.js";
import { viewerMethods } from "./views/viewer.js";
import { findMethods } from "./views/file-find.js";
import { contextMenuMethods } from "./views/context-menu.js";
import { mentionMethods } from "./views/mentioned-files.js";
import { notebookMethods } from "./notebook-support.js";
import { structuredMethods } from "./structured-preview.js";
import { richPreviewMethods } from "./rich-preview.js";
import { mediaPreviewMethods } from "./media-preview.js";
import { openAppsMethods } from "./open-apps.js";
import { NATIVE_PREVIEW_KEY, NativePreviewHostController, flushNativeDock, forgetDockSlot, nativePreviewEnabled } from "./native-dock.js";
import { afterRender, cancelInspectorSettlement, windowVisible, inspectorShown, machineLayout,
  observeInspectorSettlement, OverlayMotion, settleInspector, clearScrollHover, stopScrollThumbs } from "./hig-ui.js";

const DEFAULT_SETTINGS = { refresh: { tree: "10s", file: "2s" }, editors: [], gutter: true, markdown: "preview", nativePreview: true };
const SYNC_MS = 300;
const HEAD_PRUNE_GRACE_MS = 15_000;
const HEAD_PRUNE_INTERVAL_MS = 5_000;
let selectKeyBound = false;
let copyKeyBound = false;

class BetterFiles extends View {
  init(given, cx) {
    this.isClosed = false;
    const p = props() ?? given ?? {};
    this.bordered = p.bordered !== false;
    this.glassInspector = p.glassInspector === true;
    this.hoverScrollbars = p.hoverScrollbars === true;
    this.mode = p.mode ?? (p.overlay ? "mentions" : "sidebar");
    if (this.mode === "snapshots") {
      this.startedAt = Date.now();
      this._lastHeadPruneAt = 0;
      acquireFileSnapshots(this, "background");
      // The selected panel mounts before the first speculative pass.
      if (!checking()) {
        this.migrateOpenApps?.();
        this.nativePreview = new NativePreviewHostController(cx.timer);
        if (shared("echo-files.has-changes") == null) this.findSourceControl(cx);
        const needEditors = shared("echo-files.editors") == null;
        this.previewSettingsPending = shared(NATIVE_PREVIEW_KEY) == null && nativePreviewEnabled();
        if (needEditors || this.previewSettingsPending) cx.spawn(async cx => {
          const { settings } = await loadSettings("echo-files", DEFAULT_SETTINGS);
          if (this.isClosed) return;
          this.previewSettingsPending = false;
          if (settings.nativePreview === false && shared(NATIVE_PREVIEW_KEY) == null) {
            setShared(NATIVE_PREVIEW_KEY, false);
            this.nativePreview?.update?.();
          }
          if (shared("echo-files.editors") == null)
            this.findEditors(cx, Array.isArray(settings.editors) ? settings.editors : []);
          if (needEditors) this.warmOpenApps?.(cx);
        });
        const armNativeDockTimer = c => {
          if (this.isClosed || this.nativeDockTimer) return;
          this.nativeDockTimer = c.timer.every(150, () => {
            if (this.isClosed || this.previewSettingsPending) return;
            this.nativePreview?.update();
            if (!this.isClosed && !this.nativePreview?.needsFastPoll?.()) this.stopNativeDockTimer();
          });
        };
        const syncNativeDockTimer = c => {
          if (this.isClosed || this.previewSettingsPending) return;
          if (this.nativePreview?.needsFastPoll?.()) armNativeDockTimer(c);
          else this.stopNativeDockTimer();
        };
        cx.spawn(async cx => {
          while (!this.isClosed) {
            const cmd = await nextCommand();
            if (this.isClosed) return;
            if (this.nativePreview?.handleCommand(cmd)) {
              if (cmd === "keyboard-on" || cmd === "keyboard-off" || cmd === "keyboard-to-herdr") cx.notify();
              syncNativeDockTimer(cx);
              continue;
            }
            if (cmd === "refresh" && !inspectorShown("files")) {
              setShared("echo-files.pending-refresh", true);
              run("echo-chrome.show-files");
            }
          }
        });
        armNativeDockTimer(cx);
        this.snapshotsTimer = cx.timer.every(1000, c => {
          if (this.isClosed) return;
          if (!this.previewSettingsPending && !this.nativeDockTimer) {
            const wake = this.nativePreview?.needsFastPoll?.();
            if (wake || this.nativePreview?.started) this.nativePreview.update();
            if (wake) armNativeDockTimer(c);
          }
          resumeLinks(c);
          releaseRetiredPreviews(c);
          this.prunePaneHeads();
          this.warming = true;
          this.warmSnapshots(c, true);
        });
      }
      return;
    }
    if (this.mode === "open-file") {
      if (checking()) return;
      cx.spawn(async (cx) => {
        try {
          if (p.file?.path && spaces().some(space => space.active && space.id === p.space))
            this.openFile(p.file, cx, { standalone: true });
        } finally { closeOverlay(p.overlay); }
      });
      return;
    }
    if (this.mode === "menu") {
      this.at = -1;
      this.contextMenuFocus = cx.focus_handle();
      this.contextMenuFocus.focus();
      this.contextMenuScroll = ScrollHandle.new();
      this.contextMenuMotion = new OverlayMotion();
      this.menuTarget = p.target;
      this.menuSpace = p.spaceId ?? spaces().find((s) => s.active)?.id;
      return;
    }
    if (this.mode === "mentions" && checking()) return;
    this.menuFocus = cx.focus_handle();
    // Better Tabs draws this on a file's tab.
    const modIcons = shared("echo.mod-icons");
    if (!checking() && modIcons?.["echo-files"] !== "mods/echo-files/icons/file.svg") {
      setShared("echo.mod-icons", {
        ...(modIcons ?? {}),
        "echo-files": "mods/echo-files/icons/file.svg",
      });
    }
    if (!checking()) followFileIcons(this, cx);
    if (this.mode === "mentions") return this.initMentions(p, cx);
    if (!checking() && !selectKeyBound && typeof cx.bind_keys === "function") {
      try {
        cx.bind_keys([{ keystroke: "enter", action: "echo-files.select-confirm", context: "EchoFilesSelect" }]);
        selectKeyBound = true;
      } catch {}
    }
    this.chooserScroll = ScrollHandle.new();
    if (this.mode === "viewer") return this.initViewer(p, cx);
    this.initSidebar(cx);
  }

  initViewer(p, cx) {
    this.viewerId = p.viewer;
    this.viewerSpace = p.space;
    this.viewerFile = p.file;
    if (!checking() && p.file && !this.viewerEntry()) {
      this.setViewer(this.viewerId, { space: p.space, ...navigation(p.file, p, p.navId ?? 1), preview: false, at: Date.now() });
    }
    this.gutterOn = true;
    this.settingsLoaded = false;
    this.markdownDefault = DEFAULT_SETTINGS.markdown;
    this.hunks = [];
    this.openHunks = new Set();
    this.openHunksVersion = 0;
    this.notebookGeneration = 0;
    this.notebookClosed = false;
    this.previewImages = new PreviewImages();
    this.mermaid = new MermaidPreview();
    this.find = null;
    this.openMenu = null;
    this.findFocus = cx.focus_handle();
    this.openInTriggerFocus = cx.focus_handle();
    this.backFocus = cx.focus_handle();
    this.codeSelect = new Set();
    this.codeHighlight = new Set();
    this.copiedCode = null;
    this.previewSelection = null;
    this.previewSelections = new Map();
    this.selectedLines = null;
    this.lastLineClickShift = false;
    this.copiedAction = null;
    this.copyActionTimer = null;
    this.copyActionReceipt = null;
    this.copiedTable = null;
    this.copyTableTimer = null;
    this.copyTableReceipt = null;
    this.richGeneration = 0;
    this.structuredGeneration = 0;
    this.fileWatch = null;
    this.fileWatchDir = null;
    this.fileWatchToken = null;
    this.imagePollCount = 0;
    if (!checking() && !copyKeyBound && typeof cx.bind_keys === "function") {
      try {
        cx.bind_keys([
          { keystroke: "cmd-c", action: "echo-files.copy-preview", context: "EchoFileViewer && !Input && !Editor" },
          { keystroke: "cmd-t", action: "echo-files.new-tab", context: "EchoFileViewer" },
        ]);
        copyKeyBound = true;
      } catch {}
    }
    this.file = this.viewerEntry()?.file ?? p.file ?? null;
    this.pendingInitialMount = Boolean(this.file);
    if (checking()) return;
    if (!this.viewerEntry()?.tab && !this.viewerEntry()?.others && appWindow()?.visible !== false && spaces().some(s => s.active && s.id === this.viewerSpace)) {
      this.syncViewer(cx);
      this.syncViewerTimers(cx);
    } else this.updateViewer(cx);
    // Tabs routes a bare Cmd+F in as "find"; findRequested verifies the pane.
    cx.spawn(async (cx) => {
      this.notifyViewer = () => {
        if (!this.isClosed && !this.notebookClosed) cx.notify();
      };
      while (!this.isClosed && !this.notebookClosed) {
        const cmd = await nextCommand();
        if (this.isClosed || this.notebookClosed) break;
        if (cmd === "find") this.findRequested(cx);
        if (cmd === "sync-viewers") this.updateViewer(cx);
      }
    });
    cx.spawn(async (cx) => {
      const { settings } = await loadSettings("echo-files", DEFAULT_SETTINGS);
      if (this.isClosed || this.notebookClosed) return;
      this.settingsLoaded = true;
      this.markdownDefault = settings.markdown === "code" ? "code" : "preview";
      // Folding can't change once a view is made, so turning the gutter off starts a new one.
      if (settings.gutter === false) {
        this.gutterOn = false;
        this.hunks = [];
        this.code?.release();
        this.code = typeof this.text === "string" ? this.newCode(this.file, this.text) : null;
      } else if (this.viewerVisible() && this.showsGutterLines?.()) {
        this.readHunks(cx);
      }
      cx.notify();
      this.fileRefreshMs = Math.max(500, duration(settings.refresh.file, 2000));
      this.syncViewerTimers(cx);
    });
  }

  viewerVisible() {
    if (!windowVisible()) return false;
    const entry = this.viewerEntry();
    const space = spaces().find(s => s.active);
    const ownerSpace = entry?.space ?? this.viewerSpace;
    if (!space || (ownerSpace && ownerSpace !== space.id)) return false;
    const active = space.tabs?.find(t => t.active)?.id;
    if (entry?.tab || entry?.pane) {
      if (entry.tab && entry.tab === (active ?? focused()?.tab)) return true;
      if (!active || !entry.pane || checking()) return false;
      // Restore can renumber a tab. Only the recorded pane can prove the new binding.
      const matches = panes().filter(p => p.pane === entry.pane);
      if (matches.length !== 1 || matches[0].tab !== active || matches[0].mod !== "echo-files") return false;
      this._dockEpoch = (this._dockEpoch ?? 0) + 1;
      this.setViewer(this.viewerId, { tab: active, others: null });
      return true;
    }
    // While restoring, the host may paint a viewer before it reports any active tab.
    if (!active) return true;
    if (entry?.others?.includes(active)) return false;
    return panes().some(p => p.tab === active && p.mod === "echo-files")
      && !Object.values(viewerEntries()).some(other => other.tab === active);
  }

  pauseViewer(cx) {
    this.syncTimer?.cancel?.();
    this.syncTimer = null;
    this.fileTimer?.cancel?.();
    this.fileTimer = null;
    this.clearNativePendingTimer?.();
    this.clearLoadingRevealTimer?.();
    this.needsReadOnShow = true;
    if (!this.isClosed) {
      this.pauseMedia?.(cx);
      this.resetOpenApps?.();
    }
  }

  syncViewerTimers(cx) {
    if (this.isClosed || this.notebookClosed || checking()) return false;
    if (!this.viewerVisible()) {
      this.pauseViewer(cx);
      return false;
    }
    this.syncTimer ??= cx.timer.every(SYNC_MS, c => this.updateViewer(c));
    if (this.fileRefreshMs) this.fileTimer ??= cx.timer.every(this.fileRefreshMs, c => this.updateViewer(c, true));
    return true;
  }

  updateViewer(cx, poll = false) {
    if (!this.syncViewerTimers(cx)) return;
    const resume = this.needsReadOnShow;
    this.needsReadOnShow = false;
    if (poll && !resume) {
      this.readFile(cx, { poll: true });
      this.readHunks(cx);
    } else this.syncViewer(cx, resume, { resume });
    this.reconcileNativePending?.(cx);
  }

  syncViewer(cx, reread = false, options = {}) {
    if (this.pendingInitialMount) {
      // Let syncViewer take its full file-change path on the first read.
      this.pendingInitialMount = false;
      this.file = null;
    }
    viewerMethods.syncViewer.call(this, cx, reread, options);
  }

  initSidebar(cx) {
    this.treeClosed = false;
    this.treeScroll = VirtualListScrollHandle.new();
    this.manualRefreshing = false;
    this.startedAt = Date.now();
    if (this.glassInspector) acquireFileSnapshots(this, "foreground");
    this.saved = new Map();
    this.treeSnapshots = new Map();
    this.warmTried = new Set();
    this.warming = null;
    this.warmSuperseded = null;
    this.entries = new Map();
    this.folders = new Set();
    this.marks = {};
    this.editor = TextareaState.new({ placeholder: "What should it do with this?", rows: 3 });
    this.editor.on("change", (_e, cx) => cx.notify());
    this.editor.on("focus", (_e, cx) => { this.composerFocused = true; cx.notify(); });
    this.editor.on("blur", (_e, cx) => { this.composerFocused = false; cx.notify(); });
    this.folderTriggerFocus = cx.focus_handle();
    this.composerFocus = cx.focus_handle();
    if (!checking() && typeof cx.bind_keys === "function") {
      cx.bind_keys([
        { keystroke: "cmd-enter", context: "EchoFilesComposer > Input", action: "echo-files.send-composer" },
        { keystroke: "escape", context: "EchoFilesComposer > Input", action: "echo-files.close-composer" },
      ]);
    }
    this.showHidden = localStorage.getItem("echo-files.show-hidden") === "true";
    if (checking()) return;
    if (this.syncTreeTimers(cx)) this.refresh(cx, this.takePendingRefresh());
    this.findSourceControl(cx);
    this.findNewAgents(this.on, cx);
    this.agentsOn = this.on ?? null;
    cx.spawn(async (cx) => {
      const { settings, problems } = await loadSettings("echo-files", DEFAULT_SETTINGS);
      if (this.isClosed || this.treeClosed) return;
      for (const problem of problems) console.warn(`echo-files mod.json settings: ${problem}`);
      this.findEditors(cx, Array.isArray(settings.editors) ? settings.editors : []);
      this.treeRefreshMs = Math.max(1000, duration(settings.refresh.tree, 10000));
      this.syncTreeTimers(cx);
    });
    cx.spawn(async (cx) => {
      while (!this.isClosed && !this.treeClosed) {
        const cmd = await nextCommand();
        if (this.isClosed || this.treeClosed) break;
        if (cmd === "refresh") this.refresh(cx, true);
      }
    });
  }

  stopNativeDockTimer() {
    this.nativeDockTimer?.cancel?.();
    this.nativeDockTimer = null;
  }

  // A closing tab takes its copies of images with it.
  async close() {
    if (this.isClosed) return;
    this.isClosed = true;
    stopScrollThumbs(this);
    clearScrollHover(this.mentionHoverOwner);
    this.stopFileWatch?.();
    this.mentionFadePath = null;
    this.mentionFadeGradients?.clear?.();
    this.treeScroll?.release?.();
    this.treeScroll = null;
    this.linesScroll?.release?.();
    this.linesScroll = null;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.snapshotsTimer?.cancel?.();
    this.snapshotsTimer = null;
    this.stopNativeDockTimer();
    if (this.mode === "snapshots") {
      this.warming = false;
      await Promise.all([
        releaseFileSnapshots(this, { lane: "background" }),
        this.nativePreview?.close?.(),
      ]);
      return;
    }
    if (!checking()) {
      if (this.viewerId && forgetDockSlot(this.viewerId)) flushNativeDock();
      this.clearNativeCommandNotice?.();
    }
    this.fileIconWatch?.cancel?.();
    this.fileIconWatch = null;
    if (this.mode === "viewer") this.pauseViewer();
    if (this.mode === "sidebar") this.pauseTree();
    this.noticeTimer?.cancel?.();
    this.noticeTimer = null;
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyActionTimer?.cancel?.();
    this.copyActionTimer = null;
    this.copyTableTimer?.cancel?.();
    this.copyTableTimer = null;
    this._dockClaimTimer?.cancel?.();
    this._dockClaimTimer = null;
    this.clearLinkVerifySlowTimer();
    this.clearNativePendingTimer?.();
    this.clearLoadingRevealTimer?.();
    this._prevDockSnapTimer?.cancel?.();
    this._prevDockSnapTimer = null;
    if (this.mode === "mentions" && !checking()) this.clearMentionOverlay();
    this.contextMenuMotion?.close();
    this.contextMenuFocus?.release();
    this.contextMenuScroll?.release();
    this.menuFocus?.release();
    this.folderTriggerFocus?.release();
    this.folderTriggerFocus = null;
    this.openInTriggerFocus?.release();
    this.openInTriggerFocus = null;
    this.backFocus?.release();
    this.backFocus = null;
    this.composerFocus?.release();
    this.composerFocus = null;
    this.composerDisclosure?.close();
    this.treeArrival?.clear();
    this.inspectorSurface?.close();
    this.mentionBodyFade?.clear();
    this._selectLive = null;
    this.chooserMotion?.close();
    this.chooserScroll?.release();
    this.chooserScroll = null;
    this.treeClosed = true;
    this.stopTreeRefresh();
    const pendingSnapshots = this.glassInspector
      ? releaseFileSnapshots(this, { lane: "foreground", items: this.foregroundSnapshotItems?.values() })
      : null;
    this.foregroundSnapshotItems?.clear?.();
    this.notebookClosed = true;
    this.notifyViewer = null;
    this.composer = null;
    this.lastComposer = null;
    this.editor?.release();
    this.editor = null;
    this.code?.release();
    this.code = null;
    this.resetNotebook();
    this.resetStructured?.();
    this.resetOpenApps?.();
    const pendingRich = this.resetRich?.();
    const pendingMedia = this.resetMedia?.();
    this.find?.release?.();
    this.find = null;
    this.mentionsClosed = true;
    this.clearMentionSpring?.();
    this.mentionInput?.release?.();
    this.mentionInput = null;
    this.mentionMotion?.close();
    this.findFocus?.release?.();
    this.mdScroll?.release?.();
    this.mdScroll = null;
    this.imageViewport?.close?.();
    this.imageViewport = null;
    const pendingRemote = this.remoteStage?.close?.();
    this.remoteStage = null;
    await Promise.all([pendingSnapshots, this.previewImages?.close(), this.pdf?.close(), this.mermaid?.close(), pendingRich, pendingMedia, pendingRemote]);
  }

  takePendingRefresh() {
    if (!this.glassInspector || !inspectorShown("files") || !shared("echo-files.pending-refresh")) return false;
    setShared("echo-files.pending-refresh", null);
    return true;
  }

  sidebarVisible() {
    return windowVisible() && (!this.glassInspector || inspectorShown("files"));
  }

  pauseTree() {
    cancelInspectorSettlement("files");
    this.stopDefaultEdgeTrack?.();
    this.followTimer?.cancel?.();
    this.followTimer = null;
    this.warmTimer?.cancel?.();
    this.warmTimer = null;
    this.treeTimer?.cancel?.();
    this.treeTimer = null;
    this.treeReadOnShow = true;
  }

  syncTreeTimers(cx) {
    if (this.isClosed || this.treeClosed || checking()) return false;
    if (!this.sidebarVisible()) {
      this.pauseTree();
      return false;
    }
    this.followTimer ??= cx.timer.every(SYNC_MS, c => this.follow(c));
    if (!this.glassInspector) this.warmTimer ??= cx.timer.every(WARM_MS, c => {
      if (this.syncTreeTimers(c)) this.warmTrees(c);
    });
    if (this.treeRefreshMs) this.treeTimer ??= cx.timer.every(this.treeRefreshMs, c => {
      if (this.syncTreeTimers(c)) this.queueRefresh(c);
    });
    return true;
  }

  // Keeps up with the focused pane, tabs closing, and questions left by the menu.
  follow(cx) {
    if (!this.syncTreeTimers(cx)) return;
    const manual = this.takePendingRefresh();
    if (manual || this.treeReadOnShow || this.placeKey() !== this.key || (this.glassInspector && this.treeError
        && this.treeMachine !== "ready" && machineLayout(this.on) === "ready")) {
      // Only a live local watcher has collected dirty paths during sleep.
      const batched = this.treeReadOnShow && !this.on && Boolean(this.treeSession?.watch);
      this.refresh(cx, manual, batched);
      if ((this.on ?? null) !== this.agentsOn) {
        this.agentsOn = this.on ?? null;
        this.findNewAgents(this.on, cx);
      }
    }
    this.pruneViewers();
    this.syncCompose(cx);
  }

  warmSnapshots(cx, timer = false) {
    const hover = shared("echo.inspector-hover");
    const settled = shared("echo.inspector-settled");
    const key = JSON.stringify([hover?.space ?? hover?.id, hover?.at, settled]);
    if (!timer && key === this.warmKey) return;
    this.warmKey = key;
    warmFileSnapshots(cx);
  }

  prunePaneHeads() {
    const now = Date.now();
    if (now - (this.startedAt ?? now) < HEAD_PRUNE_GRACE_MS) return;
    if (now - (this._lastHeadPruneAt ?? 0) < HEAD_PRUNE_INTERVAL_MS) return;
    this._lastHeadPruneAt = now;
    const machineList = typeof herdr.machines === "function" ? herdr.machines() : null;
    if (!Array.isArray(machineList) || !machineList.length) return;
    const layoutByMachine = new Map();
    for (const m of machineList) layoutByMachine.set(m?.name ?? null, m?.layout);
    const prune = (key, liveIds) => {
      const records = shared(key);
      if (!records || typeof records !== "object") return;
      const ids = Object.keys(records);
      if (!ids.length) return;
      const live = new Set(liveIds());
      let next;
      for (const id of ids) {
        const slash = id.indexOf("/");
        const machine = slash > 0 ? id.slice(0, slash) : null;
        if (layoutByMachine.get(machine) !== "ready" || live.has(id)) continue;
        next ??= { ...records };
        delete next[id];
      }
      if (next) setShared(key, next);
    };
    prune("echo.pane-heads", () => panes().map(p => p.pane));
    prune("echo.inspector-records", () => spaces().map(s => s.id));
  }

  resumeAfterRender(cx) {
    if (this.isClosed || checking() || !windowVisible()) return;
    releaseRetiredPreviews(cx);
    if (this.mode === "snapshots") {
      resumeLinks(cx);
      if (this.warming) this.warmSnapshots(cx);
    } else if (this.mode === "viewer" && this.needsReadOnShow) this.updateViewer(cx);
    else if (this.mode === "sidebar" && (this.treeReadOnShow || !this.followTimer)) this.follow(cx);
  }

  render(cx) {
    if (this.isClosed) return null;
    const visible = windowVisible();
    const viewerVisible = this.mode === "viewer" && this.viewerVisible();
    if (this.mode === "viewer" && !viewerVisible) {
      if (checking()) this.needsReadOnShow = true;
      else {
        this.pauseViewer(cx);
        this.publishHead();
        // A restored file can paint before its pane registry catches up.
        if (!visible) return div();
        const entry = this.viewerEntry();
        const space = spaces().find(s => s.active);
        if (!space || space.id !== (entry?.space ?? this.viewerSpace)) return div();
        const activeTab = space.tabs?.find(t => t.active)?.id;
        if (activeTab && (entry?.tab || entry?.others?.includes(activeTab))) {
          const focus = focused();
          const restoringFocus = entry.tab && entry.pane && !space.tabs.some(t => t.id === entry.tab)
            && focus && !focus.terminal && focus.pane === entry.pane
            && focus.space === space.id && focus.tab === activeTab
            && !panes().some(p => p.pane === entry.pane);
          if (!restoringFocus) return div();
        }
      }
    }
    const sidebarVisible = this.mode === "sidebar" && this.sidebarVisible();
    if (!checking() && this.mode === "sidebar" && !sidebarVisible) this.pauseTree();
    const resumeTree = sidebarVisible && (this.treeReadOnShow || !this.followTimer);
    if (!checking() && visible && cx && (hasRetiredPreviews() || this.mode === "snapshots" || resumeTree ||
        (viewerVisible && this.needsReadOnShow))) afterRender(this, cx, c => this.resumeAfterRender(c));
    if (this.mode === "snapshots" && visible && !checking() && !this.previewSettingsPending) {
      const space = spaces().find(s => s.active);
      const tab = space?.tabs?.find(t => t.active)?.id;
      if (tab && (space.id !== this.dockSpace || tab !== this.dockTab)) {
        cx.spawn(async () => {
          if (this.isClosed || !spaces().some(s => s.active && s.id === space.id &&
              s.tabs?.some(t => t.active && t.id === tab))) return;
          this.dockSpace = space.id;
          this.dockTab = tab;
          this.nativePreview?.handleCommand("dock-flush");
        });
      }
    }
    if (this.mode === "snapshots" || this.mode === "open-file") return null;
    if (this.mode === "menu") return this.menuView();
    if (this.mode === "mentions") return this.mentionsView(cx);
    if (this.mode === "viewer") return this.viewerView(cx);
    if (this.glassInspector && !checking() && sidebarVisible) {
      if (this.treeReadyForSettlement()) settleInspector("files", this.place?.space, true, cx);
      else observeInspectorSettlement("files", this.place?.space);
    }
    return this.sidebarView(cx);
  }
}

Object.assign(
  BetterFiles.prototype,
  readMethods,
  openMethods,
  outsideMethods,
  agentMethods,
  menuMethods,
  treeMethods,
  { ...viewerMethods, syncViewer: BetterFiles.prototype.syncViewer },
  findMethods,
  contextMenuMethods,
  mentionMethods,
  notebookMethods,
  structuredMethods,
  richPreviewMethods,
  mediaPreviewMethods,
  openAppsMethods,
);

export default BetterFiles;
