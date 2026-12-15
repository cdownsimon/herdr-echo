import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHostEnv, element, find, findAll, findLayoutNode, mountHigUi } from "./e2e/harness.mjs";

const mod = name => "echo-" + name;
const wheel = (y = -14, x = 0) => ({ delta: { x, y } });
function handlers(tree, id) {
  const node = find(tree, id);
  assert.ok(node, id + " is mounted");
  return node.handlers;
}
const rows = n => Array.from({ length: n }, (_, i) => ({ id: "r" + i, label: "Row " + i }));

function handle(offset = 0, content = 654, viewport = 200) {
  return {
    pos: offset, size: content,
    offset() { return { x: this.pos, y: this.pos }; },
    content_size() { return { width: this.size, height: this.size }; },
    viewport_size() { return { width: viewport, height: viewport }; },
  };
}

test("ScrollEdges keeps native padding stable across 50 estimates, measurements and polls at zoom 2", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const padding of [4, 6, 8]) {
    const edges = new ScrollEdges({ bottomInset: 8 });
    const scroll = handle(443), estimated = scroll.size - padding;
    const native = { offset: 443, viewport: 200, content: scroll.size };
    edges.measure("viewport", 400, cx, 2);
    edges.measure("content", estimated * 2, cx, 2);
    edges.setContent(estimated, scroll);
    edges.setOffset(443);
    assert.equal(edges.bottom, true);
    const before = cx.notifies;
    for (let i = 0; i < 50; i++) {
      edges.setContent(estimated, i % 2 ? null : scroll);
      assert.equal(edges.bottom, true);
      edges.measure("content", estimated * 2 + i % 2, cx, 2);
      assert.equal(edges.content, 654);
      edges.syncHandle(native, cx);
      assert.equal(edges.bottom, true);
    }
    assert.equal(cx.notifies, before);
    edges.wheel(wheel(10), cx);
    assert.equal(edges.offset, 438);
  }
});

test("ScrollEdges rejects stale native heights during addition, removal, folding and remeasurement", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  const edges = new ScrollEdges(), scroll = handle(454);
  edges.viewport = 200;
  edges.setContent(648, scroll);
  edges.setContent(648.5, scroll);
  assert.equal(edges.content, 654);
  for (const estimate of [724, 648, 248]) {
    edges.setOffset(999);
    const old = scroll.size;
    edges.setContent(estimate, estimate === 648 ? null : scroll);
    assert.equal(edges.offset, Math.min(old, estimate) - 200);
    assert.equal(edges.estimate.stale, old);
    edges.syncHandle({ content: old, viewport: 200, offset: 999 }, cx);
    assert.equal(edges.content, estimate);
    edges.setContent(estimate, scroll);
    assert.equal(edges.content, estimate);
    scroll.size = estimate + 6;
    if (estimate === 724) edges.syncHandle({ content: scroll.size }, cx);
    else edges.setContent(estimate, scroll);
    assert.equal(edges.estimate.stale, null);
    assert.equal(edges.content, scroll.size);
  }
  edges.measure("content", 496, cx, 2);
  edges.measure("content", 400, cx, 2);
  assert.equal(edges.measurement.stale, 254);
  edges.syncHandle({ content: 254, offset: 40 }, cx);
  assert.equal(edges.content, 200);
  assert.equal(edges.offset, 0);
  edges.syncHandle({ content: 206, offset: 40 }, cx);
  assert.equal(edges.content, 206);
  assert.equal(edges.offset, 6);
  edges.setContent(-4);
  assert.equal(edges.content, 0);
  edges.content = 400;
  assert.equal(edges.maximum, 200);
});

test("SmoothReveal keeps a 1 px manual or blocked target, then seeds full-height travel from the native bottom", async () => {
  const env = createHostEnv();
  const { view, cx } = await env.mount(mod("spaces"));
  const { reveal, edges, scroll } = view;
  Object.assign(scroll, handle(-454));
  edges.viewport = 200;
  edges.content = 654;
  const render = opts => reveal.render(view, { activeKey: "first", top: 4, height: 34,
    changed: true, zoomScale: 1, lensDistance: 454, ...opts });
  for (const blocked of [true, false]) {
    reveal.lastRenderedTop = 454;
    if (!blocked) reveal.interrupt();
    const { target, scrollMotion } = render({ blocked });
    assert.equal(scrollMotion.duration, 0);
    assert.equal(target.styles.h[0], 1);
    assert.ok(target.styles.top[0] + target.styles.h[0] + 8 < edges.content);
    assert.equal(reveal.lastRenderedTop, null);
  }
  reveal.clearManual(view);
  const seed = render();
  assert.equal(seed.target.styles.h[0], 200);
  assert.equal(seed.target.styles.top[0], 454);
  assert.equal(scroll.items.length, 0);
  seed.seedDriver.handlers.on_size_change({}, cx);
  await env.advanceTimers(0);
  const glide = render({ changed: false });
  assert.equal(glide.target.styles.h[0], 200);
  assert.equal(glide.target.styles.top[0], 0);
  assert.ok(glide.scrollMotion.duration > 0);
  assert.deepEqual(scroll.items, [0]);
});

for (const axis of ["vertical", "horizontal", "both"]) {
  test(axis + " thumb ignores both rubber-band bounces in either offset convention", async () => {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi();
    const paints = [];
    cx.notify = target => paints.push(target);
    for (const sign of [1, -1]) {
      const view = {}, scroll = handle(sign * 454);
      ui.trackScrollThumb(view, "list", scroll, cx, null, axis);
      ui.pillScrollbar(element(), { view, id: "list", handle: scroll, axis });
      const tick = async pos => { scroll.pos = sign * pos; await env.advanceTimers(8); };
      paints.length = 0;
      await tick(468);
      await tick(454);
      assert.equal(paints.length, 0);
      await tick(0);
      assert.equal(paints.length, 1);
      assert.ok(paints[0], "real motion repaints the mounted entity");
      await tick(-14);
      await tick(0);
      assert.equal(paints.length, 1);
      ui.stopScrollThumbs(view);
    }
  });
}

test("a bounce before the first scroll never sets the wrong direction or stalls a small swipe", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) {
    for (const sign of [-1, 1]) {
      const view = {}, scroll = handle();
      ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: 14, y: 14 });
      ui.pillScrollbar(element(), { view, id: "list", handle: scroll, axis });
      const before = cx.notifies;
      for (const pos of [-14, 0]) {
        scroll.pos = sign * pos;
        await env.advanceTimers(8);
        assert.equal(cx.notifies, before);
      }
      scroll.pos = sign * 5;
      await env.advanceTimers(16);
      assert.equal(cx.notifies, before + 1);
      ui.stopScrollThumbs(view);
    }
  }
});

test("mounting during top overscroll cannot lock a handle to the wrong direction", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  const view = {}, scroll = handle(-14), edges = new ui.ScrollEdges();
  ui.trackScrollThumb(view, "list", scroll, cx, edges);
  await env.advanceTimers(8);
  scroll.pos = 0;
  await env.advanceTimers(8);
  scroll.pos = 40;
  await env.advanceTimers(8);
  assert.equal(edges.offset, 40);
  ui.stopScrollThumbs(view);
});

test("thumb mount, fallback and resumed edge sync each request just one parent paint", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const allocate of [cx.new, undefined]) {
    const view = {}, scroll = handle(14), edges = new ui.ScrollEdges();
    cx.new = allocate;
    const paints = [];
    cx.notify = target => paints.push(target);
    const start = notify => ui.trackScrollThumb(view, "list", scroll, cx, edges, "vertical", false, notify);
    assert.equal(start(true), true);
    assert.equal(edges.offset, 14);
    assert.deepEqual(paints, [undefined]);
    const state = view._scrollThumbState.get("list");
    state.timer.cancel();
    state.timer = null;
    scroll.pos = 0;
    assert.equal(start(false), true);
    assert.deepEqual(paints, [undefined, undefined]);
    ui.stopScrollThumbs(view);
  }
});

function checkFirstWheel(owner, edges, scroll, onWheel, cx, content = 654, viewport = 200) {
  Object.assign(scroll, handle(14, content, viewport));
  edges.viewport = viewport;
  edges.content = content;
  const before = cx.notifies;
  onWheel(wheel(), cx);
  assert.equal(edges.offset, 14, "the first native delta must not be applied twice");
  assert.equal(cx.notifies, before + 1, "edge, hover and thumb mount share a paint");
  assert.equal(owner._scrollThumbState.size, 1);
}

async function checkHover(env, cx, controls) {
  await env.advanceTimers(159);
  const start = cx.notifies;
  for (const [hover] of controls) hover(true, cx);
  assert.equal(cx.notifies, start);
  await env.advanceTimers(1);
  for (const [, owner, key, value] of controls) {
    assert.equal(owner[key], value, key);
  }
  for (const [hover, owner, key] of controls.toReversed()) {
    hover(false, cx);
    assert.equal(owner[key], null, key);
  }
}

test("glass-spaces-list clears dwell and hover, respects wheel and reveal guards, and preserves leaves", async () => {
  const env = createHostEnv({ agents: [{ address: "a", status: "working", space: "space-1" }] });
  const { view, cx } = await env.mount(mod("spaces"));
  view.machines = [{ name: "remote", state: "offline" }];
  const id = "glass-spaces-list";
  const list = view;
  const render = () => view.renderSpaces(env.colors, env.spaces, env.panes, cx);
  const tree = render();
  const controls = [
    [handlers(tree, "machine-remote").on_hover, list, "hoveredMachineRow", "remote"],
    [handlers(tree, "machine-fold-remote").on_hover, list, "hoveredMachineBtn", "machine-fold-remote"],
  ];
  const { on_scroll_wheel: onWheel } = handlers(tree, id);
  const { edges, scroll } = list;
  assert.ok(edges.lastEstimatedContent > 0);
  // topInset(4) + This Mac(32) + interGroupGap(6) + space-1(35) + agent a(32) + interGroupGap(6) + remote(32) + bottomInset(8)
  assert.equal(edges.lastEstimatedContent, 4 + 32 + 6 + 35 + 32 + 6 + 32 + 8);
  Object.assign(scroll, handle(0, edges.lastEstimatedContent + 6, 50));
  render();
  assert.equal(edges.content, scroll.size);
  for (const [hover] of controls) hover(true, cx);
  list.hoveredSpace = "space-1";
  Object.assign(list.agentsList, { hovered: "a", hoveredFocusKey: "ag:a" });
  list.inspectorHover.update("other", true, cx, false);
  assert.equal(list.inspectorHover.id, "other");
  // Keep the short list scrollable when the next render remeasures the rows.
  checkFirstWheel(list, edges, scroll, onWheel, cx, scroll.size, 50);
  assert.equal(list.inspectorHover.id, null);
  for (const key of ["hoveredSpace", "hoveredMachineRow", "hoveredMachineBtn"]) assert.equal(list[key], null);
  assert.equal(list.agentsList.hovered, null);
  assert.equal(list.agentsList.hoveredFocusKey, null);
  await checkHover(env, cx, controls);
  handlers(tree, id + "-viewport").on_hover(true, cx);
  const native = handlers(render(), id + "-native-scrollbar");
  await heldThumb(env, cx, list, id, native, controls.map(([hover, , field, key]) => [hover, field, key]));
  list.reveal.pendingSeed = {};
  const before = cx.notifies;
  for (const [hover] of controls) hover(true, cx);
  assert.equal(cx.notifies, before);
  list.reveal.pendingSeed = null;
  controls[0][0](true, cx);
  const again = cx.notifies;
  onWheel(wheel(), cx);
  assert.equal(cx.notifies, again + 1, "clearing only the header still repaints");
  edges.viewport = edges.content;
  env.now += 160;
  for (const [hover] of controls) hover(true, cx);
  list.inspectorHover.update("other", true, cx, false);
  onWheel(wheel(), cx);
  assert.equal(list.inspectorHover.id, null, "clear even on a short list");
  for (const [, owner, key, value] of controls) assert.equal(owner[key], value, key);
});

test("glass-spaces-list checkNew defers during manual wheel or thumb drag for at most 500 ms", async () => {
  const env = createHostEnv();
  const { view, cx } = await env.mount(mod("spaces"));
  const id = "glass-spaces-list";
  for (const dragging of [false, true]) {
    const start = view.lastCheckNewAt = env.now;
    env.now += 499;
    view.edges.lastWheelAt = dragging ? 0 : env.now;
    view._scrollThumbState = new Map([[id, { dragging }]]);
    view.checkNew(cx);
    assert.equal(view.lastCheckNewAt, start);
    env.now++;
    view.checkNew(cx);
    assert.equal(view.lastCheckNewAt, start + 500);
    view._scrollThumbState.clear();
    env.now += 160;
    view.checkNew(cx);
    assert.equal(view.lastCheckNewAt, env.now);
  }
});

test("Browser wheel syncs once and guards row and close hover until idle", async () => {
  const env = createHostEnv();
  const { view, cx } = await env.mount(mod("browser"), {}, { entry: "inspector.js", exportName: "PagesView" });
  const page = { id: "one", title: "One" };
  const row = view.row(page, env.colors).handlers.on_hover;
  row(true, cx);
  const close = handlers(view.row(page, env.colors), "browser-close-one").on_hover;
  close(true, cx);
  const list = view.scrollArea(element(), env.colors, cx);
  checkFirstWheel(view, view.edges, view.scroll, handlers(list, "browser-list").on_scroll_wheel, cx);
  assert.equal(view.hovered, null);
  assert.equal(view.closeHovered, null);
  await checkHover(env, cx, [[row, view, "hovered", "one"], [close, view, "closeHovered", "one"]]);
  handlers(view.section("Pages", 1, env.colors), "browser-pages-toggle").on_click({}, cx);
  row(true, cx);
  close(true, cx);
  assert.deepEqual([view.hovered, view.closeHovered], [null, null]);
  view.close();
});

test("Git graph keeps native height and Changes applies each wheel delta once", async () => {
  const env = createHostEnv();
  const { view: { part: graph }, cx, evaluateFile } = await env.mount(mod("git"), { role: "graph" });
  Object.assign(graph.scrollHandle, handle());
  graph.list(env.colors, "mono");
  assert.equal(graph.edges.content, 654);
  assert.equal(graph.edges.estimate.pairs.size, 0);
  graph.base = rows(20).map(({ id, label }) => ({ hash: id, subject: label, parents: [], refs: [], time: 0 }));
  graph.build();
  graph.scrollHandle.size = graph.commits.length * graph.rowH() + 6;
  graph.list(env.colors, "mono");
  assert.equal(graph.edges.content, graph.scrollHandle.size);
  assert.equal(graph.edges.estimate.accepted, graph.scrollHandle.size - 6);
  const { sidebarMethods } = await evaluateFile("changes/views/sidebar.js");
  const sidebar = { ...sidebarMethods, embedded: true, hoverScrollbars: true, changesScroll: {}, actionHover: "x" };
  const tree = sidebar.sidebarScroll(element(), "changes-list", env.colors, cx);
  const edges = sidebar.listEdges.get("changes-list");
  checkFirstWheel(sidebar, edges, sidebar.changesScroll, handlers(tree, "changes-list").on_scroll_wheel, cx);
  assert.equal(sidebar.actionHover, null);
});

test("Git split diff leaves vertical and tied gestures to the list and consumes horizontal or Shift input", async () => {
  const env = createHostEnv();
  const { cx, evaluateFile } = await env.mount(mod("git"), { role: "graph" });
  const { diffMethods } = await evaluateFile("changes/views/diff.js");
  const diff = { ...diffMethods, splitOffset: 0, width: 200, diffScroll: handle() };
  const swipe = diff.scrollsTogether(element(), "diff").handlers.on_scroll_wheel;
  swipe(wheel(-14, 2), cx);
  assert.equal(cx.stopped, 0);
  assert.ok(diff._scrollThumbState?.get("diff")?.active, "vertical input starts thumb tracking");
  swipe(wheel(-14, -14), cx);
  swipe({}, cx);
  assert.equal(cx.stopped, 0);
  assert.equal(diff.splitOffset, 0);
  const before = cx.notifies;
  swipe(wheel(-2, -14), cx);
  assert.equal(diff.splitOffset, 14);
  swipe({ ...wheel(-30), modifiers: { shift: true } }, cx);
  assert.equal(diff.splitOffset, 40);
  swipe(wheel(0, -10), cx);
  assert.equal(cx.notifies, before + 2);
  swipe(wheel(0, 100), cx);
  assert.equal(diff.splitOffset, 0);
  assert.equal(cx.stopped, 4);
  for (const dy of [-14, 0]) {
    diff.splitOffset = 20;
    cx.stopped = 0;
    swipe({ ...wheel(dy, 2), modifiers: { shift: true } }, cx);
    assert.equal(diff.splitOffset, 18);
    assert.equal(cx.stopped, 1);
  }
});

test("40-card expanded Toast clears both hovers once and restores them when idle or no longer overflowing", async () => {
  const expanded = rows(40).map(({ label }, order) => ({ order, naturalHeight: 60, props: { title: label, timeout: 0 } }));
  const env = createHostEnv({ sharedInit: { [mod("toast.session")]: "q", [mod("toast.queue")]: { session: "q", expanded } } });
  const { view, render, cx, props } = await env.mount(mod("toast"), { custom: true, expandedStack: true, panelHeight: 300 });
  const tree = render();
  assert.equal(findAll(tree, n => /^notification-card-\d+$/.test(n.elementId)).length, 40);
  const controls = [
    [handlers(tree, "notification-card-0").on_hover, view, "hoveredCard", 0],
    [handlers(tree, "notification-dismiss-0").on_hover, view, "dismissHoveredCard", 0],
  ];
  const scroll = handlers(tree, "notification-scroll-viewport").on_scroll_wheel;
  for (let i = 0; i < 2; i++) {
    for (const [hover] of controls) hover(true, cx);
    const before = cx.notifies;
    scroll(wheel(), cx);
    assert.equal(cx.notifies, before + 1);
    assert.equal(view.hoveredCard, null);
    assert.equal(view.dismissHoveredCard, null);
    await checkHover(env, cx, controls);
  }
  handlers(tree, "notification-scroll-viewport").on_hover(true, cx);
  await heldThumb(env, cx, view, "notification-scroll", handlers(render(), "notification-scroll-native-scrollbar"),
    controls.map(([hover, , field, order]) => [hover, field, order]));
  scroll(wheel(), cx);
  for (const [hover] of controls) hover(true, cx);
  props.panelHeight = 4000;
  const short = render();
  handlers(short, "notification-card-1").on_hover(true, cx);
  handlers(short, "notification-dismiss-1").on_hover(true, cx);
  assert.equal(view.hoveredCard, 1);
  assert.equal(view.dismissHoveredCard, 1);
});

const tabs = rows(20).map(({ id, label }, i) => ({ id, name: label, named: true, active: i === 0 }));

test("Tabs suppresses compact tab and close enters, but allows leaves on the horizontal strip", async () => {
  const env = createHostEnv();
  env.spaces[0].tabs = tabs;
  const { view, render, cx } = await env.mount(mod("tabs"));
  view.viewportWidth = 200;
  const tab = handlers(render(), "tab-r1").on_hover;
  tab(true, cx);
  const tree = render(), close = handlers(tree, "close-r1").on_hover;
  close(true, cx);
  handlers(tree, "tab-scroll").on_scroll_wheel(wheel(0, -12), cx);
  close(false, cx);
  tab(false, cx);
  assert.equal(view.hoveredTab, null);
  assert.equal(view.hoveredClose, null);
  await checkHover(env, cx, [[tab, view, "hoveredTab", "r1"], [close, view, "hoveredClose", "r1"]]);
});

async function checkMenu(env, cx, tree, listId, rowId, owner, index) {
  const hover = handlers(tree, rowId).on_hover;
  hover(true, cx);
  assert.equal(owner.at, index);
  handlers(tree, listId).on_scroll_wheel(wheel(), cx);
  const key = findAll(tree, n => n.handlers?.on_key_down)[0].handlers.on_key_down;
  hover(true, cx);
  key({ key: "down" }, cx);
  assert.ok(owner._scrollHover?.timer === null, "keyboard cancels deferred hover");
  assert.equal(owner.at, index + 1);
  await env.advanceTimers(159);
  const before = cx.notifies;
  hover(true, cx);
  assert.equal(owner.at, index + 1);
  assert.equal(cx.notifies, before);
  await env.advanceTimers(1);
  assert.equal(owner.at, index, "a single entry is promoted at idle");
  assert.equal(cx.notifies, before + 1);
  hover(false, cx);
  assert.equal(owner.at, index);
  const state = owner._scrollThumbState.get(listId === "files-menu-viewport" ? "files-menu-list" : listId);
  state.dragging = true;
  owner.at = index + 1;
  hover(true, cx);
  await env.advanceTimers(48);
  assert.equal(owner.at, index + 1, "held menu thumb blocks pointer takeover");
  state.dragging = false;
  await env.advanceTimers(16);
  assert.equal(owner.at, index);
  handlers(tree, listId).on_scroll_wheel(wheel(), cx);
  hover(true, cx);
  const timer = owner._scrollHover?.timer;
  assert.ok(timer, "one menu landing is pending");
  key({ key: "escape" }, cx);
  assert.equal(timer.cancelled, true);
}

test("Git, Needs You and New Menu ignore wheel hover but follow keyboard navigation", async () => {
  const agents = rows(20).map(({ id, label }) => ({ address: id, key: id, name: label, installed: true, status: "blocked" }));
  const env = createHostEnv({ agents });
  const git = await env.mount(mod("git"), { role: "menu", target: { kind: "uncommitted" }, ctx: {} });
  git.view.part.items = rows(20).map(row => ({ ...row, icon: "branch", action: { type: "showChanges" } }));
  await checkMenu(env, git.cx, git.render(), "git-graph-menu-list", "gm-2", git.view.part, 2);
  const needs = await env.mount(mod("chrome"), {}, { entry: "needs-you.js", exportName: "NeedsYouMenu" });
  await checkMenu(env, needs.cx, needs.render(), "needs-you-list", "needs-you-row-r2", needs.view, 2);
  const menu = await env.mount(mod("new-menu"), { agents });
  await checkMenu(env, menu.cx, menu.render(), "new-menu-agents", "r2", menu.view, 3);
});

