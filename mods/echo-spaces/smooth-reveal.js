// Modified for cdownsimon/herdr-echo; see the package RECIPE.md.
import { div } from "gpui-kit";
import { checking } from "herdr";
import { isScrollThumbActive, prime, scrollDistance, scrollToItem, trackScrollThumb, travelDuration } from "./hig-ui.js";

export function focusedAgent(focus, list, nested = null) {
  const terminal = focus?.terminal ?? null;
  if (terminal && nested?.has(terminal)) return terminal;
  const active = list.find(a => a.focused);
  if (active) return active.address;
  if (!focus) return null;
  // Herdr can supply the first ranked agent as a fallback while an unrelated pane has focus.
  if (terminal && list.some(a => a.address === terminal)) return terminal;
  if (focus.pane != null) return list.find(a => a.pane === focus.pane)?.address ?? null;
  return terminal ? null : focus.agent ?? null;
}

export function revealOffset(current, top, height, viewport, maximum, topInset = 0) {
  if (!(viewport > 0)) return null;
  let next = current;
  if (top < next) next = top <= topInset ? 0 : top;
  else if (top + height > next + viewport) next = top + height - viewport;
  return Math.max(0, Math.min(maximum, next));
}

export function resizingRows(motion) {
  for (const fx of motion.effects.values()) {
    if (fx.collapse || (fx.resizing && fx.kind !== "change")) return true;
  }
  return false;
}

export class SmoothReveal {
  constructor({ scrollId, targetId, progressId, targetIndex }) {
    this.scrollId = scrollId;
    this.targetId = targetId;
    this.progressId = progressId;
    this.targetIndex = targetIndex;
    this.token = 0;
    this.manuallyScrolled = false;
    this.lastRenderedTop = null;
    this.lastDragSeq = 0;
    this.anim = null;
    this.pendingSeed = null;
    this.thumbTimer = null;
    this.expired = false;
    this.pendingHover = null;
    this.closed = false;
    this.fullTargetMounted = false;
    this.hadScrollRange = false;
  }

  cancelThumb() {
    this.thumbTimer?.cancel?.();
    this.thumbTimer = null;
  }

  cancel() {
    this.token++;
    this.expired = false;
    this.cancelThumb();
    if (this.pendingSeed) {
      this.pendingSeed.cancelled = true;
      this.pendingSeed.timer?.cancel?.();
      this.pendingSeed = null;
    }
    this.anim = null;
  }

  interrupt() {
    this.pendingHover = null;
    this.manuallyScrolled = true;
    this.cancel();
    return this.fullTargetMounted;
  }

  // A complete thumb press and release can fit between two layout callbacks.
  interruptDrag(view, startDragSeq = this.lastDragSeq) {
    const seq = view._scrollDragSeq ?? 0;
    if (seq === startDragSeq && !isScrollThumbActive(view, this.scrollId)) return false;
    this.lastDragSeq = seq;
    this.interrupt();
    return true;
  }

  clearManual(view) {
    // Retire a drag that ended before this selection. A held thumb still wins in render().
    const dragSeq = view._scrollDragSeq ?? 0;
    if (dragSeq !== this.lastDragSeq) {
      this.lastDragSeq = dragSeq;
      this.cancel();
    }
    this.manuallyScrolled = false;
  }

  isAnimating() { return !!this.anim && !this.anim.settled; }
  isAutoScrolling() { return Boolean(this.pendingSeed || this.isAnimating()); }

  deferHover(key, hovered) {
    const scrolling = this.isAutoScrolling();
    if (hovered) this.pendingHover = scrolling ? key : null;
    else if (this.pendingHover === key) this.pendingHover = null;
    return scrolling;
  }

  takeHover() {
    const key = this.pendingHover;
    this.pendingHover = null;
    return key;
  }

  expireStale(cx) {
    const stale = this.pendingSeed
      ? Date.now() - this.pendingSeed.seededAt > 250
      : this.isAnimating() && Date.now() - this.anim.startedAt > this.anim.duration + 120;
    if (!stale) return false;
    this.cancel();
    this.expired = true;
    cx?.notify();
    return true;
  }

  lensFrom(previous) { return this.pendingSeed?.lensFrom ?? this.anim?.launchedFrom ?? previous; }

