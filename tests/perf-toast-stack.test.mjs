import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createHostEnv, find, findAll, plain } from "./e2e/harness.mjs";

const MOD = "echo-toast";
const SESSION = MOD + ".session", QUEUE = MOD + ".queue", STACK = MOD + ".stack";
const SYSTEM = "echo.system";
const click = (toast, id) => find(toast.render(), id).handlers.on_click({}, toast.cx);
const hover = (toast, over) => find(toast.render(), "notification-scroll-viewport").handlers.on_hover(over, toast.cx);
const card = (toast, order = 1) => find(toast.render(), `notification-card-${order}`).handlers;
const success = args => ({ level: "success", action: { name: "agent.focus", args } });
// Exclude only the position check owned by each mounted window. Leaked timers still count.
function timeouts(env) {
  const positions = new Set([...env.mountedByOverlay.values()].map(m => m.view.positionTimer));
  return env.activeTimers().filter(timer => !positions.has(timer));
}
const repeated = (n, props = { timeout: 0 }) => Array(n).fill(props);

async function stack(cards, options = {}, expand = cards.length >= 5) {
  const env = createHostEnv({ ...options, sharedInit: { [SESSION]: "test", ...options.sharedInit } });
  let seq = 0;
  const post = props => env.mount(MOD, { overlay: `host-${++seq}`, title: `Card ${seq}`, ...props });
  const latest = async () => {
    const { id, props } = env.overlays.at(-1);
    const toast = await env.mount(MOD, { ...props, overlay: id });
    await toast.pumpLayout();
    return toast;
  };
  for (const props of cards) await post(props);
  if (expand) click(await latest(), "notification-pile-badge");
  const writes = [];
  env.store.set = function (key, value) {
    writes.push(key);
    return Map.prototype.set.call(this, key, value);
  };
  const toast = await latest();
  return { env, toast, post, latest, writes };
}

function countReads(env) {
  const reads = {};
  for (const key of ["agents", "panes", "terminals", "spaces", "focused"]) {
    let value = env[key];
    Object.defineProperty(env, key, {
      get() { reads[key]++; return value; },
      set(next) { value = next; },
    });
  }
  const get = env.store.get.bind(env.store);
  env.store.get = key => {
    if (key === SYSTEM) reads.system++;
    if (key === QUEUE) reads.queue++;
    return get(key);
  };
  return toast => {
    Object.assign(reads, { agents: 0, panes: 0, terminals: 0, spaces: 0, focused: 0, system: 0, queue: 0 });
    return { tree: toast.render(), reads: { ...reads } };
  };
}

function fire(toast, handler, event, notifies) {
  const before = toast.cx.notifies;
  handler(event, toast.cx);
  assert.equal(toast.cx.notifies - before, notifies, JSON.stringify(event));
}

// Test in logical points at 2x zoom.
const point = (dx, pressed_button = "left") => ({ position: { x: 2 * (100 + dx) }, pressed_button });
const outside = dx => ({ ...point(dx, null), local_position: { x: 10, y: -1 }, bounds: { width: 340, height: 60 } });
const zoom = { settings: { zoom: 2 } };

function idle(toast) {
  const h = toast.render().handlers;
  assert.equal(h.on_window_mouse_move, undefined);
  assert.equal(typeof h["on_window_mouse_up:left"], "function");
  return h.on_window_mouse_up;
}

