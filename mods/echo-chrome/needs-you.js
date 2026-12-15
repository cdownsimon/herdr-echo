import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, panes, setShared, settings, shared, spaces, terminals } from "herdr";
import { withAlpha,
  agentTitleIsPath, cleanAgentTitle, focusMainPane, glassLook, glassSurface, isScrollThumbActive, clearScrollHover, scrollToItem, menuHover, menuKeys, menuRowArrival, openAgentPeek,
  OverlayMotion, palette, pillScrollbar, programGlyph, resolveProgram, runWithInspector, safeZoom, setScrollbarHover, SlidingHighlight, stopScrollThumbs, trackScrollThumb,
} from "./hig-ui.js";

export const NEEDS_YOU_WIDTH = 304;
export const needsYouOverlayKey = "echo-chrome.needs-you-overlay";
export const needsYouExitingKey = "echo-chrome.needs-you-exiting";
export const needsYouSuppressKey = "echo-chrome.needs-you-suppress";
const POPOVER_RADIUS = 20, POPOVER_INSET = 5, ROW_H = 44, HEADER_H = 22, MAX_ROWS = 6, WHEEL_SNAP_MS = 160;
const ROW_RADIUS = POPOVER_RADIUS - POPOVER_INSET;
const LIST = "needs-you-list";
export const needsYouMenuHeight = count => 2 * POPOVER_INSET + HEADER_H + Math.min(MAX_ROWS, Math.max(1, count)) * ROW_H;

function titleOf(entry, program, pane, tab) {
  const raw = entry.title || pane?.title;
  const title = !agentTitleIsPath(raw, program, entry.app) && cleanAgentTitle(raw, program, entry.app);
  return title || entry.pane_name || pane?.name || entry.tab_name || tab?.name || entry.name
    || program?.name || entry.address || pane?.terminal;
}

export function collectBlocked(allAgents, allPanes, allTerms, allSpaces) {
  const byAgent = new Map(allAgents.map(agent => [agent.address, agent]));
  const byPane = new Map(allPanes.map(pane => [pane.terminal, pane]));
  const byTerm = new Map(allTerms.map(term => [term.address, term]));
  const bySpace = new Map(allSpaces.map(space => [space.id, space]));
  const byTab = new Map();
  for (const space of allSpaces) for (const tab of space.tabs ?? []) byTab.set(tab.id, { tab, space });

  function context(entry, pane) {
    const location = byTab.get(entry.tab ?? pane?.tab);
    const space = bySpace.get(entry.space ?? pane?.space) ?? location?.space;
    const program = resolveProgram(entry);
    return { program, title: titleOf(entry, program, pane, location?.tab),
      spaceName: entry.space_name || pane?.space_name || space?.name || "", activeSpace: Boolean(space?.active) };
  }

  const items = allAgents.filter(agent => agent.status === "blocked").map(agent => ({
    address: agent.address, terminal: null, sub: false, focused: Boolean(agent.focused),
    ...context(agent, byPane.get(agent.address)),
  }));
  for (const term of allTerms) {
    if (term.state !== "live" || term.status !== "blocked" || byAgent.has(term.address) || byPane.has(term.address)) continue;
    const item = { ...context(term), address: term.address, terminal: term, sub: true, focused: Boolean(term.focused), parentLabel: "" };
    const seen = new Set([term.address]);
    let parent = term.parent;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const pane = byPane.get(parent), agent = byAgent.get(parent), terminal = byTerm.get(parent);
      const entry = agent ?? pane ?? terminal;
      if (!entry) break;
      const info = context(entry, pane);
      item.parentLabel ||= info.title;
      if (info.spaceName) {
        item.spaceName = info.spaceName;
        item.activeSpace = info.activeSpace;
        break;
      }
      parent = terminal?.parent;
    }
    items.push(item);
  }
  return items.sort((a, b) => Number(b.activeSpace) - Number(a.activeSpace));
}

export function liveBlocked() {
  const allAgents = agents(), allTerms = terminals();
  if (!allAgents.some(agent => agent.status === "blocked")
      && !allTerms.some(term => term.state === "live" && term.status === "blocked")) return [];
  return collectBlocked(allAgents, panes(), allTerms, spaces());
}

