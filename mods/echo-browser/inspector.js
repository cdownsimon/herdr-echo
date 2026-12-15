// The inspector's Browser view: the shown space's pages, never a page itself.
// It reuses the Echo inspector parts: the Files heading, Source Control's
// section header, badge, rows and hover buttons, and the shared empty state.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { run, setShared, shared, spaces } from "herdr";
import { EmptyState } from "./empty-state.js";
import {
  Disclosure, InspectorSurface, ScrollEdges, activityIndicator, focusHalo, glassLook, glassMaterial, hierarchyFill, inspectorExiting, inspectorHoverToken, inspectorScrollbarPhase, reduceMotion,
  isScrollThumbActive, palette, pillScrollbar, radius, scrollBottomInset, scrollCornerInset, scrollSideInset, scrollTopInset,
  clearScrollHover, scrollHover, setScrollbarHover, spaceLiveFolder, stopScrollThumbs, withAlpha,
} from "./hig-ui.js";
import { FOCUS, KEYBOARD, PAGES, POINTER_ENTER, REPORT, addPage, closePage, pageRows, selectPage } from "./pages.js";

const GLOBE = "mods/echo-icons/ui/globe.svg";
const PLUS = "mods/echo-icons/ui/plus.svg";
const CLOSE = "mods/echo-pane/close.svg";
const CHEVRON = open => `mods/echo-icons/ui/chevron-${open ? "down" : "right"}.svg`;
const WARNING = "mods/echo-spaces/warning.svg";
const OPEN_TAB = "echo-chrome.open-browser-tab";
const ROW_RADIUS = 12;
const ROW_EXIT_MS = 120;

export function newPage(space, owner) {
  if (owner.closed || !space || !spaces().some(s => s.active && s.id === space.id)) return;
  setShared(PAGES, addPage(shared(PAGES), space.id));
  setShared(FOCUS, Date.now());
  return true;
}

export function emptyPages(space, onClick) {
  return EmptyState({ id: "browser-empty", symbol: GLOBE, title: "No Open Pages",
    body: space?.machine ? "Open a new page to browse from this Mac." : "⌘-click a local URL in a terminal or open a new page.",
    actions: [{ id: "browser-empty-new", label: "New Page", primary: true, onClick }] });
}

export function showHere(pane) {
  return v_flex().size_full().child(EmptyState({ id: "browser-duplicate", symbol: GLOBE,
    title: "Browser is shown in another pane",
    actions: [{ id: "browser-show-here", label: "Show Here", primary: true, onClick: () => run("pane.focus", { pane }) }] }));
}

// Pages belong to the space, so the heading names the space. Its saved folder can be stale: a space
// renamed or reused for another project keeps the folder it was created in.
const spaceLabel = space => space?.name || (space?.folder ?? "").split(/[\\/]/).filter(Boolean).at(-1) || "";

/** Files' and Source Control's IconButton: a round button with a dim glyph that brightens on hover. */
function iconButton(id, icon, label, t, onClick) {
  return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(12)
    .role("button").accessibility_label(label).tooltip(label).text_color(t.dim).cursor_pointer()
    .hover(style => style.bg(t.hover).text_color(t.foreground)).active(style => style.bg(t.selected))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(svg(icon).size(13).flex_none());
}

function badge(count, t) {
  return div().flex_none().px(5).py(1).rounded(9).bg(glassMaterial(t).badge).text_size(10).text_color(t.muted).child(String(count));
}

function sameInspector(entry, current) {
  return entry.space === current.space && entry.rev === current.rev;
}

function inspectorHoverGuard(view) {
  const entry = view.lastExitRev ?? inspectorHoverToken();
  const treeEpoch = view.wasClosing ? -1 : view.liveEpoch;
  return (over, id) => {
    if (view.collapsed || (view.liveRowIds && !view.liveRowIds.has(id))) return true;
    const current = inspectorHoverToken();
    if (over) return treeEpoch !== view.liveEpoch || !sameInspector(entry, current) || inspectorExiting();
    // A live exit may still deliver leaves until another render owns the rows.
    return entry.space !== current.space || (treeEpoch === -1 ? !inspectorExiting()
      : treeEpoch !== view.liveEpoch || !sameInspector(entry, view.lastExitRev ?? entry));
  };
}

function watchInspectorExit() {
  const entry = inspectorHoverToken();
  return () => {
    const current = inspectorHoverToken();
    return current.exit !== "" && current.exit !== entry.exit;
  };
}

