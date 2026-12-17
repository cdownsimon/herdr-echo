import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { contrastRatio, createHostEnv, find, plain, strings } from "../../../tests/e2e/harness.mjs";

const MOD = "echo-toast";
const SESSION = MOD + ".session";
const STACK = MOD + ".stack";
const QUEUE = MOD + ".queue";
const EXPANDED = MOD + ".expanded";
const CLEAR = MOD + ".clear-seq";
const VISIT = MOD + ".visit";
const SYSTEM = "echo.system";

function windows(options = {}) {
  const env = createHostEnv({ ...options, sharedInit: { [SESSION]: "layout", ...options.sharedInit } });
  let next = 0;
  return {
    env,
    post: props => env.mount(MOD, { overlay: `host-${++next}`, ...props }),
    async live() {
      const entries = [...env.activeOverlays.values()].sort((a, b) => b.spec.at.y - a.spec.at.y);
      const activeIds = new Set(ids(env));
      // Mount current stack owners first so their painted-frame handoff retires replaced overlays.
      const ordered = [...entries.filter(e => activeIds.has(e.id)), ...entries.filter(e => !activeIds.has(e.id))];
      for (const { id, spec } of ordered) {
        if (!env.activeOverlays.has(id)) continue;
        if (!env.mountedByOverlay.has(id)) await this.mount(env.overlays.indexOf(spec));
      }
      return [...env.activeOverlays.values()]
        .sort((a, b) => b.spec.at.y - a.spec.at.y)
        .map(({ id }) => env.mountedByOverlay.get(id))
        .filter(Boolean);
    },
    async mount(index, { settle = true } = {}) {
      const entry = env.overlays[index];
      const toast = await env.mount(MOD, { ...entry.props, overlay: entry.id });
      if (settle) await toast.pumpLayout();
      return toast;
    },
  };
}

const card = toast => find(toast.render(), "notification-card");
const surface = toast => find(toast.render(), "notification-swipe-surface");
const click = (toast, id) => find(toast.render(), id).handlers.on_click({}, toast.cx);
const pointer = (x, pressed_button = "left") => ({ position: { x, y: 20 }, pressed_button });
const down = (toast, x) => card(toast).handlers.on_mouse_down(pointer(x), toast.cx);
const move = (toast, x, pressed) => toast.render().handlers.on_window_mouse_move(pointer(x, pressed), toast.cx);
const up = (toast, x) => toast.render().handlers.on_window_mouse_up(pointer(x), toast.cx);
const ids = env => Array.from(env.store.get(STACK) ?? [], entry => entry.id);
// Exclude only the position check owned by each mounted window. Leaked timers still count.
function timeouts(env) {
  const positions = new Set([...env.mountedByOverlay.values()].map(m => m.view.positionTimer));
  return env.activeTimers().filter(timer => !positions.has(timer));
}
const hover = (toast, over) => card(toast).handlers.on_hover(over, toast.cx);
const badge = toast => strings(find(toast.render(), "notification-pile-badge")).trim();

function assertAnchored(env) {
  const { at, width, height } = env.overlays.at(-1);
  const z = env.settings.zoom;
  // Herdr scales dimensions but takes the origin in window pixels. Allow one rounded layout unit.
  assert.ok(Math.abs(env.viewport.width - at.x - (width + 4) * z) < 0.01, "right edge stays inset");
  assert.ok(Math.abs(env.viewport.height - at.y - (height + 4) * z) < z + 0.01, "bottom edge stays inset");
  assert.equal(env.activeOverlays.size, 1);
}

test("notifications anchor to the window at fractional zoom, including piles and expanded panels", async () => {
  for (const zoom of [0.9, 1.1]) {
    const w = windows({ viewport: { width: 1918, height: 1053 }, settings: { zoom } });
    for (let i = 1; i <= 5; i++) {
      await w.post({ title: String(i), timeout: 0 });
      await w.live();
      assertAnchored(w.env);
    }
    click((await w.live())[0], "notification-pile-badge");
    await w.live();
    assertAnchored(w.env);
  }
});

test("open notifications follow resize and zoom without duplicating cards or resetting deadlines", async () => {
  const w = windows({ viewport: { width: 1280, height: 821 } }), { env } = w;
  await w.post({ title: "First", timeout: 4000 });
  const [initial] = await w.live();
  const deadline = env.store.get(STACK)[0].deadline;
  assert.ok(deadline > env.now);
  await env.advanceTimers(1000);
  Object.assign(env.viewport, { width: 1067, height: 778 });
  initial.view.positionTimer.fire();
  const [resized] = await w.live();
  assertAnchored(env);
  assert.equal(env.store.get(STACK)[0].deadline, deadline);
  assert.equal(resized.props.title, "First");
  await w.post({ title: "Second", timeout: 0 });
  const [pair] = await w.live();
  env.settings.zoom = 1.1;
  pair.view.positionTimer.fire();
  const [zoomed] = await w.live();
  assertAnchored(env);
  assert.deepEqual(plain(env.store.get(QUEUE).stacked.map(item => item.props.title)), ["First", "Second"]);
  const count = env.overlays.length;
  await env.advanceTimers(500);
  assert.equal(env.activeTimers().filter(t => t.interval).length, 1);
  assert.equal(env.overlays.length, count, "settled geometry must not reopen the window");
  zoomed.close();
  assert.deepEqual(env.activeTimers(), []);
});

test("error badges use white on crimson while standalone error glyphs retain the brighter red", async () => {
  for (const [themeName, fill, ink] of [
    ["echo-dark", "#d9342b", "#ff453a"], ["echo-light", "#d72c23", "#ff3b30"],
    ["echo-contrast-dark", "#c92820", "#ff6961"], ["echo-contrast-light", "#d70015", "#d70015"],
  ]) {
    const { post, mount } = windows({ themeName });
    await post({ title: "Codex failed", level: "error" });
    const badge = find((await mount(0)).render(), "notification-status-badge");
    assert.deepEqual(badge.styles.bg, [fill]);
    assert.deepEqual(badge.styles.rounded_full, []);
    assert.deepEqual(badge.childrenList[0].styles.text_color, ["#ffffff"]);
    assert.ok(contrastRatio("#ffffff", fill) >= 4.5);

    const plainToast = windows({ themeName });
    await plainToast.post({ title: "Build failed", level: "error" });
    const well = find((await plainToast.mount(0)).render(), "notification-icon-well");
    assert.equal(find(well, "notification-status-badge"), null);
    const tile = well.childrenList[0];
    assert.deepEqual(tile.childrenList.at(-1).styles.text_color, [ink]);
    assert.ok(contrastRatio(ink, tile.styles.bg[0]) >= 3, themeName);
  }
});

test("the dismiss glyph is absent on the first exit frame", async () => {
  const { env, post, mount } = windows();
  await post({ title: "Ready", timeout: 0 });
  const toast = await mount(0);
  assert.ok(find(toast.render(), "notification-dismiss"));
  click(toast, "notification-dismiss");
  assert.equal(find(toast.render(), "notification-dismiss"), null);
  assert.equal(toast.render().styles.opacity[0], 0);
  assert.deepEqual(ids(env), [toast.props.overlay]);
  await env.advanceTimers(100);
  assert.equal(toast.isClosed, true);
  assert.deepEqual(ids(env), []);
});

