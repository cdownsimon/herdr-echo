import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { glassLook, palette, pillScrollbar, safeZoom, scrollCornerInset, scrollSideInset, scrollTopInset, stopScrollThumbs, trackScrollThumb } from "../hig-ui.js";
import { isLight } from "../files/file-icons.js";
import { Badge, SelectableText, TEXT, TextButton, codeFont, codeSize } from "./ui.js";

const ROW_H = 26;
const MAX_INITIAL_EXPAND = 180;
const MAX_EXPAND_ALL = 10000;
const MAX_STRING_PREVIEW = 180;
const MAX_TREE_NODES = 50000;
const MAX_TREE_DEPTH = 128;

const MAX_SERIALIZE_NODES = 250000;
const MAX_SERIALIZE_BYTES = 16 * 1024 * 1024;
const JSON_NUM_EXACT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; continue; }
      bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export const LOSSLESS_NUM = Symbol.for("herdr.losslessNumber");

export function makeLosslessNum(raw) {
  return { [LOSSLESS_NUM]: String(raw) };
}

export function isTaggedNumber(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value[LOSSLESS_NUM];
  return (
    typeof raw === "string" &&
    (JSON_NUM_EXACT_RE.test(raw) || raw === "Infinity" || raw === "-Infinity" || raw === "NaN")
  );
}

function serializeJsonLossless(val, indent = 0, budget = { nodes: 0, bytes: 0 }) {
  if (++budget.nodes > MAX_SERIALIZE_NODES) {
    throw new Error("Value exceeds copy node limit.");
  }
  const emit = (chunk) => {
    budget.bytes += utf8ByteLength(chunk);
    if (budget.bytes > MAX_SERIALIZE_BYTES) {
      throw new Error("Value exceeds copy byte limit.");
    }
    return chunk;
  };
  if (isTaggedNumber(val)) {
    const raw = val[LOSSLESS_NUM];
    return emit(JSON_NUM_EXACT_RE.test(raw) ? raw : "null");
  }
  if (val === null) return emit("null");
  if (typeof val === "number") return emit(Number.isFinite(val) ? String(val) : "null");
  if (typeof val === "boolean" || typeof val === "string") return emit(JSON.stringify(val));
  const pad = "  ".repeat(indent);
  const childPad = "  ".repeat(indent + 1);
  if (Array.isArray(val)) {
    if (!val.length) return emit("[]");
    emit("[\n");
    const items = [];
    for (let i = 0; i < val.length; i++) {
      if (i > 0) emit(",\n");
      emit(childPad);
      const piece = val[i] === undefined ? emit("null") : serializeJsonLossless(val[i], indent + 1, budget);
      items.push(`${childPad}${piece}`);
    }
    emit(`\n${pad}]`);
    return `[\n${items.join(",\n")}\n${pad}]`;
  }
  if (typeof val === "object") {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (!entries.length) return emit("{}");
    emit("{\n");
    const lines = [];
    for (let i = 0; i < entries.length; i++) {
      if (i > 0) emit(",\n");
      const [k, v] = entries[i];
      emit(childPad);
      const keyStr = emit(JSON.stringify(k));
      emit(": ");
      const valStr = serializeJsonLossless(v, indent + 1, budget);
      lines.push(`${childPad}${keyStr}: ${valStr}`);
    }
    emit(`\n${pad}}`);
    return `{\n${lines.join(",\n")}\n${pad}}`;
  }
  return emit(String(val));
}

