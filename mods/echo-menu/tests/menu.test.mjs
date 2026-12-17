import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function element() {
  const data = { childrenList: [], styles: {}, handlers: {}, transitions: {}, springs: {} };
  const node = new Proxy(data, {
    get(state, method) {
      if (method === "children") return items => { state.childrenList.push(...items); return node; };
      if (method in state) return state[method];
      if (typeof method !== "string") return undefined;
      return (...args) => {
        if (method === "id") state.id = args[0];
        else if (method === "child") state.childrenList.push(args[0]);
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
    const hit = find(child, id);
    if (hit) return hit;
  }
  return undefined;
}

const basic = ["Open Space", "Rename", "Close Space"];
const main = ["Open Space", "Rename", "New Worktree…", "Open Worktree…", "Close Space"];
const linked = [...main.slice(0, -1), "Remove Worktree", main.at(-1)];

async function fixture(git, { checking = false, folder = "/repo", tab = "space", glassFrame = tab === "pane", overlay = "popup", parent = true, bindings = [], terminal = false, paneList, notify = true, dark = true, windowActive = true, visible = true, worktree } = {}) {
  const args = { tab, target: tab === "pane" ? { pane: "p", ...(terminal ? { terminal: "child" } : {}) } : { id: "scratch" }, overlay };
  if (worktree) Object.assign(args, { role: "worktree", space: "scratch", action: worktree });
  if (glassFrame) args.glassFrame = true;
  if (git !== undefined) args.git = git;
  const store = new Map();
  const env = { args, store, keyReads: 0, focuses: 0, runs: [], copied: [], toasts: [], execs: [], timers: [], tasks: [], closed: [], opened: [], notifies: 0, releases: 0, stopped: 0, dark, windowActive, visible };
  const theme = Object.fromEntries("surface background raised hover selected chrome popover muted dim foreground border accent".split(" ").map(key => [key, "#" + key]));
  const path = { move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, add_polygon: () => path, build: () => ({}) };
  const stubs = {
    "gpui-kit": { View: class {}, div: element, svg: icon => Object.assign(element(), { icon }), image: element,
      PathBuilder: { stroke: () => path, fill: () => path }, Background: { linear_gradient() {} } },
    "gpui-base": {
      h_flex: element, v_flex: element, Input: { new: element }, Scrollbar: {},
      ScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) },
      InputState: { new: ({ value }) => {
        const handlers = {};
        return env.input = {
          handlers, text: value, on: (event, fn) => { handlers[event] = fn; }, value() { return this.text; },
        };
      } },
    },
    herdr: { appHome: () => "/app", home: () => "/home", readTextFile: async () => null,
      checking: () => checking, props: () => env.nativeProps, keys: () => { env.keyReads++; return bindings; }, terminals: () => terminal ? [{ address: "child", parent: parent ? "parent" : null, program: { icon: "child.svg" } }, { address: "parent" }] : [],
      ...(notify ? { notify: n => env.toasts.push({ ...n }) } : {}),
      spaces: () => [{ id: "scratch", name: "Scratch", machine: "private", folder, tabs: [{ id: "t", name: "Work" }] }],
      panes: () => paneList ?? (folder ? [{ pane: "p", tab: "t", terminal: terminal ? "child" : null, cwd: folder + "/sub" }] : []),
      openOverlay: value => env.opened.push(value), closeOverlay: id => env.closed.push(id),
      run: (command, args) => env.runs.push([command, { ...args }]), settings: () => ({ dark: env.dark, zoom: env.zoom }), shared: key => store.get(key), theme: () => theme, window: () => ({ visible: env.visible, active: env.windowActive, platform: "macos" }),
      exec(bin, argv, options) {
        return new Promise(resolve => env.execs.push({ bin, argv: [...argv], options: { ...options }, resolve }));
      },
    },
  };
  const context = vm.createContext({ window: { paint_path: element, viewport_size: () => env.viewport } });
  const modules = new Map(Object.entries(stubs).map(([key, exports]) => [
    key, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context }),
  ]));
  for (const file of ["main.js", "hig-ui.js", "worktree.js"])
    modules.set(`./${file}`, new vm.SourceTextModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), { context }));
  const code = modules.get("./main.js");
  await code.link(name => modules.get(name));
  await code.evaluate();
  const menu = new code.namespace.default();
  const cx = {
    notify() { env.notifies++; },
    write_to_clipboard(text) { assert.equal(menu.motion.exiting, undefined); env.copied.push(text); },
    stop_propagation() { env.stopped++; },
    focus_handle: () => ({ focus() { env.focuses++; }, is_focused() { return false; },
      release() { this.released = true; env.releases++; } }),
    spawn(fn) { env.tasks.push(fn(cx)); },
    timer: { after(ms, callback) {
      const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
      env.timers.push(timer);
      return timer;
    } },
  };
  menu.init(args, cx);
  const labels = () => {
    const find = node => typeof node === "object" && node
      ? [...(node.styles.role?.[0] === "menu_item" ? node.styles.accessibility_label : []),
         ...node.childrenList.flatMap(find)] : [];
    return find(menu.render(cx));
  };
  return { execs: env.execs, timers: env.timers, tasks: env.tasks, env, menu, cx, labels,
    worktreeFooter: modules.get("./worktree.js").namespace.worktreeFooter };
}

