import { field, focusHalo, glassLook, glassSurface, isScrollThumbActive, clearScrollHover, scrollHover, scrollToItem, stopScrollThumbs, menuKeys, menuRowArrival, palette, pillScrollbar, radius, reduceMotion, SlidingHighlight, withAlpha } from "../hig-ui.js";
// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// The design kit: Herdr's own conventions, measured from its shipped mods, as
// tokens and small components, with only what this mod uses. UI only: values in,
// callbacks out. Components return ordinary elements, so callers can chain.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Popover, Scrollbar, Textarea, TextView } from "gpui-base";
import { settings } from "herdr";
import { fileIcon, isLight } from "../files/file-icons.js";
import { glassMaterial } from "../material.js";

// Plain px: Herdr scales a mod's sizes by zoom itself.
export const TEXT = { badge: 10, caption: 11, small: 12, tab: 13, body: 13 };
// One turn of a spinning icon, the speed of Herdr's native activity indicator.
export const SPIN_MS = 900;

export const codeFont = () => settings().font_family ?? "JetBrains Mono";
// The terminals' size, so a file reads like the terminal beside it.
export const codeSize = () => settings().font_size ?? 14;

export const Icon = (name, size = 14) =>
  svg(name.includes("/") ? name : `mods/echo-files/icons/${name}.svg`).size(size).flex_none();

// A file's or folder's icon: Echo Icons full-colour one when installed, else this
// mod's own, tinted. t: the theme the caller already holds, so a row asks Herdr for nothing more.
export function FileIcon({ icons, path, dir = false, open = false, color, t, size = 14, light = isLight(t.background) }) {
  const picture = fileIcon(icons, path, { dir, open, light });
  return picture ? image(picture).size(size).flex_none() : Icon(dir ? "folder" : "file", size).text_color(color);
}

export function editorIcon(editor, { light, hasBetterIcons }) {
  const identity = `${editor.bundle ?? ""} ${editor.name ?? ""}`;
  if (hasBetterIcons) {
    let name;
    if (/vs\s*code|visual studio code|vscodium/i.test(identity)) name = "vscode";
    else if (/sublime/i.test(identity)) name = "sublime";
    else if (/cursor|com\.todesktop\.230313mzl4w4u92/i.test(identity)) name = light ? "cursor_light" : "cursor";
    else if (/\b(vim|nvim|neovim|macvim)\b/i.test(identity)) name = "vim";
    if (name) return { path: `mods/echo-icons/icons/${name}.svg`, color: true };
  }
  if (/com\.apple\.dt\.xcode|\bxcode\b/i.test(identity)) {
    return { path: "hammer", color: false };
  }
  if (/\b(kiro|windsurf|nova|bbedit|antigravity|fleet|helix)\b/i.test(identity)) {
    return { path: "code-brackets", color: false };
  }
  return { path: "mods/echo-icons/ui/square-pen.svg", color: false };
}

