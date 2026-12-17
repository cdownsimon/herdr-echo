// The × glyph and the layout's Cmd+W both open this mod as a dialog and land
// here: the × passes role "confirm-close" with the exact space/tab it was
// clicked on, while a bare overlay (mod.open) means the active tab of the
// active space. The space menu passes role "confirm-close-space". The target
// and its displayed name are frozen, then checked again when confirming.
// Plain Return confirms an idle tab close. Active agents and spaces
// require explicit activation of the destructive button. Escape and ⌘. cancel.

import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, run, closeOverlay, checking, shared } from "herdr";
import { DIALOG_SHADOW_PAD, focusHalo, focusMainPane, glassLook, glassMaterial, glassSurface, OverlayMotion, palette, selectWithInspector, worktreeParentSpace } from "./hig-ui.js";

const FILE_MODS = new Set(["better-files", "echo-files"]);
const DIALOG_RADIUS = 26;

export function alertFooter(buttons, { stack = false, disabled = null } = {}) {
  const stacked = stack || buttons.length > 2;
  const ordered = stacked ? [...buttons].reverse() : buttons;
  let tabOrder = 0;
  const placed = ordered.map(button => {
    const sized = stacked ? button.w_full() : button.flex_1().flex_basis(0);
    return disabled?.has?.(button) ? sized.tab_stop(false) : sized.tab_index(tabOrder++);
  });
  return (stacked ? v_flex().gap(8) : h_flex().gap(10)).children(placed);
}

function isPreviewTab(spaceId, tabId) {
  for (const mod of FILE_MODS) {
    const records = Object.values(shared(mod + ".viewers") ?? {}).filter(e => e?.tab === tabId);
    if (records.length === 1 && records[0].space === spaceId && records[0].preview === true) return true;
  }
  const diffEntry = shared("echo-git.diff-tabs")?.[spaceId];
  return Boolean(diffEntry && diffEntry.tab === tabId);
}

export class CloseTabPrompt {
  constructor(p, cx, present) {
    this.overlay = p.overlay;
    this.motion = new OverlayMotion();
    this.finished = false;
    this.spaceId = null;
    this.tabId = null;
    this.name = null;
    const fromClick = p.role === "confirm-close";
    this.spaceOnly = p.role === "confirm-close-space";
    const space = fromClick || this.spaceOnly
      ? (typeof p.spaceId === "string" && p.spaceId ? spaces().find(s => s.id === p.spaceId) : null)
      : spaces().find(s => s.active);
    const tab = fromClick
      ? (typeof p.tabId === "string" && p.tabId ? space?.tabs?.find(t => t.id === p.tabId) : null)
      : (!p.role ? space?.tabs?.find(t => t.active) : null);
    if (this.spaceOnly && space) {
      this.spaceId = space.id;
      this.name = space.name;
      this.tabCount = space.tabs?.length ?? 0;
    } else if (space && tab && space.id && tab.id) {
      const all = panes();
      const fileTab = all.some(v => v.tab === tab.id && FILE_MODS.has(v.mod));
      this.spaceId = space.id;
      this.tabId = tab.id;
      this.name = present(tab, all, fileTab).name;
      this.spaceName = space.name;
      this.closesSpace = space.tabs.length <= 1;
    }
    this.focus = cx.focus_handle();
    this.cancelFocus = cx.focus_handle();
    this.confirmFocus = cx.focus_handle();
    if (!checking()) this.focus.focus(); // the root owns keys, not a button
  }

  targetSpace() {
    return this.spaceId && spaces().find(space => space.id === this.spaceId);
  }

  hasTarget(space = this.targetSpace()) {
    return Boolean(space && (this.spaceOnly || this.tabId && space.tabs?.some(tab => tab.id === this.tabId)));
  }

  isLastTab(space) {
    return space?.tabs?.length === 1 && space.tabs[0].id === this.tabId;
  }

  hasActiveAgent() {
    return panes().some(p => p.tab === this.tabId && (p.status === "working" || p.status === "blocked"));
  }

  finish(confirm, cx) {
    if (this.finished || !this.overlay) return;
    this.finished = true;
    const space = confirm ? this.targetSpace() : null;
    if (!confirm) {
      const done = () => {
        this.closed = true;
        this.motion.exiting = false;
        closeOverlay(this.overlay);
        if (!checking()) focusMainPane();
      };
      if (this.motion.visible && cx) {
        this.motion.dismiss(cx, done);
        return;
      }
      done();
      return;
    }
    this.closed = true;
    closeOverlay(this.overlay);
    if (!this.hasTarget(space)) return;
    const closingSpace = this.spaceOnly || (this.closesSpace && this.isLastTab(space));
    const parentId = closingSpace && space.active ? worktreeParentSpace(this.spaceId) : null;
    if (parentId) selectWithInspector(parentId);
    if (!this.spaceOnly && !closingSpace && space.tabs?.length > 1) {
      const idx = space.tabs.findIndex(tab => tab.id === this.tabId);
      if (idx > 0 && space.tabs[idx]?.active && isPreviewTab(space.id, this.tabId)) {
        run("tab.select", { id: space.tabs[idx - 1].id });
      }
    }
    if (this.spaceOnly) run("space.close", { id: this.spaceId, confirmed: true });
    else run("tab.close", { id: this.tabId, ...(this.closesSpace && this.isLastTab(space) ? { confirmed: true } : {}) });
  }

