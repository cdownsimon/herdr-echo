import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '../../echo-spaces');
const SRC = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");

// Allocation serial approximates the native arena position: an element with no
// explicit id is keyed by where the render built it, so nodes built inside a
// condition can shift identities behind them.
let serial = 0;

function makeElement(kind) {
  const target = { kind, childrenList: [], handlers: {}, styles: {}, calls: {}, serial: ++serial };
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === "symbol") return undefined;
      return (...args) => {
        if (prop === "id") t.elementId = args[0];
        else if (prop === "child") t.childrenList.push(args[0]);
        else if (prop === "children") t.childrenList.push(...args[0]);
        else if (prop === "when") { if (args[0]) args[1](proxy); }
        else if (prop.startsWith("on_")) {
          const fn = args.slice(-1)[0];
          t.handlers[prop] = fn;
        }
        else t.styles[prop] = args;
        (t.calls[prop] ??= []).push(args);
        return proxy;
      };
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
  return proxy;
}

function findById(el, id) {
  if (!el || typeof el !== "object") return null;
  if (el.elementId === id) return el;
  for (const child of el.childrenList ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

const SPINNER_ICON = "mods/echo-icons/ui/spinner.svg";
// scope is the chain of explicit element ids of the nearest keyed ancestors;
// id is the element's own explicit id or its allocation serial.
function spinners(root, stack = [], out = []) {
  if (!root || typeof root !== "object") return out;
  if (root.kind === "svg" && root.source === SPINNER_ICON)
    out.push({ scope: stack.join("/"), id: typeof root.elementId === "string" ? root.elementId : `#${root.serial}`, el: root });
  const next = typeof root.elementId === "string" ? [...stack, root.elementId] : stack;
  for (const c of root.childrenList ?? []) spinners(c, next, out);
  return out;
}

const ident = (s) => `${s.scope}/${s.id}`;
const spinnerIn = (tree, scopeId) => spinners(tree).filter(s => s.scope.split("/").includes(scopeId));

function pathBuilder() {
  const path = { add_polygon: () => path, move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, build: () => ({}) };
  return path;
}

async function loadMod(env, source = SRC) {
  const el = () => makeElement("div");
  const stubs = {
    "gpui-kit": {
      Background: { linear_gradient: (...args) => args },
      PathBuilder: {
        fill: () => pathBuilder(),
        stroke: () => pathBuilder(),
      },
      View: class {},
      div: el,
      svg: (source) => Object.assign(makeElement("svg"), { source }),
      image: (source) => Object.assign(makeElement("image"), { source }),
    },
    "gpui-base": {
      InputState: { new: () => ({ value: () => "", on() {}, release() {} }) },
      Input: { new: el },
      v_flex: () => makeElement("v_flex"),
      h_flex: () => makeElement("h_flex"),
      Button: { new: (id) => Object.assign(makeElement("button"), { elementId: id }) },
      Popup: { new: (id, trigger) => Object.assign(makeElement("popup"), { elementId: id, trigger }) },
      Scrollbar: { vertical: () => makeElement("scrollbar"), horizontal: () => makeElement("scrollbar") },
      ScrollHandle: { new: () => ({ offset: () => ({ x: 0, y: 0 }), content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }), scroll_to_item() {}, release() { return true; } }) },
    },
    herdr: {
      agents: () => env.agents,
      checking: () => env.checking ?? false,
      terminals: () => env.terminals,
      panes: () => env.panes,
      focused: () => env.focused,
      spaces: () => env.spaces,
      machines: () => env.machines ?? [],
      readTextFile: async () => null,
      watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
      home: () => "/Users/test",
      appHome: () => "/Users/test/.config/herdr-app",
      exec: async (cmd, args, opts) => env.exec ? env.exec(cmd, args, opts) : { code: 1, stdout: "", stderr: "" },
      hc: async (args) => env.hc ? env.hc(args) : { code: 0, stdout: JSON.stringify({ text: "" }) },
      nextCommand: () => new Promise((resolve) => env.cmdResolvers.push(resolve)),
      run: (name, args) => env.ran.push([name, args]),
      theme: () => Object.fromEntries("surface background raised hover selected chrome popover muted dim foreground working blocked done idle input border solid solid_foreground accent selection ansi0 ansi1 ansi2 ansi3 ansi4 ansi5 ansi6 ansi7 ansi8 ansi9 ansi10 ansi11 ansi12 ansi13 ansi14 ansi15".split(" ").map(key => [key, `#${key}`])),
      settings: () => env.settings ?? { dark: true },
      shared: (k) => env.store.get(k),
      setShared: (k, v) => { env.setSharedWrites.push(k); env.store.set(k, v); },
      setAgentOrder: (list) => env.agentOrder.push(list),
      openOverlay: (spec) => { env.overlays.push(JSON.parse(JSON.stringify(spec))); return `overlay-${env.overlays.length}`; },
      closeOverlay: (id) => env.closed.push(id),
      props: () => env.props ?? {},
      window: () => env.win,
      layout: () => env.layout,
    },
  };
  const context = vm.createContext({
    window: { paint_path: () => makeElement("path"), viewport_size: () => env.viewport ?? null },
    localStorage: {
      getItem: (k) => env.storage.get(k) ?? null,
      setItem: (k, v) => env.storage.set(k, String(v)),
      removeItem: (k) => env.storage.delete(k),
    },
  });
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    cache.set(name, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context }));
  }
  const mod = new vm.SourceTextModule(source, { context });
  const material = new vm.SourceTextModule(fs.readFileSync(new URL("../hig-ui.js", import.meta.url), "utf8"), { context });
  cache.set("./hig-ui.js", material);
  if (source.includes("./smooth-reveal.js"))
    cache.set("./smooth-reveal.js", new vm.SourceTextModule(fs.readFileSync(path.join(ROOT, "smooth-reveal.js"), "utf8"), { context }));
  if (source.includes("./agents-list.js"))
    cache.set("./agents-list.js", new vm.SourceTextModule(fs.readFileSync(path.join(ROOT, "agents-list.js"), "utf8"), { context }));
  if (source.includes('./peek.js')) {
    const peekMod = new vm.SourceTextModule(fs.readFileSync(new URL("../peek.js", import.meta.url), "utf8"), { context });
    cache.set("./peek.js", peekMod);
  }
  await mod.link((specifier) => cache.get(specifier));
  await mod.evaluate();
  env.higNamespace = material.namespace;
  const wrapRender = Cls => {
    if (typeof Cls?.prototype?.render !== "function" || Cls.prototype.render.__wrapped) return;
    const orig = Cls.prototype.render;
    const wrapped = function (...args) {
      env.renderDepth = (env.renderDepth ?? 0) + 1;
      try { return orig.apply(this, args); } finally { env.renderDepth--; }
    };
    wrapped.__wrapped = true;
    Cls.prototype.render = wrapped;
  };
  wrapRender(mod.namespace.default);
  wrapRender(mod.namespace.PeekHeader);
  wrapRender(mod.namespace.PeekSheetMotion);
  return mod.namespace;
}

function world({ agents = [], terminals = [], panes = [], spaces = [], sort = "grouped", changed = {} } = {}) {
  const env = {
    agents, terminals, panes, spaces,
    focused: {},
    layout: {},
    win: { platform: "linux", active: true },
    store: new Map(Object.entries({ "echo-agents.sort": sort })),
    storage: new Map(Object.entries({ "echo-agents.changed": JSON.stringify(changed) })),
    ran: [],
    agentOrder: [],
    pollers: [],
    props: {},
    overlays: [],
    closed: [],
    setSharedWrites: [],
    cmdResolvers: [],
    renderDepth: 0,
  };
  env.afters = [];
  env.cx = {
    stop_propagation() {}, notify() {},
    spawn(fn) { return Promise.resolve(fn(env.cx)); },
    focus_handle() {
      if (env.renderDepth > 0) throw new Error("cx.focus_handle() cannot run during render");
      return { focus() { env.focusedHandle = true; }, is_focused() { return false; }, release() { env.releasedHandle = true; } };
    },
    timer: {
      every(_ms, cb) { env.pollers.push(cb); return { cancel() {} }; },
      after(ms, cb) { const task = (cx) => { if (!task.cancelled) cb(cx); }; task.ms = ms; env.afters.push(task); return { cancel() { task.cancelled = true; } }; },
    },
  };
  return env;
}

async function view(env) {
  const { default: Cls } = await loadMod(env);
  const v = new Cls();
  v.init(undefined, env.cx);
  return v;
}

const render = (v, cx) => { serial = 0; return v.render(cx); };

const workingAgent = (address, name) => ({
  address, status: "working", space: "s", space_name: "Space", tab: "t1",
  pane: `p-${address}`, seq: 1, pinned: false, focused: false,
  program: { name, icon: `${name}.png`, tint: false }, title: name,
});
const SPACES = [{ id: "s", name: "Space", active: true, tabs: [{ id: "t1", name: "Work", named: true }] }];

// Hovered, unhovered and re-unhovered renders of the same list.
async function hoverPhases(v, address, cx) {
  const r1 = render(v, cx);
  findById(r1, `ag-${address}`).handlers.on_hover(true, cx);
  const r2 = render(v, cx);
  findById(r2, `ag-${address}`).handlers.on_hover(false, cx);
  const r3 = render(v, cx);
  return [r1, r2, r3];
}