export function appChoiceIcon(app, { light, hasBetterIcons }) {
  const identity = `${app.bundle ?? ""} ${app.name ?? ""}`;
  const editorMatch = editorIcon(app, { light, hasBetterIcons });
  if (editorMatch.color || !editorMatch.path.includes("/")) return editorMatch;
  if (hasBetterIcons) {
    let name;
    if (/microsoft\.word|\bword\b|com\.apple\.iwork\.pages|\bpages\b/i.test(identity)) name = "word";
    else if (/powerpoint|com\.apple\.iwork\.keynote|\bkeynote\b/i.test(identity)) name = "powerpoint";
    else if (/microsoft\.excel|\bexcel\b|com\.apple\.iwork\.numbers|\bnumbers\b/i.test(identity)) name = "table";
    else if (/acrobat|skim|pdfexpert/i.test(identity)) name = "pdf";
    else if (/com\.apple\.preview|\bpreview\b/i.test(identity)) name = app.family === "image" || app.family === "image-vector" ? "image" : "pdf";
    else if (/photoshop/i.test(identity)) name = light ? "adobe-photoshop_light" : "adobe-photoshop";
    else if (/illustrator/i.test(identity)) name = light ? "adobe-illustrator_light" : "adobe-illustrator";
    else if (/quicktime|iina|videolan\.vlc|\bvlc\b|elmedia/i.test(identity)) name = "video";
    else if (/com\.apple\.music|\bmusic\b/i.test(identity)) name = "audio";
    else if (/archiveutility|unarchiver|keka|betterzip/i.test(identity)) name = "zip";
    else if (/google\.chrome|\bchrome\b/i.test(identity)) name = "chrome";
    else if (/jupyter/i.test(identity)) name = "jupyter";
    else if (/tableplus|dbeaver|sqlitebrowser|datagrip|postico/i.test(identity)) name = "database";
    if (name) return { path: `mods/echo-icons/icons/${name}.svg`, color: true };
  }
  if (/com\.apple\.safari|\b(safari|arc|dia|firefox|brave|edge|opera|orion)\b/i.test(identity)) {
    return { path: "mods/echo-icons/ui/globe.svg", color: false };
  }
  if (app.isEditor) return { path: "mods/echo-icons/ui/square-pen.svg", color: false };
  if (app.family === "archive") return { path: "mods/echo-icons/ui/archive.svg", color: false };
  return { path: "mods/echo-icons/ui/file-text.svg", color: false };
}

export function choiceIcon({ iconImage, iconSpec, icon }, t) {
  const picture = iconImage ?? (iconSpec?.color ? iconSpec.path : null);
  return picture ? image(picture).size(14).flex_none()
    : Icon(iconSpec?.path ?? icon ?? "mods/echo-icons/ui/square-pen.svg", 14).text_color(t.muted);
}

// An inspector's frame.
export function InspectorFrame({ id, bordered = true, glass = false }, t = palette()) {
  const container = v_flex().id(id).size_full().min_w(0).min_h(0).overflow_hidden()
    .text_color(t.foreground).text_size(TEXT.body);
  if (glass) return container;
  return container.bg(t.surface).rounded(radius).when(bordered, el => el.border_1().border_color(t.border));
}

export function InspectorHeader() {
  return h_flex().w_full().min_w(0).overflow_hidden().h(42).flex_none().px(12).gap(8).items_center();
}

export function Badge(text, t = palette()) {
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

export function IconButton({
  id,
  icon,
  label,
  onClick,
  disabled = false,
  spinning = false,
  small = false,
  size,
  focus = null,
  active = false,
  hovered = false,
  onHover,
}, t = palette()) {
  const glyphSize = small ? 13 : 15;
  const boxSize = size ?? (small ? 22 : 26);
  return div()
    .id(id)
    .size(boxSize)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(boxSize / 2)
    .role("button")
    .text_color(active ? t.foreground : t.dim)
    .accessibility_label(label)
    .tooltip(label)
    .when(disabled, (el) => el.opacity(0.38))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .active((s) => s.bg(t.selected))
        .when(Boolean(focus), (btn) =>
          focusHalo(btn.track_focus(focus).tab_stop(true), t, boxSize / 2, { showFocus: !hovered })
            .on_key_down((event, cx) => {
              const key = event.keystroke ?? event.key;
              if (event.is_held || (key !== "enter" && key !== "space")) return;
              cx.stop_propagation();
              onClick(cx);
            }),
        )
        .when(Boolean(onHover), (el) => el.on_hover(onHover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        }),
    )
    .child(
      (spinning ? Icon(icon, glyphSize).spin(SPIN_MS) : Icon(icon, glyphSize))
        .text_color((active || (hovered && !disabled)) ? t.foreground : t.dim),
    );
}

