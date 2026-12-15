import { ENTER_MS, EXIT_MS, field, isScrollThumbActive, palette, pillScrollbar, prime, reduceMotion, scrollSideInset, scrollTopInset, stopScrollThumbs, trackScrollThumb } from "../hig-ui.js";
// The PDF reader's left rail: a numbered page list plus a jump field. Rows
// are plain labels — no thumbnails are ever rendered — and every selection
// still renders only the one requested page through PdfPreview.
import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, VirtualListScrollHandle, Scrollbar, v_virtual_list } from "gpui-base";
import { TEXT } from "./ui.js";
import { glassMaterial } from "../material.js";

const PAGE_ROW = 32;
const OPEN_AT = 640;

export class PdfPages {
  constructor(pdf) {
    this.pdf = pdf;
    this.manual = null;
    this.wide = false;
    this.hovered = false;
    this.invalid = false;
    this.railMounted = false;
    this.railOpen = undefined;
    this.railSeeding = false;
    this.railRevealed = false;
    this.railSerial = 0;
    this.railTimer = null;
    this.scroll = VirtualListScrollHandle.new();
    this.input = InputState.new({ placeholder: "Go to page" });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.on("change", (_e, cx) => {
      if (this.invalid && !this.closed && !pdf.closed) {
        this.invalid = false;
        cx.notify();
      }
    });
  }

  get open() {
    return this.manual ?? this.wide;
  }

  // Width comes in normalized to logical px; only a visible change repaints.
  measure(width, cx) {
    if (this.closed || this.pdf.closed || !Number.isFinite(width)) return;
    const wide = width >= OPEN_AT;
    if (wide === this.wide) return;
    this.wide = wide;
    if (this.manual === null) {
      if (this.open) this.reveal(); // just became open
      cx.notify();
    }
  }

  toggle(cx) {
    if (this.closed || this.pdf.closed) return;
    this.manual = !this.open;
    if (this.open) this.reveal();
    cx.notify();
  }

  reveal() {
    if (!this.closed && !this.pdf.closed && this.open && this.pdf.shown > 0) this.scroll.scroll_to_item(this.pdf.shown - 1, "center");
  }