for (const [mode, n] of [["stackPanel", 3], ["expandedStack", 7]]) {
  test(`${mode} arms moves only while pressed, coalesces rendered offsets and cancels a lost release`, async () => {
    const { toast, env } = await stack(repeated(n, { timeout: 4000 }), zoom);
    assert.ok(toast.props[mode]);
    const down = card(toast).on_mouse_down;
    fire(toast, down, point(NaN), 0);
    const up = idle(toast);
    fire(toast, down, point(0), 1);
    const move = toast.render().handlers.on_window_mouse_move;
    fire(toast, move, point(NaN), 0);
    fire(toast, move, point(5.99), 0);
    assert.equal(timeouts(env).length, n);
    fire(toast, move, point(6), 1);
    assert.equal(timeouts(env).length, 0);
    fire(toast, move, point(6.49), 0);
    assert.equal(toast.view.cardSwipe.dx, 6);
    fire(toast, move, point(6.5), 1);
    assert.equal(find(toast.render(), "notification-swipe-surface-1").styles.left[0], 6.5);
    fire(toast, up, point(1), 1);
    idle(toast);
    assert.equal(toast.view.suppressCardClick, 1);
    assert.equal(timeouts(env).length, n);

    fire(toast, down, point(0), 1);
    fire(toast, move, point(-6), 1);
    assert.ok(Math.abs(toast.view.cardSwipe.dx + 18 * (1 - 18 / 21.3)) < 1e-9);
    fire(toast, move, point(-7), 0); // A full point of raw motion moves the rubber band less than half a point.
    hover(toast, true);
    card(toast).on_hover(true, toast.cx);
    find(toast.render(), "notification-dismiss-1").handlers.on_hover(true, toast.cx);
    fire(toast, move, outside(120), 1);
    idle(toast);
    assert.equal(toast.view.panelHovered, false);
    assert.equal(toast.view.hoveredCard, null);
    assert.equal(toast.view.dismissHoveredCard, null);
    assert.equal(toast.view.suppressCardClick, 1);
    assert.equal(timeouts(env).length, n);
    fire(toast, up, point(120), 0);
    fire(toast, down, point(0), 1);
    fire(toast, move, point(120, "right"), 1);
    idle(toast);
    assert.equal(toast.view.suppressCardClick, null);
    assert.equal(toast.view.exitingCards.size, 0);
  });

  test(`${mode} uses a same-frame release for suppression, outside hover cleanup and swipe-out`, async () => {
    const { toast, env } = await stack(repeated(n, success({ terminal: "other" })), zoom);
    hover(toast, true);
    const h = card(toast);
    h.on_hover(true, toast.cx);
    find(toast.render(), "notification-dismiss-1").handlers.on_hover(true, toast.cx);
    const up = idle(toast);
    for (const dx of [6, -6, 89.99, 90]) {
      fire(toast, h.on_mouse_down, point(0), 1);
      fire(toast, up, dx === 90 ? outside(dx) : point(dx), 1);
      idle(toast);
      assert.equal(toast.view.panelHovered, dx !== 90);
      assert.equal(toast.view.suppressCardClick, 1);
      h.on_click({}, toast.cx);
      assert.equal(toast.view.suppressCardClick, null);
      assert.deepEqual(env.ran, []);
      assert.equal(toast.view.exitingCards.size, dx === 90 ? 1 : 0);
    }
    assert.equal(toast.view.hoveredCard, null);
    assert.equal(toast.view.dismissHoveredCard, null);
    assert.ok(toast.view.exitingCards.get(1).swipedOut);
    await env.advanceTimers(159);
    assert.equal(toast.view.exitingCards.get(1).phase, "fade");
    await env.advanceTimers(1);
    assert.equal(toast.view.exitingCards.get(1).phase, "collapse");
    await env.advanceTimers(220);
    assert.equal(toast.view.exitingCards.size, 0);
  });
}

test("outside release, non-left cancellation and swipe-out clear scrollbar hover without a hover-leave", async () => {
  const { toast, env } = await stack(repeated(9), zoom);
  for (const end of ["inside", "outside", "cancel", "swipe-out"]) {
    hover(toast, true);
    card(toast).on_mouse_down(point(0), toast.cx);
    const frame = toast.render();
    assert.ok(find(frame, "notification-scroll-pill-scrollbar"));
    const event = outside(end === "swipe-out" || end === "cancel" ? 90 : 0);
    if (end === "inside") event.local_position.y = 20;
    if (end === "cancel") event.pressed_button = "right";
    const handler = end === "cancel" ? frame.handlers.on_window_mouse_move : frame.handlers.on_window_mouse_up;
    fire(toast, handler, event, 1);
    assert.equal(toast.view.exitingCards.size, end === "swipe-out" ? 1 : 0);
    assert.equal(toast.view.hoveredScrollbars.has("notification-scroll"), end === "inside", end);
    assert.equal(Boolean(find(toast.render(), "notification-scroll-pill-scrollbar")), end === "inside", end);
    await env.advanceTimers(600);
    assert.equal(Boolean(find(toast.render(), "notification-scroll-pill-scrollbar")), end === "inside", end);
  }
});

test("release position overrides motion, with the last raw sample as fallback even when coalesced", async () => {
  const { toast } = await stack(repeated(3), zoom);
  const down = card(toast).on_mouse_down, up = idle(toast);
  fire(toast, down, point(0), 1);
  const move = toast.render().handlers.on_window_mouse_move;
  fire(toast, move, point(100), 1);
  fire(toast, up, point(89), 1);
  assert.equal(toast.view.exitingCards.size, 0);
  fire(toast, down, point(0), 1);
  fire(toast, move, point(89.75), 1);
  fire(toast, move, point(90), 0);
  fire(toast, up, {}, 1);
  assert.equal(toast.view.exitingCards.get(1)?.swipedOut, true);
});

test("a short press detaches moves, runs the action once and dismisses normally", async () => {
  const { toast, env } = await stack(repeated(2, success({ terminal: "other" })), zoom);
  const h = card(toast), up = idle(toast);
  fire(toast, h.on_mouse_down, point(0), 1);
  assert.equal(typeof toast.render().handlers.on_window_mouse_move, "function");
  fire(toast, up, point(5.99), 1);
  idle(toast);
  h.on_click({}, toast.cx);
  assert.deepEqual(env.ran, [["agent.focus", { terminal: "other" }]]);
  assert.equal(toast.view.exitingCards.get(1).swipedOut, false);
});

const program = icon => ({ key: icon, icon, agent: true });
const icons = node => findAll(node, el => el.kind === "image").map(el => el.icon);