async function files() {
  const env = createHostEnv();
  const inst = await env.mount(mod("files"), {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
  return { env, ...inst };
}

test("Files menu keeps its native height, suppresses wheel hover and reveals keyboard selection", async () => {
  const { env, cx, view, evaluateFile } = await files();
  const { contextMenuMethods } = await evaluateFile("views/context-menu.js");
  const menu = { ...contextMenuMethods, at: -1, frozenMenuItems: [{ items: rows(20) }],
    contextMenuMotion: view, contextMenuScroll: { ...handle(0, 606), scroll_to_item() {} } };
  const tree = menu.menuView();
  assert.equal(menu.menuEdges.lastEstimatedContent, 600);
  assert.equal(menu.menuEdges.content, 606, "render uses native padding before the first wheel");
  await checkMenu(env, cx, tree, "files-menu-viewport", "files-menu-r2", menu, 2);
});

test("Files Select guards only scrollable pointer moves while keyboard moves still reveal choices", async () => {
  const { env, cx, evaluateFile } = await files();
  const { menuMethods } = await evaluateFile("actions/menus.js");
  const chooser = { ...menuMethods, openMenu: "files", menuIndex: 0,
    chooserScroll: { scroll_to_item(i) { this.revealed = i; } } };
  const render = n => chooser.chooser({ id: "files", label: "Files", choices: rows(n) });
  const tree = render(30);
  handlers(tree, "files-menu-list").on_scroll_wheel(wheel(), cx);
  const hover = handlers(tree, "files-option-r2").on_hover;
  const key = findAll(tree, n => n.handlers?.on_action)[0].handlers.on_key_down;
  key({ key: "down" }, cx);
  assert.equal(chooser.menuIndex, 1);
  assert.equal(chooser.chooserScroll.revealed, 2);
  await env.advanceTimers(159);
  hover(true, cx);
  assert.equal(chooser.menuIndex, 1);
  await env.advanceTimers(1);
  assert.equal(chooser.menuIndex, 2);
  handlers(tree, "files-menu-list").on_scroll_wheel(wheel(), cx);
  hover(true, cx);
  key({ key: "down" }, cx);
  assert.ok(chooser._scrollHover.timer === null);
  await env.advanceTimers(160);
  const state = chooser._scrollThumbState.get("files-menu-list");
  state.dragging = true;
  hover(true, cx);
  await env.advanceTimers(32);
  assert.equal(chooser.menuIndex, 3, "Down advances from the promoted index 2 before repaint");
  assert.equal(chooser.chooserScroll.revealed, 4);
  state.dragging = false;
  await env.advanceTimers(16);
  assert.equal(chooser.menuIndex, 2);
  handlers(tree, "files-menu-list").on_scroll_wheel(wheel(), cx);
  hover(true, cx);
  handlers(render(4), "files-option-r3").on_hover(true, cx);
  assert.equal(chooser.menuIndex, 3);
  await env.advanceTimers(200);
  assert.equal(chooser.menuIndex, 3);
});

test("Worktree wheel mounts the thumb once and skips parent paints for the rest of the burst", async () => {
  const env = createHostEnv();
  const { view, cx, evaluateFile } = await env.mount(mod("menu"), { role: "worktree", action: "open", space: "space-1" });
  const dialog = view.worktree;
  dialog.list = rows(10).map(({ id }) => ({ path: "/repo/" + id, branch: id, at: 10 }));
  const { palette, glassLook } = await evaluateFile("hig-ui.js");
  const t = palette();
  const scroll = handlers(dialog.renderList(t, glassLook(t)), "worktrees").on_scroll_wheel;
  const start = cx.notifies;
  scroll(wheel(), cx);
  assert.equal(cx.notifies, start + 1);
  dialog.renderList(t, glassLook(t));
  env.now += 8;
  scroll(wheel(), cx);
  assert.equal(dialog.snap, true);
  assert.equal(dialog.lastWheelAt, env.now);
  assert.equal(cx.notifies, start + 1);
});

function checkBounds(env, cx, owner, scroll, position, timestamp) {
  const move = (delta, paints) => {
    const before = cx.notifies;
    env.now += 8;
    scroll(wheel(delta), cx);
    assert.equal(owner[timestamp], env.now);
    assert.equal(cx.notifies - before, paints);
  };
  assert.equal(owner[position], 0);
  move(50, 0);
  move(-14, 1);
  assert.equal(owner[position], 14);
  move(-10000, 1);
  const max = owner[position];
  assert.ok(max > 14 && max < 10000);
  move(-1, 0);
  assert.equal(owner[position], max);
  move(10000, 1);
  assert.equal(owner[position], 0);
}

test("Picker refreshes cooldown at both bounds and only paints real movement", async () => {
  const env = createHostEnv({ spaces: [{ id: "s", active: true, name: "One", tabs }], panes: [] });
  const { view, render, cx } = await env.mount(mod("picker"), { overlay: "spotlight" });
  const scroll = handlers(render(), "pk-list-viewport").on_scroll_wheel;
  checkBounds(env, cx, view, scroll, "scroll", "lastWheelAt");
  assert.equal(view.revealSelection, false);
  assert.equal(view.snapSelection, true);
});

test("Mentioned Files refreshes cooldown at both bounds and only paints real movement", async () => {
  const { env, cx, evaluateFile } = await files();
  const { mentionMethods } = await evaluateFile("views/mentioned-files.js");
  const { palette, glassLook, glassMaterial } = await evaluateFile("hig-ui.js");
  const t = palette(), look = glassLook(t);
  const picker = { ...mentionMethods, mentionIndex: 0, mentionSeedHeight: false };
  const tree = picker.mentionViewport(null, rows(20), () => element(), glassMaterial(t, look), true, t, look, 120);
  checkBounds(env, cx, picker, handlers(tree, "mentions-list").on_scroll_wheel, "mentionScroll", "mentionLastWheelAt");
  assert.equal(picker.mentionReveal, false);
  assert.equal(picker.mentionUserScrolled, true);
  assert.equal(picker.mentionSnap, true);
});

for (const source of ["estimate", "measurement"]) {
  test(source + " accepts late and early native layout, fast undo and a 2 px overflow", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const order of ["late", "early", "undo", "shrink"]) {
      const edges = new ScrollEdges({ bottomInset: 8 }), scroll = handle(443);
      const sync = () => edges.syncHandle({ content: scroll.size, viewport: 200, offset: scroll.pos }, cx);
      const update = value => source === "estimate"
        ? edges.setContent(value, scroll) : edges.measure("content", value * 2, cx, 2);
      edges.viewport = 200;
      update(648);
      sync();
      assert.equal(edges.bottom, true);
      const value = order === "shrink" ? 196 : order === "undo" ? 648 : 728;
      if (order === "late" || order === "undo") {
        update(728);
        sync();
        assert.equal(edges.content, 728);
      }
      scroll.size = value + 6;
      scroll.pos = Math.max(0, value - 205);
      if (order === "early" || order === "shrink") {
        sync();
        assert.equal(edges.content, scroll.size);
        assert.equal(edges[source].native, 654);
      }
      if (order === "late") sync();
      update(value);
      assert.equal(edges.content, scroll.size, order);
      sync();
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(value);
        assert.equal(edges.content, scroll.size);
        assert.equal(edges.maximum, scroll.size - 200);
        assert.equal(edges.bottom, order !== "shrink");
        sync();
        assert.equal(edges.content, scroll.size);
        assert.equal(edges[source].native, scroll.size);
        assert.equal(edges[source].stale, null);
      }
      assert.equal(cx.notifies, before);
    }
  });
}

for (const axis of ["vertical", "horizontal", "both"]) {
  test(axis + " learns from travel, recovers after an ambiguous excursion, and clamps sustained bounce in paint and polling", async () => {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi();
    const paints = [];
    cx.notify = target => paints.push(target);
    for (const sign of [1, -1]) for (const mount of [0, -22]) {
      const view = {}, scroll = handle(sign * mount), edges = new ui.ScrollEdges();
      const start = () => {
        ui.trackScrollThumb(view, "list", scroll, cx, edges, axis, Boolean(mount));
        return ui.pillScrollbar(element(), { view, id: "list", handle: scroll, axis });
      };
      let layer = start();
      const tick = async pos => { scroll.pos = sign * pos; await env.advanceTimers(8); };
      const check = distance => {
        if (axis !== "horizontal") {
          assert.equal(edges.offset, distance);
          assert.equal(find(layer, "list-scroll-thumb").styles.top[0], 6 + Math.round(distance * 127.5 / 454 * 2) / 2);
        }
        if (axis !== "vertical") {
          assert.equal(ui.scrollDistance(scroll, scroll.pos, "horizontal"), distance);
          assert.equal(find(layer, "list-scroll-thumb-x").styles.left[0], Math.round(distance * 137.5 / 454 * 2) / 2);
        }
      };
      if (!mount) await tick(-15);
      else {
        ui.stopScrollThumbs(view);
        layer = start();
      }
      for (const pos of [0, 5, 5, 20, 454, 0]) {
        await tick(pos);
        check(pos);
      }
      paints.length = 0;
      for (const bounce of [-14, -25]) for (let i = 0; i < 50; i++) {
        if (!view._scrollThumbState.get("list").timer) start();
        for (const pos of [bounce, bounce, 0]) {
          await tick(pos);
          check(0);
        }
        assert.equal(paints.length, 0);
      }
      ui.stopScrollThumbs(view);
    }
  });
}

test("wheel intent resolves start-edge bounce and inward swipes independently on each axis", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const sign of [1, -1]) for (const delta of [14, -14]) {
    const view = {}, scroll = handle(), edges = new ui.ScrollEdges();
    scroll.offset = () => ({ x: -scroll.pos, y: scroll.pos });
    ui.trackScrollThumb(view, "list", scroll, cx, edges, "both", false, true, { x: delta, y: delta });
    for (const pos of [25, 0, -14, -14, 0]) {
      scroll.pos = sign * pos;
      await env.advanceTimers(8);
      const distance = Math.max(0, -Math.sign(delta) * pos);
      assert.equal(edges.offset, distance);
      assert.equal(ui.scrollDistance(scroll, -scroll.pos, "horizontal"), distance);
    }
    ui.stopScrollThumbs(view);
  }
});

test("fresh 5 px swipes remain exactly 5, and fallback paints only once for an edge flip", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const sign of [-1, 1]) for (const first of [5, 25]) {
    const view = {}, edges = new ui.ScrollEdges(), scroll = handle();
    cx.new = undefined;
    ui.trackScrollThumb(view, "list", scroll, cx, edges);
    const before = cx.notifies;
    scroll.pos = first * sign;
    await env.advanceTimers(32);
    assert.equal(edges.offset, first);
    assert.equal(cx.notifies, before + 1);
    ui.stopScrollThumbs(view);
  }
});

test("SmoothReveal uses the established direction during a sustained manual top bounce", async () => {
  const env = createHostEnv();
  const { view } = await env.mount(mod("spaces"));
  Object.assign(view.scroll, handle());
  Object.assign(view.edges, { viewport: 200, content: 654 });
  view.reveal.interrupt();
  const top = y => {
    view.scroll.pos = y;
    return view.reveal.render(view, { activeKey: "one", top: 4, height: 34, zoomScale: 1 }).target.styles.top[0];
  };
  for (const y of [0, 5, 20, 60]) assert.equal(top(y), y);
  for (const y of [-14, -14, 0, -25, -25, 0]) assert.equal(top(y), 0);
});

test("Browser, Changes and Graph reconcile reverse wheels at a clamped bottom without painting the thumb", async () => {
  const env = createHostEnv();
  const { view: browser, cx: bc } = await env.mount(mod("browser"), {}, { entry: "inspector.js", exportName: "PagesView" });
  const { view: { part: graph }, cx, evaluateFile } = await env.mount(mod("git"), { role: "graph" });
  const { sidebarMethods } = await evaluateFile("changes/views/sidebar.js");
  const sidebar = { ...sidebarMethods, embedded: true, hoverScrollbars: true, changesScroll: {} };
  const changes = sidebar.sidebarScroll(element(), "changes-list", env.colors, cx);
  for (const [owner, context, edges, scroll, list, id] of [
    [browser, bc, browser.edges, browser.scroll, browser.scrollArea(element(), env.colors, bc), "browser-list"],
    [sidebar, cx, sidebar.listEdges.get("changes-list"), sidebar.changesScroll, changes, "changes-list"],
    [graph, cx, graph.edges, graph.scrollHandle, graph.list(env.colors, "mono"), "graph-list-viewport"],
  ]) {
    const { pillScrollbar, stopScrollThumbs } = await evaluateFile("hig-ui.js");
    Object.assign(scroll, handle(454));
    edges.syncHandle({ offset: 454, viewport: 200, content: 654 });
    const onWheel = handlers(list, id).on_scroll_wheel;
    const paints = [];
    context.notify = target => paints.push(target);
    onWheel(wheel(), context);
    const stateId = owner === graph ? graph.listId : id;
    pillScrollbar(element(), { view: owner, id: stateId, handle: scroll });
    paints.length = 0;
    scroll.pos = 468;
    await env.advanceTimers(8);
    onWheel(wheel(14), context);
    assert.equal(edges.offset, 440);
    assert.equal(edges.bottom, true);
    scroll.pos = 454;
    await env.advanceTimers(200);
    assert.equal(edges.offset, 454);
    assert.equal(edges.bottom, false);
    assert.equal(paints.filter(Boolean).length, 0, id + " has no redundant thumb paints");
    assert.equal(paints.length, 2, id + " repaints the two fade changes");
    stopScrollThumbs(owner);
  }
});


async function sidebarList(agent, viewport = 120) {
  const spaces = agent
    ? [{ id: "r0", name: "Row 0", active: true, tabs: [] }]
    : rows(12).map(({ id, label }, i) => ({ id, name: label, active: i === 0, tabs: [] }));
  const agents = agent ? rows(12).map((_, i) => ({ address: "a" + i, space: "r0", status: "idle" })) : [];
  const env = createHostEnv({ spaces, agents, panes: [], focused: agent ? { terminal: "a0" } : null });
  const { view, cx } = await env.mount(mod("spaces"));
  const list = view;
  const id = "glass-spaces-list";
  const targetId = "space-target";
  const { edges, scroll } = list;
  const render = index => {
    if (index != null) {
      if (agent) env.focused.terminal = "a" + index;
      else env.spaces.forEach((s, i) => s.active = i === index);
    }
    return list.renderSpaces(env.colors, env.spaces, env.panes, cx);
  };
  edges.viewport = viewport;
  const first = render();
  if (viewport === 120) assert.ok(edges.maximum > 300);
  Object.assign(scroll, handle(0, edges.content + 6, viewport));
  handlers(first, id + "-viewport").on_hover(true, cx);
  render();
  scroll.items.length = 0;
  return { env, cx, list, edges, scroll, id, targetId, render };
}

for (const agent of [false, true]) {
  const name = agent ? "Agents" : "Spaces";
  test(name + " keeps a visible selection at 152 after an initial -25 bounce", async () => {
    const { env, cx, list, edges, scroll, id, targetId, render } = await sidebarList(agent);
    const onWheel = handlers(render(), id).on_scroll_wheel;
    onWheel(wheel(25), cx);
    for (const y of [-25, 0, 152]) {
      scroll.pos = y;
      await env.advanceTimers(8);
      assert.equal(find(render(), targetId).styles.top[0], Math.max(y, 0));
    }
    await env.advanceTimers(200);
    const target = find(render(4), targetId);
    assert.equal(target.styles.h[0], 120);
    assert.equal(target.styles.top[0], 152);
    assert.equal(edges.offset, 152);
    assert.equal(list.reveal.isAutoScrolling(), false);
    assert.deepEqual(scroll.items, []);
  });

  test(name + " resumes manual scrolling with exactly one parent render to shrink the mounted target", async () => {
    const { env, cx, list, edges, scroll, id, targetId, render } = await sidebarList(agent);
    scroll.pos = edges.maximum;
    handlers(render(), id).on_scroll_wheel(wheel(), cx);
    const mounted = render();
    assert.equal(find(mounted, targetId).styles.h[0], 1);
    assert.ok(find(mounted, id + "-scroll-thumb"));
    await env.advanceTimers(200);
    assert.equal(list._scrollThumbState.get(id).active, false);
    const selected = render(11);
    assert.equal(find(selected, targetId).styles.h[0], 120);
    assert.equal(list.reveal.isAutoScrolling(), false);
    const paints = [];
    cx.notify = entity => { if (!entity) paints.push(true); };
    handlers(selected, id).on_scroll_wheel(wheel(), cx);
    assert.equal(list.reveal.fullTargetMounted, true, "until a render actually runs");
    assert.equal(paints.length, 1);
    const manual = render();
    assert.equal(find(manual, targetId).styles.h[0], 1);
    handlers(manual, id).on_scroll_wheel(wheel(), cx);
    await env.advanceTimers(200);
    assert.equal(paints.length, 1);
  });

  test(name + " short list keeps its hovered row and allocates no thumb", async () => {
    const env = createHostEnv({ agents: [{ address: "a", status: "working", space: "space-1" }] });
    const { view, cx } = await env.mount(mod("spaces"));
    const list = view;
    const id = "glass-spaces-list";
    const row = agent ? "ag-a" : "space-space-1";
    list.edges.viewport = 500;
    const render = () => list.renderSpaces(env.colors, env.spaces, env.panes, cx);
    const tree = render();
    assert.equal(list.edges.maximum, 0);
    handlers(tree, row).on_hover(true, cx);
    handlers(tree, id).on_scroll_wheel(wheel(), cx);
    await env.advanceTimers(400);
    if (agent) assert.equal(list.agentsList.hovered, "a");
    else assert.equal(list.hoveredSpace, "space-1");
    assert.equal(list._scrollThumbState?.size ?? 0, 0);
    if (agent) assert.ok(find(render(), "pin-a"));
  });
}

async function mentionList() {
  const { env, cx, evaluateFile, view } = await files();
  const { mentionMethods } = await evaluateFile("views/mentioned-files.js");
  const picker = { ...mentionMethods, mentionIndex: 0, mentionSeedHeight: false, mentionMotion: view,
    mentionWarm: true, mentionQuery: "", mentionInput: {}, mentionOrigin: { space: "space-1", cwd: "/repo" },
    mentionFiltered: rows(40).map(({ id }) => ({ path: "/repo/" + id, location: "repo", originTag: "live" })),
    submitMention() { this.submitted = this.mentionIndex; } };
  return { picker, env, cx };
}

test("Mentioned Files keeps keyboard ownership through wheel, Down, hover and Enter", async () => {
  const { picker, env, cx } = await mentionList();
  const tree = picker.mentionsView();
  const hover = handlers(tree, "mention-3").on_hover;
  handlers(tree, "mentions-list").on_scroll_wheel(wheel(-45), cx);
  picker.mentionKey({ key: "down" }, cx);
  const before = cx.notifies;
  hover(true, cx);
  assert.equal(cx.notifies, before);
  assert.equal(picker.mentionIndex, 1);
  picker.mentionKey({ key: "enter" }, cx);
  await env.advanceTimers(300);
  assert.equal(picker.submitted, 1);
  assert.equal(picker.mentionIndex, 1);
  handlers(tree, "mentions-list").on_scroll_wheel(wheel(), cx);
  hover(true, cx);
  await env.advanceTimers(160);
  assert.equal(picker.mentionIndex, 3);
});


async function heldThumb(env, cx, view, scrollId, native, controls) {
  native.on_mouse_down({}, cx);
  const state = view._scrollThumbState.get(scrollId);
  assert.equal(state.dragging, true);
  const before = cx.notifies;
  for (let i = 0; i < 12; i++) {
    for (const [hover] of controls) hover(true, cx);
    for (const [hover] of controls.toReversed()) hover(false, cx);
  }
  assert.equal(cx.notifies, before);
  for (const [hover] of controls) hover(true, cx);
  await env.advanceTimers(48);
  assert.equal(cx.notifies, before, "a held thumb suppresses every crossing");
  native.on_window_mouse_up({}, cx);
  await env.advanceTimers(16);
  for (const [, field, expected, owner] of controls) assert.equal((owner ?? view)[field], expected, field);
  assert.equal(cx.notifies, before + controls.length, "release promotes each resting control once");
  for (const [hover] of controls.toReversed()) hover(false, cx);
}

test("Browser drag, wheel extension, leave, removal, viewport exit and close cancel stale landings", async () => {
  const env = createHostEnv();
  const { view, cx, render } = await env.mount(mod("browser"), {}, { entry: "inspector.js", exportName: "PagesView" });
  const page = { id: "one", title: "One" };
  const row = view.row(page, env.colors).handlers.on_hover;
  const other = view.row({ ...page, id: "two" }, env.colors).handlers.on_hover;
  const close = view.closeButton(page, env.colors).handlers.on_hover;
  view.edges.viewport = 200;
  row(true, cx);
  close(true, cx);
  const list = () => view.scrollArea(element(), env.colors, cx);
  const wheelOnList = () => handlers(list(), "browser-list").on_scroll_wheel(wheel(), cx);
  wheelOnList();
  assert.equal(view.hovered, "one");
  assert.equal(view.closeHovered, "one");
  assert.equal(view._scrollThumbState, undefined);
  close(false, cx);
  row(false, cx);
  view.edges.content = 654;
  Object.assign(view.scroll, handle());
  const viewport = handlers(list(), "browser-list-viewport").on_hover;
  viewport(true, cx);
  await heldThumb(env, cx, view, "browser-list", handlers(list(), "browser-list-native-scrollbar"),
    [[row, "hovered", "one"], [close, "closeHovered", "one"]]);
  wheelOnList();
  row(true, cx);
  other(true, cx);
  row(false, cx);
  await env.advanceTimers(100);
  wheelOnList();
  await env.advanceTimers(159);
  assert.equal(view.hovered, null);
  await env.advanceTimers(1);
  assert.equal(view.hovered, "two");
  assert.ok(find(view.row({ ...page, id: "two" }, env.colors), "browser-close-two"));
  const removeAndRestore = () => {
    render();
    assert.ok(!view._scrollHover.timer && !view._scrollButtonHover.timer);
    env.store.set(mod("browser.pages"), { spaces: { "space-1": { pages: [page], active: page.id } } });
    assert.ok(find(render(), "browser-row-one"));
  };
  for (const cancel of [() => row(false, cx), () => viewport(false, cx), removeAndRestore, () => view.close()]) {
    wheelOnList();
    row(true, cx);
    close(true, cx);
    const timers = [view._scrollHover?.timer, view._scrollButtonHover?.timer];
    assert.ok(timers.every(Boolean));
    cancel();
    assert.ok(timers.every(t => t.cancelled));
    for (const timer of timers) timer.cb(cx);
    assert.ok(!view._scrollHover.timer && !view._scrollButtonHover.timer, "cancelled callbacks cannot reschedule");
    assert.equal(view.hovered, null);
    assert.equal(view.closeHovered, null);
  }
  assert.equal(env.activeTimers().length, 0);
});

for (const agent of [false, true]) {
  test((agent ? "Agents" : "Spaces") + " defers held-thumb row crossings and cancels the pending landing at viewport exit", async () => {
    const { env, cx, list, id, render } = await sidebarList(agent);
    const tree = render();
    const row = handlers(tree, agent ? "ag-a2" : "space-r2").on_hover;
    const native = handlers(tree, id + "-native-scrollbar");
    await heldThumb(env, cx, list, id, native, [[row, agent ? "hovered" : "hoveredSpace", agent ? "a2" : "r2", agent ? list.agentsList : list]]);
    handlers(tree, id).on_scroll_wheel(wheel(), cx);
    row(true, cx);
    const timer = list._scrollHover?.timer;
    assert.ok(timer, "one row landing is pending");
    handlers(tree, id + "-viewport").on_hover(false, cx);
    assert.equal(timer.cancelled, true);
    assert.ok(list._scrollHover.timer === null);
  });
}

test("Tabs restores the close control after one wheel landing, cancels on removal and ignores short-strip wheels", async () => {
  const env = createHostEnv();
  env.spaces[0].tabs = structuredClone(tabs);
  const { view, cx, render } = await env.mount(mod("tabs"));
  view.viewportWidth = 200;
  const tree = render();
  const swipe = handlers(tree, "tab-scroll").on_scroll_wheel;
  const row = handlers(tree, "tab-r2").on_hover;
  handlers(tree, "tab-viewport").on_hover(true, cx);
  const native = handlers(render(), "tab-scroll-native-scrollbar");
  await heldThumb(env, cx, view, "tab-scroll", native, [[row, "hoveredTab", "r2"]]);
  swipe(wheel(0, -14), cx);
  row(true, cx);
  await env.advanceTimers(160);
  const landed = render();
  const close = handlers(landed, "close-r2").on_hover;
  swipe(wheel(0, -14), cx);
  close(true, cx);
  const timer = view._scrollButtonHover?.timer;
  assert.ok(timer, "close button waits for idle");
  env.spaces[0].tabs.splice(2, 1);
  render();
  assert.equal(timer.cancelled, true);
  view.viewportWidth = 1000;
  env.spaces[0].tabs.length = 2;
  const short = render();
  handlers(short, "tab-scroll").on_scroll_wheel(wheel(0, -14), cx);
  assert.equal(view.lastWheelAt, 0);
  handlers(short, "close-r1").on_hover(true, cx);
  assert.equal(view.hoveredClose, "r1");
});

test("scrolling agent choices never delay fixed New Menu commands", async () => {
  const agents = rows(20).map(({ id }) => ({ key: id, name: id, installed: true }));
  const env = createHostEnv({ knownAgents: agents });
  const { view, cx, render } = await env.mount(mod("new-menu"), { agents });
  const tree = render();
  for (const [id, i] of [["terminal", 0], ["space", 21], ["worktree", 22], ["worktree-open", 23]]) {
    view.at = 2;
    handlers(tree, "new-menu-agents").on_scroll_wheel(wheel(), cx);
    handlers(tree, "r2").on_hover(true, cx);
    assert.equal(view.at, 2);
    handlers(tree, id).on_hover(true, cx);
    assert.equal(view.at, i);
    await env.advanceTimers(160);
    assert.equal(view.at, i, id);
  }
});


