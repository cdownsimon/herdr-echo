import { glassLook, glassSurface, isScrollThumbActive, clearScrollHover, scrollToItem, menuHover, menuInset, menuRadius, menuKeys, menuRowArrival, palette, pillScrollbar, programGlyph, resolveProgram, ScrollEdges, SlidingHighlight } from "../hig-ui.js";
// The right-click menu runs in its own copy of this mod at the pointer.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { closeOverlay, props, shared } from "herdr";
import { foundEditors } from "../actions/outside.js";
import { agentName } from "../actions/agents.js";
import { isLight } from "../files/file-icons.js";
import { choiceIcon, editorIcon, TEXT } from "./ui.js";

export const MENU_WIDTH = 272, MAX_MENU_HEIGHT = 480;
const ROW_HEIGHT = 30, HEADER_HEIGHT = 22, DIVIDER_MARGIN = 4;
const DIVIDER_HEIGHT = 1 + 2 * DIVIDER_MARGIN;
const COPY_ICON = "mods/echo-git/icons/copy.svg";

export function rowMenuHeight(groups) {
  return groups.reduce((height, group, i) => height + (i ? DIVIDER_HEIGHT : 0)
    + (group.heading ? HEADER_HEIGHT : 0) + group.items.length * ROW_HEIGHT, 2 * menuInset);
}

