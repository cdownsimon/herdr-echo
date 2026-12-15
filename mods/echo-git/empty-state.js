// Keep this file identical in Files and Source Control. Mod imports are isolated.
import { div, svg } from "gpui-kit";
import { Button as EmptyButton, h_flex, TextView, v_flex } from "gpui-base";
import { activityIndicator, focusHalo, glassMaterial, palette } from "./hig-ui.js";

const escape = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function EmptyState({ id, title, body, folder, symbol = "mods/echo-files/icons/folder.svg", detail, caution = false, loading = false, actions = [] }) {
  const t = palette();
  const action = ({ id, label, primary, onClick }) => focusHalo(EmptyButton.new(id)
    .h(28).px(8).items_center().justify_center().text_size(11).font_medium()
    .bg(primary ? t.accent : t.raised).text_color(primary ? t.accent_foreground : t.foreground)
    .role("button").accessibility_label(label).cursor_pointer()
    .hover(el => primary ? el.opacity(0.9) : el.bg(t.hover))
    .on_click((_e, cx) => onClick(cx)).child(label), t, 14);

  const element = v_flex().id(id).w_full().min_w(0).min_h(0).flex_1().overflow_hidden()
    .px(14).py(8).gap(8).items_center().justify_center();
  if (loading) return element
    .child(activityIndicator(t).size(20).flex_none())
    .child(div().text_size(12).text_color(t.muted).child(title));

  return element
    .child(svg(caution ? "mods/echo-spaces/warning.svg" : symbol)
      .size(28).flex_none().text_color(caution ? t.blocked : t.dim))
    .child(div().w_full().min_w(0).truncate().text_center().text_size(13).font_semibold().text_color(t.foreground).child(title))
    .when(Boolean(body), el => el.child(div().w_full().max_w(260).min_w(0).whitespace_normal().text_center()
      .text_size(12).text_color(t.muted).child(body)))
    .when(Boolean(folder), el => el.child(div().max_w("100%").min_w(0).overflow_hidden().rounded(10)
      .bg(glassMaterial(t).badge).px(8).py(3).text_size(11).text_color(t.muted)
      .text_ellipsis_middle().whitespace_nowrap().tooltip(folder).child(folder)))
    .when(Boolean(detail), el => el.child(TextView.html(`${id}-detail`, `<p><code>${escape(detail)}</code></p>`)
      .w_full().max_w(260).min_w(0).max_h(80).overflow_hidden().text_size(11).text_color(t.dim)
      .selectable(true).scrollable(true)))
    .when(actions.length > 0, el => el.child(h_flex().max_w("100%").justify_center().gap(6)
      .children(actions.map(action))));
}