export class PagesView {
  init() {
    this.surface = new InspectorSurface();
    this.pagesDisclosure = new Disclosure();
    this.hovered = null;
    this.closeHovered = null;
    this.collapsed = false;
    this.liveEpoch = 0;
    this.contentLayoutEpoch = 0;
    this.wasClosing = false;
    this.scroll = ScrollHandle.new();
    this.edges = new ScrollEdges({ topInset: scrollTopInset, bottomInset: scrollBottomInset });
  }

  close() {
    this.closed = true;
    this.liveRowIds?.clear();
    this.leaving?.timer.cancel();
    stopScrollThumbs(this);
    this.pagesDisclosure?.close();
    this.scroll?.release?.();
    this.surface?.close();
  }

  /** Source Control's list scroll: a scrollbar while the pointer is inside, and edge fades. */
  scrollArea(content, t, cx, blocked = inspectorExiting()) {
    const id = "browser-list";
    const entry = this.lastExitRev ?? inspectorHoverToken();
    const treeEpoch = blocked ? -1 : this.liveEpoch;
    const renderLayoutEpoch = this.contentLayoutEpoch;
    const current = () => !this.closed && treeEpoch === this.liveEpoch && sameInspector(entry, inspectorHoverToken());
    const guard = () => current() && !inspectorExiting();
    const owner = v_flex().id(id).w_full().flex_1().min_h(0).min_w(0).overflow_x_hidden().overflow_y_scroll()
      .track_scroll(this.scroll)
      .on_size_change((size, cx) => { if (current()) this.edges.measureViewport(size, cx); })
      .on_scroll_wheel((event, cx) => {
        if (!guard()) return;
        if (this.edges.maximum <= 0 && this.scroll) this.edges.peekHandle(this.scroll);
        const dy = event?.delta?.y;
        const canScroll = (dy > 0 && this.edges.offset > 0) || (dy < 0 && this.edges.offset < this.edges.maximum);
        const needNotify = canScroll && (this.hovered != null || this.closeHovered != null);
        if (needNotify) {
          this.hovered = null;
          this.closeHovered = null;
        }
        this.edges.trackWheel(event, cx, this.edges.maximum > 0 ? this : null, id, this.scroll, needNotify);
      })
      .child(content.on_size_change((size, cx) => {
        if (current() && this.contentLayoutEpoch === renderLayoutEpoch) this.edges.measure("content", size.height, cx);
      }));
    const phase = inspectorScrollbarPhase();
    return v_flex().id(`${id}-viewport`).relative().flex_1().min_h(0).min_w(0).overflow_hidden().child(owner)
      .when(true, el => this.edges.fade(el, t, radius))
      .on_hover((hovered, cx) => { if (current() && (!hovered || !inspectorExiting())) setScrollbarHover(this, id, hovered, cx); })
      .when(!blocked && !phase && (this.hoveredScrollbars?.has(id) || isScrollThumbActive(this, id)),
        el => el.child(pillScrollbar(Scrollbar.vertical(id), {
          id, handle: this.scroll, edges: this.edges, t, top: scrollTopInset, bottom: scrollCornerInset,
          right: scrollSideInset, mode: "always", view: this, viewportExtra: scrollBottomInset,
          guard })));
  }

  /** Changes the shown space's pages in the shared store; the controller tells the helper. */
  change(edit) {
    const space = spaces().find(s => s.active);
    if (!space || this.closed) return null;
    setShared(PAGES, edit(shared(PAGES) ?? null, space.id));
    return space;
  }

  select(id) {
    if (this.change((store, space) => selectPage(store, space, id))) run(OPEN_TAB);
  }

  remove(row, cx) {
    const { id } = row;
    this.liveRowIds?.delete(id);
    clearScrollHover(this, null, key => key !== id);
    if (this.hovered === id) this.hovered = null;
    if (this.closeHovered === id) this.closeHovered = null;
    this.change((store, space) => {
      const next = closePage(store, space, id);
      if (next !== store && !next.spaces[space].pages.length && !reduceMotion()) {
        this.leaving = { space, row, timer: cx.timer.after(ROW_EXIT_MS, done => {
          this.leaving = null;
          done.notify();
        }) };
      }
      return next;
    });
  }