test("hover keeps each working spinner's retained SVG identity", async () => {
  const env = world({
    agents: [workingAgent("a", "One"), workingAgent("b", "Two")],
    spaces: SPACES,
    changed: { a: { s: "working", at: 1 }, b: { s: "working", at: 1 } },
  });
  const v = await view(env);
  const [r1, r2, r3] = await hoverPhases(v, "a", env.cx);

  assert.equal(findById(r1, "pin-a"), null, "pin hidden before hover");
  assert.ok(findById(r2, "pin-a"), "pin overlays the time column while hovered");
  assert.equal(findById(r3, "pin-a"), null, "pin hidden after hover-out");

  for (const row of ["a", "b"]) {
    const ids = [r1, r2, r3].map((r) => {
      const s = spinnerIn(r, `ag-${row}`);
      assert.equal(s.length, 1, `one spinner in ag-${row}`);
      assert.deepEqual(s[0].el.styles.spin, [900]);
      return ident(s[0]);
    });
    assert.deepEqual(ids, [ids[0], ids[0], ids[0]], `ag-${row} spinner identity stable across hover`);
    assert.ok(ids[0].endsWith(`/working-activity-${row}`), "stable named SVG identity");
  }
  assert.notEqual(ident(spinnerIn(r1, "ag-a")[0]), ident(spinnerIn(r1, "ag-b")[0]),
    "rows keep distinct spinner identities");
});

test("family rows reserve the same time and status columns during parent hover", async () => {
  const env = world({
    agents: [workingAgent("p", "Parent")],
    terminals: [{ address: "k", parent: "p", state: "live", status: "idle", name: "Child" }],
    spaces: SPACES,
    changed: { p: { s: "working", at: 1 } },
  });
  const v = await view(env);
  for (const [phase, r] of (await hoverPhases(v, "p", env.cx)).entries()) {
    for (const id of ["ag-p", "sub-k"]) {
      const row = findById(r, id);
      assert.deepEqual(row.styles.border, [2]);
      assert.deepEqual(row.styles.pr, [6]);
      assert.equal(row.styles.border[0] + row.styles.pr[0], 8);
      const [time, status] = row.childrenList.at(-1).childrenList;
      assert.deepEqual(time.styles.w, [28]);
      assert.deepEqual(status.styles.size, [16]);
      if (id === "ag-p" && phase === 1) {
        const pin = findById(time, "pin-p");
        assert.ok(pin, "pin lives inside the fixed time column");
        assert.deepEqual(pin.styles.absolute, []);
      }
    }
    const disclosure = findById(r, "fold-p");
    const parent = findById(r, "ag-p");
    assert.equal(parent.childrenList.at(-2), disclosure, "disclosure borders the trailing columns");
    const title = parent.childrenList.find(el => el?.styles?.flex_1);
    assert.deepEqual(title.styles.flex_1, []);
    assert.deepEqual(title.styles.min_w, [0]);
    assert.equal(title.styles.max_w, undefined);
  }
});

test("parent, sub-agent and collapsed Space rollup scopes each own one native spinner", async () => {
  const env = world({
    agents: [workingAgent("p", "Parent")],
    terminals: [
      { address: "p", state: "live", status: "working", program: { name: "Parent" } },
      { address: "k", parent: "p", state: "live", status: "working", name: "Sub", program: { name: "Sub" } },
    ],
    spaces: SPACES,
    changed: { p: { s: "working", at: 1 } },
  });
  const v = await view(env);

  let r = render(v, env.cx);
  const foldId = "fold-p";
  const fold = findById(r, foldId);
  assert.ok(findById(r, "hint-fold-p-Hide sub-agents"));
  fold.handlers.on_mouse_down({}, env.cx);
  r = render(v, env.cx);
  assert.equal(findById(r, "hint-fold-p-Hide sub-agents"), null);
  findById(r, foldId).handlers.on_click({}, env.cx);
  r = render(v, env.cx);
  assert.equal(findById(r, "sub-k"), null);
  findById(r, foldId).handlers.on_hover(false, env.cx);
  r = render(v, env.cx);
  assert.ok(findById(r, "hint-fold-p-Show sub-agents"));
  findById(r, foldId).handlers.on_click({}, env.cx);
  r = render(v, env.cx);

  const parent = spinnerIn(r, "ag-p"), sub = spinnerIn(r, "sub-k");
  assert.equal(parent.length, 1, "parent row spinner");
  assert.equal(sub.length, 1, "sub-agent row spinner");
  assert.notEqual(ident(parent[0]), ident(sub[0]), "distinct scoped paths");
  assert.equal(new Set(spinners(r).map(ident)).size, spinners(r).length, "no scoped-path collisions");

  // Collapsing Space s rolls up its working agent into #space-rollup-s with a native spinner.
  findById(r, "worktree-fold-s").handlers.on_click({}, env.cx);
  r = render(v, env.cx);
  const folded = spinnerIn(r, "space-rollup-s");
  assert.equal(folded.length, 1, "collapsed Space rollup spinner");
  assert.deepEqual(folded[0].el.styles.spin, [900]);

  env.win.active = false;
  r = render(v, env.cx);
  const inactive = spinnerIn(r, "space-rollup-s");
  assert.equal(inactive.length, 1);
  assert.deepEqual(inactive[0].el.styles.spin, [900]);

  env.win.active = true;
  env.store.set("echo.system", { reduceMotion: true });
  const still = spinnerIn(render(v, env.cx), "space-rollup-s");
  assert.equal(still.length, 1);
  assert.equal(still[0].el.styles.spin, undefined, "Reduce Motion keeps the vector still");
  env.store.delete("echo.system");
  r = render(v, env.cx);
  assert.deepEqual(spinnerIn(r, "space-rollup-s")[0].el.styles.spin, [900]);
  assert.equal(descend(r).some(node => node.kind === "image" && node.source?.endsWith(".webp")), false);

  findById(r, "worktree-fold-s").handlers.on_click({}, env.cx);
  env.agents[0].status = "idle";
  env.terminals[1].status = "idle";
  r = render(v, env.cx);
  assert.equal(spinners(r).filter(spinner => !spinner.scope.includes("-previous")).length, 0,
    "idle status shows no live working indicator");
  v.close();
});

const childTerminal = { address: "child", parent: "a", name: "First child", state: "live" };

test("Unified tree paints straight 1px vertical guides aligned to Space and Agent icon left edges with zero horizontal elbows", async () => {
  const env = world({
    agents: [workingAgent("a", "One")],
    terminals: [
      { address: "a", state: "live", status: "working" },
      { address: "child", parent: "a", state: "live", status: "working", name: "Child" },
      { address: "grandchild", parent: "child", state: "live", status: "idle", name: "Grand" },
    ],
    spaces: SPACES,
  });
  const v = await view(env);
  const frame = render(v, env.cx);
  const list = findById(frame, "glass-spaces-list");
  const guides = list.childrenList.filter(el => typeof el?.elementId === "string" && el.elementId.startsWith("tree-guide-"));
  assert.equal(guides.length, 3, "Guide #1 (Space), Guide #2 (Agent), Guide #3 (Subagent)");
  assert.deepEqual(guides.map(g => g.styles.left[0]).sort((a, b) => a - b), [15.5, 27.5, 37.5]);
  assert.ok(guides.every(g => g.styles.w[0] === 1 && g.styles.h[0] > 1));
  v.close();
});

test("one sculpted #space-selection lens slides between Space, Agent, and Subagent clear of vertical guides", async () => {
  const agent = workingAgent("a", "One");
  agent.focused = true;
  const env = world({ agents: [agent], spaces: SPACES });
  const v = await view(env);
  let frame = render(v, env.cx);
  findById(frame, "glass-spaces-list").handlers.on_size_change({ width: 244, height: 220 }, env.cx);
  const parentLens = findById(frame, "space-selection");
  assert.deepEqual(parentLens.styles.absolute, []);
  assert.deepEqual(parentLens.styles.left, [14], "Agent lens starts cleanly clear of Guide #1");
  assert.deepEqual(parentLens.styles.h, [28]);
  assert.deepEqual(parentLens.styles.bg, ["#ffffff1a"]);
  assert.deepEqual(parentLens.styles.border_color, ["#ffffff24"]);
  assert.equal(parentLens.childrenList[0].childrenList.length, 3);

  env.terminals.push(childTerminal);
  frame = render(v, env.cx);
  findById(frame, `space-rows-refresh-${v.spaceRows.token}`).handlers.on_size_change({}, env.cx);
  while (env.afters.length) env.afters.shift()(env.cx);
  agent.focused = false;
  env.focused = { terminal: "child" };
  v.agentsList.rowFocus.set("sub:child", env.cx.focus_handle());
  frame = render(v, env.cx);
  const subLens = findById(frame, "space-selection");
  assert.deepEqual(subLens.styles.left, [24], "Subagent lens indents cleanly clear of Guide #2");
  assert.deepEqual(subLens.styles.h, [24]);
  assert.deepEqual(subLens.styles.bg, ["#ffffff1a"]);
  assert.equal(subLens.styles.top[0], parentLens.styles.top[0] + 32);
  v.close();
});

test("first child arrival and first unfold seed and expand the child slot", async () => {
  for (const folded of [false, true]) {
    const env = world({
      agents: [workingAgent("a", "One")],
      terminals: folded ? [childTerminal] : [],
      spaces: SPACES,
    });
    const v = await view(env);
    if (folded) v.agentsList.folded.add("a");
    const initial = render(v, env.cx);
    assert.equal(findById(initial, "sub-child"), null);
    if (folded) findById(initial, "fold-a").handlers.on_click({}, env.cx);
    else env.terminals.push(childTerminal);
    const frame = render(v, env.cx);
    const fx = v.spaceRows.effects.get("sub:child");
    assert.equal(fx.kind, "add");
    assert.equal(fx.seed, true);
    if (folded) assert.equal(fx.resizing, true);
    const marker = findById(frame, `space-rows-refresh-${v.spaceRows.token}`);
    marker.handlers.on_size_change({}, env.cx);
    while (env.afters.length) env.afters.shift()(env.cx);
    const expanded = render(v, env.cx);
    assert.ok(findById(expanded, "sub-child"));
    v.close();
  }
});

