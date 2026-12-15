// The PDF reader's document canvas: the shared zoom/pan viewport plus page
// navigation by scroll and arrow keys, scoped to the PDF preview. Scrolling
// turns at most one page per uninterrupted burst — a rapid notch train or a
// fast physical swipe is one burst, not one page per packet — and the latch
// re-arms 250 ms after the last packet with real motion, or sooner when a
// genuinely new touch begins. While zoomed the same input pans first, and an
// edge turn needs that quiet pause; panning keeps working even on a spent
// burst. Unmodified Up/Down step a page only when the canvas itself holds the
// keyboard — nothing global, nothing autofocused.
import { div } from "gpui-kit";
import { ImageViewport } from "./image-viewport.js";

const TURN = 40; // px of one-direction precise scroll that turns a page
const QUIET = 250; // ms without motion packets that ends a scroll burst
const NOTCH_PX = 30; // fallback panning unit when a notch carries no px delta
const RECONTACT = 60; // ms after an end packet in which a `started` can still
// be synthesized momentum rather than a genuinely new contact

export class PdfViewport extends ImageViewport {
  constructor(pdf, cx) {
    super(cx);
    this.pdf = pdf;
    this.focus = cx.focus_handle();
    this.gesture = null; // the live scroll burst: {at, acc, blocked, endedAt}
  }

  close() {
    this.focus?.release?.();
    super.close();
  }

  ready() {
    const p = this.pdf;
    return !p.closed && !p.error && !!p.asset && p.shown === p.page;
  }

  // A dedicated transparent surface takes the wheel — persistent above the
  // leaf rasters that swap and decode on every page turn, so the same point
  // keeps scrolling without a click or hover to re-acquire the target.
  render(path, placeholder, options = null) {
    return super
      .render(path, placeholder, div().id("pdf-scroll-surface").absolute().inset_0(), options)
      .track_focus(this.focus)
      .tab_stop(true)
      .accessibility_label("PDF page")
      .on_key_down((e, cx) => this.key(e, cx));
  }

  down(e, cx) {
    if (!this.pdf.closed) this.focus.focus();
    super.down(e, cx);
  }

  key(e, cx) {
    const dir = e.keystroke === "up" ? -1 : e.keystroke === "down" ? 1 : 0;
    if (!dir || this.pdf.closed || this.pdf.error || !this.focus.is_focused()) return;
    cx.stop_propagation();
    if (!e.is_held && this.ready()) this.pdf.go(this.pdf.page + dir, cx);
  }

  // Motion packets within QUIET ms of each other — any phase, either input
  // unit — belong to one burst; `at` tracks the last packet that carried
  // real motion, so terminal and placeholder packets never postpone the
  // re-arm. A `started` RECONTACT ms or more after the end packet is a
  // genuinely new contact and clears the burst instead; a synthetic phase
  // flip inside that window stays latched, as does any `started` without an
  // intervening end. The first turn, an end, a modifier, a zoom or a
  // mid-render swallow blocks the rest of the burst.
  scrollBurst(now) {
    if (!this.gesture || now < this.gesture.at || now - this.gesture.at >= QUIET)
      this.gesture = { at: now, acc: 0, blocked: false, endedAt: null };
    this.gesture.at = now;
    return this.gesture;
  }

  pinch(e, cx) {
    this.scrollBurst(Date.now()).blocked = true;
    super.pinch(e, cx);
  }

  wheel(e, cx) {
    const pdf = this.pdf;
    if (pdf.closed || pdf.error) return;
    const now = Date.now();
    if (e.touch_phase === "cancelled" || e.touch_phase === "ended") {
      // Contact over: spend the burst and stamp the end so a real re-touch
      // can re-arm — the first end wins, repeated end noise moves nothing.
      if (this.gesture) {
        this.gesture.blocked = true;
        this.gesture.endedAt ??= now;
      }
      return;
    }
    if (e.modifiers?.control || e.modifiers?.platform) {
      // Ctrl/Cmd-scroll keeps zooming through the shared path, never pages.
      this.scrollBurst(now).blocked = true;
      super.wheel(e, cx);
      return;
    }
    if (e.modifiers?.alt || e.modifiers?.shift) {
      this.scrollBurst(now).blocked = true;
      return; // not ours to hijack
    }

    const lines = e.delta_lines;
    // Direction comes from the notched device when there is one; panning
    // always uses px, with lines as the fallback unit.
    const dirY = lines ? lines.y : e.delta?.y;
    const dirX = lines ? lines.x : e.delta?.x;
    if (!Number.isFinite(dirY) || !Number.isFinite(dirX)) return;
    const dy = Number.isFinite(e.delta?.y) ? e.delta.y : dirY * NOTCH_PX;
    const dx = Number.isFinite(e.delta?.x) ? e.delta.x : dirX * NOTCH_PX;

    // A `started` long after the end packet is a fresh contact — a lifted
    // finger came back — even while tail packets are still arriving.
    if (
      e.touch_phase === "started" &&
      !lines &&
      this.gesture?.endedAt != null &&
      now - this.gesture.endedAt >= RECONTACT
    ) this.gesture = null;
    if (dx === 0 && dy === 0) return; // placeholder packets move no clock
    const g = this.scrollBurst(now);

    const vertical = Math.abs(dirY) > Math.abs(dirX);
    if (this.scale > 1) {
      const w = e.bounds?.width;
      const h = e.bounds?.height;
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        const yBefore = this.y;
        if (this.panBy(dx / w, dy / h)) {
          cx.stop_propagation();
          this.notifyCanvas(cx);
          if (this.y !== yBefore) g.blocked = true; // a burst that panned can't turn at the edge
          return;
        }
      }
      if (!vertical) return; // clamped sideways pans stop at the edge
    } else if (!vertical) return; // at fit, horizontal or no-op passes through

    // Vertical-dominant, at fit or clamped at a vertical edge: the PDF owns it.
    cx.stop_propagation();
    if (g.blocked) return;
    if (!this.ready()) {
      // A swipe during a render is consumed whole so its tail cannot queue a
      // second page once the page lands.
      g.blocked = true;
      return;
    }
    if (!lines) {
      if (g.acc * dy < 0) g.acc = 0; // a reversal restarts the accumulator
      g.acc += dy;
      if (Math.abs(g.acc) < TURN) return;
    }
    g.blocked = true; // one page per burst — notches and swipes alike
    pdf.go(pdf.page + ((lines ? dirY : g.acc) > 0 ? -1 : 1), cx);
  }
}
