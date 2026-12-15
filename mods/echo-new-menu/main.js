import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { checking, spaces, panes, openOverlay, closeOverlay, props, keys, shared, setShared } from "herdr";

import { windowVisible, whenWindowVisible, visibleKnownAgents, focusMainPane, glassLook, glassSurface, isScrollThumbActive, clearScrollHover, scrollToItem, menuHover, menuInset, menuRadius, menuKeys, menuRowArrival, newMenuAgentHeight, newMenuAgents, newMenuCache, newMenuHeight, newMenuRowHeight, OverlayMotion, palette, pillScrollbar, programGlyph, runTerminal, setScrollbarHover, shortcut, SlidingHighlight, stopScrollThumbs, trackScrollThumb } from "./hig-ui.js";

const NEW_MENU_OPEN = "echo-new-menu.overlay";
const DIVIDER_HEIGHT = 9, SECTION_HEAD_HEIGHT = 22;

function keyHint(name, bindings) {
  const matches = action => action === name || (name === "tab.new" && action === "echo-tabs.new-tab");
  const binding = bindings.find(item => item.section === "layout:echo" && matches(item.action))
    ?? bindings.find(item => item.section === "global" && matches(item.action));
  return binding ? shortcut(binding.keys) : "";
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    const p = props() ?? _props ?? {};
    const given = Array.isArray(p.agents);
    const cached = given ? p.agents : shared(newMenuCache)?.[where];
    this.failed = Boolean(p.failed);
    this.at = -1;
    this.motion = new OverlayMotion();
    this.highlight = new SlidingHighlight();
    this.agentHighlight = new SlidingHighlight();
    this.lastWheelAt = 0;
    this.scroll = ScrollHandle.new();
    const check = checking();
    this.agents = Array.isArray(cached) ? cached : [];
    this.ready = Array.isArray(cached) || check;
    this.overlay = p.overlay;
    this.handle = cx.focus_handle();
    if (check) return;
    if (this.overlay) {
      const prior = shared(NEW_MENU_OPEN);
      if (prior && prior !== this.overlay) closeOverlay(prior);
      setShared(NEW_MENU_OPEN, this.overlay);
    }
    this.handle.focus();
    if (given) return;
    const finish = (list, failed, cx) => {
      if (this.ready || this.closed || this.motion.exiting) return;
      clearScrollHover(this);
      this.agents = list;
      this.failed = failed;
      this.ready = true;
      this.timeout?.cancel();
      this.timeout = null;
      cx.notify();
    };
    cx.spawn(cx => whenWindowVisible(async () => {
      if (this.closed) return;
      if (!this.ready) this.timeout = cx.timer.after(350, cx => finish([], true, cx));
      try {
        const list = await visibleKnownAgents({ on: machine });
        setShared(newMenuCache, { ...shared(newMenuCache), [where]: list });
        finish(list, false, cx);
      }
      catch { finish([], true, cx); }
    }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (!checking() && this.overlay && shared(NEW_MENU_OPEN) === this.overlay) {
      setShared(NEW_MENU_OPEN, null);
    }
    this.motion.close();
    this.timeout?.cancel();
    stopScrollThumbs(this);
    this.handle.release();
    this.scroll.release();
  }

  reopen(cx) {
    if (this.closed || !this.motion.cancelDismiss(cx)) return false;
    this.handle.focus();
    return true;
  }

  dismiss(cx, action) {
    clearScrollHover(this);
    if (this.motion.exiting) return;
    const overlay = props()?.overlay ?? this.overlay;
    const tracked = overlay && shared(NEW_MENU_OPEN) === overlay;
    this.motion.dismiss(cx, () => {
      if (this.closed || (tracked && shared(NEW_MENU_OPEN) !== overlay)) return;
      if (overlay) closeOverlay(overlay);
      if (action) action();
      else if (!overlay || !shared(NEW_MENU_OPEN) || shared(NEW_MENU_OPEN) === overlay) focusMainPane();
    });
  }

  render() {
    if (this.closed) return null;
    windowVisible();
    const bindings = keys();
    const t = palette(), look = glassLook(t);
    const space = spaces().find(s => s.active);
    const installed = this.agents.filter(a => a.installed);
    const choices = newMenuAgents(this.agents);
    const icon = name => svg(`mods/echo-icons/ui/${name}.svg`).size(14).text_color(t.muted);
    const launch = (command, args) => cx => cx.spawn(c =>
      runTerminal(command, args, { space, dispatch: action => !this.closed && this.dismiss(c, action) }));
    const start = { id: "terminal", label: "Terminal", icon: svg("icons/shell.svg").size(14),
      run: launch("tab.new"), hint: keyHint("tab.new", bindings) };
    const agents = choices.map((agent, index) => ({
      id: agent.key, label: agent.name, icon: programGlyph(agent, t) ?? icon("terminal"), disabled: !agent.installed,
      hint: agent.installed ? index < 9 ? String(index + 1) : "" : "Not Installed",
      run: launch("tab.new", { name: agent.name, argv: agent.run }),
    }));
    const local = panes().filter(p => p.cwd && space?.tabs?.some(tab => tab.id === p.tab));
    const liveFolder = local.find(p => p.focused)?.cwd ?? local[0]?.cwd ?? space?.folder;
    const worktree = (action, width, height) => openOverlay({ mod: "echo-menu", kind: "dialog", frame: "none", width, height,
      props: { role: "worktree", space: space?.id, folder: liveFolder, machine: space?.machine ?? null, action } });
    const end = [
      { id: "space", label: "New Space", icon: icon("plus"), run: launch("space.new"), hint: keyHint("space.new", bindings) },
      { id: "worktree", label: "New Worktree…", icon: icon("branch"), disabled: !space, run: cx => this.dismiss(cx, () => worktree("new", 524, 404)) },
      { id: "worktree-open", label: "Open Worktree…", icon: icon("folder"), disabled: !space, run: cx => this.dismiss(cx, () => worktree("open", 624, 544)) },
    ];
    const rows = [start, ...agents, ...end];
    const enabled = rows.flatMap((row, index) => row.disabled ? [] : [index]);
    const choose = (index, cx) => {
      if (this.motion.exiting || this.closed) return;
      if (enabled.includes(index)) rows[index].run(cx);
    };
    const rowMotion = { entering: !this.motion.visible && !this.motion.exiting, exiting: this.motion.exiting };
    const draw = ({ id, icon, label, hint, disabled }, index, inset = false) => {
      const row = h_flex().id(id).h(newMenuRowHeight).when(inset, el => el.mx(menuInset)).px(8).gap(9).rounded(newMenuRowHeight / 2).role("menu_item")
        .accessibility_label(label).items_center().flex_none().text_color(disabled ? t.dim : t.foreground)
        .when(index === this.at, el => el.aria_active_descendant())
        .when(!disabled, el => el.cursor_pointer().on_hover((hover, cx) => !this.motion.exiting && !this.closed && menuHover(this, index, hover, cx,
          scrolls && index > 0 && index <= agents.length && "new-menu-agents"))
          .on_click((_e, cx) => choose(index, cx)))
        .child(icon).child(div().flex_1().truncate().child(label))
        .when(Boolean(hint), el => el.child(div().text_size(11).text_color(t.dim).child(hint)));
      return menuRowArrival(row, index, rowMotion);
    };

    const listHeight = newMenuAgentHeight(agents.length);
    const scrolls = agents.length * newMenuRowHeight > listHeight;
    const wheelSnap = Date.now() - this.lastWheelAt < 160;
    const pillRadius = newMenuRowHeight / 2;
    const scope = `${scrolls}:${agents.length}`;
    let outerTarget = null;
    if (this.at === 0) {
      outerTarget = { top: menuInset, height: newMenuRowHeight, left: menuInset, right: menuInset, radius: pillRadius, scope };
    } else if (!scrolls && this.at > 0 && this.at <= agents.length) {
      outerTarget = {
        top: menuInset + newMenuRowHeight + DIVIDER_HEIGHT + SECTION_HEAD_HEIGHT + (this.at - 1) * newMenuRowHeight,
        height: newMenuRowHeight, left: menuInset, right: menuInset, radius: pillRadius, scope,
      };
    } else if (this.at > agents.length) {
      outerTarget = {
        top: menuInset + newMenuRowHeight + DIVIDER_HEIGHT + SECTION_HEAD_HEIGHT + listHeight + DIVIDER_HEIGHT + (this.at - agents.length - 1) * newMenuRowHeight,
        height: newMenuRowHeight, left: menuInset, right: menuInset, radius: pillRadius, scope,
      };
    }
    const agentTarget = scrolls && this.at > 0 && this.at <= agents.length
      ? { top: (this.at - 1) * newMenuRowHeight, height: newMenuRowHeight, left: menuInset, right: menuInset, radius: pillRadius, scope }
      : null;
    const outerPill = this.highlight.render("new-menu-highlight", outerTarget, t, look, { snap: wheelSnap });
    const agentPill = this.agentHighlight.render("new-menu-agent-highlight", agentTarget, t, look, { snap: wheelSnap });
    const divider = () => div().h(1).mx(menuInset + 4).my(4).flex_none().bg(t.border);
    const root = glassSurface(v_flex().w_full().h(newMenuHeight(this.agents)), t, menuRadius, "popover", surface => surface
      .py(menuInset).text_size(13).role("menu").track_focus(this.handle)
      .when(Boolean(outerPill), el => el.child(outerPill))
      .on_key_down((event, cx) => {
        if (this.motion.exiting || this.closed) return;
        if (menuKeys(event, cx, this, enabled, choose, cx => this.dismiss(cx))) {
          if (this.at > 0 && this.at <= agents.length) scrollToItem(this.scroll, scrolls ? this.at : this.at - 1);
          return;
        }
        clearScrollHover(this);
        const key = event.keystroke ?? event.key;
        if (!event.is_held && /^[1-9]$/.test(key) && Number(key) <= installed.length) {
          cx.stop_propagation();
          choose(Number(key), cx);
        }
      })
      .child(draw(start, 0, true))
      .child(divider())
      .child(div().mx(menuInset).px(8).h(SECTION_HEAD_HEIGHT).flex_none().text_size(11).text_color(t.dim).child("Start an Agent"))
      .child(v_flex().id("new-menu-agents-viewport").relative().h(listHeight).flex_none().overflow_hidden()
        .when(scrolls, el => el.on_hover((hovered, cx) => !this.closed && !this.motion.exiting && setScrollbarHover(this, "new-menu-agents", hovered, cx)))
        .child(v_flex().id("new-menu-agents").relative().w_full().h(listHeight).flex_none().px(menuInset)
          .when(scrolls, el => el.overflow_y_scroll().track_scroll(this.scroll)
            .on_scroll_wheel((_e, cx) => {
              if (this.closed || this.motion.exiting) return;
              this.lastWheelAt = Date.now();
              trackScrollThumb(this, "new-menu-agents", this.scroll, cx, null, "vertical", false, true, _e?.delta);
            }))
          .when(Boolean(agentPill), el => el.child(agentPill))
          .children(agents.map((agent, index) => draw(agent, index + 1)))
          .when(!agents.length, el => el.child(h_flex().h(newMenuRowHeight).px(8).items_center().text_color(t.dim)
            .child(!this.ready ? "Checking Agents…" : this.failed ? "Could not check installed agents" : "No agents reported"))))
        .when(isScrollThumbActive(this, "new-menu-agents") || (scrolls && this.hoveredScrollbars?.has("new-menu-agents")), el => el.child(
          pillScrollbar(Scrollbar.vertical("new-menu-agents"), {
            id: "new-menu-agents", handle: this.scroll, t,
            top: 4, bottom: 4, right: 1, width: 3, trackWidth: menuInset, visible: scrolls, mode: "always", view: this,
          }))))
      .child(divider())
      .children(end.map((row, index) => draw(row, agents.length + index + 1, true))));
    return this.motion.render("new-menu", root);
  }
}
