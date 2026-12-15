import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, element, find, findAll, findLayoutNode, mountHigUi, ok, plain } from "./e2e/harness.mjs";

test("selection travel accelerates across row distances and caps long jumps", async () => {
  const { higUi: { travelDuration, travelSpring, SELECTION_SPRING } } = await mountHigUi();
  const base = { response: 123, damping: 0.6, extra: true };
  for (const d of [0, 0.5, -0.99, NaN, undefined, "invalid"]) {
    assert.equal(travelDuration(d), 0);
    assert.equal(travelSpring(d), SELECTION_SPRING);
    assert.equal(travelSpring(d, base), base);
  }
  let speed = 0;
  for (const [d, ms] of [[1, 114], [24, 131], [38, 136], [76, 147], [152, 162], [304, 183], [570, 210], [950, 239], [1520, 240], [1e6, 240]]) {
    assert.equal(travelDuration(d), ms);
    assert.equal(travelDuration(-d), ms);
    assert.ok(d / ms > speed);
    speed = d / ms;
  }
  for (const [d, response] of [[1, 132], [38, 145], [304, 172], [1200, 200], [1e6, 200]]) {
    assert.deepEqual(plain(travelSpring(d)), { response, damping: 0.88 });
    assert.deepEqual(plain(travelSpring(-d, base)), { ...base, response });
  }
  assert.equal(base.response, 123);
});

function notifications(cx) {
  const targets = [];
  cx.notify = target => targets.push(target);
  return targets;
}

function scrollHandle() {
  return {
    y: 0,
    offset() { return { y: this.y }; },
    content_size: () => ({ height: 1000 }),
    viewport_size: () => ({ height: 200 }),
  };
}

test("thumb mounts once, paints every 8 ms, idles after 180 ms and releases on stop", async () => {
  const { env, inst, higUi: ui } = await mountHigUi();
  const { cx } = inst, targets = notifications(cx);
  const view = {}, id = "list", handle = scrollHandle();
  const start = () => ui.trackScrollThumb(view, id, handle, cx);
  start();
  const [thumb] = inst.entities, [tick] = env.activeTimers();
  assert.equal(tick.interval, 8);
  assert.deepEqual(targets, [undefined]);
  const layer = ui.pillScrollbar(element(), { id, handle, view });
  assert.ok(layer.childrenList.includes(thumb));
  const top = () => find(layer, "list-scroll-thumb").styles.top[0];
  let before = top();
  for (let i = 1; i <= 10; i++) {
    handle.y -= 40;
    await env.advanceTimers(7);
    assert.equal(targets.length, i);
    await env.advanceTimers(1);
    assert.equal(targets.length, i + 1);
    assert.equal(targets[i], thumb);
    assert.ok(top() > before);
    before = top();
  }
  await env.advanceTimers(179);
  assert.equal(tick.cancelled, false);
  assert.equal(targets.length, 11);
  await env.advanceTimers(5);
  assert.ok(tick.cancelled);
  assert.equal(targets.length, 11, "idle doesn't repaint an unchanged thumb");
  assert.equal(targets.at(-1), thumb);

  start();
  assert.equal(inst.entities.length, 1);
  const [resumed] = env.activeTimers();
  assert.equal(resumed.interval, 8);
  ui.stopScrollThumbs(view, cx);
  assert.ok(resumed.cancelled);
  assert.equal(thumb.released, false);
  const count = targets.length;
  handle.y -= 40;
  resumed.cb(cx);
  await env.advanceTimers(0);
  assert.equal(targets.length, count);
  assert.ok(thumb.released);
  assert.equal(view._scrollThumbState.size, 0);
  assert.deepEqual(env.activeTimers(), []);
});

test("drag samples every painted frame, coalesces a pending paint and stays active until mouse-up", async () => {
  const { env, inst, higUi: ui } = await mountHigUi();
  const { cx } = inst, targets = notifications(cx);
  const view = {}, id = "list", handle = scrollHandle();
  const layer = () => ui.pillScrollbar(element(), { id, handle, view });
  const native = find(layer(), "list-native-scrollbar");
  native.handlers.on_mouse_down({}, cx);
  const mounted = layer(), [thumb] = inst.entities;
  const [tick] = env.activeTimers();
  assert.equal(tick.interval, 8);
  for (let i = 1; i <= 3; i++) {
    handle.y -= 30;
    await env.advanceTimers(8);
    assert.equal(targets.length, i + 1);
    assert.equal(targets.at(-1), thumb);
    if (i < 3) assert.ok(find(mounted, "list-scroll-thumb"));
  }
  handle.y -= 30;
  await env.advanceTimers(8);
  assert.equal(targets.length, 4);
  await env.advanceTimers(8);
  assert.equal(targets.length, 5, "a missed paint cannot stall polling");
  native.handlers.on_mouse_move({ pressed_button: "left" }, cx);
  handle.y -= 30;
  await env.advanceTimers(8);
  assert.equal(targets.length, 6);
  assert.equal(targets.at(-1), thumb);
  await env.advanceTimers(200);
  assert.equal(tick.cancelled, false);
  native.handlers.on_window_mouse_up({}, cx);
  await env.advanceTimers(184);
  assert.ok(tick.cancelled);
  assert.equal(targets.at(-1), undefined, "unmount drag receiver");
  ui.stopScrollThumbs(view);
  assert.ok(thumb.released);
});

test("an explicit non-left move releases only its own drag, even after a repaint", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  const view = {}, id = "list", handle = scrollHandle();
  const bar = () => find(ui.pillScrollbar(element(), { id, handle, view }), "list-native-scrollbar").handlers;
  const first = bar();
  first.on_mouse_down({}, cx);
  const repainted = bar();
  first.on_mouse_move({}, cx);
  await env.advanceTimers(2000);
  assert.ok(ui.isScrollThumbActive(view, id), "missing button metadata is not a release");
  repainted.on_mouse_move({ pressed_button: null }, cx);
  assert.equal(ui.isScrollThumbActive(view, id), false);
  const second = bar();
  second.on_mouse_down({}, cx);
  first.on_mouse_move({ pressed_button: null }, cx);
  repainted.on_window_mouse_up({}, cx);
  assert.ok(ui.isScrollThumbActive(view, id), "a delayed move or up cannot retire the next drag");
  second.on_mouse_move({ pressed_button: "right" }, cx);
  assert.equal(ui.isScrollThumbActive(view, id), false);
  await env.advanceTimers(184);
  assert.deepEqual(env.activeTimers(), []);
  ui.stopScrollThumbs(view);
});

test("missing and throwing cx.new preserve 16 ms scroll and direct 40 ms input shake", async () => {
  for (const make of [undefined, () => { throw Error("unsupported"); }]) {
    const { env, inst, higUi: ui } = await mountHigUi();
    const { cx } = inst, targets = notifications(cx);
    cx.new = make;
    const view = {}, handle = scrollHandle();
    ui.trackScrollThumb(view, "list", handle, cx);
    const [tick] = env.activeTimers();
    assert.equal(tick.interval, 16);
    handle.y -= 40;
    await env.advanceTimers(15);
    assert.deepEqual(targets, [undefined]);
    await env.advanceTimers(1);
    assert.deepEqual(targets, [undefined, undefined]);
    ui.stopScrollThumbs(view);
    assert.ok(tick.cancelled);

    const shake = new ui.InputShake(), input = element();
    shake.init(cx);
    shake.trigger(cx);
    await env.advanceTimers(40);
    const wrapper = shake.wrap("field", input, cx);
    assert.equal(wrapper.childrenList[0], input);
    assert.deepEqual(wrapper.styles.left, [-3.5]);
    assert.deepEqual(plain(wrapper.transitions.left), { duration: 38, easing: "linear" });
    await env.advanceTimers(40);
    assert.deepEqual(shake.wrap("field", input).styles.left, [3.5]);
    assert.deepEqual(targets, Array(4).fill(undefined));
    shake.close();
    assert.deepEqual(env.activeTimers(), []);
  }
});

test("a retried thumb mount replaces the fallback timer without repeated parent paints", async () => {
  const { env, inst, higUi: ui } = await mountHigUi();
  const { cx } = inst, targets = notifications(cx);
  const view = {}, id = "list", handle = scrollHandle();
  const start = () => ui.trackScrollThumb(view, id, handle, cx);
  const create = cx.new;
  cx.new = () => { throw Error("busy"); };
  start();
  const [fallback] = env.activeTimers();
  cx.new = create;
  start();
  start();
  assert.ok(fallback.cancelled);
  assert.deepEqual(env.activeTimers().map(t => t.interval), [8]);
  handle.y -= 50;
  fallback.cb(cx);
  await env.advanceTimers(8);
  assert.deepEqual(targets, [undefined, undefined], "one fallback paint and one mount");
  const layer = ui.pillScrollbar(element(), { id, handle, view });
  assert.ok(find(layer, "list-scroll-thumb").styles.top[0] > 6);
  handle.y -= 50;
  const [replacement] = env.activeTimers();
  fallback.cb(cx);
  assert.equal(targets.length, 2, "retired callback cannot consume a mounted thumb sample");
  await env.advanceTimers(8);
  assert.equal(targets.length, 3);
  assert.equal(targets.at(-1), inst.entities[0]);
  env.now += 180;
  fallback.cb(cx);
  assert.equal(replacement.cancelled, false);
  assert.equal(targets.length, 3);
  ui.stopScrollThumbs(view);
  env.checking = true;
  const count = env.timers.length;
  start();
  assert.equal(env.timers.length, count);
  ui.stopScrollThumbs(view);
});

