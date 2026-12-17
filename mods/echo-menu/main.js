// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target, git? }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { WorktreeDialog } from "./worktree.js";
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import * as herdr from "herdr";
import { checking, props, closeOverlay, openOverlay, keys, terminals, spaces, panes } from "herdr";

import { focusedTabPane, classifyGitCheckout, windowVisible, whenWindowVisible, visibleExec, glassLook, glassMaterial, glassSurface, menuHover, menuInset, menuRadius, menuKeys, menuRowArrival, OverlayMotion, palette, resolveProgram, runTerminal, runWithInspector, shortcut, SlidingHighlight } from "./hig-ui.js";

// Where a space is now: its focused pane's live folder, else first live pane, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  const local = panes().filter((p) => tabs.has(p.tab) && p.cwd);
  return local.find((p) => p.focused)?.cwd || local[0]?.cwd || s.folder;
}

function copyItem(terminal) {
  return terminal ? [["Copy Terminal ID", "copy", { text: terminal, terminal }]] : [];
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      return [
        ...(inTab && herdr.shared("echo.focus-mode")
          ? [["Exit Focus Mode", "pane.zoom", { pane: tg.pane }]]
          : inTab ? [
              ["Split Right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split Down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...copyItem(term?.address ?? tg.terminal),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr Right-Click Menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send Right-Clicks to Pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send Back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close Pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "tab": {
      const local = panes().filter(pane => pane.tab === tg.id && pane.terminal);
      const lead = focusedTabPane(local) ?? local.find(pane => resolveProgram(pane)?.agent) ?? local[0];
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New Tab", "tab.new", { space: tg.space }],
        ...copyItem(tg.terminal ?? lead?.terminal),
        ["Close Tab", "tab.close", { id: tg.id }],
      ];
    }
    case "space": {
      const target = { space: tg.id, ...(tg.folder ? { folder: tg.folder, machine: tg.machine ?? null } : {}) };
      return [
        ["Open Space", "space.select", { id: tg.id }],
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New Worktree…", "worktree", { ...target, action: "new" }], ["Open Worktree…", "worktree", { ...target, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove Worktree", "worktree", { ...target, action: "remove" }]] : []),
        ["Close Space", "space.close", { id: tg.id }],
      ];
    }
    default:
      return [
        ["New Space", "space.new", {}],
        ["Keybinds", "echo-tabs.open-keybinds", {}],
        ["Theme: Dark", "app.theme", { name: "echo-dark" }],
        ["Theme: Light", "app.theme", { name: "echo-light" }],
        ["Theme: Dark Contrast", "app.theme", { name: "echo-contrast-dark" }],
        ["Theme: Light Contrast", "app.theme", { name: "echo-contrast-light" }],
      ];
  }
}

const ROW_H = 30;
const DIVIDER_H = 9;