  close() {
    const external = !this.finished;
    this.finished = true;
    this.closed = true;
    this.motion.close();
    this.focus?.release();
    this.cancelFocus?.release();
    this.confirmFocus?.release();
    if (external && !checking()) focusMainPane();
  }

  render() {
    if (this.closed || (this.finished && !this.motion?.exiting)) return null;
    const t = palette({ dialog: true }), space = this.targetSpace(), ok = this.hasTarget(space);
    const last = ok ? this.isLastTab(space) : this.closesSpace;
    const guarded = this.spaceOnly || last || this.hasActiveAgent();
    const localPanes = this.tabId ? panes().filter(p => p.tab === this.tabId) : [];
    const modOnly = localPanes.length > 0 && localPanes.every(p => p.mod && !p.terminal);
    const look = glassLook(t), m = glassMaterial(t, look);
    const label = this.spaceOnly || last ? "Close Space" : "Close Tab";
    const name = last ? this.spaceName : this.name;
    const title = name ? `Close “${name}”?` : `${label}?`;
    let subtitle = "Its terminals and running programs will end.";
    if (!ok) subtitle = this.spaceOnly ? "This space is no longer open." : "This tab is no longer open.";
    else if (this.spaceOnly && this.tabCount === 1) subtitle = "Its tab and running programs will end.";
    else if (this.spaceOnly && this.tabCount > 1) subtitle = `Its ${this.tabCount} tabs and running programs will end.`;
    else if (last) subtitle = `Closing its last tab (“${this.name}”) will also close this space.${modOnly ? "" : " " + subtitle}`;
    else if (modOnly) subtitle = localPanes.every(p => p.mod === "echo-browser")
      ? "Your open pages stay saved in the Browser inspector." : "This tab will close.";
    const button = (id, text, primary = false) => {
      const enabled = !primary || ok;
      const activate = (_e, cx) => {
        if (this.finished || this.motion.exiting) return;
        cx.stop_propagation();
        this.finish(primary, cx);
      };
      return focusHalo(h_flex().id(id).track_focus(primary ? this.confirmFocus : this.cancelFocus)
        .accessibility_label(text).role("button").tab_stop(enabled)
        .h(32).px(12).items_center().justify_center().text_size(13)
        .when(primary, el => el.font_semibold()).when(!primary, el => el.font_medium())
        .bg(primary ? m.dangerFill : t.raised).text_color(primary ? m.dangerForeground : t.foreground)
        .when(!enabled, el => el.disabled(true).opacity(0.5))
        .when(enabled, el => el.cursor_pointer()
          .hover(style => primary ? style.opacity(0.9) : style.bg(t.hover))
          .active(style => style.opacity(0.75))
          .on_key_down((event, cx) => {
            if (!event.is_held && ["space", "enter"].includes(event.keystroke ?? event.key)) activate(event, cx);
          })
          .on_click(activate))
        .child(text), t, 14, { showFocus: enabled, color: primary ? m.dangerForeground : undefined });
    };
    const cancelBtn = button("tab-close-cancel", "Cancel");
    const confirmBtn = button("tab-close-confirm", label, true);
    const alert = glassSurface(v_flex().id("tab-close-dialog-card")
      .w_full().min_h(0), t, DIALOG_RADIUS, "dialog", surface => surface
      .px(16).pt(18).pb(12).gap(14).text_size(13)
      .child(h_flex().items_center().gap(12)
        .child(image("mods/echo-tabs/herdr.png").size(42).flex_none())
        .child(v_flex().flex_1().min_w(0).gap(5)
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
          .child(div().text_size(12).text_color(t.muted).child(subtitle))))
      .when(ok, el => el.child(div().text_size(11).text_color(t.dim)
        .child(guarded ? `Select ${label} to confirm. Esc or ⌘. cancels.` : "Return confirms. Esc or ⌘. cancels.")))
      .child(alertFooter([cancelBtn, confirmBtn], { stack: true, disabled: ok ? null : new Set([confirmBtn]) }).mx(-4)));
    const shell = div().role("alert_dialog").accessibility_label(title).w_full().min_h(0).p(DIALOG_SHADOW_PAD).track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (this.finished || this.motion.exiting) return;
        if (e.keystroke === "escape" || e.keystroke === "cmd-.") {
          cx.stop_propagation();
          this.finish(false, cx);
          return;
        }
        if (e.key !== "enter" && !/(^|-)enter$/.test(e.keystroke)) return;
        cx.stop_propagation();
        const mods = e.modifiers;
        if (e.keystroke === "enter" && !e.is_held && !mods?.platform && !mods?.control && !mods?.alt && !mods?.shift
            && ok && !guarded && !this.isLastTab(this.targetSpace())
            && this.hasTarget() && !this.hasActiveAgent()) this.finish(true, cx);
      })
      .child(alert);
    return this.motion.render("tab-close-dialog", shell);
  }
}
