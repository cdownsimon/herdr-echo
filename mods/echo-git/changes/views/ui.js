import { countMotion, field, focusHalo, glassLook, glassSurface, menuHover, menuKeys, hierarchyFill, hierarchyGuides, menuInset, menuRadius, menuRowArrival, OverlayMotion, palette, radius, reduceMotion, SlidingHighlight } from "../../hig-ui.js";
// The design kit: Herdr's own conventions, measured from its shipped mods, as
// tokens and small components. UI only: values in, callbacks out, no Git or
// Herdr commands. Components return ordinary elements, so callers can chain.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Popover, Textarea } from "gpui-base";
import { checking, settings } from "herdr";
import { fileIcon, isLight } from "../file-icons.js";
import { glassMaterial } from "../material.js";

// Plain px: Herdr scales a mod's sizes by zoom itself.
export const TEXT = { badge: 10, caption: 11, small: 12, menu: 13, body: 13 };
const RADIUS = { small: 10, control: 13, row: 12, button: 16, inspector: radius };
export const SIZE = {
  button: 32,
  header: 42,
  paneHeader: 30,
  tab: 28,
  row: 28,
  group: 30,
  menu: 30,
  icon: 26,
  iconSmall: 20,
};
// Folder disclosures and file icons share the same grid at each depth.
const SLOT = 14;
const ROW_GAP = 6;
export const ROW_PADDING = 8;
export const SOURCE_ROW_MARGIN = 12;
const INDENT = 16;
// One turn of a spinning icon, the speed of Herdr's native activity indicator.
export const SPIN_MS = 900;
const GUIDE_X = ROW_PADDING + SLOT / 2 - 0.5;
const STEM = 7; // From just under a 12px chevron, centred in a 28px row, to the row's end.

// shortcut: icons resolve inside this mod, upgrade when the kit is copied into a second mod.
const ICONS = "mods/echo-git/changes/icons";

export const codeFont = () => settings().font_family ?? "JetBrains Mono";
// The terminals' size, which a layout can set. Rows and columns of code grow with it.
export const codeSize = () => settings().font_size ?? 14;

export const Icon = (name, size = 14) => svg(name.includes("/") ? name : `${ICONS}/${name}.svg`).size(size).flex_none();

// A file's or folder's icon: Better Icons' one when it's installed, else this mod's plain file,
// tinted. Folders draw it only with the table. t: the theme the caller already holds.
export function FileIcon({ icons, path, dir = false, open = false, color, t, size = 14, light = isLight(t.background) }) {
  const picture = fileIcon(icons, path, { dir, open, light });
  if (picture) return image(picture).size(size).flex_none();
  return Icon("file", size).text_color(color);
}

// A folder's first column.
export function Chevron(open, t = palette(), { color = t.dim } = {}) {
  return div()
    .w(SLOT)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .when(Boolean(color), el => el.text_color(color))
    .child(Icon(open ? "chevron-down" : "chevron-right", 12));
}

// An inspector's frame. A tab's content sits inside Herdr's pane frame, so `framed: false`.
export function InspectorFrame({ id, framed = true, bordered = true, glass = false }, t = palette()) {
  const container = v_flex().id(id).size_full().min_w(0).min_h(0).overflow_hidden()
    .text_color(t.foreground).text_size(TEXT.body);
  if (glass) return container;
  return container.bg(t.surface).when(framed, el => el.rounded(radius)).when(framed && bordered, el => el.border_1().border_color(t.border));
}

export function InspectorHeader() {
  return h_flex().w_full().min_w(0).overflow_hidden().h(42).flex_none().px(12).gap(8).items_center();
}

// A row matching Herdr's pane header, for a layout that doesn't use ours.
export function PaneBar() {
  const t = palette();
  return h_flex()
    .w_full().min_w(0).overflow_hidden()
    .h(SIZE.paneHeader)
    .flex_none()
    .px(10)
    .gap(8)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .text_size(TEXT.small);
}

function Badge(text, t = palette()) {
  return div()
    .flex_none()
    .px(5)
    .py(1)
    .rounded(9)
    .bg(glassMaterial(t).badge)
    .text_size(TEXT.badge)
    .text_color(t.muted)
    .child(String(text));
}

