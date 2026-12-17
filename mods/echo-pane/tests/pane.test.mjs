import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");

function element(kind = "div") {
  const target = { kind, childrenList: [], styles: {}, handlers: {}, transitions: {}, springs: {} };
  const node = new Proxy(target, {
    get(state, method) {
      if (method in state) return state[method];
      if (typeof method !== "string") return undefined;
      return (...args) => {
        if (method === "id") state.id = args[0];
        else if (method === "child") state.childrenList.push(args[0]);
        else if (method === "children") state.childrenList.push(...args[0]);
        else if (method === "when") { if (args[0]) args[1](node); }
        else if (method.startsWith("on_")) state.handlers[method] = args.at(-1);
        else {
          if (method === "transition") state.transitions[args[0]] = args[1];
          if (method === "spring") state.springs[args[0]] = args[1];
          state.styles[method] = args;
        }
        return node;
      };
    },
  });
  return node;
}

function find(node, id) {
  if (typeof node !== "object" || !node) return undefined;
  if (node.id === id) return node;
  for (const child of node.childrenList ?? []) {
    const match = find(child, id);
    if (match) return match;
  }
  return undefined;
}

function strings(node) {
  if (typeof node === "string") return node;
  if (typeof node !== "object" || !node) return "";
  return (node.childrenList ?? []).map(strings).join(" ");
}

async function fixture({ panes, spaces, focused = null, dark = true, windowActive = true } = {}) {
  const store = new Map();
  const colors = Object.fromEntries(
    "surface background raised hover selected chrome popover muted dim foreground working blocked done idle input border solid solid_foreground accent selection ansi1 ansi2 ansi3 ansi4 ansi5 ansi6"
      .split(" ").map(k => [k, "#" + k]),
  );
  const env = {
    panes: panes ?? [{ pane: "p1", tab: "t1", cwd: "/Users/me/work", focused: true }],
    spaces: spaces ?? [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    focused,
    dark,
    windowActive,
    store,
    commands: [],
    timers: [],
    stop: 0,
    notifies: 0,
    layout: {
      id: "root",
      children: [{ id: "main", content: { tab: "active", pane: { header: { height: 28, position: "top" } } } }],
    },
    props: { pane: "p1" },
  };
  const path = { move_to: () => path, line_to: () => path, arc_to: () => path, add_polygon: () => path, close: () => path, build: () => ({}) };
  const stubs = {
    "gpui-kit": {
      View: class {},
      div: element,
      svg: icon => Object.assign(element(), { icon }),
      image: icon => Object.assign(element(), { icon }),
      PathBuilder: { stroke: () => path, fill: () => path },
      Background: { linear_gradient: (...args) => args },
    },
    "gpui-base": {
      h_flex: () => element("h_flex"),
      v_flex: element,
      Button: { new: id => element("Button").id(id) },
    },
    herdr: {
      focused: () => env.focused,
      openOverlay: () => assert.fail("unexpected overlay"),
      panes: () => env.panes,
      props: () => env.props,
      run: (cmd, args) => env.commands.push([cmd, args === undefined ? args : JSON.parse(JSON.stringify(args))]),
      home: () => "/Users/me",
      layout: () => env.layout,
      setShared: (k, v) => store.set(k, v),
      shared: k => store.get(k),
      spaces: () => env.spaces,
      theme: () => colors,
      settings: () => ({ zoom: 1, dark: env.dark }),
      window: () => ({ active: env.windowActive, platform: "macos" }),
      checking: () => false,
    },
  };
  const cx = {
    stop_propagation() { env.stop++; },
    notify() { env.notifies++; },
    timer: {
      after(ms, cb) {
        const timer = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        env.timers.push(timer);
        return timer;
      },
    },
  };
  const context = vm.createContext({ window: { paint_path: element } });
  const modules = new Map(Object.entries(stubs).map(([key, exports]) => [
    key,
    new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context }),
  ]));
  modules.set("./hig-ui.js", new vm.SourceTextModule(read("../hig-ui.js"), { context }));
  const main = new vm.SourceTextModule(read("../main.js"), { context });
  await main.link(name => modules.get(name));
  await main.evaluate();
  const pane = new main.namespace.default();
  pane.init(undefined, cx);
  return { env, pane, cx, render: () => pane.render(cx) };
}