test("swipe resists left movement, pauses the timer, and springs back without firing the action", async () => {
  const { env, post, mount } = windows({ settings: { zoom: 2 } });
  await post({ title: "Ready", timeout: 4000, action: { name: "tab.select", args: { id: "tab-1" } } });
  const toast = await mount(0);
  const originalTimer = timeouts(env)[0];
  down(toast, 240);
  move(toast, 230);
  assert.equal(surface(toast).styles.left[0], 0);
  assert.equal(originalTimer.cancelled, false);
  move(toast, 40);
  assert.ok(Math.abs(surface(toast).styles.left[0] - (-18 * (1 - 1 / (1 + 55 / 18)))) < 0.0001);
  assert.equal(originalTimer.cancelled, true);
  assert.deepEqual(timeouts(env), []);
  card(toast).handlers.on_hover(true, toast.cx);
  card(toast).handlers.on_hover(false, toast.cx);
  assert.deepEqual(timeouts(env), [], "leaving the card during a drag keeps the timer paused");
  move(toast, 416);
  assert.equal(surface(toast).styles.left[0], 88);
  assert.ok(surface(toast).styles.opacity[0] < 1);
  up(toast, 416);
  assert.equal(surface(toast).styles.left[0], 0);
  assert.deepEqual(plain(surface(toast).springs.left), { response: 200, damping: 0.82 });
  assert.equal(timeouts(env).length, 1);
  click(toast, "notification-card");
  assert.deepEqual(env.ran, []);
  assert.equal(toast.view.motion.exiting, undefined);

  down(toast, 240);
  move(toast, 250);
  up(toast, 250);
  click(toast, "notification-card");
  assert.ok(env.ran.some(([command]) => command === "tab.select"));
  assert.equal(toast.view.motion.exiting, true);
});

test("a 90 px right swipe animates away, then frees the slot and drains a queued toast", async () => {
  const { env, post, mount } = windows({ viewport: { height: 92 } });
  await post({ title: "Ready", timeout: 0, action: { name: "tab.select", args: { id: "tab-1" } } });
  await post({ title: "Queued", timeout: 0 });
  const toast = await mount(0);
  down(toast, 40);
  move(toast, 130);
  up(toast, 130);
  click(toast, "notification-card");
  assert.deepEqual(env.ran, []);
  assert.equal(find(toast.render(), "notification-dismiss"), null);
  const exiting = surface(toast);
  assert.deepEqual([exiting.styles.left[0], exiting.styles.opacity[0]], [380, 0]);
  assert.deepEqual([exiting.transitions.left.duration, exiting.transitions.opacity.duration], [160, 160]);
  await env.advanceTimers(159);
  assert.deepEqual(ids(env), [toast.props.overlay]);
  assert.equal(env.overlays.length, 1);
  await env.advanceTimers(1);
  assert.equal(toast.isClosed, true);
  assert.equal(env.overlays[1].props.title, "Queued");
  assert.deepEqual(ids(env), [env.overlays[1].id]);
});

test("a fast swipe dismisses from the release position even before the first drag frame", async () => {
  for (const redraw of [false, true]) {
    const { env, post, mount } = windows({ settings: { zoom: 2 } });
    await post({ title: "Ready", timeout: 0 });
    const toast = await mount(0);
    const idle = toast.render();
    assert.equal(idle.handlers.on_window_mouse_move, undefined);
    find(idle, "notification-card").handlers.on_mouse_down(pointer(600), toast.cx);
    const frame = redraw ? toast.render() : idle;
    frame.handlers.on_window_mouse_up({ ...pointer(780, null), local_position: { x: 780, y: 20 },
      bounds: { width: 736, height: 176 } }, toast.cx);
    assert.equal(toast.view.swipe, null);
    assert.equal(toast.view.swipedOut, true);
    assert.equal(toast.render().handlers.on_window_mouse_move, undefined);
    idle.handlers.on_window_mouse_up(pointer(600, null), toast.cx);
    assert.equal(timeouts(env).length, 1);
    await env.advanceTimers(160);
    assert.equal(toast.isClosed, true);
  }
});

test("an unpressed move after a missed mouse-up cancels the swipe and restores the dismissal timer", async () => {
  const { env, post, mount } = windows({ settings: { zoom: 1.5 } });
  await post({ title: "Ready", timeout: 4000 });
  const toast = await mount(0);
  down(toast, 60);
  move(toast, 210);
  assert.equal(surface(toast).styles.left[0], 100);
  assert.deepEqual(timeouts(env), []);

  move(toast, 212, null);
  assert.equal(toast.view.swipe, null);
  assert.equal(surface(toast).styles.left[0], 0);
  assert.equal(timeouts(env).length, 1);
  assert.equal(toast.render().handlers.on_window_mouse_move, undefined);
  up(toast, 212);
  assert.deepEqual(ids(env), [toast.props.overlay]);
  assert.equal(toast.view.motion.exiting, undefined);

  // Stale hover + unpressed move outside bounds clears hover and resumes auto-dismiss.
  card(toast).handlers.on_hover(true, toast.cx);
  assert.equal(toast.view.hovered, true);
  down(toast, 60);
  move(toast, 120);
  toast.render().handlers.on_window_mouse_move({
    position: { x: 20, y: 20 },
    local_position: { x: -40, y: -40 },
    bounds: { x: 0, y: 0, width: 368, height: 88 },
    pressed_button: null,
  }, toast.cx);
  assert.equal(toast.view.hovered, false);
  assert.equal(timeouts(env).length, 1, "outside unpressed cancellation must rearm auto-dismiss");
});

test("Reduce Motion closes a right swipe without an animation delay", async () => {
  const { env, post, mount } = windows({ sharedInit: { [SYSTEM]: { reduceMotion: true } } });
  await post({ title: "Ready", timeout: 0 });
  const toast = await mount(0);
  down(toast, 40);
  move(toast, 150);
  up(toast, 150);
  assert.equal(toast.isClosed, true);
  assert.deepEqual(timeouts(env), []);
});