test("Needs You snaps on a real scroll, defers one entry and cancels on removal or dismissal", async () => {
  const agents = rows(12).map(({ id }) => ({ address: id, status: "blocked" }));
  const env = createHostEnv({ agents });
  const { view, render, cx } = await env.mount(mod("chrome"), {}, { entry: "needs-you.js", exportName: "NeedsYouMenu" });
  const tree = render();
  handlers(tree, "needs-you-list").on_scroll_wheel(wheel(), cx);
  handlers(tree, "needs-you-row-r2").on_hover(true, cx);
  const index = view.at;
  assert.notEqual(index, 2);
  assert.equal(find(render(), "needs-you-selection").springs.top.response, 0);
  await env.advanceTimers(160);
  assert.equal(view.at, 2);
  handlers(tree, "needs-you-list").on_scroll_wheel(wheel(), cx);
  handlers(tree, "needs-you-row-r3").on_hover(true, cx);
  const removed = view._scrollHover.timer;
  env.agents.splice(3, 1);
  render();
  assert.equal(removed.cancelled, true);
  handlers(tree, "needs-you-row-r1").on_hover(true, cx);
  const dismissed = view._scrollHover.timer;
  view.dismiss(cx);
  assert.equal(dismissed.cancelled, true);
  view.close();
  await env.advanceTimers(300);
  assert.equal(env.activeTimers().length, 0);
});

test("Agents restores sub-row focus after a single entry and drops pending hover on sidebar exit", async () => {
  const env = createHostEnv({
    agents: [{ address: "a", space: "space-1", status: "working" }],
    terminals: [{ address: "a", state: "live", status: "working" },
      { address: "child", parent: "a", state: "live", status: "working" }],
  });
  const { view, cx, evaluateFile } = await env.mount(mod("spaces"));
  view.edges.viewport = 50;
  view.agentsList.syncFocus(cx);
  const tree = view.renderSpaces(env.colors, env.spaces, env.panes, cx);
  const enter = handlers(tree, "sub-child").on_hover;
  const onWheel = handlers(tree, "glass-spaces-list").on_scroll_wheel;
  onWheel(wheel(), cx);
  enter(true, cx);
  assert.equal(view.agentsList.hoveredFocusKey ?? null, null);
  await env.advanceTimers(160);
  assert.equal(view.agentsList.hoveredFocusKey, "sub:child");
  onWheel(wheel(), cx);
  enter(true, cx);
  const timer = view._scrollHover.timer;
  const { sidebarMotionKey } = await evaluateFile("hig-ui.js");
  env.store.set(sidebarMotionKey, { kind: "exit", serial: 123 });
  view.renderSpaces(env.colors, env.spaces, env.panes, cx);
  assert.equal(timer.cancelled, true);
  assert.equal(view.agentsList.hoveredFocusKey, null);
  view.close();
});

async function browserList(zoom = 1) {
  const env = createHostEnv({ settings: { zoom }, sharedInit: {
    [mod("browser.pages")]: { spaces: { "space-1": { pages: [{ id: "p", title: "Page" }] } } },
  } });
  const inst = await env.mount(mod("browser"), {}, { entry: "inspector.js", exportName: "PagesView" });
  const { view, render, cx } = inst;
  Object.assign(view.scroll, handle());
  Object.assign(view.edges, { viewport: 200, content: 654 });
  handlers(render(), "browser-list-viewport").on_hover(true, cx);
  return { ...inst, env, ui: await inst.evaluateFile("hig-ui.js") };
}

test("Browser ignores a stationary boundary wheel for hover and accepts drag and reuse after a no-motion wheel", async () => {
  const { env, view, cx, render, ui } = await browserList();
  const { scroll, edges } = view;
  const swipe = y => handlers(render(), "browser-list").on_scroll_wheel(wheel(y), cx);
  handlers(render(), "browser-row-p").on_hover(true, cx);
  handlers(render(), "browser-close-p").on_hover(true, cx);
  swipe(14);
  await env.advanceTimers(40);
  assert.equal(view.hovered, "p");
  assert.equal(view.closeHovered, "p");
  const native = handlers(render(), "browser-list-native-scrollbar");
  native.on_mouse_down({}, cx);
  for (const y of [10, 80, 230]) {
    scroll.pos = y;
    await env.advanceTimers(16);
    assert.equal(edges.offset, y);
    assert.equal(ui.scrollDistance(scroll, y), y);
    assert.ok(find(render(), "browser-list-scroll-thumb").styles.top[0] > 6);
  }
  native.on_window_mouse_up({}, cx);
  await env.advanceTimers(220);
  ui.stopScrollThumbs(view);
  scroll.pos = 0;
  edges.setOffset(0);
  swipe(-20);
  scroll.pos = 20;
  await env.advanceTimers(8);
  assert.equal(edges.offset, 20);
  assert.equal(view.hovered, null);
  scroll.pos = 454;
  await env.advanceTimers(240);
  handlers(render(), "browser-row-p").on_hover(true, cx);
  swipe(-14);
  await env.advanceTimers(250);
  assert.equal(view.hovered, "p");
  assert.ok(find(render(), "browser-close-p"));
  view.close();
});

test("Needs You wraps to row 14 after an outward wheel without inverting the thumb", async () => {
  const agents = rows(15).map(({ id }) => ({ address: id, status: "blocked" }));
  const env = createHostEnv({ agents });
  const { view, cx, render, evaluateFile } = await env.mount(mod("chrome"), {}, { entry: "needs-you.js", exportName: "NeedsYouMenu" });
  const { scrollDistance } = await evaluateFile("hig-ui.js");
  Object.assign(view.scroll, handle(0, 660, 264));
  handlers(render(), "needs-you-viewport").on_hover(true, cx);
  handlers(render(), "needs-you-list").on_scroll_wheel(wheel(20), cx);
  await env.advanceTimers(40);
  render().handlers.on_key_down({ key: "up" }, cx);
  assert.equal(view.at, 14);
  assert.equal(view.scroll.items.at(-1), 15);
  for (const y of [396, 360]) {
    view.scroll.pos = y;
    await env.advanceTimers(8);
    assert.equal(scrollDistance(view.scroll, y), y);
    const thumb = find(render(), "needs-you-list-scroll-thumb");
    if (y === 396) assert.equal(thumb.styles.top[0] + thumb.styles.h[0], 254);
  }
  view.close();
});

for (const axis of ["vertical", "horizontal", "both"]) {
  test(axis + " drops conflicting and expired wheel intent and recovers past a tentative peak", async () => {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi();
    for (const sign of [-1, 1]) for (const mode of ["conflict", "passive", "zeros", "timeout", "jump", "bounce", "drag", "reuse", "leave", "program", "inward", "held"]) {
      const view = {}, scroll = handle();
      const track = (amount, drag = false) => ui.trackScrollThumb(view, "list", scroll, cx, null, axis, drag, true,
        amount ? { x: amount, y: amount } : null);
      const read = (value, distance) => {
        scroll.pos = value * sign;
        for (const name of axis === "both" ? ["horizontal", "vertical"] : [axis]) {
          assert.equal(ui.scrollDistance(scroll, scroll.pos, name), distance, mode + " at " + value);
        }
      };
      track(mode === "passive" ? 0 : 14);
      if (mode === "conflict") {
        track(-20);
        read(-5, 5);
        read(0, 0);
        read(5, 5);
      } else if (mode === "passive") {
        read(-5, 5);
        read(-14, 14);
        read(0, 0);
        read(5, 0);
      } else if (mode === "bounce") {
        read(-14, 0);
        read(-25, 0);
        read(0, 0);
        read(5, 5);
      } else if (mode === "inward" || mode === "held") {
        read(14, 0);
        if (mode === "held") {
          track(null, true);
          read(14, 14);
        } else {
          read(0, 0);
          track(-20);
          read(5, 5);
        }
      } else if (mode === "jump") {
        read(396, 396);
      } else if (mode === "reuse") {
        read(14, 0);
        ui.stopScrollThumbs(view);
        scroll.pos = 0;
        track(0);
        read(5, 5);
      } else {
        if (mode === "zeros") {
          await env.advanceTimers(8);
          read(-10, 0);
          read(0, 0);
        }
        if (mode === "timeout") env.now += 81;
        if (mode === "drag") track(null, true);
        if (mode === "leave") {
          ui.clearScrollHover(view);
          read(-14, 0);
          read(0, 0);
        }
        if (mode === "program") {
          scroll.scroll_to_item = () => read(8, 8);
          ui.scrollToItem(scroll, 1);
        }
        read(10, 10);
      }
      read(20, 20);
      read(454, 454);
      ui.stopScrollThumbs(view);
    }
  });
}

test("an inward wheel confirms movement and never adopts a returning bounce", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  const view = {}, scroll = handle();
  const track = y => ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y });
  const read = y => ui.scrollDistance(scroll, scroll.pos = y);
  track(-10);
  assert.equal(read(5), 5);
  assert.equal(read(10), 10);
  assert.equal(read(0), 0);
  assert.equal(read(-25), 0);
  track(-14);
  assert.equal(read(-14), 0);
  assert.equal(read(0), 0);
  track(-20);
  assert.equal(read(-20), 0, "one delayed sample cannot overwrite the convention");
  assert.equal(read(-50), 50, "growing inward motion can correct the convention on reuse");
  ui.stopScrollThumbs(view);
});

for (const agent of [false, true]) {
  test((agent ? "Agents" : "Spaces") + " accepts a drag at 152 after a stationary upward wheel", async () => {
    const { env, list, cx, id, render, targetId, scroll } = await sidebarList(agent);
    handlers(render(), id).on_scroll_wheel(wheel(14), cx);
    await env.advanceTimers(40);
    const native = handlers(render(), id + "-native-scrollbar");
    native.on_mouse_down({}, cx);
    scroll.pos = 152;
    await env.advanceTimers(16);
    assert.equal(find(render(), targetId).styles.top[0], 152);
    native.on_window_mouse_up({}, cx);
    await env.advanceTimers(240);
    assert.equal(find(render(4), targetId).styles.top[0], 152);
    assert.equal(list.reveal.isAutoScrolling(), false);
    assert.deepEqual(scroll.items, []);
  });
}

for (const source of ["estimate", "measurement"]) {
  test(source + " keeps intermediate and early native heights paired with the right rows", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const order of ["intermediate", "early", "padding"]) {
      const edges = new ScrollEdges({ bottomInset: 8 }), scroll = handle(443);
      const sync = () => edges.syncHandle({ content: scroll.size, viewport: 200, offset: scroll.pos }, cx);
      const update = h => source === "estimate" ? edges.setContent(h, scroll) : edges.measure("content", h * 1.25, cx, 1.25);
      edges.viewport = 200;
      update(648);
      sync();
      if (order === "padding") {
        scroll.size = 655;
        sync();
        update(196);
        assert.equal(edges.content, 196);
        assert.equal(edges.maximum, 0);
        continue;
      }
      if (order === "intermediate") {
        update(728);
        update(808);
      }
      scroll.size = 734;
      scroll.pos = 523;
      sync();
      if (order === "early") {
        update(648);
        assert.equal(edges[source].pairs.has(734), false);
      } else {
        assert.equal(edges.content, 808, "734 belongs to the earlier request");
        assert.equal(edges[source].pairs.get(734), 728);
      }
      update(728);
      sync();
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(728);
        assert.equal(edges.content, 734, order);
        sync();
        assert.equal(edges.maximum, 534);
        assert.equal(edges.bottom, true);
        assert.equal(edges[source].stale, null);
      }
      assert.equal(cx.notifies, before);
      for (let i = 1; i <= 20; i++) update(728 + i * 15);
      assert.ok(edges[source].pending.length <= 8);
      for (let i = 1; i <= 20; i++) {
        scroll.size = 734 + i * 15;
        sync();
        update(scroll.size - 6);
      }
      assert.ok(edges[source].pairs.size <= 12);
    }
  });
}

test("Browser tolerates one physical pixel of jitter at each zoom but catches a two-pixel jump", async () => {
  for (const zoom of [0.8, 1, 1.25, 1.5, 2]) {
    const { view, cx, render } = await browserList(zoom);
    const measure = handlers(render(), "browser-list-content").on_size_change;
    const metrics = { offset: 441, content: 654, viewport: 200 };
    const update = extra => measure({ height: 648 * zoom + extra }, cx);
    update(0);
    view.edges.syncHandle(metrics, cx);
    const before = cx.notifies;
    for (let i = 0; i < 50; i++) {
      update(i % 2);
      assert.equal(view.edges.bottom, true, "zoom " + zoom);
      view.edges.syncHandle(metrics, cx);
    }
    assert.equal(cx.notifies, before);
    update(0);
    update(2);
    assert.ok(Math.abs(view.edges.content - (648 + 2 / zoom)) < 0.001);
    view.close();
  }
});

test("Files Select resolves the live enabled index and cancels moved, removed and disabled choices", async () => {
  const { env, cx, evaluateFile } = await files();
  const { menuMethods } = await evaluateFile("actions/menus.js");
  for (const change of ["disable-earlier", "remove", "disable", "remove-earlier", "reverse", "exit"]) {
    const chooser = { ...menuMethods, openMenu: "files", menuIndex: 0, chooserScroll: handle() };
    const choices = rows(30);
    let chosen;
    const render = () => chooser.chooser({ id: "files", label: "Files", choices, onChoose: id => chosen = id });
    const tree = render();
    handlers(tree, "files-menu-list").on_scroll_wheel(wheel(), cx);
    handlers(tree, "files-option-r4").on_hover(true, cx);
    const timer = chooser._scrollHover.timer;
    assert.ok(timer);
    if (change === "disable-earlier") choices[2].disabled = true;
    if (change === "remove") choices.splice(4, 1);
    if (change === "disable") choices[4].disabled = true;
    if (change === "remove-earlier") choices.shift();
    if (change === "reverse") choices.reverse();
    if (change === "exit") {
      chooser.chooserMotion.exiting = true;
      handlers(tree, "files-option-r4").on_hover(true, cx);
      assert.ok(chooser._scrollHover.timer === timer, "blocked entry leaves the timer alone");
    } else render();
    const stays = change === "disable-earlier";
    if (!stays && change !== "exit") assert.ok(timer.cancelled, change);
    await env.advanceTimers(300);
    assert.equal(chooser.menuIndex, stays ? 3 : 0, change);
    if (change === "exit") {
      assert.ok(!chooser._scrollHover.timer);
      continue;
    }
    findAll(render(), n => n.handlers?.on_action)[0].handlers.on_key_down({ key: "enter" }, cx);
    await env.advanceTimers(200);
    assert.equal(chosen, stays ? "r4" : choices[0].id, change);
  }
});

test("Mentioned Files cancels clipped or replaced rows and still accepts the next visible landing", async () => {
  const { picker, env, cx } = await mentionList();
  const render = () => picker.mentionsView();
  const swipe = y => handlers(render(), "mentions-list").on_scroll_wheel(wheel(y), cx);
  swipe(-45);
  const hover = handlers(render(), "mention-3").on_hover;
  hover(true, cx);
  const timer = picker.mentionHoverOwner._scrollHover.timer;
  await env.advanceTimers(80);
  swipe(-650);
  const tree = render();
  assert.equal(find(tree, "mention-3"), null);
  assert.ok(timer.cancelled);
  hover(true, cx);
  await env.advanceTimers(320);
  assert.equal(picker.mentionIndex, 0);
  picker.mentionKey({ key: "enter" }, cx);
  assert.equal(picker.submitted, 0);
  picker.mentionKey({ key: "down" }, cx);
  assert.equal(picker.mentionIndex, 1);
  picker.mentionKey({ key: "up" }, cx);
  render();
  swipe(-45);
  handlers(render(), "mention-3").on_hover(true, cx);
  picker.mentionFiltered[3].location = "moved";
  await env.advanceTimers(160);
  assert.equal(picker.mentionIndex, 0);
  swipe(-5);
  handlers(render(), "mention-4").on_hover(true, cx);
  await env.advanceTimers(160);
  assert.equal(picker.mentionIndex, 4);
  swipe(-5);
  handlers(render(), "mention-3").on_hover(true, cx);
  picker.mentionMotion.exiting = true;
  await env.advanceTimers(200);
  assert.equal(picker.mentionIndex, 4);
});

for (const name of ["Browser", "Spaces", "Agents"]) {
  test(name + " blocks exit-frame entries, unchanged serial and late timer delivery", async () => {
    const browser = name === "Browser", agent = name === "Agents";
    const { env, cx, view, list = view, render, id = "browser-list" } = browser ? await browserList() : await sidebarList(agent);
    const key = browser ? "echo.inspector-motion" : "echo.sidebar-motion";
    const rowId = browser ? "browser-row-p" : agent ? "ag-a2" : "space-r2";
    const hoverOwner = agent ? list.agentsList : list;
    const field = browser || agent ? "hovered" : "hoveredSpace";
    const phase = kind => env.store.set(key, { kind, space: env.spaces[0].id, serial: 42, at: env.now });
    const queue = () => {
      const tree = render();
      handlers(tree, id).on_scroll_wheel(wheel(), cx);
      handlers(tree, rowId).on_hover(true, cx);
      assert.ok(list._scrollHover.timer);
      return list._scrollHover.timer;
    };
    const close = browser && view.closeButton({ id: "p" }, env.colors).handlers.on_hover;
    queue();
    if (browser) close(true, cx);
    await env.advanceTimers(80);
    phase("exit");
    await env.advanceTimers(80);
    assert.equal(hoverOwner[field] ?? null, null, "timer checks the live phase without a render");
    if (browser) assert.equal(view.closeHovered, null);
    phase("idle");
    const timer = queue();
    phase("exit");
    const exiting = render();
    assert.ok(timer.cancelled, "exit render cancels the pending timer");
    if (browser) {
      assert.equal(list._scrollThumbState.size, 0, "exit tears down active thumb tracking");
      handlers(exiting, id + "-viewport").on_hover(true, cx);
      assert.ok(!list.hoveredScrollbars.has(id));
      close(true, cx);
      assert.ok(!view._scrollButtonHover.timer);
    }
    handlers(exiting, rowId).on_hover(true, cx);
    assert.ok(!list._scrollHover.timer, "exit frame cannot re-arm");
    render();
    await env.advanceTimers(80);
    phase("idle");
    const renewed = queue();
    phase("hidden");
    render();
    assert.ok(renewed.cancelled, "same serial must still clear a pending hover");
    handlers(render(), rowId).on_hover(true, cx);
    await env.advanceTimers(320);
    assert.equal(hoverOwner[field] ?? null, null);
    assert.equal(env.store.get("echo.inspector-hover") ?? null, null);
    if (browser) view.close();
  });
}

test("Spaces Down takes over pending hover and hidden sidebar suppresses an already armed inspector dwell", async () => {
  const { env, cx, list, id, render } = await sidebarList(false);
  const tree = render(), row = handlers(tree, "space-r2");
  handlers(tree, id).on_scroll_wheel(wheel(), cx);
  row.on_hover(true, cx);
  const timer = list._scrollHover.timer;
  row.on_key_down({ key: "down" }, cx);
  assert.ok(timer.cancelled);
  await env.advanceTimers(300);
  assert.equal(list.hoveredSpace, null);
  row.on_hover(true, cx);
  assert.equal(list.inspectorHover.id, "r2");
  env.store.set("echo.sidebar-motion", { kind: "hidden", serial: 42 });
  await env.advanceTimers(150);
  assert.equal(env.store.get("echo.inspector-hover") ?? null, null);
});

test("Worktree preserves short-list hover, holds while dragging and lands once after a wheel", async () => {
  const env = createHostEnv();
  const { view, cx, evaluateFile } = await env.mount(mod("menu"), { role: "worktree", action: "open", space: "space-1" });
  const dialog = view.worktree;
  dialog.loadTimer.cancel(); // The fixture supplies its own repository rows.
  dialog.ready = true;
  dialog.loading = false;
  const { palette, glassLook } = await evaluateFile("hig-ui.js");
  const render = () => dialog.renderList(palette(), glassLook(palette()));
  const items = rows(24).map(({ id }) => ({ path: "/repo/" + id, branch: id, at: 10 }));
  dialog.list = items.slice(0, 3);
  const short = render();
  const before = dialog.lastWheelAt;
  handlers(short, "worktrees").on_scroll_wheel(wheel(), cx);
  assert.equal(dialog.lastWheelAt, before);
  assert.equal(dialog._scrollThumbState?.size ?? 0, 0);
  handlers(short, "worktree-row-2").on_hover(true, cx);
  assert.equal(dialog.at, 2);
  dialog.list = items;
  handlers(render(), "worktrees-viewport").on_hover(true, cx);
  const tree = render();
  const native = handlers(tree, "worktrees-native-scrollbar");
  native.on_mouse_down({}, cx);
  const start = cx.notifies;
  for (let i = 1; i <= 12; i++) handlers(tree, "worktree-row-" + i).on_hover(true, cx);
  await env.advanceTimers(32);
  assert.equal(cx.notifies, start);
  native.on_window_mouse_up({}, cx);
  await env.advanceTimers(16);
  assert.equal(dialog.at, 12);
  assert.equal(cx.notifies, start + 1);
  const swipe = () => handlers(tree, "worktrees").on_scroll_wheel(wheel(), cx);
  swipe();
  handlers(tree, "worktree-row-2").on_hover(true, cx);
  await env.advanceTimers(160);
  assert.equal(dialog.at, 2);
  swipe();
  handlers(tree, "worktree-row-4").on_hover(true, cx);
  dialog.key({ key: "down" }, cx);
  await env.advanceTimers(200);
  assert.equal(dialog.at, 3);
  assert.equal(dialog.scroll.items.at(-1), 4);
  swipe();
  handlers(tree, "worktree-row-6").on_hover(true, cx);
  dialog.list = items.slice(1);
  render();
  await env.advanceTimers(160);
  assert.equal(dialog.at, 5, "the pending path moved up by one row");
  swipe();
  handlers(render(), "worktree-row-6").on_hover(true, cx);
  const pending = dialog._scrollHover.timer;
  dialog.list = items.slice(8);
  render();
  assert.ok(pending.cancelled);
  dialog.close(cx);
});

test("Needs You tracks a 44 px range even when a wheel beats the keyboard paint", async () => {
  const agents = rows(7).map(({ id }) => ({ address: id, status: "blocked" }));
  for (const repaint of [false, true]) for (const leave of [false, true]) {
    const env = createHostEnv({ agents });
    const { view, cx, render } = await env.mount(mod("chrome"), {}, { entry: "needs-you.js", exportName: "NeedsYouMenu" });
    Object.assign(view.scroll, handle(0, 308, 264));
    const viewport = handlers(render(), "needs-you-viewport").on_hover;
    viewport(true, cx);
    const tree = render();
    const swipe = y => handlers(tree, "needs-you-list").on_scroll_wheel(wheel(y), cx);
    const top = () => find(render(), "needs-you-list-scroll-thumb").styles.top[0];
    assert.equal(top(), 4);
    if (leave) viewport(false, cx);
    tree.handlers.on_key_down({ key: "up" }, cx);
    assert.equal(view.at, 6);
    assert.equal(view.scroll.items.at(-1), 7);
    view.scroll.pos = 44;
    if (leave) viewport(true, cx);
    if (repaint) assert.equal(top(), 39.5);
    swipe(14);
    for (const [y, expected] of [[30, 28], [20, 20], [10, 12], [24, 23.5], [32, 30], [44, 39.5], [34, 31.5], [20, 20], [10, 12]]) {
      if (y === 24) {
        await env.advanceTimers(200);
        swipe(-14);
      }
      view.scroll.pos = y;
      await env.advanceTimers(16);
      assert.equal(top(), expected, "raw " + y);
    }
    view.close();
  }
});

