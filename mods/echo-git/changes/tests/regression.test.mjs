import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { executeAction } from "../../execute.js";
import { dialogFor, menuFor } from "../../git.js";
import { fileTree } from "../git/model.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "") => ({ code: 1, stdout: "", stderr });
const GIT_FLAGS = new Set([
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "diff.autoRefreshIndex=false",
]);
const commandArgs = (args) => args.filter((a) => !GIT_FLAGS.has(a));


function makeElement(kind) {
  const data = { kind, elementId: undefined, styles: {}, handlers: {}, childrenList: [] };
  const proxy = new Proxy(data, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === "child")
        return (c) => {
          t.childrenList.push(c);
          return proxy;
        };
      if (k === "children")
        return (c) => {
          t.childrenList.push(...c);
          return proxy;
        };
      if (k === "when")
        return (b, f) => {
          if (b) f(proxy);
          return proxy;
        };
      return (...a) => {
        if (k === "id") t.elementId = a[0];
        else if (k === "on_action") t.handlers[a[0]] = a[1];
        else if (String(k).startsWith("on_")) t.handlers[k] = a.at(-1);
        else t.styles[k] = a;
        return proxy;
      };
    },
    set(t, k, v) {
      t[k] = v;
      return true;
    },
  });
  return proxy;
}

function v_virtual_list(id, count, itemSize, key, render) {
  const e = makeElement("virtual-list");
  e.elementId = id;
  e.vlistCount = count;
  e.vlistSizes = itemSize;
  e.vlistKey = key;
  e.vlistRender = render;
  return e;
}

function* walk(el, depth = 0) {
  if (!el || typeof el !== "object" || depth > 40) return;
  yield el;
  for (const child of el.childrenList ?? []) yield* walk(child, depth + 1);
}

const findAll = (el, pred) => [...walk(el)].filter(pred);
const findById = (el, id) => findAll(el, (e) => e.elementId === id)[0] ?? null;
const findKind = (el, kind) => findAll(el, (e) => e.kind === kind);

function strings(el, depth = 0, out = []) {
  if (depth > 40) return out;
  for (const child of el?.childrenList ?? []) {
    if (typeof child === "string") out.push(child);
    else strings(child, depth + 1, out);
  }
  return out;
}


function makeEnv() {
  return {
    execs: [],
    routes: [],
    tasks: [],
    sharedStore: {},
    spaces: [],
    panes: [],
    focused: null,
    watchPending: new Promise(() => {}),
    settings: { font_family: "Code", font_size: 14 },
    theme: {
      dim: "#dim",
      muted: "#mut",
      border: "#bor",
      raised: "#rai",
      accent: "#acc",
      foreground: "#fg",
      background: "#bg",
      chrome: "#chr",
      canvas: "#cv",
      hover: "#hov",
      surface: "#sur",
      selected: "#sel",
      ansi1: "#a1",
      ansi2: "#a2",
      ansi3: "#a3",
      ansi4: "#a4",
      ansi5: "#a5",
      ansi6: "#a6",
    },
  };
}

function route(env, prefix, handler) {
  env.routes = env.routes.filter(
    (r) => r.prefix.length !== prefix.length || r.prefix.some((a, i) => a !== prefix[i]),
  );
  const r = { prefix, handler };
  env.routes.push(r);
  return r;
}

function defer(env, prefix) {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  route(env, prefix, () => promise);
  return { resolve, promise };
}

function validRepo(env, { head = true } = {}) {
  route(env, ["rev-parse", "--show-toplevel"], () => ok("/repo\n"));
  route(env, ["rev-parse", "--verify", "HEAD"], () =>
    head ? ok(`${"a".repeat(40)}\n`) : fail("fatal: Needed a single revision"),
  );
  route(env, ["status"], () => ok(""));
  route(env, ["diff"], () => ok(""));
  route(env, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], () => fail(""));
  route(env, ["symbolic-ref"], () => fail(""));
  route(env, ["rev-parse", "--abbrev-ref", "HEAD"], () => ok("main\n"));
  route(env, ["remote"], () => fail(""));
}

function pathBuilder() {
  const path = { add_polygon: () => path, move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, build: () => ({}) };
  return path;
}

async function loadModules(env) {
  const saved = new Map();
  const context = vm.createContext({ window: { paint_path: () => makeElement("path"), viewport_size: () => env.viewport ?? null }, localStorage: {
    getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value),
  } });
  const stubs = {
    "gpui-kit": {
      Background: { linear_gradient: (...args) => args },
      PathBuilder: {
        fill: () => pathBuilder(),
        stroke: () => pathBuilder(),
      },
      View: class View {},
      div: () => makeElement("div"),
      svg: () => makeElement("svg"),
      image: () => makeElement("image"),
    },
    "gpui-base": {
      h_flex: () => makeElement("h_flex"),
      v_flex: () => makeElement("v_flex"),
      v_virtual_list,
      ScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) },
      Button: { new: () => makeElement("button") },
      Scrollbar: {
        new: (id) => Object.assign(makeElement("scrollbar"), { barId: id, axes: "both" }),
        vertical: (id) => {
          const e = makeElement("scrollbar");
          e.barId = id;
          return e;
        },
      },
      Popover: {
        new: (id) => {
          const e = makeElement("popover");
          e.elementId = id;
          return e;
        },
      },
      Input: { new: () => makeElement("input") },
      InputState: { new: ({ value }) => ({
        handlers: {}, on(event, cb) { this.handlers[event] = cb; }, value: () => value,
        focus() {}, release() {}, set_selected_range() {},
      }) },
      Textarea: { new: (state) => Object.assign(makeElement("textarea"), { inputState: state }) },
      TextareaState: { new: (options) => ({
        options, handlers: {}, text: "",
        on(name, handler) { this.handlers[name] = handler; },
        value() { return this.text; },
        set_value(value) { this.text = value; (this.writes ??= []).push(value); },
        set_auto_grow(min, max) { this.grow = [min, max]; },
      }) },
      TextView: { markdown: (id, markdown) => makeElement("text-view").id(id).child(markdown), html: () => makeElement("text-view") },
    },
    herdr: {
      checking: () => env.checking ?? false,
      spaces: () => env.spaces,
      panes: () => env.panes,
      focused: () => env.focused,
      knownAgents: () => Promise.resolve([]),
      updates: () => ({}),
      exec: (bin, args = [], opts = {}) => {
        env.execs.push({ bin, args: [...args], opts });
        if (bin === "sh" && args[2] === "inspector-folder" && env.physicalFolders) {
          const folder = env.physicalFolders[opts.on ?? "local"]?.[args[3]];
          return Promise.resolve(folder ? ok(`${folder}\0`) : fail());
        }
        const rest = commandArgs(bin === "env" && args.includes("git") ? args.slice(args.indexOf("git") + 1) : args);
        const hit = env.routes.find((r) => r.prefix.every((a, i) => rest[i] === a));
        return hit ? hit.handler(bin, args, opts) : Promise.resolve(ok(""));
      },
      watchFolder: (...a) => env.watchFolder?.(...a) ?? env.watchPending,
      shared: (key) => env.sharedStore[key],
      setShared: (key, v) => {
        env.sharedStore[key] = v;
      },
      props: () => env.props ?? {},
      nextCommand: () => new Promise(resolve => { env.commandWaiter = resolve; }),
      layout: () => env.layout,
      machines: () => env.machines ?? [],
      run: (name, args) => {
        (env.commands ??= []).push([name, args]);
        env.run?.(name, args);
      },
      openOverlay: (...a) => env.openOverlay?.(...a),
      notify: () => {},
      closeOverlay: id => (env.closed ??= []).push(id),
      readTextFile: () => Promise.resolve(""),
      appHome: () => "/tmp/app-home",
      home: () => "/tmp/home",
      window: () => ({ active: true, visible: env.visible !== false }),
      theme: () => env.theme,
      settings: () => env.settings,
    },
  };
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    const mod = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context });
    cache.set(name, mod);
  }
  const sourceFile = (file) => {
    if (cache.has(file)) return cache.get(file);
    const mod = new vm.SourceTextModule(fs.readFileSync(file, "utf8"), {
      context,
      identifier: file,
    });
    cache.set(file, mod);
    return mod;
  };
  const linker = (specifier, referencing) => cache.get(specifier)
    ?? sourceFile(path.resolve(path.dirname(referencing.identifier), specifier));
  const loadFile = async (file) => {
    const mod = sourceFile(file);
    if (mod.status === "unlinked") await mod.link(linker);
    if (mod.status === "linked") await mod.evaluate();
    return mod;
  };
  const repo = await loadFile(path.join(ROOT, "git/repository.js"));
  const sidebar = await loadFile(path.join(ROOT, "views/sidebar.js"));
  const diff = await loadFile(path.join(ROOT, "views/diff.js"));
  const paneHeader = await loadFile(path.join(ROOT, "views/pane-header.js"));
  return {
    loadGraph: async () => (await loadFile(path.join(ROOT, "../graph.js"))).namespace.Graph,
    loadMenu: async () => (await loadFile(path.join(ROOT, "../menu.js"))).namespace.Menu,
    loadDialog: async () => (await loadFile(path.join(ROOT, "../dialog.js"))).namespace.Dialog,
    loadSettings: async () => (await loadFile(path.join(ROOT, "../settings.js"))).namespace.Settings,
    loadUpdate: async () => (await loadFile(path.join(ROOT, "../update.js"))).namespace,
    loadModEntry: async () => (await loadFile(path.join(ROOT, "../main.js"))).namespace.default,
    loadPanel: async () => (await loadFile(path.join(ROOT, "panel.js"))).namespace,
    loadViews: async () => (await loadFile(path.join(ROOT, "views/ui.js"))).namespace,
    loadMenuGeometry: async () => (await loadFile(path.join(ROOT, "../menu.js"))).namespace,
    loadSourceControl: async () => (await loadFile(path.join(ROOT, "../source-control.js"))).namespace.SourceControl,
    loadSourceSnapshots: async () => (await loadFile(path.join(ROOT, "../source-snapshots.js"))).namespace,
    loadInspectorHelpers: async () => (await loadFile(path.join(ROOT, "../hig-ui.js"))).namespace,
    loadChanges: async () => (await loadFile(path.join(ROOT, "main.js"))).namespace.default,
    loadGraphAction: async () => (await loadFile(path.join(ROOT, "../act.js"))).namespace.openFileDiff,
    loadPreview: async () => (await loadFile(path.join(ROOT, "../preview.js"))).namespace,
    gitMethods: repo.namespace.gitMethods,
    sidebarMethods: sidebar.namespace.sidebarMethods,
    diffMethods: diff.namespace.diffMethods,
    paneHeaderMethods: paneHeader.namespace.paneHeaderMethods,
  };
}

function makeCx(env) {
  const cx = {
    notifies: 0,
    stopped: 0,
    notify() {
      this.notifies += 1;
    },
    stop_propagation() {
      this.stopped += 1;
    },
    focus_handle: () => ({ focus() {}, release() {} }),
    bind_keys: () => {},
    write_to_clipboard: () => {},
    timer: { every: () => {}, after: () => {} },
    spawn(body) {
      const task = Promise.resolve().then(() => body(cx));
      env.tasks.push(task);
      return task;
    },
  };
  return cx;
}

async function flush() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("Source Control publishes one complete unit unless the first read reaches the cold deadline", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { sourcePlace, sourceSnapshots: snapshots } = await mods.loadSourceSnapshots();
  const space = { id: "atomic-space", folder: "/repo", active: true, tabs: [] };
  env.spaces = [space];
  const hash = "a".repeat(40), timers = [];
  const commit = [hash, "", "Fixture", "fixture@example.invalid", "1700000000", "", "Atomic history"].join("\0") + "\0";
  let history = defer(env, ["log"]);
  env.routes.push(
    { prefix: ["rev-parse", "--show-toplevel"], handler: () => Promise.resolve(ok("/repo")) },
    { prefix: ["rev-parse", "--verify"], handler: () => Promise.resolve(ok(hash)) },
    { prefix: ["symbolic-ref"], handler: () => Promise.resolve(ok("main")) },
    { prefix: ["status", "--porcelain=v1"], handler: () => Promise.resolve(ok(" M changed.txt\0")) },
  );
  cx.timer.after = (ms, fn) => {
    const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
    timers.push(timer);
    return timer;
  };
  const item = sourcePlace(space, { scope: "all" });
  snapshots.request(item, cx);
  await flush();
  assert.equal(snapshots.get(item.key), undefined);
  assert.equal(snapshots.partial(item.key), undefined, "the working tree alone must not publish before 500 ms");
  history.resolve(ok(commit));
  await flush();
  const ready = snapshots.get(item.key);
  assert.equal(ready.graph.base[0].subject, "Atomic history");
  assert.equal(ready.working.files[0].path, "changed.txt");
  assert.equal(timers[0].cancelled, true);

  history = defer(env, ["log"]);
  const slow = sourcePlace(space, { scope: "current" });
  snapshots.request(slow, cx);
  await flush();
  assert.equal(timers.at(-1).ms, 500);
  timers.at(-1).fn(cx);
  assert.equal(snapshots.partial(slow.key).working.files[0].path, "changed.txt");
  assert.equal(snapshots.partial(slow.key).graph, undefined);
  history.resolve(ok(commit));
  await flush();
  assert.equal(snapshots.get(slow.key).graph.base.length, 1);
  assert.equal(snapshots.partial(slow.key), undefined);
});

test("Source Control uses the owning machine's physical folder for both snapshot spellings", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { sourcePlace, sourceSnapshots: snapshots } = await mods.loadSourceSnapshots();
  const alias = "/tmp/project", physical = "/private/tmp/project";
  const space = { id: "remote-space", machine: "box", folder: alias, active: true, tabs: [] };
  env.spaces = [space];
  env.machines = [{ name: "box", layout: "ready" }];
  env.physicalFolders = { box: { [alias]: physical }, local: { [alias]: "/different/project" } };
  route(env, ["rev-parse", "--show-toplevel"], () => Promise.resolve(ok(`${physical}\n`)));
  route(env, ["status", "--porcelain=v1"], () => Promise.resolve(ok("?? marker.txt\0")));
  const item = sourcePlace(space, { scope: "all" });
  snapshots.request(item, cx);
  await flush();
  const canonical = sourcePlace({ ...space, folder: physical }, { scope: "all" });
  assert.equal(sourcePlace(space, { scope: "all" }).key, canonical.key);
  const unit = snapshots.get(canonical.key);
  assert.equal(unit.working.root, physical);
  assert.equal(unit.graph.root, physical);
  assert.equal(unit.working.files[0].path, "marker.txt");
  assert.notEqual(sourcePlace({ ...space, machine: null }, { scope: "all" }).key, canonical.key);
  assert.deepEqual(env.execs.filter(call => call.bin === "sh").map(call => call.opts.on), ["box"]);
});

test("foreground snapshots bypass a stalled warmer and an unavailable machine", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { InspectorSnapshots, settleInspector } = await mods.loadInspectorHelpers();
  env.layout = { id: "inspector", active: "source-control" };
  env.machines = [{ name: "offline", layout: "unavailable" }];
  const items = ["shown", "slow", "next", "remote"].map(key => ({
    key, space: key, cwd: `/${key}`, on: key === "remote" ? "offline" : null,
  }));
  const [shown, slow, next, remote] = items;
  env.spaces = items.map((item, i) => ({ id: item.space, active: i === 0, tabs: [] }));
  const timers = [];
  cx.timer.after = (ms, fn) => {
    const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
    timers.push(timer);
    return timer;
  };
  route(env, [slow.key], () => new Promise(() => {}));
  const calls = [];
  const snapshots = new InspectorSnapshots("source-control", "revision", async (item, _cx, { foreground, run }) => {
    calls.push([item.key, foreground]);
    await run("fixture", [item.key], { on: item.on });
    return { state: "ready" };
  });

  snapshots.update(items, cx);
  await flush();
  assert.deepEqual(calls, [], "startup must wait for the shown inspector");
  snapshots.request(shown, cx);
  await flush();
  assert.deepEqual(calls, [["shown", true]]);
  assert.equal(snapshots.get(shown.key).state, "ready");
  settleInspector("source-control", shown.space);
  snapshots.update(items, cx);
  await flush();
  assert.deepEqual(calls.at(-1), ["slow", false]);
  assert.ok(env.execs.at(-1).opts.timeout <= 1500);

  env.spaces[0].active = false;
  env.spaces[2].active = true;
  snapshots.request(next, cx);
  await flush();
  assert.deepEqual(calls.at(-1), ["next", true]);
  assert.equal(snapshots.get(next.key).state, "ready");
  assert.equal(snapshots.background.item.key, slow.key);
  timers.find(timer => timer.ms === 1500).fn(cx);
  await flush();
  assert.equal(snapshots.background, null);
  assert.equal(snapshots.get(slow.key), undefined);

  snapshots.request(remote, cx);
  await flush();
  assert.match(snapshots.get(remote.key).error, /Machine offline is unavailable/);
  assert.ok(env.execs.every(call => call.opts.on !== "offline"));
});

function makeView(env, mods, over = {}) {
  return Object.assign({}, mods.gitMethods, mods.sidebarMethods, mods.diffMethods, {
    mode: "sidebar",
    source: { cwd: "/repo", on: null },
    settings: {
      limits: { files: 1000, diff_lines: 1500, line_length: 4000, commits_per_page: 50 },
    },
    tab: "commit",
    diffLayout: "split",
    diffToken: 0,
    commitsToken: 0,
    commitToken: 0,
    loading: false,
    width: 1000,
    splitOffset: 0,
    context: "ctx",
    path: "/repo/a.py",
    scope: "file",
    conflictCount: 0,
    rows: [],
    pairedRows: [],
    closed: new Set(),
    collapsed: new Set(),
  }, over);
}

const LONG =
  'CONSTANT_TOKEN = "abcdefghij abcdefghij abcdefghij abcdefghij abcdefghij"';

function diffView(env, mods, over = {}) {
  const left = { kind: "-", old: 7, text: `old_value = ${LONG}` };
  const right = { kind: "+", next: 7, text: `new_value = ${LONG}` };
  return makeView(env, mods, {
    rows: [
      { kind: "@", text: "@@ -6,3 +6,3 @@" },
      left,
      right,
      { kind: " ", old: 8, next: 8, text: "context_line = True" },
    ],
    pairedRows: [
      { kind: "@", text: "@@ -6,3 +6,3 @@" },
      { kind: "pair", left, right },
      { kind: "pair", left: { kind: " ", old: 8, text: "context_line = True" }, right: { kind: " ", next: 8, text: "context_line = True" } },
    ],
    ...over,
  });
}

function splitSurface(env, mods, over = {}) {
  const view = diffView(env, mods, over);
  const rendered = view.renderDiffRows(true);
  const wrapper = findById(rendered, "diff-split-x");
  const vlist = findKind(rendered, "virtual-list")[0];
  return { view, rendered, wrapper, vlist };
}

const wheel = (el, event, cx) => el?.handlers.on_scroll_wheel?.(event, cx);
const codeContainer = (side) => side.childrenList[2].childrenList[0];

test("a slow expanded detail preserves the outline or fixed-page height when files arrive", async () => {
  const env = makeEnv(), mods = await loadModules(env), Graph = await mods.loadGraph();
  const graph = new Graph(), commit = { hash: "a".repeat(40), refs: [] };
  Object.assign(graph, { selected: commit.hash, detailProgress: 1, width: 292, inlineDetails: true, changes: { view: "tree" } });
  const files = Array.from({ length: 320 }, (_, i) => ({ path: `deep/a/file-${i}`, add: 1, del: 0 }));
  const shape = () => Array.from(graph.graphDetails(commit, 0, 24), row => row.height);
  for (const outline of [files, null]) {
    graph.detailFrame = { outline, page: 0 };
    graph.details = null;
    const skeleton = shape();
    graph.details = { files };
    assert.deepEqual(shape(), skeleton);
  }
});

test("Reduce Motion opens and closes complete Graph details immediately", async () => {
  const env = makeEnv(), mods = await loadModules(env), Graph = await mods.loadGraph();
  const graph = new Graph(), cx = makeCx(env);
  graph.inlineDetails = true;
  env.sharedStore["echo.system"] = { reduceMotion: true };
  cx.timer.after = () => assert.fail("no animation timer under Reduce Motion");
  graph.showDetail({ hash: "abc", read: { details: { files: [] } } }, cx);
  assert.equal(graph.selected, "abc");
  assert.equal(graph.detailProgress, 1);
  graph.closeDetail(cx);
  assert.equal(graph.selected, null);
  assert.equal(graph.detailProgress, 0);
});

test("the embedded Changes view restores known status before the refresh runs", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const repoA = JSON.stringify({ cwd: "/repo", on: null });
  const repoB = JSON.stringify({ cwd: "/elsewhere", on: null });
  let destination = repoB;
  const file = { path: "staged.txt", staged: true };
  const view = makeView(env, mods, {
    embedded: true, context: repoA, root: "/repo", allFiles: [file],
    contextKey: () => destination, refresh: () => {},
  });
  view.selectEmbeddedContext(repoB, cx);
  assert.equal(view.root, null);
  destination = repoA;
  view.selectEmbeddedContext(repoA, cx);
  assert.equal(view.root, "/repo");
  assert.equal(view.files[0], file);
  assert.equal(view.stagedCount, 1);
  await flush();
});

test("the embedded commit editor uses native auto-grow and routes shortcuts through commit", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env), Changes = await mods.loadChanges();
  let commits = 0, blurs = 0;
  let keys;
  cx.focus_handle = () => ({ focus: () => { blurs++; } });
  cx.bind_keys = bindings => { keys = bindings; };
  const view = Object.assign(new Changes(), {
    embedded: true, commit: () => { commits++; }, commitBranch: () => "main",
    renderCommitButton: () => makeElement("commit-button"),
  });
  view.initCommitBox(cx);
  assert.deepEqual(view.input.grow, [1, 6]);
  view.input.handlers.focus(null, cx);
  const box = view.renderCommitBox(), field = findById(box, "commit-message-field");
  assert.deepEqual(box.styles.pt, [6]);
  assert.deepEqual(box.styles.gap, [6]);
  assert.ok(strings(box).includes('Message (⌘↩ to commit on "main")'));
  assert.equal(keys.some(binding => binding.keystroke === "enter"), false);
  field.handlers[keys.find(binding => binding.keystroke === "cmd-enter").action](null, cx);
  assert.equal(commits, 1);
  field.handlers[keys.find(binding => binding.keystroke === "escape").action](null, cx);
  assert.equal(blurs, 1);
});

test("invalid and failed commit submissions shake the editor and show the error pill", async () => {
  const env = makeEnv(), cx = makeCx(env), Changes = await (await loadModules(env)).loadChanges();
  const advance = motionTimers(cx);
  const view = Object.assign(new Changes(), {
    mode: "sidebar", embedded: true, scale: () => 1,
    root: "/repo", context: "repo", contextKey: () => "repo", stagedCount: 1, refresh() {},
  });
  view.initCommitBox(cx);
  view.input.handlers.focus(null, cx);
  const render = id => findById(view.renderCommitBox(), id);
  const submit = () => render("commit-message-field").handlers["echo-git.commit-draft"]({}, cx);
  const error = () => render("changes-commit-error");
  const shake = () => render("changes-commit-shake");

  submit();
  assert.deepEqual(strings(error()), ["Enter a commit message."]);
  assert.deepEqual(error().styles.rounded, [12]);
  advance(40);
  assert.deepEqual(shake().styles.left, [-3.5]);
  assert.ok(findById(shake(), "commit-message"));
  view.input.set_value("Keep my draft");
  view.input.handlers.change(null, cx);
  view.stagedCount = 0;
  submit();
  assert.deepEqual(strings(error()), ["Stage changes before committing."]);
  assert.equal(env.execs.length, 0);
  advance(40);
  assert.deepEqual(shake().styles.left, [-3.5]);

  view.stagedCount = 1;
  route(env, ["commit"], () => fail("hook declined the commit"));
  render("commit-main").handlers.on_click({}, cx);
  assert.equal(error(), null, "retry clears the old error");
  await env.tasks.at(-1);
  assert.deepEqual(strings(error()), ["Commit failed: hook declined the commit"]);
  assert.equal(view.input.value(), "Keep my draft");
  advance(40);
  assert.deepEqual(shake().styles.left, [-3.5]);
  const timer = view.commitShake.timer;
  view.close();
  assert.equal(timer.cancelled, true);
  assert.equal(view.commitShake.offset, 0);
});