test("four cards stay flush in one unified window and five collapse with centered depth edges", async () => {
  const w = windows(), { env, post } = w;
  await post({ title: "One" });
  await post({ title: "Two" });
  await post({ title: "Three" });
  await post({ title: "Four" });
  const quad = await w.live();
  assert.equal(quad.length, 1);
  const [stackWin] = quad;
  assert.equal(stackWin.props.stackPanel, true);
  const stacked = plain(env.store.get(QUEUE)).stacked;
  assert.deepEqual(stacked.map(item => item.props.title), ["One", "Two", "Three", "Four"]);
  const stackTree = stackWin.render();
  assert.equal(find(stackTree, "notification-scroll-list").childrenList.length, 4);
  for (const item of stacked) {
    const s = find(stackTree, `notification-swipe-surface-${item.order}`);
    assert.equal(s.styles.left[0], 0);
    assert.equal(s.styles.opacity[0], 1);
  }
  assert.equal(badge(stackWin), "");
  assert.deepEqual(env.overlays.at(-1), {
    ...env.overlays.at(-1),
    at: { x: 908, y: 498 },
    width: 368,
    height: 298,
  });
  await post({ title: "Five" });
  assert.equal(stackWin.isClosed, false, "stack stays visible until the replacement pile paints Frame 1");
  const [pile] = await w.live();
  assert.equal(stackWin.isClosed, true);
  assert.equal(env.activeOverlays.size, 1);
  assert.deepEqual(ids(env), [pile.props.overlay]);
  assert.equal(pile.props.title, "Five");
  assert.equal(badge(pile), "+4");
  assert.equal(surface(pile).styles.left[0], 0);
  assert.deepEqual(env.overlays.at(-1).at, { x: 908, y: 698 });
  assert.equal(env.overlays.at(-1).height, 60 + 10 + 2 * 14);
  assert.deepEqual(pile.render().styles.pb, [24]);
  for (const layer of [1, 2]) {
    const edge = find(pile.render(), "notification-pile-edge-" + layer);
    assert.deepEqual(edge.styles.left, edge.styles.right);
    assert.deepEqual(edge.styles.left, [14 + layer * 10]);
    assert.deepEqual(edge.styles.bottom, [24 - layer * 5]);
  }
  hover(pile, true);
  assert.equal(badge(pile), "+4");
  assert.equal(find(pile.render(), "notification-clear-all"), null);
  click(pile, "notification-pile-badge");
  assert.equal(pile.isClosed, false, "pile stays visible until expanded panel paints Frame 1");
  const [panel] = await w.live();
  assert.equal(pile.isClosed, true);
  assert.equal(env.activeOverlays.size, 1);
  assert.equal(panel.props.expandedStack, true);
  assert.deepEqual(plain(env.store.get(EXPANDED)), { session: "layout", expanded: true });
  const panelTree = panel.render();
  const list = find(panelTree, "notification-scroll-list");
  assert.equal(list.childrenList.length, 5);
  assert.deepEqual(plain(env.store.get(QUEUE)).expanded.map(item => item.props.title),
    ["One", "Two", "Three", "Four", "Five"]);
  assert.deepEqual(panelTree.childrenList.map(el => el.elementId),
    ["notification-scroll-viewport", "notification-stack-actions"],
    "Option A pins Clear / Show less at the bottom right below the scroll viewport");
  assert.deepEqual(find(panelTree, "notification-stack-actions").childrenList.map(el => el.elementId),
    ["notification-clear-all", "notification-show-less"]);
  assert.equal(find(panelTree, "notification-pile-edge-1"), null);
  click(panel, "notification-show-less");
  assert.equal(panel.isClosed, false, "Show less retracts smoothly before mounting the collapsed pile");
  await env.advanceTimers(180);
  assert.equal(panel.isClosed, true);
  assert.equal(env.activeOverlays.size, 1);
  const [again] = await w.live();
  assert.equal(again.props.fromCollapse, true);
  assert.deepEqual(find(again.render(), "notification-pile-edge-1").styles.opacity, [0.92]);
  assert.deepEqual(find(again.render(), "notification-pile-edge-2").styles.opacity, [0.76]);
  hover(again, true);
  hover(again, false);
  assert.equal(badge(again), "+4");
  assert.equal(timeouts(env).length, 1);
});

test("parked timers keep their remaining time over multiple collapse and expand cycles", async () => {
  const w = windows(), { env, post } = w;
  await post({ title: "First", timeout: 4000 });
  await w.live();
  await env.advanceTimers(1000);
  await post({ title: "Second", timeout: 3000 });
  await w.live();
  await env.advanceTimers(1000);
  await post({ title: "Keep-1", timeout: 0 });
  await post({ title: "Keep-2", timeout: 0 });
  await post({ title: "Persistent", timeout: 0 });
  for (const remaining of [1900, 300]) {
    const [pile] = await w.live();
    assert.deepEqual(timeouts(env), []);
    await env.advanceTimers(60_000);
    click(pile, "notification-pile-badge");
    const [panel] = await w.live();
    assert.deepEqual(timeouts(env).map(t => t.ms), [remaining, remaining]);
    if (remaining === 1900) {
      await env.advanceTimers(1600);
      click(panel, "notification-show-less");
      await env.advanceTimers(180);
    }
  }
  await env.advanceTimers(620); // 300 ms remaining + 100 ms fade + 220 ms smooth reflow collapse
  const [restored] = await w.live();
  assert.equal(restored.props.stackPanel, true);
  assert.deepEqual(plain(env.store.get(QUEUE)).stacked.map(item => item.props.title),
    ["Keep-1", "Keep-2", "Persistent"]);
  assert.equal(env.store.get(EXPANDED), null);
  assert.deepEqual(timeouts(env), []);
});

test("swiping or dismissing the front card promotes the next newest, then restores a flush 4-card stack", async () => {
  const w = windows(), { env, post } = w;
  for (const title of ["One", "Two", "Three", "Four", "Five", "Six"]) await post({ title, timeout: 0 });
  const [six] = await w.live();
  down(six, 30);
  move(six, 130);
  assert.equal(surface(six).styles.left[0], 100);
  assert.equal(badge(six), "");
  up(six, 130);
  await env.advanceTimers(160);
  const [five] = await w.live();
  assert.equal(five.props.title, "Five");
  assert.equal(badge(five), "+4");
  click(five, "notification-dismiss");
  await env.advanceTimers(100);
  const [stackWin] = await w.live();
  assert.equal(stackWin.props.stackPanel, true);
  const stacked = plain(env.store.get(QUEUE)).stacked;
  assert.deepEqual(stacked.map(item => [
    item.props.title,
    find(stackWin.render(), `notification-swipe-surface-${item.order}`).styles.left[0],
  ]), [["One", 0], ["Two", 0], ["Three", 0], ["Four", 0]]);
  assert.equal(badge(stackWin), "");
  assert.ok(!env.store.get(EXPANDED));
  assert.deepEqual(timeouts(env), []);
});

test("Clear animates out the expanded panel including queued, measuring, and swiping cards and cancels timers", async () => {
  const w = windows({ viewport: { height: 232 } }), { env, post } = w;
  for (const title of ["Oldest", "Second", "Third", "Fourth", "Fifth", "Newest"]) await post({ title });
  const [pile] = await w.live();
  assert.equal(badge(pile), "+5");
  click(pile, "notification-pile-badge");
  const [panel] = await w.live();
  assert.equal(env.activeOverlays.size, 1);
  const measuring = await post({ title: "Measuring", fitHeight: true });
  const lateMeasure = card(measuring).handlers.on_size_change;
  const unrelated = await env.mount(MOD, { overlay: "other", custom: true, toastSession: "other-layout", timeout: 0 });
  const thirdOrder = plain(env.store.get(QUEUE)).expanded.find(item => item.props.title === "Third").order;
  find(panel.render(), `notification-card-${thirdOrder}`).handlers.on_mouse_down(pointer(30), panel.cx);
  move(panel, 150);
  up(panel, 150);
  click(panel, "notification-clear-all");
  assert.equal(env.store.get(QUEUE), null);
  assert.equal(env.store.get(EXPANDED), null);
  assert.deepEqual(plain(env.store.get(CLEAR)), { session: "layout", seq: 1 });
  assert.equal(measuring.isClosed, true);
  assert.equal(panel.isClosed, false, "Clear animates expanded panel out instead of hard-closing");
  assert.equal(panel.render().styles.opacity[0], 0);
  assert.equal(unrelated.isClosed, false);
  await env.advanceTimers(100);
  assert.ok(panel.isClosed && measuring.isClosed);
  assert.equal(unrelated.isClosed, false);
  assert.deepEqual(env.activeTimers(), []);
  assert.equal(env.activeOverlays.size, 0);
  assert.deepEqual(ids(env), []);
  lateMeasure({ height: 80 }, measuring.cx);
  await env.advanceTimers(6000);
  assert.equal(env.activeOverlays.size, 0);
  assert.deepEqual(env.activeTimers(), []);
  await post({ title: "Oldest", timeout: 0 });
  const [fresh] = await w.live();
  assert.equal(fresh.props.toastClearSeq, 1);
  assert.ok(card(fresh));
});