test("shake reuses the child across steps and retriggers, drops stale callbacks and releases once", async () => {
  const { env, inst, higUi: ui } = await mountHigUi();
  const { cx } = inst, targets = notifications(cx);
  const shake = new ui.InputShake();
  shake.init(cx);
  shake.init(cx);
  const child = shake.wrap("field", element(), cx);
  assert.equal(child, inst.entities[0]);
  const input = element();
  assert.equal(shake.wrap("field", input, cx), child);
  shake.trigger(cx);
  for (const [i, offset] of [-3.5, 3.5, -2.5, 2.5, 0].entries()) {
    await env.advanceTimers(39);
    assert.equal(targets.length, i);
    await env.advanceTimers(1);
    assert.equal(targets.length, i + 1);
    assert.equal(targets[i], child);
    const field = find(child, "field");
    assert.deepEqual(field.styles.left, [offset]);
    assert.equal(field.childrenList[0], input);
    assert.equal(field.transitions.left.duration, 38);
  }
  assert.deepEqual(env.activeTimers(), []);
  shake.trigger(cx);
  await env.advanceTimers(40);
  const stale = shake.timer;
  shake.trigger(cx);
  assert.ok(stale.cancelled);
  assert.equal(targets.length, 7, "retrigger explicitly resets the retained offset");
  assert.equal(targets.at(-1), child);
  stale.cb(cx);
  assert.equal(shake.offset, 0);
  assert.equal(targets.length, 7);
  await env.advanceTimers(40);
  assert.equal(targets.length, 8);
  assert.equal(targets.at(-1), child);
  assert.equal(inst.entities.length, 1);

  const pending = shake.timer, after = cx.timer.after;
  let releases = 0;
  child.release = () => { releases++; };
  cx.timer.after = (ms, cb, opts) => {
    assert.equal(ms, 0);
    assert.equal(opts.owner, null);
    return after(ms, cb);
  };
  shake.close(cx);
  shake.close(cx);
  cx.timer.after = after;
  assert.ok(pending.cancelled);
  pending.cb(cx);
  assert.equal(shake.entity, null);
  assert.equal(find(child, "field"), null);
  assert.equal(releases, 0);
  await env.advanceTimers(200);
  assert.equal(releases, 1);
  assert.equal(targets.length, 8);

  const direct = shake.wrap("field", input);
  assert.equal(direct.childrenList[0], input);
  shake.trigger(cx);
  await env.advanceTimers(40);
  assert.equal(targets.length, 9);
  assert.equal(targets.at(-1), undefined);
  shake.close();
});

test("Reduce Motion cancels immediately on wrap or child paint and at the next unattended step", async () => {
  for (const path of ["wrap", "child", "timer"]) {
    const { env, inst, higUi: ui } = await mountHigUi();
    const { cx } = inst, targets = notifications(cx);
    const shake = new ui.InputShake();
    shake.init(cx);
    const child = shake.wrap("field", element(), cx);
    shake.trigger(cx);
    await env.advanceTimers(40);
    const pending = shake.timer;
    env.store.set(ui.systemKey, { reduceMotion: true });
    if (path === "timer") await env.advanceTimers(40);
    const frame = path === "wrap" ? shake.wrap("field", element(), cx) : child;
    const field = find(frame, "field");
    assert.deepEqual(field.styles.left, [0]);
    assert.equal(field.transitions.left.duration, 0);
    assert.equal(shake.timer, null);
    assert.equal(pending.active, false);
    pending.cb(cx);
    shake.trigger(cx);
    await env.advanceTimers(200);
    assert.equal(targets.length, path === "child" ? 1 : 2);
    assert.ok(targets.every(target => target === child));
    assert.deepEqual(env.activeTimers(), []);
    shake.close();
    assert.ok(child.released);
  }
});

test("render rejects cx.new and wrapping without init stays direct even on an entity host", async () => {
  const { inst, higUi: ui } = await mountHigUi();
  const shake = new ui.InputShake();
  inst.view.render = cx => shake.wrap("field", element(), cx);
  assert.equal(inst.render().elementId, "field");
  inst.view.render = cx => cx.new(class {});
  assert.throws(() => inst.render(), /cx.new allocated during render/);
  assert.equal(inst.entities.length, 0);
});

test("child render rejects cx.new and restores allocation after a thrown render", async () => {
  const { inst, higUi: ui } = await mountHigUi();
  const shake = new ui.InputShake();
  shake.init(inst.cx);
  shake.entity.instance.render = cx => cx.new(class {});
  assert.throws(() => shake.entity.childrenList, /cx.new allocated during render/);
  assert.equal(inst.entities.length, 1);
  inst.cx.new(class {}).release();
  shake.close();
});

const head = "a".repeat(40);

test("Git Create Branch and Reset expose selection on focusable native flex controls", async () => {
  assert.throws(() => element("h_flex").aria_checked(false), /unknown element method aria_checked/);
  for (const [type, role, id, other] of [
    ["createBranch", "check_box", "gd-check-checkout", "gd-check-checkout"],
    ["reset", "radio_button", "gd-choice-soft", "gd-choice-mixed"],
  ]) {
    const env = createHostEnv();
    const inst = await env.mount("echo-git", {
      role: "dialog", action: { type, hash: head, short: "aaaaaaa" }, ctx: { root: "/repo", current: "main", head },
    });
    const control = () => find(inst.render(), id);
    const row = control();
    assert.deepEqual(row.styles.role, [role]);
    assert.deepEqual(row.styles.tab_stop, [true]);
    assert.ok(row.styles.track_focus && row.styles.focus && row.styles.accessibility_label);
    assert.deepEqual(row.styles.aria_selected, [false]);
    row.handlers.on_key_down({ keystroke: "space" }, inst.cx);
    assert.deepEqual(control().styles.aria_selected, [true]);
    find(inst.render(), other).handlers.on_click({}, inst.cx);
    assert.deepEqual(control().styles.aria_selected, [false]);
    assert.deepEqual(env.execs, []);
    inst.close();
    await env.advanceTimers(0);
  }
});

test("Git dialog heights preserve the Add Tag validation inset and size Create Branch and Reset", async () => {
  const env = createHostEnv();
  const action = { type: "addTag", hash: head, short: "aaaaaaa" }, ctx = { root: "/repo", current: "main", head };
  const inst = await env.mount("echo-git", { role: "dialog", action, ctx });
  const { openDialog } = await inst.evaluateFile("act.js");
  const { dialogFor, dialogHeight } = await inst.evaluateFile("git.js");
  openDialog(action, ctx);
  const [overlay] = env.overlays;
  assert.equal(overlay.width, 484);
  for (const [type, card, height] of [["createBranch", 274, 338], ["reset", 392, 456],
    ["resetUncommitted", 350, 414], ["deleteBranch", 277, 341]]) {
    const request = { ...action, type };
    assert.equal(dialogHeight(dialogFor(request, ctx)), card);
    openDialog(request, ctx);
    assert.equal(env.overlays.at(-1).height, height);
  }
  env.viewport.width = 600;
  openDialog(action, ctx);
  assert.equal(env.overlays.at(-1).height, overlay.height + 32 + 8, "narrow Add Tag reserves a second button and gap");
  env.viewport.width = 1280;
  find(inst.render(), "gd-ok").handlers.on_click({}, inst.cx);
  const frame = inst.render();
  const pill = find(frame, "gd-error-pill");
  assert.deepEqual(pill.childrenList, ["Tag name is empty."]);
  const inset = find(frame, "git-graph-dialog-card").styles.p[0];
  // Native Add Tag measured 215 pt to the last input before removing 5 pt per label.
  const ok = find(frame, "gd-ok");
  const footer = find(frame, "git-graph-dialog-card").childrenList.find(n => n.childrenList.includes(ok));
  assert.deepEqual(footer.styles.pt, [12]);
  const buttonBottom = 205 + pill.styles.mt[0] + 32 + footer.styles.pt[0] + ok.styles.h[0];
  assert.equal(overlay.height - 2 * frame.styles.p[0] - buttonBottom, inset);
  assert.equal(inset, 12);
  const remotes = Array.from({ length: 40 }, (_, i) => "remote-" + i);
  openDialog({ type: "push", name: "topic" }, { ...ctx, remotes });
  assert.equal(env.overlays.at(-1).height, env.viewport.height - 24);
  env.viewport.width = 639;
  assert.deepEqual(find(inst.render(), "gd-ok").styles.w_full, []);
  assert.deepEqual(find(inst.render(), "gd-body").styles.overflow_y_scroll, []);
  assert.deepEqual(env.execs, []);
  inst.close();
  await env.advanceTimers(0);
});

for (const [mod, id, props] of [
  ["git", "gd-inputs-shake", { role: "dialog", action: { type: "addTag", hash: head, short: "aaaaaaa" }, ctx: { root: "/repo", current: "main", head } }],
  ["menu", "worktree-input-shake", { role: "worktree", action: "new", space: "space-1", folder: "/repo" }],
]) {
  test(mod + " allocates once in init and repaints the retained inputs on focus, style and shake changes", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-" + mod, { ...props, overlay: "dialog" });
    const dialog = inst.view.part ?? inst.view.worktree;
    assert.equal(inst.entities.length, 1, "child exists before the first render");
    const [child] = inst.entities;
    assert.equal(dialog.shake.entity, child);
    await env.advanceTimers(0);
    const frame = inst.render();
    const input = () => findAll(find(frame, id), n => n.kind === "input")[0];
    const first = input();
    assert.equal(first.inputState, inst.inputStates[0]);
    assert.equal(findAll(find(frame, id), n => n.kind === "input").length, mod === "git" ? 2 : 1);
    const targets = notifications(inst.cx);
    first.inputState.set_value("audit-text");
    first.inputState.set_selected_range({ start: 1, end: 5 });
    first.inputState.blur();
    assert.deepEqual(input().styles.border, [1]);
    first.inputState.focus();
    assert.deepEqual(input().styles.border, [1.5]);
    assert.equal(targets.length, 2);
    assert.ok(targets.every(target => target === child));
    env.setTheme("echo-light");
    assert.notDeepEqual(input().styles.bg, first.styles.bg, "child paint reads live appearance before parent repaint");
    inst.render();
    inst.render();
    assert.equal(targets.length, 2, "no notification during parent render");
    await env.advanceTimers(0);
    assert.equal(targets.length, 3);
    assert.equal(targets.at(-1), child);
    assert.notDeepEqual(input().styles.bg, first.styles.bg);
    assert.deepEqual(input().styles.shadow_sm, []);
    dialog.showError("Invalid input", inst.cx);
    inst.render();
    targets.length = 0;
    for (const offset of [-3.5, 3.5, -2.5, 2.5, 0]) {
      await env.advanceTimers(40);
      assert.deepEqual(find(frame, id).styles.left, [offset]);
    }
    assert.equal(targets.length, 5);
    assert.ok(targets.every(target => target === child));
    assert.notEqual(input(), first);
    assert.equal(input().inputState, first.inputState);
    assert.equal(input().inputState.value(), "audit-text");
    assert.deepEqual(input().inputState.selected_range(), { start: 1, end: 5 });
    assert.equal(inst.entities.length, 1);
    env.setTheme("echo-dark");
    inst.render();
    inst.close();
    assert.equal(child.released, false, "dialog forwards close context for deferred release");
    await env.advanceTimers(200);
    assert.ok(child.released);
    assert.ok(first.inputState.released);
    assert.equal(targets.length, 5, "pending style refresh dies with the dialog");
  });
}

function watchWrites(env, ...keys) {
  const writes = [], set = env.store.set.bind(env.store);
  env.store.set = (key, value) => {
    if (keys.includes(key)) writes.push(plain(value));
    return set(key, value);
  };
  return writes;
}