test("tabbed Source Control reclaims 34 px with one branch and actions row", async () => {
  const env = makeEnv(), cx = makeCx(env), { loadSourceControl } = await loadModules(env);
  const SourceControl = await loadSourceControl();
  const source = Object.assign(new SourceControl(), {
    state: "ready", current: "main", ctx: { current: "main" }, remoteNames: ["origin"],
    tracking: { upstream: "origin/main", ahead: 2, behind: 1 },
    height: 690, glassInspector: true, opened: true, changes: { diffLayout: "inline", view: "tree" },
  });
  const legacy = source.sourceHeader(env.theme);
  assert.deepEqual(legacy.styles.h, [64]);
  assert.ok(strings(legacy).includes("Source Control"));
  const before = source.availableHeight();
  env.layout = { id: "inspector", type: "column", children: [
    { id: "inspector-body", type: "stack", active: "source-control" },
  ] };
  source.buttonFocus = new Map([["sc-branch", cx.focus_handle()]]);
  const header = source.sourceHeader(env.theme);
  assert.deepEqual(header.styles.h, [30]);
  assert.equal(header.styles.border_b, undefined);
  assert.equal(source.availableHeight() - before, 34);
  assert.ok(strings(header).includes("↑2  ↓1"));
  assert.ok(!strings(header).includes("Source Control"));
  for (const id of ["sc-back", "sc-repos", "sc-branch", "sc-sync", "sc-refresh"])
    assert.ok(findById(header, id), id);
  const branchPill = findById(header, "sc-branch");
  assert.deepEqual([branchPill.styles.h, branchPill.styles.rounded], [[24], [12]], "S4: sc-branch matches 24px header icon buttons");
  assert.deepEqual(branchPill.styles.tab_stop, [true]);
  assert.deepEqual(branchPill.styles.role, ["button"]);
  assert.equal(branchPill.styles.track_focus[0], source.buttonFocus.get("sc-branch"));
  // Real branchMenu() keyboard vs pointer placement matches (916, 109) when opened and (856, 109) when root
  env.viewport = { width: 1200, height: 800 };
  const branchOverlays = [];
  env.openOverlay = spec => branchOverlays.push(spec);
  source.ctx = { current: "main", remotes: ["origin"] };
  source.key = () => "repo";
  source.context = "repo";
  env.layout = JSON.parse(fs.readFileSync(path.join(ROOT, "../../../layouts/echo.json"), "utf8"));
  branchPill.handlers.on_key_down({ keystroke: "enter", is_held: false }, cx);
  const openedKbAt = { ...branchOverlays.at(-1).at };
  branchPill.handlers.on_mouse_down({ bounds: { x: 916, y: 81, width: 62, height: 24 } }, cx);
  branchPill.handlers.on_click({}, cx);
  const openedPtrAt = { ...branchOverlays.at(-1).at };
  assert.deepEqual(openedKbAt, { x: 916, y: 109 }, "opened repo keyboard anchor accounts for Back + Repositories buttons");
  assert.deepEqual(openedKbAt, openedPtrAt, "keyboard and pointer Branch Actions anchors match");
  source.opened = false;
  const rootPill = findById(source.sourceHeader(env.theme), "sc-branch");
  rootPill.handlers.on_key_down({ keystroke: "enter", is_held: false }, cx);
  assert.deepEqual({ ...branchOverlays.at(-1).at }, { x: 856, y: 109 }, "non-opened repo keyboard anchor aligns at inspector left + 12");
  source.opened = true;
  env.viewport = null;
  // Warm repository commit-box seed matches 27 + 28 + 6 + 6 + 12 = 79 px
  source.repositoryMeasurements = new Map();
  source.measureRepository("warm-seed", []);
  assert.equal(source.repositoryMeasurements.get("warm-seed").commit, 79);
  // Detached HEAD renders as informational pill, not a broken Branch Actions button
  const savedBranch = source.current;
  source.current = null;
  source.head = "deadbeef1234";
  const detachedPill = findById(source.sourceHeader(env.theme), "sc-branch");
  assert.equal(detachedPill.styles.role, undefined);
  assert.equal(detachedPill.handlers.on_click, undefined);
  assert.equal(detachedPill.styles.accessibility_label, undefined);
  source.current = savedBranch;
  const scopeTrigger = source.scopeMenu(env.theme).styles.trigger[0];
  assert.deepEqual([scopeTrigger.styles.h, scopeTrigger.styles.rounded], [[24], [12]], "S4: sc-scope-trigger matches 24px header icon buttons");
  assert.equal(findById(header, "sc-more").styles.trigger[0].elementId, "sc-more-trigger");
});

async function commitSwitchFixture() {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { loadChanges, loadSourceControl } = mods;
  const Changes = await loadChanges(), SourceControl = await loadSourceControl();
  const view = Object.assign(new Changes(), {
    embedded: true, settings: { limits: { files: 1000 } }, scale: () => 1,
    commitBranch() { return this.branch; }, renderCommitButton: () => makeElement("commit-button"),
  });
  const timers = [];
  cx.bind_keys = () => {};
  cx.timer.after = (delay, run) => timers.push({ delay, run });
  view.initCommitBox(cx);
  const source = Object.assign(new SourceControl(), { changes: view });
  const select = (root) => {
    source.adoptWorking(null, cx);
    source.adoptWorking({ root, on: null, branch: "main", files: [], hasHead: true }, cx);
  };
  select("/space-a");
  const slot = () => findById(view.renderCommitBox(), "commit-message-slot");
  const measure = () => findById(slot(), "commit-message-measure").handlers.on_size_change;
  measure()({ height: 28 }, cx);
  return { cx, view, timers, select, slot, measure };
}

test("switching between empty warm commit drafts retains the Textarea and measured height", async () => {
  const { cx, view, timers, select, slot, measure } = await commitSwitchFixture();
  const outgoingMeasure = measure();
  const original = findKind(slot(), "textarea")[0];
  select("/space-b");
  const incoming = findKind(slot(), "textarea")[0];
  assert.equal(incoming.inputState, original.inputState);
  assert.equal(incoming.elementId, original.elementId);
  assert.equal(Boolean(view.resettingDraft), false);
  assert.deepEqual(timers, []);
  assert.deepEqual(view.input.writes ?? [], []);
  outgoingMeasure({ height: 127 }, cx);
  assert.equal(slot().styles.h[0], 28);
});

test("switching from a dirty commit draft paints the destination cue before clearing the old text", async () => {
  const { cx, view, timers, select, slot, measure } = await commitSwitchFixture();
  view.input.text = "unsent draft in the native editor";
  measure()({ height: 72 }, cx);
  assert.equal(slot().styles.h[0], 72);
  select("/space-b");
  assert.equal(view.resettingDraft, true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 0);
  const first = slot();
  const placeholder = 'Message (⌘↩ to commit on "main")';
  const cue = (tree) => findAll(tree, (e) => e.childrenList.includes(placeholder))[0];
  assert.equal(findKind(first, "textarea").length, 0);
  assert.equal(first.styles.h[0], 28);
  assert.equal(first.styles.transition[1].duration, 0);
  assert.deepEqual(strings(first), [placeholder]);
  assert.equal(view.input.value(), "unsent draft in the native editor");
  timers[0].run(cx);
  const settled = slot();
  assert.equal(view.resettingDraft, false);
  assert.equal(view.input.value(), "");
  assert.equal(findKind(settled, "textarea")[0].inputState, view.input);
  assert.equal(settled.styles.h[0], first.styles.h[0]);
  assert.deepEqual(cue(first).styles, cue(settled).styles);
});

test("compact folders preserve branch points, file siblings, and fold paths", () => {
  const files = [
    { path: "deep/a/b/c/d/f/report.md" },
    { path: "deep/a/b/guide.md" },
    { path: "deep/a/b/extra/note.md" },
  ];
  const tree = closed => fileTree(files, new Set(closed)).map(row =>
    row.kind === "folder" ? [row.name, row.path, row.depth] : [row.file.path, row.depth]);
  assert.deepEqual(tree(), [
    ["deep/a/b", "deep/a/b", 0],
    ["c/d/f", "deep/a/b/c/d/f", 1],
    ["deep/a/b/c/d/f/report.md", 2],
    ["extra", "deep/a/b/extra", 1],
    ["deep/a/b/extra/note.md", 2],
    ["deep/a/b/guide.md", 1],
  ]);
  assert.deepEqual(tree(["deep/a"]), [["deep/a", "deep/a", 0]]);
  assert.ok(!tree(["deep/a/b/c/d/f"]).some(([name]) => name.endsWith("report.md")));
});

test("the collapsed embedded Changes list uses only the visible group headers", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const view = makeView(env, mods, {
    root: "/repo", embedded: true, files: [{ path: "staged.txt", staged: true }, { path: "unstaged.txt", unstaged: true }],
    collapsed: new Set(["staged", "unstaged"]),
    renderCommitBox: () => makeElement("commit-controls"),
  });
  const body = view.renderChanges(view.workingGroups(), true);
  const headers = findById(body, "changes-list-content");
  assert.equal(headers.childrenList.length, 2);
  assert.ok(findById(headers, "group-staged"));
  assert.ok(findById(headers, "group-unstaged"));
  assert.ok(!findById(body, "changes-list"));
  assert.ok(!headers.styles.pb);
});

test("Source Control Changes leaves 2 pt between 24 pt pills in both list modes", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const files = ["src/a.txt", "src/b.txt"].map(path => ({ path, unstaged: true, unstagedStats: { add: 1, del: 0 } }));
  for (const style of ["flat", "tree"]) {
    const view = makeView(env, mods, { root: "/repo", embedded: true, view: style });
    const group = makeElement("group");
    view.addSourceGroup(group, "unstaged", "Changes", files);
    const rows = group.childrenList.at(-1).childrenList;
    assert.equal(rows.length, style === "flat" ? 2 : 3);
    for (const wrapper of rows) {
      const [row] = wrapper.childrenList;
      const [fill] = row.childrenList;
      assert.deepEqual([wrapper.styles.h, row.styles.h, row.styles.py, fill.styles.top, fill.styles.bottom],
        [[26], [26], [1], [1], [1]]);
      assert.deepEqual([row.styles.rounded, fill.styles.rounded], [[12], [12]]);
      assert.ok(fill.styles.hover);
      if (style === "tree") {
        const guide = row.childrenList[1];
        assert.deepEqual(guide.styles.bottom, [0]);
        if (row.elementId.startsWith("folder-")) assert.deepEqual(guide.styles.h, [8]);
        else assert.deepEqual(guide.styles.top, [0]);
      }
    }
  }
});

test("an embedded Changes row crossfades stats for hover actions in the same slot", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { CROSSFADE_MS } = await mods.loadInspectorHelpers();
  const start = motionTimers(cx);
  const view = makeView(env, mods, {
    root: "/repo", embedded: true, view: "tree", actionContext: () => ({ root: "/repo" }),
  });
  const path = "deep/a/b/c/d/e/f/very-long-filename.md";
  const file = { path, unstagedStats: { add: 1234, del: 765 }, unstagedStatus: "M" };
  const render = () => view.fileRow(file, "unstaged", 7);
  const rest = render(), slot = row => findById(row, `file-status-unstaged:${path}`);
  assert.deepEqual(strings(slot(rest)), ["+1234", "−765", "M"]);
  assert.deepEqual(rest.styles.pl, [40]);
  rest.handlers.on_hover(true, cx);
  const seeding = render();
  assert.deepEqual(slot(seeding).styles, slot(rest).styles);
  assert.deepEqual(seeding.childrenList.at(-2).styles, rest.childrenList.at(-2).styles);
  assert.ok(findById(slot(seeding), `file-status-fade-unstaged:${path}-live`));
  assert.ok(findById(slot(seeding), `file-status-fade-unstaged:${path}-previous`));
  findAll(slot(seeding), e => String(e.elementId).startsWith(`file-status-fade-unstaged:${path}-fade-`))[0]
    .handlers.on_size_change({}, cx);
  start(0);
  start(CROSSFADE_MS);
  const hovered = render();
  assert.deepEqual(strings(slot(hovered)), []);
  assert.ok(findById(slot(hovered), `stage-${path}`));
  assert.ok(findById(slot(hovered), `discard-${path}`));
  hovered.handlers.on_hover(false, cx);
  const fadingOut = render();
  const outgoing = findById(slot(fadingOut), `file-status-fade-unstaged:${path}-previous`);
  for (const action of ["stage", "discard"]) {
    const live = findById(slot(hovered), `${action}-${path}`), ghost = findById(outgoing, `${action}-${path}`);
    assert.ok(live.handlers.on_click);
    assert.deepEqual(ghost.styles.size, live.styles.size);
    assert.deepEqual(ghost.styles.text_color, live.styles.text_color);
    assert.ok(!ghost.handlers.on_click && !ghost.handlers.on_mouse_down && !ghost.styles.role && !ghost.styles.tooltip);
  }
  findAll(slot(fadingOut), e => String(e.elementId).startsWith(`file-status-fade-unstaged:${path}-fade-`))[0]
    .handlers.on_size_change({}, cx);
  start(0);
  const beforeSettle = cx.notifies;
  start(CROSSFADE_MS);
  assert.equal(cx.notifies, beforeSettle);
  assert.deepEqual(strings(slot(render())), ["+1234", "−765", "M"]);
});

test("Git binds and reuses the registered diff pane without renaming a split tab or hiding it behind a zoomed sibling", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const { bindDiffTab, openDiff, diffRegistry, sourceControlMod } = await mods.loadPreview();
  const source = { cwd: "/repo" };
  const space = { id: "s", active: true, tabs: [{ id: "original" }] };
  env.spaces = [space];
  openDiff(space, source, { path: "first.txt" });
  assert.equal(env.commands.shift()[0], "tab.new");
  const tab = { id: "mixed", active: true, name: "Keep Agent Split" };
  space.tabs.push(tab);
  const diff = { tab: tab.id, pane: "preview", mod: sourceControlMod };
  const agent = { tab: tab.id, pane: "agent", terminal: "reporter", focused: true };
  env.panes = [{ pane: "outside", tab: "original", zoomed: true }, agent, diff];
  bindDiffTab(space.id);
  assert.deepEqual(env.commands, []);
  const view = makeView(env, mods, { diffSpace: space.id, head: () => ({ title: "first.txt" }) });
  assert.equal(view.diffTab(), tab.id);
  assert.equal(view.diffPaneCount(), 2);
  view.publishHead();
  assert.deepEqual(env.sharedStore["echo.pane-heads"].preview, { title: "first.txt" });
  for (const zoom of [null, agent, diff]) {
    agent.zoomed = zoom === agent;
    diff.zoomed = zoom === diff;
    const selection = { path: "dir/" + (zoom?.pane ?? "sample") + ".md" };
    openDiff(space, source, selection);
    const entry = env.sharedStore[diffRegistry].s;
    assert.equal(entry.pane, diff.pane);
    assert.equal(entry.selection, selection);
    assert.deepEqual(JSON.parse(JSON.stringify(env.commands.splice(0))), [
      ...(zoom === agent ? [["pane.zoom", { pane: "agent" }]] : []),
      ["tab.select", { id: "mixed" }], ["pane.focus", { pane: "preview" }],
    ]);
  }
  env.panes = [diff];
  env.sharedStore[diffRegistry].s = { before: ["original"], selection: { path: "dir/alone.js" } };
  bindDiffTab(space.id);
  assert.deepEqual(JSON.parse(JSON.stringify(env.commands)), [["tab.rename", { id: "mixed", name: "alone.js" }]]);
});

test("Git binds and renames a single-pane diff even with unrelated panes in another tab", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const { bindDiffTab, diffRegistry, sourceControlMod } = await mods.loadPreview();
  env.spaces = [{ id: "s", active: true, tabs: [{ id: "other" }, { id: "diff", active: true }] }];
  env.panes = [{ tab: "other", pane: "shell" }, { tab: "diff", pane: "preview", mod: sourceControlMod }];
  env.sharedStore[diffRegistry] = { s: { before: ["other"], selection: { path: "dir/alone.js" } } };
  env.commands = [];
  bindDiffTab("s");
  assert.equal(env.sharedStore[diffRegistry].s.pane, "preview");
  assert.deepEqual(JSON.parse(JSON.stringify(env.commands)), [["tab.rename", { id: "diff", name: "alone.js" }]]);
});

test("Git picks reuse only the active space's Changes preview and read the selected revision literally", async () => {
  const env = makeEnv(), mods = await loadModules(env), open = await mods.loadGraphAction();
  env.spaces = [{ id: "remote/s", active: true, tabs: [{ id: "remote/origin" }] }, { id: "other", tabs: [{ id: "other-tab" }] }];
  env.panes = [{ tab: "other-tab", mod: "echo-git" }];
  const folder = { cwd: "/repos", on: "remote" }, root = "/repos/project";
  const commit = { hash: "a".repeat(40), subject: "An older change", parents: [] };
  const file = { path: "locale/[original].txt", status: "M", add: 1, del: 1 };
  open(root, "remote", folder, commit, file);
  open(root, "remote", folder, commit, { ...file, path: "second.txt" });
  assert.deepEqual(env.commands.map(([name]) => name), ["tab.new"]);
  const spec = env.commands[0][1];
  assert.equal(spec.space, "remote/s");
  assert.equal(spec.props.source.on, "remote");
  const published = () => env.sharedStore["echo-git.diff-tabs"]["remote/s"].selection;
  assert.equal(published().path, "second.txt", "a pending preview accepts the latest pick");
  env.spaces[0].tabs.push({ id: "remote/preview" });
  env.panes.push({ pane: "remote/diff", tab: "remote/preview", mod: spec.mod });
  env.sharedStore["echo-git.diff-tabs"]["remote/s"].tab = "remote/preview";
  env.sharedStore["echo-git.diff-tabs"]["remote/s"].pane = "remote/diff";
  open(root, "remote", folder, commit, file);
  assert.deepEqual(env.commands.slice(-2).map(([n, a]) => [n, a.id]), [["tab.rename", "remote/preview"], ["tab.select", "remote/preview"]]);
  const v = makeView(env, mods, { diffSpace: spec.space, context: published().context, root: null });
  v.syncSelection(makeCx(env));
  await v.readDiffLines(v.diffFile(), v.path, root, "remote");
  const call = env.execs.at(-1);
  assert.ok(call.args.includes("--literal-pathspecs") && call.args.includes("--diff-merges=first-parent"));
  assert.ok(call.args.includes(commit.hash) && !call.args.includes("HEAD"));
  assert.deepEqual(call.args.slice(-2), ["--", file.path]);
  assert.equal(call.opts.cwd, root);
  assert.equal(call.opts.on, "remote");
  open(root, "remote", folder, { uncommitted: true, parents: [commit.hash] }, { ...file, untracked: true });
  v.syncSelection(makeCx(env));
  assert.equal(v.scope, "worktree");
  assert.ok(v.diffFile().fresh, "an untracked file is not read with git show");
});

test("split scrolling: wheel handler lives on a plain wrapper, moves both columns", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const { view, rendered, wrapper, vlist } = splitSurface(env, mods);

  assert.ok(wrapper, "expected a plain wrapper with id diff-split-x");
  assert.equal(wrapper.kind, "div");
  assert.equal(typeof wrapper.handlers.on_scroll_wheel, "function");
  assert.ok(wrapper.childrenList.includes(vlist), "wrapper holds the virtual list");
  assert.equal(vlist.styles.overflow_x_hidden?.length, 0, "list must be overflow_x_hidden");
  assert.equal(
    vlist.handlers.on_scroll_wheel,
    undefined,
    "virtual lists do not wire pointer handlers",
  );

  const cx = makeCx(env);
  wheel(wrapper, { delta: { x: -120, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 120);
  assert.equal(cx.stopped, 1);
  assert.equal(cx.notifies, 1);

  const rows = vlist.vlistRender({ start: 0, end: vlist.vlistCount });
  const pair = rows[1];
  const [left, right] = pair.childrenList;
  for (const [side, line, sign, color] of [
    [left, "7", "-", env.theme.ansi1],
    [right, "7", "+", env.theme.ansi2],
  ]) {
    const gutter = side.childrenList[0];
    assert.equal(gutter.styles.ml, undefined, "gutter must not shift");
    assert.equal(gutter.childrenList[0], line, "line number stays put");
    assert.equal(side.childrenList[1].childrenList[0], sign);
    assert.equal(side.childrenList[1].styles.text_color?.[0], color);
    assert.deepEqual(codeContainer(side).styles.ml, [-120]);
    assert.ok(codeContainer(side).styles.whitespace_nowrap);
  }
  assert.deepEqual(left.styles.bg, [`${env.theme.ansi1}26`]);
  assert.deepEqual(right.styles.bg, [`${env.theme.ansi2}26`]);
  assert.equal(findAll(rendered, (e) => e.handlers?.on_scroll_wheel).length, 1,
    "exactly one wheel handler, on the wrapper only");
});

test("split scrolling: shift wheel and delta precedence", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const { view, wrapper } = splitSurface(env, mods);
  const cx = makeCx(env);

  wheel(wrapper, { delta: { x: 0, y: -40 }, modifiers: { shift: true } }, cx);
  assert.equal(view.splitOffset, 40);

  wheel(wrapper, { delta: { x: -120, y: -40 }, modifiers: { shift: true } }, cx);
  assert.equal(view.splitOffset, 160, "delta.x wins when both are present");
  assert.equal(cx.stopped, 2);
  assert.equal(cx.notifies, 2);
});

test("split scrolling: ordinary vertical wheel stays with the native list", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const { view, wrapper } = splitSurface(env, mods);
  const cx = makeCx(env);

  wheel(wrapper, { delta: { x: 0, y: -40 }, modifiers: { shift: false } }, cx);
  wheel(wrapper, { delta: { x: 0, y: -40 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 0);
  assert.equal(cx.stopped, 0);
  assert.equal(cx.notifies, 0);
});

test("split scrolling: clamps to the range and stays quiet at the edges", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const { view, wrapper } = splitSurface(env, mods);
  const cx = makeCx(env);

  wheel(wrapper, { delta: { x: -1000, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 840, "width 1000 leaves 840 of travel");
  assert.equal(cx.notifies, 1);
  wheel(wrapper, { delta: { x: -10, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 840, "cannot pass the far edge");
  assert.equal(cx.notifies, 1, "boundary gestures do not notify");

  wheel(wrapper, { delta: { x: 200, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 640);
  wheel(wrapper, { delta: { x: 2000, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 0, "offset never goes negative");
  wheel(wrapper, { delta: { x: 5, y: 0 }, modifiers: {} }, cx);
  assert.equal(view.splitOffset, 0);
  assert.equal(cx.notifies, 3, "three moving gestures, three repaints");

  wheel(wrapper, { delta: { x: 0, y: 0 }, modifiers: {} }, cx);
  assert.equal(cx.stopped, 5, "zero delta does not stop propagation");
  assert.equal(cx.notifies, 3);

  const narrow = splitSurface(env, mods, { width: undefined });
  const cx2 = makeCx(env);
  wheel(narrow.wrapper, { delta: { x: -500, y: 0 }, modifiers: {} }, cx2);
  assert.equal(narrow.view.splitOffset, 140, "width fallback leaves 140 of travel");
  wheel(narrow.wrapper, { delta: { x: 500, y: 0 }, modifiers: {} }, cx2);
  assert.equal(narrow.view.splitOffset, 0);
  assert.ok(narrow.view.splitOffset >= 0);
});

test("inline mode gives wide rows and both scrollbar axes to one native owner", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = diffView(env, mods);

  const rendered = view.renderDiffRows(false);
  assert.equal(findAll(rendered, e => e.styles?.overflow_x_scrollbar || e.styles?.overflow_x_scroll).length, 0);
  assert.equal(findById(rendered, "diff-split-x"), null);
  const vlist = findKind(rendered, "virtual-list")[0];
  assert.equal(vlist.handlers.on_scroll_wheel, undefined);
  const expectedId = vlist.elementId;
  const [bar] = findKind(rendered, "scrollbar");
  assert.equal(bar.barId, expectedId);
  assert.equal(bar.axes, "both");

  view.splitOffset = 90;
  const again = view.renderDiffRows(false);
  assert.equal(
    findKind(again, "virtual-list")[0].elementId,
    expectedId,
    "stable list id keeps vertical scroll position",
  );
  assert.equal(vlist.elementId, expectedId);

  const rows = vlist.vlistRender({ start: 0, end: vlist.vlistCount });
  const removed = rows[1];
  const added = rows[2];
  assert.deepEqual(removed.styles.bg, [`${env.theme.ansi1}26`]);
  assert.deepEqual(added.styles.bg, [`${env.theme.ansi2}26`]);
  assert.equal(removed.childrenList[0].childrenList[0], "7");
  assert.equal(added.childrenList[1].childrenList[0], "7");
  assert.ok(rows.every(row => row.styles.min_w?.[0] === 1000));
  view.commitRef = { hash: "other" };
  assert.notEqual(findKind(view.renderDiffRows(false), "virtual-list")[0].elementId, expectedId);
});


const gitCalls = (env, name) =>
  env.execs.filter((e) => e.bin === "git" && commandArgs(e.args)[0] === name);
const historyText = (view) => strings(view.renderHistory());
const logRecord = (hash, short, author, subject) =>
  [hash, short, author, `${author.toLowerCase()}@ex.dev`, 1733000000, subject, ""].join("\0") +
  "\n\x1e\n";

test("history: a failed rev-parse reports not a repository", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods);
  const cx = makeCx(env);
  const gate = defer(env, ["rev-parse", "--show-toplevel"]);

  view.refresh(cx);
  await flush();
  assert.equal(view.loading, true);
  assert.ok(historyText(view).includes("Loading history…"));

  gate.resolve({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
  await flush();
  assert.equal(view.loading, false);
  assert.equal(view.root, null);
  assert.equal(view.error, "Not a Git repository");
  const shown = historyText(view);
  assert.ok(shown.includes("Not a Git repository"));
  assert.ok(!shown.includes("Loading history…"));
  assert.equal(gitCalls(env, "log").length, 0, "no history read outside a repository");
});

test("history: no location reports no repository selected", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods, { source: { cwd: null, on: null } });
  const cx = makeCx(env);

  view.refresh(cx);
  await flush();
  assert.equal(view.loading, false);
  const shown = historyText(view);
  assert.ok(shown.includes("No Git repository selected"));
  assert.ok(!shown.includes("Loading history…"));
  assert.ok(strings(view.renderChanges()).includes("No Git repository selected"));
});

test("a translated Git process still gives Changes and Commits the English non-repository state", async (t) => {
  const env = makeEnv(), mods = await loadModules(env);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lg-not-a-repo-"));
  t.after(() => fs.rmdirSync(folder));
  const view = makeView(env, mods, { source: { cwd: folder, on: null } });
  route(env, ["rev-parse", "--show-toplevel"], (bin, args, { cwd }) => {
    const r = spawnSync(bin, Array.from(args), { cwd, encoding: "utf8",
      env: { ...process.env, LC_ALL: "zh_TW.UTF-8", LANGUAGE: "zh_TW", GIT_CEILING_DIRECTORIES: path.dirname(folder) } });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  });
  view.refresh(makeCx(env));
  await Promise.all(env.tasks);
  for (const tab of ["changes", "commit"]) {
    view.tab = tab;
    const panel = view.render();
    const empty = findById(panel, "changes-no-repository");
    assert.ok(empty && findKind(empty, "svg").length === 1);
    assert.deepEqual(strings(empty), ["Not a Git repository"]);
    assert.equal(findKind(panel, "scrollbar").length, 0);
  }
});

test("Changes never carries 792 into an unrelated folder, or accepts a superseded A-B-A read", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const view = makeView(env, mods, { tab: "changes" });
  validRepo(env);
  route(env, ["status"], () => ok(Array.from({ length: 792 }, (_, i) => `?? f${i}\0`).join("")));
  view.refresh(cx);
  await flush();
  assert.equal(view.total, 792);
  const old = defer(env, ["rev-parse", "--show-toplevel"]);
  view.refresh(cx);
  await flush();
  view.source = { cwd: "/outside", on: null };
  assert.ok(!strings(view.render()).includes("792"), "even the pre-poll frame hides the old badge");
  route(env, ["rev-parse", "--show-toplevel"], () => fail("fatal: not a git repository"));
  view.refresh(cx);
  await flush();
  assert.equal(view.total, 0);
  assert.equal(view.allFiles.length, 0);
  assert.equal(view.branch, null);
  assert.ok(strings(view.render()).includes("Not a Git repository"));
  view.source = { cwd: "/repo", on: null };
  validRepo(env);
  route(env, ["status"], () => ok("M  another.txt\0"));
  view.refresh(cx);
  await flush();
  old.resolve(fail("fatal: not a git repository"));
  await flush();
  assert.equal(view.total, 1);
  assert.equal(view.error, null);
  route(env, ["rev-parse", "--show-toplevel"], () => fail("fatal: permission denied"));
  view.refresh(cx);
  await flush();
  assert.equal(view.total, 0, "a failed probe at the same folder also retires the old status");
  assert.equal(view.stagedCount, 0);
  assert.match(view.error, /permission denied/);
});

test("large change groups keep all paths accessible with bounded row construction", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const files = Array.from({ length: 792 }, (_, i) => ({ path: `f${i}` }));
  for (const style of ["flat", "tree"]) {
    const view = makeView(env, mods, { view: style, fileRow: file => file.path });
    const drawn = [];
    for (let i = 0; i < 20; i++) {
      const rows = makeElement("div");
      view.addRows(rows, "unstaged", files);
      const page = rows.childrenList.filter(s => typeof s === "string");
      assert.ok(page.length <= 40);
      drawn.push(...page);
      const next = findById(rows, "next-unstaged");
      if (i < 19) next.handlers.on_click({}, { stop_propagation() {}, notify() {} });
      else assert.equal(next, null);
    }
    assert.deepEqual(drawn, files.map(f => f.path));
  }
});

test("history: a repository without HEAD has no commits yet", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods);
  const cx = makeCx(env);
  validRepo(env, { head: false });

  view.refresh(cx);
  await flush();
  assert.equal(view.loading, false);
  assert.equal(view.root, "/repo");
  assert.equal(view.hasHead, false);
  const shown = historyText(view);
  assert.ok(shown.includes("No commits yet"));
  assert.ok(!shown.includes("Loading history…"));
  assert.equal(gitCalls(env, "log").length, 0);
});

test("history: a pending log shows loading, then commits", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods);
  const cx = makeCx(env);
  validRepo(env);
  const log = defer(env, ["log"]);

  view.refresh(cx);
  await flush();
  assert.equal(view.loading, false);
  assert.equal(view.commitsLoading, true);
  assert.ok(historyText(view).includes("Loading history…"));

  log.resolve(ok(logRecord("b".repeat(40), "b1c2d3e", "Ada", "First commit")));
  await flush();
  assert.equal(view.commitsLoading, false);
  const shown = historyText(view);
  assert.ok(shown.includes("First commit"));
  assert.ok(!shown.includes("Loading history…"));
});