test("unified stack auto-reflows smoothly when a non-green toast disappears between persistent green toasts", async () => {
  const w = windows(), { env, post, mount } = w;
  await post({ title: "Antigravity finished", body: "Optimization", level: "success" });
  await post({ title: "tab.select:5 failed", body: "no such tab", level: "error", timeout: 2000 });
  await post({ title: "Antigravity finished", body: "Toast", level: "success" });
  await post({ title: "Antigravity finished", body: "Optimization", level: "success" });

  // Arrival: existing cards stay settled (opacity 1, top 0) on Frame 1 while only the newest animates in.
  const latestIndex = env.overlays.length - 1;
  const freshStack = await mount(latestIndex, { settle: false });
  const orders = plain(env.store.get(QUEUE)).stacked.map(item => item.order);
  const [o1, oRed, o3, o4] = orders;
  const f1 = freshStack.render();
  assert.equal(find(f1, `notification-swipe-surface-${o1}`).styles.opacity[0], 1);
  assert.equal(find(f1, `notification-swipe-surface-${oRed}`).styles.opacity[0], 1);
  assert.equal(find(f1, `notification-swipe-surface-${o3}`).styles.opacity[0], 1);
  assert.equal(find(f1, `notification-swipe-surface-${o4}`).styles.opacity[0], 0);
  assert.equal(find(f1, `notification-swipe-surface-${o4}`).styles.top[0], 12);
  await freshStack.pumpLayout();
  assert.equal(find(freshStack.render(), `notification-swipe-surface-${o4}`).styles.opacity[0], 1);
  assert.equal(find(freshStack.render(), `notification-swipe-surface-${o4}`).styles.top[0], 0);
  assert.equal(env.overlays.at(-1).height, 298, "4 cards occupy 270 + 28 px");

  // Phase 1 (1900 ms): red toast fades out in place while its slot keeps full 70 px height.
  await env.advanceTimers(1900);
  assert.equal(find(freshStack.render(), `notification-swipe-surface-${oRed}`).styles.opacity[0], 0);
  assert.equal(find(freshStack.render(), `notification-item-${oRed}`).styles.h[0], 70);
  assert.equal(freshStack.isClosed, false);

  // Phase 2 (+100 ms): red slot springs to h(0) with overflow_hidden so green cards above glide smoothly down.
  await env.advanceTimers(100);
  assert.equal(freshStack.isClosed, false);
  const collapsingTree = freshStack.render();
  const collapsingSlot = find(collapsingTree, `notification-item-${oRed}`);
  assert.equal(collapsingSlot.styles.h[0], 0);
  assert.deepEqual(collapsingSlot.styles.overflow_hidden, []);
  assert.deepEqual(plain(collapsingSlot.springs.height), { response: 260, damping: 0.92 });
  assert.deepEqual(find(collapsingTree, "notification-scroll-list").styles.justify_end, []);

  // Phase 3 (+220 ms): window trims tightly to 3 cards (228 px), keeping old window painted until Frame 1 handoff.
  await env.advanceTimers(220);
  assert.equal(freshStack.isClosed, false, "old stack stays visible until trimmed stack paints Frame 1");
  assert.equal(find(freshStack.render(), "notification-scroll-list").childrenList.length, 3,
    "detached stack keeps only the 3 surviving cards visible during handoff");
  const trimmed = await mount(env.overlays.length - 1, { settle: false });
  assert.equal(env.overlays.at(-1).height, 228, "trimmed tightly to 3 cards with zero 70 px gap");
  assert.equal(env.overlays.at(-1).at.y, 568);
  const t1 = trimmed.render();
  assert.deepEqual(plain(env.store.get(QUEUE)).stacked.map(item => item.order), [o1, o3, o4]);
  for (const ord of [o1, o3, o4]) {
    assert.equal(find(t1, `notification-swipe-surface-${ord}`).styles.opacity[0], 1, "surviving cards stay at opacity 1 on Frame 1");
    assert.equal(find(t1, `notification-swipe-surface-${ord}`).styles.top[0], 0);
  }
  await trimmed.pumpLayout();
  assert.equal(freshStack.isClosed, true, "old stack closes right after trimmed Frame 1 paints");
  // Dismissing down to 1 card trims to single-card window with settled: true and painted-frame handoff (zero flash).
  click(trimmed, `notification-dismiss-${o1}`);
  await env.advanceTimers(320);
  const [two] = await w.live();
  click(two, `notification-dismiss-${o3}`);
  await env.advanceTimers(320);
  assert.equal(two.isClosed, false, "2-card stack stays painted until single card paints Frame 1");
  assert.equal(find(two.render(), "notification-scroll-list").childrenList.length, 1);
  const single = await mount(env.overlays.length - 1, { settle: false });
  assert.equal(single.props.settled, true);
  assert.equal(single.render().styles.opacity[0], 1, "final surviving card renders opaque on Frame 1");
  assert.equal(single.render().styles.top[0], 0);
  await single.pumpLayout();
  assert.equal(two.isClosed, true, "2-card stack closes right after single card paints Frame 1");
});

test("staggered expirations in unified stack finish fading before trimming, and Reduce Motion skips reflow delay", async () => {
  const w = windows(), { env, post } = w;
  await post({ title: "First", timeout: 2000 });
  await post({ title: "Second", timeout: 2250 });
  await post({ title: "Third", timeout: 0 });
  const [stackWin] = await w.live();
  const [o1, o2, o3] = plain(env.store.get(QUEUE)).stacked.map(item => item.order);
  await env.advanceTimers(1900); // First starts Phase 1 fade
  await env.advanceTimers(100);  // First enters Phase 2 collapse (2000..2220)
  await env.advanceTimers(150);  // t=2150: Second starts Phase 1 fade (2150..2250)
  await env.advanceTimers(70);   // t=2220: First finishes Phase 2 while Second is still fading!
  assert.equal(stackWin.isClosed, false, "window stays open so sibling toast finishes fading cleanly");
  assert.equal(find(stackWin.render(), `notification-item-${o1}`), null);
  assert.equal(find(stackWin.render(), `notification-swipe-surface-${o2}`).styles.opacity[0], 0);
  await env.advanceTimers(30 + 220); // Second finishes fade + collapse -> hands off cleanly to Third
  assert.equal(stackWin.isClosed, false);
  const [last] = await w.live();
  assert.equal(stackWin.isClosed, true);
  assert.equal(last.props.title, "Third");
  assert.equal(last.props.settled, true);
  click(last, "notification-dismiss");
  await env.advanceTimers(100);
  assert.equal(env.activeOverlays.size, 0);

  // Reduce Motion skips the 220 ms collapse phase in both uncollapsed and expanded stacks.
  env.store.set(SYSTEM, { reduceMotion: true });
  await post({ title: "RM-1", timeout: 0 });
  await post({ title: "RM-2", timeout: 0 });
  const [rmStack] = await w.live();
  const rmOrder = plain(env.store.get(QUEUE)).stacked[0].order;
  click(rmStack, `notification-dismiss-${rmOrder}`);
  await env.advanceTimers(100);
  assert.equal(rmStack.isClosed, false, "Reduce Motion queues replacement immediately after 100 ms fade and hands off on Frame 1");
  assert.equal((await w.live())[0].props.title, "RM-2");
  assert.equal(rmStack.isClosed, true);
});