const loadPeek = (env) => loadMod(env, fs.readFileSync(new URL("../peek.js", import.meta.url), "utf8"));
function descend(node, out = []) {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.childrenList ?? []) descend(child, out);
  return out;
}
function textOf(node) {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  return (node.childrenList ?? []).map(textOf).join(" ");
}
function runAfter(env, ms) {
  const index = env.afters.findIndex(task => task.ms === ms && !task.cancelled);
  assert.notEqual(index, -1, `timer ${ms}ms is pending`);
  const [task] = env.afters.splice(index, 1);
  task(env.cx);
}
function peekFixture(status = "working") {
  const child = {
    address: "child", parent: "parent", state: "live", status, name: "lg-hig-devin",
    program: { key: "agent", name: "Agent", agent: true }, app: "devin", title: "devin: child",
  };
  const env = world({
    terminals: [child, { address: "parent", state: "live", name: "t10x" }],
    spaces: [{ id: "s", active: true, machine: null, tabs: [{ id: "t1" }] }],
  });
  env.settings = { dark: true, zoom: 1 };
  env.store.set("layout", "echo");
  env.props = { terminal: "child", overlay: "live-overlay" };
  return env;
}

test("PeekHeader renders the glass HIG agent header and vector controls", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  const header = peek.renderPeekHeader("child");
  const text = textOf(header);
  assert.ok(text.includes("lg-hig-devin"));
  assert.ok(text.includes("Working"));
  assert.ok(!text.includes("from t10x"));
  assert.ok(text.includes("Keep as Tab"));
  assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(text), "no braille spinner text");
  const nodes = descend(header);
  const activity = nodes.find(node => node.kind === "svg" && node.source === SPINNER_ICON);
  assert.ok(activity, "working uses the native activity indicator");
  assert.deepEqual(activity.styles.spin, [900]);
  assert.equal(activity.elementId, "working-activity", "working indicator carries stable identity");
  assert.ok(nodes.some(node => node.source === "mods/echo-agents/devin.svg"), "Devin resolveProgram fallback icon");
  assert.ok(nodes.some(node => node.source === "mods/echo-agents/arrow-up-right.svg"));
  assert.ok(nodes.some(node => node.source === "mods/echo-pane/close.svg"));
  const keep = findById(header, "peek-keep"), close = findById(header, "peek-close");
  assert.deepEqual(keep.styles.role, ["button"]);
  assert.deepEqual(keep.styles.accessibility_label, ["Keep as Tab"]);
  assert.deepEqual(keep.styles.tooltip, ["Keep as Tab"]);
  assert.deepEqual(close.styles.role, ["button"]);
  assert.deepEqual(close.styles.accessibility_label, ["Close Peek"]);
  assert.deepEqual(close.styles.tooltip, ["Close"]);
  assert.deepEqual(close.styles.border_color, ["#00000000"], "focusHalo starts transparent");
  assert.deepEqual(header.styles.rounded_t, [16.5], "live header uses exact concentric inner radius (18 - 1.5) inside the card border");
  assert.equal(nodes.some(node => node.kind === "path"), false, "no redundant inner specular arc inside the 1.5px card border");
});

test("PeekHeader status badges, Go to Pane and keepSpace machine targeting follow the stock contract", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  for (const [status, label] of [["blocked", "Needs You"], ["done", "Finished"], ["idle", "Idle"]]) {
    env.terminals[0].status = status;
    const text = textOf(peek.renderPeekHeader("child"));
    assert.ok(text.includes(label), `${status} renders ${label}`);
  }
  env.terminals[0].status = "working";
  env.panes.push({ terminal: "child", tab: "t1" });
  assert.ok(textOf(peek.renderPeekHeader("child")).includes("Go to Pane"));

  const remoteA = { id: "remote-a", machine: "vps", active: false, tabs: [{ id: "tab-a" }] };
  const remoteB = { id: "remote-b", machine: "vps", active: false, tabs: [{ id: "tab-b" }] };
  env.spaces.splice(0, env.spaces.length, { id: "local", machine: null, active: true, tabs: [] }, remoteA, remoteB);
  env.panes.splice(0, env.panes.length, { terminal: "vps/parent", tab: "tab-b" });
  env.terminals.splice(0, env.terminals.length,
    { address: "vps/child", parent: "vps/parent", state: "live" },
    { address: "vps/parent", state: "live" });
  assert.equal(peek.keepSpace("vps/child", "vps/parent"), remoteB, "nearest ancestor's space on the terminal machine");
});

test("openAgentPeek opens a persistent keyed kind:window peek-sheet with zero setShared writes", async () => {
  const env = peekFixture();
  await loadPeek(env);
  const hig = env.higNamespace;
  const id = hig.openAgentPeek("child");
  assert.equal(id, "overlay-1");
  assert.equal(env.overlays.length, 1);
  assert.equal(env.setSharedWrites.length, 0, "open makes zero setShared writes");
  const spec = env.overlays[0];
  assert.equal(spec.mod, "echo-agents");
  assert.equal(spec.kind, "window");
  assert.equal(spec.key, "echo-peek");
  assert.equal(spec.width, 1);
  assert.equal(spec.height, 1);
  assert.deepEqual(spec.at, { x: 0, y: 0 });
  assert.equal(spec.frame, "none");
  assert.deepEqual(spec.props, { role: "peek-sheet", terminal: "child" });
});

test("PeekSheetMotion prewarms detached subagents before snapshot, aligns columns & baseline, and overlaps handoff with landing", async () => {
  const env = peekFixture();
  const execCalls = [];
  const snapshots = [
    JSON.stringify({ ok: true, actualCols: 135, actualRows: 38, rows: [[[0, 2, "✓ ", "#4ade80", null, 0], [2, 17, "Open colored line", null, null, 1], [100, 12, "Right metric", "#94a3b8", null, 0]]] }),
    JSON.stringify({ ok: true, actualCols: 135, actualRows: 38, rows: [[[0, 2, "✓ ", "#4ade80", null, 0], [2, 18, "Close colored line", null, null, 0]]] }),
  ];
  env.exec = async (cmd, args) => {
    execCalls.push([cmd, ...args]);
    if (args[1] === "observe") return { code: 0, stdout: snapshots.shift() ?? "" };
    return { code: 0, stdout: JSON.stringify({ ok: true }) };
  };
  const peek = await loadPeek(env);
  env.spaces[0].tabs[0].active = true;
  env.panes.push({ pane: "main-pane", terminal: "main-terminal", tab: "t1", focused: true });
  env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-1" };

  const sheet = new peek.PeekSheetMotion();
  sheet.init(undefined, env.cx);
  await new Promise(r => setImmediate(r));
  assert.equal(env.focusedHandle, true, "sheet focuses handle while opening so Escape cancels");
  assert.ok(execCalls.some(c => c[2] === "prewarm" && c[3] === "child"), "detached subagent starts prewarm immediately at init");
  assert.equal(execCalls.some(c => c[2] === "observe"), false, "waits for detached subagent SIGWINCH redraw before capturing snapshot");
  runAfter(env, 122);
  await new Promise(r => setImmediate(r));
  assert.ok(execCalls.some(c => c[2] === "observe" && c[3] === "child"), "captures post-prewarm 135x38 ANSI snapshot");

  let frame = sheet.render();
  let card = findById(frame, "peek-sheet-card");
  assert.deepEqual(card.styles.w, ["82%"]);
  assert.deepEqual(card.styles.h, ["90%"]);
  assert.deepEqual(card.styles.top, [16]);
  assert.deepEqual(card.styles.opacity, [0]);
  assert.ok((card.calls.shadow_xl ?? []).length > 0, "animating card uses the Peek Sheet shadow");
  const body = findById(frame, "peek-snapshot-body");
  assert.deepEqual(body.styles.pt, [15], "vertical baseline matches Ghostty grid (+3px over 12px padY)");
  assert.ok(textOf(body).includes("Open colored line"), "ANSI snapshot ready before slide begins");
  const rightNode = descend(body).find((n) => textOf(n).includes("Right metric") && n.styles?.left);
  assert.ok(rightNode, "right-aligned run is column-anchored");
  assert.deepEqual(rightNode.styles.left, [900], "col 100 anchors at exact 100 * 9.0px cellW");

  findById(frame, "peek-sheet-root").handlers.on_size_change({ width: 1512, height: 880 }, env.cx);
  findById(frame, "peek-sheet-card").handlers.on_size_change({ width: 1240, height: 792 }, env.cx);
  findById(frame, "peek-sheet-seed").handlers.on_size_change({}, env.cx);
  runAfter(env, 0);
  frame = sheet.render();
  card = findById(frame, "peek-sheet-card");
  assert.deepEqual(card.styles.top, [0]);
  assert.deepEqual(card.styles.opacity, [1]);
  assert.equal(card.calls.transition[0][1].duration, 165, "smooth 165ms ease-out slide");
  assert.equal(card.calls.transition[0][1].easing, "ease-out");

  // Handoff at 95ms overlaps Ghostty's 33ms attach with the final landing tail (zero dead-still pause)
  runAfter(env, 95);
  assert.equal(env.overlays.length, 1, "mounts live popup overlay");
  assert.deepEqual(env.closed, [], "persistent window stays mounted underneath holding the scrim");
  const pop = env.overlays[0];
  assert.equal(pop.kind, "popup");
  assert.equal(pop.width, 1240);
  assert.equal(pop.height, 792);
  assert.deepEqual(pop.at, { x: 136, y: 44 });
  assert.equal(pop.frame, "none");
  assert.equal(pop.layout.id, "hig-peek-card");
  assert.equal(pop.layout.background, "#00000000", "transparent card lets colored snapshot bridge PTY attach");
  assert.equal(pop.layout.children[1].content.terminal, "child");
  assert.ok(Array.isArray(pop.layout.children[0].content.props.veil?.runs), "passes lightweight cell-(0,0) veil to PeekHeader to mask Ghostty (0,0) attach cursor");
  assert.equal(pop.layout.children[0].content.props.veil.runs.length, 1, "cell-(0,0) veil carries only cols 0..1 (<80 bytes) for sub-ms frame-0 render");

  // Underlying snapshot bridges 28ms then clears crisply over 16ms
  frame = sheet.render();
  assert.deepEqual(findById(frame, "peek-snapshot-body").styles.opacity, [1]);
  runAfter(env, 28);
  frame = sheet.render();
  const snapBody = findById(frame, "peek-snapshot-body");
  assert.deepEqual(snapBody.styles.opacity, [0]);
  assert.equal(snapBody.calls.transition[0][1].duration, 16, "underlying snapshot clears cleanly over 16ms");

  // Verify PeekHeader's deferred cell-(0,0) Popup patch renders on frame 0 and unmounts after 45ms
  env.props = pop.layout.children[0].content.props;
  const veilHeader = new peek.PeekHeader();
  veilHeader.init(undefined, env.cx);
  let vhFrame = veilHeader.render();
  const veilPopup = findById(vhFrame, "peek-attach-veil-popup");
  assert.ok(veilPopup, "PeekHeader renders deferred gpui-base Popup cell-(0,0) patch on frame 0");
  assert.deepEqual(veilPopup.styles.anchor, ["top_left"]);
  const veilEl = findById(veilPopup.styles.content[0], "peek-attach-veil");
  assert.ok(veilEl, "contains lightweight cell-(0,0) patch");
  assert.deepEqual(veilEl.styles.w, [19]);
  assert.deepEqual(veilEl.styles.h, [24]);
  runAfter(env, 45);
  vhFrame = veilHeader.render();
  assert.equal(findById(vhFrame, "peek-attach-veil-popup"), null, "cell-(0,0) patch unmounts cleanly after 45ms");
  env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-1" };

  // Dismiss refreshes colored snapshot, closes popup first, then glides card out on the next tick (zero close overlap)
  env.focused = { terminal: "child", pane: null };
  env.cmdResolvers.shift()("peek-dismiss:overlay-1");
  await new Promise(r => setImmediate(r));
  assert.deepEqual(env.closed, ["overlay-1"], "live popup closes before closing snapshot paints");
  runAfter(env, 0);
  frame = sheet.render();
  assert.ok(textOf(findById(frame, "peek-snapshot-body")).includes("Close colored line"));
  assert.deepEqual(findById(frame, "peek-snapshot-body").styles.opacity, [1]);
  card = findById(frame, "peek-sheet-card");
  assert.deepEqual(card.styles.top, [14]);
  assert.deepEqual(card.styles.opacity, [0]);
  assert.equal(card.calls.transition[0][1].duration, 135);
  assert.equal(card.calls.transition[0][1].easing, "ease-out");

  runAfter(env, 135);
  assert.equal(JSON.stringify(env.ran), JSON.stringify([["pane.focus", { pane: "main-pane" }]]),
    "finish restores focus to active workspace pane");
  assert.deepEqual(env.closed, ["overlay-1", "sheet-1"]);
  assert.equal(env.setSharedWrites.length, 0, "entire open/close cycle makes zero setShared writes");
});