test("history: read failures surface their error instead of loading", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods);
  const cx = makeCx(env);
  route(env, ["rev-parse"], () => {
    throw new Error("Machine unavailable");
  });

  view.refresh(cx);
  await flush();
  assert.equal(view.loading, false);
  const shown = historyText(view);
  assert.ok(shown.includes("Machine unavailable"));
  assert.ok(!shown.includes("Loading history…"));

  const other = makeView(env, mods, {
    root: "/repo",
    hasHead: true,
    commits: [],
    commitsError: "Cannot read history",
    context: JSON.stringify({ cwd: "/repo", on: null }),
  });
  const otherShown = historyText(other);
  assert.ok(otherShown.includes("Cannot read history"));
  assert.ok(!otherShown.includes("Loading history…"));
});

test("history: moving between repositories clears and reloads commits", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const view = makeView(env, mods);
  const cx = makeCx(env);
  validRepo(env);
  route(env, ["log"], () => ok(logRecord("c".repeat(40), "c1c2c3c", "Bea", "Alpha commit")));

  view.refresh(cx);
  await flush();
  assert.ok(historyText(view).includes("Alpha commit"));
  const tokens = [view.commitsToken, view.commitToken];

  view.source = { cwd: "/other", on: null };
  route(env, ["rev-parse", "--show-toplevel"], () => ({
    code: 128,
    stdout: "",
    stderr: "fatal: not a git repository",
  }));
  view.refresh(cx);
  await flush();
  assert.equal(view.loading, false);
  assert.equal(view.root, null);
  assert.equal(view.commits.length, 0);
  assert.ok(view.commitsToken > tokens[0] && view.commitToken > tokens[1]);
  let shown = historyText(view);
  assert.ok(shown.includes("Not a Git repository"));
  assert.ok(!shown.includes("Alpha commit"));
  assert.ok(!shown.includes("Loading history…"));

  view.source = { cwd: "/repo", on: null };
  route(env, ["rev-parse", "--show-toplevel"], () => ok("/repo\n"));
  const before = gitCalls(env, "log").length;
  view.refresh(cx);
  await flush();
  shown = historyText(view);
  assert.ok(gitCalls(env, "log").length > before, "history reloads on return");
  assert.ok(shown.includes("Alpha commit"));
  assert.ok(!shown.includes("Not a Git repository"));
});

test("each Changes viewport immediately mounts and unmounts its own scrollbar", async () => {
  const env = makeEnv();
  const mods = await loadModules(env);
  const cx = { notify() {} };
  const stub = () => makeElement("div");
  for (const [name, over, ownerId] of [
    ["working changes", { tab: "changes", selectedCommit: null }, "changes-list"],
    ["history", { tab: "commit", selectedCommit: null }, "commit-list"],
    ["commit details", { tab: "commit", selectedCommit: { hash: "abc123" } }, "commit-scroll"],
  ]) {
    const view = makeView(env, mods, {
      hoverScrollbars: true,
      root: "/repo",
      context: JSON.stringify({ cwd: "/repo", on: null }),
      files: [],
      total: 0,
      commits: [],
      commitsDone: true,
      renderHeader: stub,
      renderCommitBox: stub,
      renderCommitTopRow: stub,
      renderCommitAbout: stub,
      renderCommitChanges: stub,
      ...over,
    });
    const el = view.render(cx);
    const owner = findById(el, ownerId);
    assert.ok(owner, `${name}: ${ownerId} stays mounted`);
    assert.ok(owner.styles.overflow_y_scroll, `${name}: owner uses plain scroll when opted in`);
    assert.equal(owner.styles.overflow_y_scrollbar, undefined, `${name}: no automatic bar when opted in`);
    assert.equal(el.handlers.on_hover, undefined);
    const hover = findById(el, `${ownerId}-viewport`).handlers.on_hover;
    let notifies = 0;
    const context = { notify() { notifies++; } };
    assert.equal(findKind(el, "scrollbar").length, 0);
    hover(true, context);
    hover(true, context);
    const bars = findKind(view.render(cx), "scrollbar");
    assert.deepEqual(bars.map(bar => [bar.barId, ...bar.styles.mode]), [[ownerId, "always"]]);
    hover(false, context);
    hover(false, context);
    assert.equal(findKind(view.render(cx), "scrollbar").length, 0);
    assert.equal(notifies, 2);
  }

  const view = makeView(env, mods, {
    tab: "changes",
    root: "/repo",
    context: JSON.stringify({ cwd: "/repo", on: null }),
    files: [],
    total: 0,
    renderHeader: stub,
    renderCommitBox: stub,
  });
  const el = view.render(cx);
  const owner = findById(el, "changes-list");
  assert.ok(owner.styles.overflow_y_scrollbar, "default policy keeps the automatic bar");
  assert.equal(findKind(el, "scrollbar").length, 0, "no manual overlay without opt-in");
});

function scrollbarHistory() {
  const hashes = Array.from({ length: 36 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
  return hashes.map((hash, i) => ({
    hash, parents: hashes.slice(i + 1, i + 2), refs: [],
    author: "Fixture", email: "fixture@example.invalid", time: 1700000000 - i,
    subject: `Fixture commit ${i + 1}`,
  }));
}

test("Source Control scopes native hover bars to the mounted Changes and Graph viewports", async () => {
  const env = makeEnv(), cx = makeCx(env), { loadSourceControl } = await loadModules(env);
  env.checking = true;
  env.props = { hoverScrollbars: true, glassInspector: true };
  env.layout = { type: "column", children: [{ id: "inspector-body", type: "stack", active: "source-control" }] };
  env.spaces = [{ id: "fixture", active: true, folder: "/repo", tabs: [] }];
  const SourceControl = await loadSourceControl();
  const source = new SourceControl();
  source.init(cx);
  Object.assign(source, { context: source.key(), sourceSpace: "fixture", height: 550 });
  const base = scrollbarHistory();
  const files = Array.from({ length: 36 }, (_, i) => ({
    path: `change-${i + 1}.txt`, status: "M", unstaged: true, unstagedStatus: "M",
    unstagedStats: { add: 1, del: 0 },
  }));
  source.adoptSource({
    working: { root: "/repo", on: null, branch: "main", hasHead: true, files },
    graph: { root: "/repo", cwd: "/repo", current: "main", head: base[0].hash, base, limit: 300 },
  }, { limit: 300 }, cx);

  const render = () => source.render(cx);
  const bars = () => findKind(render(), "scrollbar").map(bar => bar.barId);
  const initial = render();
  const changeRows = findAll(findById(initial, "changes-list"), el => el.elementId?.startsWith("file-status-unstaged:"));
  assert.ok(changeRows.length * 26 > findById(initial, "sc-changes-section").styles.h[0]);
  const history = findById(initial, source.listId);
  assert.equal(history.vlistSizes.at(-1), 2);
  assert.deepEqual(findById(initial, "graph-list-viewport").styles.pb, [10]);
  assert.ok(history.vlistSizes.reduce((total, height) => total + height, 0)
    > findById(initial, "sc-graph-body-content").styles.h[0]);
  for (const id of ["commit-box", "sc-header", "changes"])
    assert.equal(findById(initial, id).handlers.on_hover, undefined, id);
  const hover = (id, value) => findById(render(), id).handlers.on_hover(value, cx);
  assert.deepEqual(bars(), []);
  hover("changes-list-viewport", true);
  assert.deepEqual(bars(), ["changes-list"]);
  hover("changes-list-viewport", false);
  const before = cx.notifies;
  hover("graph-list-viewport", true);
  hover("graph-list-viewport", true);
  const [bar] = findKind(render(), "scrollbar");
  assert.deepEqual([bar.barId, ...bar.styles.mode], [source.listId, "always"]);
  assert.deepEqual(bar.styles.top, [6]);
  assert.deepEqual(bar.styles.bottom, [10]);
  assert.deepEqual(bar.styles.right, [2]);
  assert.deepEqual(bar.styles.rounded_full, []);
  assert.deepEqual(bar.styles.viewport_from_layout, []);
  hover("graph-list-viewport", false);
  hover("graph-list-viewport", false);
  assert.equal(cx.notifies, before + 2);
  assert.deepEqual(bars(), []);
  const complete = motionTimers(cx);
  const toggle = id => findById(render(), id).handlers.on_click({}, cx);
  toggle("sc-graph-toggle");
  assert.equal(findById(render(), "sc-graph-body-content").styles.opacity[0], 0);
  findById(render(), `sc-graph-body-phase-${source.graphDisclosure.serial}`).handlers.on_size_change({}, cx);
  complete(0);
  complete(140);
  assert.deepEqual(bars(), []);
  toggle("sc-graph-toggle");
  assert.deepEqual(bars(), []);

  assert.ok(findById(render(), "group-unstaged"), "file disclosure remains available alongside the native bar");
});

test("Source Control repaints measured sections only when their visible height changes", async () => {
  const env = makeEnv(), cx = makeCx(env);
  const { loadSourceControl } = await loadModules(env);
  const SourceControl = await loadSourceControl();
  const source = Object.assign(new SourceControl(), { split: null, changes: {}, openSections: { graph: true },
    repositoryMeasurements: new Map(), availableHeight: () => 400 });
  source.measureRepository("repo", []);
  const update = size => source.changes.measureChanges("list", size, cx);
  const before = cx.notifies;
  update(300);
  update(310);
  assert.equal(cx.notifies, before + 1, "the second measurement still exceeds the cap");
  source.openSections.graph = false;
  update(10);
  assert.equal(cx.notifies, before + 1, "the section already fills the available height");
  source.openSections.graph = true;
  source.collapsedGroupCount = 2;
  source.changes.measureChanges("commit", 90, cx);
  assert.equal(cx.notifies, before + 2, "the commit box also sizes a collapsed section");
});

test("Changes reuses the tree projection until its files or its own closed folders change", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const files = [{ path: "dir/file.txt", unstaged: true }];
  const view = makeView(env, mods, { files, view: "tree" });
  const project = () => view.groupRows("unstaged", view.workingGroups()[0].files);
  const first = project();
  view.closed.add("staged:dir");
  assert.equal(project(), first);
  view.closed.add("unstaged:dir");
  const closed = project();
  assert.notEqual(closed, first);
  assert.equal(closed.length, first.length - 1);
  view.files = files.slice();
  assert.notEqual(project(), closed);
  view.view = "flat";
  assert.equal(project(), view.workingGroups()[0].files);
});

test("Changes snapshots theme and selection and suppresses action hover during wheel scrolling", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const view = makeView(env, mods, { root: "/repo", embedded: true, view: "tree", renderCommitBox: () => makeElement("div") });
  let themeReads = 0, selectionReads = 0;
  const t = env.theme;
  Object.defineProperty(env, "theme", { get() { themeReads++; return t; } });
  Object.defineProperty(env.sharedStore, "echo-git.selection", { get() {
    selectionReads++;
    return { context: view.context, path: "src/file-0.txt", scope: "unstaged" };
  } });
  const files = Array.from({ length: 32 }, (_, i) => ({
    path: `src/file-${i}.txt`, status: "M", unstagedStatus: "M", unstagedStats: { add: 2, del: 1 },
  }));
  const groups = [{ scope: "unstaged", label: "Changes", files }, {
    scope: "staged", label: "Staged Changes",
    files: [{ path: "staged.txt", stagedStatus: "A", stagedStats: { add: 1, del: 0 } }],
  }];
  const frame = view.renderChanges(groups);
  assert.equal(themeReads, 1);
  assert.equal(selectionReads, 1);
  const first = findById(frame, "file-unstaged-src/file-0.txt");
  const second = findById(frame, "file-unstaged-src/file-1.txt");
  assert.deepEqual(first.childrenList[0].styles.bg, [t.selected]);
  Object.assign(view.listEdges.get("changes-list"), { viewport: 50, content: 300, offset: 20 });

  first.handlers.on_hover(true, cx);
  first.handlers.on_hover(true, cx);
  assert.equal(cx.notifies, 1);
  const wheel = findById(frame, "changes-list").handlers.on_scroll_wheel;
  wheel({ delta: { y: -4 } }, cx);
  assert.equal(view.actionHover, null);
  assert.equal(cx.notifies, 2);
  for (let i = 0; i < 8; i++) {
    wheel({ delta: { y: -4 } }, cx);
    second.handlers.on_hover(true, cx);
    second.handlers.on_hover(false, cx);
  }
  assert.equal(cx.notifies, 2);
  view.listEdges.get("changes-list").lastWheelAt -= 160;
  second.handlers.on_hover(true, cx);
  assert.equal(view.actionHover, "unstaged:src/file-1.txt");
  assert.equal(cx.notifies, 3);
  assert.equal(selectionReads, 1);
});

test("standalone Graph gives the history, details, and picker their own native hover bars", async () => {
  const env = makeEnv(), cx = makeCx(env), { loadGraph } = await loadModules(env);
  env.checking = true;
  env.props = { hoverScrollbars: true };
  const Graph = await loadGraph();
  const graph = new Graph();
  graph.refresh = () => {};
  graph.init(cx);
  graph.context = graph.key();
  graph.base = scrollbarHistory();
  graph.build();
  graph.selected = graph.base[0].hash;
  graph.details = { message: "Fixture details", more: 0,
    files: Array.from({ length: 24 }, (_, i) => ({ path: `detail-${i + 1}.txt`, status: "M", add: 1, del: 1 })),
  };
  graph.workspace = { repos: [] };
  graph.opened = "/repo";
  graph.picking = true;

  const detailsId = `${graph.listId}-details`, pickerId = `${graph.listId}-picker`;
  const bars = () => findKind(graph.render(cx), "scrollbar").map(bar => bar.barId);
  assert.deepEqual(findById(graph.render(cx), "graph-list-viewport").styles.pr, [18]);
  assert.deepEqual(graph.columns(env.theme, graph.graphWidth()).styles.pr, [26]);
  assert.deepEqual(bars(), []);
  for (const [id, viewport] of [[pickerId, pickerId + "-viewport"], [graph.listId, "graph-list-viewport"],
    [detailsId, detailsId + "-viewport"]]) {
    const before = cx.notifies;
    const hover = findById(graph.render(cx), viewport).handlers.on_hover;
    hover(true, cx);
    hover(true, cx);
    assert.deepEqual(bars(), [id]);
    assert.deepEqual(findKind(graph.render(cx), "scrollbar")[0].styles.mode, ["always"]);
    hover(false, cx);
    hover(false, cx);
    assert.deepEqual(bars(), []);
    assert.equal(cx.notifies, before + 2);
  }
});


test("Sync fetches before choosing the tracked fast-forward or push, and stops on errors", async () => {
  const hash = "f".repeat(40);
  const ctx = { root: "/fixture", on: null, current: "local", head: hash, remotes: ["origin"] };
  const action = { type: "sync", upstream: "origin/main" };
  for (const { ahead, behind, push, pull, blocked } of [
    { ahead: 0, behind: 1, pull: true },
    { ahead: 1, behind: 0, push: true },
    { ahead: 1, behind: 1, pull: true, blocked: true },
  ]) {
    const calls = [];
    const result = await executeAction(action, {}, ctx, async (program, args, options) => {
      assert.equal(program, "git");
      assert.equal(options.cwd, ctx.root);
      const argv = commandArgs(args);
      calls.push(argv);
      switch (argv[0]) {
        case "rev-parse": return ok(hash);
        case "symbolic-ref": return ok(ctx.current);
        case "fetch": return ok("");
        case "status": return ok([
          `# branch.oid ${hash}`, "# branch.head local", "# branch.upstream origin/main",
          `# branch.ab +${ahead} -${behind}`, "",
        ].join("\0"));
        case "config": return ok(argv.at(-1).endsWith(".remote") ? "origin" : "refs/heads/main");
        case "pull": return blocked ? fail("Not possible to fast-forward.") : ok("");
        case "push": return ok("");
        default: throw Error(`Unexpected git command ${argv.join(" ")}`);
      }
    });
    assert.equal(result.ok, !blocked);
    assert.deepEqual(calls.slice(2, 4).map(args => args[0]), ["fetch", "status"]);
    assert.deepEqual(calls.filter(args => args[0] === "pull"),
      pull ? [["pull", "--ff-only", "--quiet", "--", "origin", "refs/heads/main"]] : []);
    assert.deepEqual(calls.filter(args => args[0] === "push"),
      push ? [["push", "--", "origin", "refs/heads/local:refs/heads/main"]] : []);
  }
});

test("checkout from a branch or commit menu always asks for confirmation", () => {
  const hash = "f".repeat(40);
  const commit = { hash, parents: [], subject: "Fixture commit" };
  const context = { current: "main", head: "e".repeat(40), branches: ["main", "topic"], remotes: ["origin"] };
  const targets = [
    [{ kind: "branch", name: "topic", commit }, "Checkout", "checkout"],
    [{ kind: "remote", name: "origin/topic", commit }, "Checkout", "checkout"],
    [{ kind: "remote", name: "origin/new-topic", commit }, "Checkout", "checkoutRemote"],
    [{ kind: "commit", commit }, "Checkout Commit (Detached)…", "checkoutCommit"],
  ];
  for (const [target, label, type] of targets) {
    const item = menuFor(target, context).find(item => item.action?.type === type);
    assert.equal(item.label, label);
    assert.equal(dialogFor(item.action, context).confirm, "Checkout");
  }
});