test("U6a split-pane header reserves the natural action-row width across hover transitions", async () => {
  const { env, render, cx } = await fixture({
    panes: [
      { pane: "p1", tab: "t1", cwd: "/Users/me/one", terminal: "t1f3", focused: false },
      { pane: "p2", tab: "t1", cwd: "/Users/me/two", focused: true },
    ],
    focused: { pane: "p2", tab: "t1" },
  });
  const rest = render();
  const actionsRest = find(rest, "ph-actions-p1");
  assert.deepEqual([actionsRest.styles.w, actionsRest.styles.h, actionsRest.styles.flex_none], [undefined, [24], []]);
  const sizer = find(rest, "ph-actions-fade-p1-live");
  assert.deepEqual(sizer.styles.invisible, []);
  assert.equal(find(rest, "ph-id-p1"), undefined);
  assert.equal(find(rest, "ph-r-p1"), undefined);
  assert.equal(find(rest, "ph-x-p1"), undefined);

  // Clicking the inactive header focuses the pane.
  rest.handlers.on_click({}, cx);
  assert.deepEqual(env.commands, [["pane.focus", { pane: "p1" }]]);

  // Hovering fades actions in without changing ph-actions-p1 dimensions.
  rest.handlers.on_hover(true, cx);
  const hovered = render();
  const actionsHovered = find(hovered, "ph-actions-p1");
  assert.deepEqual([actionsHovered.styles.w, actionsHovered.styles.h], [undefined, [24]]);
  assert.ok(find(hovered, "ph-r-p1"));
  assert.ok(find(hovered, "ph-d-p1"));
  assert.ok(find(hovered, "ph-z-p1"));
  assert.ok(find(hovered, "ph-x-p1"));

  // Hovering out crossfades inert icons without leaving active button IDs or click handlers.
  hovered.handlers.on_hover(false, cx);
  const leaving = render();
  assert.equal(find(leaving, "ph-x-p1"), undefined);
  const prev = find(leaving, "ph-actions-fade-p1-previous");
  assert.ok(prev);
  assert.equal(prev.childrenList.length, 6);
  assert.deepEqual(find(leaving, "ph-actions-fade-p1-live").styles.invisible, []);
  assert.equal(strings(prev.childrenList[0]).trim(), "t1f3");
  assert.deepEqual(prev.childrenList[0].childrenList[0].styles.size, [10]);
  const liveRow = find(hovered, "ph-actions-fade-p1-live");
  assert.deepEqual(liveRow.childrenList.map(el => typeof el.id === "string" ? el.id : null),
    ["ph-id-p1", null, "ph-r-p1", "ph-d-p1", "ph-z-p1", "ph-x-p1"]);
  const divider = liveRow.childrenList[1];
  assert.deepEqual([divider.styles.w, divider.styles.h, divider.styles.bg], [[1], [12], ["#border"]]);
  for (const child of prev.childrenList) assert.equal(child.handlers.on_click, undefined);
});

