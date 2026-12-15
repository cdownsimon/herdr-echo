import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, layout, openOverlay, props, setShared, shared, spaces } from "herdr";
import { Graph, location } from "./graph.js";
import { EmptyState } from "./empty-state.js";
import Changes from "./changes/main.js";
import { SOURCE_ROW_HEIGHT, SOURCE_ROW_PITCH } from "./changes/views/sidebar.js";
import { bindMenuConfirm, COMMIT_FIELD_HEIGHT, Menu, MenuDivider, MenuLabel, MenuOption, IconButton, SectionHeader } from "./changes/views/ui.js";
import { icon, menuHeight } from "./menu.js";
import { menuFor } from "./git.js";
import { openDialog } from "./act.js";
import { available, openUpdate } from "./update.js";
import { belowButton, cancelInspectorSettlement, CONTENT_FADE_MS, Crossfade, Disclosure, ENTER_MS, EXIT_MS, findLayoutNode, focusHalo, heightMotion,
  inspectorShown, knownFolder, machineLayout, MISSING_FOLDER, observeInspectorSettlement, OverlayMotion, safeZoom, settleInspector, snapshotSkeleton } from "./hig-ui.js";
import { acquireSourceSnapshots, GRAPH_PAGE, releaseSourceSnapshots, selectSourceSnapshots, SOURCE_REVISION, SOURCE_SCOPE, sourcePlace, sourceSnapshots } from "./source-snapshots.js";

