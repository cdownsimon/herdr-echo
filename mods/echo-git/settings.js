import { field, glassSurface, InputShake, OverlayMotion, menuRadius, palette } from "./hig-ui.js";
// The gear's popup, opened with props { role: "settings" }: Manygit's scan depth
// and whether rows show their newest tag. Each applies at once.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, shared, setShared } from "herdr";
import { DEPTH, depthOf } from "./repos.js";
import { icon } from "./menu.js";

export class Settings {
  init(cx) {
    this.closed = false;
    this.motion = new OverlayMotion();
    this.shake = new InputShake();
    this.state = InputState.new({ value: String(depthOf(shared("echo-git.depth"))) });
    this.valid = true;
    // A number from 1 to 5 applies as it's typed.
    this.state.on("change", (_e, cx) => {
      if (this.closed || this.motion?.exiting) return;
      const text = this.state.value().trim(), n = Number(text);
      const wasValid = this.valid;
      this.valid = /^\d+$/.test(text) && n >= DEPTH.min && n <= DEPTH.max;
      if (this.valid) setShared("echo-git.depth", n);
      else if (wasValid) this.shake.trigger(cx);
      cx.notify();
    });
    this.state.on("submit", (_e, cx) => {
      if (this.closed || this.motion?.exiting) return;
      if (this.valid) this.dismiss(cx);
      else this.shake.trigger(cx);
    });
    this.state.set_selected_range({ start: 0, end: this.state.value().length });
    this.state.focus();
    this.focusTimer = cx.timer.after(300, () => {
      this.focusTimer = null;
      if (!this.closed && !this.motion?.exiting) this.state?.focus?.();
    });
  }

  dismiss(cx) {
    if (this.closed || this.motion?.exiting) return;
    if (!this.motion || !cx) { closeOverlay(props().overlay); return; }
    this.motion.dismiss(cx, () => closeOverlay(props().overlay));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.focusTimer?.cancel?.();
    this.focusTimer = null;
    this.shake?.close();
    this.motion?.close?.();
    this.state?.release?.();
    this.state = null;
  }

  render() {
    if (this.closed) return null;
    this.motion ??= new OverlayMotion();
    const t = palette(), tags = shared("echo-git.tags") === true;
    const card = glassSurface(v_flex().id("git-graph-settings").size_full(), t, menuRadius, "popover", surface => surface
      .p(10).gap(8).text_size(13).text_color(t.foreground)
      .on_key_down((e, cx) => { if (this.closed || this.motion?.exiting) return; if (["escape", "cmd-."].includes(e.keystroke ?? e.key)) { this.dismiss(cx); cx.stop_propagation(); } })
      .child(h_flex().h(30).gap(10).items_center()
        .child(div().flex_1().font_medium().child("Scan Depth"))
        .child(this.shake.wrap("gs-depth-shake", field(Input.new(this.state).w(56).h(30).px(8).accessibility_label("Commit Search Depth"), t)
          .when(!this.valid, el => el.border_color(t.ansi1)))))
      .child(h_flex().id("gs-tags").h(30).gap(10).items_center().cursor_pointer()
        .on_click((_e, cx) => { if (this.closed || this.motion?.exiting) return; setShared("echo-git.tags", !tags); cx.notify(); })
        .child(div().flex_1().font_medium().child("Show Tags"))
        .child(div().size(15).mr(4).flex_none().rounded(4).border_1().border_color(tags ? t.accent : t.input).when(tags, (e) => e.bg(t.selected))
          .flex().items_center().justify_center()
          .when(tags, (e) => e.child(svg(icon("check")).size(11).text_color(t.foreground))))));
    return this.motion.render("git-graph-settings", card);
  }
}