test("known main, linked and non-Git spaces paint their complete first frame without running Git", async () => {
  for (const [git, expected] of [["main", main], ["linked", linked], [null, basic]]) {
    const { menu, cx, execs, labels } = await fixture(git);
    assert.equal(menu.render(cx).id, "menu");
    assert.deepEqual(labels(), expected);
    assert.deepEqual(execs, []);
  }
});

test("a cold menu stays invisible while the absolute Git reads are in flight", async () => {
  const { menu, cx, execs, timers, tasks, labels } = await fixture();
  assert.equal(menu.render(cx).id, "menu-pending");
  assert.deepEqual(labels(), []);
  assert.deepEqual(execs.map(({ bin, argv, options }) => [bin, argv, options]), [
    ["git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd: "/repo/sub", on: "private" }],
    ["git", ["rev-parse", "--path-format=absolute", "--absolute-git-dir"], { cwd: "/repo/sub", on: "private" }],
    ["git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: "/repo/sub", on: "private" }],
  ]);
  execs[0].resolve({ code: 0, stdout: "/repo\n" });
  await Promise.resolve();
  assert.equal(menu.render(cx).id, "menu-pending");
  for (const call of execs.slice(1)) call.resolve({ code: 0, stdout: "/repo/.git\n" });
  await Promise.all(tasks);
  assert.deepEqual(labels(), main);
  assert.equal(timers[0].cancelled, true);
});

test("a cold timeout presents basic actions and preserves the selected action when Git finishes", async () => {
  const { menu, cx, execs, timers, tasks, labels, env } = await fixture();
  assert.equal(timers[0].ms, 350);
  timers[0].callback(cx);
  assert.deepEqual(labels(), basic);
  assert.equal(env.notifies, 1);
  menu.at = 2; // Close Space moves when Git actions arrive.
  execs[0].resolve({ code: 0, stdout: "/repo\n" });
  for (const call of execs.slice(1)) call.resolve({ code: 0, stdout: "/repo/.git\n" });
  await Promise.all(tasks);
  assert.deepEqual(labels(), main);
  assert.equal(menu.at, main.indexOf("Close Space"));
  assert.equal(env.notifies, 2);
  menu.choose(1, cx);
  assert.deepEqual(env.closed, ["popup"]);
});

test("a fallback click keeps its original action when Git resolves before repaint", async () => {
  const { menu, cx, execs, timers, tasks, env } = await fixture();
  timers[0].callback(cx);
  const close = find(menu.render(cx), "mi-2");
  for (const call of execs) call.resolve({ code: 0, stdout: call.argv.includes("--show-toplevel") ? "/repo" : "/repo/.git" });
  await Promise.all(tasks);
  close.handlers.on_click({}, cx);
  assert.equal(env.opened.at(-1).props.role, "confirm-close-space");
});

test("a worktree action carries the folder and machine captured when the menu opened", async () => {
  const paneList = [{ tab: "t", cwd: "/original" }];
  const { menu, cx, labels, env } = await fixture("linked", { paneList });
  paneList[0].cwd = "/different";
  menu.choose(labels().indexOf("Remove Worktree"), cx);
  const { mod, kind, frame, width, height } = env.opened.at(-1);
  assert.deepEqual([mod, kind, frame, width, height], ["echo-menu", "dialog", "none", 524, 432]);
  assert.deepEqual({ ...env.opened.at(-1).props }, { role: "worktree", space: "scratch", folder: "/original", machine: "private", action: "remove" });
});

test("the worktree input uses the glass field style in light and dark mode", async () => {
  const { menu, cx, env } = await fixture(undefined, { checking: true, worktree: "new", dark: false });
  const input = () => find(menu.render(cx), "worktree-input-shake").childrenList[0].styles;
  assert.deepEqual(input().accessibility_label, ["Branch name"]);
  assert.deepEqual(input().rounded, [12]);
  assert.deepEqual(input().h, [36]);
  assert.deepEqual(input().px, [12]);
  assert.deepEqual(input().bg, ["#ffffff"]);
  assert.deepEqual(input().border, [1]);
  assert.equal(input().shadow_sm, undefined);

  env.input.handlers.focus({}, cx);
  assert.deepEqual(input().border, [1.5]);
  assert.deepEqual(input().border_color, ["#accent"]);
  assert.deepEqual(input().shadow_sm, []);

  env.dark = true;
  assert.deepEqual(input().bg, ["#1a1a1d"]);
  assert.deepEqual(input().border, [1.5]);
  assert.equal(input().shadow_sm, undefined);
  env.input.handlers.blur({}, cx);
  assert.deepEqual(input().border, [1]);
  menu.close();
});

test("worktree dialog uses the active glass shadow and animates validation and command errors", async () => {
  const { menu, cx, env, execs, timers, tasks } = await fixture(undefined, { checking: true, worktree: "new" });
  Object.assign(menu.worktree, { ready: true, root: "/worktrees", repo: { name: "repo", top: "/repo" } });
  const draw = () => menu.render(cx);
  const card = () => find(draw(), "worktree-card");
  assert.deepEqual(draw().styles.p, [32]);
  assert.deepEqual(card().styles.shadow_xl, []);
  assert.deepEqual(card().styles.rounded, [24]);
  assert.deepEqual(card().styles.role, ["dialog"]);
  assert.deepEqual(card().styles.accessibility_label, ["New Worktree of repo"]);
  assert.ok(card().childrenList.some(el => el.styles.p?.[0] === 12));
  assert.deepEqual(card().styles.bg, ["#262933"]);
  env.windowActive = false;
  assert.equal(card().styles.shadow_xl, undefined);
  assert.equal(find(draw(), "worktree-confirm").handlers.on_click, undefined);

  env.input.handlers.submit({}, cx);
  assert.deepEqual(execs, []);
  const shake = timers.at(-1);
  assert.equal(shake.ms, 40);
  const seed = draw();
  const pill = find(seed, "worktree-error-pill");
  assert.deepEqual(pill.childrenList, ["Enter a branch name."]);
  assert.deepEqual([pill.styles.opacity, pill.styles.top], [[0], [6]]);
  find(seed, "worktree-error-enter-1").handlers.on_size_change({}, cx);
  timers.at(-1).callback(cx);
  assert.deepEqual(find(draw(), "worktree-error-pill").styles.opacity, [1]);
  shake.callback(cx);
  assert.deepEqual(find(draw(), "worktree-input-shake").styles.left, [-3.5]);

  env.input.text = "bad branch";
  env.input.handlers.change({}, cx);
  assert.equal(find(draw(), "worktree-error-pill"), undefined);
  find(draw(), "worktree-confirm").handlers.on_click({}, cx);
  assert.deepEqual(execs[0].argv, ["check-ref-format", "--branch", "bad branch"]);
  execs[0].resolve({ code: 128, stderr: "Invalid branch name." });
  await Promise.all(tasks);
  assert.deepEqual(find(draw(), "worktree-error-pill").childrenList, ["Invalid branch name."]);
  assert.equal(timers.at(-1).ms, 40);
  const pending = timers.at(-1);
  menu.close();
  assert.equal(pending.cancelled, true);
});

test("worktree footer keeps Cancel first in a pair and last when stacked", async () => {
  const { worktreeFooter } = await fixture("main");
  const primary = () => element().id("worktree-confirm");
  const cancel = () => element().id("worktree-cancel");
  const row = worktreeFooter(primary(), cancel());
  assert.deepEqual(row.styles.gap, [10]);
  assert.deepEqual(row.childrenList.map(el => el.id), ["worktree-cancel", "worktree-confirm"]);
  assert.deepEqual(row.childrenList.map(el => el.styles.tab_index[0]), [0, 1]);
  for (const [options, ids] of [
    [{ stack: true }, ["worktree-confirm", "worktree-cancel"]],
    [{ actions: [element().id("worktree-retry")] }, ["worktree-confirm", "worktree-retry", "worktree-cancel"]],
  ]) {
    const column = worktreeFooter(primary(), cancel(), options);
    assert.deepEqual(column.styles.gap, [8]);
    assert.deepEqual(column.childrenList.map(el => el.id), ids);
    assert.deepEqual(column.childrenList.map(el => el.styles.tab_index[0]), ids.map((_, index) => index));
  }
});

test("Remove Worktree pairs a white-on-crimson confirm button with a raised Cancel", async () => {
  for (const dark of [true, false]) {
    const { menu, cx } = await fixture("linked", { checking: true, worktree: "remove", dark });
    const draw = () => find(menu.render(cx), "worktree-card").childrenList.find(n => find(n, "worktree-confirm"));
    assert.equal(draw().childrenList.some(n => n.styles.text_size?.[0] === 11), false);
    assert.deepEqual(find(menu.render(cx), "worktree-card").styles.role, ["alert_dialog"]);
    assert.equal(find(menu.render(cx), "worktree").handlers.on_mouse_down_out, undefined);
    menu.worktree.ready = true;
    const body = draw(), footer = body.childrenList.at(-1);
    const [confirm, cancel] = footer.childrenList;
    assert.deepEqual(footer.styles.gap, [8]);
    assert.deepEqual([confirm.id, cancel.id], ["worktree-confirm", "worktree-cancel"]);
    for (const [i, button] of footer.childrenList.entries()) {
      assert.deepEqual(button.styles.px, [12]);
      assert.deepEqual(button.styles.tab_index, [i]);
      assert.deepEqual(button.styles.w_full, []);
    }
    assert.deepEqual(confirm.styles.bg, [dark ? "#d9342b" : "#d72c23"]);
    assert.deepEqual(confirm.styles.font_semibold, []);
    assert.deepEqual(confirm.styles.text_color, ["#ffffff"]);
    const focused = element(), hovered = element();
    confirm.styles.focus[0](focused);
    assert.deepEqual(focused.styles.border_color, ["#ffffff"]);
    assert.deepEqual(cancel.styles.bg, ["#raised"]);
    assert.deepEqual(cancel.styles.font_medium, []);
    cancel.styles.hover[0](hovered);
    assert.deepEqual(hovered.styles.bg, ["#hover"]);
    const hint = body.childrenList.at(-2);
    assert.deepEqual(hint.styles.text_size, [11]);
    assert.deepEqual(hint.styles.text_color, ["#dim"]);
    menu.close();
  }
});

test("worktree dialog stacks at compact widths and all footer actions support keyboard focus", async () => {
  const { menu, env, cx } = await fixture(undefined, { checking: true, worktree: "new" });
  const dialog = menu.worktree;
  const actions = [];
  dialog.submitCreate = () => actions.push("create");
  dialog.retryOpenCreated = () => actions.push("retry");
  dialog.perform = () => actions.push("reopen");
  Object.assign(dialog, { ready: true, text: "feature" });
  const draw = id => find(menu.render(cx), `worktree-${id}`);
  // Empty branch disables confirm and keeps it out of Tab order so Tab reaches Cancel directly.
  dialog.text = "";
  assert.equal(draw("confirm").styles.tab_index, undefined);
  assert.deepEqual(draw("confirm").styles.tab_stop, [false]);
  assert.deepEqual(draw("cancel").styles.tab_index, [0]);
  dialog.text = "feature";
  assert.deepEqual(draw("confirm").styles.font_medium, []);
  assert.deepEqual(draw("confirm").styles.px, [12]);
  assert.deepEqual(draw("cancel").styles.bg, ["#raised"]);
  assert.deepEqual(draw("cancel").styles.tab_index, [0]);
  assert.deepEqual(draw("confirm").styles.tab_index, [1]);
  env.viewport = { width: 790, height: 560 };
  env.zoom = 1.3;
  assert.deepEqual(draw("confirm").styles.tab_index, [0]);
  assert.deepEqual(draw("cancel").styles.tab_index, [1]);
  const assertButton = (button, handle) => {
    assert.equal(button.styles.track_focus[0], handle);
    assert.deepEqual(button.styles.tab_stop, [true]);
    assert.equal(typeof button.styles.focus[0], "function");
  };
  assertButton(draw("cancel"), dialog.cancelFocus);
  assertButton(draw("confirm"), dialog.confirmFocus);
  draw("confirm").handlers.on_key_down({ keystroke: "enter", is_held: true }, cx);
  draw("confirm").handlers.on_key_down({ keystroke: "enter" }, cx);
  dialog.createdPath = "/worktree";
  env.viewport = { width: 1280, height: 800 };
  assert.deepEqual(draw("retry").styles.w_full, [], "the long label stacks at regular widths too");
  assertButton(draw("retry"), dialog.confirmFocus);
  draw("retry").handlers.on_key_down({ keystroke: "space" }, cx);
  dialog.spaceClosed = true;
  assertButton(draw("reopen"), dialog.confirmFocus);
  draw("reopen").handlers.on_key_down({ keystroke: "enter" }, cx);
  assert.deepEqual(actions, ["create", "retry", "reopen"]);
  draw("cancel").handlers.on_key_down({ keystroke: "space" }, cx);
  assert.deepEqual(env.closed, ["popup"]);
  menu.close();
  assert.ok(dialog.cancelFocus.released && dialog.confirmFocus.released);
});

test("Escape closes a pending popup and cleanup cancels its timeout and releases focus", async () => {
  const { menu, cx, execs, timers, tasks, env } = await fixture();
  menu.render(cx).handlers.on_key_down({ keystroke: "escape" }, cx);
  assert.deepEqual(env.closed, ["popup"]);
  assert.equal(env.stopped, 1);
  menu.close();
  assert.equal(timers[0].cancelled, true);
  assert.equal(env.releases, 1);
  execs.forEach(call => call.resolve({ code: 0, stdout: "/repo\n" }));
  await Promise.all(tasks);
  assert.equal(env.notifies, 0);
});

test("a missing folder and check mode render a complete fallback immediately", async () => {
  for (const options of [{ checking: true }, { folder: null }]) {
    const ui = await fixture(undefined, options);
    assert.deepEqual(ui.labels(), basic);
    assert.deepEqual(ui.execs, []);
  }
});

test("Close Space and Close Tab route the frozen target to the compact HIG dialog", async () => {
  for (const [tab, label, props] of [
    ["space", "Close Space", { role: "confirm-close-space", spaceId: "scratch" }],
    ["tab", "Close Tab", { role: "confirm-close", spaceId: "scratch", tabId: "t" }],
  ]) {
    const { menu, cx, env, labels } = await fixture("main", { tab });
    if (tab === "tab") env.args.target = { id: "t", space: "scratch" };
    menu.choose(labels().indexOf(label), cx);
    assert.deepEqual(env.closed, ["popup"]);
    assert.deepEqual(JSON.parse(JSON.stringify(env.opened)), [{
      mod: "echo-tabs", kind: "dialog", frame: "none", width: 420, modal: true, props,
    }]);
  }
});

test("native terminal menus hand off at the pointer with exact height and no focus or paint", async () => {
  for (const [options, height] of [[{ parent: false }, 199], [{}, 229], [{ parent: false, paneList: [] }, 70]]) {
    const { menu, cx, env } = await fixture(undefined, {
      tab: "pane", terminal: true, glassFrame: false, overlay: "host-ov", ...options,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(env.opened)), [{
      mod: "echo-menu", kind: "popup", frame: "none", width: 252, height,
      props: { tab: "pane", target: { pane: "p", terminal: "child" }, glassFrame: true },
    }]);
    assert.deepEqual(env.closed, ["host-ov"]);
    assert.equal(menu.render(cx), null);
    menu.close();
    assert.deepEqual([env.focuses, env.releases], [0, 0]);
  }
});

test("check mode and direct pane menus keep the native surface", async () => {
  for (const options of [{ checking: true }, { overlay: null }]) {
    const { menu, cx, env, labels } = await fixture(undefined, { tab: "pane", glassFrame: false, ...options });
    const root = menu.render(cx);
    assert.deepEqual(env.opened, []);
    assert.equal(root.styles.rounded, undefined);
    assert.equal(root.styles.bg, undefined);
    assert.equal(labels()[0], "Split Right");
    const row = find(root, "mi-0");
    assert.deepEqual(row.styles.rounded, [row.styles.h[0] / 2]);
  }
});

test("reopened terminal menus share the glass card and dispatch the original pane actions", async () => {
  const actions = [
    ["Split Right", "pane.split", { pane: "p", direction: "right" }],
    ["Split Down", "pane.split", { pane: "p", direction: "down" }],
    ["Zoom", "echo-chrome.focus-pane:p", {}],
    ["Copy Terminal ID", "copy", "child"],
    ["Send Right-Clicks to Pane", "terminal.right_click", { terminal: "child", to: "program" }],
    ["Close Pane", "echo-tabs.request-close-pane:p", {}],
  ];
  for (const [index, [label, command, args]] of actions.entries()) {
    const dark = index % 2 === 0;
    const { menu, cx, env, labels } = await fixture(undefined, { tab: "pane", terminal: true, parent: false, dark });
    const root = menu.render(cx);
    assert.deepEqual(root.styles.rounded, [20]);
    assert.deepEqual(root.styles.bg, [dark ? "#262933" : "#ffffff"]);
    const row = find(root, `mi-${index}`);
    assert.deepEqual(row.styles.rounded, [row.styles.h[0] / 2]);
    assert.equal(labels()[index], label);
    row.handlers.on_click({}, cx);
    if (command === "copy") assert.deepEqual(env.copied, [args]);
    else assert.deepEqual(env.runs, [[command, args]]);
    assert.deepEqual(env.closed, ["popup"]);
    assert.deepEqual(env.opened, []);
  }
});

test("context menu uses one selection, 30 px rows, destructive tint and the layout shortcut", async () => {
  const { menu, cx, env, timers } = await fixture(undefined, { tab: "tab", bindings: [
    { section: "global", action: "tab.close", keys: "ctrl-w" },
    { section: "layout:echo", action: "echo-tabs.request-close", keys: "cmd-w" },
  ] });
  const render = () => menu.render(cx);
  const row = index => find(render(), `mi-${index}`);
  assert.equal(menu.at, -1);
  assert.equal(find(render(), "menu-selection"), undefined);
  assert.deepEqual(row(2).styles.h, [30]);
  assert.deepEqual(row(2).styles.text_color, ["#ff453a"]);
  assert.equal(row(2).childrenList.at(-1).childrenList[0], "⌘W");
  row(1).handlers.on_hover(true, cx);
  const frame1 = render();
  assert.equal(find(frame1, "mi-1").styles.bg, undefined);
  const firstPill = find(frame1, "menu-selection");
  assert.deepEqual(firstPill.styles.bg, ["#selected"]);
  assert.deepEqual(firstPill.styles.top, [30]);
  assert.equal(firstPill.springs.top.response, 0);
  frame1.handlers.on_key_down({ keystroke: "down" }, cx);
  const frame2 = render();
  assert.equal(find(frame2, "mi-1").styles.bg, undefined);
  assert.equal(find(frame2, "mi-1").styles.hover, undefined);
  assert.equal(find(frame2, "mi-2").styles.bg, undefined);
  const secondPill = find(frame2, "menu-selection");
  assert.deepEqual(secondPill.styles.top, [69]);
  assert.deepEqual(JSON.parse(JSON.stringify(secondPill.springs.top)), { response: 170, damping: 0.88 });
  render().childrenList.at(-1).handlers.on_size_change({}, cx);
  timers.at(-1).callback(cx);
  render().handlers.on_key_down({ keystroke: "enter" }, cx);
  render().handlers.on_key_down({ keystroke: "enter" }, cx);
  assert.equal(env.closed.length, 0);
  timers.at(-1).callback(cx);
  assert.deepEqual(env.closed, ["popup"]);
  assert.equal(env.opened.length, 1);
});

test("terminal and workspace context menus identify their actions with monochrome glyphs", async () => {
  const pane = await fixture(undefined, { tab: "pane", terminal: true });
  const paneList = find(pane.menu.render(pane.cx), "menu-list").childrenList;
  assert.equal(paneList[0].childrenList.at(-1).childrenList[0].icon, "mods/echo-icons/ui/panel-right.svg");
  assert.equal(paneList[1].childrenList.at(-1).childrenList[0].icon, "mods/echo-icons/ui/panel-bottom.svg");
  assert.ok(paneList.some(el => el.childrenList.at(-1)?.childrenList?.[0]?.icon === "mods/echo-icons/ui/archive.svg"));
  const global = await fixture(undefined, { tab: "global" });
  const icons = find(global.menu.render(global.cx), "menu-list").childrenList.flatMap(el => el.childrenList)
    .filter(el => el.styles.role?.[0] === "menu_item").map(el => el.childrenList[0].icon);
  assert.ok(icons.includes("mods/echo-icons/ui/file-text.svg"));
  assert.ok(icons.includes("mods/echo-icons/ui/layers.svg"));
});

test("a kept terminal shows its copy shortcut, copies its ID before dismissal and posts one focus-neutral toast", async () => {
  const bindings = [{ section: "layout:echo", action: "echo-tabs.copy-terminal-id", keys: "cmd-alt-c" }];
  const { menu, cx, env, labels, timers } = await fixture(undefined, { tab: "pane", terminal: true, bindings });
  assert.deepEqual(labels(), ["Split Right", "Split Down", "Zoom", "Copy Terminal ID", "Send Right-Clicks to Pane", "Send Back to parent", "Close Pane"]);
  const root = menu.render(cx);
  root.childrenList.at(-1).handlers.on_size_change({}, cx);
  timers.at(-1).callback(cx);
  const copy = find(root, "mi-3"), hint = copy.childrenList.at(-1);
  assert.equal(copy.childrenList[0].icon, "mods/echo-git/icons/copy.svg");
  const zoomWithHint = find(root, "mi-2");
  assert.equal(zoomWithHint.childrenList.length, 2, "unbound items omit the empty keyHint div");
  assert.deepEqual(hint.styles.text_size, [11]);
  assert.deepEqual(hint.styles.text_color, ["#dim"]);
  assert.deepEqual(hint.childrenList, ["⌥⌘C"]);
  copy.handlers.on_click({}, cx);
  copy.handlers.on_click({}, cx);
  assert.deepEqual(env.copied, ["child"]);
  assert.deepEqual(env.toasts, [{ title: "Copied child", body: "Scratch / Work · Terminal ID", level: "success", timeout: 2200, icon: "child.svg" }]);
  assert.deepEqual(env.closed, []);
  timers.at(-1).callback(cx);
  assert.deepEqual(env.closed, ["popup"]);
  const { overlay } = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url)));
  assert.ok(overlay.width >= 252 && overlay.height >= 8 * 30 + 9 + 12);
});