test("direct pane and terminal actions use the first matching pane ID and first live terminal", async () => {
  const { env, toast } = await stack([
    { level: "success", action: { name: "pane.focus", args: { pane: "same" } } },
    success({ terminal: "T" }),
  ], {
    focused: null,
    panes: [{ pane: "same", terminal: "T" }, { pane: "same", terminal: "other", program: program("wrong-pane") }],
    terminals: [
      { address: "T", state: "finished", program: program("stale") },
      { address: "T", state: "live", program: program("first-live") },
      { address: "T", state: "live", program: program("last-live") },
    ],
  });
  env.focused = { terminal: "T" };
  const tree = toast.render();
  assert.deepEqual(icons(find(tree, "notification-card-1")), ["first-live"]);
  assert.deepEqual(icons(find(tree, "notification-card-2")), ["first-live"]);
  assert.ok(find(tree, "notification-refresh-visited-1-2"));
});

test("icons, status and pile buttons share one direct material calculation per render", async t => {
  // Count only calls from Toast in the harness VM, excluding glassSurface and crystalPill internals.
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const source = read(file, ...args);
    return file.endsWith(`/${MOD}/main.js`)
      ? source.replace(/\bglassMaterial\s*\(/g, "(globalThis.materialCalls++, glassMaterial)(")
      : source;
  });
  const cards = [...repeated(7), { level: "error", icon: "example.svg", timeout: 0 }];
  for (const expand of [false, true]) {
    const { toast } = await stack(cards, {}, expand);
    toast.context.materialCalls = 0;
    const tree = toast.render();
    assert.ok(find(tree, "notification-status-badge"));
    assert.ok(find(tree, expand ? "notification-show-less" : "notification-pile-badge"));
    assert.equal(toast.context.materialCalls, 1);
  }
});

test("40 mixed cards share one lazy host snapshot per frame without changing icon or visit priority", async () => {
  const options = {
    focused: null,
    agents: [{ address: "A", program: program("first-agent") }, { address: "A", program: program("last-agent") }],
    panes: [
      { pane: "x", terminal: "X", tab: "alpha", program: program("first-pane") },
      { pane: "x2", terminal: "X", tab: "beta", program: program("second-pane") },
      { pane: "a", terminal: "A", tab: "alpha", focused: true },
      { pane: "b", terminal: "B", tab: "beta", focused: true, program: program("pane-b") },
      { pane: "g", terminal: "G", tab: "gamma", status: "idle", program: program("pane-g") },
      { pane: "solo", program: program("solo") },
    ],
    terminals: [
      { address: "B", state: "finished", program: program("stale") },
      { address: "B", state: "live", program: program("first-live") },
      { address: "B", state: "live", program: program("last-live") },
      { address: "gone", state: "finished", program: program("stale") },
    ],
    spaces: [
      { id: "far", index: 7, tabs: [{ id: "ignored" }, { id: "gamma", active: true }] },
      { id: "home", index: 1, active: true, tabs: [{ id: "alpha", index: 7, active: true }, { id: "beta", index: 1 }] },
    ],
  };
  // Explicit indices beat array position. Missing indices fall back to one-based position.
  const cases = [
    ["agent.focus", { terminal: "X" }, "first-pane", false],
    ["agent.focus", { terminal: "A" }, "first-agent", false],
    ["agent.focus", { terminal: "B" }, "pane-b", true],
    ["agent.focus", { terminal: "shown" }, "icons/codex.svg", true],
    ["agent.focus", { terminal: "gone" }, "icons/codex.svg", false],
    ["pane.focus", { pane: "b" }, "first-live", true],
    ["pane.focus", { pane: "a" }, "first-agent", false],
    ["pane.focus", { pane: "solo" }, "solo", false],
    ["tab.select", { id: "alpha", index: 1 }, "last-agent", false],
    ["tab.select", { id: "beta" }, "last-live", true],
    ["tab.select", { index: 7 }, "last-agent", false],
    ["tab.select", { index: 1 }, "last-live", true],
    ["tab.select", { index: 2 }, "last-live", true],
    ["tab.select", { index: 0 }, "icons/codex.svg", false],
    ["space.select", { id: "home" }, "last-agent", true],
    ["space.select", { id: "far", index: 1 }, "pane-g", false],
    ["space.select", { index: 7 }, "pane-g", false],
    ["space.select", { index: 1 }, "last-agent", true],
    ["space.select", { index: 2 }, "last-agent", true],
    ["space.select", { index: 1.5 }, "icons/codex.svg", false],
  ];
  const rows = [...cases, ...cases];
  const { env, toast } = await stack(rows.map(([name, args]) => ({
    level: "success", title: "Codex done", action: { name, args },
  })), options);
  const render = countReads(env);
  const empty = render(toast);
  assert.equal(empty.reads.focused, 1, "cache null focus too");
  assert.equal(empty.reads.system, 5 + rows.length, "one internal crystalPill boost read per sculpted glyph");
  assert.equal(findAll(empty.tree, el => el.elementId?.startsWith("notification-refresh-visited")).length, 0);
  env.focused = { space: "home", tab: "beta", pane: "b", terminal: "B", agent: "A", shown: "shown" };
  env.store.set(SYSTEM, { increaseContrast: true });
  hover(toast, true);
  const { tree, reads } = render(toast);
  assert.deepEqual(reads, { agents: 1, panes: 1, terminals: 1, spaces: 1, focused: 1, system: 3, queue: 1 });
  assert.ok(find(tree, "notification-scroll-pill-scrollbar"));
  const visited = rows.flatMap((row, i) => row[3] ? [i + 1] : []);
  assert.ok(find(tree, `notification-refresh-visited-${visited.join("-")}`));
  for (const [i, [, , icon]] of rows.entries()) {
    assert.deepEqual(icons(find(tree, `notification-card-${i + 1}`)), [icon], `row ${i + 1}`);
    assert.deepEqual(plain(find(tree, `notification-item-${i + 1}`).springs.height), { response: 0, damping: 0.92 });
    const springs = find(tree, `notification-swipe-surface-${i + 1}`).springs;
    for (const prop of ["left", "top", "width"]) assert.deepEqual(plain(springs[prop]), { response: 340, damping: 0.84 });
  }
  assert.equal(find(tree, "notification-stack-actions").springs.top?.response, 340);
  env.agents[0].program = program("changed");
  env.focused = { tab: "alpha" };
  const next = render(toast);
  assert.deepEqual(next.reads, reads);
  assert.deepEqual(icons(find(next.tree, "notification-card-2")), ["changed"]);
  assert.ok(find(next.tree, "notification-refresh-visited-9-11-29-31"));
});

