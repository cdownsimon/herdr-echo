// Modified for cdownsimon/herdr-echo. See RECIPE.md.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, props, shared, setShared } from "herdr";
import { glassLook, glassSurface, menuHover, menuInset, menuRadius, menuKeys, menuRowArrival, OverlayMotion, palette, SlidingHighlight } from "./hig-ui.js";
import { PeekHeader, PeekSheetMotion } from "./peek.js";

const PEEK_ROLES = {
  "peek-sheet": PeekSheetMotion,
  "peek-header": PeekHeader,
};

export default class AgentsMenu extends View {
  init(given, cx) {
    this.closed = false;
    this.props = props() ?? given ?? {};
    const Role = PEEK_ROLES[this.props.role];
    if (!Role) {
      this.at = -1;
      this.handle = cx.focus_handle();
      this.handle.focus();
      this.motion = new OverlayMotion();
      this.highlight = new SlidingHighlight();
      return;
    }
    this.peek = new Role();
    this.peek.init?.(given, cx);
  }

  close(cx) {
    if (this.closed) return;
    this.closed = true;
    this.motion?.close();
    this.handle?.release?.();
    return this.peek?.close?.(cx);
  }

  render(cx) {
    if (this.closed) return null;
    if (this.peek) return this.peek.render(cx);
    const p = props() ?? this.props;
    const t = palette(), look = glassLook(t), options = p.options ?? [];
    const dismiss = cx => this.motion.dismiss(cx, () => closeOverlay(p.overlay));
    const choose = (index, cx) => {
      if (this.closed || this.motion.exiting || !options[index]) return;
      setShared("echo-agents.sort", options[index].id);
      dismiss(cx);
    };
    const rowHeight = 30;
    const on = shared("echo-agents.sort") ?? "priority";
    const target = this.at >= 0 && this.at < options.length
      ? { top: this.at * rowHeight, height: rowHeight, left: 0, right: 0, radius: rowHeight / 2, scope: String(options.length) }
      : null;
    const highlight = this.highlight.render("sort-agents-selection", target, t, look);
    const rowMotion = { entering: !this.motion.visible && !this.motion.exiting, exiting: this.motion.exiting };
    const list = v_flex().id("sort-agents-options").relative().w_full()
      .when(Boolean(highlight), el => el.child(highlight))
      .children(options.map((s, i) => {
        const row = h_flex()
          .id(`sort-${s.id}`)
          .h(rowHeight)
          .px(8)
          .gap(9)
          .rounded(rowHeight / 2)
          .role("menu_item").accessibility_label(s.label).cursor_pointer()
          .items_center()
          .text_color(t.foreground)
          .when(i === this.at, el => el.aria_active_descendant())
          .on_hover((hovered, cx) => { if (!this.closed && !this.motion?.exiting) menuHover(this, i, hovered, cx); })
          .on_click((_e, cx) => choose(i, cx))
          .child(svg(`mods/echo-icons/ui/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().child(s.label))
          .when(s.id === on, el => el.child(svg("mods/echo-icons/ui/check.svg").size(14).flex_none().text_color(t.foreground)));
        return menuRowArrival(row, i, rowMotion);
      }));
    const root = glassSurface(v_flex().w_full(), t, menuRadius, "popover", surface => surface
      .role("menu").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        menuKeys(e, cx, this, options.map((_, i) => i), choose, dismiss);
      })
      .p(menuInset)
      .text_size(13)
      .child(div().px(8).h(22).flex_none().text_size(11).text_color(t.dim).child("Sort Agents"))
      .child(list));
    return this.motion.render("sort-agents-menu", root);
  }
}
