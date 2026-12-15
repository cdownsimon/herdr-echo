// Liquid Glass rename dialog for tabs and spaces. Opened from context menus,
// double-clicking a tab, F2 / Shift+F2, or the Commands picker with
// props { role: "rename-tab" | "rename-space", spaceId?, tabId? }.
// Submitting an empty value resets the tab to its number or the space to its folder.

import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { spaces, panes, run, closeOverlay, checking, shared, setShared } from "herdr";
import { DIALOG_SHADOW_PAD, field, focusHalo, focusMainPane, glassSurface, narrowDialog, OverlayMotion, palette } from "./hig-ui.js";
import { alertFooter } from "./close-tab.js";

const RENAME_OVERLAY = "echo-tabs.rename-overlay";
const FILE_MODS = new Set(["better-files", "echo-files"]);
const DIALOG_RADIUS = 24;

function folderBase(path) {
  if (typeof path !== "string" || !path) return "";
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

export class RenameDialog {
  constructor(p, cx, present) {
    this.overlay = p.overlay;
    if (!checking() && this.overlay) {
      const prior = shared(RENAME_OVERLAY);
      if (prior && prior !== this.overlay) closeOverlay(prior);
      setShared(RENAME_OVERLAY, this.overlay);
    }
    this.motion = new OverlayMotion();
    this.finished = false;
    this.closed = false;
    this.isSpace = p.role === "rename-space";
    const space = typeof p.spaceId === "string" && p.spaceId
      ? spaces().find(s => s.id === p.spaceId)
      : spaces().find(s => s.active);
    const tab = this.isSpace ? null
      : (typeof p.tabId === "string" && p.tabId
        ? space?.tabs?.find(t => t.id === p.tabId)
        : space?.tabs?.find(t => t.active));
    this.spaceId = space?.id ?? null;
    this.tabId = tab?.id ?? null;
    this.wasNamed = Boolean(this.isSpace ? space?.named : tab?.named);
    let currentName = "";
    if (this.isSpace) {
      currentName = String(space?.name ?? "");
    } else if (tab) {
      const all = panes();
      const fileTab = all.some(v => v.tab === tab.id && FILE_MODS.has(v.mod));
      const presented = typeof present === "function" ? present(tab, all, fileTab)?.name : tab.name;
      currentName = String((tab.named ? tab.name : (presented || tab.name)) ?? "");
    }
    this.initialValue = currentName;
    this.value = currentName;
    this.placeholder = this.isSpace
      ? (folderBase(space?.folder) || String(space?.name ?? "") || "Space name")
      : (tab?.index != null ? `Tab ${tab.index}` : (String(tab?.name ?? "") || "Tab name"));
    this.focused = false;
    this.focus = cx.focus_handle();
    this.cancelFocus = cx.focus_handle();
    this.confirmFocus = cx.focus_handle();
    this.input = InputState.new({ value: this.value, placeholder: this.placeholder });
    this.input.on("change", (_e, c) => {
      if (this.closed || this.finished || this.motion.exiting) return;
      this.value = this.input.value();
      c.notify();
    });
    this.input.on("focus", (_e, c) => {
      if (this.closed) return;
      this.focused = true;
      c.notify();
    });
    this.input.on("blur", (_e, c) => {
      if (this.closed) return;
      this.focused = false;
      c.notify();
    });
    this.input.on("submit", (_e, c) => {
      if (!this.closed && !this.finished && !this.motion.exiting) this.finish(true, c);
    });
    if (!checking()) {
      const focusAndSelect = () => {
        if (this.closed || this.finished || this.motion.exiting) return;
        this.input?.focus();
        if (this.value.length > 0 && typeof this.input?.set_selected_range === "function") {
          this.input.set_selected_range({ start: 0, end: this.value.length });
        }
      };
      this.focus.focus();
      focusAndSelect();
      this.focusTimer = cx.timer.after(0, () => {
        this.focusTimer = null;
        focusAndSelect();
      });
    }
  }

  targetSpace() {
    return this.spaceId && spaces().find(space => space.id === this.spaceId);
  }

  hasTarget(space = this.targetSpace()) {
    return Boolean(space && (this.isSpace || (this.tabId && space.tabs?.some(tab => tab.id === this.tabId))));
  }

  finish(save, cx) {
    if (this.finished || !this.overlay) return;
    const space = save ? this.targetSpace() : null;
    if (save && !this.hasTarget(space)) return;
    this.finished = true;
    if (this.overlay && shared(RENAME_OVERLAY) === this.overlay) setShared(RENAME_OVERLAY, null);
    this.focusTimer?.cancel();
    this.focusTimer = null;
    if (!save) {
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
    const name = this.value.trim();
    if (this.wasNamed || name !== this.initialValue.trim()) {
      if (this.isSpace) run("space.rename", { id: this.spaceId, name });
      else run("tab.rename", { id: this.tabId, name });
    }
    if (!checking()) focusMainPane();
  }

  close() {
    const external = !this.finished;
    this.finished = true;
    this.closed = true;
    if (this.overlay && shared(RENAME_OVERLAY) === this.overlay) setShared(RENAME_OVERLAY, null);
    this.focusTimer?.cancel();
    this.focusTimer = null;
    this.motion.close();
    this.input?.release?.();
    this.focus?.release();
    this.cancelFocus?.release();
    this.confirmFocus?.release();
    if (external && !checking()) focusMainPane();
  }

  render() {
    if (this.closed || (this.finished && !this.motion?.exiting)) return null;
    const t = palette({ dialog: true }), space = this.targetSpace(), ok = this.hasTarget(space);
    const title = this.isSpace ? "Rename Space" : "Rename Tab";
    const helper = !ok
      ? (this.isSpace ? "This space is no longer open." : "This tab is no longer open.")
      : (this.isSpace ? "Leave empty to name after its folder." : "Leave empty to use its number.");
    const button = (id, label, primary = false) => {
      const enabled = !primary || ok;
      return focusHalo(h_flex().id(id).track_focus(primary ? this.confirmFocus : this.cancelFocus)
        .accessibility_label(label).role("button").tab_stop(enabled)
        .h(32).px(12).items_center().justify_center().text_size(13).font_medium()
        .bg(primary ? t.accent : t.raised)
        .text_color(primary ? t.accent_foreground : t.foreground)
        .when(enabled, el => el.cursor_pointer()
          .hover(style => primary ? style.opacity(0.9) : style.bg(t.hover))
          .active(style => style.opacity(0.75)))
        .when(!enabled, el => el.disabled(true).opacity(0.5))
        .on_key_down((event, cx) => {
          if (this.finished || this.motion.exiting) return;
          if (enabled && ["space", "enter"].includes(event.keystroke ?? event.key) && !event.is_held) {
            cx.stop_propagation();
            this.finish(primary, cx);
          }
        })
        .on_click((_e, cx) => {
          if (this.finished || this.motion.exiting || !enabled) return;
          cx.stop_propagation();
          this.finish(primary, cx);
        })
        .child(label), t, 12, { color: primary ? t.accent_foreground : undefined });
    };
    const cancel = button("rename-cancel", "Cancel");
    const save = button("rename-save", "Rename", true);
    const footer = alertFooter([cancel, save], { stack: narrowDialog(), disabled: ok ? null : new Set([save]) });
    const dialog = glassSurface(v_flex().id("rename-dialog-card").role("dialog")
      .accessibility_label(title).w_full().min_h(0), t, DIALOG_RADIUS, "dialog", surface => surface
      .p(12).gap(10).text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(title))
      .child(field(Input.new(this.input).id("rename-input").accessibility_label(this.isSpace ? "Space name" : "Tab name")
        .h(36).px(12).items_center(), t, this.focused, { radius: 12 }))
      .child(div().text_size(12).text_color(t.muted).child(helper))
      .child(footer.pt(2)));
    const shell = div().w_full().min_h(0).p(DIALOG_SHADOW_PAD).track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (this.finished || this.motion.exiting) return;
        const key = e.keystroke ?? e.key;
        if (key === "escape" || key === "cmd-.") {
          cx.stop_propagation();
          this.finish(false, cx);
          return;
        }
        if (e.key !== "enter" && !/(^|-)enter$/.test(key)) return;
        cx.stop_propagation();
        const mods = e.modifiers;
        if (key === "enter" && !e.is_held && !mods?.platform && !mods?.control && !mods?.alt && !mods?.shift && ok)
          this.finish(true, cx);
      })
      .child(dialog);
    return this.motion.render("rename-dialog", shell);
  }
}