test("initialization probes the confirmed folder on its machine and rejects existing or unreadable repositories", async () => {
  const location = { root: "/scratch/new repository", on: "fixture", space: "fixture-space" };
  const action = { type: "init" };
  assert.equal(dialogFor(action, location).folder, location.root);
  for (const [probe, created] of [
    [{ code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git" }, true],
    [{ code: 0, stdout: "/scratch", stderr: "" }, false],
    [{ code: 128, stdout: "", stderr: "fatal: detected dubious ownership" }, false],
    [{ code: 127, stdout: "", stderr: "env: git: No such file or directory" }, false],
  ]) {
    const calls = [];
    const result = await executeAction(action, {}, location, async (program, args, options) => {
      calls.push({ program, args, options });
      return program === "env" ? probe : { code: 0, stdout: "", stderr: "" };
    });
    assert.equal(result.ok, created);
    assert.equal(calls[0].program, "env");
    assert.deepEqual(calls[0].args.slice(-2), ["rev-parse", "--show-toplevel"]);
    assert.ok(calls.every(call => call.options.cwd === location.root && call.options.on === location.on));
    assert.deepEqual(calls.slice(1).map(call => [call.program, call.args]), created ? [["git", ["init"]]] : []);
  }
});

function motionTimers(cx) {
  const queue = [];
  cx.timer.after = (ms, fn) => {
    const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
    queue.push(timer);
    return timer;
  };
  cx.timer.every = () => ({ cancel() {} });
  return (ms) => {
    const timer = queue.find(item => item.ms === ms && !item.cancelled);
    assert.ok(timer, `expected a ${ms} ms timer`);
    queue.splice(queue.indexOf(timer), 1);
    timer.fn(cx);
  };
}

test("RefreshRows paints static rows without motion keys and still animates changing rows", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { RefreshRows, ENTER_MS, EXIT_MS, CONTENT_FADE_MS } = await mods.loadInspectorHelpers();
  const start = motionTimers(cx), motion = new RefreshRows();
  const first = { key: "a" }, second = { key: "b" };
  const measure = (row = first) => {
    const element = motion.paint("row", row, makeElement("div"), 26);
    return [element.styles.h[0], element.styles.transition?.[1].duration];
  };
  const advance = () => {
    motion.driver("rows").handlers.on_size_change({}, cx);
    start(0);
  };

  motion.reconcile("repo", [first], "closed");
  assert.deepEqual(measure(), [26, undefined]);
  const row = makeElement("div");
  const settled = motion.paint("row", first, row, 26);
  assert.equal(settled.elementId, undefined);
  assert.deepEqual(settled.styles.overflow_hidden, []);
  assert.deepEqual(settled.childrenList, [row]);
  assert.equal(motion.paint("row", first, row), row);
  motion.reconcile("repo", [first, second], "open");
  assert.deepEqual(measure(second), [0, 0]);
  const seed = motion.paint("row", second, row, 26);
  assert.equal(seed.elementId, "row-b");
  assert.equal(seed.childrenList[0].elementId, "row-ink-b");
  assert.deepEqual(seed.childrenList[0].styles.opacity, [0]);
  advance();
  assert.deepEqual(measure(second), [26, ENTER_MS]);
  assert.deepEqual(motion.paint("row", second, row, 26).childrenList[0].styles.opacity, [1]);
  motion.reconcile("repo", [first], "closed");
  assert.equal(motion.effects.get("b").seed, false, "reverse from the current native height");
  assert.deepEqual(measure(second), [0, EXIT_MS]);
  advance();
  motion.reconcile("another repo", [first, second], "open");
  assert.deepEqual(measure(second), [26, undefined], "new scope paints settled rows");

  motion.reconcile("another repo", [first], "closed");
  assert.deepEqual(measure(second), [26, 0], "a new removal first paints at its settled height");
  advance();
  assert.deepEqual(measure(second), [0, EXIT_MS]);
  start(EXIT_MS);

  motion.reconcile("another repo", [first, second], "open");
  advance();
  start(ENTER_MS);
  motion.reconcile("another repo", [first], "open");
  advance();
  assert.deepEqual(measure(second), [26, 0], "a non-disclosure removal fades before collapsing");
  start(CONTENT_FADE_MS);
  assert.deepEqual(measure(second), [0, EXIT_MS]);
});

async function graphFixture() {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const Graph = await mods.loadGraph(), ui = await mods.loadInspectorHelpers();
  const graph = new Graph();
  Object.assign(graph, {
    inlineDetails: true, context: "repo", key: () => "repo", root: "/repo", on: null,
    handle: { focus() {} }, listId: "graph-test-rows", width: 330, graphWidth: () => 24,
    edges: new ui.ScrollEdges(), markers: new Map(), changes: { view: "tree" }, hoverScrollbars: true,
  });
  const render = () => graph.list(env.theme, "Code");
  const sizing = element => {
    const list = findById(element, graph.listId);
    return new Map(Array.from({ length: list.vlistCount }, (_, index) =>
      [list.vlistKey(index), Array.isArray(list.vlistSizes) ? list.vlistSizes[index] : list.vlistSizes]));
  };
  return { env, graph, cx, render, sizing, start: motionTimers(cx) };
}

test("inline Graph shares the Changes row insets without moving the lanes", async () => {
  const { env, graph, cx, render, sizing } = await graphFixture();
  const [commit, other] = scrollbarHistory();
  const working = { ...other, subject: "Uncommitted changes", uncommitted: true };
  Object.assign(graph, {
    width: 292, glassInspector: true, commits: [working, commit], selected: commit.hash,
    detailProgress: 1, details: { files: [{ path: "a.txt", status: "M", add: 3, del: 1 }] },
    rows: [{ lane: 0, segments: [] }, { lane: 0, segments: [] }],
  });
  const colors = [env.theme.ansi1];
  const viewport = render();
  assert.deepEqual(viewport.styles.mx, [1]);
  assert.deepEqual(viewport.styles.pr, [17], "paint stops 18 pt from the inspector edge");
  assert.equal(graph.rowTextRight(), 265, "trailing text has another 8 pt of space");
  for (const index of [0, 1]) {
    const row = graph.row(index, env.theme, colors, "Code", 24);
    const [fill, lane, subject] = row.childrenList;
    assert.deepEqual(fill.styles.left, [30]);
    assert.deepEqual(fill.styles.rounded, [13]);
    assert.deepEqual(lane.styles.w, [24]);
    assert.deepEqual(subject.styles.pl, [8]);
    assert.deepEqual(row.styles.pr, [8]);
    assert.equal(sizing(viewport).get(graph.commits[index].hash), 26);
  }
  const detail = graph.graphDetails(commit, 1, 24).find(row => row.kind === "summary");
  const [lane, card] = graph.detailRow(detail, env.theme, "Code", 24, colors).childrenList;
  assert.equal(lane.styles.w[0] + 6, 30, "the card and commit fill start at the same x");
  assert.deepEqual(card.styles.px, [8]);
  assert.deepEqual(card.childrenList[0].styles.flex_1, []);
  assert.deepEqual(strings(card), ["1 file changed", "+3", "−1"]);

  const file = graph.graphDetails(commit, 1, 24).find(row => row.kind === "file");
  graph.context = JSON.stringify({ cwd: graph.root, on: graph.on });
  graph.key = () => graph.context;
  env.spaces = [{ id: "fixture", active: true, tabs: [] }];
  const opened = [];
  env.openOverlay = overlay => { opened.push(overlay.props); };
  graph.press = { x: 245 };
  graph.clickDetail(file, cx);
  assert.equal(opened[0].mode, "open-file", "the file action follows the new trailing edge");
  graph.press = { x: 244 };
  graph.clickDetail(file, cx);
  assert.equal(env.commands.at(-1)[1].props.mode, "diff");
});

test("inline Graph balances the subject and refs and moves the ref hit area with the pill", async () => {
  const { env, graph } = await graphFixture();
  const [commit] = scrollbarHistory();
  const main = { kind: "branch", name: "main", head: true };
  const long = { ...main, name: "release/very-long-branch-name" };
  const other = { kind: "remote", name: "origin/main" };
  Object.assign(graph, { width: 292, glassInspector: true, commits: [commit],
    graphWidth: () => 117, index: new Map([[commit.hash, 0]]) });
  commit.refs = [other, main];
  const badges = graph.commitRefs(commit, 117, env.theme.ansi1, env.theme, "Code");
  assert.deepEqual([...badges].flatMap(badge => strings(badge)), ["main", "+1"]);
  const compact = graph.refLayout(commit, 117);
  assert.equal(compact.primary, 37, "the full short ref keeps its padding");
  commit.refs = [{ kind: "branch", name: "review/lane-0" }];
  const review = graph.refLayout(commit, 72);
  assert.equal(review.primary, 55, "a six-character ref prefix leaves the subject 72 pt");
  assert.equal(review.glyph, false);
  commit.refs = [other, long];
  const narrow = graph.refLayout(commit, 117);
  assert.equal(narrow.primary, 55, "the first six characters plus ellipsis and the count fit at the lane cap");
  assert.equal(narrow.glyph, false);
  graph.width = 480;
  const wide = graph.refLayout(commit, 117);
  assert.ok(wide.primary > narrow.primary);
  assert.equal(wide.glyph, true);
  graph.width = 292;
  let target;
  graph.openContext = (_commit, ref) => { target = ref; };
  graph.contextMenu(commit.hash, { local_position: { x: 117 + 6 } });
  assert.equal(target, undefined);
  graph.contextMenu(commit.hash, { local_position: { x: 117 + 6 + 8 } });
  assert.equal(target, long);
  graph.contextMenu(commit.hash, { local_position: { x: 117 + 6 + 8 + narrow.primary } });
  assert.equal(target, undefined);
});

test("Graph hover hit testing uses the zoom cached by render", async () => {
  const { env, graph, cx } = await graphFixture();
  Object.assign(graph, { hoveredScrollbars: new Set(), renderContents() {} });
  let zoomReads = 0, zoom = 2;
  Object.defineProperty(env.settings, "zoom", { get() { zoomReads++; return zoom; } });
  const commits = graph.commits = [{ hash: "one" }, { hash: "two" }];
  const rows = [{ index: 0, bottom: 26 }, { index: 1, bottom: 52 }];
  const event = { local_position: { y: 48 } };

  graph.render(cx);
  assert.equal(zoomReads, 1);
  for (let i = 0; i < 20; i++) assert.equal(graph.commitAtPointer(event, rows), commits[0]);
  graph.edges.offset = 2;
  assert.equal(graph.commitAtPointer(event, rows), commits[1]);
  assert.equal(zoomReads, 1);

  zoom = 1;
  graph.edges.offset = 0;
  graph.render(cx);
  assert.equal(graph.commitAtPointer(event, rows), commits[1]);
  assert.equal(zoomReads, 2);
});

test("Graph skips pointer hit testing during scrolling and cancels detail dwell once", async () => {
  const { graph, cx, render } = await graphFixture();
  graph.commits = scrollbarHistory();
  const frame = render();
  graph.edges.viewport = 70;
  graph.edges.offset = 20;
  let hits = 0, prefetches = 0, cancels = 0;
  graph.commitAtPointer = () => { hits++; return graph.commits[0]; };
  graph.prefetchOnHover = () => { prefetches++; };
  graph.detailHover = { timer: { cancel() { cancels++; } } };
  frame.handlers.on_mouse_move({}, cx);
  for (let i = 0; i < 8; i++) {
    frame.handlers.on_scroll_wheel({ delta: { y: -4 } }, cx);
    frame.handlers.on_mouse_move({}, cx);
  }
  assert.deepEqual([hits, prefetches, cancels], [1, 1, 1]);
  graph.edges.lastWheelAt -= 160;
  frame.handlers.on_mouse_move({}, cx);
  assert.deepEqual([hits, prefetches, cancels], [2, 2, 1]);
});

test("Graph reuses commit descriptors and invalidates on data, geometry, and disclosure changes", async () => {
  const { graph, env } = await graphFixture();
  graph.commits = scrollbarHistory().slice(0, 3);
  graph.selected = graph.commits[0].hash;
  graph.detailProgress = 1;
  graph.details = { files: Array.from({ length: 18 }, (_, i) => ({ path: `src/file-${i}.txt`, add: 1, del: 0 })) };
  graph.detailFrame = { page: 0 };
  const initial = graph.listDescriptors(24);
  assert.equal(graph.listDescriptors(24), initial);
  graph.edges.offset = 40;
  assert.equal(graph.listDescriptors(24), initial, "scrolling reuses commit signatures");

  const rebuild = (change, width = 24) => {
    const before = graph.descriptorCache.descriptors;
    change();
    const next = graph.listDescriptors(width);
    assert.notEqual(next, before);
    assert.equal(graph.listDescriptors(width), next);
    return next;
  };
  rebuild(() => { graph.detailFrame.page = 1; });
  rebuild(() => { graph.detailClosed = new Set(["src"]); });
  rebuild(() => { graph.detailClosed = new Set(["another"]); });
  rebuild(() => { graph.changes.view = "flat"; });
  rebuild(() => { graph.loading = true; graph.hasMore = true; });
  rebuild(() => { graph.markers = new Map([[graph.selected, "Outgoing"]]); });
  rebuild(() => { graph.commits = graph.commits.slice(); });
  rebuild(() => { env.settings.zoom = 1.25; });
  rebuild(() => {}, 32);
});

test("Uncommitted changes mounts a stable outline and animates opening and closing", async () => {
  const { env, graph, cx, render, sizing, start } = await graphFixture();
  const commit = { hash: "*", subject: "Uncommitted changes", refs: [], uncommitted: true };
  graph.commits = [commit];
  graph.files = [{ path: "nested/dirty.txt", status: "M" }];
  graph.head = "a".repeat(40);
  const read = defer(env, ["diff"]);
  graph.pick(commit, cx);
  assert.equal(graph.detailProgress, 1);
  assert.ok(graph.detailMotion.seed);
  const keys = () => Array.from(graph.graphDetails(commit, 0, 24), row => row.key);
  const outline = keys();
  assert.ok(outline.some(key => key.endsWith("dirty.txt")));
  const frame = render();
  const before = sizing(frame);
  assert.ok(before.get(outline.at(-1)) < 1);
  findById(frame, `detail-enter-${commit.hash}`).handlers.on_size_change({}, cx);
  start(0);
  const phase = graph.detailMotion;
  phase.at -= 60;
  const growing = sizing(render()).get(outline.at(-1));
  assert.ok(growing > 1 && growing < 26);
  read.resolve(ok("2\t1\tnested/dirty.txt\0"));
  await flush();
  assert.deepEqual(keys(), outline);
  assert.equal(graph.details.files[0].add, 2);
  start(180);
  assert.equal(graph.detailMotion, null);
  assert.equal(sizing(render()).get(outline.at(-1)), 26);

  graph.pick(commit, cx);
  assert.equal(graph.detailMotion.exit, true);
  graph.detailMotion.at -= 100;
  const shrinking = sizing(render()).get(outline.at(-1));
  assert.ok(shrinking > 1 && shrinking < 26);
  start(140);
  assert.equal(graph.selected, null);
  assert.deepEqual([...sizing(render()).keys()], [commit.hash]);
});

test("inline Graph folder disclosure changes virtual row sizes without resetting the list", async () => {
  const { graph, cx, render, sizing, start } = await graphFixture();
  const commit = { hash: "commit", subject: "History", refs: [] };
  Object.assign(graph, { commits: [commit], selected: commit.hash, detailProgress: 1,
    detailClosed: new Set(), details: { files: [{ path: "folder/item.txt", add: 1, del: 0 }] } });
  const key = "detail:commit:file:folder/item.txt";
  assert.equal(sizing(render()).get(key), 26);
  const scope = graph.graphMotion.scope;
  const toggle = () => graph.clickDetail({ commit, kind: "folder", path: "folder" }, cx);
  const advance = frame => {
    findById(frame, `graph-refresh-${graph.graphMotion.token}`).handlers.on_size_change({}, cx);
    start(0);
    graph.graphMotion.effects.get(key).at -= 80;
  };

  toggle();
  const closing = render();
  assert.equal(graph.graphMotion.scope, scope);
  assert.equal(sizing(closing).get(key), 26);
  assert.equal(graph.graphMotion.effects.get(key).resizing, true);
  graph.graphMotion.effects.get(key).at -= 30;
  assert.equal(sizing(render()).get(key), 26, "the row keeps its height until the layout prime");
  advance(closing);
  assert.ok(sizing(render()).get(key) < 26);
  start(140);
  assert.equal(sizing(render()).has(key), false);
  toggle();
  const opening = render();
  assert.ok(sizing(opening).get(key) < 1);
  graph.graphMotion.effects.get(key).at -= 30;
  assert.ok(sizing(render()).get(key) < 1, "the row stays collapsed until the layout prime");
  advance(opening);
  assert.ok(sizing(render()).get(key) > 1);
  start(180);
  assert.equal(sizing(render()).get(key), 26);
});

test("Changes group motion measures the empty row and the visible page", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const view = makeView(env, mods, {
    root: "/repo", embedded: true, view: "flat", renderCommitBox: () => makeElement("commit-controls"),
    fileRow: file => makeElement("div").child(file.path),
  });
  const staged = { scope: "staged", label: "Staged Changes", files: [{ path: "staged", staged: true }] };
  const unstaged = files => ({ scope: "unstaged", label: "Changes", files });
  view.renderChanges([staged], true);
  const empty = view.renderChanges([unstaged([])], true);
  const placeholder = findById(empty, "group-refresh-unstaged");
  assert.deepEqual(placeholder.styles.h, [50]);
  assert.ok(findById(placeholder, "sc-clean-changes"));

  view.renderChanges([staged], true);
  view.rowPages = { unstaged: 1 };
  const files = Array.from({ length: 37 }, (_, i) => ({ path: `file-${i + 1}.txt`, unstaged: true }));
  const active = findById(view.renderChanges([staged, unstaged(files)], true), "group-refresh-unstaged");
  assert.deepEqual(active.styles.h, [78]);
  const leaving = findById(view.renderChanges([staged], true), "group-refresh-unstaged");
  assert.deepEqual(leaving.styles.h, [78]);
  assert.deepEqual(strings(leaving), ["Changes", "file-36.txt", "file-37.txt"]);
});

function makeGraphMenu(Menu, env, cx, overrides) {
  env.props = { target: { kind: "uncommitted" }, ctx: {}, ...env.props };
  const menu = new Menu();
  menu.init(cx);
  return Object.assign(menu, overrides);
}

test("the Git context menu paints capsules inside the glass edge and staggers their arrival", async () => {
  const env = makeEnv(), { loadMenu } = await loadModules(env);
  const cx = makeCx(env), advance = motionTimers(cx);
  const Menu = await loadMenu();
  const menu = makeGraphMenu(Menu, env, cx, { at: 0, items: [
    { label: "First", icon: "branch", action: { type: "showChanges" } },
    { separator: true },
    { label: "Last", icon: "copy", action: { type: "copy" } },
  ] });
  const root = menu.render(cx);
  assert.deepEqual(root.styles.h, [79]);
  assert.deepEqual(root.styles.rounded, [20]);
  assert.deepEqual(root.styles.py, [5]);
  assert.deepEqual(findById(root, "git-graph-menu-list").styles.px, [5]);
  assert.equal(findById(root, "git-graph-menu-list").styles.overflow_y_scrollbar, undefined);
  assert.equal(findById(root, "git-graph-menu-list").styles.overflow_y_scroll, undefined);
  for (const id of ["gm-0", "gm-2"]) {
    const row = findById(root, id);
    assert.deepEqual(row.styles.rounded, [row.styles.h[0] / 2]);
    assert.deepEqual(row.styles.opacity, [0]);
    assert.deepEqual(row.styles.top, [4]);
  }
  const list = findById(root, "git-graph-menu-list");
  const highlight = findById(list, "git-graph-menu-selection");
  assert.ok(list.styles.relative);
  assert.deepEqual([highlight.styles.top, highlight.styles.h, highlight.styles.rounded], [[0], [30], [15]]);
  assert.equal(list.childrenList[2].styles.transition, undefined, "the separator stays static");
  findById(root, "git-graph-menu-enter").handlers.on_size_change({}, cx);
  advance(0);
  const arrived = menu.render(cx);
  assert.deepEqual(findById(arrived, "gm-0").styles.opacity, [1]);
  assert.equal(findById(arrived, "gm-0").styles.transition[1].delay, 0);
  assert.equal(findById(arrived, "gm-2").styles.transition[1].delay, 28);
  menu.dismiss(cx);
  const exiting = menu.render(cx);
  for (const id of ["gm-0", "gm-2"]) {
    const row = findById(exiting, id);
    assert.deepEqual(row.styles.opacity, [0]);
    assert.equal(row.styles.transition[0], "opacity");
    assert.equal(row.styles.transition[1].duration, 70);
  }
  menu.close();
});

test("the Git Graph scope selection uses the shared left spring", async () => {
  const env = makeEnv(), { loadGraph } = await loadModules(env), Graph = await loadGraph();
  const graph = new Graph();
  const selection = () => findById(graph.toolbar(env.theme), "graph-scope-selection");
  graph.all = true;
  assert.deepEqual(selection().styles.left, [2]);
  graph.all = false;
  assert.deepEqual(selection().styles.left, [86]);
  const [property, policy] = selection().styles.spring;
  assert.equal(property, "left");
  assert.equal(policy.response, 230);
  assert.equal(policy.damping, 1.0);
});

test("long Git menus retain the scroll owner and show its scrollbar only on hover", async () => {
  const env = makeEnv(), { loadMenuGeometry } = await loadModules(env);
  const { Menu, menuHeight, menuNaturalHeight } = await loadMenuGeometry();
  const items = Array.from({ length: 19 }, (_, i) => ({
    label: `Action ${i + 1}`, icon: "branch", action: { type: "showChanges" },
  }));
  items.splice(4, 0, { separator: true });
  assert.equal(menuNaturalHeight(items), 589);
  assert.equal(menuHeight(items), 480);
  const cx = makeCx(env);
  const menu = makeGraphMenu(Menu, env, cx, { items });
  const root = menu.render(cx);
  assert.deepEqual(root.styles.h, [menuHeight(items)]);
  assert.deepEqual(root.styles.min_h, [0]);
  assert.ok(root.styles.overflow_hidden);
  assert.equal(root.styles.overflow_y_scrollbar, undefined);
  const list = findById(root, "git-graph-menu-list");
  assert.deepEqual(list.styles.min_h, [0]);
  assert.ok(list.styles.overflow_y_scroll);
  assert.equal(list.styles.overflow_y_scrollbar, undefined);
  assert.deepEqual(strings(findById(list, "gm-19")), ["Action 19"]);
  assert.equal(findKind(root, "scrollbar").length, 0);

  root.handlers.on_hover(true, cx);
  const hovered = menu.render(cx);
  const bars = findKind(hovered, "scrollbar");
  assert.equal(bars.length, 1);
  assert.equal(bars[0].barId, "git-graph-menu-list");
  assert.deepEqual(bars[0].styles.mode, ["always"]);
  assert.deepEqual([bars[0].styles.right, bars[0].styles.top, bars[0].styles.bottom], [[1], [10], [10]]);
  assert.deepEqual([
    findById(hovered, "git-graph-menu-list-pill-scrollbar").styles.w,
    findById(hovered, "git-graph-menu-list-native-scrollbar").styles.w,
  ], [[5], [5]], "Git menu drag track stays inside 5 px margin without overlapping rows");
  assert.ok(findById(hovered, "git-graph-menu-list").styles.overflow_y_scroll);

  hovered.handlers.on_hover(false, cx);
  const outside = menu.render(cx);
  assert.equal(findKind(outside, "scrollbar").length, 0);
  assert.ok(findById(outside, "git-graph-menu-list").styles.overflow_y_scroll);
});

test("the Git Graph menu reveals the selected scroll child and snaps its pill during wheel input", async () => {
  const env = makeEnv(), cx = makeCx(env), Menu = await (await loadModules(env)).loadMenu();
  const items = Array.from({ length: 19 }, (_, i) => ({
    label: `Action ${i + 1}`, icon: "branch", action: { type: "showChanges" },
  }));
  items.splice(4, 0, { separator: true });
  const menu = makeGraphMenu(Menu, env, cx, { items });
  const reveals = [];
  menu.scroll.scroll_to_item = index => reveals.push(index);
  const render = () => menu.render(cx);
  const highlight = () => findById(render(), "git-graph-menu-selection");
  assert.equal(highlight(), null);
  render().handlers.on_key_down({ key: "up" }, cx);
  assert.deepEqual(reveals, [20]);
  assert.deepEqual([highlight().styles.top, highlight().styles.left, highlight().styles.right], [[549], [5], [5]]);
  render().handlers.on_key_down({ key: "up" }, cx);
  assert.deepEqual(reveals, [20, 19]);
  assert.equal(highlight().styles.spring[1].response, 170);

  const wheel = findById(render(), "git-graph-menu-list").handlers.on_scroll_wheel;
  wheel({}, cx);
  assert.ok(menu.lastWheelAt > 0);
  findById(render(), "gm-5").handlers.on_hover(true, cx);
  assert.deepEqual(highlight().styles.top, [519]);
  render().handlers.on_key_down({ key: "up" }, cx);
  const snapped = highlight();
  assert.deepEqual(snapped.styles.top, [489]);
  assert.equal(snapped.styles.spring[1].response, 0);
  menu.lastWheelAt -= 160;
  findById(render(), "gm-5").handlers.on_hover(true, cx);
  assert.deepEqual(highlight().styles.top, [129]);
  menu.close();
});

test("echo Source Control stays pinned to the active workspace pane during Peek overlay focus", async () => {
  const env = makeEnv();
  env.sharedStore.layout = "echo";
  env.spaces = [{ id: "s1", active: true, folder: "/Users/me", machine: null, tabs: [{ id: "t1", active: true }] }];
  env.panes = [
    { pane: "p1", tab: "t1", cwd: "/Users/me", focused: false },
    { pane: "p2", tab: "t1", cwd: "/Users/me/work-a", focused: true },
  ];
  env.focused = { space: "s1", tab: "t1", pane: "p2", terminal: "t-main", cwd: "/Users/me/work-a" };
  const { loadSourceSnapshots, gitMethods } = await loadModules(env);
  const { sourcePlace } = await loadSourceSnapshots();
  assert.equal(sourcePlace(env.spaces[0], { scope: "all", all: env.panes }).cwd, "/Users/me/work-a");

  // Peek overlay takes keyboard focus: pane becomes null and focused().cwd switches to the sub-agent's repo.
  env.panes.forEach((p) => { p.focused = false; });
  env.focused = { space: "s1", tab: "t1", pane: null, terminal: "t-sub", cwd: "/Users/me/other-repo" };
  const duringPeek = sourcePlace(env.spaces[0], { scope: "all", all: env.panes });
  assert.equal(duringPeek.cwd, "/Users/me/work-a", "Graph/Source Control preserves the split tab's active pane during Peek");
  assert.equal(duringPeek.on, null);

  // Even when the active tab has no terminal cwd (mod pane only), Changes ignores Peek overlay focus.
  env.panes = [{ pane: "p-mod", tab: "t1", mod: "other-mod", focused: false }];
  assert.equal(gitMethods.location.call({ mode: "sidebar" }).cwd, "/Users/me");
});

test("Diff suppresses its own 30 px file bar only when its tab has a reserved compatible header", async () => {
  const env = makeEnv();
  const { diffMethods } = await loadModules(env);
  const pane = { lone: false, header: { reveal: "always", content: { mod: "echo-pane" } } };
  env.layout = { content: { tab: "active", pane } };
  env.panes = [{ tab: "diff" }, { tab: "different" }];
  const viewer = { ...diffMethods, diffTab: () => "diff" };
  assert.equal(viewer.layoutUsesOurHeader(), false);
  env.panes.push({ tab: "diff" });
  assert.equal(viewer.layoutUsesOurHeader(), true);
  pane.header.reveal = "hover";
  assert.equal(viewer.layoutUsesOurHeader(), false);
  pane.header.reveal = "always";
  pane.header.content.mod = "pane";
  assert.equal(viewer.layoutUsesOurHeader(), false);
  pane.header.content.mod = "echo-pane";
  pane.lone = true;
  env.panes.pop();
  assert.equal(viewer.layoutUsesOurHeader(), true);
});

test("Git More and Scope menu rows skip disabled actions and share pointer and keyboard selection", async () => {
  const env = makeEnv(), cx = makeCx(env);
  const { Menu, MenuDivider, MenuLabel, MenuOption } = await (await loadModules(env)).loadViews();
  const navigation = { at: -1 }, picked = [];
  let open = true;
  const options = [
    MenuLabel("Scope"),
    MenuOption({ id: "local", icon: "file", label: "Current", onClick: () => picked.push("local") }),
    MenuDivider(),
    MenuOption({ id: "disabled", icon: "file", label: "Disabled", disabled: true }),
    MenuOption({ id: "remote", icon: "file", label: "Remotes", onClick: () => picked.push("remote") }),
  ];
  const render = () => Menu({ id: "scope", open, navigation, children: options, trigger: makeElement("trigger"),
    onOpenChange: value => { open = value; } }).styles.content[0];
  const row = id => findById(render(), id);
  const highlight = () => findById(render(), "scope-selection");
  const scopeBody = findById(render(), "scope-body");
  assert.deepEqual([scopeBody.styles.rounded, scopeBody.styles.p, row("local").styles.rounded], [[20], [5], [15]]);
  assert.equal(highlight(), null);
  row("local").handlers.on_hover(true, cx);
  assert.deepEqual(row("local").styles.aria_active_descendant, []);
  assert.equal(row("local").styles.bg, undefined);
  assert.deepEqual(highlight().styles.top, [23]);
  render().handlers.on_key_down({ key: "down" }, cx);
  assert.equal(row("local").styles.aria_active_descendant, undefined);
  assert.deepEqual(row("remote").styles.aria_active_descendant, []);
  assert.equal(row("remote").styles.bg, undefined);
  const pill = highlight();
  assert.deepEqual([pill.styles.top, pill.styles.h, pill.styles.rounded, pill.styles.bg], [[95], [30], [15], ["#sel"]]);
  assert.equal(pill.styles.spring[1].response, 170);
  assert.deepEqual(row("disabled").styles.opacity, [0.38]);
  assert.equal(row("disabled").handlers.on_click, undefined);
  render().handlers.on_key_down({ key: "enter" }, cx);
  assert.deepEqual(picked, ["remote"]);
  assert.equal(open, false);
});

test("Git dialogs stack destructive and narrow actions in focus order and explain guarded Return", async () => {
  const env = makeEnv(), cx = makeCx(env);
  env.settings.dark = true;
  const Dialog = await (await loadModules(env)).loadDialog();
  for (const type of ["reset", "resetUncommitted", "discard", "deleteBranch", "deleteRemoteBranch", "deleteTag"]) {
    env.props = { overlay: type, action: { type, short: "abcdef0", path: "a", name: "topic", branch: "topic", remote: "origin" },
      ctx: { root: "/fixture", current: "main" } };
    const dialog = new Dialog();
    dialog.init(cx);
    let confirms = 0;
    dialog.confirm = () => { confirms++; };
    const key = keystroke => dialog.render().handlers.on_key_down({ keystroke }, cx);
    const checkFooter = (stacked, danger) => {
      const card = findById(dialog.render(), "git-graph-dialog-card");
      const confirm = findById(card, "gd-ok"), cancel = findById(card, "gd-cancel");
      assert.deepEqual(card.styles.role, [danger ? "alert_dialog" : "dialog"]);
      assert.deepEqual(card.styles.accessibility_label, [dialog.spec.title]);
      assert.ok(!strings(card).some(s => s === "⎋" || s === "escape"));
      assert.deepEqual(confirm.styles.px, [12]);
      assert.deepEqual(cancel.styles.px, [12]);
      const footer = card.childrenList.find(n => n.childrenList.includes(confirm));
      assert.equal(footer.kind, stacked ? "v_flex" : "h_flex");
      assert.deepEqual(footer.styles.gap, [stacked ? 8 : 10]);
      assert.deepEqual(footer.childrenList, stacked ? [confirm, cancel] : [cancel, confirm]);
      for (const [i, button] of footer.childrenList.entries()) {
        assert.deepEqual(button.styles.tab_index, [i]);
        assert.deepEqual(button.styles.rounded, [12]);
        if (stacked) assert.deepEqual(button.styles.w_full, []);
        else {
          assert.deepEqual(button.styles.flex_1, []);
          assert.deepEqual(button.styles.flex_basis, [0]);
        }
      }
      const hint = card.childrenList.find(n => n.styles.text_size?.[0] === 11);
      assert.equal(Boolean(hint), danger);
      if (danger) {
        assert.deepEqual(strings(hint), [`Select ${dialog.spec.confirm} to confirm. Esc or ⌘. cancels.`]);
        assert.deepEqual(hint.styles.text_color, [env.theme.dim]);
        assert.deepEqual(confirm.styles.bg, ["#d9342b"]);
        assert.deepEqual(confirm.styles.text_color, ["#ffffff"]);
        assert.deepEqual(confirm.styles.font_semibold, []);
      } else {
        assert.deepEqual(confirm.styles.bg, [env.theme.accent]);
        assert.deepEqual(confirm.styles.font_medium, []);
      }
      return confirm;
    };
    if (type.startsWith("reset")) {
      checkFooter(false, false);
      env.viewport = { width: 790 };
      env.settings.zoom = 1.3;
      checkFooter(true, false);
      env.settings.zoom = 1;
      key("enter");
      assert.equal(confirms, 1, "mixed reset keeps Return");
      findById(dialog.render(), "gd-choice-hard").handlers.on_click({}, cx);
    }
    const before = confirms;
    const confirm = checkFooter(true, true);
    key("enter");
    assert.equal(confirms, before, type);
    confirm.handlers.on_key_down({ keystroke: "space" }, cx);
    assert.equal(confirms, before + 1, "the focused button can be activated");
    if (type.startsWith("reset")) {
      findById(dialog.render(), "gd-choice-mixed").handlers.on_click({}, cx);
      checkFooter(false, false);
    }
    key("cmd-.");
    assert.equal(env.closed.at(-1), type);
    dialog.close();
  }
});