test("U6a status Crossfade transitions smoothly across working, blocked, done, and idle", async () => {
  const { env, render, cx } = await fixture({
    panes: [{ pane: "p1", tab: "t1", status: "working", focused: true }],
  });
  let frame = render();
  assert.ok(find(frame, "pane-status-p1-live"));

  const settleFade = (frame, fadeId) => {
    find(frame, fadeId).handlers.on_size_change({}, cx);
    env.timers.at(-1).cb(cx);
    env.timers.at(-1).cb(cx);
  };

  env.panes[0].status = "blocked";
  frame = render();
  const blockedLive = find(frame, "pane-status-p1-live");
  assert.equal(blockedLive.childrenList[0].icon, "mods/echo-pane/warning.svg");
  assert.deepEqual(blockedLive.childrenList[0].styles.text_color, ["#blocked"]);
  assert.deepEqual(blockedLive.styles.accessibility_label, ["Needs You"]);
  assert.deepEqual(blockedLive.styles.tooltip, ["Needs You"]);
  assert.equal(strings(blockedLive).trim(), "");
  assert.ok(find(frame, "pane-status-p1-previous"));
  settleFade(frame, "pane-status-p1-fade-1");

  env.panes[0].status = "done";
  frame = render();
  assert.deepEqual(find(frame, "pane-status-p1-live").childrenList[0].styles.bg, ["#done"]);
  assert.equal(find(frame, "pane-status-p1-previous").childrenList[0].icon, "mods/echo-pane/warning.svg");
  settleFade(frame, "pane-status-p1-fade-2");

  env.panes[0].status = "idle";
  frame = render();
  assert.ok(find(frame, "pane-status-p1-previous"), "departing done dot fades out");
  settleFade(frame, "pane-status-p1-fade-3");
  assert.equal(find(render(), "pane-status-p1-live"), undefined, "idle omits status wrapper once settled");
});

test("U6a shortcut tooltips and Full File pointer/active feedback", async () => {
  const { env, render, cx } = await fixture({
    panes: [{ pane: "p1", tab: "t1", mod: "echo-git", focused: true, zoomed: false }],
  });
  env.store.set("echo.pane-heads", { p1: { title: "app.js", add: 1, del: 0, full: false } });
  let frame = render();
  assert.ok(find(frame, "hint-ph-r-p1-Split Right (⌘D)"));
  assert.ok(find(frame, "hint-ph-d-p1-Split Down (⌘⇧D)"));
  assert.ok(find(frame, "hint-ph-z-p1-Enter Focus Mode (⌘⇧↩)"));
  assert.ok(find(frame, "hint-ph-x-p1-Close Pane (⌘⇧W)"));

  const fullBtn = find(frame, "diff-full-file-p1");
  assert.equal(fullBtn.kind, "h_flex", "native Button owns its own selection state");
  assert.deepEqual(fullBtn.styles.role, ["button"]);
  assert.deepEqual(fullBtn.styles.aria_selected, [false]);
  assert.deepEqual(fullBtn.styles.cursor_pointer, []);
  assert.ok(fullBtn.styles.hover);
  assert.ok(fullBtn.styles.active);
  assert.equal(strings(fullBtn), "Full File");
  fullBtn.handlers.on_click({}, cx);
  assert.equal(env.stop, 1);
  assert.equal(env.store.get("echo-git.full-file"), true);
  env.store.get("echo.pane-heads").p1.full = true;
  const selected = find(render(), "diff-full-file-p1");
  assert.deepEqual(selected.styles.aria_selected, [true]);
  assert.deepEqual(selected.styles.bg, ["#selected"]);
  selected.handlers.on_click({}, cx);
  assert.equal(env.store.get("echo-git.full-file"), false);

  env.panes[0].zoomed = true;
  frame = render();
  assert.ok(find(frame, "hint-ph-z-p1-Exit Zoom (⌘⇧↩)"));
});