test("a Peek or unlisted terminal offers Copy first, including with notifications unavailable", async () => {
  for (const notify of [true, false]) {
    const { menu, cx, env, labels } = await fixture(undefined, { tab: "pane", folder: null, notify });
    env.args.target.terminal = "box:t12";
    assert.deepEqual(labels(), ["Copy Terminal ID"]);
    menu.choose(0, cx);
    assert.deepEqual(env.copied, ["box:t12"]);
    assert.deepEqual(env.toasts, notify ? [{ title: "Copied box:t12", body: "Terminal ID", level: "success", timeout: 2200 }] : []);
    assert.deepEqual(env.closed, ["popup"]);
  }
  const ui = await fixture(undefined, { tab: "pane" });
  assert.ok(!ui.labels().includes("Copy Terminal ID"));
});

test("tab copy honors the click target, then focused, agent and first terminal, above the close divider", async () => {
  const paneList = [
    { tab: "other", terminal: "wrong", focused: true },
    { tab: "t", terminal: "first" }, { tab: "t", terminal: "agent", program: { agent: true } },
    { tab: "t", terminal: "focused", focused: true }, { tab: "t", terminal: null, focused: true },
  ];
  for (const expected of ["explicit", "focused", "agent", "first", null]) {
    const { menu, cx, env, labels } = await fixture(undefined, { tab: "tab", paneList });
    env.args.target = { id: "t", space: "scratch", terminal: expected === "explicit" ? expected : null };
    assert.deepEqual(labels(), ["Rename", "New Tab", ...(expected ? ["Copy Terminal ID"] : []), "Close Tab"]);
    if (!expected) break;
    const wrappers = find(menu.render(cx), "menu-list").childrenList;
    const wrapper = index => wrappers.find(el => el.childrenList.some(child => child.id === `mi-${index}`));
    assert.equal(wrapper(2).childrenList.length, 1);
    assert.equal(wrapper(3).childrenList[0].styles.h[0], 1);
    menu.at = 2;
    menu.render(cx).handlers.on_key_down({ keystroke: "enter" }, cx);
    assert.deepEqual(env.copied, [expected]);
    assert.equal(env.toasts[0].body, "Scratch / Work · Terminal ID");
    const hit = paneList.find(p => p.terminal === expected);
    if (hit) hit.terminal = null;
  }
});