const watchMotionWrites = (env, ui) => watchWrites(env, ui.inspectorMotionKey, ui.sidebarMotionKey);
const settledSignal = "echo.inspector-settled";
const settledKey = (space, view = "files", tab = "tab-" + space) => JSON.stringify({ view, space, tab });
const settlementOptions = {
  inspectorOpen: true, panes: [], focused: null,
  exec: (bin, args) => bin === "sh" ? ok(args[3] + "\0") : undefined,
  spaces: ["A", "B", "C"].map(id => ({ id, active: id === "A", tabs: [{ id: "tab-" + id, active: true }] })),
};

async function settlementHost() {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", settlementOptions);
  const writes = watchWrites(env, settledSignal);
  const select = (id, ready = true) => {
    env.run("space.select", { id });
    ui.settleInspector("files", id, ready, cx);
  };
  select("A");
  assert.deepEqual(writes, [settledKey("A")], "first mount is synchronous");
  assert.equal(env.timers.length, 0);
  writes.length = 0;
  return { env, cx, ui, writes, select };
}

test("inspector settlement uses one fixed 260 ms deadline through repeated warm renders", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B");
  for (const ms of [0, 100, 159]) {
    await env.advanceTimers(ms);
    ui.settleInspector("files", "B", true, cx);
    assert.deepEqual(writes, []);
    assert.equal(env.timers.length, 1);
    assert.equal(env.activeTimers().length, 1);
  }
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("B")]);
  assert.equal(env.activeTimers().length, 0);
});

test("inspector settlement counts cold read time and gates snapshots with the old key", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  const snapshots = new ui.InspectorSnapshots("files", "revision", async () => null);
  const warm = () => snapshots.update([{ key: "A", space: "A", cwd: "/A" }], cx);
  select("B", false);
  assert.deepEqual(writes, []);
  assert.equal(env.store.get(settledSignal), settledKey("A"));
  assert.equal(env.activeTimers().length, 0);
  await env.advanceTimers(100);
  ui.settleInspector("files", "B", true, cx);
  assert.deepEqual(env.activeTimers().map(t => t.ms), [160]);
  await env.advanceTimers(159);
  warm();
  assert.ok(!snapshots.background);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("B")]);
  warm();
  assert.equal(snapshots.background.item.key, "A");
  await env.advanceTimers(0);
});

test("inspector settlement is immediate after a slow read, same-key refresh or external clear", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B", false);
  await env.advanceTimers(320);
  ui.settleInspector("files", "B", true, cx);
  ui.settleInspector("files", "B", false);
  ui.settleInspector("files", "B", false);
  ui.settleInspector("files", "B", true, cx);
  env.store.delete(settledSignal);
  ui.settleInspector("files", "B", true, cx);
  const b = settledKey("B");
  assert.deepEqual(writes, [b, null, b, b]);
  assert.equal(env.timers.length, 0);
});

test("inspector settlement drops B and settles C at 410 ms even if B's callback runs", async () => {
  const { env, cx, writes, select } = await settlementHost();
  select("B");
  const [b] = env.activeTimers();
  await env.advanceTimers(150);
  select("C");
  assert.ok(b.cancelled);
  b.cb(cx);
  await env.advanceTimers(259);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("C")]);
});

test("inspector settlement reuses A on a round trip but clears A when it becomes unready", async () => {
  const { env, ui, writes, select } = await settlementHost();
  select("B");
  await env.advanceTimers(100);
  select("A");
  assert.equal(env.activeTimers().length, 0);
  assert.deepEqual(writes, []);
  ui.settleInspector("files", "A", false);
  await env.advanceTimers(300);
  assert.deepEqual(writes, [null]);
});

test("inspector settlement cancels on readiness loss and rejects stale callbacks after same-key rearm", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B");
  const [old] = env.activeTimers();
  await env.advanceTimers(80);
  ui.settleInspector("files", "B", false);
  assert.equal(env.activeTimers().length, 0);
  old.cb(cx);
  ui.settleInspector("files", "B", true, cx);
  old.cb(cx);
  assert.deepEqual(writes, []);
  assert.deepEqual(env.activeTimers().map(t => t.ms), [180]);
  await env.advanceTimers(180);
  assert.deepEqual(writes, [settledKey("B")]);
});

test("inspector settlement starts a fresh window on a tab change in the same space", async () => {
  const { env, cx, ui, writes } = await settlementHost();
  env.spaces[0].tabs.push({ id: "second" });
  env.run("tab.select", { id: "second" });
  ui.settleInspector("files", "A", true, cx);
  await env.advanceTimers(259);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("A", "files", "second")]);
});

test("inspector settlement bypasses the delay without a timer or with Reduce Motion", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B");
  ui.settleInspector("files", "B");
  assert.deepEqual(writes, [settledKey("B")]);
  assert.equal(env.activeTimers().length, 0);
  select("C");
  env.store.set(ui.systemKey, { reduceMotion: true });
  ui.settleInspector("files", "C", true, cx);
  select("A");
  assert.equal(env.activeTimers().length, 0);
  await env.advanceTimers(300);
  assert.deepEqual(writes, ["B", "C", "A"].map(id => settledKey(id)));
});

test("inspector settlement ignores checking, mismatched calls and already settled targets", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  env.checking = true;
  ui.settleInspector("files", "A", false);
  select("B");
  ui.settleInspector("files", "B");
  assert.deepEqual(writes, []);
  assert.equal(env.timers.length, 0);
  env.checking = false;
  ui.settleInspector("source-control", "B", true, cx);
  assert.deepEqual(writes, []);
  select("B");
  ui.settleInspector("files", "A", true, cx);
  assert.equal(env.activeTimers().length, 0);
  select("B");
  env.store.set(settledSignal, settledKey("B"));
  ui.settleInspector("files", "B", true, cx);
  assert.equal(env.activeTimers().length, 0);
  await env.advanceTimers(300);
  assert.deepEqual(writes, [settledKey("B")]);
});

test("inspector settlement caps the remaining delay if the clock moves backwards", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B", false);
  env.now -= 50;
  ui.settleInspector("files", "B", true, cx);
  assert.deepEqual(env.activeTimers().map(t => t.ms), [260]);
  await env.advanceTimers(260);
  assert.deepEqual(writes, [settledKey("B")]);
});

test("inspector settlement rechecks visibility, tab, checking and the shared key at expiry", async () => {
  for (const change of ["hide", "view", "space", "tab", "checking", "minimize", "published"]) {
    const { env, ui, writes, select } = await settlementHost();
    select("B");
    if (change === "hide") env.run("layout.hide", { id: "inspector" });
    if (change === "view") ui.inspectorStack().active = "source-control";
    if (change === "space") env.run("space.select", { id: "A" });
    if (change === "tab") env.spaces[1].tabs[0].id = "other";
    if (change === "checking") env.checking = true;
    if (change === "minimize") env.windowState.visible = false;
    if (change === "published") env.store.set(settledSignal, settledKey("B"));
    writes.length = 0;
    await env.advanceTimers(260);
    assert.deepEqual(writes, [], change);
    assert.equal(env.activeTimers().length, 0, change);
  }
});

test("inspector settlement cancellation is per view, preserves history and reset clears all views", async () => {
  const { env, cx, ui, writes, select } = await settlementHost();
  select("B");
  const [first] = env.activeTimers();
  ui.cancelInspectorSettlement("source-control");
  assert.ok(env.activeTimers()[0] === first);
  ui.cancelInspectorSettlement("files");
  assert.equal(env.activeTimers().length, 0);
  first.cb(cx);
  assert.deepEqual(writes, []);
  select("C");
  assert.equal(env.activeTimers().length, 1);
  ui.inspectorStack().active = "source-control";
  ui.settleInspector("source-control", "C", true, cx);
  env.run("space.select", { id: "B" });
  ui.settleInspector("source-control", "B", true, cx);
  assert.equal(env.activeTimers().length, 2);
  ui.resetInspectorSettlement();
  assert.equal(env.activeTimers().length, 0);
  await env.advanceTimers(300);
  assert.deepEqual(writes, [settledKey("C", "source-control"), null]);
  env.run("space.select", { id: "A" });
  ui.settleInspector("source-control", "A", true, cx);
  assert.equal(writes.at(-1), settledKey("A", "source-control"));
  env.checking = true;
  ui.resetInspectorSettlement();
  assert.equal(writes.length, 3);
});

for (const view of ["files", "source-control"]) {
  test("inspector settlement in " + view + " defers cold renders and cancels on hide and close", async () => {
    const env = createHostEnv({
      ...settlementOptions,
      routes: [{ prefix: ["rev-parse", "--show-toplevel"], handler: () => ok("/B\n") }],
    });
    env.spaces[1].folder = "/B";
    findLayoutNode(env.layout, "inspector-body").active = view;
    const files = view === "files";
    const inst = await env.mount("echo-" + (files ? "files" : "git"), { mode: "sidebar", glassInspector: true });
    const follow = () => files ? inst.view.follow(inst.cx) : inst.view.part.selectSource(inst.cx);
    const writes = watchWrites(env, settledSignal);
    inst.render();
    assert.deepEqual(writes, [settledKey("A", view)]);
    writes.length = 0;
    env.run("space.select", { id: "B" });
    follow();
    await env.advanceTimers(100);
    inst.render();
    assert.equal(files ? inst.view.root : inst.view.part.sourceUnit.root, "/B");
    await env.advanceTimers(159);
    assert.deepEqual(writes, []);
    await env.advanceTimers(1);
    assert.deepEqual(writes, [settledKey("B", view)]);

    env.run("space.select", { id: "C" });
    follow();
    inst.render();
    const pending = () => env.activeTimers().filter(t => t.ms === 260);
    assert.equal(pending().length, 1);
    env.run("layout.hide", { id: "inspector" });
    follow();
    assert.equal(pending().length, 0);
    env.run("layout.show", { id: "inspector" });
    inst.render();
    assert.equal(pending().length, 1);
    inst.close();
    assert.equal(env.activeTimers().length, 0);
    await env.advanceTimers(300);
    assert.deepEqual(writes, [settledKey("B", view)]);
  });
}

test("inspector settlement in Files defers an unchanged cached read without another render", async () => {
  const env = createHostEnv(settlementOptions);
  env.spaces[0].folder = "/A";
  const inst = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  inst.render();
  env.run("space.select", { id: "B" });
  inst.view.follow(inst.cx);
  inst.render();
  await env.advanceTimers(260);
  assert.equal(env.store.get(settledSignal), settledKey("B"));
  const writes = watchWrites(env, settledSignal);
  env.run("space.select", { id: "A" });
  inst.view.follow(inst.cx);
  await env.advanceTimers(0);
  assert.equal(inst.view.treeSession.busy, false);
  await env.advanceTimers(259);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("A")]);
  inst.close();
});