for (const axis of ["vertical", "horizontal", "both"]) {
  test(axis + " reversals survive polling, renders, multiple packets and delayed samples", async () => {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi();
    for (const sign of [-1, 1]) for (const order of ["immediate", "poll", "repeat", "render", "late", "confirmed"]) {
      const view = {}, scroll = handle();
      const track = amount => ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: amount, y: amount });
      const read = (pos, expected) => {
        scroll.pos = pos * sign;
        for (const name of axis === "both" ? ["vertical", "horizontal"] : [axis])
          assert.equal(ui.scrollDistance(scroll, scroll.pos, name), expected, order + " at " + pos);
      };
      read(0, 0);
      if (order === "confirmed") {
        read(20, 20);
        read(152, 152);
        read(0, 0);
      }
      track(14);
      if (order === "render") for (let i = 0; i < 6; i++) read(0, 0);
      if (order === "poll" || order === "confirmed") await env.advanceTimers(8);
      if (order === "late") await env.advanceTimers(64);
      track(-20);
      if (order === "repeat" || order === "late") track(-15);
      read(-5, order === "confirmed" ? 0 : 5);
      for (const y of [0, 5, 20, 454]) read(y, y);
      ui.stopScrollThumbs(view);
    }
  });
}

test("outward travel stays clamped past 64 until zero and a single drag sample stays tentative", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const sign of [-1, 1]) for (const drag of [false, true]) {
    const view = {}, scroll = handle();
    const read = pos => ui.scrollDistance(scroll, scroll.pos = sign * pos);
    read(0);
    ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", drag, true, { y: 14 });
    if (drag) {
      assert.equal(read(-35), 35);
      assert.equal(read(0), 0);
      assert.equal(read(60), 60);
    } else {
      for (const pos of [-14, -25, -65, -80, 0]) assert.equal(read(pos), 0);
      for (const pos of [20, 152]) assert.equal(read(pos), pos);
    }
    ui.stopScrollThumbs(view);
    assert.equal(read(60), 60);
  }
});

test("a confirmed convention needs two growing opposite samples under authoritative input", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const drag of [true, false]) {
    const view = {}, scroll = handle();
    const read = pos => ui.scrollDistance(scroll, scroll.pos = pos);
    for (const y of [0, 20, 152, 0]) assert.equal(read(y), y);
    const track = () => ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", drag, true, { y: -20 });
    track();
    assert.equal(read(-5), 0);
    assert.equal(read(0), 0);
    assert.equal(read(20), 20);
    assert.equal(read(0), 0);
    track();
    assert.equal(read(-10), 0);
    assert.equal(read(-30), 30);
    ui.stopScrollThumbs(view);
  }
});

test("Browser handles a poll between opposite wheel packets", async () => {
  const { view, render, env, cx } = await browserList();
  const swipe = handlers(render(), "browser-list").on_scroll_wheel;
  swipe(wheel(14), cx);
  await env.advanceTimers(8);
  swipe(wheel(-20), cx);
  for (const pos of [-5, 0, 5, 20, 454]) {
    view.scroll.pos = pos;
    await env.advanceTimers(8);
    assert.equal(view.edges.offset, Math.abs(pos));
  }
  assert.ok(find(render(), "browser-list-scroll-thumb").styles.top[0] > 6);
  view.close();
});

for (const agent of [false, true]) {
  test((agent ? "Agents" : "Spaces") + " keeps manual position when a render separates reversing packets", async () => {
    const { env, list, cx, id, render, targetId, scroll } = await sidebarList(agent);
    handlers(render(), id).on_scroll_wheel(wheel(14), cx);
    handlers(render(), id).on_scroll_wheel(wheel(-20), cx);
    for (const pos of [-5, 0, 5, 20, 152]) {
      scroll.pos = pos;
      await env.advanceTimers(8);
      assert.equal(find(render(), targetId).styles.top[0], Math.abs(pos));
    }
    await env.advanceTimers(240);
    assert.equal(find(render(4), targetId).styles.top[0], 152);
    assert.equal(list.reveal.isAutoScrolling(), false);
    assert.deepEqual(scroll.items, []);
  });
}

for (const source of ["estimate", "measurement"]) {
  test(source + " handles skipped layouts and undoes padding and near-equal changes", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const [request, native, final] of [[728, 814, 808], [570, 202, 196], [null, 655, 648], [654, 654, 648]]) {
      const edges = new ScrollEdges({ bottomInset: 8 }), scroll = handle();
      const sync = () => edges.syncHandle({ content: scroll.size, viewport: 200, offset: scroll.size - 211 }, cx);
      const update = h => source === "estimate" ? edges.setContent(h, scroll) : edges.measure("content", h * 1.25, cx, 1.25);
      update(648);
      sync();
      if (request) update(request);
      assert.equal(edges[source].pairs.get(654), 648);
      scroll.size = native;
      sync();
      if (!request) {
        update(196);
        assert.equal(edges[source].pairs.get(655), 648);
      } else if (native !== 654) {
        assert.equal(edges.content, native);
        update(request);
        assert.equal(edges.content, native, "repeating the obsolete callback does not bind it");
        assert.equal(edges[source].accepted, 648);
      }
      update(final);
      sync();
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(final);
        sync();
        assert.equal(edges.content, native);
        assert.equal(edges.maximum, native - 200);
        assert.equal(edges.bottom, native > 211);
        assert.equal(edges[source].stale, null);
        assert.equal(edges[source].pairs.get(native), final);
      }
      assert.equal(cx.notifies, before);
    }
  });
}

test("Browser follows a skipped layout and keeps the two-pixel viewport scrollable", async () => {
  for (const [request, native, final] of [[728, 814, 808], [570, 202, 196]]) {
    const { env, view, cx, render } = await browserList(1.25);
    const tree = render();
    const update = h => handlers(tree, "browser-list-content").on_size_change({ height: h * 1.25 }, cx);
    const swipe = handlers(tree, "browser-list").on_scroll_wheel;
    update(648);
    swipe(wheel(), cx);
    update(request);
    view.scroll.size = native;
    view.scroll.pos = native === 202 ? 0 : 601;
    await env.advanceTimers(8);
    assert.equal(view.edges.measurement.pairs.has(native), false);
    update(final);
    await env.advanceTimers(240);
    assert.equal(view.edges.maximum, native - 200);
    assert.equal(view.edges.bottom, native === 814);
    if (native === 202) {
      swipe(wheel(-2), cx);
      assert.ok(view._scrollThumbState.get("browser-list").timer);
      view.scroll.pos = 2;
      await env.advanceTimers(8);
      assert.equal(view.edges.offset, 2);
    }
    view.close();
  }
});

async function filesChooser(triggerFocus) {
  const { env, cx, evaluateFile } = await files();
  const { menuMethods } = await evaluateFile("actions/menus.js");
  const chooser = { ...menuMethods, openMenu: "files", menuIndex: 0, chooserScroll: { ...handle(), scroll_to_item() {} } };
  const choices = rows(30);
  const render = () => chooser.chooser({ id: "files", label: "Files", choices, triggerFocus, onChoose: id => chooser.chosen = id });
  const controls = tree => findAll(tree, n => n.handlers?.on_action)[0].handlers;
  const swipe = tree => handlers(tree, "files-menu-list").on_scroll_wheel(wheel(), cx);
  return { chooser, choices, env, cx, render, controls, swipe };
}

test("Files Select ignores callbacks from closed generations and removed rows in either order", async () => {
  for (const reopen of [true, false]) for (const staleFirst of [false, true]) {
    const { chooser, choices, env, cx, render, controls, swipe } = await filesChooser();
    const old = render(), stale = handlers(old, "files-option-r4").on_hover;
    swipe(old);
    stale(true, cx);
    if (reopen) {
      old.handlers.on_open_change(false, cx);
      render().handlers.on_open_change(true, cx);
    } else choices.splice(4, 1);
    const tree = render();
    swipe(tree);
    const valid = handlers(tree, reopen ? "files-option-r5" : "files-option-r6").on_hover;
    if (staleFirst) stale(true, cx);
    valid(true, cx);
    const timer = chooser._scrollHover.timer;
    stale(false, cx);
    assert.ok(!timer.cancelled);
    stale(true, cx);
    assert.ok(!timer.cancelled);
    if (reopen) {
      controls(old).on_action({}, cx);
      assert.ok(!timer.cancelled, "a delayed confirmation belongs to the previous popup");
      const stamp = chooser.chooserWheelAt;
      await env.advanceTimers(10);
      swipe(old);
      assert.equal(chooser.chooserWheelAt, stamp);
    }
    await env.advanceTimers(400);
    assert.equal(chooser.menuIndex, 5);
  }
});

test("Standalone Select ignores a confirmation from the previous generation", async () => {
  const { cx, evaluateFile } = await files();
  const { Select } = await evaluateFile("views/ui.js");
  const view = { _selectGen: 0 };
  const render = () => Select({ id: "files", label: "Files", choices: rows(3), open: true, index: 1, view,
    onChoose: choice => view.chosen = choice.id });
  const confirm = tree => findAll(tree, n => n.handlers?.on_action)[0].handlers.on_action({}, cx);
  const old = render();
  view._selectGen++;
  const current = render();
  confirm(old);
  assert.equal(view.chosen, undefined);
  confirm(current);
  assert.equal(view.chosen, "r1");
});

test("Files Select confirms the promoted live choice before repaint by action and by Enter", async () => {
  for (const action of [true, false]) {
    const { chooser, choices, env, cx, render, controls, swipe } = await filesChooser();
    const tree = render();
    swipe(tree);
    handlers(tree, "files-option-r4").on_hover(true, cx);
    choices[2].disabled = true;
    const updated = render();
    await env.advanceTimers(160);
    assert.equal(chooser.menuIndex, 3);
    if (action) controls(updated).on_action({}, cx);
    else controls(tree).on_key_down({ key: "enter" }, cx);
    await env.advanceTimers(400);
    assert.equal(chooser.chosen, "r4");
  }
});

test("Files Select Escape releases live state and ignores a dismissed wheel", async () => {
  const { chooser, env, cx, render, controls, swipe } = await filesChooser();
  const tree = render();
  swipe(tree);
  controls(tree).on_key_down({ key: "escape" }, cx);
  await env.advanceTimers(400);
  assert.equal(chooser.openMenu, null);
  assert.ok(chooser._selectLive === null);
  const stamp = chooser.chooserWheelAt;
  swipe(tree);
  assert.equal(chooser.chooserWheelAt, stamp);
  assert.equal(chooser._scrollThumbState.size, 0);
});

test("Mentioned Files protects a visible landing from a clipped row or prior generation", async () => {
  for (const reopen of [false, true]) for (const staleFirst of [false, true]) {
    const { picker, env, cx } = await mentionList();
    picker.mentionGeneration = 1;
    const render = () => picker.mentionsView();
    const swipe = y => handlers(render(), "mentions-list").on_scroll_wheel(wheel(y), cx);
    swipe(-45);
    const stale = handlers(render(), "mention-3").on_hover;
    stale(true, cx);
    await env.advanceTimers(80);
    if (reopen) picker.mentionGeneration++;
    swipe(reopen ? -5 : -650);
    const target = reopen ? 4 : 17;
    const valid = handlers(render(), "mention-" + target).on_hover;
    if (staleFirst) stale(true, cx);
    valid(true, cx);
    const timer = picker.mentionHoverOwner._scrollHover.timer;
    stale(true, cx);
    stale(false, cx);
    assert.ok(!timer.cancelled);
    await env.advanceTimers(420);
    assert.equal(picker.mentionIndex, target);
  }
});

test("Mentioned Files rejects a prior generation before paint and ignores its late leave", async () => {
  const { picker, env, cx } = await mentionList();
  picker.mentionGeneration = 1;
  const queue = () => {
    const tree = picker.mentionsView();
    handlers(tree, "mentions-list").on_scroll_wheel(wheel(-5), cx);
    const hover = handlers(tree, "mention-3").on_hover;
    hover(true, cx);
    return hover;
  };
  const stale = queue();
  picker.mentionGeneration++;
  await env.advanceTimers(160);
  assert.equal(picker.mentionIndex, 0);
  queue();
  const oldTimer = picker.mentionHoverOwner._scrollHover.timer;
  picker.mentionGeneration++;
  picker.mentionsView();
  assert.ok(oldTimer.cancelled);
  queue();
  stale(false, cx);
  await env.advanceTimers(160);
  assert.equal(picker.mentionIndex, 3);
});

test("scrollHover leaves affect only the same list and key, including its button", async () => {
  const { env, inst: { cx }, higUi: { scrollHover } } = await mountHigUi();
  const view = { lastWheelAt: env.now };
  const landed = [];
  for (const button of [false, true])
    scrollHover(view, "live", "r4", over => { if (over) landed.push(button); }, button)(true, cx);
  scrollHover(view, "other", "r4", () => {})(false, cx);
  for (const key of ["r3", "r4"])
    scrollHover(view, "live", key, () => assert.fail("obsolete leave"), false, null, () => true)(false, cx);
  await env.advanceTimers(160);
  assert.deepEqual(landed, [false, true]);
});

test("Browser hidden without release tears down every drag and ignores stale wrapper input", async () => {
  const { view, env, cx, render } = await browserList();
  const phase = kind => env.store.set("echo.inspector-motion", { kind, space: "space-1", serial: 42, at: env.now });
  for (const drag of [false, true, true]) {
    const tree = render(), viewport = handlers(tree, "browser-list-viewport").on_hover;
    const native = handlers(tree, "browser-list-native-scrollbar");
    if (drag) {
      native.on_mouse_down({}, cx);
      handlers(tree, "browser-row-p").on_hover(true, cx);
      assert.ok(view._scrollThumbState.get("browser-list").dragging);
    }
    phase("hidden");
    const hidden = render();
    assert.ok(!view.hoveredScrollbars.has("browser-list"));
    assert.equal(find(hidden, "browser-list-scroll-thumb"), null);
    viewport(false, cx);
    native.on_mouse_down({}, cx);
    native.on_mouse_move({ pressed_button: "left" }, cx);
    handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
    assert.equal(view._scrollThumbState?.size ?? 0, 0);
    await env.advanceTimers(2100);
    assert.equal(env.activeTimers().length, 0);
    phase("idle");
    const fresh = render();
    assert.equal(find(fresh, "browser-list-scroll-thumb"), null);
    viewport(true, cx);
    assert.ok(!view.hoveredScrollbars.has("browser-list"));
    handlers(fresh, "browser-list-viewport").on_hover(true, cx);
    handlers(fresh, "browser-row-p").on_hover(true, cx);
    await env.advanceTimers(400);
    assert.equal(view.hovered, "p");
  }
  view.close();
});

test("Browser accepts a new enter after an unchanged exit reaches its deadline", async () => {
  const { view, env, cx, render } = await browserList();
  const hover = () => handlers(render(), "browser-list-viewport").on_hover(true, cx);
  const thumb = () => find(render(), "browser-list-scroll-thumb");
  env.store.set("echo.inspector-motion", { kind: "exit", space: "space-1", serial: 42, at: env.now });
  hover();
  assert.equal(thumb(), null);
  await env.advanceTimers(200);
  assert.equal(thumb(), null);
  hover();
  assert.ok(thumb());
  view.close();
});

test("Worktree filtering cancels a pending path even when b14 still matches b1", async () => {
  const env = createHostEnv();
  const { view, cx, evaluateFile } = await env.mount(mod("menu"), { role: "worktree", action: "open", space: "space-1" });
  const dialog = view.worktree;
  dialog.loadTimer.cancel();
  dialog.list = rows(24).map((_, i) => ({ path: "/repo/b" + i, branch: "b" + i, at: 10 }));
  const { palette, glassLook } = await evaluateFile("hig-ui.js");
  const render = () => dialog.renderList(palette(), glassLook(palette()));
  const tree = render();
  handlers(tree, "worktrees").on_scroll_wheel(wheel(), cx);
  handlers(tree, "worktree-row-14").on_hover(true, cx);
  const timer = dialog._scrollHover.timer;
  dialog.input.set_value("b1");
  dialog.input.emit("change");
  render();
  assert.equal(dialog.shown()[5].branch, "b14");
  assert.ok(timer.cancelled);
  await env.advanceTimers(300);
  assert.equal(dialog.at, 0);
  assert.equal(dialog.shown()[dialog.at].branch, "b1");
  dialog.close(cx);
});

test("programmatic reset invalidates the sampled zero until a fresh baseline on that axis", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const delayedZero of [false, true]) {
    const view = {}, scroll = handle();
    scroll.offset = () => ({ y: 0 });
    ui.scrollDistance(scroll, 0, "horizontal");
    ui.scrollDistance(scroll, 0, "vertical");
    ui.resetScrollIntent(scroll, "horizontal");
    ui.trackScrollThumb(view, "list", scroll, cx, null, "both", false, true, { x: 14, y: 14 });
    if (delayedZero) ui.scrollDistance(scroll, 0, "horizontal");
    assert.equal(ui.scrollDistance(scroll, 30, "horizontal"), 30);
    assert.equal(ui.scrollDistance(scroll, -14, "vertical"), 0);
    ui.stopScrollThumbs(view);
  }
});

test("live displacement supersedes an old sampled zero before the next wheel", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const sign of [-1, 1]) {
    const view = {}, scroll = handle();
    ui.scrollDistance(scroll, 0);
    scroll.pos = 44 * sign;
    ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y: 14 });
    for (const y of [30, 20, 10]) assert.equal(ui.scrollDistance(scroll, sign * y), y);
    ui.stopScrollThumbs(view);
  }
});

const reversalGaps = [0, 8, 32, 40, 64, 160, 176];

test("wheel packet splitting and zero polls preserve both reversal orders on each axis", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) for (const sign of [1, -1]) {
    for (const gap of reversalGaps) for (const packets of [[-40, 15], [-40, 10, 5], [14, -35], [14, -20, -15]]) {
      const view = {}, scroll = handle();
      const track = y => ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: y, y });
      const read = y => assert.equal(ui.scrollDistance(scroll, scroll.pos = sign * y, axis), Math.abs(y),
        axis + " gap " + gap + " packets " + packets + " at " + y);
      read(0);
      track(packets[0]);
      await env.advanceTimers(gap);
      for (const amount of packets.slice(1)) track(amount);
      if (packets[0] > 0) {
        read(-5);
        read(0);
        read(5);
      }
      for (const y of [25, 20, 10, 24, 44, 152]) read(y);
      ui.stopScrollThumbs(view);
    }
  }
});

async function needsList(count) {
  const agents = rows(count).map(({ id }) => ({ address: id, status: "blocked" }));
  const env = createHostEnv({ agents });
  const { view, cx, render } = await env.mount(mod("chrome"), {}, { entry: "needs-you.js", exportName: "NeedsYouMenu" });
  Object.assign(view.scroll, handle(0, 44 * count, 264));
  const tree = render();
  handlers(tree, "needs-you-viewport").on_hover(true, cx);
  const swipe = y => handlers(tree, "needs-you-list").on_scroll_wheel(wheel(y), cx);
  const top = () => find(render(), "needs-you-list-scroll-thumb").styles.top[0];
  const check = async (pos, expected) => {
    view.scroll.pos = pos;
    await env.advanceTimers(16);
    assert.equal(top(), expected, "thumb at " + pos);
  };
  return { env, view, swipe, check, top, up: () => tree.handlers.on_key_down({ key: "up" }, cx) };
}

test("Needs You remembers an inward wheel through the 8 ms poll before an outward reversal", async () => {
  const { env, view, swipe, check, top } = await needsList(7);
  assert.equal(top(), 4);
  swipe(-20);
  await env.advanceTimers(8);
  swipe(14);
  for (const [y, expected] of [[6, 9], [12, 13.5], [20, 20], [30, 28], [40, 36.5]]) await check(y, expected);
  view.close();
});

for (const surface of ["Browser", "Needs You", "Spaces", "Agents"]) {
  test(surface + " keeps positive travel after split or delayed outward packets", async () => {
    const menu = surface === "Needs You", browser = surface === "Browser";
    for (const gap of [0, 8, 32, 40, 64]) for (const split of [false, true]) for (const sign of menu ? [1] : [1, -1]) {
      const inst = menu ? await needsList(7) : browser ? await browserList() : await sidebarList(surface === "Agents");
      const { env, view, list = view, render, cx, id = "browser-list", targetId } = inst;
      const swipe = menu ? inst.swipe : y => handlers(render(), id).on_scroll_wheel(wheel(y), cx);
      const check = menu ? inst.check : async y => {
        list.scroll.pos = sign * y;
        await env.advanceTimers(16);
        assert.equal(list.edges.offset, y, "gap " + gap + ", split " + split);
      };
      swipe(-40);
      await env.advanceTimers(gap);
      for (const y of split ? [10, 5] : [15]) swipe(y);
      await check(25, 24);
      if (menu || browser) {
        swipe(5);
        await check(20, 20);
        swipe(10);
        await check(10, 12);
        await env.advanceTimers(220);
        swipe(-14);
        await check(24, 23.5);
        swipe(-20);
        await check(44, 39.5);
        if (browser) await check(152);
        view.close();
      } else {
        swipe(-127);
        await check(152);
        await env.advanceTimers(240);
        assert.equal(find(render(), targetId).styles.h[0], 1);
        const target = find(render(4), targetId);
        assert.equal(target.styles.top[0], 152);
        assert.equal(target.styles.h[0], 120);
        assert.deepEqual(list.scroll.items, []);
      }
    }
  });
}

for (const timing of ["paint", "poll", "fresh", "idle poll"]) {
  test("Needs You protects a pending keyboard reveal through pre-layout " + timing, async () => {
    for (const n of [7, 15]) {
      const { env, view, up, swipe, top, check } = await needsList(n);
      if (timing !== "fresh") assert.equal(top(), 4);
      if (timing.endsWith("poll")) swipe(14);
      if (timing === "idle poll") await env.advanceTimers(176);
      up();
      assert.equal(view.at, n - 1);
      assert.equal(view.scroll.items.at(-1), n);
      if (timing === "paint") assert.equal(top(), 4);
      if (timing.endsWith("poll")) await env.advanceTimers(8);
      if (timing === "idle poll") assert.equal(view._scrollThumbState.get("needs-you-list").timer, null);
      swipe(14);
      if (n === 7) {
        for (const [y, expected] of [[30, 28], [20, 20], [10, 12]]) await check(y, expected);
        await env.advanceTimers(220);
        swipe(-14);
        for (const [y, expected] of [[24, 23.5], [32, 30], [44, 39.5], [34, 31.5], [20, 20], [10, 12]])
          await check(y, expected);
      } else {
        for (const y of [18, 40, 75, 152, 300, 396]) await check(y, 4 + Math.round(300 * y / 396) / 2);
      }
      view.close();
    }
  });
}

test("programmatic protection expires after idle or the first displacement on both axes", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) for (const wait of [0, 96, 180, 181, "move"]) {
    const scroll = handle(), view = {};
    ui.resetScrollIntent(scroll);
    const read = y => ui.scrollDistance(scroll, scroll.pos = y, axis);
    read(0);
    if (wait === "move") read(14);
    else await env.advanceTimers(wait);
    read(0);
    ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { y: 14, x: 14 });
    const pending = wait !== "move" && wait <= 180;
    assert.equal(read(pending ? 14 : -14), pending ? 14 : 0, axis + " " + wait);
    ui.stopScrollThumbs(view);
  }
});

const interveningHeights = [
  [570, 202, 222, 196], [728, 814, 768, 808], [null, 734, 768, 728],
  [570, 202, 0, 196], [null, 732, 752, 726],
];