test("the tab copy shortcut follows live remaps and clears when unbound", async () => {
  const bindings = [{ section: "layout:echo", action: "echo-tabs.copy-terminal-id", keys: "cmd-alt-c" }];
  const { menu, cx, env } = await fixture(undefined, { tab: "tab", bindings });
  env.args.target.terminal = "t172";
  const copyRow = () => find(menu.render(cx), "menu-list").childrenList.flatMap(el => el.childrenList)
    .find(row => row.styles.accessibility_label?.[0] === "Copy Terminal ID");
  const hint = () => {
    const before = env.keyReads;
    const row = copyRow();
    assert.equal(env.keyReads, before + 1, "one keybinding snapshot for the entire menu");
    return row.childrenList.length > 2 ? row.childrenList.at(-1).childrenList[0] : "";
  };
  assert.equal(hint(), "⌥⌘C");
  bindings[0].keys = "cmd-shift-y";
  assert.equal(hint(), "⇧⌘Y");
  bindings.pop();
  assert.equal(hint(), "");
  assert.equal(copyRow().childrenList.length, 2, "empty keyHint div is omitted when unbound");
});

test("global menu lists the four v2 themes, truncates labels and uses pointer cursor", async () => {
  const { menu, cx, labels } = await fixture(undefined, { tab: "global" });
  const allLabels = labels();
  assert.deepEqual(allLabels, [
    "New Space", "Keybinds",
    "Theme: Dark", "Theme: Light", "Theme: Dark Contrast", "Theme: Light Contrast",
  ]);
  for (const stale of ["graphite", "ink", "moss", "atom-one-dark"]) {
    assert.ok(!allLabels.some(l => l.toLowerCase().includes(stale)));
  }
  const root = menu.render(cx);
  for (let i = 0; i < allLabels.length; i++) {
    const row = find(root, `mi-${i}`);
    assert.deepEqual(row.styles.cursor_pointer, []);
    const labelEl = row.childrenList[1];
    assert.deepEqual(labelEl.styles.min_w, [0]);
    assert.deepEqual(labelEl.styles.truncate, []);
  }
  const themes = JSON.parse(JSON.stringify(menu.list.filter(it => it[1] === "app.theme").map(it => it[2].name)));
  assert.deepEqual(themes, [
    "echo-dark",
    "echo-light",
    "echo-contrast-dark",
    "echo-contrast-light",
  ]);
});