async function filesSettlementHost() {
  const env = createHostEnv(settlementOptions);
  env.spaces[0].folder = "/A";
  env.spaces[0].tabs.push({ id: "second" });
  const inst = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  inst.render();
  assert.equal(env.store.get(settledSignal), settledKey("A"));
  const reads = [];
  env.execHandler = (bin, args) => {
    if (bin !== "sh" || args[2] !== "files" || args[3] !== "/A") return settlementOptions.exec(bin, args);
    const read = Promise.withResolvers();
    reads.push(read);
    return read.promise;
  };
  return { env, inst, reads, writes: watchWrites(env, settledSignal) };
}

async function settlementWorkers(env) {
  const files = await env.mount("echo-files", { mode: "snapshots" });
  const git = await env.mount("echo-git", { role: "snapshots" });
  const { fileSnapshots } = await files.evaluateFile("files/reads.js");
  const { sourceSnapshots } = await git.evaluateFile("source-snapshots.js");
  const attempts = () => [fileSnapshots.attempted.size, sourceSnapshots.attempted.size];
  return { files, git, fileSnapshots, sourceSnapshots, attempts };
}

for (const delay of [1, 50, 259]) {
  test("inspector settlement waits for a watch queued at +" + delay + " ms without another render", async () => {
    const { env, inst, reads, writes } = await filesSettlementHost();
    env.spaces[1].folder = "/B";
    const { files, git, attempts } = await settlementWorkers(env);
    await env.advanceTimers(700); // Both workers first poll 300 ms after the tab switch.
    const start = env.now;
    env.run("tab.select", { id: "second" });
    inst.render();
    await env.advanceTimers(delay);
    inst.view.treeSession.watch.trigger(["/A/file"]);
    await env.advanceTimers(0);
    assert.ok(inst.view.treeSession.pending && !inst.view.treeSession.busy);
    await env.advanceTimers(260 - delay);
    assert.deepEqual(writes, []);
    await env.advanceTimers(40);
    assert.ok(files.view.warming && git.view.warming);
    assert.deepEqual(attempts(), [0, 0]);
    assert.equal(reads.length, 0);
    await env.advanceTimers(delay + 750 - 300);
    assert.equal(reads.length, 1);
    await env.advanceTimers(60);
    assert.deepEqual(writes, []);
    reads[0].resolve(ok("/A\0"));
    await env.advanceTimers(0);
    assert.equal(env.now - start, delay + 810);
    assert.deepEqual(writes, [settledKey("A", "files", "second")]);
    files.render();
    git.render();
    await env.advanceTimers(0);
    assert.deepEqual(attempts(), [1, 1]);
    files.close();
    git.close();
    inst.close();
  });
}

test("inspector settlement cancels an armed timer when the watch queues while minimized", async () => {
  const { env, inst, writes } = await filesSettlementHost();
  env.run("tab.select", { id: "second" });
  inst.render();
  const armed = env.activeTimers().find(t => t.ms === 260);
  env.windowState.visible = false;
  inst.view.treeSession.watch.trigger(["/A/file"]);
  await env.advanceTimers(0);
  assert.ok(armed.cancelled);
  env.windowState.visible = true;
  await env.advanceTimers(260);
  assert.deepEqual(writes, []);
  inst.close();
});

for (const followUp of ["watch", "manual"]) {
  test("inspector settlement after reopening waits for the unchanged " + followUp + " follow-up", async () => {
    const { env, inst, reads, writes } = await filesSettlementHost();
    const { view, cx } = inst, session = view.treeSession;
    session.watch.trigger(["/A/file"]);
    await env.advanceTimers(0);
    await env.advanceTimers(700);
    env.run("tab.select", { id: "second" });
    inst.render();
    await env.advanceTimers(50);
    assert.equal(reads.length, 1);
    await env.advanceTimers(50);
    env.run("layout.hide", { id: "inspector" });
    inst.render();
    await env.advanceTimers(50);
    env.run("layout.show", { id: "inspector" });
    inst.render();
    await env.advanceTimers(0);
    if (followUp === "manual") view.refresh(cx, true);
    else session.watch.trigger(["/A/file"]);
    await env.advanceTimers(50);
    assert.ok(session.busy && session.pending);
    reads[0].resolve(ok("/A\0"));
    await env.advanceTimers(0);
    if (followUp === "watch") {
      assert.ok(session.pending && !session.busy);
      inst.render();
      await env.advanceTimers(750);
    }
    assert.equal(reads.length, 2);
    assert.ok(session.busy);
    await env.advanceTimers(260);
    assert.deepEqual(writes, []);
    const before = cx.notifies;
    reads[1].resolve(ok("/A\0"));
    await env.advanceTimers(0);
    assert.equal(cx.notifies - before, followUp === "manual" ? 1 : 0);
    if (cx.notifies > before) {
      assert.deepEqual(writes, []);
      inst.render();
    }
    assert.deepEqual(writes, [settledKey("A", "files", "second")]);
    inst.close();
  });
}

test("inspector settlement pauses an armed timer through a queued watch follow-up without hiding", async () => {
  const { env, inst, reads, writes } = await filesSettlementHost();
  env.run("tab.select", { id: "second" });
  inst.render();
  const pending = env.activeTimers().find(timer => timer.ms === 260);
  await env.advanceTimers(50);
  inst.view.refresh(inst.cx);
  await env.advanceTimers(0);
  inst.view.queueRefresh(inst.cx, ["/A/file"]);
  reads[0].resolve(ok("/A\0"));
  await env.advanceTimers(0);
  assert.ok(pending.cancelled);
  pending.cb(inst.cx);
  await env.advanceTimers(750);
  assert.deepEqual(writes, []);
  reads[1].resolve(ok("/A\0"));
  await env.advanceTimers(0);
  assert.deepEqual(writes, [settledKey("A", "files", "second")]);
  inst.close();
});

test("inspector settlement observes a busy Files tab before its silent watch read finishes", async () => {
  const { env, inst, reads, writes } = await filesSettlementHost();
  inst.view.treeSession.watch.trigger(["/A/file"]);
  await env.advanceTimers(0);
  await env.advanceTimers(750);
  assert.equal(reads.length, 1);
  env.run("tab.select", { id: "second" });
  inst.render();
  await env.advanceTimers(100);
  reads[0].resolve(ok("/A\0"));
  await env.advanceTimers(159);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("A", "files", "second")]);
  inst.close();
});

test("inspector settlement restarts at the final B after a busy cached A detour without a paint", async () => {
  const { env, inst, reads, writes } = await filesSettlementHost();
  const follow = id => {
    env.run("space.select", { id });
    inst.view.follow(inst.cx);
  };
  follow("B");
  inst.render();
  const first = env.activeTimers().find(timer => timer.ms === 260);
  await env.advanceTimers(100);
  follow("A");
  await env.advanceTimers(0);
  assert.ok(inst.view.entries.has("") && inst.view.treeSession.busy);
  assert.equal(reads.length, 1);
  assert.ok(first.cancelled);
  assert.deepEqual(writes, []);
  await env.advanceTimers(50);
  follow("B");
  inst.render();
  reads[0].resolve(ok("/A\0"));
  first.cb(inst.cx);
  await env.advanceTimers(259);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("B")]);
  inst.close();
});

for (const delay of [100, 320]) {
  test("inspector settlement waits for Git when a tab shows partial results for " + delay + " ms", async () => {
    const status = Promise.withResolvers();
    const env = createHostEnv({
      ...settlementOptions,
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: () => ok("/B\n") },
        { prefix: ["status", "--porcelain=v1"], handler: () => status.promise },
      ],
    });
    findLayoutNode(env.layout, "inspector-body").active = "source-control";
    env.spaces[1].folder = "/B";
    env.spaces[1].tabs.push({ id: "second" });
    const git = await env.mount("echo-git", { glassInspector: true });
    git.render();
    const writes = watchWrites(env, settledSignal);
    env.run("space.select", { id: "B" });
    git.view.part.selectSource(git.cx);
    await env.advanceTimers(0);
    await env.advanceTimers(500);
    env.run("tab.select", { id: "second" });
    git.render();
    assert.ok(git.view.part.sourceUnit?.partial);
    await env.advanceTimers(delay);
    assert.deepEqual(writes, []);
    status.resolve(ok());
    await env.advanceTimers(0);
    git.render();
    assert.equal(git.view.part.sourceUnit.state, "ready");
    if (delay < 260) {
      await env.advanceTimers(259 - delay);
      assert.deepEqual(writes, []);
      await env.advanceTimers(1);
    }
    assert.deepEqual(writes, [settledKey("B", "source-control", "second")]);
    git.close();
  });
}

test("inspector settlement defers returning to each saved view after another view published", async () => {
  const env = createHostEnv(settlementOptions);
  env.store.set("echo.inspector-records", {
    A: { open: true, view: "files" }, B: { open: true, view: "source-control" },
  });
  const files = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  const git = await env.mount("echo-git", { glassInspector: true });
  const ui = await files.evaluateFile("hig-ui.js");
  const paint = () => { files.render(); git.render(); };
  paint();
  assert.equal(env.store.get(settledSignal), settledKey("A"));
  ui.selectWithInspector("B");
  paint();
  assert.equal(env.store.get(settledSignal), settledKey("B", "source-control"));
  const writes = watchWrites(env, settledSignal);
  for (const [id, view] of [["A", "files"], ["B", "source-control"]]) {
    ui.selectWithInspector(id);
    paint();
    await env.advanceTimers(259);
    assert.deepEqual(writes, []);
    await env.advanceTimers(1);
    assert.deepEqual(writes.splice(0), [settledKey(id, view)]);
  }
  files.close();
  git.close();
});

test("inspector settlement survives a same-key reopen and non-sidebar Files closes in the same VM", async () => {
  const env = createHostEnv(settlementOptions);
  const files = await env.mount("echo-files", { mode: "sidebar", glassInspector: true });
  files.render();
  const writes = watchWrites(env, settledSignal);
  env.run("layout.hide", { id: "inspector" });
  files.render();
  env.run("layout.show", { id: "inspector" });
  files.render();
  await env.advanceTimers(0);
  assert.ok(!env.activeTimers().some(t => t.ms === 260));
  env.run("space.select", { id: "B" });
  files.view.follow(files.cx);
  files.render();
  const pending = env.activeTimers().find(t => t.ms === 260);
  for (const mode of ["viewer", "snapshots", "menu", "open-file"]) {
    const copy = new files.exports.default();
    copy.mode = mode;
    await copy.close();
    assert.ok(!pending.cancelled, mode);
  }
  await env.advanceTimers(259);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("B")]);
  files.close();
});