for (const source of ["estimate", "measurement"]) {
  test(source + " keeps intermediate rows provisional until the native padding matches", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const [request, native, middle, final] of interveningHeights) {
      const edges = new ScrollEdges({ bottomInset: 8 }), scroll = handle();
      const update = h => source === "estimate" ? edges.setContent(h, scroll) : edges.measure("content", h * 1.25, cx, 1.25);
      const sync = () => edges.syncHandle({ content: scroll.size, viewport: 200, offset: Math.max(2, scroll.size - 211) }, cx);
      update(648);
      sync();
      if (request) update(request);
      scroll.size = native;
      sync();
      update(middle);
      sync();
      assert.equal(edges.content, middle ? native : 0);
      if (!middle) assert.equal(edges.offset, 0);
      assert.equal(edges[source].pairs.has(native), false, "no speculative pair for " + middle);
      assert.equal(edges[source].earlyNative, native);
      if (middle) assert.ok(edges[source].pending.includes(middle));
      update(final);
      sync();
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(final);
        sync();
        assert.equal(edges.content, native);
        assert.equal(edges.maximum, native - 200);
        assert.equal(edges.bottom, native > 211);
        assert.equal(edges[source].pairs.get(native), final);
      }
      assert.equal(cx.notifies, before);
    }
  });

  test(source + " remembers small padding changes on accepted or pending rows through undo", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const [prior, native] of [[648, 655], [648, 656], [728, 736]]) for (const middle of [0, 196]) {
      const edges = new ScrollEdges(), scroll = handle();
      const update = h => source === "estimate" ? edges.setContent(h, scroll) : edges.measure("content", h * 1.25, cx, 1.25);
      update(648);
      edges.syncHandle({ content: 654, viewport: 200 }, cx);
      if (prior !== 648) {
        update(prior);
        scroll.size = 814;
        edges.syncHandle({ content: 814 }, cx);
      }
      scroll.size = native;
      edges.syncHandle({ content: native }, cx);
      update(middle);
      assert.equal(edges.content, middle);
      assert.equal(edges[source].pairs.get(native), prior);
      update(prior);
      assert.equal(edges.content, native);
      assert.equal(edges[source].stale, null);
    }
  });
}

test("Browser at 125 percent keeps the bottom fade and wheel eligibility after intermediate sizes", async () => {
  for (const [request, native, middle, final] of [...interveningHeights, [208, 202, 222, 196], [null, 664, 570, 658]]) {
    const { view, cx, render, env } = await browserList(1.25);
    const tree = render();
    const update = h => handlers(tree, "browser-list-content").on_size_change({ height: h * 1.25 }, cx);
    const swipe = handlers(tree, "browser-list").on_scroll_wheel;
    update(648);
    swipe(wheel(), cx);
    if (request != null) update(request);
    view.scroll.size = native;
    view.scroll.pos = native === 202 ? 0 : native - 213;
    await env.advanceTimers(8);
    update(middle);
    await env.advanceTimers(8);
    update(final);
    await env.advanceTimers(240);
    assert.equal(view.edges.maximum, native - 200);
    assert.equal(view.edges.bottom, native !== 202);
    if (native === 202) {
      swipe(wheel(-2), cx);
      assert.ok(view._scrollThumbState.get("browser-list").timer);
      view.scroll.pos = 2;
      await env.advanceTimers(8);
      assert.equal(view.edges.offset, 2);
    }
    view.close();
  }
});

async function dismissAnimatedSelect() {
  const fixture = await filesChooser();
  const { chooser, render, controls, swipe, cx, env } = fixture;
  const initial = render();
  handlers(initial, "files-menu-enter").on_size_change({}, cx);
  await env.advanceTimers(0);
  assert.equal(chooser.chooserMotion.visible, true);
  controls(initial).on_hover(true, cx);
  const old = render();
  const native = handlers(old, "files-menu-list-native-scrollbar");
  swipe(old);
  handlers(old, "files-option-r4").on_hover(true, cx);
  controls(old).on_key_down({ key: "escape" }, cx);
  assert.ok(chooser.chooserMotion.exiting);
  return { ...fixture, old, native };
}

for (const late of ["close", "open", "down", "move", "closed-move"]) {
  test("Files Select rejects retired animated popup " + late + " callbacks", async () => {
    const { chooser, env, cx, render, swipe, old, native } = await dismissAnimatedSelect();
    await env.advanceTimers(350);
    assert.equal(chooser.openMenu, null);
    const reopen = late !== "closed-move";
    if (reopen) {
      render().handlers.on_open_change(true, cx);
      const tree = render();
      swipe(tree);
      handlers(tree, "files-option-r5").on_hover(true, cx);
    }
    const gen = chooser._selectGen;
    if (late === "close" || late === "open") old.handlers.on_open_change(late === "open", cx);
    else if (late === "down") native.on_mouse_down({}, cx);
    else native.on_mouse_move({ pressed_button: "left" }, cx);
    assert.equal(chooser._selectGen, gen);
    assert.equal(chooser.openMenu, reopen ? "files" : null);
    assert.ok(!chooser._scrollThumbState.get("files-menu-list")?.dragging);
    await env.advanceTimers(2100);
    assert.equal(env.activeTimers().length, 0);
    if (reopen) assert.equal(chooser.menuIndex, 5);
    else assert.equal(chooser._scrollThumbState.size, 0);
  });
}

test("Files Select can cancel its own active dismissal without reviving retired drag handlers", async () => {
  const { chooser, env, cx, render, swipe, old, native } = await dismissAnimatedSelect();
  const motion = chooser.chooserMotion;
  old.handlers.on_open_change(true, cx);
  assert.equal(chooser.chooserMotion, motion);
  assert.equal(motion.exiting, false);
  const tree = render();
  swipe(tree);
  handlers(tree, "files-option-r5").on_hover(true, cx);
  native.on_mouse_down({}, cx);
  old.handlers.on_open_change(false, cx);
  await env.advanceTimers(400);
  assert.equal(chooser.openMenu, "files");
  assert.equal(chooser.menuIndex, 5);
  assert.equal(env.activeTimers().length, 0);
});

test("Browser rejects pre-exit hover after expiry without a render and accepts fresh entries", async () => {
  for (const delay of [0, 80]) for (const leave of [false, true]) for (const reduceMotion of [false, true]) {
    const { env, view, cx, render } = await browserList();
    env.store.set("echo.system", { reduceMotion });
    const tree = render();
    const row = handlers(tree, "browser-row-p").on_hover;
    const close = view.closeButton({ id: "p" }, env.colors).handlers.on_hover;
    const queue = () => {
      handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
      row(true, cx);
      close(true, cx);
      assert.ok(view._scrollHover.timer && view._scrollButtonHover.timer);
    };
    queue();
    await env.advanceTimers(delay);
    env.store.set("echo.inspector-motion", { kind: "exit", space: "space-1", serial: 42, at: env.now });
    if (leave) {
      row(false, cx);
      assert.ok(!view._scrollHover.timer && !view._scrollButtonHover.timer);
      close(false, cx);
    }
    await env.advanceTimers(160 - delay);
    assert.equal(view.hovered, null);
    assert.equal(view.closeHovered, null);
    await env.advanceTimers(40 + delay);
    assert.equal(find(render(), "browser-close-p"), null);
    queue();
    await env.advanceTimers(160);
    assert.equal(view.hovered, "p");
    assert.equal(view.closeHovered, "p");
    view.close();
  }
});

test("explicit thumb teardown clears even a fresh pending reveal on a confirmed handle", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  const scroll = handle(), view = {};
  const track = () => ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y: -10 });
  const read = y => ui.scrollDistance(scroll, scroll.pos = y);
  track();
  read(60);
  read(90);
  read(0);
  ui.resetScrollIntent(scroll);
  ui.stopScrollThumbs(view);
  read(0);
  track();
  assert.equal(read(-10), 0);
  assert.equal(read(-20), 20, "a fresh gesture can correct the previous direction");
  ui.stopScrollThumbs(view);
});

test("a programmatic reset separates samples on either side of the request", async () => {
  const { higUi: ui } = await mountHigUi();
  const scroll = handle();
  const read = y => ui.scrollDistance(scroll, y);
  read(0);
  read(2);
  ui.resetScrollIntent(scroll);
  assert.deepEqual([6, 0, -4, -5, -6, -7].map(read), [6, 0, 4, 5, 6, 7]);
});

test("Needs You expires a no-op reveal at wheel entry without a new paint", async () => {
  const { env, view, up, swipe, check } = await needsList(7);
  up();
  await env.advanceTimers(181);
  swipe(14);
  for (const pos of [-14, -25, -65, -80]) await check(pos, 4);
  view.close();
});

for (const surface of ["Browser", "Spaces", "Agents"]) {
  test(surface + " clamps slow outward bounce after hover leave or visible selection", async () => {
    const browser = surface === "Browser";
    for (const sign of [-1, 1]) for (const wait of browser ? [8, 220, null] : [null]) {
      const { env, cx, view, list = view, render, id = "browser-list" } =
        browser ? await browserList() : await sidebarList(surface === "Agents", surface === "Agents" ? 138 : 120);
      const tree = render(browser ? undefined : 1);
      const swipe = y => handlers(tree, id).on_scroll_wheel(wheel(y), cx);
      if (!browser) assert.deepEqual(list.scroll.items, []);
      if (wait != null) {
        swipe(14);
        await env.advanceTimers(wait);
        const hover = handlers(tree, id + "-viewport").on_hover;
        hover(false, cx);
        hover(true, cx);
      }
      const sample = async y => {
        list.scroll.pos = sign * y;
        await env.advanceTimers(40);
        assert.equal(list.edges.offset, Math.max(0, y), "wait " + wait + " sign " + sign + " at " + y);
      };
      swipe(14);
      if (browser && wait == null) await env.advanceTimers(40);
      for (const y of [-14, -25, -65, -80, 0]) await sample(y);
      await env.advanceTimers(220);
      for (const [amount, pos] of [[-20, 20], [-24, 44], [-108, 152]]) {
        swipe(amount);
        await sample(pos);
      }
      if (browser) view.close();
    }
  });
}

test("an unopposed wheel retains inward and outward evidence for 80 ms", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const wait of [40, 80, 81]) for (const inward of [true, false]) {
    const view = {}, scroll = handle();
    const read = y => ui.scrollDistance(scroll, scroll.pos = y);
    if (inward) {
      read(60);
      read(90);
      read(0);
    }
    ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y: inward ? -20 : 14 });
    await env.advanceTimers(wait);
    if (inward) {
      assert.equal(read(-10), 0);
      assert.equal(read(-20), wait <= 80 ? 20 : 0);
    } else assert.equal(read(-14), wait <= 80 ? 0 : 14);
    ui.stopScrollThumbs(view);
  }
});

// Positive steps and zero are inner updates. Negative steps deliver a native height.
const startupHeights = [
  [[648, -202], 196], [[0, -202], 196], [[-202, 648], 196], [[222, -202], 196],
  [[648, -654, 208, -202, 222], 196], [[648, -654, 208, -202, 0], 196], [[648, -654, -664, 570], 658], [[648, -732], 726],
  [[648, -654, -657, 570], 651], [[648, -654, -670, 196], 664], [[648, -654, 728, -738, 196], 732],
];

for (const source of ["estimate", "measurement"]) {
  test(source + " leaves implausible first heights and nearby mismatches provisional", async () => {
    const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
    for (const [steps, final] of startupHeights) {
      const edges = new ScrollEdges({ bottomInset: 8 }), native = final + 6;
      const scroll = handle(0, 0);
      const update = h => source === "estimate" ? edges.setContent(h, scroll) : edges.measure("content", h * 1.25, cx, 1.25);
      const sync = h => edges.syncHandle({ content: scroll.size = h, viewport: 200, offset: h === 732 ? 519 : h - 211 }, cx);
      for (const step of steps) {
        if (step < 0) sync(-step);
        else update(step);
      }
      assert.equal(edges[source].pairs.has(native), false, steps.join(","));
      assert.equal(edges.content, steps.includes(0) ? 0 : native);
      update(final);
      sync(native);
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(final);
        sync(native);
        assert.equal(edges.content, native);
        assert.equal(edges.maximum, native - 200);
        assert.equal(edges.bottom, native > 211);
        assert.equal(edges[source].pairs.get(native), final);
      }
      assert.equal(cx.notifies, before);
    }
  });
}

test("bootstrap accepts only positive inner heights with padding from -1 to 24", async () => {
  const { higUi: { ScrollEdges } } = await mountHigUi();
  for (const pad of [-2, -1, 0, 24, 25]) {
    const edges = new ScrollEdges();
    edges.setContent(200, handle(0, 200 + pad));
    assert.equal(edges.estimate.pairs.has(200 + pad), pad >= -1 && pad <= 24, "padding " + pad);
  }
});

test("fast undo retains the original padding anchor through subpixel jitter", async () => {
  const { higUi: { ScrollEdges } } = await mountHigUi();
  const edges = new ScrollEdges();
  edges.setContent(648, handle());
  edges.setContent(728);
  edges.setContent(648.5);
  assert.equal(edges.content, 654);
  assert.equal(edges.estimate.accepted, 648);
  edges.setContent(649);
  assert.equal(edges.content, 649);
});

test("matching padding supersedes a stale layout for an earlier pending request", async () => {
  const { higUi: { ScrollEdges } } = await mountHigUi();
  const edges = new ScrollEdges();
  edges.setContent(648, handle());
  edges.setContent(727);
  edges.setContent(808);
  edges.syncHandle({ content: 734, viewport: 200 });
  assert.equal(edges.estimate.stale, 734);
  edges.setContent(728);
  assert.equal(edges.content, 734);
  assert.equal(edges.estimate.pairs.get(734), 728);
  assert.equal(edges.estimate.stale, null);
});

test("Browser discovers two native pixels at startup and ignores truly short handles", async () => {
  for (const [inner, native, final] of [[196, 202, 196], [222, 202, 196], [648, 732, 726], [194, 200, 194]]) {
    const { view, env, cx, render } = await browserList(1.25);
    const tree = render();
    const update = h => handlers(tree, "browser-list-content").on_size_change({ height: h * 1.25 }, cx);
    const swipe = () => handlers(tree, "browser-list").on_scroll_wheel(wheel(-2), cx);
    view.scroll.size = native;
    update(inner);
    assert.equal(view.edges.handleContent, null);
    const before = cx.notifies;
    swipe();
    if (native === 200) {
      assert.equal(cx.notifies, before);
      assert.equal(env.activeTimers().length, 0);
    } else {
      assert.ok(view._scrollThumbState?.get("browser-list")?.timer);
      update(final);
      view.scroll.pos = native === 202 ? 2 : 519;
      await env.advanceTimers(240);
      assert.equal(view.edges.maximum, native - 200);
      assert.equal(view.edges.bottom, native > 211);
      assert.equal(view.edges.offset, view.scroll.pos);
      swipe();
      assert.ok(view._scrollThumbState.get("browser-list").timer);
    }
    view.close();
  }
});

for (const event of ["held", "down", "move", "wheel"]) {
  test("Files Select retires " + event + " input when a long menu shrinks in place", async () => {
    const { chooser, choices, env, cx, render, controls, swipe } = await filesChooser();
    controls(render()).on_hover(true, cx);
    const old = render();
    const native = handlers(old, "files-menu-list-native-scrollbar");
    const gen = chooser._selectGen;
    swipe(old);
    if (event === "held") native.on_mouse_down({}, cx);
    const tail = choices.splice(3);
    const short = render();
    render();
    assert.equal(chooser._scrollThumbState.size, 0);
    assert.equal(find(short, "files-menu-list-native-scrollbar"), null);
    if (event === "down") native.on_mouse_down({}, cx);
    if (event === "move") native.on_mouse_move({ pressed_button: "left" }, cx);
    if (event === "wheel") swipe(old);
    handlers(short, "files-option-r2").on_hover(true, cx);
    assert.equal(chooser.menuIndex, 2);
    assert.equal(chooser._scrollThumbState.size, 0);
    await env.advanceTimers(2000);
    assert.equal(env.activeTimers().length, 0);
    choices.push(...tail);
    const long = render();
    swipe(long);
    handlers(long, "files-option-r5").on_hover(true, cx);
    await env.advanceTimers(2100);
    assert.equal(chooser._selectGen, gen);
    assert.equal(chooser.menuIndex, 5);
    assert.equal(env.activeTimers().length, 0);
  });
}

test("Standalone Select works without a view for hover, action, Enter and dismissal", async () => {
  const { cx, evaluateFile } = await files();
  const { Select } = await evaluateFile("views/ui.js");
  for (const count of [3, 24]) {
    const events = [];
    const tree = Select({ id: "single", label: "Files", choices: rows(count), open: true, index: 0, scroll: handle(),
      onChoose: item => events.push(item.id), onMove: index => events.push(index), onDismiss: () => events.push("dismiss"),
      onOpenChange: show => events.push(show) });
    const menu = findAll(tree, n => n.handlers?.on_action)[0].handlers;
    handlers(tree, "single-option-r2").on_hover(true, cx);
    menu.on_action({}, cx);
    menu.on_key_down({ key: "enter" }, cx);
    menu.on_key_down({ key: "escape" }, cx);
    tree.handlers.on_open_change(false, cx);
    assert.deepEqual(events, [2, "r2", "r2", "dismiss", false]);
  }
});

for (const route of ["reopen", "hide-show", "new exit", "foreign"]) {
  test("Browser deferred hover follows inspector ownership through " + route, async () => {
    for (const reduced of [false, true]) {
      const { env, ui, view, cx, render } = await browserList();
      const panel = findLayoutNode(env.layout, "inspector");
      panel.hidden = false;
      findLayoutNode(env.layout, "inspector-body").active = "browser";
      env.store.set("echo.system", { reduceMotion: reduced });
      const phase = (kind, serial, space = "space-1", at = env.now) =>
        env.store.set(ui.inspectorMotionKey, { kind, space, serial, at });
      if (route === "new exit") phase("exit", 41, "space-1", env.now - 200);
      const tree = render();
      const row = handlers(tree, "browser-row-p").on_hover;
      const close = view.closeButton({ id: "p" }, env.colors).handlers.on_hover;
      handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
      row(true, cx);
      close(true, cx);
      assert.ok(view._scrollHover.timer && view._scrollButtonHover.timer);
      const start = env.now;
      if (route === "foreign") {
        phase("exit", 41, "other");
        await env.advanceTimers(60);
        phase("enter", 42, "other");
      } else if (route === "new exit") phase("exit", 42);
      else {
        ui.showInspector(null);
        ui.schedulePanelFinish(cx);
        assert.equal(env.store.get(ui.inspectorMotionKey).kind, "exit");
        if (route === "reopen") {
          await env.advanceTimers(60);
          ui.showInspector("browser");
          assert.equal(env.store.get(ui.inspectorMotionKey).kind, "enter");
        } else {
          await env.advanceTimers(reduced ? 100 : 140);
          assert.equal(panel.hidden, true);
          env.run("layout.show", { id: "inspector" });
          ui.followInspector(env.spaces[0], panel, "space-1");
          assert.equal(env.store.get(ui.inspectorMotionKey).kind, "idle");
        }
      }
      const expected = route === "foreign" ? "p" : null;
      for (const ms of [160, 200]) {
        await env.advanceTimers(start + ms - env.now);
        assert.equal(view.hovered, expected);
        assert.equal(view.closeHovered, expected);
      }
      const fresh = render();
      assert.equal(Boolean(find(fresh, "browser-close-p")), !!expected);
      row(true, cx);
      close(true, cx);
      if (route === "reopen" || route === "hide-show") {
        assert.equal(view.hovered, null);
        assert.equal(view.closeHovered, null);
      }
      handlers(fresh, "browser-row-p").on_hover(true, cx);
      handlers(render(), "browser-close-p").on_hover(true, cx);
      assert.equal(view.hovered, "p");
      assert.equal(view.closeHovered, "p");
      view.close();
    }
  });
}

test("Browser keeps its shared exit revision after a hidden phase disappears", async () => {
  const { env, ui } = await browserList();
  findLayoutNode(env.layout, "inspector").hidden = false;
  const before = ui.inspectorHoverToken();
  ui.showInspector(null);
  env.store.set(ui.inspectorMotionKey, { kind: "hidden", space: "space-1", serial: 1, at: env.now });
  const hidden = ui.inspectorHoverToken();
  assert.equal(hidden.exit, "hidden:1:" + env.now);
  assert.deepEqual(ui.inspectorHoverToken(), hidden);
  env.store.delete(ui.inspectorMotionKey);
  const after = ui.inspectorHoverToken();
  assert.equal(after.rev, before.rev + 1);
  assert.equal(after.exit, "");
});

test("Browser remembers exits even if the phase disappears before the deferred callback", async () => {
  const { env, ui, view, render, cx } = await browserList();
  findLayoutNode(env.layout, "inspector").hidden = false;
  findLayoutNode(env.layout, "inspector-body").active = "browser";
  const tree = render();
  handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
  handlers(tree, "browser-row-p").on_hover(true, cx);
  ui.showInspector(null);
  env.store.delete(ui.inspectorMotionKey);
  await env.advanceTimers(160);
  assert.equal(view.hovered, null);
  view.close();
});

for (const surface of ["Browser", "Spaces", "Agents"]) {
  for (const dwell of [0, 8, 16]) test(surface + " rejects " + (dwell ? dwell + " ms zero" : "direct")
    + " top crossings after a nonzero wheel reversal", async () => {
    const browser = surface === "Browser";
    for (const sign of [1, -1]) for (const established of [false, true]) for (const retained of [true, false]) {
      for (const wait of [16, 40, 96]) for (const long of [false, true]) {
        const { env, cx, view, list = view, id = "browser-list", render, targetId } =
          browser ? await browserList() : await sidebarList(surface === "Agents");
        const first = retained && render();
        const swipe = y => handlers(first || render(), id).on_scroll_wheel(wheel(y), cx);
        const sample = async (pos, ms) => {
          list.scroll.pos = pos * sign;
          await env.advanceTimers(ms);
          assert.equal(list.edges.offset, Math.max(0, pos), [sign, established, wait, long, pos].join(","));
        };
        if (established) {
          swipe(-112);
          await sample(112, 16);
          swipe(112);
          await sample(0, 16);
        }
        if (established || !browser) await env.advanceTimers(224);
        swipe(-20);
        await sample(20, wait);
        swipe(45);
        if (dwell) await sample(0, dwell);
        for (const pos of long ? [-14, -25, -65, -80, 0] : [-14, -25, -5]) await sample(pos, 16);
        if (long) await env.advanceTimers(220);
        for (const [amount, pos] of [[-20, 20], [-24, 44], [-108, 152]]) {
          swipe(amount);
          await sample(pos, long ? 96 : 40);
        }
        if (browser) view.close();
        else {
          await env.advanceTimers(224);
          assert.equal(find(render(), targetId).styles.top[0], 152);
          const selected = find(render(4), targetId);
          assert.equal(selected.styles.top[0], 152);
          assert.equal(selected.styles.h[0], 120);
          assert.deepEqual(list.scroll.items, []);
        }
      }
    }
  });
}

test("a wheel with no sampled zero cannot establish an edge gesture", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  const view = {}, scroll = handle();
  scroll.offset = () => ({});
  ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y: 14 });
  ui.scrollDistance(scroll, 0);
  assert.equal(ui.scrollDistance(scroll, 10), 10);
  ui.stopScrollThumbs(view);
});

test("a passive first sample establishes the forward side when a wheel crosses zero", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const sign of [-1, 1]) for (const axis of ["vertical", "horizontal"]) {
    const scroll = handle(20 * sign), view = {};
    const read = pos => ui.scrollDistance(scroll, scroll.pos = sign * pos, axis);
    assert.equal(read(0), 0);
    assert.equal(read(20), 20);
    ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: 45, y: 45 });
    assert.deepEqual([-14, -25, -65, -80, 0, 20, 44, 152].map(read), [0, 0, 0, 0, 0, 20, 44, 152]);
    ui.stopScrollThumbs(view);
  }
});