test("Option A clears toolbar and inspector headers, caps height to 58%, pins bottom controls, and smoothly reflows expanded cards", async () => {
  const w = windows({ viewport: { height: 900 }, inspectorOpen: true }), { env, post } = w;
  for (let i = 1; i <= 10; i++) await post({ title: `Alert ${i}`, timeout: 4000 });
  const [pile] = await w.live();
  assert.equal(badge(pile), "+9");
  click(pile, "notification-pile-badge");
  const desktopSpec = env.overlays.at(-1);
  assert.equal(desktopSpec.kind, "popup");
  assert.ok(desktopSpec.height - 28 <= Math.floor(900 * 0.58),
    `expanded popup height must cap at 58% viewport (got ${desktopSpec.height - 28})`);
  assert.ok(desktopSpec.at.y >= 116,
    `expanded stack must stay below toolbar + inspector-tabs + heading (got y=${desktopSpec.at.y})`);
  const [panel] = await w.live();
  assert.equal(panel.scrollHandles.length, 1);
  const tree = panel.render();
  assert.deepEqual(tree.childrenList.map(el => el.elementId),
    ["notification-scroll-viewport", "notification-stack-actions"]);
  const list = find(tree, "notification-scroll-list");
  assert.deepEqual(list.styles.overflow_y_scroll, []);
  assert.equal(list.childrenList.length, 10);
  assert.equal(find(tree, "notification-scroll-pill-scrollbar"), null, "scrollbar stays hidden until hover or wheel");
  find(tree, "notification-scroll-viewport").handlers.on_hover(true, panel.cx);
  const hoveredTree = panel.render();
  assert.ok(find(hoveredTree, "notification-scroll-pill-scrollbar"), "floating pillScrollbar shows on hover");
  const nativeWrap = find(hoveredTree, "notification-scroll-native-scrollbar");
  assert.ok(nativeWrap && find(nativeWrap, "notification-scroll-list")?.barId === "notification-scroll-list",
    "native Scrollbar pairs with scrolling list id notification-scroll-list (no drives-nothing warning)");
  assert.deepEqual(timeouts(env), [], "hovering expanded scroll viewport pauses card timers");

  // Dismissing a card inside the expanded stack runs smooth 2-phase fade -> height collapse without reopening window.
  const openedBefore = env.overlays.length;
  const targetOrder = plain(env.store.get(QUEUE)).expanded[5].order;
  click(panel, `notification-dismiss-${targetOrder}`);
  assert.equal(find(panel.render(), `notification-swipe-surface-${targetOrder}`).styles.opacity[0], 0);
  assert.equal(find(panel.render(), `notification-item-${targetOrder}`).styles.h[0], 70);
  await env.advanceTimers(100);
  assert.equal(panel.view.exitingCards.get(targetOrder)?.phase, "collapse");
  const collapsedItem = find(panel.render(), `notification-item-${targetOrder}`);
  assert.equal(collapsedItem.styles.h[0], 0);
  assert.deepEqual(plain(collapsedItem.springs.height), { response: 260, damping: 0.92 });
  await env.advanceTimers(220);
  assert.equal(env.overlays.length, openedBefore, "expanded stack reflow does not reopen popup");
  assert.equal(find(panel.render(), "notification-scroll-list").childrenList.length, 9);

  // Streaming new toasts into expanded scroll list never reopens popup.
  await post({ title: "Alert 11", timeout: 4000 });
  assert.equal(env.overlays.length, openedBefore);
  assert.equal(find(panel.render(), "notification-scroll-list").childrenList.length, 10);
  find(panel.render(), "notification-scroll-viewport").handlers.on_hover(false, panel.cx);
  assert.equal(timeouts(env).length, 10);
  // External close of the popup (clicking outside or pressing Escape) collapses like Show less.
  env.closeOverlay(panel.props.overlay);
  assert.equal(panel.scrollHandles[0].released, true);
  assert.equal(env.store.get(EXPANDED), null);
  assert.equal(env.activeOverlays.size, 1);
  const [collapsed] = await w.live();
  assert.equal(collapsed.props.title, "Alert 11");
  assert.equal(badge(collapsed), "+9");

  // On a compact 280 px viewport, topClearance clears toolbar + inspector headers (>= 116 px) when inspector is open,
  // and falls back to toolbar clearance (>= 46 px) when inspector is hidden.
  const compactOpen = windows({ viewport: { height: 280 }, inspectorOpen: true });
  for (let i = 1; i <= 6; i++) await compactOpen.post({ title: `Compact ${i}`, timeout: 0 });
  const [cPileOpen] = await compactOpen.live();
  click(cPileOpen, "notification-pile-badge");
  assert.ok(compactOpen.env.overlays.at(-1).at.y >= 116,
    `compact expanded stack must clear toolbar + inspector headers when open (got y=${compactOpen.env.overlays.at(-1).at.y})`);

  const compactClosed = windows({ viewport: { height: 280 }, inspectorOpen: false });
  for (let i = 1; i <= 6; i++) await compactClosed.post({ title: `Compact ${i}`, timeout: 0 });
  const [cPileClosed] = await compactClosed.live();
  click(cPileClosed, "notification-pile-badge");
  assert.equal(compactClosed.env.overlays.at(-1).at.y, 46,
    "when inspector is hidden, expanded stack clears only the top toolbar");
});

test("done (green) toasts persist for background targets until visited/closed, and auto-dismiss when already in the same pane", async () => {
  const focus = { space: "sp-1", tab: "tab-1", pane: "p-1", terminal: "t-1" };
  const w = windows({
    focused: focus,
    spaces: [{ id: "sp-1", active: true, tabs: [{ id: "tab-1", active: true }, { id: "tab-2", active: false }] }],
    panes: [
      { pane: "p-1", tab: "tab-1", terminal: "t-1", focused: true },
      { pane: "p-2", tab: "tab-2", terminal: "t-2", focused: false },
    ],
  });
  const { env, post } = w;
  await post({ title: "Codex needs you", level: "error", timeout: 5000 });
  await post({ title: "tab.select:5 failed", level: "error" });
  await post({ title: "Codex finished", level: "info", timeout: 5000, action: { name: "pane.focus", args: { pane: "p-2" } } });
  await post({ title: "Build succeeded", level: "success", action: { name: "pane.focus", args: { pane: "p-1" } } });
  await w.live();
  assert.deepEqual(timeouts(env).map(t => t.ms), [4900, 5900, 5900],
    "warning, error, and same-pane green done toast schedule auto-dismiss; background green done toast persists");
  await env.advanceTimers(5220); // Codex needs you (4900 ms) + 100 ms fade + 220 ms reflow -> trims to 3-card stack
  await w.live();
  assert.deepEqual(timeouts(env).map(t => t.ms), [680, 680],
    "remaining times for surviving error and same-pane green toasts carry cleanly across trim");
  await env.advanceTimers(60_000);
  const [surviving] = await w.live();
  assert.equal(surviving.props.title, "Codex finished",
    "same-pane green toast auto-dismisses like warning/error while background green toast persists");
  assert.deepEqual(timeouts(env), []);
  // Visiting tab-2 / pane p-2 automatically dismisses Codex finished smoothly.
  env.focused = { space: "sp-1", tab: "tab-2", pane: "p-2", terminal: "t-2" };
  await surviving.pumpLayout();
  await env.advanceTimers(100);
  assert.equal(surviving.isClosed, true, "visiting target pane dismisses background green done toast");

  // Same-pane green toast with explicit timeout: 0 still honors explicit persistence.
  env.focused = { space: "sp-1", tab: "tab-1", pane: "p-1", terminal: "t-1" };
  await post({ title: "Pinned done", level: "success", timeout: 0, action: { name: "pane.focus", args: { pane: "p-1" } } });
  const [pinned] = await w.live();
  assert.deepEqual(timeouts(env), []);
  await env.advanceTimers(60_000);
  assert.equal(pinned.isClosed, false);
  click(pinned, "notification-dismiss");
  await env.advanceTimers(100);
  assert.equal(pinned.isClosed, true);

  // Visiting a target also prunes parked green toasts in a collapsed pile and restores a flush 4-card stack.
  await post({ title: "Codex finished", level: "success", action: { name: "tab.select", args: { id: "tab-2" } } });
  for (let i = 0; i < 4; i++) await post({ title: `Note ${i}`, timeout: 0 });
  const [pile] = await w.live();
  assert.equal(badge(pile), "+4");
  env.focused = { space: "sp-1", tab: "tab-2", pane: "p-2", terminal: "t-2" };
  await pile.pumpLayout();
  const [restored] = await w.live();
  assert.equal(restored.props.stackPanel, true);
  assert.equal(plain(env.store.get(QUEUE)).stacked.length, 4, "visiting parked green toast prunes it and restores flush 4-card stack");
});