test("PeekHeader buttons and PeekScrim route zero-setShared commands and handle Keep/Go actions", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  env.props = { role: "peek-header", terminal: "child", overlay: "pop-1" };
  const headerView = new peek.PeekHeader();
  headerView.init(undefined, env.cx);
  const header = headerView.render();
  findById(header, "peek-close").handlers.on_click({}, env.cx);
  assert.equal(JSON.stringify(env.ran.at(-1)), JSON.stringify(["echo-agents.peek-dismiss:pop-1", undefined]));
  headerView.close();
  assert.equal(env.ran.length, 1, "handled close does not send duplicate dismiss");

  // Unhandled close (native outside-click on popup or terminal exit) notifies persistent sheet to glide out
  env.ran.length = 0;
  const autoExit = new peek.PeekHeader();
  autoExit.init(undefined, env.cx);
  autoExit.close();
  assert.equal(JSON.stringify(env.ran), JSON.stringify([["echo-agents.peek-outside-closed:pop-1", undefined]]));

  // Keep as Tab on remote inactive space switches space and runs terminal.keep
  env.ran.length = 0;
  env.spaces[0].active = false;
  env.spaces[0].machine = "vps";
  env.spaces.push({ id: "local", active: true, machine: null, tabs: [{ id: "t2", active: true }] });
  env.terminals.push({ address: "vps/child", parent: "vps/parent", state: "live", status: "working", name: "remote-devin" });
  env.props = { role: "peek-sheet", terminal: "vps/child", overlay: "sheet-2" };
  const keepSheet = new peek.PeekSheetMotion();
  keepSheet.init(undefined, env.cx);
  keepSheet.requestClose(env.cx, "keep");
  runAfter(env, 135);
  assert.equal(JSON.stringify(env.ran), JSON.stringify([
    ["space.select", { id: "s" }],
    ["terminal.keep", { terminal: "vps/child" }],
  ]));
});