  close() {
    this.pendingHover = null;
    this.closed = true;
    this.fullTargetMounted = false;
    this.hadScrollRange = false;
    this.cancel();
  }

  snapResize(view, cx) {
    this.pendingHover = null;
    if (!this.interruptDrag(view)) this.cancel();
    if (!this.manuallyScrolled) view.revealActive(cx);
    cx.notify();
  }

  snapTo({ scroll, edges }, top, height, cx) {
    const offset = revealOffset(edges.offset, top, height, edges.viewport, edges.maximum, edges.topInset);
    scrollToItem(scroll, this.targetIndex);
    if (offset != null) edges.setOffset(offset, cx);
  }

  start({ token, from, to, duration, startDragSeq, lensFrom }) {
    this.anim = { token, from, to, duration, startDragSeq, launchedFrom: lensFrom,
      startedAt: Date.now(), settled: false, thumbStarted: false };
  }

  trackRows(view) {
    if (!view.hoveredScrollbars?.has(this.scrollId) || checking()) return null;
    return prime(`${this.scrollId}-resize-thumb-${this.resizing}`, cx => {
      if (!this.closed && view.hoveredScrollbars?.has(this.scrollId))
        trackScrollThumb(view, this.scrollId, view.scroll, cx, view.edges);
    });
  }

