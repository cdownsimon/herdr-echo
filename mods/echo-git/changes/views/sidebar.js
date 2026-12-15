import { Crossfade, ENTER_MS, errorPill, EXIT_MS, focusHalo, glassSurface, heightMotion, inspectorScrollbarPhase, isScrollThumbActive, OverlayMotion, palette, pillScrollbar, radius, RefreshRows, scrollBottomInset, scrollCornerInset, scrollSideInset, scrollThumbWidth, scrollTopInset, setScrollbarHover, ScrollEdges, stopScrollThumbs, trackScrollThumb } from "../../hig-ui.js";
// Modified for cdownsimon/herdr-echo; local changes are documented in AGENTS.md.
// The sidebar: its tabs, options menu, file groups and commit views.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { shared, setShared } from "herdr";
import { openDialog } from "../../act.js";
import { isLight } from "../file-icons.js";
import { fileTree, timeAgo } from "../git/model.js";
import { NOT_A_REPOSITORY } from "../git/repository.js";
import {
  TEXT,
  SPIN_MS,
  codeFont,
  FileIcon,
  Chevron,
  InspectorFrame,
  InspectorHeader,
  IconButton,
  TextButton,
  GroupHeader,
  SectionHeader,
  Row,
  DiffStat,
  FILE_STATUS_WIDTH,
  FileRowStats,
  SOURCE_ROW_MARGIN,
  StatusLetter,
  Message,
  Menu,
  MenuLabel,
  MenuDivider,
  MenuOption,
  COMMIT_FIELD_HEIGHT,
  TextBox,
  SplitButton,
  SplitTrigger,
} from "./ui.js";
import { glassMaterial } from "../material.js";

const VIEWS = [
  { id: "flat", label: "Flat", icon: "flat" },
  { id: "tree", label: "Tree", icon: "tree" },
];
const LAYOUTS = [
  { id: "inline", label: "Inline", icon: "diff-inline" },
  { id: "split", label: "Side by Side", icon: "diff-split" },
];
const ROWS_PER_PAGE = 40;
export const SOURCE_ROW_HEIGHT = 24;
const SOURCE_ROW_INSET = 1;
export const SOURCE_ROW_PITCH = SOURCE_ROW_HEIGHT + 2 * SOURCE_ROW_INSET;
const rowAppearance = (t = palette()) => ({
  t, selection: shared("echo-git.selection"), light: isLight(t.background),
});

function noRepository() {
  const t = palette();
  return v_flex().id("changes-no-repository").flex_1().min_h(0).min_w(0)
    .items_center().justify_center().gap(10).px(16).pb(40)
    .child(div().size(46).flex_none().rounded(23).bg(glassMaterial(t).track)
      .flex().items_center().justify_center().child(svg("mods/echo-files/icons/folder.svg").size(22).text_color(t.muted)))
    .child(div().text_center().text_size(13).font_semibold().text_color(t.foreground).child(NOT_A_REPOSITORY));
}