  submit(cx) {
    if (this.closed || this.pdf.closed) return;
    const value = this.input.value().trim();
    const page = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(page) || page < 1 || page > this.pdf.total) {
      this.invalid = true;
      cx.notify();
      return;
    }
    this.invalid = false;
    this.input.set_value("");
    this.pdf.go(page, cx);
    cx.notify(); // even when go() stayed on the same page
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    stopScrollThumbs(this);
    this.railTimer?.cancel();
    this.railTimer = null;
    this.railSerial++;
    this.railMounted = false;
    this.railRevealed = false;
    this.input.release();
    this.scroll.release();
  }

  renderRail(t) {
    const available = !this.pdf.closed && this.pdf.total > 0 && !this.pdf.error;
    if (!available) {
      this.railTimer?.cancel();
      this.railTimer = null;
      this.railSerial++;
      this.railMounted = false;
      this.railOpen = false;
      this.railSeeding = false;
      this.railRevealed = false;
      return null;
    }
    const open = this.open;
    if (this.railOpen === undefined) {
      this.railOpen = open;
      this.railMounted = open;
      this.railSeeding = false;
      this.railRevealed = open;
    } else if (open !== this.railOpen) {
      this.railTimer?.cancel();
      this.railTimer = null;
      this.railSerial++;
      this.railOpen = open;
      if (open) {
        this.railSeeding = !this.railMounted;
        this.railMounted = true;
      } else if (!this.railRevealed) {
        this.railMounted = false;
        this.railSeeding = false;
      } else {
        this.railSeeding = false;
      }
    }
    if (!this.railMounted) return null;
    const reduced = reduceMotion();
    const ms = open ? ENTER_MS : EXIT_MS;
    const widthMs = this.railSeeding || reduced ? 0 : ms;
    const opacityMs = this.railSeeding ? 0 : (reduced ? Math.min(ms, 100) : ms);
    const visible = open && !this.railSeeding;
    const rail = div()
      .id("pdf-pages-rail")
      .h_full()
      .min_h(0)
      .flex_none()
      .relative()
      .overflow_hidden()
      .w(visible ? 140 : 0)
      .transition("width", { duration: widthMs, easing: open ? "ease-out" : "ease-in" })
      .child(
        this.render(t)
          .absolute()
          .top(0)
          .bottom(0)
          .left(0)
          .opacity(visible ? 1 : 0)
          .transition("opacity", { duration: opacityMs, easing: open ? "ease-out" : "ease-in" }),
      );
    if (this.railSeeding || (!open && !this.railTimer)) {
      const serial = this.railSerial;
      rail.child(prime(`pdf-pages-rail-phase-${serial}`, cx => {
        if (this.pdf.closed || this.railSerial !== serial) return;
        if (open) {
          this.railSeeding = false;
          this.railRevealed = true;
          cx.notify();
        } else {
          this.railTimer?.cancel();
          this.railTimer = cx.timer.after(reduced ? Math.min(EXIT_MS, 100) : EXIT_MS, done => {
            if (this.pdf.closed || this.railSerial !== serial) return;
            this.railTimer = null;
            this.railMounted = false;
            this.railRevealed = false;
            done.notify();
          });
        }
      }));
    }
    return rail;
  }

  render(t) {
    const pdf = this.pdf;
    const material = glassMaterial(t);
    return v_flex()
      .id("pdf-pages")
      .w(140)
      .flex_none()
      .h_full()
      .min_h(0)
      .bg(t.raised)
      .border_r(1)
      .border_color(t.border)
      .px(8)
      .py(8)
      .gap(6)
      .child(div().flex_none().text_size(TEXT.caption).text_color(t.muted).child("Pages"))
      .child(
        field(Input.new(this.input)
          .id("pdf-page-jump")
          .accessibility_label("Go to page number, then press Enter")
          .w_full()
          .h(28)
          .flex_none()
          .px(6), t),
      )
      .when(this.invalid, (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(TEXT.caption)
            .text_color(t.ansi1)
            .child(`Enter 1–${Math.max(1, pdf.total)}`),
        ),
      )
      .child(
        v_flex()
          .id("pdf-pages-scroll")
          .relative()
          .flex_1()
          .min_h(0)
          .on_hover((hovered, cx) => {
            if (this.closed || this.pdf.closed || this.hovered === hovered) return;
            this.hovered = hovered;
            cx.notify();
          })
          .on_scroll_wheel((_e, cx) => {
            if (!this.closed && !pdf.closed) trackScrollThumb(this, "pdf-pages-list", this.scroll, cx);
          })
          .child(
            v_virtual_list(
              "pdf-pages-list",
              pdf.total,
              PAGE_ROW,
              (i) => String(i + 1),
              (range) =>
                Array.from({ length: range.end - range.start }, (_, offset) => {
                  const n = range.start + offset + 1;
                  const selected = n === pdf.shown;
                  return h_flex()
                    .w_full()
                    .h(PAGE_ROW)
                    .py(2)
                    .pr(8)
                    .child(
                      h_flex()
                        .w_full()
                        .h_full()
                        .items_center()
                        .px(8)
                        .gap(8)
                        .rounded(8)
                        .cursor_pointer()
                        .bg(selected ? material.selected : "#00000000")
                        .child(div().w(3).h(13).rounded(2).bg(selected ? t.muted : "#00000000"))
                        .child(
                          div()
                            .text_size(TEXT.small)
                            .text_color(selected ? t.foreground : t.muted)
                            .child(`Page ${n}`),
                        ),
                    );
                }),
            )
              .size_full()
              .track_scroll(this.scroll)
              .on_item_click((key, cx) => { if (!this.closed && !pdf.closed) pdf.go(Number(key), cx); }),
          )
          .when(this.hovered || isScrollThumbActive(this, "pdf-pages-list"), (el) =>
            el.child(pillScrollbar(Scrollbar.vertical("pdf-pages-list"), {
              id: "pdf-pages-list", handle: this.scroll, t,
              top: scrollTopInset, bottom: scrollTopInset, right: scrollSideInset, mode: "always", view: this,
            })),
          ),
      );
  }
}