test("an untargeted stack skips host lookups and keeps motion reads constant with and without the thumb", async () => {
  const { env, toast } = await stack(repeated(40));
  const render = countReads(env);
  const idle = render(toast);
  assert.deepEqual(idle.reads, { agents: 0, panes: 0, terminals: 0, spaces: 0, focused: 0, system: 5, queue: 1 });
  hover(toast, true);
  const active = render(toast);
  assert.ok(find(active.tree, "notification-scroll-pill-scrollbar"));
  assert.deepEqual(active.reads, idle.reads);
  env.store.set(SYSTEM, { reduceMotion: true });
  const reduced = render(toast);
  assert.deepEqual(reduced.reads, idle.reads);
  assert.deepEqual(find(reduced.tree, "notification-item-1").springs, {});
  assert.equal(find(reduced.tree, "notification-swipe-surface-1").transitions.left.duration, 0);
});

test("the pile inspects each queued visit once, shares its snapshot with the top card and rechecks focus at dismissal", async () => {
  const { env, toast } = await stack(repeated(5, success({ terminal: "T" })), {
    focused: null, panes: [{ pane: "p", terminal: "T" }], sharedInit: { [SYSTEM]: { increaseContrast: true } },
  }, false);
  let checks = 0;
  for (const item of env.store.get(QUEUE).parked) {
    Object.defineProperty(item, "watchVisit", { get() { checks++; return true; } });
  }
  env.focused = { pane: "p" };
  const { tree, reads } = countReads(env)(toast);
  assert.deepEqual(reads, { agents: 1, panes: 1, terminals: 1, spaces: 0, focused: 1, system: 6, queue: 1 });
  assert.equal(checks, 4);
  assert.ok(find(tree, "notification-refresh-visited-1-2-3-4"));
  assert.deepEqual(plain(find(tree, "notification-swipe-surface").springs.left), { response: 200, damping: 0.82 });
  env.focused = null;
  find(tree, "notification-refresh-visited").handlers.on_size_change({}, toast.cx);
  await env.advanceTimers(0);
  assert.ok(!toast.view.motion.exiting);
});

test("streaming and dismissing in a retained popup only write the queue until the window actually moves", async () => {
  const { env, toast, post, latest, writes } = await stack(repeated(8));
  const panel = env.store.get(STACK)[0];
  await post({ timeout: 0 });
  await toast.pumpLayout();
  assert.deepEqual(writes, [QUEUE]);
  click(toast, "notification-dismiss-2");
  await env.advanceTimers(320);
  assert.deepEqual(writes, [QUEUE, QUEUE, QUEUE]);
  assert.equal(env.store.get(QUEUE).expanded.length, 8);
  assert.equal(env.store.get(STACK)[0].id, panel.id);
  env.viewport.width += 10;
  await post({ timeout: 0 });
  assert.deepEqual(writes.slice(-2), [QUEUE, STACK]);
  assert.equal(env.store.get(STACK)[0].at.x, panel.at.x + 10);
  assert.ok(!toast.isClosed);
  await latest();
  assert.ok(toast.isClosed);
});

test("stackPanel publishes bottom-to-top heights, oldest first, even when the total stays fixed", async () => {
  const { env, post, latest, writes } = await stack(repeated(1), { ...zoom, viewport: { height: 344 } });
  const banner = await post({ fitHeight: true, timeout: 0 });
  find(banner.render(), "notification-card").handlers.on_size_change({ height: 140 }, banner.cx);
  const toast = await latest();
  const entry = () => env.store.get(STACK)[0];
  assert.ok(entry().stackPanel);
  assert.deepEqual(plain(entry().cardHeights), [60, 70]);
  assert.equal(entry().height, 60 + 10 + 70);
  const rows = find(toast.render(), "notification-scroll-list").childrenList;
  assert.deepEqual(rows.map(row => [row.elementId, row.styles.h[0]]),
    [["notification-item-2", 80], ["notification-item-1", 70]], "render order is top-to-bottom with 10 pt slots for gaps");

  writes.length = 0;
  await post({ timeout: 0 }); // Queued until the oldest capsule leaves.
  assert.deepEqual(writes, [QUEUE]);
  toast.view.pruneVisited([1]);
  assert.equal(entry().id, toast.props.overlay);
  assert.deepEqual(plain(entry().cardHeights), [70, 60]);
  assert.deepEqual(writes, [QUEUE, QUEUE, STACK]);
});