// A labelled segment in the inspector header.
export function HeaderTab({ id, label, count, active, width, onClick }) {
  const t = palette();
  return h_flex()
    .id(id)
    .h(SIZE.tab).w(width).justify_center()
    .flex_none()
    .px(10)
    .gap(7)
    .items_center()
    .rounded(14)
    .text_size(TEXT.menu)
    .text_color(active ? t.foreground : t.muted)
    .cursor_pointer()
    .hover(s => s.bg(t.hover)).active(s => s.bg(t.selected))
    .role("tab")
    .aria_selected(Boolean(active))
    .on_click((_e, cx) => onClick(cx))
    .child(label)
    .when(count !== undefined && count !== null, (el) => el.child(Badge(count)));
}

export function IconButton({
  id,
  icon,
  label,
  onClick,
  small = false,
  paintOnly = false,
  size,
  disabled = false,
  spinning = false,
}, t = palette()) {
  const px = size ?? (small ? SIZE.iconSmall : SIZE.icon);
  const glyphSize = small ? 12 : px <= 24 ? 13 : 15;
  return div()
    .id(id)
    .size(px)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(small ? RADIUS.small : Math.round(px / 2))
    .text_color(t.dim)
    .when(!paintOnly, el => el.role("button").accessibility_label(label).tooltip(label))
    .when(disabled, (el) => el.opacity(0.38))
    .when(!paintOnly && !disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .active((s) => s.bg(t.selected)),
    )
    .when(!paintOnly && Boolean(onClick) && !disabled, (el) =>
      el.on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      }),
    )
    .child(spinning ? Icon(icon, glyphSize).spin(SPIN_MS) : Icon(icon, glyphSize));
}

// A small labelled action, for a heading with room to say what it does.
export function TextButton({ id, icon, label, onClick, active = false, disabled = false }, t = palette()) {
  return h_flex()
    .id(id)
    .h(SIZE.iconSmall)
    .flex_none()
    .px(5)
    .gap(4)
    .items_center()
    .rounded(RADIUS.small)
    .role("button")
    .text_size(TEXT.caption)
    .text_color(active ? t.foreground : t.dim)
    .when(active, (el) => el.bg(t.selected))
    .when(disabled, (el) => el.opacity(0.38))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .active((s) => s.bg(t.selected))
        .when(Boolean(onClick), (btn) =>
          btn.on_click((_e, cx) => {
            cx.stop_propagation();
            onClick(cx);
          }),
        ),
    )
    .when(Boolean(icon), (el) => el.child(Icon(icon, 12)))
    .child(label);
}

// A section heading in a list, as in Herdr's agents list. With `onClick` it
// collapses its section; `divided` draws the rule that separates it from the last.
export function GroupHeader({
  id,
  label,
  count,
  detail,
  danger = false,
  collapsed = false,
  divided = false,
  action,
  onClick,
}, t = palette()) {
  return h_flex()
    .id(id)
    .h(SIZE.group)
    .flex_none()
    .px(ROW_PADDING)
    .gap(ROW_GAP)
    .items_center()
    .text_size(TEXT.caption)
    .text_color(t.muted)
    .when(divided, (el) => el.mt(4).border_t(1).border_color(t.border))
    .when(Boolean(onClick), (el) =>
      el
        .rounded(SIZE.group / 2)
        .role("button")
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .active((s) => s.bg(t.selected))
        .on_click((_e, cx) => onClick(cx))
        .child(Chevron(!collapsed, t, { color: null })),
    )
    .child(
      div()
        .flex_none()
        .font_medium()
        .when(danger, (el) => el.text_color(t.ansi1))
        .child(label),
    )
    .child(Badge(count, t))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_right()
        .text_color(t.dim)
        .child(detail ?? ""),
    )
    .when(Boolean(action), (el) => el.child(action));
}

// Source Control group disclosure and trailing controls share one alignment.
export function SectionHeader({ id, label, count, open, height = 26, action, onToggle, onGrip, countContext = "", focus }, t = palette()) {
  const toggle = focusHalo(h_flex().id(id).h(height).min_w(0).gap(6).items_center()
    .role("button").accessibility_label(`${open ? "Collapse" : "Expand"} ${label}`).tab_stop(true)
    .when(Boolean(focus), el => el.track_focus(focus))
    .cursor_pointer()
    .hover(s => s.bg(t.hover).text_color(t.foreground))
    .active(s => s.bg(t.selected))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => onToggle(cx))
    .on_key_down((e, cx) => {
      if (!e.is_held && ["enter", "space"].includes(e.keystroke ?? e.key)) {
        cx.stop_propagation();
        onToggle(cx);
      }
    })
    .child(Icon(open ? "chevron-down" : "chevron-right", 12))
    .child(div().truncate().child(label))
    .child(countMotion(Badge(count, t).text_center().whitespace_nowrap().overflow_hidden(), `${id}-count-${countContext}`, count)), t, height / 2);
  return h_flex().h(height).flex_none().px(12).gap(4).items_center().text_size(11).text_color(t.muted)
    .child(toggle)
    .child(div().flex_1().h_full().when(Boolean(onGrip), el => el.cursor_row_resize().on_mouse_down("left", onGrip)))
    .when(Boolean(action), el => el.child(action));
}