test("inspector settlement wakes both active snapshot workers on the 260 ms broadcast", async () => {
  const { env, writes, select } = await settlementHost();
  env.spaces[0].folder = "/A";
  env.spaces[1].folder = "/B";
  const { files, git, fileSnapshots, sourceSnapshots, attempts } = await settlementWorkers(env);
  await env.advanceTimers(850);
  select("B");
  await env.advanceTimers(150);
  assert.ok(files.view.warming && git.view.warming);
  assert.deepEqual(attempts(), [0, 0]);
  await env.advanceTimers(109);
  assert.deepEqual(writes, []);
  await env.advanceTimers(1);
  assert.deepEqual(writes, [settledKey("B")]);
  // The harness leaves shared-state broadcast renders to the test.
  files.render();
  git.render();
  await env.advanceTimers(0);
  assert.deepEqual(attempts(), [1, 1]);
  assert.deepEqual([fileSnapshots.records.size, sourceSnapshots.records.size], [1, 1]);
  files.close();
  git.close();
});

test("selectWithInspector only broadcasts for a panel change, pending switch or masked motion", async () => {
  const key = "echo.inspector-switch";
  const records = "echo.inspector-records";
  for (const [scenario, expected] of [
    ["matched", 0], ["hidden", 0], ["idle", 0], ["enter", 0], ["reveal", 0],
    ["changed", 1], ["pending", 1], ["exit", 1], ["view", 1], ["expired view", 1], ["seed", 1], ["reopen", 1],
  ]) {
    const open = scenario !== "hidden";
    const { env, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: open });
    env.spaces.push({ id: "next", tabs: [] });
    if (scenario === "changed") env.store.set(records, { next: { open: false, view: "files" } });
    else if (scenario === "pending") env.store.set(key, { to: "old" });
    else if (scenario === "expired view") env.store.set(ui.inspectorMotionKey,
      { kind: "view", space: "space-1", at: env.now - 100, serial: 4 });
    else if (scenario === "reopen") env.store.set(ui.inspectorMotionKey,
      { kind: "exit", space: "next", at: env.now - 1600, serial: 4 });
    else if (!["matched", "hidden"].includes(scenario)) env.store.set(ui.inspectorMotionKey, {
      kind: scenario === "seed" ? "reveal" : scenario, at: env.now, serial: 4,
      space: "space-1", seed: scenario === "seed" || scenario === "idle",
    });
    const writes = [], set = env.store.set.bind(env.store);
    env.store.set = (name, value) => {
      if (name === key) writes.push(value);
      return set(name, value);
    };
    ui.selectWithInspector("next");
    assert.equal(env.spaces[1].active, true, scenario);
    assert.equal(writes.length, expected, scenario);
    if (expected) {
      assert.equal(writes[0].from, "space-1");
      assert.equal(writes[0].to, "next");
    } else {
      assert.equal(env.store.get(records).next.open, open);
      ui.followInspector(env.spaces[1], findLayoutNode(env.layout, "inspector"), "space-1");
      assert.deepEqual(writes, [], scenario);
    }
  }
});

