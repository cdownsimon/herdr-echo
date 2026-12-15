import { field, glassLook, glassSurface, InputShake, OverlayMotion, palette, shortcut } from "../hig-ui.js";
// Find in file: a literal, case-insensitive search bar that stays read-only —
// it selects or scrolls, never edits, never leaves the local file. Matching
// itself lives in files/file-find.js; this is the view and the controller.
import { div } from "gpui-kit";
import { h_flex, Input, InputState, Popover, ScrollHandle, VirtualListScrollHandle } from "gpui-base";
import { focused, panes } from "herdr";
import { Icon, IconButton, TEXT } from "./ui.js";
import { baseName, isImage, isMarkdown } from "../files/model.js";
import { isPdf } from "../files/pdf-preview.js";
import { isDocReaderFile, isRichBinaryFile } from "../rich-preview.js";
import { isMediaPreviewFile } from "../media-preview.js";
import { collectFindHits, findExcerpt, lineCol, stepHit } from "../files/file-find.js";

// A Markdown text block is split for Find only at blank lines, and only when
// every chunk stays plain (headings and paragraphs are fine); a block that
// contains a list, table, fence, blockquote or reference stays whole.
const COMPLEX_MARKDOWN = /^(?: {4}|\t| {0,3}(?:`{3,}|~{3,}|[-*+>|\[<_]|\d+[.)]))|^[^\n]*\|[^\n]*$/m;
// Also used by the Markdown renderer, so a search part's `block` is always the
// index of a real child of the preview's scroll owner.
export const chunkBlockText = (text) => {
  if (COMPLEX_MARKDOWN.test(text)) return [text];
  return text.split(/\r?\n[ \t]*\r?\n/).filter((chunk) => chunk.trim());
};

class FileFind {
  constructor(owner) {
    this.input = InputState.new({ placeholder: "Find in file" });
    this.gutter = VirtualListScrollHandle.new();
    this.horizontal = ScrollHandle.new();
    this.open = false;
    this.noText = false;
    this.partsKey = undefined;
    this.parts = null;
    this.query = "";
    this.hits = [];
    this.capped = false;
    this.index = -1;
    this.detail = null;
    // A scroll_to_item issued before the virtual list's first layout is lost:
    // the list resolves this once it measures.
    this.pendingRow = null;
    // The popup focuses the field exactly once per open, when it first lays out.
    this.mountedFocus = false;
    this.motion = new OverlayMotion();
    this.closeHovered = false;
    this.hoveredBtn = null;
    this.input.on("change", (_e, cx) => {
      if (!owner.isClosed && !owner.notebookClosed) owner.syncFind(cx);
    });
    this.input.on("submit", (e, cx) => {
      if (!owner.isClosed && !owner.notebookClosed) owner.stepFind(e?.shift ? -1 : 1, cx);
    });
  }

  release() {
    this.shake?.close();
    this.motion?.close();
    this.input?.release?.();
    this.gutter?.release?.();
    this.horizontal?.release?.();
  }
}

export const findMethods = {
  findBarState() {
    const st = this.find ??= new FileFind(this);
    st.shake ??= new InputShake();
    return st;
  },

  // The identity a poll compares — the memoized blocks array or the text
  // reference itself — so unchanged content is never re-mapped or rescanned.
  // null means there is genuinely no text in memory (image, PDF, unloaded).
  findPartsKey() {
    const file = this.file;
    if (!file || isImage(file.path) || isPdf(file.path) || isMediaPreviewFile(file.path)) return null;
    if (isRichBinaryFile(file.path)) {
      if (this.richKind === "doc") return typeof this.text === "string" ? this.previewBlocks() : null;
      if (this.richKind === "grid") return this.richGrid?.sortedRows ?? null;
      if (this.richKind === "archive") return this.richArchive?.entries ?? null;
      if (this.richKind === "slides") return this.richSlides?.slidesMeta ?? null;
      return null;
    }
    if (this.notebookCandidate) {
      if (this.notebookView() === "source") return typeof this.notebookSourceText === "string" ? this.notebookSourceText : null;
      return this.notebookPreview?.notebook?.cells ?? null;
    }
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid) return this.structuredGrid.sortedRows;
      if (this.structuredTree) return this.structuredTree.root ?? null;
      return null;
    }
    if (typeof this.text !== "string") return null;
    // A remote file whose text already arrived is searchable from memory only.
    if (isMarkdown(file.path) && this.showsPreview()) return this.previewBlocks();
    return this.text;
  },

  buildFindParts(key) {
    if (this.isRichCandidate?.()) {
      if (this.richKind === "grid" && this.richGrid) return this.richGrid.searchParts();
      if (this.richKind === "archive" && this.richArchive) {
        return (this.richArchive.entries ?? []).map((e, rowIndex) => ({ kind: "archive-row", rowIndex, text: e.path }));
      }
      if (this.richKind === "slides" && this.richSlides) {
        return (this.richSlides.slidesMeta ?? []).map((s, cardIndex) => ({
          kind: "slide-deck",
          slideNumber: s.number ?? cardIndex + 1,
          cardIndex,
          text: [s.title, s.text, s.notes].filter(Boolean).join("\n"),
        }));
      }
    }
    if (this.showsStructuredPreview?.()) {
      if (this.structuredGrid) return this.structuredGrid.searchParts();
      if (this.structuredTree) return this.structuredTree.searchParts();
    }
    if (this.notebookCandidate) {
      if (this.notebookView() === "source") return [{ kind: "source", text: key }];
      // Rendered-cell search covers sources only; outputs are ignored by design.
      return key.map((cell, i) => ({ kind: "cell", cell: cell.index ?? i, text: cell.source ?? "" }));
    }
    if (Array.isArray(key)) {
      const parts = [];
      // `block` counts rendered children exactly: the same previewParts the
      // preview mounts — a table is one part, an image or Mermaid block none.
      this.previewParts(key).forEach((b, block) => {
        if (b.type === "code") parts.push({ kind: "block", block, text: b.source });
        else if (b.type === "carousel") b.slides.forEach(({alt, path}, slide) =>
          parts.push({ kind: "block", block, slide, text: alt || baseName(path) }));
        else if (b.type === "text" || b.type === "table" || b.type === "alert") {
          parts.push({ kind: "block", block, text: b.text });
        }
      });
      return parts;
    }
    return [{ kind: "source", text: key }];
  },

  syncFind(cx) {
    if (this.isClosed || this.notebookClosed) return;
    const st = this.find;
    if (!st?.open || st.motion?.exiting) return;
    const key = this.findPartsKey();
    const query = st.input.value();
    if (key === st.partsKey && query === st.query) return;
    // Keep the occurrence, not its old position in the result list.
    const before = st.query.toLowerCase();
    const after = query.toLowerCase();
    const prev = key === st.partsKey && before && (after.startsWith(before) || before.startsWith(after))
      ? st.hits[st.index] : null;
    const prevGrid = key !== st.partsKey && query === st.query && st.index >= 0 && st.hits[st.index]
      ? (() => {
        const h = st.hits[st.index];
        const p = st.parts?.[h.part];
        return p && (p.kind === "grid-row" || p.kind === "grid-header") ? { kind: p.kind, text: p.text, start: h.start } : null;
      })()
      : null;
    if (!(key === st.partsKey && st.parts)) st.parts = key === null ? null : this.buildFindParts(key);
    st.partsKey = key;
    st.query = query;
    st.noText = key === null;
    const { hits, capped } = collectFindHits((st.parts ?? []).map((p) => p.text), query);
    st.hits = hits;
    st.capped = capped;
    const at = prev
      ? hits.findIndex((h) => h.part === prev.part && h.start === prev.start)
      : prevGrid
        ? hits.findIndex((h) => {
          const p = st.parts?.[h.part];
          return p?.kind === prevGrid.kind && p.text === prevGrid.text && h.start === prevGrid.start;
        })
        : -1;
    st.index = at >= 0 ? at : (hits.length ? 0 : -1);
    st.detail = null;
    st.pendingRow = null;
    const activeKind = st.index >= 0 ? st.parts?.[st.hits[st.index].part]?.kind : null;
    if (activeKind !== "cell") this.notebookPreview?.clearFindHit?.(cx);
    if (activeKind !== "grid-row" && activeKind !== "grid-header") {
      this.structuredGrid?.clearFind?.(cx);
      this.richGrid?.clearFind?.(cx);
    }
    if (activeKind !== "tree-node") this.structuredTree?.clearFind?.(cx);
    if (activeKind !== "archive-row" && this.richArchiveFindRow !== -1) this.richArchiveFindRow = -1;
    if (st.index >= 0) this.revealFindHit(cx);
    cx.notify();
  },

  openFind(cx) {
    if (this.isClosed || this.notebookClosed) return;
    if (this.actionsEnabled && !this.actionsEnabled()) return;
    const nk = this.activeNativeKind?.();
    if (nk === "pdf") {
      this.sendNativeCommand?.("pdf.findOpen");
      return;
    }
    if (nk === "markdown" || nk === "notebook" || nk === "code" || nk === "table" || nk === "tree" || nk === "archive") {
      this.sendNativeCommand?.("web.findOpen");
      return;
    }
    const st = this.findBarState();
    const q = st.input.value();
    // A repeat Cmd+F selects what was left in the field, ready to overwrite.
    if (q) st.input.set_selected_range({ start: 0, end: q.length });
    if (st.open) {
      st.motion?.cancelDismiss(cx);
      st.input.focus();
    } else {
      st.motion?.close();
      st.motion = new OverlayMotion();
      st.mountedFocus = true; // the popup focuses it once it's mounted
    }
    st.closeHovered = false;
    st.hoveredBtn = null;
    st.open = true;
    this.syncFind(cx);
    cx.notify();
  },

  closeFind(cx, restore = true, immediate = false) {
    if (this.isClosed || this.notebookClosed) return;
    const st = this.find;
    if (!st?.open) return;
    st.shake?.close();
    const finish = (doneCx = cx) => {
      if (this.find !== st || !st.open) return;
      st.open = false;
      st.noText = false;
      st.partsKey = undefined;
      st.parts = null;
      st.hits = [];
      st.capped = false;
      st.index = -1;
      st.detail = null;
      st.pendingRow = null;
      st.mountedFocus = false;
      st.closeHovered = false;
      st.hoveredBtn = null;
      st.motion?.close();
      st.motion = new OverlayMotion();
      this.notebookPreview?.clearFindHit?.(doneCx);
      this.structuredGrid?.clearFind?.(doneCx);
      this.richGrid?.clearFind?.(doneCx);
      this.structuredTree?.clearFind?.(doneCx);
      this.richArchiveFindRow = -1;
      // Focus goes back to what was read, unless the popup was dismissed by a
      // press somewhere else — that place owns focus now.
      if (restore) {
        if (typeof this.usesNativeEditor === "function") {
          if (this.usesNativeEditor()) (this.notebookCandidate ? this.notebookSourceCode : this.code)?.focus?.();
          else this.findFocus?.focus();
        } else if (this.notebookCandidate && this.notebookView() === "source") {
          this.notebookSourceCode?.focus?.();
        } else if (!this.notebookCandidate && !this.gutterOn && this.code && !this.showsPreview()) {
          this.code.focus();
        } else {
          this.findFocus?.focus();
        }
      }
      doneCx?.notify?.();
    };
    if (immediate || !st.motion) {
      finish(cx);
      return;
    }
    st.motion.dismiss(cx, finish);
  },

  stepFind(delta, cx) {
    if (this.isClosed || this.notebookClosed) return;
    const st = this.findBarState();
    if (!st.open) return this.openFind(cx);
    if (st.motion?.exiting) return;
    this.syncFind(cx);
    if (!st.hits.length) {
      if (st.query) st.shake.trigger(cx);
      return;
    }
    st.index = stepHit(st.index, delta, st.hits.length);
    st.detail = null;
    st.pendingRow = null;
    this.revealFindHit(cx);
    cx.notify();
  },

  // Tabs routes a bare Cmd+F in through the mod command channel; only the
  // viewer that owns the focused Files pane may answer.
  findRequested(cx) {
    if (this.isClosed || this.notebookClosed || this.mode !== "viewer") return;
    const f = focused();
    if (!f || f.terminal) return;
    const pane = panes().find((p) => (p.pane ?? p.id) === f.pane);
    if (!pane || pane.mod !== "echo-files" || pane.tab !== f.tab) return;
    const entry = this.viewerEntry();
    if (entry?.pane) {
      // A companion answers only when its own pane is the focused one.
      if (entry.pane !== f.pane) return;
    } else {
      if (panes().filter((p) => p.tab === f.tab && p.mod === "echo-files").length !== 1) return;
      if ((entry?.tab ?? null) !== f.tab) return;
    }
    this.openFind(cx);
  },

  revealFindHit(cx) {
    const st = this.find;
    const hit = st?.hits[st.index];
    const part = hit && st.parts?.[hit.part];
    if (!part) return;
    if (part.kind === "cell") {
      this.notebookPreview?.setFindHit?.(part.cell, { start: hit.start, end: hit.end }, cx);
    } else if (part.kind === "block") {
      if (part.slide != null) this.previewParts()[part.block].current = part.slide;
      this.revealMarkdownBlock(part.block);
    } else if (part.kind === "grid-header") {
      const grid = this.showsStructuredPreview?.() ? this.structuredGrid : this.richGrid;
      const colIndex = grid?.columnForOffset?.(part.text, hit.start) ?? -1;
      grid?.revealHeader?.(colIndex, st.query, cx);
    } else if (part.kind === "grid-row") {
      const grid = this.showsStructuredPreview?.() ? this.structuredGrid : this.richGrid;
      const colIndex = grid?.columnForOffset?.(part.text, hit.start) ?? -1;
      grid?.revealRow(part.rowIndex, st.query, cx, colIndex);
    } else if (part.kind === "tree-node") {
      this.structuredTree?.revealNode(part.nodeId, st.query, cx);
    } else if (part.kind === "archive-row") {
      this.richArchiveFindRow = part.rowIndex;
      this.richArchiveScroll?.scroll_to_item(part.rowIndex, "center");
    } else if (part.kind === "slide-deck") {
      if (this.richSlides) this.richSlides.activeTextSlide = part.slideNumber;
      if (this.richSlides?.mode === "slides") this.richSlides.go(part.slideNumber, cx);
      else this.richSlides?.textScroll?.scroll_to_item(part.cardIndex);
    } else {
      // Native source keeps its real Editor: the selection shows once focus
      // returns — typing or stepping never steals it. Only the genuine
      // gutter — no editor at all — scrolls its line rows.
      const editor = this.notebookCandidate ? this.notebookSourceCode : !this.gutterOn && this.code;
      if (editor) {
        editor.set_selected_range?.({ start: hit.start, end: hit.end });
        return;
      }
      if (this.notebookCandidate || !this.gutterOn) return;
      const { line } = lineCol(part.text, hit.start);
      const row = this.findRows?.findIndex((r) => r.type === "line" && r.number === line) ?? -1;
      if (row >= 0) st.gutter.scroll_to_item(row, "center");
      else st.pendingRow = line;
      st.horizontal.scroll_to_item(1);
    }
  },

  // The Markdown block index holding the active hit, so the preview can mark it.
  findHitBlock() {
    const st = this.find;
    const hit = st?.open && st.hits[st.index];
    const part = hit && st.parts?.[hit.part];
    return part?.kind === "block" ? part.block : -1;
  },

  findDetail() {
    const st = this.find;
    if (st.detail) return st.detail;
    const hit = st.hits[st.index];
    const part = hit && st.parts?.[hit.part];
    if (!part) return (st.detail = null);
    const { line, col } = lineCol(part.text, hit.start);
    const where =
      part.kind === "block" ? `Block ${part.block + 1} · ${line}:${col}`
      : part.kind === "cell" ? `Cell ${part.cell + 1} · ${line}:${col}`
      : part.kind === "grid-header" ? (() => {
        const grid = this.showsStructuredPreview?.() ? this.structuredGrid : this.richGrid;
        const ci = grid?.columnForOffset?.(part.text, hit.start) ?? -1;
        const colName = ci >= 0 ? grid?.columns?.[ci] : "";
        return colName ? `Header · ${colName}` : "Header";
      })()
      : part.kind === "grid-row" ? (() => {
        const grid = this.showsStructuredPreview?.() ? this.structuredGrid : this.richGrid;
        const ci = grid?.columnForOffset?.(part.text, hit.start) ?? -1;
        const colName = ci >= 0 ? grid?.columns?.[ci] : "";
        return colName ? `Row ${part.rowIndex + 1} · ${colName}` : `Row ${part.rowIndex + 1}`;
      })()
      : part.kind === "tree-node" ? `Node`
      : part.kind === "archive-row" ? `Entry ${part.rowIndex + 1}`
      : part.kind === "slide-deck" ? `Slide ${part.slideNumber}`
      : `${line}:${col}`;
    const ex = findExcerpt(part.text, hit.start, hit.end);
    const detail = { where, hint: `${where}\n${ex.before}${ex.match}${ex.after}`, line, part: hit.part, start: hit.start, end: hit.end };
    if (part.kind === "source" && !this.notebookCandidate && this.gutterOn) {
      // Display columns for the gutter's line rows: tabs expand to four
      // spaces there, and a hit is clamped to the line it starts on.
      const ls = part.text.lastIndexOf("\n", hit.start - 1) + 1;
      const le0 = part.text.indexOf("\n", hit.start);
      const le = le0 < 0 ? part.text.length : le0;
      const wide = (s) => s.replace(/\t/g, "    ").length;
      detail.dStart = wide(part.text.slice(ls, hit.start));
      detail.dEnd = detail.dStart + wide(part.text.slice(hit.start, Math.min(hit.end, le)));
    }
    return (st.detail = detail);
  },

  // The magnifier's popup: one compact opaque row anchored under the toolbar
  // button, never a second layout row over or under the document. The exact
  // hit location rides on the counter as its tooltip and accessibility label.
  findPopup() {
    const nav = this.navigation;
    const epoch = this.nativeDocRev;
    const st = this.find;
    const t = palette();
    const look = glassLook(t);
    const solidClose = look.contrast || look.solid;
    const closeInk = solidClose ? t.foreground : (look.dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = (s) => s.bg(solidClose ? t.selected : (look.dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff26" : "#00000014"));
    const closeActive = (s) => s.bg(solidClose ? t.selected : (look.dark ? "#0000006e" : "#00000028"))
      .border_color(solidClose ? t.border : (look.dark ? "#ffffff36" : "#00000022"));
    const n = st?.hits.length ?? 0;
    const counter = !st?.open || st.noText || !st.query
      ? st?.open && st.noText ? "No text" : ""
      : n ? `${st.index + 1} / ${n}${st.capped ? "+" : ""}` : "No matches";
    const d = st?.open && n ? this.findDetail() : null;
    // Native source — editor or notebook Source — paints its selection only
    // when focused, so the popup shows the exact line:col when it fits.
    const nativeSource = d && st.parts?.[d.part]?.kind === "source" && (this.notebookCandidate || !this.gutterOn);
    const inlineWhere = nativeSource && (this.findWidth ?? 0) >= 330;
    return Popover.new(`viewer-find-popup-${this.viewerId}`)
      .anchor("right_center")
      .open(Boolean(st?.open))
      .on_open_change((open, c) => {
        if (this.isClosed || this.notebookClosed) return;
        if (this.actionsEnabled && !this.actionsEnabled(nav, epoch)) return;
        if (open) this.openFind(c);
        else if (!st?.motion?.exiting) this.closeFind(c, false, true);
      })
      .trigger(
        IconButton({
          id: `viewer-find-open-${this.viewerId}`,
          icon: "search",
          label: "Find in file (⌘F)",
          small: true,
          size: 24,
          hovered: Boolean(this.findOpenHovered),
          onHover: (hovered, c) => {
            if (this.isClosed || this.notebookClosed || Boolean(this.findOpenHovered) === hovered) return;
            this.findOpenHovered = hovered;
            c.notify();
          },
          onClick: () => {},
        }),
      )
      .when(Boolean(st?.open), (el) =>
        el.content(
          (st.motion ??= new OverlayMotion()).render(
            `viewer-find-${this.viewerId}`,
            glassSurface(h_flex().id(`viewer-find-${this.viewerId}`), t, 15, "popover", surface => surface
              .w(Math.max(120, Math.min(300, (this.findWidth ?? 280) - 58)))
              .h(30)
              .min_w(0)
              .pl(3).pr(4)
              .gap(4)
              .items_center()
              .on_key_down((e, c) => {
                if (this.isClosed || this.notebookClosed || st.motion?.exiting) return;
                if (e.keystroke === "cmd-g" || e.keystroke === "cmd-shift-g") {
                  c.stop_propagation();
                  this.stepFind(e.keystroke === "cmd-shift-g" ? -1 : 1, c);
                } else if (e.keystroke === "escape") {
                  c.stop_propagation();
                  this.closeFind(c);
                }
              })
              // The popup mounts on open; focus lands in the field exactly once
              // per open — not again on later resizes.
              .on_size_change((_s, c) => {
                if (this.isClosed || this.notebookClosed) return;
                if (this.find === st && st.open && !st.motion?.exiting && st.mountedFocus) {
                  st.mountedFocus = false;
                  st.input.focus();
                }
              })
              .child(
                st.shake.wrap(`viewer-find-shake-${this.viewerId}`, field(Input.new(st.input)
                  .accessibility_label("Find in file")
                  .flex_1()
                  .min_w(0)
                  .h(24)
                  .px(4), t, false, { radius: 12 })).flex().flex_1().min_w(0),
              )
              .child(
                div()
                  .flex_none()
                  .text_size(TEXT.small)
                  .text_color(t.dim)
                  .when(Boolean(d), (el) => el.tooltip(d.hint).accessibility_label(`${counter} — ${d.where}`))
                  .child(inlineWhere ? `${d.where} · ${counter}` : counter),
              )
              .child(
                IconButton({
                  id: `viewer-find-prev-${this.viewerId}`,
                  icon: "chevron-up",
                  label: `Previous match (${shortcut("shift-enter")} / ${shortcut("cmd-shift-g")})`,
                  small: true,
                  disabled: n < 2,
                  hovered: st.hoveredBtn === "prev",
                  onHover: (hovered, c) => {
                    if (this.isClosed || this.notebookClosed || this.find !== st || st.motion?.exiting) return;
                    const next = hovered ? "prev" : st.hoveredBtn === "prev" ? null : st.hoveredBtn;
                    if (next === st.hoveredBtn) return;
                    st.hoveredBtn = next;
                    c.notify();
                  },
                  onClick: (cx) => {
                    if (this.isClosed || this.notebookClosed || st.motion?.exiting) return;
                    this.stepFind(-1, cx);
                    st.input.focus();
                  },
                }),
              )
              .child(
                IconButton({
                  id: `viewer-find-next-${this.viewerId}`,
                  icon: "chevron-down",
                  label: `Next match (${shortcut("enter")} / ${shortcut("cmd-g")})`,
                  small: true,
                  disabled: n < 2,
                  hovered: st.hoveredBtn === "next",
                  onHover: (hovered, c) => {
                    if (this.isClosed || this.notebookClosed || this.find !== st || st.motion?.exiting) return;
                    const next = hovered ? "next" : st.hoveredBtn === "next" ? null : st.hoveredBtn;
                    if (next === st.hoveredBtn) return;
                    st.hoveredBtn = next;
                    c.notify();
                  },
                  onClick: (cx) => {
                    if (this.isClosed || this.notebookClosed || st.motion?.exiting) return;
                    this.stepFind(1, cx);
                    st.input.focus();
                  },
                }),
              )
              .child(
                div()
                  .id(`viewer-find-close-${this.viewerId}`)
                  .size(22)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(11)
                  .role("button")
                  .cursor_pointer()
                  .accessibility_label(`Close find (${shortcut("escape")})`)
                  .tooltip(`Close find (${shortcut("escape")})`)
                  .border_1()
                  .border_color("#00000000")
                  .when(Boolean(st?.closeHovered), closeHover)
                  .hover(closeHover)
                  .active(closeActive)
                  .on_hover((over, c) => {
                    if (this.isClosed || this.notebookClosed || this.find !== st || st.motion?.exiting || st.closeHovered === over) return;
                    st.closeHovered = over;
                    c.notify();
                  })
                  .on_mouse_down("left", (_e, c) => { if (!this.isClosed && !this.notebookClosed) c.stop_propagation(); })
                  .on_click((_e, c) => {
                    if (this.isClosed || this.notebookClosed || st.motion?.exiting) return;
                    c.stop_propagation();
                    this.closeFind(c);
                  })
                  .child(Icon("close", 12).text_color(st?.closeHovered ? closeInk : t.dim)),
              )),
          ),
        ),
      );
  },
};