test("Git dialog uses the active glass shadow and animates validation and command errors", async () => {
  const env = makeEnv(), cx = makeCx(env), advance = motionTimers(cx);
  const head = "a".repeat(40);
  env.props = { overlay: "branch-dialog", action: { type: "createBranch", hash: head, short: head.slice(0, 7) },
    ctx: { root: "/repo", current: "main", head } };
  route(env, ["rev-parse", "--verify", "-q", "HEAD"], () => ok(head));
  route(env, ["symbolic-ref", "-q", "--short", "HEAD"], () => ok("main"));
  route(env, ["branch", "existing", head], () => fail("Branch already exists."));
  const Dialog = await (await loadModules(env)).loadDialog();
  const dialog = new Dialog();
  dialog.init(cx);
  const draw = () => dialog.render();
  const card = () => findById(draw(), "git-graph-dialog-card");
  const input = dialog.inputs[0].state;
  assert.deepEqual(draw().styles.p, [32]);
  assert.deepEqual(card().styles.shadow_xl, []);
  assert.deepEqual(card().styles.rounded, [24]);
  assert.deepEqual(findKind(card(), "input")[0].styles.rounded, [12]);
  assert.deepEqual(findKind(card(), "input")[0].styles.px, [12]);
  assert.deepEqual(card().styles.role, ["dialog"]);
  input.handlers.submit({}, cx);
  assert.deepEqual(env.execs, []);
  const seed = draw(), pill = findById(seed, "gd-error-pill");
  assert.deepEqual(pill.childrenList, ["Branch name is empty."]);
  assert.deepEqual([pill.styles.opacity, pill.styles.top], [[0], [6]]);
  findById(seed, "gd-error-enter-1").handlers.on_size_change({}, cx);
  advance(0);
  assert.deepEqual(findById(draw(), "gd-error-pill").styles.opacity, [1]);
  advance(40);
  assert.deepEqual(findById(draw(), "gd-inputs-shake").styles.left, [-3.5]);

  input.value = () => "existing";
  input.handlers.change({}, cx);
  assert.equal(findById(draw(), "gd-error-pill"), null);
  input.handlers.submit({}, cx);
  await Promise.all(env.tasks);
  const failed = findById(draw(), "gd-error-pill");
  assert.deepEqual(failed.childrenList, ["Branch already exists."]);
  assert.deepEqual(failed.styles.opacity, [0]);
  advance(40);
  assert.deepEqual(findById(draw(), "gd-inputs-shake").styles.left, [-3.5]);
  dialog.close();
});

test("Git graph context menu scroll navigation skips separators and highlights a single row", async () => {
  const env = makeEnv(), cx = makeCx(env), Menu = await (await loadModules(env)).loadMenu();
  env.props = { overlay: "fixture" };
  const menu = makeGraphMenu(Menu, env, cx, { items: [
    { label: "First", icon: "branch", action: { type: "showChanges" } },
    { separator: true },
    { label: "Last", icon: "copy", action: { type: "copy" } },
  ] });
  const root = () => menu.render(cx);
  findById(root(), "gm-0").handlers.on_hover(true, cx);
  root().handlers.on_key_down({ key: "down" }, cx);
  const tree = root();
  assert.equal(findById(tree, "gm-0").styles.aria_active_descendant, undefined);
  assert.deepEqual(findById(tree, "gm-2").styles.aria_active_descendant, []);
  assert.equal(findById(tree, "gm-2").styles.bg, undefined);
  const pill = findById(tree, "git-graph-menu-selection");
  assert.deepEqual([pill.styles.top, pill.styles.bg], [[39], ["#sel"]]);
  menu.busy = 0;
  assert.deepEqual(findById(root(), "git-graph-menu-selection").styles.top, [0]);
  root().handlers.on_key_down({ key: "escape" }, cx);
  assert.deepEqual(env.closed, ["fixture"]);
});

test("R2: Manygit workspace survives norepo snapshot adopt on Refresh, Back, and 60s expiry", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const SourceControl = await mods.loadSourceControl();
  const { sourcePlace } = await mods.loadSourceSnapshots();
  const space = { id: "ws-space", folder: "/manygit", active: true, tabs: [{ id: "t1", active: true }] };
  env.spaces = [space];
  env.panes = [{ pane: "p1", tab: "t1", cwd: "/manygit", focused: true }];
  route(env, ["rev-parse", "--show-toplevel"], () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" }));
  const sc = new SourceControl();
  sc.init(cx);
  sc.workspace = { root: "/manygit", depth: 2, repos: [{ name: "alpha", path: "/manygit/alpha" }] };
  sc.state = "workspace";
  sc.cwd = "/manygit";
  sc.on = null;
  let scans = 0;
  sc.scan = async () => { scans++; };
  const item = sourcePlace(space, { scope: "all", all: env.panes });
  sc.sourceKey = item.key;

  // Refresh / 60s expiry delivers a norepo snapshot for the same workspace root.
  sc.adoptSource({ state: "norepo", cwd: "/manygit", on: null, error: null }, item, cx);
  assert.equal(sc.state, "workspace");
  assert.equal(sc.workspace.repos.length, 1);
  assert.equal(sc.error, null);
  await flush();
  assert.equal(scans, 1);

  // Back from an opened repo resets state momentarily during selectSource, then adopts cached norepo unit.
  sc.opened = "/manygit/alpha";
  sc.back(cx);
  assert.equal(sc.state, "workspace");
  sc.adoptSource({ state: "norepo", cwd: "/manygit", on: null, error: null }, item, cx);
  assert.equal(sc.state, "workspace");
  assert.equal(sc.workspace.repos[0].path, "/manygit/alpha");
  await flush();
  assert.ok(scans >= 2);

  // Different folder transitions normally to norepo.
  sc.workspace = { root: "/other", depth: 2, repos: [] };
  sc.state = "loading";
  sc.adoptSource({ state: "norepo", cwd: "/manygit", on: null, error: null }, item, cx);
  assert.equal(sc.state, "norepo");
});

test("R3: panelCommands skips 0px source-control-snapshots block in echo layout", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const { panelCommands } = await mods.loadPanel();
  const layoutPath = path.join(ROOT, "../../../layouts/echo.json");
  const layoutTree = JSON.parse(fs.readFileSync(layoutPath, "utf8"));
  const commands = panelCommands(layoutTree, "echo-git", true);
  assert.deepEqual(JSON.parse(JSON.stringify(commands)), [
    ["layout.show", { id: "inspector" }],
    ["layout.select", { stack: "inspector-body", child: "source-control" }],
  ]);
  assert.equal(JSON.stringify(commands).includes("source-control-snapshots"), false);
});

test("R4: lifecycle close() releases handles, cancels timers/watches, and guards async callbacks across all 6 roles + Menu + Dialog", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const trackedCx = () => {
    const handles = [], timers = [], watches = [];
    const base = makeCx(env);
    return {
      handles, timers, watches,
      cx: {
        ...base,
        focus_handle() {
          const h = { focused: 0, released: false, focus() { this.focused++; }, release() { this.released = true; } };
          handles.push(h);
          return h;
        },
        timer: {
          every(ms, fn) { const t = { kind: "every", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
          after(ms, fn) { const t = { kind: "after", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
        },
      },
    };
  };

  // 1. BetterChanges: preserves `closed` Set, sets `isClosed`, cancels timers/watches, releases handles & input
  {
    const Changes = await mods.loadChanges();
    const t = trackedCx();
    let inputReleased = false;
    const view = new Changes();
    view.init({ mode: "sidebar", embedded: true }, t.cx);
    view.input.release = () => { inputReleased = true; };
    view.closed.add("unstaged:dir");
    view.applySettings(t.cx);
    view.close();
    assert.equal(view.isClosed, true);
    assert.equal(typeof view.closed?.has, "function");
    assert.equal(view.closed.has("unstaged:dir"), true);
    assert.equal(inputReleased, true);
    assert.ok(t.handles.length >= 6);
    assert.ok(t.handles.every(h => h.released));
    assert.ok(t.timers.every(tm => tm.cancelled));
    // Post-close applySettings & follow are no-ops
    await flush();
    const notifiesBefore = t.cx.notifies;
    view.follow(t.cx);
    assert.equal(t.cx.notifies, notifiesBefore);
  }

  // 2. SourceControl + Graph
  {
    const SourceControl = await mods.loadSourceControl();
    const t = trackedCx();
    const sc = new SourceControl();
    sc.init(t.cx);
    sc.close(t.cx);
    assert.equal(sc.closed, true);
    assert.equal(sc.changes.isClosed, true);
    assert.ok(t.handles.every(h => h.released));
    assert.ok(t.timers.every(tm => tm.cancelled));
    assert.equal(sc.render(t.cx), null);
  }

  // 3. Standalone Graph
  {
    const Graph = await mods.loadGraph();
    const t = trackedCx();
    const g = new Graph();
    g.init(t.cx);
    const pendingWatch = { cancelled: false, cancel() { this.cancelled = true; } };
    g.pendingWatches.add({ pending: pendingWatch, repo: false });
    g.close();
    assert.equal(g.closed, true);
    assert.equal(pendingWatch.cancelled, true);
    assert.ok(t.handles.every(h => h.released));
    assert.ok(t.timers.every(tm => tm.cancelled));
    assert.equal(g.render(t.cx), null);
  }

  // 4. Settings
  {
    const Settings = await mods.loadSettings();
    const t = trackedCx();
    const s = new Settings();
    let stateReleased = false;
    s.init(t.cx);
    s.state.release = () => { stateReleased = true; };
    s.close();
    assert.equal(s.closed, true);
    assert.equal(stateReleased, true);
    assert.ok(t.timers.every(tm => tm.cancelled));
    assert.equal(s.render(), null);
  }

  // 5. Update
  {
    const { Update } = await mods.loadUpdate();
    const t = trackedCx();
    const u = new Update();
    u.init(t.cx);
    u.close();
    assert.equal(u.closed, true);
    assert.ok(t.handles.every(h => h.released));
    assert.equal(u.render(), null);
  }

  // 6. snapshots (SourceControlMod)
  {
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();
    const t = trackedCx();
    let watchCancelled = false;
    sourceSnapshots.watches.set("k", [{ root: "/r", pending: { cancel() { watchCancelled = true; } } }]);
    env.props = { role: "snapshots" };
    const mod = new Mod();
    mod.init(null, t.cx);
    mod.close(t.cx);
    assert.equal(mod.closed, true);
    assert.equal(mod.warming, false);
    assert.equal(watchCancelled, true);
    assert.ok(t.timers.every(tm => tm.cancelled));
    assert.equal(mod.render(t.cx), null);
  }

  // 7. Menu & Dialog
  {
    const Menu = await mods.loadMenu(), Dialog = await mods.loadDialog();
    const t = trackedCx();
    env.props = { overlay: "ov", target: { kind: "commit", commit: { hash: "a".repeat(40), subject: "s", parents: [] } }, ctx: { root: "/r", current: "main", remotes: [] } };
    const m = new Menu();
    m.init(t.cx);
    m.close();
    assert.equal(m.closed, true);
    assert.equal(m.render(t.cx), null);
    env.props = { overlay: "ov", action: { type: "reset" }, ctx: { root: "/r", current: "main", remotes: [] } };
    const d = new Dialog();
    d.init(t.cx);
    d.close();
    assert.equal(d.closed, true);
    assert.equal(d.render(), null);
    assert.ok(t.handles.every(h => h.released));
  }
});

test("R4 (SourceControl + sourceSnapshots): cleans symlink watches, cancels in-flight reads/timers, preserves coexisting snapshots, and supports reopen", async () => {
  const makeTracked = (env) => {
    const timers = [];
    const watches = [];
    const cx = makeCx(env);
    env.watchFolder = (folder) => {
      let settle;
      const rec = {
        folder,
        cancelled: false,
        settled: false,
        cancel() {
          if (this.settled) return;
          this.cancelled = true;
          this.settled = true;
          settle([]);
        },
      };
      const promise = new Promise((resolve) => { settle = resolve; });
      promise.cancel = () => rec.cancel();
      watches.push(rec);
      return promise;
    };
    cx.focus_handle = () => ({ focused: 0, released: false, focus() { this.focused++; }, release() { this.released = true; } });
    cx.timer = {
      every(ms, fn) { const t = { kind: "every", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
      after(ms, fn) { const t = { kind: "after", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
    };
    return { timers, watches, cx };
  };

  const setupGraphRepo = (env) => {
    validRepo(env);
    route(env, ["remote", "get-url"], () => fail(""));
    route(env, ["remote"], () => ok(""));
  };

  // a) Mounted SourceControl with valid repo + symlink-resolved physical path stops all watches on close() (idempotent)
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.props = { bordered: false, glassInspector: true };
    env.spaces = [{ id: "sp-sym", folder: "/symlink/repo", active: true, tabs: [] }];
    env.physicalFolders = { local: { "/symlink/repo": "/real/repo" } };
    setupGraphRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], () => Promise.resolve(ok("/real/repo\n")));
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], () => Promise.resolve(ok("/real/repo/.git\n")));
    const mods = await loadModules(env);
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();
    const mod = new Mod();
    mod.init(null, cx);
    await flush();
    mod.render(cx);
    const repoWatches = watches.filter((w) => w.folder === "/real/repo");
    assert.equal(repoWatches.length, 1);
    assert.equal(repoWatches[0].cancelled, false);
    assert.equal(sourceSnapshots.watches.size, 1);

    mod.close(cx);
    mod.close(cx);
    assert.ok(watches.every((w) => w.cancelled === true));
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // b) In-flight async sourceSnapshots.request() and warmSourceSnapshots() resolving after close() do not publish or spawn watchFolder()
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [{ id: "sp-fg", folder: "/repo", active: true, tabs: [] }];
    setupGraphRepo(env);
    const hash = "a".repeat(40);
    const commit = [hash, "", "Fixture", "fixture@example.invalid", "1700000000", "", "Pending"].join("\0") + "\0";
    let pendingLog = defer(env, ["log"]);
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const { sourcePlace, sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();
    const sc = new SourceControl();
    sc.init(cx);
    await flush();
    const firstLoadTimer = timers.find((t) => t.kind === "after" && t.ms === 500);
    assert.ok(firstLoadTimer, "FIRST_LOAD_LIMIT timer should be active during in-flight readSource");
    assert.equal(firstLoadTimer.cancelled, false);
    assert.equal(watches.filter((w) => w.folder === "/repo").length, 0);

    sc.close(cx);
    assert.equal(firstLoadTimer.cancelled, true, "FIRST_LOAD_LIMIT timer must be cancelled on SourceControl.close()");
    assert.equal(sourceSnapshots.foreground, null);

    pendingLog.resolve(ok(commit));
    await flush();
    const fgItem = sourcePlace(env.spaces[0], { scope: "all" });
    assert.equal(sourceSnapshots.get(fgItem.key), undefined, "closed SourceControl must not publish late snapshot");
    assert.equal(watches.filter((w) => w.folder === "/repo").length, 0, "closed SourceControl must not start late watchFolder");
    assert.ok(watches.every((w) => w.cancelled));
    assert.equal(sourceSnapshots.watches.size, 0);

    // Same for snapshots role warmSourceSnapshots()
    env.layout = { id: "inspector", hidden: true };
    env.spaces = [{ id: "sp-bg", folder: "/bg-repo", active: true, tabs: [] }];
    env.props = { role: "snapshots" };
    route(env, ["rev-parse", "--show-toplevel"], () => Promise.resolve(ok("/bg-repo\n")));
    pendingLog = defer(env, ["log"]);
    const Mod = await mods.loadModEntry();
    const mod = new Mod();
    mod.init(null, cx);
    warmSourceSnapshots(cx);
    await flush();
    assert.ok(sourceSnapshots.background, "background job should be in-flight");
    mod.close(cx);
    assert.equal(sourceSnapshots.background, null);
    pendingLog.resolve(ok(commit));
    await flush();
    const bgItem = sourcePlace(env.spaces[0], { scope: "all" });
    assert.equal(sourceSnapshots.get(bgItem.key), undefined, "closed snapshots mod must not publish late snapshot");
    assert.equal(watches.filter((w) => w.folder === "/bg-repo").length, 0, "closed snapshots mod must not start late watchFolder");
    assert.ok(watches.every((w) => w.cancelled));
    assert.equal(sourceSnapshots.watches.size, 0);
  }

  // c) Single-VM coexistence: closing SourceControl cancels /repo watch while preserving /other, then closing snapshots cancels /other
  {
    const env = makeEnv();
    const { watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [
      { id: "sp-repo", folder: "/repo", active: true, tabs: [] },
      { id: "sp-other", folder: "/other", active: false, tabs: [] },
    ];
    setupGraphRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], (_bin, _args, opts) =>
      Promise.resolve(ok(`${opts.cwd}\n`)),
    );
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], (_bin, _args, opts) =>
      Promise.resolve(ok(`${opts.cwd}/.git\n`)),
    );
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();

    const sc = new SourceControl();
    sc.init(cx);
    await flush();
    sc.render(cx);

    env.props = { role: "snapshots" };
    const snaps = new Mod();
    snaps.init(null, cx);
    warmSourceSnapshots(cx);
    await flush();

    const repoWatches = watches.filter((w) => w.folder === "/repo");
    const otherWatch = watches.find((w) => w.folder === "/other");
    assert.ok(repoWatches.length >= 1 && repoWatches.every((w) => !w.cancelled), "/repo watches should be active");
    assert.ok(otherWatch && !otherWatch.cancelled, "/other watch should be active");

    sc.close(cx);
    assert.ok(repoWatches.every((w) => w.cancelled), "closing SourceControl must cancel all /repo watches");
    assert.equal(otherWatch.cancelled, false, "closing SourceControl must preserve /other watch owned by snapshots");
    assert.equal(sourceSnapshots.watches.size, 1);

    snaps.close(cx);
    assert.equal(otherWatch.cancelled, true, "closing snapshots must cancel /other watch");
    assert.equal(sourceSnapshots.watches.size, 0);
  }

  // d) Repeated SourceControl open -> close -> open -> close in the same context works cleanly
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [{ id: "sp-1", folder: "/repo", active: true, tabs: [] }];
    setupGraphRepo(env);
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], () => Promise.resolve(ok("/repo/.git\n")));
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();

    const repoWatches = () => watches.filter((w) => w.folder === "/repo");
    const sc1 = new SourceControl();
    sc1.init(cx);
    await flush();
    assert.equal(repoWatches().length, 1);
    assert.equal(sourceSnapshots.watches.size, 1);
    assert.equal(repoWatches()[0].cancelled, false);
    sc1.close(cx);
    assert.ok(watches.every((w) => w.cancelled));
    assert.equal(sourceSnapshots.watches.size, 0);

    const sc2 = new SourceControl();
    sc2.init(cx);
    sc2.refresh(cx);
    await flush();
    assert.equal(repoWatches().length, 2);
    assert.equal(sourceSnapshots.watches.size, 1);
    assert.equal(repoWatches()[1].cancelled, false);
    sc2.close(cx);
    assert.ok(watches.every((w) => w.cancelled));
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }
});

test("R4 (SourceControl + sourceSnapshots): handles job.rerun, normal reopen watch restart, coexistence, symlink selectedKey, item-switch, and remote non-interference", async () => {
  const makeTracked = (env) => {
    const timers = [];
    const watches = [];
    const cx = makeCx(env);
    env.watchFolder = (folder) => {
      let settle;
      const rec = {
        folder,
        cancelled: false,
        settled: false,
        cancel() {
          if (this.settled) return;
          this.cancelled = true;
          this.settled = true;
          settle([]);
        },
      };
      const promise = new Promise((resolve) => { settle = resolve; });
      promise.cancel = () => rec.cancel();
      watches.push(rec);
      return promise;
    };
    cx.focus_handle = () => ({ focused: 0, released: false, focus() { this.focused++; }, release() { this.released = true; } });
    cx.timer = {
      every(ms, fn) { const t = { kind: "every", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
      after(ms, fn) { const t = { kind: "after", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
    };
    return { timers, watches, cx };
  };

  const setupGraphRepo = (env) => {
    validRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], (_bin, _args, opts) => Promise.resolve(ok(`${opts.cwd}\n`)));
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], (_bin, _args, opts) =>
      Promise.resolve(ok(`${opts.cwd}/.git\n`)));
    route(env, ["remote", "get-url"], () => fail(""));
    route(env, ["remote"], () => ok(""));
  };

  const commit = ["a".repeat(40), "", "Fixture", "fixture@example.invalid", "1700000000", "", "Pending"].join("\0") + "\0";

  // 1. job1.rerun = true -> job2 starts -> sc.close() while snapshots stays open
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [
      { id: "sp-repo", folder: "/repo", active: true, tabs: [] },
      { id: "sp-other", folder: "/other", active: false, tabs: [] },
    ];
    setupGraphRepo(env);
    let pendingLog = defer(env, ["log"]);
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();

    const sc = new SourceControl();
    sc.init(cx);
    await flush();
    const job1 = sc.foregroundRequest;
    assert.ok(job1 && sourceSnapshots.foreground === job1);

    // Queue rerun on job1 while in-flight, and keep snapshots open
    sc.refresh(cx);
    assert.equal(job1.rerun, true);
    env.props = { role: "snapshots" };
    const snaps = new Mod();
    snaps.init(null, cx);
    warmSourceSnapshots(cx);

    const pendingLog2 = defer(env, ["log"]);
    pendingLog.resolve(ok(commit));
    await flush();
    const job2 = sourceSnapshots.foreground;
    assert.ok(job2 && job2 !== job1, "job1.rerun must have started job2");
    assert.equal(sc.foregroundRequest, job1, "sc.foregroundRequest remains stale until next selectSource()");

    const active500Before = timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled);
    assert.equal(active500Before.length, 1);

    const watchesAtClose = watches.length;
    sc.close(cx);
    assert.equal(sourceSnapshots.foreground, null, "closing SourceControl must clear foreground even when job2 replaced job1");
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 0,
      "all 500ms FIRST_LOAD_LIMIT timers must be cancelled");

    pendingLog2.resolve(ok(commit));
    await flush();
    assert.equal(watches.slice(watchesAtClose).filter((w) => w.folder === "/repo").length, 0,
      "job2 resolving post-close must not spawn /repo watchFolder");
    snaps.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // 2. Normal reopen within 60s (no manual refresh()) & same-repo snapshots coexistence + warmSourceSnapshots restart
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [{ id: "sp-1", folder: "/repo", active: true, tabs: [] }];
    setupGraphRepo(env);
    route(env, ["log"], () => ok(commit));
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();

    const sc1 = new SourceControl();
    sc1.init(cx);
    await flush();
    sc1.render(cx);
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1);
    sc1.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);

    // Reopen normally via init + render (without sc2.refresh()) within 60s
    const sc2 = new SourceControl();
    sc2.init(cx);
    sc2.render(cx);
    assert.equal(Boolean(sourceSnapshots.foreground?.rerun), false, "repeated render() before publish must not set rerun");
    await flush();
    assert.equal(sc2.state, "ready");
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1,
      "normal reopen must restart active watchFolder");
    assert.equal(sourceSnapshots.watches.size, 1);
    sc2.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);

    // Same-repo coexistence: snapshots warms /repo, sc3 opens /repo, sc3 closes -> /repo watch stays alive for snapshots
    env.layout = { id: "inspector", hidden: true };
    env.props = { role: "snapshots" };
    const snaps = new Mod();
    snaps.init(null, cx);
    sourceSnapshots.records.clear();
    sourceSnapshots.attempted.clear();
    warmSourceSnapshots(cx);
    await flush();
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1);

    env.layout = { id: "inspector", active: "source-control" };
    const sc3 = new SourceControl();
    sc3.init(cx);
    await flush();
    sc3.render(cx);
    sc3.close(cx);
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1,
      "closing SourceControl while snapshots manages /repo in backgroundItems must preserve /repo watch");
    assert.equal(sourceSnapshots.watches.size, 1);

    // warmSourceSnapshots restarts missing watch on non-remote ready backgroundItems
    for (const key of [...sourceSnapshots.watches.keys()]) sourceSnapshots.stopWatch(key);
    assert.equal(sourceSnapshots.watches.size, 0);
    env.layout = { id: "inspector", hidden: true };
    warmSourceSnapshots(cx);
    await flush();
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1,
      "warmSourceSnapshots must restart missing watch on ready backgroundItems");

    snaps.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // 3. Symlink SourceControl (/symlink/repo -> /real/repo) + snapshots warming /real/repo, snapshots closes before sc next selectSource
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.spaces = [
      { id: "sp-real", folder: "/real/repo", active: true, tabs: [] },
      { id: "sp-sym", folder: "/symlink/repo", active: false, tabs: [] },
    ];
    env.physicalFolders = { local: { "/symlink/repo": "/real/repo" } };
    setupGraphRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], () => Promise.resolve(ok("/real/repo\n")));
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], () => Promise.resolve(ok("/real/repo/.git\n")));
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();

    env.layout = { id: "inspector", hidden: true };
    env.props = { role: "snapshots" };
    const snaps = new Mod();
    snaps.init(null, cx);
    warmSourceSnapshots(cx);
    await flush();
    assert.equal(watches.filter((w) => w.folder === "/real/repo" && !w.cancelled).length, 1);

    // Switch active space to /symlink/repo and mount SourceControl (no second selectSource before snaps.close)
    env.spaces[0].active = false;
    env.spaces[1].active = true;
    env.layout = { id: "inspector", active: "source-control" };
    const sc = new SourceControl();
    sc.init(cx);
    await flush();

    snaps.close(cx);
    assert.equal(watches.filter((w) => w.folder === "/real/repo" && !w.cancelled).length, 1,
      "closing snapshots before sc next selectSource must preserve SourceControl /real/repo watch");
    assert.equal(sourceSnapshots.watches.size, 1);

    sc.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // 4. Mid-flight item switch + remote item.on non-interference
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [
      { id: "sp-a", folder: "/repo-a", active: true, tabs: [] },
      { id: "sp-b", folder: "/repo-b", active: false, tabs: [] },
    ];
    setupGraphRepo(env);
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();

    env.props = { role: "snapshots" };
    const snaps = new Mod();
    snaps.init(null, cx);

    const logA = defer(env, ["log"]);
    const sc = new SourceControl();
    sc.init(cx);
    await flush();
    // Switch item mid-flight before logA settles
    env.spaces[0].active = false;
    env.spaces[1].active = true;
    const logB = defer(env, ["log"]);
    sc.selectSource(cx);
    await flush();
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 2);

    const watchesAtClose = watches.length;
    sc.close(cx);
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 0,
      "mid-flight item-switch 500ms timers must all be cancelled on close()");
    assert.ok(watches.every((w) => w.cancelled));
    logA.resolve(ok(commit));
    logB.resolve(ok(commit));
    await flush();
    assert.equal(watches.slice(watchesAtClose).length, 0, "post-close logA/logB settlement must not spawn watches");
    assert.equal(sourceSnapshots.watches.size, 0);
    snaps.close(cx);

    // Remote item.on non-interference: never spawns watches or loops requests on reopen/render
    const watchesBeforeRemote = watches.length;
    env.spaces = [{ id: "sp-remote", machine: "box", folder: "/remote/repo", active: true, tabs: [] }];
    env.machines = [{ name: "box", layout: "ready" }];
    const scR1 = new SourceControl();
    scR1.init(cx);
    await flush();
    scR1.close(cx);

    const scR2 = new SourceControl();
    scR2.init(cx);
    const execCountBeforeRender = env.execs.length;
    scR2.render(cx);
    scR2.render(cx);
    await flush();
    assert.equal(env.execs.length, execCountBeforeRender, "cached remote item must not re-request on render() when watches is empty");
    assert.equal(sourceSnapshots.watches.size, 0, "remote item must not spawn sourceSnapshots watch");
    scR2.close(cx);
    assert.ok(watches.every((w) => w.cancelled));
    assert.ok(timers.every((t) => t.cancelled));
  }
});

