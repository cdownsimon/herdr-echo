import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { changedDirectories, holdsChange } from "../files/model.js";

function pathBuilder() {
  const path = {
    add_polygon: () => path, move_to: () => path, line_to: () => path,
    arc_to: () => path, close: () => path, build: () => ({}),
  };
  return path;
}

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

const THEME = Object.fromEntries(
  ["ansi0", "ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6", "dim", "muted", "foreground",
    "background", "surface", "raised", "hover", "border", "accent", "blocked", "solid",
    "solid_foreground", "input", "chrome", "canvas", "popover", "selected"].map((k) => [k, `#${k}00`]));

function makeElement(kind) {
  const target = { kind, childrenList: [], handlers: {}, actions: {}, texts: [], styles: {}, transitions: {} };
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === "symbol") return undefined;
      return (...args) => {
        if (prop === "id") t.elementId = args[0];
        else if (prop === "child") t.childrenList.push(args[0]);
        else if (prop === "children") t.childrenList.push(...args[0]);
        else if (prop === "when") { if (args[0]) args[1](proxy); }
        else if (prop === "on_action") t.actions[args[0]] = args[1];
        else if (prop.startsWith("on_")) t.handlers[prop] = args.slice(-1)[0];
        else if (prop === "track_scroll") t.scrollHandle = args[0];
        else {
          if (prop === "transition") t.transitions[args[0]] = args[1];
          t.styles[prop] = args;
        }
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

function findKind(el, kind, out = []) {
  if (!el || typeof el !== "object") return out;
  if (el.kind === kind) out.push(el);
  for (const child of el.childrenList ?? []) findKind(child, kind, out);
  return out;
}

function findAll(el, pred, out = []) {
  if (!el || typeof el !== "object") return out;
  if (pred(el)) out.push(el);
  for (const child of el.childrenList ?? []) findAll(child, pred, out);
  return out;
}

function codeBlocks(el) {
  const vlist = findById(el, "notebook-virtual-cells");
  return (vlist?.childrenList ?? []).filter((r) => r.childrenList?.[0]?.styles?.font_family);
}

function strings(el) {
  if (el === null || el === undefined) return "";
  if (typeof el === "string") return el;
  if (typeof el !== "object") return "";
  return (el.childrenList ?? []).map(strings).join(" ");
}

function click(el, cx) {
  assert.ok(el?.handlers?.on_click, "element is not clickable");
  el.handlers.on_click({ click_count: 1 }, cx);
}

function clickRow(frame, id, cx, event = { click_count: 1 }) {
  const row = findById(frame, id);
  assert.ok(row, `no ${id}`);
  assert.equal(row.handlers.on_click, undefined, `${id} must not register a per-row on_click inside v_virtual_list`);
  const list = findById(frame, "files-list");
  assert.ok(list?.handlers?.on_item_click, `no files-list item click handler for ${id}`);
  findById(frame, "files-list-body")?.handlers?.on_mouse_down?.(event, cx);
  list.handlers.on_item_click(id, cx);
}

function makeEnv({ file, texts = {}, sharedInit = {}, props } = {}) {
  const env = {
    props: props ?? { mode: "viewer", viewer: "v", file, space: "s" },
    texts,
    store: new Map(Object.entries(sharedInit)),
    focusHandles: [],
    keyBinds: [],
    execs: [], reads: [], ran: [], overlays: [], viewerReads: 0,
    editorStates: [], notifies: 0, tasks: [], timers: [], intervals: [], entities: [],
    theme: { ...THEME }, settings: { font_family: "Code", font_size: 14, nativePreview: false },
    focused: { space: "s", tab: null, pane: "p1", cwd: "/repo" },
    panes: [], spaces: [{ id: "s", active: true, folder: "/repo", machine: null, tabs: [] }],
    layout: props?.glassInspector ? { id: "inspector", active: "files" } : {},
  };
  env.exec = (bin, args = [], opts = {}) => {
    const rec = { bin, args: [...args], opts };
    env.execs.push(rec);
    if (bin === "/usr/bin/python3" && args[0] === "-c" && String(args[1]).includes("os.path.realpath")) {
      return Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
    }
    if (bin === "python3") {
      rec.promise = new Promise((res, rej) => { rec.res = res; rec.rej = rej; });
      return rec.promise;
    }
    if (bin === "git" && args.includes("status")) return Promise.resolve({ code: 0, stdout: " M file\n" });
    if (bin === "sh" && args[2] === "files") return Promise.resolve({ code: 0, stdout: `${args.at(-1)}\0` });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  env.cx = {
    notifies: 0,
    notify() { env.assertMutable(); env.cx.notifies++; env.notifies++; },
    // Native spawn returns a Task, not a Promise — mod code must not chain it.
    spawn(body) { const p = body(env.cx); env.tasks.push(p); return { cancel() {}, is_done() { return false; } }; },
    timer: {
      every(ms, fn) {
        const entry = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
        env.intervals.push(entry);
        return entry;
      },
      after(ms, fn) {
      // A canceled Task leaves the queue — the same shape upstream.test.cjs uses.
      const entry = () => { if (!task.canceled) fn(env.cx); };
      const task = { ms, canceled: false, cancel() {
        this.canceled = true;
        const i = env.timers.indexOf(entry);
        if (i >= 0) env.timers.splice(i, 1);
      } };
      env.timers.push(entry);
      return task;
    } },
    focus_handle() {
      env.assertMutable();
      const h = { focused: false, released: false, focusCalls: 0, focus() { this.focused = true; this.focusCalls++; }, is_focused() { return this.focused; }, release() { env.assertMutable(); this.released = true; return true; } };
      env.focusHandles.push(h);
      return h;
    },
    bind_keys(bindings) { env.keyBinds.push(...bindings); },
    stop_propagation() {},
    write_to_clipboard(v) { (env.clipboard ??= []).push(v); },
    open_url() {},
    new(Cls, props) {
      env.assertMutable();
      const instance = new Cls();
      instance.init?.(props, env.cx);
      const entity = {
        instance, props, released: false,
        release() { env.assertMutable(); this.released = true; return true; },
        set_props(p) { this.props = p; },
        get childrenList() { const el = instance.render(env.cx); return el ? [el] : []; },
      };
      env.entities.push(entity);
      return entity;
    },
  };
  env.assertMutable = () => {
    if (env.rendering) throw new Error("state cannot be changed during render or layout");
  };
  return env;
}

function makeStubs(env) {
  const state = (opts = {}) => ({
    opts, text: opts.value ?? "", released: false, sets: 0,
    selection: { start: 0, end: 0 }, events: {}, focusCalls: 0,
    value() { return this.text; },
    set_value(v) { this.text = v; this.sets++; },
    on(event, handler) { this.events[event] = handler; },
    focus() { this.focusCalls++; this.events.focus?.({}, env.cx); },
    selected_range() { return { ...this.selection }; },
    set_selected_range(range) { this.selection = { ...range }; },
    release() { env.assertMutable(); this.released = true; return true; },
  });
  const herdr = {
    appHome: () => "/app",
    home: () => "/home/u",
    exec: (...args) => env.exec(...args),
    writeTextFile: env.writeTextFile,
    focused: () => env.focused,
    layout: () => env.layout,
    panes: () => env.panes,
    terminals: () => env.terminals ?? [],
    props: () => env.props,
    readTextFile: (p, opts) => {
      env.reads.push([p, opts]);
      if (env.readGate?.has(p)) return new Promise((res) => env.readGate.get(p).push(res));
      const v = env.texts[p];
      if (v instanceof Error) return Promise.reject(v);
      return Promise.resolve(v ?? null);
    },
    run: (name, args) => env.ran.push([name, args]),
    setShared: (k, v) => { env.store.set(k, v); return null; },
    shared: (k) => {
      if (k === VIEWER_KEY) env.viewerReads++;
      return env.store.get(k);
    },
    settings: () => env.settings,
    spaces: () => env.spaces,
    theme: () => env.theme,
    window: () => ({ platform: "macos", visible: env.visible !== false, active: env.active }),
    nextCommand: () => new Promise(resolve => { env.commandWaiter = resolve; }),
    checking: () => env.checking === true,
    watchFolder: () => {
      let resolve;
      const pending = new Promise((r) => { resolve = r; });
      pending.cancel = () => resolve([]);
      return pending;
    },
    openOverlay: (spec) => { env.overlays.push(spec); return "ov1"; },
    closeOverlay: () => {},
    agents: () => env.agents ?? [],
    knownAgents: async ({ on }) => env.discoverAgents ? env.discoverAgents(on) : env.knownAgents ?? [],
    hc: (...args) => env.hc ? env.hc(...args) : Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  };
  const gpuiKit = {
    Background: { linear_gradient: (...args) => args },
      PathBuilder: {
        fill: () => pathBuilder(),
        stroke: () => pathBuilder(),
      },
    View: class View {},
    div: () => makeElement("div"),
    image: (p) => { const e = makeElement("image"); e.child(`image:${p}`); return e; },
    svg: (p) => { const e = makeElement("svg"); e.child(`svg:${p}`); return e; },
  };
  const gpuiBase = {
    h_flex: () => makeElement("h_flex"),
    v_flex: () => makeElement("v_flex"),
    Popover: { new: (id) => makeElement("popover").id(id) },
    Button: { new: (id) => makeElement("button").id(id) },
    Textarea: { new: () => makeElement("textarea") },
    TextareaState: { new: (o) => state(o) },
    Scrollbar: { vertical: (id) => makeElement("scrollbar").id(id) },
    TextView: {
      html: (id, content) => makeElement("text-view").id(id).child(content),
      markdown: (id, text) => { const e = makeElement("markdown"); e.elementId = id; e.child(`md:${text}`); return e; },
    },
    v_virtual_list: (id, count, sizes, key, render) => {
      const e = makeElement("vlist").id(id);
      e.vlistCount = count;
      e.vlistSizes = sizes;
      e.vlistKeys = [];
      e.renderCalls = [];
      e.vlistRender = (range) => { e.renderCalls.push({ ...range }); return render(range); };
      for (let i = 0; i < count; i++) e.vlistKeys.push(key(i));
      e.children(e.vlistRender({ start: 0, end: count }));
      return e;
    },
    Editor: { new: (s) => { const e = makeElement("editor"); e.editorState = s; return e; } },
    EditorState: {
      new: (o) => {
        if (env.throwNextEditor) { env.throwNextEditor = false; throw new Error("native alloc failed"); }
        const s = state(o);
        env.editorStates.push(s);
        return s;
      },
    },
    InputState: { new: (o) => state(o) },
    Input: { new: () => makeElement("input") },
    ScrollHandle: {
      new: () => {
        const h = { items: [], released: false, scroll_to_item(i) { this.items.push(i); }, release() { env.assertMutable(); this.released = true; return true; } };
        return h;
      },
    },
    VirtualListScrollHandle: {
      new: () => {
        const h = { items: [], released: false, scroll_to_item(i, mode) { this.items.push([i, mode]); }, release() { env.assertMutable(); this.released = true; return true; } };
        return h;
      },
    },
  };
  for (const kind of ["ScrollHandle", "VirtualListScrollHandle", "EditorState", "InputState", "TextareaState"]) {
    const create = gpuiBase[kind].new;
    gpuiBase[kind].new = (...args) => { env.assertMutable(); return create(...args); };
  }
  return { "gpui-kit": gpuiKit, "gpui-base": gpuiBase, herdr };
}

async function loadMod(env) {
  const context = vm.createContext({ window: { paint_path: () => makeElement("path") }, localStorage: { getItem: () => null, setItem() {} } });
  const stubs = makeStubs(env);
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    const mod = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context });
    cache.set(name, mod);
  }
  const get = (file) => {
    if (!cache.has(file)) cache.set(file, new vm.SourceTextModule(fs.readFileSync(file, "utf8"), { context, identifier: file }));
    return cache.get(file);
  };
  const loadFile = async (file) => {
    const mod = get(file);
    if (mod.status === "unlinked") await mod.link(linker);
    if (mod.status === "linked") await mod.evaluate();
    return mod;
  };
  const linker = async (specifier, referencing) => {
    if (cache.has(specifier)) return cache.get(specifier);
    return get(path.resolve(path.dirname(referencing.identifier), specifier));
  };
  const main = await loadFile(path.join(ROOT, "main.js"));
  return { Cls: main.namespace.default, context, loadFile };
}

async function flush() {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

function drainTimers(env) {
  for (let i = 0; env.timers.length && i < 50; i++) env.timers.shift()(env.cx);
}

function measureLayout(el, h, width, height) {
  const cellsEl = findById(el, "notebook-cells");
  cellsEl.handlers.on_size_change({ width, height }, h.cx);
  return cellsEl;
}

const VIEWER_KEY = "echo-files.viewers";
const ipynb = (cells) => JSON.stringify({ nbformat: 4, metadata: {}, cells });
const codeCell = (source) => ({ cell_type: "code", source, execution_count: null, metadata: {} });
const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
const pyExecs = (env) => env.execs.filter((e) => e.bin === "python3");

async function world({ file, texts, sharedInit, props } = {}) {
  const env = makeEnv({
    file, texts, props,
    sharedInit: { [VIEWER_KEY]: { v: { space: "s", file, preview: true, tab: null, at: Date.now() } }, ...sharedInit },
  });
  const { Cls, context } = await loadMod(env);
  const view = new Cls();
  view.init({}, env.cx);
  return { env, cx: env.cx, view, context };
}

function setFile(h, file) {
  const entry = h.env.store.get(VIEWER_KEY).v;
  h.env.store.set(VIEWER_KEY, { v: { ...entry, file } });
  h.view.syncViewer(h.cx);
}

test("a local .ipynb reads through the python reader and renders the notebook body", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  assert.equal(pyExecs(h.env).length, 1);
  assert.deepEqual(pyExecs(h.env)[0].args, ["/app/mods/echo-files/read_notebook.py", "/repo/nb.ipynb"]);
  assert.equal(h.view.notebookCandidate, true, "ipynb is a candidate before the read");
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x = 1"), { cell_type: "markdown", source: "# Title", metadata: {} }])));
  await flush();
  assert.equal(h.view.notebookCandidate, true);
  assert.ok(h.view.notebookPreview);
  const el = h.view.render(h.cx);
  assert.ok(findById(el, "notebook-preview"));
  assert.ok(findById(el, "viewer-view-notebook"));
  assert.ok(findById(el, "viewer-view-source"));
  assert.equal(findById(el, "viewer-keep"), null, "notebooks get no Keep button either");
  const codeRows = codeBlocks(el);
  assert.ok(codeRows.length >= 1, "the code cell renders virtualized numbered token rows");
  const firstRowInner = codeRows[0].childrenList[0];
  assert.equal(firstRowInner.childrenList[0].childrenList[0], "1", "lines are numbered");
  const firstFragment = firstRowInner.childrenList[1].childrenList[0];
  assert.ok(firstFragment?.styles?.text_color, "lines are colourised fragments");
  assert.equal(h.env.editorStates.length, 0, "notebook cells allocate no native editors");
});

test("Find refines a notebook query without jumps and keeps every native editor", async () => {
  const h = await world({ file: { path: "/repo/search.ipynb", root: "/repo", on: null } });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("\tcat cat"), { cell_type: "markdown", source: "# Cat", metadata: {} }])));
  await flush();
  h.view.openFind(h.cx);
  const bar = h.view.findPopup().styles.content[0];
  assert.deepEqual(bar.styles.h, [30]);
  assert.deepEqual(bar.styles.rounded, [15]);
  assert.deepEqual([bar.styles.pl, bar.styles.pr, bar.styles.px], [[3], [4], undefined]);
  const input = findById(bar, "viewer-find-shake-v").childrenList[0];
  assert.deepEqual([input.styles.h, input.styles.rounded], [[24], [12]]);
  assert.equal(bar.childrenList.at(-2).styles.border_1, undefined);
  assert.deepEqual(bar.childrenList.at(-2).childrenList[0].styles.rounded, [15]);
  const closeBtn = findById(bar, "viewer-find-close-v");
  assert.ok(closeBtn.styles.border_1);
  assert.deepEqual(closeBtn.styles.rounded, [11]);
  const st = h.view.find;
  const preview = h.view.notebookPreview;
  st.input.set_value("cat");
  h.view.syncFind(h.cx);
  assert.equal(st.hits.length, 3);
  h.view.stepFind(1, h.cx);
  assert.deepEqual({ ...preview.findHitMark() }, { line: 1, lo: 8, hi: 11 });
  h.view.stepFind(1, h.cx);
  assert.equal(preview.findHit.cellIndex, 1);
  // Refining c → ca → cat on the same occurrence never forces a layout jump:
  // serial, generation and the retained cell entities all stay put.
  const serial = preview.jumpSerial;
  const generation = preview.measureGeneration;
  const views = [...preview.cellViews.values()];
  for (const q of ["c", "ca", "cat"]) {
    st.input.set_value(q);
    h.view.syncFind(h.cx);
    assert.equal(preview.findHit.cellIndex, 1, `still on the same cell at "${q}"`);
  }
  assert.equal(preview.jumpSerial, serial, "incremental typing queues no jump");
  assert.equal(preview.measureGeneration, generation, "no re-measure");
  assert.deepEqual([...preview.cellViews.values()], views, "same retained cell entities");
  assert.equal(findAll(h.view.render(h.cx), (e) => /^notebook-jump-/.test(e.elementId ?? "")).length, 0,
    "no forced jump marker mounts for on-page hits");
  // A deliberately collapsed or off-page target expands and reveals cleanly.
  const revealBefore = preview.findRevealSerial;
  preview.collapsed.add(1);
  preview.setFindHit(1, { start: 2, end: 5 }, h.cx);
  assert.equal(preview.collapsed.has(1), false, "a collapsed target expands");
  assert.ok(preview.findRevealSerial > revealBefore, "a collapsed target queues a reveal");
  // A dead query clears the cell mark; refining again lands on the first hit.
  st.input.set_value("zzz");
  h.view.syncFind(h.cx);
  assert.equal(st.hits.length, 0);
  assert.equal(preview.findHit, null);
  st.input.set_value("cat");
  h.view.syncFind(h.cx);
  assert.equal(st.index, 0);
  // Notebook Source keeps its own retained editor — selection, never rows.
  const raw = '{"source":"cat cat","other":"Cat"}';
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok(raw));
  await flush();
  h.view.syncFind(h.cx);
  const editor = h.view.notebookSourceCode;
  const hit = st.hits[st.index];
  assert.deepEqual(editor.selected_range(), { start: hit.start, end: hit.end });
  assert.equal(findById(h.view.render(h.cx), "viewer-lines"), null, "notebook Source never swaps to line rows");
  for (const q of ["", "cat", "zzz"]) {
    st.input.set_value(q);
    h.view.syncFind(h.cx);
    assert.equal(findKind(h.view.render(h.cx), "editor")[0].editorState, editor,
      `the same source editor renders with query "${q}"`);
  }
  h.view.closeFind(h.cx);
  assert.equal(findKind(h.view.render(h.cx), "editor")[0].editorState, editor);
  assert.equal(preview.findHit, null);
});

test("Find in a tall code cell scrolls directly to the exact virtualized line row", async () => {
  const h = await world({ file: { path: "/repo/tall.ipynb", root: "/repo", on: null } });
  const source = `target_top\n${Array.from({ length: 38 }, (_, i) => `pad ${i}`).join("\n")}\ntarget_bottom`;
  pyExecs(h.env)[0].res(ok(ipynb([codeCell(source)])));
  await flush();
  let el = h.view.render(h.cx);
  measureLayout(el, h, 500, 300);
  const preview = h.view.notebookPreview;
  assert.equal(preview.measuring, false, "row-virtualized cells need no measure pass");
  h.view.openFind(h.cx);
  const st = h.view.find;
  const type = (q) => { st.input.set_value(q); h.view.syncFind(h.cx); };
  type("target");
  assert.equal(st.hits.length, 2, "two hits on far-apart lines in one cell");
  assert.equal(preview.jumpPending, false, "an on-page hit never queues a jump");
  el = h.view.render(h.cx);
  let vlist = findById(el, "notebook-virtual-cells");
  assert.equal(vlist.vlistSizes.length, 42, "header + 40 code line rows + end spacer");
  let marker = findAll(el, (e) => /^notebook-find-reveal-/.test(e.elementId ?? ""))[0];
  assert.ok(marker, "a pending reveal mounts its post-layout marker");
  marker.handlers.on_size_change({ width: 1, height: 1 }, h.cx);
  assert.deepEqual(preview.scroll.items.at(-1), [1, "center"], "line 1 row anchors centred");
  assert.equal(preview.jumpPending, false);
  // Refining the query to the same occurrence keeps every serial unchanged.
  const serials = [preview.jumpSerial, preview.measureGeneration, preview.findRevealSerial];
  type("targ");
  assert.equal(st.index, 0);
  assert.deepEqual([preview.jumpSerial, preview.measureGeneration, preview.findRevealSerial], serials,
    "narrowing to the same hit changes nothing");
  // Stepping to line 40 targets its exact virtual row directly without row slicing!
  h.view.stepFind(1, h.cx);
  el = h.view.render(h.cx);
  marker = findAll(el, (e) => /^notebook-find-reveal-/.test(e.elementId ?? ""))[0];
  marker.handlers.on_size_change({ width: 1, height: 1 }, h.cx);
  assert.deepEqual(preview.scroll.items.at(-1), [40, "center"], "line 40 reveals directly");
  assert.ok(preview.findTargetRow === 40);
  h.view.closeFind(h.cx);
  assert.equal(preview.findHit, null);
});

test("an ordinary .py file keeps the stock code viewer with no notebook toggles", async () => {
  const file = { path: "/repo/a.py", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok("# just a script\nx = 1\n"));
  await flush();
  assert.equal(h.view.notebookCandidate, false);
  assert.equal(h.view.notebookPreview, null);
  assert.equal(h.view.text, "# just a script\nx = 1\n");
  const el = h.view.render(h.cx);
  assert.equal(findById(el, "notebook-preview"), null);
  assert.equal(findById(el, "viewer-view-notebook"), null);
});

test("a local Databricks source .py selects notebook mode", async () => {
  const file = { path: "/repo/nb.py", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok("# Databricks notebook source\nx = 1\n# COMMAND ----------\ny = 2\n"));
  await flush();
  assert.equal(h.view.notebookCandidate, true);
  assert.ok(h.view.notebookPreview);
  assert.equal(h.view.notebookPreview.notebook.format, "Databricks source");
  assert.equal(h.view.notebookPreview.notebook.cells.length, 2);
});

test("Notebook to Source to Notebook shows raw json and opens no tabs", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  const raw = '{"nbformat":4,"cells":[{"cell_type":"code","source":"x","outputs":[{"text":"kept raw"}]}]}';
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  assert.ok(h.view.notebookPreview);
  const editorsBefore = h.env.editorStates.length;
  h.view.setNotebookView("source", h.cx);
  assert.equal(h.env.store.get(VIEWER_KEY).v.notebookView, "source");
  assert.equal(pyExecs(h.env).length, 2);
  assert.deepEqual(pyExecs(h.env)[1].args, ["/app/mods/echo-files/read_notebook.py", "/repo/nb.ipynb", "--source"]);
  pyExecs(h.env)[1].res(ok(raw));
  await flush();
  const source = h.view.notebookSourceCode;
  assert.ok(source);
  assert.equal(source.opts.language, "json");
  assert.equal(source.opts.readonly, true);
  assert.equal(source.text, raw);
  const el = h.view.render(h.cx);
  const editors = findKind(el, "editor");
  assert.equal(editors.length, 1);
  assert.equal(editors[0].editorState, source);
  assert.equal(h.env.ran.filter(([n]) => n === "tab.new").length, 0);
  h.view.setNotebookView("notebook", h.cx);
  assert.equal(h.env.store.get(VIEWER_KEY).v.notebookView, "notebook");
  const back = h.view.render(h.cx);
  assert.ok(findById(back, "notebook-preview"));
  assert.equal(pyExecs(h.env).length, 2, "no reread switching back to notebook");
  assert.equal(h.env.editorStates.length, editorsBefore + 1, "only the Source editor was added");
});

test("a malformed .ipynb still offers raw Source and shows a notebook-scoped error", async () => {
  const file = { path: "/repo/bad.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok('{"nbformat":4,"cells":[{bad'));
  await flush();
  assert.equal(h.view.notebookCandidate, true);
  assert.ok(h.view.notebookProblem);
  assert.equal(h.view.notebookPreview, null);
  assert.ok(strings(h.view.render(h.cx)).includes(h.view.notebookProblem));
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok('{"nbformat":4,"cells":[{bad'));
  await flush();
  assert.equal(h.view.notebookSourceCode.opts.language, "json");
  assert.equal(h.view.notebookSourceCode.text, '{"nbformat":4,"cells":[{bad');
  assert.equal(h.view.notebookSourceError, null);
  const editor = findKind(h.view.render(h.cx), "editor")[0];
  assert.ok(editor?.editorState.text.includes("nbformat"));
});

test("same path on another machine stays remote and is never read locally", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: "box" };
  const h = await world({ file, texts: { "/repo/nb.ipynb": "remote text" } });
  await flush();
  assert.equal(pyExecs(h.env).length, 0);
  assert.ok(h.env.reads.some(([p, opts]) => p === "/repo/nb.ipynb" && opts?.on === "box"));
  assert.equal(h.view.notebookCandidate, false);
  assert.equal(h.view.text, "remote text");
});

test("stale A to B to A reads resolve only for the current file", async () => {
  const a = { path: "/repo/a.ipynb", root: "/repo", on: null };
  const b = { path: "/repo/b.ipynb", root: "/repo", on: null };
  const h = await world({ file: a });
  assert.equal(pyExecs(h.env).length, 1);
  setFile(h, b);
  assert.equal(pyExecs(h.env).length, 2);
  setFile(h, a);
  assert.equal(pyExecs(h.env).length, 3);
  pyExecs(h.env)[2].res(ok(ipynb([codeCell("new_a = 1")])));
  await flush();
  assert.equal(h.view.notebookPreview.notebook.cells[0].source, "new_a = 1");
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("old_a = 1")])));
  pyExecs(h.env)[1].res(ok(ipynb([codeCell("b = 1"), codeCell("b2")])));
  await flush();
  assert.equal(h.view.notebookPreview.notebook.cells.length, 1);
  assert.equal(h.view.notebookPreview.notebook.cells[0].source, "new_a = 1");
});

test("a completion after close mutates nothing", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  await h.view.close();
  assert.equal(h.view.notebookClosed, true);
  const before = h.env.notifies;
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("late")])));
  await flush();
  assert.equal(h.view.notebookPreview, null);
  assert.equal(h.env.notifies, before);
  assert.equal(h.env.editorStates.length, 0);
});

test("a source read completing after a file switch is dropped", async () => {
  const a = { path: "/repo/a.ipynb", root: "/repo", on: null };
  const b = { path: "/repo/b.txt", root: "/repo", on: null };
  const h = await world({ file: a });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  const notebookScroll = h.view.notebookPreview.scroll;
  h.view.setNotebookView("source", h.cx);
  assert.equal(pyExecs(h.env).length, 2);
  const entities = [...h.env.entities];
  setFile(h, b);
  pyExecs(h.env)[1].res(ok('{"raw":"a"}'));
  await flush();
  assert.equal(h.view.notebookSourceCode, null);
  assert.equal(h.view.notebookSourceError, null);
  assert.equal(h.view.notebookCandidate, false);
  assert.ok(notebookScroll.released, "notebook scroll handle released on switch to ordinary file");
  assert.ok(entities.every((e) => e.released), "the root and every cell entity released");
});

test("unchanged reads rebuild nothing; a new notebook releases the old one", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const text = ipynb([codeCell("x = 1")]);
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(text));
  await flush();
  const preview = h.view.notebookPreview;
  const count = h.env.editorStates.length;
  const notifies = h.env.notifies;
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok(text));
  await flush();
  assert.equal(h.view.notebookPreview, preview, "same transport keeps the component");
  assert.equal(h.env.editorStates.length, count);
  assert.equal(h.env.notifies, notifies, "no notify on an unchanged read");
  const entities = [...h.env.entities];
  const next = ipynb([codeCell("y = 2"), codeCell("z")]);
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok(next));
  await flush();
  assert.notEqual(h.view.notebookPreview, preview);
  assert.ok(preview.closed);
  assert.equal(preview.scroll, null, "the old notebook's scroll handle is released");
  assert.ok(entities.every((e) => e.released), "the old root and cell entities are released");
  assert.equal(h.view.notebookPreview.notebook.cells.length, 2);
});

test("source and notebook errors stay scoped to their own views", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res({ code: 1, stdout: "", stderr: "source broke" });
  await flush();
  assert.equal(h.view.notebookSourceError, "source broke");
  assert.equal(h.view.notebookProblem, null);
  assert.ok(strings(h.view.render(h.cx)).includes("source broke"));
  h.view.setNotebookView("notebook", h.cx);
  assert.ok(findById(h.view.render(h.cx), "notebook-preview"), "valid notebook still renders after a source error");
});

test("switching away releases every retained notebook state", async () => {
  const a = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const b = { path: "/repo/readme.md", root: "/repo", on: null };
  const h = await world({ file: a, texts: { "/repo/readme.md": "# hi" } });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x"), { cell_type: "markdown", source: "# t", metadata: {} }])));
  await flush();
  const preview = h.view.notebookPreview;
  const scroll = preview.scroll;
  const entities = [...h.env.entities];
  setFile(h, b);
  await flush();
  assert.equal(h.view.notebookCandidate, false);
  assert.ok(preview.closed);
  assert.ok(scroll.released);
  assert.ok(entities.every((e) => e.released), "the root and every cell entity released on switch away");
});

test("render creates no retained state; source editor options are right", async () => {
  const file = { path: "/repo/nb.py", root: "/repo", on: null };
  const source = "# Databricks notebook source\nx = 1\n";
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(source));
  await flush();
  h.view.render(h.cx);
  h.view.render(h.cx);
  const count = h.env.editorStates.length;
  h.view.setNotebookView("source", h.cx);
  assert.equal(pyExecs(h.env).length, 1, "a .py notebook reuses its raw text for Source");
  const code = h.view.notebookSourceCode;
  assert.ok(code);
  assert.equal(code.opts.language, "py");
  assert.equal(code.opts.readonly, true);
  assert.equal(code.text, source);
  h.view.render(h.cx);
  h.view.render(h.cx);
  assert.equal(h.env.editorStates.length, count + 1);
});

test("a failed first .py read keeps the ordinary error view", async () => {
  const file = { path: "/repo/broken.py", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res({ code: 1, stdout: "", stderr: "cannot read" });
  await flush();
  assert.equal(h.view.notebookCandidate, false);
  assert.equal(h.view.notebookProblem, null);
  assert.equal(h.view.problem, "cannot read");
  assert.ok(strings(h.view.render(h.cx)).includes("cannot read"));
});

test("25 cells fit one page and the 26th starts another", async () => {
  const cells = Array.from({ length: 26 }, (_, i) => codeCell(`x = ${i}`));
  const file = { path: "/repo/big.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb(cells)));
  await flush();
  const preview = h.view.notebookPreview;
  assert.equal(preview.pageCells().length, 25);
  assert.equal(h.env.editorStates.length, 0, "no per-cell native editors");
  const el = h.view.render(h.cx);
  assert.ok(strings(el).includes("Cells 1–25 of 26"));
  assert.equal(codeBlocks(el).length, 25);
  click(findById(el, "notebook-next"), h.cx);
  assert.equal(preview.page, 1);
  assert.equal(preview.pageCells().length, 1);
  assert.equal(codeBlocks(h.view.render(h.cx)).length, 1);
});

test("collapse, markdown source toggle and outline all wire real handlers", async () => {
  const cells = [
    codeCell("x = 1"),
    { cell_type: "markdown", source: "# Heading\nbody", metadata: {} },
    { cell_type: "markdown", source: "plain", metadata: { "application/vnd.databricks.v1+cell": { title: "Named", showTitle: true } } },
  ];
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb(cells)));
  await flush();
  const preview = h.view.notebookPreview;
  let el = h.view.render(h.cx);
  assert.equal(codeBlocks(el).length, 1);
  assert.equal(findKind(el, "markdown").length, 2, "the two markdown cells render rich");
  click(findById(el, "cell-0-fold"), h.cx);
  assert.ok(preview.collapsed.has(0));
  click(findById(h.view.render(h.cx), "cell-0-fold"), h.cx);
  assert.ok(!preview.collapsed.has(0));
  click(findById(h.view.render(h.cx), "cell-1-view"), h.cx);
  assert.ok(preview.rawMarkdown.has(1));
  el = h.view.render(h.cx);
  assert.ok(codeBlocks(el).length >= 3, "the markdown Source toggle uses the numbered virtualized rows");
  assert.equal(codeBlocks(el)[1].childrenList[0].childrenList[0].childrenList[0], "1");
  assert.equal(findKind(el, "markdown").length, 1);
  assert.equal(findKind(el, "editor").length, 0);
  click(findById(el, "notebook-collapse"), h.cx);
  assert.equal(preview.collapsed.size, 3);
  click(findById(h.view.render(h.cx), "notebook-expand"), h.cx);
  assert.equal(preview.collapsed.size, 0);
  preview.width = 900;
  el = h.view.render(h.cx);
  click(findById(el, "notebook-toc"), h.cx);
  el = h.view.render(h.cx);
  const item = findById(el, "toc-heading-1-0");
  assert.ok(item, "the toolbar opens the table of contents at 900px");
  click(item, h.cx);
  assert.equal(preview.page, 0);
  click(findById(h.view.render(h.cx), "notebook-toc"), h.cx);
  assert.equal(preview.tocVisible(), false);
});

test("the table of contents stays closed until the toolbar opens it, at any width", async () => {
  const cells = [{ cell_type: "markdown", source: "# Heading\nbody", metadata: {} }];
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb(cells)));
  await flush();
  const preview = h.view.notebookPreview;
  let el = h.view.render(h.cx);
  const root = findById(el, "notebook-preview");
  root.handlers.on_size_change({ width: 320, height: 600 }, h.cx);
  assert.equal(preview.width, 320);
  assert.equal(preview.tocVisible(), false, "a new table starts closed at 320px");
  assert.equal(findById(el, "notebook-toc-panel"), null);
  root.handlers.on_size_change({ width: 900, height: 600 }, h.cx);
  assert.equal(preview.tocVisible(), false, "widening alone never opens it");
  el = h.view.render(h.cx);
  assert.equal(findById(el, "notebook-toc-panel"), null);
  click(findById(el, "notebook-toc"), h.cx);
  assert.equal(preview.tocVisible(), true, "the toolbar opens it");
  root.handlers.on_size_change({ width: 320, height: 600 }, h.cx);
  root.handlers.on_size_change({ width: 900, height: 600 }, h.cx);
  assert.equal(preview.tocVisible(), true, "resizing keeps the open table open");
  click(findById(h.view.render(h.cx), "notebook-toc"), h.cx);
  assert.equal(preview.tocVisible(), false, "the toolbar closes it again");
  root.handlers.on_size_change({ width: 320, height: 600 }, h.cx);
  root.handlers.on_size_change({ width: 900, height: 600 }, h.cx);
  assert.equal(preview.tocVisible(), false, "resizing keeps the closed table closed");
  const h2 = await world({ file });
  pyExecs(h2.env)[0].res(ok(ipynb(cells)));
  await flush();
  h2.view.notebookPreview.width = 900;
  assert.equal(h2.view.notebookPreview.tocVisible(), false, "every new preview starts closed");
});

test("the Copy button hands the exact cell source to the clipboard", async () => {
  const source = "def f():\n\treturn 'a\\tb'\n\nx = 1";
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell(source)])));
  await flush();
  const el = h.view.render(h.cx);
  click(findById(el, "cell-0-copy"), h.cx);
  assert.equal(h.env.clipboard.length, 1);
  assert.equal(h.env.clipboard[0], source);
});

test("a font or theme change reaches rendered code without native editors", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x = 1")])));
  await flush();
  h.env.settings.font_family = "Other Mono";
  h.env.settings.font_size = 20;
  const el = h.view.render(h.cx);
  const codeInner = codeBlocks(el)[0].childrenList[0];
  assert.deepEqual(codeInner.styles.font_family, ["Other Mono"]);
  assert.deepEqual(codeInner.styles.text_size, [20]);
  assert.equal(h.env.editorStates.length, 0, "no per-cell EditorState allocations at any point");
});

test("the table of contents selects, jumps and toggles without navigating on arrows", async () => {
  const cells = [
    { cell_type: "markdown", source: "# Doc", metadata: {} },
    { cell_type: "markdown", source: "## Part", metadata: {} },
    ...Array.from({ length: 24 }, (_, i) => codeCell(`x = ${i}`)),
  ];
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb(cells)));
  await flush();
  const preview = h.view.notebookPreview;
  preview.width = 900;
  let el = h.view.render(h.cx);
  click(findById(el, "notebook-toc"), h.cx);
  el = h.view.render(h.cx);
  const panel = findById(el, "notebook-toc-panel");
  assert.equal(panel.childrenList.length, 1, "the panel is only the tree");
  const tocList = findById(panel, "notebook-toc-list");
  assert.ok(tocList?.styles.overflow_y_scroll, "the tree scrolls with pillScrollbar");
  assert.deepEqual(tocList.styles.pr, [10], "toc tree clears pill scrollbar");
  for (const dead of ["notebook-toc-settings", "notebook-toc-close", "toc-show-unnamed", "toc-collapse-all", "toc-expand-all"]) {
    assert.equal(findById(el, dead), null, `no ${dead}`);
  }
  assert.equal(findAll(el, (e) => e.childrenList[0] === "Table of Contents").length, 1,
    "only the toolbar button carries the name, the panel has no header");
  const leaf = findById(el, "toc-cell-25");
  assert.ok(leaf, "every cell has a table entry");
  click(leaf, h.cx);
  assert.equal(preview.tocSelected, "toc-cell-25");
  assert.equal(preview.page, 1, "selection crosses the page boundary");
  el = h.view.render(h.cx);
  measureLayout(el, h, 600, 400);
  el = h.view.render(h.cx);
  assert.deepEqual(preview.scroll.items.at(-1), [0, "top"], "local index 0 on page 1 jumps directly without blanking");
  assert.equal(preview.jumpPending, false);
  el = h.view.render(h.cx);
  assert.deepEqual(findById(el, "toc-cell-25").styles.bg, [THEME.selected], "the selected row is highlighted");
  const arrow = findById(el, "toc-heading-0-0-arrow");
  assert.ok(arrow, "the heading has a chevron");
  const before = { page: preview.page, items: preview.scroll.items.length, selected: preview.tocSelected };
  click(arrow, h.cx);
  assert.equal(preview.page, before.page);
  assert.equal(preview.tocSelected, before.selected, "a chevron never navigates or selects");
  assert.equal(preview.scroll.items.length, before.items, "a chevron never scrolls");
  assert.ok(preview.tocCollapsed.has("toc-heading-0-0"));
  el = h.view.render(h.cx);
  assert.equal(findById(el, "toc-heading-1-0"), null, "collapsed children are hidden");
  click(findById(el, "toc-heading-0-0-arrow"), h.cx);
  assert.equal(preview.tocCollapsed.size, 0, "the chevron expands it again");
  click(findById(el, "notebook-toc"), h.cx);
  assert.equal(preview.tocVisible(), false);
  assert.equal(findById(h.view.render(h.cx), "notebook-toc-panel"), null);
  click(findById(h.view.render(h.cx), "notebook-toc"), h.cx);
  assert.equal(preview.tocVisible(), true, "the toolbar reopens the table");
  el = h.view.render(h.cx);
  assert.ok(findById(el, "toc-cell-2"), "unnamed cells are always listed");
});

test("git hunk reads pass the hardened flags", async () => {
  const file = { path: "/repo/a.txt", root: "/repo", on: null };
  const h = await world({ file, texts: { "/repo/a.txt": "text" } });
  await flush();
  h.view.hunks = [];
  h.view.readHunks(h.cx);
  await flush();
  const git = h.env.execs.filter((e) => e.bin === "git");
  assert.ok(git.length > 0);
  for (const call of git) {
    assert.ok(call.args.includes("--no-optional-locks"));
    assert.ok(call.args.includes("-c"));
    assert.ok(call.args.includes("core.fsmonitor=false"));
  }
  const status = git.find((e) => e.args.includes("status"));
  assert.ok(status);
  const diff = git.find((e) => e.args.includes("diff"));
  assert.ok(diff, "a changed file triggers a diff read");
  assert.ok(diff.args.includes("--no-ext-diff"));
  assert.ok(diff.args.includes("--no-textconv"));
});

test("notebook hunks are never read while a notebook is showing", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  h.view.hunks = [];
  h.view.readHunks(h.cx);
  await flush();
  assert.equal(h.view.hunks.length, 0);
  assert.equal(h.env.execs.filter((e) => e.bin === "git").length, 0, "no git calls while a notebook shows");
});

test("a read failure then the same valid bytes recovers the notebook", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const text = ipynb([codeCell("x = 1")]);
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(text));
  await flush();
  const first = h.view.notebookPreview;
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res({ code: 1, stdout: "", stderr: "gone" });
  await flush();
  assert.equal(h.view.notebookPreview, null);
  assert.equal(h.view.notebookProblem, "gone");
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok(text));
  await flush();
  assert.ok(h.view.notebookPreview, "preview rebuilt after recovery");
  assert.notEqual(h.view.notebookPreview, first);
  assert.equal(h.view.notebookProblem, null);
  assert.ok(findById(h.view.render(h.cx), "notebook-preview"));
});

test("an ordinary .py recovers its stock view after a read failure", async () => {
  const file = { path: "/repo/a.py", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok("x = 1\n"));
  await flush();
  assert.equal(h.view.text, "x = 1\n");
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res({ code: 1, stdout: "", stderr: "gone" });
  await flush();
  assert.equal(h.view.problem, "gone");
  assert.equal(h.view.text, undefined);
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok("x = 1\n"));
  await flush();
  assert.equal(h.view.problem, null);
  assert.equal(h.view.text, "x = 1\n");
  assert.equal(h.view.notebookCandidate, false);
});

test("a pending source read is superseded when the notebook changes", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("a = 1")])));
  await flush();
  h.view.setNotebookView("source", h.cx);
  assert.equal(pyExecs(h.env).length, 2);
  h.view.readFile(h.cx);
  pyExecs(h.env)[2].res(ok(ipynb([codeCell("b = 1"), codeCell("b2")])));
  await flush();
  assert.equal(pyExecs(h.env).length, 4, "a new source read starts for the changed notebook");
  assert.equal(pyExecs(h.env)[3].args.at(-1), "--source");
  pyExecs(h.env)[3].res(ok('{"nbformat":4,"cells":[{"source":"b"}]}'));
  await flush();
  assert.equal(h.view.notebookSourceCode.text, '{"nbformat":4,"cells":[{"source":"b"}]}');
  pyExecs(h.env)[1].res(ok('{"stale":"a"}'));
  await flush();
  assert.equal(h.view.notebookSourceCode.text, '{"nbformat":4,"cells":[{"source":"b"}]}', "stale A result ignored");
  assert.equal(h.view.notebookSourceError, null);
});

test("source mode refreshes raw json each poll despite an unchanged slim transport", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const slim = ipynb([codeCell("x")]);
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(slim));
  await flush();
  const preview = h.view.notebookPreview;
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok('{"nbformat":4,"cells":[],"outputs":"v1"}'));
  await flush();
  const editor1 = h.view.notebookSourceCode;
  assert.ok(editor1);
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok(slim));
  await flush();
  assert.equal(pyExecs(h.env).at(-1).args.at(-1), "--source", "source mode polls the raw file");
  pyExecs(h.env).at(-1).res(ok('{"nbformat":4,"cells":[],"outputs":"v2"}'));
  await flush();
  assert.equal(h.view.notebookPreview, preview, "notebook component untouched");
  assert.equal(h.view.notebookSourceText, '{"nbformat":4,"cells":[],"outputs":"v2"}');
  const editor2 = h.view.notebookSourceCode;
  assert.notEqual(editor2, editor1, "changed raw text gets a new editor");
  const before = { editors: h.env.editorStates.length, notifies: h.env.notifies };
  h.view.readFile(h.cx);
  pyExecs(h.env).at(-1).res(ok(slim));
  await flush();
  pyExecs(h.env).at(-1).res(ok('{"nbformat":4,"cells":[],"outputs":"v2"}'));
  await flush();
  assert.equal(h.view.notebookSourceCode, editor2, "unchanged raw keeps the editor");
  assert.equal(h.env.editorStates.length, before.editors);
  assert.equal(h.env.notifies, before.notifies);
});

test("a native error building the source editor is scoped and recoverable", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  h.env.throwNextEditor = true;
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok('{"a":1}'));
  await flush();
  assert.equal(h.view.notebookSourceError, "native alloc failed");
  assert.equal(h.view.notebookProblem, null);
  h.view.setNotebookView("notebook", h.cx);
  assert.ok(findById(h.view.render(h.cx), "notebook-preview"));
});

test("nothing starts or mutates after close", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  await h.view.close();
  const execs = pyExecs(h.env).length;
  h.view.readNotebook(h.cx);
  h.view.readNotebookSource(h.cx);
  assert.equal(pyExecs(h.env).length, execs, "no execs after close");
});

test("ordinary reads drop stale A B A completions and post-close results", async () => {
  const a = { path: "/repo/a.txt", root: "/repo", on: null };
  const b = { path: "/repo/b.txt", root: "/repo", on: null };
  const gate = new Map([["/repo/a.txt", []]]);
  const env = makeEnv({
    file: a,
    texts: { "/repo/b.txt": "B", "/repo/a.txt": "A1" },
    props: { mode: "viewer", viewer: "v", file: a, space: "s" },
    sharedInit: { [VIEWER_KEY]: { v: { space: "s", file: a, preview: true, tab: null, at: Date.now() } } },
  });
  env.readGate = gate;
  const { Cls } = await loadMod(env);
  const view = new Cls();
  view.init({}, env.cx);
  setFile({ env, cx: env.cx, view }, b);
  setFile({ env, cx: env.cx, view }, a);
  const waiters = gate.get("/repo/a.txt").splice(0);
  assert.equal(waiters.length, 2, "both A reads are in flight");
  waiters[1]("winner");
  waiters[0]("stale loser");
  await flush();
  assert.equal(view.text, "winner", "the newest A read wins");
  const h2 = await world({ file: a, texts: { "/repo/a.txt": "A" } });
  await flush();
  await h2.view.close();
  const notifies = h2.env.notifies;
  assert.equal(h2.env.notifies, notifies);
});

test("a completion of an ordinary read after close mutates nothing", async () => {
  const a = { path: "/repo/a.txt", root: "/repo", on: null };
  const gate = new Map([["/repo/a.txt", []]]);
  const env = makeEnv({
    file: a,
    props: { mode: "viewer", viewer: "v", file: a, space: "s" },
    sharedInit: { [VIEWER_KEY]: { v: { space: "s", file: a, preview: true, tab: null, at: Date.now() } } },
  });
  env.readGate = gate;
  const { Cls } = await loadMod(env);
  const view = new Cls();
  view.init({}, env.cx);
  await flush();
  await view.close();
  const notifies = env.notifies;
  gate.get("/repo/a.txt").splice(0).forEach((r) => r("late text"));
  await flush();
  assert.equal(view.text, undefined);
  assert.equal(view.problem, null);
  assert.equal(env.notifies, notifies, "no notify after close");
});

test("only a missing interpreter falls back to the native read", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const raw = ipynb([codeCell("x")]);
  const h = await world({ file, texts: { "/repo/nb.ipynb": raw } });
  pyExecs(h.env)[0].rej(new Error("cannot start python3: No such file or directory"));
  await flush();
  assert.ok(h.env.reads.some(([p]) => p === "/repo/nb.ipynb"), "native fallback ran");
  assert.ok(h.view.notebookPreview);
  const h2 = await world({ file });
  pyExecs(h2.env)[0].rej(new Error("timed out after 10000ms"));
  await flush();
  assert.ok(!h2.env.reads.some(([p]) => p === "/repo/nb.ipynb"), "timeout is not a startup failure");
  assert.equal(h2.view.notebookProblem, "timed out after 10000ms");
  const h3 = await world({ file });
  pyExecs(h3.env)[0].res({ code: 1, stdout: "", stderr: "32 MiB limit" });
  await flush();
  assert.ok(!h3.env.reads.some(([p]) => p === "/repo/nb.ipynb"), "a nonzero exit is not a startup failure");
  assert.equal(h3.view.notebookProblem, "32 MiB limit");
});

test("a large .py source is truncated to the view bound", async () => {
  const big = "# Databricks notebook source\n" + "x = 'a'\n".repeat(60000);
  const file = { path: "/repo/big.py", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(big));
  await flush();
  assert.ok(h.view.notebookPreview);
  h.view.setNotebookView("source", h.cx);
  const code = h.view.notebookSourceCode;
  assert.ok(code);
  assert.ok(code.text.endsWith("… (file truncated)"));
  assert.ok(code.text.length <= 400032, `got ${code.text.length}`);
  assert.equal(code.opts.language, "py");
});

test("close releases the preview, source editor and invalidates source reads", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x")])));
  await flush();
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok('{"nbformat":4,"cells":[]}'));
  await flush();
  const preview = h.view.notebookPreview;
  const source = h.view.notebookSourceCode;
  await h.view.close();
  assert.ok(preview.closed);
  assert.ok(source.released);
  assert.equal(h.view.notebookSourceCode, null);
  assert.equal(h.view.notebookPreview, null);
});

test("closing Files releases and clears the sidebar textarea and ordinary preview editor", async () => {
  const sidebar = await world({ props: { mode: "sidebar" } });
  const file = { path: "/repo/sample.js", root: "/repo", on: null };
  const viewer = await world({ file, texts: { [file.path]: "const n = 1;",
    "/app/mods/echo-files/mod.json": '{"settings":{"gutter":false}}' } });
  await flush();
  for (const [view, field] of [[sidebar.view, "editor"], [viewer.view, "code"]]) {
    const handle = view[field];
    assert.equal(handle.released, false);
    await view.close();
    assert.equal(handle.released, true);
    assert.equal(view[field], null);
  }
});

test("selectable ordinary previews: late settings turn a loaded file into a native editor without a re-read", async () => {
  const file = { path: "/repo/plain.py", root: "/repo", on: null };
  const source = "def f():\n\treturn 42\n";
  let finishSettings;
  const settingsGate = new Promise((resolve) => { finishSettings = resolve; });
  const h = await world({ file, texts: { "/app/mods/echo-files/mod.json": settingsGate } });
  pyExecs(h.env)[0].res(ok(source));
  await flush();
  assert.equal(h.view.text, source);
  assert.equal(h.view.gutterOn, true);
  finishSettings(JSON.stringify({ settings: { gutter: false } }));
  await flush();
  for (const pending of pyExecs(h.env).slice(1)) pending.res(ok(source));
  await flush();
  assert.equal(h.view.text, source, "the cached text stays; no Loading… fallback");
  assert.equal(h.view.gutterOn, false);
  assert.equal(h.view.notebookCandidate, false);
  const el = h.view.render(h.cx);
  assert.equal(findById(el, "viewer-lines"), null, "the diff-gutter view is gone");
  assert.equal(findKind(el, "editor").length, 1, "one native editor shows the file");
  assert.equal(h.view.code.value(), source);
  assert.equal(h.view.code.opts.readonly, true);
  assert.equal(h.view.code.opts.language, "py");
  assert.ok(Object.keys(h.view.code.opts.syntax).length > 0, "syntax colours pass through");
  assert.equal(pyExecs(h.env).length, 1, "the file was read once, never re-read");
});

test("selectable ordinary previews: an early settings load hands the finished read to a native editor", async () => {
  const file = { path: "/repo/plain.py", root: "/repo", on: null };
  const source = "def f():\n\treturn 42\n";
  const h = await world({
    file,
    texts: { "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: false } }) },
  });
  await flush();
  assert.equal(h.view.gutterOn, false);
  assert.equal(h.view.code, null, "no editor before the file lands");
  pyExecs(h.env)[0].res(ok(source));
  await flush();
  const el = h.view.render(h.cx);
  assert.equal(findKind(el, "editor").length, 1, "the landed read creates one native editor");
  assert.equal(h.view.code.value(), source);
  assert.equal(h.view.code.opts.readonly, true);
  assert.equal(h.view.code.opts.language, "py");
  assert.equal(h.view.notebookCandidate, false, "a plain script is not a notebook");
});

test("selectable ordinary previews: a loaded JSON is not re-read when the gutter goes away", async () => {
  const file = { path: "/repo/plain.json", root: "/repo", on: null };
  const source = '{"message":"hello","value":42}\n';
  let finishSettings;
  const settingsGate = new Promise((resolve) => { finishSettings = resolve; });
  const h = await world({ file, texts: { "/app/mods/echo-files/mod.json": settingsGate, "/repo/plain.json": source } });
  await flush();
  assert.equal(h.view.text, source);
  const reads = () => h.env.reads.filter(([p]) => p === "/repo/plain.json").length;
  assert.equal(reads(), 1);
  finishSettings(JSON.stringify({ settings: { gutter: false } }));
  await flush();
  const previewEl = h.view.render(h.cx);
  assert.ok(findById(previewEl, "td-root-v"), "JSON opens in interactive collapsible tree preview by default");
  click(findById(previewEl, "viewer-view-code"), h.cx);
  const el = h.view.render(h.cx);
  assert.equal(findKind(el, "editor").length, 1, "the cached text becomes a native editor");
  assert.equal(h.view.code.value(), source);
  assert.equal(h.view.code.opts.readonly, true);
  assert.equal(h.view.code.opts.language, "json");
  assert.equal(reads(), 1, "no extra file read for the swap");
});

test("selectable ordinary previews: an empty file still opens a native editor", async () => {
  const file = { path: "/repo/empty.json", root: "/repo", on: null };
  const h = await world({
    file,
    texts: { "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: false } }), "/repo/empty.json": "" },
  });
  await flush();
  const el = h.view.render(h.cx);
  assert.equal(h.view.text, "");
  assert.equal(findKind(el, "editor").length, 1, "an empty file is a valid editor, not Loading…");
  assert.equal(h.view.code.value(), "");
});

test("Preview and Code move the segmented selection with a spring and snap under Reduce Motion", async () => {
  const file = { path: "/repo/doc.md", root: "/repo", on: null };
  const { view, env, cx } = await world({ file, texts: { [file.path]: "# Contents" } });
  await flush();
  const render = () => view.render(cx);
  const selection = () => findById(render(), "viewer-view-selection");
  assert.deepEqual(selection().styles.left, [2]);
  click(findById(render(), "viewer-view-code"), cx);
  const code = selection();
  assert.deepEqual(code.styles.left, [code.styles.w[0] + 4]);
  assert.deepEqual(JSON.parse(JSON.stringify(code.styles.spring)), ["left", { response: 230, damping: 1.0 }]);
  env.store.set("echo.system", { reduceMotion: true });
  assert.equal(selection().transitions.left.duration, 0);
  assert.equal(selection().styles.spring, undefined);
});

test("selectable ordinary previews: a rendered notebook is untouched by late settings", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  let finishSettings;
  const settingsGate = new Promise((resolve) => { finishSettings = resolve; });
  const h = await world({ file, texts: { "/app/mods/echo-files/mod.json": settingsGate } });
  pyExecs(h.env)[0].res(ok(ipynb([codeCell("x = 1"), { cell_type: "markdown", source: "# Title", metadata: {} }])));
  await flush();
  const preview = h.view.notebookPreview;
  const entities = h.env.entities.length;
  finishSettings(JSON.stringify({ settings: { gutter: false } }));
  await flush();
  assert.equal(h.view.notebookPreview, preview, "the same preview keeps rendering");
  assert.equal(h.view.notebookCandidate, true);
  const el = h.view.render(h.cx);
  assert.equal(findKind(el, "editor").length, 0, "no native editor inside a notebook view");
  assert.equal(h.env.editorStates.length, 0, "notebook code cells never allocated editors");
  assert.equal(h.env.entities.length, entities, "no new entities either");
  assert.equal(pyExecs(h.env).length, 1, "the notebook was read once");
  assert.equal(preview.tocVisible(), false, "the table of contents stays closed by default");
  assert.ok(codeBlocks(el).length >= 1, "coloured code cells still render");
});

test("selectable ordinary previews: a markdown preview still renders markdown", async () => {
  const file = { path: "/repo/note.md", root: "/repo", on: null };
  const h = await world({
    file,
    texts: { "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: false } }), "/repo/note.md": "# Note\n\nbody\n" },
  });
  await flush();
  const el = h.view.render(h.cx);
  assert.ok(findKind(el, "markdown").length > 0, "the markdown preview renders");
  assert.equal(findKind(el, "editor").length, 0, "no native editor in the preview body");
  assert.ok(h.view.code, "the Code view has a native editor ready");
});

test("theme changes refresh selectable code without rereading or losing selection", async () => {
  const file = { path: "/repo/plain.py", root: "/repo", on: null };
  const source = "def greet(name):\n    return name\n";
  const h = await world({ file, texts: { "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: false } }) } });
  pyExecs(h.env)[0].res(ok(source));
  await flush();
  const previous = h.view.code;
  previous.set_selected_range({ start: 4, end: 9 });
  previous.focus();
  const states = h.env.editorStates.length;
  const reads = h.env.reads.length, execs = h.env.execs.length;
  h.env.theme.ansi5 = "#79449d";
  h.env.theme.ansi2 = "#24733e";
  h.view.syncViewer(h.cx);
  const next = h.view.code;
  assert.notEqual(next, previous);
  assert.equal(previous.released, true);
  assert.equal(next.opts.syntax.keyword, "#79449d");
  assert.equal(next.opts.syntax.string, "#24733e");
  assert.equal(next.value(), source);
  assert.equal(next.opts.readonly, true);
  assert.equal(next.opts.language, "py");
  assert.deepEqual(next.selected_range(), { start: 4, end: 9 });
  assert.equal(next.focusCalls, 1);
  h.view.syncViewer(h.cx);
  h.view.render(h.cx);
  assert.equal(h.view.code, next, "unchanged palette retains native state");
  assert.equal(h.env.editorStates.length, states + 1);
  assert.equal(h.env.reads.length, reads);
  assert.equal(h.env.execs.length, execs);
});

test("theme changes refresh notebook Source without rebuilding notebook cells", async () => {
  const file = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const raw = ipynb([codeCell("x = 1")]);
  const h = await world({ file });
  pyExecs(h.env)[0].res(ok(raw));
  await flush();
  const preview = h.view.notebookPreview;
  h.view.setNotebookView("source", h.cx);
  pyExecs(h.env)[1].res(ok(raw));
  await flush();
  const previous = h.view.notebookSourceCode;
  previous.set_selected_range({ start: 0, end: 10 });
  const states = h.env.editorStates.length;
  const reads = h.env.reads.length, execs = h.env.execs.length;
  h.env.theme.ansi2 = "#24733e";
  h.view.syncViewer(h.cx);
  const next = h.view.notebookSourceCode;
  assert.notEqual(next, previous);
  assert.equal(previous.released, true);
  assert.equal(next.opts.syntax.string, "#24733e");
  assert.equal(next.opts.language, "json");
  assert.equal(next.opts.readonly, true);
  assert.equal(next.value(), raw);
  assert.deepEqual(next.selected_range(), { start: 0, end: 10 });
  assert.equal(next.focusCalls, 0, "don't steal keyboard focus");
  assert.equal(h.view.notebookPreview, preview);
  h.view.syncViewer(h.cx);
  assert.equal(h.env.editorStates.length, states + 1);
  assert.equal(h.env.reads.length, reads);
  assert.equal(h.env.execs.length, execs);
});

test("Files unmounts the scrollbar on viewport exit and ignores duplicate hover events", async () => {
  const h = await world({ props: { mode: "sidebar", hoverScrollbars: true } });
  h.view.entries.set("", [{ name: "sample.txt", dir: false }]);
  const el = h.view.render(h.cx);
  const owner = findById(el, "files-list");
  assert.ok(owner, "the file list scroll owner renders");
  assert.equal(owner.kind, "vlist", "the file list uses a virtual list");
  assert.equal(owner.scrollHandle, h.view.treeScroll, "virtual list tracks treeScroll");
  assert.equal(owner.styles.overflow_y_scrollbar, undefined, "no automatic bar when opted in");
  assert.equal(el.handlers.on_hover, undefined);
  assert.equal(owner.handlers.on_hover, undefined);
  const hover = findById(el, "files-list-viewport").handlers.on_hover;
  const bars = () => findKind(h.view.render(h.cx), "scrollbar");
  const before = h.env.notifies;
  assert.equal(bars().length, 0);
  hover(false, h.cx);
  hover(true, h.cx);
  hover(true, h.cx);
  assert.deepEqual(bars().map(bar => [bar.elementId, ...bar.styles.mode]), [["files-list", "always"]]);
  hover(false, h.cx);
  hover(false, h.cx);
  assert.equal(bars().length, 0);
  assert.equal(h.env.notifies, before + 2);
});

test("tabbed Files aligns the first row below its borderless 30 px header", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar", glassInspector: true } });
  await flush();
  view.entries.set("", [{ name: "sample.txt", dir: false }]);
  const legacy = view.render(cx);
  assert.deepEqual(findById(legacy, "files-header").styles.h, [42]);
  assert.match(strings(findById(legacy, "files-title")), /Files/);
  const legacyBody = findById(legacy, "files-list-body");
  const legacyList = findById(legacy, "files-list");
  assert.deepEqual([legacyBody.styles.pl, legacyBody.styles.pr], [[6], [6]]);
  assert.equal(legacyList.vlistSizes[0], 6);
  assert.equal(legacyList.vlistSizes.at(-1), 6);
  assert.equal(view.treeEdges.topInset, 6);
  env.layout = { id: "inspector", type: "column", children: [
    { id: "inspector-body", type: "stack", active: "files", children: [{ id: "files", type: "block" }] },
  ] };
  const panel = view.render(cx);
  const header = findById(panel, "files-header");
  assert.deepEqual(header.styles.h, [30]);
  assert.equal(header.styles.border_b, undefined);
  const body = findById(panel, "files-list-body");
  const list = findById(panel, "files-list");
  assert.deepEqual([body.styles.pl, body.styles.pr], [[6], [6]]);
  assert.equal(list.vlistSizes[0], 5);
  assert.equal(list.vlistSizes.at(-1), 2);
  assert.equal(view.treeEdges.topInset, 5);
  assert.equal(view.treeEdges.bottomInset, 2);
  assert.deepEqual(findById(panel, "files-list-viewport").styles.pb, [10]);
  assert.equal(strings(findById(header, "files-title")).trim(), "repo");
  const folderTrigger = findById(header, "files-folder").styles.trigger[0];
  assert.equal(folderTrigger.elementId, "files-folder-trigger");
  assert.deepEqual(folderTrigger.styles.size, [24]);
  for (const id of ["files-hidden", "files-mentions", "files-refresh"])
    assert.deepEqual(findById(header, id).styles.size, [24]);
  assert.deepEqual(findById(panel, "hig-inspector-surface").styles.rounded_b, [12]);
  env.layout = {};
  view.render(cx);
  assert.equal(view.treeEdges.topInset, 6);
  assert.equal(view.treeEdges.bottomInset, 6);
});

test("Files shares one viewer registry snapshot across rows and preserves open-file highlights", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  view.entries.set("", Array.from({ length: 40 }, (_, i) => ({ name: `file-${i}.txt`, dir: false })));
  env.store.set(VIEWER_KEY, {
    first: { file: { path: "/repo/file-0.txt" } },
    last: { file: { path: "/repo/file-39.txt" } },
    closed: null,
    pending: { file: {} },
  });
  env.viewerReads = 0;
  const tree = view.render(cx);
  assert.equal(env.viewerReads, 1);
  for (const index of [0, 39]) assert.deepEqual(
    findById(tree, `files-row-file-${index}.txt`).childrenList[0].styles.bg, [env.theme.selected]);
  assert.equal(findById(tree, "files-row-file-1.txt").childrenList[0].styles.bg, undefined);

  const direct = view.row("file-0.txt", "file-0.txt", false, 0, env.theme, view, true, false);
  assert.equal(env.viewerReads, 2);
  assert.deepEqual(direct.childrenList[0].styles.bg, [env.theme.selected]);
  assert.equal(typeof direct.handlers.on_click, "function", "direct view.row() stays interactive by default");
  assert.equal(typeof direct.handlers.on_mouse_down, "function", "direct view.row() keeps right-click handler by default");
  env.store.set(VIEWER_KEY, { first: { space: "s", file: { path: "/repo/file-0.txt" } } });
  const ranBeforeDirect = env.ran.length, overlaysBeforeDirect = env.overlays.length;
  direct.handlers.on_click({ click_count: 1 }, cx);
  assert.equal(env.ran.length, ranBeforeDirect + 1, "direct view.row() click opens file");
  direct.handlers.on_mouse_down({}, cx);
  assert.equal(env.overlays.length, overlaysBeforeDirect + 1, "direct view.row() secondary press opens menu");
});

test("Files tree leaves 2 pt between 24 pt pills while nested guides join", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar", glassInspector: true } });
  await flush();
  view.entries.set("", [{ name: "src", dir: true }]);
  view.entries.set("src", ["a.txt", "b.txt"].map(name => ({ name, dir: false })));
  view.folders.add("src");
  env.store.set(VIEWER_KEY, { a: { file: { path: "/repo/src/a.txt" } } });
  const tree = view.render(cx);
  for (const name of ["src", "src/a.txt", "src/b.txt"]) {
    const row = findById(tree, `files-row-${name}`);
    const fill = row.childrenList[0];
    assert.deepEqual([row.styles.h, row.styles.py, fill.styles.top, fill.styles.bottom], [[26], [1], [1], [1]]);
    assert.deepEqual(fill.styles.rounded, [(row.styles.h[0] - fill.styles.top[0] - fill.styles.bottom[0]) / 2]);
    assert.ok(fill.styles.hover);
    if (name === "src/a.txt") assert.deepEqual(fill.styles.bg, [env.theme.selected]);
    const guide = row.childrenList.at(-1);
    assert.deepEqual(guide.styles.left, [14.5]);
    assert.deepEqual(guide.styles.bottom, [0]);
    if (name === "src") assert.deepEqual(guide.styles.h, [7]);
    else assert.deepEqual(guide.styles.top, [0]);
  }
});

test("Files indexes changed directory ancestors once and keeps their dots and colors", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  const folders = ["src", "src-old", "src/nested", "src/clean", "docs", "untracked"];
  const marks = { "/repo/src/nested/file.txt": { mark: "M" }, "/repo/src-old/file.txt": { mark: "A" },
    "/repo/docs": { mark: "U" }, "/else/untracked/file.txt": { mark: "M" } };
  const expected = changedDirectories(marks);
  for (const folder of ["", "/repo", "/else", ...folders.map(name => `/repo/${name}`)])
    assert.equal(expected.has(folder), holdsChange(marks, folder), folder);

  view.entries.set("", folders.filter(name => !name.includes("/")).map(name => ({ name, dir: true })));
  view.entries.set("src", ["nested", "clean"].map(name => ({ name, dir: true })));
  view.folders.add("src");
  let enumerations = 0;
  view.marks = new Proxy(marks, { ownKeys(target) { enumerations++; return Reflect.ownKeys(target); } });
  const frame = view.render(cx);
  assert.equal(enumerations, 1, "listing and painting reuse the same directory index");
  for (const folder of folders) {
    const row = findById(frame, `files-row-${folder}`), dirty = expected.has(`/repo/${folder}`);
    const dots = findAll(row, node => node.styles.size?.[0] === 6 && node.styles.bg?.[0] === env.theme.blocked);
    const highlights = findAll(row, node => node.styles.text_color?.[0] === env.theme.blocked
      && node.childrenList.includes(folder.split("/").at(-1)));
    assert.equal(dots.length, Number(dirty), folder);
    assert.equal(highlights.length, Number(dirty), folder);
    const cachedRow = view.treeRowCache.rows.find(r => r.key === folder);
    assert.equal(cachedRow.signature, dirty, `row signature matches dirty status for ${folder}`);
  }
  // Changing a file mark updates row signatures and triggers a RefreshRows change effect.
  view.marks = { ...marks, "/repo/src/clean/file.txt": { mark: "M" } };
  view.render(cx);
  assert.equal(view.treeRowCache.rows.find(r => r.key === "src/clean").signature, true);
  assert.equal(view.treeMotion.effects.get("src/clean")?.kind, "change");
});

test("inspector scroll fades follow overflow and both scroll edges", async () => {
  const h = await world({ props: { mode: "sidebar", glassInspector: true, hoverScrollbars: true } });
  h.view.entries.set("", [{ name: "sample.txt", dir: false }]);
  const render = () => h.view.render(h.cx);
  let frame = render();
  const viewport = findById(frame, "files-list-viewport");
  viewport.handlers.on_size_change({ width: 260, height: 160 }, h.cx);
  frame = render();
  assert.equal(findById(frame, "scroll-edge-top"), null);
  assert.equal(findById(frame, "scroll-edge-bottom"), null);

  h.view.entries.set("", Array.from({ length: 12 }, (_, i) => ({ name: `sample-${i}.txt`, dir: false })));
  h.view.listingVersion = (h.view.listingVersion ?? 0) + 1;
  frame = render();
  assert.equal(findById(frame, "scroll-edge-top"), null);
  const bottomFade = findById(frame, "scroll-edge-bottom");
  assert.deepEqual(bottomFade.styles.bottom, [10], "the fade stays inside the rounded rim");
  findById(frame, "files-list-viewport").handlers.on_scroll_wheel({ delta: { y: -75 } }, h.cx);
  frame = render();
  const topFade = findById(frame, "scroll-edge-top");
  assert.equal(topFade.childrenList.length, 1);
  assert.deepEqual(topFade.childrenList[0].styles.h, [14], "the pinned edge is a continuous feather");
  assert.ok(findById(frame, "scroll-edge-bottom"));

  findById(frame, "files-list-viewport").handlers.on_scroll_wheel({ delta: { y: -1000 } }, h.cx);
  frame = render();
  assert.ok(findById(frame, "scroll-edge-top"));
  assert.equal(findById(frame, "scroll-edge-bottom"), null);
});

test("without hoverScrollbars the sidebar keeps its automatic scrollbar policy", async () => {
  for (const glassInspector of [false, true]) {
    const h = await world({ props: { mode: "sidebar", glassInspector } });
    h.view.entries.set("", Array.from({ length: 50 }, (_, i) => ({ name: `sample-${i}.txt`, dir: false })));
    h.view.listingVersion = 1;
    const el = h.view.render(h.cx);
    const owner = findById(el, "files-list");
    assert.equal(owner.kind, "vlist", "default rendering uses the virtualized list");
    const bars = findKind(el, "scrollbar");
    assert.equal(bars.length, 1, "virtual list mounts its paired native scrollbar");
    assert.equal(bars[0].elementId, "files-list");
    assert.equal(bars[0].styles.mode, undefined, "default rendering keeps automatic scrollbar visibility");
    assert.equal(findById(el, "files-list-pill-scrollbar"), null, "default rendering mounts no custom pill wrapper");
    assert.equal(findById(el, "files-list-scroll-thumb"), null, "default rendering paints no idle custom thumb");
    assert.equal(el.handlers.on_hover, undefined);
    assert.equal(findById(el, "files-list-viewport").handlers.on_hover, undefined);
  }
});

test("a cold folder animates 500 children virtually and reuses its clean listing on reversal", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar", glassInspector: true } });
  await flush();
  view.entries.set("", [{ name: "Cold", dir: true }, { name: "Next.txt", dir: false }]);
  const render = () => view.render(cx);
  let finish;
  const read = env.exec;
  env.exec = (bin, args, opts) => bin === "sh" && args[2] === "files" && args.at(-1) === "/repo/Cold"
    ? new Promise(resolve => { finish = resolve; }) : read(bin, args, opts);
  clickRow(render(), "files-row-Cold", cx);
  assert.equal(findById(render(), "file-refresh-Cold/child.txt"), null);
  finish(ok("/repo/Cold\0" + Array.from({ length: 500 }, (_, i) => `f\0item-${i}.txt\0`).join("")));
  await flush();

  const prefix = `files-disclosure-${view.key}-Cold-start-`;
  const tickPrime = (frame) => {
    const marker = findAll(findById(frame, "files-list-viewport"),
      el => typeof el.elementId === "string" && el.elementId.startsWith(prefix))[0];
    assert.ok(marker, "disclosure prime mounts outside v_virtual_list");
    assert.equal(findAll(findById(frame, "files-list"),
      el => typeof el.elementId === "string" && el.elementId.startsWith(prefix)).length, 0);
    marker.handlers.on_size_change({}, cx);
    env.timers.pop()();
  };
  let frame = render();
  let list = findById(frame, "files-list");
  // Seed frame reveals 0 child height -> 0 child slots emitted (top + Cold + Next.txt + bottom = 4)
  assert.equal(list.vlistCount, 4, "seed frame emits 0 unrevealed child slots");
  assert.equal(view.treeMotion.effects.size, 0);
  tickPrime(frame);
  assert.ok(view.treeFrames && !view.treeFrames.canceled, "active disclosure runs frame timer");
  env.timers.pop()(); // finish opening
  frame = render();
  list = findById(frame, "files-list");
  assert.equal(list.vlistCount, 504);
  assert.equal(list.vlistSizes[2], 26, "settled children sit at full row height");
  env.intervals.at(-1).fn(cx);
  assert.equal(view.treeFrames, null, "frame timer cancels once settled");

  clickRow(frame, "files-row-Cold", cx);
  frame = render();
  list = findById(frame, "files-list");
  assert.equal(list.vlistCount, 504);
  assert.equal(list.vlistSizes[2], 26, "closing seed starts at full height");
  const ghosts = findAll(list, el => typeof el.elementId === "string" && el.elementId.startsWith("files-departing-"));
  assert.equal(ghosts.length, 500);
  assert.ok(ghosts.every(el => !Object.keys(el.handlers).length));
  tickPrime(frame);
  const oldFinish = env.timers.at(-1);
  const listing = view.entries.get("Cold");
  const before = env.notifies;
  finish = null;
  clickRow(render(), "files-row-Cold", cx);
  await flush();
  assert.equal(finish, null, "a warm reopen starts no directory read");
  assert.equal(view.entries.get("Cold"), listing);
  assert.equal(env.notifies, before + 1, "only the interaction repaints");
  oldFinish();
  frame = render();
  list = findById(frame, "files-list");
  assert.ok(findById(list, "files-row-Cold/item-0.txt"));
  tickPrime(frame);
  env.timers.pop()();
  assert.equal(view.disclosures.size, 0);
  env.intervals.at(-1).fn(cx);
  assert.equal(view.treeFrames, null);

  env.store.set("echo.system", { reduceMotion: true });
  const timersBefore = env.timers.length;
  clickRow(render(), "files-row-Cold", cx);
  frame = render();
  list = findById(frame, "files-list");
  assert.equal(list.vlistCount, 4, "Reduce Motion collapses immediately with no ghost slots");
  assert.equal(view.disclosures.size, 0);
  assert.equal(view.treeFrames, null);
  assert.equal(env.timers.length, timersBefore);
});

test("loading, empty and hidden-only folders paint a guide stem only for visible children", async () => {
  const { view, cx } = await world({ props: { mode: "sidebar", glassInspector: true } });
  await flush();
  view.entries.set("", ["Loading", "Empty", "Hidden"].map(name => ({ name, dir: true })));
  view.entries.set("Empty", []);
  view.entries.set("Hidden", [{ name: ".dot", dir: false }]);
  for (const name of ["Loading", "Empty", "Hidden"]) view.folders.add(name);
  const stem = (tree, name) => findAll(findById(tree, `files-row-${name}`),
    e => e.styles.h?.[0] === 7 && e.styles.w?.[0] === 1 && e.styles.bottom?.[0] === 0).length;
  const before = view.render(cx);
  for (const name of ["Loading", "Empty", "Hidden"]) assert.equal(stem(before, name), 0, name);
  view.toggleHidden(cx);
  assert.equal(stem(view.render(cx), "Hidden"), 1);
});

test("closing a cold Files folder during its read leaves cached children closed", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar", glassInspector: true } });
  await flush();
  view.entries.set("", [{ name: "Cold", dir: true }]);
  const render = () => view.render(cx);
  let finish;
  const read = env.exec;
  env.exec = (bin, args, opts) => bin === "sh" && args[2] === "files" && args.at(-1) === "/repo/Cold"
    ? new Promise(resolve => { finish = resolve; }) : read(bin, args, opts);
  clickRow(render(), "files-row-Cold", cx);
  clickRow(render(), "files-row-Cold", cx);
  finish(ok("/repo/Cold\0f\0child.txt\0"));
  await flush();
  assert.equal(view.entries.has("Cold"), true);
  assert.equal(view.folders.has("Cold"), false);
  assert.equal(findById(render(), "file-refresh-Cold/child.txt"), null);
});

const EDITOR_CACHE = "echo-files.editors";
const DIFF_CACHE = "echo-files.has-changes";
const FILES_AGENT_CACHE = "echo-files.new-agents.";
const NEW_MENU_AGENT_CACHE = "echo-new-menu.agents";
const installedAgent = name => ({ key: name.toLowerCase(), name, run: [name.toLowerCase()], installed: true });

test("Files carries installed program artwork from discovery into named menu sections", async () => {
  const target = { path: "/repo/a", root: "/repo", relative: "a" };
  const { view, env, cx } = await world({ props: { mode: "menu", target } });
  const program = { ...installedAgent("Code"), icon: "programs/code.png", tint: false };
  env.knownAgents = [program, { ...installedAgent("Missing"), installed: false }];
  env.agents = [{ address: "a", space: "s", tab_name: "Review", program: { key: "code", icon: "programs/code.svg", tint: true } }];
  view.findNewAgents(null, cx);
  await flush();
  const cached = env.store.get(FILES_AGENT_CACHE);
  assert.equal(cached.length, 1);
  assert.equal(cached[0].icon, program.icon);
  assert.equal(cached[0].tint, false);
  view.showRowMenu(target);
  assert.equal(env.overlays[0].height, 10 + 9 * 30 + 4 * 9 + 2 * 22);
  const list = findById(view.render(cx), "files-menu-list");
  const headers = list.childrenList.filter(el => el.styles.h?.[0] === 22);
  assert.deepEqual(headers.map(strings), ["Send to Agent", "Send to New Agent"]);
  for (const header of headers) assert.deepEqual([header.styles.text_size, header.styles.px], [[11], [9]]);
  for (const divider of list.childrenList.filter(el => el.styles.h?.[0] === 1))
    assert.deepEqual([divider.styles.mx, divider.styles.my], [[8], [4]]);
  for (const [id, label, accessible, icon] of [
    ["agent-a", "Review", "Send to Review", "svg:programs/code.svg"],
    ["agent-spawn-a", "Review", "Send to Review (spawn)", "svg:programs/code.svg"],
    ["agent-new:code", "Code", "Send to new Code", "image:programs/code.png"],
  ]) {
    const row = findById(list, "files-menu-" + id);
    assert.equal(strings(row.childrenList[0]), icon);
    assert.equal(strings(row.childrenList[1]), label);
    assert.deepEqual(row.styles.accessibility_label, [accessible]);
  }
  const hint = findById(list, "files-menu-agent-spawn-a").childrenList[2];
  assert.equal(strings(hint), "Sub-agent");
  assert.deepEqual([hint.styles.text_size, hint.styles.text_color], [[11], [env.theme.dim]]);
});

test("agent discoveries from different Files instances only publish the latest result per machine", async () => {
  const { env, view, cx } = await world({ props: { mode: "menu" } });
  const other = new view.constructor();
  const pending = [];
  env.discoverAgents = on => new Promise((resolve, reject) => pending.push({ on, resolve, reject }));
  view.findNewAgents("A", cx);
  other.findNewAgents("B", cx);
  other.findNewAgents("A", cx);
  view.findNewAgents("A", cx);
  assert.deepEqual(pending.map(r => r.on), ["A", "B", "A", "A"]);
  pending[1].resolve([installedAgent("Beta")]);
  pending[3].resolve([installedAgent("Alpha")]);
  await flush();
  pending[2].reject(new Error("old request failed"));
  pending[0].resolve([installedAgent("Old")]);
  await flush();
  assert.deepEqual(Array.from(view.newAgentChoices("A"), a => a.address), ["new:alpha"]);
  assert.deepEqual(Array.from(view.newAgentChoices("B"), a => a.address), ["new:beta"]);
  assert.equal(view.newAgentChoices(null).length, 0);
});

test("findEditors starts every Spotlight lookup together and keeps editor order", async () => {
  const { env, view, cx } = await world({ props: { mode: "menu" } });
  const pending = [];
  env.exec = (bin, [query]) => new Promise(resolve => pending.push({ bin, query, resolve }));
  view.findEditors(cx, [{ name: "Extra", bundle: "org.example.Editor" }]);
  assert.equal(pending.length, 7);
  assert.ok(pending.every(({ bin }) => bin === "mdfind"));
  for (const { query, resolve } of pending.reverse()) {
    resolve(ok(query.includes("com.microsoft.VSCode") ? "" : "/Applications/Editor.app\n"));
  }
  await flush();
  assert.deepEqual(Array.from(env.store.get(EDITOR_CACHE), editor => editor.name),
    ["Zed", "Cursor", "Windsurf", "Sublime Text", "Nova", "Extra"]);
});

test("the snapshots worker warms missing Files menu caches and preserves populated ones", async () => {
  const props = { mode: "snapshots" };
  const texts = { "/app/mods/echo-git/mod.json": "{}" };
  const first = await world({ props, texts });
  await flush();
  assert.equal(first.env.store.get(DIFF_CACHE), true);
  assert.deepEqual(Array.from(first.env.store.get(EDITOR_CACHE)), []);
  assert.equal(first.env.execs.filter(({ bin }) => bin === "mdfind").length, 6);
  const warm = await world({ props, texts, sharedInit: { [DIFF_CACHE]: false, [EDITOR_CACHE]: [] } });
  await flush();
  assert.equal(warm.env.store.get(DIFF_CACHE), false);
  assert.equal(warm.env.reads.length, 0);
  assert.equal(warm.env.execs.length, 0);
});

test("Snapshots apply the mod's native preview opt-out without overwriting the shared toggle or seeding the default", async () => {
  for (const { settings, cached, toggle, expected } of [
    { settings: {} },
    { settings: { nativePreview: false }, expected: false },
    { settings: { nativePreview: false }, cached: true, expected: false },
    { settings: { nativePreview: false }, toggle: true, expected: true },
  ]) {
    const env = makeEnv({
      props: { mode: "snapshots" },
      sharedInit: cached ? { [EDITOR_CACHE]: [] } : {},
      texts: { "/app/mods/echo-files/mod.json": JSON.stringify({ settings }) },
    });
    delete env.settings.nativePreview;
    const { Cls, loadFile } = await loadMod(env);
    const { NATIVE_PREVIEW_KEY, nativePreviewEnabled } = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
    const worker = new Cls();
    worker.init(null, env.cx);
    if (toggle !== undefined) env.store.set(NATIVE_PREVIEW_KEY, toggle);
    let updates = 0;
    worker.nativePreview.update = () => updates++;
    worker.nativeDockTimer.fn(env.cx);
    assert.equal(updates, 0, "the dock must wait for a possible mod opt-out");
    await flush();
    assert.equal(env.store.get(NATIVE_PREVIEW_KEY), expected);
    assert.equal(nativePreviewEnabled(), expected !== false);
    assert.equal(updates, expected === false ? 1 : 0);
    const first = worker.nativeDockTimer;
    worker.nativeDockTimer.fn(env.cx);
    assert.equal(updates, expected === false ? 2 : 1);
    assert.ok(first.canceled);
    assert.equal(worker.nativeDockTimer, null);
    worker.snapshotsTimer.fn(env.cx);
    worker.snapshotsTimer.fn(env.cx);
    assert.equal(updates, expected === false ? 2 : 1, "idle workers without a host skip updates");
    await worker.close();
  }
});

test("snapshots ignore an opt-out loaded after close before entering update or changing shared state", async () => {
  const env = makeEnv({ props: { mode: "snapshots" }, sharedInit: { [EDITOR_CACHE]: [] } });
  delete env.settings.nativePreview;
  const pending = [];
  env.readGate = new Map([["/app/mods/echo-files/mod.json", pending]]);
  const { Cls } = await loadMod(env);
  const worker = new Cls();
  worker.init(null, env.cx);
  let updates = 0;
  worker.nativePreview.update = () => updates++;
  const fast = worker.nativeDockTimer, slow = worker.snapshotsTimer;
  fast.fn(env.cx);
  slow.fn(env.cx);
  assert.equal(updates, 0);
  await worker.close();
  const count = env.intervals.length;
  pending.shift()(JSON.stringify({ settings: { nativePreview: false } }));
  await flush();
  assert.equal(updates, 0);
  assert.equal(env.store.has("echo-files.native-preview"), false);
  assert.equal(env.intervals.length, count);
  assert.ok(fast.canceled && slow.canceled);
});

test("snapshots commands wake the native dock immediately and close prevents re-arming", async () => {
  const { view: worker, env, cx } = await world({ props: { mode: "snapshots" } });
  const command = async cmd => { env.commandWaiter(cmd); await flush(); };
  const slow = worker.snapshotsTimer;
  assert.equal(slow.ms, 1000);
  worker.nativeDockTimer.fn(cx);
  assert.equal(worker.nativeDockTimer, null);
  env.panes = [{ mod: "echo-files", pane: "p1", tab: "background" }];
  for (const cmd of ["native-preview-on", "toggle-native-preview", "dock-flush", "dock-state-sync"]) {
    if (cmd.startsWith("dock-")) env.store.set("echo-files.native-preview", true);
    await command(cmd);
    const fast = worker.nativeDockTimer;
    assert.equal(fast?.ms, 150, cmd);
    await command("dock-flush");
    assert.equal(worker.nativeDockTimer, fast);
    await command("native-preview-off");
    assert.ok(fast.canceled);
    assert.equal(worker.nativeDockTimer, null);
  }
  env.panes = [];
  await command("keyboard-on");
  assert.equal(worker.nativeDockTimer, null, "disabled native preview ignores late key claims");
  env.store.set("echo-files.native-preview", true);
  await command("keyboard-on");
  const fast = worker.nativeDockTimer;
  assert.equal(fast?.ms, 150);
  await worker.close();
  assert.ok(slow.canceled && fast.canceled);
  const count = env.intervals.length;
  env.panes = [{ mod: "echo-files" }];
  let commands = 0;
  const handle = worker.nativePreview.handleCommand.bind(worker.nativePreview);
  worker.nativePreview.handleCommand = cmd => { commands++; return handle(cmd); };
  await command("native-preview-on");
  assert.equal(commands, 0);
  assert.equal(env.store.get("echo-files.native-preview"), true);
  slow.fn(cx);
  fast.fn(cx);
  assert.equal(worker.nativeDockTimer, null);
  assert.equal(env.intervals.length, count);
});

async function snapshotDockWorker() {
  const env = makeEnv({ props: { mode: "snapshots" }, sharedInit: { layout: "echo" } });
  const batches = [];
  env.writeTextFile = async (path, text) => {
    if (!path.endsWith("/slots.json")) return;
    const batch = { path, ...JSON.parse(text) };
    if (env.beforeSlotWrite) await env.beforeSlotWrite(batch);
    batches.push(batch);
  };
  const { Cls, context, loadFile } = await loadMod(env);
  const dock = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
  env.store.set(dock.NATIVE_PREVIEW_KEY, true);
  env.spaces[0].tabs = [{ id: "t", active: true }];
  env.layout = { children: [{ id: "shell", children: [{ id: "work", children: [{ id: "work-body" }] }] }] };
  context.window.bounds = context.window.viewport_size = () => ({ x: 0, y: 0, width: 1000, height: 800 });
  const worker = new Cls();
  worker.init(null, env.cx);
  const host = worker.nativePreview;
  const slow = () => worker.snapshotsTimer.fn(env.cx);
  const fast = () => worker.nativeDockTimer.fn(env.cx);
  const restore = (id = "v") => {
    env.panes = [{ mod: dock.MOD_NAME, pane: "p", tab: "t" }];
    dock.rememberDockSlot(id, { pane: "p", tab: "t", kind: "code", size: { width: 800, height: 600 } });
  };
  return { env, context, dock, worker, host, slow, fast, restore, batches };
}

test("snapshots restore panes on the slow tick, drain slots and keep the idle host heartbeat", async () => {
  const { env, dock, worker, host, slow, fast, restore } = await snapshotDockWorker();
  const update = host.update.bind(host);
  let updates = 0;
  host.update = () => { updates++; update(); };
  fast();
  assert.equal(worker.nativeDockTimer, null);
  env.panes = [{ mod: dock.MOD_NAME, pane: "p", tab: "t" }];
  slow();
  assert.equal(updates, 2);
  assert.equal(worker.nativeDockTimer?.ms, 150);
  slow();
  assert.equal(updates, 2, "the slow timer never duplicates fast updates");

  host.started = true;
  host.dir = "/app/cache/mock-session";
  host.checkAt = Infinity;
  for (const disable of [false, true]) {
    restore();
    if (disable) slow();
    else fast();
    await host.publishPromise;
    const active = JSON.parse(host.lastWrittenText);
    assert.deepEqual(active.slots.map(s => s.id), ["v"]);
    assert.deepEqual(active.liveSlotIds, ["v"]);
    const timer = worker.nativeDockTimer;
    if (disable) {
      env.commandWaiter("native-preview-off");
      await flush();
    } else {
      env.panes = [];
      dock.forgetDockSlot("v");
      fast();
      assert.ok(host.busy && !timer.canceled, "poll through the empty publish");
      await host.publishPromise;
    }
    const empty = JSON.parse(host.lastWrittenText);
    assert.deepEqual(empty.slots, []);
    assert.deepEqual(empty.liveSlotIds, []);
    fast();
    assert.ok(timer.canceled);
    assert.equal(worker.nativeDockTimer, null);
    const before = updates;
    slow();
    assert.equal(host.seq, empty.seq);
    host.lastWrittenAt -= 10_000;
    slow();
    await host.publishPromise;
    assert.equal(updates, before + 2);
    assert.equal(host.seq, empty.seq + 1);
    assert.equal(worker.nativeDockTimer, null);
  }
  await worker.close();
});

async function launchingDockWorker(rejectFirst = false) {
  const fixture = await snapshotDockWorker();
  const { env, context, dock, host, fast, restore } = fixture;
  const start = 10_000;
  let now = start, launches = 0;
  context.Date = class extends Date { static now() { return now; } };
  host.ensureBuilt = async () => "/app/cache/HerdrPreviewHost.app";
  const exec = env.exec;
  env.exec = async (bin, args, opts) => {
    if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/app/cache/mock-session-" + launches };
    if (args[2] === "herdr-preview-launch") {
      launches++;
      if (rejectFirst && launches === 1) throw new Error("fork rejected");
    }
    return exec(bin, args, opts);
  };
  const remove = (id = "v") => {
    env.panes = [];
    dock.forgetDockSlot(id);
  };
  const showTab = active => {
    env.spaces[0].tabs = [{ id: "t", active }, { id: "other", active: !active }];
  };
  restore();
  fast();
  await host.publishPromise;
  return { ...fixture, remove, showTab, advance: ms => { now += ms; }, advanceTo: ms => { now = start + ms; }, launches: () => launches };
}

test("snapshots stop polling after missing, rejected and confirmed native launches", async () => {
  for (const outcome of ["missing", "rejected", "confirmed"]) {
    const { env, dock, worker, host, fast, slow, remove, advance, launches } = await launchingDockWorker(outcome === "rejected");
    const timer = worker.nativeDockTimer;
    assert.equal(launches(), 1);
    assert.equal(host.started, outcome !== "rejected");
    assert.equal(host.awaitingReady, outcome !== "rejected");
    if (outcome === "confirmed") {
      env.texts[host.dir + "/state.json"] = JSON.stringify({ pid: 21, hostPid: 22, run: "ready" });
      fast();
      await flush();
      assert.equal(host.awaitingReady, false);
      assert.equal(env.store.get(dock.DOCK_STATE_KEY).run, "ready");
    }
    remove();
    if (outcome !== "rejected") {
      env.commandWaiter("native-preview-off");
      await flush();
    }
    if (outcome === "missing") {
      assert.equal(host.lastPublishedActive, false);
      advance(5999);
      fast();
      await flush();
      assert.equal(host.awaitingReady, true);
      assert.equal(timer.canceled, false);
      advance(1);
      fast();
      await host.publishPromise;
      assert.equal(host.dir, null);
      assert.equal(env.store.get(dock.DOCK_ERROR_KEY), null);
    }
    if (worker.nativeDockTimer) fast();
    assert.equal(host.awaitingReady, false, outcome);
    assert.equal(host.launchFailureCount, outcome === "rejected" ? 1 : 0);
    assert.ok(timer.canceled, outcome);
    assert.equal(worker.nativeDockTimer, null);
    if (outcome === "rejected") assert.match(env.store.get(dock.DOCK_ERROR_KEY), /fork rejected/);
    advance(10_000);
    slow();
    await host.publishPromise;
    assert.equal(host.started, outcome === "confirmed");
    assert.equal(launches(), 1);
    assert.equal(worker.nativeDockTimer, null);
    await worker.close();
  }
});

test("snapshots accept a final readiness reply before evicting the last slot", async () => {
  for (const mode of ["fresh", "sync", "queued sync", "stale poll"]) {
    const { env, dock, worker, host, fast, remove, advance, launches, batches } = await launchingDockWorker();
    const dir = host.dir;
    const path = dir + "/state.json";
    const pending = [];
    const stale = mode === "queued sync" || mode === "stale poll";
    const timers = env.timers.length;
    host.launchFailureCount = 1;
    env.texts[dir + "/pid"] = "11";
    if (mode !== "fresh") env.readGate = new Map([[path, pending]]);
    advance(5850);
    if (stale) {
      fast();
      await host.publishPromise;
      assert.equal(pending.length, 1);
    }
    advance(50);
    env.texts[path] = JSON.stringify({ pid: 11, hostPid: 22, run: "ready" });
    advance(40);
    if (mode === "sync" || mode === "queued sync") {
      env.commandWaiter("dock-state-sync");
      await flush();
      assert.equal(pending.length, 1);
      assert.equal(host.stateReadToken.syncPending, stale);
    }
    advance(10);
    remove();
    advance(50);
    fast();
    if (mode !== "fresh") {
      await flush();
      assert.equal(pending.length, 1, "join the existing read");
      advance(20);
      if (stale) {
        pending.shift()(JSON.stringify({ pid: 11, hostPid: 0, run: "old" }));
        await flush();
        assert.equal(pending.length, 1, mode);
        assert.equal(env.timers.length, timers + 1, mode);
        advance(10);
      }
      assert.equal(host.dir, dir);
      env.readGate.delete(path);
      pending.shift()(env.texts[path]);
    }
    await flush();
    assert.equal(env.timers.length, timers, mode);
    assert.equal(host.dir, dir);
    assert.equal(host.started, true);
    assert.equal(host.awaitingReady, false);
    assert.equal(host.launchFailureCount, 0);
    assert.equal(env.store.get(dock.NATIVE_PREVIEW_KEY), true);
    const empty = batches.at(-1);
    assert.equal(empty.path, dir + "/slots.json");
    assert.deepEqual(empty.slots, []);
    assert.deepEqual(empty.liveSlotIds, []);
    assert.equal(launches(), 1);
    fast();
    assert.equal(worker.nativeDockTimer, null);
    await worker.close();
  }
});

async function replayStuckSync({ rejectFirst = false, toggle = false }) {
  const { env, dock, worker, host, fast, remove, restore, advanceTo, launches, batches } = await launchingDockWorker(rejectFirst);
  if (rejectFirst) {
    assert.equal(host.launchFailureCount, 1);
    fast();
    await host.publishPromise;
  }
  assert.ok(host.started && host.awaitingReady);
  const dir = host.dir;
  const gen = host.sessionLaunchGen;
  const path = dir + "/state.json";
  env.texts[dir + "/pid"] = "11";
  env.texts[path] = JSON.stringify({ pid: 11, hostPid: 0, run: "empty" });
  advanceTo(10);
  if (toggle) {
    env.commandWaiter("toggle-native-preview");
    await flush();
    assert.ok(!dock.nativePreviewEnabled());
  } else {
    remove();
    fast();
    await host.publishPromise;
  }
  const pending = [];
  env.readGate = new Map([[path, pending]]);
  advanceTo(5850);
  fast();
  advanceTo(5940);
  env.commandWaiter("dock-state-sync");
  await flush();
  const timers = env.timers.length;
  advanceTo(6000);
  fast();
  assert.equal(env.timers.length, timers + 1);
  const deadline = env.timers.at(-1);
  if (toggle) {
    advanceTo(6010);
    env.commandWaiter("toggle-native-preview");
    await flush();
    assert.ok(dock.nativePreviewEnabled() && host.pendingFlush);
  }
  advanceTo(6020);
  pending.shift()(env.texts[path]);
  await flush();
  assert.equal(pending.length, 1);
  const stuck = pending.shift();
  assert.ok(host.busy && env.timers.includes(deadline), "queued sync keeps the original deadline");
  if (!toggle) {
    advanceTo(6030);
    restore();
    env.commandWaiter("dock-flush");
    await flush();
  }
  env.readGate.delete(path);
  const stateReads = () => env.reads.filter(([p]) => p === path).length;
  const beforeReplay = stateReads();
  advanceTo(6150);
  deadline();
  await flush();
  assert.equal(env.timers.length, timers);
  assert.equal(host.dir, dir);
  assert.deepEqual(batches.map(b => b.liveSlotIds), rejectFirst ? [["v"], ["v"], [], ["v"]] : [["v"], [], ["v"]]);
  assert.equal(host.launchFailureCount, rejectFirst ? 1 : 0);
  assert.equal(stateReads(), beforeReplay + 1, "replay must start a fresh read");

  advanceTo(6200);
  env.texts[path] = JSON.stringify({ pid: 11, hostPid: 22, run: "ready" });
  env.commandWaiter("dock-state-sync");
  await flush();
  assert.equal(host.awaitingReady, false);
  assert.equal(host.launchFailureCount, 0);
  assert.ok(dock.nativePreviewEnabled());
  const lastTick = toggle ? 14250 : 6300;
  for (let ms = 6300; ms < lastTick; ms += 150) {
    advanceTo(ms);
    fast();
    await Promise.all([host.publishPromise, host.stateReadToken?.promise]);
  }
  advanceTo(lastTick);
  env.readGate.set(path, pending);
  fast();
  await host.publishPromise;
  assert.ok(host.started && !host.awaitingReady && !host.buildUnavailable && dock.nativePreviewEnabled());
  assert.equal(host.dir, dir);
  assert.equal(host.sessionLaunchGen, gen);
  assert.equal(host.launchFailureCount, 0);
  assert.equal(launches(), rejectFirst ? 2 : 1);
  assert.equal(pending.length, 1);
  const current = host.stateReadToken;
  dock.rememberDockSlot("v", { commands: [{ seq: 5, name: "pdf.nextPage" }] });
  stuck(JSON.stringify({ pid: 11, hostPid: 33, run: "obsolete", keyboardClaimed: true, ackSeq: { v: 5 } }));
  await flush();
  assert.ok(host.stateReadToken === current);
  assert.equal(host.reportKey, false);
  assert.equal(env.store.get(dock.DOCK_STATE_KEY).run, "ready");
  assert.equal(env.store.get(dock.DOCK_SLOTS_KEY).v.commands.length, 1);
  pending.shift()(env.texts[path]);
  await current.promise;
  await worker.close();
}

test("snapshots detach a stuck sync on return and ignore its late state and acknowledgements",
  () => replayStuckSync({ rejectFirst: true }));
test("snapshots keep the sync deadline when preview is re-enabled before the first reply",
  () => replayStuckSync({ toggle: true }));

async function returnDuringFinalRead(fixture, timeoutAt, show) {
  const { env, context, dock, host, fast, advanceTo, launches, batches } = fixture;
  const dir = host.dir;
  const path = dir + "/state.json";
  const pending = [];
  env.readGate = new Map([[path, pending]]);
  advanceTo(timeoutAt);
  fast();
  assert.ok(host.busy);
  assert.equal(pending.length, 1);
  advanceTo(timeoutAt + 10);
  show();
  env.commandWaiter("dock-flush");
  await flush();
  assert.ok(host.pendingFlush);
  advanceTo(timeoutAt + 20);
  env.readGate.delete(path);
  pending.shift()(env.texts[path]);
  await flush();
  assert.equal(host.dir, dir);
  assert.equal(host.launchedAt, context.Date.now());
  assert.equal(batches.at(-1).time, host.launchedAt);
  assert.ok(host.started && host.awaitingReady && !host.busy && !host.pendingFlush);
  assert.equal(host.launchFailureCount, 0);
  assert.equal(host.buildUnavailable, false);
  assert.ok(dock.nativePreviewEnabled());
  assert.equal(launches(), 1);
}

async function replayReturningPanes({ failedWrite = false, retainSlot = false } = {}) {
  const fixture = await launchingDockWorker();
  const { env, worker, host, fast, remove, restore, showTab, advance, advanceTo, batches } = fixture;
  const setVisible = visible => {
    if (retainSlot) showTab(visible);
    else if (visible) restore();
    else remove();
  };
  const dir = host.dir;
  const path = dir + "/state.json";
  const unconfirmed = JSON.stringify({ pid: 11, hostPid: 0, run: "empty" });
  env.texts[dir + "/pid"] = "11";
  env.texts[path] = unconfirmed;
  const start = host.launchedAt;
  const cycles = failedWrite ? [[10, 6150], [6180, 12300]] : [[10, 6000], [6030, 12150]];
  for (const [closedAt, timeoutAt] of cycles) {
    advanceTo(closedAt);
    setVisible(false);
    fast();
    await host.publishPromise;
    assert.deepEqual(batches.at(-1).slots, []);
    assert.equal(host.lastPublishedActive, retainSlot);
    assert.equal(host.emptyWhileAwaiting, true);
    if (failedWrite) {
      let attempts = 0;
      env.beforeSlotWrite = () => { attempts++; throw new Error("write failed"); };
      advance(20);
      setVisible(true);
      fast();
      await host.publishPromise;
      assert.equal(attempts, 2);
      assert.equal(host.dir, dir);
      env.beforeSlotWrite = null;
      advance(20);
      setVisible(false);
      env.commandWaiter("dock-flush");
      await flush();
      assert.equal(batches.at(-1).time, start + closedAt, "empty payload was deduplicated");
      assert.equal(host.emptyWhileAwaiting, true);
    }
    await returnDuringFinalRead(fixture, timeoutAt, () => setVisible(true));
  }
  assert.ok(batches.every(b => b.path === dir + "/slots.json"));
  assert.deepEqual(batches.map(b => b.time - start), failedWrite ? [0, 10, 6170, 6180, 12320] : [0, 10, 6020, 6030, 12170]);
  assert.deepEqual(batches.map(b => b.slots.map(s => s.id)), [["v"], [], ["v"], [], ["v"]]);
  const hiddenIds = retainSlot ? ["v"] : [];
  assert.deepEqual(batches.map(b => b.liveSlotIds), [["v"], hiddenIds, ["v"], hiddenIds, ["v"]]);
  await worker.close();
}

test("snapshots replay returning panes on the same live host across two empty timeouts", () => replayReturningPanes());
test("snapshots rearm after a failed visible write and a deduplicated empty flush",
  () => replayReturningPanes({ failedWrite: true }));
test("snapshots rearm a hidden tab with retained slots after a failed visible write",
  () => replayReturningPanes({ failedWrite: true, retainSlot: true }));

test("snapshots retain the helper when hidden IDs change during a delayed visible write failure", async () => {
  for (const gainId of [true, false]) {
    const fixture = await launchingDockWorker();
    const { env, worker, host, fast, remove, restore, showTab, advanceTo, batches } = fixture;
    const dir = host.dir;
    const start = host.launchedAt;
    env.texts[dir + "/pid"] = "11";
    env.texts[dir + "/state.json"] = JSON.stringify({ pid: 11, hostPid: 0, run: "empty" });
    for (const [oldId, newId, closeAt, rejectAt, timeoutAt] of [
      ["v", "v1", 10, 6050, 6150],
      ["v1", "v2", 6180, 12220, 12300],
    ]) {
      advanceTo(closeAt);
      if (gainId) remove(oldId);
      else showTab(false);
      env.commandWaiter("dock-flush");
      await flush();

      let rejectWrite;
      const held = new Promise((_, reject) => { rejectWrite = reject; });
      const attempts = [];
      env.beforeSlotWrite = batch => {
        attempts.push(batch.slots.map(s => s.id));
        return held;
      };
      advanceTo(closeAt + 20);
      if (gainId) restore(newId);
      else showTab(true);
      env.commandWaiter("dock-flush");
      await flush();
      assert.ok(host.busy);
      advanceTo(closeAt + 40);
      if (gainId) showTab(false);
      else remove(oldId);
      for (let ms = timeoutAt - 6000; ms < rejectAt; ms += 150) {
        advanceTo(ms);
        fast();
        await host.stateReadToken.promise;
      }
      advanceTo(rejectAt);
      rejectWrite(new Error("write failed"));
      await host.publishPromise;
      env.beforeSlotWrite = null;
      const attemptedId = gainId ? newId : oldId;
      assert.deepEqual(attempts, [[attemptedId], []], "retry re-collects after the tab disappears");
      assert.equal(host.emptyWhileAwaiting, false);
      await returnDuringFinalRead(fixture, timeoutAt, () => {
        if (gainId) showTab(true);
        else restore(newId);
      });
    }
    assert.ok(!env.execs.some(call => call.bin === "/bin/rm"));
    assert.ok(batches.every(b => b.path === dir + "/slots.json"));
    assert.deepEqual(batches.map(b => b.time - start), [0, 10, 6170, 6180, 12320]);
    const visible = [["v"], [], ["v1"], [], ["v2"]];
    assert.deepEqual(batches.map(b => b.slots.map(s => s.id)), visible);
    assert.deepEqual(batches.map(b => b.liveSlotIds), gainId ? visible : [["v"], ["v"], ["v1"], ["v1"], ["v2"]]);
    await worker.close();
  }
});

test("snapshots still disable two continuously active launches that never confirm", async () => {
  const { env, dock, worker, host, fast, advance, launches, batches } = await launchingDockWorker();
  const start = host.launchedAt;
  for (const failure of [1, 2]) {
    env.texts[host.dir + "/pid"] = "11";
    env.texts[host.dir + "/state.json"] = JSON.stringify({ pid: 11, hostPid: 0, run: "active" });
    // The 4050 ms heartbeat defers the next unchanged payload until 8100 ms.
    for (let ms = 150; ms <= 8100; ms += 150) {
      assert.equal(worker.nativeDockTimer?.ms, 150);
      advance(150);
      fast();
      await Promise.all([host.publishPromise, host.stateReadToken?.promise]);
      assert.equal(host.launchFailureCount, ms === 8100 ? failure : failure - 1, `launch ${failure} at ${ms} ms`);
    }
    assert.equal(host.buildUnavailable, failure === 2);
    assert.equal(dock.nativePreviewEnabled(), failure === 1);
    assert.equal(launches(), 2);
  }
  assert.deepEqual(batches.map(b => b.time - start), [0, 4050, 8100, 12150]);
  assert.match(env.store.get(dock.DOCK_ERROR_KEY), /startup handshake/);
  await worker.close();
});

test("snapshots cancel two quick closes without penalizing the next launch", async () => {
  const { env, dock, worker, host, fast, slow, remove, restore, advance, launches } = await launchingDockWorker();
  for (const cycle of [1, 2]) {
    assert.ok(host.started && host.awaitingReady);
    env.texts[host.dir + "/state.json"] = JSON.stringify({ pid: 11, hostPid: 0, run: "empty" });
    advance(10);
    remove();
    fast();
    await host.publishPromise;
    advance(5990);
    const statePath = host.dir + "/state.json";
    const reads = () => env.reads.filter(([p]) => p === statePath).length;
    const before = reads();
    fast();
    await host.publishPromise;
    assert.equal(reads(), before + 1, "one fresh final sample is enough");
    fast();
    assert.equal(worker.nativeDockTimer, null);
    assert.equal(host.dir, null);
    assert.equal(host.launchFailureCount, 0);
    assert.equal(host.buildUnavailable, false);
    assert.equal(env.store.get(dock.DOCK_ERROR_KEY), null);
    assert.equal(env.store.get(dock.NATIVE_PREVIEW_KEY), true);
    advance(1000);
    slow();
    assert.equal(launches(), cycle);
    restore();
    slow();
    await host.publishPromise;
    assert.equal(launches(), cycle + 1);
  }
  await worker.close();
});

async function delayDockRemoval({ env, host, advance, fast }) {
  const exec = env.exec;
  let finish;
  env.exec = (bin, ...args) => bin === "/bin/rm"
    ? new Promise(resolve => { finish = resolve; }) : exec(bin, ...args);
  env.texts[host.dir + "/pid"] = "11";
  advance(6000);
  fast();
  await flush();
  env.exec = exec;
  assert.equal(typeof finish, "function");
  assert.ok(host.busy);
  return finish;
}

test("snapshots recheck active demand before relaunching after removal", async () => {
  for (const action of ["off", "remove", "switch"]) {
    const fixture = await launchingDockWorker();
    const { env, worker, host, remove, restore, launches, batches } = fixture;
    const finish = await delayDockRemoval(fixture);
    if (action === "off") env.commandWaiter("native-preview-off");
    else remove();
    if (action === "switch") {
      restore("new");
      env.commandWaiter("dock-flush");
    }
    await flush();
    finish({ code: 0 });
    await flush();
    assert.equal(host.pendingFlush, false);
    assert.equal(launches(), action === "switch" ? 2 : 1, action);
    assert.equal(host.launchFailureCount, action === "switch" ? 1 : 0, action);
    assert.deepEqual(batches.map(b => b.liveSlotIds), action === "switch" ? [["v"], ["new"]] : [["v"]], action);
    if (action !== "switch") assert.equal(host.dir, null);
    await worker.close();
  }
});

test("snapshots respect reset, shutdown and a returning pane during delayed session removal", async () => {
  for (const action of ["reset", "close", "return"]) {
    const fixture = await launchingDockWorker();
    const { env, dock, worker, host, remove, restore, launches } = fixture;
    host.launchFailureCount = 1;
    if (action === "return") remove();
    const finish = await delayDockRemoval(fixture);
    let closing;
    if (action === "close") {
      closing = worker.close();
      assert.ok(host.closed);
    } else {
      if (action === "reset") {
        env.commandWaiter("native-preview-off");
        await flush();
        env.commandWaiter("native-preview-on");
      } else {
        restore();
        env.commandWaiter("dock-flush");
      }
      await flush();
      assert.ok(host.pendingFlush);
    }
    finish({ code: 0 });
    await closing;
    await flush();
    assert.equal(host.launchFailureCount, action === "reset" ? 0 : 1, action);
    assert.equal(env.store.get(dock.DOCK_ERROR_KEY), null);
    assert.equal(env.store.get(dock.NATIVE_PREVIEW_KEY), true);
    assert.equal(host.buildUnavailable, false);
    assert.equal(launches(), action === "close" ? 1 : 2);
    if (!closing) assert.deepEqual(JSON.parse(host.lastWrittenText).liveSlotIds, ["v"]);
    await worker.close();
  }
});

test("Files falls back to pre-warmed installed agents for the target machine", async () => {
  const codex = installedAgent("Codex");
  const { view, env } = await world({ props: { mode: "menu" }, sharedInit: {
    [NEW_MENU_AGENT_CACHE]: { "": [installedAgent("Local")], Remote: [codex, { ...installedAgent("Missing"), installed: false }] },
  } });
  assert.deepEqual(Array.from(view.newAgentChoices("Remote"), a => a.address), ["new:codex"]);
  assert.deepEqual(view.spawnRun({ program: { key: "codex" } }, "Remote"), codex.run);
  assert.equal(view.spawnRun({ program: { key: "codex" } }), null);
  env.store.set(FILES_AGENT_CACHE + "Remote", []);
  assert.equal(view.newAgentChoices("Remote").length, 0);
  assert.equal(view.spawnRun({ program: { key: "codex" } }, "Remote"), null);
});

test("Files paints pre-warmed menu choices and freezes them until the next open", async () => {
  const props = { mode: "menu", target: { path: "/repo/a.md", root: "/repo", relative: "a.md", changed: true } };
  const { view, cx, env } = await world({ props, sharedInit: {
    [EDITOR_CACHE]: [{ bundle: "dev.zed.Zed", name: "Zed" }],
    [DIFF_CACHE]: true, [NEW_MENU_AGENT_CACHE]: { "": [installedAgent("Codex")] },
  } });
  const items = () => findAll(view.render(cx), el => el.styles.role?.[0] === "menu_item").map(el => el.elementId);
  const first = items();
  assert.ok(first.includes("files-menu-editor-dev.zed.Zed"));
  assert.ok(first.includes("files-menu-diff"));
  assert.ok(first.includes("files-menu-agent-new:codex"));
  env.store.set(EDITOR_CACHE, [{ bundle: "org.example.Editor", name: "Extra" }]);
  env.store.set(DIFF_CACHE, false);
  env.store.set(FILES_AGENT_CACHE, [installedAgent("Pi")]);
  assert.deepEqual(items(), first);
  const next = new view.constructor();
  next.init(props, cx);
  const rendered = next.render(cx);
  assert.ok(findById(rendered, "files-menu-editor-org.example.Editor"));
  assert.ok(findById(rendered, "files-menu-agent-new:pi"));
  assert.equal(findById(rendered, "files-menu-diff"), null);
});

test("short Files row menus open at their natural height without a scrollbar", async () => {
  const { view, env, cx } = await world({ props: { mode: "menu" } });
  const target = { path: "/repo/a.md", root: "/repo", relative: "a.md" };
  view.showRowMenu(target);
  const [opening] = env.overlays;
  assert.equal(opening.frame, "none");
  assert.equal(opening.width, 272);
  assert.equal(opening.height, 2 * 5 + 6 * 30 + 2 * 9);
  assert.equal(opening.props.target, target);
  env.props = opening.props;
  const menu = view.render(cx);
  const list = findById(menu, "files-menu-list");
  assert.deepEqual(menu.styles.h, [opening.height]);
  assert.deepEqual(menu.styles.py, [5]);
  assert.deepEqual(list.styles.px, [5]);
  assert.equal(menu.styles.overflow_y_scrollbar, undefined);
  assert.equal(list.styles.overflow_y_scrollbar, undefined);
  assert.equal(list.styles.overflow_y_scroll, undefined);
  assert.equal(findById(menu, "files-menu-viewport").handlers.on_hover, undefined);
  assert.equal(findKind(view.render(cx), "scrollbar").length, 0);
  assert.equal(findAll(list, el => el.styles.role?.[0] === "menu_item").length, 6);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "mod.json"), "utf8"));
  assert.equal(manifest.overlay.frame, "none");
});

test("Files preserves the complete overflowing list and shows its scrollbar only on hover", async () => {
  const { view, env, cx } = await world({ props: { mode: "menu" }, sharedInit: {
    [FILES_AGENT_CACHE]: Array.from({ length: 17 }, (_, i) => installedAgent(`Fixture${i + 1}`)),
  } });
  env.spaces[0].id = "target-space";
  env.agents = [
    { space: "target-space", address: "a1", program: { key: "fixture1" } },
    { space: "target-space", address: "a2", program: { key: "fixture2" } },
    { space: "other-space", address: "a3" },
  ];
  const target = { path: "/repo/a.md", root: "/repo", relative: "a.md" };
  view.showRowMenu(target);
  const [opening] = env.overlays;
  assert.equal(opening.height, 480);
  assert.equal(opening.props.spaceId, "target-space");
  env.props = opening.props;
  env.spaces[0].id = "other-space";
  const popup = new view.constructor();
  popup.init(opening.props, cx);
  const render = () => popup.render(cx);
  const menu = render();
  assert.deepEqual(menu.styles.h, [480]);
  assert.deepEqual(menu.styles.min_h, [0]);
  assert.deepEqual(menu.styles.rounded, [20]);
  assert.ok(menu.styles.overflow_hidden);
  assert.equal(menu.styles.overflow_y_scrollbar, undefined);
  const list = findById(menu, "files-menu-list");
  assert.deepEqual(list.styles.min_h, [0]);
  assert.deepEqual(list.styles.px, [5]);
  assert.equal(list.styles.pr, undefined);
  assert.ok(list.styles.overflow_y_scroll);
  assert.equal(list.styles.overflow_y_scrollbar, undefined);
  assert.equal(findAll(list, el => el.styles.role?.[0] === "menu_item").length, 27);
  assert.ok(findById(list, "files-menu-agent-spawn-a2"));
  assert.equal(findById(list, "files-menu-agent-a3"), null);
  const agentRow = findById(list, "files-menu-agent-new:fixture17");
  assert.deepEqual(agentRow.styles.rounded, [agentRow.styles.h[0] / 2]);
  assert.match(strings(findById(list, "files-menu-agent-a1").childrenList[0]), /terminal\.svg/);
  const viewport = findById(menu, "files-menu-viewport");
  viewport.handlers.on_size_change({ width: 262, height: 470 }, cx);
  const bottomFade = findById(render(), "scroll-edge-bottom");
  assert.ok(bottomFade);
  assert.deepEqual([bottomFade.styles.left, bottomFade.styles.right], [[5], [5]], "bottom edge fade aligns with inset rows");
  assert.equal(findById(render(), "scroll-edge-top"), null);
  menu.handlers.on_key_down({ key: "down" }, cx);
  assert.equal(popup.contextMenuScroll.items.at(-1), list.childrenList.indexOf(findById(list, "files-menu-open")));
  viewport.handlers.on_scroll_wheel({ delta: { y: -60 } }, cx);
  const topFade = findById(render(), "scroll-edge-top");
  assert.ok(topFade);
  assert.deepEqual([topFade.styles.left, topFade.styles.right], [[5], [5]], "top edge fade aligns with inset rows");
  viewport.handlers.on_scroll_wheel({ delta: { y: -2000 } }, cx);
  assert.equal(findById(render(), "scroll-edge-bottom"), null);
  viewport.handlers.on_hover(true, cx);
  const hoveredMenu = render();
  const [bar] = findKind(hoveredMenu, "scrollbar");
  const pillBar = findById(hoveredMenu, "files-menu-list-pill-scrollbar");
  const nativeWrap = findById(hoveredMenu, "files-menu-list-native-scrollbar");
  assert.deepEqual([bar.styles.right, bar.styles.top, bar.styles.bottom], [[1], [10], [10]]);
  assert.deepEqual([pillBar.styles.w, nativeWrap.styles.w, nativeWrap.styles.right], [[5], [5], [0]], "scrollbar drag track stays strictly inside 5 px margin");
  const thumb = findById(hoveredMenu, "files-menu-list-scroll-thumb");
  assert.deepEqual([thumb.styles.right, thumb.styles.w], [[1], [3]], "painted 3 px thumb clears both outer border and 5 px row edge");
  viewport.handlers.on_hover(false, cx);
  popup.lastMenuWheelAt -= 160;
  findById(list, "files-menu-agent-spawn-a2").handlers.on_hover(true, cx);
  menu.handlers.on_key_down({ key: "down" }, cx);
  const firstNew = findById(list, "files-menu-agent-new:fixture1");
  assert.equal(popup.contextMenuScroll.items.at(-1), list.childrenList.indexOf(firstNew));
  const selection = findById(render(), "files-menu-selection");
  assert.deepEqual([selection.styles.top, selection.styles.left, selection.styles.right], [[10 * 30 + 4 * 9 + 2 * 22], [5], [5]]);
  assert.ok(findById(render(), "scroll-edge-bottom"), "keyboard reveal updates the fade");
  assertHoverScrollbar(() => findById(render(), "files-menu-viewport"), cx, "files-menu-list");
});

function assertHoverScrollbar(render, cx, listId) {
  let menu = render();
  assert.equal(findKind(menu, "scrollbar").length, 0);
  menu.handlers.on_hover(true, cx);
  menu = render();
  const bars = findKind(menu, "scrollbar");
  assert.equal(bars.length, 1);
  assert.equal(bars[0].elementId, listId);
  assert.deepEqual(bars[0].styles.mode, ["always"]);
  assert.ok(findById(menu, listId).styles.overflow_y_scroll);
  menu.handlers.on_hover(false, cx);
  menu = render();
  assert.equal(findKind(menu, "scrollbar").length, 0, "the next render immediately removes the bar");
  assert.ok(findById(menu, listId).styles.overflow_y_scroll);
}

test("Files Select popovers scroll inside the glass with an immediate hover-only scrollbar", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  env.store.set(EDITOR_CACHE, Array.from({ length: 14 }, (_, i) => ({ bundle: `fixture.${i}`, name: `Editor ${i}` })));
  const folder = () => view.folderMenu(env.theme, true);
  folder().handlers.on_open_change(true, cx);
  const render = () => findById(folder().styles.content[0], "files-folder-menu");
  const menu = render();
  assert.deepEqual(menu.styles.h, [300]);
  assert.deepEqual(menu.styles.min_h, [0]);
  assert.deepEqual(menu.styles.rounded, [20]);
  assert.deepEqual(menu.styles.py, [5]);
  assert.deepEqual(folder().styles.content[0].styles.pt, [4]);
  assert.ok(menu.styles.overflow_hidden);
  assert.equal(menu.styles.overflow_y_scrollbar, undefined);
  const list = findById(menu, "files-folder-menu-list");
  assert.deepEqual(list.styles.px, [5]);
  assert.equal(list.styles.pr, undefined);
  assert.ok(list.styles.flex_1);
  assert.deepEqual(list.styles.min_h, [0]);
  assert.ok(list.styles.overflow_y_scroll);
  assert.equal(list.styles.overflow_y_scrollbar, undefined);
  assert.ok(findById(list, "files-folder-option-finder"));
  assertHoverScrollbar(render, cx, "files-folder-menu-list");

  render().handlers.on_hover(true, cx);
  const hoveredSelect = render();
  const [selectBar] = findKind(hoveredSelect, "scrollbar");
  assert.deepEqual([selectBar.styles.right, selectBar.styles.top, selectBar.styles.bottom], [[1], [10], [10]]);
  assert.deepEqual([
    findById(hoveredSelect, "files-folder-menu-list-pill-scrollbar").styles.w,
    findById(hoveredSelect, "files-folder-menu-list-native-scrollbar").styles.w,
  ], [[5], [5]], "Select drag track fits inside 5 px margin with zero row overlap");
  folder().handlers.on_open_change(false, cx);
  folder().handlers.on_open_change(true, cx);
  assert.equal(findKind(render(), "scrollbar").length, 0, "dismissal clears hover for the next open");
  const choosingMenu = render();
  choosingMenu.handlers.on_hover(true, cx);
  click(findById(choosingMenu, "files-folder-option-finder"), cx);
  assert.equal(view.chooserScrollbarHovered, false, "choosing an item clears hover");
  choosingMenu.handlers.on_hover(true, cx);
  assert.equal(view.chooserScrollbarHovered, false, "closed menus ignore stale hover events");

  // Shrinking choices mid-drag retires the wrapper and its timer even if mouse-up is missed.
  const intervals = [];
  cx.timer.every = (ms, fn) => {
    const task = { ms, canceled: false, fire() { if (!this.canceled) fn(cx); }, cancel() { this.canceled = true; } };
    intervals.push(task);
    return task;
  };
  folder().handlers.on_open_change(true, cx);
  render().handlers.on_hover(true, cx);
  const draggingMenu = render();
  const oldWrapper = findById(draggingMenu, "files-folder-menu-list-native-scrollbar").handlers;
  oldWrapper.on_mouse_down({ button: "left" }, cx);
  const drag = view._scrollThumbState.get("files-folder-menu-list");
  assert.equal(drag.dragging, true);
  assert.equal(intervals.length, 1);
  env.store.set(EDITOR_CACHE, []);
  const shrunkMenu = render();
  assert.equal(findById(shrunkMenu, "files-folder-menu-list").styles.overflow_y_scroll, undefined, "1-item list drops scroll owner");
  assert.equal(findKind(shrunkMenu, "scrollbar").length, 0, "fitting frame omits unbound native scrollbar child");
  assert.equal(findById(shrunkMenu, "files-folder-menu-list-native-scrollbar"), null);
  assert.equal(drag.dragging, false);
  assert.equal(drag.timer, null);
  assert.equal(drag.active, false);
  assert.equal(intervals[0].canceled, true);
  oldWrapper.on_mouse_move({ pressed_button: "left" }, cx);
  oldWrapper.on_window_mouse_up({ button: "left" }, cx);
  shrunkMenu.handlers.on_hover(false, cx);
  assert.equal(intervals.length, 1);
  assert.equal(view._scrollThumbState.has("files-folder-menu-list"), false);
  folder().handlers.on_open_change(false, cx);

  // Follow-up #2: dismissing Files Select with Escape or external close during a drag stops only that chooser's timer
  env.store.set(EDITOR_CACHE, Array.from({ length: 14 }, (_, i) => ({ bundle: `fixture.${i}`, name: `Editor ${i}` })));
  const unrelatedTimer = { cancelled: false, cancel() { this.cancelled = true; } };
  view._scrollThumbState.set("files-list", { active: true, dragging: false, dragEnded: false, lastAt: Date.now(), timer: unrelatedTimer });
  folder().handlers.on_open_change(true, cx);
  render().handlers.on_hover(true, cx);
  findById(render(), "files-folder-menu-list-native-scrollbar").handlers.on_mouse_down({ button: "left" }, cx);
  const escTimer = intervals.at(-1);
  assert.equal(view._scrollThumbState.get("files-folder-menu-list").dragging, true);
  render().handlers.on_key_down({ key: "escape" }, cx);
  assert.equal(escTimer.canceled, true, "Escape cancels chooser tracking timer");
  assert.equal(view._scrollThumbState.has("files-folder-menu-list"), false, "Escape clears chooser drag state");
  assert.equal(unrelatedTimer.cancelled, false, "unrelated Files scrollbar stays active");
  folder().handlers.on_open_change(true, cx);
  assert.equal(findKind(render(), "scrollbar").length, 0, "reopening with pointer outside stays hidden");

  // External popover close while dragging also clears chooser timer without affecting unrelated scrollbars
  render().handlers.on_hover(true, cx);
  findById(render(), "files-folder-menu-list-native-scrollbar").handlers.on_mouse_down({ button: "left" }, cx);
  const extTimer = intervals.at(-1);
  assert.equal(view._scrollThumbState.get("files-folder-menu-list").dragging, true);
  folder().handlers.on_open_change(false, cx);
  assert.equal(extTimer.canceled, true, "external close cancels chooser tracking timer");
  assert.equal(view._scrollThumbState.has("files-folder-menu-list"), false, "external close clears chooser drag state");
  assert.equal(unrelatedTimer.cancelled, false, "unrelated Files scrollbar stays active");
});

test("Files row and Select menus keep one highlight while keyboard skips between targets", async () => {
  const { view, env, cx } = await world({ props: { mode: "menu" } });
  const target = { path: "/repo/a.md", root: "/repo", relative: "a.md" };
  view.showRowMenu(target);
  env.props = env.overlays[0].props;
  const render = () => view.render(cx);
  const row = id => findById(render(), `files-menu-${id}`);
  const list = () => findById(render(), "files-menu-list");
  const selection = () => findById(list(), "files-menu-selection");
  assert.equal(selection(), null);
  row("open").handlers.on_hover(true, cx);
  const active = list();
  const highlightStyles = active.childrenList[0].styles;
  assert.ok(active.styles.relative);
  assert.equal(active.childrenList[0].elementId, "files-menu-selection");
  assert.deepEqual([highlightStyles.top, highlightStyles.left, highlightStyles.right, highlightStyles.h, highlightStyles.rounded, highlightStyles.bg],
    [[0], [5], [5], [30], [15], [THEME.selected]]);
  assert.ok(row("open").styles.aria_active_descendant);
  assert.equal(row("open").styles.bg, undefined);
  render().handlers.on_key_down({ key: "down" }, cx);
  const moved = selection();
  assert.deepEqual(moved.styles.top, [30]);
  assert.deepEqual(JSON.parse(JSON.stringify(moved.styles.spring)), ["top", { response: 170, damping: 0.88 }]);
  assert.equal(row("open").styles.aria_active_descendant, undefined);
  assert.ok(row("open-tab").styles.aria_active_descendant);
  assert.equal(row("open-tab").styles.bg, undefined);

  const sidebar = await world({ props: { mode: "sidebar" } });
  await flush();
  sidebar.env.store.set(EDITOR_CACHE, [{ bundle: "test.editor", name: "Test Editor" }]);
  const folder = () => sidebar.view.folderMenu(sidebar.env.theme, true);
  folder().handlers.on_open_change(true, sidebar.cx);
  const select = () => findById(folder().styles.content[0], "files-folder-menu");
  const choice = id => findById(select(), `files-folder-option-${id}`);
  const highlight = () => findById(select(), "files-folder-highlight");
  choice("finder").handlers.on_hover(true, sidebar.cx);
  assert.deepEqual(highlight().styles.bg, [THEME.selected]);
  assert.deepEqual(highlight().styles.top, [31]);
  assert.deepEqual(highlight().styles.h, [30]);
  assert.equal(choice("finder").styles.bg, undefined);
  assert.deepEqual(select().styles.w, [208]);
  assert.deepEqual(choice("finder").styles.h, [30]);
  assert.deepEqual(choice("finder").styles.px, [12]);
  assert.ok(findAll(choice("finder"), n => n.styles?.tooltip?.[0] === "Open in Finder").length > 0);
  select().handlers.on_key_down({ key: "up" }, sidebar.cx);
  assert.equal(choice("finder").styles.bg, undefined);
  assert.equal(choice("test.editor").styles.bg, undefined);
  assert.deepEqual(highlight().styles.top, [0]);
  select().handlers.on_key_down({ key: "escape" }, sidebar.cx);
  assert.equal(sidebar.view.openMenu, null);
});

test("M2D #1 & #5: Select sliding highlight handles detail heights, dividers, wheel snap, mid-exit reopen, and focus restoration", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  const choices = [
    { id: "a", label: "Alpha" },
    { id: "b", label: "Beta", detail: "Detailed option", divided: true },
    { id: "c", label: "Gamma" },
    { id: "disabled", label: "Unavailable", disabled: true },
  ];
  const chooser = () => view.chooser({
    id: "test-select",
    label: "Pick",
    choices,
    value: "a",
    triggerFocus: view.folderTriggerFocus,
    onChoose: () => {},
  });
  chooser().handlers.on_open_change(true, cx);
  const menu = () => findById(chooser().styles.content[0], "test-select-menu");
  const pill = () => findById(menu(), "test-select-highlight");
  const option = id => findById(menu(), `test-select-option-${id}`);
  const disabled = () => option("disabled");
  const disabledArrival = () => findById(menu(), "test-select-arrival-disabled");
  // Mount frame snaps and places highlight at child index 0 (top 0, h 30, r 15 = 20 - 5).
  const initialPill = pill();
  assert.deepEqual(initialPill.styles.top, [0]);
  assert.deepEqual(initialPill.styles.h, [30]);
  assert.deepEqual(initialPill.styles.rounded, [15]);
  assert.equal(initialPill.transitions.height.duration, 0);
  assert.deepEqual([option("b").styles.top, option("b").styles.opacity], [[4], [0]]);
  assert.equal(option("b").transitions.opacity.duration, 0);
  assert.deepEqual(disabledArrival().styles.opacity, [0]);
  assert.deepEqual(disabled().styles.opacity, [0.38]);
  assert.equal(disabled().handlers.on_click, undefined);
  assert.deepEqual(option("a").styles.rounded, [15]);
  assert.deepEqual(option("a").styles.px, [12]);

  // Trigger enter so motion.visible becomes true, then move to divided detail option.
  findById(menu(), "test-select-menu-enter").handlers.on_size_change({}, cx);
  drainTimers(env);
  assert.deepEqual([option("b").styles.top, option("b").styles.opacity], [[0], [1]]);
  assert.equal(option("b").transitions.opacity.duration, 130);
  assert.equal(option("b").transitions.opacity.delay, 14, "dividers do not add to the stagger");
  assert.equal(option("b").transitions.top.delay, 14);
  assert.deepEqual(disabledArrival().styles.opacity, [1]);
  assert.equal(disabledArrival().transitions.opacity.delay, 42);
  assert.deepEqual(disabled().styles.opacity, [0.38]);
  option("b").handlers.on_hover(true, cx);
  const moved = pill();
  // top = 30 (a) + 1 (gap) + 9 (divider) + 1 (gap) = 41; h = 42 (detail)
  assert.deepEqual(moved.styles.top, [41]);
  assert.deepEqual(moved.styles.h, [42]);
  assert.deepEqual(moved.styles.rounded, [15]);
  assert.deepEqual(option("b").styles.rounded, [15]);
  assert.deepEqual(JSON.parse(JSON.stringify(moved.styles.spring)), ["height", { response: 170, damping: 0.88 }]);

  // Wheel scroll snaps next render; Reduce Motion snaps too.
  const list = findById(menu(), "test-select-menu-list");
  assert.equal(list.childrenList[0].elementId, "test-select-highlight");
  assert.equal(view.chooserScroll.items.at(-1), 1);

  // #5: Escape starts dismiss; reopening mid-exit cancels dismiss and keeps menu open.
  menu().handlers.on_key_down({ key: "escape" }, cx);
  assert.equal(view.chooserMotion.exiting, true);
  assert.equal(view.openMenu, "test-select");
  assert.deepEqual(option("b").styles.opacity, [0]);
  assert.equal(option("b").transitions.opacity.duration, 70);
  assert.deepEqual(disabledArrival().styles.opacity, [0]);
  assert.deepEqual(disabled().styles.opacity, [0.38]);
  chooser().handlers.on_open_change(true, cx);
  assert.equal(view.chooserMotion.exiting, false);
  assert.equal(view.openMenu, "test-select");

  // Dismissing completes after DISMISS_MS and restores focus to triggerFocus.
  view.folderTriggerFocus.focused = false;
  menu().handlers.on_key_down({ key: "escape" }, cx);
  drainTimers(env);
  assert.equal(view.openMenu, null);
  assert.equal(view.folderTriggerFocus.focused, true);

  // Outside click (onOpenChange(false)) closes synchronously without stealing focus.
  chooser().handlers.on_open_change(true, cx);
  view.folderTriggerFocus.focused = false;
  chooser().handlers.on_open_change(false, cx);
  assert.equal(view.openMenu, null);
  assert.equal(view.folderTriggerFocus.focused, false);

  // close() releases trigger focus handles.
  const folderFocus = view.folderTriggerFocus;
  await view.close();
  assert.equal(folderFocus.released, true);
  assert.equal(view.folderTriggerFocus, null);
});

test("M2D U2, U5, U6c, U6d, U6e: button roles/disabled/active/hover-ink, 24px spinning icon, opaque backing, and palette()", async () => {
  const sidebar = await world({
    props: { mode: "sidebar", glassInspector: true },
    sharedInit: { "echo.editors": [{ bundle: "zed", name: "Zed" }] },
  });
  sidebar.env.layout = { id: "root", children: [{ id: "inspector-body" }] };
  await flush();
  sidebar.view.manualRefreshing = true;
  let el = sidebar.view.render(sidebar.cx);
  const refreshBtn = findById(el, "files-refresh");
  assert.deepEqual(refreshBtn.styles.size, [24]);
  assert.deepEqual(refreshBtn.styles.role, ["button"]);
  assert.ok(refreshBtn.styles.active);
  assert.deepEqual(refreshBtn.childrenList[0].styles.size, [13], "small spinning IconButton keeps 13 px icon");
  assert.equal(refreshBtn.childrenList[0].styles.text_color[0], THEME.dim);
  refreshBtn.handlers.on_hover(true, sidebar.cx);
  assert.equal(findById(sidebar.view.render(sidebar.cx), "files-refresh").childrenList[0].styles.text_color[0], THEME.foreground);

  const folderTrigger = findById(el, "files-folder").styles.trigger[0];
  assert.deepEqual(folderTrigger.styles.role, ["button"]);
  assert.ok(folderTrigger.styles.active);
  assert.equal(folderTrigger.childrenList[0].styles.text_color[0], THEME.dim);
  folderTrigger.handlers.on_hover(true, sidebar.cx);
  const hoveredTrigger = findById(sidebar.view.render(sidebar.cx), "files-folder").styles.trigger[0];
  assert.equal(hoveredTrigger.childrenList[0].styles.text_color[0], THEME.foreground);

  // Composer buttons & U6e palette() check
  sidebar.view.composer = { target: { path: "/repo/a.txt", relative: "a.txt", on: null }, address: "t1", space: "s" };
  sidebar.view.editor.set_value("");
  el = sidebar.view.render(sidebar.cx);
  const sendBtn = findById(el, "files-prompt-send");
  const closeBtn = findById(el, "files-prompt-close");
  assert.deepEqual(sendBtn.styles.role, ["button"]);
  assert.deepEqual(sendBtn.styles.opacity, [0.38]);
  assert.deepEqual(closeBtn.styles.role, ["button"]);
  assert.ok(closeBtn.styles.active);
  assert.deepEqual(sendBtn.styles.tooltip, ["Send (⌘↩)"]);

  // U6d: context menu sculpted opaque backing & suppression under reduce-transparency
  const menuMod = await world({ props: { mode: "menu", target: { path: "/repo/a.md", root: "/repo", relative: "a.md" } } });
  menuMod.env.theme.surface = "#17181d";
  const menu = () => menuMod.view.render(menuMod.cx);
  assert.deepEqual(menu().styles.bg, ["#262933"]);
  assert.ok(findById(menu(), "hig-inner-bevel"));
  menuMod.env.store.set("echo.reduce-transparency", true);
  assert.deepEqual(menu().styles.bg, ["#262933"]);
  assert.ok(!findById(menu(), "hig-inner-bevel"));

  // U6e: zero raw theme() calls remain in viewer.js, tree.js, notebook-preview.js
  for (const rel of ["views/viewer.js", "views/tree.js", "notebook-preview.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/\btheme\s*\(/.test(src), false, `${rel} must use palette(), not theme()`);
  }
});

test("M2D R6, U6b, U6f, U6g, M6: floating capsule, High Contrast code cards, Cmd+G, and FileFind OverlayMotion", async () => {
  const md = [
    "# Title",
    "",
    "```js",
    "// note",
    "const hit = 1;",
    "```",
    "",
    "Another hit here.",
  ].join("\n");
  const file = { path: "/repo/doc.md", root: "/repo", on: null };
  const h = await world({
    file,
    texts: { "/repo/doc.md": md },
    sharedInit: { "echo.viewers": { v: { space: "s", file, tab: "tab1", pane: "p1" } } },
  });
  h.env.panes = [{ pane: "p1", tab: "tab1", mod: "echo-files" }];
  h.env.layout = { content: { tab: "active", pane: { radius: 12, border: { width: 1.5 }, lone: true, header: { reveal: "always", content: { mod: "echo-pane" } } } } };
  await flush();

  // R6 & U6b (plus Round 4 H1/M1): actions capsule sits in its own non-overlapping top row
  // before the preview body, preserving t.surface and concentric r = 17 inside min_h(34)
  h.env.theme.background = "#1c1c1e00";
  h.env.theme.surface = "#191a1e";
  const root = h.view.render(h.cx);
  assert.deepEqual(root.styles.rounded_b, [10.5]);
  const actionsRow = findById(root, "viewer-actions-row");
  assert.ok(actionsRow);
  const rowIdx = root.childrenList.findIndex(c => c?.elementId === "viewer-actions-row");
  const bodyIdx = root.childrenList.findIndex(c => c?.elementId === "viewer-preview");
  assert.ok(rowIdx >= 0 && bodyIdx > rowIdx, "actions row precedes viewer body without overlap");
  const capsule = findById(actionsRow, "viewer-actions-capsule");
  assert.ok(capsule);
  assert.deepEqual(capsule.styles.bg, ["#191a1e"]);
  assert.deepEqual(capsule.styles.rounded, [17]);
  assert.equal(capsule.styles.top, undefined);
  assert.equal(capsule.styles.right, undefined);
  assert.deepEqual(capsule.childrenList[0].styles.min_h, [34]);
  assert.deepEqual(capsule.childrenList[0].styles.rounded, [17]);

  // U6f: Markdown code card defaults to native selectable Markdown with highlight_range,
  // and Syntax mode uses High Contrast palette tokens vs regular #ffe4a0/#76551f.
  h.view.openFind(h.cx);
  h.view.find.input.set_value("hit");
  h.view.syncFind(h.cx);
  const mdCode = findById(h.view.render(h.cx), "viewer-code-v-2-md");
  assert.ok(mdCode, "code card defaults to native selectable Markdown");
  assert.equal(mdCode.styles.highlight_range?.[2], "#76551f");
  // Toggle into Syntax mode to verify token fragment highlight colors
  findById(h.view.render(h.cx), "viewer-code-v-2-select").handlers.on_click({}, h.cx);
  const hasFindBg = (el, bg) => findAll(el, n => n?.styles?.bg?.[0] === bg).length > 0;
  assert.ok(hasFindBg(findById(h.view.render(h.cx), "viewer-code-v-2-body"), "#76551f"));
  h.env.store.set("echo.system", { increaseContrast: true });
  h.env.theme.accent_foreground = "#0b1626";
  const hcCard = findById(h.view.render(h.cx), "viewer-code-v-2");
  assert.deepEqual(hcCard.styles.bg, [h.env.theme.surface]);
  assert.ok(hasFindBg(findById(hcCard, "viewer-code-v-2-body"), h.env.theme.accent));
  h.env.store.set("echo.system", {});

  // U6g: Cmd+G / Cmd+Shift+G on both find popup and viewer root + tooltips
  const popup = () => h.view.findPopup().styles.content[0];
  assert.deepEqual(findById(popup(), "viewer-find-prev-v").styles.tooltip, ["Previous match (⇧↩ / ⇧⌘G)"]);
  assert.deepEqual(findById(popup(), "viewer-find-next-v").styles.tooltip, ["Next match (↩ / ⌘G)"]);
  assert.equal(h.view.find.index, 0);
  popup().handlers.on_key_down({ keystroke: "cmd-g" }, h.cx);
  assert.equal(h.view.find.index, 1);
  h.view.render(h.cx).handlers.on_key_down({ keystroke: "cmd-shift-g" }, h.cx);
  assert.equal(h.view.find.index, 0);

  // U6d & U1: opaque backing and Option A close button hover ink
  assert.ok(findAll(popup(), n => n?.styles?.bg?.[0] === "#262933" && n?.styles?.rounded?.[0] === 15).length > 0);
  const closeBtn = findById(popup(), "viewer-find-close-v");
  closeBtn.handlers.on_hover(true, h.cx);
  assert.equal(findById(popup(), "viewer-find-close-v").childrenList[0].styles.text_color[0], "#f5f5f7");

  // M6: OverlayMotion lifecycle (enter -> dismiss -> mid-exit reopen -> release)
  findById(popup(), "viewer-find-v-enter").handlers.on_size_change({}, h.cx);
  drainTimers(h.env);
  assert.equal(h.view.find.motion.visible, true);
  h.view.closeFind(h.cx);
  assert.equal(h.view.find.motion.exiting, true);
  assert.equal(h.view.find.open, true);
  h.view.openFind(h.cx);
  assert.equal(h.view.find.motion.exiting, false);
  h.view.closeFind(h.cx);
  drainTimers(h.env);
  assert.equal(h.view.find.open, false);

  // on_open_change(false) closes synchronously without waiting for DISMISS_MS
  h.view.openFind(h.cx);
  findById(popup(), "viewer-find-v-enter").handlers.on_size_change({}, h.cx);
  drainTimers(h.env);
  h.view.findPopup().handlers.on_open_change(false, h.cx);
  assert.equal(h.view.find.open, false);
});

test("Find shakes only on a no-match submit or step and cancels on dismiss or release", async () => {
  const file = { path: "/repo/doc.txt", root: "/repo", on: null };
  const { view, env, cx } = await world({ file, texts: { [file.path]: "alpha beta alpha" } });
  await flush();
  view.openFind(cx);
  const { input, shake } = view.find;
  const submit = () => input.events.submit({}, cx);
  const popup = () => view.findPopup().styles.content[0];
  const wrapper = () => findById(popup(), "viewer-find-shake-v");
  const type = query => {
    input.set_value(query);
    input.events.change({}, cx);
  };
  findById(popup(), "viewer-find-v-enter").handlers.on_size_change({}, cx);
  drainTimers(env);
  assert.ok(wrapper().styles.flex_1);
  assert.deepEqual(wrapper().styles.left, [0]);
  submit();
  assert.equal(shake.timer, null, "empty query");
  type("alpha");
  submit();
  assert.equal(view.find.index, 1);
  assert.equal(shake.timer, null, "matching query");
  type("missing");
  assert.match(strings(popup()), /No matches/);
  assert.equal(shake.timer, null, "typing does not shake");

  for (const step of [
    submit,
    () => popup().handlers.on_key_down({ keystroke: "cmd-g" }, cx),
    () => view.render(cx).handlers.on_key_down({ keystroke: "cmd-shift-g" }, cx),
  ]) {
    step();
    assert.ok(shake.timer);
    env.timers.shift()(cx);
    assert.deepEqual(wrapper().styles.left, [-3.5]);
    drainTimers(env);
    assert.deepEqual(wrapper().styles.left, [0]);
  }
  env.store.set("echo.system", { reduceMotion: true });
  submit();
  assert.equal(shake.timer, null);
  assert.equal(wrapper().transitions.left.duration, 0);
  env.store.delete("echo.system");

  submit();
  env.timers.shift()(cx);
  const pending = shake.timer;
  popup().handlers.on_key_down({ keystroke: "escape" }, cx);
  assert.equal(pending.canceled, true);
  assert.deepEqual(wrapper().styles.left, [0], "dismiss resets motion immediately");
  drainTimers(env);
  assert.equal(view.find.open, false);

  view.openFind(cx);
  submit();
  const outsideClick = shake.timer;
  view.findPopup().handlers.on_open_change(false, cx);
  assert.equal(outsideClick.canceled, true);
  assert.equal(view.find.open, false);

  view.openFind(cx);
  submit();
  const releasing = shake.timer;
  await view.close();
  assert.equal(releasing.canceled, true);
  assert.equal(shake.offset, 0);
});

test("M2D M10: composer Disclosure, Esc/Cmd+Enter shortcuts, and Notebook TOC rail transitions", async () => {
  // Composer Disclosure + shortcuts
  const h = await world({ props: { mode: "sidebar" } });
  h.env.agents = [{ address: "t1", space: "s", tab_name: "Agent" }];
  h.env.panes = [{ pane: "p1", tab: "tab1", terminal: "t1", focused: true }];
  h.env.spaces = [{ id: "s", active: true, folder: "/repo", machine: null, tabs: [{ id: "tab1", active: true }] }];
  await flush();
  assert.equal(findById(h.view.render(h.cx), "files-composer"), null);
  assert.ok(h.env.keyBinds.some(b => b.keystroke === "cmd-enter" && b.context === "EchoFilesComposer > Input"));
  assert.ok(h.env.keyBinds.some(b => b.keystroke === "escape" && b.context === "EchoFilesComposer > Input"));

  h.view.composer = { target: { path: "/repo/a.txt", relative: "a.txt", on: null }, address: "t1", space: "s" };
  let el = h.view.render(h.cx);
  const disc = findById(el, "files-composer-disclosure");
  assert.ok(disc, "mounts composer inside Disclosure");
  assert.ok(findById(disc, "files-composer"), "preserves #files-composer id");
  assert.equal(disc.styles.h[0], 0, "seeds at height 0 before prime");
  findById(disc, "files-composer-disclosure-phase-1").handlers.on_size_change({}, h.cx);
  drainTimers(h.env);
  el = h.view.render(h.cx);
  assert.equal(findById(el, "files-composer-disclosure").styles.h[0], 206);

  // Escape via on_action closes composer, starts exit Disclosure with lastComposer, and calls focusMainPane()
  const composerEl = findById(el, "files-composer");
  composerEl.actions["echo-files.close-composer"]({}, h.cx);
  assert.equal(h.view.composer, null);
  assert.deepEqual(JSON.parse(JSON.stringify(h.env.ran.at(-1))), ["pane.focus", { pane: "p1" }]);
  el = h.view.render(h.cx);
  assert.ok(findById(el, "files-composer"), "lastComposer keeps content rendered during 140ms Disclosure exit");
  assert.equal(findById(el, "files-composer-disclosure").styles.h[0], 0);
  findById(el, "files-composer-disclosure-phase-2").handlers.on_size_change({}, h.cx);
  drainTimers(h.env);
  assert.equal(findById(h.view.render(h.cx), "files-composer"), null, "unmounts after Disclosure exit timer");

  // Reopen & test Cmd+Enter via on_key_down
  h.view.composer = { target: { path: "/repo/a.txt", relative: "a.txt", on: null }, address: "t1", space: "s" };
  h.view.editor.set_value("Check this");
  el = h.view.render(h.cx);
  findById(el, "files-composer").handlers.on_key_down({ keystroke: "cmd-enter" }, h.cx);
  assert.equal(h.view.composer.sending, true);
  const composerFocus = h.view.composerFocus;
  await h.view.close();
  assert.equal(composerFocus.released, true);
  assert.equal(h.view.composerFocus, null);

  // Notebook TOC rail transitions + reduceMotion + close() cleanup
  const nbFile = { path: "/repo/nb.ipynb", root: "/repo", on: null };
  const nb = await world({ file: nbFile });
  pyExecs(nb.env)[0].res(ok(ipynb([{ cell_type: "markdown", source: "# Heading\nbody", metadata: {} }])));
  await flush();
  const preview = nb.view.notebookPreview;
  preview.width = 900;
  click(findById(nb.view.render(nb.cx), "notebook-toc"), nb.cx);
  let nbEl = nb.view.render(nb.cx);
  const rail = findById(nbEl, "notebook-toc-rail");
  assert.ok(rail);
  assert.equal(rail.styles.w[0], 0, "seeding rail starts at width 0");
  findById(rail, "notebook-toc-rail-phase-1").handlers.on_size_change({}, nb.cx);
  drainTimers(nb.env);
  nbEl = nb.view.render(nb.cx);
  assert.equal(findById(nbEl, "notebook-toc-rail").styles.w[0], 280);
  assert.deepEqual(findById(nbEl, "notebook-toc-rail").styles.transition[0], "width");

  // Closing after reveal animates width -> 0 over EXIT_MS then unmounts
  click(findById(nbEl, "notebook-toc"), nb.cx);
  nbEl = nb.view.render(nb.cx);
  const closingRail = findById(nbEl, "notebook-toc-rail");
  assert.ok(closingRail, "remains mounted during EXIT_MS transition");
  assert.equal(closingRail.styles.w[0], 0);
  findById(closingRail, "notebook-toc-rail-phase-2").handlers.on_size_change({}, nb.cx);
  drainTimers(nb.env);
  assert.equal(findById(nb.view.render(nb.cx), "notebook-toc-rail"), null);

  // close() cancels pending rail timer
  click(findById(nb.view.render(nb.cx), "notebook-toc"), nb.cx);
  findById(nb.view.render(nb.cx), "notebook-toc-rail-phase-3").handlers.on_size_change({}, nb.cx);
  drainTimers(nb.env);
  click(findById(nb.view.render(nb.cx), "notebook-toc"), nb.cx);
  findById(nb.view.render(nb.cx), "notebook-toc-rail-phase-4").handlers.on_size_change({}, nb.cx);
  nb.env.timers.shift()(); // fire prime to schedule EXIT_MS timer
  assert.ok(preview.tocTimer);
  const timer = preview.tocTimer;
  preview.close();
  assert.equal(timer.canceled, true);
});

test("M2D regression: initial-open TOC rail animates first close, double prime cancels prior timer, chooser & composer edge cases hold", async () => {
  // 1. Notebook TOC rail initially open before first renderTocRail() animates first close & cancels prior timer on double prime.
  const nbFile = { path: "/repo/nb-init-open.ipynb", root: "/repo", on: null };
  const nb = await world({ file: nbFile });
  pyExecs(nb.env)[0].res(ok(ipynb([{ cell_type: "markdown", source: "# Heading\nbody", metadata: {} }])));
  await flush();
  const preview = nb.view.notebookPreview;
  preview.width = 900;
  preview.tocOpen = true; // initially open before first renderTocRail()
  let nbEl = nb.view.render(nb.cx);
  const initialRail = findById(nbEl, "notebook-toc-rail");
  assert.ok(initialRail);
  assert.equal(preview.tocRevealed, true);
  assert.equal(initialRail.styles.w[0], 280);

  // First close animates width -> 0 instead of snapping immediately to null.
  click(findById(nbEl, "notebook-toc"), nb.cx);
  nbEl = nb.view.render(nb.cx);
  const closingRail = findById(nbEl, "notebook-toc-rail");
  assert.ok(closingRail, "initial-open TOC rail animates its first close");
  assert.equal(closingRail.styles.w[0], 0);

  // Two renders before prime fires attach two prime elements; firing both cancels first tocTimer;
  // re-rendering while tocTimer is active omits attaching another prime.
  const exitPrime1 = findById(closingRail, "notebook-toc-rail-phase-1");
  const exitPrime2 = findById(nb.view.render(nb.cx), "notebook-toc-rail-phase-1");
  exitPrime1.handlers.on_size_change({}, nb.cx);
  nb.env.timers.shift()();
  const firstTimer = preview.tocTimer;
  assert.ok(firstTimer);
  assert.equal(findById(nb.view.render(nb.cx), "notebook-toc-rail-phase-1"), null, "no duplicate prime while tocTimer is active");
  exitPrime2.handlers.on_size_change({}, nb.cx);
  nb.env.timers.pop()();
  assert.equal(firstTimer.canceled, true, "re-firing exit prime cancels previous tocTimer");
  assert.notEqual(preview.tocTimer, firstTimer);
  preview.close();
  assert.equal(preview.tocTimer, null);

  // 2. Select trigger key during mid-exit calls onOpenChange(true) to reopen; all-disabled chooser skips scroll_to_item.
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  const allDisabled = [
    { id: "x", label: "X", disabled: true },
    { id: "y", label: "Y", disabled: true },
  ];
  const disabledChooser = () => view.chooser({
    id: "disabled-select",
    label: "Disabled",
    choices: allDisabled,
    value: "x",
    triggerFocus: view.folderTriggerFocus,
    onChoose: () => {},
  });
  disabledChooser().handlers.on_open_change(true, cx);
  assert.deepEqual(view.chooserScroll.items, [], "all-disabled chooser does not call scroll_to_item");
  disabledChooser().handlers.on_open_change(false, cx);

  const activeChooser = () => view.chooser({
    id: "reopen-select",
    label: "Pick",
    choices: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    value: "a",
    triggerFocus: view.folderTriggerFocus,
    onChoose: () => {},
  });
  activeChooser().handlers.on_open_change(true, cx);
  const openMenu = findById(activeChooser().styles.content[0], "reopen-select-menu");
  findById(openMenu, "reopen-select-menu-enter").handlers.on_size_change({}, cx);
  drainTimers(env);
  const openTrigger = activeChooser().styles.trigger[0];
  openMenu.handlers.on_key_down({ key: "escape" }, cx);
  assert.equal(view.chooserMotion.exiting, true);
  // Trigger key while open && exiting cancels dismiss and keeps menu open.
  activeChooser().styles.trigger[0].handlers.on_key_down({ key: "enter" }, cx);
  assert.equal(view.chooserMotion.exiting, false);
  assert.equal(view.openMenu, "reopen-select");
  assert.ok(openTrigger);

  // 3. Double Escape / closeComposer() mid-exit does not emit duplicate focusMainPane() or cx.notify().
  env.panes = [{ pane: "p1", tab: "tab1", terminal: "t1", focused: true }];
  env.spaces = [{ id: "s", active: true, folder: "/repo", machine: null, tabs: [{ id: "tab1", active: true }] }];
  view.composer = { target: { path: "/repo/a.txt", relative: "a.txt", on: null }, address: "t1", space: "s" };
  const compEl = findById(view.render(cx), "files-composer");
  const ranBefore = env.ran.length;
  let notifyCount = 0;
  const countedCx = { ...cx, notify: () => notifyCount++ };
  compEl.actions["echo-files.close-composer"]({}, countedCx);
  assert.equal(env.ran.length, ranBefore + 1);
  assert.equal(notifyCount, 1);
  compEl.actions["echo-files.close-composer"]({}, countedCx);
  assert.equal(env.ran.length, ranBefore + 1, "second Escape mid-exit skips duplicate focusMainPane()");
  assert.equal(notifyCount, 1, "second Escape mid-exit skips duplicate cx.notify()");
  await view.close();
});

test("M2D regression: BetterFiles.close() cancels active mentionSpringTimer", async () => {
  const origin = { space: "s", tab: "tab1", pane: "p1", terminal: "t1", cwd: "/repo" };
  const files = Array.from({ length: 12 }, (_, i) => `/repo/m${i}.js`);
  const env = makeEnv({ props: { mode: "mentions", overlay: "ov-close", origin } });
  env.panes = [origin];
  env.spaces = [{ id: "s", active: true, folder: "/repo", machine: null, tabs: [{ id: "tab1", active: true }] }];
  env.terminals = [{ address: "t1", state: "live" }];
  env.hc = async () => ({ code: 0, stdout: JSON.stringify({ text: files.map((p) => path.basename(p)).join(" ") }) });
  const baseExec = env.exec;
  env.exec = (bin, args = [], opts = {}) => {
    if (bin === "sh" && args[2] === "mentioned-files") {
      const candidates = args.slice(4);
      return Promise.resolve({ code: 0, stdout: ["", ...candidates].join("\0") + "\0" });
    }
    return baseExec(bin, args, opts);
  };
  const { Cls } = await loadMod(env);
  const view = new Cls();
  view.init({}, env.cx);
  assert.ok(findById(view.render(env.cx), "mentions-loading"));
  await flush();

  const frame1 = view.render(env.cx);
  findById(frame1, "mentions-viewport-seed").handlers.on_size_change({}, env.cx);
  drainTimers(env);
  const frame2 = view.render(env.cx);
  findById(frame2, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 176 }, env.cx);

  const springTimer = view.mentionSpringTimer;
  assert.ok(springTimer, "constrained cold loading->list arms mentionSpringTimer");
  assert.equal(springTimer.canceled, false);
  await view.close();
  assert.equal(springTimer.canceled, true, "BetterFiles.close() cancels mentionSpringTimer");
  assert.equal(view.mentionSpringTimer, null);
  assert.equal(view.mentionSpringUntil, 0);
});

test("2B-bug & sibling OverlayMotion guards: chooser, file-find, and context-menu preserve mid-exit dismiss/focus and block stale mutations", async () => {
  // 1. 2B-bug: chooser on_open_change(false) during OverlayMotion.dismiss() must NOT abort onChoose or triggerFocus.focus()
  const chosen = [];
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  const makeChooser = () => view.chooser({
    id: "test-2b",
    label: "Open in",
    choices: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    value: "a",
    triggerFocus: view.folderTriggerFocus,
    onChoose: (id) => chosen.push(id),
  });
  makeChooser().handlers.on_open_change(true, cx);
  const menuEl = findById(makeChooser().styles.content[0], "test-2b-menu");
  findById(menuEl, "test-2b-menu-enter").handlers.on_size_change({}, cx);
  drainTimers(env);
  findById(menuEl, "test-2b-option-b").handlers.on_click({}, cx);
  assert.equal(view.chooserMotion.exiting, true);
  // Popover emits on_open_change(false) mid-exit: must be ignored while exiting.
  makeChooser().handlers.on_open_change(false, cx);
  menuEl.handlers.on_hover(true, cx);
  assert.equal(view.openMenu, "test-2b");
  assert.equal(view.chooserScrollbarHovered, false);
  drainTimers(env);
  assert.deepEqual(chosen, ["b"]);
  assert.equal(view.openMenu, null);
  assert.equal(view.folderTriggerFocus.focused, true);
  await view.close();

  // 2. file-find: on_open_change(false) mid-exit preserves animated dismiss & restore = true focus return
  const file = { path: "/repo/doc.txt", root: "/repo", on: null };
  const fv = await world({ file, texts: { "/repo/doc.txt": "alpha beta alpha" } });
  await flush();
  fv.view.openFind(fv.cx);
  fv.view.find.input.set_value("alpha");
  fv.view.syncFind(fv.cx);
  assert.equal(fv.view.find.hits.length, 2);
  const findPop = () => fv.view.findPopup().styles.content[0];
  findById(findPop(), "viewer-find-v-enter").handlers.on_size_change({}, fv.cx);
  drainTimers(fv.env);
  fv.view.findFocus.focused = false;
  fv.view.closeFind(fv.cx);
  assert.equal(fv.view.find.motion.exiting, true);
  assert.equal(fv.view.find.open, true);
  const exitingFind = findPop();
  fv.view.findPopup().handlers.on_open_change(false, fv.cx);
  fv.view.find.input.set_value("beta");
  fv.view.find.input.events.change({}, fv.cx);
  findById(exitingFind, "viewer-find-prev-v").handlers.on_hover(true, fv.cx);
  findById(exitingFind, "viewer-find-close-v").handlers.on_hover(true, fv.cx);
  findById(exitingFind, "viewer-find-close-v").handlers.on_click({}, fv.cx);
  assert.equal(fv.view.find.open, true);
  assert.equal(fv.view.find.query, "alpha");
  assert.equal(fv.view.find.hoveredBtn, null);
  assert.equal(fv.view.find.closeHovered, false);
  drainTimers(fv.env);
  assert.equal(fv.view.find.open, false);
  assert.equal(fv.view.findFocus.focused, true);
  await fv.view.close();

  // 3. context-menu: ignores hover/keys while exiting and closes cleanly
  const cm = await world({
    props: { mode: "menu", target: { path: "/repo/a.md", root: "/repo", relative: "a.md" } },
  });
  await flush();
  const cmTree = cm.view.render(cm.cx);
  const [firstItem, secondItem] = findAll(cmTree, e => e.styles.role?.[0] === "menu_item");
  assert.deepEqual([secondItem.styles.top, secondItem.styles.opacity], [[4], [0]]);
  assert.equal(secondItem.transitions.opacity.duration, 0);
  findById(cmTree, "files-menu-enter").handlers.on_size_change({}, cm.cx);
  drainTimers(cm.env);
  const shown = findById(cm.view.render(cm.cx), secondItem.elementId);
  assert.deepEqual([shown.styles.top, shown.styles.opacity], [[0], [1]]);
  assert.equal(shown.transitions.opacity.duration, 130);
  assert.equal(shown.transitions.opacity.delay, 14);
  assert.equal(shown.transitions.top.delay, 14);
  firstItem.handlers.on_click({}, cm.cx);
  assert.equal(cm.view.contextMenuMotion.exiting, true);
  const exitingMenu = cm.view.render(cm.cx);
  const exitingRow = findById(exitingMenu, secondItem.elementId);
  assert.deepEqual(exitingRow.styles.opacity, [0]);
  assert.equal(exitingRow.transitions.opacity.duration, 70);
  assert.equal(exitingRow.transitions.opacity.delay, undefined);
  const atBefore = cm.view.at;
  exitingRow.handlers.on_hover(true, cm.cx);
  exitingMenu.handlers.on_key_down({ key: "down" }, cm.cx);
  assert.equal(cm.view.at, atBefore);
  await cm.view.close();
  assert.equal(cm.view.isClosed, true);
  assert.equal(cm.view.render(cm.cx), null);
});

test("1B-leak: BetterFiles.close() cancels fileIconWatch (watch & POLL_MS fallback) and interval timers across roles without breaking mid-exit initMentions", async () => {
  const setup = async (props, { failWatch = false } = {}) => {
    const env = makeEnv({ props });
    const watches = [];
    const intervals = [];
    const stubs = makeStubs(env);
    env.cx.timer.every = (ms, fn) => {
      const task = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
      intervals.push(task);
      return task;
    };
    const origStubs = stubs;
    const context = vm.createContext({ window: { paint_path: () => makeElement("path") }, localStorage: { getItem: () => null, setItem() {} } });
    origStubs.herdr.watchFolder = () => {
      if (failWatch) return Promise.reject(new Error("missing"));
      let resolve;
      const pending = new Promise((r) => { resolve = r; });
      pending.canceled = false;
      pending.cancel = () => { pending.canceled = true; resolve([]); };
      watches.push(pending);
      return pending;
    };
    const cache = new Map();
    for (const [name, exports] of Object.entries(origStubs)) {
      const mod = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
      }, { context });
      cache.set(name, mod);
    }
    const get = (f) => {
      if (!cache.has(f)) cache.set(f, new vm.SourceTextModule(fs.readFileSync(f, "utf8"), { context, identifier: f }));
      return cache.get(f);
    };
    const linker = async (specifier, referencing) => cache.get(specifier)
      ?? get(path.resolve(path.dirname(referencing.identifier), specifier));
    const main = get(path.join(ROOT, "main.js"));
    await main.link(linker);
    await main.evaluate();
    const view = new main.namespace.default();
    view.init(props, env.cx);
    await flush();
    return { env, view, watches, intervals };
  };

  // Mentions: watchFolder cancelled on close(), and mid-exit initMentions keeps isClosed false
  const m = await setup({ mode: "mentions", overlay: "ov-m", origin: { space: "s", tab: "t1", pane: "p1", terminal: "t1", cwd: "/repo" } });
  assert.equal(m.watches.length, 1);
  m.view.dismissMention(m.env.cx);
  m.view.initMentions({ overlay: "ov-m", origin: { space: "s", tab: "t1", pane: "p1", terminal: "t1", cwd: "/repo" } }, m.env.cx);
  assert.equal(m.view.isClosed, false);
  assert.equal(m.watches[0].canceled, false);
  await m.view.close();
  assert.equal(m.watches[0].canceled, true);
  assert.equal(m.view.render(m.env.cx), null);

  // Mentions POLL_MS fallback timer cancelled on close()
  const mPoll = await setup({ mode: "mentions", overlay: "ov-p", origin: { space: "s", tab: "t1", pane: "p1", terminal: "t1", cwd: "/repo" } }, { failWatch: true });
  assert.ok(mPoll.view.fileIconWatch);
  assert.equal(mPoll.env.timers.length, 1);
  await mPoll.view.close();
  assert.equal(mPoll.env.timers.length, 0);

  // Viewer, Sidebar, Snapshots: all watches & interval timers cancelled on close(), and outside.js does not notify after close()
  for (const props of [
    { mode: "viewer", viewer: "v1", space: "s", file: { path: "/repo/a.txt", root: "/repo", on: null } },
    { mode: "sidebar" },
    { mode: "snapshots" },
  ]) {
    const r = await setup(props);
    assert.ok(r.intervals.length >= 1, `${props.mode} starts interval timers`);
    let pendingNotifyResolve;
    r.env.exec = () => new Promise(res => { pendingNotifyResolve = res; });
    r.view.findEditors(r.env.cx);
    await r.view.close();
    assert.equal(r.view.isClosed, true);
    assert.equal(r.view.render(r.env.cx), null);
    for (const w of r.watches) assert.equal(w.canceled, true);
    for (const t of r.intervals) assert.equal(t.canceled, true);
    const notifiesBefore = r.env.notifies;
    pendingNotifyResolve?.({ code: 0, stdout: "" });
    await flush();
    assert.equal(r.env.notifies, notifiesBefore, `${props.mode} outside.js skips cx.notify() after close()`);
  }
});

test("fileSnapshots lifecycle: glassInspector sidebar and snapshots mode clean watches and mid-read 1500ms timers on close()", async () => {
  const setup = async (props, { execHandler, spaces } = {}) => {
    const env = makeEnv({ props });
    if (spaces) env.spaces = spaces;
    if (execHandler) env.exec = execHandler;
    const watches = [];
    const intervals = [];
    const stubs = makeStubs(env);
    env.cx.timer.every = (ms, fn) => {
      const task = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
      intervals.push(task);
      return task;
    };
    const context = vm.createContext({ window: { paint_path: () => makeElement("path") }, localStorage: { getItem: () => null, setItem() {} } });
    stubs.herdr.watchFolder = (folderPath) => {
      let resolve;
      const pending = new Promise((r) => { resolve = r; });
      pending.path = folderPath;
      pending.canceled = false;
      pending.cancel = () => { pending.canceled = true; resolve([]); };
      watches.push(pending);
      return pending;
    };
    const cache = new Map();
    for (const [name, exports] of Object.entries(stubs)) {
      const mod = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
      }, { context });
      cache.set(name, mod);
    }
    const get = (f) => {
      if (!cache.has(f)) cache.set(f, new vm.SourceTextModule(fs.readFileSync(f, "utf8"), { context, identifier: f }));
      return cache.get(f);
    };
    const linker = async (specifier, referencing) => cache.get(specifier)
      ?? get(path.resolve(path.dirname(referencing.identifier), specifier));
    const main = get(path.join(ROOT, "main.js"));
    await main.link(linker);
    await main.evaluate();
    const readsMod = get(path.join(ROOT, "files", "reads.js"));
    const mount = async (mountProps, extraSpaces) => {
      env.props = mountProps;
      if (extraSpaces) env.spaces = extraSpaces;
      const view = new main.namespace.default();
      view.init(mountProps, env.cx);
      await flush();
      return view;
    };
    return { env, watches, intervals, fileSnapshots: readsMod.namespace.fileSnapshots, mount };
  };

  // 1. glassInspector: true sidebar saves tree snapshot watch and cancels watches + mid-read timer on close()
  const sb = await setup({ mode: "sidebar", bordered: false, glassInspector: true });
  const sidebar = await sb.mount({ mode: "sidebar", bordered: false, glassInspector: true });
  assert.ok(sb.watches.some(w => !w.canceled), "sidebar watch active before close");
  assert.ok(sb.fileSnapshots.watches.size > 0, "fileSnapshots.watches populated by saveTreeSnapshot");
  let midReadResolve;
  sb.env.exec = (bin, args) => {
    if (bin === "sh" && args[2] === "files") return new Promise(res => { midReadResolve = res; });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  sb.env.spaces = [{ id: "s2", active: true, folder: "/repo2", machine: null, tabs: [] }];
  sidebar.refresh(sb.env.cx, true);
  assert.ok(sb.env.timers.length >= 1, "readTree mid-read timer active before close");
  await sidebar.close();
  assert.equal(sb.watches.filter(w => !w.canceled).length, 0, "0 active watches after sidebar close");
  assert.equal(sb.fileSnapshots.watches.size, 0, "0 fileSnapshots watches after sidebar close");
  assert.equal(sb.env.timers.length, 0, "0 active timers after mid-read sidebar close");
  assert.equal(sb.fileSnapshots.foreground, null);
  const sbNotifies = sb.env.notifies;
  midReadResolve?.({ code: 0, stdout: "/repo2\0" });
  await flush();
  assert.equal(sb.watches.filter(w => !w.canceled).length, 0);
  assert.equal(sb.env.timers.length, 0);
  assert.equal(sb.env.notifies, sbNotifies);

  // 2. mode: "snapshots" registers background watches and cancels in-flight 1500ms readBefore timer on mid-read close()
  let pendingBgExec;
  let stallBg = false;
  const sn = await setup({ mode: "snapshots" }, {
    spaces: [
      { id: "s1", active: false, folder: "/repo1", machine: null, tabs: [] },
      { id: "s2", active: false, folder: "/repo2", machine: null, tabs: [] },
    ],
    execHandler: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        if (stallBg) return new Promise(res => { pendingBgExec = res; });
        return Promise.resolve({ code: 0, stdout: `${args.at(-1)}\0` });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const snaps = await sn.mount({ mode: "snapshots" });
  const snapTimer = sn.intervals.find(t => t.ms === 1000);
  assert.ok(snapTimer);
  snapTimer.fn(sn.env.cx);
  await flush();
  assert.ok(sn.watches.some(w => !w.canceled), "snapshots mode registered active folder watch");
  assert.ok(sn.fileSnapshots.watches.size > 0);
  stallBg = true;
  snapTimer.fn(sn.env.cx);
  await flush();
  assert.ok(sn.fileSnapshots.background, "background snapshot job is in flight");
  assert.ok(sn.env.timers.length >= 1, "readBefore 1500ms timer active mid-read");
  await snaps.close();
  assert.equal(sn.watches.filter(w => !w.canceled).length, 0, "0 active watches after snapshots close");
  assert.equal(sn.fileSnapshots.watches.size, 0, "0 fileSnapshots watches after snapshots close");
  assert.equal(sn.env.timers.length, 0, "0 active timers (readBefore 1500ms cancelled) after mid-read snapshots close");
  assert.equal(sn.fileSnapshots.background, null);
  const snNotifies = sn.env.notifies;
  pendingBgExec?.({ code: 0, stdout: "/repo2\0" });
  await flush();
  assert.equal(sn.watches.filter(w => !w.canceled).length, 0);
  assert.equal(sn.env.timers.length, 0);
  assert.equal(sn.env.notifies, snNotifies);

  // 3. Concurrent glassInspector sidebar + snapshots: closing snapshots keeps foreground watch; closing sidebar cleans all
  let concurrentPending;
  let stallConcurrent = false;
  const both = await setup({ mode: "sidebar", bordered: false, glassInspector: true }, {
    spaces: [
      { id: "s1", active: true, folder: "/repo1", machine: null, tabs: [] },
      { id: "s2", active: false, folder: "/repo2", machine: null, tabs: [] },
    ],
    execHandler: (bin, args) => {
      if (bin === "sh" && args[2] === "files") {
        if (stallConcurrent && args.at(-1) === "/repo2") return new Promise(res => { concurrentPending = res; });
        return Promise.resolve({ code: 0, stdout: `${args.at(-1)}\0` });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const fg = await both.mount({ mode: "sidebar", bordered: false, glassInspector: true });
  const bg = await both.mount({ mode: "snapshots" });
  const bgTick = both.intervals.find(t => t.ms === 1000);
  stallConcurrent = true;
  bgTick.fn(both.env.cx);
  await flush();
  await bg.close();
  assert.equal(both.env.timers.length, 0, "closing snapshots cancels its background readBefore timer");
  assert.ok(both.watches.some(w => !w.canceled && w.path === "/repo1"), "foreground sidebar watch remains active");
  concurrentPending?.({ code: 0, stdout: "/repo2\0" });
  await flush();
  await fg.close();
  assert.equal(both.watches.filter(w => !w.canceled).length, 0, "0 active watches after both owners close");
  assert.equal(both.fileSnapshots.watches.size, 0);
  assert.equal(both.env.timers.length, 0);
});

test("Viewer intervals pause while hidden and resume with one immediate notebook read", async () => {
  const file = { path: "/repo/n.ipynb", root: "/repo", on: null };
  const env = makeEnv({ file, sharedInit: { [VIEWER_KEY]: { v: { space: "s", tab: "mine", file } } } });
  const tabs = env.spaces[0].tabs = [{ id: "mine", active: true }, { id: "other", active: false }];
  const timers = new Map();
  env.cx.timer.every = (ms, fn) => { timers.set(ms, fn); return { cancel() {} }; };
  const { Cls } = await loadMod(env), view = new Cls();
  view.init(null, env.cx);
  await flush();
  let count = 1;
  assert.equal(pyExecs(env).length, count);
  pyExecs(env)[0].res(ok(ipynb([])));
  await flush();
  const sync = view.syncViewer.bind(view);
  let syncs = 0;
  view.syncViewer = (...args) => { syncs++; sync(...args); };
  for (const hide of ["window", "tab", "space"]) {
    if (hide === "window") env.visible = false;
    if (hide === "tab") { tabs[0].active = false; tabs[1].active = true; }
    if (hide === "space") env.spaces[0].active = false;
    const before = syncs;
    timers.get(300)(env.cx);
    timers.get(2000)(env.cx);
    view.render(env.cx);
    assert.equal(pyExecs(env).length, count);
    assert.equal(syncs, before);
    assert.equal(view.needsReadOnShow, true);
    env.visible = tabs[0].active = env.spaces[0].active = true;
    tabs[1].active = false;
    view.render(env.cx);
    view.render(env.cx);
    assert.equal(pyExecs(env).length, count);
    drainTimers(env);
    assert.equal(pyExecs(env).length, ++count);
    pyExecs(env).at(-1).res(ok(ipynb([])));
    await flush();
  }
  await view.close();
});

test("Checking a viewer leaves an existing native slot and queue notice alone", async () => {
  const env = makeEnv({ file: { path: "/repo/a.js", root: "/repo" } });
  delete env.settings.nativePreview;
  env.checking = true;
  const { Cls, loadFile } = await loadMod(env);
  const { DOCK_SLOTS_KEY, DOCK_ERROR_KEY, NATIVE_QUEUE_BUSY_MSG } = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
  const slots = { v: { id: "v", filePath: "/repo/live.js" } };
  env.store.set(DOCK_SLOTS_KEY, slots);
  env.store.set(DOCK_ERROR_KEY, NATIVE_QUEUE_BUSY_MSG);
  const view = new Cls();
  view.init(null, env.cx);
  view.render(env.cx);
  await view.close();
  assert.equal(env.tasks.length, 0);
  assert.equal(env.store.get(DOCK_SLOTS_KEY), slots);
  assert.equal(env.store.get(DOCK_ERROR_KEY), NATIVE_QUEUE_BUSY_MSG);
});

test("Native dock hides paused viewers and resumes on the restored tab without another size event", async () => {
  const file = { path: "/repo/a.js", root: "/repo", on: null };
  const env = makeEnv({ file, sharedInit: {
    layout: "echo",
    "echo-files.native-preview": true,
    [VIEWER_KEY]: { v: { space: "s", tab: "mine", pane: "p1", file } },
  } });
  const tab = { id: "mine", active: true };
  env.spaces[0].tabs = [tab];
  env.panes = [{ pane: "p1", tab: tab.id, mod: "echo-files" }];
  const { Cls, context, loadFile } = await loadMod(env);
  context.window.bounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  context.window.viewport_size = context.window.bounds;
  const { NativePreviewHostController, NATIVE_KEYBOARD_KEY } = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
  const host = new NativePreviewHostController();
  const view = new Cls();
  view.init(null, env.cx);
  await flush();
  const [slot] = findAll(view.render(env.cx), el => typeof el.elementId === "string" && el.elementId.startsWith("preview-dock-slot:"));
  const event = { bounds: { x: 260, y: 120, width: 640, height: 480 } };
  slot.handlers.on_window_mouse_move(event, env.cx);
  assert.equal(host.collectSlots()[0]?.filePath, file.path);
  const revision = view.nativeDocRev;
  env.visible = false;
  view.render(env.cx);
  let published;
  host.started = true;
  host.publish = async ({ slots }) => { published = slots; };
  host.handleCommand("keyboard-on");
  host.update();
  assert.equal(published.length, 0);
  assert.equal(env.store.get(NATIVE_KEYBOARD_KEY), null);
  assert.equal(view.syncTimer, null);
  assert.equal(view.fileTimer, null);
  env.visible = true;
  tab.active = false;
  view.render(env.cx);
  assert.equal(host.collectSlots().length, 0);
  tab.active = true;
  tab.id = env.panes[0].tab = "restored";
  view.render(env.cx);
  drainTimers(env);
  view.render(env.cx);
  assert.equal(view.needsReadOnShow, false);
  assert.equal(view.nativeDocRev, revision, "warm tab return preserves docVersion without reloading unchanged local files");
  assert.equal(host.collectSlots()[0]?.tab, "restored");
  slot.handlers.on_window_mouse_move(event, env.cx);
  assert.equal(host.collectSlots()[0]?.tab, "restored", "delayed layout from the old tab is stale");
  await view.close();
  assert.equal(host.collectSlots().length, 0);
});

test("duplicate viewers share only pending text and Git reads and skip unused editor themes", async () => {
  const file = { path: "/repo/a.txt", root: "/repo", on: null };
  const env = makeEnv({ file }), { Cls } = await loadMod(env);
  const wait = [], statuses = [];
  env.readGate = new Map([[file.path, wait]]);
  const exec = env.exec;
  env.exec = (bin, args, opts) => args.includes("status") ? new Promise(r => statuses.push(r)) : exec(bin, args, opts);
  const views = [new Cls(), new Cls()];
  for (const [index, view] of views.entries()) {
    view.viewerId = "v" + index;
    view.setViewer(view.viewerId, { file });
    view.navigation = view.viewerEntry();
    view.file = file;
    view.gutterOn = true;
    view.hunks = [];
    view.editorSyntax = () => assert.fail("no editor needs syntax");
    view.syncEditorTheme(env.cx);
    view.readFile(env.cx);
    view.readHunks(env.cx);
  }
  assert.deepEqual([wait.length, statuses.length], [1, 1]);
  views[0].notebookClosed = true;
  wait[0]("hello");
  statuses[0](ok("?? a.txt"));
  await flush();
  assert.equal(views[0].text, undefined);
  assert.equal(views[1].text, "hello");
  assert.equal(views[1].hunks[0].kind, "added");
  views[1].readFile(env.cx);
  views[1].readHunks(env.cx);
  assert.deepEqual([wait.length, statuses.length], [2, 2]);
  wait[1]("next"); statuses[1](ok(""));
  await flush();
  assert.equal(views[1].text, "next");
  assert.equal(views[1].hunks.length, 0);
});

test("Files snapshots compare listing content, preserve equal units and evict historical watches", async () => {
  const env = makeEnv(), { loadFile } = await loadMod(env);
  env.visible = false;
  const { fileSnapshots: snaps, warmFileSnapshots, acquireFileSnapshots, releaseFileSnapshots } =
    (await loadFile(path.join(ROOT, "files/reads.js"))).namespace;
  const warmer = {};
  acquireFileSnapshots(warmer, "background");
  for (let i = 0; i < 40; i++) {
    const cwd = env.focused.cwd = env.spaces[0].folder = "/repo/" + i;
    warmFileSnapshots(env.cx);
    const item = { cwd, on: null, space: "s" };
    item.key = snaps.keyOf(item);
    snaps.select(item.key);
    const unit = { root: cwd, entries: new Map([["", [{ name: "a", dir: false, size: 1, mtime: 2 }]]]),
      folders: new Set(), marks: { a: { staged: true, mark: "M" } } };
    snaps.publish(item, unit, env.cx);
    const before = env.notifies;
    snaps.publish(item, structuredClone(unit), env.cx);
    assert.equal(snaps.get(item.key), unit);
    assert.equal(env.notifies, before);
    for (const field of ["name", "dir", "size", "mtime"]) {
      const changed = structuredClone(unit);
      changed.entries.get("")[0][field] = "different";
      assert.equal(snaps.same(unit, changed), false, field);
    }
    const changed = structuredClone(unit);
    changed.marks.a.staged = false;
    assert.equal(snaps.same(unit, changed), false);
    assert.equal(snaps.watches.size, 1);
  }
  await releaseFileSnapshots(warmer, { lane: "background" });
  assert.equal(snaps.watches.size, 0);
});

test("Files header hover reuses flattened rows and a closed Select creates no options", async () => {
  const { view, env, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  view.entries.set("", [{ name: "src", dir: true }, { name: ".hidden", dir: false }]);
  view.entries.set("src", [{ name: "index", dir: false }]);
  const original = view.treeRows;
  let calls = 0;
  view.treeRows = function (...args) { calls++; return original.apply(this, args); };
  const tree = view.render(cx);
  findById(tree, "files-refresh").handlers.on_hover(true, cx);
  view.render(cx);
  assert.equal(calls, 1);
  view.toggleHidden(cx);
  assert.ok(findById(view.render(cx), "files-row-.hidden"));
  view.toggleFolder("src", cx);
  const openSeed = view.render(cx);
  const disclosureMarker = findAll(findById(openSeed, "files-list-viewport"),
    el => typeof el.elementId === "string" && el.elementId.startsWith(`files-disclosure-${view.key}-src-start-`))[0];
  disclosureMarker.handlers.on_size_change({}, cx);
  env.timers.pop()();
  env.timers.pop()();
  assert.ok(findById(view.render(cx), "files-row-src/index"));
  assert.ok(calls > 1);
  let labels = 0;
  const chooser = () => view.chooser({ id: "lazy", label: "Choose", value: "x",
    choices: [{ id: "x", get label() { labels++; return "Option"; } }], onChoose() {} });
  assert.equal(chooser().styles.content, undefined);
  assert.equal(labels, 0);
  chooser().handlers.on_open_change(true, cx);
  const open = chooser();
  assert.ok(findById(open.styles.content[0], "lazy-option-x"));
  assert.ok(labels > 0);
  await view.close();
});

test("Files refresh from a hidden inspector reaches the next foreground sidebar", async () => {
  const env = makeEnv({ props: { mode: "snapshots" } });
  env.layout = { id: "inspector", active: "source-control" };
  const { Cls } = await loadMod(env), warmer = new Cls();
  warmer.init(null, env.cx);
  env.commandWaiter("refresh");
  await flush();
  assert.deepEqual(env.ran.map(([name]) => name), ["echo-chrome.show-files"]);
  env.layout.active = "files";
  env.props = { mode: "sidebar", glassInspector: true };
  const sidebar = new Cls();
  let manual;
  const refresh = sidebar.refresh;
  sidebar.refresh = function (cx, requested) { manual = requested; return refresh.call(this, cx, requested); };
  sidebar.init(null, env.cx);
  assert.equal(manual, true);
  assert.equal(env.store.get("echo-files.pending-refresh"), null);
  await flush();
  await sidebar.close();
  await warmer.close();
});

test("a restored background README acquires its scroll handle after the first visible render", async () => {
  const file = { path: "/repo/README.md", root: "/repo", on: null };
  const env = makeEnv({ file, sharedInit: { [VIEWER_KEY]: { v: { tab: "readme", space: "s", file } } } });
  const tabs = env.spaces[0].tabs = [{ id: "other", active: true }, { id: "readme", active: false }];
  const reads = [];
  env.readGate = new Map([[file.path, reads]]);
  const { Cls } = await loadMod(env), view = new Cls();
  const render = () => {
    env.rendering = true;
    try { return view.render(env.cx); }
    finally { env.rendering = false; }
  };
  view.init(null, env.cx);
  await flush();
  render();
  assert.equal(view.needsReadOnShow, true);
  assert.equal(view.mdScroll, undefined);
  tabs[0].active = false;
  tabs[1].active = true;
  render();
  render();
  assert.equal(reads.length, 0);
  assert.equal(env.timers.length, 1);
  drainTimers(env);
  assert.equal(reads.length, 1);
  reads[0]("# Restored README");
  await flush();
  const body = () => findById(render(), "viewer-md-scroll-v");
  assert.ok(view.mdScroll);
  assert.equal(body().scrollHandle, view.mdScroll);
  assert.match(strings(body()), /Restored README/);
  view.mdScroll.release();
  view.mdScroll = null;
  assert.ok(body());
  view.syncViewer(env.cx);
  assert.ok(view.mdScroll);
  assert.equal(body().scrollHandle, view.mdScroll);
  tabs[1].active = false;
  tabs[0].active = true;
  render();
  tabs[1].active = true;
  tabs[0].active = false;
  render();
  await view.close();
  assert.equal(env.timers.length, 0);
});

test("Files Select consumes its scoped Return action and chooses the highlighted enabled row", async () => {
  for (const mode of ["viewer", "sidebar"]) {
    const file = { path: "/repo/a.md", root: "/repo" };
    const { env, view, cx } = await world({ file, props: { mode, viewer: "v", file, space: "s" } });
    const binding = env.keyBinds.find(b => b.keystroke === "enter" && b.context === "EchoFilesSelect");
    assert.equal(binding.action, "echo-files.select-confirm");
    let picked, stopped = 0;
    cx.stop_propagation = () => { stopped++; };
    const chooser = () => view.chooser({ id: "select", label: "Pick", value: "first",
      triggerFocus: view.openInTriggerFocus ?? view.folderTriggerFocus,
      choices: [{ id: "first" }, { id: "disabled", disabled: true }, { id: "last" }],
      onChoose: id => { picked = id; } });
    const trigger = chooser().styles.trigger[0];
    assert.equal(trigger.styles.key_context, undefined);
    trigger.handlers.on_key_down({ key: "space" }, cx);
    const menu = () => findById(chooser().styles.content[0], "select-menu");
    assert.deepEqual(menu().styles.key_context, [binding.context]);
    const confirm = () => menu().actions[binding.action](null, cx);
    view.menuIndex = -1;
    confirm();
    assert.equal(picked, undefined);
    view.menuIndex = 0;
    menu().handlers.on_key_down({ key: "down" }, cx);
    const motion = view.chooserMotion;
    const handler = menu().actions[binding.action];
    for (const flag of ["closed", "exiting"]) {
      motion[flag] = true;
      handler(null, cx);
      assert.equal(picked, undefined);
      motion[flag] = false;
    }
    const before = stopped;
    confirm();
    assert.equal(stopped, before + 1);
    assert.equal(picked, "last");
    await view.close();
  }
});

test("Codex 2.9 & 2.33: GPUI cross-file anchor reveals later heading, publishHead skips claimed fallback pane, and engine switch drops delayed dock callbacks", async () => {
  // 2.9a: GPUI destination resolves cross-file #anchor against previewParts() text chunks
  const dest = { path: "/repo/dest.md", root: "/repo", on: null };
  const mdBody = [
    "# Intro",
    "",
    "Some opening text.",
    "",
    "```js",
    "// ## Target Section (inside fence must be ignored)",
    "const x = 1;",
    "```",
    "",
    "## Target Section",
    "",
    "Arrived at target.",
  ].join("\n");
  const h = await world({
    file: dest,
    texts: { [dest.path]: mdBody },
    sharedInit: {
      [VIEWER_KEY]: {
        v: {
          space: "s",
          file: dest,
          preview: true,
          tab: null,
          at: Date.now(),
          landingAnchor: { path: dest.path, on: null, anchor: "target-section" },
        },
      },
    },
  });
  await flush();
  const scrolledTo = [];
  if (h.view.mdScroll) {
    const origScroll = h.view.mdScroll.scroll_to_item?.bind(h.view.mdScroll);
    h.view.mdScroll.scroll_to_item = (idx) => { scrolledTo.push(idx); origScroll?.(idx); };
  }
  h.view.syncViewer(h.cx);
  assert.ok(scrolledTo.length > 0 && scrolledTo[0] > 0, `expected scroll to later part index > 0, got ${JSON.stringify(scrolledTo)}`);
  assert.match(h.view.mdReadingBlock?.text ?? "", /## Target Section/, "revealed later heading part");
  assert.equal(h.env.store.get(VIEWER_KEY).v.landingAnchor, null, "landingAnchor cleared after reveal");

  // 2.9b: publishHead() does not overwrite a cached fallbackDockPane since claimed by another viewer
  h.env.panes = [
    { pane: "p-claimed", tab: "t1", mod: "echo-files" },
    { pane: "p-free", tab: "t1", mod: "echo-files" },
  ];
  h.env.store.set(VIEWER_KEY, {
    v: { space: "s", tab: "t1", file: dest, preview: true, at: Date.now() },
    vOther: { space: "s", tab: "t1", pane: "p-claimed", file: { path: "/repo/other.md", root: "/repo" }, at: Date.now() },
  });
  h.env.store.set("echo.pane-heads", { "p-claimed": { title: "other.md" } });
  h.view.fallbackDockPane = "p-claimed";
  h.view.publishHead();
  assert.equal(h.env.store.get("echo.pane-heads")["p-claimed"].title, "other.md", "claimed pane title untouched");
  assert.equal(h.view.fallbackDockPane, null, "stale claimed fallbackDockPane cleared");
  await h.view.close();

  // 2.33: Delayed bounds/size callback after switching a single viewer to GPUI must not restore its native dock slot
  const codeFile = { path: "/repo/app.js", root: "/repo", on: null };
  const h2 = await world({
    file: codeFile,
    texts: { [codeFile.path]: "export const v = 1;\n" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        v: { space: "s", tab: "t1", pane: "p1", file: codeFile, preview: false, at: Date.now() },
      },
    },
  });
  h2.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  const origWin = globalThis.window;
  globalThis.window = { bounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), viewport_size: () => ({ width: 1200, height: 800 }) };
  try {
    h2.view.syncViewer(h2.cx);
    const tree = h2.view.render(h2.cx);
    await flush();
    const walk = (n) => {
      if (!n || typeof n !== "object") return null;
      if (typeof n.elementId === "string" && n.elementId.startsWith("preview-dock-slot:")) return n;
      for (const ch of n.childrenList ?? []) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    const dockNode = walk(tree);
    assert.ok(dockNode?.handlers?.on_size_change, "captured native dock slot on_size_change callback");
    assert.ok(h2.env.store.get("echo-files.dock-slots")?.v, "slot registered while native");

    // Switch ONLY this viewer to GPUI while global native-preview stays enabled
    h2.view.setNativeFallback(true, h2.cx);
    assert.equal(h2.env.store.get("echo-files.dock-slots")?.v, undefined, "slot forgotten on switch to GPUI");

    // Drain delayed size/bounds callbacks captured before the switch
    dockNode.handlers.on_size_change({ width: 640, height: 480 }, h2.cx);
    dockNode.handlers.on_mouse_down?.({ bounds: { x: 260, y: 120, width: 640, height: 480 } }, h2.cx);
    await flush();
    assert.equal(
      h2.env.store.get("echo-files.dock-slots")?.v,
      undefined,
      "2.33: delayed callback after per-file switch to GPUI does not re-register native slot",
    );
  } finally {
    globalThis.window = origWin;
    await h2.view.close();
  }
});

test("Codex 2.7, 2.9 & N7: command queue overflow surfaces Busy badge and retries landingAnchor after ack; GPUI anchors match underscore and Setext headings; tree copyRefused shows Copy Limit", async () => {
  // 2.9: GPUI Markdown matches underscore headings (#load_file) and Setext headings (=== / ---) verbatim with W/preview.js
  const mdFile = { path: "/repo/guide.md", root: "/repo", on: null };
  const mdSource = [
    "# Overview",
    "",
    "  ````markdown",
    "  ```python",
    "  x = 1",
    "  ```",
    "  ## load_file",
    "  Setext Target",
    "  =============",
    "  ````",
    "",
    "```js",
    "const block1 = 1;",
    "```",
    "",
    "## load_file",
    "",
    "Underscore heading body.",
    "",
    "```js",
    "const sep = 1;",
    "```",
    "",
    "Setext Target",
    "=============",
    "",
    "Setext heading body.",
  ].join("\n");
  const hMd = await world({
    file: mdFile,
    texts: { [mdFile.path]: mdSource },
    sharedInit: {
      [VIEWER_KEY]: {
        v: {
          space: "s",
          file: mdFile,
          preview: true,
          tab: null,
          at: Date.now(),
          landingAnchor: { path: mdFile.path, on: null, anchor: "load_file" },
        },
      },
    },
  });
  await flush();
  const scrolled1 = [];
  if (hMd.view.mdScroll) {
    const orig = hMd.view.mdScroll.scroll_to_item?.bind(hMd.view.mdScroll);
    hMd.view.mdScroll.scroll_to_item = (idx) => { scrolled1.push(idx); orig?.(idx); };
  }
  hMd.view.syncViewer(hMd.cx);
  assert.ok(scrolled1.length > 0 && scrolled1[0] >= 2, `2.9 nested fence + underscore: expected later part >= 2 (not part 0 inside 4-backtick fence), got ${JSON.stringify(scrolled1)}`);
  assert.match(hMd.view.mdReadingBlock?.text ?? "", /^\s*## load_file\b/, "2.9 underscore: revealed genuine later underscore heading");
  assert.doesNotMatch(hMd.view.mdReadingBlock?.text ?? "", /````markdown/, "2.9 underscore: skipped nested fence example in part 0");
  assert.equal(hMd.env.store.get(VIEWER_KEY).v.landingAnchor, null, "2.9 underscore: cleared landingAnchor");

  // Now verify Setext heading (===) after a fenced block
  hMd.view.setViewer(hMd.view.viewerId, { landingAnchor: { path: mdFile.path, on: null, anchor: "setext-target" } });
  const scrolled2 = [];
  if (hMd.view.mdScroll) {
    const orig = hMd.view.mdScroll.scroll_to_item?.bind(hMd.view.mdScroll);
    hMd.view.mdScroll.scroll_to_item = (idx) => { scrolled2.push(idx); orig?.(idx); };
  }
  hMd.view.consumeLandingAnchor(hMd.cx);
  assert.ok(scrolled2.length > 0 && scrolled2[0] > scrolled1[0], `2.9 Setext: expected later part index > ${scrolled1[0]}, got ${JSON.stringify(scrolled2)}`);
  assert.match(hMd.view.mdReadingBlock?.text ?? "", /Setext Target/, "2.9 Setext: revealed Setext heading");
  assert.equal(hMd.env.store.get(VIEWER_KEY).v.landingAnchor, null, "2.9 Setext: cleared landingAnchor");
  await hMd.view.close();

  // 2.9b: Verify CRLF (simple + nested 4-backtick fences) and backtick info-string parity with W/preview.js
  const fenceVariants = [
    {
      name: "simple-CRLF",
      text: [
        "# Overview", "",
        "  ````markdown", "  ## load_file", "  ````", "",
        "```js", "const a = 1;", "```", "",
        "## load_file", "", "Real section.",
      ].join("\r\n"),
    },
    {
      name: "nested-CRLF",
      text: [
        "# Overview", "",
        "  ````markdown", "  ```python", "  x = 1", "  ```", "  ## load_file", "  ````", "",
        "```js", "const a = 1;", "```", "",
        "## load_file", "", "Real section.",
      ].join("\r\n"),
    },
    {
      name: "backtick-info-string",
      text: [
        "# Overview", "",
        "  ````md `annotation`", "  ## load_file", "  ````", "",
        "```js", "const a = 1;", "```", "",
        "## load_file", "", "Real section.",
      ].join("\n"),
    },
  ];
  for (const variant of fenceVariants) {
    const vFile = { path: `/repo/${variant.name}.md`, root: "/repo", on: null };
    const hVar = await world({
      file: vFile,
      texts: { [vFile.path]: variant.text },
      sharedInit: {
        [VIEWER_KEY]: {
          v: {
            space: "s", file: vFile, preview: true, tab: null, at: Date.now(),
            landingAnchor: { path: vFile.path, on: null, anchor: "load_file" },
          },
        },
      },
    });
    await flush();
    const sc = [];
    if (hVar.view.mdScroll) {
      const orig = hVar.view.mdScroll.scroll_to_item?.bind(hVar.view.mdScroll);
      hVar.view.mdScroll.scroll_to_item = (idx) => { sc.push(idx); orig?.(idx); };
    }
    hVar.view.syncViewer(hVar.cx);
    assert.equal(sc[0], 2, `2.9 ${variant.name}: expected real heading at part 2 (not fenced part 0), got ${JSON.stringify(sc)}`);
    assert.match(hVar.view.mdReadingBlock?.text ?? "", /^\s*## load_file\b/, `2.9 ${variant.name}: revealed real heading`);
    assert.doesNotMatch(hVar.view.mdReadingBlock?.text ?? "", /````/, `2.9 ${variant.name}: did not land on fenced example`);
    await hVar.view.close();
  }

  // 2.7: Command queue overflow writes DOCK_ERROR_KEY, shows visible Busy badge, preserves landingAnchor, and retries after drain
  const navMd = { path: "/repo/native.md", root: "/repo", on: null };
  const hNav = await world({
    file: navMd,
    texts: { [navMd.path]: "# Native\n\n## Target\n" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        v: { space: "s", tab: "t1", pane: "p1", file: navMd, preview: true, at: Date.now() },
      },
      "echo-files.dock-slots": {
        v: { id: "v", pane: "p1", tab: "t1", space: "s", kind: "markdown", filePath: navMd.path, commands: [] },
      },
      "echo-files.dock-state": {
        docs: { v: { ready: true, filePath: navMd.path, headings: 2 } },
      },
    },
  });
  hNav.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  hNav.view.syncViewer(hNav.cx);
  // Fill queue to 16-command cap
  for (let i = 0; i < 16; i++) {
    const r = hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx);
    assert.equal(r?.queued, true, `cmd ${i + 1} queued`);
  }
  hNav.view.setViewer(hNav.view.viewerId, { landingAnchor: { path: navMd.path, on: null, anchor: "target" } });
  hNav.view.consumeLandingAnchor(hNav.cx);
  assert.equal(
    hNav.env.store.get("echo-files.native-error"),
    "Preview command queue is busy; try again in a moment.",
    "2.7: overflow writes real DOCK_ERROR_KEY (native-error)",
  );
  assert.match(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7: overflow surfaces visible Busy pill in viewer toolbar");
  assert.deepEqual(
    hNav.env.store.get(VIEWER_KEY).v.landingAnchor,
    { path: navMd.path, on: null, anchor: "target" },
    "2.7: landingAnchor preserved when queue overflows",
  );
  // Drain acknowledged commands from slot and retry consumeLandingAnchor
  const slotsMap = hNav.env.store.get("echo-files.dock-slots");
  hNav.env.store.set("echo-files.dock-slots", { ...slotsMap, v: { ...slotsMap.v, commands: [], command: null } });
  hNav.view.consumeLandingAnchor(hNav.cx);
  const queuedAfter = hNav.env.store.get("echo-files.dock-slots").v.commands;
  assert.equal(queuedAfter.length, 1, "2.7: retried web.scrollAnchor queued once queue drained");
  assert.equal(queuedAfter[0].name, "web.scrollAnchor");
  assert.equal(queuedAfter[0].str, "target");
  assert.equal(hNav.env.store.get(VIEWER_KEY).v.landingAnchor, null, "2.7: landingAnchor cleared after successful enqueue");
  assert.equal(hNav.env.store.get("echo-files.native-error") ?? null, null, "2.7: DOCK_ERROR_KEY cleared after queue recovers");
  assert.doesNotMatch(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7: Busy pill clears after successful command");

  // 2.7b: Ordinary queue drain via ackSeq clears Busy + DOCK_ERROR_KEY on sync without needing another click
  const curSlots = hNav.env.store.get("echo-files.dock-slots");
  hNav.env.store.set("echo-files.dock-slots", { ...curSlots, v: { ...curSlots.v, commands: [], command: null } });
  for (let i = 0; i < 16; i++) {
    assert.equal(hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx)?.queued, true);
  }
  assert.equal(hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx)?.overflow, true, "17th command overflows");
  assert.match(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7b: Busy shown on 17th click");
  assert.equal(hNav.env.store.get("echo-files.native-error"), "Preview command queue is busy; try again in a moment.");
  // Host acknowledges all commands via ackSeq -> syncViewer clears Busy + DOCK_ERROR_KEY automatically
  const maxSeq = hNav.env.store.get("echo-files.dock-slots").v.commands.at(-1).seq;
  hNav.env.store.set("echo-files.dock-state", {
    docs: { v: { ready: true, filePath: navMd.path, headings: 2 } },
    ackSeq: { v: maxSeq },
  });
  hNav.view.syncViewer(hNav.cx);
  assert.doesNotMatch(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7b: Busy clears automatically once ackSeq restores capacity");
  assert.equal(hNav.env.store.get("echo-files.native-error") ?? null, null, "2.7b: owned DOCK_ERROR_KEY clears once capacity returns");

  // 2.7c: Switching files clears both local Busy pill and owned DOCK_ERROR_KEY, without clobbering unrelated host errors
  const curSlots2 = hNav.env.store.get("echo-files.dock-slots");
  hNav.env.store.set("echo-files.dock-slots", { ...curSlots2, v: { ...curSlots2.v, commands: [], command: null } });
  hNav.env.store.set("echo-files.dock-state", { docs: { v: { ready: true, filePath: navMd.path, headings: 2 } } });
  for (let i = 0; i < 16; i++) hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx);
  assert.equal(hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx)?.overflow, true);
  assert.equal(hNav.env.store.get("echo-files.native-error"), "Preview command queue is busy; try again in a moment.");
  const otherMd = { path: "/repo/other.md", root: "/repo", on: null };
  hNav.env.texts[otherMd.path] = "# Other\n";
  setFile(hNav, otherMd);
  assert.doesNotMatch(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7c: Busy clears on file switch");
  assert.equal(hNav.env.store.get("echo-files.native-error") ?? null, null, "2.7c: owned DOCK_ERROR_KEY clears on file switch");

  // Unrelated host error written AFTER overflow must NOT be clobbered when Busy clears
  const curSlots3 = hNav.env.store.get("echo-files.dock-slots");
  hNav.env.store.set("echo-files.dock-slots", { ...curSlots3, v: { ...curSlots3.v, filePath: otherMd.path, commands: [], command: null } });
  for (let i = 0; i < 16; i++) hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx);
  assert.equal(hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx)?.overflow, true);
  hNav.env.store.set("echo-files.native-error", "Could not launch HerdrPreviewHost.app: boom");
  hNav.env.store.set("echo-files.dock-slots", { ...curSlots3, v: { ...curSlots3.v, filePath: otherMd.path, commands: [], command: null } });
  hNav.view.syncViewer(hNav.cx);
  assert.doesNotMatch(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7c: local Busy still clears");
  assert.equal(
    hNav.env.store.get("echo-files.native-error"),
    "Could not launch HerdrPreviewHost.app: boom",
    "2.7c: unrelated host launch error written after overflow is preserved",
  );

  // Unrelated host error already present BEFORE click 17 must NOT be overwritten on overflow or cleared on recovery
  for (let i = 0; i < 16; i++) hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx);
  assert.equal(hNav.view.sendNativeCommand("web.copyAll", undefined, hNav.cx)?.overflow, true);
  assert.match(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7d: local Busy pill still renders when pre-existing host error present");
  assert.equal(
    hNav.env.store.get("echo-files.native-error"),
    "Could not launch HerdrPreviewHost.app: boom",
    "2.7d: pre-existing host launch error is NOT overwritten by click 17 overflow",
  );
  hNav.env.store.set("echo-files.dock-slots", { ...curSlots3, v: { ...curSlots3.v, filePath: otherMd.path, commands: [], command: null } });
  hNav.view.syncViewer(hNav.cx);
  assert.doesNotMatch(strings(hNav.view.viewerLeadingMeta()), /Busy/, "2.7d: local Busy clears after drain");
  assert.equal(
    hNav.env.store.get("echo-files.native-error"),
    "Could not launch HerdrPreviewHost.app: boom",
    "2.7d: pre-existing host launch error survives recovery",
  );
  await hNav.view.close();
  assert.equal(
    hNav.env.store.get("echo-files.native-error"),
    "Could not launch HerdrPreviewHost.app: boom",
    "2.7d: pre-existing host launch error survives close",
  );

  // 2.7e: Two viewers sharing one store — 17 clicks on A + 16 clicks on B (never overflowed) clears shared Busy once B drains or closes
  const mdA = { path: "/repo/a.md", root: "/repo", on: null };
  const mdB = { path: "/repo/b.md", root: "/repo", on: null };
  const sharedEnv = makeEnv({
    file: mdA,
    texts: { [mdA.path]: "# A\n", [mdB.path]: "# B\n" },
    props: { mode: "viewer", viewer: "vA", file: mdA, space: "s" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        vA: { space: "s", tab: "t1", pane: "pA", file: mdA, preview: true, at: Date.now() },
        vB: { space: "s", tab: "t1", pane: "pB", file: mdB, preview: true, at: Date.now() },
      },
      "echo-files.dock-slots": {
        vA: { id: "vA", pane: "pA", tab: "t1", space: "s", kind: "markdown", filePath: mdA.path, commands: [] },
        vB: { id: "vB", pane: "pB", tab: "t1", space: "s", kind: "markdown", filePath: mdB.path, commands: [] },
      },
      "echo-files.dock-state": {
        docs: {
          vA: { ready: true, filePath: mdA.path, headings: 1 },
          vB: { ready: true, filePath: mdB.path, headings: 1 },
        },
      },
    },
  });
  sharedEnv.panes = [
    { pane: "pA", tab: "t1", mod: "echo-files" },
    { pane: "pB", tab: "t1", mod: "echo-files" },
  ];
  const { Cls: SharedCls } = await loadMod(sharedEnv);
  const vA = new SharedCls();
  vA.init({}, sharedEnv.cx);
  sharedEnv.props = { mode: "viewer", viewer: "vB", file: mdB, space: "s" };
  const vB = new SharedCls();
  vB.init({}, sharedEnv.cx);
  vA.syncViewer(sharedEnv.cx);
  vB.syncViewer(sharedEnv.cx);
  // 17 clicks on A (overflows), 16 clicks on B (full, no local notice)
  for (let i = 0; i < 16; i++) assert.equal(vA.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx)?.queued, true);
  assert.equal(vA.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx)?.overflow, true);
  for (let i = 0; i < 16; i++) assert.equal(vB.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx)?.queued, true);
  assert.equal(sharedEnv.store.get("echo-files.native-error"), "Preview command queue is busy; try again in a moment.");
  // Drain A only -> A clears local Busy, shared Busy stays because B is still full (16 pending)
  const twoSlots1 = sharedEnv.store.get("echo-files.dock-slots");
  sharedEnv.store.set("echo-files.dock-slots", {
    ...twoSlots1,
    vA: { ...twoSlots1.vA, commands: [], command: null },
  });
  vA.syncViewer(sharedEnv.cx);
  vB.syncViewer(sharedEnv.cx);
  assert.doesNotMatch(strings(vA.viewerLeadingMeta()), /Busy/, "2.7e: A cleared its local Busy");
  assert.equal(
    sharedEnv.store.get("echo-files.native-error"),
    "Preview command queue is busy; try again in a moment.",
    "2.7e: shared Busy retained while B still holds 16 pending commands",
  );
  // Drain B and sync B (even though B never had a local notice) -> shared Busy clears automatically
  const twoSlots2 = sharedEnv.store.get("echo-files.dock-slots");
  sharedEnv.store.set("echo-files.dock-slots", {
    ...twoSlots2,
    vB: { ...twoSlots2.vB, commands: [], command: null },
  });
  vB.syncViewer(sharedEnv.cx);
  assert.equal(
    sharedEnv.store.get("echo-files.native-error") ?? null,
    null,
    "2.7e: shared Busy cleared once B drained despite B never overflowing locally",
  );
  // Repeat 17/16 where A drains and B simply closes -> forgetDockSlot clears shared Busy
  for (let i = 0; i < 16; i++) vA.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx);
  assert.equal(vA.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx)?.overflow, true);
  for (let i = 0; i < 16; i++) vB.sendNativeCommand("web.copyAll", undefined, sharedEnv.cx);
  const twoSlots3 = sharedEnv.store.get("echo-files.dock-slots");
  sharedEnv.store.set("echo-files.dock-slots", {
    ...twoSlots3,
    vA: { ...twoSlots3.vA, commands: [], command: null },
  });
  vA.syncViewer(sharedEnv.cx);
  assert.equal(sharedEnv.store.get("echo-files.native-error"), "Preview command queue is busy; try again in a moment.");
  await vB.close();
  assert.equal(
    sharedEnv.store.get("echo-files.native-error") ?? null,
    null,
    "2.7e: closing full B clears shared Busy when no full slots remain",
  );
  await vA.close();

  // N7: Native tree doc with copyRefused surfaces Copy Limit pill even when truncated=true
  const jsonFile = { path: "/repo/wide.json", root: "/repo", on: null };
  const hTree = await world({
    file: jsonFile,
    texts: { [jsonFile.path]: "[0,0]" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        v: { space: "s", tab: "t1", pane: "p1", file: jsonFile, preview: true, at: Date.now() },
      },
      "echo-files.dock-state": {
        docs: {
          v: {
            ready: true,
            format: "JSON",
            nodeCount: 250001,
            truncated: true,
            copyRefused: "Value exceeds copy limit (250,000 nodes / 16 MiB).",
          },
        },
      },
    },
  });
  hTree.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  hTree.view.syncViewer(hTree.cx);
  assert.match(strings(hTree.view.viewerLeadingMeta()), /Copy Limit/, "N7: toolbar renders Copy Limit pill even on truncated tree");
  await hTree.view.close();
});

test("Red-team & deep QA GPUI/viewer regressions (SEC-5, SEC-13, QA-8, QA-16, QA-20)", async () => {
  // SEC-5: Both native openFile and Legacy GPUI followLink confine links to file.root by default
  const docFile = { path: "/repo/docs/a.md", root: "/repo", on: null };
  const hSec5 = await world({
    file: docFile,
    texts: { "/repo/docs/a.md": "# A\n", "/repo/docs/b.md": "# B\n" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        v: { space: "s", tab: "t1", pane: "p1", file: docFile, preview: true, at: Date.now() },
      },
      "echo-files.dock-state": {
        pendingLinks: {
          v: { seq: 1, path: "/etc/hosts", anchor: "", sourceLogicalId: "local:/repo/docs/a.md", viewerEpoch: 1 },
        },
      },
    },
  });
  hSec5.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  hSec5.view.syncViewer(hSec5.cx);
  assert.equal(hSec5.env.store.get(VIEWER_KEY).v.file.path, "/repo/docs/a.md", "SEC-5: native openFile blocks /etc/hosts outside file.root");
  // Legacy GPUI followLink without explicit options also blocks out-of-root links and root directory itself
  hSec5.view.followLink("/etc/hosts", hSec5.cx, 0);
  hSec5.view.followLink("../../etc/passwd", hSec5.cx, 0);
  hSec5.view.followLink("..", hSec5.cx, 0);
  assert.equal(hSec5.env.store.get(VIEWER_KEY).v.file.path, "/repo/docs/a.md", "SEC-5: GPUI followLink blocks out-of-root links and allowedRoot itself");
  // F4: Native pending links with literal '#' and '%20' in filenames are NOT re-split or double-decoded
  hSec5.env.store.set("echo-files.dock-state", {
    pendingLinks: {
      v: { seq: 2, path: "/repo/docs/a#b.md", anchor: "", sourceLogicalId: "local:/repo/docs/a.md", viewerEpoch: 1 },
    },
  });
  hSec5.view.consumeNativePendingLink(hSec5.cx);
  assert.equal(hSec5.env.store.get(VIEWER_KEY).v.file.path, "/repo/docs/a#b.md", "F4: native link preserves literal '#' in filename");
  hSec5.view.goBack(hSec5.cx); // Cancel the pending request before the next source click.
  hSec5.env.store.set("echo-files.dock-state", {
    pendingLinks: {
      v: { seq: 3, path: "/repo/docs/a%20b.md", anchor: "", sourceLogicalId: "local:/repo/docs/a.md", viewerEpoch: 1 },
    },
  });
  hSec5.view.consumeNativePendingLink(hSec5.cx);
  assert.equal(hSec5.env.store.get(VIEWER_KEY).v.file.path, "/repo/docs/a%20b.md", "F4: native link does not double-decode '%20' in filename");
  // Now send an in-root native openFile link with anchor -> allowed
  hSec5.view.goBack(hSec5.cx); // Cancel the pending request before the next source click.
  hSec5.env.store.set("echo-files.dock-state", {
    pendingLinks: {
      v: { seq: 4, path: "/repo/docs/b.md", anchor: "caf%C3%A9", sourceLogicalId: "local:/repo/docs/a.md", viewerEpoch: 1 },
    },
  });
  hSec5.view.consumeNativePendingLink(hSec5.cx);
  assert.equal(hSec5.env.store.get(VIEWER_KEY).v.file.path, "/repo/docs/b.md", "SEC-5: in-root native openFile link is allowed");
  await hSec5.view.close();

  // QA-8 & R10: GPUI consumeLandingAnchor decodes percent-encoded Unicode anchors and avoids literal suffix collision (# café, # café-1, # café -> café-2)
  const uniFile = { path: "/repo/uni.md", root: "/repo", on: null };
  const uniMd = "# Intro\n\n```js\nconst a = 1;\n```\n\n# café\n\nFirst\n\n```js\nconst b = 2;\n```\n\n# café-1\n\nLiteral\n\n```js\nconst c = 3;\n```\n\n# café\n\nThird\n";
  const hUni = await world({
    file: uniFile,
    texts: { [uniFile.path]: uniMd },
    sharedInit: {
      [VIEWER_KEY]: {
        v: {
          space: "s", file: uniFile, preview: true, tab: null, at: Date.now(),
          landingAnchor: { path: uniFile.path, on: null, anchor: "caf%C3%A9-2" },
        },
      },
    },
  });
  await flush();
  const uniScrolled = [];
  if (hUni.view.mdScroll) {
    const orig = hUni.view.mdScroll.scroll_to_item?.bind(hUni.view.mdScroll);
    hUni.view.mdScroll.scroll_to_item = (idx) => { uniScrolled.push(idx); orig?.(idx); };
  }
  hUni.view.syncViewer(hUni.cx);
  assert.ok(uniScrolled.length > 0 && uniScrolled[0] >= 6, `R10: expected third café heading at café-2 part >= 6, got ${JSON.stringify(uniScrolled)}`);
  assert.match(hUni.view.mdReadingBlock?.text ?? "", /# café/, "R10: GPUI landed on third café heading (café-2)");
  assert.match(hUni.view.previewParts()[uniScrolled[0] + 1]?.text ?? "", /Third/, "R10: following chunk is Third section");
  await hUni.view.close();

  // SEC-13, R3 & QA-20: GPUI parseJsonLike resists escaped sentinel spoofing, copies 96-deep 185 KB JSON without double-charging bytes, surfaces Copy Limit on real overflow, & supports bare CR JSONL
  const spoofJson = { path: "/repo/spoof.json", root: "/repo", on: null };
  const hJson = await world({
    file: spoofJson,
    texts: { [spoofJson.path]: '{"wide":9007199254740993,"spoof":{"\\u005f_hn0__":"123, \\"injected\\": true"}}' },
  });
  await flush();
  hJson.view.syncViewer(hJson.cx);
  const rootNode = hJson.view.structuredTree?.root;
  assert.ok(rootNode, "SEC-13: GPUI structured tree parsed");
  const copyText = hJson.view.structuredTree.selectedText();
  assert.ok(copyText.length > 0, "R3: selectedText() returns non-empty JSON");
  assert.match(copyText, /9007199254740993/, "SEC-13: lossless wide integer preserved in GPUI selectedText()");
  const reparsed = JSON.parse(copyText);
  assert.equal(Object.prototype.hasOwnProperty.call(reparsed, "injected"), false, "SEC-13: escaped __hn0__ cannot inject top-level JSON keys");
  assert.equal(reparsed.spoof.__hn0__, '123, "injected": true', "SEC-13: escaped key preserved as literal string");
  await hJson.view.close();

  // R3: 96 nested arrays around 185,000-char string succeeds cleanly via selectedText()
  const deepJson = { path: "/repo/deep96.json", root: "/repo", on: null };
  const deepText = "[".repeat(96) + JSON.stringify("a".repeat(185000)) + "]".repeat(96);
  const hDeep = await world({
    file: deepJson,
    texts: { [deepJson.path]: deepText },
  });
  await flush();
  hDeep.view.syncViewer(hDeep.cx);
  const deepCopied = hDeep.view.structuredTree.selectedText();
  assert.ok(deepCopied.length > 200000, `R3: 96-level nested 185 KB JSON copies cleanly (got ${deepCopied.length} chars)`);
  // Real overflow (>16 MiB) sets explicit copyError instead of silent empty copy across BOTH Tree Copy Value AND viewer.copyPreview (F5)
  const hugeNode = { id: "n0", key: "root", kind: "array", rawValue: ["x".repeat(9 * 1024 * 1024), "y".repeat(9 * 1024 * 1024)], children: [] };
  hDeep.view.structuredTree.root = hugeNode;
  hDeep.view.structuredTree.nodeIndex.set("n0", hugeNode);
  hDeep.view.structuredTree.selectedId = "n0";
  hDeep.view.structuredTree.copySelectedValue(hDeep.cx);
  assert.match(hDeep.view.structuredTree.copyError || "", /limit/i, "R3: real >16 MiB copy overflow surfaces explicit copyError");
  hDeep.view.copiedAction = null;
  hDeep.view.copyPreview(hDeep.cx);
  assert.equal(hDeep.view.copiedAction, "Copy Limit", "F5: viewer.copyPreview surfaces Copy Limit on >16 MiB overflow");
  // F5: Multibyte UTF-8 (>16 MiB UTF-8 bytes even when <16M UTF-16 code units) and standalone 17M-char string leaf also hit Copy Limit
  const utf8Huge = { id: "n0", key: "root", kind: "array", rawValue: ["漢".repeat(6 * 1024 * 1024)], children: [] };
  hDeep.view.structuredTree.root = utf8Huge;
  hDeep.view.structuredTree.nodeIndex.set("n0", utf8Huge);
  hDeep.view.structuredTree.copySelectedValue(hDeep.cx);
  assert.match(hDeep.view.structuredTree.copyError || "", /limit/i, "F5: 18 MiB UTF-8 multibyte array hits Copy Limit");
  const leafHuge = { id: "n0", key: "root", kind: "string", rawValue: "a".repeat(17 * 1024 * 1024), children: [] };
  hDeep.view.structuredTree.root = leafHuge;
  hDeep.view.structuredTree.nodeIndex.set("n0", leafHuge);
  hDeep.view.structuredTree.copySelectedValue(hDeep.cx);
  assert.match(hDeep.view.structuredTree.copyError || "", /limit/i, "F5: standalone 17M-char string leaf hits Copy Limit");

  // F5 Round-3: Selected non-root child exceeding 16 MiB UTF-8 shows Copy Limit in BOTH general and selectionOnly copyPreview
  const childHuge = { id: "n1", key: "big", kind: "string", rawValue: "漢".repeat(6 * 1024 * 1024), children: [] };
  const parentObj = { id: "n0", key: "root", kind: "object", rawValue: {}, children: [childHuge] };
  hDeep.view.structuredTree.root = parentObj;
  hDeep.view.structuredTree.nodeIndex.set("n0", parentObj);
  hDeep.view.structuredTree.nodeIndex.set("n1", childHuge);
  hDeep.view.structuredTree.selectedId = "n1";
  const clipBeforeChild = hDeep.env.clipboard?.length ?? 0;
  hDeep.view.copiedAction = null;
  hDeep.view.copyPreview(hDeep.cx);
  assert.equal(hDeep.view.copiedAction, "Copy Limit", "F5: selected non-root child surfaces Copy Limit in general copyPreview");
  hDeep.view.copiedAction = null;
  hDeep.view.copyPreview(hDeep.cx, { selectionOnly: true });
  assert.equal(hDeep.view.copiedAction, "Copy Limit", "F5: selected non-root child surfaces Copy Limit in selectionOnly copyPreview");
  assert.equal(hDeep.env.clipboard?.length ?? 0, clipBeforeChild, "F5: oversized child writes nothing to clipboard");

  // G4 & H5: Empty JSON string "" never sets Copied, AND clears stale Copy Value feedback from a prior non-empty selection
  const emptyJsonFile = { path: "/repo/empty.json", root: "/repo", on: null };
  const hEmpty = await world({ file: emptyJsonFile, texts: { [emptyJsonFile.path]: '["abc",""]' } });
  await flush();
  hEmpty.view.syncViewer(hEmpty.cx);
  let emptyClipWrites = 0;
  hEmpty.cx.write_to_clipboard = () => { emptyClipWrites++; };
  const [cFirst, cSecond] = hEmpty.view.structuredTree.root.children;
  hEmpty.view.structuredTree.selectedId = cFirst.id;
  hEmpty.view.copyPreview(hEmpty.cx);
  assert.equal(emptyClipWrites, 1);
  assert.equal(hEmpty.view.structuredTree.copiedKind, "value", "H5: non-empty child sets tree copiedKind");
  hEmpty.view.structuredTree.selectedId = cSecond.id;
  hEmpty.view.copyPreview(hEmpty.cx);
  assert.equal(emptyClipWrites, 1, "G4/H5: empty JSON string writes nothing to clipboard");
  assert.equal(hEmpty.view.copiedAction, null, "G4: empty JSON string does not claim Copied");
  assert.equal(hEmpty.view.structuredTree.copiedKind, null, "H5: empty child clears stale tree Copied label");
  await hEmpty.view.close();

  // G1/NEW-6 & SEC-5: Legacy GPUI local followLink verifies realpath via imported exec, reads valid sibling,
  // clears fromLink on openFile/openBeside/goBack, and fails closed for ALL escaping symlinks & exec errors.
  const linkStart = { path: "/repo/docs/a.md", root: "/repo", on: null };
  const linkTarget = "/repo/docs/next.md";
  const hLink = await world({
    file: linkStart,
    texts: { [linkStart.path]: "[next](next.md)", [linkTarget]: "# café\n", "/repo/docs/direct.md": "# direct\n" },
    sharedInit: {
      "echo-files.native-preview": false,
      [VIEWER_KEY]: { v: { space: "s", tab: "t1", pane: "p1", file: linkStart, preview: true, companion: true, at: Date.now() } },
    },
  });
  hLink.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  let realpathCalls = 0;
  let realpathOverride = null;
  const baseExec = hLink.env.exec;
  hLink.env.exec = (bin, args = [], opts = {}) => {
    if (bin === "/usr/bin/python3" && args[0] === "-c" && String(args[1]).includes("os.path.realpath")) {
      realpathCalls++;
      if (realpathOverride) return realpathOverride(args);
      return Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
    }
    return baseExec(bin, args, opts);
  };
  hLink.view.syncViewer(hLink.cx);
  await flush();
  hLink.view.followLink("next.md", hLink.cx, 0);
  hLink.view.syncViewer(hLink.cx);
  await flush();
  await flush();
  assert.ok(realpathCalls >= 1, "G1/NEW-6: Legacy GPUI followLink invokes realpath check via imported exec");
  assert.equal(hLink.view.problem, null, "G1/NEW-6: valid local link loads without error in Legacy GPUI");
  assert.equal(hLink.view.text, "# café\n", "G1/NEW-6: valid local link displays destination text");

  // Sticky fromLink cleared by goBack and openFile
  hLink.view.goBack(hLink.cx);
  assert.equal(hLink.env.store.get(VIEWER_KEY).v.fromLink, false, "NEW-6: goBack clears fromLink");
  hLink.view.syncViewer(hLink.cx);
  await flush();
  hLink.view.followLink("next.md", hLink.cx, 0);
  assert.equal(hLink.env.store.get(VIEWER_KEY).v.fromLink, true);
  hLink.view.openBeside({ path: "/repo/docs/direct.md", root: "/repo", on: null }, { tab: "t1", space: "s" }, hLink.cx);
  assert.equal(hLink.env.store.get(VIEWER_KEY).v.fromLink, false, "NEW-6: openBeside clears fromLink");

  // SEC-5: Escaping symlinks across non-text types (png, ipynb, pdf, zip, plist) AND exec failures / newline targets fail closed
  let blockedReaderCalls = 0;
  hLink.view.readImage = () => { blockedReaderCalls++; };
  hLink.view.readNotebook = () => { blockedReaderCalls++; };
  hLink.view.readRichFile = () => { blockedReaderCalls++; };
  hLink.view.readStructuredPython = () => { blockedReaderCalls++; };
  for (const [label, fname, mockRes] of [
    ["escaping png", "esc.png", { code: 0, stdout: "/etc/hosts\0/repo" }],
    ["escaping ipynb", "esc.ipynb", { code: 0, stdout: "/etc/hosts\0/repo" }],
    ["escaping zip", "esc.zip", { code: 0, stdout: "/etc/hosts\0/repo" }],
    ["escaping plist", "esc.plist", { code: 0, stdout: "/etc/hosts\0/repo" }],
    ["newline target", "nl.txt", { code: 0, stdout: "/outside/secret\nfile.txt\0/repo" }],
    ["exec failure", "fail.md", { code: 1, stdout: "" }],
  ]) {
    realpathOverride = () => Promise.resolve(mockRes);
    hLink.view.setViewer("v", { file: { path: `/repo/docs/${fname}`, root: "/repo", on: null }, fromLink: true });
    hLink.view.syncViewer(hLink.cx);
    await flush();
    await flush();
    assert.ok(hLink.view.problem, `SEC-5: ${label} fails closed with visible problem`);
    assert.ok(hLink.view.linkBlocked, `H3: ${label} sets dedicated linkBlocked notice`);
  }
  assert.equal(blockedReaderCalls, 0, "SEC-5: zero non-text readers invoked on blocked symlinks");

  // H2 & H3: Blocked notebook and media render linkBlocked notice (never "Loading…"), hide Source button, and block direct follow-up calls
  for (const [label, fname] of [["blocked notebook", "blk.ipynb"], ["blocked media", "blk.mp4"]]) {
    realpathOverride = () => Promise.resolve({ code: 0, stdout: "/etc/hosts\0/repo" });
    hLink.view.setViewer("v", { file: { path: `/repo/docs/${fname}`, root: "/repo", on: null }, fromLink: true });
    hLink.view.syncViewer(hLink.cx);
    await flush();
    await flush();
    const tree = hLink.view.render(hLink.cx);
    const txt = strings(tree);
    assert.match(txt, /outside the workspace root/i, `H3: ${label} renders linkBlocked notice instead of Loading…`);
    assert.doesNotMatch(txt, /Loading media/i, `H3: ${label} does not get stuck on Loading media…`);
    assert.equal(findById(tree, "viewer-view-source"), null, `H2: ${label} hides Source button while blocked`);
    hLink.view.setNotebookView?.("source", hLink.cx);
    hLink.view.readNotebookSource?.(hLink.cx, true);
    assert.equal(hLink.view.notebookSourceText, null, `H2: ${label} ignores direct setNotebookView/readNotebookSource while unverified`);
  }

  // H4: Transient verification failure on valid PDF does NOT poison pdf.error, and recovers cleanly on Retry AND on openInNewTab
  let pdfRefreshCalls = 0;
  realpathOverride = () => Promise.resolve({ code: 1, stdout: "" });
  hLink.view.setViewer("v", { file: { path: "/repo/docs/ok.pdf", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  if (hLink.view.pdf) hLink.view.pdf.refresh = () => { pdfRefreshCalls++; };
  await flush();
  await flush();
  assert.ok(hLink.view.linkBlocked, "H4: transient verifier failure blocks PDF initially");
  assert.equal(hLink.view.pdf?.error ?? null, null, "H4: transient verifier failure does not stick on pdf.error");
  assert.equal(pdfRefreshCalls, 0, "H4: unverified PDF does not call pdf.refresh");
  // Now verifier succeeds -> clicking viewer-link-retry verifies and dispatches pdf.refresh exactly once
  realpathOverride = (args) => Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
  const retryBtn = findById(hLink.view.render(hLink.cx), "viewer-link-retry");
  assert.ok(retryBtn, "H4: blocked notice exposes viewer-link-retry");
  click(retryBtn, hLink.cx);
  await flush();
  await flush();
  assert.equal(hLink.view.linkBlocked, null, "H4: successful retry clears linkBlocked");
  assert.equal(pdfRefreshCalls, 1, "H4: successful retry dispatches pdf.refresh once");

  // R5-1a: Held Retry promise on blocked PDF -> ordinary reuse (fromLink=false) discards late failure AND late success without double refresh
  let holdResolve = null;
  realpathOverride = () => Promise.resolve({ code: 1, stdout: "" });
  hLink.view.setViewer("v", { file: { path: "/repo/docs/ok2.pdf", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  let pdf2RefreshCalls = 0;
  if (hLink.view.pdf) hLink.view.pdf.refresh = () => { pdf2RefreshCalls++; };
  await flush();
  await flush();
  assert.ok(hLink.view.linkBlocked, "R5-1: initial blocked PDF");
  realpathOverride = () => new Promise((r) => { holdResolve = r; });
  click(findById(hLink.view.render(hLink.cx), "viewer-link-retry"), hLink.cx);
  assert.equal(typeof holdResolve, "function", "R5-1: held Retry verification promise");
  // Ordinary reuse clears fromLink while Retry verification is still pending
  hLink.view.setViewer("v", { file: { path: "/repo/docs/ok2.pdf", root: "/repo", on: null }, fromLink: false });
  // Late failure resolves BEFORE syncViewer -> discarded (no stale linkBlocked)
  holdResolve({ code: 1, stdout: "" });
  await flush();
  await flush();
  assert.equal(hLink.view.linkBlocked, null, "R5-1: late failure after ordinary reuse does not restore linkBlocked");
  assert.equal(pdf2RefreshCalls, 0, "R5-1: late failure does not dispatch pdf.refresh");
  hLink.view.syncViewer(hLink.cx);
  await flush();
  assert.equal(pdf2RefreshCalls, 1, "R5-1: ordinary sync dispatches pdf.refresh exactly once");
  // Now test late SUCCESS resolving after ordinary reuse -> still only 1 refresh total
  realpathOverride = () => Promise.resolve({ code: 1, stdout: "" });
  hLink.view.setViewer("v", { file: { path: "/repo/docs/ok3.pdf", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  let pdf3RefreshCalls = 0;
  if (hLink.view.pdf) hLink.view.pdf.refresh = () => { pdf3RefreshCalls++; };
  await flush();
  await flush();
  holdResolve = null;
  realpathOverride = () => new Promise((r) => { holdResolve = r; });
  click(findById(hLink.view.render(hLink.cx), "viewer-link-retry"), hLink.cx);
  hLink.view.setViewer("v", { file: { path: "/repo/docs/ok3.pdf", root: "/repo", on: null }, fromLink: false });
  holdResolve({ code: 0, stdout: "/repo/docs/ok3.pdf\0/repo" });
  await flush();
  await flush();
  assert.equal(pdf3RefreshCalls, 0, "R5-1: late success after ordinary reuse discarded before sync");
  hLink.view.syncViewer(hLink.cx);
  await flush();
  assert.equal(pdf3RefreshCalls, 1, "R5-1: ordinary sync dispatches pdf.refresh once (no double refresh)");

  // R5-1b: Already-loaded ordinary Markdown reopened on same file with fromLink=true verifies immediately on syncViewer
  realpathOverride = (args) => Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
  hLink.view.setViewer("v", { file: { path: "/repo/docs/next.md", root: "/repo", on: null }, fromLink: false });
  hLink.view.syncViewer(hLink.cx);
  await flush();
  assert.equal(hLink.view.text, "# café\n", "R5-1b: ordinary Markdown loaded");
  const callsBeforeRelink = realpathCalls;
  hLink.view.setViewer("v", { file: { path: "/repo/docs/next.md", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  await flush();
  await flush();
  assert.ok(realpathCalls > callsBeforeRelink, "R5-1b: same-file relink triggers verification immediately on syncViewer");
  assert.equal(hLink.view.text, "# café\n", "R5-1b: verified relink restores destination Markdown");

  // SEC-5 toolbar: Blocked escaping HTML symlink hides Open in Browser / Open in / Copy / Find and refuses direct openInBrowser()
  realpathOverride = () => Promise.resolve({ code: 0, stdout: "/etc/hosts\0/repo" });
  hLink.view.setViewer("v", { file: { path: "/repo/docs/esc.html", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  await flush();
  await flush();
  const escHtmlTree = hLink.view.render(hLink.cx);
  assert.equal(findById(escHtmlTree, "viewer-open-browser"), null, "SEC-5: blocked HTML hides viewer-open-browser");
  assert.equal(findById(escHtmlTree, "viewer-open-in"), null, "SEC-5: blocked HTML hides viewer-open-in");
  assert.equal(findById(escHtmlTree, "viewer-copy"), null, "SEC-5: blocked HTML hides viewer-copy");
  assert.equal(hLink.view.browserOpenRequest?.(), null, "SEC-5: browserOpenRequest returns null while blocked");
  hLink.view.openInBrowser?.();
  assert.equal(hLink.env.store.get("echo-browser.open-request") ?? null, null, "SEC-5: direct openInBrowser dispatches zero requests while blocked");
  // Blocked Markdown also hides inert Preview | Code toggle
  hLink.view.setViewer("v", { file: { path: "/repo/docs/esc.md", root: "/repo", on: null }, fromLink: true });
  hLink.view.syncViewer(hLink.cx);
  await flush();
  await flush();
  assert.equal(findById(hLink.view.render(hLink.cx), "viewer-view"), null, "SEC-5: blocked Markdown hides Preview | Code toggle");

  // R5-2: General Copy ("Copied" or "Copy Limit") followed by empty Tree Copy Value clears viewer.copiedAction too
  const r52File = { path: "/repo/arr.json", root: "/repo", on: null };
  const hR52 = await world({
    file: r52File,
    texts: { [r52File.path]: '["abc",""]' },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": false,
      [VIEWER_KEY]: { v: { space: "s", tab: null, file: r52File, preview: true, at: Date.now() } },
    },
  });
  await flush();
  hR52.view.syncViewer(hR52.cx);
  const treeChildren = hR52.view.structuredTree.root.children;
  hR52.view.structuredTree.selectedId = treeChildren[0].id;
  const writesBefore = (hR52.env.clipboard ?? []).length;
  hR52.view.copyPreview(hR52.cx);
  assert.equal(hR52.view.copiedAction, "Copied", "R5-2: General Copy sets viewer copiedAction");
  assert.equal((hR52.env.clipboard ?? []).length, writesBefore + 1);
  // Select empty string child and trigger Tree's Copy Value directly -> clears BOTH tree and viewer feedback
  hR52.view.structuredTree.selectedId = treeChildren[1].id;
  assert.equal(hR52.view.structuredTree.copySelectedValue(hR52.cx), "empty");
  assert.equal(hR52.view.structuredTree.copiedKind, null, "R5-2: Tree clears copiedKind");
  assert.equal(hR52.view.copiedAction, null, "R5-2: Empty Tree Copy Value also clears viewer copiedAction");
  assert.equal((hR52.env.clipboard ?? []).length, writesBefore + 1, "R5-2: Empty copy writes nothing to clipboard");
  // Same when viewer had "Copy Limit"
  hR52.view.copiedAction = "Copy Limit";
  assert.equal(hR52.view.structuredTree.copySelectedValue(hR52.cx), "empty");
  assert.equal(hR52.view.copiedAction, null, "R5-2: Empty Tree Copy Value also clears viewer Copy Limit");
  await hR52.view.close();

  // R6-2: Retry AND ordinary same-file recovery with IDENTICAL unchanged text renders cleanly in HTML and Markdown Code mode (no null fileLines crash)
  const htmlPath = "/repo/docs/same.html";
  const mdCodePath = "/repo/docs/same.md";
  hLink.env.texts[htmlPath] = "<div>hello</div>\n";
  hLink.env.texts[mdCodePath] = "# heading\nbody\n";
  for (const [label, p, isMd] of [["HTML", htmlPath, false], ["Markdown Code", mdCodePath, true]]) {
    realpathOverride = (args) => Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
    hLink.view.setViewer("v", { file: { path: p, root: "/repo", on: null }, fromLink: false, preview: !isMd });
    hLink.view.gutterOn = true;
    hLink.view.syncViewer(hLink.cx);
    await flush();
    // Prime lines / linesOf cache with an initial render
    assert.ok(hLink.view.render(hLink.cx), `R6-2: initial ${label} render succeeds`);
    // Reopen same path with fromLink=true and failing verification
    realpathOverride = () => Promise.resolve({ code: 1, stdout: "" });
    hLink.view.setViewer("v", { file: { path: p, root: "/repo", on: null }, fromLink: true, preview: !isMd });
    hLink.view.syncViewer(hLink.cx);
    await flush();
    await flush();
    assert.ok(hLink.view.linkBlocked, `R6-2: ${label} blocked on verification failure`);
    // Restore verification for unchanged text and click Retry -> 3 full renders must not throw
    realpathOverride = (args) => Promise.resolve({ code: 0, stdout: `${args[2]}\0${args[3]}` });
    click(findById(hLink.view.render(hLink.cx), "viewer-link-retry"), hLink.cx);
    await flush();
    await flush();
    assert.equal(hLink.view.linkBlocked, null, `R6-2: ${label} recovered after Retry`);
    for (let k = 0; k < 3; k++) {
      assert.ok(hLink.view.render(hLink.cx), `R6-2: ${label} post-Retry render #${k + 1} succeeds with unchanged text`);
    }
    // Also verify ordinary same-file reopen after failure renders cleanly
    realpathOverride = () => Promise.resolve({ code: 1, stdout: "" });
    hLink.view.setViewer("v", { file: { path: p, root: "/repo", on: null }, fromLink: true, preview: !isMd });
    hLink.view.syncViewer(hLink.cx);
    await flush();
    await flush();
    hLink.view.setViewer("v", { file: { path: p, root: "/repo", on: null }, fromLink: false, preview: !isMd });
    hLink.view.syncViewer(hLink.cx);
    await flush();
    for (let k = 0; k < 3; k++) {
      assert.ok(hLink.view.render(hLink.cx), `R6-2: ${label} post-ordinary-recovery render #${k + 1} succeeds`);
    }
  }

  // R6-1: Native preview linked Markdown & PDF stabilize docVersion across 5 visible ticks and retain Find + Open In
  const origWinR6 = globalThis.window;
  globalThis.window = { bounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), viewport_size: () => ({ width: 1200, height: 800 }) };
  try {
    for (const target of ["/repo/docs/next.md", "/repo/docs/valid.pdf"]) {
      const startMd = { path: "/repo/docs/a.md", root: "/repo", on: null };
      const hNat = await world({
        file: startMd,
        sharedInit: {
          layout: "echo",
          "echo-files.native-preview": true,
          [VIEWER_KEY]: { v: { space: "s", tab: null, file: startMd, preview: true, at: Date.now() } },
        },
      });
      await flush();
      hNat.env.store.set("echo-files.dock-state", {
        pendingLinks: {
          v: { seq: 10, path: target, anchor: "", sourceLogicalId: "local:/repo/docs/a.md", viewerEpoch: 1 },
        },
      });
      hNat.view.consumeNativePendingLink(hNat.cx);
      hNat.view.syncViewer(hNat.cx);
      await flush();
      await flush();
      const versions = [];
      for (let tick = 0; tick < 5; tick++) {
        hNat.view.syncViewer(hNat.cx);
        const tree = hNat.view.render(hNat.cx);
        await flush();
        const slot = (hNat.env.store.get("echo-files.dock-slots") || {})[hNat.view.nativeSlotId()];
        versions.push(slot?.docVersion ?? null);
        assert.ok(findById(tree, "viewer-open-in"), `R6-1: ${target} keeps Open In on tick ${tick}`);
        assert.ok(findById(tree, `viewer-find-popup-${hNat.view.viewerId}`), `R6-1: ${target} keeps Find on tick ${tick}`);
      }
      assert.ok(versions[0] !== null, `R6-1: ${target} published dock slot`);
      assert.equal(new Set(versions).size, 1, `R6-1: ${target} docVersion stays stable across 5 ticks, got ${JSON.stringify(versions)}`);
      await hNat.view.close();
    }

    // R7-2: Blocked native links hide ALL inert native document controls (Markdown Copy, PDF Pages/Nav/Zoom, HTML Wrap/Copy)
    for (const [label, target, hiddenIds] of [
      ["blocked native md", "/repo/docs/esc.md", ["viewer-native-md-copy", "viewer-open-in", "viewer-find-popup-v"]],
      ["blocked native pdf", "/repo/docs/esc.pdf", ["viewer-native-pdf-pages", "viewer-native-pdf-prev", "viewer-native-pdf-zin", "viewer-open-in", "viewer-find-popup-v"]],
      ["blocked native html", "/repo/docs/esc.html", ["viewer-native-code-wrap", "viewer-native-code-copy", "viewer-open-browser", "viewer-open-in", "viewer-find-popup-v"]],
    ]) {
      const startF = { path: "/repo/docs/a.md", root: "/repo", on: null };
      const f = { path: target, root: "/repo", on: null };
      const hBlk = await world({
        file: startF,
        sharedInit: {
          layout: "echo",
          "echo-files.native-preview": true,
          [VIEWER_KEY]: { v: { space: "s", tab: null, file: startF, preview: true, fromLink: false, at: Date.now() } },
        },
      });
      await flush();
      const origExecBlk = hBlk.env.exec;
      hBlk.env.exec = (bin, args = [], opts = {}) => {
        if (bin === "/usr/bin/python3" && args[0] === "-c" && String(args[1]).includes("os.path.realpath")) {
          return Promise.resolve({ code: 0, stdout: "/etc/hosts\0/repo" });
        }
        return origExecBlk(bin, args, opts);
      };
      hBlk.view.setViewer("v", { file: f, fromLink: true });
      hBlk.view.syncViewer(hBlk.cx);
      await flush();
      await flush();
      const tree = hBlk.view.render(hBlk.cx);
      assert.ok(findById(tree, "viewer-link-blocked"), `R7-2: ${label} renders linkBlocked notice`);
      for (const id of hiddenIds) {
        assert.equal(findById(tree, id), null, `R7-2: ${label} hides inert control ${id}`);
      }
      assert.equal(hBlk.view.sendNativeCommand("web.copyAll", undefined, hBlk.cx).queued, false, `R7-2: ${label} refuses sendNativeCommand`);
      await hBlk.view.close();
    }

    // R7-1: Delayed dock layout publication cannot restore a blocked slot, and delayed forgetDockSlot cannot erase a recovered slot
    {
      const f = { path: "/repo/docs/race.md", root: "/repo", on: null };
      let rpOk = true;
      const hRace = await world({
        file: f,
        sharedInit: {
          layout: "echo",
          "echo-files.native-preview": true,
          [VIEWER_KEY]: { v: { space: "s", tab: null, file: f, preview: true, fromLink: true, at: Date.now() } },
        },
      });
      const origExecRace = hRace.env.exec;
      hRace.env.exec = (bin, args = [], opts = {}) => {
        if (bin === "/usr/bin/python3" && args[0] === "-c" && String(args[1]).includes("os.path.realpath")) {
          return Promise.resolve(rpOk ? { code: 0, stdout: `${args[2]}\0${args[3]}` } : { code: 0, stdout: "/etc/hosts\0/repo" });
        }
        return origExecRace(bin, args, opts);
      };
      hRace.view.syncViewer(hRace.cx);
      await flush();
      await flush();
      const dockedTree = hRace.view.render(hRace.cx);
      await flush();
      const slotId = hRace.view.nativeSlotId();
      assert.ok((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], "R7-1: initial valid linked file docks");
      // Ordering 1: Hold on_size_change spawned callback -> fail next verification poll -> render blocked -> release held callback
      const slotEl = findAll(dockedTree, (el) => typeof el?.elementId === "string" && el.elementId.startsWith("preview-dock-slot:"))[0];
      assert.ok(slotEl?.handlers?.on_size_change, "R7-1: dock slot element has on_size_change");
      const heldSpawns = [];
      const origSpawn = hRace.cx.spawn;
      hRace.cx.spawn = (body) => { heldSpawns.push(body); return { cancel() {}, is_done() { return false; } }; };
      slotEl.handlers.on_size_change({ width: 850, height: 600 }, hRace.cx);
      hRace.cx.spawn = origSpawn;
      assert.equal(heldSpawns.length, 1, "R7-1: captured held on_size_change callback");
      rpOk = false;
      hRace.view.readFile(hRace.cx, { poll: true });
      await flush();
      await flush();
      hRace.view.render(hRace.cx);
      await flush();
      assert.equal((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], undefined, "R7-1: blocked render removes dock slot");
      // Release delayed layout callback -> must NOT restore blocked slot
      await heldSpawns[0](hRace.cx);
      await flush();
      for (let t = 0; t < 3; t++) {
        hRace.view.syncViewer(hRace.cx);
        hRace.view.render(hRace.cx);
        await flush();
      }
      assert.equal((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], undefined, "R7-1 Ordering 1: delayed on_size_change cannot restore blocked slot");

      // Ordering 2a: failClosed removes dock slot immediately on failure, and Retry recovers cleanly
      rpOk = true;
      click(findById(hRace.view.render(hRace.cx), "viewer-link-retry"), hRace.cx);
      await flush();
      await flush();
      hRace.view.render(hRace.cx);
      await flush();
      assert.ok((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], "R7-1: re-docked before Ordering 2a");
      rpOk = false;
      hRace.view.readFile(hRace.cx, { poll: true });
      await flush();
      await flush();
      assert.equal((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], undefined, "R7-1 Ordering 2a: failClosed clears dock slot immediately before render");

      // Ordering 2b: Delayed forgetDockSlot from a !dockActive render cannot erase a recovered slot
      rpOk = true;
      click(findById(hRace.view.render(hRace.cx), "viewer-link-retry"), hRace.cx);
      await flush();
      await flush();
      hRace.view.render(hRace.cx);
      await flush();
      assert.ok((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], "R7-1: re-docked before Ordering 2b");
      // Force !dockActive while slot is still registered (simulating pending re-verification transition) and hold spawned forgetDockSlot
      hRace.view.verifiedLinkGen = -1;
      const heldForgets = [];
      hRace.cx.spawn = (body) => { heldForgets.push(body); return { cancel() {}, is_done() { return false; } }; };
      hRace.view.render(hRace.cx);
      hRace.cx.spawn = origSpawn;
      assert.ok(heldForgets.length >= 1, "R7-1 Ordering 2b: captured held forgetDockSlot callback");
      hRace.view.readFile(hRace.cx);
      await flush();
      await flush();
      hRace.view.render(hRace.cx);
      await flush();
      assert.ok((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], "R7-1 Ordering 2b: recovered slot published");
      // Release delayed forgetDockSlot -> must NOT erase recovered slot
      for (const fn of heldForgets) await fn(hRace.cx);
      await flush();
      for (let t = 0; t < 3; t++) {
        hRace.view.syncViewer(hRace.cx);
        hRace.view.render(hRace.cx);
        await flush();
      }
      assert.ok((hRace.env.store.get("echo-files.dock-slots") || {})[slotId], "R7-1 Ordering 2b: delayed forgetDockSlot cannot erase recovered slot");

      // Ordering 3: Herdr render-snapshot invariance — discarding JS fields mutated synchronously inside render() must still publish the dock slot
      const hSnap = await world({
        file: { path: "/repo/docs/snap.md", root: "/repo", on: null },
        sharedInit: {
          layout: "echo",
          "echo-files.native-preview": true,
          [VIEWER_KEY]: { v: { space: "s", tab: null, file: { path: "/repo/docs/snap.md", root: "/repo", on: null }, preview: true, fromLink: false, at: Date.now() } },
        },
      });
      await flush();
      const snapBefore = {
        _dockEpoch: hSnap.view._dockEpoch,
        _hadNativeDockSlot: hSnap.view._hadNativeDockSlot,
        _lastDockMetaKey: hSnap.view._lastDockMetaKey,
      };
      const queuedRenderSpawns = [];
      const origSnapSpawn = hSnap.cx.spawn;
      hSnap.cx.spawn = (body) => { queuedRenderSpawns.push(body); return { cancel() {}, is_done() { return false; } }; };
      hSnap.view.render(hSnap.cx);
      hSnap.cx.spawn = origSnapSpawn;
      // Simulate Herdr discarding synchronous JS mutations written during render()
      hSnap.view._dockEpoch = snapBefore._dockEpoch;
      hSnap.view._hadNativeDockSlot = snapBefore._hadNativeDockSlot;
      hSnap.view._lastDockMetaKey = snapBefore._lastDockMetaKey;
      for (const fn of queuedRenderSpawns) await fn(hSnap.cx);
      await flush();
      assert.ok((hSnap.env.store.get("echo-files.dock-slots") || {})[hSnap.view.nativeSlotId()], "R7-1 Ordering 3: Herdr render-snapshot discard still publishes dock slot");
      await hSnap.view.close();
      await hRace.view.close();
    }
  } finally {
    globalThis.window = origWinR6;
  }

  await hLink.view.close();
  await hDeep.view.close();

  const crJsonl = { path: "/repo/cr.jsonl", root: "/repo", on: null };
  const hCr = await world({
    file: crJsonl,
    texts: { [crJsonl.path]: '{"x":1}\r{"x":2}\r' },
  });
  await flush();
  hCr.view.syncViewer(hCr.cx);
  assert.equal(hCr.view.structuredTree?.root?.children?.length, 2, "QA-20: GPUI JSONL parses bare CR-separated records");
  await hCr.view.close();

  // QA-16: Switching from Native to Legacy GPUI cancels/resets in-flight remoteStage and ignores late completion
  const remoteFile = { path: "/srv/doc.md", root: "/srv", on: "remote-box" };
  let resolveRemoteStage;
  const hStage = await world({
    file: remoteFile,
    texts: { [remoteFile.path]: "# Remote\n" },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: {
        v: { space: "s", tab: "t1", pane: "p1", file: remoteFile, preview: true, at: Date.now() },
      },
    },
  });
  hStage.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  let resetCalls = 0;
  hStage.view.remoteStage = {
    reset() { resetCalls++; },
    sync() { return new Promise((r) => { resolveRemoteStage = r; }); },
    close() { return Promise.resolve(); },
  };
  hStage.view.syncViewer(hStage.cx);
  assert.equal(typeof resolveRemoteStage, "function", "QA-16: remote stage sync started while native");
  // R1/NEW-1: Remote viewer slot carries local staging dir as fileRoot and remote project root as logicalRoot
  const origWinR1 = globalThis.window;
  globalThis.window = { bounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), viewport_size: () => ({ width: 1200, height: 800 }) };
  try {
    hStage.view.remoteStage.dirPath = "/tmp/cache/remote-stage-r1";
    hStage.view.remoteStage.stagedPath = "/tmp/cache/remote-stage-r1/doc.md";
    hStage.view.remoteStage.version = "v1";
    hStage.view.remoteStage.stagedKey = JSON.stringify([remoteFile.on, remoteFile.root, remoteFile.path, "markdown"]);
    resolveRemoteStage({ changed: true });
    await flush();
    hStage.view.render(hStage.cx);
    await flush();
    const dockSlots = hStage.env.store.get("echo-files.dock-slots") || {};
    const remSlot = dockSlots[hStage.view.nativeSlotId()];
    assert.equal(remSlot?.fileRoot, "/tmp/cache/remote-stage-r1", "R1: remote fileRoot remains local staging dir for local assets");
    assert.equal(remSlot?.logicalRoot, "/srv", "R1: remote logicalRoot carries remote project root for link confinement");
    assert.equal(remSlot?.logicalPath, "/srv/doc.md", "R1: remote logicalPath carries remote document path");
  } finally {
    globalThis.window = origWinR1;
  }
  hStage.view.syncRemoteNativeStage(hStage.cx, "markdown");
  const revBeforeSwitch = hStage.view.nativeDocRev;
  hStage.view.setNativeFallback(true, hStage.cx);
  assert.ok(resetCalls >= 1, "QA-16: leaving native mode resets remoteStage immediately");
  const revAfterSwitch = hStage.view.nativeDocRev;
  assert.ok(revAfterSwitch > revBeforeSwitch);
  // Late remote stage completion arrives while viewer is now on Legacy GPUI -> must be ignored
  resolveRemoteStage({ changed: true, localPath: "/tmp/staged.md" });
  await flush();
  assert.equal(hStage.view.nativeDocRev, revAfterSwitch, "QA-16: late remote stage completion ignored in Legacy GPUI mode");
  await hStage.view.close();
});

test("Select exact-fit 300 px menu skips scrollbar gutter and viewer Back button activates via keyboard", async () => {
  const { view, cx } = await world({ props: { mode: "sidebar" } });
  await flush();
  // 8 * 30 + 42 + 8 * 1 + 2 * 5 = 300 px exact fit
  const exactChoices = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `opt-${i}`, label: `Option ${i}` })),
    { id: "det", label: "Detail Row", detail: "Subtext" },
  ];
  const renderMenu = choices => {
    const popup = view.chooser({
      id: "fit-select", label: "Pick", choices, value: "opt-0",
      triggerFocus: view.folderTriggerFocus, onChoose: () => {},
    });
    popup.handlers.on_open_change(true, cx);
    return findById(view.chooser({
      id: "fit-select", label: "Pick", choices, value: "opt-0",
      triggerFocus: view.folderTriggerFocus, onChoose: () => {},
    }).styles.content[0], "fit-select-menu");
  };
  const exact = renderMenu(exactChoices);
  const exactList = findById(exact, "fit-select-menu-list");
  assert.deepEqual(exact.styles.h, [300]);
  assert.equal(exactList.styles.overflow_y_scroll, undefined, "exact 300 px menu does not scroll");
  assert.deepEqual(exactList.styles.px, [5], "exact 300 px menu uses symmetric horizontal inset");
  assert.equal(exactList.styles.pr, undefined, "exact 300 px menu reserves no right-only gutter");
  assert.deepEqual([findById(exact, "fit-select-highlight").styles.left, findById(exact, "fit-select-highlight").styles.right], [[5], [5]]);

  const overflow = renderMenu([...exactChoices, { id: "extra", label: "Overflow" }]);
  const overList = findById(overflow, "fit-select-menu-list");
  assert.deepEqual(overList.styles.overflow_y_scroll, []);
  assert.deepEqual(overList.styles.px, [5]);
  assert.equal(overList.styles.pr, undefined);
  assert.deepEqual([findById(overflow, "fit-select-highlight").styles.left, findById(overflow, "fit-select-highlight").styles.right], [[5], [5]]);
  await view.close();

  const viewerWorld = await world({ props: { mode: "viewer", viewer: "vb", file: { path: "/repo/a.md", root: "/repo", on: null } } });
  await flush();
  const vv = viewerWorld.view;
  vv.viewerEntry = () => ({ back: [{ file: "/repo/prev.md" }] });
  vv.markdownView = () => "preview";
  let backed = 0;
  vv.goBack = () => { backed++; };
  const backBtn = findById(vv.viewerActions(viewerWorld.env.theme), "viewer-back-vb");
  assert.ok(backBtn);
  assert.deepEqual([backBtn.styles.size, backBtn.styles.rounded, backBtn.styles.tab_stop], [[24], [12], [true]]);
  assert.equal(backBtn.styles.track_focus[0], vv.backFocus);
  backBtn.handlers.on_key_down({ keystroke: "enter", is_held: false }, viewerWorld.cx);
  assert.equal(backed, 1);
  await vv.close();
  assert.equal(vv.backFocus, null);
});

test("sidebar preview handoff keeps the previous toolbar visible and inert until sync", async () => {
  const file = name => ({ path: "/repo/" + name, root: "/repo", on: null });
  const h = await world({ file: file("a.py"), sharedInit: { layout: "echo", "echo-files.native-preview": true } });
  const { view, cx } = h;
  const draw = () => view.viewerActions();
  const label = strings(findById(draw(), "viewer-open-in").styles.trigger[0]);
  view.setViewer("v", { file: file("b.py") });
  assert.equal(view.actionsEnabled(), false);
  const pending = draw();
  assert.equal(strings(findById(pending, "viewer-open-in-trigger")), label);
  assert.equal(findById(pending, "viewer-open-in"), null);
  const sent = [];
  view.sendNativeCommand = name => sent.push(name);
  for (const id of ["viewer-native-code-wrap", "viewer-native-code-copy"]) {
    const button = findById(pending, id);
    assert.ok(button, id);
    click(button, cx);
  }
  assert.deepEqual(sent, []);
  findById(pending, "viewer-find-popup-v").handlers.on_open_change(true, cx);
  assert.equal(view.find, null);
  view.syncViewer(cx);
  assert.ok(findById(draw(), "viewer-open-in"));
  click(findById(draw(), "viewer-native-code-copy"), cx);
  assert.deepEqual(sent, ["code.copySelected"]);
  assert.equal(view.file.path, "/repo/b.py");
  await view.close();
});

test("native Databricks toolbar stays mounted between Python notebooks until plain Python is ready", async () => {
  const python = name => ({ path: `/repo/${name}.py`, root: "/repo", on: null });
  const h = await world({
    file: python("first"),
    sharedInit: { layout: "echo", "echo-files.native-preview": true },
  });
  const id = h.view.nativeSlotId();
  const publish = (kind, ready) => {
    const doc = {
      logicalId: `local:${h.view.file.path}`, viewerEpoch: h.view.nativeDocRev,
      kind, ready, isDatabricks: kind === "notebook", tocOpen: kind === "notebook",
    };
    h.env.store.set("echo-files.dock-state", { visibleSlots: [id], docs: { [id]: doc } });
  };
  const check = notebook => {
    const tree = h.view.render(h.cx);
    assert.equal(strings(h.view.viewerLeadingMeta(h.env.theme)).includes("DATABRICKS"), notebook);
    for (const button of ["nb-toc", "nb-view", "nb-source"]) {
      assert.equal(Boolean(findById(tree, "viewer-native-" + button)), notebook, button);
    }
    assert.equal(Boolean(findById(tree, "viewer-native-code-wrap")), !notebook);
  };
  publish("notebook", true);
  check(true);
  setFile(h, python("second"));
  check(true);
  publish("code", false);
  check(true);
  publish("notebook", true);
  check(true);
  setFile(h, python("plain"));
  check(true);
  publish("code", false);
  check(true);
  publish("code", true);
  check(false);
  await h.view.close();
});

test("Video-audit UI/UX & viewer fixes (B2, B4, B6, B7, B10, B11, B12)", async () => {
  const fNotice = { path: "/repo/NOTICE", root: "/repo", on: null };
  const fLicense = { path: "/repo/LICENSE", root: "/repo", on: null };
  const fHtml = { path: "/repo/drafts/preview.html", root: "/repo", on: null };
  const fMd = { path: "/repo/README.md", root: "/repo", on: null };

  // B6 + B12: Extensionless NOTICE/LICENSE show TEXT badge (never "NOTICE"), reject stale counts from other files,
  // and HTML shows "HTML" even while doc reports pending "text".
  const h = await world({
    file: fNotice,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.editors": [
        { name: "Xcode", bundle: "com.apple.dt.Xcode" },
        { name: "Kiro", bundle: "dev.kiro.desktop" },
      ],
      [VIEWER_KEY]: { v: { space: "s", tab: "t1", pane: "p1", file: fNotice, preview: true, at: Date.now() } },
    },
  });
  h.view.syncViewer(h.cx);
  await flush();

  // Seed NOTICE ready state (63 lines)
  const slotId = h.view.nativeSlotId();
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [slotId],
    docs: {
      [slotId]: {
        kind: "code",
        logicalId: `local:${fNotice.path}`,
        viewerEpoch: h.view.nativeDocRev,
        ready: true,
        language: "text",
        lineCount: 63,
      },
    },
    snapshotDocs: {
      [slotId]: {
        path: `/app/cache/echo-files/snap-v-1.png`,
        logicalId: `local:${fNotice.path}`,
        docVersion: String(h.view.nativeDocRev),
        kind: "code",
        forceSource: false,
      },
    },
  });

  // B2 + B4: Pre-mounted Retina stand-in renders underneath even while dockVisible is true
  const noticeTree = h.view.render(h.cx);
  await flush();
  assert.ok(strings(noticeTree).includes("image:cache/echo-files/snap-v-1.png"), "B2/B4: verified stand-in PNG stays pre-mounted even while dockVisible is true");

  // B6: NOTICE badge is TEXT (not NOTICE), and shows 63 lines when identity matches
  const noticeMeta = h.view.viewerLeadingMeta(h.env.theme);
  const noticeText = strings(noticeMeta);
  assert.ok(noticeText.includes("TEXT"), `expected TEXT badge for NOTICE, got: ${noticeText}`);
  assert.ok(!noticeText.includes("NOTICE"), `extensionless NOTICE must not appear as badge: ${noticeText}`);
  assert.ok(noticeText.includes("63 lines"), `matching NOTICE doc shows 63 lines: ${noticeText}`);

  // B11: viewerHead omits redundant "Preview" detail on reusable preview tabs
  assert.equal(h.view.viewerHead().detail, "", "B11: viewerHead omits redundant 'Preview' suffix");

  // B6: Switch to LICENSE while dock-state still holds stale NOTICE doc (63 lines) -> count MUST NOT bleed!
  h.view.setViewer("v", { file: fLicense });
  h.view.syncViewer(h.cx);
  await flush();
  const licenseMeta = h.view.viewerLeadingMeta(h.env.theme);
  const licenseText = strings(licenseMeta);
  assert.ok(licenseText.includes("TEXT"), `expected TEXT badge for LICENSE, got: ${licenseText}`);
  assert.ok(!licenseText.includes("63 lines"), `stale 63 lines from NOTICE must NOT bleed into LICENSE: ${licenseText}`);

  // B6: Switch to preview.html while doc still reports pending text -> badge stays HTML
  h.view.setViewer("v", { file: fHtml });
  h.view.syncViewer(h.cx);
  await flush();
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [slotId],
    docs: {
      [slotId]: {
        kind: "code",
        logicalId: `local:${fHtml.path}`,
        viewerEpoch: h.view.nativeDocRev,
        ready: false,
        language: "text",
        lineCount: 0,
      },
    },
  });
  const htmlMeta = h.view.viewerLeadingMeta(h.env.theme);
  assert.ok(strings(htmlMeta).includes("HTML"), `preview.html keeps HTML badge while pending: ${strings(htmlMeta)}`);

  // B10: Distinct Xcode (hammer) and Kiro (code-brackets) icons, layers icon for engine switch, and offsetTop=12
  h.view.setViewer("v", { file: fMd });
  h.view.syncViewer(h.cx);
  await flush();
  const actionsTree = h.view.viewerActions(h.env.theme);
  const openPop = findById(actionsTree, "viewer-open-in");
  assert.ok(openPop, "viewer-open-in popup present");
  openPop.handlers.on_open_change(true, h.cx);
  const openTree = h.view.viewerActions(h.env.theme);
  const openMenuWrap = findById(openTree, "viewer-open-in")?.styles?.content?.[0];
  assert.ok(openMenuWrap, "open-in menu content mounted");
  const menuText = strings(openMenuWrap);
  assert.ok(menuText.includes("hammer.svg"), `B10: Xcode uses hammer.svg (${menuText})`);
  assert.ok(menuText.includes("code-brackets.svg"), `B10: Kiro uses code-brackets.svg (${menuText})`);
  assert.ok(menuText.includes("layers.svg"), `B10: engine toggle uses layers.svg (${menuText})`);
  assert.ok(!menuText.includes("refresh.svg"), `B10: engine toggle no longer uses refresh.svg (${menuText})`);
  // B10: MenuButton omits competing nested track fill
  const triggerBtn = findById(openTree, "viewer-open-in-trigger");
  assert.equal(triggerBtn?.styles?.bg, undefined, "B11: MenuButton is flat inside outer glass capsule");

  // B7: Initial mount with viewerFile before this.file sets does NOT flash "No File Open"
  h.view.file = null;
  h.view.viewerFile = fMd;
  h.view.text = undefined;
  h.view.openMenu = null;
  const bootTree = h.view.render(h.cx);
  assert.equal(findById(bootTree, "viewer-empty"), null, "B7: provisional viewerFile prevents false 'No File Open' flash");
  assert.equal(h.view.viewerHead()?.title, "README.md", "B7: provisional viewerHead shows opening filename immediately");

  // B7: Stalled native preview (>3.5s timer outside render with no dockVisible+ready and no dockSnap) offers Retry + Use Legacy Preview
  h.context.window.bounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  h.context.window.viewport_size = h.context.window.bounds;
  h.env.spaces[0].tabs = [{ id: "t1", active: true }];
  h.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  h.view.file = fMd;
  h.view.syncViewer(h.cx);
  await flush();
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {} });
  h.view.reconcileNativePending(h.cx, { restart: true });
  assert.ok(h.view._nativePendingTimer && !h.view._nativePendingTimer.canceled, "B7: startup stall timer armed outside render");
  const pendingCb = h.env.timers.pop();
  pendingCb();
  const stalledTree = h.view.render(h.cx);
  assert.ok(findById(stalledTree, "viewer-native-stalled"), "B7: stalled native preview shows inline recovery notice");
  assert.ok(findById(stalledTree, "viewer-native-retry"), "B7: stalled notice offers Retry button");
  assert.ok(findById(stalledTree, "viewer-native-use-legacy"), "B7: stalled notice offers Use Legacy Preview button");

  await h.view.close();
});

test("QA swarm UI & viewer lifecycle regressions (popover race, non-render stall timer, hidden-ready placeholder, resize aspect, warm tab return, light badge contrast)", async () => {
  const fMd = { path: "/repo/README.md", root: "/repo", on: null };
  const fHtml = { path: "/repo/preview.html", root: "/repo", on: null };
  const h = await world({
    file: fMd,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.editors": [{ name: "VS Code", bundle: "com.microsoft.VSCode" }],
      [VIEWER_KEY]: { v: { space: "s", tab: "t1", pane: "p1", file: fMd, preview: true, at: Date.now() } },
    },
  });
  h.context.window.bounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  h.context.window.viewport_size = h.context.window.bounds;
  h.env.spaces[0].tabs = [{ id: "t1", active: true }];
  h.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  h.view.syncViewer(h.cx);
  await flush();
  const slotId = h.view.nativeSlotId();

  // 1. QA1-P2-1: Delayed geometry callback captured before Open In opens must NEVER overwrite popoverOpen: true
  const initialTree = h.view.render(h.cx);
  await flush();
  const [slotNode] = findAll(initialTree, (el) => typeof el.elementId === "string" && el.elementId.startsWith(`preview-dock-slot:${slotId}:`));
  assert.ok(slotNode?.handlers?.on_size_change, "dock slot mounts on_size_change handler");

  // Hold spawned tasks while firing on_size_change BEFORE Open In opens
  const heldTasks = [];
  const origSpawn = h.cx.spawn;
  h.cx.spawn = (fn) => { heldTasks.push(() => fn(h.cx)); return { cancel() {}, is_done() { return false; } }; };
  slotNode.handlers.on_size_change({ width: 913, height: 663 }, h.cx);
  slotNode.handlers.on_mouse_down_out({ bounds: { x: 10, y: 20, width: 913, height: 663 } }, h.cx);
  h.cx.spawn = origSpawn;
  assert.ok(heldTasks.length >= 2, "captured both delayed geometry tasks");

  // Now open the real viewer-open-in chooser -> immediately updates DOCK_SLOTS_KEY popoverOpen: true
  const openPop = findById(h.view.viewerActions(h.env.theme), "viewer-open-in");
  openPop.handlers.on_open_change(true, h.cx);
  h.view.render(h.cx);
  await flush();
  assert.equal(h.env.store.get("echo-files.dock-slots")?.[slotId]?.popoverOpen, true, "open chooser publishes popoverOpen: true");

  // Release both delayed geometry tasks from before menu opened -> must be rejected!
  for (const runHeld of heldTasks) await runHeld();
  assert.equal(h.env.store.get("echo-files.dock-slots")?.[slotId]?.popoverOpen, true, "QA1-P2-1: delayed geometry callbacks cannot clobber popoverOpen back to false");

  // Close chooser -> popoverOpen returns cleanly to false
  h.view.openMenu = null;
  h.view.syncDockPopoverState(false, h.cx);
  h.view.render(h.cx);
  await flush();
  assert.equal(h.env.store.get("echo-files.dock-slots")?.[slotId]?.popoverOpen, false, "closing chooser restores popoverOpen: false");

  // 2. QA1-P2-2: 3.5s stall timer pauses during menu/inactive/overlays, does NOT clear on dockVisible while ready:false, and fires outside render
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [slotId],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: false } },
    snapshotDocs: {},
    overlays: [],
  });
  h.view.reconcileNativePending(h.cx, { restart: true });
  assert.ok(h.view._nativePendingTimer && !h.view._nativePendingTimer.canceled, "QA1-P2-2: dockVisible alone with ready=false keeps stall timer armed");
  const firstTimer = h.view._nativePendingTimer;
  // Blocking overlay pauses timer cleanly
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: ["palette"] });
  h.view.reconcileNativePending(h.cx);
  assert.equal(firstTimer.canceled, true, "QA1-P2-2: blocking overlay cancels/pauses stall timer");
  assert.equal(h.view._nativeStalled, false, "QA1-P2-2: pausing during overlay does not trigger stalled");
  // Overlay clears (and Toast-only overlay does NOT suppress recovery!) -> fresh timer armed, firing it triggers stalled without render-time field writes
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: ["echo-toast"] });
  h.view.reconcileNativePending(h.cx);
  assert.ok(h.view._nativePendingTimer && !h.view._nativePendingTimer.canceled, "A1-R2-P2-3: Toast-only overlay does not pause stall timer");
  h.env.timers.pop()();
  assert.equal(h.view._nativeStalled, true, "QA1-P2-2: timer firing marks stalled outside render");
  const stalledAfterToast = h.view.render(h.cx);
  assert.ok(findById(stalledAfterToast, "viewer-native-stalled"), "QA1-P2-2: stalled notice renders even with Toast-only overlay");

  // A1-R2-P2-2: Clicking Retry advances nativeDocRev + publishes fresh docVersion to DOCK_SLOTS_KEY so controller/Swift actually reloads
  const revBeforeRetry = h.view.nativeDocRev;
  const retryBtn = findById(stalledAfterToast, "viewer-native-retry");
  assert.ok(retryBtn?.handlers?.on_click, "Retry button exposes click handler");
  retryBtn.handlers.on_click({}, h.cx);
  assert.equal(h.view.nativeDocRev, revBeforeRetry + 1, "A1-R2-P2-2: Retry advances nativeDocRev for a fresh load generation");
  assert.equal(h.env.store.get("echo-files.dock-slots")?.[slotId]?.docVersion, String(revBeforeRetry + 1), "A1-R2-P2-2: Retry publishes fresh docVersion immediately");
  assert.equal(h.view._nativeStalled, false, "A1-R2-P2-2: Retry clears stalled state and rearms timer");

  // 3. QA1-P2-3 & A1-R2-P2-3: Ready-but-hidden panel with NO snapshot holds calm surface during 150ms grace,
  // reveals centered PreviewLoading after 150ms, and surfaces recovery notice after 3.5s
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: true, headings: 7 } },
    snapshotDocs: {},
    overlays: [],
  });
  h.view.reconcileNativePending(h.cx, { restart: true });
  const hiddenReadyGraceTree = h.view.render(h.cx);
  assert.ok(findById(hiddenReadyGraceTree, "viewer-loading-grace"), "Option 1: <150ms holds calm surface without corner flash");
  assert.ok(!strings(hiddenReadyGraceTree).includes("Loading…"), "Option 1: no Loading… text during 150ms grace window");
  assert.equal(h.env.timers.length, 2, "both 3.5s stall timer and 150ms loading grace timer are armed");
  h.env.timers.pop()(); // fire 150ms loading reveal timer
  const hiddenReadyTree = h.view.render(h.cx);
  const loadingEl = findById(hiddenReadyTree, "viewer-loading");
  assert.ok(loadingEl, "QA1-P2-3: centered PreviewLoading reveals after 150ms grace window");
  assert.ok(strings(loadingEl).includes("Loading…"), "QA1-P2-3: hidden ready panel without snapshot renders centered Loading… after grace");
  h.env.timers.pop()(); // fire stall timer
  assert.ok(findById(h.view.render(h.cx), "viewer-native-stalled"), "A1-R2-P2-3: persistently hidden ready panel with no snapshot surfaces recovery notice");
  // Cold launch (!dockState.pid) gets 10s grace; warm helper (dockState.pid present) keeps 3.5s stall timer; late nativeReady clears stalled + entry.failed.
  assert.equal(h.env.store.get("echo-files.viewers")?.[h.view.viewerId]?.failed, true);
  h.env.store.set("echo-files.dock-state", {
    pid: 4242,
    visibleSlots: [slotId],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: true, headings: 7 } },
    snapshotDocs: {},
    overlays: [],
  });
  h.view.reconcileNativePending(h.cx);
  assert.equal(h.view._nativeStalled, false, "late nativeReady clears _nativeStalled");
  assert.equal(h.env.store.get("echo-files.viewers")?.[h.view.viewerId]?.failed, false, "late nativeReady clears entry.failed");
  // Verify cold vs warm timer durations directly.
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", null);
  h.view.reconcileNativePending(h.cx, { restart: true });
  assert.equal(h.view._nativePendingTimer?.ms, 30000, "cold startup without live helper pid arms 30s build/boot grace timer");
  h.env.store.set("echo-files.dock-state", {
    pid: 4242,
    visibleSlots: [],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: false } },
    snapshotDocs: {},
    overlays: [],
  });
  h.view.reconcileNativePending(h.cx, { restart: true });
  assert.equal(h.view._nativePendingTimer?.ms, 3500, "warm helper with live pid retains 3.5s stall timer");
  h.view.clearNativePendingTimer();
  h.view._nativeStalled = false;

  // 4. QA1-P3-3: Resized slot rejects mismatched aspect/size stand-in PNG
  const slotsMap = h.env.store.get("echo-files.dock-slots") ?? {};
  h.env.store.set("echo-files.dock-slots", {
    ...slotsMap,
    [slotId]: { ...slotsMap[slotId], size: { width: 500, height: 700 } },
  });
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: true } },
    snapshotDocs: {
      [slotId]: {
        path: "/app/cache/echo-files/snap-wide.png",
        logicalId: `local:${fMd.path}`,
        docVersion: String(h.view.nativeDocRev),
        kind: "markdown",
        forceSource: false,
        width: 1600,
        height: 800,
        scale: 2,
      },
    },
  });
  const resizedTree = h.view.render(h.cx);
  assert.ok(!strings(resizedTree).includes("image:cache/echo-files/snap-wide.png"), "QA1-P3-3: mismatched aspect/size stand-in PNG is rejected after resize");
  assert.ok(findById(resizedTree, "viewer-loading-grace") || findById(resizedTree, "viewer-loading"), "QA1-P3-3: rejected resized stand-in falls back to calm grace / centered PreviewLoading");
  if (!findById(resizedTree, "viewer-loading") && h.view._loadingRevealTimer) {
    h.env.timers.pop()();
  }
  assert.ok(findById(h.view.render(h.cx), "viewer-loading"), "QA1-P3-3: centered Loading… appears after grace window when resized stand-in is missing");

  // Matching size stand-in IS accepted, and the VERY FIRST replacement frame BEFORE spawn runs retains prior underlay!
  h.env.store.set("echo-files.dock-slots", {
    ...slotsMap,
    [slotId]: { ...slotsMap[slotId], size: { width: 800, height: 400 } },
  });
  const matchTree1 = h.view.render(h.cx);
  await flush();
  assert.ok(strings(matchTree1).includes("image:cache/echo-files/snap-wide.png"), "matching size stand-in PNG is accepted");
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fMd.path}`, viewerEpoch: h.view.nativeDocRev, ready: true } },
    snapshotDocs: {
      [slotId]: {
        path: "/app/cache/echo-files/snap-wide-2.png",
        logicalId: `local:${fMd.path}`,
        docVersion: String(h.view.nativeDocRev),
        kind: "markdown",
        forceSource: false,
        width: 1600,
        height: 800,
        scale: 2,
      },
    },
  });
  const firstReplacementTree = h.view.render(h.cx);
  const firstReplacementStr = strings(firstReplacementTree);
  assert.ok(firstReplacementStr.includes("image:cache/echo-files/snap-wide.png"), "A1-R2-P3-1: first replacement frame renders prior decoded PNG underlay BEFORE cx.spawn runs");
  assert.ok(firstReplacementStr.includes("image:cache/echo-files/snap-wide-2.png"), "A1-R2-P3-1: first replacement frame mounts replacement PNG on top");
  await flush();
  const refreshTree = h.view.render(h.cx);
  const refreshStr = strings(refreshTree);
  assert.ok(refreshStr.includes("image:cache/echo-files/snap-wide.png"), "QA3-P2: prior decoded same-size snapshot stays mounted underneath during decode");
  assert.ok(refreshStr.includes("image:cache/echo-files/snap-wide-2.png"), "QA3-P2: new replacement snapshot mounts on top");

  // 5. QA2-P2-3: Glass Light small badge foreground achieves >= 4.5:1 WCAG AA contrast
  const pearl = JSON.parse(fs.readFileSync(new URL("../../../themes/echo-light.json", import.meta.url)));
  const lightTheme = { ...pearl.colors, ansi3: pearl.ansi[3] };
  const lightMeta = h.view.viewerLeadingMeta(lightTheme);
  const badgeEl = lightMeta?.childrenList?.[0];
  assert.deepEqual(badgeEl?.styles?.text_color, ["#1a52ad"], "QA2-P2-3: Glass Light badge uses high-contrast #1a52ad (>= 6.1:1 WCAG AA)");

  // 6. QA3-P1-2 & QA3-P1-1: Warm tab return preserves nativeDocRev (no reload), disk dirty bumps it, file switch bumps by 1 + sync flushes slot
  const revBeforeReturn = h.view.nativeDocRev;
  h.view.pauseViewer(h.cx);
  assert.equal(h.view.needsReadOnShow, true);
  h.view.updateViewer(h.cx);
  assert.equal(h.view.nativeDocRev, revBeforeReturn, "QA3-P1-2: warm tab return without disk changes keeps nativeDocRev stable (no reload)");

  // Simulated watchFolder change while hidden marks nativeDiskDirty -> bumps nativeDocRev on return
  h.view.pauseViewer(h.cx);
  h.view.nativeDiskDirty = true;
  h.view.updateViewer(h.cx);
  assert.equal(h.view.nativeDocRev, revBeforeReturn + 1, "QA3-P1-2: real watchFolder change while hidden reloads on return");

  // File switch bumps nativeDocRev by exactly 1 (not 2) and synchronously updates DOCK_SLOTS_KEY
  const revBeforeSwitch = h.view.nativeDocRev;
  h.view.setViewer("v", { file: fHtml });
  h.view.syncViewer(h.cx);
  assert.equal(h.view.nativeDocRev, revBeforeSwitch + 1, "QA3-P1-1: file switch increments nativeDocRev by 1, not 2");
  assert.equal(h.env.store.get("echo-files.dock-slots")?.[slotId]?.filePath, fHtml.path, "QA3-P1-1: file switch synchronously updates DOCK_SLOTS_KEY without waiting for render()");

  // Live R2 P1: openFile reusing a docked local preview pre-updates DOCK_SLOTS_KEY and emits dock-flush BEFORE sync-viewers, and syncViewer adopts openRev without double-bumping
  h.env.ran.length = 0;
  const revBeforeOpenFile = h.view.nativeDocRev;
  h.view.openFile(fMd, h.cx);
  const slotAfterOpen = h.env.store.get("echo-files.dock-slots")?.[slotId];
  assert.equal(slotAfterOpen?.filePath, fMd.path, "openFile immediately pre-updates docked slot filePath");
  assert.equal(slotAfterOpen?.kind, "markdown", "openFile immediately pre-updates docked slot kind");
  assert.equal(slotAfterOpen?.viewerEpoch, revBeforeOpenFile + 1, "openFile immediately advances viewerEpoch by 1");
  const flushIdx = h.env.ran.findIndex(([name]) => name === "echo-files.dock-flush");
  const syncIdx = h.env.ran.findIndex(([name]) => name === "echo-files.sync-viewers");
  assert.ok(flushIdx >= 0 && syncIdx > flushIdx, "openFile dispatches dock-flush BEFORE sync-viewers");
  h.view.syncViewer(h.cx);
  assert.equal(h.view.nativeDocRev, revBeforeOpenFile + 1, "syncViewer adopts openRev without double-bumping nativeDocRev");

  // A1-R3-P2: Explicit Retry on an already-staged SSH preview advances docVersion while retaining staged fingerprint
  const fSsh = { path: "/remote/README.md", root: "/remote", on: "devbox" };
  h.view.setViewer("v", { file: fSsh });
  h.view.syncViewer(h.cx);
  await flush();
  h.view.remoteStage = {
    dirPath: "/app/cache/echo-files/remote-stage-ssh1",
    stagedPath: "/app/cache/echo-files/remote-stage-ssh1/README.md",
    version: "remote-fixture-fingerprint",
    stagedKey: JSON.stringify([fSsh.on, fSsh.root, fSsh.path, "markdown"]),
    error: null,
    sync: async () => ({ changed: false }),
    reset() {},
  };
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: [] });
  h.view.syncRemoteNativeStage(h.cx, "markdown", { fromSwitch: true });
  await flush();
  h.view.render(h.cx);
  await flush();
  const sshVersionBefore = h.env.store.get("echo-files.dock-slots")?.[slotId]?.docVersion;
  assert.equal(sshVersionBefore, `remote-fixture-fingerprint:${h.view.nativeDocRev}`, "staged SSH docVersion includes fingerprint and viewerEpoch");
  h.view.reconcileNativePending(h.cx, { restart: true });
  h.env.timers.pop()();
  const sshStalledTree = h.view.render(h.cx);
  const sshRetryBtn = findById(sshStalledTree, "viewer-native-retry");
  assert.ok(sshRetryBtn?.handlers?.on_click, "stalled staged SSH preview exposes Retry");
  sshRetryBtn.handlers.on_click({}, h.cx);
  const sshVersionAfter = h.env.store.get("echo-files.dock-slots")?.[slotId]?.docVersion;
  assert.notEqual(sshVersionAfter, sshVersionBefore, "A1-R3-P2: staged SSH Retry advances docVersion so native renderer reloads");
  assert.ok(sshVersionAfter.startsWith("remote-fixture-fingerprint:"), "A1-R3-P2: staged SSH Retry retains staged fingerprint prefix");

  // R3-P3: Retina stand-in aligns to exact panel relX/relY (sub-point 0.5pt / 1px offset at 1.0x and 1.25x zoom)
  const fAlign = { path: "/repo/ALIGN.md", root: "/repo" };
  h.view.setViewer("v", { file: fAlign });
  h.view.syncViewer(h.cx);
  await flush();
  const alignRev = String(h.view.nativeDocRev);
  const existingAlignSlots = h.env.store.get("echo-files.dock-slots") ?? {};
  h.env.store.set("echo-files.dock-slots", {
    ...existingAlignSlots,
    [slotId]: {
      ...(existingAlignSlots[slotId] ?? {}),
      size: { width: 913, height: 663 },
      bounds: { x: 5.5, y: 152.5, width: 913, height: 663 },
    },
  });
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [],
    docs: { [slotId]: { logicalId: `local:${fAlign.path}`, docVersion: alignRev, kind: "markdown", ready: true } },
    snapshotDocs: {
      [slotId]: {
        path: `/app/cache/echo-files/snap-align-1.png`,
        logicalId: `local:${fAlign.path}`,
        docVersion: alignRev,
        kind: "markdown",
        forceSource: false,
        width: 1826,
        height: 1326,
        scale: 2,
        relX: 6,
        relY: 152,
      },
    },
    overlays: [],
  });
  const alignedTree1x = h.view.render(h.cx);
  const alignedImg1x = findKind(alignedTree1x, "image").find((img) =>
    strings(img).includes("image:cache/echo-files/snap-align-1.png"),
  );
  assert.ok(alignedImg1x, "R3-P3: aligned stand-in image renders");
  assert.deepEqual(alignedImg1x.styles.left, [0.5], "R3-P3: 1x zoom aligns left by +0.5pt (+1 Retina px)");
  assert.deepEqual(alignedImg1x.styles.top, [-0.5], "R3-P3: 1x zoom aligns top by -0.5pt (-1 Retina px)");
  assert.deepEqual(alignedImg1x.styles.w, [913], "R3-P3: 1x zoom width matches exact panel width");
  assert.deepEqual(alignedImg1x.styles.h, [663], "R3-P3: 1x zoom height matches exact panel height");

  const prevZoom = h.env.settings.zoom;
  h.env.settings.zoom = 1.25;
  const alignedTree125 = h.view.render(h.cx);
  h.env.settings.zoom = prevZoom;
  const alignedImg125 = findKind(alignedTree125, "image").find((img) =>
    strings(img).includes("image:cache/echo-files/snap-align-1.png"),
  );
  assert.ok(alignedImg125, "R3-P3: aligned stand-in image renders at 1.25x zoom");
  assert.ok(Math.abs(alignedImg125.styles.left[0] - 0.4) < 1e-6, "R3-P3: 1.25x zoom scales left offset by 1/zoom");
  assert.ok(Math.abs(alignedImg125.styles.top[0] - (-0.4)) < 1e-6, "R3-P3: 1.25x zoom scales top offset by 1/zoom");
  assert.ok(Math.abs(alignedImg125.styles.w[0] - 730.4) < 1e-6, "R3-P3: 1.25x zoom scales width by 1/zoom");
  assert.ok(Math.abs(alignedImg125.styles.h[0] - 530.4) < 1e-6, "R3-P3: 1.25x zoom scales height by 1/zoom");

  await h.view.close();
});

test("Preview loading Option 1: 150ms grace eliminates fast-open flash, reveals centered spinner after grace, respects Reduce Motion, and cleans timers", async () => {
  const fA = { path: "/repo/alpha.md", root: "/repo", on: null };
  const fB = { path: "/repo/beta.md", root: "/repo", on: null };
  const fRemote = { path: "/remote/report.xlsx", root: "/remote", on: "devbox" };
  const h = await world({
    file: fA,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      [VIEWER_KEY]: { v: { space: "s", tab: "t1", pane: "p1", file: fA, preview: true, at: Date.now() } },
    },
  });
  h.context.window.bounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  h.context.window.viewport_size = h.context.window.bounds;
  h.env.spaces[0].tabs = [{ id: "t1", active: true }];
  h.env.panes = [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  h.view.syncViewer(h.cx);
  await flush();
  const slotId = h.view.nativeSlotId();

  // 1. Fast open (<150ms): calm surface with zero "Loading…" corner flash; becoming ready cancels grace timer
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: [] });
  const graceTree = h.view.render(h.cx);
  await flush();
  assert.ok(findById(graceTree, "viewer-loading-grace"), "fast open starts in calm grace surface");
  assert.equal(findById(graceTree, "viewer-loading"), null, "centered spinner hidden during 150ms grace");
  assert.ok(!strings(graceTree).includes("Loading…"), "no Loading… text flash during 150ms grace");
  const fastGraceTimer = h.view._loadingRevealTimer;
  assert.ok(fastGraceTimer && !fastGraceTimer.canceled, "150ms loading grace timer armed");

  // Ready arrives before 150ms -> grace timer cancels cleanly without ever showing Loading…
  h.env.store.set("echo-files.dock-state", {
    visibleSlots: [slotId],
    docs: { [slotId]: { kind: "markdown", logicalId: `local:${fA.path}`, viewerEpoch: h.view.nativeDocRev, ready: true } },
    snapshotDocs: {},
    overlays: [],
  });
  h.view.render(h.cx);
  await flush();
  assert.equal(fastGraceTimer.canceled, true, "fast ready cancels 150ms grace timer");
  assert.equal(h.view._loadingRevealed, false, "fast open never flips _loadingRevealed");

  // 2. Slow open (>=150ms): switching to B and letting grace expire reveals centered quiet spinner + muted label
  h.view.setViewer("v", { file: fB });
  h.view.syncViewer(h.cx);
  await flush();
  h.env.timers.length = 0;
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: [] });
  const bGrace = h.view.render(h.cx);
  await flush();
  assert.ok(findById(bGrace, "viewer-loading-grace"), "new file starts fresh 150ms grace");
  assert.ok(h.view._loadingRevealTimer && !h.view._loadingRevealTimer.canceled, "fresh grace timer armed for file B");
  h.env.timers.pop()(); // fire 150ms grace timer
  const bLoading = h.view.render(h.cx);
  const loadingRoot = findById(bLoading, "viewer-loading");
  assert.ok(loadingRoot, "centered PreviewLoading renders after 150ms grace");
  assert.ok(loadingRoot.styles.items_center && loadingRoot.styles.justify_center, "PreviewLoading is vertically and horizontally centered");
  assert.ok(strings(loadingRoot).includes("Loading…"), "PreviewLoading shows muted Loading… label");
  const spinnerSvg = findKind(loadingRoot, "svg").find((el) => strings(el).includes("svg:mods/echo-icons/ui/spinner.svg"));
  assert.ok(spinnerSvg, "PreviewLoading uses Echo Icons spinner.svg");
  assert.deepEqual(spinnerSvg.styles.size, [15], "spinner matches WebKit 15px size");
  assert.deepEqual(spinnerSvg.styles.spin, [900], "spinner rotates smoothly when Reduce Motion is off");

  // 3. Reduce Motion: spinner stays static (no .spin)
  const prevSys = h.env.store.get("echo.system");
  h.env.store.set("echo.system", { ...(prevSys ?? {}), reduceMotion: true });
  const reducedLoading = findById(h.view.render(h.cx), "viewer-loading");
  const reducedSpinner = findKind(reducedLoading, "svg").find((el) => strings(el).includes("svg:mods/echo-icons/ui/spinner.svg"));
  assert.ok(reducedSpinner, "Reduce Motion retains spinner SVG glyph");
  assert.equal(reducedSpinner.styles.spin, undefined, "Reduce Motion suppresses spinner rotation");
  if (prevSys === undefined) h.env.store.delete("echo.system");
  else h.env.store.set("echo.system", prevSys);

  // 4. Remote SSH staging: calm during grace, centered spinner + contextual staging label after 150ms
  h.view.setViewer("v", { file: fRemote });
  h.view.syncViewer(h.cx);
  await flush();
  h.view.remoteStage = { dirPath: null, stagedPath: null, version: null, error: null, sync: async () => ({ changed: false }), reset() {} };
  h.env.timers.length = 0;
  const remoteGrace = h.view.render(h.cx);
  await flush();
  assert.ok(findById(remoteGrace, "viewer-loading-grace"), "remote staging uses 150ms grace surface");
  assert.ok(!strings(remoteGrace).includes("Staging report.xlsx"), "no immediate staging corner flash");
  const remoteGraceTimer = h.view._loadingRevealTimer;
  assert.ok(remoteGraceTimer && !remoteGraceTimer.canceled, "remote staging arms grace timer");
  h.env.timers.pop()();
  const remoteLoading = findById(h.view.render(h.cx), "viewer-loading");
  assert.ok(remoteLoading, "remote staging shows centered PreviewLoading after 150ms");
  assert.ok(strings(remoteLoading).includes("Staging report.xlsx from devbox…"), "remote staging shows contextual host label");

  // 5. File switch mid-grace cancels old timer; close() cancels active grace timer with zero leaks
  h.view.setViewer("v", { file: fA });
  h.view.syncViewer(h.cx);
  await flush();
  h.env.store.set("echo-files.dock-state", { visibleSlots: [], docs: {}, snapshotDocs: {}, overlays: [] });
  h.view.render(h.cx);
  await flush();
  const midGraceTimer = h.view._loadingRevealTimer;
  assert.ok(midGraceTimer && !midGraceTimer.canceled, "mid-grace timer active before close");
  await h.view.close();
  assert.equal(midGraceTimer.canceled, true, "close() cancels active loading grace timer");

  // 6. WebKit preview.css .data-loading matches 150ms grace reveal + Reduce Motion rules
  const css = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), "../native/HerdrPreviewHost/web/preview.css"),
    "utf8",
  );
  assert.match(css, /\.data-loading\s*\{[^}]*opacity:\s*0;[^}]*animation:\s*herdr-loading-reveal\s+160ms\s+ease-out\s+150ms\s+forwards;/s);
  const rmMedia = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(rmMedia, /\.data-spinner\s*(?:,\s*\.lightbox\s*)?\{[^}]*animation:\s*none\s*!important;/s);
  assert.match(rmMedia, /\.data-loading\s*\{[^}]*animation-duration:\s*0\.001ms\s*!important;/s);
});

const filesMod = "echo-files";
const focusFile = (path, root = "/repo", on = null) => ({ path, root, on });
async function focusViewer(file = focusFile("/repo/a.md"), extra = {}, configure) {
  const env = makeEnv({ file, sharedInit: {
    layout: "echo", [filesMod + ".native-preview"]: true,
    [VIEWER_KEY]: { v: { space: "s", tab: "t", pane: "p", file, preview: true, ...extra } },
  } });
  env.spaces[0].tabs = [{ id: "t", active: true }];
  env.panes = [{ pane: "p", tab: "t", mod: filesMod }];
  env.layout = { children: [{ id: "shell", children: [{ id: "work", children: [{ id: "work-body" }] }] }] };
  configure?.(env);
  const { Cls, context, loadFile } = await loadMod(env);
  const frame = { x: 50, y: 60, width: 1200, height: 800 };
  context.window.bounds = () => ({ ...frame });
  context.window.viewport_size = context.window.bounds;
  const dock = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
  const host = new dock.NativePreviewHostController();
  const view = new Cls();
  const cx = env.cx;
  view.init(null, cx);
  await flush();
  const draw = () => view.render(cx);
  const node = () => findAll(draw(), el => typeof el.elementId === "string" && el.elementId.startsWith("preview-dock-slot:"))[0];
  const slot = () => env.store.get(dock.DOCK_SLOTS_KEY)?.v;
  const measure = () => node().handlers.on_window_mouse_move({ bounds: { x: 250, y: 120, width: 930, height: 663 } }, cx);
  const button = id => click(findById(draw(), id), cx);
  return { env, view, host, dock, frame, cx, draw, node, slot, measure, button, context };
}

function holdVerification(env) {
  const exec = env.exec;
  const held = [];
  env.exec = (bin, args, opts) => {
    if (bin !== "/usr/bin/python3" || !args[1]?.includes("os.path.realpath")) return exec(bin, args, opts);
    return new Promise(resolve => held.push({
      args, allow: (target = args[2], root = args[3]) => resolve(ok(target + "\0" + root)),
      deny: () => resolve(ok("/outside/escape\0" + args[3])),
    }));
  };
  return held;
}

function useInstalledSettings(env) {
  env.texts[`/app/mods/${filesMod}/mod.json`] = fs.readFileSync(path.join(ROOT, "mod.json"), "utf8");
}

async function repeatSidebarClick({ env, view, cx }) {
  const sidebar = await world({ props: { mode: "sidebar" } });
  await flush();
  sidebar.env.store = env.store;
  sidebar.env.panes = env.panes;
  const name = path.basename(view.file.path);
  sidebar.view.entries.set("", [{ name, dir: false }]);
  sidebar.env.ran.length = 0;
  clickRow(sidebar.view.render(sidebar.cx), "files-row-" + name, sidebar.cx);
  view.syncViewer(cx);
  await sidebar.view.close();
  return sidebar.env.ran.map(([cmd]) => cmd);
}

test("repeat sidebar clicks and Open in New Tab preserve native notebook Source and pending Find", async () => {
  const h = await focusViewer(focusFile("/repo/book.ipynb"));
  const { view, slot, button, cx } = h;
  h.measure();
  button("viewer-native-nb-source");
  view.openFind(cx);
  const { nativeDocRev, navigation } = view;
  for (const preview of [true, false]) {
    if (!preview) view.openInNewTab(view.file, cx);
    const commands = await repeatSidebarClick(h);
    assert.equal(view.viewerEntry().preview, preview);
    assert.equal(view.navigation, navigation);
    assert.equal(view.nativeDocRev, nativeDocRev);
    assert.equal(view.nativeNotebookSource, true);
    assert.equal(slot().kind, "code");
    assert.equal(slot().command.name, "web.findOpen");
    assert.deepEqual(commands, ["pane.focus"]);
  }
  await view.close();
});

test("repeat sidebar click preserves GPUI Markdown Find, selection and scroll handles", async () => {
  const file = focusFile("/repo/a.md");
  const text = "Paragraph\n\n".repeat(150) + "needle";
  const h = await focusViewer(file, {}, env => {
    useInstalledSettings(env);
    env.store.set(filesMod + ".native-preview", false);
    env.texts[file.path] = text;
  });
  const { view, cx, button } = h;
  view.openFind(cx);
  view.find.input.set_value("needle");
  view.syncFind(cx);
  view.closeFind(cx, false, true);
  button("viewer-view-code");
  view.openFind(cx);
  const { code, mdScroll, find } = view;
  assert.ok(mdScroll.items.length);
  const selection = { start: text.length - 6, end: text.length };
  assert.deepEqual(code.selected_range(), selection);
  await repeatSidebarClick(h);
  assert.equal(view.code, code);
  assert.equal(view.mdScroll, mdScroll);
  assert.ok(!code.released && !mdScroll.released);
  assert.equal(view.find, find);
  assert.equal(view.find.query, "needle");
  assert.deepEqual(code.selected_range(), selection);
  await view.close();
});

test("direct opens replace linked trust, history, pending requests, errors and explicit jumps", async () => {
  const h = await focusViewer();
  const { view, cx, env, dock } = h;
  view.followLink("b.md", cx);
  view.syncViewer(cx);
  await flush();
  assert.equal(view.viewerEntry().approvedRoot, "/repo");
  const linked = view.navigation;
  await repeatSidebarClick(h);
  assert.ok(view.navigation.navId > linked.navId);
  assert.equal(view.navigation.fromLink, false);
  assert.equal(view.navigation.approvedRoot, null);
  assert.equal(view.navigation.back.length, 0);
  const reopen = (options, file = view.file) => {
    const before = view.viewerEntry().navId;
    const epoch = view.nativeDocRev;
    view.openFile(file, cx, options);
    view.syncViewer(cx);
    assert.equal(view.navigation.navId, before + 1);
    assert.ok(view.nativeDocRev > epoch);
  };
  view.setViewer("v", { back: [{ file: linked.file }] });
  reopen();
  assert.equal(view.navigation.back.length, 0);
  for (const options of [{ force: true }, { retry: true }, { line: 0 }, { landing: { block: 0 } },
    { landingAnchor: { anchor: "title" } }, { back: [{ file: linked.file }] }]) reopen(options);
  reopen();
  env.store.set(dock.DOCK_STATE_KEY, { docs: { v: { viewerEpoch: view.nativeDocRev, error: "Failed" } } });
  view.syncViewer(cx);
  reopen();
  const held = holdVerification(env);
  view.followLink("c.md", cx);
  view.syncViewer(cx);
  assert.ok(view.viewerEntry().previous);
  reopen({}, focusFile("/repo/c.md"));
  held[0].deny();
  await flush();
  assert.ok(view.canRead());
  reopen({}, focusFile("/repo/c.md", "/"));
  await view.close();
});

test("Open In allows standalone and mounted local files but rejects closed viewers and unverified links", async () => {
  const env = makeEnv();
  const { Cls } = await loadMod(env);
  const file = focusFile("/repo/a.pdf");
  const view = Object.assign(new Cls(), { viewerId: "v", file });
  assert.ok(view.viewerOpenSpec(env.theme));
  env.store.set(VIEWER_KEY, { v: { file } });
  assert.ok(view.viewerOpenSpec(env.theme));
  for (const [key, value] of Object.entries({
    navigation: { file, fromLink: true }, fromLink: true, file: { ...file, fromLink: true },
    linkVerifyingKey: "pending", linkBlocked: "denied", isClosed: true, notebookClosed: true,
  })) {
    const copy = Object.assign(new Cls(), { file, [key]: value });
    assert.equal(copy.viewerOpenSpec(env.theme), null, key);
  }
  env.store.set(VIEWER_KEY, { v: { fromLink: true } });
  assert.equal(view.viewerOpenSpec(env.theme), null);

  const mounted = await focusViewer(file);
  mounted.view.file = focusFile("/repo/b.pdf");
  assert.ok(mounted.view.viewerOpenSpec(mounted.env.theme));
  await mounted.view.close();

  const linked = await focusViewer(file, { fromLink: true });
  assert.ok(linked.view.viewerOpenSpec(linked.env.theme));
  linked.view.file = focusFile("/repo/b.pdf");
  assert.equal(linked.view.viewerOpenSpec(linked.env.theme), null);
  await linked.view.close();
});

test("pending local link keeps A and its keyboard, Back cancels, direct reuse cannot publish or read B", async () => {
  const { view, env, cx, host, dock, measure, slot, draw, button, node } = await focusViewer();
  measure();
  const held = holdVerification(env);
  host.started = true;
  env.active = false;
  host.handleCommand("keyboard-on");
  const old = node();
  const oldCopy = findById(draw(), "viewer-native-md-copy");
  view.sendNativeCommand("web.findOpen");
  for (const cancel of ["back", "direct"]) {
    const chooser = findById(draw(), "viewer-open-in");
    view.followLink("b.md", cx, 4);
    const beforeCheck = env.notifies;
    view.syncViewer(cx);
    assert.equal(env.notifies, beforeCheck, "starting verification does not request a repaint");
    const timer = view.linkVerifySlowTimer;
    assert.equal(timer.ms, 250);
    const reveal = env.timers.at(-1);
    chooser.handlers.on_open_change(true, cx);
    assert.equal(view.openMenu, null, "the previous frame cannot open its chooser");
    assert.equal(view.file.path, "/repo/a.md");
    assert.equal(view.viewerHead().title, "a.md");
    assert.equal(host.collectSlots()[0].filePath, "/repo/a.md");
    assert.deepEqual(Array.from(host.collectBatch().liveSlotIds), ["v"]);
    assert.equal(env.store.get(dock.NATIVE_KEYBOARD_KEY), true);
    const toolbar = findById(draw(), "viewer-actions");
    assert.doesNotMatch(strings(toolbar), /Verifying…/);
    assert.equal(findById(toolbar, "viewer-back-v"), null);
    assert.equal(findById(toolbar, "viewer-open-in"), null);
    const trigger = findById(toolbar, "viewer-open-in-trigger");
    assert.equal(strings(trigger), strings(chooser.styles.trigger[0]));
    assert.equal(trigger.handlers.on_click, undefined);
    const find = findById(toolbar, "viewer-find-popup-v");
    click(findById(find.styles.trigger[0], "viewer-find-open-v"), cx);
    find.handlers.on_open_change(true, cx);
    click(findById(toolbar, "viewer-view-code"), cx);
    click(findById(toolbar, "viewer-native-md-copy"), cx);
    view.openFind(cx);
    assert.equal(view.find, null);
    assert.equal(view.openMenu, null);
    assert.equal(view.markdownView(), "preview");
    assert.equal(view.sendNativeCommand("web.copyAll").queued, false);
    assert.equal(slot().commands.length, 0);
    assert.equal(slot().kind, "markdown");
    if (cancel === "back") {
      const beforeReveal = env.notifies;
      reveal();
      assert.equal(env.notifies, beforeReveal + 1);
      assert.match(strings(draw()), /Verifying…/);
      button("viewer-back-v");
      assert.equal(view.viewerEntry().file.path, "/repo/a.md");
      assert.ok(view.actionsEnabled());
      assert.equal(findById(draw(), "viewer-back-v"), null);
    } else view.openFile(focusFile("/repo/c.js"), cx);
    view.readFile(cx, { forceImages: true });
    view.readHunks(cx);
    view.syncDockSlotFast();
    old.handlers.on_size_change({ width: 500, height: 500 }, cx);
    draw();
    held.at(-1).allow();
    await flush();
    assert.equal(host.collectSlots()[0].filePath, cancel === "back" ? "/repo/a.md" : "/repo/c.js");
    view.syncViewer(cx);
    assert.equal(timer.canceled, true);
    assert.equal(view.linkVerifySlowTimer, null);
    assert.equal(view.linkVerifySlow, false);
    assert.doesNotMatch(strings(draw()), /Verifying…/);
  }
  click(oldCopy, cx);
  assert.equal(slot().commands.length, 0);
  assert.ok(!env.reads.some(([p]) => p === "/repo/b.md"));
  assert.ok(!env.execs.some(e => e.bin === "git" && e.args.includes("/repo/b.md")));
  assert.ok(!env.ran.some(([cmd, args]) => cmd === "tab.rename" && args.name === "b.md"));
  await view.close();
});

test("a busy publisher defers Find across the 15 s linked poll and drops it on denial", async () => {
  const writes = [];
  let finishWrite;
  const { view, env, cx, context, host, measure, slot, draw } = await focusViewer(undefined, {}, env => {
    useInstalledSettings(env);
    env.writeTextFile = (file, text) => {
      assert.equal(file, "/mock/slots.json");
      writes.push(JSON.parse(text).slots);
      if (writes.length === 1) return new Promise(resolve => { finishWrite = resolve; });
    };
  });
  let now = 14995;
  context.Date = { now: () => now };
  measure();
  view.followLink("b.md", cx);
  view.syncViewer(cx);
  await flush();
  const held = holdVerification(env);
  host.started = true;
  host.dir = "/mock";
  host.checkAt = 20000;
  env.texts["/mock/state.json"] = JSON.stringify({ run: "test", pid: 22, hostPid: 33, ackSeq: { v: 0 } });
  host.lastPayload = JSON.stringify(host.collectBatch());
  host.update();
  await flush();
  assert.ok(host.busy);
  now = 14999;
  env.ran.length = 0;
  findById(draw(), "viewer-find-popup-v").handlers.on_open_change(true, cx);
  assert.equal(env.ran.at(-1)[0], filesMod + ".dock-flush");
  host.handleCommand("dock-flush");
  assert.equal(host.pendingFlush, true);
  const command = slot().command;
  assert.deepEqual([command.name, command.seq, command.viewerEpoch], ["web.findOpen", 1, 2]);
  now = 15000;
  assert.equal(view.fileTimer.ms, 15000);
  view.fileTimer.fn(cx);
  view.syncTimer.fn(cx);
  assert.ok(view.linkVerifyingKey);
  assert.equal(host.collectSlots()[0].command, null);
  assert.equal(host.collectSlots()[0].commands, null);
  assert.equal(slot().command, command);
  now = 15002;
  finishWrite();
  await flush();
  assert.ok(writes.every(([s]) => !s.command && !s.commands?.length));
  held[0].allow();
  await flush();
  host.update();
  await flush();
  const sent = writes.at(-1)[0];
  assert.equal(sent.filePath, "/repo/b.md");
  assert.equal(sent.viewerEpoch, 2);
  assert.deepEqual(sent.commands, [{ ...command }]);
  view.fileTimer.fn(cx);
  held[1].deny();
  await flush();
  assert.ok(view.linkBlocked);
  assert.equal(slot(), undefined);
  assert.equal(host.collectSlots().length, 0);
  await view.close();
});

test("Back follows the displayed history during first hop, depth-one return and poll", async () => {
  const { view, env, cx, context, draw, button } = await focusViewer(undefined, {}, useInstalledSettings);
  let now = 0;
  context.Date = { now: () => now };
  const held = holdVerification(env);
  const back = () => Boolean(findById(draw(), "viewer-back-v"));
  view.followLink("b.md", cx);
  view.syncViewer(cx);
  assert.equal(view.linkVerifySlowTimer.ms, 250);
  now = 249;
  assert.equal(back(), false);
  now = 250;
  env.timers.at(-1)();
  assert.ok(back());
  held[0].allow();
  await flush();
  view.followLink("c.md", cx);
  view.syncViewer(cx);
  held[1].allow();
  await flush();
  for (const action of ["back", "poll"]) {
    assert.ok(back());
    if (action === "back") {
      button("viewer-back-v");
      view.syncViewer(cx);
    } else {
      now = 15000;
      assert.equal(view.fileTimer.ms, now);
      view.fileTimer.fn(cx);
    }
    now += 50;
    assert.ok(view.linkVerifyingKey);
    assert.equal(view.viewerEntry().back.length, 1);
    assert.equal(view.file.path, action === "back" ? "/repo/c.md" : "/repo/b.md");
    assert.ok(back(), action);
    const before = env.notifies;
    now += 50;
    held.at(-1).allow();
    await flush();
    assert.ok(env.notifies > before);
    assert.equal(view.file.path, "/repo/b.md");
    assert.ok(back());
  }
  await view.close();
});

test("held HTML keeps Open in Browser inert and close cancels the pending reveal", async () => {
  const { view, env, cx, button } = await focusViewer(focusFile("/repo/a.html"));
  const held = holdVerification(env);
  view.followLink("b.md", cx);
  view.syncViewer(cx);
  const timer = view.linkVerifySlowTimer;
  assert.equal(view.browserOpenRequest().url, "file:///repo/a.html");
  button("viewer-open-browser");
  view.openInBrowser();
  view.viewerOpenSpec(env.theme).runChoice("herdr-browser");
  assert.equal(env.store.has("echo-browser.open-request"), false);
  await view.close();
  assert.equal(timer.canceled, true);
  assert.equal(view.browserOpenRequest(), null);
  assert.equal(view.viewerOpenSpec(env.theme), null);
  held[0].allow();
  await flush();
});

test("A → linked B → linked C → Back verifies the pinned root and restores the source anchor before returning to direct A", async () => {
  const { view, env, cx, host, dock, measure, slot, button, draw } = await focusViewer();
  measure();
  const held = holdVerification(env);
  const finish = async name => {
    view.syncViewer(cx);
    const timer = view.linkVerifySlowTimer;
    if (name === "c.md") {
      assert.ok(findById(draw(), "viewer-back-v"), "B keeps Back while C is pending");
      assert.doesNotMatch(strings(draw()), /Verifying…/);
    }
    const check = held.at(-1);
    assert.equal(check.args[2], "/repo/" + name);
    const notified = env.notifies;
    env.ran.length = 0;
    check.allow("/physical/" + name, "/physical");
    await flush();
    assert.equal(timer.canceled, true);
    assert.equal(view.linkVerifySlow, false);
    assert.ok(env.notifies > notified);
    assert.equal(env.ran.filter(([cmd]) => cmd === "tab.rename").length, 1);
    assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
    const dest = host.collectSlots()[0];
    assert.equal(dest.filePath, "/repo/" + name);
    assert.equal(dest.fileRoot, "/physical");
    assert.equal(dest.confinedToRoot, true);
    assert.equal(slot().size.width, 930);
  };
  view.followLink("b.md#intro", cx, 3);
  await finish("b.md");
  env.store.set(dock.DOCK_STATE_KEY, { visibleSlots: ["v"], docs: { v: {
    kind: "markdown", logicalId: "local:/repo/b.md", filePath: "/repo/b.md", viewerEpoch: view.nativeDocRev, ready: true,
  } } });
  view.consumeLandingAnchor(cx);
  assert.equal(slot().command.str, "intro");
  assert.ok(findById(draw(), "viewer-back-v"), "B has Back before the second hop");
  view.followLink("c.md", cx, 7);
  await finish("c.md");
  assert.ok(findById(draw(), "viewer-back-v"), "C keeps Back after approval");
  assert.equal(held[1].args[3], "/physical");
  button("viewer-view-code");
  button("viewer-back-v");
  assert.equal(view.viewerEntry().fromLink, true);
  assert.equal(view.viewerEntry().landingAnchor.anchor, "intro");
  assert.equal(view.viewerEntry().landing.block, 7);
  assert.equal(env.ran.at(-1)[0], filesMod + ".sync-viewers");
  await finish("b.md");
  assert.equal(held.length, 3);
  assert.equal(held[2].args[3], "/physical");
  button("viewer-back-v");
  view.syncViewer(cx);
  assert.equal(view.viewerEntry().landingAnchor, null);
  assert.equal(view.file.path, "/repo/a.md");
  assert.equal(host.collectSlots()[0].confinedToRoot, false);
  assert.equal(held.length, 3);
  await view.close();
});

test("system Python resolves local and remote Markdown links strictly through a symlinked workspace", async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "herdr-links-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "workspace");
  fs.mkdirSync(path.join(dir, "repo"));
  fs.symlinkSync("repo", root);
  fs.mkdirSync(path.join(root, "subdir"));
  const target = path.join(root, "doc.md");
  fs.writeFileSync(target, "# Document");
  fs.writeFileSync(path.join(dir, "repo-outside.md"), "# Outside");
  fs.symlinkSync("doc.md", path.join(root, "inside.md"));
  fs.symlinkSync("../repo-outside.md", path.join(root, "escape.md"));
  fs.symlinkSync("missing.md", path.join(root, "broken.md"));

  const { view, env, cx } = await focusViewer(focusFile(target, root));
  t.after(() => view.close());
  const held = holdVerification(env);
  view.followLink("escape.md", cx);
  view.syncViewer(cx);
  const local = held[0].args[1];
  const ssh = await focusViewer(focusFile(target, root, "box"), { fromLink: true });
  t.after(() => ssh.view.close());
  const stage = ssh.env.execs.find(e => e.bin === "sh" && e.args[2] === "stage");
  const remote = stage.args[1].match(/^resolved=\$\(python3 -c '([^']+)' "\$1" "\$3"/)[1];
  const run = (script, file, boundary = root) => execFileSync("/usr/bin/python3",
    ["-c", script, file, boundary], { encoding: "utf8", stdio: "pipe" });
  const canonical = fs.realpathSync(target);
  for (const file of [target, path.join(root, "inside.md")]) {
    assert.equal(run(local, file), canonical + "\0" + fs.realpathSync(root));
    assert.equal(run(remote, file), canonical + "\n");
  }

  // The viewer checks containment in JS, while staging must reject escapes on the source host.
  const escape = path.join(root, "escape.md");
  held[0].allow(...run(local, escape).split("\0"));
  await flush();
  assert.match(view.linkBlocked, /outside the workspace root/);
  assert.throws(() => run(remote, escape), { status: 1 });
  for (const script of [local, remote]) {
    for (const name of ["broken.md", "missing.md", "subdir"])
      assert.throws(() => run(script, path.join(root, name)), { status: 1 });
    assert.throws(() => run(script, target, "/"), { status: 1 });
    assert.throws(() => run(script, target, target), { status: 1 });
  }
});

test("missing and slash workspace roots pin the source parent and never approve a destination parent", async () => {
  for (const root of [null, "/"]) {
    const { view, env, cx, slot, measure } = await focusViewer(focusFile("/repo/a.md", root));
    measure();
    const held = holdVerification(env);
    view.followLink("nested/b.md", cx);
    view.syncViewer(cx);
    assert.equal(held[0].args[3], "/repo");
    assert.match(held[0].args[1], /os\.path\.realpath\(p, strict=True\)/);
    assert.match(held[0].args[1], /os\.path\.samestat/);
    assert.match(held[0].args[1], /os\.path\.isdir/);
    assert.match(held[0].args[1], /os\.path\.isfile/);
    assert.match(held[0].args[1], /os\.access/);
    held[0].allow("/elsewhere/b.md", "/repo");
    await flush();
    assert.ok(view.linkBlocked);
    assert.equal(slot(), undefined);
    view.openFile(focusFile("/a.md", root), cx);
    view.syncViewer(cx);
    view.followLink("nested/b.md", cx);
    assert.equal(view.viewerEntry().file.path, "/a.md");
    await view.close();
  }
});

test("poll verification freezes the epoch, denies legacy snapshots, and revokes immediately on rejection", async () => {
  const { view, env, cx, dock, host, slot, measure, draw } = await focusViewer();
  measure();
  view.followLink("b.md", cx);
  view.syncViewer(cx);
  await flush();
  const held = holdVerification(env);
  const { docVersion: version, viewerEpoch } = slot();
  env.store.set(dock.DOCK_STATE_KEY, {
    docs: { v: { ready: true, filePath: "/repo/b.md" } }, snapshots: { v: "/app/cache/old.png" },
  });
  assert.doesNotMatch(strings(draw()), /old\.png/);
  assert.ok(view.sendNativeCommand("web.findOpen").queued);
  view.readFile(cx, { poll: true });
  view.readFile(cx, { forceImages: true });
  view.syncDockSlotFast();
  measure();
  assert.equal(slot().docVersion, version);
  assert.equal(held.length, 1);
  held[0].allow();
  await flush();
  assert.equal(slot().viewerEpoch, viewerEpoch + 1, "one queued refresh");
  assert.equal(slot().commands.length, 0, "epoch change discards suspended commands");
  view.sendNativeCommand("web.findOpen");
  view._shownDockSnap = { path: "old.png" };
  view.readFile(cx, { poll: true });
  assert.equal(view.fileWatch, null);
  assert.equal(slot().commands.length, 1);
  assert.equal(host.collectSlots()[0].commands, null);
  env.ran.length = 0;
  held[1].deny();
  await flush();
  assert.equal(slot(), undefined);
  assert.equal(view._shownDockSnap, null);
  assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
  assert.ok(findById(draw(), "viewer-link-blocked"));
  assert.equal(findById(draw(), "viewer-view-code"), null);
  await view.close();
});

test("stationary Markdown, structured and notebook switches reuse measurements and expire commands once per direction", async () => {
  for (const [ext, preview, code, kind] of [
    ["md", "viewer-view-preview", "viewer-view-code", "markdown"],
    ["json", "viewer-view-preview", "viewer-view-code", "tree"],
    ["ipynb", "viewer-native-nb-view", "viewer-native-nb-source", "notebook"],
  ]) {
    const { view, env, host, slot, measure, button, node } = await focusViewer(focusFile("/repo/doc." + ext));
    measure();
    const id = node().elementId;
    const original = slot();
    for (const [next, expected] of [[code, "code"], [preview, kind]]) {
      const epoch = view.nativeDocRev;
      view._shownDockSnap = view._optimisticToc = view._optimisticWrap = {};
      assert.ok(view.sendNativeCommand("web.findOpen").queued);
      env.ran.length = 0;
      button(next);
      assert.equal(view.nativeDocRev, epoch + 1);
      assert.equal(host.collectSlots()[0].kind, expected);
      assert.equal(node().elementId, id);
      assert.deepEqual(slot().size, original.size);
      assert.deepEqual(slot().bounds, original.bounds);
      assert.equal(slot().commands.length, 0);
      assert.equal(view._shownDockSnap, null);
      assert.equal(view._optimisticToc, null);
      assert.equal(view._optimisticWrap, null);
      assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
      env.ran.length = 0;
      button(next);
      assert.equal(view.nativeDocRev, epoch + 1);
      assert.equal(env.ran.length, 0);
    }
    await view.close();
  }
});

test("Retry and engine re-entry request a fresh measurement without waiting for a pointer", async () => {
  const { view, env, host, node, button, slot, cx } = await focusViewer();
  let id = node().elementId;
  button("viewer-view-code");
  assert.notEqual(node().elementId, id);
  id = node().elementId;
  view.retryNative(cx);
  const measured = node();
  view.syncDockSlotFast();
  assert.notEqual(measured.elementId, id);
  assert.equal(node().elementId, measured.elementId);
  env.ran.length = 0;
  measured.handlers.on_size_change({ width: 930, height: 663 }, cx);
  assert.equal(host.collectSlots()[0].kind, "code");
  assert.equal(slot().bounds, undefined);
  assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
  env.ran.length = 0;
  view.setNativeFallback(true, cx);
  assert.equal(slot(), undefined);
  assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
  view.setNativeFallback(false, cx);
  assert.notEqual(node().elementId, measured.elementId);
  node().handlers.on_size_change({ width: 930, height: 663 }, cx);
  assert.equal(host.collectSlots()[0].kind, "code");
  await view.close();
});

test("trusted preflush uses the same Markdown and structured modes as the destination", async () => {
  const { view, cx, slot, button, measure } = await focusViewer();
  measure();
  button("viewer-view-code");
  for (const path of ["/repo/b.md", "/repo/doc.json", "/repo/data.json"]) {
    view.openFile(focusFile(path), cx);
    const { kind, viewerEpoch } = slot();
    view.syncViewer(cx);
    assert.equal(kind, path.endsWith("doc.json") ? "tree" : "code");
    assert.equal(slot().kind, kind);
    assert.equal(slot().viewerEpoch, viewerEpoch);
    if (kind === "tree") button("viewer-view-code");
  }
  view.markdownDefault = "code";
  view.setViewer("v", { markdown: null });
  view.syncDockSlotFast();
  assert.equal(slot().mdDefault, "code");
  view.openFile(focusFile("/repo/default.md"), cx);
  assert.equal(slot().kind, "code");
  await view.close();
});

test("SSH stages on every native entry and kind change, keeps a pathless live slot and retries failed transfers", async () => {
  const { view, env, cx, host, dock, slot, button, measure, draw } = await focusViewer();
  measure();
  const calls = [];
  const stage = view.remoteStage = {
    dirPath: "/app/cache/remote-stage-abc123",
    retired: 0,
    retirePrevious() {
      assert.equal(slot().filePath, this.stagedPath);
      this.retired++;
    },
    reset() { this.stagedKey = this.stagedPath = null; },
    sync(file, kind, opts) {
      this.error = null;
      return new Promise(resolve => calls.push({ kind, file, opts, unchanged: () => resolve({ unchanged: true }), finish: (fail = false) => {
        if (!opts.current()) return resolve(null);
        if (fail) this.error = "Transfer error";
        else {
          this.stagedPath = this.dirPath + "/stage-" + calls.length;
          this.stagedKey = JSON.stringify([file.on, file.root, file.path, kind]);
          this.version = String(calls.length);
        }
        resolve({ changed: true });
      }}));
    },
  };
  view.sendNativeCommand("web.findOpen");
  view.openFile(focusFile("/srv/doc.md", "/srv", "ssh"), cx);
  view.syncViewer(cx);
  const pending = kind => {
    assert.equal(calls.at(-1).kind, kind);
    assert.deepEqual(Array.from(host.collectBatch().liveSlotIds), ["v"]);
    assert.equal(host.collectSlots().length, 0);
    assert.equal(slot().size.width, 930);
    for (const key of ["kind", "filePath", "fileRoot", "logicalId", "logicalRoot", "logicalPath", "remoteMachine", "commands", "command", "label"])
      assert.ok(!(key in slot()), key);
    view.openFind(cx);
    assert.equal(findById(draw(), "viewer-find-popup-v"), null);
    assert.equal(view.sendNativeCommand("web.findOpen").queued, false);
  };
  pending("markdown");
  calls[0].finish();
  await flush();
  assert.equal(host.collectSlots()[0].filePath, stage.stagedPath);
  const rev = view.nativeDocRev;
  button("viewer-view-code");
  pending("code");
  calls[1].finish();
  await flush();
  assert.equal(view.nativeDocRev, rev + 1);
  assert.equal(host.collectSlots()[0].kind, "code");
  assert.equal(stage.retired, 0, "the helper may still be reading the previous private file");
  env.store.set(dock.DOCK_STATE_KEY, { visibleSlots: ["v"], docs: { v: {
    kind: "code", ready: true, filePath: stage.stagedPath, logicalId: slot().logicalId, viewerEpoch: view.nativeDocRev,
  } } });
  view.reconcileNativePending(cx);
  assert.equal(stage.retired, 1, "retire only after the replacement is visible");
  button("viewer-view-preview");
  pending("markdown");
  view.setNativeFallback(true, cx);
  calls[2].finish();
  await flush();
  assert.equal(slot(), undefined);
  view.setNativeFallback(false, cx);
  assert.equal(calls.length, 4);
  measure();
  pending("markdown");
  calls[3].finish(true);
  await flush();
  assert.ok(view.viewerEntry().failed);
  button("viewer-remote-retry");
  assert.equal(calls.length, 5);
  env.ran.length = 0;
  calls[4].finish();
  await flush();
  assert.equal(view.viewerEntry().failed, false);
  assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
  assert.equal(host.collectSlots()[0].kind, "markdown");
  const previous = stage.stagedPath;
  assert.ok(view.sendNativeCommand("web.findOpen").queued);
  view.readFile(cx, { poll: true });
  assert.equal(host.collectSlots()[0].commands, null);
  calls.at(-1).unchanged();
  await flush();
  assert.equal(host.collectSlots()[0].command.name, "web.findOpen");
  view.readFile(cx, { poll: true });
  calls.at(-1).finish();
  await flush();
  assert.notEqual(stage.stagedPath, previous);
  assert.equal(slot().commands.length, 0, "a replacement stage retires commands");
  stage.stagedKey = JSON.stringify(["ssh", "/other", "/srv/doc.md", "markdown"]);
  view.syncDockSlotFast();
  assert.equal(env.store.get(dock.DOCK_SLOTS_KEY).v.kind, undefined);
  await view.close();
});

test("helper keyboard keeps the watchdog running and a matching snapshot leaves recovery in the header", async () => {
  const { view, env, host, dock, measure, draw, cx } = await focusViewer();
  measure();
  env.active = false;
  assert.equal(view.canWaitForNativePreview(), false);
  host.handleCommand("keyboard-on");
  assert.equal(view.canWaitForNativePreview(), true);
  const state = {
    visibleSlots: ["v"], docs: { v: { kind: "markdown", ready: true, viewerEpoch: 99, logicalId: "local:/repo/a.md" } },
    snapshotDocs: { v: { logicalId: "local:/repo/a.md", kind: "markdown", docVersion: String(view.nativeDocRev), path: "/app/cache/shot.png" } },
  };
  env.store.set(dock.DOCK_STATE_KEY, state);
  view.reconcileNativePending(cx, { restart: true });
  env.timers.pop()();
  assert.ok(view._nativeStalled);
  assert.match(strings(draw()), /shot.png/);
  assert.ok(findById(draw(), "viewer-header-retry"));
  assert.ok(findById(draw(), "viewer-header-legacy"));
  state.docs.v.viewerEpoch = view.nativeDocRev;
  state.visibleSlots = [];
  view.reconcileNativePending(cx);
  assert.ok(view._nativeStalled);
  state.visibleSlots = ["v"];
  state.docs.v.filePath = "/repo/other.md";
  view.reconcileNativePending(cx);
  assert.ok(view._nativeStalled);
  state.docs.v.filePath = "/repo/a.md";
  view.reconcileNativePending(cx);
  assert.equal(view._nativeStalled, false);
  await view.close();
});

test("pendingLinks deduplication follows helper run, slot, epoch and source identity", async () => {
  const { view, env, dock, cx } = await focusViewer();
  const paths = [];
  view.followLink = path => paths.push(path);
  const send = (run, seq, viewerEpoch = view.nativeDocRev, sourceLogicalId = "local:/repo/a.md") => {
    env.store.set(dock.DOCK_STATE_KEY, { run, pendingLinks: { v: { seq, viewerEpoch, sourceLogicalId, path: "/repo/b.md" } } });
    view.consumeNativePendingLink(cx);
  };
  send("one", 7);
  send("one", 7);
  send("two", 1);
  send("two", 8, 99);
  send("two", 8, view.nativeDocRev, "local:/wrong");
  assert.equal(paths.length, 2);
  view.retryNative(cx);
  send("two", 1);
  assert.equal(paths.length, 3);
  await view.close();
});

test("stale geometry from a moved window, pane, layout or space cannot update the current slot", async () => {
  const { view, env, node, measure, slot, frame, cx } = await focusViewer();
  measure();
  const old = node();
  const report = () => old.handlers.on_size_change({ width: 111, height: 222 }, cx);
  env.spaces[0].id = "other";
  report();
  env.spaces[0].id = "s";
  env.layout.padding = 8;
  report();
  delete env.layout.padding;
  view.setViewer("v", { pane: "sibling" });
  report();
  view.setViewer("v", { pane: "p" });
  frame.y++;
  report();
  assert.equal(slot().size.width, 930);
  const moved = node();
  assert.notEqual(moved.elementId, old.elementId);
  assert.equal(slot().size, undefined);
  moved.handlers.on_size_change({ width: 840, height: 610 }, cx);
  assert.equal(slot().size.width, 840);
  await view.close();
});

test("restored unverified links register only layout, skip watches and readers, and discard verification after close", async () => {
  const file = focusFile("/repo/nested/a.js");
  const env = makeEnv({
    file, props: { mode: "viewer", viewer: "v", space: "s", file, fromLink: true, navId: 16 },
    sharedInit: { layout: "echo", [filesMod + ".native-preview"]: true,
      [filesMod + ".dock-slots"]: { v: { kind: "code", filePath: "/old", label: "old", logicalId: "local:/old",
        fileRoot: "/old", commands: [{ name: "web.copyAll" }], size: { width: 880, height: 640 } } } },
  });
  env.focused.tab = "t";
  env.spaces[0].tabs = [{ id: "t", active: true }];
  env.panes = [{ tab: "t", pane: "p1", mod: filesMod }];
  const held = holdVerification(env);
  const { Cls, context, loadFile } = await loadMod(env);
  context.window.bounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  context.window.viewport_size = context.window.bounds;
  const dock = (await loadFile(path.join(ROOT, "native-dock.js"))).namespace;
  const host = new dock.NativePreviewHostController();
  const view = new Cls();
  view.init(null, env.cx);
  await flush();
  view.render(env.cx);
  view.readHunks(env.cx);
  view.readFile(env.cx);
  const slot = env.store.get(dock.DOCK_SLOTS_KEY).v;
  assert.equal(view.viewerEntry().fromLink, true);
  assert.equal(view.viewerEntry().navId, 16);
  assert.equal(view.fileWatch, null);
  assert.equal(held.length, 1);
  assert.deepEqual(Array.from(host.collectBatch().liveSlotIds), ["v"]);
  assert.equal(host.collectSlots().length, 0);
  for (const field of ["label", "kind", "filePath", "fileRoot", "logicalId", "commands"]) assert.ok(!(field in slot));
  env.ran.length = 0;
  await view.close();
  assert.equal(env.ran.filter(([cmd]) => cmd === filesMod + ".dock-flush").length, 1);
  assert.equal(dock.forgetDockSlot("v"), false);
  held[0].allow();
  await flush();
  assert.ok(!env.execs.some(e => e.bin === "git"));
  assert.ok(!env.reads.some(([p]) => p === file.path));
  assert.equal(env.store.get(dock.DOCK_SLOTS_KEY)?.v, undefined);
});

test("same-path companion reuse replaces its root, and stale text or Git work stops before a second read", async () => {
  const file = focusFile("/repo/docs/a.js");
  const { view, env, cx, slot, measure } = await focusViewer(file, { companion: true });
  measure();
  const held = holdVerification(env);
  view.openFile(focusFile(file.path, "/repo/docs"), cx, { fromLink: true });
  view.syncViewer(cx);
  assert.equal(held[0].args[3], "/repo/docs");
  view.openBeside(focusFile(file.path, "/repo"), { space: "s", tab: "t" }, cx);
  held[0].allow();
  await flush();
  view.syncViewer(cx);
  assert.equal(slot().fileRoot, "/repo");
  assert.equal(slot().confinedToRoot, false);
  assert.ok(!env.ran.some(([cmd]) => cmd === "tab.rename"));
  const pending = [];
  env.readGate = new Map([[file.path, pending]]);
  const exec = env.exec;
  let resolveStatus;
  env.exec = (bin, args, opts) => args.includes("status") ? new Promise(resolve => { resolveStatus = resolve; }) : exec(bin, args, opts);
  await flush();
  view.setNativeFallback(true, cx);
  assert.equal(pending.length, 1);
  view.openBeside(focusFile("/repo/docs/b.js"), { space: "s", tab: "t" }, cx);
  pending[0]("stale text");
  resolveStatus(ok(" M a.js"));
  await flush();
  assert.equal(view.text, undefined);
  assert.ok(!env.execs.some(e => e.bin === "git" && e.args.includes("diff")));
  await view.close();
});

test("snapshots flush on actual tab return before either viewer timer can pause", async () => {
  const { view, env, cx } = await world({ props: { mode: "snapshots" },
    sharedInit: { [filesMod + ".native-preview"]: true } });
  const tabs = [];
  view.nativePreview.update = () => tabs.push(env.spaces[0].tabs[0].id);
  for (const id of ["readme", "readme", "terminal", "readme", "readme"]) {
    env.spaces[0].tabs = [{ id, active: true }];
    view.render(cx);
  }
  assert.deepEqual(tabs, ["readme", "terminal", "readme"]);
  await view.close();
});

test("denied navigation renames once on Retry and linked inline images use the same pinned root", async () => {
  const { view, env, cx, button, measure, draw } = await focusViewer();
  measure();
  const held = holdVerification(env);
  view.followLink("nested/b.md", cx);
  view.syncViewer(cx);
  const timer = view.linkVerifySlowTimer;
  held[0].deny();
  await flush();
  const renames = () => env.ran.filter(([cmd]) => cmd === "tab.rename");
  assert.equal(renames().length, 0);
  assert.equal(timer.canceled, true);
  const assertHidden = () => {
    const toolbar = findById(draw(), "viewer-actions");
    assert.ok(toolbar);
    for (const id of ["viewer-open-in", "viewer-open-in-trigger", "viewer-find-popup-v", "viewer-copy",
      "viewer-native-md-copy", "viewer-view-preview", "viewer-view-code"]) {
      assert.equal(findById(toolbar, id), null, id);
    }
  };
  assert.ok(view.linkBlocked);
  assertHidden();
  button("viewer-link-retry");
  assert.equal(view.linkBlocked, null);
  assert.ok(view.isUnverifiedLocalLink() && !view.freezingDisplay());
  assertHidden();
  held[1].allow("/canonical/nested/b.md", "/canonical");
  await flush();
  assert.equal(renames().length, 1);
  assert.equal(renames()[0][1].name, "b.md");
  const images = [];
  view.previewImages.read = async path => images.push(path);
  view.refreshPicture("/repo/nested/out.png", view.file, cx);
  view.refreshPicture("/repo/nested/in.png", view.file, cx);
  assert.deepEqual(held.slice(2).map(call => call.args[3]), ["/canonical", "/canonical"]);
  held[2].deny();
  held[3].allow("/canonical/nested/in.png");
  await flush();
  assert.deepEqual(images, ["/repo/nested/in.png"]);
  await view.close();
});

test("Office and media withdraw immediately on GPUI fallback and remeasure on native return", async () => {
  for (const ext of ["docx", "pptx", "mp4"]) {
    const { view, env, cx, button, measure, slot, dock } = await focusViewer(focusFile("/repo/a." + ext));
    measure();
    const exec = env.exec;
    env.exec = (bin, ...args) => bin === "python3" ? Promise.resolve({ code: 1, stdout: "" }) : exec(bin, ...args);
    const kind = ext === "mp4" ? "media" : "quicklook";
    assert.equal(slot().kind, kind);
    env.store.set(dock.DOCK_STATE_KEY, { docs: { v: { kind, error: "unavailable", viewerEpoch: view.nativeDocRev, logicalId: slot().logicalId } } });
    env.ran.length = 0;
    button(ext === "mp4" ? "viewer-media-fallback-gpui" : "viewer-office-gpui");
    assert.equal(slot(), undefined);
    assert.ok(env.ran.some(([cmd]) => cmd === filesMod + ".dock-flush"));
    const id = view.measurementId;
    if (ext === "mp4") view.setNativeFallback(false, cx);
    else button("viewer-office-ql");
    assert.equal(view.measurementId, id + 1);
    assert.equal(slot().kind, kind);
    assert.equal(slot().bounds, undefined);
    measure();
    assert.equal(slot().size.width, 930);
    await view.close();
  }
});
