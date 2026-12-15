import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout } from "herdr";
import { crystalPill, glassMaterial, recessedTrack, springMotion } from "./hig-ui.js";
export { glassMaterial };

export function segmented(id, t, height, width, selected) {
  const track = recessedTrack(h_flex().id(id).h(height).flex_none().p(2).gap(2).items_center().role("tab_list"), t, height / 2);
  const selection = crystalPill(div().id(`${id}-selection`).absolute().top(2).left(2 + selected * (width + 2))
    .w(width).h(height - 4), t, height / 2 - 2);
  return track.child(springMotion(selection, "left", { response: 230, damping: 1.0 }));
}

function previewContentFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab) return node;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = previewContentFrame(child);
    if (frame) return frame;
  }
  return null;
}

export function previewFrame(panesInTab, node = layout()) {
  const block = previewContentFrame(node);
  const pane = block?.content?.pane;
  const framed = pane?.lone === true || panesInTab > 1;
  const frame = framed ? pane : block;
  const header = framed ? pane?.header : null;
  const reserved = header?.content && (header.reveal ?? "always") === "always" && (header.height ?? 30) > 0;
  return {
    radius: Math.max(0, (frame?.radius ?? 0) - (frame?.border?.width ?? 0)),
    header: reserved ? header : null,
  };
}

// Round only the content edges touching the native frame; the header seam stays straight.
export function opaqueContent(element, t, panesInTab = 1) {
  const { radius, header } = previewFrame(panesInTab);
  element.bg(t.surface);
  if (!header) return element.rounded(radius);
  return header.position === "bottom" ? element.rounded_t(radius) : element.rounded_b(radius);
}