test("foreign live views and exits cannot override the current stack before reconciliation", async () => {
  const { env, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  env.spaces.push({ id: "next", tabs: [] });
  for (const kind of ["view", "exit"]) {
    env.store.set(ui.inspectorMotionKey, { kind, at: env.now, space: "next", serial: 7, view: "source-control" });
    const node = findLayoutNode(env.layout, "inspector");
    assert.equal(ui.inspectorSelection(node), "files");
    ui.followInspector(env.spaces[0], node, "space-1");
    assert.deepEqual(plain(env.store.get(ui.inspectorMotionKey)), { kind: "idle", space: "space-1", serial: 8, at: env.now });
  }
});

test("Reduce Motion expires both exit and seeded entry scrollbar masks at exactly 100 ms", async () => {
  const { env, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  env.store.set(ui.systemKey, { reduceMotion: true });
  for (const kind of ["exit", "enter"]) {
    env.store.set(ui.inspectorMotionKey, { kind, at: env.now, space: "space-1", serial: 3, seed: kind === "enter" });
    await env.advanceTimers(99);
    assert.equal(ui.inspectorScrollbarPhase()?.kind, kind);
    await env.advanceTimers(1);
    assert.equal(ui.inspectorScrollbarPhase(), null);
  }
});

test("space switches clear phases that still affect visibility at the exact expiry boundary", async () => {
  for (const [kind, age, reduced, clear] of [
    ["idle", 0, false, false],
    ["enter", 179, false, true], ["enter", 180, false, false],
    ["enter", 100, true, false], ["reveal", 55, false, false],
    ["view", 54, false, true], ["view", 55, false, true],
    ["exit", 139, false, true], ["exit", 140, false, true],
  ]) {
    const open = kind !== "exit";
    const { env, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: open });
    env.spaces.push({ id: "next", tabs: [] });
    env.store.set(ui.systemKey, { reduceMotion: reduced });
    env.store.set(ui.inspectorMotionKey, {
      kind, at: env.now - age, space: "space-1", serial: 7, view: "source-control",
    });
    const writes = watchMotionWrites(env, ui);
    ui.selectWithInspector("next");
    assert.deepEqual(writes, clear ? [{ kind: "idle", space: "next", at: env.now, serial: 8 }] : [], kind + age);
    assert.equal(env.spaces[1].active, true);
    assert.equal(ui.inspectorSelection(findLayoutNode(env.layout, "inspector")), open ? "files" : null);
  }
});

for (const age of [100, 1500, 2175]) {
  test(`a retained reveal aged ${age} ms clears once and restores content before its late layout prime`, async () => {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
    env.spaces.push({ id: "next", tabs: [] });
    env.store.set("echo.inspector-records", { next: { open: true, view: "files" } });
    ui.showInspector("source-control");
    ui.schedulePanelFinish(cx);
    await env.advanceTimers(55);
    const bottom = new ui.InspectorSurface();
    const draw = () => bottom.render(element(), "source-control", ui.palette(), { part: "bottom" });
    const frame = draw();
    const marker = find(frame, "inspector-motion-2");
    assert.ok(marker);
    assert.equal(find(frame, "hig-inspector-content").styles.opacity[0], 0);
    await env.advanceTimers(age);
    const writes = watchMotionWrites(env, ui);
    const at = env.now;
    ui.selectWithInspector("next");
    assert.equal(ui.inspectorStack().active, "files");
    await env.advanceTimers(age);
    ui.selectWithInspector("space-1");
    assert.equal(ui.inspectorStack().active, "source-control");
    assert.equal(find(draw(), "hig-inspector-content").styles.opacity[0], 1);
    marker.handlers.on_size_change({}, cx);
    await env.advanceTimers(0);
    assert.equal(cx.notifies, 0);
    assert.deepEqual(writes, [{ kind: "idle", space: "next", at, serial: 3 }]);
    assert.deepEqual(env.activeTimers(), []);
  });
}

test("external show after a finished exit restores both surfaces and the hovered Browser scrollbar", async () => {
  for (const [destination, age] of [["space-1", 175], ["next", 175], ["next", 2175]]) {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
    env.spaces.push({ id: "next", tabs: [] });
    ui.inspectorStack().active = "browser";
    const node = findLayoutNode(env.layout, "inspector");
    const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const body = await env.mount("echo-browser", { role: "inspector" });
    const { PAGES, addPage } = await body.evaluateFile("pages.js");
    env.store.set(PAGES, addPage(addPage(null, "space-1"), "next"));
    const opacity = frame => find(frame, "hig-inspector-surface").styles.opacity[0];
    ui.showInspector(null);
    ui.schedulePanelFinish(cx);
    assert.equal(opacity(header.render()), 0);
    assert.equal(opacity(body.render()), 0);
    await env.advanceTimers(age);
    assert.equal(node.hidden, true);
    ui.selectWithInspector("next");
    if (destination === "space-1") ui.selectWithInspector("space-1");
    assert.equal(node.hidden, true);
    env.run("layout.show", { id: "inspector" });
    assert.equal(ui.inspectorSelection(node), "browser");
    assert.equal(opacity(header.render()), 1);
    const frame = body.render();
    assert.equal(opacity(frame), 1);
    find(frame, "browser-list-viewport").handlers.on_hover(true, body.cx);
    assert.ok(find(body.render(), "browser-list-pill-scrollbar"));
    header.close();
    body.close();
  }
});

async function inspectorHost(reduced, exec) {
  const env = createHostEnv({ inspectorOpen: true, exec });
  env.spaces.push({ id: "next", active: false, tabs: [{ id: "tab-2", active: true }] });
  env.panes.push({ pane: "pane-2", tab: "tab-2", terminal: "term-2", cwd: "/next" });
  const chrome = await env.mount("echo-chrome", {});
  const ui = await chrome.evaluateFile("hig-ui.js");
  ui.inspectorStack().active = "browser";
  const tabs = await env.mount("echo-tabs", {});
  env.store.set(ui.systemKey, { reduceMotion: reduced });
  tabs.render();
  return { env, chrome, ui, tabs, node: findLayoutNode(env.layout, "inspector") };
}

for (const reduced of [false, true]) {
  for (const history of ["foreign", "expired", "reconciled", "live"]) {
    const reversing = history === "live";
    for (const age of reversing ? [1, 99] : [681, 785]) {
      for (const activation of ["command", "click", "Space"]) {
        test(`inspector toggle via ${activation}, ${history} exit at ${age} ms, reduced=${reduced}`, async () => {
          const { env, chrome, ui, tabs, node } = await inspectorHost(reduced);
          await chrome.dispatch("hide-inspector");
          if (reversing) {
            await env.advanceTimers(age);
          } else if (history === "foreign") {
            await env.advanceTimers(80);
            env.run("space.select", { id: "next" });
            tabs.render();
            await env.advanceTimers(age - 80);
            tabs.render();
            assert.equal(env.store.get("echo.inspector-switch").interrupted, 1);
          } else {
            await env.advanceTimers(280);
            env.run("space.select", { id: "next" });
            await env.advanceTimers(120);
            env.run("space.select", { id: "space-1" });
            await env.advanceTimers(120);
            env.run("layout.show", { id: "inspector" });
            await env.advanceTimers(age - 520);
            if (history === "reconciled") tabs.render();
          }
          assert.equal(node.hidden, false);
          const button = find(chrome.render(), "inspector-toggle");
          assert.deepEqual(button.styles.accessibility_label, [reversing ? "Show Inspector" : "Hide Inspector"]);
          assert.deepEqual(button.styles.aria_selected, [!reversing]);
          if (activation === "command") await chrome.dispatch("toggle-inspector");
          else if (activation === "click") button.handlers.on_click({}, chrome.cx);
          else button.handlers.on_key_down({ keystroke: "space" }, chrome.cx);
          assert.equal(env.store.get(ui.inspectorMotionKey).kind, reversing ? "enter" : "exit");
          await env.advanceTimers(0);
          await env.advanceTimers(200);
          assert.equal(node.hidden, !reversing);
          assert.equal(ui.inspectorStack().active, "browser");
          tabs.close();
          chrome.close();
        });
      }
    }
  }

  for (const command of ["show-source-control", "hide-inspector"]) {
    const deadline = command === "show-source-control" ? (reduced ? 50 : 55) : (reduced ? 100 : 140);
    for (const back of [deadline, deadline + 3, deadline + 10]) {
      test(`interrupted ${command} at ${back} ms after Reduce Motion turns ${reduced ? "off" : "on"}`, async () => {
        const access = Promise.withResolvers();
        const { env, chrome, ui, tabs, node } = await inspectorHost(reduced, (bin, args) => {
          if (bin === "/usr/bin/defaults" && args[1] === "com.apple.universalaccess") return access.promise;
        });
        const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
        const mountBody = () => env.mount("echo-browser", { role: "inspector" });
        const first = await mountBody();
        await chrome.dispatch(command);
        assert.equal(chrome.view.panelFinish.ms, deadline);
        first.render();
        await env.advanceTimers(20);
        env.run("space.select", { id: "next" });
        tabs.render();
        first.close();
        await env.advanceTimers(14);
        access.resolve(ok(`{\n    reduceMotion = ${reduced ? 0 : 1};\n}`));
        await env.advanceTimers(0);
        assert.equal(ui.reduceMotion(), !reduced);
        await env.advanceTimers(back - 34);
        assert.equal(env.store.get("echo.inspector-switch").interrupted, 1);
        env.run("space.select", { id: "space-1" });
        env.run("layout.show", { id: "inspector" });
        tabs.render();
        const body = await mountBody();
        const frame = body.render();
        assert.equal(find(header.render(), "hig-inspector-surface").styles.opacity[0], 1);
        assert.equal(find(frame, "hig-inspector-surface").styles.opacity[0], 1);
        assert.equal(find(frame, "hig-inspector-content").styles.opacity[0], 1);
        assert.equal(ui.inspectorSelection(node), "browser");
        assert.equal(ui.inspectorStack().active, "browser");
        assert.equal(env.store.get("echo.inspector-switch"), null);
        assert.deepEqual(plain(env.store.get(ui.inspectorMotionKey)), { kind: "idle", space: "space-1", at: env.now, serial: 2 });
        body.close();
        header.close();
        tabs.close();
        chrome.close();
      });
    }
  }

  for (const [history, away, back] of [
    ["separate return and show", 150, 300],
    ["interrupted hide", 80, 230],
    ["batched return and show", 150, 300],
    ["interrupted view change", 25, 175],
    ["second hide", 150, 300],
    ["late return", 80, 1250],
    ["Chrome reopen", 80, 230],
  ]) {
    test("inspector history with " + (reduced ? "reduced" : "normal") + " motion: " + history, async () => {
      const { env, chrome, ui, tabs, node } = await inspectorHost(reduced);
      const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
      const mountBody = () => env.mount("echo-browser", { role: "inspector" });
      let body = await mountBody();
      const { PAGES, addPage } = await body.evaluateFile("pages.js");
      env.store.set(PAGES, addPage(addPage(null, "space-1"), "next"));
      const opacity = (frame, id = "hig-inspector-surface") => find(frame, id).styles.opacity[0];
      const switching = history === "interrupted view change";
      await chrome.dispatch(switching ? "show-source-control" : "hide-inspector");
      const finish = chrome.view.panelFinish;
      assert.equal(finish.ms, switching ? (reduced ? 50 : 55) : (reduced ? 100 : 140));
      assert.equal(opacity(header.render()), switching ? 1 : 0);
      assert.equal(opacity(body.render(), "hig-inspector-content"), switching ? 0 : 1);
      if (history === "second hide") {
        await env.advanceTimers(60);
        await chrome.dispatch("hide-inspector");
        assert.equal(chrome.view.panelFinish, finish);
      }
      await env.advanceTimers(away - (history === "second hide" ? 60 : 0));
      assert.equal(node.hidden, away >= finish.ms);
      env.run("space.select", { id: "next" });
      tabs.render();
      await env.advanceTimers(back - away);
      assert.equal(finish.active, false);
      env.run("space.select", { id: "space-1" });
      if (away < finish.ms) {
        const pending = env.store.get("echo.inspector-switch");
        const phase = env.store.get(ui.inspectorMotionKey);
        assert.equal(pending.interrupted, phase.serial);
        finish.cb(chrome.cx);
        assert.equal(node.hidden, false);
        assert.equal(ui.inspectorStack().active, "browser");
      }
      if (history !== "batched return and show") tabs.render();
      if (history === "Chrome reopen") await chrome.dispatch("show-browser");
      else env.run("layout.show", { id: "inspector" });
      if (switching) {
        body.close();
        body = await mountBody();
      }
      const checkVisible = () => {
        tabs.render();
        const frame = body.render();
        assert.equal(node.hidden, false);
        assert.deepEqual([opacity(header.render()), opacity(frame), opacity(frame, "hig-inspector-content")], [1, 1, 1]);
        assert.equal(ui.inspectorSelection(node), "browser");
        assert.equal(ui.inspectorStack().active, "browser");
        find(frame, "browser-list-viewport").handlers.on_hover(true, body.cx);
        assert.ok(find(body.render(), "browser-list-pill-scrollbar"));
      };
      checkVisible();
      await env.advanceTimers(600);
      checkVisible();
      assert.equal(env.store.get("echo.inspector-switch"), null);
      assert.deepEqual(plain(env.store.get("echo.inspector-records")["space-1"]), { open: true, view: "browser" });
      body.close();
      header.close();
      tabs.close();
      chrome.close();
    });
  }
}

test("a deferred host hide and 280 ms space switch cannot keep reopened surfaces at zero before Tabs paints", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  env.spaces.push({ id: "next", tabs: [] });
  const node = findLayoutNode(env.layout, "inspector");
  const run = env.run.bind(env);
  // The layout snapshot can lag the host command until the next frame.
  env.run = (cmd, args) => cmd === "layout.hide" ? cx.timer.after(1, () => run(cmd, args)) : run(cmd, args);
  const top = new ui.InspectorSurface(), bottom = new ui.InspectorSurface();
  const opacity = (surface, part) => find(surface.render(element(), part === "top" ? "inspector-tabs" : "files",
    ui.palette(), { part }), "hig-inspector-surface").styles.opacity[0];
  const draw = () => [opacity(top, "top"), opacity(bottom, "bottom")];
  ui.showInspector(null);
  ui.schedulePanelFinish(cx);
  await env.advanceTimers(139);
  assert.deepEqual(draw(), [0, 0]);
  await env.advanceTimers(141);
  assert.equal(node.hidden, true);
  env.run("space.select", { id: "next" });
  await env.advanceTimers(120);
  env.run("space.select", { id: "space-1" });
  await env.advanceTimers(120);
  env.run("layout.show", { id: "inspector" });
  await env.advanceTimers(161);
  assert.deepEqual(draw(), [1, 1], "681 ms after hide");
  assert.equal(ui.inspectorSelection(node), "files");
  await env.advanceTimers(104);
  assert.deepEqual(draw(), [1, 1], "785 ms after hide");
  const writes = watchMotionWrites(env, ui);
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.deepEqual(writes, [{ kind: "idle", space: "space-1", serial: 2, at: env.now }]);
  assert.equal(ui.inspectorSelection(node), "files");
});

test("an interruption belongs only to its local serial and cannot release a newer close", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  const key = "echo.inspector-switch";
  const node = findLayoutNode(env.layout, "inspector");
  env.spaces.push({ id: "next", tabs: [] });
  ui.showInspector(null);
  ui.schedulePanelFinish(cx);
  env.run("space.select", { id: "next" });
  await env.advanceTimers(140);
  const interrupted = env.store.get(key);
  assert.equal(interrupted.interrupted, 1);
  env.run("space.select", { id: "space-1" });
  env.store.set(key, { ...interrupted, from: "next" });
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.equal(env.store.get(key)?.from, "next", "a routed selection still owns its wait");
  assert.equal(env.store.get(ui.inspectorMotionKey).serial, 1);
  ui.showInspector(null);
  ui.schedulePanelFinish(cx);
  const current = env.store.get(ui.inspectorMotionKey);
  assert.equal(current.serial, 2);
  env.store.set(key, { ...env.store.get(key), interrupted: interrupted.interrupted });
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.equal(env.store.get(ui.inspectorMotionKey).serial, 2);
  await env.advanceTimers(140);
  assert.equal(node.hidden, true);
});

test("a rejected host selection keeps its staged panel until the 1200 ms rollback", async () => {
  const { env, higUi: ui } = await mountHigUi();
  env.spaces.push({ id: "next", tabs: [] });
  env.store.set("echo.inspector-records", { next: { open: true, view: "source-control" } });
  const node = findLayoutNode(env.layout, "inspector");
  ui.selectWithInspector("next", "tab.select", { id: "missing" });
  assert.equal(env.spaces[0].active, true);
  assert.equal(ui.inspectorStack().active, "source-control");
  await env.advanceTimers(1199);
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.equal(node.hidden, false);
  await env.advanceTimers(1);
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.equal(node.hidden, true);
});

test("a fresh hide after an externally exposed exit owns a new completion", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  const node = findLayoutNode(env.layout, "inspector");
  ui.showInspector(null);
  const first = ui.schedulePanelFinish(cx);
  await env.advanceTimers(140);
  env.run("layout.show", { id: "inspector" });
  ui.showInspector(null);
  const second = ui.schedulePanelFinish(cx);
  assert.equal(second.ms, 140);
  first.cb(cx);
  ui.followInspector(env.spaces[0], node, "space-1");
  assert.equal(node.hidden, false);
  assert.equal(env.store.get(ui.inspectorMotionKey).kind, "exit");
  await env.advanceTimers(140);
  assert.equal(node.hidden, true);
});

