// Where the helper draws a page: over a Browser pane's body, less a 6 pt gutter.
// All lengths are window px (layout px times zoom).

const child = (node, id) => node?.children?.find(n => n.id === id);
const shellOf = root => child(root, "shell");
const workOf = root => child(shellOf(root), "work");
const rowOf = root => child(workOf(root), "work-body");
const paneFrame = root => child(child(rowOf(root), "center"), "main")?.content?.pane;
const dockBottom = (root, zoom) => (root.padding + (paneFrame(root)?.border?.width ?? 0) + 6) * zoom;
const px = value => Number.isFinite(value) && value > 0 ? value : 0;

/** Inner radius in layout pixels, before the native slot applies zoom. */
export const paneRadius = root => Math.max(0, (paneFrame(root)?.radius ?? 18) - 6);

function inspectorInset(row, inspector, zoom, inspectorWidth) {
  return (inspectorWidth ?? inspector.size?.px * zoom) + (row.gap ?? 0) * zoom;
}

export function chromeInsets(root, zoom, inspectorWidth = null) {
  const work = workOf(root), row = rowOf(root), center = child(row, "center");
  const toolbar = child(work, "toolbar"), tabs = child(center, "tabs");
  const inspector = child(row, "inspector"), open = inspector && !inspector.hidden;
  const top = px(root?.padding)
    + (toolbar && !toolbar.hidden ? px(toolbar.size?.px) + px(work.gap) : 0)
    + (tabs && !tabs.hidden ? px(tabs.size?.px) + px(center.gap) : 0);
  return { top: px(top * zoom), left: sidebarInset(root, zoom),
    right: open ? px(inspectorInset(row, inspector, zoom, inspectorWidth)) : 0,
    inspectorHeader: open ? px((child(inspector, "inspector-tabs")?.size?.px ?? 40) * zoom) : 0 };
}

function slot(host, width, height, right, bottom, radius, tab) {
  const values = [host?.x, host?.y, host?.width, host?.height, width, height, right, bottom, radius];
  if (!values.every(Number.isFinite) || width < 120 || height < 90 || right < 0 || bottom < 0 ||
      width + right > host.width + 1 || height + bottom > host.height + 1) return null;
  return { host, width, height, right, bottom, radius, tab };
}

/** A Browser pane that fills its tab. The tab body sits inside the native pane border and can have
 *  the inspector to its right. */
export function dockState(root, host, size, zoom, tab = null, inspectorWidth = null, corner = null) {
  const row = rowOf(root);
  const inspector = child(row, "inspector");
  if (!tab || !host || !size || !row) return null;
  const gutter = 6 * zoom;
  const width = size.width - 2 * gutter;
  const bottom = dockBottom(root, zoom);
  let right = bottom;
  if (inspector && !inspector.hidden) {
    right += inspectorInset(row, inspector, zoom, inspectorWidth);
    // The two resize callbacks can be a frame apart. A narrower trailing split still docks right.
    const leftEdge = bottom + sidebarInset(root, zoom);
    const fitted = host.width - leftEdge - width;
    const pinned = corner && Math.abs(corner.x + gutter - bottom) <= 1;
    if (fitted >= bottom - 2 && (right > fitted || pinned || (inspectorWidth != null && fitted - right <= gutter)))
      right = Math.max(bottom, fitted);
  }
  return slot(host, width, size.height - 2 * gutter, right, bottom, paneRadius(root) * zoom, tab);
}

/** The panes of a tab in order, with the zoomed one marked: a change means a pane moved. */
export const paneOrder = panes => panes.map(p => p.pane + (p.zoomed ? "*" : "")).join(",");

// Store the leading corner relative to the work area so moving the sidebar preserves both axes.
function sidebarInset(root, zoom) {
  const shell = shellOf(root), sidebar = child(shell, "sidebar");
  const width = px(sidebar?.size?.px);
  return !width || sidebar.hidden || sidebar.collapsed ? 0 : px((width + px(shell.gap)) * zoom);
}

export function geometryKeys(root, { host, zoom, fullscreen, inspectorWidth, order }) {
  const shell = shellOf(root), work = workOf(root), row = rowOf(root);
  const center = child(row, "center"), frame = paneFrame(root);
  const placement = node => [node?.hidden, node?.size, node?.padding];
  const cornerKey = JSON.stringify([zoom, fullscreen, root?.padding, root?.gap, root?.titlebar,
    placement(shell), placement(work), work?.gap,
    placement(child(work, "toolbar")), placement(row), placement(center), center?.gap,
    placement(child(center, "tabs")), placement(child(center, "main")), frame?.border?.width,
    frame?.header?.position, frame?.header?.height, frame?.header?.reveal]);
  const inspector = child(row, "inspector");
  const bounds = [cornerKey, frame?.gap, frame?.radius, host.width, host.height, order];
  const dock = [...bounds, sidebarInset(root, zoom), !inspector?.hidden, row?.gap];
  const key = JSON.stringify([...dock, inspector?.hidden ? null : [inspector?.size, inspectorWidth]]);
  return { cornerKey, frameKey: JSON.stringify(bounds), dockKey: JSON.stringify(dock), key };
}