export function activateBlocked(item) {
  if (item.sub) return openAgentPeek(item.terminal.address);
  return runWithInspector("agent.focus", { terminal: item.address });
}

function accentPill(label, t, dark) {
  return h_flex().flex_none().h(18).px(7).rounded(9).items_center().text_size(10).font_medium()
    .text_color(t.accent).bg(withAlpha(t.accent, dark ? "24" : "18")).border_1()
    .border_color(withAlpha(t.accent, dark ? "48" : "36")).child(label);
}

export class NeedsYouMenu {
  init(p, cx) {
    this.overlay = p.overlay;
    this.motion = new OverlayMotion();
    this.highlight = new SlidingHighlight();
    this.scroll = ScrollHandle.new();
    this.focus = cx.focus_handle();
    this.at = 0;
    this.lastWheelAt = 0;
    this.closed = false;
    this.suppressFocusRestore = false;
    if (!checking()) this.focus.focus();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.motion.close();
    stopScrollThumbs(this);
    this.scroll.release();
    this.focus.release();
    if (shared(needsYouOverlayKey) === this.overlay) setShared(needsYouOverlayKey, null);
    if (shared(needsYouExitingKey) === this.overlay) setShared(needsYouExitingKey, null);
    const suppressed = shared(needsYouSuppressKey);
    const suppressList = Array.isArray(suppressed) ? suppressed : [];
    const wasSuppressed = suppressList.includes(this.overlay);
    if (wasSuppressed) {
      const remaining = suppressList.filter(id => id !== this.overlay);
      setShared(needsYouSuppressKey, remaining.length ? remaining : null);
    }
    if (!this.suppressFocusRestore && !wasSuppressed && !checking() && shared("layout") === "echo"
        && shared(needsYouOverlayKey) == null) {
      focusMainPane();
    }
  }

  dismiss(cx, after) {
    clearScrollHover(this);
    if (this.closed || this.motion.exiting) return;
    if (shared(needsYouOverlayKey) === this.overlay) setShared(needsYouOverlayKey, null);
    setShared(needsYouExitingKey, this.overlay);
    this.suppressFocusRestore = Boolean(after);
    this.motion.dismiss(cx, () => {
      const suppressed = shared(needsYouSuppressKey);
      const skipAfter = Array.isArray(suppressed) && suppressed.includes(this.overlay);
      closeOverlay(this.overlay);
      if (!skipAfter) after?.();
    });
  }

  choose(address, cx) {
    if (this.closed || this.motion.exiting) return;
    this.dismiss(cx, () => {
      const current = liveBlocked().find(item => item.address === address);
      if (current) activateBlocked(current);
      else if (!checking() && shared("layout") === "echo") focusMainPane();
    });
  }

  row(item, index, t, look, scrolls) {
    const selected = index === this.at;
    const subtitle = [item.spaceName, item.parentLabel && item.parentLabel !== item.spaceName ? item.parentLabel : null, item.sub && "Sub-agent"].filter(Boolean).join(" · ");
    const badge = item.sub ? "Peek" : item.focused ? "Current" : null;
    const row = h_flex().id(`needs-you-row-${item.address}`).h(ROW_H).flex_none().rounded(ROW_RADIUS).px(14).gap(9)
      .items_center().cursor_pointer().role("menu_item").accessibility_label([item.title, subtitle].filter(Boolean).join(", "))
      .when(selected, el => el.aria_active_descendant())
      .on_hover((hovered, cx) => !this.closed && !this.motion.exiting && menuHover(this, index, hovered, cx, scrolls && LIST))
      .on_click((_event, cx) => !this.closed && !this.motion.exiting && this.choose(item.address, cx))
      .child(programGlyph(item.program, t, 15) ?? svg("mods/echo-icons/ui/terminal.svg").size(14).flex_none().text_color(t.muted))
      .child(v_flex().min_w(0).flex_1().justify_center()
        .child(div().truncate().tooltip(item.title).text_size(12.5).font_medium().text_color(t.foreground).child(item.title))
        .child(div().truncate().text_size(11).text_color(t.dim).child(subtitle)))
      .child(badge ? accentPill(badge, t, look.dark) : div().size(6).flex_none().rounded(3).bg(t.blocked));
    return menuRowArrival(row, index, { entering: !this.motion.visible && !this.motion.exiting, exiting: this.motion.exiting });
  }