test("context menu rows cascade on entry and fade before the overlay closes", async () => {
  const { menu, cx, timers, env } = await fixture(undefined, { tab: "global" });
  const draw = () => menu.render(cx);
  const seed = draw();
  assert.deepEqual(find(seed, "mi-5").styles.opacity, [0]);
  assert.deepEqual(find(seed, "mi-5").styles.top, [4]);
  find(seed, "menu-enter").handlers.on_size_change({}, cx);
  timers.at(-1).callback(cx);
  const open = draw();
  open.handlers.on_key_down({ keystroke: "escape" }, cx);
  const exit = draw();
  for (let i = 0; i < 6; i++) {
    const entered = find(open, `mi-${i}`), exiting = find(exit, `mi-${i}`);
    assert.deepEqual(entered.styles.opacity, [1]);
    assert.equal(entered.transitions.opacity.delay, i * 14);
    assert.equal(entered.transitions.top.delay, i * 14);
    assert.deepEqual(exiting.styles.opacity, [0]);
    assert.equal(exiting.transitions.opacity.delay, undefined);
    assert.equal(exiting.transitions.opacity.duration, 70);
  }
  assert.equal(exit.transitions.opacity.duration, 100);
  assert.deepEqual(env.closed, []);
  timers.at(-1).callback(cx);
  assert.deepEqual(env.closed, ["popup"]);
});

