// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "echo-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, Button } from "gpui-base";
import { focused, openOverlay, panes, props, run, home, layout, setShared, settings, shared, spaces } from "herdr";

import { ControlHints, Crossfade, activityIndicator, focusHalo, glassLook, palette, programGlyph, rememberWorkspacePane, renderLook, resolveProgram, workspaceFocus } from "./hig-ui.js";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init() {
    this.hovered = false;
    this.hoveredButton = null;
    this.hints = new ControlHints();
    this.statusFade = new Crossfade();
    this.actionsFade = new Crossfade();
  }

  close() {
    this.closed = true;
    this.statusFade?.clear();
    this.actionsFade?.clear();
    this.clearCopy();
    this.hovered = false;
    this.hoveredButton = null;
    this.hints?.suppressed?.clear();
  }

  clearCopy() {
    this.copyTimer?.cancel();
    this.copyTimer = null;
    this.copied = false;
  }

  terminalId(t, pane, terminal, look, interactive, monoFont, reduced) {
    const id = `ph-id-${pane}`, solid = look.contrast || look.solid;
    const hovered = this.hoveredButton === id, copied = this.copied;
    const motion = { duration: reduced ? 0 : copied ? 140 : 160, easing: "ease-out" };
    const key = `${id}-${terminal}`;
    const chip = focusHalo((interactive ? Button.new(id) : h_flex()).relative().flex_none().h(24).px(8).gap(4).items_center()
      .font_family(monoFont).text_size(11).text_color(copied ? t.foreground : t.muted),
      t, 12, { showFocus: !(hovered || this.pointerFocusButton === id) });
    if (!interactive) return chip.child(div().size(10).flex_none()).child(terminal);
    chip.child(div().id(`${key}-fill`).absolute().inset_0().rounded(12)
      .bg(solid ? t.selected : look.dark ? "#7fb59930" : "#38755622")
      .opacity(copied ? 1 : 0).transition("opacity", motion))
      .child(div().relative().size(10).flex_none()
        .child(div().id(`${key}-copy`).size(10).opacity(hovered && !copied ? 1 : 0)
          .transition("opacity", { duration: reduced ? 0 : 80, easing: "ease-out" })
          .when(hovered && !copied, el => el.child(svg("mods/echo-git/icons/copy.svg").size(10))))
        .child(div().id(`${key}-check`).absolute().top(0).left(0).h(10).w(copied ? 10 : 0).overflow_hidden()
          .transition("width", copied ? motion : 0)
          .when(copied, el => el.role("status").accessibility_label(`Copied Terminal ID ${terminal}`)
            .child(svg("mods/echo-pane/check.svg").size(10).flex_none()
              .text_color(solid ? t.done : look.dark ? "#a3e5b7" : "#24733e")))))
      .child(terminal);
    chip.role("button").accessibility_label(`Copy Terminal ID ${terminal}`).cursor_pointer()
      .when(!this.copied, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
      .active(s => s.bg(t.selected))
      .on_mouse_down("left", (_e, cx) => {
        if (this.closed) return;
        cx.stop_propagation();
        this.pointerFocusButton = id;
        this.hints.press(id, cx);
      })
      .on_click((_e, cx) => {
        if (this.closed || this.terminal !== terminal) return;
        cx.stop_propagation();
        cx.write_to_clipboard(terminal);
        this.copied = true;
        this.copyTimer?.cancel();
        this.copyTimer = cx.timer.after(1200, done => {
          if (this.closed) return;
          this.copyTimer = null;
          this.copied = false;
          done.notify();
        });
        cx.notify();
      });
    return this.hints.attach(chip, id, `Copy ${terminal}`).on_hover((over, cx) => {
      if (this.closed) return;
      const unsuppressed = !over && this.hints.suppressed.delete(id);
      const was = this.hoveredButton === id;
      if (over && !was) this.hoveredButton = id;
      else if (!over && was) this.hoveredButton = null;
      else if (!unsuppressed) return;
      cx.notify();
    });
  }

  button(t, id, icon, command, args, look = glassLook(t)) {
    const [label, tip] = {
      "split-right": ["Split Right", "Split Right (⌘D)"],
      "split-down": ["Split Down", "Split Down (⌘⇧D)"],
      zoom: command === "pane.zoom" ? ["Zoom Pane", "Zoom Pane (⌘⇧↩)"] : ["Enter Focus Mode", "Enter Focus Mode (⌘⇧↩)"],
      unzoom: command === "pane.zoom" ? ["Exit Zoom", "Exit Zoom (⌘⇧↩)"] : ["Exit Focus Mode", "Exit Focus Mode (⌘⇧↩)"],
      close: ["Close Pane", "Close Pane (⌘⇧W)"],
    }[icon];
    const isClose = icon === "close";
    const isHovered = this.hoveredButton === id;
    const base = Button.new(id).size(24).items_center().justify_center()
      .role("button")
      .accessibility_label(label)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => { if (this.closed) return; cx.stop_propagation(); this.pointerFocusButton = id; this.hints.press(id, cx); })
      .on_click((_e, cx) => {
        if (this.closed) return;
        cx.stop_propagation();
        if (command !== "pane.split" || !shared("echo.focus-mode")) run(command, args);
      });
    let styled;
    if (isClose) {
      const solidClose = look.contrast || look.solid;
      const closeInk = solidClose ? t.foreground : (look.dark ? "#f5f5f7" : "#1d1d1f");
      const closeHover = s => s.bg(solidClose ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
        .border_color(solidClose ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
      const closeActive = s => s.bg(solidClose ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
        .border_color(solidClose ? t.border : (look.dark ? "#ffffff36" : "#00000022"));
      styled = base.rounded(12).border_1().border_color("#00000000")
        .text_color(t.dim)
        .when(isHovered, closeHover)
        .hover(closeHover)
        .active(closeActive)
        .child(svg(`mods/echo-pane/${icon}.svg`).size(13).text_color(isHovered ? closeInk : t.dim));
    } else {
      styled = focusHalo(base
        .text_color(isHovered ? t.foreground : t.dim)
        .when(isHovered, s => s.bg(t.hover))
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .active(s => s.bg(t.selected))
        .child(svg(`mods/echo-pane/${icon}.svg`).size(13).text_color(isHovered ? t.foreground : t.dim)),
        t, 12, { showFocus: !(isHovered || this.pointerFocusButton === id) });
    }
    return this.hints.attach(styled, id, tip).on_hover((over, cx) => {
      if (this.closed) return;
      const unsuppressed = !over && this.hints.suppressed.delete(id);
      const was = this.hoveredButton === id;
      if (over && !was) this.hoveredButton = id;
      else if (!over && was) this.hoveredButton = null;
      else if (!unsuppressed) return;
      cx.notify();
    });
  }

  render(cx) {
    if (this.closed) return div();
    const t = palette();
    const all = panes();
    const paneId = props()?.pane;
    const p = all.find(pane => pane.pane === paneId);
    const terminal = typeof p?.terminal === "string" && p.terminal.length ? p.terminal : null;
    if (this.terminal !== terminal) {
      this.clearCopy();
      this.terminal = terminal;
    }
    if (!p) return div();
    const head = p.mod === "echo-git" || p.mod === "echo-files"
      ? shared("echo.pane-heads")?.[p.pane] : null;
    const browser = p.mod === "echo-browser";
    const diff = p.mod === "echo-git" ? head : null;
    const modName = ({
      "echo-browser": "Browser",
      "better-files": "Files",
      "better-changes": "Changes",
      "git-graph": "Git History",
      "echo-files": "Files",
      "echo-git": diff?.title || "Source Control",
    })[p.mod];
    const program = browser ? { icon: "mods/echo-icons/ui/globe.svg", tint: true } : resolveProgram(p);
    const name = head?.title || modName || ((program?.agent || program?.shell) && program.name) || p.title || program?.name || "Shell";
    const focus = focused();
    let paneActive = Boolean(p.focused);
    if (focus?.pane) {
      if (focus.pane === p.pane) {
        const spaceId = focus.space ?? spaces().find(item => item.tabs.some(tab => tab.id === p.tab))?.id;
        if (spaceId) rememberWorkspacePane(spaceId, p.tab, p.pane);
      } else if (focus.space && focus.tab && all.some(item => item.pane === focus.pane && item.tab === focus.tab)) {
        rememberWorkspacePane(focus.space, focus.tab, focus.pane);
      }
    } else if (!paneActive && focus?.pane === null) {
      const space = spaces().find(item => item.tabs.some(tab => tab.id === p.tab));
      const activePane = space ? workspaceFocus(space, all, focus).pane : null;
      paneActive = activePane?.pane === p.pane;
    }
    let split = false;
    if (!p.zoomed) {
      let tabPaneCount = 0;
      for (const item of all) if (item.tab === p.tab && ++tabPaneCount > 1) { split = true; break; }
    }
    const subdued = split && !paneActive;
    const titleColor = subdued ? t.dim : t.foreground;
    const frame = renderLook(t), { look, reduced } = frame;
    const monoFont = terminal ? (settings()?.font_family ?? settings()?.font ?? "monospace") : null;
    const pic = head?.icon
      ? (head.color ? image(head.icon) : svg(head.icon).text_color(titleColor)).size(14).flex_none()
      : programGlyph(program, t, 14, titleColor, frame.active);
    if (pic && subdued && !program?.tint && !program?.shell) pic.opacity(0.55);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const statusKey = st === "working" || st === "blocked" || st === "done" ? st : "";
    const statusView = value => {
      if (value === "working") return h_flex().h(18).items_center().child(activityIndicator(t).size(12).flex_none());
      if (value === "blocked") return h_flex().h(18).flex_none().items_center().role("image").accessibility_label("Needs You").tooltip("Needs You")
        .child(svg("mods/echo-pane/warning.svg").size(14).flex_none().text_color(t.blocked));
      if (value === "done") return h_flex().h(18).items_center().child(div().size(7).flex_none().rounded(4).bg(t.done));
      return div().h(18);
    };
    const showActions = Boolean(this.hovered || paneActive);
    const focusMode = shared("echo.focus-mode");
    const nativeZoom = !focusMode && (split || p.zoomed);
    const actionIcons = [
      ...(!focusMode ? [
        [`ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }],
        [`ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }],
      ] : []),
      [`ph-z-${pane}`, (nativeZoom ? p.zoomed : focusMode?.active) ? "unzoom" : "zoom",
        nativeZoom ? "pane.zoom" : `echo-chrome.focus-pane:${pane}`, nativeZoom ? { pane } : undefined],
      [`ph-x-${pane}`, "close", `echo-tabs.request-close-pane:${pane}`],
    ];
    const actionRow = (shown, interactive = false) => {
      // The outgoing fade is absolute. Its invisible in-flow twin keeps the same natural width.
      const row = h_flex().gap(8).items_center().when(!shown, el => el.invisible());
      if (terminal) row.child(this.terminalId(t, pane, terminal, look, interactive, monoFont, reduced))
        .child(div().w(1).h(12).flex_none().bg(t.border));
      if (!shown && !interactive) {
        // Reserve each 24px button and the 8px gaps without allocating hidden SVGs.
        return row.child(div().w(actionIcons.length * 32 - 8).h(24).flex_none());
      }
      return row.children(actionIcons.map(([id, icon, cmd, args]) => interactive
        ? this.button(t, id, icon, cmd, args, look)
        : h_flex().size(24).items_center().justify_center().rounded(12)
          .child(svg(`mods/echo-pane/${icon}.svg`).size(13).text_color(t.dim))));
    };
    return h_flex()
      .id(`pane-head-${pane}`)
      .relative()
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => {
        if (this.closed) return;
        const buttonReset = !hovered && (this.hoveredButton !== null || this.hints.suppressed.size > 0);
        if (Boolean(this.hovered) === hovered && !buttonReset) return;
        this.hovered = hovered;
        if (!hovered) {
          this.hoveredButton = null;
          this.pointerFocusButton = null;
          this.hints.suppressed.clear();
        }
        if (!paneActive || buttonReset) cx.notify();
      })
      .on_click(() => { if (!this.closed) run("pane.focus", { pane }); })
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(titleColor).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(head?.detail ?? folder(p.cwd)))
      .when(diff?.add > 0, el => el.child(div().flex_none().text_color(t.ansi2).child(`+${diff.add}`)))
      .when(diff?.del > 0, el => el.child(div().flex_none().text_color(t.ansi1).child(`−${diff.del}`)))
      .when(Boolean(diff?.previewFile), el => el.child(focusHalo(h_flex().id(`diff-preview-file-${pane}`).flex_none().h(24).px(9).items_center()
        .role("button").cursor_pointer().text_color(t.muted)
        .hover(button => button.bg(t.hover).text_color(titleColor))
        .active(button => button.bg(t.selected))
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          const pf = diff.previewFile;
          if (!pf?.path || !pf?.space) return;
          openOverlay({
            mod: "echo-files",
            kind: "popup",
            frame: "none",
            width: 1,
            height: 1,
            props: {
              mode: "open-file",
              space: pf.space,
              file: { path: pf.path, root: pf.root, on: pf.on ?? null },
            },
          });
        }).child("Preview"), t, 12)))
      .when(Boolean(diff), el => el.child(focusHalo(h_flex().id(`diff-full-file-${pane}`).flex_none().h(24).px(9).items_center()
        .role("button").cursor_pointer().aria_selected(Boolean(diff.full)).text_color(t.muted)
        .when(diff.full, button => button.bg(t.selected).text_color(titleColor))
        .hover(button => button.bg(t.hover).text_color(titleColor))
        .active(button => button.bg(t.selected))
        .on_click((_e, cx) => {
          if (this.closed) return;
          cx.stop_propagation();
          setShared("echo-git.full-file", !diff.full);
          cx.notify();
        }).child("Full File"), t, 12)))
      .when(Boolean(statusKey || this.statusFade.old !== undefined || this.statusFade.seeding || (this.statusFade.scope === pane && this.statusFade.value)),
        el => el.child(this.statusFade.render(`pane-status-${pane}`, statusKey, statusView(statusKey), statusView, { scope: pane }).flex_none()))
      .child(div().id(`ph-actions-${pane}`).h(24).flex_none()
        .child(this.actionsFade.render(`ph-actions-fade-${pane}`, showActions, actionRow(showActions, showActions), actionRow, { scope: pane, settle: false })));
  }
}