export const sidebarMethods = {
  // ── Preferences ───────────────────────────────────────────────────────────

  setTab(tab, cx) {
    if (this.isClosed) return;
    this.tab = tab;
    localStorage.setItem("echo-git.tab", tab);
    if (tab === "commit") this.loadCommits(cx);
    cx.notify();
  },

  setView(view, cx) {
    if (this.isClosed) return;
    this.view = view;
    this.rowPages = {};
    localStorage.setItem("echo-git.view", view);
    cx.notify();
  },

  toggleGroup(scope, cx) {
    if (this.isClosed) return;
    if (!this.collapsed.delete(scope)) this.collapsed.add(scope);
    localStorage.setItem(this.groupPreferenceKey ?? "echo-git.collapsed", JSON.stringify([...this.collapsed]));
    cx.notify();
  },

  setDiffLayout(style, cx) {
    if (this.isClosed) return;
    this.diffLayout = style;
    localStorage.setItem("echo-git.diff-layout", style);
    setShared("echo-git.diff-layout", style);
    cx.notify();
  },

  // ── Sidebar ───────────────────────────────────────────────────────────────

  render(cx) {
    if (this.isClosed) return null;
    if (this.mode === "panel-key") return div();
    if (this.mode === "pane-header") return this.renderPaneHeader();
    if (this.mode === "diff") return this.renderDiff(cx);
    const switching = this.context !== this.contextKey();
    const t = palette();
    const frame = InspectorFrame({ id: "echo-git", bordered: this.bordered, glass: this.glassInspector }, t);
    const contents = root => root
      .child(this.renderHeader(!switching && this.root && !this.error))
      .child(
        switching ? Message("Reading folder…")
          : !this.root && this.error === NOT_A_REPOSITORY ? noRepository()
          : this.tab === "commit" ? (this.selectedCommit ? this.renderCommit(cx) : this.renderHistory(cx))
          : this.renderChanges(undefined, false, t, cx),
      );
    return this.glassInspector
      ? glassSurface(frame, t, radius, "fill", contents) : contents(frame);
  },

  renderHeader(showCounts) {
    return InspectorHeader()
      .child(
        div().flex_1().min_w(0).font_semibold().child("Source Control"),
      )
      .child(
        IconButton({
          id: "refresh",
          icon: "refresh",
          label: "Refresh",
          spinning: this.refreshSpinning,
          onClick: (cx) => this.refreshAll(cx),
        }),
      )
      .child(this.renderMore());
  },

  refreshAll(cx) {
    if (this.isClosed) return;
    this.refresh(cx);
    if (this.tab === "commit") this.loadCommits(cx);
    if (this.refreshSpinning) return;
    this.refreshSpinning = true;
    cx.notify();
    this.spinTimer?.cancel?.();
    this.spinTimer = cx.timer.after(SPIN_MS, (cx) => {
      this.spinTimer = null;
      if (!this.isClosed) this.stopSpinningWhenRead(cx);
    });
  },

  // Git usually answers at once, so the icon always makes a full turn to be seen.
  stopSpinningWhenRead(cx) {
    if (this.isClosed) return;
    if (this.loading || this.commitsLoading) {
      this.spinTimer?.cancel?.();
      this.spinTimer = cx.timer.after(SPIN_MS, (cx) => {
        this.spinTimer = null;
        if (!this.isClosed) this.stopSpinningWhenRead(cx);
      });
      return;
    }
    this.refreshSpinning = false;
    cx.notify();
  },

  renderMore() {
    const option = (group, choice, selected, set) =>
      MenuOption({
        id: `${group}-${choice.id}`,
        icon: choice.icon,
        label: choice.label,
        selected,
        onClick: (cx) => {
          if (this.isClosed) return;
          set(choice.id, cx);
          cx.notify();
        },
      });
    return Menu({
      id: "more",
      navigation: this.moreNavigation ??= { at: -1 },
      motion: this.menuMotion ??= new OverlayMotion(),
      open: this.menuOpen,
      focus: this.menuFocus,
      triggerFocus: this.menuTriggerFocus,
      onOpenChange: (open, cx) => {
        if (this.isClosed) return;
        this.menuOpen = open;
        cx.notify();
      },
      trigger: IconButton({ id: "more-trigger", icon: "more", label: "Options" })
        .when(Boolean(this.menuTriggerFocus), el => el.track_focus(this.menuTriggerFocus)),
      children: [
        MenuLabel("Changes"),
        ...VIEWS.map((v) =>
          option("view", v, this.view === v.id, (id, cx) => this.setView(id, cx)),
        ),
        MenuDivider(),
        MenuLabel("Diff"),
        ...LAYOUTS.map((l) =>
          option("layout", l, this.diffLayout === l.id, (id, cx) => this.setDiffLayout(id, cx)),
        ),
      ],
    });
  },

  sidebarScroll(content, id, t, cx) {
    const roundedBottom = this.glassInspector && (id !== "changes-list" || this.roundedBottom);
    const scrollHandle = id === "commit-list" ? this.commitScroll : this.changesScroll;
    const owner = v_flex().id(id).w_full().flex_1().min_h(0).min_w(0).overflow_x_hidden()
      .when(this.hoverScrollbars, el => el.overflow_y_scroll())
      .when(!this.hoverScrollbars, el => el.overflow_y_scrollbar())
      .when(Boolean(scrollHandle), el => el.track_scroll(scrollHandle));
    let edges = null;
    if (this.glassInspector || (this.embedded && id === "changes-list")) {
      this.listEdges ??= new Map();
      if (!this.listEdges.has(id)) this.listEdges.set(id, new ScrollEdges({ topInset: 6, bottomInset: 6 }));
      edges = this.listEdges.get(id);
      owner.on_size_change((size, cx) => { if (!this.isClosed) edges.measureViewport(size, cx); })
        .on_scroll_wheel((event, cx) => {
          if (this.isClosed) return;
          const needNotify = event?.delta?.y && edges.maximum > 0 && id === "changes-list" && this.actionHover != null;
          if (needNotify) this.actionHover = null;
          edges.trackWheel(event, cx, this.hoverScrollbars ? this : null, id, scrollHandle, needNotify);
        });
      const measure = this.measureChanges;
      content.on_size_change((size, cx) => {
        if (this.isClosed) return;
        edges.measure("content", size.height, cx);
        measure?.("list", edges.content, cx);
      });
    } else if (this.hoverScrollbars) {
      owner.on_scroll_wheel((_event, cx) => {
        if (!this.isClosed) trackScrollThumb(this, id, scrollHandle, cx);
      });
    }
    owner.child(content);
    if (!this.hoverScrollbars && !this.glassInspector) return owner;
    const inspectorPhase = this.glassInspector ? inspectorScrollbarPhase() : null;
    if (inspectorPhase?.kind === "exit" && inspectorPhase.serial !== this.lastInspectorExit) {
      this.lastInspectorExit = inspectorPhase.serial;
      this.hoveredScrollbars?.clear();
      stopScrollThumbs(this, cx);
      this.actionHover = null;
    }
    const barTheme = t ?? palette();
    return v_flex().id(`${id}-viewport`).relative().flex_1().min_h(0).min_w(0).overflow_hidden().child(owner)
      .when(this.glassInspector, el => this.listEdges.get(id).fade(el, barTheme, roundedBottom ? radius : 0))
      .when(this.hoverScrollbars, el => el.on_hover((hovered, cx) => { if (!this.isClosed) setScrollbarHover(this, id, hovered, cx); }))
      .when(this.hoverScrollbars && !inspectorPhase && (this.hoveredScrollbars?.has(id) || isScrollThumbActive(this, id)),
        el => el.child(pillScrollbar(Scrollbar.vertical(id), {
          id, handle: scrollHandle, edges, t: barTheme,
          top: scrollTopInset,
          bottom: this.glassInspector && roundedBottom ? scrollCornerInset : scrollTopInset,
          right: this.glassInspector ? scrollSideInset : 1,
          mode: "always", view: this,
          viewportExtra: this.glassInspector && roundedBottom ? scrollBottomInset : 0,
        })));
  },

  workingGroups() {
    if (this.workingCache?.files === this.files && this.workingCache.embedded === this.embedded) return this.workingCache.groups;
    const groups = [
      { scope: "conflict", label: "Conflicts", files: this.files.filter(file => file.conflict) },
      { scope: "staged", label: this.embedded ? "Staged Changes" : "Staged", files: this.files.filter(file => file.staged) },
      { scope: "unstaged", label: this.embedded ? "Changes" : "Unstaged", files: this.files.filter(file => file.unstaged && !file.conflict) },
    ];
    const visible = groups.filter(({ files }) => files.length > 0);
    const result = this.embedded && !visible.length ? [groups[2]] : visible;
    this.workingCache = { files: this.files, embedded: this.embedded, groups: result };
    return result;
  },

  renderChanges(groups, compact = false, t = palette(), cx) {
    if (compact) this.actionHover = null;
    const list = v_flex().id("changes-list-content").w_full().min_w(0).overflow_x_hidden().flex_none()
      .when(!this.embedded, el => el.pl(6).pr(this.hoverScrollbars ? 10 : 6).py(6))
      .when(this.embedded && !compact, el => el.pb(6).when(this.hoverScrollbars, s => s.pr(scrollSideInset + scrollThumbWidth)));
    const body = v_flex().id("changes").w_full().min_w(0).overflow_hidden().min_h(0)
      .when(compact, el => el.flex_none()).when(!compact, el => el.flex_1());
    const commitBox = () => this.renderCommitBox();
    if (!this.error && this.root && this.embedded) body.child(commitBox());
    if (this.error || !this.root)
      return body.child(this.sidebarScroll(list.child(Message(this.error ?? (this.loading ? "Loading changes…" : "No Git repository selected"), Boolean(this.error))), "changes-list", t, cx));
    groups ??= this.workingGroups();
    const appearance = rowAppearance(t);
    const committed = !this.embedded && this.committed?.total ? this.committed : null;
    const clean = !groups.length && !committed;
    if (clean && !this.embedded) list.child(Message(this.loading ? "Loading changes…" : "No changes"));
    this.groupsDrawn = 0;
    this.groupMotion ??= new RefreshRows();
    const sections = this.embedded ? this.groupMotion.reconcile(JSON.stringify([this.context, this.view]),
      groups.map(group => ({ ...group, key: group.scope, signature: group.label }))) : groups;
    sections.forEach(({ scope, label, files }, index) => {
      if (!this.embedded) this.addGroup(list, scope, label, files, undefined, files.length, appearance);
      else {
        if (index > 0 && !this.collapsed.has(sections[index - 1].scope)) list.child(div().h(8).flex_none());
        const group = sections[index];
        if (!this.groupMotion.effects.has(scope)) { this.addSourceGroup(list, scope, label, files, undefined, appearance); return; }
        const block = v_flex().min_w(0).w_full().flex_none();
        const open = !this.collapsed.has(scope);
        const page = this.sourceGroupPage(scope, files);
        const visible = open ? page.rows.slice(page.start, page.end) : [];
        const empty = open && !files.length;
        if (this.groupMotion.removed(group)) {
          block.child(div().h(26).pl(16).flex().items_center().text_size(11).text_color(t.muted).child(label));
          block.children(visible.map(row => div().h(SOURCE_ROW_PITCH).pl(25 + Math.min(2, row.depth ?? 0) * 14)
            .flex().items_center().text_size(12).truncate().child(row.name ?? (row.file ?? row).path)));
          if (empty) block.child(this.cleanChangesRow(t).mx(12));
        } else this.addSourceGroup(block, scope, label, files, page, appearance);
        list.child(this.groupMotion.paint("group-refresh", group, block,
          26 + visible.length * SOURCE_ROW_PITCH + (empty ? SOURCE_ROW_HEIGHT : 0)));
      }
    });
    if (this.embedded) {
      const driver = this.groupMotion.driver("groups");
      if (driver) list.relative().child(driver);
    }
    if (committed)
      this.addGroup(
        list,
        "committed",
        "Committed",
        committed.files,
        `not on ${committed.name}`,
        committed.total,
        appearance,
      );
    const limit = this.settings.limits.files;
    if (this.total > limit && !compact)
      list.child(Message(`Showing the first ${limit.toLocaleString()} changed files.`));
    if (compact) return body.child(list);
    return body.child(this.sidebarScroll(list, "changes-list", t, cx)).when(!this.embedded, el => el.child(commitBox()));
  },

  renderCommitBox() {
    const t = palette();
    const hint = this.commitBoxHint();
    const branch = this.commitBranch?.();
    const label = this.embedded
      ? (branch ? `Message (⌘↩ to commit on "${branch}")` : "Message (⌘↩ to commit)")
      : "Commit message";
    const fieldHeight = this.commitFieldHeight ?? COMMIT_FIELD_HEIGHT;
    const message = TextBox({
      id: "commit-message",
      state: this.input,
      focused: this.typing,
      label,
      height: this.embedded ? null : 84,
      placeholder: this.embedded && !this.message ? label : null,
      focus: this.commitFieldFocus,
      onSubmit: cx => this.commit(cx),
      resetHeight: this.resettingDraft ? fieldHeight : undefined,
      isClosed: () => this.isClosed,
    });
    const fieldShrinks = this.commitFieldShrinks === true;
    const measure = this.measureChanges;
    const context = this.context;
    const editor = this.embedded ? heightMotion(div().id("commit-message-slot").relative().w_full().flex_none()
      .h(fieldHeight).overflow_hidden(), this.resettingDraft ? 0 : fieldShrinks ? EXIT_MS : ENTER_MS, fieldShrinks)
      .child(v_flex().id("commit-message-measure").absolute().top(0).left(0).w_full()
        .on_size_change((size, cx) => {
          const height = size.height / this.scale();
          if (this.isClosed || height <= 0 || this.context !== context || this.resettingDraft) return;
          const previous = this.commitFieldHeight ?? COMMIT_FIELD_HEIGHT;
          const changed = Math.abs(height - previous) >= 0.5;
          if (!this.message && !this.input?.value()) this.commitFieldSingleLineHeight = changed ? height : previous;
          if (!changed) return;
          this.commitFieldShrinks = height < previous;
          this.commitFieldHeight = height;
          cx.notify();
        }).child(message)) : message;
    return v_flex()
      .id("commit-box")
      .flex_none()
      .when(this.embedded, el => el.px(12).pt(6).pb(12).gap(6))
      .when(!this.embedded, el => el.p(10).gap(8).border_t(1).border_color(t.border))
      .when(this.glassInspector, el => el.mx(1))
      .when(this.embedded, el => el.on_size_change((size, cx) => { if (!this.isClosed) measure?.("commit", size.height / this.scale(), cx); }))
      .when(Boolean(this.note), el => el.child(errorPill("changes-commit-error", this.note, t).whitespace_normal()))
      .child(this.commitShake.wrap("changes-commit-shake", editor))
      .child(this.renderCommitButton())
      .when(Boolean(hint), (el) =>
        el.child(
          div()
            .text_size(TEXT.caption)
            .text_color(this.commitMode === "amend" ? t.working : t.dim)
            .whitespace_normal()
            .child(hint ?? ""),
        ),
      );
  },

  commitBoxHint() {
    if (this.amendLoading) return "Loading the latest commit…";
    if (this.conflicts) return "Resolve conflicts and stage the files before committing.";
    if (this.commitMode === "amend") {
      return "Amend rewrites the latest commit. Unstaged changes stay untouched.";
    }
    return null;
  },

  commitButtonLabel() {
    if (this.operation === "commit") return "Committing…";
    if (this.operation === "amend") return "Amending…";
    return this.commitMode === "amend" ? "Amend" : "Commit";
  },

  renderCommitButton() {
    const amend = this.commitMode === "amend";
    const branch = this.commitBranch?.();
    return SplitButton({
      id: "commit",
      height: this.embedded ? 28 : undefined,
      icon: amend ? "amend" : "commit",
      label: this.commitButtonLabel(),
      tooltip: this.embedded && !amend ? (branch ? `Commit Changes on "${branch}"` : "Commit Changes") : null,
      enabled: this.canCommit(),
      primary: !amend,
      onClick: (cx) => this.commit(cx),
      menu: this.renderCommitMenu(),
    });
  },

  renderCommitMenu() {
    const amend = this.commitMode === "amend";
    const choose = (mode) => (cx) => this.setCommitMode(mode, cx);
    const options = [
      MenuOption({
        id: "mode-commit",
        icon: "commit",
        label: "Commit",
        selected: !amend,
        onClick: choose("commit"),
      }),
    ];
    if (this.hasHead) {
      options.push(
        MenuOption({
          id: "mode-amend",
          icon: "amend",
          label: "Amend",
          selected: amend,
          onClick: choose("amend"),
        }),
      );
    }
    return Menu({
      id: "commit-menu",
      navigation: this.commitNavigation ??= { at: -1 },
      motion: this.commitMenuMotion ??= new OverlayMotion(),
      open: this.commitMenuOpen,
      focus: this.commitMenuFocus,
      triggerFocus: this.commitMenuTriggerFocus,
      anchor: "bottom_right",
      onOpenChange: (open, cx) => {
        if (this.isClosed) return;
        this.commitMenuOpen = open;
        cx.notify();
      },
      trigger: SplitTrigger({ id: "commit-options", label: "Commit options", height: this.embedded ? 28 : undefined })
        .when(Boolean(this.commitMenuTriggerFocus), el => el.track_focus(this.commitMenuTriggerFocus)),
      children: options,
    });
  },

  addGroup(list, scope, label, files, detail, count = files.length, appearance = rowAppearance()) {
    if (!files.length) return;
    const collapsed = this.collapsed.has(scope);
    const bulk = {
      unstaged: { action: "stage", icon: "plus", label: "Stage All" },
      staged: { action: "unstage", icon: "minus", label: "Unstage All" },
    }[scope];
    list.child(
      GroupHeader({
        id: `group-${scope}`,
        label,
        count,
        detail,
        danger: scope === "conflict",
        collapsed,
        divided: this.groupsDrawn++ > 0,
        action:
          bulk &&
          TextButton({
            id: `${bulk.action}-all`,
            icon: bulk.icon,
            label: bulk.label,
            onClick: (cx) => this.indexAction(bulk.action, null, cx),
          }, appearance.t),
        onClick: (cx) => this.toggleGroup(scope, cx),
      }, appearance.t),
    );
    if (collapsed) return;
    this.addRows(list, scope, files, appearance);
  },

  sourceGroupPage(scope, files) {
    const rows = this.groupRows(scope, files);
    const pageSize = 35, pages = Math.ceil(rows.length / pageSize);
    const page = Math.min(this.rowPages?.[scope] ?? 0, Math.max(0, pages - 1));
    const start = page * pageSize, end = Math.min(rows.length, start + pageSize);
    return { rows, page, pages, start, end };
  },

  cleanChangesRow(t) {
    return div().id("sc-clean-changes").h(SOURCE_ROW_HEIGHT).flex().items_center().text_size(12).text_color(t.muted).child("No changes");
  },

  addSourceGroup(list, scope, label, files, { rows, page, pages, start, end } = this.sourceGroupPage(scope, files), appearance = rowAppearance()) {
    const { t } = appearance, open = !this.collapsed.has(scope);
    const action = !files.length ? null : scope === "unstaged" ? "stage" : scope === "staged" ? "unstage" : null;
    const pageButton = (step, glyph, tooltip) => div().id(`${scope}-page-${step}`).size(18)
      .flex().items_center().justify_center().rounded(5).cursor_pointer().tooltip(tooltip)
      .role("button").accessibility_label(tooltip).hover(el => el.bg(t.hover))
      .on_click((_e, cx) => { if (this.isClosed) return; (this.rowPages ??= {})[scope] = page + step; cx.notify(); })
      .child(glyph);
    const trailing = h_flex().gap(2).items_center()
      .when(open && pages > 1, el => el
        .when(page > 0, el => el.child(pageButton(-1, "‹", "Previous files")))
        .child(div().text_size(10).child(`${start + 1}–${end} of ${rows.length}`))
        .when(page + 1 < pages, el => el.child(pageButton(1, "›", "Next files"))))
      .when(Boolean(action), el => el.child(IconButton({
        id: `${action}-all`, icon: action === "stage" ? "plus" : "minus", small: true,
        label: action === "stage" ? "Stage All" : "Unstage All",
        onClick: cx => this.indexAction(action, null, cx),
      }, t)));
    list.child(SectionHeader({ id: `group-${scope}`, label, count: files.length, open, action: trailing, countContext: this.context,
      focus: this.sectionFocus?.get(scope), onToggle: cx => this.toggleGroup(scope, cx) }, t));
    this.fileMotion ??= new Map();
    if (!this.fileMotion.has(scope)) this.fileMotion.set(scope, new RefreshRows());
    const motion = this.fileMotion.get(scope);
    const visible = (open ? rows.slice(start, end) : []).map(row => {
      const file = row.file ?? row;
      return { key: `${row.kind ?? "file"}:${row.path}`, row, signature: row.kind === "folder" ? row.name
        : JSON.stringify([file.status, file.stagedStatus, file.unstagedStatus, file.conflictKind,
          file.stagedStats, file.unstagedStats]) };
    });
    if (open && !files.length) visible.push({ key: "clean", signature: "clean" });
    const entries = motion.reconcile(JSON.stringify([this.context, this.view, page]), visible,
      JSON.stringify([open, [...this.closed].filter(key => key.startsWith(`${scope}:`))]));
    if (!entries.length) return;
    const body = v_flex().relative().min_w(0).overflow_x_hidden().mx(SOURCE_ROW_MARGIN)
      .children(entries.map(entry => {
        const { row } = entry, live = !motion.removed(entry);
        const contents = entry.key === "clean" ? this.cleanChangesRow(t) : row.kind === "folder"
          ? this.folderRow(row, scope, this.closed.has(`${scope}:${row.path}`), live, appearance)
          : this.fileRow(row.file ?? row, scope, row.depth ?? 0, live, appearance);
        return motion.paint(scope, entry, contents, row ? SOURCE_ROW_PITCH : SOURCE_ROW_HEIGHT);
      }));
    const driver = motion.driver(scope);
    list.child(driver ? body.child(driver) : body);
  },

  groupRows(scope, files) {
    if (this.view === "flat") return files;
    const folderKeys = [...this.closed].filter(key => key.startsWith(`${scope}:`));
    const signature = JSON.stringify(folderKeys);
    this.groupCache ??= new Map();
    const cached = this.groupCache.get(scope);
    if (cached?.files === files && cached.signature === signature) return cached.rows;
    const rows = fileTree(files, new Set(folderKeys.map(key => key.slice(scope.length + 1))));
    this.groupCache.set(scope, { files, signature, rows });
    return rows;
  },

  // A group's files, flat or nested as chosen in the options menu.
  addRows(list, scope, files, appearance = rowAppearance()) {
    const flat = this.view === "flat";
    const rows = this.groupRows(scope, files);
    // Building hundreds of interactive GPUI rows can interrupt a render.
    // Page the presentation, not Git's status or the inputs of bulk actions.
    const pages = Math.ceil(rows.length / ROWS_PER_PAGE);
    const page = Math.min(this.rowPages?.[scope] ?? 0, Math.max(0, pages - 1));
    if (pages > 1) {
      const turn = delta => cx => {
        if (this.isClosed) return;
        (this.rowPages ??= {})[scope] = page + delta;
        cx.notify();
      };
      list.child(h_flex().w_full().items_center().gap(6).px(6)
        .child(div().flex_1().text_size(TEXT.small).child(`Page ${page + 1} of ${pages}`))
        .when(page > 0, el => el.child(TextButton({ id: `prev-${scope}`, label: "Previous", onClick: turn(-1) }, appearance.t)))
        .when(page + 1 < pages, el => el.child(TextButton({ id: `next-${scope}`, label: "Next", onClick: turn(1) }, appearance.t))));
    }
    for (const row of rows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE)) {
      if (flat) list.child(this.fileRow(row, scope, 0, true, appearance));
      else if (row.kind === "folder") list.child(this.folderRow(row, scope, this.closed.has(`${scope}:${row.path}`), true, appearance));
      else list.child(this.fileRow(row.file, scope, row.depth, true, appearance));
    }
  },

  folderRow(row, scope, closed, live = true, { t, light } = rowAppearance()) {
    const key = `${scope}:${row.path}`;
    return Row({
      id: `folder-${key}`,
      height: this.embedded ? SOURCE_ROW_HEIGHT : undefined,
      pillInset: this.embedded ? SOURCE_ROW_INSET : 0,
      depth: row.depth,
      stem: !closed,
      onClick: (cx) => {
        if (this.isClosed || !live) return;
        if (closed) this.closed.delete(key);
        else this.closed.add(key);
        cx.notify();
      },
    }, t)
      .child(Chevron(!closed, t))
      .when(Boolean(this.fileIcons), (el) =>
        el.child(FileIcon({ icons: this.fileIcons, path: `${this.root}/${row.path}`, dir: true, open: !closed, t, light })),
      )
      .child(div().flex_1().min_w(0).text_ellipsis_start().whitespace_nowrap().tooltip(row.path).child(row.name));
  },

  fileRow(file, scope, depth, live = true, { t, selection, light } = rowAppearance()) {
    const parts = file.path.split("/");
    const name = parts.pop();
    const tree = this.view === "tree";
    const stats =
      scope === "staged" ? file.stagedStats : scope === "unstaged" ? file.unstagedStats : file;
    const status =
      scope === "staged"
        ? file.stagedStatus
        : scope === "unstaged"
          ? file.unstagedStatus
          : file.status;
    const row = Row({
      id: `file-${scope}-${file.path}`,
      height: this.embedded ? SOURCE_ROW_HEIGHT : undefined,
      pillInset: this.embedded ? SOURCE_ROW_INSET : 0,
      depth,
      selected: selection?.context === this.context && selection?.path === file.path && selection?.scope === scope,
      onClick: (cx) => { if (!this.isClosed && live) this.pick(file, scope, cx); },
    }, t).child(FileIcon({ icons: this.fileIcons, path: `${this.root}/${file.path}`, color: t.muted, t, light }));
    if (tree) row.child(div().flex_1().min_w(0).truncate().tooltip(file.path).child(name));
    else
      row.child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .child(div().min_w(0).truncate().tooltip(file.path).child(name))
          .child(
            div()
              .min_w(0)
              .max_w("25%")
              .text_ellipsis_start().whitespace_nowrap()
              .text_size(TEXT.small)
              .text_color(t.dim)
              .child(parts.join("/")),
          ),
      );
    const conflict = () => div().truncate().tooltip(file.conflictKind)
      .text_size(TEXT.caption).text_color(t.ansi1).child(file.conflictKind);
    const action = scope === "unstaged" ? "stage" : scope === "staged" ? "unstage" : null;
    const addActions = (el, paintOnly = false) => {
      if (action) el.child(IconButton({
        id: `${action}-${file.path}`, icon: action === "stage" ? "plus" : "minus",
        label: action === "stage" ? "Stage" : "Unstage", small: true, paintOnly,
        onClick: cx => this.indexAction(action, file.path, cx),
      }, t));
      if (scope === "unstaged" && this.actionContext?.())
        el.child(IconButton({
          id: `discard-${file.path}`, icon: "trash", label: "Discard Changes", small: true, paintOnly,
          onClick: () => {
            if (this.isClosed) return;
            const context = this.actionContext?.();
            if (context && this.isCurrent(this.context))
              openDialog({ type: "discard", path: file.path, untracked: file.fresh }, context);
          },
        }, t));
      return el;
    };
    const hoverKey = `${scope}:${file.path}`;
    if (!this.embedded) {
      if (file.conflict) row.child(conflict());
      else row.child(DiffStat(stats, t)).child(StatusLetter(status, t));
      return addActions(row);
    }
    if (action && live) row.on_hover((hovered, cx) => {
      if (this.isClosed || this.listEdges?.get("changes-list")?.scrolling()) return;
      if (!hovered && this.actionHover !== hoverKey) return;
      const next = hovered ? hoverKey : null;
      if (this.actionHover === next) return;
      this.actionHover = next;
      cx.notify();
    });
    this.actionFades ??= new Map();
    let fade = this.actionFades.get(hoverKey);
    if (!fade) {
      fade = new Crossfade();
      this.actionFades.set(hoverKey, fade);
    }
    const showActions = Boolean(action && live && this.actionHover === hoverKey);
    const statsLayer = () => h_flex().w_full().h_full().justify_end().items_center().gap(2)
      .child(file.conflict ? conflict() : FileRowStats(stats, status, t));
    const actionsLayer = paintOnly => addActions(h_flex().w_full().h_full().justify_end().items_center().gap(2), paintOnly);
    const trailing = h_flex().id(`file-status-${hoverKey}`).w(FILE_STATUS_WIDTH).flex_none()
      .min_w(0).h_full().overflow_hidden().justify_end().items_center().gap(2)
      .child(fade.render(`file-status-fade-${hoverKey}`, showActions,
        showActions ? actionsLayer() : statsLayer(),
        wasActions => wasActions ? actionsLayer(true) : statsLayer(),
        { scope: JSON.stringify([this.context, hoverKey, live]), settle: false }).w_full().h_full().justify_center());
    return row.child(trailing);
  },

  renderHistory(cx) { return this.sidebarScroll(this.renderHistoryList(), "commit-list", undefined, cx); },

  renderHistoryList() {
    const list = v_flex().id("commit-list-content").flex_none().pl(6).pr(this.hoverScrollbars ? 10 : 6).py(6);
    const error = this.error || this.commitsError;
    if (error) return list.child(Message(error, true));
    if (!this.root)
      return list.child(Message(this.loading ? "Loading history…" : "No Git repository selected"));
    if (!this.commits.length)
      return list.child(
        Message(this.loading || this.commitsLoading ? "Loading history…" : "No commits yet"),
      );
    this.groupsDrawn = 0;
    const remote = this.committed;
    const more = this.commitsDone ? "" : "+";
    const local = this.branch ?? "HEAD";
    if (!remote) {
      this.addCommits(list, {
        scope: "branch",
        label: local,
        count: `${this.commits.length}${more}`,
        commits: this.commits,
        withMore: true,
      });
      return list;
    }
    const notPulled = (n) => (n ? `${n} not pulled` : null);
    const detail = (...parts) => parts.filter(Boolean).join(" · ");
    const head = this.remoteHead;
    const pushed = this.commits.filter((c) => !remote.unpushed.has(c.hash));
    this.addCommits(list, {
      scope: "branch",
      label: local,
      count: remote.unpushed.size,
      commits: this.commits.filter((c) => remote.unpushed.has(c.hash)),
    });
    if (head && head.target !== remote.name) {
      // A feature branch: what the remote branch has, then the default branch under it.
      const onBranch = pushed.filter((c) => head.ahead.has(c.hash));
      const onDefault = pushed.filter((c) => !head.ahead.has(c.hash));
      this.addCommits(list, {
        scope: "remote",
        label: remote.name,
        count: onBranch.length,
        commits: onBranch,
        detail: notPulled(this.behind),
      });
      this.addCommits(list, {
        scope: "default",
        label: head.name,
        count: `${onDefault.length}${more}`,
        commits: onDefault,
        detail: detail(head.target, notPulled(head.behind)),
        withMore: true,
      });
      return list;
    }
    this.addCommits(list, {
      scope: "remote",
      label: remote.name,
      count: `${pushed.length}${more}`,
      commits: pushed,
      detail: detail(head?.name, notPulled(this.behind)),
      withMore: true,
    });
    return list;
  },

  addCommits(list, { scope, label, count, commits, detail, withMore = false }) {
    if (!commits.length) return;
    const t = palette();
    const collapsed = this.collapsed.has(scope);
    list.child(
      GroupHeader({
        id: `group-${scope}`,
        label,
        count,
        detail,
        collapsed,
        divided: this.groupsDrawn++ > 0,
        onClick: (cx) => this.toggleGroup(scope, cx),
      }),
    );
    if (collapsed) return;
    for (const commit of commits) list.child(this.commitRow(commit));
    if (withMore && !this.commitsDone)
      list.child(
        Row({ id: "commits-more", onClick: (cx) => this.loadCommits(cx, true) })
          .justify_center()
          .text_size(TEXT.small)
          .text_color(t.muted)
          .child(this.commitsLoading ? "Loading…" : "Load more"),
      );
  },

  commitRow(commit) {
    const t = palette();
    const focus = this.commitFocus?.get?.(commit.hash) ?? null;
    return focusHalo(h_flex()
      .id(`commit-${commit.hash}`)
      .flex_none()
      .px(6)
      .py(4)
      .gap(8)
      .items_center()
      .role("button")
      .accessibility_label(`${commit.subject} (${commit.short})`)
      .tab_stop(true)
      .when(Boolean(focus), (el) => el.track_focus(focus))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_key_down((e, cx) => {
        const key = e.keystroke ?? e.key;
        if (e.is_held || (key !== "enter" && key !== "space")) return;
        cx.stop_propagation();
        this.openCommit(commit, cx);
      })
      .on_click((_e, cx) => this.openCommit(commit, cx))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(div().truncate().child(commit.subject))
          .child(
            div()
              .truncate()
              .text_size(TEXT.caption)
              .text_color(t.dim)
              .child(`${commit.author} · ${timeAgo(commit.at)}`),
          ),
      )
      .child(
        div()
          .flex_none()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .font_family(codeFont())
          .child(commit.short),
      ), t, 12);
  },

  renderCommit(cx) {
    return v_flex()
      .id("commit-detail")
      .flex_1()
      .min_h(0)
      .child(this.renderCommitTopRow())
      .child(
        this.sidebarScroll(
          v_flex()
            .id("commit-scroll-content")
            .flex_none()
            .child(this.renderCommitAbout())
            .child(this.renderCommitChanges()),
          "commit-scroll", undefined, cx),
      );
  },

  // Only a commit the remote has can be opened there.
  commitUrl(commit) {
    if (!this.repo || this.committed?.unpushed.has(commit.hash)) return null;
    return `https://github.com/${this.repo}/commit/${commit.hash}`;
  },

  renderCommitTopRow() {
    const t = palette();
    const commit = this.selectedCommit;
    const url = this.commitUrl(commit);
    const row = InspectorHeader()
      .px(8)
      .gap(4)
      .child(
        IconButton({
          id: "commit-back",
          icon: "chevron-left",
          label: "Back to commits",
          onClick: (cx) => {
            if (this.isClosed) return;
            this.selectedCommit = null;
            this.commitToken++;
            cx.notify();
          },
        }),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TEXT.small)
          .text_color(t.dim)
          .font_family(codeFont())
          .child(commit.short),
      );
    if (url) {
      row.child(
        IconButton({
          id: "commit-open",
          icon: "external-link",
          label: "Open on GitHub",
          onClick: (cx) => { if (!this.isClosed) cx.open_url(url); },
        }),
      );
    }
    return row;
  },

  renderCommitAbout() {
    const t = palette();
    const commit = this.selectedCommit;
    const when = new Date(commit.at * 1000).toLocaleString();
    const about = v_flex()
      .id("commit-about")
      .flex_none()
      .px(14)
      .py(10)
      .gap(4)
      .border_b(1)
      .border_color(t.border)
      .child(div().font_medium().whitespace_normal().child(commit.subject))
      .child(
        div()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .whitespace_normal()
          .child(`${commit.author} · ${when}`),
      );
    if (commit.body) {
      about.child(
        div()
          .pt(6)
          .text_size(TEXT.small)
          .text_color(t.muted)
          .whitespace_normal()
          .child(commit.body),
      );
    }
    return about;
  },

  renderCommitChanges() {
    const changes = v_flex().id("commit-changes").flex_none().p(6);
    if (this.commitFilesError) return changes.child(Message(this.commitFilesError, true));
    if (this.commitFilesLoading) return changes.child(Message("Loading changes…"));
    if (this.commitFiles.length) {
      changes.child(
        GroupHeader({ id: "group-commit", label: "Changes", count: this.commitFiles.length }),
      );
    }
    this.addRows(changes, "commit", this.commitFiles);
    return changes;
  },
};