// A list row. `depth` indents it, with a guide under each ancestor's chevron;
// rows touch, so the guides read as one line. `stem` starts an open folder's
// guide right under its own chevron, so it joins the rows inside.
export function Row({ id, depth = 0, selected = false, stem = false, height = SIZE.row, pillInset = 0, onClick }, t = palette()) {
  // At the 292 px inspector minimum, two guide columns leave 120 px for a
  // file name alongside its icon and the fixed status/action slot.
  depth = Math.min(depth, 2);
  return h_flex()
    .id(id)
    .relative()
    .h(height + 2 * pillInset)
    .when(pillInset > 0, el => el.py(pillInset))
    .w_full().min_w(0).overflow_hidden()
    .flex_none()
    .pl(ROW_PADDING + depth * INDENT)
    .pr(ROW_PADDING)
    .gap(ROW_GAP)
    .items_center()
    .rounded(RADIUS.row)
    .role("button")
    .cursor_pointer()
    .on_click((_e, cx) => onClick(cx))
    .child(hierarchyFill({ inset: depth * INDENT, corner: RADIUS.row, rest: selected ? t.selected : null,
      hover: selected ? t.selected : t.hover, pressed: t.selected })
      .when(pillInset > 0, el => el.top(pillInset).bottom(pillInset)))
    .children(hierarchyGuides(depth, GUIDE_X, INDENT, t.border, stem && depth < 2 ? STEM + pillInset : 0));
}

export function DiffStat({ add, del }, t = palette()) {
  return h_flex()
    .flex_none()
    .gap(5)
    .text_size(TEXT.caption)
    .when(add > 0, (el) => el.child(div().text_color(t.ansi2).child(`+${add}`)))
    .when(del > 0, (el) => el.child(div().text_color(t.ansi1).child(`−${del}`)));
}

export const FILE_STATUS_WIDTH = 72;

export function FileRowStats({ add, del }, status, t = palette()) {
  const amount = (label, color) => div().min_w(0).truncate().text_color(color).tooltip(label).child(label);
  return h_flex().flex_1().min_w(0).justify_end().items_center().gap(2).text_size(TEXT.badge)
    .when(add > 0, el => el.child(amount(`+${add}`, t.ansi2)))
    .when(del > 0, el => el.child(amount(`−${del}`, t.ansi1)))
    .child(StatusLetter(status, t));
}

export function StatusLetter(status, t = palette()) {
  const color = status === "A" ? t.ansi2 : status === "D" || status === "U" ? t.ansi1 : t.blockedText;
  return div()
    .w(12)
    .flex_none()
    .text_center()
    .text_size(TEXT.caption)
    .text_color(color)
    .child(status);
}

export function Message(text, error = false) {
  const t = palette();
  return div()
    .flex_none()
    .p(8)
    .text_size(TEXT.small)
    .whitespace_normal()
    .text_color(error ? t.ansi1 : t.dim)
    .child(text);
}

// A multi-line field, the look of Herdr's commit message field.
export const COMMIT_FIELD = "EchoCommitField";
export const COMMIT_DRAFT = "echo-git.commit-draft";
export const BLUR_DRAFT = "echo-git.blur-draft";
export const COMMIT_FIELD_HEIGHT = 27;