  closeButton(row, t, blockHover = inspectorHoverGuard(this)) {
    const { id } = row;
    const { dark, contrast, solid } = glassLook(t);
    const solidClose = contrast || solid;
    const hovered = this.closeHovered === id;
    const closeInk = solidClose ? t.foreground : (dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (dark ? "#ffffff26" : "#00000014"));
    return h_flex().id(`browser-close-${id}`).size(20).flex_none().rounded(10).items_center().justify_center()
      .role("button").accessibility_label("Close Page").tooltip("Close Page").cursor_pointer()
      .border_1().border_color("#00000000").when(hovered, closeHover).hover(closeHover)
      .active(s => s.bg(solidClose ? t.selected : (dark ? "#0000006e" : "#00000028"))
        .border_color(solidClose ? t.border : (dark ? "#ffffff36" : "#00000022")))
      .on_hover(scrollHover(this, "browser-list", id, (over, cx) => {
        if (this.closed || over === (this.closeHovered === id)) return;
        this.closeHovered = over ? id : null;
        cx.notify();
      }, true, null, blockHover, watchInspectorExit))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!this.closed) this.remove(row, cx);
      })
      .child(svg(CLOSE).size(11).flex_none().text_color(hovered ? closeInk : t.dim));
  }

  row(r, t, leaving = false, blockHover = inspectorHoverGuard(this)) {
    const hovered = this.hovered === r.id;
    const asleep = !r.live && !r.loading;
    const detail = r.folder ?? r.host;
    const glyph = r.loading ? activityIndicator(t).size(12)
      : r.icon ? image(r.icon).size(14).rounded(3)
      : svg(GLOBE).size(13).text_color(t.muted);
    const row = h_flex().id(`browser-row-${r.id}`).relative().h(26).w_full().min_w(0).overflow_hidden().flex_none()
      .py(1).pl(8).pr(8).gap(6).items_center().rounded(ROW_RADIUS).text_size(12)
      .opacity(leaving ? 0 : 1).transition("opacity", { duration: leaving ? ROW_EXIT_MS : 0, easing: "ease-in" })
      .child(hierarchyFill({ corner: ROW_RADIUS, rest: r.selected ? t.selected : null,
        hover: r.selected ? t.selected : t.hover, pressed: t.selected }).top(1).bottom(1))
      .child(div().size(14).flex_none().flex().items_center().justify_center().when(asleep, el => el.opacity(0.5)).child(glyph))
      .child(div().min_w(0).flex_shrink(1).truncate().text_color(asleep ? t.muted : t.foreground).child(r.title))
      .when(Boolean(detail), el => el.child(div().flex_none().max_w("45%").truncate().text_color(t.dim).child(detail)))
      .child(div().flex_1());
    if (leaving) return row;
    return row.role("button").accessibility_label(r.title).tooltip(r.path ?? (r.host ? `${r.title} · ${r.host}` : r.title)).cursor_pointer()
      .when(hovered, el => el.child(this.closeButton(r, t, blockHover)))
      .on_hover(scrollHover(this, "browser-list", r.id, (over, cx) => {
        if (this.closed) return;
        const next = over ? r.id : this.hovered === r.id ? null : this.hovered;
        if (next !== this.hovered) {
          this.hovered = next;
          if (this.closeHovered !== next) this.closeHovered = null;
          cx.notify();
        }
      }, false, null, blockHover, watchInspectorExit))
      .on_click((_e, cx) => { if (!this.closed) this.select(r.id); });
  }

  /** Source Control's SectionHeader: 26 pt, 11 pt muted, a 12 pt chevron and the count. */
  section(label, count, t) {
    const height = 26, open = !this.collapsed;
    const toggle = focusHalo(h_flex().id("browser-pages-toggle").h(height).min_w(0).gap(6).items_center()
      .role("button").accessibility_label(`${open ? "Collapse" : "Expand"} ${label}`).tab_stop(true).cursor_pointer()
      .hover(style => style.bg(t.hover).text_color(t.foreground)).active(style => style.bg(t.selected))
      .on_click((_e, cx) => {
        if (this.closed) return;
        this.collapsed = !this.collapsed;
        if (this.collapsed) {
          this.liveRowIds?.clear();
          clearScrollHover(this);
          this.hovered = this.closeHovered = null;
        }
        cx.notify();
      })
      .child(svg(CHEVRON(open)).size(12).flex_none())
      .child(div().truncate().child(label))
      .child(badge(count, t)), t, height / 2);
    return h_flex().h(height).flex_none().px(12).gap(4).items_center().text_size(11).text_color(t.muted)
      .child(toggle).child(div().flex_1());
  }

  /** Pages from a remote space still load on this Mac, so localhost there means this Mac. */
  note(machine, t) {
    const dark = glassLook(t).dark;
    return div().mx(12).mb(6).px(10).py(8).flex_none().rounded(12).border_1()
      .bg(withAlpha(t.blocked, dark ? "18" : "14")).border_color(withAlpha(t.blocked, dark ? "3c" : "36"))
      .child(h_flex().gap(8).items_start()
        .child(svg(WARNING).size(13).flex_none().mt(1).text_color(t.blocked))
        .child(v_flex().min_w(0).gap(2)
          .child(div().text_size(12).font_medium().text_color(t.foreground).child("Pages load from this Mac"))
          .child(div().text_size(11).text_color(t.muted).whitespace_normal().child(`localhost here means this Mac, not ${machine}.`))));
  }

  render(cx) {
    const blocked = inspectorExiting();
    const keyboard = shared(KEYBOARD) === true, pointer = shared(POINTER_ENTER);
    const entered = (keyboard && !this.keyboard) || pointer !== this.pointer;
    this.keyboard = keyboard;
    this.pointer = pointer;
    const previous = this.lastExitRev;
    this.lastExitRev = inspectorHoverToken();
    // A closing render shares its exit revision with the next open inspector.
    const replaced = this.wasClosing || (previous && !sameInspector(previous, this.lastExitRev));
    if (!blocked && (replaced || entered)) this.liveEpoch++;
    this.wasClosing = blocked;
    if (blocked || replaced || entered) {
      clearScrollHover(this);
      this.hovered = this.closeHovered = null;
      if (this.hoveredScrollbars?.size || this._scrollThumbState?.size) {
        this.hoveredScrollbars?.clear();
        stopScrollThumbs(this, cx);
      }
    }
    const t = palette();
    const space = spaces().find(s => s.active);
    const rows = space ? pageRows(shared(PAGES) ?? null, shared(REPORT) ?? null, space.id) : [];
    this.liveRowIds = this.collapsed ? new Set() : new Set(rows.map(r => r.id));
    clearScrollHover(this, null, key => this.liveRowIds.has(key));
    if (this.hovered && !this.liveRowIds.has(this.hovered)) this.hovered = null;
    if (this.closeHovered && !this.liveRowIds.has(this.closeHovered)) this.closeHovered = null;
    const label = spaceLabel(space);
    const add = () => {
      if (!newPage(space, this)) return;
      this.collapsed = false;
      run(OPEN_TAB);
    };
    const where = space ? spaceLiveFolder(space) ?? space.folder : null;
    const header = h_flex().id("browser-header").w_full().min_w(0).overflow_hidden().h(30).flex_none().px(12).gap(6).items_center()
      .child(h_flex().flex_1().min_w(0).items_center()
        .when(Boolean(label), el => el.child(div().min_w(0).flex_shrink(1).truncate().font_medium().text_color(t.muted)
          .tooltip(where ?? label).child(label))))
      .child(iconButton("browser-new", PLUS, "New Page", t, add));
    const root = v_flex().id("echo-browser").size_full().min_w(0).min_h(0).overflow_hidden()
      .text_color(t.foreground).text_size(13)
      .child(header)
      .when(Boolean(space?.machine), el => el.child(this.note(space.machine, t)));
    const reduced = reduceMotion();
    if (this.leaving && (rows.length || this.leaving.space !== space?.id || reduced || this.collapsed)) {
      this.leaving.timer.cancel();
      this.leaving = null;
    }
    const layoutKey = `${rows.length}:${this.collapsed ? 1 : 0}:${this.leaving ? 1 : 0}`;
    if (layoutKey !== this.lastLayoutKey) {
      this.lastLayoutKey = layoutKey;
      this.contentLayoutEpoch++;
    }
    const visible = this.leaving ? [this.leaving.row] : rows;
    const body = this.leaving ? v_flex().relative().flex_1().min_h(0) : root;
    if (visible.length) {
      const blockHover = inspectorHoverGuard(this);
      const content = v_flex().id("browser-list-content").w_full().min_w(0).flex_none().pt(4).pb(6)
        .child(this.section("Pages", rows.length, t))
        .child(this.pagesDisclosure.render("browser-pages-disclosure", this.collapsed ? 0 : visible.length * 26,
          () => v_flex().px(12).min_w(0).flex_none().children(visible.map(r => this.row(r, t, Boolean(this.leaving), blockHover))), space?.id ?? ""));
      body.child(this.scrollArea(content, t, cx, blocked).when(Boolean(this.leaving), el => el.absolute().inset_0()));
    }
    if (!rows.length) body.child(emptyPages(space, add)
      .opacity(this.leaving ? 0 : 1).transition("opacity", { duration: reduced || this.leaving ? 0 : 160, easing: "ease-out" }));
    if (this.leaving) root.child(body);
    return this.surface.render(root, "browser", t, { part: "bottom" });
  }
}
