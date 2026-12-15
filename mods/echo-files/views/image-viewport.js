// The standalone image preview's zoomable viewport. The image keeps its
// native fit: it is absolutely positioned inside a clipped box as a
// percentage rect, so "fit" is the same 100%-of-viewport state it always
// was, magnified around the pointer. x and y are the image's top-left
// corner as fractions of the viewport; scale 1 means fitted.
import { View, div, image } from "gpui-kit";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Smaller than the viewport the picture centers; larger it always covers it.
const bound = (v, z) => (z <= 1 ? (1 - z) / 2 : clamp(v, 1 - z, 0));
const CENTER = { x: 0.5, y: 0.5 };
const MIN = 0.25;
const MAX = 8;

class ImageCanvasView extends View {
  init(p) {
    this.viewport = p.viewport;
  }

  render() {
    return this.viewport.closed ? div() : this.viewport.renderCanvas();
  }
}

export class ImageViewport {
  constructor(cx = null) {
    this.vpWidth = 0;
    this.vpHeight = 0;
    this.closed = false;
    this._renderPath = null;
    this._renderPlaceholder = null;
    this._renderOptions = null;
    this.canvasEntity = typeof cx?.new === "function" ? cx.new(ImageCanvasView, { viewport: this }) : null;
    this.reset();
  }

  setContent(path, options = null, cx = null) {
    this._renderPath = path;
    if (options !== null) {
      this._renderOptions = this._renderOptions ? { ...this._renderOptions, ...options } : options;
    } else if (this._renderOptions && "intrinsicSize" in this._renderOptions) {
      this._renderOptions = { ...this._renderOptions, intrinsicSize: null };
    }
    if (cx) this.notifyCanvas(cx);
  }

  notifyCanvas(cx) {
    if (this.closed) return;
    if (this.canvasEntity && cx?.notify) cx.notify(this.canvasEntity);
    else cx?.notify?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.canvasEntity?.release?.();
    this.canvasEntity = null;
  }

  reset() {
    this.scale = 1;
    this.x = 0;
    this.y = 0;
    this.drag = null;
  }

  // Magnify around pivot (normalized viewport coords); the point under it stays put.
  zoomBy(factor, pivot = CENTER) {
    if (!Number.isFinite(factor) || factor <= 0) return false;
    const old = this.scale;
    const z = clamp(old * factor, MIN, MAX);
    if (z === old) return false;
    const ratio = z / old;
    this.scale = z;
    this.x = bound(pivot.x - (pivot.x - this.x) * ratio, z);
    this.y = bound(pivot.y - (pivot.y - this.y) * ratio, z);
    this.drag = null;
    return true;
  }

  // Move the picture by a normalized delta; only enlarged views can pan.
  panBy(dx, dy) {
    if (this.scale <= 1) return false;
    const x = bound(this.x + dx, this.scale);
    const y = bound(this.y + dy, this.scale);
    if (x === this.x && y === this.y) return false;
    this.x = x;
    this.y = y;
    return true;
  }