// A small labelled action, for a row with room to say what it does.
export function TextButton({ id, icon, label, tooltip, onClick, disabled = false, active = false, segmentWidth, hovered = false, onHover }) {
  const t = palette();
  return h_flex()
    .id(id)
    .h(24)
    .flex_none()
    .px(8)
    .gap(4)
    .items_center()
    .whitespace_nowrap()
    .rounded(12)
    .text_size(segmentWidth ? TEXT.caption : TEXT.small)
    .text_color(active ? t.foreground : disabled ? t.dim : t.muted)
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .when(Boolean(segmentWidth), el => el.w(segmentWidth).justify_center().role("tab").aria_selected(active))
    .when(!segmentWidth, el => el.role("button"))
    .when(active && !segmentWidth, el => el.bg(glassMaterial(t).selected))
    .when(disabled, (el) => el.opacity(0.38))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(active && !segmentWidth ? glassMaterial(t).selected : t.hover).text_color(t.foreground))
        .active((s) => s.bg(t.selected))
        .when(Boolean(onHover), (el) => el.on_hover(onHover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        }),
    )
    .when(Boolean(icon), (el) => el.child(Icon(icon, 12).when(hovered && !disabled, (s) => s.text_color(t.foreground))))
    .when(Boolean(label), (el) => el.child(label));
}

// A full-size action. `primary` is the solid one; a view has at most one.
export function Button({ id, icon, label, onClick, primary = false, disabled = false }) {
  const t = palette();
  const solid = primary && !disabled;
  return h_flex()
    .id(id)
    .h(32)
    .flex_none()
    .px(14)
    .gap(7)
    .items_center()
    .justify_center()
    .rounded(16)
    .role("button")
    .text_size(TEXT.small)
    .bg(solid ? t.solid : t.raised)
    .text_color(solid ? t.solid_foreground : disabled ? t.dim : t.foreground)
    .accessibility_label(label)
    .when(disabled, (el) => el.opacity(0.38))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => (solid ? s.opacity(0.88) : s.bg(t.hover)))
        .active((s) => (solid ? s.opacity(0.76) : s.bg(t.selected)))
        .on_click((_e, cx) => onClick(cx)),
    )
    .when(Boolean(icon), (el) => el.child(Icon(icon, 14)))
    .child(label);
}

// The same, as the trigger of a menu (flat inside its parent glass capsule to avoid nested pill clutter).
export function MenuButton({ id, label, hovered = false, onHover }) {
  const t = palette();
  return h_flex()
    .id(id)
    .h(24)
    .flex_none()
    .px(8)
    .gap(5)
    .items_center()
    .whitespace_nowrap()
    .rounded(12)
    .role("button")
    .text_size(TEXT.small)
    .text_color(hovered ? t.foreground : t.muted)
    .cursor_pointer()
    .accessibility_label(label)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .active((s) => s.bg(t.selected))
    .when(Boolean(onHover), (el) => el.on_hover(onHover))
    .child(label)
    .child(Icon("chevron-down", 11).text_color(hovered ? t.foreground : t.dim));
}