test("U1 & U2 Option A smoked close well and explicit SVG hover ink with ControlHints preserved", async () => {
  const { env, pane, render, cx } = await fixture();
  for (const [dark, mode, expectedBg, expectedBorder, expectedInk] of [
    [true, "sculpted", "#00000052", "#ffffff26", "#f5f5f7"],
    [false, "sculpted", "#0000001a", "#00000014", "#1d1d1f"],
    [true, "solid", "#selected", "#border", "#foreground"],
    [false, "contrast", "#selected", "#border", "#foreground"],
  ]) {
    env.dark = dark;
    env.store.set("echo.system", {
      reduceTransparency: mode === "solid",
      increaseContrast: mode === "contrast",
    });
    const closeBtn = find(render(), "ph-x-p1");
    assert.deepEqual(closeBtn.styles.border_1, []);
    assert.deepEqual(closeBtn.styles.border_color, ["#00000000"]);
    assert.equal(closeBtn.styles.border, undefined, "close well must not be overwritten by focusHalo border(2)");
    assert.deepEqual(closeBtn.styles.cursor_pointer, []);
    assert.deepEqual(closeBtn.childrenList[0].styles.text_color, ["#dim"]);

    closeBtn.handlers.on_hover(true, cx);
    const hoveredClose = find(render(), "ph-x-p1");
    assert.deepEqual(hoveredClose.styles.bg, [expectedBg]);
    assert.deepEqual(hoveredClose.styles.border_color, [expectedBorder]);
    assert.deepEqual(hoveredClose.childrenList[0].styles.text_color, [expectedInk]);
    hoveredClose.handlers.on_hover(false, cx);
  }

  // Regular icon button hover ink + ControlHints unsuppression on hover exit.
  env.store.clear();
  const splitBtn = find(render(), "ph-r-p1");
  assert.deepEqual(splitBtn.childrenList[0].styles.text_color, ["#dim"]);
  splitBtn.handlers.on_mouse_down({}, cx);
  assert.equal(find(render(), "hint-ph-r-p1-Split Right (⌘D)"), undefined);
  splitBtn.handlers.on_hover(true, cx);
  const hoveredSplit = find(render(), "ph-r-p1");
  assert.deepEqual(hoveredSplit.styles.bg, ["#hover"]);
  assert.deepEqual(hoveredSplit.childrenList[0].styles.text_color, ["#foreground"]);
  hoveredSplit.handlers.on_hover(false, cx);
  assert.equal(pane.hoveredButton, null);
  assert.ok(find(render(), "hint-ph-r-p1-Split Right (⌘D)"), "ControlHints unsuppresses on hover exit");
});

test("R4 Pane.close clears statusFade and actionsFade timers", async () => {
  const { env, pane, render, cx } = await fixture({
    panes: [{ pane: "p1", tab: "t1", status: "working", focused: false }],
  });
  render();
  env.panes[0].status = "done";
  const frame1 = render();
  find(frame1, "pane-status-p1-fade-1").handlers.on_size_change({}, cx);
  env.timers.at(-1).cb(cx);
  const statusTimer = env.timers.at(-1);

  frame1.handlers.on_hover(true, cx);
  const frame2 = render();
  find(frame2, "ph-actions-fade-p1-fade-1").handlers.on_size_change({}, cx);
  env.timers.at(-1).cb(cx);
  const actionsTimer = env.timers.at(-1);

  assert.ok(statusTimer.ms > 0 && actionsTimer.ms > 0);
  assert.equal(statusTimer.cancelled, false);
  assert.equal(actionsTimer.cancelled, false);
  pane.close();
  assert.equal(pane.closed, true);
  assert.equal(statusTimer.cancelled, true);
  assert.equal(actionsTimer.cancelled, true);
});