for (const view of ["files", "source-control"]) {
  test("raw space.select and layout.show restore " + view + " surfaces and hover scrollbars", async () => {
    const { env, inst: files } = await tree({ checking: true });
    const ui = await files.evaluateFile("hig-ui.js");
    ui.inspectorStack().active = view;
    env.spaces.push({ id: "next", tabs: [] });
    const options = { glassInspector: true, hoverScrollbars: true };
    const body = view === "files" ? files : await env.mount("echo-git", { ...options, role: "graph" });
    const lists = [];
    if (view === "files") lists.push(["files-list", () => files.render()]);
    else {
      const graph = body.view.part;
      graph.state = "workspace";
      graph.workspace = { root: "/repo", repos: [{ name: "repo", path: "/repo" }] };
      const { sidebarMethods } = await body.evaluateFile("changes/views/sidebar.js");
      const changes = { ...options, ...sidebarMethods };
      lists.push([graph.listId + "-repos", () => body.render()],
        ["changes-list", () => changes.sidebarScroll(element(), "changes-list", ui.palette(), body.cx)]);
    }
    env.checking = false;
    const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const tabs = await env.mount("echo-tabs", {});
    const node = findLayoutNode(env.layout, "inspector");
    const opacity = inst => find(inst.render(), "hig-inspector-surface").styles.opacity[0];
    const checkHover = visible => {
      for (const [id, draw] of lists) {
        find(draw(), id + "-viewport").handlers.on_hover(true, body.cx);
        assert.equal(Boolean(find(draw(), id + "-pill-scrollbar")), visible, id);
      }
    };
    tabs.render();
    checkHover(true);
    ui.showInspector(null);
    const finish = ui.schedulePanelFinish(header.cx);
    tabs.render();
    assert.equal(opacity(header), 0);
    assert.equal(opacity(body), 0);
    checkHover(false);
    await env.advanceTimers(140);
    assert.equal(node.hidden, true);
    const writes = watchMotionWrites(env, ui);
    for (const id of ["next", "space-1"]) {
      env.run("space.select", { id });
      tabs.render();
    }
    env.run("layout.show", { id: "inspector" });
    tabs.render();
    finish.cb(header.cx);
    assert.equal(ui.inspectorSelection(node), view);
    assert.equal(opacity(header), 1);
    assert.equal(opacity(body), 1);
    checkHover(true);
    tabs.render();
    assert.deepEqual(writes, [{ kind: "idle", space: "space-1", serial: 2, at: env.now }]);

    // The lists can paint before Tabs reconciles an external layout change.
    for (const [kind, seed, age, space, visible] of [
      ["exit", false, 0, "next", true], ["exit", false, 140, "space-1", true],
      ["exit", false, 5000, "space-1", true], ["enter", true, 0, "next", true],
      ["enter", true, 180, "space-1", true], ["enter", false, 0, "space-1", true],
      ["enter", true, 0, "space-1", false],
    ]) {
      env.store.set(ui.inspectorMotionKey, { kind, seed, at: env.now - age, space, serial: 3, view });
      checkHover(visible);
    }
    tabs.close();
    header.close();
    if (body !== files) body.close();
    files.close();
  });
}

test("same-space host shows retire stale motion even without an intervening hidden render", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
  const node = findLayoutNode(env.layout, "inspector"), [space] = env.spaces;
  const follow = () => ui.followInspector(space, node, space.id);
  ui.showInspector(null);
  ui.schedulePanelFinish(cx);
  await env.advanceTimers(139);
  follow();
  assert.equal(env.store.get(ui.inspectorMotionKey).kind, "exit");
  await env.advanceTimers(1);
  assert.equal(node.hidden, true);
  env.run("layout.show", { id: "inspector" });
  follow();
  assert.equal(env.store.get(ui.inspectorMotionKey).kind, "idle");
  assert.equal(ui.inspectorSelection(node), "files");
  for (const [kind, seed, age] of [["enter", true, 1], ["reveal", true, 1], ["view", false, 55],
    ["enter", false, 180], ["reveal", false, 55], ["exit", false, 5000]]) {
    env.run("layout.hide", { id: "inspector" });
    follow();
    env.store.set(ui.inspectorMotionKey, { kind, space: space.id, serial: 7, at: env.now - age, view: "files", seed });
    env.run("layout.show", { id: "inspector" });
    follow();
    assert.deepEqual(plain(env.store.get(ui.inspectorMotionKey)), { kind: "idle", serial: 8, space: space.id, at: env.now });
  }
});

test("following a normal inspector open and view switch leaves live motion and finished unseeded entry alone", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  const node = findLayoutNode(env.layout, "inspector"), [space] = env.spaces;
  const follow = () => ui.followInspector(space, node, space.id);
  const writes = watchMotionWrites(env, ui);
  ui.showInspector("files");
  follow();
  follow();
  const top = new ui.InspectorSurface().render(element(), "inspector-tabs", ui.palette(), { part: "top" });
  find(top, "inspector-tabs-motion-1").handlers.on_size_change({}, cx);
  await env.advanceTimers(180);
  follow();
  ui.showInspector("source-control");
  ui.schedulePanelFinish(cx);
  follow();
  await env.advanceTimers(55);
  follow();
  follow();
  assert.equal(ui.inspectorStack().active, "source-control");
  assert.deepEqual(writes.map(p => p.kind), ["enter", "enter", "view", "reveal"]);
});

test("an acknowledged switch cannot mask a missed prime when the host hides and shows between paints", async () => {
  for (const view of ["files", "source-control"]) {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: view !== "files" });
    const node = findLayoutNode(env.layout, "inspector"), [space] = env.spaces;
    ui.showInspector(view);
    if (view === "source-control") {
      ui.schedulePanelFinish(cx);
      await env.advanceTimers(55);
    }
    const surface = new ui.InspectorSurface();
    const draw = () => surface.render(element(), view, ui.palette(), { part: "bottom" });
    const { serial } = env.store.get(ui.inspectorMotionKey);
    const marker = find(draw(), "inspector-motion-" + serial);
    assert.ok(marker);
    await env.advanceTimers(260);
    env.run("layout.hide", { id: "inspector" });
    env.run("layout.show", { id: "inspector" });
    const writes = watchMotionWrites(env, ui);
    ui.followInspector(space, node, space.id);
    const frame = draw();
    assert.equal(find(frame, "hig-inspector-surface").styles.opacity[0], 1);
    assert.equal(find(frame, "hig-inspector-content").styles.opacity[0], 1);
    marker.handlers.on_size_change({}, cx);
    await env.advanceTimers(0);
    assert.equal(cx.notifies, 0);
    assert.deepEqual(writes, [{ kind: "idle", space: space.id, serial: serial + 1, at: env.now }]);
  }
});

test("switching past a view deadline cannot blank a previously unmounted body on return", async () => {
  for (const reduced of [false, true]) {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi("echo-dark", { inspectorOpen: true });
    env.spaces.push({ id: "next", tabs: [] });
    ui.showInspector("source-control");
    const finish = ui.schedulePanelFinish(cx);
    assert.equal(finish.ms, 55);
    if (reduced) {
      await env.advanceTimers(51);
      env.store.set(ui.systemKey, { reduceMotion: true });
    } else {
      // The finish task is overdue but has not yet been dispatched.
      env.now += 56;
    }
    ui.selectWithInspector("next");
    await env.advanceTimers(55);
    assert.equal(ui.inspectorStack().active, "files");
    ui.selectWithInspector("space-1");
    assert.equal(ui.inspectorStack().active, "source-control");
    finish.cb(cx);
    const bottom = new ui.InspectorSurface();
    const frame = bottom.render(element(), "source-control", ui.palette(), { part: "bottom" });
    assert.equal(find(frame, "hig-inspector-content").styles.opacity[0], 1);
    assert.equal(env.store.get(ui.inspectorMotionKey).kind, "idle");
    assert.deepEqual(env.activeTimers(), []);
  }
});

test("missed entry prime clears even beyond the motion lookup window and a delayed prime stays inert", async () => {
  for (const age of [181, 2000]) {
    const { env, inst: { cx }, higUi: ui } = await mountHigUi();
    env.spaces.push({ id: "next", tabs: [] });
    ui.showInspector("files");
    const top = new ui.InspectorSurface().render(element(), "inspector-tabs", ui.palette(), { part: "top" });
    const marker = find(top, "inspector-tabs-motion-1");
    assert.ok(marker);
    await env.advanceTimers(age);
    const writes = watchMotionWrites(env, ui);
    ui.selectWithInspector("next");
    assert.deepEqual(writes, [{ kind: "idle", space: "next", serial: 2, at: env.now }]);
    ui.selectWithInspector("space-1");
    marker.handlers.on_size_change({}, cx);
    await env.advanceTimers(0);
    assert.equal(writes.length, 1);
    assert.equal(cx.notifies, 0);
  }
});

test("sidebar lead and paired inspector release one shared seed without also notifying locally", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  const lead = new ui.SidebarSurface(), body = new ui.SidebarSurface();
  env.store.set(ui.sidebarMotionKey, { kind: "enter", serial: 3, seed: true });
  const writes = watchMotionWrites(env, ui);
  const header = lead.render(element(), { lead: true });
  assert.equal(body.render(element()).childrenList[0].styles.opacity[0], 0.28);
  const prime = (frame, id) => find(frame, id).handlers.on_size_change({}, cx);
  prime(header, "sidebar-entry-3");
  prime(header, "sidebar-entry-3");
  await env.advanceTimers(0);
  assert.deepEqual(writes, [{ kind: "enter", serial: 3, seed: false }]);
  assert.equal(cx.notifies, 0);
  assert.equal(body.render(element()).childrenList[0].styles.opacity[0], 1);

  const top = new ui.InspectorSurface(), bottom = new ui.InspectorSurface();
  const drawTop = () => top.render(element(), "inspector-tabs", ui.palette(), { part: "top" });
  const drawBottom = () => bottom.render(element(), "files", ui.palette(), { part: "bottom" });
  const opacity = frame => find(frame, "hig-inspector-surface").styles.opacity[0];
  const node = findLayoutNode(env.layout, "inspector");
  ui.showInspector("files");
  assert.equal(node.hidden, false);
  assert.equal(writes[1].kind, "enter");
  assert.deepEqual([opacity(drawTop()), opacity(drawBottom())], [0.28, 0.28]);
  prime(drawBottom(), "inspector-motion-1");
  await env.advanceTimers(0);
  assert.equal(writes.length, 2);
  prime(drawTop(), "inspector-tabs-motion-1");
  await env.advanceTimers(0);
  assert.deepEqual(writes[2], { ...writes[1], seed: false });
  assert.equal(cx.notifies, 0);
  assert.deepEqual([opacity(drawTop()), opacity(drawBottom())], [1, 1]);

  ui.showInspector("source-control");
  ui.schedulePanelFinish(cx);
  assert.equal(find(drawBottom(), "hig-inspector-content").styles.opacity[0], 0);
  await env.advanceTimers(55);
  assert.equal(ui.inspectorStack().active, "source-control");
  const reveal = () => bottom.render(element(), "source-control", ui.palette(), { part: "bottom" });
  prime(reveal(), "inspector-motion-3");
  await env.advanceTimers(0);
  assert.equal(cx.notifies, 1, "a view reveal has no shared write to drive it");
  assert.equal(find(reveal(), "hig-inspector-content").styles.opacity[0], 1);
  ui.showInspector(null);
  ui.schedulePanelFinish(cx);
  assert.equal(opacity(drawTop()), 0);
  await env.advanceTimers(139);
  assert.equal(node.hidden, false);
  await env.advanceTimers(1);
  assert.equal(node.hidden, true);
  assert.deepEqual(writes.map(p => p.kind), ["enter", "enter", "enter", "view", "reveal", "exit"]);
});