test("menu SlidingHighlight snaps on initial hover and Reduce Motion, and glides across dividers", async () => {
  const { menu, cx, env } = await fixture(undefined, { tab: "global" });
  const render = () => menu.render(cx);
  assert.equal(find(render(), "menu-selection"), undefined);
  find(render(), "mi-0").handlers.on_hover(true, cx);
  let pill = find(render(), "menu-selection");
  assert.deepEqual([pill.styles.top, pill.styles.h, pill.styles.rounded], [[0], [30], [pill.styles.h[0] / 2]]);
  assert.equal(pill.springs.top.response, 0);
  assert.deepEqual(pill.styles.border_color, ["#ffffff22"]);

  // Hover across the Keybinds + Theme dividers (mi-0=0, div=+9, mi-1=39, div=+9, mi-2=78, mi-3=108).
  find(render(), "mi-2").handlers.on_hover(true, cx);
  pill = find(render(), "menu-selection");
  assert.deepEqual(pill.styles.top, [78]);
  assert.deepEqual(JSON.parse(JSON.stringify(pill.springs.top)), { response: 170, damping: 0.88 });

  // Light sculpted rim.
  env.dark = false;
  pill = find(render(), "menu-selection");
  assert.deepEqual(pill.styles.border_color, ["#00000014"]);

  // Reduce Motion snaps without spring.
  env.store.set("echo.system", { reduceMotion: true });
  find(render(), "mi-3").handlers.on_hover(true, cx);
  pill = find(render(), "menu-selection");
  assert.deepEqual(pill.styles.top, [108]);
  assert.equal(pill.springs.top, undefined);
  assert.equal(pill.transitions.top.duration, 0);

  // A direct pane menu still fits the native frame.
  const pane = await fixture(undefined, { tab: "pane", glassFrame: false, overlay: null });
  find(pane.menu.render(pane.cx), "mi-0").handlers.on_hover(true, pane.cx);
  const nativePill = find(pane.menu.render(pane.cx), "menu-selection");
  assert.deepEqual(nativePill.styles.rounded, [nativePill.styles.h[0] / 2]);
});