test("Browser retains its height anchor through a padding change and one-pixel jitter", async () => {
  for (const zoom of [0.8, 1, 1.25, 1.5, 2]) for (const change of [1, 2]) {
    const { env, view, render, cx } = await browserList(zoom);
    const tree = render(), { scroll, edges } = view;
    const update = extra => handlers(tree, "browser-list-content").on_size_change({ height: 640 * zoom + extra }, cx);
    update(0);
    scroll.size = 646;
    scroll.pos = 433;
    handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
    scroll.size = 646 + change;
    scroll.pos = 433 + change;
    await env.advanceTimers(8);
    assert.equal(edges.bottom, true);
    const before = cx.notifies;
    update(1);
    for (let i = 0; i < 50; i++) {
      update(-(i % 2));
      assert.equal(edges.content, 646 + change, "zoom " + zoom);
      assert.equal(edges.bottom, true);
      await env.advanceTimers(8);
    }
    assert.equal(edges.measurement.accepted, 640);
    assert.equal(cx.notifies, before);
    update(2);
    assert.ok(Math.abs(edges.content - (640 + 2 / zoom)) < 0.001);
    view.close();
  }
});

test("Browser rechecks a cached short native height on growth and after long-list shrink", async () => {
  for (const [inner, native, final] of [[170, 176, 196], [194, 200, 196], [0, 200, 648], [164, 196, 648], [648, 654, 196]]) {
    const { env, view, cx, render } = await browserList(1.25);
    const tree = render(), { scroll, edges } = view;
    const update = h => handlers(tree, "browser-list-content").on_size_change({ height: h * 1.25 }, cx);
    const swipe = () => handlers(tree, "browser-list").on_scroll_wheel(wheel(-2), cx);
    scroll.size = native;
    update(inner);
    const before = cx.notifies;
    swipe();
    await env.advanceTimers(260);
    assert.equal(edges.handleContent, native);
    if (native <= 200) {
      for (let i = 0; i < 3; i++) swipe();
      assert.equal(env.activeTimers().length, 0);
      assert.equal(cx.notifies, before);
    }
    update(final);
    if (final === 648) {
      assert.equal(edges.content, 648);
      update(final);
      assert.equal(edges.measurement.earlyNative, null);
      assert.equal(edges.measurement.stale, native);
    }
    scroll.size = final + 6;
    swipe();
    assert.ok(view._scrollThumbState?.get("browser-list")?.timer, "previous native " + native);
    scroll.pos = 2;
    await env.advanceTimers(8);
    swipe();
    swipe();
    await env.advanceTimers(260);
    assert.equal(edges.maximum, final + 6 - 200);
    assert.equal(edges.offset, 2);
    assert.equal(edges.handleContent, final + 6);
    assert.equal(env.activeTimers().length, 0);
    view.close();
  }
});

test("later layout matches reject impossible padding even within two pixels of the prior pad", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const [initial, next] of [[201, 206], [176, 179]]) for (const source of ["measurement", "estimate"]) {
    const edges = new ScrollEdges();
    const update = h => source === "estimate" ? edges.setContent(h) : edges.measure("content", h * 1.25, cx, 1.25);
    update(initial);
    edges.syncHandle({ content: 200, viewport: 200 });
    update(next);
    edges.syncHandle({ content: 204 });
    assert.equal(edges[source].earlyNative, 204);
    assert.equal(edges[source].pairs.has(204), false);
    assert.equal(edges[source].accepted, initial);
  }
});

test("Git Graph settles to zero after removing all rows and rediscovers native padding on regrowth", async () => {
  for (const reduceMotion of [false, true]) {
    const env = createHostEnv({ sharedInit: { "echo.system": { reduceMotion } } });
    const { view: { part: graph }, cx } = await env.mount(mod("git"), { role: "graph" });
    const commits = rows(20).map(({ id, label }) => ({ hash: id, subject: label, parents: [], refs: [], time: 0 }));
    Object.assign(graph.scrollHandle, handle(286, 486));
    const render = () => graph.list(env.colors, "mono");
    const set = base => {
      graph.base = base;
      graph.build();
      return render();
    };
    graph.edges.viewport = 200;
    set(commits);
    assert.equal(graph.edges.maximum, 286);
    graph.edges.setOffset(286);
    const tree = set([]);
    handlers(tree, "graph-refresh-" + graph.graphMotion.token).on_size_change({}, cx);
    await env.advanceTimers(500);
    render();
    assert.equal(graph.edges.content, 0);
    assert.equal(graph.edges.maximum, 0);
    assert.equal(graph.edges.offset, 0);
    set(commits);
    assert.equal(graph.edges.content, 486);
    assert.equal(graph.edges.maximum, 286);
  }
});

for (const late of ["down", "move", "held", "release", "enter", "leave", "wheel", "body leave",
  "short body leave", "short enter", "short down", "short escape", "short action", "short enter key"]) {
  test("Files Select ignores stale " + late + " after regrowing in the same popup", async () => {
    for (const wait of [16, 2000]) {
      const { chooser, choices, env, cx, render, controls, swipe } = await filesChooser();
      controls(render()).on_hover(true, cx);
      const old = render(), gen = chooser._selectGen;
      const native = handlers(old, "files-menu-list-native-scrollbar");
      swipe(old);
      if (late === "held") native.on_mouse_down({}, cx);
      const tail = choices.splice(3);
      const short = render();
      handlers(short, "files-option-r2").on_hover(true, cx);
      assert.equal(chooser.menuIndex, 2);
      await env.advanceTimers(wait);
      choices.push(...tail);
      const tree = render();
      const wrapper = handlers(tree, "files-menu-list-native-scrollbar");
      swipe(tree);
      handlers(tree, "files-option-r5").on_hover(true, cx);
      const stamp = chooser.chooserWheelAt;
      await env.advanceTimers(8);
      if (late === "down" || late === "release") native.on_mouse_down({}, cx);
      if (late === "release") wrapper.on_window_mouse_up({}, cx);
      if (late === "held" || late === "move") native.on_mouse_move({ pressed_button: "left" }, cx);
      if (late === "enter") handlers(old, "files-option-r4").on_hover(true, cx);
      if (late === "leave") handlers(old, "files-option-r5").on_hover(false, cx);
      if (late === "wheel") swipe(old);
      if (late === "body leave") controls(old).on_hover(false, cx);
      if (late === "short body leave") controls(short).on_hover(false, cx);
      if (late === "short enter") handlers(short, "files-option-r1").on_hover(true, cx);
      if (late === "short action") controls(short).on_action({}, cx);
      if (late === "short down") controls(short).on_key_down({ key: "down" }, cx);
      if (late === "short escape") controls(short).on_key_down({ key: "escape" }, cx);
      if (late === "short enter key") controls(short).on_key_down({ key: "enter" }, cx);
      assert.equal(chooser.chooserWheelAt, stamp);
      assert.equal(chooser.chooserScrollbarHovered, true);
      assert.equal(chooser.menuIndex, 2);
      await env.advanceTimers(270);
      assert.equal(chooser._selectGen, gen);
      assert.equal(chooser.menuIndex, 5);
      assert.equal(chooser._scrollThumbState.get("files-menu-list").dragging, false);
      controls(tree).on_key_down({ key: "enter" }, cx);
      await env.advanceTimers(400);
      assert.equal(chooser.chosen, "r5");
      assert.equal(env.activeTimers().length, 0);
    }
  });
}

test("Files Select checks live eligibility and generation independently of the scroll epoch", async () => {
  const { chooser, env, cx, render, controls } = await filesChooser();
  controls(render()).on_hover(true, cx);
  const tree = render(), id = "files-menu-list";
  const wrapper = handlers(tree, id + "-native-scrollbar");
  const menu = chooser._selectLive.get(id);
  chooser._selectLive.set(id, { ...menu, scrolls: false });
  wrapper.on_mouse_down({}, cx);
  wrapper.on_mouse_move({ pressed_button: "left" }, cx);
  assert.equal(chooser._scrollThumbState?.size ?? 0, 0);
  chooser.chooserWheelAt = env.now;
  handlers(tree, "files-option-r2").on_hover(true, cx);
  assert.equal(chooser.menuIndex, 2);
  chooser._selectLive.set(id, { ...menu, gen: menu.gen + 1 });
  controls(tree).on_key_down({ key: "down" }, cx);
  assert.equal(chooser._selectLive.get(id).index, 0);
});

test("Files Select keeps a continuous scrollbar alive through ordinary rerenders", async () => {
  const { chooser, env, cx, render, controls, swipe } = await filesChooser();
  controls(render()).on_hover(true, cx);
  const first = render();
  const wrapper = handlers(first, "files-menu-list-native-scrollbar");
  render();
  wrapper.on_mouse_down({}, cx);
  const tree = render();
  assert.ok(chooser._scrollThumbState?.get("files-menu-list")?.dragging);
  swipe(tree);
  handlers(first, "files-option-r5").on_hover(true, cx);
  await env.advanceTimers(200);
  assert.equal(chooser.menuIndex, 0);
  handlers(tree, "files-menu-list-native-scrollbar").on_window_mouse_up({}, cx);
  await env.advanceTimers(400);
  assert.equal(chooser.menuIndex, 5);
  assert.equal(env.activeTimers().length, 0);
});

async function queuedBrowserHover(reduceMotion, initial, rev = 0) {
  const { env, ui, view, render, cx } = await browserList();
  findLayoutNode(env.layout, "inspector").hidden = false;
  findLayoutNode(env.layout, "inspector-body").active = "browser";
  env.store.set("echo.system", { reduceMotion });
  const phase = (kind, serial, space = "space-1", at = env.now) =>
    env.store.set(ui.inspectorMotionKey, { kind, space, serial, at });
  if (rev) env.store.set("echo.inspector-exits", { "space-1": rev });
  if (initial) phase(initial, 41, "space-1", env.now - 320);
  const tree = render();
  handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
  handlers(tree, "browser-row-p").on_hover(true, cx);
  view.closeButton({ id: "p" }, env.colors).handlers.on_hover(true, cx);
  assert.ok(view._scrollHover.timer && view._scrollButtonHover.timer);
  const start = env.now;
  const check = async expected => {
    for (const ms of [160, 200]) {
      await env.advanceTimers(start + ms - env.now);
      assert.equal(view.hovered, expected);
      assert.equal(view.closeHovered, expected);
    }
    assert.equal(!!find(render(), "browser-close-p"), !!expected);
    view.close();
  };
  return { env, ui, phase, check };
}

test("Browser keeps local hover when foreign motion replaces a prior marker", async () => {
  for (const reduceMotion of [false, true]) for (const initial of ["idle", "enter", "exit"]) {
    const { env, phase, check } = await queuedBrowserHover(reduceMotion, initial);
    env.store.set("echo.inspector-exits", { other: 1 });
    phase("exit", 42, "other");
    await env.advanceTimers(60);
    phase("enter", 43, "other");
    await check("p");
  }
});

test("Browser ignores a foreign exit still present at hover delivery", async () => {
  const { phase, check } = await queuedBrowserHover(false, "idle");
  phase("exit", 42, "other");
  await check("p");
});

test("Browser cancels pending hover when the active space changes without a render", async () => {
  const { env, check } = await queuedBrowserHover(false);
  env.spaces[0].active = false;
  env.spaces.push({ id: "other", active: true, tabs: [] });
  await check(null);
});

for (const replacement of ["removed", "foreign", "enter", "idle", "restored"]) {
  test("Browser sees a Chrome exit across modules when the marker is " + replacement, async () => {
    for (const reduceMotion of [false, true]) {
      const { env, ui, phase, check } = await queuedBrowserHover(reduceMotion, replacement === "restored" ? "idle" : null, 1);
      const prior = env.store.get(ui.inspectorMotionKey);
      const writer = await env.mount(mod("chrome"), {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
      const chrome = await writer.evaluateFile("hig-ui.js");
      assert.notEqual(chrome.showInspector, ui.showInspector);
      chrome.showInspector(null);
      assert.equal(env.store.get(ui.inspectorMotionKey).kind, "exit");
      if (replacement === "removed") env.store.delete(ui.inspectorMotionKey);
      else if (replacement === "restored") env.store.set(ui.inspectorMotionKey, prior);
      else if (replacement === "foreign") phase("enter", 43, "other");
      else phase(replacement, 43);
      await check(null);
    }
  });
}

const browserZooms = [0.8, 1, 1.25, 1.5, 2];

function browserPages(env, render, count) {
  const pages = Array.from({ length: count }, (_, i) => ({ id: "p" + i, title: "Page " + i }));
  env.store.set(mod("browser.pages"), { spaces: { "space-1": { pages, active: "p0" } } });
  const tree = render();
  assert.equal(findAll(tree, node => /^browser-row-p\d+$/.test(node.elementId)).length, count);
  return tree;
}

for (const order of ["native", "measurement"]) {
  test("Browser centers noisy row growth when " + order + " arrives first", async () => {
    for (const zoom of browserZooms) for (const first of [1, -1]) {
      const { env, view, cx, render } = await browserList(zoom);
      const { edges, scroll } = view;
      let tree = browserPages(env, render, 23);
      const update = (inner, extra = 0) =>
        handlers(tree, "browser-list-content").on_size_change({ height: inner * zoom + extra }, cx);
      update(634);
      scroll.pos = 427;
      scroll.size = 640;
      handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
      tree = browserPages(env, render, 24);
      if (order === "measurement") update(660, first);
      scroll.size = 666;
      scroll.pos = 453;
      await env.advanceTimers(8);
      if (order === "native") update(660, first);
      const before = cx.notifies;
      for (let i = 0; i < 50; i++) {
        update(660, -(i % 2));
        assert.equal(edges.content, 666, "zoom " + zoom + " first " + first);
        assert.equal(edges.bottom, true);
        await env.advanceTimers(8);
      }
      assert.equal(edges.measurement.accepted, 660);
      assert.equal(cx.notifies, before);
      for (const extra of [2, 4, 8]) {
        update(660, extra);
        const inner = (660 * zoom + extra) / zoom;
        assert.equal(edges.content, inner);
        edges.syncHandle({ content: inner + 6, viewport: 200, offset: 453 }, cx);
        assert.equal(edges.content, inner + 6);
      }
      view.close();
    }
  });
}

test("Browser recovers unchanged native overflow from a single corrected inner height", async () => {
  for (const zoom of browserZooms) for (const initial of [194, 192]) {
    const { env, view, cx, render } = await browserList(zoom);
    const { edges, scroll } = view;
    const tree = render();
    const update = inner => handlers(tree, "browser-list-content").on_size_change({ height: inner * zoom }, cx);
    const swipe = y => handlers(tree, "browser-list").on_scroll_wheel(wheel(y), cx);
    update(initial);
    scroll.size = 202;
    swipe(14);
    await env.advanceTimers(260);
    update(196);
    for (let i = 0; i < 10; i++) {
      swipe(i % 2 ? 2 : -2);
      assert.equal(edges.maximum, 2, "zoom " + zoom + " initial " + initial);
      assert.ok(view._scrollThumbState.get("browser-list").timer);
      scroll.pos = i % 2 ? 0 : 2;
      await env.advanceTimers(40);
      assert.equal(edges.offset, scroll.pos);
      assert.equal(edges.measurement.accepted, 196);
    }
    view.close();
  }
});

test("live travel reconciles stale padding but cannot restore folded or empty rows", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const source of ["estimate", "measurement"]) for (const [inner, native, next, expected] of [
    [192, 202, 196, 202], [222, 228, 196, 196], [648, 654, 0, 0],
  ]) {
    const edges = new ScrollEdges();
    const update = h => source === "estimate" ? edges.setContent(h) : edges.measure("content", h, cx, 1);
    const sync = offset => edges.syncHandle({ content: native, viewport: 200, offset }, cx);
    update(inner);
    sync(0);
    update(next);
    sync(0);
    assert.equal(edges.content, next);
    sync(2);
    assert.equal(edges.content, expected);
    assert.equal(edges.offset, expected === 202 ? 2 : 0);
    edges.peekHandle(handle(0, native));
    assert.equal(edges.content, expected);
  }
});

test("short Browser peeks never learn a sign from elastic offsets before growth", async () => {
  for (const zoom of browserZooms) for (const [inner, native] of [[170, 176], [194, 200]]) {
    for (const sign of [1, -1]) for (const wait of [40, 96]) {
      const { env, view, cx, render } = await browserList(zoom);
      const { edges, scroll } = view;
      const tree = render();
      const update = h => handlers(tree, "browser-list-content").on_size_change({ height: h * zoom }, cx);
      const swipe = y => handlers(tree, "browser-list").on_scroll_wheel(wheel(y), cx);
      scroll.size = native;
      update(inner);
      const before = cx.notifies;
      for (const y of [0, -14, -25, -65, -80, 0]) {
        scroll.pos = sign * y;
        swipe(14);
        await env.advanceTimers(40);
      }
      await env.advanceTimers(240);
      assert.equal(cx.notifies, before);
      assert.equal(env.activeTimers().length, 0);
      update(648);
      scroll.size = 654;
      for (const [amount, pos] of [[-20, 20], [-24, 44], [-108, 152]]) {
        swipe(amount);
        scroll.pos = sign * pos;
        await env.advanceTimers(wait);
        assert.equal(edges.offset, pos, [zoom, native, sign, wait].join(","));
      }
      view.close();
    }
  }
});

test("Files Select ignores removed choices and mouse-up from the previous drag", async () => {
  const { chooser, choices, env, cx, render, controls } = await filesChooser();
  controls(render()).on_hover(true, cx);
  const old = render(), id = "files-menu-list";
  const first = handlers(old, id + "-native-scrollbar");
  first.on_mouse_down({}, cx);
  choices.splice(4, 1);
  const second = handlers(render(), id + "-native-scrollbar");
  second.on_window_mouse_up({}, cx);
  const state = chooser._scrollThumbState.get(id);
  assert.equal(state.dragging, false);
  second.on_mouse_down({}, cx);
  first.on_window_mouse_up({}, cx);
  assert.equal(state.dragging, true);
  second.on_window_mouse_up({}, cx);
  handlers(old, "files-option-r4").on_click({}, cx);
  await env.advanceTimers(400);
  assert.equal(chooser.openMenu, "files");
  assert.equal(chooser.chosen, undefined);
  assert.equal(env.activeTimers().length, 0);
});

test("Browser preserves a prior active-space revision across a foreign Chrome exit", async () => {
  const { env, check } = await queuedBrowserHover(false, "idle", 1);
  const writer = await env.mount(mod("chrome"), {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
  const chrome = await writer.evaluateFile("hig-ui.js");
  env.spaces[0].active = false;
  env.spaces.push({ id: "other", active: true, tabs: [] });
  chrome.showInspector(null);
  assert.equal(env.store.get("echo.inspector-exits").other, 1);
  env.spaces.pop();
  env.spaces[0].active = true;
  await check("p");
});

test("Browser drops the old close hover on row change and checks exit before rescheduling", async () => {
  const { env, ui, view, cx, render } = await browserList();
  const tree = browserPages(env, render, 2);
  const row = handlers(tree, "browser-row-p0").on_hover;
  const close = view.closeButton({ id: "p0" }, env.colors).handlers.on_hover;
  row(true, cx);
  close(true, cx);
  assert.equal(view.closeHovered, "p0");
  handlers(tree, "browser-row-p1").on_hover(true, cx);
  assert.equal(view.closeHovered, null);
  const native = handlers(tree, "browser-list-native-scrollbar");
  native.on_mouse_down({}, cx);
  row(true, cx);
  close(true, cx);
  assert.ok(view._scrollHover.timer && view._scrollButtonHover.timer);
  env.store.set(ui.inspectorMotionKey, { kind: "exit", space: "space-1", serial: 42, at: env.now - 300 });
  await env.advanceTimers(16);
  assert.ok(!view._scrollHover.timer && !view._scrollButtonHover.timer);
  env.store.delete(ui.inspectorMotionKey);
  native.on_window_mouse_up({}, cx);
  await env.advanceTimers(400);
  assert.equal(view.hovered, "p1");
  assert.equal(view.closeHovered, null);
  view.close();
});

for (const route of ["reopen", "hide-show"]) for (const mode of ["held", "applied", "leaves"]) {
  test("Browser retires " + mode + " interactions across a skipped exit render and " + route, async () => {
    for (const reduceMotion of [false, true]) for (const leave of [false, true]) {
      const { env, view, cx, render } = await browserList();
      const panel = findLayoutNode(env.layout, "inspector");
      panel.hidden = false;
      findLayoutNode(env.layout, "inspector-body").active = "browser";
      env.store.set("echo.system", { reduceMotion });
      const writer = await env.mount(mod("chrome"), {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
      const chrome = await writer.evaluateFile("hig-ui.js");
      const tree = browserPages(env, render, 24);
      const native = handlers(tree, "browser-list-native-scrollbar");
      const row = handlers(tree, "browser-row-p0").on_hover;
      const close = view.closeButton({ id: "p0" }, env.colors).handlers.on_hover;
      if (mode === "held") {
        if (leave) native.on_mouse_down({}, cx);
        else native.on_mouse_move({ pressed_button: "left" }, cx);
      }
      row(true, cx);
      close(true, cx);
      if (mode !== "held") {
        handlers(tree, "browser-list").on_scroll_wheel(wheel(14), cx);
        assert.equal(view.hovered, "p0");
        assert.equal(view.closeHovered, "p0");
      }
      const state = view._scrollThumbState.get("browser-list");
      assert.equal(state.dragging, mode === "held");
      const start = env.now;
      chrome.showInspector(null);
      chrome.schedulePanelFinish(writer.cx);
      if (mode === "leaves") {
        close(false, cx);
        assert.equal(view.closeHovered, null);
        row(false, cx);
        assert.equal(view.hovered, null);
      }
      if (leave) handlers(tree, "browser-list-viewport").on_hover(false, cx);
      await env.advanceTimers(16);
      if (mode === "held") {
        assert.equal(state.dragging, false);
        assert.equal(state.timer, null);
      }
      if (route === "reopen") {
        await env.advanceTimers(44);
        chrome.showInspector("browser");
      } else {
        await env.advanceTimers((reduceMotion ? 100 : 140) - 16);
        assert.equal(panel.hidden, true);
        env.run("layout.show", { id: "inspector" });
        chrome.followInspector(env.spaces[0], panel, "space-1");
      }
      await env.advanceTimers(start + 200 - env.now);
      const live = render();
      assert.equal(view.hovered, null);
      assert.equal(view.closeHovered, null);
      assert.equal(find(live, "browser-close-p0"), null);
      assert.equal(view.hoveredScrollbars.has("browser-list"), false);
      native.on_mouse_down({}, cx);
      native.on_mouse_move({ pressed_button: "left" }, cx);
      assert.equal(view._scrollThumbState.size, 0);
      handlers(live, "browser-list-viewport").on_hover(true, cx);
      handlers(live, "browser-row-p0").on_hover(true, cx);
      handlers(render(), "browser-close-p0").on_hover(true, cx);
      await env.advanceTimers(2100);
      assert.equal(view.hovered, "p0");
      assert.equal(view.closeHovered, "p0");
      assert.equal(env.activeTimers().length, 0);
      view.close();
    }
  });
}

test("wheel reversals retire evidence at live zero, idle, drag start and the end of a bounce", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) for (const sign of [-1, 1]) {
    for (const mode of ["live", "idle", "retire", "drag", "overshoot", "cross", "sampled"]) {
      const view = {}, scroll = handle(mode === "idle" ? -70 * sign : 0);
      const read = y => ui.scrollDistance(scroll, scroll.pos = sign * y, axis);
      const track = (amount, drag = false) =>
        ui.trackScrollThumb(view, "list", scroll, cx, null, axis, drag, true, { x: amount, y: amount });
      if (mode === "live") {
        track(14);
        assert.equal(read(-20), 0);
        scroll.pos = 0;
        track(-70);
        assert.equal(read(-70), 70);
      } else if (mode === "idle") {
        track(14);
        await env.advanceTimers(224);
        assert.equal(read(20), 20);
      } else if (mode === "retire") {
        assert.equal(read(20), 20);
        track(45);
        assert.equal(read(0), 0);
        await env.advanceTimers(224);
        track(14);
        assert.equal(read(-100), 100);
      } else if (mode === "drag") {
        track(-10);
        track(0, true);
        assert.deepEqual([10, -10, -70].map(read), [10, 0, 0]);
      } else if (mode === "overshoot") {
        track(20);
        assert.deepEqual([-14, -25, -65, -80, 0].map(read), [0, 0, 0, 0, 0]);
        await env.advanceTimers(224);
        assert.deepEqual([-70, -74].map(read), [70, 74]);
      } else {
        assert.deepEqual([0, 20].map(read), [0, 20]);
        track(45);
        if (mode === "sampled") assert.equal(read(0), 0);
        assert.equal(read(-14), 0);
        env.now += 181;
        assert.deepEqual([-25, -65, -80, 0, 20, 44, 152].map(read), [0, 0, 0, 0, 20, 44, 152]);
      }
      ui.stopScrollThumbs(view);
    }
  }
});

test("horizontal-only input clamps a leading bounce on horizontal and both-axis handles", async () => {
  const { inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["horizontal", "both"]) {
    const view = {}, scroll = handle();
    ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: 14, y: 0 });
    const read = x => ui.scrollDistance(scroll, scroll.pos = x, "horizontal");
    assert.deepEqual([-14, -25, -65, -80, 0, 20, 44, 152].map(read), [0, 0, 0, 0, 0, 20, 44, 152]);
    ui.stopScrollThumbs(view);
  }
});

