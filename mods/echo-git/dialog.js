import { DIALOG_SHADOW_PAD, errorPill, field as styleField, focusHalo, glassLook, glassMaterial, glassSurface, InputShake, narrowDialog, OverlayMotion, palette, prime } from "./hig-ui.js";
// An action's dialog, opened with props { role: "dialog", action, ctx }: names
// to type, options to tick, a mode to pick. Styled like Herdr's prompt and
// confirm dialogs. Git's error stays in the dialog so the person can fix it.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, settings, spaces } from "herdr";
import { dialogFor, initialValues, validate } from "./git.js";
import { perform } from "./act.js";
import { icon } from "./menu.js";

export class Dialog {
  init(cx) {
    this.closed = false;
    this.motion = new OverlayMotion();
    this.shake = new InputShake();
    const { action, ctx } = props();
    this.spec = dialogFor(action, ctx);
    this.values = initialValues(action, ctx);
    this.focusedInput = -1;
    this.inputs = (this.spec.inputs ?? []).map((field, i) => {
      const state = InputState.new({ value: field.value ?? "" });
      state.on("change", (_e, cx) => {
        if (this.closed || this.motion?.exiting) return;
        this.values[field.id] = state.value();
        this.error = null;
        this.errorEntering = false;
        cx.notify();
      });
      state.on("submit", (_e, cx) => { if (this.closed || this.motion?.exiting) return; if (!this.danger()) this.confirm(cx); });
      state.on("focus", (_e, cx) => { if (this.closed || this.motion?.exiting) return; this.focusedInput = i; this.shake.notify(cx); });
      state.on("blur", (_e, cx) => { if (this.closed || this.motion?.exiting) return; if (this.focusedInput === i) this.focusedInput = -1; this.shake.notify(cx); });
      return { field, state };
    });
    this.handle = cx.focus_handle();
    this.cancelFocus = cx.focus_handle();
    this.confirmFocus = cx.focus_handle();
    this.choiceFocus = new Map((this.spec.choice?.options ?? []).map(o => [o.value, cx.focus_handle()]));
    this.checkFocus = new Map((this.spec.checks ?? []).map(c => [c.id, cx.focus_handle()]));
    const first = this.inputs[0]?.state;
    if (first) {
      this.shake.init(cx);
      if (this.inputs[0].field.value) first.set_selected_range({ start: 0, end: this.inputs[0].field.value.length });
      first.focus();
      this.focusRetry = cx.timer.after(600, () => { if (!this.closed && this.focusedInput < 0) first.focus(); });
    } else this.handle.focus();
  }

  showError(message, cx) {
    this.error = message;
    this.errorEntering = true;
    this.errorVersion = (this.errorVersion ?? 0) + 1;
    this.shake.trigger(cx);
    cx.notify();
  }

  confirm(cx) {
    if (this.closed || this.busy || this.motion.exiting) return;
    const { action, ctx, overlay } = props();
    const problem = action.type === "init" && !spaces().some(space => space.active && space.id === ctx.space)
      ? "The active space changed. Open Initialize Repository again."
      : validate(action, this.values, ctx);
    if (problem) { this.showError(problem, cx); return; }
    const values = { ...this.values };
    this.busy = true; this.error = null;
    this.errorEntering = false;
    cx.spawn(async (cx) => {
      const result = await perform(action, values, ctx, { toast: false });
      if (this.closed) return;
      this.busy = false;
      if (this.motion.exiting) return;
      if (result.ok) this.motion.dismiss(cx, () => closeOverlay(overlay));
      else this.showError(result.message, cx);
    });
    cx.notify();
  }

  danger() {
    const choice = this.spec.choice;
    return Boolean(this.spec.danger || choice?.options.find((o) => o.value === this.values[choice.id])?.danger);
  }

  close(cx) {
    if (this.closed) return;
    this.closed = true;
    this.shake?.close(cx);
    this.motion?.close?.();
    this.focusRetry?.cancel?.();
    this.focusRetry = null;
    this.handle?.release?.();
    this.handle = null;
    this.cancelFocus?.release?.();
    this.cancelFocus = null;
    this.confirmFocus?.release?.();
    this.confirmFocus = null;
    for (const h of this.choiceFocus?.values?.() ?? []) h?.release?.();
    this.choiceFocus?.clear?.();
    for (const h of this.checkFocus?.values?.() ?? []) h?.release?.();
    this.checkFocus?.clear?.();
    for (const { state } of this.inputs ?? []) state?.release?.();
    this.inputs = [];
  }