test("live Peek coalesces slow visible captures and gives the closing snapshot priority", async () => {
  const env = peekFixture();
  env.panes.push({ terminal: "child" });
  const peek = await loadPeek(env);
  const sheet = new peek.PeekSheetMotion();
  const reads = [];
  sheet.captureSnapshot = () => new Promise(resolve => reads.push(resolve));
  let tick;
  env.cx.timer.every = (ms, fn) => {
    assert.equal(ms, 3500);
    tick = () => fn(env.cx);
    return { cancel() {} };
  };
  sheet.init(undefined, env.cx);
  sheet.begin(env.cx);
  runAfter(env, 95);
  env.win.visible = false;
  tick();
  assert.equal(reads.length, 1);
  env.win.visible = true;
  tick(); tick(); tick();
  assert.equal(reads.length, 2);
  reads[1]({ rows: ["live"] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 3, "one trailing capture");
  reads[0]({ rows: ["late opening"] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sheet.snapshotRows[0], "live");
  tick();
  sheet.requestClose(env.cx);
  assert.equal(reads.length, 4, "close captures immediately");
  reads[3]({ rows: ["closing"] });
  reads[2]({ rows: ["stale live"] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sheet.snapshotRows[0], "closing");
  assert.equal(reads.length, 4);
  sheet.close();
});

test("externally closing the Peek sheet cancels handoff and closes its live popup exactly once", async () => {
  for (const mounted of [false, true]) {
    const env = peekFixture();
    const peek = await loadPeek(env);
    env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-1" };
    const sheet = new peek.PeekSheetMotion();
    sheet.init(undefined, env.cx);
    sheet.begin(env.cx);
    const handoff = env.afters.find(task => task.ms === 95);
    assert.ok(handoff);
    if (mounted) {
      runAfter(env, 95);
      assert.equal(sheet.liveOverlay, "overlay-1");
      sheet.requestClose(env.cx, "keep");
      assert.equal(sheet.phase, "preparing-close");
    }
    // Herdr calls the mod's close hook after processing overlay.close for the sheet.
    sheet.close();
    sheet.close();
    handoff(env.cx);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.overlays.length, mounted ? 1 : 0);
    assert.deepEqual(env.closed, mounted ? ["overlay-1"] : []);
    assert.equal(sheet.liveOverlay, null);
    assert.equal(env.releasedHandle, true);
    assert.deepEqual(env.ran, [], "an interrupted Keep action never runs after teardown");
  }
});

test("an externally closed live popup dismisses only its own Peek sheet", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-2" };
  const sheet = new peek.PeekSheetMotion();
  sheet.init(undefined, env.cx);
  sheet.begin(env.cx);
  runAfter(env, 95);
  const deliverHeaderClose = async overlay => {
    env.props = { role: "peek-header", terminal: "child", overlay };
    const header = new peek.PeekHeader();
    header.init(undefined, env.cx);
    header.close();
    header.close();
    assert.equal(env.ran.filter(([name]) => name.endsWith(`:${overlay}`)).length, 1);
    const [command] = env.ran.at(-1);
    env.cmdResolvers.shift()(command.split(".")[1]);
    await new Promise(resolve => setImmediate(resolve));
  };

  await deliverHeaderClose("previous-popup");
  assert.equal(sheet.phase, "live");
  assert.equal(sheet.liveOverlay, "overlay-1", "a late notification never drops ownership of the current popup");
  await deliverHeaderClose("overlay-1");
  assert.equal(sheet.phase, "closing");
  assert.equal(sheet.liveOverlay, null);
  assert.equal(sheet.snapshotOpacity, 1);
  runAfter(env, 135);
  assert.deepEqual(env.closed, ["sheet-2"], "the already closed popup is not closed again");
});

test("mid-open interruption, pane-agent observe-only mode, and Reduce Motion behave cleanly", async () => {
  const env = peekFixture();
  const execCalls = [];
  env.panes.push({ pane: "p-child", terminal: "child", tab: "t1", focused: false });
  env.exec = async (cmd, args) => {
    execCalls.push([cmd, ...args]);
    return { code: 0, stdout: JSON.stringify({ ok: true, actualCols: 105, actualRows: 38, rows: [[[0, 9, "Pane line", null, null, 0]]] }) };
  };
  const peek = await loadPeek(env);
  env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-1" };
  const sheet = new peek.PeekSheetMotion();
  sheet.init(undefined, env.cx);
  await new Promise(r => setImmediate(r));
  assert.equal(execCalls.some(c => c[2] === "prewarm"), false, "pane agents never run prewarm resize even when workspace pane width differs");
  let frame = sheet.render();
  findById(frame, "peek-sheet-seed").handlers.on_size_change({}, env.cx);
  runAfter(env, 0);
  frame = sheet.render();
  assert.equal(findById(frame, "peek-sheet-card").calls.transition[0][1].duration, 165, "pane agent uses smooth 165ms slide");
  findById(frame, "peek-sheet-root").handlers.on_key_down({ key: "escape" }, env.cx);
  assert.equal(env.overlays.length, 0, "interrupted open never mounts live popup");
  frame = sheet.render();
  assert.deepEqual(findById(frame, "peek-sheet-card").styles.top, [14]);
  assert.deepEqual(findById(frame, "peek-sheet-card").styles.opacity, [0]);
  runAfter(env, 135);
  assert.deepEqual(env.closed, ["sheet-1"]);

  // Reduce Motion keeps top 0 and uses 100ms timing
  env.store.set("echo.system", { reduceMotion: true });
  env.afters.length = 0;
  const rm = new peek.PeekSheetMotion();
  rm.init(undefined, env.cx);
  await new Promise(r => setImmediate(r));
  frame = rm.render();
  assert.deepEqual(findById(frame, "peek-sheet-card").styles.top, [0]);
  findById(frame, "peek-sheet-seed").handlers.on_size_change({}, env.cx);
  runAfter(env, 0);
  assert.ok(env.afters.some(task => task.ms === 100), "Reduce Motion uses 100ms handoff");

  // Live false -> true toggle between seeding and opening snaps slideDuration to 0ms
  env.store.set("echo.system", { reduceMotion: false });
  env.afters.length = 0;
  const live = new peek.PeekSheetMotion();
  live.init(undefined, env.cx);
  await new Promise(r => setImmediate(r));
  frame = live.render();
  assert.deepEqual(findById(frame, "peek-sheet-card").styles.top, [16]);
  findById(frame, "peek-sheet-seed").handlers.on_size_change({}, env.cx);
  env.store.set("echo.system", { reduceMotion: true });
  runAfter(env, 0);
  frame = live.render();
  const card = findById(frame, "peek-sheet-card");
  assert.deepEqual(card.styles.top, [0]);
  assert.equal(card.calls.transition.find(([prop]) => prop === "top")[1].duration, 0);
});

test("Pane header preserves action buttons and active split styling while Peek holds overlay focus", async () => {
  const env = world({
    spaces: [{ id: "s", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [
      { pane: "p1", tab: "t1", terminal: "term-1", cwd: "/Users/test/repo", title: "agy", focused: true, zoomed: false },
      { pane: "p2", tab: "t1", terminal: "term-2", cwd: "/Users/test/repo", title: "shell", focused: false, zoomed: false },
    ],
  });
  env.store.set("layout", "echo");
  env.focused = { space: "s", tab: "t1", pane: "p1", terminal: "term-1" };
  const paneSrc = fs.readFileSync(new URL("../../echo-pane/main.js", import.meta.url), "utf8");
  const { default: Pane } = await loadMod(env, paneSrc);

  // First render records p1 as the active pane in LAST_TAB_PANE
  env.props = { pane: "p1" };
  const p1View = new Pane();
  p1View.init();
  let head1 = p1View.render();
  assert.ok(findById(head1, "ph-r-p1"), "focused pane renders split/zoom/close buttons");

  // Peek opens: Herdr clears p.focused on all model panes and sets focused().pane = null
  env.panes[0].focused = false;
  env.panes[1].focused = false;
  env.focused = { space: "s", tab: "t1", pane: null, terminal: "sub-agent" };

  env.props = { pane: "p1" };
  head1 = p1View.render();
  assert.ok(findById(head1, "ph-r-p1"), "active pane keeps split-right button while Peek is open");
  assert.ok(findById(head1, "ph-d-p1"), "active pane keeps split-down button while Peek is open");
  assert.ok(findById(head1, "ph-z-p1"), "active pane keeps zoom button while Peek is open");
  assert.ok(findById(head1, "ph-x-p1"), "active pane keeps close button while Peek is open");

  // Inactive split pane stays without buttons when unhovered
  env.props = { pane: "p2" };
  const p2View = new Pane();
  p2View.init();
  const head2 = p2View.render();
  assert.equal(findById(head2, "ph-r-p2"), null, "inactive split pane stays uncluttered while Peek is open");
});

test("peekPopupRect centers the 82%x90% live popup cleanly from measured root and card bounds", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  assert.equal(JSON.stringify(peek.peekPopupRect(null, null)), JSON.stringify({ width: 0.82, height: 0.90 }));
  assert.equal(JSON.stringify(peek.peekPopupRect({ width: 1512, height: 880 }, null)), JSON.stringify({
    width: 1240, height: 792, at: { x: 136, y: 44 },
  }));
  assert.equal(JSON.stringify(peek.peekPopupRect({ width: 1512, height: 880 }, { width: 1240, height: 790 })), JSON.stringify({
    width: 1240, height: 790, at: { x: 136, y: 45 },
  }));
});

test("openAgentPeek guards dead terminals and non-HIG layouts without opening overlays", async () => {
  const env = peekFixture();
  await loadPeek(env);
  const hig = env.higNamespace;
  assert.equal(hig.openAgentPeek(null), null);
  env.terminals[0].state = "dead";
  assert.equal(hig.openAgentPeek("child"), null);
  assert.equal(env.overlays.length, 0);
  env.terminals[0].state = "live";
  env.store.set("layout", "main");
  assert.equal(hig.openAgentPeek("child"), null);
  assert.equal(JSON.stringify(env.ran), JSON.stringify([["terminal.peek", { terminal: "child" }]]));
  assert.equal(env.overlays.length, 0);
  assert.equal(env.setSharedWrites.length, 0);
});

test("Peek ID chip matches the inert handoff, keeps ID visible on copy, and resets on the timer context", async () => {
  const env = peekFixture(), peek = await loadPeek(env);
  env.settings.font = "Test Mono";
  const view = new peek.PeekHeader();
  view.init({}, env.cx);
  const header = () => view.render();
  const chip = () => findById(header(), "peek-terminal-id");
  const part = name => findById(chip(), `peek-terminal-id-child-${name}`);
  const still = findById(peek.renderPeekHeader("child", { interactive: false }), "peek-sheet-terminal-id");
  assert.deepEqual(still.handlers, {});
  for (const key of ["h", "px", "gap", "rounded", "max_w", "font_family", "text_size", "bg", "border_color", "text_color"])
    assert.deepEqual(chip().styles[key], still.styles[key], key);
  assert.deepEqual(still.styles.font_family, ["Test Mono"]);
  assert.deepEqual([still.styles.w, still.styles.min_w, still.styles.h, still.styles.px, still.styles.gap], [undefined, undefined, [24], [9], [4]]);
  assert.equal(textOf(still).trim(), "child");
  assert.deepEqual(descend(still).filter(el => el.kind === "svg").map(el => el.source), ["mods/echo-git/icons/copy.svg"]);
  const controls = descend(header()).find(el => el.childrenList?.some(child => child?.elementId === "peek-terminal-id"));
  assert.deepEqual(controls.childrenList.map(el => el.elementId), ["peek-terminal-id", "peek-keep", "peek-close"]);
  assert.deepEqual(controls.styles.gap, [6]);
  const [pill, keep] = controls.childrenList;
  for (const key of ["h", "px", "rounded", "bg", "border_color"]) assert.deepEqual(pill.styles[key], keep.styles[key], key);
  assert.deepEqual(pill.styles.text_size, [11]);
  assert.equal(pill.styles.border_1, undefined);
  assert.deepEqual(part("fill").styles.opacity, [0]);
  assert.deepEqual(part("copy").styles.opacity, [0.72]);
  assert.deepEqual(part("check").styles.w, [0]);
  const copied = [];
  let stops = 0, resets = 0;
  const cx = { ...env.cx, write_to_clipboard: id => copied.push(id), stop_propagation: () => stops++ };
  chip().handlers.on_hover(true, cx);
  assert.deepEqual(chip().styles.bg, ["#hover"]);
  assert.deepEqual(part("copy").styles.opacity, [1]);
  assert.equal(textOf(chip()).trim(), "child");
  chip().handlers.on_mouse_down({}, cx);
  assert.deepEqual(copied, []);
  chip().handlers.on_click({}, cx);
  const first = env.afters.find(t => t.ms === 1200);
  chip().handlers.on_click({}, cx);
  assert.ok(first.cancelled);
  assert.equal(stops, 3);
  assert.deepEqual(copied, ["child", "child"]);
  assert.deepEqual(part("fill").styles.bg, ["#7fb59930"]);
  assert.deepEqual(part("fill").styles.opacity, [1]);
  assert.equal(part("fill").styles.transition[1].duration, 140);
  assert.deepEqual(part("copy").styles.opacity, [0]);
  const check = part("check");
  assert.deepEqual(check.styles.w, [10]);
  assert.equal(check.styles.transition[1].duration, 140);
  assert.deepEqual(check.styles.role, ["status"]);
  assert.deepEqual(check.styles.accessibility_label, ["Copied Terminal ID child"]);
  assert.deepEqual(descend(check).find(el => el.source === "mods/echo-agents/check.svg").styles.size, [10]);
  assert.equal(textOf(chip()).trim(), "child");
  env.afters.find(t => t.ms === 1200 && !t.cancelled)({ notify: () => resets++ });
  assert.equal(resets, 1);
  assert.equal(textOf(chip()).trim(), "child");
  assert.deepEqual(part("fill").styles.opacity, [0]);
  assert.equal(part("fill").styles.transition[1].duration, 160);
  assert.deepEqual(part("copy").styles.opacity, [1]);
  assert.deepEqual(part("check").styles.w, [0]);
  assert.deepEqual(env.ran, []);
  view.close();
});

test("Peek clears copy and hover on terminal change, cancels timers on close, and honors accessibility and Reduce Motion", async () => {
  const env = peekFixture(), peek = await loadPeek(env);
  const view = new peek.PeekHeader();
  view.init({}, env.cx);
  const chip = () => findById(view.render(), "peek-terminal-id");
  const part = (term, name) => findById(chip(), `peek-terminal-id-${term}-${name}`);
  const cx = { ...env.cx, write_to_clipboard() {} };
  env.settings.dark = false;
  assert.deepEqual(chip().styles.bg, ["#raised"]);
  chip().handlers.on_hover(true, cx);
  assert.deepEqual(chip().styles.text_color, ["#foreground"]);
  chip().handlers.on_click({}, cx);
  assert.deepEqual(part("child", "fill").styles.bg, ["#38755622"]);
  assert.deepEqual(descend(part("child", "check")).find(el => el.kind === "svg").styles.text_color, ["#24733e"]);
  assert.equal(textOf(chip()).trim(), "child");
  const pending = env.afters.at(-1);
  env.props.terminal = "box:t12";
  assert.equal(textOf(chip()).trim(), "box:t12");
  assert.deepEqual(chip().styles.bg, ["#raised"]);
  assert.deepEqual(part("box:t12", "check").styles.w, [0]);
  assert.ok(pending.cancelled);
  for (const pref of ["increaseContrast", "reduceTransparency"]) {
    env.store.set("echo.system", { [pref]: true });
    assert.deepEqual(chip().styles.text_color, ["#foreground"]);
    assert.deepEqual(part("box:t12", "copy").styles.opacity, [1]);
    chip().handlers.on_click({}, cx);
    assert.deepEqual(part("box:t12", "fill").styles.bg, ["#selected"]);
    assert.deepEqual(descend(part("box:t12", "check")).find(el => el.kind === "svg").styles.text_color, ["#done"]);
    runAfter(env, 1200);
  }
  env.store.set("echo.system", { reduceMotion: true });
  chip().handlers.on_click({}, cx);
  assert.equal(part("box:t12", "fill").styles.transition[1].duration, 0);
  assert.equal(part("box:t12", "check").styles.transition[1].duration, 0);
  const last = env.afters.at(-1);
  view.close();
  assert.ok(last.cancelled);
  assert.equal(view.copiedTerminal, null);
  assert.equal(findById(peek.renderPeekHeader("", { interactive: false }), "peek-sheet-terminal-id"), null);
});

test("fresh live Peek uses logical popup dimensions and window-relative coordinates at each zoom", async () => {
  const execCalls = [];
  for (const [zoom, root, card, expected] of [
    [1.2, [1280, 821], [1050, 739], [875, 616, { x: 115, y: 41 }]],
    [1.5, [2268, 1320], [1860, 1188], [1240, 792, { x: 204, y: 66 }]],
    [2, [3024, 1760], [2480, 1584], [1240, 792, { x: 272, y: 88 }]],
  ]) {
    const env = peekFixture();
    env.settings = { dark: true, zoom };
    env.panes.push({ pane: "p-child", terminal: "child", tab: "t1", focused: false });
    env.exec = async (cmd, args) => {
      execCalls.push([cmd, ...args]);
      return { code: 0, stdout: JSON.stringify({ ok: true, actualCols: 135, actualRows: 38, rows: [] }) };
    };
    const peek = await loadPeek(env);
    env.props = { role: "peek-sheet", terminal: "child", overlay: "sheet-z" };
    const sheet = new peek.PeekSheetMotion();
    sheet.init(undefined, env.cx);
    await new Promise(r => setImmediate(r));

    const frame = sheet.render();
    findById(frame, "peek-sheet-root").handlers.on_size_change({ width: root[0], height: root[1] }, env.cx);
    findById(frame, "peek-sheet-card").handlers.on_size_change({ width: card[0], height: card[1] }, env.cx);
    assert.deepEqual({ ...sheet.rootSize }, { width: root[0] / zoom, height: root[1] / zoom });
    assert.deepEqual({ ...sheet.cardSize }, { width: card[0] / zoom, height: card[1] / zoom });

    findById(frame, "peek-sheet-seed").handlers.on_size_change({}, env.cx);
    runAfter(env, 0);
    runAfter(env, 95);
    const pop = env.overlays.at(-1);
    assert.deepEqual([pop.width, pop.height, pop.at], expected);

    // Mid-open zoom change resyncs from rawRootSize/rawCardSize in render()
    env.settings.zoom = 1;
    sheet.render();
    assert.deepEqual({ ...sheet.rootSize }, { width: root[0], height: root[1] });
    assert.deepEqual({ ...sheet.cardSize }, { width: card[0], height: card[1] });
    sheet.close();
  }

  // Invalid zoom (0, undefined) safely defaults to scale 1
  const env0 = peekFixture();
  env0.settings = { dark: true, zoom: 0 };
  const peek0 = await loadPeek(env0);
  const s0 = new peek0.PeekSheetMotion();
  s0.init(undefined, env0.cx);
  const f0 = s0.render();
  findById(f0, "peek-sheet-root").handlers.on_size_change({ width: 1512, height: 880 }, env0.cx);
  assert.deepEqual({ ...s0.rootSize }, { width: 1512, height: 880 });
  delete env0.settings.zoom;
  s0.render();
  assert.deepEqual({ ...s0.rootSize }, { width: 1512, height: 880 });
  s0.close();
  const closedSheet = s0.render();
  assert.equal(closedSheet.kind, "div");
  assert.equal(closedSheet.childrenList.length, 0);
});

test("R11 Peek terminal ID chip prefers settings().font_family over settings().font and defaults to monospace", async () => {
  const env = peekFixture();
  const peek = await loadPeek(env);
  env.settings = { dark: true, font_family: "Fira Code", font: "Legacy Mono" };
  assert.deepEqual(findById(peek.renderPeekHeader("child"), "peek-terminal-id").styles.font_family, ["Fira Code"]);
  env.settings = { dark: true, font: "Legacy Mono" };
  assert.deepEqual(findById(peek.renderPeekHeader("child"), "peek-terminal-id").styles.font_family, ["Legacy Mono"]);
  env.settings = { dark: true };
  assert.deepEqual(findById(peek.renderPeekHeader("child"), "peek-terminal-id").styles.font_family, ["monospace"]);
});

test("U1 Peek close button uses Option A Recessed Smoked Well, explicit hover ink, and resets on close", async () => {
  for (const dark of [true, false]) {
    for (const mode of ["regular", "contrast", "solid"]) {
      const env = peekFixture();
      env.settings = { dark, zoom: 1 };
      if (mode === "contrast") env.store.set("echo.system", { increaseContrast: true });
      if (mode === "solid") env.store.set("echo.system", { reduceTransparency: true });
      const peek = await loadPeek(env);
      const view = new peek.PeekHeader();
      view.init(undefined, env.cx);
      let notifies = 0;
      const cx = { ...env.cx, notify: () => notifies++ };

      let close = findById(view.render(), "peek-close");
      assert.deepEqual(close.styles.border_color, ["#00000000"], "rest border stays transparent");
      assert.equal(close.styles.bg, undefined, "rest bg is clear");
      assert.deepEqual(descend(close).find(n => n.kind === "svg").styles.text_color, ["#dim"]);

      // Hover & active style callbacks match Option A
      const styleTarget = () => {
        const calls = {};
        const p = new Proxy({}, { get: (_, m) => (...a) => { calls[m] = a; return p; } });
        return { p, calls };
      };
      const hoverStyle = styleTarget();
      close.styles.hover[0](hoverStyle.p);
      const activeStyle = styleTarget();
      close.styles.active[0](activeStyle.p);
      const solid = mode !== "regular";
      assert.deepEqual(hoverStyle.calls.bg, [solid ? "#selected" : dark ? "#00000052" : "#0000001a"]);
      assert.deepEqual(hoverStyle.calls.border_color, [solid ? "#border" : dark ? "#ffffff26" : "#00000014"]);
      assert.deepEqual(activeStyle.calls.bg, [solid ? "#selected" : dark ? "#0000006e" : "#00000028"]);
      assert.deepEqual(activeStyle.calls.border_color, [solid ? "#border" : dark ? "#ffffff36" : "#00000022"]);

      // Explicit hover state brightens SVG ink and deduplicates cx.notify()
      close.handlers.on_hover(true, cx);
      close.handlers.on_hover(true, cx);
      assert.equal(notifies, 1);
      close = findById(view.render(), "peek-close");
      const expectedInk = solid ? "#foreground" : dark ? "#f5f5f7" : "#1d1d1f";
      assert.deepEqual(descend(close).find(n => n.kind === "svg").styles.text_color, [expectedInk]);
      assert.deepEqual(close.styles.bg, hoverStyle.calls.bg);

      close.handlers.on_hover(false, cx);
      assert.equal(notifies, 2);
      close = findById(view.render(), "peek-close");
      assert.deepEqual(descend(close).find(n => n.kind === "svg").styles.text_color, ["#dim"]);

      // close() resets closeHovered and is idempotent
      close.handlers.on_hover(true, cx);
      assert.equal(view.closeHovered, true);
      view.close();
      view.close();
      assert.equal(view.closeHovered, false);
      assert.equal(view.closed, true);
      const closedHeader = view.render();
      assert.equal(closedHeader.kind, "div");
      assert.equal(closedHeader.childrenList.length, 0);
    }
  }
  const envSheet = peekFixture();
  const peekSheet = await loadPeek(envSheet);
  const sheetClose = findById(peekSheet.renderPeekHeader("child", { interactive: false }), "peek-sheet-close");
  assert.deepEqual(sheetClose.styles.border_color, ["#00000000"]);
  assert.deepEqual(sheetClose.handlers, {});
});

async function sortMenu(env) {
  env.props = {
    overlay: "sort-1",
    options: [{ id: "priority", label: "Priority", icon: "clock" }, { id: "grouped", label: "Grouped by Space", icon: "layers" }],
  };
  const source = fs.readFileSync(new URL("../main.js", import.meta.url), "utf8");
  const { default: AgentsMenu } = await loadMod(env, source);
  const menu = new AgentsMenu();
  menu.init(undefined, env.cx);
  return menu;
}

test("Sort Agents snaps its shared highlight on first selection and springs on arrow and hover navigation", async () => {
  const env = world();
  const menu = await sortMenu(env);
  let frame = menu.render(env.cx);
  const highlightId = "sort-agents-selection";
  assert.equal(findById(frame, highlightId), null);
  findById(frame, "sort-agents-menu-enter").handlers.on_size_change({}, env.cx);
  runAfter(env, 0);
  frame = menu.render(env.cx);

  const assertSelection = (active, top, response) => {
    frame = menu.render(env.cx);
    const pill = findById(frame, highlightId);
    assert.ok(pill, "shared selection pill is rendered");
    const container = findById(frame, "sort-agents-options");
    assert.deepEqual(container.styles.relative, []);
    assert.deepEqual(container.childrenList.map(el => el.elementId), [highlightId, "sort-priority", "sort-grouped"]);
    assert.deepEqual(pill.styles.absolute, []);
    assert.deepEqual(pill.styles.top, [top]);
    assert.deepEqual(pill.styles.h, [30]);
    assert.deepEqual(pill.styles.left, [0]);
    assert.deepEqual(pill.styles.right, [0]);
    assert.deepEqual(pill.styles.rounded, [15]);
    assert.deepEqual(pill.styles.bg, ["#selected"]);
    assert.equal(pill.styles.spring[0], "top");
    assert.equal(pill.styles.spring[1].response, response);
    assert.equal(pill.styles.transition?.[1].duration, response === 0 ? 0 : undefined);
    for (const row of container.childrenList.slice(1)) {
      assert.deepEqual(row.styles.aria_active_descendant, row.elementId === active ? [] : undefined);
      assert.equal(row.styles.bg, undefined);
    }
  };
  findById(frame, "sort-grouped").handlers.on_hover(true, env.cx);
  assertSelection("sort-grouped", 30, 0);
  frame.handlers.on_key_down({ keystroke: "down" }, env.cx);
  assertSelection("sort-priority", 0, 170);
  findById(frame, "sort-grouped").handlers.on_hover(true, env.cx);
  assertSelection("sort-grouped", 30, 170);
  menu.close();
});

test("Sort Agents staggers row arrival, skips the stagger under Reduce Motion, and fades out in 70 ms", async () => {
  for (const reduceMotion of [false, true]) {
    const env = world();
    env.store.set("echo.system", { reduceMotion });
    const menu = await sortMenu(env);
    const initial = menu.render(env.cx);
    const rows = frame => [findById(frame, "sort-priority"), findById(frame, "sort-grouped")];
    for (const row of rows(initial)) {
      assert.deepEqual(row.styles.opacity, [0]);
      assert.deepEqual(row.styles.top, [reduceMotion ? 0 : 4]);
    }
    findById(initial, "sort-agents-menu-enter").handlers.on_size_change({}, env.cx);
    runAfter(env, 0);
    const visible = menu.render(env.cx);
    for (const [i, row] of rows(visible).entries()) {
      assert.deepEqual(row.styles.opacity, [1]);
      assert.deepEqual(row.styles.top, [0]);
      const delay = reduceMotion ? 0 : i * 14;
      assert.deepEqual(row.calls.transition.map(([prop, timing]) => [prop, timing.duration, timing.delay]), [
        ["opacity", reduceMotion ? 100 : 130, delay],
        ["top", reduceMotion ? 0 : 130, delay],
      ]);
    }

    visible.handlers.on_key_down({ keystroke: "escape" }, env.cx);
    for (const row of rows(menu.render(env.cx))) {
      assert.deepEqual(row.styles.opacity, [0]);
      assert.equal(row.calls.transition.length, 1);
      assert.equal(row.styles.transition[0], "opacity");
      assert.equal(row.styles.transition[1].duration, 70);
      assert.equal(row.styles.transition[1].delay ?? 0, 0);
    }
    runAfter(env, 100);
    assert.deepEqual(env.closed, ["sort-1"]);
    menu.close();
  }
});

test("U5/U6d/R4 AgentsMenu sort popover has cursor_pointer, opaque sculpted glass, exit key guard, and close() cleanup", async () => {
  for (const dark of [true, false]) {
    const env = world();
    env.settings = { dark };
    const menu = await sortMenu(env);
    const frame = menu.render(env.cx);
    assert.deepEqual(findById(frame, "sort-priority").styles.cursor_pointer, []);
    assert.deepEqual(findById(frame, "sort-grouped").styles.cursor_pointer, []);
    assert.deepEqual(frame.styles.bg, [dark ? "#262933" : "#ffffff"]);
    assert.ok(findById(frame, "hig-inner-bevel"));
    for (const pref of ["reduceTransparency", "increaseContrast"]) {
      env.store.set("echo.system", { [pref]: true });
      assert.ok(!findById(menu.render(env.cx), "hig-inner-bevel"));
    }
    env.store.delete("echo.system");
    env.win.active = false;
    assert.deepEqual(menu.render(env.cx).styles.bg, [dark ? "#303030" : "#ebebeb"]);

    // Exiting guard ignores menuKeys while dismissing
    env.win.active = true;
    findById(frame, "sort-agents-menu-enter").handlers.on_size_change({}, env.cx);
    runAfter(env, 0);
    frame.handlers.on_key_down({ keystroke: "escape" }, env.cx);
    const dismissTimer = env.afters.at(-1);
    findById(menu.render(env.cx), "sort-agents-menu").handlers.on_key_down({ keystroke: "down" }, env.cx);
    assert.equal(menu.at, -1);

    // close() cancels dismiss timer, releases handle, and is idempotent
    menu.close();
    menu.close();
    assert.equal(dismissTimer.cancelled, true);
    assert.equal(menu.motion.timer, null);
    dismissTimer(env.cx);
    assert.deepEqual(env.closed, []);
    assert.equal(env.releasedHandle, true);
    assert.equal(menu.render(env.cx), null);
  }
});

test("U2/U5/M11/R4 Unified sidebar hover, filter cursor, collapse guide continuity, Pin Crossfade, focus handles, and timer cleanup", async () => {
  const checkEnv = world({ checking: true });
  checkEnv.checking = true;
  const checkView = await view(checkEnv);
  assert.equal(checkEnv.pollers.length, 0, "checking() skips background timers");
  checkView.close();

  const env = world({
    agents: [workingAgent("p", "Parent")],
    terminals: [
      { address: "p", state: "live", status: "working" },
      { address: "k", parent: "p", state: "live", status: "working", name: "Child" },
    ],
    spaces: SPACES,
    changed: { p: { s: "working", at: 1 } },
  });
  env.store.set("layout", "echo");
  const cancelled = [];
  let releasedCount = 0;
  env.cx = {
    ...env.cx,
    stop_propagation() {},
    focus_handle() {
      if (env.renderDepth > 0) throw new Error("cx.focus_handle() cannot run during render");
      let isFocused = false;
      return {
        focus() { isFocused = true; },
        is_focused() { return isFocused; },
        release() { isFocused = false; releasedCount++; },
      };
    },
    timer: {
      every(_ms, cb) { env.pollers.push(cb); return { cancel() { cancelled.push("every"); } }; },
      after(ms, cb) {
        const task = (cx) => { if (!task.cancelled) cb(cx); };
        task.ms = ms;
        env.afters.push(task);
        return { cancel() { task.cancelled = true; cancelled.push(`after:${ms}`); } };
      },
    },
  };
  const v = await view(env);
  assert.ok(env.pollers.length >= 1);

  let r = v.render(env.cx);
  const filterAll = findById(r, "sidebar-filter-all");
  const filterRunning = findById(r, "sidebar-filter-working");
  assert.deepEqual(filterAll.styles.cursor_pointer, []);
  assert.deepEqual(filterRunning.styles.cursor_pointer, []);

  // M11 FocusHandles, tab_stop, focusHalo, and enter/space activation
  const pRow = findById(r, "ag-p");
  const sRow = findById(r, "sub-k");
  assert.deepEqual(pRow.styles.tab_stop, [true]);
  assert.deepEqual(pRow.styles.border, [2]);
  assert.deepEqual(pRow.styles.ml, [14], "L2 Agent pill indents cleanly clear of Guide #1");
  assert.deepEqual(pRow.styles.pl, [3], "2px border + 3px pl gives 5px padding inside L2 pill");
  assert.deepEqual(sRow.styles.tab_stop, [true]);
  assert.deepEqual(sRow.styles.ml, [24], "L3 subagent pill indents cleanly clear of Guide #2");
  assert.deepEqual(sRow.styles.pl, [3], "2px border + 3px pl gives 5px padding inside L3 subagent pill");

  pRow.handlers.on_key_down({ keystroke: "enter", is_held: false }, env.cx);
  sRow.handlers.on_key_down({ keystroke: "space", is_held: false }, env.cx);
  assert.equal(JSON.stringify(env.ran), JSON.stringify([
    ["pane.focus", { pane: "p-p" }],
    ["space.select", { id: "s" }],
  ]));
  assert.equal(env.overlays.length, 1, "space key on detached sub-agent opens peek sheet");

  // M11 sidebarMotionKey "exit" calls focusMainPane() when an AgentsList handle is focused
  env.ran.length = 0;
  env.panes.push({ pane: "main-pane", terminal: "main-t", tab: "t1", focused: true });
  env.spaces[0].active = true;
  env.spaces[0].tabs[0].active = true;
  v.agentsList.rowFocus.get("ag:p").focus();
  env.store.set("echo.sidebar-motion", { kind: "exit", serial: 99 });
  v.render(env.cx);
  assert.equal(JSON.stringify(env.ran), JSON.stringify([["pane.focus", { pane: "main-pane" }]]));

  findById(r, "ag-p").handlers.on_hover(true, env.cx);
  assert.equal(findById(v.render(env.cx), "pin-p"), null, "exit ignores late row entry");
  env.store.delete("echo.sidebar-motion");
  r = v.render(env.cx);

  // The time slot never paints the pin and the duration together, even on a quick reversal.
  findById(r, "ag-p").handlers.on_hover(true, env.cx);
  r = v.render(env.cx);
  assert.ok(findById(r, "pin-p"));
  assert.equal(textOf(findById(r, "ag-p").childrenList.at(-1).childrenList[0]).trim(), "");
  findById(r, "ag-p").handlers.on_hover(false, env.cx);
  r = v.render(env.cx);
  assert.equal(findById(r, "pin-p"), null);
  assert.equal(findById(r, "pin-slot-p-previous"), null);
  assert.ok(textOf(findById(r, "pin-slot-p-live")).trim());

  // M11 straight vertical guides remain visible during sub-agent collapse while child slot > 0
  findById(r, "fold-p").handlers.on_click({}, env.cx);
  const collapsing = v.render(env.cx);
  const guides = findById(collapsing, "glass-spaces-list").childrenList.filter(el => typeof el?.elementId === "string" && el.elementId.startsWith("tree-guide-"));
  assert.ok(guides.length >= 2, "vertical guides stay mounted on Frame 0 while leaving child slot > 0");

  // R4 close() releases handles and cancels timers
  v.close();
  v.close();
  assert.equal(v.closed, true);
  assert.ok(cancelled.includes("every"));
  assert.ok(releasedCount >= 1);
  const closedList = v.render(env.cx);
  assert.equal(closedList.kind, "div");
  assert.equal(closedList.childrenList.length, 0);
});

test("Unified sidebar never calls cx.focus_handle() during render(); allocates via init(), 0ms focusPrimeTimer, and cancels/releases on close()", async () => {
  const env = world({ spaces: SPACES });
  env.store.set("layout", "echo");
  const allocated = [];
  const cancelledTimers = [];
  let notifies = 0;
  env.cx = {
    ...env.cx,
    notify() { notifies++; },
    focus_handle() {
      if (env.renderDepth > 0) throw new Error("cx.focus_handle() cannot run during render");
      const handle = {
        focused: false,
        released: false,
        focus() { this.focused = true; },
        is_focused() { return this.focused; },
        release() { this.released = true; },
      };
      allocated.push(handle);
      return handle;
    },
    timer: {
      every(_ms, cb) { env.pollers.push(cb); return { cancel() { cancelledTimers.push("every"); } }; },
      after(ms, cb) {
        const task = (cx) => { if (!task.cancelled) cb(cx); };
        task.ms = ms;
        task.cancelled = false;
        env.afters.push(task);
        return { cancel() { task.cancelled = true; cancelledTimers.push(`after:${ms}`); } };
      },
    },
  };

  const v = await view(env);
  assert.equal(allocated.length, 7, "init() allocates Space handle, search and reset actions and four filter tabs");
  assert.ok(v.filterFocus.done);

  env.agents.push(workingAgent("a", "Agent A"));
  env.terminals.push(
    { address: "a", state: "live", status: "working" },
    { address: "k1", parent: "a", state: "live", status: "working", name: "Child 1" },
  );
  let frame = v.render(env.cx);
  assert.equal(allocated.length, 7, "render() must not call cx.focus_handle()");
  assert.ok(v.agentsList.focusPrimeTimer, "missing keys schedule 0ms focusPrimeTimer");

  runAfter(env, 0);
  assert.equal(v.agentsList.focusPrimeTimer, null);
  assert.equal(notifies, 1);
  assert.equal(allocated.length, 9);
  assert.ok(v.agentsList.rowFocus.has("ag:a"));
  assert.ok(v.agentsList.rowFocus.has("sub:k1"));

  frame = v.render(env.cx);
  const aRow = findById(frame, "ag-a");
  const kRow = findById(frame, "sub-k1");
  assert.deepEqual(aRow.styles.tab_stop, [true]);
  assert.deepEqual(aRow.styles.border, [2]);
  assert.deepEqual(kRow.styles.tab_stop, [true]);
  assert.deepEqual(kRow.styles.border, [2]);

  aRow.handlers.on_key_down({ keystroke: "enter", is_held: false }, env.cx);
  kRow.handlers.on_key_down({ keystroke: "space", is_held: false }, env.cx);
  assert.equal(env.ran.some(([cmd, args]) => cmd === "pane.focus" && args?.pane === "p-a"), true);
  assert.equal(env.overlays.length, 1, "space key on sub-agent opens peek sheet");

  findById(frame, "fold-a").handlers.on_click({}, env.cx);
  frame = v.render(env.cx);
  env.terminals.push({ address: "k2", parent: "a", state: "live", status: "idle", name: "Child 2" });
  findById(frame, "fold-a").handlers.on_click({}, env.cx);
  frame = v.render(env.cx);
  assert.ok(v.agentsList.focusPrimeTimer, "newly unfolded/added sub-agent schedules focusPrimeTimer");
  const pendingPrime = env.afters.find(t => t.ms === 0 && !t.cancelled);
  assert.ok(pendingPrime);

  v.close();
  assert.equal(pendingPrime.cancelled, true);
  assert.equal(v.agentsList.focusPrimeTimer, null);
  assert.ok(cancelledTimers.includes("after:0"));
  assert.equal(allocated.every(h => h.released), true);
  assert.equal(v.agentsList.rowFocus.size, 0);
});

test("live Peek reattaches at the zoomed and resized card, keeping its snapshot through attachment", async () => {
  const env = peekFixture(), peek = await loadPeek(env);
  env.panes.push({ terminal: "child" });
  const sheet = new peek.PeekSheetMotion();
  let intervals = 0;
  env.cx.timer.every = () => { intervals++; return { cancel() {} }; };
  sheet.init(undefined, env.cx);
  let frame = sheet.render(env.cx);
  const measure = (w, h, cw, ch) => {
    findById(frame, "peek-sheet-root").handlers.on_size_change({ width: w, height: h }, env.cx);
    findById(frame, "peek-sheet-card").handlers.on_size_change({ width: cw, height: ch }, env.cx);
  };
  measure(1280, 821, 1050, 739);
  sheet.begin(env.cx);
  runAfter(env, 95);
  runAfter(env, 28);
  assert.equal(sheet.snapshotOpacity, 0);
  for (const [zoom, measurements, expected] of [
    [1.1, null, [955, 672, { x: 115, y: 41 }]],
    [1.2, null, [875, 616, { x: 115, y: 41 }]],
    [1.2, [900, 600, 738, 540], [615, 450, { x: 81, y: 30 }]],
  ]) {
    env.settings.zoom = zoom;
    if (measurements) measure(...measurements);
    frame = sheet.render(env.cx);
    const marker = descend(frame).find(el => typeof el.elementId === "string" && el.elementId.startsWith("peek-replace-"));
    const old = sheet.liveOverlay;
    assert.ok(marker);
    marker.handlers.on_size_change({}, env.cx);
    runAfter(env, 0);
    assert.ok(env.closed.includes(old));
    assert.equal(sheet.phase, "live");
    assert.equal(sheet.snapshotOpacity, 1);
    const { width, height, at } = env.overlays.at(-1);
    assert.deepEqual([width, height, at], expected);
    runAfter(env, 28);
    assert.equal(sheet.snapshotOpacity, 0);
    assert.equal(descend(sheet.render(env.cx)).some(el => typeof el.elementId === "string" && el.elementId.startsWith("peek-replace-")), false);
  }
  assert.equal(intervals, 1);
  sheet.close();
});

test("Peek defers a hidden Python-to-hc fallback and discards it if the sheet closes", async () => {
  for (const closed of [false, true]) {
    const env = peekFixture(), peek = await loadPeek(env);
    const sheet = new peek.PeekSheetMotion();
    sheet.terminal = "child";
    let reply, hcCalls = 0;
    env.exec = () => new Promise(resolve => { reply = resolve; });
    env.hc = async () => { hcCalls++; return { code: 0, stdout: '{"text":"ready"}' }; };
    const job = sheet.captureSnapshot();
    env.win.visible = false;
    reply({ code: 1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hcCalls, 0);
    if (closed) sheet.close();
    env.win.visible = true;
    env.higNamespace.windowVisible();
    await job;
    assert.equal(hcCalls, closed ? 0 : 1);
  }
});