test("ScrollEdges recognizes two-pixel growth and reuses a known height after another layout", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const source of ["estimate", "measurement"]) {
    const edges = new ScrollEdges();
    const update = h => source === "estimate" ? edges.setContent(h) : edges.measure("content", h, cx, 1);
    update(0);
    edges.syncHandle({ content: 200, viewport: 200 });
    update(202);
    assert.equal(edges.maximum, 2);
    edges.syncHandle({ content: 200, viewport: 200, offset: 0 });
    edges.syncHandle({ content: 200, viewport: 200, offset: 2 });
    assert.equal(edges.content, 202);
    edges.peekHandle(handle(-20, 201));
    assert.equal(edges.offset, 0);
  }
  for (const intermediate of [618, 620, 621, 622]) {
    const edges = new ScrollEdges();
    const measure = h => edges.measure("content", h, cx, 1);
    for (const [inner, content] of [[640, 646], [614, intermediate], [641, 646]]) {
      measure(inner);
      edges.syncHandle({ content, viewport: 200 });
    }
    assert.equal(edges.measurement.accepted, 640);
    for (let i = 0; i < 50; i++) {
      measure(640 - i % 2);
      assert.equal(edges.content, 646);
    }
  }
});

for (const surface of ["Browser", "Spaces", "Agents"]) {
  test(surface + " retires inward evidence before one last forward sample on reversal", async () => {
    const { env, cx, view, list = view, render, id = "browser-list" } =
      surface === "Browser" ? await browserList() : await sidebarList(surface === "Agents");
    const swipe = handlers(render(), id).on_scroll_wheel;
    const sample = async (pos, wait) => {
      list.scroll.pos = pos;
      await env.advanceTimers(wait);
    };
    swipe(wheel(-20), cx);
    await sample(20, 16);
    swipe(wheel(45), cx);
    await sample(21, 16);
    await sample(0, 224);
    list.scroll.pos = -70;
    swipe(wheel(-70), cx);
    await env.advanceTimers(16);
    assert.equal(list.edges.offset, 70);
    view?.close();
  });
}

async function finishManualTravel(fixture, wait, sign, steps = [20, 24, 108]) {
  const { env, cx, view, list = view, id = "browser-list", render, targetId } = fixture;
  const swipe = handlers(render(), id).on_scroll_wheel;
  let pos = 0;
  for (const step of steps) {
    swipe(wheel(-step), cx);
    pos += step;
    list.scroll.pos = pos * sign;
    await env.advanceTimers(wait);
    assert.equal(list.edges.offset, pos);
  }
  await env.advanceTimers(224);
  if (!targetId) return view.close();
  const tree = render(4);
  const seed = findAll(tree, node => node.elementId?.startsWith(targetId + "-seed-"))[0];
  seed?.handlers.on_size_change({}, cx);
  await env.advanceTimers(1);
  assert.equal(find(render(), targetId).styles.top[0], 152);
  assert.equal(list.reveal.isAutoScrolling(), false);
  assert.deepEqual(list.scroll.items, []);
  list.close();
}

for (const surface of ["Browser", "Spaces", "Agents"]) {
  test(surface + " preserves a top crossing observed by a wheel before the first poll", async () => {
    for (const sign of [1, -1]) for (const long of [false, true]) {
      for (const at of [4, 7, 8, 20]) for (const confirmed of [false, true]) {
        const fixture = surface === "Browser" ? await browserList() : await sidebarList(surface === "Agents");
        const { env, cx, view, list = view, render, id = "browser-list" } = fixture;
        const swipe = handlers(render(), id).on_scroll_wheel;
        const move = async (pos, ms) => {
          list.scroll.pos = sign * pos;
          await env.advanceTimers(ms);
        };
        if (confirmed) {
          swipe(wheel(-112), cx);
          await move(112, 16);
          swipe(wheel(112), cx);
          await move(0, 224);
        }
        swipe(wheel(-20), cx);
        const first = at === 20 ? 16 : 4;
        await move(20, first);
        swipe(wheel(34), cx);
        await move(-14, at - first);
        swipe(wheel(11), cx);
        for (const pos of long ? [-14, -25, -65, -80, 0] : [-14, -25, -5]) {
          await move(pos, 16);
          assert.equal(list.edges.offset, 0, [at, confirmed, sign, pos].join(","));
        }
        if (long) await env.advanceTimers(220);
        await finishManualTravel(fixture, long ? 96 : 40, sign);
      }
    }
  });
}

test("Spaces preserves outward intent during extended zero dwell", async () => {
  for (const wait of [40, 96, 160]) {
    const fixture = await sidebarList(false);
    const { env, scroll, edges, render, id, cx } = fixture;
    const swipe = handlers(render(), id).on_scroll_wheel;
    swipe(wheel(-20), cx);
    scroll.pos = 20;
    await env.advanceTimers(16);
    swipe(wheel(45), cx);
    scroll.pos = 0;
    await env.advanceTimers(wait);
    for (const pos of [-14, -25, -65, -80, 0]) {
      scroll.pos = pos;
      await env.advanceTimers(16);
      assert.equal(edges.offset, 0);
    }
    await env.advanceTimers(220);
    await finishManualTravel(fixture, 96, 1);
  }
});

test("inward packets and the idle deadline clear an outward origin before another sample", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const mode of ["idle", "cross", "conflict", "expiry"]) {
    const view = {}, scroll = handle();
    const read = y => ui.scrollDistance(scroll, scroll.pos = y);
    const track = (pos, y) => {
      scroll.pos = pos;
      ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y });
    };
    if (mode === "expiry") {
      ui.resetScrollIntent(scroll);
      read(0);
      env.now += 181;
      track(0, 14);
      assert.equal(read(-14), 0);
    } else if (mode === "idle") {
      read(0);
      read(20);
      track(20, 45);
      read(0);
      env.now += 181;
      assert.equal(read(-100), 100);
    } else {
      track(20, 14);
      track(0, -14);
      track(mode === "conflict" ? 0 : -70, 14);
      assert.equal(read(-70), 70);
    }
    ui.stopScrollThumbs(view);
  }
});

for (const agent of [false, true]) {
  // Spaces: top(4)+machine(32)+12*(interGroupGap 6 + space 35)+bottom(8)+6 = 542
  // Agents: top(4)+machine(32)+(interGroupGap 6 + space 35)+12*agent(32)+bottom(8)+6 = 475
  const fullSize = agent ? 475 : 542;
  test((agent ? "Agents" : "Spaces") + " skips elastic samples in SmoothReveal until resize creates travel", async () => {
    for (const sign of [-1, 1]) for (const wait of [40, 96]) for (const viewport of [600, fullSize - 1]) {
      const fixture = await sidebarList(agent, viewport);
      const { env, edges, scroll, render, id, cx } = fixture;
      assert.equal(edges.maximum, viewport === 600 ? 0 : 1);
      assert.equal(scroll.size, fullSize);
      for (const pos of [0, -14, -25, -65, -80, 0]) {
        scroll.pos = sign * pos;
        const tree = render();
        assert.equal(edges.offset, 0, "the reveal target cannot move on a one-pixel range");
        handlers(tree, id).on_scroll_wheel(wheel(14), cx);
        await env.advanceTimers(40);
        assert.equal(edges.offset, 0);
      }
      await env.advanceTimers(240);
      if (wait === 40) {
        // A passive elastic sample can arrive on the opposite side without a packet.
        scroll.pos = sign * 14;
        render();
        assert.equal(edges.offset, 0);
        scroll.pos = 0;
      }
      scroll.viewport_size = () => ({ height: 120 });
      handlers(render(), id).on_size_change({ height: 120 }, cx);
      await env.advanceTimers(224);
      assert.ok(edges.maximum > 300);
      scroll.items.length = 0;
      await finishManualTravel(fixture, wait, sign);
    }
  });
}

for (const order of ["native", "measurement"]) {
  test("Browser absorbs a noisy initial pair with " + order + " first during active polling", async () => {
    for (const zoom of browserZooms) for (const initial of [1, -1]) for (const native of [665, 666, 667]) {
      const { env, view, cx, render } = await browserList(zoom);
      const { scroll, edges } = view;
      let tree = browserPages(env, render, 23);
      const update = (inner, extra) =>
        handlers(tree, "browser-list-content").on_size_change({ height: inner * zoom + extra }, cx);
      const swipe = () => handlers(tree, "browser-list").on_scroll_wheel(wheel(-0.25), cx);
      update(634, initial);
      scroll.size = 640;
      scroll.pos = 427;
      swipe();
      await env.advanceTimers(8);
      tree = browserPages(env, render, 24);
      if (order === "measurement") update(660, initial);
      scroll.size = native;
      scroll.pos = native - 213;
      await env.advanceTimers(8);
      if (order === "native") update(660, initial);
      let paints = 0;
      cx.notify = target => { if (!target) paints++; };
      for (let i = 0; i < 50; i++) {
        update(660, initial * [0, -1, 0, 1][i % 4]);
        assert.equal(edges.content, native, [order, zoom, initial, native, i].join(","));
        assert.equal(edges.bottom, true);
        if (i % 12 === 0) swipe();
        await env.advanceTimers(8);
        assert.equal(edges.content, native);
        assert.equal(edges.bottom, true);
      }
      assert.equal(paints, 0);
      view.close();
    }
  });
}

test("Browser preserves real measurement growth across intervening stationary polls", async () => {
  const cases = browserZooms.map(zoom => [zoom, false, [2, 4, 8]]);
  cases.push([2, true, [2, 4, 8]]);
  for (const zoom of [1.5, 2]) cases.push([zoom, true, [2, 3, 4, 5, 6, 7, 8]]);
  for (const [zoom, coalesced, steps] of cases) {
    const { env, view, cx, render } = await browserList(zoom);
    const { scroll, edges } = view;
    const tree = browserPages(env, render, 24);
    let width = 280;
    const update = extra => handlers(tree, "browser-list-content").on_size_change({ width, height: 660 * zoom + extra }, cx);
    update(0);
    scroll.size = 666;
    scroll.pos = 453;
    handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
    await env.advanceTimers(8);
    let paints = 0;
    cx.notify = target => { if (!target) paints++; };
    for (const extra of steps) {
      const inner = (660 * zoom + extra) / zoom;
      update(extra);
      assert.equal(edges.content, inner);
      await env.advanceTimers(8);
      assert.equal(edges.content, inner, "old native at " + zoom);
      width += zoom;
      update(extra);
      assert.equal(edges.content, inner, "width change at " + zoom);
      await env.advanceTimers(8);
      assert.equal(edges.content, inner);
      if (coalesced && extra !== steps.at(-1)) continue;
      scroll.size = inner + 6;
      await env.advanceTimers(8);
      assert.equal(edges.content, scroll.size);
    }
    if (coalesced) assert.equal(paints, 2);
    view.close();
  }
});

test("measurement drift stays within two physical pixels and estimates retain their own precision", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const zoom of browserZooms) {
    const edges = new ScrollEdges();
    const update = extra => edges.measure("content", 660 * zoom + extra, cx, zoom);
    update(0);
    edges.syncHandle({ content: 666, viewport: 200 });
    for (const extra of [1, 2, 1, 2]) {
      update(extra);
      assert.equal(edges.content, 666);
    }
    update(3);
    assert.equal(edges.content, (660 * zoom + 3) / zoom);
    for (const direction of [1, -1]) {
      const drift = new ScrollEdges();
      const step = extra => drift.measure("content", 660 * zoom + direction * extra, cx, zoom);
      step(0);
      drift.syncHandle({ content: 666 });
      for (const extra of [-1, 0, 1]) {
        step(extra);
        assert.equal(drift.content, 666);
      }
      step(2);
      assert.equal(drift.content, (660 * zoom + direction * 2) / zoom);
    }
  }
  const tiny = new ScrollEdges();
  tiny.measure("content", 640, cx, 1);
  tiny.syncHandle({ content: 646 });
  tiny.measure("content", 1, cx, 1);
  tiny.syncHandle({ content: 6 });
  assert.equal(tiny.measurement.accepted, 1, "a prior pad cannot turn positive content into zero");
  const edges = new ScrollEdges();
  edges.setContent(640, handle(0, 646));
  edges.setContent(666.5);
  edges.syncHandle({ content: 672 });
  edges.setContent(667);
  assert.equal(edges.content, 672);
});

test("Browser keeps folded pages short when the stale native height rounds up or down", async () => {
  for (const zoom of browserZooms) for (const [before, after] of [[218, 192], [222, 196]]) {
    for (const delta of [-2, -1, 1, 2]) {
      const { env, view, cx, render } = await browserList(zoom);
      const { scroll, edges } = view;
      let tree = browserPages(env, render, 7);
      const update = inner => handlers(tree, "browser-list-content").on_size_change({ height: inner * zoom }, cx);
      const swipe = amount => handlers(tree, "browser-list").on_scroll_wheel(wheel(amount), cx);
      update(before);
      scroll.size = before + 6;
      swipe(14);
      await env.advanceTimers(260);
      tree = browserPages(env, render, 6);
      update(after);
      handlers(tree, "browser-row-p0").on_hover(true, cx);
      handlers(render(), "browser-close-p0").on_hover(true, cx);
      const paints = cx.notifies;
      scroll.size += delta;
      swipe(-14);
      assert.equal(edges.maximum, 0, [zoom, before, delta].join(","));
      scroll.size = before + 6 - delta;
      swipe(-14);
      assert.equal(edges.maximum, 0, "rounding to the other side of the old height");
      update(after);
      await env.advanceTimers(260);
      assert.equal(edges.content, after * zoom / zoom);
      assert.equal(view.hovered, "p0");
      assert.equal(view.closeHovered, "p0");
      assert.equal(cx.notifies, paints);
      assert.equal(env.activeTimers().length, 0);
      scroll.size = after + 6;
      swipe(-14);
      assert.equal(edges.content, scroll.size);
      view.close();
    }
  }
});

test("Git Graph keeps a removed 24px commit out of the range with stale native travel", async () => {
  for (const reduceMotion of [false, true]) for (const [delta, centered] of [[0, true], [-2, true], [2, true], [-2, false], [2, false]]) {
    const env = createHostEnv({ sharedInit: { "echo.system": { reduceMotion } } });
    const { view: { part: graph }, cx } = await env.mount(mod("git"), { role: "graph" });
    const render = () => graph.list(env.colors, "mono");
    const { edges, scrollHandle } = graph;
    edges.viewport = 200;
    const count = delta ? 10 : 9;
    Object.assign(scrollHandle, handle(16, 24 * count));
    graph.base = rows(count).map(({ id, label }) => ({ hash: id, subject: label, parents: [], refs: [], time: 0 }));
    graph.build();
    render();
    assert.equal(edges.maximum, 24 * count - 200);
    edges.setOffset(16);
    let tree;
    for (let n = count - 1; n >= 8; n--) {
      graph.base = graph.base.slice(0, n);
      graph.build();
      const refresh = find(render(), "graph-refresh-" + graph.graphMotion.token);
      refresh?.handlers.on_size_change({}, cx);
      await env.advanceTimers(500);
      tree = render();
      assert.equal(edges.content, 24 * n);
    }
    scrollHandle.size = centered ? 216 : 216 + delta;
    const short = () => assert.deepEqual([edges.content, edges.maximum, edges.offset], [192, 0, 0]);
    short();
    handlers(tree, "graph-list-viewport").on_scroll_wheel(wheel(5), cx);
    short();
    if (delta) assert.equal(edges.estimate.staleCenter, 216);
    if (scrollHandle.size === 214) assert.equal(edges.estimate.pairs.has(214), false);
    await env.advanceTimers(8);
    short();
    render();
    short();
    if (!delta) scrollHandle.pos = 10;
    await env.advanceTimers(8);
    short();
    for (const size of delta ? [216 + delta, 216 - delta, 192] : [214, 218, 215, 217, 192]) {
      scrollHandle.size = size;
      await env.advanceTimers(8);
      short();
      render();
      short();
    }
    await env.advanceTimers(240);
    assert.ok(!graph._scrollThumbState?.get(graph.listId)?.timer);
    graph.close();
    assert.equal(env.activeTimers().length, 0);
  }
});

test("ScrollEdges requires movement or a short-to-overflow peek and rejects phantom padding", async () => {
  const { higUi: { ScrollEdges } } = await mountHigUi();
  for (const [initial, native, inner, expected] of [[192, 198, 176, 176], [190, 198, 192, 192], [216, 216, 192, 192],
    [194, 202, 196, 202], [192, 202, 196, 202], [198, 202, 196, 202], [199, 202, 196, 196]]) {
    const edges = new ScrollEdges();
    edges.setContent(initial, handle(0, native));
    edges.viewport = 200;
    edges.setContent(inner);
    edges.peekHandle(handle(0, native));
    assert.equal(edges.content, expected);
  }
  const edges = new ScrollEdges();
  const sync = offset => edges.syncHandle({ content: 666, viewport: 200, offset });
  edges.setContent(660, handle(0, 666));
  edges.setContent(662);
  for (const pos of [453, 453, 453.5, 454, 453.5, 453, 0]) {
    sync(pos);
    assert.equal(edges.content, 662);
  }
  edges.peekHandle(handle(0, 666));
  assert.equal(edges.content, 662);
  sync(2);
  assert.equal(edges.content, 666);
});

for (const oldTree of ["original", "short"]) {
  test("Files Select rejects the " + oldTree + " popup and trigger across growth and dismissal", async () => {
    for (const wait of [16, 2000]) for (const trigger of [false, true]) for (const duringExit of [false, true]) {
      const { chooser, choices, render, controls, env, cx, swipe } = await filesChooser({ focus() {} });
      const original = render();
      handlers(original, "files-menu-enter").on_size_change({}, cx);
      await env.advanceTimers(0);
      const tail = choices.splice(3);
      const short = render();
      handlers(short, "files-option-r2").on_hover(true, cx);
      handlers(original, "files-option-r1").on_hover(true, cx);
      assert.equal(chooser.menuIndex, 2);
      await env.advanceTimers(wait);
      choices.push(...tail);
      const live = render(), stale = oldTree === "original" ? original : short;
      const replay = () => {
        if (trigger) handlers(stale, "files-trigger").on_key_down({ key: "enter" }, cx);
        else stale.handlers.on_open_change(duringExit, cx);
      };
      swipe(live);
      handlers(live, "files-option-r5").on_hover(true, cx);
      await env.advanceTimers(8);
      if (!duringExit) replay();
      await env.advanceTimers(262);
      assert.equal(chooser.menuIndex, 5);
      controls(live).on_key_down({ key: "enter" }, cx);
      assert.ok(chooser.chooserMotion.exiting);
      await env.advanceTimers(8);
      if (duringExit) replay();
      await env.advanceTimers(500);
      assert.equal(chooser.chosen, "r5");
      assert.equal(chooser.openMenu, null);
      assert.equal(env.activeTimers().length, 0);
    }
  });
}

test("Files Select keeps the regrown popup owner through dismissal and an exit render", async () => {
  for (const trigger of [true, false]) {
    const { chooser, choices, render, controls, env, cx, swipe } = await filesChooser({ focus() {} });
    handlers(render(), "files-menu-enter").on_size_change({}, cx);
    await env.advanceTimers(0);
    const tail = choices.splice(3);
    render();
    choices.push(...tail);
    const current = render();
    controls(current).on_key_down({ key: "escape" }, cx);
    assert.ok(chooser.chooserMotion.exiting);
    const exiting = render();
    if (trigger) handlers(exiting, "files-trigger").on_key_down({ key: "space" }, cx);
    else current.handlers.on_open_change(true, cx);
    assert.equal(chooser.chooserMotion.exiting, false);
    // Cancellation retires the old generation before a new popup can paint.
    current.handlers.on_open_change(false, cx);
    assert.equal(chooser.openMenu, "files");
    const fresh = render();
    swipe(fresh);
    handlers(fresh, "files-option-r6").on_hover(true, cx);
    await env.advanceTimers(500);
    assert.equal(chooser.menuIndex, 6);
    assert.equal(chooser.openMenu, "files");
    assert.equal(env.activeTimers().length, 0);
  }
});