  render() {
    if (this.closed) return null;
    const t = palette(), look = glassLook(t), items = liveBlocked();
    const selected = this.items?.[this.at]?.address;
    const index = items.findIndex(item => item.address === selected);
    this.at = index >= 0 ? index : Math.max(0, Math.min(this.at, items.length - 1));
    clearScrollHover(this, LIST, i => items[i]?.address === this.items?.[i]?.address);
    this.items = items;
    // The popup can be shorter than six rows if more agents block after it opens.
    const scrolls = items.length * ROW_H > (this.listHeight ?? MAX_ROWS * ROW_H) + 0.5;
    const scope = items.map(item => item.address).join("\0");
    const scrolling = scrolls && this.lastWheelAt > 0 && Date.now() - this.lastWheelAt < WHEEL_SNAP_MS;
    const target = items.length
      ? { top: this.at * ROW_H, height: ROW_H, left: POPOVER_INSET, right: POPOVER_INSET, radius: ROW_RADIUS, scope }
      : null;
    const highlight = this.highlight.render("needs-you-selection", target, t, look, { snap: scrolling });
    const list = v_flex().id(LIST).relative().flex_1().min_h(0).w_full()
      .px(POPOVER_INSET)
      .overflow_y_scroll().track_scroll(this.scroll)
      .when(scrolls, el => el.on_scroll_wheel((_e, cx) => {
        if (this.closed || this.motion.exiting) return;
        this.lastWheelAt = Date.now();
        trackScrollThumb(this, LIST, this.scroll, cx, null, "vertical", false, true, _e?.delta);
      }))
      .when(Boolean(highlight), el => el.child(highlight))
      .children(items.map((item, index) => this.row(item, index, t, look, scrolls)))
      .when(!items.length, el => el.child(h_flex().id("needs-you-empty").h(ROW_H).flex_none().px(8).items_center().text_size(12).text_color(t.dim)
        .child("All caught up").on_click((_event, cx) => !this.closed && !this.motion.exiting && this.dismiss(cx))));
    const card = v_flex().size_full().max_h(needsYouMenuHeight(items.length)).min_h(0).overflow_hidden();
    const surface = glassSurface(card, t, POPOVER_RADIUS, "popover", el => el.py(POPOVER_INSET)
      .role("menu").accessibility_label("Needs you").track_focus(this.focus)
      .on_key_down((event, cx) => {
        if (this.closed || this.motion.exiting) return;
        const key = event.keystroke ?? event.key;
        menuKeys(key === "space" ? { keystroke: "enter", is_held: event.is_held } : event, cx, this,
          items.map((_, index) => index), (i, cx) => this.choose(items[i].address, cx), cx => this.dismiss(cx));
        if (items.length && (key === "up" || key === "down")) scrollToItem(this.scroll, this.at + 1);
      })
      .child(h_flex().relative().h(HEADER_H).flex_none().mx(POPOVER_INSET).px(8).items_center().justify_between()
        .child(div().text_size(10).font_semibold().text_color(t.blocked).child("NEEDS YOU"))
        .child(div().text_size(10).text_color(t.dim).child(`${items.length} waiting`)))
      .child(v_flex().id("needs-you-viewport").relative().flex_1().min_h(0).overflow_hidden()
        .on_size_change(({ height }, cx) => {
          if (this.closed || this.motion.exiting) return;
          const logicalHeight = height / safeZoom();
          this.listHeight = logicalHeight;
          if (scrolls !== (items.length * ROW_H > logicalHeight + 0.5)) cx.notify();
        })
        .on_hover((hovered, cx) => !this.closed && !this.motion.exiting && setScrollbarHover(this, LIST, hovered, cx))
        .child(list)
        .when(isScrollThumbActive(this, LIST) || (scrolls && this.hoveredScrollbars?.has(LIST)), el => el.child(
          pillScrollbar(Scrollbar.vertical(LIST), {
            id: LIST, handle: this.scroll, t,
            top: 4, bottom: 10, right: 1, width: 3, trackWidth: POPOVER_INSET, visible: scrolls, mode: "always", view: this,
          })))));
    return this.motion.render("needs-you-menu", surface);
  }
}