export function TextBox({ id, state, focused, label, height = 84, placeholder, focus, onSubmit, resetHeight, isClosed }) {
  const t = palette();
  const resetting = resetHeight !== undefined;
  const control = resetting ? div().h(resetHeight) : Textarea.new(state)
    .id(id)
    .w_full().min_w(0)
    .when(height !== null, el => el.h(height))
    .px(10)
    .py(height === null ? 2 : 7)
    .accessibility_label(label);
  const input = field(control.w_full().min_w(0), t, !resetting && focused);
  if (!focus) return input;
  return v_flex().id(`${id}-field`).relative().w_full().min_w(0).flex_none()
    .when(!resetting, el => el.track_focus(focus).key_context(COMMIT_FIELD)
      .on_action(COMMIT_DRAFT, (_event, cx) => {
        if (isClosed?.() || !focused) return;
        cx.stop_propagation();
        onSubmit(cx);
      })
      .on_action(BLUR_DRAFT, (_event, cx) => {
        if (isClosed?.() || !focused) return;
        cx.stop_propagation();
        focus.focus();
      }))
    .child(input)
    .when(Boolean(placeholder), el => el
      .when(!resetting, box => box.on_mouse_down("left", () => { if (!isClosed?.()) state.focus(); }))
      .child(div().absolute().left(12).right(12).top(3)
        .min_w(0).truncate().text_size(12).text_color(t.dim).child(placeholder)));
}

// A primary action and, joined to it, the trigger for choosing another one.
export function SplitButton({ id, icon, label, tooltip, enabled, primary = true, height = SIZE.button, onClick, menu }) {
  const t = palette();
  const solid = enabled && primary;
  return h_flex()
    .id(id)
    .h(height)
    .w_full()
    .gap(1)
    .items_center()
    .text_size(TEXT.small)
    .child(
      h_flex()
        .id(`${id}-main`)
        .h_full()
        .flex_1()
        .min_w(0)
        .px(14)
        .gap(7)
        .items_center()
        .justify_center()
        .rounded_l(RADIUS.button)
        .role("button")
        .bg(solid ? t.solid : t.raised)
        .text_color(solid ? t.solid_foreground : enabled ? t.foreground : t.dim)
        .accessibility_label(label)
        .when(Boolean(tooltip), el => el.tooltip(tooltip))
        .when(!enabled, (el) => el.opacity(0.38))
        .when(enabled, (el) =>
          el
            .cursor_pointer()
            .hover((s) => (solid ? s.opacity(0.88) : s.bg(t.hover)))
            .active((s) => s.opacity(0.75))
            .on_click((_e, cx) => onClick(cx)),
        )
        .child(Icon(icon, 14))
        .child(label),
    )
    .child(menu);
}

export function SplitTrigger({ id, label, height = SIZE.button }) {
  const t = palette();
  return div()
    .id(id)
    .w(30)
    .h(height)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded_r(RADIUS.button)
    .role("button")
    .bg(t.raised)
    .text_color(t.foreground)
    .cursor_pointer()
    .accessibility_label(label)
    .tooltip(label)
    .hover((s) => s.bg(t.hover))
    .active((s) => s.bg(t.selected))
    .child(Icon("chevron-down", 12));
}

// A popup anchored to its trigger.
const GIT_MENU_CONTEXT = "EchoGitMenu";
const GIT_MENU_CONFIRM = "echo-git.menu-confirm";
const MENU_GAP = 1, MENU_LABEL_HEIGHT = 22, MENU_DIVIDER_MARGIN = 4;

export function bindMenuConfirm(cx) {
  if (!checking() && typeof cx.bind_keys === "function") {
    try { cx.bind_keys([{ keystroke: "enter", context: GIT_MENU_CONTEXT, action: GIT_MENU_CONFIRM }]); } catch {}
  }
}