function boundsState(root, x, y, size, { host, zoom, tab, first }) {
  const gutter = 6 * zoom;
  const width = size.width - 2 * gutter, top = y + gutter;
  let height = size.height - 2 * gutter;
  if (first) {
    // Keep the solo frame's fractional height and bottom when AppKit rounds them separately.
    const solo = host.height - top - dockBottom(root, zoom);
    height = solo + Math.round(height - solo);
  }
  return slot(host, width, height, host.width - width - (x + gutter), host.height - height - top,
    paneRadius(root) * zoom, tab);
}

/** A pointer measurement holds until the pane, its size or its layout changes. */
export function measuredState(root, measured, view) {
  const { pane, size, host, order, key } = view;
  if (!measured || measured.pane !== pane || measured.order !== order || measured.key !== key || !size || !host) return null;
  const near = (a, b) => Math.abs(a - b) <= 1;
  if (!near(measured.width, size.width) || !near(measured.height, size.height) ||
      !near(measured.window?.width, host.width) || !near(measured.window?.height, host.height)) return null;
  return boundsState(root, measured.x, measured.y, measured, view);
}

export function leadingCorner(state, zoom, key, root) {
  return { key, x: state.host.width - state.width - state.right - 6 * zoom - sidebarInset(root, zoom),
    y: state.host.height - state.height - state.bottom - 6 * zoom };
}

export function splitState(root, view, measured, corner) {
  const { first, last, host, size, zoom, tab, inspectorWidth, cornerKey } = view;
  // A split can round the same leading edge to the adjacent window pixel.
  const leading = first && corner && corner.key === cornerKey;
  const fresh = measuredState(root, leading && Math.abs(measured?.y - corner.y) <= 1
    ? { ...measured, y: corner.y } : measured, view);
  if (fresh) return fresh;
  if (last) return dockState(root, host, size, zoom, tab, inspectorWidth);
  if (leading && size)
    return boundsState(root, corner.x + sidebarInset(root, zoom), corner.y, size, view);
  return null;
}

// The Echo toast mod's placement (echo-toast/main.js): keep these in step.
const TOAST = { width: 340, shadow: 14, margin: 18, gap: 10, capsule: 60, capsuleRadius: 30, bannerRadius: 22 };
const HOLE_PAD = 2;          // just past the card's antialiased edge, so no dark rim shows

/** Where notifications sit, so the page window leaves them visible instead of hiding. */
export function toastHoles(stack, session, viewport, zoom) {
  if (!Array.isArray(stack) || !viewport || !(zoom > 0)) return [];
  const ceiling = Math.floor(viewport.height / zoom - TOAST.margin - TOAST.shadow);
  const x = Math.max(0, viewport.width / zoom - TOAST.width - TOAST.margin - TOAST.shadow) + TOAST.shadow;
  const holes = [];
  const hole = (left, top, width, height, radius) => holes.push({
    x: left * zoom, y: top * zoom, width: width * zoom, height: height * zoom, radius: radius * zoom,
  });
  for (const e of stack) {
    if (e?.session !== session || !Number.isFinite(e.bottom) || !Number.isFinite(e.height) || e.height <= 0) continue;
    const bottom = ceiling - e.bottom + TOAST.shadow;
    const cards = e.stackPanel && Array.isArray(e.cardHeights) && e.cardHeights.length
      && e.cardHeights.every(h => Number.isFinite(h) && h > 0) ? e.cardHeights : [e.height];
    let offset = 0;
    for (const h of cards) {
      const radius = h > TOAST.capsule ? TOAST.bannerRadius : TOAST.capsuleRadius;
      hole(x - HOLE_PAD, bottom - offset - h - HOLE_PAD, TOAST.width + 2 * HOLE_PAD, h + 2 * HOLE_PAD, radius + HOLE_PAD);
      offset += h + TOAST.gap;
    }
    // The native even-odd mask fills overlaps back in. Cut only the part outside the padded card.
    const right = x + TOAST.width - 26 + HOLE_PAD;
    const actionsWidth = 128 + 2 * HOLE_PAD;
    if (e.peek > 0 || e.pileBadge) {
      const width = e.expandedPanel ? actionsWidth : 44 + 2 * HOLE_PAD;
      hole(right - width, bottom - e.height - 11 - HOLE_PAD, width, 11, HOLE_PAD);
    }
    // The expanded panel's 28 pt action row sits at the bottom of its 14 pt shadow padding.
    if (e.expandedPanel) hole(right - actionsWidth, bottom + HOLE_PAD, actionsWidth, 8, HOLE_PAD);
  }
  return holes;
}