const SCOPES = { all: "All Branches", current: "Current", remotes: "Remotes" };
const BODY_HEADER = 64, COMPACT_HEADER = 30;
const GRAPH_HEADER = 30;
const COMMIT_PLACEHOLDER_HEIGHT = 104;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export class SourceControl extends Graph {
  init(cx) {
    this.inlineDetails = true;
    bindMenuConfirm(cx);
    this.atomicInspector = true;
    this.preferenceKey = `echo-git.sections:${shared("layout") ?? "default"}`;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(this.preferenceKey)) ?? {}; }
    catch { saved = {}; }
    this.openSections = { graph: saved.graph !== false };
    this.split = Number.isFinite(saved.split) ? clamp(saved.split, 0.2, 0.75) : null;
    this.scopeMode = Object.hasOwn(SCOPES, saved.scope) ? saved.scope : "all";
    this.measurements = { commit: COMMIT_PLACEHOLDER_HEIGHT, list: 164 };
    this.repositoryMeasurements = new Map();
    this.graphDisclosure = new Disclosure();
    this.graphArrival = new Crossfade();
    this.arrival = new Crossfade();
    this.moreOpen = this.scopeOpen = false;
    this.moreMotion = new OverlayMotion();
    this.scopeMotion = new OverlayMotion();
    this.moreFocus = cx.focus_handle();
    this.scopeFocus = cx.focus_handle();
    this.moreTriggerFocus = cx.focus_handle();
    this.scopeTriggerFocus = cx.focus_handle();
    this.changesPlaceholderFocus = cx.focus_handle();
    this.graphToggleFocus = cx.focus_handle();
    super.init(cx);
    this.buttonFocus.set("sc-back", cx.focus_handle());
    this.buttonFocus.set("sc-repos", cx.focus_handle());
    this.buttonFocus.set("sc-branch", cx.focus_handle());
    this.all = this.remotes = this.scopeMode !== "current";
    this.remoteOnly = this.scopeMode === "remotes";
    if (!checking() && shared(SOURCE_SCOPE) !== this.scopeMode) setShared(SOURCE_SCOPE, this.scopeMode);

    this.changes = new Changes();
    this.changes.refreshInspector = (cx, force = true) => this.selectSource(cx, force);
    this.changes.scale = () => this.unit();
    this.changes.commitBranch = () => this.current ?? this.head?.slice(0, 8);
    this.changes.sourceOverride = () => ({ cwd: this.sourceUnit?.working?.root, on: this.on });
    this.changes.actionContext = () => this.ctx?.root === this.changes.root && this.ctx?.on === this.changes.on ? this.ctx : null;
    this.changes.revealSection = (section, cx) => {
      if (section === "graph") { this.openSections.graph = true; this.save(); }
      else this.changes.collapsed.delete("unstaged");
      cx.notify();
    };
    this.changes.init({ ...props(), mode: "sidebar", embedded: true }, cx);
    acquireSourceSnapshots(this, "foreground");
    this.selectSource(cx);
  }

  pauseSourcePolling() {
    cancelInspectorSettlement("source-control");
    this.sourcePollTimer?.cancel?.();
    this.sourcePollTimer = null;
    this.changes.pausePolling();
  }

  close(cx) {
    if (this.closed) return;
    super.close(cx);
    this.pauseSourcePolling();
    this.draftResetTimer?.cancel?.();
    this.draftResetTimer = null;
    releaseSourceSnapshots(this, {
      lane: "foreground",
      items: this.snapshotRequests?.values(),
      foregroundJob: this.foregroundRequest ?? null,
    });
    this.snapshotRequests?.clear?.();
    this.foregroundRequest = null;
    this.moreMotion?.close?.();
    this.scopeMotion?.close?.();
    this.splitDrag = null;
    this.graphDisclosure?.close?.();
    this.graphArrival?.clear?.();
    this.arrival?.clear?.();
    this.moreFocus?.release?.();
    this.moreFocus = null;
    this.scopeFocus?.release?.();
    this.scopeFocus = null;
    this.moreTriggerFocus?.release?.();
    this.moreTriggerFocus = null;
    this.scopeTriggerFocus?.release?.();
    this.scopeTriggerFocus = null;
    this.changesPlaceholderFocus?.release?.();
    this.changesPlaceholderFocus = null;
    this.graphToggleFocus?.release?.();
    this.graphToggleFocus = null;
    this.changes?.close?.(cx);
  }

  save() {
    localStorage.setItem(this.preferenceKey, JSON.stringify({
      ...this.openSections, split: this.split, scope: this.scopeMode,
    }));
  }

  setGraphScope(scope, cx) {
    if (this.closed) return;
    const all = scope !== "current", remoteOnly = scope === "remotes";
    if (this.all === all && this.remotes === all && Boolean(this.remoteOnly) === remoteOnly) return;
    this.scopeMode = scope;
    this.all = this.remotes = all;
    this.remoteOnly = remoteOnly;
    this.limit = GRAPH_PAGE;
    this.edges.offset = 0;
    if (shared(SOURCE_SCOPE) !== scope) setShared(SOURCE_SCOPE, scope);
    this.refresh(cx);
    this.save();
    cx.notify();
  }

  scopeMenu(t) {
    return Menu({
      id: "sc-scope", open: this.scopeOpen, focus: this.scopeFocus, triggerFocus: this.scopeTriggerFocus, width: 170,
      navigation: this.scopeNavigation ??= { at: -1 },
      motion: this.scopeMotion ??= new OverlayMotion(),
      onOpenChange: (open, cx) => { if (!this.closed) { this.scopeOpen = open; cx.notify(); } },
      trigger: h_flex().id("sc-scope-trigger").h(24).px(8).gap(5).items_center().rounded(12)
        .when(Boolean(this.scopeTriggerFocus), el => el.track_focus(this.scopeTriggerFocus))
        .role("button").accessibility_label("Graph scope").tooltip("Graph scope").bg(t.raised)
        .cursor_pointer().hover(el => el.bg(t.hover)).child(SCOPES[this.scopeMode])
        .child(svg("mods/echo-git/changes/icons/chevron-down.svg").size(10)),
      children: Object.entries(SCOPES).map(([id, label]) => MenuOption({
        id: `scope-${id}`, label, icon: `mods/echo-icons/ui/${({ all: "layers", current: "git-branch", remotes: "server" })[id]}.svg`, selected: id === this.scopeMode,
        onClick: cx => { if (!this.closed) { this.setGraphScope(id, cx); cx.notify(); } },
      })),
    });
  }

  moreMenu(tabbed = this.tabbedInspector()) {
    const hasRepo = ["ready", "empty"].includes(this.state);
    const option = (id, label, icon, selected, action, disabled = false) => MenuOption({
      id, label, icon, selected, disabled, onClick: cx => { if (!this.closed) { action(cx); cx.notify(); } },
    });
    const changes = this.changes;
    return Menu({
      id: "sc-more", open: this.moreOpen, focus: this.moreFocus, triggerFocus: this.moreTriggerFocus, width: 205,
      navigation: this.moreNavigation ??= { at: -1 },
      motion: this.moreMotion ??= new OverlayMotion(),
      onOpenChange: (open, cx) => { if (!this.closed) { this.moreOpen = open; cx.notify(); } },
      trigger: IconButton({ id: "sc-more-trigger", label: "More Actions", icon: "more", size: tabbed ? 24 : undefined })
        .when(Boolean(this.moreTriggerFocus), el => el.track_focus(this.moreTriggerFocus)),
      children: [
        MenuLabel("Diff Layout"),
        option("sc-inline", "Inline", "diff-inline", changes.diffLayout === "inline", cx => changes.setDiffLayout("inline", cx), !hasRepo),
        option("sc-split", "Side by Side", "diff-split", changes.diffLayout === "split", cx => changes.setDiffLayout("split", cx), !hasRepo),
        MenuDivider(), MenuLabel("Changes View"),
        option("sc-tree", "Tree", "tree", changes.view === "tree", cx => changes.setView("tree", cx), !hasRepo),
        option("sc-flat", "Flat", "flat", changes.view === "flat", cx => changes.setView("flat", cx), !hasRepo),
        MenuDivider(),
        option("sc-settings", "Graph Settings", "mods/echo-icons/ui/settings.svg", false, () => this.openSettings()),
        ...(hasRepo && this.remoteNames.length ? [option("sc-fetch", "Fetch", "refresh", false, cx => this.fetch(cx))] : []),
        ...(this.state === "workspace" ? [option("sc-fetch-all", "Fetch All Repositories", "sync", false, cx => this.fetchEvery(cx))] : []),
        ...(available() ? [option("sc-update", "Update Graph", "mods/echo-icons/ui/layers.svg", false, () => openUpdate())] : []),
      ],
    });
  }

  branchKeyboardAnchor() {
    const viewport = typeof window !== "undefined" ? window.viewport_size?.() : null;
    if (!viewport) return "pointer";
    const scale = safeZoom();
    const root = layout();
    const padding = root?.padding ?? 4;
    const gap = findLayoutNode(root, "work")?.gap ?? root?.gap ?? 4;
    const toolbarH = findLayoutNode(root, "toolbar")?.size?.px ?? 30;
    const inspW = findLayoutNode(root, "inspector")?.size?.px ?? 352;
    const tabbed = this.tabbedInspector();
    const contextGap = tabbed ? 6 : 8;
    const leadingButtons = this.opened ? 2 * (24 + contextGap) : 0;
    const x = Math.max(
      padding,
      Math.min(viewport.width / scale - padding - 250, viewport.width / scale - padding - inspW + 12 + leadingButtons),
    );
    const pillBottom = tabbed ? 40 + (COMPACT_HEADER + 24) / 2 : 36 + (BODY_HEADER - 36 + 24) / 2;
    const y = padding + toolbarH + gap + pillBottom + 4;
    return { x, y };
  }

  branchMenu(keyboard = false) {
    if (this.closed || !this.ctx?.current || this.key() !== this.context) return;
    const target = { kind: "branch", name: this.ctx.current };
    const at = (!keyboard && this.branchAnchor) || this.branchKeyboardAnchor();
    this.branchAnchor = null;
    openOverlay({ mod: "echo-git", kind: "popup", frame: "none", at,
      width: 250, height: menuHeight(menuFor(target, this.ctx)), props: { role: "menu", target, ctx: this.ctx } });
  }

  sourceHeader(t) {
    const hasRepo = ["ready", "empty"].includes(this.state);
    const status = hasRepo ? this.tracking : null;
    const sync = Boolean(hasRepo && this.ctx?.current && status?.upstream && !status.gone && this.remoteNames.length);
    const where = hasRepo ? this.current ?? (this.head ? `Detached at ${this.head.slice(0, 8)}` : null) : null;
    const pendingFolder = this.state === "loading" ? this.cwd?.split(/[\\/]/).filter(Boolean).at(-1) : null;
    const tabbed = this.tabbedInspector();
    const context = h_flex().min_w(0).overflow_hidden().gap(tabbed ? 6 : 8).items_center().text_size(11).text_color(t.muted)
      .when(Boolean(this.opened), el => el
        .child(this.iconButton("sc-back", "back", null, false, (_e, cx) => this.back(cx), t))
        .child(this.iconButton("sc-repos", "folder", null, this.picking, (_e, cx) => this.togglePicker(cx), t)))
      .when(Boolean(where), el => {
        const onBranch = Boolean(this.current);
        const branchFocus = onBranch ? this.buttonFocus?.get("sc-branch") : null;
        const pill = h_flex().id("sc-branch").h(24).px(onBranch ? 5 : 7).gap(5).min_w(0).max_w("100%").overflow_hidden().items_center()
          .bg(t.raised)
          .child(svg(icon(onBranch ? "branch" : "commit")).size(12).flex_none())
          .child(div().min_w(0).truncate().child(where));
        if (!onBranch) return el.child(pill.rounded(12).tooltip(where));
        return el.child(focusHalo(pill
          .when(Boolean(branchFocus), b => b.track_focus(branchFocus))
          .tab_stop(true).role("button").accessibility_label("Branch Actions").tooltip("Branch Actions")
          .cursor_pointer().hover(style => style.bg(t.hover))
          .on_mouse_down("left", (event) => {
            if (!this.closed) this.branchAnchor = belowButton(event, false, 250);
          })
          .on_key_down((event, cx) => {
            const key = event.keystroke ?? event.key;
            if (event.is_held || (key !== "enter" && key !== "space")) return;
            cx.stop_propagation();
            this.branchMenu(true);
          })
          .on_click(() => this.branchMenu(false)), t, 12));
      })
      .when(Boolean(status?.upstream && !status.gone), el => el.child(div().flex_none()
        .tooltip(`${status.ahead} ahead, ${status.behind} behind`).child(`↑${status.ahead}  ↓${status.behind}`)))
      .when(Boolean(pendingFolder && !where), el => el.child(div().truncate().tooltip(this.cwd).child(pendingFolder)));
    const actions = row => row
      .child(IconButton({ id: "sc-sync", icon: "sync", label: "Sync Changes", disabled: !sync, size: tabbed ? 24 : undefined,
        onClick: () => { if (!this.closed && sync && this.key() === this.context)
          openDialog({ type: "sync", upstream: status.upstream }, this.ctx); } }))
      .child(IconButton({ id: "sc-refresh", icon: "refresh", label: "Refresh", size: tabbed ? 24 : undefined,
        onClick: cx => this.refreshSource(cx) }))
      .child(this.moreMenu(tabbed));
    if (tabbed) return h_flex().id("sc-header").w_full().min_w(0).overflow_hidden().h(COMPACT_HEADER)
      .flex_none().px(12).gap(6).items_center()
      .child(context.flex_1()).child(actions(h_flex().flex_none().gap(2).items_center()));
    const hasContext = Boolean(where || this.opened || pendingFolder);
    return v_flex().id("sc-header").w_full().min_w(0).h(hasContext ? BODY_HEADER : 36).flex_none().px(12)
      .child(actions(h_flex().h(36).gap(4).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().child("Source Control"))))
      .when(hasContext, el => el.child(context.w_full().h(28)));
  }

  tabbedInspector() {
    return this.glassInspector && Boolean(findLayoutNode(layout(), "inspector-body"));
  }

  headerHeight() {
    return this.tabbedInspector() ? COMPACT_HEADER : BODY_HEADER;
  }

  availableHeight() {
    return Math.max(0, (this.height ?? 800) - this.headerHeight() - GRAPH_HEADER);
  }

  changesHeight() {
    const room = this.availableHeight();
    if (this.collapsedGroupCount) return Math.min(room, this.measurements.commit + this.collapsedGroupCount * 26);
    if (!this.openSections.graph) return room;
    const maximum = Math.min(room, Math.max(this.measurements.commit + 26, room * (this.split ?? 0.45)));
    if (this.split !== null) return maximum;
    return Math.min(this.measurements.commit + this.measurements.list, maximum);
  }

  measureRepository(scope, groups) {
    if (this.measureScope === scope) return;
    this.measureScope = scope;
    if (!this.repositoryMeasurements.has(scope)) {
      // An unvisited warm repository has data before it has a measured
      // viewport. Seed it from the rows already available for its first page.
      let list = 6;
      let previousOpen = false;
      for (const { scope, files } of groups) {
        const open = !this.changes.collapsed.has(scope);
        const count = open ? Math.min(35, this.changes.groupRows(scope, files).length) : 0;
        list += (previousOpen ? 8 : 0) + 26 + count * SOURCE_ROW_PITCH + (open && !count ? SOURCE_ROW_HEIGHT : 0);
        previousOpen = open;
      }
      this.repositoryMeasurements.set(scope, { commit: 79, list });
    }
    const measurements = this.repositoryMeasurements.get(scope);
    this.measurements = measurements;
    this.changes.measureChanges = (key, size, cx) => {
      if (this.measurements !== measurements) return;
      const measured = Math.ceil(size);
      if (measurements[key] === measured) return;
      const before = this.changesHeight();
      measurements[key] = measured;
      if (this.changesHeight() !== before) cx.notify();
    };
  }

  moveDrag(event, cx) {
    if (this.closed) return;
    if (!this.splitDrag) return super.moveDrag(event, cx);
    const room = this.availableHeight();
    if (!room) return;
    const { from, y } = this.splitDrag;
    this.split = clamp((from + (event.position.y - y) / this.unit()) / room, 0.2, 0.75);
    cx.notify();
  }

  endDrag(cx) {
    if (this.closed) return;
    if (!this.splitDrag) return super.endDrag(cx);
    this.splitDrag = null;
    this.save();
    cx.notify();
  }

  startSplit(event, cx) {
    if (this.closed) return;
    cx.stop_propagation();
    if (event.click_count >= 2) { this.split = null; this.save(); }
    else this.splitDrag = { from: this.changesHeight(), y: event.position.y };
    cx.notify();
  }

  refreshSource(cx) {
    if (this.closed) return;
    this.refresh(cx);
  }

  refresh(cx) { this.selectSource(cx, true); }

  watchVisible() { return this.changes.pollVisible(); }

  scheduleRenderRefresh(cx, full = false) {
    if (checking()) return;
    if (!this.changes.pollVisible()) {
      this.refreshOnShow ||= full;
      return;
    }
    super.scheduleRenderRefresh(cx, full);
  }

  key() {
    const { cwd, on } = location(this.folder);
    return JSON.stringify({ cwd: knownFolder(cwd, on), on });
  }

  selectSource(cx, refresh = false, painting = false) {
    if (this.closed || checking()) return;
    if (!this.changes.pollVisible()) {
      this.pauseSourcePolling();
      this.refreshOnShow ||= refresh;
      return;
    }
    if (!this.sourcePollTimer || !this.changes.followTimer) {
      // Graph's afterRender callback also calls selectSource, coalescing both wake-ups.
      if (painting) this.scheduleRenderRefresh(cx);
      else {
        this.changes.syncPollTimers(cx);
        this.sourcePollTimer ??= cx.timer.every(1000, c => {
          this.selectSource(c);
          this.refreshWatchedRepos(c);
        });
      }
    }
    refresh ||= this.refreshOnShow || this.renderFullRefresh;
    if (!painting) this.refreshOnShow = this.renderFullRefresh = false;
    const space = spaces().find(item => item.active);
    const context = this.key();
    if (context !== this.context || space?.id !== this.sourceSpace) {
      // Two spaces can share a repository but their editor and selections are
      // independent. The repository unit itself survives both visits.
      this.context = context;
      this.sourceSpace = space?.id;
      this.sourceKey = null;
      this.sourceUnit = null;
      this.reset();
    }
    const item = sourcePlace(space, { folder: this.folder, opened: this.opened, scope: this.scopeMode, limit: this.limit });
    if (item.key !== this.sourceKey) {
      this.snapshotRequests?.clear();
      const { workspace, statuses, opened } = this;
      this.sourceKey = item.key;
      this.sourceUnit = null;
      this.reset(true);
      Object.assign(this, {
        workspace, statuses, opened, cwd: item.cwd, on: item.on, limit: item.limit,
        ...(workspace?.root === item.cwd && !opened ? { state: "workspace" } : {}),
      });
      this.adoptWorking(null, cx);
    }
    const resolvedKey = sourceSnapshots.keyOf(item);
    selectSourceSnapshots(this, item);
    sourceSnapshots.select(resolvedKey);
    const machine = machineLayout(item.on);
    const reconnected = machine === "ready" && this.sourceMachine !== "ready";
    this.sourceMachine = machine;
    const unit = sourceSnapshots.get(item.key) ?? sourceSnapshots.get(resolvedKey) ?? sourceSnapshots.partial(resolvedKey) ?? sourceSnapshots.partial(item.key);
    const record = sourceSnapshots.records.get(resolvedKey);
    if (unit && (unit !== this.sourceUnit || (unit.state === "norepo" && record !== this.sourceRecord))) {
      // Scanning or retiring a workspace can change native watches.
      if (painting && ((unit.state === "norepo" && !this.opened) || unit.error === MISSING_FOLDER)) {
        this.scheduleRenderRefresh(cx, refresh);
        return;
      }
      this.adoptSource(unit, item, cx);
    }
    this.sourceRecord = record;
    const pendingKey = "echo-git.pending-commands";
    const pending = shared(pendingKey);
    if (pending?.length && inspectorShown("source-control")) {
      if (painting) this.scheduleRenderRefresh(cx);
      else {
        setShared(pendingKey, null);
        for (const cmd of pending) {
          if (cmd === "refresh") refresh = true;
          else this.changes.command(cmd, cx);
        }
      }
    }
    if (!item.cwd) this.state = "nofolder";
    else {
      if (!item.on) (this.snapshotRequests ??= new Map()).set(item.key, item);
      const missingWatch = Boolean(unit && !unit.partial && !unit.on && !item.on
        && unit.state !== "norepo" && unit.state !== "error"
        && !sourceSnapshots.watches.has(item.key) && !sourceSnapshots.watches.has(resolvedKey));
      // Use the snapshot clock across sleeps, including attempts that failed to publish.
      const remoteDue = item.on && unit?.working && !sourceSnapshots.foreground &&
        Date.now() - Math.max(record?.at ?? 0, sourceSnapshots.attempted.get(resolvedKey) ?? 0) >= this.changes.statusPollMs;
      const changed = shared("echo-git.changed");
      const reload = this.changes.pendingReload();
      const revised = changed !== this.changes.graphChange || Boolean(reload);
      refresh ||= this.deferredRefresh === resolvedKey;
      if (refresh || revised || remoteDue || !unit || (reconnected && unit.state === "error") || sourceSnapshots.due(item)
          || (unit.graph?.hasMore && unit.graph.limit < item.limit) || missingWatch) {
        if (!unit) settleInspector("source-control", this.sourceSpace, false);
        if (this.closed) return;
        (this.snapshotRequests ??= new Map()).set(item.key, item);
        if (painting) { this.scheduleRenderRefresh(cx, refresh || reconnected); return; }
        // The shared runner can only check window visibility. Drain later work here
        // on a visible poll or wake, leaving the revision unacknowledged until then.
        if (this.changes.glassInspector && sourceSnapshots.foreground) {
          this.foregroundRequest = sourceSnapshots.foreground;
          if (refresh || revised) this.deferredRefresh = resolvedKey;
          return;
        }
        if (this.deferredRefresh === resolvedKey) this.deferredRefresh = null;
        this.changes.graphChange = changed;
        if (reload) this.changes.reload = reload.at;
        sourceSnapshots.request(item, cx, refresh || revised);
        if (sourceSnapshots.foreground) this.foregroundRequest = sourceSnapshots.foreground;
      }
    }
  }

  adoptWorking(working, cx) {
    if (this.closed) return;
    const changes = this.changes;
    const context = working ? JSON.stringify({ cwd: working.root, on: working.on }) : null;
    if (context !== changes.context) {
      const input = changes.input;
      const hasDraft = Boolean(changes.message || input?.value());
      changes.startNewContext(context, false);
      changes.typing = false;
      if (hasDraft && !changes.resettingDraft) {
        changes.commitFieldHeight = changes.commitFieldSingleLineHeight ?? COMMIT_FIELD_HEIGHT;
        changes.commitFieldShrinks = false;
        changes.resettingDraft = true;
        // Warm switches can detach and adopt in the same render. Clear the
        // one outgoing editor between frames, regardless of the final target.
        this.draftResetTimer?.cancel?.();
        this.draftResetTimer = cx.timer.after(0, c => {
          this.draftResetTimer = null;
          if (this.closed) return;
          if (changes.input === input) input?.set_value("");
          changes.resettingDraft = false;
          c.notify();
        });
      }
    }
    if (!working) return;
    changes.storeStatus(working.root, working.on, working);
    changes.branch = working.branch;
    changes.repo = working.repo;
  }

  adoptSource(unit, item, cx) {
    if (this.closed) return;
    if (item && this.sourceKey === item.key) {
      selectSourceSnapshots(this, item);
      sourceSnapshots.select(sourceSnapshots.keyOf(item));
    }
    this.sourceUnit = unit;
    this.adoptWorking(unit.working, cx);
    if (!unit.graph && !unit.working) {
      const preserveWorkspace = unit.state === "norepo" && !this.opened
        && (this.state === "workspace" || this.workspace?.root === unit.cwd);
      if (unit.state === "norepo" && !this.opened) {
        const current = () => !this.closed && this.sourceKey === item.key && this.sourceUnit === unit;
        cx.spawn(async c => {
          try { await this.scan(unit.cwd, unit.on, () => !current(), c, false); }
          catch (error) {
            if (current()) Object.assign(this, { state: "error", error: String(error?.message ?? error) });
          } finally { if (current()) c.notify(); }
        });
      }
      if (unit.error === MISSING_FOLDER) {
        const { opened, workspace, statuses, limit } = this;
        this.reset(Boolean(opened));
        if (opened) Object.assign(this, { opened, workspace, statuses });
        this.limit = limit;
      }
      Object.assign(this, {
        state: preserveWorkspace ? "workspace" : unit.state,
        cwd: unit.cwd, on: unit.on,
        error: preserveWorkspace ? null : unit.error,
      });
      return;
    }
    if (unit.graph) {
      if (!this.opened && this.workspace) {
        this.workspace = null;
        this.watchRepos([], cx);
      }
      Object.assign(this, unit.graph, { limit: Math.max(item.limit, unit.graph.limit),
        files: (unit.working?.files ?? []).map(file => ({ ...file, untracked: file.fresh })) });
      this.build();
    } else {
      Object.assign(this, { state: "loading", root: unit.root, current: unit.working.branch });
    }
  }

  render(cx) {
    if (this.closed) return null;
    shared(SOURCE_REVISION);
    this.selectSource(cx, false, true);
    if (!checking()) {
      if (this.state === "loading" || this.sourceUnit?.partial) observeInspectorSettlement("source-control", this.sourceSpace);
      else settleInspector("source-control", this.sourceSpace, true, cx);
    }
    return super.render(cx);
  }

  graphBody(t, mono, ready, scope) {
    const loaded = Boolean(this.sourceUnit?.graph);
    const content = v_flex().size_full().min_h(0)
      .child(!loaded ? snapshotSkeleton("sc-graph-placeholder", t, 16, this.rowH())
        : ready ? this.list(t, mono) : EmptyState({
          id: "sc-no-commits", title: "No Commits", body: "Your first commit will appear here.",
          symbol: "mods/echo-git/icons/commit.svg",
        }));
    // The initial snapshot publishes both sections together. Only a later
    // empty/content change within that snapshot scope fades the Graph body.
    return this.graphArrival.render("sc-graph-arrival", ready, content, null,
      { scope: JSON.stringify([scope, loaded]), duration: CONTENT_FADE_MS }).min_h(0);
  }

  repositoryState() {
    const folder = this.cwd, space = spaces().find(space => space.active);
    const refresh = { id: "sc-empty-refresh", label: "Refresh", onClick: cx => this.refreshSource(cx) };
    if (this.state === "norepo") return EmptyState({
      id: "sc-no-repository", title: "No Repository", folder,
      body: folder === knownFolder(space?.folder, this.on) ? "This space's folder isn't in a Git repository." : "This folder isn't in a Git repository.",
      actions: [
        { id: "sc-initialize", label: "Initialize Repository", primary: true, onClick: () => {
          if (this.closed || this.state !== "norepo" || this.context !== this.key() || !folder || !space?.id) return;
          if (!spaces().some(active => active.active && active.id === space.id)) return;
          openDialog({ type: "init" }, { root: folder, on: this.on, space: space.id });
        } },
        refresh,
      ],
    });
    if (this.state === "error") return this.readError(folder, this.error);
    if (this.state === "nofolder") return EmptyState({
      id: "sc-no-folder", title: "No Folder", body: "Open a space with a folder to see its source control.",
    });
    return null;
  }

  readError(folder, detail) {
    return EmptyState({
      id: "sc-unavailable", title: "Can't Read Repository", folder, caution: true,
      body: detail === MISSING_FOLDER ? MISSING_FOLDER : "Herdr couldn’t read this repository.",
      detail: detail === MISSING_FOLDER ? undefined : String(detail),
      actions: [{ id: "sc-try-again", label: "Try Again", primary: true, onClick: cx => this.refreshSource(cx) }],
    });
  }

  renderContents(surface, t, mono, ready, cx) {
    const reveal = shared("echo-git.reveal-changes");
    if (reveal && reveal !== this.reveal) {
      this.reveal = reveal;
      this.changes.collapsed.delete("unstaged");
    }
    surface.child(this.sourceHeader(t));
    const graphOpen = this.openSections.graph;
    if (!graphOpen && this.detailHover) this.clearDetailHover();
    if (this.state === "workspace") return surface.child(this.workspaceList(t));
    const scope = JSON.stringify([this.sourceSpace, this.cwd, this.on]);
    const body = v_flex().flex_1().min_h(0).overflow_hidden();
    const kind = ["loading", "ready", "empty"].includes(this.state) || ready ? "sections" : this.state;
    const finish = () => surface.child(this.arrival.render("sc-arrival", kind, body, null,
      { scope, duration: CONTENT_FADE_MS }).flex_1().min_h(0));
    if (this.state !== "loading" && !ready && this.state !== "empty") {
      const state = this.repositoryState();
      if (state) body.child(state);
      return finish();
    }
    if (this.workspace && this.opened) {
      this.pickerDisclosure ??= new Disclosure();
      const height = this.picking ? Math.min(this.repoRows(t).height, 260) : 0;
      surface.child(this.pickerDisclosure.render(
        "sc-picker-disclosure",
        height,
        () => div().size_full().child(this.picker(t)),
        JSON.stringify([this.context, this.workspace?.root, this.opened]),
      ));
    }
    this.changes.roundedBottom = false;
    const matching = Boolean(this.sourceUnit?.working);
    const groups = matching ? this.changes.workingGroups() : [];
    this.measureRepository(scope, groups);
    const changesOpen = matching ? groups.some(({ scope }) => !this.changes.collapsed.has(scope))
      : !this.changes.collapsed.has("unstaged");
    const splitSections = graphOpen && changesOpen;
    this.collapsedGroupCount = changesOpen ? 0 : Math.max(1, groups.length);
    const changesHeight = this.changesHeight();
    const previous = this.sectionSizes;
    this.sectionSizes = { scope, height: changesHeight };
    const resizing = previous?.scope === scope && !this.splitDrag;
    const growing = changesHeight >= previous?.height;
    body.child(heightMotion(v_flex().id("sc-changes-section").w_full().min_w(0).overflow_hidden().min_h(0)
      .h(changesHeight).flex_none(), resizing ? (growing ? ENTER_MS : EXIT_MS) : 0, !growing)
      .when(matching, el => el.child(this.changes.renderChanges(groups, !changesOpen, t, cx)))
      .when(!matching, el => el
        .child(div().h(COMMIT_PLACEHOLDER_HEIGHT).flex_none().px(12).pt(6)
          .child(snapshotSkeleton("sc-commit-placeholder", t, 2, 30).h_full()))
        .child(SectionHeader({ id: "sc-changes-placeholder-toggle", label: "Changes", count: "–", open: changesOpen,
          focus: this.changesPlaceholderFocus,
          onToggle: cx => { if (this.closed) return; if (!this.changes.collapsed.delete("unstaged")) this.changes.collapsed.add("unstaged"); cx.notify(); } }))
        .when(changesOpen, panel => panel.child(snapshotSkeleton("sc-changes-placeholder", t, 10, 24)))));
    body.child(v_flex().id("sc-graph-section").w_full().min_w(0).overflow_hidden().flex_1().min_h(0)
      .child(SectionHeader({ id: "sc-graph-toggle", label: "Graph", open: graphOpen,
        count: this.sourceUnit?.graph ? this.base.length + (this.hasMore ? "+" : "") : "–", height: GRAPH_HEADER, action: this.scopeMenu(t),
        countContext: scope, focus: this.graphToggleFocus,
        onToggle: cx => { if (this.closed) return; this.openSections.graph = !graphOpen; this.save(); cx.notify(); },
        onGrip: splitSections ? (e, cx) => this.startSplit(e, cx) : null }))
      .child(this.graphDisclosure.render("sc-graph-body",
        graphOpen ? Math.max(1, this.availableHeight() - changesHeight) : 0,
        () => this.graphBody(t, mono, ready, scope), scope, Boolean(this.splitDrag))));
    return finish();
  }
}