function isDivider(list, it, i) {
  return i > 0 && (it[1].endsWith(".close") || it[1] === "echo-tabs.open-keybinds"
    || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme"));
}

function menuHeight(list) {
  const dividers = list.filter((it, i) => isDivider(list, it, i)).length;
  return 2 * menuInset + list.length * ROW_H + dividers * DIVIDER_H;
}

const menuIcons = {
  "echo-tabs.open-keybinds": "file-text",
  "app.theme": "layers",
  "pane.zoom": "square",
  "space.select": "folder",
  "terminal.park": "archive",
  worktree: "git-branch",
};

function menuIcon(command, args) {
  if (command === "copy") return "mods/echo-git/icons/copy.svg";
  const name = command === "pane.split" ? (args.direction === "down" ? "panel-bottom" : "panel-right")
    : command.endsWith(".close") ? "x"
    : command.endsWith(".rename") ? "square-pen"
    : command.endsWith(".new") ? "plus"
    : menuIcons[command] ?? "terminal";
  return `mods/echo-icons/ui/${name}.svg`;
}

function keyHint(name, args, bindings) {
  const value = args && Object.values(args)[0];
  const match = b => name === "copy" ? b.action === "echo-tabs.copy-terminal-id"
    : b.action === name || b.action === `${name}:${value}`;
  const k = bindings.find(b => b.section === "layout:echo"
    && (match(b)
      || name === "pane.close" && b.action === "echo-tabs.request-close-pane"
      || name === "tab.close" && b.action === "echo-tabs.request-close"
      || name === "tab.rename" && b.action === "echo-tabs.rename-tab"
      || name === "space.rename" && b.action === "echo-tabs.rename-space"))
    ?? bindings.find(b => b.section === "global" && match(b));
  return k ? shortcut(k.keys) : "";
}

export default class Menu extends View {
  init(_props, cx) {
    let p = props() ?? _props ?? {};
    if (p.role === "worktree") {
      this.worktree = new WorktreeDialog();
      return this.worktree.init(p, cx);
    }
    if (p.tab === "space" && !p.target?.folder) {
      const space = spaces().find(item => item.id === p.target?.id);
      if (space) p = { ...p, target: { ...p.target, folder: place(space), machine: space.machine ?? null } };
    }
    this.props = p;
    if (p.tab === "pane" && !p.glassFrame && p.overlay && !checking()) {
      const { overlay, ...rest } = p;
      this.handoff = true;
      openOverlay({ mod: "echo-menu", kind: "popup", frame: "none", width: 252,
        height: menuHeight(items(p, null)), props: { ...rest, glassFrame: true } });
      closeOverlay(overlay);
      return;
    }
    this.at = -1;
    this.highlight = new SlidingHighlight();
    this.motion = new OverlayMotion();
    this.handle = cx.focus_handle();
    this.handle.focus();
    const hasKnownGit = p.tab !== "space" || Object.hasOwn(p, "git") || checking();
    this.git = hasKnownGit ? p.git ?? null : null;
    this.ready = hasKnownGit;
    if (this.ready) return;
    const { folder, machine } = p.target ?? {};
    if (!folder) {
      this.ready = true;
      return;
    }
    cx.spawn(cx => whenWindowVisible(async () => {
      if (this.closed) return;
      this.timeout = cx.timer.after(350, c => {
        if (this.closed || this.motion.exiting) return;
        this.ready = true;
        c.notify();
      });
      const info = await classifyGitCheckout(visibleExec, folder, machine).catch(() => null);
      this.timeout?.cancel();
      this.timeout = null;
      if (this.closed || this.motion.exiting) return;
      const git = info ? info.linked ? "linked" : "main" : null;
      if (this.ready && git === this.git) return;
      const selected = this.list?.[this.at];
      this.git = git;
      this.ready = true;
      this.list = items(p, git);
      if (selected) this.at = this.list.findIndex(item => item[0] === selected[0] && item[1] === selected[1]);
      cx.notify();
    }));
  }

  close(cx) {
    if (this.worktree) return this.worktree.close(cx);
    this.closed = true;
    this.motion?.close();
    this.timeout?.cancel();
    this.handle?.release();
  }

  choose(i, cx, renderedItem) {
    if (!this.ready || this.closed || this.motion.exiting) return;
    const p = this.props;
    const it = renderedItem ?? (this.list ?? items(p, this.git))[i];
    if (!it) return;
    if (it[1] === "copy") {
      const { text } = it[2];
      cx.write_to_clipboard(text);
      const pane = panes().find(pane => pane.terminal === text);
      const tabId = p.tab === "tab" ? p.target.id : pane?.tab;
      const space = spaces().find(s => s.tabs.some(tab => tab.id === tabId));
      const tab = space?.tabs.find(tab => tab.id === tabId);
      const icon = resolveProgram(terminals().find(term => term.address === text))?.icon ?? resolveProgram(pane)?.icon;
      herdr.notify?.({ title: `Copied ${text}`, body: space?.name && tab?.name ? `${space.name} / ${tab.name} · Terminal ID` : "Terminal ID",
        level: "success", timeout: 2200, ...(icon ? { icon } : {}) });
      this.dismiss(cx, p);
      return;
    }
    if (it[1] === "tab.new" || it[1] === "space.new") {
      cx.spawn(c => runTerminal(it[1], it[2], { dispatch: action => this.dismiss(c, p, action) }));
    } else this.dismiss(cx, p, () => this.activate(p, it));
  }

  dismiss(cx, p, after) {
    if (this.closed || this.motion.exiting) return;
    this.motion.dismiss(cx, doneCx => { closeOverlay(p.overlay); after?.(doneCx ?? cx); });
  }

  activate(p, it) {
    if (it[1] === "worktree") {
      const action = it[2].action;
      openOverlay({ mod: "echo-menu", kind: "dialog", frame: "none",
        width: action === "open" ? 624 : 524, height: action === "open" ? 544 : action === "remove" ? 432 : 404,
        props: { role: "worktree", ...it[2] } });
    } else if (it[1] === "tab.rename" || it[1] === "space.rename") {
      const target = p.target ?? {};
      const prompt = it[1] === "space.rename" ? { role: "rename-space", spaceId: target.id }
        : { role: "rename-tab", spaceId: target.space, tabId: target.id };
      openOverlay({ mod: "echo-tabs", kind: "dialog", width: 484,
        frame: "none", modal: true, props: prompt });
    } else if (it[1] === "pane.zoom") {
      herdr.run(`echo-chrome.focus-pane:${it[2].pane}`);
    } else if (it[1] === "pane.split" && herdr.shared("echo.focus-mode")) {
      return;
    } else if (it[1] === "pane.close") {
      herdr.run(`echo-tabs.request-close-pane:${it[2].pane}`);
    } else if (it[1] === "tab.close" || it[1] === "space.close") {
      const target = p.target ?? {};
      const prompt = it[1] === "space.close" ? { role: "confirm-close-space", spaceId: target.id }
        : { role: "confirm-close", spaceId: target.space, tabId: target.id };
      openOverlay({ mod: "echo-tabs", kind: "dialog", width: 420,
        frame: "none", modal: true, props: prompt });
    } else runWithInspector(it[1], it[2]);
  }

  render(cx) {
    if (this.worktree) return this.worktree.render(cx);
    if (this.closed || this.handoff) return null;
    windowVisible();
    const p = this.props;
    if (!this.ready) return div().id("menu-pending").track_focus(this.handle).size_full()
      .on_key_down((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        if (e.key !== "escape" && e.keystroke !== "escape") return;
        cx.stop_propagation();
        this.dismiss(cx, p);
      });
    const bindings = keys();
    const t = palette(), look = glassLook(t);
    const list = this.list = items(p, this.git);
    const danger = glassMaterial(t, look).danger;
    const nativeFrame = p.tab === "pane" && !p.glassFrame;
    const tops = [];
    let y = 0;
    for (let i = 0; i < list.length; i++) {
      if (isDivider(list, list[i], i)) y += DIVIDER_H;
      tops.push(y);
      y += ROW_H;
    }
    const pillRadius = ROW_H / 2;
    const scope = `${p.tab ?? "global"}:${list.length}`;
    const target = this.at >= 0 && this.at < list.length
      ? { top: tops[this.at], height: ROW_H, left: 0, right: 0, radius: pillRadius, scope }
      : null;
    const highlight = this.highlight.render("menu-selection", target, t, look);
    const rowMotion = { entering: !this.motion.visible && !this.motion.exiting, exiting: this.motion.exiting };
    const menuList = v_flex().id("menu-list").relative().w_full().min_h(0)
      .when(Boolean(highlight), el => el.child(highlight))
      .children(
        list.map((it, i) => {
          const hint = keyHint(it[1], it[2], bindings);
          const row = h_flex()
            .id(`mi-${i}`)
            .h(ROW_H)
            .px(8)
            .gap(9)
            .rounded(pillRadius).role("menu_item").accessibility_label(it[0]).cursor_pointer()
            .items_center()
            .justify_between()
            .text_color(it[1].endsWith(".close") || it[2]?.action === "remove" ? danger : t.foreground)
            .when(i === this.at, el => el.aria_active_descendant())
            .on_hover((hovered, cx) => !this.closed && !this.motion.exiting && this.list[i]?.[0] === it[0] && menuHover(this, i, hovered, cx))
            .on_click((_e, cx) => !this.closed && !this.motion.exiting && this.choose(i, cx, it))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none())
            .child(div().flex_1().min_w(0).truncate().child(it[0]))
            .when(Boolean(hint), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(hint)));
          return v_flex()
            .when(isDivider(list, it, i), el => el
              .child(div().mx(7).my(4).h(1).flex_none().bg(t.border)))
            .child(menuRowArrival(row, i, rowMotion));
        }),
      );
    const contents = card => card
      .track_focus(this.handle).w_full().min_h(0).p(menuInset).text_size(13).role("menu")
      .on_key_down((e, cx) => {
        if (this.closed || this.motion.exiting) return;
        menuKeys(e, cx, this, this.list.map((_, i) => i),
          (i, cx) => this.choose(i, cx), cx => this.dismiss(cx, p));
      })
      .child(menuList);
    const root = nativeFrame ? contents(v_flex()) : glassSurface(v_flex(), t, menuRadius, "popover", contents);
    return this.motion.render("menu", root);
  }
}