test("identical notifications stack and collapse at 5 without deduplication, and manifest stays frameless", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url), "utf8"));
  assert.equal(manifest.overlay?.frame, "none");

  const w = windows(), { env, post } = w;
  const alert = { title: "tab.select:8 failed", body: "no such tab", level: "error", timeout: 4000 };
  for (let i = 0; i < 4; i++) await post(alert);
  const [quad] = await w.live();
  assert.equal(quad.props.stackPanel, true);
  assert.equal(plain(env.store.get(QUEUE)).stacked.length, 4);
  assert.equal(find(quad.render(), "notification-repeat-badge"), null);
  await post(alert);
  const [pile] = await w.live();
  assert.equal(env.activeOverlays.size, 1);
  assert.equal(badge(pile), "+4");
  assert.equal(find(pile.render(), "notification-repeat-badge"), null);
  click(pile, "notification-pile-badge");
  const [panel] = await w.live();
  assert.equal(find(panel.render(), "notification-scroll-list").childrenList.length, 5);
});

test("expand springs cards out from pile-edge insets, Show less retracts decisively, and Reduce Motion collapses immediately", async () => {
  const w = windows(), { env, post, mount } = w;
  for (const title of ["One", "Two", "Three", "Four", "Five"]) await post({ title, timeout: 0 });
  const [pile] = await w.live();
  click(pile, "notification-pile-badge");
  const panelIndex = env.overlays.length - 1;
  const panel = await mount(panelIndex, { settle: false });

  // Frame 1 (entering): hero card stays full width & opaque; cards underneath seed at pile-edge insets & depth offsets.
  const firstFrame = panel.render();
  const orders = plain(env.store.get(QUEUE)).expanded.map(item => item.order).reverse();
  const surfaces = tree => orders.map(order => find(tree, `notification-swipe-surface-${order}`));
  const s1 = surfaces(firstFrame);
  assert.deepEqual(s1.map(el => el.styles.w[0]), [340, 320, 300, 300, 300]);
  assert.deepEqual(s1.map(el => el.styles.left[0]), [0, 10, 20, 20, 20]);
  assert.deepEqual(s1.map(el => el.styles.top[0]), [28, 20, 14, 8, 4]);
  assert.deepEqual(s1.map(el => el.styles.opacity[0]), [1, 0.72, 0.48, 0.28, 0.16]);
  assert.equal(find(firstFrame, "notification-stack-actions").styles.opacity[0], 0);
  assert.equal(find(firstFrame, "notification-stack-actions").styles.top[0], 8);

  // Frame 2 (settled): every card springs to full 340 px width, 0 offset, full opacity, and bottom actions fade in.
  await panel.pumpLayout();
  const settled = panel.render();
  const s2 = surfaces(settled);
  assert.deepEqual(s2.map(el => el.styles.w[0]), [340, 340, 340, 340, 340]);
  assert.deepEqual(s2.map(el => el.styles.left[0]), [0, 0, 0, 0, 0]);
  assert.deepEqual(s2.map(el => el.styles.top[0]), [0, 0, 0, 0, 0]);
  assert.deepEqual(s2.map(el => el.styles.opacity[0]), [1, 1, 1, 1, 1]);
  assert.equal(find(settled, "notification-stack-actions").styles.opacity[0], 1);
  assert.equal(find(settled, "notification-stack-actions").styles.top[0], 0);

  // Show less retracts back to pile-edge insets with zero overlap before swapping to the collapsed pile at 180 ms.
  click(panel, "notification-show-less");
  assert.equal(panel.isClosed, false);
  const retracting = panel.render();
  const s3 = surfaces(retracting);
  assert.deepEqual(s3.map(el => el.styles.w[0]), [340, 320, 300, 300, 300]);
  assert.deepEqual(s3.map(el => el.styles.left[0]), [0, 10, 20, 20, 20]);
  assert.deepEqual(s3.map(el => el.styles.top[0]), [28, 20, 14, 8, 4]);
  assert.deepEqual(s3.map(el => el.styles.opacity[0]), [0, 0, 0, 0, 0]);
  assert.equal(find(retracting, "notification-stack-actions").styles.opacity[0], 0);
  await env.advanceTimers(180);
  assert.equal(panel.isClosed, true);

  // Collapsed pile arriving from collapse seeds with gentle downward settle (-6 -> 0) and hidden depth edges on Frame 1.
  const collapsedIndex = env.overlays.length - 1;
  const collapsed = await mount(collapsedIndex, { settle: false });
  assert.equal(collapsed.props.fromCollapse, true);
  assert.equal(collapsed.render().styles.top[0], -6);
  assert.equal(find(collapsed.render(), "notification-pile-edge-1").styles.opacity[0], 0);
  await collapsed.pumpLayout();
  assert.equal(collapsed.render().styles.top[0], 0);
  assert.equal(find(collapsed.render(), "notification-pile-edge-1").styles.opacity[0], 0.92);
  assert.equal(find(collapsed.render(), "notification-pile-edge-2").styles.opacity[0], 0.76);

  // Reduce Motion keeps cards at rest width/position on expand and collapses immediately without a 180 ms delay.
  env.store.set(SYSTEM, { reduceMotion: true });
  click(collapsed, "notification-pile-badge");
  const rmPanel = await mount(env.overlays.length - 1, { settle: false });
  const sRm = surfaces(rmPanel.render());
  assert.deepEqual(sRm.map(el => el.styles.w[0]), [340, 340, 340, 340, 340]);
  assert.deepEqual(sRm.map(el => el.styles.left[0]), [0, 0, 0, 0, 0]);
  assert.deepEqual(sRm.map(el => el.styles.top[0]), [0, 0, 0, 0, 0]);
  await rmPanel.pumpLayout();
  click(rmPanel, "notification-show-less");
  assert.equal(rmPanel.isClosed, true, "Reduce Motion collapses immediately");
});