test("R4 (SourceControl + sourceSnapshots): preserves peer in-flight foreground jobs on overlapping close and restores symlink background watches", async () => {
  const makeTracked = (env) => {
    const timers = [];
    const watches = [];
    const cx = makeCx(env);
    env.watchFolder = (folder) => {
      let settle;
      const rec = {
        folder,
        cancelled: false,
        settled: false,
        cancel() {
          if (this.settled) return;
          this.cancelled = true;
          this.settled = true;
          settle([]);
        },
      };
      const promise = new Promise((resolve) => { settle = resolve; });
      promise.cancel = () => rec.cancel();
      watches.push(rec);
      return promise;
    };
    cx.focus_handle = () => ({ focused: 0, released: false, focus() { this.focused++; }, release() { this.released = true; } });
    cx.timer = {
      every(ms, fn) { const t = { kind: "every", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
      after(ms, fn) { const t = { kind: "after", ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
    };
    return { timers, watches, cx };
  };

  const setupGraphRepo = (env) => {
    validRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], (_bin, _args, opts) => Promise.resolve(ok(`${opts.cwd}\n`)));
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], (_bin, _args, opts) =>
      Promise.resolve(ok(`${opts.cwd}/.git\n`)));
    route(env, ["remote", "get-url"], () => fail(""));
    route(env, ["remote"], () => ok(""));
  };

  const commit = ["a".repeat(40), "", "Fixture", "fixture@example.invalid", "1700000000", "", "Pending"].join("\0") + "\0";

  // ADV-1: sc1 vs sc2 same-key overlap while job1 is in-flight
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [{ id: "sp-1", folder: "/repo", active: true, tabs: [] }];
    setupGraphRepo(env);
    const pendingLog = defer(env, ["log"]);
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();

    const sc1 = new SourceControl();
    sc1.init(cx);
    await flush();
    const job1 = sc1.foregroundRequest;
    assert.ok(job1 && sourceSnapshots.foreground === job1);

    const sc2 = new SourceControl();
    sc2.init(cx);
    await flush();
    assert.equal(sc2.foregroundRequest, job1);
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 1);

    sc1.close(cx);
    assert.equal(sourceSnapshots.foreground, job1,
      "sc1.close() must not kill shared in-flight job1 while sc2 still selects /repo");
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 1,
      "sc1.close() must not cancel job1's 500ms timer while sc2 still selects /repo");

    pendingLog.resolve(ok(commit));
    await flush();
    sc2.render(cx);
    assert.equal(sc2.state, "ready");
    assert.equal(watches.filter((w) => w.folder === "/repo" && !w.cancelled).length, 1);
    assert.equal(sourceSnapshots.watches.size, 1);

    sc2.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // ADV-2: sc1 visits /repo-a -> /repo-b -> /repo-a, sc2 refreshes /repo-b in-flight, sc1 closes
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", active: "source-control" };
    env.spaces = [
      { id: "sp-a", folder: "/repo-a", active: true, tabs: [] },
      { id: "sp-b", folder: "/repo-b", active: false, tabs: [] },
    ];
    setupGraphRepo(env);
    route(env, ["log"], () => ok(commit));
    const mods = await loadModules(env);
    const SourceControl = await mods.loadSourceControl();
    const { sourceSnapshots } = await mods.loadSourceSnapshots();

    const sc1 = new SourceControl();
    sc1.init(cx);
    await flush();
    env.spaces[0].active = false;
    env.spaces[1].active = true;
    sc1.selectSource(cx);
    await flush();
    env.spaces[1].active = false;
    env.spaces[0].active = true;
    sc1.selectSource(cx);
    await flush();

    env.spaces[0].active = false;
    env.spaces[1].active = true;
    const pendingLogB = defer(env, ["log"]);
    const sc2 = new SourceControl();
    sc2.init(cx);
    sc2.refresh(cx);
    await flush();
    const jobB = sourceSnapshots.foreground;
    assert.ok(jobB && jobB.item.cwd === "/repo-b");
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 1);

    sc1.close(cx);
    assert.equal(sourceSnapshots.foreground, jobB,
      "sc1.close() must not kill sc2's in-flight refresh jobB on /repo-b even if sc1 previously visited /repo-b");
    assert.equal(timers.filter((t) => t.kind === "after" && t.ms === 500 && !t.cancelled).length, 1,
      "sc1.close() must preserve jobB's 500ms timer");
    assert.equal(watches.filter((w) => w.folder === "/repo-a" && !w.cancelled).length, 0);

    pendingLogB.resolve(ok(commit));
    await flush();
    sc2.render(cx);
    assert.equal(sc2.state, "ready");
    assert.equal(watches.filter((w) => w.folder === "/repo-b" && !w.cancelled).length, 1);

    sc2.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }

  // ADV-3: warmSourceSnapshots restores missing watch on symlinked space folder (/symlink/repo -> /real/repo)
  {
    const env = makeEnv();
    const { timers, watches, cx } = makeTracked(env);
    env.layout = { id: "inspector", hidden: true };
    env.props = { role: "snapshots" };
    env.spaces = [{ id: "sp-sym", folder: "/symlink/repo", active: false, tabs: [] }];
    env.physicalFolders = { local: { "/symlink/repo": "/real/repo" } };
    setupGraphRepo(env);
    route(env, ["rev-parse", "--show-toplevel"], () => Promise.resolve(ok("/real/repo\n")));
    route(env, ["rev-parse", "--path-format=absolute", "--git-common-dir"], () => Promise.resolve(ok("/real/repo/.git\n")));
    route(env, ["log"], () => ok(commit));
    const mods = await loadModules(env);
    const Mod = await mods.loadModEntry();
    const { sourceSnapshots, warmSourceSnapshots } = await mods.loadSourceSnapshots();

    const snaps = new Mod();
    snaps.init(null, cx);
    warmSourceSnapshots(cx);
    await flush();
    assert.equal(watches.filter((w) => w.folder === "/real/repo" && !w.cancelled).length, 1);
    assert.equal(sourceSnapshots.watches.size, 1);

    for (const key of [...sourceSnapshots.watches.keys()]) sourceSnapshots.stopWatch(key);
    assert.equal(sourceSnapshots.watches.size, 0);

    warmSourceSnapshots(cx);
    await flush();
    assert.equal(watches.filter((w) => w.folder === "/real/repo" && !w.cancelled).length, 1,
      "warmSourceSnapshots must restore missing watch even when space folder is a symlink resolved after initial warm");
    assert.equal(sourceSnapshots.watches.size, 1);

    snaps.close(cx);
    assert.equal(sourceSnapshots.watches.size, 0);
    assert.ok(timers.every((t) => t.cancelled));
  }
});

test("Scan Depth shakes on invalid entry and submit, and cancels the shake on close", async () => {
  const env = makeEnv(), cx = makeCx(env), Settings = await (await loadModules(env)).loadSettings();
  const advance = motionTimers(cx), settings = new Settings();
  const key = "echo-git.depth";
  env.sharedStore[key] = 2;
  settings.init(cx);
  const shake = () => findById(settings.render(), "gs-depth-shake");
  const edit = value => {
    settings.state.value = () => value;
    settings.state.handlers.change({}, cx);
  };
  edit("0");
  assert.equal(settings.valid, false);
  assert.equal(env.sharedStore[key], 2);
  assert.deepEqual(findKind(shake(), "input")[0].styles.border_color, [env.theme.ansi1]);
  advance(40);
  assert.deepEqual(shake().styles.left, [-3.5]);
  const pending = settings.shake.timer;
  edit("6");
  assert.equal(settings.shake.timer, pending, "an already-invalid edit does not restart the shake");
  settings.state.handlers.submit({}, cx);
  assert.equal(pending.cancelled, true);
  assert.deepEqual(shake().styles.left, [0]);
  assert.equal(env.closed, undefined);
  advance(40);
  edit("3");
  assert.equal(settings.valid, true);
  assert.equal(env.sharedStore[key], 3);
  const timer = settings.shake.timer;
  settings.close();
  assert.equal(timer.cancelled, true);
  assert.equal(settings.shake.offset, 0);
});

test("R6: Update keeps opaque prompt fill and release notes inside a padded, concentric dialog", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  env.settings.dark = true;
  env.props = { overlay: "update" };
  env.sharedStore["echo-git.update"] = {
    repo: "rabeeh-ta/herdr-git-graph",
    latest: { tag: "v1.0.0", notes: "Release notes" },
  };
  env.theme.background = "#1c1c1e00";
  env.theme.surface = "#242529";
  const { Update, PROMPT, available, openUpdate } = await mods.loadUpdate();
  assert.equal(available(), null);
  let overlay;
  env.openOverlay = options => { overlay = options; };
  openUpdate();
  assert.deepEqual([overlay.width, overlay.height], [524, 464]);
  const update = new Update();
  update.init(cx);
  const tree = update.render();
  const card = findById(tree, "git-graph-update-card");
  assert.equal(tree.elementId, "git-graph-update");
  assert.deepEqual(tree.styles.p, [32]);
  assert.equal(tree.styles.overflow_hidden, undefined);
  assert.deepEqual(tree.styles.track_focus, [update.handle]);
  assert.ok(card.styles.shadow_xl);
  assert.deepEqual(card.styles.rounded, [24]);
  assert.deepEqual(card.styles.p, [12]);
  assert.deepEqual(card.styles.bg, ["#262933"]);
  for (const id of ["gu-later", "gu-page", "gu-copy"]) {
    const button = findById(card, id);
    assert.deepEqual(button.styles.rounded, [12]);
    const focused = makeElement("focused");
    button.styles.focus[0](focused);
    assert.deepEqual(focused.styles.border_color, id === "gu-copy" ? button.styles.text_color : [env.theme.accent]);
    assert.notDeepEqual(focused.styles.border_color, button.styles.bg);
  }
  const notes = findById(card, "gu-notes");
  assert.deepEqual(notes.styles.scrollable, [true]);
  assert.deepEqual(notes.styles.selectable, [true]);
  assert.deepEqual(strings(notes), ["Release notes"]);
  const promptBox = findAll(tree, el => el.childrenList.includes(PROMPT))[0];
  assert.deepEqual(promptBox.styles.bg, ["#242529"]);
  tree.handlers.on_key_down({ key: "escape" }, cx);
  assert.deepEqual(env.closed, ["update"]);
  update.close();
});

test("R7: Graph.unit invalidates cached scale when settings().zoom changes while reading zoom once per render", async () => {
  const { env, graph, cx } = await graphFixture();
  Object.assign(graph, { hoveredScrollbars: new Set(), renderContents() {} });
  env.settings.zoom = 1;
  graph.commits = [{ hash: "a".repeat(40), subject: "s", parents: [], refs: [], time: 0 }];
  graph.index = new Map([[graph.commits[0].hash, 0]]);
  graph.labels = new Map([[graph.commits[0].hash, []]]);
  graph.contextMenu(graph.commits[0].hash, { bounds: { height: 26 }, local_position: { x: 0 } });
  assert.equal(graph.scale, 1);
  assert.equal(graph.unit(), 1);
  env.settings.zoom = 1.5;
  assert.equal(graph.unit(), 1.5);
  assert.equal(graph.scale, null);
  graph.render(cx);
  assert.equal(graph.cachedZoom, 1.5);

  // Positive-finite zoom guard (0, negative, NaN fall back to 1 with no division by zero)
  for (const bad of [0, -2, Number.NaN]) {
    let reads = 0;
    Object.defineProperty(env.settings, "zoom", { configurable: true, get() { reads++; return bad; } });
    assert.equal(graph.unit(), 1);
    assert.equal(reads, 1, "unit() must read settings().zoom exactly once");
    assert.equal(graph.rowPx(), 26);
    assert.equal(graph.rowH(), 26);
    graph.contextMenu(graph.commits[0].hash, { bounds: { height: 26 }, local_position: { x: 0 } });
    assert.equal(graph.scale, 1);
    assert.equal(graph.scaleZoom, 1);
  }
});

test("R8: Graph.repoMenu and BetterChanges.indexAction drop stale async results after context change or close()", async () => {
  const env = makeEnv();
  let opened = 0;
  env.openOverlay = () => { opened += 1; };
  const mods = await loadModules(env), cx = makeCx(env);
  // Graph.repoMenu sequence & context guard
  const Graph = await mods.loadGraph();
  const g = new Graph();
  g.init(cx);
  g.workspace = { root: "/ws", repos: [{ path: "/ws/a" }] };
  g.state = "workspace";
  g.context = g.key();
  const remotes = defer(env, ["remote"]);
  g.repoMenu({ path: "/ws/a" }, cx);
  // Switch away from workspace before remote resolves
  g.state = "ready";
  remotes.resolve(ok("origin\n"));
  await flush();
  assert.equal(opened, 0);
  assert.equal(g.agents.size, 0);

  // BetterChanges.indexAction context & isClosed guard
  const Changes = await mods.loadChanges();
  const view = new Changes();
  view.init({ mode: "sidebar", embedded: true }, cx);
  let ctx = JSON.stringify({ cwd: "/repo-a", on: null });
  view.contextKey = () => ctx;
  view.context = ctx;
  view.root = "/repo-a";
  const gitCall = defer(env, ["add"]);
  view.indexAction("stage", "a.txt", cx);
  assert.equal(view.busy, true);
  // Context changes and git fails
  ctx = JSON.stringify({ cwd: "/repo-b", on: null });
  view.context = ctx;
  gitCall.resolve(fail("fatal: bad"));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(view.note, null);
  assert.equal(env.sharedStore["echo-git.reload"], undefined);

  // Context changes and git succeeds (ok("")) — reload/setShared/note remain untouched
  view.context = ctx;
  view.root = "/repo-b";
  view.reload = undefined;
  const gitCallOk = defer(env, ["add"]);
  view.indexAction("stage", "a2.txt", cx);
  assert.equal(view.busy, true);
  ctx = JSON.stringify({ cwd: "/repo-c", on: null });
  view.context = ctx;
  gitCallOk.resolve(ok(""));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(view.reload, undefined);
  assert.equal(view.note, null);
  assert.equal(env.sharedStore["echo-git.reload"], undefined);

  // Closed guard on indexAction
  const gitCall2 = defer(env, ["add"]);
  view.root = "/repo-c";
  let refreshes = 0;
  view.refresh = () => { refreshes++; };
  view.indexAction("stage", "b.txt", cx);
  view.close();
  const notifiesAtClose = cx.notifies;
  gitCall2.resolve(ok(""));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(refreshes, 0);
  assert.equal(cx.notifies, notifiesAtClose);
});

test("R10: SectionHeader and Graph.iconButton bind managed FocusHandles, stop key propagation, and release on close()", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const handles = [];
  const cx = {
    ...makeCx(env),
    focus_handle() {
      const h = { focus() {}, released: false, release() { this.released = true; } };
      handles.push(h);
      return h;
    },
  };
  const { SectionHeader } = await mods.loadViews();
  let toggled = 0;
  // Null-safe when focus is omitted
  const plain = SectionHeader({ id: "plain", label: "Plain", count: 0, open: true, onToggle: () => toggled++ }, env.theme);
  findById(plain, "plain").handlers.on_key_down({ keystroke: "space" }, cx);
  assert.equal(toggled, 1);
  assert.equal(cx.stopped, 1);

  const SourceControl = await mods.loadSourceControl();
  const sc = new SourceControl();
  sc.init(cx);
  const countBefore = handles.length;
  sc.state = "ready";
  sc.opened = "/repo";
  sc.base = [];
  sc.commits = [];
  const header = sc.sourceHeader(env.theme);
  assert.equal(handles.length, countBefore, "must not allocate FocusHandles during render");
  assert.equal(findById(header, "sc-back").styles.track_focus[0], sc.buttonFocus.get("sc-back"));
  const refreshBtn = sc.iconButton("graph-refresh", "refresh", null, false, () => {}, env.theme);
  assert.equal(refreshBtn.styles.track_focus[0], sc.buttonFocus.get("graph-refresh"));
  sc.close(cx);
  assert.ok(handles.every(h => h.released));
});

test("U1 + P1 + U2 + U6c: Graph close iconButton uses Option A recessed smoked well, local close.svg, hover ink, and 24 px sizing", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const Graph = await mods.loadGraph(), SourceControl = await mods.loadSourceControl();
  env.settings.dark = true;
  const g = new Graph();
  g.init(cx);
  const renderClose = () => g.iconButton("graph-details-close", "close", null, false, () => {}, env.theme);
  const rest = renderClose();
  assert.deepEqual(rest.styles.size, [24]);
  assert.deepEqual(rest.styles.rounded, [12]);
  assert.equal(findKind(rest, "svg")[0].elementId, undefined);
  assert.equal(findKind(rest, "svg")[0].styles.size[0], 12);
  // Check local close.svg path is used (passed as svg() argument; verify source contains local path & hover ink)
  const graphSource = fs.readFileSync(path.join(ROOT, "../graph.js"), "utf8");
  assert.ok(graphSource.includes("mods/echo-pane/close.svg"));
  assert.equal(graphSource.includes("mods/pane/close.svg"), false);
  rest.handlers.on_hover(true, cx);
  const hovered = renderClose();
  assert.deepEqual(hovered.styles.bg, ["#00000052"]);
  assert.deepEqual(hovered.styles.border_color, ["#ffffff26"]);
  assert.deepEqual(findKind(hovered, "svg")[0].styles.text_color, ["#f5f5f7"]);

  // U6c: tabbed Source Control compact header IconButtons are 24 px (rounded 12)
  env.layout = { id: "inspector", type: "column", children: [{ id: "inspector-body", type: "stack", active: "source-control" }] };
  const sc = new SourceControl();
  sc.init(cx);
  Object.assign(sc, { state: "ready", glassInspector: true, opened: true });
  const scHeader = sc.sourceHeader(env.theme);
  for (const id of ["sc-sync", "sc-refresh"]) {
    const btn = findById(scHeader, id);
    assert.deepEqual(btn.styles.size, [24]);
    assert.deepEqual(btn.styles.rounded, [12]);
  }
  const moreTrigger = findById(scHeader, "sc-more").styles.trigger[0];
  assert.deepEqual(moreTrigger.styles.size, [24]);
  assert.deepEqual(moreTrigger.styles.rounded, [12]);
});

test("U2 + U5 + U6d + M6 (Menu): changes/views/ui.js enforces hover, disabled opacity(0.38), role, cursor_pointer, active, scrim, and OverlayMotion", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { OverlayMotion } = await mods.loadInspectorHelpers();
  const { IconButton, TextButton, GroupHeader, SectionHeader, SplitButton, SplitTrigger, Menu, MenuOption } = await mods.loadViews();
  env.settings.dark = true;

  const iconDis = IconButton({ id: "i-dis", icon: "plus", label: "Dis", disabled: true, onClick: () => {} }, env.theme);
  assert.deepEqual(iconDis.styles.role, ["button"]);
  assert.deepEqual(iconDis.styles.opacity, [0.38]);
  assert.equal(iconDis.styles.cursor_pointer, undefined);
  assert.equal(iconDis.handlers.on_click, undefined);

  const iconEn = IconButton({ id: "i-en", icon: "plus", label: "En", onClick: () => {} }, env.theme);
  assert.deepEqual(iconEn.styles.cursor_pointer, []);
  assert.ok(iconEn.styles.hover);
  assert.ok(iconEn.styles.active);

  const textDis = TextButton({ id: "t-dis", label: "Dis", disabled: true, onClick: () => {} }, env.theme);
  assert.deepEqual(textDis.styles.opacity, [0.38]);
  assert.equal(textDis.styles.cursor_pointer, undefined);
  assert.equal(textDis.handlers.on_click, undefined);

  const group = GroupHeader({ id: "gh", label: "Staged", count: 1, onClick: () => {} }, env.theme);
  assert.deepEqual(group.styles.role, ["button"]);
  assert.deepEqual(group.styles.rounded, [group.styles.h[0] / 2]);
  assert.ok(group.styles.hover);
  assert.ok(group.styles.active);

  const sec = SectionHeader({ id: "sh", label: "Changes", count: 1, open: true, onToggle: () => {} }, env.theme);
  const shEl = findById(sec, "sh");
  assert.deepEqual(shEl.styles.rounded, [shEl.styles.h[0] / 2]);
  assert.ok(shEl.styles.hover);
  assert.ok(shEl.styles.active);

  const splitDis = SplitButton({ id: "sb", icon: "commit", label: "Commit", enabled: false, onClick: () => {}, menu: SplitTrigger({ id: "st", label: "Opts" }) });
  assert.deepEqual(findById(splitDis, "sb-main").styles.opacity, [0.38]);
  assert.deepEqual(findById(splitDis, "st").styles.role, ["button"]);
  assert.ok(findById(splitDis, "st").styles.active);

  // Menu U6d scrim + M6 OverlayMotion + deferred onClick
  let open = true, clicked = 0;
  const motion = new OverlayMotion();
  const start = motionTimers(cx);
  const renderMenu = () => Menu({
    id: "m", open, motion, navigation: { at: -1 },
    trigger: makeElement("trig"),
    onOpenChange: v => { open = v; },
    children: [MenuOption({ id: "o1", label: "One", onClick: () => clicked++ }), MenuOption({ id: "o2", label: "Two", disabled: true })],
  });
  const content = renderMenu().styles.content[0];
  assert.deepEqual(content.styles.pt, [4]);
  const motionEl = findById(content, "m-motion");
  assert.ok(motionEl);
  assert.ok(findAll(motionEl, e => e.styles.bg?.[0] === "#262933").length >= 1, "opaque dark menu");
  const option = findById(motionEl, "o1");
  const disabled = id => findById(renderMenu().styles.content[0], id);
  assert.deepEqual(option.styles.opacity, [0]);
  assert.deepEqual(disabled("o2-arrival").styles.opacity, [0]);
  assert.deepEqual(disabled("o2").styles.opacity, [0.38]);
  assert.deepEqual(option.styles.rounded, [option.styles.h[0] / 2]);
  findById(motionEl, "m-motion-enter").handlers.on_size_change({}, cx);
  start(0);
  assert.equal(motion.visible, true);
  assert.equal(disabled("o1").styles.transition[1].delay, 0);
  assert.equal(disabled("o2-arrival").styles.transition[1].delay, 14);
  assert.deepEqual(disabled("o2-arrival").styles.opacity, [1]);
  assert.deepEqual(disabled("o2").styles.opacity, [0.38]);
  findById(motionEl, "o1").handlers.on_click({}, cx);
  assert.equal(clicked, 0, "onClick deferred until OverlayMotion dismiss completes");
  for (const id of ["o1", "o2-arrival"]) {
    assert.deepEqual(disabled(id).styles.opacity, [0]);
    assert.equal(disabled(id).styles.transition[0], "opacity");
    assert.equal(disabled(id).styles.transition[1].duration, 70);
  }
  assert.deepEqual(disabled("o2").styles.opacity, [0.38]);
  assert.equal(open, true);
  start(100);
  assert.equal(clicked, 1);
  assert.equal(open, false);
});