  render(cx) {
    if (this.closed) return null;
    const t = palette({ dialog: true }), look = glassLook(t), s = this.spec, danger = this.danger(), m = glassMaterial(t, look);
    const stacked = danger || narrowDialog();
    const primaryFg = danger ? m.dangerForeground : t.accent_foreground;
    const radius = 24;
    const errorVersion = this.errorVersion;
    const label = (text, color = t.dim) => div().pt(10).pb(6).text_size(12).text_color(color).child(text);
    const button = (id, text, primary, action) => focusHalo(h_flex().id(id).h(32).px(12).items_center().justify_center()
      .track_focus(primary ? this.confirmFocus : this.cancelFocus).tab_stop(!primary || !this.busy).role("button")
      .accessibility_label(text).bg(primary ? (danger ? m.dangerFill : t.accent) : t.raised)
      .text_color(primary ? primaryFg : t.foreground).text_size(13)
      .when(primary && danger, el => el.font_semibold()).when(!primary || !danger, el => el.font_medium())
      .when(primary && this.busy, el => el.disabled(true).opacity(0.5))
      .when(!primary || !this.busy, el => el.cursor_pointer()
        .hover(st => primary ? st.opacity(0.9) : st.bg(t.hover))
        .active(st => st.opacity(0.75)))
      .on_key_down((event, cx) => {
        if (this.closed || this.motion?.exiting) return;
        if (event.is_held || !["enter", "space"].includes(event.keystroke ?? event.key)) return;
        cx.stop_propagation();
        action(event, cx);
      }).on_click((e, cx) => { if (this.closed || this.motion?.exiting) return; cx.stop_propagation(); action(e, cx); }).child(text),
      t, 12, { color: primary ? primaryFg : undefined });
    const dismiss = cx => { if (this.closed || this.motion?.exiting) return; this.motion.dismiss(cx, () => closeOverlay(props().overlay)); };
    const cancel = button("gd-cancel", this.busy ? "Dismiss" : "Cancel", false, (_e, cx) => dismiss(cx));
    const confirm = button("gd-ok", this.busy ? "Working…" : s.confirm, true, (_e, cx) => this.confirm(cx));
    const footer = stacked
      ? v_flex().gap(8).child(confirm.w_full().tab_index(0)).child(cancel.w_full().tab_index(1))
      : h_flex().gap(10).child(cancel.flex_1().flex_basis(0).tab_index(0)).child(confirm.flex_1().flex_basis(0).tab_index(1));
    const body = v_flex().flex_none().min_w(0)
      .when(Boolean(s.detail), (el) => el.child(div().pt(8).min_w(0).whitespace_normal().text_color(t.muted).child(s.detail)))
      .when(Boolean(s.folder), el => el.child(div().pt(8).w_full().min_w(0).overflow_hidden()
        .text_ellipsis_middle().whitespace_nowrap().tooltip(s.folder).font_family(settings().font_family ?? "monospace")
        .text_size(12).text_color(t.foreground).child(s.folder)))
      .when(this.inputs.length > 0, el => {
        const fields = () => {
          const colors = palette({ dialog: true });
          return v_flex().children(this.inputs.map(({ field, state }, i) => v_flex()
            .child(label(field.label, colors.dim))
            .child(styleField(Input.new(state).h(36).px(12).accessibility_label(field.label), colors, this.focusedInput === i, { radius: 12 }))));
        };
        return el.child(this.shake.wrap("gd-inputs-shake", fields, cx, t));
      })
      .when(Boolean(s.choice), (el) => el.child(label(s.choice.label)).children(s.choice.options.map((o) => {
        const on = this.values[s.choice.id] === o.value;
        const focus = this.choiceFocus?.get(o.value);
        const select = (_e, cx) => {
          if (this.closed || this.motion?.exiting) return;
          this.values[s.choice.id] = o.value;
          this.error = null;
          this.errorEntering = false;
          cx.notify();
        };
        return focusHalo(h_flex().id(`gd-choice-${o.value}`).relative().h(38).mb(4).px(12).gap(10).items_center().cursor_pointer()
          .when(Boolean(focus), e => e.track_focus(focus))
          .tab_stop(true).role("radio_button").aria_selected(on).accessibility_label(o.label)
          .when(on, (e) => e.bg(t.selected))
          .when(!on, (e) => e.hover((st) => st.bg(t.hover)))
          .active((st) => st.opacity(0.75))
          .on_key_down((event, cx) => {
            if (this.closed || this.motion?.exiting) return;
            if (event.is_held || !["enter", "space"].includes(event.keystroke ?? event.key)) return;
            cx.stop_propagation();
            select(event, cx);
          })
          .on_click((e, cx) => { if (this.closed || this.motion?.exiting) return; cx.stop_propagation(); select(e, cx); })
          .child(div().size(14).flex_none().rounded(7).border_1().border_color(on ? (o.danger ? t.ansi1 : t.muted) : t.input).flex().items_center().justify_center()
            .when(on, (e) => e.child(div().size(6).rounded(3).bg(o.danger ? t.ansi1 : t.muted))))
          .child(div().font_medium().child(o.label))
          .when(Boolean(o.detail), (e) => e.child(div().text_size(12).text_color(o.danger ? t.ansi1 : t.dim).child(o.detail))), t, 12)
          .border_color(on ? (o.danger ? t.ansi1 : t.muted) : t.border);
      })))
      .children((s.checks ?? []).map((c) => {
        const on = Boolean(this.values[c.id]);
        const focus = this.checkFocus?.get(c.id);
        const toggle = (_e, cx) => { if (this.closed || this.motion?.exiting) return; this.values[c.id] = !on; cx.notify(); };
        return focusHalo(h_flex().id(`gd-check-${c.id}`).mt(4).h(28).px(6).gap(9).items_center().cursor_pointer()
          .when(Boolean(focus), e => e.track_focus(focus))
          .tab_stop(true).role("check_box").aria_selected(on).accessibility_label(c.label)
          .hover((st) => st.bg(t.hover)).active((st) => st.opacity(0.75))
          .on_key_down((event, cx) => {
            if (this.closed || this.motion?.exiting) return;
            if (event.is_held || !["enter", "space"].includes(event.keystroke ?? event.key)) return;
            cx.stop_propagation();
            toggle(event, cx);
          })
          .on_click((e, cx) => { if (this.closed || this.motion?.exiting) return; cx.stop_propagation(); toggle(e, cx); })
          .child(div().size(15).flex_none().rounded(4).border_1().border_color(on ? t.accent : t.input).when(on, (e) => e.bg(t.selected)).flex().items_center().justify_center()
            .when(on, (e) => e.child(svg(icon("check")).size(11).text_color(t.foreground))))
          .child(div().text_color(t.foreground).child(c.label)), t, 12);
      }));
    const dialog = glassSurface(v_flex().id("git-graph-dialog-card"), t, radius, "dialog", surface => surface
      .role(danger ? "alert_dialog" : "dialog").accessibility_label(s.title)
      .size_full().min_h(0).p(12).text_color(t.foreground).text_size(13)
      .child(div().flex_none().font_semibold().child(s.title))
      .child(v_flex().id("gd-body").flex_1().min_h(0).overflow_y_scroll().child(body))
      .when(Boolean(this.error), el => el
        .child(errorPill("gd-error-pill", this.error, t, look, { entering: this.errorEntering }).mt(12))
        .when(this.errorEntering, area => area.child(prime(`gd-error-enter-${errorVersion}`, cx => {
          if (this.closed || this.motion.exiting || !this.errorEntering || errorVersion !== this.errorVersion) return;
          this.errorEntering = false;
          cx.notify();
        }))))
      .when(danger && !this.busy, el => el.child(div().pt(8).text_size(11).text_color(t.dim)
        .child(`Select ${s.confirm} to confirm. Esc or ⌘. cancels.`)))
      .child(footer.flex_none().pt(12)));
    const shell = div().size_full().min_h(0).p(DIALOG_SHADOW_PAD).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.closed || this.motion?.exiting) return;
        const key = e.keystroke ?? e.key;
        if (key === "escape" || key === "cmd-.") dismiss(cx);
        else if (key === "enter" && this.focusedInput < 0) {
          if (!e.is_held && !this.danger()) this.confirm(cx);
        }
        else return;
        cx.stop_propagation();
      })
      .child(dialog);
    return this.motion.render("git-graph-dialog", shell);
  }
}