test("focusing a done agent from Agents, split-pane focus, or done->idle transition dismisses only its green toast", async () => {
  const w = windows({
    focused: { space: "sp-1", tab: "tab-1", pane: "p-1", terminal: "t-1", agent: "t-2" },
    spaces: [{
      id: "sp-1", active: true,
      tabs: [{ id: "tab-1", active: true }, { id: "tab-2", active: false }],
    }],
    panes: [
      { pane: "p-1", tab: "tab-1", terminal: "t-1", focused: true },
      { pane: "p-split", tab: "tab-1", terminal: "t-split", focused: false },
      { pane: "p-2", tab: "tab-2", terminal: "t-2", focused: false },
      { pane: "p-3", tab: "tab-2", terminal: "t-3", focused: false },
    ],
    agents: [
      { address: "t-1", pane: "p-1", tab: "tab-1", space: "sp-1", status: "working", focused: true },
      { address: "t-split", pane: "p-split", tab: "tab-1", space: "sp-1", status: "done", focused: false },
      { address: "t-2", pane: "p-2", tab: "tab-2", space: "sp-1", status: "done", focused: false },
      { address: "t-3", pane: "p-3", tab: "tab-2", space: "sp-1", status: "done", focused: false },
    ],
  });
  const { env, post } = w;
  // Fallback focused().agent === "t-2" while p-1/t-1 has focus must NOT suppress watchVisit on arrival.
  await post({ title: "Antigravity finished", body: "Optimization", level: "success", action: { name: "agent.focus", args: { terminal: "t-2" } } });
  // Split-pane sibling in the same tab-1 must NOT suppress watchVisit on arrival.
  await post({ title: "Codex finished", body: "Split", level: "success", action: { name: "pane.focus", args: { terminal: "t-split" } } });
  // Headless sub-agent opened via Peek Sheet from Agents.
  await post({ title: "Claude finished", body: "Sub-agent", level: "success", action: { name: "terminal.peek", args: { terminal: "sub-1" } } });
  // Another done agent in the same space that should remain until visited.
  await post({ title: "Antigravity finished", body: "Other", level: "success", action: { name: "pane.focus", args: { pane: "p-3" } } });

  const [stackWin] = await w.live();
  assert.equal(stackWin.props.stackPanel, true);
  assert.equal(plain(env.store.get(QUEUE)).stacked.length, 4);

  // 1. Clicking t-2 in the Agents section publishes VISIT_KEY and smoothly dismisses only t-2's green toast.
  env.store.set(VISIT, { terminal: "t-2", pane: "p-2", tab: "tab-2", space: "sp-1", seq: 1 });
  await stackWin.pumpLayout();
  await env.advanceTimers(320);
  const [afterT2] = await w.live();
  assert.deepEqual(plain(env.store.get(QUEUE)).stacked.map(item => item.props.body), ["Split", "Sub-agent", "Other"]);

  // 2. Clicking headless sub-agent sub-1 in Agents dismisses its toast immediately even without focused().terminal changing.
  env.store.set(VISIT, { terminal: "sub-1", pane: null, tab: null, space: "sp-1", seq: 2 });
  await afterT2.pumpLayout();
  await env.advanceTimers(320);
  const [afterSub] = await w.live();
  assert.deepEqual(plain(env.store.get(QUEUE)).stacked.map(item => item.props.body), ["Split", "Other"]);

  // 3. Focusing the split pane p-split dismisses its green toast even though tab-1 was already active on arrival.
  env.focused = { space: "sp-1", tab: "tab-1", pane: "p-split", terminal: "t-split", agent: "t-split" };
  env.agents[0].focused = false;
  env.agents[1].focused = true;
  await afterSub.pumpLayout();
  await env.advanceTimers(320);
  const [onlyOther] = await w.live();
  assert.equal(onlyOther.props.body, "Other");

  // 4. Background wake-up (done -> working) does NOT dismiss, while looking at the done agent (done -> idle) DOES dismiss.
  env.agents[3].status = "working";
  await onlyOther.pumpLayout();
  await env.advanceTimers(100);
  assert.equal(onlyOther.isClosed, false, "background done -> working transition must not dismiss green toast");
  env.agents[3].status = "idle";
  await onlyOther.pumpLayout();
  await env.advanceTimers(100);
  assert.equal(onlyOther.isClosed, true, "done -> idle transition dismisses green toast");
  assert.equal(env.activeOverlays.size, 0);
});

test("toast wrappers stop mouse_down to prevent window dragging across single, stack, pile, and expanded views", async () => {
  const w = windows(), { post } = w;
  const checkStopsDrag = (view, label) => {
    const root = view.render();
    assert.equal(root.elementId, "notification", `${label} root id`);
    assert.equal(typeof root.handlers.on_mouse_down, "function", `${label} wrapper must handle mouse_down`);
    let stopped = false;
    root.handlers.on_mouse_down({}, { stop_propagation() { stopped = true; } });
    assert.equal(stopped, true, `${label} wrapper mouse_down must stop propagation so Herdr cannot drag the toast`);
  };
  await post({ title: "One", timeout: 0 });
  checkStopsDrag((await w.live())[0], "single toast");
  await post({ title: "Two", timeout: 0 });
  checkStopsDrag((await w.live())[0], "2-card stackPanel");
  for (const title of ["Three", "Four", "Five"]) await post({ title, timeout: 0 });
  const [pile] = await w.live();
  checkStopsDrag(pile, "collapsed pile");
  click(pile, "notification-pile-badge");
  const [expanded] = await w.live();
  checkStopsDrag(expanded, "expanded stack");
});

test("expanded stack pins bottom controls at fixed panel height, glides cards down on dismiss, and collapses on spacer click", async () => {
  const w = windows({ viewport: { height: 900 }, inspectorOpen: true }), { env, post } = w;
  for (let i = 1; i <= 8; i++) await post({ title: `Alert ${i}`, timeout: 0 });
  const [pile] = await w.live();
  click(pile, "notification-pile-badge");
  const [panel] = await w.live();
  const panelHeight = panel.props.panelHeight;
  assert.equal(panelHeight, 522, "8-card stack caps at 58% of 900 px viewport");

  // Initial scrolling state (8 cards = 574 px > 522 px): fixed outer height, 0 top slack, scrollable list.
  const initialTree = panel.render();
  assert.deepEqual(initialTree.styles.h, [panelHeight + 28],
    "expanded wrapper sets explicit pixel height so kind:'popup' never shrinks from the bottom up");
  const initialSpacer = find(initialTree, "notification-stack-spacer");
  assert.deepEqual(initialSpacer.styles.h, [0]);
  assert.equal(initialSpacer.handlers.on_click, undefined, "0 px spacer does not bind collapse click");
  assert.deepEqual(find(initialTree, "notification-scroll-list").styles.overflow_y_scroll, []);
  assert.equal(find(initialTree, "notification-scroll-list").styles.justify_end, undefined);

  // Dismiss 8 -> 7 (574 -> 504 <= 522, crossing scroll boundary):
  // Phase 1 (fade): still scrolling with 0 top slack so nothing jumps while fading.
  const order8 = plain(env.store.get(QUEUE)).expanded.at(-1).order;
  click(panel, `notification-dismiss-${order8}`);
  const fadeTree = panel.render();
  assert.deepEqual(find(fadeTree, "notification-stack-spacer").styles.h, [0]);
  assert.deepEqual(find(fadeTree, "notification-scroll-list").styles.overflow_y_scroll, []);

  // Phase 2 (collapse): spacer springs 0 -> 18 px in sync with collapsing card so surviving cards glide down to pinned actions.
  await env.advanceTimers(100);
  const collapseTree = panel.render();
  const collapseSpacer = find(collapseTree, "notification-stack-spacer");
  assert.deepEqual(collapseTree.styles.h, [panelHeight + 28]);
  assert.deepEqual(collapseSpacer.styles.h, [panelHeight - (7 * 70 + 14)]);
  assert.deepEqual(plain(collapseSpacer.springs.height), { response: 260, damping: 0.92 });
  assert.equal(find(collapseTree, "notification-scroll-list").styles.overflow_y_scroll, undefined,
    "list exits scroll mode at collapse start so cards glide smoothly downward without a post-collapse snap");

  // Phase 3 (finish): panel stays open at fixed height with 18 px spacer (zero snap).
  await env.advanceTimers(220);
  const afterSeven = panel.render();
  assert.deepEqual(afterSeven.styles.h, [panelHeight + 28]);
  assert.deepEqual(find(afterSeven, "notification-stack-spacer").styles.h, [18]);

  // Dismiss 7 -> 6 (504 -> 434 <= 522): spacer grows +70 px (18 -> 88 px) while outer height stays 550 px.
  const order7 = plain(env.store.get(QUEUE)).expanded.at(-1).order;
  click(panel, `notification-dismiss-${order7}`);
  await env.advanceTimers(100);
  const collapseSix = panel.render();
  assert.deepEqual(collapseSix.styles.h, [panelHeight + 28]);
  assert.deepEqual(find(collapseSix, "notification-stack-spacer").styles.h, [88]);
  assert.deepEqual(plain(find(collapseSix, "notification-stack-spacer").springs.height), { response: 260, damping: 0.92 });
  await env.advanceTimers(220);

  // Clicking the empty transparent slack region above Card 1 collapses the expanded stack like Show less.
  const spacerBtn = find(panel.render(), "notification-stack-spacer");
  assert.equal(typeof spacerBtn.handlers.on_click, "function");
  spacerBtn.handlers.on_click({}, panel.cx);
  assert.equal(panel.isClosed, false, "spacer click runs smooth collapse animation");
  await env.advanceTimers(180);
  assert.equal(panel.isClosed, true);
  const [collapsedPile] = await w.live();
  assert.equal(badge(collapsedPile), "+5");
});