export function Chevron(open, t = palette()) {
  return div()
    .w(14)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .text_color(t.dim)
    .child(Icon(open ? "chevron-down" : "chevron-right", 12));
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

// Grace period before showing a preview loading indicator so fast local opens never flash.
export const PREVIEW_LOADING_GRACE_MS = 150;

// Centered quiet spinner + muted label matching WebKit's `.data-loading` 1:1.
export function PreviewLoading(
  label = "Loading…",
  t = palette(),
  { id = "viewer-loading", reduced = reduceMotion(), opaque = true } = {},
) {
  const glyph = svg("mods/echo-icons/ui/spinner.svg")
    .size(15)
    .flex_none()
    .text_color(t.accent ?? t.working ?? t.muted);
  const spinner = reduced ? glyph : glyph.spin(SPIN_MS);
  return v_flex()
    .id(id)
    .w_full()
    .min_w(0)
    .min_h(0)
    .flex_1()
    .overflow_hidden()
    .when(opaque, (el) => el.bg(t.surface))
    .px(20)
    .py(16)
    .items_center()
    .justify_center()
    .child(
      h_flex()
        .max_w(360)
        .min_w(0)
        .gap(10)
        .items_center()
        .justify_center()
        .child(spinner)
        .child(
          div()
            .min_w(0)
            .whitespace_normal()
            .text_size(TEXT.body)
            .text_color(t.muted)
            .child(label),
        ),
    );
}

// Centered embedded notice matching EmptyState (bare icon + copy + pill actions on background).
export function PreviewNotice({
  id = "viewer-notice",
  title,
  body,
  chip = null,
  detail = null,
  hint = null,
  tone = "error",
  actions = [],
}, t = palette()) {
  const glyph = svg(
    tone === "neutral"
      ? "mods/echo-files/icons/file.svg"
      : "mods/echo-spaces/warning.svg",
  )
    .size(28)
    .flex_none()
    .text_color(tone === "neutral" ? t.dim : t.blocked);

  const actionButton = ({ id: actionId, label, primary = false, onClick }) =>
    focusHalo(
      h_flex()
        .id(actionId)
        .h(28)
        .flex_none()
        .px(12)
        .items_center()
        .justify_center()
        .text_size(11)
        .font_medium()
        .bg(primary ? t.accent : t.raised)
        .text_color(primary ? t.accent_foreground : t.foreground)
        .role("button")
        .accessibility_label(label)
        .cursor_pointer()
        .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
        .active((s) => (primary ? s.opacity(0.8) : s.bg(t.selected)))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(label),
      t,
      14,
    );

  return v_flex()
    .id(id)
    .w_full()
    .min_w(0)
    .min_h(0)
    .flex_1()
    .overflow_hidden()
    .px(20)
    .py(16)
    .gap(8)
    .items_center()
    .justify_center()
    .child(glyph)
    .child(
      div()
        .w_full()
        .max_w(360)
        .min_w(0)
        .whitespace_normal()
        .text_center()
        .text_size(13)
        .font_semibold()
        .text_color(t.foreground)
        .child(title),
    )
    .when(Boolean(body), (el) =>
      el.child(
        div()
          .w_full()
          .max_w(320)
          .min_w(0)
          .whitespace_normal()
          .text_center()
          .text_size(12)
          .text_color(t.muted)
          .child(body),
      ),
    )
    .when(Boolean(chip), (el) =>
      el.child(
        div()
          .max_w(320)
          .min_w(0)
          .overflow_hidden()
          .rounded(10)
          .bg(glassMaterial(t).badge)
          .px(8)
          .py(3)
          .text_size(11)
          .text_color(t.muted)
          .truncate()
          .tooltip(String(chip))
          .child(String(chip)),
      ),
    )
    .when(Boolean(detail), (el) =>
      el.child(
        div()
          .id(`${id}-detail`)
          .max_w(360)
          .min_w(0)
          .rounded(10)
          .bg(glassMaterial(t).badge)
          .px(10)
          .py(5)
          .whitespace_normal()
          .text_center()
          .font_family(codeFont())
          .text_size(11)
          .text_color(t.muted)
          .child(detail),
      ),
    )
    .when(actions.length > 0, (el) =>
      el.child(
        h_flex()
          .max_w_full()
          .pt(2)
          .justify_center()
          .items_center()
          .flex_wrap()
          .gap(6)
          .children(actions.map(actionButton)),
      ),
    )
    .when(Boolean(hint), (el) =>
      el.child(
        div()
          .w_full()
          .max_w(320)
          .min_w(0)
          .whitespace_normal()
          .text_center()
          .text_size(11)
          .text_color(t.dim)
          .child(hint),
      ),
    );
}

// Rendered Markdown, selectable, in Herdr's own TextView, the way its PR mod shows a description.
export const Markdown = (id, text) =>
  TextView.markdown(id, text).text_size(TEXT.body).w_full().min_w(0).scrollable(false).selectable(true);

const escapeHtml = (text) =>
  String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r\n|\r|\n/g, "<br>");