  // The pointer as a fraction of the element, or the center when the event
  // carries no usable geometry.
  pivot(event) {
    const w = event.bounds?.width;
    const h = event.bounds?.height;
    const x = event.local_position?.x;
    const y = event.local_position?.y;
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0 && Number.isFinite(x) && Number.isFinite(y))
      return { x: clamp(x / w, 0, 1), y: clamp(y / h, 0, 1) };
    return CENTER;
  }

  pinch(e, cx) {
    if (e.touch_phase === "cancelled" || !Number.isFinite(e.delta) || e.delta === 0) return;
    cx.stop_propagation(); // a real gesture never spills to the workspace, even at the limit
    if (this.zoomBy(Math.max(1 + e.delta, 0.02), this.pivot(e))) this.notifyCanvas(cx);
  }

  wheel(e, cx) {
    const lines = e.delta_lines;
    const modified = Boolean(e.modifiers?.control || e.modifiers?.platform);
    const dy = lines ? lines.y : e.delta?.y;
    if ((modified || lines) && Number.isFinite(dy) && dy !== 0) {
      // Ctrl/Cmd-scroll or a notched wheel zooms; horizontal-only gestures don't.
      cx.stop_propagation();
      const factor = Math.exp(clamp((lines ? dy * 0.16 : dy * 0.006), -2, 2));
      if (this.zoomBy(factor, this.pivot(e))) this.notifyCanvas(cx);
      return;
    }
    if (modified || lines || this.scale <= 1) return;
    const w = e.bounds?.width;
    const h = e.bounds?.height;
    const dx = e.delta?.x;
    if (
      !Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 ||
      !Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)
    ) return;
    if (this.panBy(dx / w, dy / h)) {
      cx.stop_propagation();
      this.notifyCanvas(cx);
    }
  }

  down(e, cx) {
    if (e.click_count === 2) {
      this.reset();
      cx.stop_propagation();
      this.notifyCanvas(cx);
      return;
    }
    if (this.scale <= 1 || !Number.isFinite(e.local_position?.x) || !Number.isFinite(e.local_position?.y)) return;
    this.drag = { x: e.local_position.x, y: e.local_position.y };
    cx.stop_propagation();
    this.notifyCanvas(cx);
  }

  move(e, cx) {
    if (!this.drag) return;
    cx.stop_propagation();
    const w = e.bounds?.width;
    const h = e.bounds?.height;
    const x = e.local_position?.x;
    const y = e.local_position?.y;
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
      this.drag = null;
      this.notifyCanvas(cx);
      return;
    }
    const changed = this.panBy((x - this.drag.x) / w, (y - this.drag.y) / h);
    this.drag = { x, y };
    if (changed) this.notifyCanvas(cx);
  }

  up(_e, cx) {
    if (!this.drag) return;
    this.drag = null;
    cx.stop_propagation();
    this.notifyCanvas(cx);
  }

  leave(hovered, cx) {
    if (hovered || !this.drag) return;
    this.drag = null;
    this.notifyCanvas(cx);
  }

  fittedRect(intrinsicSize) {
    const vpW = this.vpWidth;
    const vpH = this.vpHeight;
    const imgW = intrinsicSize?.width;
    const imgH = intrinsicSize?.height;
    let fx = 0;
    let fy = 0;
    let fw = 1;
    let fh = 1;
    if (
      Number.isFinite(vpW) && vpW > 0 &&
      Number.isFinite(vpH) && vpH > 0 &&
      Number.isFinite(imgW) && imgW > 0 &&
      Number.isFinite(imgH) && imgH > 0
    ) {
      const arImg = imgW / imgH;
      const arBox = vpW / vpH;
      if (arImg >= arBox) {
        fh = arBox / arImg;
        fy = (1 - fh) / 2;
      } else {
        fw = arImg / arBox;
        fx = (1 - fw) / 2;
      }
    }
    return {
      left: this.x + this.scale * fx,
      top: this.y + this.scale * fy,
      width: this.scale * fw,
      height: this.scale * fh,
    };
  }

  buildContent(path, placeholder, options) {
    const pct = (v) => `${v * 100}%`;
    const pageBorder = options?.pageBorder || null;
    if (!path) return placeholder;
    if (pageBorder) {
      const rect = this.fittedRect(options.intrinsicSize);
      return div()
        .id("image-viewport-page")
        .absolute()
        .left(pct(rect.left))
        .top(pct(rect.top))
        .w(pct(rect.width))
        .h(pct(rect.height))
        .child(image(path).size_full())
        .child(
          div()
            .id("image-viewport-page-border")
            .absolute()
            .inset_0()
            .border_1()
            .border_color(pageBorder),
        );
    }
    return image(path).absolute().left(pct(this.x)).top(pct(this.y)).w(pct(this.scale)).h(pct(this.scale));
  }

  renderCanvas() {
    const content = this.buildContent(this._renderPath, this._renderPlaceholder, this._renderOptions);
    const canvas = div().relative().size_full();
    if (this.scale > 1) canvas[this.drag ? "cursor_grabbing" : "cursor_grab"]();
    return content ? canvas.child(content) : canvas;
  }

  render(path, placeholder = null, wheelSurface = null, options = null) {
    const pageBorder = options?.pageBorder || null;
    this._renderPath = path;
    this._renderPlaceholder = placeholder;
    this._renderOptions = options;
    const frame = div()
      .id("image-viewport")
      .relative()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .h_full()
      .overflow_hidden()
      .when(!this.canvasEntity && this.scale > 1, (el) => (this.drag ? el.cursor_grabbing() : el.cursor_grab()))
      .on_size_change(({ width, height }, cx) => {
        if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) return;
        if (Math.abs(width - this.vpWidth) < 1 && Math.abs(height - this.vpHeight) < 1) return;
        this.vpWidth = width;
        this.vpHeight = height;
        if (pageBorder) this.notifyCanvas(cx);
      })
      .on_pinch((e, cx) => this.pinch(e, cx))
      .on_mouse_down("left", (e, cx) => this.down(e, cx))
      .on_mouse_move((e, cx) => this.move(e, cx))
      .on_mouse_up("left", (e, cx) => this.up(e, cx))
      .on_hover((hovered, cx) => this.leave(hovered, cx))
      .child(this.canvasEntity ?? this.buildContent(path, placeholder, options));
    const receiver = (wheelSurface ?? frame).on_scroll_wheel((e, cx) => this.wheel(e, cx));
    return wheelSurface ? frame.child(receiver) : receiver;
  }
}