test("collapsed piles publish the badge above the visible card until expanded", async () => {
  const { env, toast } = await stack(repeated(5), {}, false);
  const pile = env.store.get(STACK)[0];
  assert.ok(pile.peek > 0);
  assert.equal(pile.pileBadge, true);
  const badge = find(toast.render(), "notification-pile-badge");
  assert.deepEqual([badge.styles.top, badge.styles.right, badge.styles.h], [[-11], [26], [20]]);
  click(toast, "notification-pile-badge");
  assert.ok(!env.store.get(STACK)[0].pileBadge);
});

test("a pile with no room for peek clears the badge on the retained card", async () => {
  const { env, toast, writes } = await stack(repeated(5), { viewport: { height: 92 } }, false);
  const entry = () => env.store.get(STACK)[0];
  assert.equal(entry().peek, 0);
  assert.equal(entry().pileBadge, true);
  writes.length = 0;
  toast.view.pruneVisited([1]);
  assert.equal(entry().id, toast.props.overlay);
  assert.equal(entry().pileBadge, false);
  assert.deepEqual(writes, [QUEUE, STACK]);
});

test("retaining a short stack skips redundant writes but drops stale sessions and publishes replacement IDs", async () => {
  const { env, toast, writes, post, latest } = await stack(repeated(2), { viewport: { height: 170 } });
  await post({ timeout: 0 });
  assert.deepEqual(writes, [QUEUE]);
  assert.equal(env.store.get(QUEUE).items.length, 1);
  env.store.get(STACK).push({ session: "old", id: "old" });
  await post({ timeout: 0 });
  assert.deepEqual(writes, [QUEUE, QUEUE, STACK]);
  assert.equal(env.store.get(STACK).length, 1);
  click(toast, "notification-dismiss-1");
  await env.advanceTimers(320);
  assert.ok(!toast.isClosed);
  assert.equal(env.store.get(STACK)[0].height, 130);
  assert.notEqual(env.store.get(STACK)[0].id, toast.props.overlay);
  await latest();
  assert.ok(toast.isClosed);
});

test("unchanged coordinates alone cannot hide a change in window state", async () => {
  const { env, toast, writes } = await stack(repeated(1));
  const get = env.store.get.bind(env.store);
  const entry = get(STACK)[0];
  // Supply a fresh item to allToasts, then let layout compare against the published window.
  let next;
  env.store.get = key => {
    if (key !== STACK || !next) return get(key);
    const item = next;
    next = null;
    return [item];
  };
  for (const patch of [{}, { paused: true }, { remainingMs: 123 }, { deadline: 456 }, { watchVisit: true }, { props: { ...entry.props } }]) {
    const before = get(STACK)[0];
    next = { ...before, at: { ...before.at }, ...patch };
    writes.length = 0;
    toast.view.pruneVisited([99]);
    assert.deepEqual(writes, Object.keys(patch).length ? [STACK] : []);
  }
});

test("persistent cards keep timer records but never publish hover or Show less bookkeeping", async () => {
  const { env, toast, writes } = await stack([...repeated(4), ...repeated(4, { level: "success", timeout: 500 })]);
  assert.deepEqual(writes, []);
  assert.equal(toast.view.cardTimers.size, 8);
  for (const rec of toast.view.cardTimers.values()) {
    assert.deepEqual(plain(rec), { timer: null, deadline: null, remainingMs: 0, shortTimeout: false });
  }
  assert.equal(findAll(toast.render(), el => el.elementId?.startsWith("notification-refresh-cards")).length, 0);
  hover(toast, true);
  hover(toast, false);
  assert.equal(toast.view.cardTimers.size, 8);
  assert.deepEqual(timeouts(env), []);
  click(toast, "notification-show-less");
  assert.deepEqual(writes, []);
  await env.advanceTimers(180);
  assert.ok(toast.isClosed);
  assert.equal(writes.filter(key => key === QUEUE).length, 1, "only the actual layout change replaces the queue");
  assert.equal(env.store.get(QUEUE).parked.length, 7);
});