// Literal selectable text via native TextView.html (no Markdown formatting, full drag-highlight + Cmd+C).
export const SelectableText = (id, text) =>
  typeof TextView?.html === "function"
    ? TextView.html(id, escapeHtml(text)).w_full().min_w(0).scrollable(false).selectable(true)
    : div().id(id).w_full().min_w(0).child(String(text ?? ""));

export function TextBox({ id, state, label, height = 96 }) {
  const t = palette();
  return field(Textarea.new(state)
    .id(id)
    .w_full()
    .h(height)
    .px(10)
    .py(7)
    .accessibility_label(label), t);
}

const SELECT_MENU_HEIGHT = 300;
const SELECT_ITEM_GAP = 1;
const SELECT_DIVIDER_MARGIN = 4;
const SELECT_RADIUS = 20;
const SELECT_INSET = 5;
const SELECT_ROW = 30;
const SELECT_DETAIL_ROW = 42;

function MenuBody({ t, id, width, height, focus, children, highlight = null, onKey, onConfirm, scrolls, scroll, scrollbarHovered, scrollbarGuard, view = null, onHover, onWheel }) {
  // A native Popover needs a definite height to lay out an inner scroll view.
  const card = v_flex().id(`${id}-menu`).w(width).h(height).min_h(0).overflow_hidden();
  const listId = `${id}-menu-list`;
  const list = v_flex().id(listId).relative().w_full().flex_1().min_h(0).px(SELECT_INSET)
    .when(scrolls, el => el.overflow_y_scroll().track_scroll(scroll))
    .when(scrolls && Boolean(onWheel), el => el.on_scroll_wheel(onWheel))
    .gap(SELECT_ITEM_GAP)
    .when(Boolean(highlight), el => el.child(highlight))
    .children(children);
  return glassSurface(card, t, SELECT_RADIUS, "popover", surface => surface
    .py(SELECT_INSET)
    .text_color(t.foreground)
    .track_focus(focus)
    .key_context("EchoFilesSelect").on_action("echo-files.select-confirm", onConfirm)
    .on_key_down(onKey)
    .when(Boolean(onHover), el => el.on_hover(onHover))
    .child(v_flex().relative().w_full().flex_1().min_h(0).overflow_hidden()
      .child(list)
      .when(isScrollThumbActive(view, listId) || (scrolls && scrollbarHovered), el =>
        el.child(pillScrollbar(Scrollbar.vertical(listId), {
          id: listId, handle: scroll, t, top: 10, bottom: 10, right: 1, width: 3, trackWidth: SELECT_INSET, visible: scrolls, mode: "always", view, guard: scrollbarGuard,
        })))));
}