function jsonPathSegment(parent, key, isArray) {
  if (isArray) return `${parent}[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

export function jsonToTree(value, rootLabel = "root", path = "$", idPrefix = "n0", budget = { count: 0 }, depth = 0) {
  if (depth > MAX_TREE_DEPTH) {
    throw new Error("Document nesting exceeds preview depth limit.");
  }
  if (++budget.count > MAX_TREE_NODES) {
    throw new Error("Document exceeds the 50,000-node tree preview limit.");
  }
  if (value === null) {
    return { id: idPrefix, key: rootLabel, kind: "null", value: "null", path, children: [], rawValue: null };
  }
  if (isTaggedNumber(value)) {
    const rawStr = value[LOSSLESS_NUM];
    return {
      id: idPrefix,
      key: rootLabel,
      kind: "number",
      value: rawStr,
      rawNum: rawStr,
      path,
      children: [],
      rawValue: value,
    };
  }
  if (Array.isArray(value)) {
    const children = value.map((item, idx) =>
      jsonToTree(item, String(idx), jsonPathSegment(path, idx, true), `${idPrefix}.${idx}`, budget, depth + 1),
    );
    return { id: idPrefix, key: rootLabel, kind: "array", value: "", path, children, childCount: children.length, rawValue: value };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    const children = entries.map(([k, v], idx) =>
      jsonToTree(v, k, jsonPathSegment(path, k, false), `${idPrefix}.${idx}`, budget, depth + 1),
    );
    return { id: idPrefix, key: rootLabel, kind: "object", value: "", path, children, childCount: children.length, rawValue: value };
  }
  if (typeof value === "string") {
    return { id: idPrefix, key: rootLabel, kind: "string", value, path, children: [], rawValue: value };
  }
  if (typeof value === "number") {
    return { id: idPrefix, key: rootLabel, kind: "number", value: String(value), path, children: [], rawValue: value };
  }
  if (typeof value === "boolean") {
    return { id: idPrefix, key: rootLabel, kind: "boolean", value: String(value), path, children: [], rawValue: value };
  }
  return { id: idPrefix, key: rootLabel, kind: "string", value: String(value), path, children: [], rawValue: value };
}

function escapeXmlText(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(s) {
  return escapeXmlText(s)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function serializeXmlNode(node, indent = 0) {
  const pad = "  ".repeat(indent);
  if (node.kind !== "element") return `${pad}${escapeXmlText(node.value ?? "")}`;
  const attrs = Object.entries(node.attrs ?? {})
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
    .join("");
  if (!node.children?.length && !node.value) return `${pad}<${node.key}${attrs} />`;
  if (!node.children?.length) return `${pad}<${node.key}${attrs}>${escapeXmlText(node.value)}</${node.key}>`;
  const inner = node.children.map((c) => serializeXmlNode(c, indent + 1)).join("\n");
  const textPart = node.value ? `\n${pad}  ${escapeXmlText(node.value)}` : "";
  return `${pad}<${node.key}${attrs}>${textPart}\n${inner}\n${pad}</${node.key}>`;
}

export function formatNodeValueChecked(node) {
  if (!node) return { text: "", error: null };
  const checkUtf8 = (text) => {
    if (utf8ByteLength(text) > MAX_SERIALIZE_BYTES) {
      return { text: "", error: "Value exceeds copy byte limit." };
    }
    return { text, error: null };
  };
  if (node.kind === "element") {
    if (typeof node.rawXml === "string" && node.rawXml) return checkUtf8(node.rawXml);
    return checkUtf8(serializeXmlNode(node, 0));
  }
  if (node.kind === "number" && typeof node.rawNum === "string") {
    return { text: node.rawNum, error: null };
  }
  if (node.rawValue !== undefined) {
    if (typeof node.rawValue === "string") return checkUtf8(node.rawValue);
    try {
      return { text: serializeJsonLossless(node.rawValue, 0), error: null };
    } catch (err) {
      return { text: "", error: String(err?.message || "Value exceeds copy limit.") };
    }
  }
  return checkUtf8(String(node.value ?? ""));
}

export function formatNodeValue(node) {
  return formatNodeValueChecked(node).text;
}

function containerSummary(node) {
  if (node.kind === "array") return `[ ${node.children.length} ${node.children.length === 1 ? "item" : "items"} ]`;
  if (node.kind === "object") return `{ ${node.children.length} ${node.children.length === 1 ? "key" : "keys"} }`;
  if (node.kind === "element") {
    const attrCount = Object.keys(node.attrs ?? {}).length;
    const parts = [];
    if (attrCount) parts.push(`${attrCount} ${attrCount === 1 ? "attr" : "attrs"}`);
    if (node.children?.length) parts.push(`${node.children.length} ${node.children.length === 1 ? "child" : "children"}`);
    else if (node.value) parts.push(node.value.length > 48 ? `${node.value.slice(0, 48)}…` : node.value);
    return parts.join(" · ");
  }
  return "";
}

export class TreeDataState {
  constructor(root = null, format = "JSON") {
    this.scroll = VirtualListScrollHandle.new();
    this.viewWidth = 0;
    this.closed = false;
    this.copiedKind = null;
    this.copyError = null;
    this.copyTimer = null;
    this.copyReceipt = null;
    this.update(root, format);
  }

  update(root, format = "JSON", options = {}) {
    const preserve = Boolean(options.preserveState && this.nodeIndex?.size);
    const prevExpandedPaths = preserve
      ? new Set([...this.expanded].map((id) => this.nodeIndex.get(id)?.path).filter(Boolean))
      : null;
    const prevSelectedPath = preserve ? (this.selectedNode()?.path ?? null) : null;
    const prevFindPath = preserve && this.findId ? (this.nodeIndex.get(this.findId)?.path ?? null) : null;
    const prevFindQuery = preserve ? this.findQuery : "";

    this.root = root;
    this.format = format;
    this.expanded = new Set();
    this.nodeIndex = new Map();
    this.parentMap = new Map();
    this.selectedId = root?.id ?? null;
    this.findId = null;
    this.findQuery = "";
    this.totalNodes = 0;
    if (root) {
      let initialBudget = MAX_INITIAL_EXPAND;
      const walk = (node, depth, parentId) => {
        this.totalNodes++;
        this.nodeIndex.set(node.id, node);
        if (parentId) this.parentMap.set(node.id, parentId);
        if (preserve && prevSelectedPath && node.path === prevSelectedPath) {
          this.selectedId = node.id;
        }
        if (preserve && prevFindPath && node.path === prevFindPath) {
          this.findId = node.id;
          this.findQuery = prevFindQuery;
        }
        if (node.children?.length) {
          if (preserve) {
            if (prevExpandedPaths.has(node.path) || (depth === 0 && prevExpandedPaths.size === 0)) {
              this.expanded.add(node.id);
            }
          } else if (depth <= 1 && initialBudget > 0) {
            this.expanded.add(node.id);
            initialBudget -= node.children.length;
          }
          for (const child of node.children) walk(child, depth + 1, node.id);
        }
      };
      walk(root, 0, null);
    }
    this.rebuildVisible();
  }

  rebuildVisible() {
    const out = [];
    if (!this.root) {
      this.visible = out;
      return;
    }
    const visit = (node, depth) => {
      const expandable = Boolean(node.children?.length);
      const open = expandable && this.expanded.has(node.id);
      out.push({ node, depth, expandable, open });
      if (open) {
        for (const child of node.children) visit(child, depth + 1);
      }
    };
    visit(this.root, 0);
    this.visible = out;
  }

  clickNode(id, cx) {
    if (this.closed) return;
    const node = this.nodeIndex.get(id);
    if (!node) return;
    this.selectedId = id;
    if (node.children?.length) {
      if (this.expanded.has(id)) this.expanded.delete(id);
      else this.expanded.add(id);
      this.rebuildVisible();
    }
    cx?.notify?.();
  }

  expandAll(cx) {
    if (this.closed || !this.root) return;
    let count = 0;
    for (const node of this.nodeIndex.values()) {
      if (node.children?.length) {
        this.expanded.add(node.id);
        if (++count >= MAX_EXPAND_ALL) break;
      }
    }
    this.rebuildVisible();
    cx?.notify?.();
  }

  collapseAll(cx) {
    if (this.closed || !this.root) return;
    this.expanded.clear();
    if (this.root.children?.length) this.expanded.add(this.root.id);
    this.rebuildVisible();
    cx?.notify?.();
  }

  selectedNode() {
    return (this.selectedId && this.nodeIndex.get(this.selectedId)) || this.root || null;
  }

  selectedPath() {
    const node = this.selectedNode();
    return node ? (node.xpath ?? node.path ?? "") : "";
  }

  selectedText() {
    return formatNodeValue(this.selectedNode());
  }

  hasSelection() {
    return Boolean(this.selectedId && this.selectedId !== this.root?.id && this.nodeIndex.has(this.selectedId));
  }

  hasCopyableData() {
    return Boolean(this.root);
  }

  flashCopy(kind, text, cx) {
    if (this.closed || !text) return false;
    cx.write_to_clipboard(text);
    this.onCopyAction?.();
    this.copiedKind = kind;
    this.copyError = null;
    const receipt = (this.copyReceipt = {});
    this.copyTimer?.cancel?.();
    this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTimer = null;
      if (this.copyReceipt === receipt && !this.closed) {
        this.copiedKind = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
    return true;
  }

  copySelectedValue(cx) {
    if (this.closed) return "empty";
    const res = formatNodeValueChecked(this.selectedNode());
    if (res.error) {
      this.copiedKind = null;
      this.copyError = res.error;
      const receipt = (this.copyReceipt = {});
      this.copyTimer?.cancel?.();
      this.copyTimer = cx?.timer?.after(2500, (nextCx) => {
        this.copyTimer = null;
        if (this.copyReceipt === receipt && !this.closed) {
          this.copyError = null;
          nextCx.notify();
        }
      }) ?? null;
      this.onCopyAction?.();
      cx?.notify?.();
      return "limit";
    }
    if (!res.text) {
      this.copiedKind = null;
      this.copyError = null;
      this.copyReceipt = {};
      this.copyTimer?.cancel?.();
      this.copyTimer = null;
      this.onCopyAction?.();
      cx?.notify?.();
      return "empty";
    }
    return this.flashCopy("value", res.text, cx) ? "copied" : "empty";
  }

  searchParts() {
    const parts = [];
    for (const node of this.nodeIndex.values()) {
      const attrText = node.attrs
        ? Object.entries(node.attrs).map(([k, v]) => `${k}=${v}`).join(" ")
        : "";
      const text = [node.key, attrText, node.value ?? ""].filter(Boolean).join(" ");
      parts.push({ kind: "tree-node", nodeId: node.id, text });
    }
    return parts;
  }

  revealNode(nodeId, query, cx) {
    if (this.closed || !this.nodeIndex.has(nodeId)) return;
    let cur = this.parentMap.get(nodeId);
    while (cur) {
      this.expanded.add(cur);
      cur = this.parentMap.get(cur);
    }
    this.selectedId = nodeId;
    this.findId = nodeId;
    this.findQuery = query ?? "";
    this.rebuildVisible();
    const rowIdx = this.visible.findIndex((r) => r.node.id === nodeId);
    if (rowIdx >= 0) this.scroll?.scroll_to_item(rowIdx, "center");
    cx?.notify?.();
  }

  clearFind(cx) {
    if (!this.findId && !this.findQuery) return;
    this.findId = null;
    this.findQuery = "";
    cx?.notify?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    stopScrollThumbs(this);
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyReceipt = null;
    this.scroll?.release?.();
    this.scroll = null;
  }

  renderRow(entry, t, light, contrast, rowCtx = null) {
    const { node, depth, expandable, open } = entry;
    const selected = node.id === this.selectedId;
    const isHit = node.id === this.findId;
    const isXml = node.kind === "element";
    const keyLabel = isXml ? `<${node.key}>` : node.key;
    let attrPreview = "";
    if (isXml && node.attrs) {
      if (node._attrPreview === undefined) {
        const entries = Object.entries(node.attrs);
        node._attrPreview = entries.length ? " " + entries.map(([k, v]) => `${k}="${v}"`).join(" ") : "";
      }
      attrPreview = node._attrPreview;
    }
    let valText = "";
    let valColor = t.foreground;
    if (expandable) {
      if (node._summary === undefined) node._summary = containerSummary(node);
      valText = node._summary;
      valColor = t.dim;
    } else if (node.kind === "string") {
      if (node._strPreview === undefined) {
        const raw = String(node.value ?? "");
        const s = raw.includes("\n") || raw.includes("\r") ? raw.replace(/\r?\n/g, " ↵ ") : raw;
        node._strPreview = `"${s.length > MAX_STRING_PREVIEW ? `${s.slice(0, MAX_STRING_PREVIEW)}…` : s}"`;
      }
      valText = node._strPreview;
      valColor = t.ansi2;
    } else if (node.kind === "number") {
      valText = String(node.value);
      valColor = t.ansi1;
    } else if (node.kind === "boolean") {
      valText = String(node.value);
      valColor = t.ansi6;
    } else if (node.kind === "null") {
      valText = "null";
      valColor = t.dim;
    } else if (isXml && node.value) {
      if (node._xmlValPreview === undefined) {
        const raw = String(node.value);
        const s = raw.includes("\n") || raw.includes("\r") ? raw.replace(/\r?\n/g, " ↵ ") : raw;
        node._xmlValPreview = s.length > MAX_STRING_PREVIEW ? `${s.slice(0, MAX_STRING_PREVIEW)}…` : s;
      }
      valText = node._xmlValPreview;
      valColor = t.ansi2;
    }

    const hasTrailing = Boolean(attrPreview || valText);
    const rowAvail = Math.max(160, (this.viewWidth > 0 ? this.viewWidth : 460) - (24 + depth * 18 + 20));
    const keyMaxW = hasTrailing
      ? Math.max(88, Math.min(260, Math.floor(rowAvail * 0.48)))
      : rowAvail;
    const keyColor = isXml ? t.ansi5 : t.ansi4;
    const cf = rowCtx ? rowCtx.cf : codeFont();
    const rowPx = rowCtx ? rowCtx.rowPx : Math.min(13, codeSize());
    const hitBg = rowCtx ? rowCtx.hitBg : (contrast ? t.accent : (light ? "#ffe4a055" : "#76551f55"));
    const hitFg = rowCtx ? rowCtx.hitFg : (contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"));

    const keyBox = h_flex()
      .flex_none()
      .min_w(0)
      .max_w(keyMaxW)
      .items_center()
      .tooltip(String(keyLabel))
      .child(
        div()
          .min_w(0)
          .truncate()
          .text_color(keyColor)
          .child(keyLabel),
      );
    if (!isXml) keyBox.child(div().flex_none().text_color(keyColor).child(":"));

    const row = h_flex()
      .id(`td-row-${node.id}`)
      .h(ROW_H)
      .w_full()
      .min_w(0)
      .pl(12 + depth * 18)
      .pr(12)
      .gap(6)
      .items_center()
      .cursor_pointer()
      .font_family(cf)
      .text_size(rowPx);
    if (selected) row.bg(t.selected);
    else if (isHit) row.bg(hitBg);
    row.child(
      div()
        .w(12)
        .flex_none()
        .text_size(11)
        .text_color(t.dim)
        .child(expandable ? (open ? "▾" : "▸") : " "),
    ).child(keyBox);
    if (attrPreview) row.child(div().min_w(0).truncate().text_color(t.ansi3).child(attrPreview));
    if (valText) {
      row.child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_color(isHit && !selected ? hitFg : valColor)
          .child(valText),
      );
    }
    return row;
  }

  render(viewerId, t = palette(), opts = {}) {
    const look = glassLook(t);
    const light = isLight(t.surface);
    const cf = codeFont();
    const rowCtx = {
      cf,
      rowPx: Math.min(13, codeSize()),
      hitBg: look.contrast ? t.accent : (light ? "#ffe4a055" : "#76551f55"),
      hitFg: look.contrast ? t.accent_foreground : (light ? "#352408" : "#f6e7c8"),
    };
    const listId = `td-list-${viewerId}`;
    const summary = this.root
      ? `${containerSummary(this.root) || this.root.kind} · ${this.totalNodes.toLocaleString()} ${this.totalNodes === 1 ? "node" : "nodes"}`
      : "Empty";
    const pathText = this.selectedPath();
    const selNode = this.selectedNode();
    const selVal = selNode && !selNode.children?.length ? formatNodeValue(selNode).replace(/\r\n|\r|\n/g, " ") : "";
    const detailLine = pathText && selVal
      ? `${pathText} = ${selVal.length > 360 ? `${selVal.slice(0, 359)}…` : selVal}`
      : pathText;

    const bar = v_flex()
      .id(`td-bar-${viewerId}`)
      .flex_none()
      .w_full()
      .px(12)
      .pt(10)
      .pb(6)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .min_h(26)
          .gap(8)
          .items_center()
          .child(Badge(this.format, t))
          .child(div().text_size(TEXT.small).text_color(t.muted).truncate().child(summary)),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .child(
            TextButton({
              id: `td-expand-${viewerId}`,
              label: "Expand All",
              disabled: !this.root?.children?.length,
              onClick: (cx) => this.expandAll(cx),
            }),
          )
          .child(
            TextButton({
              id: `td-collapse-${viewerId}`,
              label: "Collapse All",
              disabled: !this.root?.children?.length,
              onClick: (cx) => this.collapseAll(cx),
            }),
          )
          .child(
            TextButton({
              id: `td-copy-path-${viewerId}`,
              label: this.copiedKind === "path" ? "Copied" : "Copy Path",
              disabled: !pathText,
              onClick: (cx) => this.flashCopy("path", pathText, cx),
            }),
          )
          .child(
            TextButton({
              id: `td-copy-val-${viewerId}`,
              label: this.copyError ? "Copy Limit" : (this.copiedKind === "value" ? "Copied" : "Copy Value"),
              tooltip: this.copyError || undefined,
              disabled: !this.root,
              onClick: (cx) => this.copySelectedValue(cx),
            }),
          ),
      );

    const selKey = `td-sel-${viewerId}`;
    const pathStrip = detailLine
      ? h_flex()
          .id(`td-path-${viewerId}`)
          .flex_none()
          .min_h(26)
          .px(12)
          .py(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(light ? "#00000004" : "#ffffff04")
          .tooltip(detailLine)
          .child(
            SelectableText(selKey, detailLine)
              .font_family(cf)
              .text_size(TEXT.caption)
              .text_color(t.muted)
              .on_selection_change((sel, cx) => opts.onSelectionChange?.(selKey, sel, cx)),
          )
      : null;

    const list = v_virtual_list(
      listId,
      this.visible.length,
      ROW_H,
      (i) => this.visible[i].node.id,
      (range) => {
        const out = [];
        for (let i = range.start; i < range.end; i++) out.push(this.renderRow(this.visible[i], t, light, look.contrast, rowCtx));
        return out;
      },
    )
      .on_item_click((key, cx) => {
        opts.onSelectionChange?.(selKey, { text: "" }, cx);
        opts.onFocus?.();
        this.clickNode(String(key), cx);
      })
      .track_scroll(this.scroll)
      .size_full();

    return v_flex()
      .id(`td-root-${viewerId}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .on_size_change(({ width }, cx) => {
        if (this.closed) return;
        const logical = width / safeZoom();
        if (!Number.isFinite(logical) || logical <= 0) return;
        const prev = this.viewWidth;
        if (prev > 0 && Math.abs(prev - logical) < 24) return;
        this.viewWidth = logical;
        cx?.notify?.();
      })
      .child(bar)
      .when(Boolean(pathStrip), (el) => el.child(pathStrip))
      .child(
        div()
          .id(`td-viewport-${viewerId}`)
          .relative()
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", () => opts.onFocus?.())
          .on_scroll_wheel((_e, cx) => {
            if (!this.closed) trackScrollThumb(this, listId, this.scroll, cx);
          })
          .child(list)
          .child(pillScrollbar(Scrollbar.vertical(listId), {
            id: listId, handle: this.scroll, t,
            top: scrollTopInset, bottom: scrollCornerInset, right: scrollSideInset, view: this,
          })),
      );
  }
}