async function reopenBrowser(route, reduceMotion, hold = false, paintExit = false) {
  const fixture = await browserList();
  const { env, view, cx, render } = fixture;
  const panel = findLayoutNode(env.layout, "inspector");
  panel.hidden = false;
  findLayoutNode(env.layout, "inspector-body").active = "browser";
  env.store.set("echo.system", { reduceMotion });
  const writer = await env.mount(mod("chrome"), {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
  const chrome = await writer.evaluateFile("hig-ui.js");
  const first = browserPages(env, render, hold ? 24 : 6);
  if (!hold) {
    view.scroll.size = 198;
    handlers(first, "browser-list-content").on_size_change({ height: 192 }, cx);
    handlers(first, "browser-list").on_scroll_wheel(wheel(14), cx);
  }
  handlers(first, "browser-row-p0").on_hover(true, cx);
  let old = render();
  let close = handlers(old, "browser-close-p0").on_hover;
  if (hold) {
    handlers(old, "browser-list-native-scrollbar").on_mouse_down({}, cx);
    handlers(old, "browser-list").on_scroll_wheel(wheel(14), cx);
    handlers(old, "browser-row-p1").on_hover(true, cx);
    close(true, cx);
    assert.ok(view._scrollHover.timer && view._scrollButtonHover.timer);
  } else close(true, cx);
  const start = env.now;
  chrome.showInspector(null);
  chrome.schedulePanelFinish(writer.cx);
  if (paintExit) {
    assert.ok(fixture.ui.inspectorExiting());
    old = render();
    handlers(old, "browser-list").on_size_change({ height: 680 }, cx);
    handlers(old, "browser-list-content").on_size_change({ height: 600 }, cx);
    assert.equal(view.edges.viewport, 200);
    assert.equal(view.edges.lastMeasuredContent, 192);
    assert.equal(view.hovered, null);
    assert.equal(view.closeHovered, null);
    close = view.closeButton({ id: "p0" }, env.colors).handlers.on_hover;
  }
  if (route === "quick") {
    await env.advanceTimers(60);
    chrome.showInspector("browser");
  } else {
    await env.advanceTimers(reduceMotion ? 100 : 140);
    assert.equal(panel.hidden, true);
    env.run("layout.show", { id: "inspector" });
    chrome.followInspector(env.spaces[0], panel, "space-1");
  }
  await env.advanceTimers(start + (hold ? 420 : 200) - env.now);
  return { ...fixture, old, close };
}

test("Browser retains a held drag guard through wheel input without a subsequent paint", async () => {
  for (const reduced of [false, true]) {
    const { view, env } = await reopenBrowser("quick", reduced, true);
    assert.equal(view._scrollThumbState.size, 0);
    assert.equal(env.activeTimers().length, 0);
    view.close();
  }
});

for (const route of ["quick", "follow"]) {
  test("Browser ignores obsolete geometry and viewport input after " + route + " reopen", async () => {
    for (const reduced of [false, true]) for (const paintExit of [false, true]) {
      const fixture = await reopenBrowser(route, reduced, false, paintExit);
      const { old, view, env, cx, render } = fixture;
      const tree = browserPages(env, render, 24);
      const { edges, scroll } = view;
      handlers(tree, "browser-list-viewport").on_hover(true, cx);
      handlers(old, "browser-list-viewport").on_hover(false, cx);
      assert.ok(view.hoveredScrollbars.has("browser-list"));
      scroll.size = 666;
      handlers(tree, "browser-list-content").on_size_change({ height: 660 }, cx);
      handlers(tree, "browser-list").on_scroll_wheel(wheel(14), cx);
      await env.advanceTimers(8);
      assert.equal(edges.maximum, 466);
      handlers(old, "browser-list").on_scroll_wheel(wheel(-14), cx);
      assert.equal(edges.offset, 0);
      await env.advanceTimers(8);
      handlers(old, "browser-list").on_size_change({ height: 680 }, cx);
      assert.equal(edges.viewport, 200);
      handlers(old, "browser-list-content").on_size_change({ height: 192 }, cx);
      assert.equal(edges.maximum, 466);
      await finishManualTravel(fixture, 40, 1);
      assert.equal(edges.maximum, 466);
    }
  });

  test("Browser rejects pre-exit and closing row and close callbacks after " + route + " reopen", async () => {
    for (const reduced of [false, true]) for (const queued of [false, true]) for (const paintExit of [false, true]) {
      const { old, close, view, env, cx, render } = await reopenBrowser(route, reduced, false, paintExit);
      const live = browserPages(env, render, 24);
      view.scroll.size = 666;
      handlers(live, "browser-list-content").on_size_change({ height: 660 }, cx);
      if (queued) handlers(live, "browser-list").on_scroll_wheel(wheel(14), cx);
      handlers(live, "browser-row-p1").on_hover(true, cx);
      const stale = handlers(old, "browser-row-p0").on_hover;
      await env.advanceTimers(8);
      stale(true, cx);
      close(true, cx);
      await env.advanceTimers(400);
      assert.equal(view.hovered, "p1");
      assert.equal(view.closeHovered, null);
      assert.ok(find(render(), "browser-close-p1"));
      handlers(live, "browser-row-p0").on_hover(true, cx);
      handlers(render(), "browser-close-p0").on_hover(true, cx);
      close(false, cx);
      assert.equal(view.closeHovered, "p0");
      stale(false, cx);
      assert.equal(view.hovered, "p0");
      assert.ok(find(render(), "browser-close-p0"));
      view.close();
    }
  });
}

for (const surface of ["Browser", "Spaces", "Agents"]) {
  test(surface + " classifies a second outward packet before and at the first poll from zero", async () => {
    for (const sign of [1, -1]) for (const at of [4, 7, 8]) for (const hold of [false, true]) {
      for (const long of [false, true]) {
        const fixture = surface === "Browser" ? await browserList() : await sidebarList(surface === "Agents");
        const { env, cx, view, list = view, render, id = "browser-list" } = fixture;
        const swipe = handlers(render(), id).on_scroll_wheel;
        swipe(wheel(14), cx);
        list.scroll.pos = -14 * sign;
        await env.advanceTimers(at);
        swipe(wheel(11), cx);
        const bounce = long ? [-25, -65, -80, 0] : [-25, -5];
        if (hold) bounce.unshift(-14);
        for (const pos of bounce) {
          list.scroll.pos = sign * pos;
          await env.advanceTimers(40);
          assert.equal(list.edges.offset, 0, [sign, at, hold, pos].join(","));
        }
        if (long) await env.advanceTimers(220);
        await finishManualTravel(fixture, long ? 96 : 40, sign);
      }
    }
  });
}

test("sub-poll input preserves inward travel, the rebound peak and the return through zero", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) for (const sign of [1, -1]) {
    for (const mode of ["inward", "peak", "returned", "larger peak", "sampled zero"]) {
      const scroll = handle(), view = {};
      const read = pos => ui.scrollDistance(scroll, scroll.pos = sign * pos, axis);
      const packet = (y, pos) => {
        scroll.pos = sign * pos;
        ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: y, y });
      };
      if (mode === "inward") {
        packet(14, 0);
        await env.advanceTimers(3);
        packet(-20, -14);
        await env.advanceTimers(4);
        packet(-14, 6);
      } else {
        packet(-20, 0);
        await env.advanceTimers(4);
        packet(34, 20);
        const peak = mode.endsWith("peak");
        await env.advanceTimers(peak ? 3 : 2);
        if (mode === "sampled zero") read(0);
        packet(11, mode === "larger peak" ? -30 : -14);
        if (peak) {
          scroll.pos = 0;
          await env.advanceTimers(224);
          assert.equal(read(mode === "larger peak" ? -25 : -10), 0);
        } else {
          await env.advanceTimers(1);
          packet(-1, -14);
          assert.deepEqual([-14, -25, 0].map(read), [0, 0, 0]);
        }
      }
      assert.deepEqual([20, 44, 152].map(read), [20, 44, 152], mode);
      ui.stopScrollThumbs(view);
    }
  }
});

test("SmoothReveal falls back to the edge range when native content size is unavailable", async () => {
  for (const agent of [false, true]) {
    const { env, edges, list, scroll, render, targetId } = await sidebarList(agent);
    scroll.content_size = () => null;
    scroll.pos = 152;
    render();
    assert.ok(edges.maximum > 152);
    assert.equal(edges.offset, 152);
    const tree = render(4);
    assert.equal(find(tree, targetId).styles.top[0], 152);
    await env.advanceTimers(224);
    assert.equal(list.reveal.isAutoScrolling(), false);
    assert.deepEqual(scroll.items, []);
  }
});

test("Browser ignores row and close leaves from another space before repaint", async () => {
  const { env, view, cx, render } = await browserList();
  const row = handlers(render(), "browser-row-p").on_hover;
  row(true, cx);
  const close = handlers(render(), "browser-close-p").on_hover;
  close(true, cx);
  env.spaces[0].active = false;
  env.spaces.push({ id: "other", active: true, tabs: [] });
  close(false, cx);
  row(false, cx);
  env.spaces.pop();
  env.spaces[0].active = true;
  assert.ok(find(render(), "browser-close-p"));
  assert.equal(view.hovered, "p");
  assert.equal(view.closeHovered, "p");
  view.close();
});

test("Browser retains the delayed middle height across two folds and opposite rounding", async () => {
  for (const zoom of browserZooms) for (const delta of [-2, 2]) {
    for (const wait of [8, 220]) for (const repeat of [false, true]) for (const centered of [true, false]) {
      const { env, view, cx, render } = await browserList(zoom);
      const { edges, scroll } = view;
      let tree;
      const measure = h => handlers(tree, "browser-list-content").on_size_change({ height: h * zoom }, cx);
      const resize = n => {
        tree = browserPages(env, render, n);
        measure(36 + 26 * n);
      };
      const swipe = y => handlers(tree, "browser-list").on_scroll_wheel(wheel(y), cx);
      resize(8);
      scroll.size = 250;
      swipe(14);
      await env.advanceTimers(260);
      resize(7);
      resize(6);
      handlers(tree, "browser-row-p0").on_hover(true, cx);
      handlers(render(), "browser-close-p0").on_hover(true, cx);
      const paints = cx.notifies;
      const sizes = [224 + delta, 224 - delta, 198];
      if (centered) sizes.unshift(224);
      for (const size of sizes) {
        scroll.size = size;
        swipe(-14);
        if (repeat) measure(192);
        await env.advanceTimers(wait);
        if (size !== 198) assert.ok(Math.abs(edges.measurement.staleCenter - 224) < 0.01);
        assert.equal(edges.content, size === 198 ? 198 : 192 * zoom / zoom, [size, wait, repeat, zoom].join(","));
        assert.equal(edges.maximum, 0);
        assert.equal(edges.offset, 0);
        assert.equal(view.hovered, "p0");
        assert.equal(view.closeHovered, "p0");
        assert.equal(env.activeTimers().length, 0);
      }
      assert.equal(cx.notifies, paints);
      view.close();
    }
  }
});

test("Browser ignores late row and close callbacks after a page disappears", async () => {
  for (const queued of [false, true]) for (const button of [false, true]) {
    const { env, view, cx, render } = await browserList();
    const tree = browserPages(env, render, 24);
    const row = handlers(tree, "browser-row-p0").on_hover;
    row(true, cx);
    const close = handlers(render(), "browser-close-p0").on_hover;
    close(true, cx);
    assert.equal(view.closeHovered, "p0");
    const pages = env.store.get(mod("browser.pages")).spaces["space-1"].pages.slice(1);
    env.store.set(mod("browser.pages"), { spaces: { "space-1": { pages, active: "p1" } } });
    const live = render();
    assert.deepEqual([view.hovered, view.closeHovered], [null, null]);
    assert.equal(find(live, "browser-row-p0"), null);
    if (queued) handlers(live, "browser-list").on_scroll_wheel(wheel(), cx);
    handlers(live, "browser-row-p1").on_hover(true, cx);
    await env.advanceTimers(8);
    (button ? close : row)(true, cx);
    await env.advanceTimers(320);
    assert.equal(view.hovered, "p1");
    assert.equal(view.closeHovered, null);
    assert.ok(find(render(), "browser-close-p1"));
    assert.equal(env.activeTimers().length, 0);
    view.close();
  }
});

test("wheel samples distinguish unknown range from one pixel of native travel", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const axis of ["vertical", "horizontal"]) for (const known of [false, true]) {
    const view = {}, scroll = handle(0, 201);
    if (!known) scroll.content_size = () => null;
    const track = y => ui.trackScrollThumb(view, "list", scroll, cx, null, axis, false, true, { x: y, y });
    track(14);
    for (const pos of [-14, -25, -65, -80, 0]) {
      scroll.pos = pos;
      await env.advanceTimers(1);
      track(11);
    }
    await env.advanceTimers(224);
    const read = y => ui.scrollDistance(scroll, y, axis);
    if (known) assert.deepEqual([-20, -44, -152].map(read), [20, 44, 152]);
    else assert.deepEqual([-10, 20, 44, 152].map(read), [0, 20, 44, 152]);
    ui.stopScrollThumbs(view);
  }
});

test("a pending measurement can return to the known inner height before native growth", async () => {
  const { inst: { cx }, higUi: { ScrollEdges } } = await mountHigUi();
  for (const zoom of browserZooms) for (const extra of [2, 3, 4, 8]) {
    const edges = new ScrollEdges();
    const update = extra => edges.measure("content", 660 * zoom + extra, cx, zoom);
    update(0);
    edges.syncHandle({ content: 666, viewport: 200, offset: 453 });
    update(extra);
    update(extra + 0.005 * zoom);
    assert.equal(edges.measurement.pending.length, 1);
    assert.equal(edges.measurement.stale, 666);
    update(0);
    assert.equal(edges.measurement.stale, null);
    assert.equal(edges.content, 666);
    assert.equal(edges.measurement.accepted, 660);
  }
});

for (const surface of ["Browser", "Spaces", "Agents"]) {
  test(surface + " recovers after opposite packets at zero and an ambiguous rebound", async () => {
    for (const sign of [1, -1]) for (const long of [false, true]) for (const at of [7, 8, null]) {
      for (const confirmed of [false, true]) for (const repaint of [false, true]) {
        const fixture = surface === "Browser" ? await browserList() : await sidebarList(surface === "Agents");
        const { env, cx, view, list = view, render, id = "browser-list" } = fixture;
        const swipe = handlers(render(), id).on_scroll_wheel;
        const move = async (pos, ms) => {
          list.scroll.pos = sign * pos;
          await env.advanceTimers(ms);
          if (repaint) render();
        };
        if (confirmed) {
          swipe(wheel(-112), cx);
          await move(112, 16);
          swipe(wheel(112), cx);
          await move(0, 224);
        }
        swipe(wheel(-20), cx);
        await move(0, 4);
        swipe(wheel(at ? 34 : 45), cx);
        if (at) {
          await move(-14, at - 4);
          swipe(wheel(11), cx);
        }
        for (const pos of long ? [-25, -65, -80, 0] : [-25, -5]) await move(pos, 40);
        if (long) await env.advanceTimers(220);
        await finishManualTravel(fixture, long ? 96 : 40, sign);
      }
    }
  });
}

test("Browser stationary wheel packets reuse the current sample until the next poll", async () => {
  const { env, view, cx, render } = await browserList();
  const swipe = handlers(browserPages(env, render, 24), "browser-list").on_scroll_wheel;
  const reads = { content_size: 0, viewport_size: 0 };
  for (const key of Object.keys(reads)) {
    const read = view.scroll[key].bind(view.scroll);
    view.scroll[key] = () => { reads[key]++; return read(); };
  }
  swipe(wheel(), cx);
  const before = { ...reads };
  for (let i = 0; i < 50; i++) swipe(wheel(), cx);
  assert.deepEqual(reads, before);
  assert.equal(env.activeTimers().length, 1);
  assert.equal(view.liveRowIds.size, 24);
  view.close();
  assert.equal(view.liveRowIds.size, 0);
  assert.equal(env.activeTimers().length, 0);
});

test("Browser ignores retired content measurements during polling and after idle", async () => {
  for (const zoom of browserZooms) for (const reduceMotion of [false, true]) {
    for (const count of [7, 24]) for (const wait of [16, 240]) for (const late of [false, true]) {
      const { env, view, cx, render } = await browserList(zoom);
      env.store.set("echo.system", { reduceMotion });
      const { edges, scroll } = view;
      const mount = n => {
        const tree = browserPages(env, render, n);
        const size = handlers(tree, "browser-list-content").on_size_change;
        const measure = () => size({ height: (36 + n * 26) * zoom }, cx);
        scroll.size = 42 + n * 26;
        render();
        measure();
        handlers(tree, "browser-list").on_scroll_wheel(wheel(14), cx);
        return measure;
      };
      const old = mount(6);
      await env.advanceTimers(260);
      assert.equal(edges.maximum, 0);
      mount(count);
      await env.advanceTimers(wait);
      assert.equal(edges.maximum, scroll.size - 200);
      if (late) old();
      const swipe = handlers(render(), "browser-list").on_scroll_wheel;
      for (const [amount, pos] of [[-10, 10], [-14, 24]]) {
        swipe(wheel(amount), cx);
        scroll.pos = pos;
        await env.advanceTimers(40);
        assert.equal(edges.offset, pos, [zoom, count, wait, reduceMotion, late].join(","));
      }
      await env.advanceTimers(320);
      render();
      assert.deepEqual([edges.content, edges.maximum, edges.offset], [scroll.size, scroll.size - 200, 24]);
      view.close();
    }
  }
});

test("Browser content callbacks survive a repaint but expire across removal and layout reversals", async () => {
  const { env, view, cx, render } = await browserList();
  const resize = tree => handlers(tree, "browser-list-content").on_size_change;
  const first = resize(browserPages(env, render, 6));
  render();
  first({ height: 192 }, cx);
  assert.equal(view.edges.content, 192);
  const seven = resize(browserPages(env, render, 7));
  seven({ height: 218 }, cx);
  const six = resize(browserPages(env, render, 6));
  six({ height: 192 }, cx);
  seven({ height: 218 }, cx);
  first({ height: 193 }, cx);
  assert.equal(view.edges.content, 192);
  handlers(render(), "browser-pages-toggle").on_click({}, cx);
  const collapsed = render();
  resize(collapsed)({ height: 36 }, cx);
  six({ height: 192 }, cx);
  assert.equal(view.edges.content, 36);
  handlers(collapsed, "browser-pages-toggle").on_click({}, cx);
  resize(render())({ height: 192 }, cx);
  six({ height: 36 }, cx);
  assert.equal(view.edges.content, 192);
  view.close();
});

test("Browser drops a locally closed page before a replacement hover or repaint", async () => {
  for (const reduceMotion of [false, true]) for (const queued of [false, true]) {
    const { env, view, cx, render } = await browserList();
    env.store.set("echo.system", { reduceMotion });
    const tree = browserPages(env, render, 24);
    const row = handlers(tree, "browser-row-p0").on_hover;
    row(true, cx);
    const close = handlers(render(), "browser-close-p0");
    close.on_click({}, cx);
    const pages = env.store.get(mod("browser.pages")).spaces["space-1"].pages;
    assert.equal(pages.some(p => p.id === "p0"), false);
    if (queued) handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
    handlers(tree, "browser-row-p1").on_hover(true, cx);
    await env.advanceTimers(8);
    row(true, cx);
    close.on_hover(true, cx);
    await env.advanceTimers(8);
    render();
    await env.advanceTimers(320);
    assert.ok(find(render(), "browser-close-p1"));
    assert.deepEqual([view.hovered, view.closeHovered], ["p1", null]);
    assert.equal(env.activeTimers().length, 0);
    view.close();
  }
});

test("Browser rejects retained row and close enters while the Pages disclosure is closed", async () => {
  for (const reduceMotion of [false, true]) for (const queued of [false, true]) for (const button of [false, true]) {
    const { env, view, cx, render } = await browserList();
    env.store.set("echo.system", { reduceMotion });
    const tree = browserPages(env, render, 24);
    const row = handlers(tree, "browser-row-p0").on_hover;
    row(true, cx);
    const close = handlers(render(), "browser-close-p0").on_hover;
    close(true, cx);
    const enter = button ? close : row;
    const toggle = () => {
      handlers(render(), "browser-pages-toggle").on_click({}, cx);
      assert.equal(view.liveRowIds.size, 0);
      const phase = render();
      handlers(phase, "browser-pages-disclosure-phase-" + view.pagesDisclosure.serial).on_size_change({}, cx);
    };
    if (queued) {
      handlers(tree, "browser-list").on_scroll_wheel(wheel(), cx);
      enter(true, cx);
    }
    toggle();
    assert.equal(view.liveRowIds.size, 0);
    await env.advanceTimers(8);
    enter(true, cx);
    await env.advanceTimers(320);
    assert.equal(find(render(), "browser-row-p0"), null);
    assert.deepEqual([view.hovered, view.closeHovered], [null, null]);
    toggle();
    await env.advanceTimers(320);
    const open = render();
    assert.ok(find(open, "browser-row-p0"));
    assert.equal(find(open, "browser-close-p0"), null);
    assert.deepEqual([view.hovered, view.closeHovered], [null, null]);
    assert.equal(env.activeTimers().length, 0);
    view.close();
  }
});

for (const surface of ["Browser", "Spaces", "Agents"]) {
  for (const split of [false, true]) {
    test(surface + " recovers after sustained outward packets with a " + (split ? "split" : "single") + " reversal", async () => {
      for (const sign of [1, -1]) for (const cadence of split ? [8, 16] : [7, 8, 16]) {
        for (const variant of split ? ["retained", "repaint"] : ["ordinary", "equal"]) {
          const fixture = surface === "Browser" ? await browserList() : await sidebarList(surface === "Agents");
          const { env, view, list = view, cx, render, id = "browser-list" } = fixture;
          const tree = view ? browserPages(env, render, 24) : render();
          if (view) {
            view.scroll.size = 666;
            handlers(tree, "browser-list-content").on_size_change({ height: 660 }, cx);
          }
          const swipe = handlers(tree, id).on_scroll_wheel;
          const move = async (pos, ms) => {
            list.scroll.pos = sign * pos;
            await env.advanceTimers(ms);
            if (variant === "repaint") render();
          };
          swipe(wheel(split ? -20 : -1), cx);
          await move(0, 4);
          swipe(wheel(split ? 34 : 7), cx);
          if (split) {
            await move(-14, 3);
            swipe(wheel(11), cx);
            for (let pos = -25; pos >= -77; pos -= 4) {
              await move(pos, cadence);
              swipe(wheel(8), cx);
            }
            await move(-80, cadence);
            swipe(wheel(8), cx);
          } else {
            await move(-3, cadence);
            for (let pos = -6; pos >= -72; pos -= 3) {
              swipe(wheel(6), cx);
              await move(pos, cadence);
            }
          }
          const back = split ? [-70, -54, -37, -21, -10, -4, 0] : [-65, -50, -36, -21, -9, -3, 0];
          for (const pos of back) await move(pos, 16);
          await env.advanceTimers(220);
          await finishManualTravel(fixture, 96, sign, variant === "equal" ? Array(8).fill(19) : undefined);
        }
      }
    });
  }
}

test("Browser rejects a fading last row's size after the list empties and remounts", async () => {
  const { env, view, cx, render } = await browserList();
  env.store.set("echo.system", { reduceMotion: false });
  handlers(render(), "browser-row-p").on_hover(true, cx);
  handlers(render(), "browser-close-p").on_click({}, cx);
  const retired = handlers(render(), "browser-list-content").on_size_change;
  await env.advanceTimers(320);
  assert.equal(find(render(), "browser-list-content"), null);
  const before = view.edges.content;
  assert.notEqual(before, 62);
  retired({ height: 62 }, cx);
  assert.equal(view.edges.content, before);
  const live = browserPages(env, render, 7);
  handlers(live, "browser-list-content").on_size_change({ height: 218 }, cx);
  assert.equal(view.edges.content, 218);
  retired({ height: 62 }, cx);
  assert.equal(view.edges.content, 218);
  assert.equal(env.activeTimers().length, 0);
  view.close();
});

test("wheel conflicts match for 180 ms and retire at each gesture boundary", async t => {
  // Start before the idle deadline so expiry cannot mask an incorrect initial flag.
  const { env, inst: { cx, context }, higUi: ui } = await mountHigUi("echo-dark", { now: 1 });
  // Observe each axis at the boundary, before later samples can mask a missed reset.
  const writes = t.mock.method(vm.runInContext("WeakMap.prototype", context), "set");
  for (const axis of ["vertical", "horizontal"]) {
    for (const boundary of ["match", "expired", "zero", "inward", "drag", "reset", "idle", "stop", "read", "packet"]) {
      const message = axis + " " + boundary;
      const view = {}, scroll = handle();
      const read = pos => ui.scrollDistance(scroll, scroll.pos = pos, axis);
      const track = (amount, drag = false) =>
        ui.trackScrollThumb(view, "list", scroll, cx, null, axis, drag, true, { x: amount, y: amount });
      track(-1);
      const d = writes.mock.calls.find(call => call.arguments[0] === scroll).arguments[1][axis];
      assert.equal(d.conflicted, false);
      env.now += boundary === "expired" ? 181 : boundary === "match" ? 180 : 4;
      track(14);
      if (boundary === "expired") {
        assert.equal(d.conflicted, false);
        assert.deepEqual([-14, -25, -65, -80, 0, 20, 44, 152].map(read), [0, 0, 0, 0, 0, 20, 44, 152]);
      } else {
        read(0);
        assert.equal(d.conflicted, true, message);
        read(-3);
        assert.equal(d.conflicted, true, message);
        if (boundary === "zero" || boundary === "match") read(0);
        if (boundary === "inward") track(-2);
        if (boundary === "drag") track(0, true);
        if (boundary === "reset") ui.resetScrollIntent(scroll, axis);
        if (boundary === "idle") {
          await env.advanceTimers(224);
          assert.equal(env.activeTimers().length, 0);
        }
        if (boundary === "stop") ui.stopScrollThumbs(view);
        if (boundary === "read" || boundary === "packet") {
          env.now += 180;
          read(-3);
          assert.equal(d.conflicted, true);
          env.now++;
          if (boundary === "read") read(-3);
          else track(6);
        }
        assert.equal(d.conflicted, false, message);
      }
      ui.stopScrollThumbs(view);
    }
  }
});

test("an inward packet at zero can still teach direction after a conflicting outward packet", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  for (const gap of [180, 181]) for (const sign of [-1, 1]) {
    const view = {}, scroll = handle();
    const track = y => ui.trackScrollThumb(view, "list", scroll, cx, null, "vertical", false, true, { y });
    track(14);
    env.now += gap;
    track(-20);
    const read = y => ui.scrollDistance(scroll, scroll.pos = sign * y);
    assert.deepEqual([20, 44, -5].map(read), [20, 44, 0]);
    ui.stopScrollThumbs(view);
  }
});