export const contextMenuMethods = {
  menuItems(target, spaceId = this.menuSpace) {
    const local = !target.on;
    const editors = local ? foundEditors() : [];
    const file = { path: target.path, root: target.root, on: target.on };
    const groups = [];
    const section = (items, heading) => { if (items.length) groups.push({ items, heading }); };
    if (!target.dir)
      section([
        { id: "open", label: "Open", run: cx => this.openFile(file, cx) },
        { id: "open-tab", label: "Open in New Tab", iconPath: "mods/echo-icons/ui/plus.svg", run: cx => this.openInNewTab(file, cx) },
      ]);
    section([
      ...editors.map(e => ({
        id: `editor-${e.bundle}`, editor: e,
        label: `Open in ${e.name}`,
        run: () => this.openInEditor(e, target.path),
      })),
      ...(local && !target.dir
        ? [{ id: "default", label: "Open in Default App", run: () => this.openWithDefault(target.path) }]
        : []),
      ...(local ? [{ id: "reveal", iconPath: "mods/echo-icons/ui/folder.svg", label: "Show in Finder", run: () => this.revealInFinder(target.path) }] : []),
    ]);
    if (!target.dir && target.changed && shared("echo-files.has-changes"))
      section([{ id: "diff", iconPath: "mods/echo-icons/ui/git-compare.svg", label: "Show Diff", run: cx => this.showDiff(target, cx) }]);
    section([
      { id: "copy-relative", iconPath: COPY_ICON, label: "Copy Relative Path", run: cx => cx.write_to_clipboard(target.relative) },
      { id: "copy-path", iconPath: COPY_ICON, label: "Copy Full Path", run: cx => cx.write_to_clipboard(target.path) },
    ]);
    const agentItem = (address, label, accessible, program) => ({
      id: `agent-${address}`, label, accessible, program, iconPath: "mods/echo-icons/ui/terminal.svg",
      run: () => this.askForPrompt(target, address),
    });
    section(this.spaceAgents(spaceId).flatMap(a => {
      const name = agentName(a);
      const send = agentItem(a.address, name, `Send to ${name}`, resolveProgram(a));
      if (!this.spawnRun(a, target.on)) return [send];
      return [send, { ...send, id: `agent-spawn-${a.address}`, accessible: `${send.accessible} (spawn)`,
        hint: "Sub-agent", run: () => this.askForPrompt(target, `spawn:${a.address}`) }];
    }), "Send to Agent");
    section(this.newAgentChoices(target.on).map(a => {
      const name = a.displayName ?? a.name;
      return agentItem(a.address, name, `Send to new ${name}`, resolveProgram(a));
    }), "Send to New Agent");
    return groups;
  },

  menuView() {
    if (this.isClosed) return null;
    const t = palette(), look = glassLook(t), popup = props();
    const target = popup?.target ?? this.menuTarget;
    if (!this.frozenMenuItems && !target) return null;
    const groups = this.frozenMenuItems ??= this.menuItems(target);
    const items = groups.flatMap(group => group.items);
    const natural = rowMenuHeight(groups);
    const height = Math.min(MAX_MENU_HEIGHT, natural, popup?.height ?? MAX_MENU_HEIGHT);
    const scrolls = natural > height;
    const dismiss = cx => {
      clearScrollHover(this);
      if (this.isClosed) return;
      this.contextMenuMotion?.dismiss(cx, () => closeOverlay(popup?.overlay));
    };
    const choose = (i, cx) => {
      if (this.isClosed || this.contextMenuMotion.exiting || !items[i]) return;
      items[i].run(cx);
      dismiss(cx);
    };
    const children = [], rowOffsets = [];
    const arrival = {
      entering: !this.contextMenuMotion?.visible && !this.contextMenuMotion?.exiting,
      exiting: Boolean(this.contextMenuMotion?.exiting),
    };
    let y = 0;
    groups.forEach((group, i) => {
      if (i) {
        children.push(div().h(1).mx(8).my(DIVIDER_MARGIN).flex_none().bg(t.border));
        y += DIVIDER_HEIGHT;
      }
      if (group.heading) {
        children.push(h_flex().h(HEADER_HEIGHT).px(9).flex_none().items_center().text_size(11).text_color(t.dim).child(group.heading));
        y += HEADER_HEIGHT;
      }
      for (const item of group.items) {
        const index = rowOffsets.length;
        rowOffsets.push({ child: children.length, y });
        y += ROW_HEIGHT;
        const glyph = item.editor ? choiceIcon({ iconSpec: editorIcon(item.editor, {
          light: isLight(t.background), hasBetterIcons: Boolean(this.fileIcons || popup?.hasBetterIcons),
        }) }, t) : item.program && programGlyph(item.program, t, 14, t.muted);
        const row = h_flex().id(`files-menu-${item.id}`).flex_none().h(ROW_HEIGHT).px(8).gap(9)
          .items_center().rounded(ROW_HEIGHT / 2).role("menu_item").accessibility_label(item.accessible ?? item.label)
          .cursor_pointer().when(index === this.at, el => el.aria_active_descendant())
          .on_hover((hovered, cx) => {
            if (!this.isClosed && !this.contextMenuMotion?.exiting) menuHover(this, index, hovered, cx, scrolls && "files-menu-list",
              () => this.contextMenuMotion?.closed || this.contextMenuMotion?.exiting);
          })
          .on_click((_e, cx) => choose(index, cx))
          .child(glyph ?? svg(item.iconPath ?? "mods/echo-icons/ui/file-text.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)));
        children.push(menuRowArrival(row, index, arrival));
      }
    });
    this.contextMenuHighlight ??= new SlidingHighlight();
    const selected = rowOffsets[this.at];
    const selectionTarget = selected ? {
      top: selected.y, height: ROW_HEIGHT, left: menuInset, right: menuInset,
      radius: ROW_HEIGHT / 2, scope: `${items.length}:${scrolls}`,
    } : null;
    const wheelSnap = Date.now() - (this.lastMenuWheelAt ?? 0) < 160;
    const highlight = this.contextMenuHighlight.render("files-menu-selection", selectionTarget, t, look, { snap: wheelSnap });
    const list = v_flex().id("files-menu-list").relative().w_full().flex_1().min_h(0).px(menuInset)
      .when(scrolls, el => el.overflow_y_scroll().track_scroll(this.contextMenuScroll))
      // Reserve child zero so keyboard scroll indices stay stable before selection.
      .child(highlight ?? div().absolute()).children(children);
    const viewport = v_flex().id("files-menu-viewport").relative().w_full().flex_1().min_h(0).overflow_hidden().child(list);
    if (scrolls) {
      const edges = this.menuEdges ??= new ScrollEdges();
      edges.setContent(y, this.contextMenuScroll);
      if (!edges.viewport) edges.viewport = height - 2 * menuInset;
      viewport.on_size_change((size, cx) => edges.measureViewport(size, cx))
        .on_scroll_wheel((event, cx) => {
          if (this.isClosed || this.contextMenuMotion?.exiting) return;
          this.lastMenuWheelAt = Date.now();
          edges.trackWheel(event, cx, this, "files-menu-list", this.contextMenuScroll);
        })
        .on_hover((hovered, cx) => {
          if (!hovered) clearScrollHover(this);
          if (this.isClosed || this.contextMenuMotion?.exiting || this.scrollbarHovered === hovered) return;
          this.scrollbarHovered = hovered;
          cx.notify();
        });
      edges.fade(viewport, t, 0, undefined, undefined, menuInset);
      if (this.scrollbarHovered || isScrollThumbActive(this, "files-menu-list")) {
        viewport.child(pillScrollbar(Scrollbar.vertical("files-menu-list"), {
          id: "files-menu-list", handle: this.contextMenuScroll, edges, t,
          top: 10, bottom: 10, right: 1, width: 3, trackWidth: menuInset, mode: "always", view: this,
        }));
      }
    }
    const card = glassSurface(v_flex().w_full().h(height).min_h(0).overflow_hidden(), t, menuRadius, "popover", surface => surface
      .py(menuInset).role("menu").text_color(t.foreground).text_size(TEXT.tab).track_focus(this.contextMenuFocus)
      .on_key_down((event, cx) => {
        if (this.isClosed || this.contextMenuMotion?.exiting) return;
        const prior = this.at;
        menuKeys(event, cx, this, items.map((_, i) => i), choose, dismiss);
        if (scrolls && prior !== this.at) {
          const offset = rowOffsets[this.at];
          scrollToItem(this.contextMenuScroll, offset.child + 1);
          this.menuEdges.reveal(offset.y, ROW_HEIGHT, cx);
        }
      })
      .child(viewport));
    return this.contextMenuMotion.render("files-menu", card);
  },
};
