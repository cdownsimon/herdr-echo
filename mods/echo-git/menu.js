import { glassLook, glassMaterial, glassSurface, isScrollThumbActive, clearScrollHover, scrollToItem, menuHover, menuInset, menuRadius, menuKeys, menuRowArrival, OverlayMotion, palette, pillScrollbar, runTerminal, SlidingHighlight, stopScrollThumbs, trackScrollThumb } from "./hig-ui.js";
// The right-click menu, opened as a popup at the pointer with props
// { role: "menu", target, ctx }. Styled like Herdr's own menu.
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { props, closeOverlay, notify, spaces } from "herdr";
import { menuFor } from "./git.js";
import { perform, openDialog, showChanges } from "./act.js";

const MAX_MENU_HEIGHT = 480, ROW_HEIGHT = 30;
const SEPARATOR_MARGIN = 4, SEPARATOR_HEIGHT = 1 + 2 * SEPARATOR_MARGIN;
const rowHeight = item => item.separator ? SEPARATOR_HEIGHT : ROW_HEIGHT;
export const menuNaturalHeight = items => items.reduce((n, item) => n + rowHeight(item), 2 * menuInset);
export const menuHeight = items => Math.min(MAX_MENU_HEIGHT, menuNaturalHeight(items));

// A glyph of this mod, or another mod's icon by its path (Herdr's own Changes icon).
export const icon = (name) => (name.includes("/") ? name : `mods/echo-git/icons/${name}.svg`);