// A chooser: a trigger and a popup of `choices`, with arrow keys, Enter and Esc.
// Each choice is {id, label, detail?, disabled?, divided?}. `value` marks the current one.
export function Select({
  id,
  label,
  prefix,
  trigger,
  choices,
  value,
  open,
  index,
  focus,
  triggerFocus,
  width = 200,
  anchor = "top_right",
  offsetTop = 4,
  staggerRows = true,
  accessibilityLabel,
  small = false,
  scrollbarHovered = false,
  scroll,
  view = null,
  motion,
  isLiveOwner = () => !view?.closed && !view?.isClosed,
  highlight = null,
  highlightScope = id,
  snap = false,
  triggerHovered = false,
  onTriggerHover,
  onHover,
  onWheel,
  onOpenChange,
  onDismiss,
  onMove,
  onChoose,
}) {
  const t = palette();
  const listId = `${id}-menu-list`;
  // Dismissal clears live rows before the current popover can cancel its exit.
  const ownerEpoch = () => view?._selectScrollEpoch?.get(listId) ?? 0;
  let scrollEpoch = ownerEpoch();
  const ownsPopup = () => !motion?.closed && isLiveOwner() && ownerEpoch() === scrollEpoch;
  const button = (
    trigger ??
    h_flex()
      .id(`${id}-trigger`)
      .h(small ? 26 : 32)
      .flex_none()
      .px(small ? 8 : 10)
      .gap(6)
      .items_center()
      .rounded(small ? 13 : 16)
      .bg(t.raised).role("button").accessibility_label(accessibilityLabel ?? label)
      .text_size(TEXT.small)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .active((s) => s.bg(t.selected))
      .when(Boolean(onTriggerHover), (el) => el.on_hover(onTriggerHover))
      .when(Boolean(prefix), (el) => el.child(div().text_color(t.dim).child(prefix)))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .child(Icon("chevron-down", 11).text_color(triggerHovered ? t.foreground : t.dim))
  ).when(Boolean(triggerFocus), (el) =>
    el.track_focus(triggerFocus).on_key_down((event, cx) => {
      if (!ownsPopup()) return;
      if (!["enter", "space", "down", "up"].includes(event.key)) return;
      cx.stop_propagation();
      onOpenChange(!(open && !motion?.exiting), cx);
    }),
  );
  const popup = Popover.new(id)
    .accessibility_label(accessibilityLabel ?? label)
    .open(Boolean(open || motion?.exiting))
    .anchor(anchor)
    .track_focus(focus)
    .on_open_change((value, cx) => {
      if (ownsPopup()) onOpenChange(value, cx);
    })
    .trigger(button);
  if (!open && !motion?.exiting) return popup;
  const look = glassLook(t);
  const enabled = choices.filter((c) => !c.disabled);
  const highlighted = enabled[index]?.id;
  const validKeys = new Set();
  // A disabled row keeps its height but changes subsequent keyboard indices.
  let height = 2 * SELECT_INSET;
  const rows = choices.map((choice, i) => {
    if (i) height += SELECT_ITEM_GAP;
    if (choice.divided) height += 1 + 2 * SELECT_DIVIDER_MARGIN + SELECT_ITEM_GAP;
    const y = height - 2 * SELECT_INSET;
    const rowH = choice.detail ? SELECT_DETAIL_ROW : SELECT_ROW;
    height += rowH;
    return { choice, y, rowH };
  });
  const scrolls = height > SELECT_MENU_HEIGHT;
  const gen = view?._selectGen ?? 0;
  const previous = view?._selectLive?.get(listId);
  // A single open popup can lose its scrollbar and grow another one.
  if (view && !motion?.exiting && (previous?.gen !== gen || previous.scrolls !== scrolls)) {
    (view._selectScrollEpoch ??= new Map()).set(listId, ++scrollEpoch);
  }
  const current = { gen, scrollEpoch, scrolls, validKeys, enabled, highlighted, index, onMove, onChoose, motion, childIndices: new Map() };
  if (view && !motion?.exiting) {
    (view._selectLive ??= new Map()).set(listId, current);
  }
  const live = () => {
    const menu = view ? view._selectLive?.get(listId) : current;
    if (!isLiveOwner() || menu?.gen !== gen || menu.scrollEpoch !== scrollEpoch || menu.motion?.closed || menu.motion?.exiting) return null;
    return menu;
  };
  const move = (menu, next, cx) => {
    menu.index = next;
    menu.highlighted = menu.enabled[next]?.id;
    menu.onMove(next, cx);
  };
  const options = [];
  let highlightedTarget = null;
  for (const [i, { choice, y, rowH }] of rows.entries()) {
    if (choice.divided) options.push(div().h(1).my(SELECT_DIVIDER_MARGIN).flex_none().bg(t.border));
    const rowRadius = Math.min(rowH / 2, SELECT_RADIUS - SELECT_INSET);
    const rowId = `${id}-option-${choice.id}`;
    const hoverKey = `${gen}:${choice.id}@${y}`;
    const blocked = () => !live()?.validKeys.has(hoverKey);
    if (!choice.disabled) validKeys.add(hoverKey);
    const isHighlighted = choice.id === highlighted;
    current.childIndices.set(choice, options.length);
    if (isHighlighted) {
      highlightedTarget = {
        top: y,
        height: rowH,
        radius: rowRadius,
        left: SELECT_INSET,
        right: SELECT_INSET,
        scope: highlightScope,
      };
    }
    const row = h_flex().id(rowId).flex_none().h(rowH).px(12).gap(8).items_center()
      .rounded(rowRadius).border_1()
      .border_color(!highlight && isHighlighted && look.sculpted ? (look.dark ? "#ffffff22" : "#00000014") : "#00000000")
      .text_size(TEXT.tab).text_color(choice.disabled ? t.dim : t.foreground)
      .role("list_box_option").aria_selected(choice.id === value)
      .when(isHighlighted, el => highlight ? el.aria_active_descendant() : el.aria_active_descendant().bg(t.selected))
      .when(Boolean(choice.disabled), el => el.opacity(0.38))
      .when(!choice.disabled, el => el.cursor_pointer()
        .on_hover(scrollHover(view, listId, hoverKey, (hovered, cx) => {
          const menu = live();
          if (!hovered || choice.id === menu.highlighted) return;
          const next = menu.enabled.findIndex(item => item.id === choice.id);
          if (next >= 0) move(menu, next, cx);
        }, false, () => live()?.scrolls && view?.chooserWheelAt, blocked))
        .on_click((_e, cx) => {
          if (!blocked()) live().onChoose(choice, cx);
        }))
      .child(choiceIcon(choice, t))
      .child(v_flex().flex_1().min_w(0).justify_center().line_height("13px")
        .child(div().truncate().tooltip(choice.label).child(choice.label))
        .when(Boolean(choice.detail), el => el.tooltip(choice.detail)
          .child(div().truncate().text_size(TEXT.caption).text_color(t.dim).child(choice.detail))));
    options.push(motion && staggerRows ? menuRowArrival(
      choice.disabled ? div().id(`${id}-arrival-${choice.id}`).flex_none().child(row) : row,
      i, { entering: !motion.visible && !motion.exiting, exiting: motion.exiting },
    ) : row);
  }
  if (scrolls) clearScrollHover(view, listId, key => validKeys.has(key));
  else stopScrollThumbs(view, null, listId);
  const pill = highlight ? highlight.render(`${id}-highlight`, highlightedTarget, t, look, { snap, properties: ["top", "height"] }) : null;
  const onConfirm = (_event, cx) => {
    const menu = live();
    if (!menu) return;
    clearScrollHover(view, listId);
    cx.stop_propagation();
    const choice = menu.enabled[menu.index];
    if (choice) menu.onChoose(choice, cx);
  };
  const onKey = (event, cx) => {
    const menu = live();
    if (!menu) return;
    clearScrollHover(view, listId);
    const selection = { at: menu.index };
    menuKeys(event, cx, selection, menu.enabled.map((_, i) => i),
      (i, cx) => menu.onChoose(menu.enabled[i], cx), onDismiss);
    if (selection.at === menu.index) return;
    move(menu, selection.at, cx);
    const row = menu.childIndices.get(menu.enabled[selection.at]) ?? 0;
    scrollToItem(scroll, row + (pill ? 1 : 0));
  };
  const body = MenuBody({
    t, id, width, height: Math.min(height, SELECT_MENU_HEIGHT), focus, children: options,
    highlight: pill, onKey, onConfirm, scrolls, scroll, scrollbarHovered, scrollbarGuard: () => !!live()?.scrolls, view,
    onHover: onHover && ((over, cx) => { if (live()) onHover(over, cx); }),
    onWheel: onWheel && ((event, cx) => { if (live()?.scrolls) onWheel(event, cx); }),
  });
  return popup.content(v_flex().pt(offsetTop).child(motion ? motion.render(`${id}-menu`, body) : body));
}

// A changed file's colour, the same as its letter: green for new, red for gone or in
// conflict, yellow for edited.
export const markColor = (mark, t) =>
  !mark ? null : mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blockedText;

export function StatusLetter(status, t = palette()) {
  const color = markColor(status, t);
  return div()
    .w(12)
    .flex_none()
    .text_center()
    .text_size(TEXT.caption)
    .text_color(color)
    .child(status);
}