export function Menu({
  id,
  open,
  onOpenChange,
  focus,
  triggerFocus,
  navigation,
  motion,
  trigger,
  children,
  width = 200,
  anchor = "top_right",
}) {
  const t = palette();
  if (!open) navigation.at = -1;
  const dismiss = (cx, after, restore = !after) => {
    if (motion?.closed || motion?.exiting) return;
    const finish = (doneCx) => {
      if (motion?.closed) return;
      const activeCx = doneCx ?? cx;
      if (motion) {
        motion.visible = false;
        motion.exiting = false;
      }
      after?.(activeCx);
      onOpenChange(false, activeCx);
      if (restore) triggerFocus?.focus?.();
    };
    if (motion) motion.dismiss(cx, finish);
    else finish(cx);
  };
  const choose = (i, cx) => {
    if (motion?.closed || motion?.exiting) return;
    dismiss(cx, activeCx => children[i].onClick(activeCx), false);
  };
  const popup = Popover.new(id)
    .open(Boolean(open || motion?.exiting))
    .anchor(anchor)
    .track_focus(focus)
    .on_open_change((value, cx) => {
      if (motion?.closed) return;
      navigation.at = -1;
      if (value) {
        if (motion?.exiting) {
          motion.cancelDismiss?.(cx);
        } else {
          motion?.reset?.();
        }
        onOpenChange(value, cx);
        focus?.focus();
      } else if (motion?.exiting) {
        return;
      } else if (motion && motion.visible) {
        dismiss(cx, null, false);
      } else {
        motion?.reset?.();
        onOpenChange(false, cx);
      }
    })
    .trigger(trigger);
  if (!open && !motion?.exiting) {
    navigation.highlight = null;
    return popup;
  }
  navigation.highlight ??= new SlidingHighlight();
  const look = glassLook(t);
  const enabled = children.flatMap((item, i) => item.kind === "option" && !item.disabled ? [i] : []);
  let top = 0;
  const tops = children.map(item => {
    const y = top;
    const height = item.kind === "label" ? MENU_LABEL_HEIGHT
      : item.kind === "divider" ? 1 + 2 * MENU_DIVIDER_MARGIN : SIZE.menu;
    top += height + MENU_GAP;
    return y;
  });
  const target = enabled.includes(navigation.at)
    ? { top: tops[navigation.at], height: SIZE.menu, radius: SIZE.menu / 2 }
    : null;
  const highlight = navigation.highlight.render(`${id}-selection`, target, t, look);
  const rows = v_flex().relative().gap(MENU_GAP)
    .when(Boolean(highlight), el => el.child(highlight))
    .children(children.map((item, i) => {
      if (item.kind === "label") return div().h(MENU_LABEL_HEIGHT).flex_none().px(8).pt(5).pb(3)
        .text_size(TEXT.caption).font_medium().text_color(t.dim).child(item.text);
      if (item.kind === "divider") return div().h(1).my(MENU_DIVIDER_MARGIN).flex_none().bg(t.border);
      return menuOptionRow(item, i, t, navigation, choose, motion);
    }));
  const body = glassSurface(v_flex().id(`${id}-body`), t, menuRadius, "popover", surface => surface
    .w(width).p(menuInset).role("menu").text_color(t.foreground).track_focus(focus)
    .key_context(GIT_MENU_CONTEXT).on_action(GIT_MENU_CONFIRM, (_event, cx) => {
      if (motion?.closed || motion?.exiting) return;
      cx.stop_propagation();
      if (enabled.includes(navigation.at)) choose(navigation.at, cx);
    })
    .child(rows));
  const gap = (anchor?.startsWith("bottom") ? v_flex().pb(4) : v_flex().pt(4))
    .on_key_down((event, cx) => {
      if (motion?.closed || motion?.exiting) return;
      menuKeys(event, cx, navigation, enabled, choose, c => dismiss(c ?? cx, null, true));
    })
    .child(motion ? motion.render(`${id}-motion`, body) : body);
  return popup.content(gap);
}

export const MenuLabel = text => ({ kind: "label", text });
export const MenuDivider = () => ({ kind: "divider" });
export const MenuOption = options => ({ kind: "option", ...options });

function menuOptionRow({ id, icon, label, selected, disabled }, index, t, navigation, choose, motion) {
  const row = h_flex().id(id).h(SIZE.menu).flex_none().px(8).gap(9).items_center()
    .rounded(Math.min(15, SIZE.menu / 2)).text_size(TEXT.menu).role("menu_item_radio").aria_selected(Boolean(selected))
    .when(disabled, el => el.opacity(0.38).text_color(t.dim))
    .when(!disabled && index === navigation.at, el => el.aria_active_descendant())
    .when(!disabled, el => el.cursor_pointer()
      .active(s => s.bg(t.selected))
      .on_hover((hovered, cx) => { if (!motion?.closed && !motion?.exiting) menuHover(navigation, index, hovered, cx); })
      .on_click((_e, cx) => { if (!motion?.closed && !motion?.exiting) choose(index, cx); }))
    .when(Boolean(icon), el => el.child(Icon(icon, 14).text_color(t.muted)))
    .child(div().flex_1().min_w(0).truncate().child(label))
    .when(selected, el => el.child(Icon("check", 14)));
  if (!motion) return row;
  return menuRowArrival(disabled ? div().id(`${id}-arrival`).child(row) : row, index, {
    entering: !motion.visible && !motion.exiting, exiting: motion.exiting,
  });
}
