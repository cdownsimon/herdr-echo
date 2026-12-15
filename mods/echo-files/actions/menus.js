// The one popup open at a time, shared by every chooser in the panel.
import { ScrollHandle } from "gpui-base";
import { OverlayMotion, SlidingHighlight, clearScrollHover, scrollToItem, stopScrollThumbs, trackScrollThumb } from "../hig-ui.js";
import { Select } from "../views/ui.js";

export const menuMethods = {
  chooser({ id, choices, value, onChoose, triggerFocus, ...rest }) {
    const enabled = choices.filter(choice => !choice.disabled);
    const open = this.openMenu === id;
    const motion = open ? this.chooserMotion ??= new OverlayMotion() : null;
    const listId = `${id}-menu-list`;
    const gen = this._selectGen ??= 0;
    const ownerMenu = this.openMenu;
    const isLiveOwner = () => !this.closed && !this.isClosed && this._selectGen === gen
      && this.openMenu === ownerMenu && (!open || this.chooserMotion === motion);
    const live = () => {
      const menu = this._selectLive?.get(listId);
      return isLiveOwner() && open && !motion.closed && !motion.exiting && menu?.gen === gen ? menu : null;
    };
    this.chooserHighlight ??= new SlidingHighlight();
    const childIndexOf = choice => {
      if (!choice) return 1;
      let idx = 1;
      for (const c of choices) {
        if (c.divided) idx++;
        if (c === choice) return idx;
        idx++;
      }
      return 1;
    };
    const wheelSnap = Boolean(this.chooserWheelAt && Date.now() - this.chooserWheelAt < 160);
    const snap = Boolean(this.chooserMountSnap || wheelSnap);
    if (open) this.chooserMountSnap = false;
    const dismiss = (cx, action) => {
      if (!live()) return;
      // The current popup may still cancel its own dismissal until the animation ends.
      this._selectLive = null;
      stopScrollThumbs(this, cx, listId);
      motion.dismiss(cx, doneCx => {
        if (!isLiveOwner()) return;
        this._selectGen++;
        const activeCx = doneCx ?? cx;
        stopScrollThumbs(this, activeCx, listId);
        this.openMenu = null;
        this.chooserMotion = null;
        this.chooserScrollbarHovered = false;
        this.syncDockPopoverState?.(false, activeCx);
        action?.(activeCx);
        triggerFocus?.focus();
        activeCx.notify();
      });
    };
    return Select({
      id,
      choices,
      value,
      triggerFocus,
      ...rest,
      open,
      motion,
      isLiveOwner,
      highlight: this.chooserHighlight,
      highlightScope: `${id}:${this.chooserOpenSeq ?? 0}`,
      snap,
      index: this.menuIndex ?? 0,
      focus: this.menuFocus,
      scroll: open ? (this.chooserScroll ?? null) : null,
      view: this,
      scrollbarHovered: Boolean(this.chooserScrollbarHovered),
      onHover: (hovered, cx) => {
        if (!hovered) clearScrollHover(this, listId);
        if (this.chooserScrollbarHovered === hovered) return;
        this.chooserScrollbarHovered = hovered;
        cx.notify();
      },
      onWheel: (_e, cx) => {
        this.chooserWheelAt = Date.now();
        trackScrollThumb(this, listId, this.chooserScroll, cx, null, "vertical", false, true, _e?.delta);
      },
      onOpenChange: (show, cx) => {
        if (show === (open && !motion.exiting)) return;
        this._selectGen++;
        if (show && this.openMenu === id && this.chooserMotion?.exiting) {
          this.chooserMotion.cancelDismiss(cx);
          this.chooserScrollbarHovered = false;
          this.menuFocus?.focus();
          return;
        }
        const prevMenu = this.openMenu;
        this._selectLive = null;
        this.chooserMotion?.close();
        this.chooserMotion = null;
        this.openMenu = show ? id : null;
        this.chooserScrollbarHovered = false;
        this.syncDockPopoverState?.(Boolean(this.openMenu), cx);
        if (prevMenu && (!show || prevMenu !== id)) stopScrollThumbs(this, cx, `${prevMenu}-menu-list`);
        if (show) {
          this.chooserOpenSeq = (this.chooserOpenSeq ?? 0) + 1;
          this.chooserMountSnap = true;
          this.chooserWheelAt = 0;
          this.chooserScroll ??= ScrollHandle.new();
          this.menuFocus?.focus();
        }
        this.menuIndex = Math.max(0, enabled.findIndex(choice => choice.id === value));
        if (show && enabled.length > 0) scrollToItem(this.chooserScroll, childIndexOf(enabled[this.menuIndex]));
        cx.notify();
      },
      onDismiss: dismiss,
      onMove: (index, cx) => {
        if (!live()) return;
        this.chooserMountSnap = false;
        this.menuIndex = index;
        cx.notify();
      },
      onChoose: (choice, cx) => {
        if (this.isClosed) return;
        dismiss(cx, activeCx => onChoose(choice.id, activeCx));
      },
    });
  },
};