test("echo-pane hardening: post-close render/handlers are no-ops, header hover exit clears hints.suppressed, and flex_none/whitespace_nowrap applied", async () => {
  const { env, pane, render, cx } = await fixture({
    panes: [{ pane: "p1", tab: "t1", mod: "echo-git", status: "blocked", focused: true }],
  });
  env.store.set("echo.pane-heads", { p1: { title: "app.js", add: 1, del: 0, full: false } });
  const frame = render();
  assert.deepEqual(find(frame, "diff-full-file-p1").styles.flex_none, []);
  const statusWrap = frame.childrenList.find(c => find(c, "pane-status-p1-live"));
  assert.ok(statusWrap);
  assert.deepEqual(statusWrap.styles.flex_none, []);
  assert.deepEqual(find(frame, "pane-status-p1-live").styles.flex_none, []);
  assert.equal(find(frame, "pane-status-p1-live").childrenList[0].icon, "mods/echo-pane/warning.svg");

  // Pressing a button suppresses its hint; leaving pane-head clears suppressed even if hoveredButton is null.
  find(frame, "ph-x-p1").handlers.on_click({}, cx);
  assert.deepEqual(env.commands.pop(), ["echo-tabs.request-close-pane:p1", undefined]);
  const splitBtn = find(frame, "ph-r-p1");
  splitBtn.handlers.on_mouse_down({}, cx);
  assert.equal(pane.hints.suppressed.has("ph-r-p1"), true);
  assert.equal(pane.hoveredButton, null);
  frame.handlers.on_hover(false, cx);
  assert.equal(pane.hints.suppressed.size, 0);
  assert.ok(find(render(), "hint-ph-r-p1-Split Right (⌘D)"));

  // Post-close render() returns empty div() without arming timers, and cached handlers are no-ops.
  const timersBefore = env.timers.length;
  const commandsBefore = env.commands.length;
  const notifiesBefore = env.notifies;
  pane.close();
  const closedTree = render();
  assert.equal(Object.hasOwn(closedTree, "id"), false);
  assert.equal(closedTree.childrenList.length, 0);
  assert.equal(env.timers.length, timersBefore);

  frame.handlers.on_click({}, cx);
  frame.handlers.on_hover(true, cx);
  splitBtn.handlers.on_click({}, cx);
  splitBtn.handlers.on_hover(true, cx);
  find(frame, "diff-full-file-p1").handlers.on_click({}, cx);
  assert.equal(env.commands.length, commandsBefore);
  assert.equal(env.notifies, notifiesBefore);
});

test("active pane hover tracks state silently and inactive actions animate without a settlement repaint", async () => {
  const { env, pane, cx, render } = await fixture({ panes: [{ pane: "p1", tab: "t1", focused: true }] });
  let head = render();
  head.handlers.on_hover(true, cx);
  assert.equal(pane.hovered, true);
  head.handlers.on_hover(false, cx);
  assert.equal(pane.hovered, false);
  assert.equal(env.notifies, 0);
  find(head, "ph-r-p1").handlers.on_mouse_down({}, cx);
  const pressed = env.notifies;
  head.handlers.on_hover(false, cx);
  assert.equal(env.notifies, pressed + 1);
  assert.equal(pane.hints.suppressed.size, 0);

  env.panes[0].focused = false;
  head = render();
  find(head, "ph-actions-fade-p1-fade-1").handlers.on_size_change({}, cx);
  env.timers.at(-1).cb(cx);
  const released = env.notifies;
  const settle = env.timers.at(-1);
  assert.ok(settle.ms > 0);
  settle.cb(cx);
  assert.equal(env.notifies, released);
  head.handlers.on_hover(true, cx);
  assert.equal(env.notifies, released + 1);
  assert.ok(find(render(), "ph-r-p1"));
});