test("standalone inspector entry keeps its local repaint and ignores stale primes", async () => {
  const { env, inst: { cx }, higUi: ui } = await mountHigUi();
  const full = new ui.InspectorSurface();
  const draw = () => full.render(element(), "files", ui.palette());
  ui.showInspector("files");
  const marker = find(draw(), "inspector-motion-1");
  marker.handlers.on_size_change({}, cx);
  await env.advanceTimers(0);
  assert.equal(cx.notifies, 1);
  assert.equal(find(draw(), "hig-inspector-surface").styles.opacity[0], 1);
  ui.showInspector(null);
  draw();
  marker.handlers.on_size_change({}, cx);
  await env.advanceTimers(0);
  assert.equal(cx.notifies, 1);
  assert.equal(env.store.get(ui.inspectorMotionKey).kind, "exit");
});

async function tree({ checking = false, reduced = false } = {}) {
  const env = createHostEnv({ inspectorOpen: true, checking: true });
  const inst = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });
  const { view, cx } = inst;
  const { systemKey } = await inst.evaluateFile("hig-ui.js");
  // Exercise the tree directly without the host's separate folder-follow timer.
  view.render = view.sidebarView;
  env.checking = checking;
  env.store.set(systemKey, { reduceMotion: reduced });
  view.root = "/repo";
  view.key = view.placeKey();
  view.entries.set("", [{ name: "src", dir: true }, { name: ".env" }, { name: "end" }]);
  view.entries.set("src", [{ name: "index" }]);
  const list = () => find(inst.render(), "files-list");
  list();
  return { env, inst, view, cx, systemKey, list };
}

for (const action of ["disclosure", "refresh"]) {
  test("Files " + action + " paints at 8 ms, skips the subpixel tail and settles exactly", async () => {
    const { env, inst, view, cx, list } = await tree();
    if (action === "disclosure") view.toggleFolder("src", cx);
    else view.toggleHidden(cx);
    await inst.pumpLayout();
    const frames = view.treeFrames;
    assert.equal(frames.interval, 8);
    view.startTreeFrames(cx);
    assert.equal(env.activeTimers().filter(t => t.interval).length, 1);
    const before = cx.notifies;
    await env.advanceTimers(7);
    assert.equal(cx.notifies, before);
    await env.advanceTimers(1);
    assert.equal(cx.notifies, before + 1);
    const height = () => list().vlistSizes[2];
    assert.ok(Math.abs(height() - 26 * (1 - (1 - 8 / 180) ** 3)) < 1e-6);
    frames.cb(cx);
    assert.equal(cx.notifies, before + 1, "duplicate timestamps are free");
    await env.advanceTimers(104);
    const at112 = cx.notifies;
    await env.advanceTimers(16);
    assert.ok(cx.notifies > at112, "height changes still repaint between 112 and 128 ms");
    assert.equal(view.treeFrames, frames);
    assert.equal(frames.active, true);
    await env.advanceTimers(24);
    const tail = cx.notifies;
    assert.ok(26 - height() < 0.25);
    await env.advanceTimers(27);
    assert.equal(cx.notifies, tail, "no repeat paint in the final quarter-point bucket");
    await env.advanceTimers(1);
    assert.equal(cx.notifies, tail + 1);
    assert.equal(height(), 26);
    await env.advanceTimers(12);
    assert.ok(frames.cancelled);
    assert.equal(view.treeFrames, null);
    assert.equal(view.disclosures?.size ?? 0, 0);
    assert.equal(view.treeMotion.effects.size, 0);
    assert.deepEqual(env.activeTimers(), []);
    inst.close();
  });
}

test("a multi-row disclosure still repaints when the same tail would be invisible on one row", async () => {
  const { env, inst, view, cx, list } = await tree();
  view.entries.set("src", Array.from({ length: 8 }, (_, i) => ({ name: String(i) })));
  view.toggleFolder("src", cx);
  await inst.pumpLayout();
  await env.advanceTimers(152);
  const before = cx.notifies;
  const lastHeight = () => list().vlistSizes[9];
  const previous = lastHeight();
  await env.advanceTimers(8);
  assert.equal(cx.notifies, before + 1);
  assert.ok(lastHeight() - previous > 0.25);
  await env.advanceTimers(24);
  assert.equal(lastHeight(), 26);
  assert.equal(view.treeFrames, null);
  inst.close();
});

for (const reopen of [false, true]) {
  test("a missed layout prime ends a " + (reopen ? "ghosted reopen" : "reversed close") + " at its own deadline", async () => {
    const { env, inst, view, cx, list } = await tree();
    view.toggleFolder("src", cx);
    await inst.pumpLayout();
    const frames = view.treeFrames;
    await env.advanceTimers(64);
    list();
    view.toggleFolder("src", cx);
    list();
    if (reopen) {
      await env.advanceTimers(60);
      view.toggleFolder("src", cx);
    }
    const phase = view.disclosures.get("src");
    const marker = findAll(inst.render(), n => n.elementId?.startsWith("files-disclosure-"))[0];
    assert.ok(marker);
    assert.equal(phase.seed, false);
    assert.equal(phase.at, env.now);
    assert.ok(!phase.timer);
    assert.equal(phase.duration, reopen ? 180 : 140);
    if (reopen) {
      assert.ok(phase.prevGhosts.length);
      await env.advanceTimers(156);
      const before = cx.notifies;
      await env.advanceTimers(8);
      assert.equal(cx.notifies, before + 1, "ghost opacity moves even within one height bucket");
    }
    await env.advanceTimers(phase.at + phase.duration - env.now - 1);
    assert.equal(frames.cancelled, false);
    const beforeEnd = cx.notifies;
    await env.advanceTimers(8);
    assert.equal(cx.notifies, beforeEnd + 1, "one final settlement paint");
    assert.equal(view.disclosures.size, 0);
    assert.equal(view.treeFrames, null);
    assert.ok(frames.cancelled);
    assert.equal(list().vlistCount, reopen ? 5 : 4);
    marker.handlers.on_size_change({}, cx);
    await env.advanceTimers(1500);
    assert.equal(cx.notifies, beforeEnd + 1);
    assert.deepEqual(env.activeTimers(), []);
    inst.close();
  });
}

test("a running frame driver leaves an unstarted disclosure awaiting its first layout", async () => {
  const { env, inst, view, cx } = await tree();
  view.toggleHidden(cx);
  await inst.pumpLayout();
  view.toggleFolder("src", cx);
  inst.render();
  const phase = view.disclosures.get("src");
  assert.equal(phase.seed, true);
  await env.advanceTimers(500);
  assert.equal(view.treeFrames, null);
  assert.equal(view.disclosures.get("src"), phase);
  await inst.pumpLayout();
  assert.equal(phase.at, env.now);
  await env.advanceTimers(184);
  assert.equal(view.disclosures.size, 0);
  assert.equal(view.treeFrames, null);
  inst.close();
});

test("an elapsed height effect cannot keep polling without its RefreshRows deadline", async () => {
  const { env, inst, view, cx } = await tree();
  view.toggleHidden(cx);
  await inst.pumpLayout();
  const frames = view.treeFrames;
  view.treeMotion.timer.cancel();
  await env.advanceTimers(184);
  assert.ok(frames.cancelled);
  assert.equal(view.treeFrames, null);
  const before = cx.notifies;
  await env.advanceTimers(1000);
  assert.equal(cx.notifies, before);
  inst.close();
});

test("Files collapse preserves the spacer's cubic height, skips tiny initial deltas and retires the driver", async () => {
  const { env, inst, view, cx, list } = await tree();
  view.entries.set("", [{ name: "src", dir: true }]);
  view.listingVersion = 2;
  await inst.pumpLayout();
  await env.advanceTimers(120);
  await inst.pumpLayout();
  assert.equal(view.treeFrames.interval, 8);
  const initial = cx.notifies;
  await env.advanceTimers(16);
  assert.equal(cx.notifies, initial);
  await env.advanceTimers(8);
  assert.equal(cx.notifies, initial + 1, "26 pt collapse crosses a quarter-point bucket at 24 ms");
  await env.advanceTimers(40);
  assert.ok(cx.notifies > initial);
  const mid = list();
  assert.equal(mid.vlistKeyFn(2), "files-departing-end");
  assert.ok(Math.abs(mid.vlistSizes[2] - 26 * (1 - (64 / 140) ** 3)) < 1e-6);
  await env.advanceTimers(80);
  assert.equal(view.treeFrames, null);
  assert.equal(list().vlistCount, 3);
  inst.close();
});

test("Files checking and Reduce Motion never start frames, and stale ticks cannot notify a new session", async () => {
  for (const mode of ["checking", "reduced"]) {
    const { env, inst, view, cx, systemKey } = await tree({ [mode]: true });
    view.toggleFolder("src", cx);
    await inst.pumpLayout();
    view.startTreeFrames(cx);
    assert.equal(env.timers.length, 0);
    env.checking = false;
    env.store.set(systemKey, {});
    view.toggleHidden(cx);
    await inst.pumpLayout();
    const frames = view.treeFrames;
    assert.equal(frames.interval, 8);
    if (mode === "checking") env.checking = true;
    else env.store.set(systemKey, { reduceMotion: true });
    const before = cx.notifies;
    await env.advanceTimers(8);
    assert.ok(frames.cancelled);
    assert.equal(view.treeFrames, null);
    assert.equal(cx.notifies, before);
    env.checking = false;
    env.store.set(systemKey, {});
    view.startTreeFrames(cx);
    const next = view.treeFrames;
    frames.cb(cx);
    assert.equal(cx.notifies, before);
    assert.equal(view.treeFrames, next);
    inst.close();
    assert.ok(next.cancelled);
  }
});