test("custom menus use an opaque backing and sculpt only in regular active mode", async () => {
  for (const dark of [true, false]) {
    const { menu, cx, env } = await fixture("main", { tab: "space", dark });
    const draw = () => menu.render(cx);
    assert.ok(find(draw(), "hig-inner-bevel"));
    for (const pref of ["reduceTransparency", "increaseContrast"]) {
      env.store.set("echo.system", { [pref]: true });
      assert.deepEqual(draw().styles.bg, [dark ? "#262933" : "#ffffff"]);
      assert.ok(!find(draw(), "hig-inner-bevel"));
    }
    env.store.clear();
    env.windowActive = false;
    assert.deepEqual(draw().styles.bg, [dark ? "#303030" : "#ebebeb"]);
    assert.ok(!find(draw(), "hig-inner-bevel"));
  }
  const native = await fixture(undefined, { tab: "pane", glassFrame: false, checking: true, dark: true });
  assert.equal(native.menu.render(native.cx).styles.bg, undefined);
});

test("direct menu.close() returns null from render() and blocks stale hover, click, key, timers, and notify", async () => {
  const { menu, cx, env, timers } = await fixture("main", { tab: "space" });
  const root = menu.render(cx);
  root.childrenList.at(-1).handlers.on_size_change({}, cx);
  timers.at(-1).callback(cx);
  const item = find(root, "mi-0");
  assert.ok(item?.handlers.on_hover);
  assert.ok(item?.handlers.on_click);

  menu.close();
  assert.equal(menu.render(cx), null);

  const timersBefore = timers.length;
  const notifiesBefore = env.notifies;
  const closedBefore = env.closed.length;
  const openedBefore = env.opened.length;
  item.handlers.on_hover(true, cx);
  item.handlers.on_click({}, cx);
  root.handlers.on_key_down({ keystroke: "down" }, cx);
  root.handlers.on_key_down({ keystroke: "enter" }, cx);
  root.handlers.on_key_down({ keystroke: "escape" }, cx);

  assert.equal(menu.at, -1);
  assert.equal(timers.length, timersBefore);
  assert.equal(env.notifies, notifiesBefore);
  assert.equal(env.closed.length, closedBefore);
  assert.equal(env.opened.length, openedBefore);
});

test("hidden cold menu waits to start its checkout lookup and deadline until presented", async () => {
  const { env, menu, cx, execs, timers, tasks, labels } = await fixture(undefined, { visible: false });
  menu.render(cx);
  assert.deepEqual([execs.length, timers.length], [0, 0]);
  env.visible = true;
  menu.render(cx);
  menu.render(cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(execs.length, 3);
  execs[0].resolve({ code: 0, stdout: "/repo" });
  for (const call of execs.slice(1)) call.resolve({ code: 0, stdout: "/repo/.git" });
  await Promise.all(tasks);
  assert.deepEqual(labels(), main);
});

test("Focus mode removes both pane splits from the context menu", async () => {
  const { menu, cx, env, labels } = await fixture(undefined, { tab: "pane", terminal: true });
  env.store.set("echo.focus-mode", { active: true });
  menu.render(cx);
  assert.equal(labels()[0], "Exit Focus Mode");
  assert.ok(!labels().some(label => label.startsWith("Split")));
});