test("mixed timers pause once, apply the resume floor and preserve exact remaining time through Show less", async () => {
  const { env, toast, writes } = await stack([{ timeout: 3000 }, { timeout: 900 }, ...repeated(5)]);
  assert.deepEqual(writes, [QUEUE]);
  const items = () => plain(env.store.get(QUEUE).expanded);
  const persistent = items().slice(2);
  await env.advanceTimers(300);
  hover(toast, true);
  assert.deepEqual(timeouts(env), []);
  assert.deepEqual(items().slice(0, 2).map(i => [i.paused, i.deadline, i.remainingMs]), [[true, null, 2600], [true, null, 800]]);
  assert.deepEqual(items().slice(2), persistent);
  await env.advanceTimers(1200);
  hover(toast, false);
  assert.deepEqual(timeouts(env).map(t => t.ms), [2600, 800]);
  assert.deepEqual(items().slice(0, 2).map(i => [i.paused, i.deadline - env.now]), [[false, 2600], [false, 800]]);
  await env.advanceTimers(100);
  click(toast, "notification-show-less");
  assert.deepEqual(writes, [QUEUE, QUEUE, QUEUE, QUEUE]);
  assert.deepEqual(items().slice(2), persistent);
  assert.deepEqual(items().slice(0, 2).map(i => [i.deadline, i.remainingMs]), [[null, 2500], [null, 700]]);
  await env.advanceTimers(180);
  assert.deepEqual(plain(env.store.get(QUEUE).parked).slice(0, 2).map(i => i.remainingMs), [2500, 700]);
  assert.deepEqual(timeouts(env), []);
});

test("a persistent entry with a stale pause or deadline is repaired exactly once", async () => {
  const { env, toast, writes } = await stack(repeated(3));
  hover(toast, true);
  env.store.get(QUEUE).stacked[0].paused = true;
  env.store.get(QUEUE).stacked[1].deadline = env.now + 500;
  hover(toast, false);
  assert.deepEqual(writes, [QUEUE]);
  assert.equal(env.store.get(QUEUE).stacked[0].paused, false);
  assert.equal(env.store.get(QUEUE).stacked[1].deadline, null);
  assert.deepEqual(timeouts(env), []);
  hover(toast, true);
  hover(toast, false);
  assert.deepEqual(writes, [QUEUE]);
});

const target = success({ terminal: "target" });
async function visitThree(cards, reduced = false) {
  const result = await stack(cards, { sharedInit: { [SYSTEM]: { reduceMotion: reduced } } });
  const { toast, env, writes } = result;
  const before = toast.cx.notifies;
  env.focused = { terminal: "target" };
  await toast.pumpLayout();
  assert.deepEqual(writes, [QUEUE]);
  assert.equal(toast.cx.notifies - before, 1);
  const orders = cards.flatMap((item, i) => item === target ? [i + 1] : []);
  assert.deepEqual(plain(toast.view.currentItems()).filter(i => i.exiting).map(i => i.order), orders);
  assert.deepEqual([...toast.view.exitingCards.keys()], orders);
  assert.deepEqual(timeouts(env).map(t => t.ms), [100, 100, 100]);
  return result;
}

test("three visits share one update, then the newest card leaves while its stack siblings reflow", async () => {
  const { env, toast, latest } = await visitThree([target, { timeout: 0 }, target, target]);
  await env.advanceTimers(99);
  assert.deepEqual([...toast.view.exitingCards.values()].map(r => r.phase), ["fade", "fade", "fade"]);
  await env.advanceTimers(1);
  assert.deepEqual(plain(toast.view.currentItems()).map(i => i.order), [1, 2, 3]);
  assert.deepEqual([...toast.view.exitingCards.values()].map(r => r.phase), ["collapse", "collapse"]);
  assert.equal(find(toast.render(), "notification-item-1").styles.h[0], 0);
  await env.advanceTimers(219);
  assert.ok(!toast.isClosed);
  await env.advanceTimers(1);
  assert.ok(!toast.isClosed);
  assert.deepEqual(plain(env.store.get(STACK)).map(i => i.order), [2]);
  assert.equal(env.store.get(QUEUE), null);
  assert.deepEqual(timeouts(env), []);
  await latest();
  assert.ok(toast.isClosed);
});

test("no survivors or Reduce Motion skip reflow after the batch fade", async () => {
  for (const reduced of [false, true]) {
    const { env, toast, latest } = await visitThree([...repeated(3, target), ...repeated(reduced ? 1 : 0)], reduced);
    await env.advanceTimers(100);
    if (reduced) {
      assert.ok(!toast.isClosed);
      await latest();
    }
    assert.ok(toast.isClosed);
    assert.equal(env.activeOverlays.size, reduced ? 1 : 0);
    assert.deepEqual(timeouts(env), []);
  }
});

test("expanded visits collapse even the newest slot and compact without reopening the popup", async () => {
  const { env, toast, writes } = await visitThree([...repeated(5), ...repeated(3, target)]);
  await env.advanceTimers(100);
  assert.deepEqual([...toast.view.exitingCards.values()].map(r => r.phase), ["collapse", "collapse", "collapse"]);
  await env.advanceTimers(220);
  assert.equal(toast.view.exitingCards.size, 0);
  assert.deepEqual(plain(toast.view.currentItems()).map(i => i.order), [1, 2, 3, 4, 5]);
  assert.ok(!toast.isClosed);
  assert.ok(!writes.includes(STACK));
  assert.deepEqual(timeouts(env), []);
});

test("Clear mid-press detaches the move listener on the first exit frame", async () => {
  const { toast, env } = await stack([target, ...repeated(7)]);
  card(toast).on_mouse_down(point(0), toast.cx);
  const frame = toast.render();
  assert.equal(typeof frame.handlers.on_window_mouse_move, "function");
  find(frame, "notification-clear-all").handlers.on_click({}, toast.cx);
  assert.equal(toast.view.cardSwipe, null);
  idle(toast);
  frame.handlers.on_window_mouse_up(point(90), toast.cx);
  find(frame, "notification-card-1").handlers.on_click({}, toast.cx);
  assert.deepEqual(env.ran, []);
  await env.advanceTimers(100);
  assert.ok(toast.isClosed);
  assert.deepEqual(timeouts(env), []);
});