test("terminal ID copies without focusing the pane, expires, and clears on reuse and close", async () => {
  const { env, pane, cx, render } = await fixture();
  const p = env.panes[0];
  p.terminal = "machine:t1f3";
  const copies = [];
  cx.write_to_clipboard = text => copies.push(text);
  const chip = () => find(render(), "ph-id-p1");
  const button = chip();
  assert.deepEqual([button.styles.h, button.styles.px, button.styles.rounded, button.styles.font_family, button.styles.text_size],
    [[24], [8], [12], ["monospace"], [11]]);
  assert.deepEqual(button.styles.accessibility_label, ["Copy Terminal ID machine:t1f3"]);
  assert.equal(button.styles.bg, undefined);
  assert.ok(find(button, "hint-ph-id-p1-Copy machine:t1f3"));
  const part = name => find(chip(), `ph-id-p1-machine:t1f3-${name}`);
  assert.deepEqual(button.styles.gap, [4]);
  assert.deepEqual(part("copy").styles.opacity, [0]);
  assert.deepEqual(part("check").styles.w, [0]);
  button.handlers.on_hover(true, cx);
  assert.deepEqual(part("copy").styles.opacity, [1]);
  assert.equal(strings(chip()).trim(), "machine:t1f3");
  button.handlers.on_mouse_down({}, cx);
  assert.equal(find(chip(), "hint-ph-id-p1-Copy machine:t1f3"), undefined);
  button.handlers.on_click({}, cx);
  assert.equal(env.stop, 2);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(copies, ["machine:t1f3"]);
  assert.deepEqual(part("fill").styles.bg, ["#7fb59930"]);
  assert.deepEqual(part("fill").styles.opacity, [1]);
  assert.deepEqual(part("copy").styles.opacity, [0]);
  const check = part("check");
  assert.equal(check.childrenList[0].icon, "mods/echo-pane/check.svg");
  assert.deepEqual(check.styles.w, [10]);
  assert.equal(check.transitions.width.duration, 140);
  assert.deepEqual(check.styles.accessibility_label, ["Copied Terminal ID machine:t1f3"]);
  assert.equal(strings(chip()).trim(), "machine:t1f3");
  const first = env.timers.at(-1);
  chip().handlers.on_click({}, cx);
  assert.equal(first.cancelled, true);
  assert.deepEqual(copies, ["machine:t1f3", "machine:t1f3"]);
  const timer = env.timers.at(-1);
  assert.equal(timer.ms, 1200);
  timer.cb(cx);
  assert.equal(strings(chip()).trim(), "machine:t1f3");
  assert.deepEqual(part("copy").styles.opacity, [1]);
  assert.deepEqual(part("fill").styles.opacity, [0]);
  assert.equal(part("fill").transitions.opacity.duration, 160);
  env.store.set("echo.system", { reduceMotion: true });
  button.handlers.on_click({}, cx);
  assert.equal(part("check").transitions.width.duration, 0);
  assert.equal(part("fill").transitions.opacity.duration, 0);
  assert.deepEqual(part("check").styles.role, ["status"]);
  const stale = env.timers.at(-1);
  p.terminal = "t2";
  assert.equal(strings(chip()).trim(), "t2");
  assert.deepEqual(find(chip(), "ph-id-p1-t2-check").styles.w, [0]);
  assert.equal(stale.cancelled, true);
  for (const mod of ["echo-files", "echo-git"]) {
    Object.assign(p, { mod, terminal: null });
    assert.equal(chip(), undefined);
    assert.equal(find(render(), "ph-actions-fade-p1-live").childrenList.length, 4);
  }
  Object.assign(p, { mod: null, terminal: "t3" });
  chip().handlers.on_click({}, cx);
  const last = env.timers.at(-1);
  chip();
  pane.close();
  assert.equal(last.cancelled, true);
  assert.equal(pane.copied, false);
  last.cb({ notify: () => assert.fail("closed timer notified") });
});

test("Focus hides split controls and rejects a click from the old frame", async () => {
  const { env, render, cx } = await fixture();
  const right = find(render(), "ph-r-p1");
  env.store.set("echo.focus-mode", { active: true });
  const frame = render();
  assert.equal(find(frame, "ph-r-p1"), undefined);
  assert.equal(find(frame, "ph-d-p1"), undefined);
  assert.ok(find(frame, "hint-ph-z-p1-Exit Focus Mode (⌘⇧↩)"));
  right.handlers.on_click({}, cx);
  find(frame, "ph-z-p1").handlers.on_click({}, cx);
  assert.deepEqual(env.commands.map(([cmd]) => cmd), ["echo-chrome.focus-pane:p1"]);
});