  render(view, { activeKey, top, height, changed, snap, reduced, zoomScale, lensDistance, lensFrom, blocked = false, expanded = false, resizing = false }) {
    const { scroll, edges } = view;
    this.interruptDrag(view);
    // Hidden lists can miss the last layout. Finish once or retarget from the live offset.
    this.expireStale();
    const expired = this.expired;
    if (this.anim?.settled) this.cancel();
    const nativeY = scroll?.offset?.()?.y;
    const estimatedFits = Number.isFinite(edges.lastEstimatedContent) && edges.viewport > 0
      && edges.lastEstimatedContent <= edges.viewport;
    let fits = estimatedFits || (edges.viewport > 0 ? edges.maximum === 0 : false);
    let strandedTop = false;
    if (Number.isFinite(nativeY)) {
      const content = scroll.content_size?.()?.height, viewport = scroll.viewport_size?.()?.height;
      const hasRange = Number.isFinite(content) && Number.isFinite(viewport) && viewport > 0
        ? content > viewport + 1 : edges.maximum > 0;
      fits = estimatedFits || (edges.viewport > 0 ? edges.maximum === 0 : !hasRange);
      edges.setOffset(hasRange && !estimatedFits ? scrollDistance(scroll, nativeY) : 0);
      if (!fits) {
        this.hadScrollRange = true;
      } else if (Math.abs(nativeY) <= 0.5) {
        this.hadScrollRange = false;
      } else if (this.hadScrollRange && !resizing && !edges.scrolling() && !isScrollThumbActive(view, this.scrollId)) {
        strandedTop = true;
      }
    }
    const current = edges.offset;
    // Native layout still has intermediate heights. Let it clamp scrolling as rows shrink.
    const settled = this.resizing && !resizing;
    this.resizing = resizing;
    const followRows = resizing && !changed && !this.isAutoScrolling();
    if (activeKey == null) {
      this.fullTargetMounted = false;
      this.cancel();
      this.lastRenderedTop = null;
      return null;
    }

    const want = revealOffset(current, top, height, edges.viewport, edges.maximum, edges.topInset);
    const delta = want == null ? 0 : Math.abs(want - current);
    // A row can finish appearing before its reveal. Only correct a missed destination at rest.
    if ((expanded || (settled && !changed)) && !this.pendingSeed && !this.anim && delta >= 1) snap = true;
    if (strandedTop) {
      // List shrank to fit the viewport while native GPUI scroll stayed non-zero: snap native handle back to 0.
      this.manuallyScrolled = false;
      snap = true;
    }
    const instant = snap || reduced || checking() || want == null || (expired && !changed);
    let targetTop = current;
    const manual = !strandedTop && (blocked || this.manuallyScrolled);
    if (manual || followRows) {
      if (blocked) this.cancel();
    } else if (instant) {
      if (changed || snap || expired || this.anim || this.pendingSeed) {
        this.cancel();
        // A measured first frame already at its target has no pending reveal.
        if (strandedTop || view.hasRendered || want !== current) scrollToItem(scroll, this.targetIndex);
        if (want != null) edges.setOffset(want);
      }
      targetTop = strandedTop ? 0 : (want ?? top);
    } else if (changed) {
      const wasAtRest = !this.anim || this.anim.launchedFrom != null;
      this.cancel();
      if (delta >= 1) {
        const duration = travelDuration(Math.max(delta, lensDistance));
        const travel = { token: this.token, from: current, to: want, duration, startDragSeq: this.lastDragSeq };
        // GPUI needs a live origin after the target unmounts or the handle moves without a render.
        if (wasAtRest && (this.lastRenderedTop === null || Math.abs(current - this.lastRenderedTop) >= 1)) {
          this.pendingSeed = { ...travel, activeKey, lensFrom, seededAt: Date.now() };
        } else {
          this.start(travel);
        }
      }
    } else {
      targetTop = want;
      if (this.isAnimating() && Math.abs(want - this.anim.to) >= 1) {
        // GPUI restarts the transition when the destination moves.
        this.anim.to = want;
        this.anim.startedAt = Date.now();
        this.anim.duration = travelDuration(Math.max(delta, lensDistance));
        if (!this.anim.duration) this.anim.settled = true;
      }
      if (this.pendingSeed) {
        const seed = this.pendingSeed;
        seed.from = Math.min(seed.from, edges.maximum);
        const distance = Math.abs(want - seed.from);
        if (distance < 1) this.cancel();
        else {
          seed.to = want;
          seed.duration = travelDuration(Math.max(distance, lensDistance));
        }
      }
    }

    const seed = this.pendingSeed;
    const seedDriver = seed && prime(`${this.targetId}-seed-${seed.token}`, cx => {
      if (this.closed || this.pendingSeed?.token !== seed.token || this.manuallyScrolled) return;
      if (this.interruptDrag(view, seed.startDragSeq)) return;
      if (this.expireStale(cx)) return;
      this.start(seed);
      this.pendingSeed = null;
      cx.notify();
    }, seed);
    const anim = this.anim;
    if (seed) targetTop = seed.from;
    if (anim) {
      anim.to = Math.min(anim.to, edges.maximum);
      targetTop = anim.to;
      anim.launchedFrom = null;
    }
    const duration = this.isAnimating() ? anim.duration : 0;
    if (duration && (changed || this.lastRenderedTop !== targetTop)) scrollToItem(scroll, this.targetIndex);
    // A viewport-sized absolute child inside a padded scroll container inflates native content_size
    // by pt + pb (12 px) when idle with no overflow; only mount full viewport height while scrollable or revealing.
    this.fullTargetMounted = !manual && !followRows && (!fits || Boolean(anim) || Boolean(seed));
    this.lastRenderedTop = manual ? null : targetTop;
    const scrollMotion = { duration, easing: "ease-out" };
    const target = div().id(this.targetId).absolute().left(0).w(1).top(targetTop).h(this.fullTargetMounted ? edges.viewport || height : 1)
      .transition("top", scrollMotion);
    // Mirror the moving top as height so GPUI requests each reveal after layout.
    const progress = div().id(this.progressId).absolute().left(0).top(0).w(1).h(targetTop + 1)
      .transition("height", scrollMotion).on_size_change((size, cx) => {
        if (this.closed || view.closed || this.anim !== anim || this.manuallyScrolled || anim?.settled || !anim?.duration) return;
        if (this.interruptDrag(view, anim.startDragSeq)) return;
        scrollToItem(scroll, this.targetIndex);
        if (!anim.thumbStarted && view.hoveredScrollbars?.has(this.scrollId) && !checking() && cx?.timer?.after) {
          // First use may allocate a native thumb entity, which is illegal during layout.
          anim.thumbStarted = true;
          this.cancelThumb();
          this.thumbTimer = cx.timer.after(0, c => {
            if (this.closed || view.closed || this.anim?.token !== anim.token || this.manuallyScrolled) return;
            this.thumbTimer = null;
            if (!view.hoveredScrollbars?.has(this.scrollId)) return;
            trackScrollThumb(view, this.scrollId, scroll, c, edges);
          });
        }
        if (Math.abs(size.height / zoomScale - 1 - anim.to) < 0.75) {
          anim.settled = true;
          edges.setOffset(anim.to);
          cx.notify();
        }
      });
    return { target, progress, scrollMotion, seedDriver, hold: seed?.lensFrom, instant };
  }
}