test("Show less before a queued visit starts prevents a late batch from touching the collapsing panel", async () => {
  const { env, toast, writes } = await stack([target, target, ...repeated(6)]);
  env.focused = { terminal: "target" };
  const frame = toast.render();
  find(frame, "notification-refresh-visited-1-2").handlers.on_size_change({}, toast.cx);
  find(frame, "notification-show-less").handlers.on_click({}, toast.cx);
  const before = toast.cx.notifies;
  await env.advanceTimers(0);
  assert.equal(toast.cx.notifies, before);
  assert.deepEqual(writes, []);
  assert.equal(toast.view.exitingCards.size, 0);
  assert.deepEqual(timeouts(env).map(t => t.ms), [180]);
  await env.advanceTimers(180);
  assert.ok(toast.isClosed);
  assert.equal(env.store.get(QUEUE).parked.length, 7);
  assert.deepEqual(env.activeTimers(), []);
});

test("close, Clear and Show less cancel outstanding visit timers", async () => {
  for (const action of ["close", "notification-clear-all", "notification-show-less"]) {
    const { env, toast, writes } = await visitThree([...repeated(5), ...repeated(3, target)]);
    if (action !== "close") await env.advanceTimers(100);
    const timers = timeouts(env);
    if (action === "close") env.closeOverlay(toast.props.overlay);
    else click(toast, action);
    assert.ok(timers.every(t => t.cancelled), action);
    await env.advanceTimers(180);
    assert.ok(toast.isClosed);
    writes.length = 0;
    await env.advanceTimers(500);
    assert.deepEqual(writes, []);
    assert.deepEqual(env.activeTimers(), []);
  }
});

test("short timeouts and reduced-motion swipes finish immediately, with no deferred fade", async () => {
  const { env, toast, latest } = await stack([{ timeout: 60 }, ...repeated(5)], { ...zoom, sharedInit: { [SYSTEM]: { reduceMotion: true } } });
  await env.advanceTimers(60);
  assert.equal(find(toast.render(), "notification-card-1"), null);
  assert.deepEqual(timeouts(env), []);
  const up = idle(toast);
  card(toast, 2).on_mouse_down(point(0), toast.cx);
  up(point(90), toast.cx);
  assert.ok(!toast.isClosed);
  await latest();
  assert.ok(toast.isClosed);
  assert.deepEqual(timeouts(env), []);
});

const sharedTab = {
  ...zoom, focused: null, panes: [
    { pane: "one", terminal: "target", tab: "shared" },
    { pane: "two", terminal: "neighbor", tab: "shared" },
  ],
};

for (const [mode, n] of [["stackPanel", 3], ["expandedStack", 8]]) {
  for (const drag of [false, true]) {
    test(`a visit during a ${drag ? "drag" : "press"} in ${mode} blocks stale clicks and repeated fades`, async () => {
      const { env, toast, writes } = await stack([target, target, ...repeated(n - 2)], sharedTab);
      assert.ok(toast.props[mode]);
      card(toast).on_mouse_down(point(0), toast.cx);
      if (drag) fire(toast, toast.render().handlers.on_window_mouse_move, point(8), 1);
      env.focused = { pane: "one", terminal: "neighbor", tab: "shared" };
      const frame = toast.render();
      const prime = find(frame, "notification-refresh-visited-1-2").handlers.on_size_change;
      prime({}, toast.cx);
      prime({}, toast.cx);
      const before = toast.cx.notifies;
      await env.advanceTimers(0);
      assert.equal(toast.view.cardSwipe, null);
      assert.deepEqual([...toast.view.exitingCards.keys()], [1, 2]);
      // The host can still deliver both events to the last frame before the redraw.
      let dismissals = 0;
      toast.view.dismissCard = () => { dismissals++; };
      frame.handlers.on_window_mouse_up(point(8, null), toast.cx);
      find(frame, "notification-card-1").handlers.on_click({}, toast.cx);
      assert.deepEqual(env.ran, []);
      assert.equal(dismissals, 0);
      assert.equal(env.focused.terminal, "neighbor");
      idle(toast);
      assert.deepEqual(writes, [QUEUE]);
      assert.equal(toast.cx.notifies - before, 1);
      assert.deepEqual(timeouts(env).map(t => t.ms), [100, 100]);
    });
  }
}

async function interruptHoveredCard(drag) {
  const result = await stack([...repeated(6, { timeout: 3000 }), target, target], sharedTab);
  const { env, toast } = result;
  await env.advanceTimers(300);
  hover(toast, true);
  card(toast, 8).on_mouse_down(point(0), toast.cx);
  const move = toast.render().handlers.on_window_mouse_move;
  if (drag) fire(toast, move, point(8), 1);
  env.focused = { pane: "one", terminal: "neighbor", tab: "shared" };
  await toast.pumpLayout();
  assert.deepEqual([...toast.view.exitingCards.keys()], [7, 8]);
  assert.deepEqual(timeouts(env).map(t => t.ms), [100, 100]);
  assert.ok(find(toast.render(), "notification-scroll-pill-scrollbar"));
  idle(toast);
  fire(toast, move, outside(100), 0);
  return result;
}