export class Menu {
  init(cx) {
    this.closed = false;
    this.motion = new OverlayMotion();
    this.highlight = new SlidingHighlight();
    this.lastWheelAt = 0;
    const { target, ctx } = props();
    this.items = menuFor(target, ctx);
    this.at = -1;
    this.scrollbarHovered = false;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  dismiss(cx, after) {
    clearScrollHover(this);
    if (this.closed || this.motion?.exiting) return;
    const finish = () => {
      after?.();
      closeOverlay(props().overlay);
    };
    if (!this.motion || !cx) { finish(); return; }
    this.motion.dismiss(cx, finish);
  }

  choose(i, cx) {
    if (this.closed || this.motion?.exiting) return;
    const it = this.items[i], { ctx } = props();
    if (!it || it.separator || this.busy != null) return;
    const a = it.action;
    if (a.type === "newTab") {
      // As Herdr's + menu: a tab in the selected space, here in the repository.
      const space = spaces().find(s => s.active);
      if (space && (space.machine ?? null) !== (ctx.on ?? null)) return;
      const args = { folder: a.folder, ...(a.argv ? { name: a.name, argv: a.argv } : {}) };
      cx.spawn(c => runTerminal("tab.new", args, { space, dispatch: action => this.dismiss(c, action) }));
    } else if (a.type === "openUrl") {
      this.dismiss(cx, () => cx.open_url(a.url));
    } else if (a.type === "copy") {
      cx.write_to_clipboard(a.text);
      this.dismiss(cx, () => notify({ title: "Copied", body: a.text, level: "success", timeout: 2000 }));
    } else if (a.type === "showChanges") {
      this.dismiss(cx, () => showChanges());
    } else if (openDialog(a, ctx)) {
      this.dismiss(cx);
    } else {
      // Runs here, then closes: a closed popup's tasks would be cancelled.
      this.busy = i;
      cx.spawn(async (cx) => {
        await perform(a, {}, ctx);
        if (this.closed) return;
        this.dismiss(cx);
        cx.notify();
      });
    }
    cx.notify();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.motion?.close?.();
    stopScrollThumbs(this);
    this.handle?.release?.();
    this.handle = null;
    this.scroll?.release?.();
    this.scroll = null;
  }

  render(cx) {
    if (this.closed) return null;
    this.motion ??= new OverlayMotion();
    const t = palette(), look = glassLook(t);
    const danger = glassMaterial(t).danger;
    const scrolls = menuNaturalHeight(this.items) > MAX_MENU_HEIGHT;
    const at = this.busy ?? this.at;
    let top = 0;
    const tops = this.items.map(item => {
      const y = top;
      top += rowHeight(item);
      return y;
    });
    const target = tops[at] !== undefined && !this.items[at].separator
      ? { top: tops[at], height: ROW_HEIGHT, radius: ROW_HEIGHT / 2, left: menuInset, right: menuInset }
      : null;
    const wheelSnap = Date.now() - this.lastWheelAt < 160;
    const highlight = this.highlight.render("git-graph-menu-selection", target, t, look, { snap: wheelSnap });
    const list = v_flex().id("git-graph-menu-list").relative().w_full().flex_1().min_h(0).px(menuInset)
      .when(scrolls, el => el.overflow_y_scroll().track_scroll(this.scroll)
        .on_scroll_wheel((_e, c) => {
          if (this.closed || this.motion?.exiting) return;
          this.lastWheelAt = Date.now();
          trackScrollThumb(this, "git-graph-menu-list", this.scroll, c, null, "vertical", false, true, _e?.delta);
        }))
      // Keep scroll-to-item indexes stable when the highlight appears.
      .child(highlight ?? div().absolute().size(0))
      .children(this.items.map((it, i) => {
        if (it.separator) return div().mx(7).my(SEPARATOR_MARGIN).h(1).flex_none().bg(t.border);
        const row = h_flex().id(`gm-${i}`).h(ROW_HEIGHT).flex_none().px(8).gap(9).rounded(ROW_HEIGHT / 2).items_center().cursor_pointer()
          .text_color(it.action.type.startsWith("delete") ? danger : t.foreground)
          .when(at === i, el => el.aria_active_descendant())
          .on_hover((hovered, cx) => { if (!this.closed && !this.motion?.exiting) menuHover(this, i, hovered, cx, scrolls && "git-graph-menu-list"); })
          .role("menu_item").accessibility_label(it.label)
          .on_click((_e, cx) => this.choose(i, cx))
          // An agent's own icon keeps its colors when it isn't drawn tinted.
          .child(it.image ? image(it.icon).size(14).flex_none() : svg(icon(it.icon)).size(14).flex_none().text_color(it.action.type.startsWith("delete") ? danger : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(this.busy === i ? "Working…" : it.label));
        return menuRowArrival(row, i, { entering: !this.motion.visible && !this.motion.exiting, exiting: this.motion.exiting });
      }));
    const card = glassSurface(v_flex().id("git-graph-menu").w_full().h(menuHeight(this.items)).min_h(0).overflow_hidden(), t, menuRadius, "popover", surface => surface
      .track_focus(this.handle).py(menuInset).text_size(13).role("menu")
      .on_hover((hovered, cx) => {
        if (!hovered) clearScrollHover(this);
        if (this.closed || this.motion?.exiting || this.scrollbarHovered === hovered) return;
        this.scrollbarHovered = hovered;
        cx.notify();
      })
      .on_key_down((event, cx) => {
        if (this.closed || this.motion?.exiting) return;
        const prior = this.at;
        menuKeys(event, cx, this, this.items.flatMap((item, i) => item.separator ? [] : [i]),
          (i, cx) => this.choose(i, cx), c => this.dismiss(c ?? cx));
        if (scrolls && prior !== this.at) scrollToItem(this.scroll, this.at + 1);
      })
      .child(v_flex().relative().w_full().flex_1().min_h(0).overflow_hidden()
        .child(list)
        .when(scrolls && (this.scrollbarHovered || isScrollThumbActive(this, "git-graph-menu-list")), el =>
          el.child(pillScrollbar(Scrollbar.vertical("git-graph-menu-list"), {
            id: "git-graph-menu-list", handle: this.scroll, t,
            top: 10, bottom: 10, right: 1, width: 3, trackWidth: menuInset, mode: "always", view: this,
          })))));
    return this.motion.render("git-graph-menu", card);
  }
}