test("painted-frame handoff prevents blank flashes across 5->4->3->2->1 dismissals and rapid bursts", async () => {
  const w = windows({ viewport: { height: 900 }, inspectorOpen: true }), { env, post, mount } = w;
  for (let i = 1; i <= 5; i++) await post({ title: `Card ${i}`, timeout: 0 });
  const [pile] = await w.live();
  click(pile, "notification-pile-badge");
  assert.equal(pile.isClosed, false, "collapsed pile stays painted until expanded popup mounts");
  assert.equal(badge(pile), "+4", "detached pile keeps its +4 badge during handoff");
  const [expanded] = await w.live();
  assert.equal(pile.isClosed, true);

  // 5 -> 4: Clear / Show less fades out in Phase 1 and smoothly collapses 28 -> 4 px in Phase 2 so cards glide to the exact stackPanel baseline.
  const ord5 = plain(env.store.get(QUEUE)).expanded[0].order;
  const beforeSpacer = find(expanded.render(), "notification-stack-spacer").styles.h[0];
  click(expanded, `notification-dismiss-${ord5}`);
  const fadeFive = expanded.render();
  const fadeActions = find(fadeFive, "notification-stack-actions");
  assert.equal(fadeActions.styles.opacity[0], 0, "Clear / Show less fades out cleanly during Phase 1");
  assert.equal(fadeActions.styles.top[0], 4);
  assert.equal(fadeActions.styles.h[0], 28);
  assert.equal(fadeActions.transitions.opacity.duration, 100);
  await env.advanceTimers(100);
  const collapseFive = expanded.render();
  const collapseActions = find(collapseFive, "notification-stack-actions");
  assert.equal(collapseActions.styles.h[0], 4, "actions bar collapses to stackPanel bottom inset (SHADOW_PAD - STACK_GAP)");
  assert.deepEqual(collapseActions.styles.overflow_hidden, []);
  assert.deepEqual(plain(collapseActions.springs.height), { response: 260, damping: 0.92 });
  assert.equal(find(collapseFive, "notification-stack-spacer").styles.h[0], beforeSpacer + 70 + 24,
    "spacer absorbs both dismissed card (70 px) and collapsed actions bar (24 px) for zero-snap handoff");
  await env.advanceTimers(220);
  assert.equal(expanded.isClosed, false, "5->4 expanded popup stays painted during stackPanel boot");
  assert.equal(find(expanded.render(), "notification-scroll-list").childrenList.length, 4);
  assert.equal(find(expanded.render(), "notification-stack-actions").styles.h[0], 4);
  assert.equal(find(expanded.render(), "notification-stack-actions").styles.opacity[0], 0);
  const stack4 = await mount(env.overlays.length - 1, { settle: false });
  assert.equal(expanded.isClosed, false);
  await stack4.pumpLayout();
  assert.equal(expanded.isClosed, true);
  assert.equal(env.activeOverlays.size, 1);

  // 4 -> 3 -> 2 -> 1: every trim keeps surviving cards visible in the old window until the replacement paints Frame 1.
  let current = stack4;
  for (const expectedSurviving of [3, 2, 1]) {
    const dismissOrder = plain(env.store.get(QUEUE)).stacked[0].order;
    click(current, `notification-dismiss-${dismissOrder}`);
    await env.advanceTimers(320);
    assert.equal(current.isClosed, false, `handoff to ${expectedSurviving} keeps previous window painted`);
    assert.equal(find(current.render(), "notification-scroll-list").childrenList.length, expectedSurviving);
    const next = await mount(env.overlays.length - 1, { settle: false });
    await next.pumpLayout();
    assert.equal(current.isClosed, true);
    assert.equal(env.activeOverlays.size, 1);
    current = next;
  }
  assert.equal(current.props.settled, true);
  click(current, "notification-dismiss");
  await env.advanceTimers(100);
  assert.equal(env.activeOverlays.size, 0);

  // Rapid burst A -> B -> C before B mounts: C closes both B and A with zero leaked overlays.
  await post({ title: "A", timeout: 0 });
  const [singleA] = await w.live();
  await post({ title: "B", timeout: 0 });
  await post({ title: "C", timeout: 0 });
  assert.equal(singleA.isClosed, false, "A stays visible while burst replacements boot");
  const [stack3] = await w.live();
  assert.equal(singleA.isClosed, true);
  assert.equal(env.activeOverlays.size, 1);
  assert.equal(find(stack3.render(), "notification-scroll-list").childrenList.length, 3);

  // Growing a collapsed pile (+4 -> +5) and clicking +5 to expand both keep Frame 1 opaque (zero opacity-0 flash).
  await post({ title: "D", timeout: 0 });
  await post({ title: "E", timeout: 0 });
  const [pile5] = await w.live();
  await post({ title: "F", timeout: 0 });
  const pile6 = await mount(env.overlays.length - 1, { settle: false });
  assert.equal(pile6.props.settled, true, "pile update settles opaque on Frame 1 instead of flashing from opacity 0");
  assert.equal(pile6.render().styles.opacity[0], 1);
  assert.equal(pile6.render().styles.top[0], 0);
  await pile6.pumpLayout();
  assert.equal(pile5.isClosed, true);
  click(pile6, "notification-pile-badge");
  const expFrame1 = await mount(env.overlays.length - 1, { settle: false });
  assert.equal(expFrame1.render().styles.opacity[0], 1, "expanded root stays opaque on Frame 1 so hero card never flashes blank");
  await expFrame1.pumpLayout();
  assert.equal(pile6.isClosed, true);
});

test("checking renders a toast without scheduling work or writing to shared state", async () => {
  const { env, post } = windows({ checking: true, sharedInit: {
    [STACK]: [{ id: "host-1", session: "layout", bottom: 0, height: 60 }],
  } });
  const before = plain([...env.store]);
  const toast = await post({ fitHeight: true, body: "mac needs login; run hc machine login mac" });
  assert.ok(find(await toast.pumpLayout(), "notification-card"));
  hover(toast, true);
  click(toast, "notification-login-copy");
  click(toast, "notification-dismiss");
  assert.deepEqual(env.clipboard, []);
  assert.deepEqual(env.closedOverlays, []);
  assert.equal(toast.cx.notifies, 0);
  toast.close();
  assert.deepEqual(env.timers, []);
  assert.deepEqual(env.overlays, []);
  assert.deepEqual(plain([...env.store]), before);
});