test("U6d + M6 + U6g: menu.js, settings.js, update.js, and dialog.js use opaque backings, OverlayMotion, and CloseTabPrompt parity", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  env.settings.dark = true;
  const start = motionTimers(cx);
  const Menu = await mods.loadMenu(), Settings = await mods.loadSettings();
  const { Update } = await mods.loadUpdate(), Dialog = await mods.loadDialog();

  // Settings U6d + M6
  env.props = { overlay: "set-ov" };
  const s = new Settings();
  s.init(cx);
  const sTree = s.render();
  assert.equal(sTree.elementId, "git-graph-settings");
  assert.deepEqual(sTree.styles.bg, ["#262933"]);
  const input = findKind(sTree, "input")[0];
  assert.deepEqual([sTree.styles.rounded, sTree.styles.p], [[20], [10]]);
  assert.deepEqual([input.styles.h, input.styles.rounded], [[30], [10]]);
  findById(sTree, "git-graph-settings-enter").handlers.on_size_change({}, cx);
  start(0);
  sTree.handlers.on_key_down({ key: "escape" }, cx);
  assert.deepEqual(env.closed, undefined);
  start(100);
  assert.deepEqual(env.closed, ["set-ov"]);

  // Update U6d + M6
  env.props = { overlay: "upd-ov" };
  const u = new Update();
  u.init(cx);
  const uTree = u.render();
  assert.equal(uTree.elementId, "git-graph-update");
  assert.ok(findAll(uTree, e => e.styles.bg?.[0] === "#262933").length >= 1);
  findById(uTree, "git-graph-update-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(uTree, "gu-later").handlers.on_click({}, cx);
  assert.deepEqual(env.closed, ["set-ov"]);
  start(100);
  assert.deepEqual(env.closed, ["set-ov", "upd-ov"]);

  // Menu U6d + M6
  env.props = { overlay: "menu-ov" };
  const m = makeGraphMenu(Menu, env, cx, { at: 0, items: [{ label: "First", icon: "branch", action: { type: "showChanges" } }] });
  const mTree = m.render(cx);
  assert.ok(findAll(mTree, e => e.styles.bg?.[0] === "#262933").length >= 1);
  findById(mTree, "git-graph-menu-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(mTree, "gm-0").handlers.on_click({}, cx);
  assert.deepEqual(env.closed, ["set-ov", "upd-ov"]);
  start(100);
  assert.deepEqual(env.closed, ["set-ov", "upd-ov", "menu-ov"]);

  // Dialog U6d + U6g + M6 confirm exit
  env.props = { overlay: "dlg-ov", action: { type: "reset" }, ctx: { root: "/r", current: "main", remotes: [] } };
  const d = new Dialog();
  d.init(cx);
  const dTree = d.render();
  assert.ok(findAll(dTree, e => e.styles.bg?.[0] === "#262933").length >= 1);
  const hard = findById(dTree, "gd-choice-hard");
  assert.deepEqual(hard.styles.role, ["radio_button"]);
  assert.deepEqual(hard.styles.tab_stop, [true]);
  assert.deepEqual(hard.styles.rounded, [12]);
  assert.deepEqual(hard.styles.px, [12]);
  assert.deepEqual(hard.styles.border_color, [env.theme.border]);
  assert.equal(hard.childrenList.some(el => el.styles.absolute), false);
  assert.ok(hard.styles.track_focus);
  assert.ok(hard.styles.active);
  hard.handlers.on_key_down({ keystroke: "space" }, cx);
  assert.equal(d.values.mode, "hard");
  assert.ok(cx.stopped >= 1);
  // Checkboxes in dialog
  const head = "a".repeat(40);
  route(env, ["rev-parse", "--verify", "-q", "HEAD"], () => ok(head));
  route(env, ["symbolic-ref", "-q", "--short", "HEAD"], () => ok("main"));
  env.props = { overlay: "dlg2-ov", action: { type: "deleteBranch", name: "feat" }, ctx: { root: "/r", current: "main", head, remotes: [] } };
  const d2 = new Dialog();
  d2.init(cx);
  const d2Tree = d2.render();
  const forceCheck = findById(d2Tree, "gd-check-force");
  assert.deepEqual(forceCheck.styles.role, ["check_box"]);
  assert.deepEqual(forceCheck.styles.tab_stop, [true]);
  assert.deepEqual(forceCheck.styles.rounded, [12]);
  assert.ok(forceCheck.styles.active);
  forceCheck.handlers.on_key_down({ keystroke: "enter" }, cx);
  assert.equal(d2.values.force, true);
  // Confirm exit uses OverlayMotion
  findById(d2Tree, "git-graph-dialog-enter").handlers.on_size_change({}, cx);
  start(0);
  d2.confirm(cx);
  const busy = findById(d2.render(), "gd-ok");
  assert.deepEqual(busy.styles.tab_stop, [false]);
  assert.deepEqual(busy.styles.disabled, [true]);
  assert.equal(busy.styles.cursor_pointer, undefined);
  await flush();
  assert.deepEqual(env.closed, ["set-ov", "upd-ov", "menu-ov"]);
  start(100);
  assert.deepEqual(env.closed, ["set-ov", "upd-ov", "menu-ov", "dlg2-ov"]);
});

test("U6e: diff.js and pane-header.js resolve palette() dynamically while syntax.js remains untouched", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  env.theme.accent = "#007aff";
  env.theme.foreground = "#ffffff";
  env.sharedStore["echo.system"] = { accent: 3 }; // macOS green accent override when active
  const viewer = {
    ...mods.diffMethods,
    path: "a.js",
    scope: "unstaged",
    files: [{ path: "a.js", unstaged: true, unstagedStats: { add: 1, del: 0 } }],
    diffFile() { return this.files[0]; },
    fullFile() { return false; },
    settings: { limits: { diff_lines: 100, line_length: 100 } },
  };
  const activeColor = viewer.inlineRow({ kind: "@", text: "@@ -1 +1 @@" }).styles.text_color[0];
  assert.notEqual(activeColor, "#007aff", "palette() should apply system accent override");
  env.panes = [{ pane: "p1", cwd: "/repo", status: "done", program: { name: "zsh", shell: true } }];
  env.props = { pane: "p1" };
  const header = { ...mods.paneHeaderMethods, FullFileButton: () => makeElement("btn") }.renderPaneHeader();
  assert.ok(header);
  const syntaxSrc = fs.readFileSync(path.join(ROOT, "syntax.js"), "utf8");
  assert.equal(syntaxSrc.includes("theme("), false);
  assert.equal(syntaxSrc.includes("palette("), false);
});

test("M9: Manygit picker & standalone detailsPane use Disclosure, closeDetail routes details close, commit rows use corner 6, and detail actions fade", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const start = motionTimers(cx);
  const Graph = await mods.loadGraph();
  const g = new Graph();
  g.init(cx);
  g.inlineDetails = false;
  g.context = g.key();
  const hash = "a".repeat(40);
  g.workspace = { root: "/ws", repos: [{ name: "r1", path: "/ws/r1" }] };
  g.opened = "/ws/r1";
  g.base = Array.from({ length: 24 }, (_, i) => ({
    hash: i === 0 ? hash : String(i).padStart(40, "b"), parents: [], author: "A", email: "a@b", time: 0, refs: [], subject: `C${i}`,
  }));
  g.build();
  g.selected = hash;
  g.details = { author: "A", email: "a@b", committer: "A", committed: 0, message: "First", files: [{ path: "f.txt", status: "M", add: 1, del: 0 }], more: 0 };

  const tree = g.render(cx);
  assert.ok(findById(tree, "graph-picker-disclosure"));
  assert.ok(findById(tree, "graph-details-disclosure"));
  assert.equal(findById(tree, "graph-details-disclosure").styles.h[0], 320);

  // Close button calls closeDetail and Disclosure plays exit fade while preserving content
  let closeCalls = 0;
  const origCloseDetail = g.closeDetail.bind(g);
  g.closeDetail = (c) => { closeCalls++; origCloseDetail(c); };
  findById(tree, "graph-details-close").handlers.on_click({}, cx);
  assert.equal(closeCalls, 1);
  assert.equal(g.selected, null);
  const exitingTree = g.render(cx);
  assert.equal(findById(exitingTree, "graph-details-disclosure").styles.h[0], 0);
  assert.ok(findById(exitingTree, "graph-details-disclosure-content"), "closingDetail keeps content visible during exit fade");
  findById(exitingTree, "graph-details-disclosure-phase-1").handlers.on_size_change({}, cx);
  start(0);
  start(140);
  assert.equal(findById(g.render(cx), "graph-details-disclosure-content"), null);

  const commitRow = g.row(0, env.theme, [env.theme.ansi1], "Code", 24);
  assert.deepEqual(commitRow.childrenList[0].styles.rounded, [commitRow.styles.h[0] / 2]);
  g.selected = hash;
  g.detailProgress = 1;
  g.rows = [{ lane: 0, segments: [] }];
  const dRow = g.detailRow({ key: "k1", kind: "file", height: 24, fullHeight: 24, commit: g.base[0], detailIndex: 0, file: { path: "a.txt", status: "M", add: 1, del: 0 } }, env.theme, "Code", 24, [env.theme.ansi1]);
  const body = dRow.childrenList[1];
  assert.deepEqual(body.childrenList[0].styles.rounded, [body.styles.h[0] / 2]);
  const repo = g.repoRow({ path: "/ws/r1", name: "r1" }, 0, true, env.theme);
  assert.deepEqual(repo.childrenList[0].styles.rounded, [repo.styles.h[0] / 2]);
  assert.deepEqual([repo.childrenList[0].styles.left, repo.childrenList[0].styles.right], [[20], [6]]);
  const actions = findById(dRow, "actions-k1");
  assert.equal(actions.styles.transition[0], "opacity");
  assert.deepEqual(actions.childrenList[0].styles.rounded_r, [body.styles.h[0] / 2]);
});

test("P1: noRepository uses local v2 folder icon", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const Changes = await mods.loadChanges();
  const view = new Changes();
  view.init({ mode: "sidebar" }, cx);
  view.context = view.contextKey();
  view.root = null;
  view.error = "Not a Git repository";
  const tree = view.render();
  assert.ok(findById(tree, "changes-no-repository"));
  const sidebarSrc = fs.readFileSync(path.join(ROOT, "views/sidebar.js"), "utf8");
  assert.ok(sidebarSrc.includes("mods/echo-files/icons/folder.svg"));
  assert.equal(sidebarSrc.includes("mods/files/folder.svg"), false);
});

test("M6 (Menu): on_open_change(false) mid-exit finishes OverlayMotion.dismiss and runs onClick; on_open_change(true) cancels dismiss", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { OverlayMotion } = await mods.loadInspectorHelpers();
  const { Menu, MenuOption } = await mods.loadViews();
  const start = motionTimers(cx);
  let open = true, clicks = 0, focused = 0;
  const focus = { focus() { focused++; } };
  const motion = new OverlayMotion();
  const renderMenu = () => Menu({
    id: "m",
    open,
    motion,
    focus,
    navigation: { at: -1 },
    trigger: makeElement("trig"),
    onOpenChange: (v) => { open = v; },
    children: [MenuOption({ id: "o1", label: "One", onClick: () => { clicks++; } })],
  });

  // 1. on_open_change(false) while motion.exiting === true must NOT cancel dismiss or drop onClick
  const pop = renderMenu();
  findById(pop.styles.content[0], "m-motion-enter").handlers.on_size_change({}, cx);
  start(0);
  assert.equal(motion.visible, true);
  findById(pop.styles.content[0], "o1").handlers.on_click({}, cx);
  assert.equal(motion.exiting, true);
  assert.equal(clicks, 0);
  pop.handlers.on_open_change(false, cx);
  assert.equal(open, true, "Popover close event mid-exit must not synchronously unmount");
  assert.equal(motion.exiting, true);
  start(100);
  assert.equal(clicks, 1);
  assert.equal(open, false);
  assert.equal(motion.exiting, false);

  // 2. on_open_change(true) while motion.exiting === true cancels dismiss and keeps menu open
  open = true;
  const pop2 = renderMenu();
  findById(pop2.styles.content[0], "m-motion-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(pop2.styles.content[0], "o1").handlers.on_click({}, cx);
  assert.equal(motion.exiting, true);
  pop2.handlers.on_open_change(true, cx);
  assert.equal(motion.exiting, false);
  assert.equal(motion.visible, true);
  assert.equal(open, true);
  assert.ok(focused >= 1);
  assert.throws(() => start(100), /expected a 100 ms timer/);
  assert.equal(clicks, 1);
});

test("R4 (selectEmbeddedContext): single switch + close() and double switch before after(0) cancel every watchFolder promise", async () => {
  const env = makeEnv(), mods = await loadModules(env);
  const watches = [];
  env.watchFolder = (dir) => {
    const w = Object.assign(new Promise(() => {}), {
      dir,
      cancelled: false,
      cancel() { this.cancelled = true; },
    });
    watches.push(w);
    return w;
  };
  env.spaces = [{ id: "s1", active: true, folder: "/repo", tabs: [{ id: "t1", active: true }] }];
  validRepo(env);
  const Changes = await mods.loadChanges();

  // 1. selectEmbeddedContext + immediate close() before after(0)
  {
    const cx = makeCx(env);
    motionTimers(cx);
    const view = new Changes();
    view.init({ mode: "sidebar", embedded: true }, cx);
    await flush();
    const repoWatches = () => watches.filter(w => w.dir === "/repo");
    assert.equal(repoWatches().length, 1);
    assert.ok(view.watched?.pending);
    view.selectEmbeddedContext(JSON.stringify({ cwd: "/repo-2", on: null }), cx);
    view.close();
    assert.ok(watches.every(w => w.cancelled === true));
  }

  // 2. double selectEmbeddedContext before after(0)
  {
    watches.length = 0;
    const cx = makeCx(env);
    const start = motionTimers(cx);
    const view = new Changes();
    view.init({ mode: "sidebar", embedded: true }, cx);
    await flush();
    const repoWatches = () => watches.filter(w => w.dir.startsWith("/repo"));
    assert.equal(repoWatches().length, 1);
    view.selectEmbeddedContext(JSON.stringify({ cwd: "/repo-2", on: null }), cx);
    const extraWatch = env.watchFolder("/repo-2");
    view.watched = { root: "/repo-2", pending: extraWatch };
    view.selectEmbeddedContext(JSON.stringify({ cwd: "/repo-3", on: null }), cx);
    assert.equal(repoWatches().length, 2);
    start(0);
    assert.ok(repoWatches().every(w => w.cancelled === true));
    assert.equal(view.retiredWatches.size, 0);
    view.close();
  }
});

test("R4 (RefreshRows.token): BetterChanges.close() invalidates queued RefreshRows prime callbacks with 0 notifies and 0 active timers", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const queue = [];
  cx.timer.after = (ms, fn) => {
    const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
    queue.push(timer);
    return timer;
  };
  cx.timer.every = (ms, fn) => {
    const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
    queue.push(timer);
    return timer;
  };
  env.spaces = [{ id: "s1", active: true, folder: "/repo", tabs: [{ id: "t1", active: true }] }];
  validRepo(env);
  const Changes = await mods.loadChanges();
  const view = new Changes();
  view.init({ mode: "sidebar", embedded: true }, cx);
  view.context = view.contextKey();
  view.root = "/repo";
  view.view = "flat";
  view.files = [{ path: "a.js", unstaged: true, unstagedStatus: "M", unstagedStats: { add: 1, del: 0 } }];
  view.renderChanges(undefined, false, env.theme);

  // Trigger RefreshRows add/remove/group transitions so both groupMotion & fileMotion emit prime drivers
  view.files = [
    { path: "b.js", staged: true, stagedStatus: "A", stagedStats: { add: 2, del: 0 } },
    { path: "c.js", unstaged: true, unstagedStatus: "A", unstagedStats: { add: 3, del: 0 } },
  ];
  const tree = view.renderChanges(undefined, false, env.theme);
  const drivers = findAll(tree, e => typeof e.handlers?.on_size_change === "function" && String(e.elementId).includes("-refresh-"));
  assert.ok(drivers.length >= 2, `expected both groupMotion and fileMotion refresh drivers, got: ${JSON.stringify(drivers.map(d => d.elementId))}`);

  // Queue prime after(0) timers via on_size_change, then close() before timers fire
  for (const d of drivers) d.handlers.on_size_change({}, cx);
  view.close();
  const notifiesAtClose = cx.notifies;
  for (const timer of [...queue]) {
    if (!timer.cancelled && !timer.fired) {
      timer.fired = true;
      timer.fn(cx);
    }
  }
  assert.equal(cx.notifies, notifiesAtClose, "0 post-close cx.notify() calls expected");
  assert.equal(queue.filter(t => !t.cancelled && !t.fired).length, 0, "0 active timers expected after close()");
  assert.equal(view.render(), null);
});

test("R8: BetterChanges.indexAction and commit() drop stale work across startNewContext() and A->B->A switches", async () => {
  const env = makeEnv();
  const mods = await loadModules(env), cx = makeCx(env);
  const Changes = await mods.loadChanges();
  const view = new Changes();
  view.init({ mode: "sidebar", embedded: true }, cx);
  let cwd = "/repo-a";
  view.contextKey = () => JSON.stringify({ cwd, on: null });
  view.context = view.contextKey();
  view.root = "/repo-a";
  view.input = { value: "msg", set_value(v) { this.value = v; } };
  view.message = "msg";
  view.stagedCount = 1;
  let refreshes = 0;
  view.refresh = () => { refreshes++; };

  // 1. indexAction on /repo-a -> startNewContext(/repo-b) resets busy & allows /repo-b action
  const deferred = [];
  route(env, ["--literal-pathspecs", "add"], (_bin, _args, opts) => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    deferred.push({ cwd: opts.cwd, resolve });
    return promise;
  });
  view.indexAction("stage", "a.txt", cx);
  assert.equal(view.busy, true);
  await flush();
  assert.equal(deferred.length, 1);

  cwd = "/repo-b";
  view.startNewContext(view.contextKey(), false);
  view.root = "/repo-b";
  assert.equal(view.busy, false, "clearRepository() must reset busy across context switches");

  view.indexAction("stage", "b.txt", cx);
  assert.equal(view.busy, true);
  await flush();
  assert.equal(deferred.length, 2);

  deferred[0].resolve(fail("fatal: stale A"));
  await flush();
  assert.equal(view.busy, true, "stale /repo-a completion must not clear /repo-b busy");
  assert.equal(view.note, null);
  assert.equal(refreshes, 0);

  deferred[1].resolve(ok(""));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(refreshes, 1);

  // 2. Rapid A -> B -> A while A#1 is pending does not let A#1 clobber A#2
  cwd = "/repo-a";
  view.startNewContext(view.contextKey(), false);
  view.root = "/repo-a";
  view.reload = undefined;
  delete env.sharedStore["echo-git.reload"];
  view.indexAction("stage", "a1.txt", cx);
  assert.equal(view.busy, true);
  await flush();
  const staleA1 = deferred[2];

  cwd = "/repo-b";
  view.startNewContext(view.contextKey(), false);
  cwd = "/repo-a";
  view.startNewContext(view.contextKey(), false);
  view.root = "/repo-a";
  view.indexAction("stage", "a2.txt", cx);
  assert.equal(view.busy, true);
  await flush();
  const currentA2 = deferred[3];

  staleA1.resolve(fail("fatal: stale A#1"));
  await flush();
  assert.equal(view.busy, true, "stale A#1 must not clear A#2 busy");
  assert.equal(view.note, null, "stale A#1 must not overwrite A#2 note");
  assert.equal(view.reload, undefined);

  currentA2.resolve(ok(""));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(typeof view.reload, "number");

  // 3. Symmetric commit() across startNewContext()
  const commitCalls = [];
  route(env, ["commit"], (_bin, _args, opts) => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    commitCalls.push({ cwd: opts.cwd, resolve });
    return promise;
  });
  view.message = "commit msg";
  view.stagedCount = 1;
  view.commit(cx);
  assert.equal(view.busy, true);
  assert.equal(view.operation, "commit");
  await flush();
  assert.equal(commitCalls.length, 1);

  cwd = "/repo-b";
  view.startNewContext(view.contextKey(), false);
  view.root = "/repo-b";
  assert.equal(view.busy, false);
  assert.equal(view.operation, null);

  view.message = "commit B";
  view.stagedCount = 1;
  view.commit(cx);
  assert.equal(view.busy, true);
  assert.equal(view.operation, "commit");
  await flush();
  assert.equal(commitCalls.length, 2);

  const reloadsBeforeStale = env.sharedStore["echo-git.reload"];
  commitCalls[0].resolve(fail("fatal: stale commit A"));
  await flush();
  assert.equal(view.busy, true, "stale commit A must not clear commit B busy");
  assert.equal(view.operation, "commit");
  assert.equal(view.note, null);
  assert.equal(env.sharedStore["echo-git.reload"], reloadsBeforeStale);

  commitCalls[1].resolve(ok(""));
  await flush();
  assert.equal(view.busy, false);
  assert.equal(view.operation, null);
});

test("Graph.animateDetail snaps and cancels timers >100ms when reduceMotion flips false -> true mid-transition", async () => {
  const { env, graph, cx, render, start } = await graphFixture();
  const scheduled = [];
  const origAfter = cx.timer.after;
  cx.timer.after = (ms, fn) => { const t = origAfter(ms, fn); scheduled.push(t); return t; };
  const commit = { hash: "abc12345", subject: "Fix", refs: [] };
  graph.commits = [commit];
  graph.index = new Map([[commit.hash, 0]]);
  graph.commitDetails = new Map([[JSON.stringify([null, "/repo", commit.hash]), { message: "Fix", files: [] }]]);
  graph.detailReads = new Map();
  graph.details = { message: "Fix", files: [] };

  // 1. Seed detail enter with reduceMotion=false, then flip true before detailStart prime fires
  graph.pick(commit, cx);
  assert.ok(graph.detailMotion?.seed);
  const frame = render();
  env.sharedStore["echo.system"] = { reduceMotion: true };
  findById(frame, `detail-enter-${commit.hash}`).handlers.on_size_change({}, cx);
  start(0);
  assert.equal(graph.detailMotion, null, "detailStart prime clears seed detailMotion when reduceMotion flips true");
  assert.equal(scheduled.some(t => !t.cancelled && t.ms > 100), false);

  // 2. Active exit timer (>100ms) is cancelled and snapped on render() if reduceMotion flips true
  env.sharedStore["echo.system"] = { reduceMotion: false };
  graph.selected = commit.hash;
  graph.detailProgress = 1;
  graph.animateDetail(0, cx);
  assert.ok(graph.detailMotion?.exit);
  const exitTimer = graph.detailMotion.timer;
  assert.equal(exitTimer.ms, 140);
  env.sharedStore["echo.system"] = { reduceMotion: true };
  graph.render(cx);
  assert.equal(exitTimer.cancelled, true, "render() cancels 140ms exit timer when reduceMotion turns true");
  assert.equal(graph.detailMotion, null);
  assert.equal(graph.selected, null);
  assert.equal(graph.detailProgress, 0);

  // 3. Post-close Graph.pick() is a safe no-op even after handle is released and nulled
  graph.detailSelection = null;
  graph.close();
  assert.equal(graph.handle, null);
  graph.pick(commit, cx);
  assert.equal(graph.detailSelection, null);
  assert.equal(graph.selected, null);
});

test("mid-exit guard: echo-git Menu and context Menu ignore hover and key navigation while exiting or closed", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { OverlayMotion } = await mods.loadInspectorHelpers();
  const { Menu, MenuOption } = await mods.loadViews();
  const GitMenu = await mods.loadMenu();
  const start = motionTimers(cx);

  // 1. changes/views/ui.js Menu ignores on_hover and on_key_down while motion.exiting === true
  let open = true, clicks = 0;
  const navigation = { at: 0 };
  const motion = new OverlayMotion();
  const renderSidebarMenu = () => Menu({
    id: "m-exit",
    open,
    motion,
    focus: { focus() {} },
    navigation,
    trigger: makeElement("trig"),
    onOpenChange: (v) => { open = v; },
    children: [
      MenuOption({ id: "o1", label: "One", onClick: () => { clicks++; } }),
      MenuOption({ id: "o2", label: "Two", onClick: () => { clicks++; } }),
    ],
  });
  const pop = renderSidebarMenu();
  findById(pop.styles.content[0], "m-exit-motion-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(pop.styles.content[0], "o1").handlers.on_click({}, cx);
  assert.equal(motion.exiting, true);

  const exitingTree = renderSidebarMenu().styles.content[0];
  const notifiesBefore = cx.notifies, stoppedBefore = cx.stopped;
  findById(exitingTree, "o2").handlers.on_hover(true, cx);
  exitingTree.handlers.on_key_down({ key: "down" }, cx);
  exitingTree.handlers.on_key_down({ key: "enter" }, cx);
  exitingTree.handlers.on_key_down({ key: "escape" }, cx);
  assert.equal(navigation.at, 0);
  assert.equal(cx.notifies, notifiesBefore);
  assert.equal(cx.stopped, stoppedBefore);

  // Mid-exit cancel restores hover and key navigation
  pop.handlers.on_open_change(true, cx);
  assert.equal(motion.exiting, false);
  const reopened = renderSidebarMenu().styles.content[0];
  findById(reopened, "o2").handlers.on_hover(true, cx);
  assert.equal(navigation.at, 1);

  // 2. echo-git/menu.js Menu ignores on_hover and on_key_down while motion.exiting === true or closed === true
  let scrollCalls = 0;
  const menu = makeGraphMenu(GitMenu, env, cx, {
    closed: false,
    motion: new OverlayMotion(),
    at: 0,
    scrollbarHovered: false,
    scroll: { scroll_to_item() { scrollCalls++; }, release() {} },
    handle: { focus() {}, release() {} },
    items: Array.from({ length: 20 }, (_, i) => ({
      label: `Item ${i}`,
      icon: "branch",
      action: { type: "showChanges" },
    })),
  });
  const enterTree = menu.render(cx);
  findById(enterTree, "git-graph-menu-enter").handlers.on_size_change({}, cx);
  start(0);
  assert.equal(menu.motion.visible, true);
  menu.dismiss(cx);
  assert.equal(menu.motion.exiting, true);

  const exitMenuTree = menu.render(cx);
  const gm1 = findById(exitMenuTree, "gm-1");
  const card = findById(exitMenuTree, "git-graph-menu");
  const notifiesBeforeGm = cx.notifies, stoppedBeforeGm = cx.stopped;
  gm1.handlers.on_hover(true, cx);
  card.handlers.on_hover(true, cx);
  card.handlers.on_key_down({ key: "down" }, cx);
  card.handlers.on_key_down({ key: "enter" }, cx);
  assert.equal(menu.at, 0);
  assert.equal(menu.scrollbarHovered, false);
  assert.equal(scrollCalls, 0);
  assert.equal(cx.notifies, notifiesBeforeGm);
  assert.equal(cx.stopped, stoppedBeforeGm);

  menu.motion.cancelDismiss(cx);
  menu.closed = true;
  const notifiesAtClosed = cx.notifies;
  gm1.handlers.on_hover(true, cx);
  card.handlers.on_hover(true, cx);
  card.handlers.on_key_down({ key: "down" }, cx);
  assert.equal(menu.at, 0);
  assert.equal(menu.scrollbarHovered, false);
  assert.equal(scrollCalls, 0);
  assert.equal(cx.notifies, notifiesAtClosed);
});