for (const drag of [false, true]) {
  for (const inside of [false, true]) {
    test(`interrupted ${drag ? "drag" : "press"} released ${inside ? "inside keeps timers paused" : "outside resumes timers"}`, async () => {
      const { env, toast, writes } = await interruptHoveredCard(drag);
      // Reflow can put a surviving card under the pointer before the passive release.
      card(toast, 6).on_hover(true, toast.cx);
      find(toast.render(), "notification-dismiss-6").handlers.on_hover(true, toast.cx);
      const up = idle(toast);
      const release = outside(100);
      if (inside) release.local_position.y = 20;
      writes.length = 0;
      fire(toast, up, release, inside ? 0 : 1);
      fire(toast, up, outside(100), 0);
      assert.deepEqual(writes, inside ? [] : [QUEUE]);
      assert.equal(toast.view.panelHovered, inside);
      assert.equal(toast.view.hoveredCard, inside ? 6 : null);
      assert.equal(toast.view.dismissHoveredCard, inside ? 6 : null);
      assert.equal(Boolean(find(toast.render(), "notification-scroll-pill-scrollbar")), inside);
      assert.deepEqual([...toast.view.exitingCards.keys()], [7, 8]);
      assert.equal(toast.view.suppressCardClick, null);
      assert.deepEqual(env.ran, []);
      await env.advanceTimers(350);
      assert.equal(toast.view.currentItems().length, 6);
      if (inside) {
        assert.deepEqual(timeouts(env), []);
        await env.advanceTimers(4000);
        assert.equal(toast.view.currentItems().length, 6);
        hover(toast, false);
      }
      assert.deepEqual(timeouts(env).map(t => t.ms), repeated(6, 2600));
      await env.advanceTimers(4000);
      assert.equal(env.activeOverlays.size, 0);
      assert.deepEqual(timeouts(env), []);
      assert.equal(env.store.get(QUEUE), null);
    });
  }
}

test("an interrupted release still works after reflow and ignores stale move events", async () => {
  const { env, toast } = await interruptHoveredCard(true);
  await env.advanceTimers(350);
  assert.equal(toast.view.exitingCards.size, 0);
  assert.deepEqual(timeouts(env), []);
  const up = idle(toast);
  fire(toast, up, outside(100), 1);
  assert.deepEqual(timeouts(env).map(t => t.ms), repeated(6, 2600));
  hover(toast, true);
  fire(toast, up, outside(100), 0);
  assert.equal(toast.view.panelHovered, true);
  assert.deepEqual(timeouts(env), []);
});

test("new presses, hover-leave and panel teardown discard an interrupted release", async () => {
  for (const action of ["press", "leave", "notification-show-less", "notification-clear-all", "close"]) {
    const { env, toast } = await interruptHoveredCard(false);
    const up = idle(toast);
    assert.equal(toast.view.cardSwipeInterrupted, true);
    if (action === "press") card(toast, 6).on_mouse_down(point(0), toast.cx);
    else if (action === "leave") hover(toast, false);
    else if (action === "close") env.closeOverlay(toast.props.overlay);
    else click(toast, action);
    assert.equal(toast.view.cardSwipeInterrupted, false, action);
    if (action === "leave") hover(toast, true);
    fire(toast, up, outside(100), action === "press" ? 1 : 0);
    if (action === "press") assert.ok(toast.view.exitingCards.get(6)?.swipedOut);
    if (action === "leave") assert.equal(toast.view.panelHovered, true);
  }
});

test("checking both panel types schedules no timers, notifications or writes", async () => {
  for (const mode of ["stackPanel", "expandedStack"]) {
    const field = mode === "stackPanel" ? "stacked" : "expanded";
    const items = [target, { timeout: 500 }].map((props, i) => ({
      session: "test", order: i + 1, props, naturalHeight: 60, remainingMs: i ? 400 : 0, watchVisit: !i,
    }));
    const env = createHostEnv({ checking: true, focused: { terminal: "target" }, sharedInit: {
      [SESSION]: "test", [QUEUE]: { session: "test", [field]: items },
      [STACK]: [{ session: "test", id: "panel", [mode]: true, height: 130 }],
    } });
    env.store.set = key => assert.fail(`unexpected write to ${key}`);
    const toast = await env.mount(MOD, { overlay: "panel", custom: true, toastSession: "test", [mode]: true, parentViewport: env.viewport });
    await toast.pumpLayout();
    hover(toast, true);
    card(toast).on_mouse_down(point(0), toast.cx);
    idle(toast);
    click(toast, "notification-dismiss-1");
    if (mode === "expandedStack") {
      click(toast, "notification-clear-all");
      click(toast, "notification-show-less");
    }
    toast.close();
    assert.equal(toast.cx.notifies, 0);
    assert.deepEqual(env.timers, []);
  }
});