test("2E-1..3 mid-exit & closed guards: Dialog, Settings, and Update ignore edits, clicks, and keys while exiting or closed", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  let focusCalls = 0;
  cx.focus_handle = () => ({ focus() { focusCalls++; }, release() {} });
  let clipboardCalls = 0, urlCalls = 0;
  cx.write_to_clipboard = () => { clipboardCalls++; };
  cx.open_url = () => { urlCalls++; };
  const start = motionTimers(cx);
  const Dialog = await mods.loadDialog(), Settings = await mods.loadSettings(), { Update } = await mods.loadUpdate();

  // 1. Dialog (2E-1): radio, checkbox, input, buttons, and root keys guarded during exiting & closed
  const head = "a".repeat(40);
  route(env, ["rev-parse", "--verify", "-q", "HEAD"], () => ok(head));
  route(env, ["symbolic-ref", "-q", "--short", "HEAD"], () => ok("main"));
  env.props = { overlay: "dlg-2e", action: { type: "reset" }, ctx: { root: "/r", current: "main", remotes: [] } };
  const d = new Dialog();
  d.init(cx);
  const dTree = d.render();
  findById(dTree, "git-graph-dialog-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(dTree, "gd-cancel").handlers.on_click({}, cx);
  assert.equal(d.motion.exiting, true);
  const exitingDialog = d.render();
  const notifiesBeforeD = cx.notifies, stoppedBeforeD = cx.stopped;
  findById(exitingDialog, "gd-choice-hard").handlers.on_click({}, cx);
  findById(exitingDialog, "gd-choice-hard").handlers.on_key_down({ keystroke: "space" }, cx);
  findById(exitingDialog, "gd-ok").handlers.on_click({}, cx);
  findById(exitingDialog, "gd-ok").handlers.on_key_down({ keystroke: "enter" }, cx);
  exitingDialog.handlers.on_key_down({ keystroke: "enter" }, cx);
  assert.equal(d.values.mode, "mixed");
  assert.equal(cx.notifies, notifiesBeforeD);
  assert.equal(cx.stopped, stoppedBeforeD);
  d.close();
  assert.equal(d.render(), null);

  env.props = { overlay: "dlg-2e-chk", action: { type: "deleteBranch", name: "feat" }, ctx: { root: "/r", current: "main", head, remotes: [] } };
  const dCheck = new Dialog();
  dCheck.init(cx);
  const dCheckTree = dCheck.render();
  findById(dCheckTree, "git-graph-dialog-enter").handlers.on_size_change({}, cx);
  start(0);
  dCheckTree.handlers.on_key_down({ keystroke: "escape" }, cx);
  assert.equal(dCheck.motion.exiting, true);
  findById(dCheck.render(), "gd-check-force").handlers.on_click({}, cx);
  findById(dCheck.render(), "gd-check-force").handlers.on_key_down({ keystroke: "space" }, cx);
  assert.equal(dCheck.values.force, false);
  dCheck.close();

  env.props = { overlay: "dlg-2e-in", action: { type: "createBranch", short: "aaaaaaa" }, ctx: { root: "/r", current: "main", remotes: [] } };
  const dInput = new Dialog();
  dInput.init(cx);
  const dInputTree = dInput.render();
  findById(dInputTree, "git-graph-dialog-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(dInputTree, "gd-cancel").handlers.on_click({}, cx);
  assert.equal(dInput.motion.exiting, true);
  const inp = dInput.inputs[0].state;
  const notifiesBeforeIn = cx.notifies;
  inp.value = () => "bad-branch";
  inp.handlers.change({}, cx);
  inp.handlers.blur({}, cx);
  assert.equal(dInput.values.name, "");
  assert.equal(cx.notifies, notifiesBeforeIn);
  dInput.close();

  // 2. Settings (2E-2): #gs-tags, input change/submit, focusTimer, root keys guarded during exiting & closed
  env.props = { overlay: "set-2e" };
  env.sharedStore["echo-git.tags"] = false;
  env.sharedStore["echo-git.depth"] = 2;
  const s = new Settings();
  s.init(cx);
  const sTree = s.render();
  findById(sTree, "git-graph-settings-enter").handlers.on_size_change({}, cx);
  start(0);
  s.dismiss(cx);
  assert.equal(s.motion.exiting, true);
  const exitingSettings = s.render();
  const notifiesBeforeS = cx.notifies;
  findById(exitingSettings, "gs-tags").handlers.on_click({}, cx);
  s.state.value = () => "5";
  s.state.handlers.change({}, cx);
  exitingSettings.handlers.on_key_down({ keystroke: "escape" }, cx);
  assert.equal(env.sharedStore["echo-git.tags"], false);
  assert.equal(env.sharedStore["echo-git.depth"], 2);
  assert.equal(cx.notifies, notifiesBeforeS);
  s.close();
  assert.equal(s.render(), null);

  // 3. Update (2E-3): #gu-stop, #gu-later, #gu-page, #gu-copy, root keys guarded during exiting & closed
  env.props = { overlay: "upd-2e" };
  env.sharedStore["echo-git.update"] = {};
  const u = new Update();
  u.init(cx);
  const uTree = u.render();
  findById(uTree, "git-graph-update-enter").handlers.on_size_change({}, cx);
  start(0);
  findById(uTree, "gu-later").handlers.on_click({}, cx);
  assert.equal(u.motion.exiting, true);
  const exitingUpdate = u.render();
  const stoppedBeforeU = cx.stopped;
  findById(exitingUpdate, "gu-stop").handlers.on_click({}, cx);
  findById(exitingUpdate, "gu-page").handlers.on_click({}, cx);
  findById(exitingUpdate, "gu-copy").handlers.on_click({}, cx);
  exitingUpdate.handlers.on_key_down({ keystroke: "escape" }, cx);
  assert.equal(env.sharedStore["echo-git.update"].off, undefined);
  assert.equal(urlCalls, 0);
  assert.equal(clipboardCalls, 0);
  assert.equal(cx.stopped, stoppedBeforeU);
  u.close();
  assert.equal(u.render(), null);
});

test("Stage and Unstage check live conflicts before any single or bulk mutation", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const conflict = "merge[1]\nfile";
  const view = makeView(env, mods, { root: "/repo", hasHead: true, refresh() { this.refreshes++; }, refreshes: 0 });
  view.context = view.contextKey();
  const files = Array.from({ length: 205 }, (_, i) => ({ path: "file[" + i + "]", staged: true, unstaged: true }));
  view.settings.limits.files = 1;
  let result;
  const writes = [];
  view.git = async args => {
    if (args.includes("--diff-filter=U")) {
      assert.ok(args.includes("-z"));
      return result;
    }
    writes.push([...args]);
    return ok("");
  };
  for (const action of ["stage", "unstage"]) {
    view.storeStatus("/repo", null, { files, hasHead: true });
    for (const path of [undefined, files[0].path]) {
      for (result of [fail("read error"), ok(conflict + "\0")]) {
        const before = view.refreshes;
        view.indexAction(action, path, cx);
        await flush();
        assert.equal(view.refreshes, before + 1);
        assert.match(view.note, /conflict/i);
        assert.equal(writes.length, 0);
      }
    }
    view.storeStatus("/repo", null, { files: [...files, { path: conflict, conflict: true }], hasHead: true });
    result = ok(conflict + "\0");
    view.indexAction(action, conflict, cx);
    await flush();
    assert.equal(writes.length, 0);
    view.indexAction(action, undefined, cx);
    await flush();
    assert.equal(writes.length, 2);
    assert.ok(writes.every(args => args[0] === "--literal-pathspecs"));
    assert.deepEqual(writes.flatMap(args => args.slice(args.indexOf("--") + 1)), files.map(f => f.path));
    writes.length = 0;
  }
});

test("Diff watches batch 750 ms, rerun once after a busy read, and resume on show", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const tab = { id: "diff", active: true };
  env.spaces = [{ id: "s", active: true, tabs: [tab] }];
  env.panes = [{ pane: "pane", tab: "diff", mod: "echo-git" }];
  env.sharedStore["echo-git.diff-tabs"] = { s: { tab: "diff", pane: "pane" } };
  const view = makeView(env, mods, { mode: "diff", diffSpace: "s", root: "/repo", files: [] });
  view.context = view.contextKey();
  let event, finish, reads = 0;
  const timers = [];
  env.watchFolder = () => new Promise(resolve => { event = resolve; });
  cx.timer.after = (ms, fn) => { const task = { ms, fn, cancel() {} }; timers.push(task); return task; };
  view.readRepository = () => { reads++; return new Promise(resolve => { finish = resolve; }); };
  view.watch("/repo", cx);
  await flush();
  const change = async () => { event(["changed"]); await flush(); };
  await change();
  await change();
  assert.deepEqual(timers.map(t => t.ms), [750]);
  assert.equal(reads, 0);
  timers.pop().fn(cx);
  await flush();
  await change();
  await change();
  assert.equal(view.queued, true);
  finish();
  await flush();
  assert.equal(reads, 2);
  finish();
  await flush();
  for (const hidden of ["tab", "window"]) {
    if (hidden === "tab") tab.active = false;
    else env.visible = false;
    await change();
    view.refresh(cx);
    assert.equal(view.stale, true);
    assert.equal(timers.length, 0);
    const before = reads;
    tab.active = env.visible = true;
    view.render(cx);
    view.render(cx);
    assert.deepEqual(timers.map(t => t.ms), [0]);
    timers.pop().fn(cx);
    await flush();
    assert.equal(reads, before + 1);
    finish();
    await flush();
  }
});

test("Source snapshots keep equal units and retire watches as the same space changes scope and folder", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const { sourceSnapshots: snaps, sourcePlace, warmSourceSnapshots, SOURCE_SCOPE } = await mods.loadSourceSnapshots();
  const space = { id: "s", active: true, tabs: [] };
  env.spaces = [space];
  env.visible = false;
  const cancelled = [];
  env.watchFolder = path => {
    let resolve;
    const watch = new Promise(r => { resolve = r; });
    watch.cancel = () => { cancelled.push(path); resolve([]); };
    return watch;
  };
  for (let i = 0; i < 40; i++) {
    space.folder = "/repo" + Math.floor(i / 2);
    const scope = env.sharedStore[SOURCE_SCOPE] = i % 2 ? "current" : "all";
    const item = sourcePlace(space, { scope });
    warmSourceSnapshots(cx);
    snaps.select(item.key);
    const unit = { root: space.folder, state: "ready", graph: { head: "h", current: "main",
      base: [{ hash: "h", refs: ["main"] }], limit: 300, hasMore: false },
      working: { branch: "main", files: [{ path: "f", staged: true, add: 1, del: 0 }] } };
    snaps.publish(item, unit, cx);
    const before = cx.notifies;
    snaps.publish(item, structuredClone(unit), cx);
    assert.equal(snaps.get(item.key), unit);
    assert.equal(cx.notifies, before);
    for (const change of [u => u.working.files[0].add++, u => u.graph.base[0].refs.push("tag"),
      u => u.graph.hasMore = true]) {
      const next = structuredClone(unit);
      change(next);
      assert.equal(snaps.same(unit, next), false);
    }
    assert.equal(snaps.watches.size, 1);
    await flush();
  }
  assert.equal(cancelled.length, 39);
});

test("Graph keeps its key map and static rows through interpolated detail heights", async () => {
  const { graph, render } = await graphFixture();
  graph.commits = scrollbarHistory().slice(0, 4);
  graph.selected = graph.commits[0].hash;
  graph.detailProgress = 1;
  graph.details = { files: [{ path: "file", add: 1, del: 2 }] };
  graph.detailMotion = { at: Date.now() };
  render();
  const geometry = graph.listGeometry, descriptors = graph.descriptorCache.descriptors;
  const { byKey, rows, sizes } = geometry;
  const last = rows.at(-1), row = rows.find(row => row.commit);
  const before = row.height, oldBottom = last.bottom;
  graph.detailMotion.at -= 80;
  render();
  assert.equal(graph.descriptorCache.descriptors, descriptors);
  assert.equal(graph.listGeometry.byKey, byKey);
  assert.equal(graph.listGeometry.rows.at(-1), last);
  assert.equal(graph.listGeometry.sizes, sizes);
  assert.ok(row.height > before && last.bottom > oldBottom);
  graph.scrollHandle = { offset: () => ({ y: rows.at(-2).bottom }) };
  assert.equal(graph.commitAtPointer({ local_position: { y: 0 } }, rows), graph.commits.at(-1));
});

test("Manygit cancels removed repository watches before a pending event arrives", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const graph = new (await mods.loadGraph())();
  graph.watched = new Map();
  const cancelled = [];
  env.watchFolder = path => {
    let resolve;
    const watch = new Promise(r => { resolve = r; });
    watch.cancel = () => { cancelled.push(path); resolve([]); };
    return watch;
  };
  const repos = paths => graph.watchRepos(paths.map(path => ({ path })), cx);
  repos(["/a", "/b"]);
  await flush();
  const retained = graph.watched.get("/b");
  repos(["/b"]);
  repos(["/a", "/b"]);
  await flush();
  assert.deepEqual(cancelled, ["/a/.git"]);
  assert.equal(graph.watched.get("/b"), retained);
  assert.ok(graph.watched.get("/a").pending);
  graph.close();
  assert.deepEqual(cancelled, ["/a/.git", "/b/.git", "/a/.git"]);
});

test("hidden Git palette commands reveal Source Control and apply once after mount", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  env.spaces = [{ id: "s", active: true, folder: "/repo", tabs: [] }];
  env.layout = { id: "inspector", active: "files" };
  const Mod = await mods.loadModEntry();
  env.props = { role: "snapshots" };
  const warmer = new Mod();
  warmer.init(null, cx);
  await flush();
  env.commandWaiter("flat");
  await flush();
  assert.deepEqual(env.commands.map(([name]) => name), ["echo-chrome.show-source-control"]);
  env.layout.active = "source-control";
  env.props = { glassInspector: true };
  const visible = new Mod();
  visible.init(null, cx);
  await flush();
  assert.equal(visible.part.changes.view, "flat");
  assert.equal(env.sharedStore["echo-git.pending-commands"], null);
  visible.close(cx);
  warmer.close(cx);
});

test("retiring an index action during the conflict probe prevents a late write even back in the same repo", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const view = makeView(env, mods, { root: "/repo", hasHead: true });
  view.context = view.contextKey();
  const calls = [];
  let finish;
  view.git = args => {
    calls.push([...args]);
    return new Promise(resolve => { finish = resolve; });
  };
  view.indexAction("stage", "a.txt", cx);
  await flush();
  view.startNewContext("next");
  view.startNewContext(view.contextKey());
  finish(ok(""));
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(view.note, null);
  assert.equal(env.sharedStore["echo-git.reload"], undefined);
});

test("hide then mod.open Git re-enters the Source Control panel through inspector motion", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  env.layout = JSON.parse(fs.readFileSync(path.join(ROOT, "../../../layouts/echo.json"), "utf8"));
  env.sharedStore.layout = "echo";
  env.spaces = [{ id: "s", active: true, tabs: [] }];
  const { findLayoutNode, showInspector, schedulePanelFinish } = await mods.loadInspectorHelpers();
  const node = findLayoutNode(env.layout, "inspector"), stack = findLayoutNode(node, "inspector-body");
  node.hidden = false;
  stack.active = "files";
  env.run = (name, args) => {
    if (name === "layout.hide") node.hidden = true;
    if (name === "layout.show") node.hidden = false;
    if (name === "layout.select") stack.active = args.child;
  };
  cx.timer.after = (_ms, finish) => ({ finish });
  showInspector(null);
  const exit = schedulePanelFinish(cx);
  exit.finish();
  assert.equal(node.hidden, true);
  const Mod = await mods.loadModEntry();
  env.props = { overlay: "key" };
  new Mod().init(env.props, cx);
  await flush();
  assert.equal(node.hidden, false);
  assert.equal(stack.active, "source-control");
  assert.equal(env.sharedStore["echo.inspector-motion"].kind, "enter");
  exit.finish();
  assert.equal(node.hidden, false);
  assert.deepEqual(env.closed, ["key"]);
});

test("Manygit merges hidden watch events and drops removed repos before the visible catch-up", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const graph = new (await mods.loadGraph())();
  graph.watched = new Map();
  graph.workspace = { root: "/ws" };
  graph.statuses = new Map();
  const events = new Map();
  env.watchFolder = path => {
    let resolve;
    const watch = new Promise(r => { resolve = r; });
    events.set(path, resolve);
    watch.cancel = () => resolve([]);
    return watch;
  };
  graph.watchRepos([{ path: "/a" }, { path: "/b" }], cx);
  await flush();
  env.visible = false;
  for (let i = 0; i < 3; i++) {
    for (const [path, event] of events) event([path + "/HEAD"]);
    await flush();
    graph.refreshWatchedRepos(cx);
  }
  assert.equal(env.execs.length, 0);
  graph.watchRepos([{ path: "/b" }], cx);
  env.visible = true;
  graph.refreshWatchedRepos(cx);
  graph.refreshWatchedRepos(cx);
  await flush();
  assert.equal(env.execs.filter(e => e.args.includes("status")).length, 1);
  assert.ok(env.execs.every(e => e.opts.cwd === "/b"));
  graph.close();
});

test("Source Control foreground snapshots refresh once after a hidden repository watch burst", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const SourceControl = await mods.loadSourceControl();
  env.spaces = [{ id: "s", active: true, folder: "/repo", tabs: [] }];
  validRepo(env);
  route(env, ["remote"], () => ok(""));
  const events = new Map();
  env.watchFolder = path => {
    let resolve;
    const watch = new Promise(r => { resolve = r; });
    events.set(path, resolve);
    watch.cancel = () => resolve([]);
    return watch;
  };
  const sc = new SourceControl();
  sc.init(cx);
  await flush();
  sc.selectSource(cx);
  assert.ok(events.has("/repo"));
  const start = env.execs.length;
  env.visible = false;
  for (let i = 0; i < 3; i++) {
    events.get("/repo")(["/repo/changed"]);
    await flush();
    sc.selectSource(cx);
    sc.changes.follow(cx);
  }
  assert.equal(env.execs.length, start);
  env.visible = true;
  sc.selectSource(cx);
  sc.selectSource(cx);
  await flush();
  sc.selectSource(cx);
  await flush();
  assert.equal(env.execs.slice(start).filter(e => e.args.includes("--show-toplevel")).length, 1);
  sc.close(cx);
});

test("standalone Graph folds hidden worktree and ref watches into one full visible refresh", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  env.props = { role: "graph", folder: "/repo" };
  validRepo(env);
  route(env, ["remote"], () => ok(""));
  let event;
  env.watchFolder = () => Object.assign(new Promise(resolve => { event = resolve; }), { cancel() {} });
  const graph = new (await mods.loadGraph())();
  graph.init(cx);
  await flush();
  const start = env.execs.length;
  env.visible = false;
  for (const path of ["/repo/work", "/repo/.git/HEAD", "/repo/other"]) {
    event([path]);
    await flush();
    graph.render(cx);
  }
  assert.equal(env.execs.length, start);
  env.visible = true;
  const fire = motionTimers(cx);
  graph.render(cx);
  graph.render(cx);
  fire(0);
  await flush();
  assert.equal(env.execs.slice(start).filter(e => e.args.includes("--show-toplevel")).length, 1);
  graph.close();
});

test("minimizing during the conflict preflight rechecks the index before a deferred stage", async () => {
  const env = makeEnv(), mods = await loadModules(env), cx = makeCx(env);
  const view = makeView(env, mods, { root: "/repo", conflictPaths: [] });
  view.context = view.contextKey();
  view.refresh = () => {};
  const first = defer(env, ["diff", "--name-only", "--diff-filter=U"]);
  view.indexAction("stage", undefined, cx);
  await flush();
  env.visible = false;
  first.resolve(ok(""));
  await flush();
  assert.equal(env.execs.length, 1);
  route(env, ["diff", "--name-only", "--diff-filter=U"], () => ok("merge.txt\0"));
  env.visible = true;
  (await mods.loadInspectorHelpers()).windowVisible();
  await flush();
  assert.equal(env.execs.length, 2);
  assert.match(view.note, /conflicts changed/);
  assert.equal(env.execs.some(e => e.args.includes("add")), false);
});

test("Git menu Return dispatch uses the focused body context in Source Control and standalone Changes", async () => {
  const env = makeEnv(), cx = makeCx(env), mods = await loadModules(env);
  const keys = [];
  cx.bind_keys = bindings => keys.push(...bindings);
  const Source = await mods.loadSourceControl(), Changes = await mods.loadChanges();
  const source = new Source();
  source.init(cx);
  const action = "echo-git.menu-confirm", context = "EchoGitMenu";
  const bound = () => keys.filter(b => b.keystroke === "enter" && b.action === action && b.context === context);
  assert.equal(bound().length, 1);
  const standalone = new Changes();
  standalone.init({ mode: "sidebar" }, cx);
  assert.equal(bound().length, 2);
  source.remoteNames = [];
  for (const [draw, motion, navigation, commit] of [
    [() => source.scopeMenu(env.theme), source.scopeMotion, "scopeNavigation", () => source.scopeMode],
    [() => source.moreMenu(), source.moreMotion, "moreNavigation", () => source.changes.diffLayout],
  ]) {
    source.state = "ready";
    const before = commit();
    const trigger = draw().styles.trigger[0];
    assert.equal(trigger.styles.key_context, undefined);
    draw().handlers.on_open_change(true, cx);
    const gap = draw().styles.content[0];
    const body = findAll(gap, el => el.handlers[action])[0];
    assert.deepEqual(body.styles.key_context, [context]);
    const confirm = () => body.handlers[action](null, cx);
    confirm();
    assert.equal(commit(), before);
    gap.handlers.on_key_down({ key: "down" }, cx);
    gap.handlers.on_key_down({ key: "down" }, cx);
    assert.ok(source[navigation].at >= 0);
    for (const flag of ["closed", "exiting"]) {
      motion[flag] = true;
      confirm();
      assert.equal(commit(), before);
      motion[flag] = false;
    }
    const stopped = cx.stopped;
    confirm();
    assert.equal(cx.stopped, stopped + 1);
    assert.equal(commit(), navigation === "scopeNavigation" ? "current" : "split");
    const triggerFocus = navigation === "scopeNavigation" ? source.scopeTriggerFocus : source.moreTriggerFocus;
    let restored = 0;
    triggerFocus.focus = () => { restored++; };
    draw().handlers.on_open_change(true, cx);
    draw().styles.content[0].handlers.on_key_down({ key: "escape" }, cx);
    assert.equal(restored, 1);
    assert.equal(draw().styles.content, undefined);
  }
  standalone.close();
  source.close(cx);
});

test("Git history commit rows clamp their rounded corners to 12 px and support keyboard focus/activation", async () => {
  const env = makeEnv(), cx = makeCx(env), mods = await loadModules(env);
  const Changes = await mods.loadChanges();
  const view = new Changes();
  view.init({ mode: "sidebar" }, cx);
  const commit = { hash: "abc1234", short: "abc1234", subject: "Polish rows", author: "Dev", at: Date.now() / 1000 };
  const handle = cx.focus_handle();
  view.commitFocus.set(commit.hash, handle);
  let opened = null;
  view.openCommit = c => { opened = c.hash; };
  const row = view.commitRow(commit);
  assert.deepEqual(row.styles.rounded, [12]);
  assert.deepEqual(row.styles.role, ["button"]);
  assert.deepEqual(row.styles.tab_stop, [true]);
  assert.equal(row.styles.track_focus[0], handle);
  row.handlers.on_key_down({ keystroke: "enter", is_held: false }, cx);
  assert.equal(opened, "abc1234");
  let released = 0;
  handle.release = () => { released++; };
  view.resetCommits();
  assert.equal(released, 1, "resetCommits releases retained commit focus handles");
  assert.equal(view.commitFocus.size, 0);
  view.close();
  assert.equal(view.commitFocus.size, 0);
});

test("Git non-destructive and destructive primary dialog buttons keep contrasting focus rings in dark mode", async () => {
  for (const contrast of [false, true]) {
    const env = makeEnv(), cx = makeCx(env);
    env.props = { overlay: "cherry", action: { type: "cherryPick", hash: "a".repeat(40), short: "aaaaaaa", subject: "Fix" }, ctx: { root: "/repo", current: "main" } };
    env.settings.dark = true;
    env.theme = { ...env.theme, accent: "#5a93d8", accent_foreground: "#0b1626" };
    if (contrast) env.sharedStore["echo.system"] = { increaseContrast: true };
    const Dialog = await (await loadModules(env)).loadDialog();
    const dialog = new Dialog();
    dialog.init(cx);
    const okBtn = findById(dialog.render(), "gd-ok");
    const focused = makeElement("focused");
    okBtn.styles.focus[0](focused);
    assert.deepEqual(okBtn.styles.bg, ["#5a93d8"]);
    assert.deepEqual(focused.styles.border_color, ["#0b1626"], "focus ring contrasts against accent fill");
    assert.notDeepEqual(focused.styles.border_color, okBtn.styles.bg);
    dialog.close();
  }
  // A red accent still leaves the Hard Reset ring white.
  const redEnv = makeEnv(), redCx = makeCx(redEnv);
  redEnv.props = { overlay: "hard", action: { type: "resetUncommitted" }, ctx: { root: "/repo", current: "main" } };
  redEnv.settings.dark = true;
  redEnv.theme = { ...redEnv.theme, accent: "#ff453a", accent_foreground: "#000000" };
  const RedDialog = await (await loadModules(redEnv)).loadDialog();
  const hardDialog = new RedDialog();
  hardDialog.init(redCx);
  findById(hardDialog.render(), "gd-choice-hard").handlers.on_click({}, redCx);
  const hardOk = findById(hardDialog.render(), "gd-ok");
  const hardFocused = makeElement("focused");
  hardOk.styles.focus[0](hardFocused);
  assert.deepEqual(hardOk.styles.bg, ["#d9342b"]);
  assert.deepEqual(hardFocused.styles.border_color, ["#ffffff"]);
  assert.notDeepEqual(hardFocused.styles.border_color, hardOk.styles.bg);
  hardDialog.close();
});
