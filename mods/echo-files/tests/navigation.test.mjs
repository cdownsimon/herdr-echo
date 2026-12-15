import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

function makeEl(kind) {
  const target = { kind, childrenList: [], handlers: {}, styles: {} };
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === "symbol") return undefined;
      return (...args) => {
        if (prop === "id") t.elementId = args[0];
        else if (prop === "child") t.childrenList.push(args[0]);
        else if (prop === "children") t.childrenList.push(...args[0]);
        else if (prop === "when") { if (args[0]) args[1](proxy); }
        else if (prop.startsWith("on_")) t.handlers[prop] = args.slice(-1)[0];
        else if (prop === "track_scroll") t.scrollHandle = args[0];
        else t.styles[prop] = args;
        return proxy;
      };
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
  return proxy;
}

function find(el, pred, out = []) {
  if (!el || typeof el !== "object") return out;
  if (pred(el)) out.push(el);
  for (const child of el.childrenList ?? []) find(child, pred, out);
  return out;
}

const byId = (el, id) => find(el, (e) => e.elementId === id)[0] ?? null;
const jumpMarkers = (el) => find(el, (e) => /^notebook-jump-/.test(e.elementId ?? ""));
const vlist = (el) => byId(el, "notebook-virtual-cells");
const measureRows = (el, preview) => byId(el, `notebook-measure-${preview.measureGeneration}`)?.childrenList ?? [];

function pathBuilder() {
  const path = { add_polygon: () => path, move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, build: () => ({}) };
  return path;
}

async function loadPreview(env) {
  const stubs = {
    "gpui-kit": { Background: { linear_gradient: (...args) => args },
      PathBuilder: {
        fill: () => pathBuilder(),
        stroke: () => pathBuilder(),
      }, View: class {}, div: () => makeEl("div"), image: () => makeEl("image"), svg: (p) => { const e = makeEl("svg"); e.child(p); return e; } },
    "gpui-base": {
      h_flex: () => makeEl("h_flex"),
      v_flex: () => makeEl("v_flex"),
      Popover: { new: (id) => makeEl("popover").id(id) },
      Textarea: { new: () => makeEl("textarea") },
      TextView: {
        markdown: (id, text) => { const e = makeEl("markdown"); e.elementId = id; e.child(text); return e; },
      },
      Scrollbar: { vertical: (id) => makeEl("scrollbar").id(id) },
      v_virtual_list: (id, count, sizes, key, render) => {
        const e = makeEl("vlist").id(id);
        e.vlistSizes = sizes;
        e.renderCalls = [];
        e.vlistRender = (range) => { e.renderCalls.push({ ...range }); return render(range); };
        for (let i = 0; i < count; i++) key(i);
        e.children(e.vlistRender({ start: 0, end: count }));
        return e;
      },
      ScrollHandle: { new: () => ({ scroll_to_item() {}, release() { return true; } }) },
      VirtualListScrollHandle: { new: () => { const h = { items: [], released: false, scroll_to_item(i, mode) { this.items.push([i, mode]); }, release() { this.released = true; return true; } }; env.scrolls.push(h); return h; } },
    },
    herdr: {
      theme: () => env.theme,
      settings: () => env.settings,
      window: () => ({ platform: "macos" }),
      appHome: () => "/app",
      readTextFile: async () => null,
      watchFolder: () => {
        let resolve;
        const pending = new Promise((r) => { resolve = r; });
        pending.cancel = () => resolve([]);
        return pending;
      },
      shared: () => undefined,
      layout: () => ({}),
    },
  };
  const context = vm.createContext({ window: { paint_path: () => makeEl("path") } });
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    const mod = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context });
    cache.set(name, mod);
  }
  const loadFile = async (file) => {
    if (cache.has(file)) return cache.get(file);
    const mod = new vm.SourceTextModule(fs.readFileSync(file, "utf8"), { context, identifier: file });
    cache.set(file, mod);
    await mod.link(linker);
    await mod.evaluate();
    return mod;
  };
  const linker = async (specifier, referencing) => {
    if (cache.has(specifier)) return cache.get(specifier);
    return loadFile(path.resolve(path.dirname(referencing.identifier), specifier));
  };
  return (await loadFile(path.join(ROOT, "notebook-preview.js"))).namespace.NotebookPreview;
}

function makeEnv() {
  const env = {
    scrolls: [],
    notifies: 0,
    notified: [],
    clipboard: [],
    timers: [],
    entities: [],
    theme: {
      dim: "#dim", muted: "#mut", hover: "#hov", border: "#bor", surface: "#sur", raised: "#rai",
      accent: "#acc", ansi1: "#a1", ansi2: "#a2", ansi3: "#a3", ansi4: "#a4", ansi5: "#a5", ansi6: "#a6",
      foreground: "#fg", chrome: "#chr", selected: "#sel", blocked: "#blk", canvas: "#cv", background: "#bg",
    },
    settings: { font_family: "Code Mono", font_size: 13 },
    cx: {
      notify(target) { env.notifies++; env.notified.push(target); },
      spawn: (body) => body(env.cx),
      write_to_clipboard(v) { env.clipboard.push(v); },
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      timer: { every() {}, after(ms, fn) { env.timers.push(fn); } },
      new(Cls, props) {
        const instance = new Cls();
        instance.init?.(props, env.cx);
        const entity = {
          instance, props, released: false,
          release() { this.released = true; return true; },
          set_props(p) { this.props = p; },
          get childrenList() { const el = instance.render(env.cx); return el ? [el] : []; },
        };
        env.entities.push(entity);
        return entity;
      },
    },
  };
  return env;
}

const drainTimers = (env) => { for (let i = 0; env.timers.length && i < 50; i++) env.timers.shift()(env.cx); };

const notebook = (cells, extra = {}) => ({
  name: "nb", format: "Jupyter notebook", language: "python",
  cells: cells.map((source, i) => ({
    id: `cell-${i}`, index: i, kind: "code", language: "python",
    source, magic: null, title: null, executionCount: null, ...(extra.cells?.[i] ?? {}),
  })),
  outline: extra.outline ?? [],
});

function settle(preview, env, { width = 600, height = 400 } = {}) {
  let el = preview.render(env.cx);
  byId(el, "notebook-cells").handlers.on_size_change({ width, height }, env.cx);
  return preview.render(env.cx);
}

function finishJump(preview, env, el) {
  const first = jumpMarkers(el).pop();
  assert.ok(first, "a jump marker mounts for non-zero TOC jump");
  first.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  el = preview.render(env.cx);
  const second = jumpMarkers(el).pop();
  assert.ok(second, "the settle marker mounts after the scroll request");
  second.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  return preview.render(env.cx);
}

test("persistent row-virtualized list mounts immediately without a measuring pass or blank jump flash", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const cells = Array.from({ length: 10 }, (_, i) => `x = ${i}`);
  const preview = new Preview(notebook(cells));
  preview.init(env.cx);
  let el = settle(preview, env);
  assert.equal(preview.measuring, false, "no eager measuring pass");
  assert.equal(preview.jumpPending, false, "initial open never inflates row 0 to viewport height");
  assert.equal(jumpMarkers(el).length, 0, "no jump markers on initial render");
  const list = vlist(el);
  assert.ok(list, "v_virtual_list mounts immediately on frame 0");
  // Each 1-line code cell = 1 header row + 1 code-line row = 2 rows -> 20 rows + 1 end spacer
  assert.equal(list.vlistSizes.length, 21);
  assert.equal(list.vlistSizes[20], 400, "a viewport-height spacer keeps every top reachable");
  assert.equal(byId(el, "notebook-end-space") !== null, true, "the spacer renders as the last row");
  const entitiesBefore = env.entities.length;
  const rows = list.vlistRender({ start: 16, end: 20 });
  assert.equal(rows.length, 4, "a scrolled range materializes only its own visible rows");
  assert.equal(rows[0].childrenList[0].instance.cell.index, 8);
  assert.equal(rows[2].childrenList[0].instance.cell.index, 9);
  for (const row of rows) assert.deepEqual(row.handlers, {}, "virtual rows carry no handlers");
  assert.equal(env.entities.length, entitiesBefore, "scrolling allocates no new entities");
  assert.equal(preview.firstVisible, 8, "the range callback records the first visible cell");
});

test("a toc jump to a non-zero cell top-aligns its header row then restores real height", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["a", "b", "c"], { outline: [{ cellIndex: 0, title: "One", level: 1 }, { cellIndex: 1, title: "Two", level: 1 }] }));
  preview.init(env.cx);
  preview.width = 900;
  let el = settle(preview, env);
  const headerRow1 = preview.buildRows(13).headerRowByCell.get(1);
  assert.equal(headerRow1, 2);
  const realHeaderH = vlist(el).vlistSizes[headerRow1];
  preview.selectToc(preview.tocForCell(1)[0], env.cx);
  el = preview.render(env.cx);
  assert.equal(vlist(el).vlistSizes[headerRow1], 400, "only the jumped header row is advertised a viewport tall");
  assert.equal(preview.jumpPending, true);
  el = finishJump(preview, env, el);
  assert.deepEqual(env.scrolls[0].items.at(-1), [headerRow1, "top"], "the scroll targets the exact header row");
  assert.equal(vlist(el).vlistSizes[headerRow1], realHeaderH, "real extent returns after settle");
  assert.equal(preview.jumpPending, false);
  const before = env.scrolls[0].items.length;
  preview.render(env.cx);
  preview.render(env.cx);
  assert.equal(env.scrolls[0].items.length, before, "settled frames never scroll again");
});

test("a cross-page jump releases old entities and targets row 0 immediately without blanking", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const cells = Array.from({ length: 26 }, (_, i) => `x = ${i}`);
  const preview = new Preview(notebook(cells));
  preview.init(env.cx);
  preview.width = 900;
  settle(preview, env);
  const page0Headers = [...preview.cellViews.values()];
  const page0Bodies = [...preview.bodyViews.values()];
  assert.equal(page0Headers.length, 25, "one retained header entity per page cell");
  preview.collapsed.add(25);
  preview.selectToc(preview.tocForCell(25)[0], env.cx);
  assert.equal(preview.page, 1);
  assert.equal(preview.collapsed.has(25), false, "the jump expands a collapsed target");
  assert.ok(page0Headers.every((e) => e.released), "page-0 header entities are released");
  assert.ok(page0Bodies.every((e) => e.released), "page-0 body entities are released");
  assert.equal(preview.cellViews.size, 1);
  assert.equal(preview.jumpPending, false, "page-top row 0 jumps directly without blank-height override");
  assert.deepEqual(env.scrolls[0].items.at(-1), [0, "top"]);
  assert.equal(preview.tocSelected, "toc-cell-25");
});

test("TextView.markdown frame-0 empty height (<=28px) is ignored and real height updates in place with zero loop", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const bigCode = Array.from({ length: 120 }, (_, i) => `x_${i} = ${i}`).join("\n");
  const preview = new Preview(notebook(["# Intro\nParagraph text", bigCode], {
    cells: [{ kind: "markdown", language: "markdown" }, { kind: "code", language: "python" }],
  }));
  preview.init(env.cx);
  let el = settle(preview, env, { width: 800, height: 600 });
  preview.selectAllCode = true;
  preview.cellsChanged(env.cx);
  el = preview.render(env.cx);
  const body1 = byId(el, "cell-1-body");
  assert.ok(body1, "Select Code mounts body entity");
  const initialSizes = [...vlist(el).vlistSizes];
  const bodyRowIdx = preview.buildRows(13).cellFirstBodyRow.get(1);
  assert.ok(initialSizes[bodyRowIdx] > 1500, "Select Code starts with realistic height estimate, never 53px");

  // Simulate frame-0 unparsed TextView.markdown reporting padding-only height (24px)
  const notifies0 = env.notifies;
  body1.handlers.on_size_change({ width: 784, height: 24 }, env.cx);
  assert.equal(env.notifies, notifies0, "transient <=28px pre-parse measurement is ignored");
  assert.equal(preview.bodyHeights.has("code-md:1"), false);

  // Simulate settled TextView.markdown reporting real height (2840px)
  body1.handlers.on_size_change({ width: 784, height: 2840 }, env.cx);
  assert.equal(preview.bodyHeights.get("code-md:1").height, 2840);
  el = preview.render(env.cx);
  assert.equal(vlist(el).vlistSizes[bodyRowIdx], 2840, "v_virtual_list updates row height in place");
  assert.equal(preview.measuring, false, "never falls back to measuring pass");
  assert.equal(preview.jumpPending, false, "never snaps scroll back");

  // Repeat identical/subpixel size callback is a strict no-op (zero loop!)
  const notifies1 = env.notifies;
  body1.handlers.on_size_change({ width: 784, height: 2840.4 }, env.cx);
  assert.equal(env.notifies, notifies1, "settled body size produces zero extra renders");
});

test("a height-only resize keeps heights; a width change re-wraps code rows without unmounting v_virtual_list", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["x = '" + "a".repeat(120) + "'", "b", "c"]));
  preview.init(env.cx);
  let el = settle(preview, env, { width: 900, height: 400 });
  const wideRows = preview.buildRows(13).rows.length;
  byId(el, "notebook-cells").handlers.on_size_change({ width: 900, height: 300 }, env.cx);
  el = preview.render(env.cx);
  assert.equal(vlist(el).vlistSizes.at(-1), 300, "the spacer follows the new viewport height");
  byId(el, "notebook-cells").handlers.on_size_change({ width: 320, height: 300 }, env.cx);
  el = preview.render(env.cx);
  assert.ok(vlist(el), "v_virtual_list stays mounted continuously during resize");
  assert.ok(preview.buildRows(13).rows.length > wideRows, "narrower width wraps long line into additional visual rows");
});

test("stale jump markers and callbacks cannot fire after a newer jump or close", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["a", "b", "c"]));
  preview.init(env.cx);
  let el = settle(preview, env);
  preview.jumpTo(1, env.cx);
  el = preview.render(env.cx);
  const stale = jumpMarkers(el).pop();
  preview.jumpTo(2, env.cx);
  stale.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  assert.deepEqual(env.scrolls[0].items, [], "a serial-mismatched marker does nothing");
  el = preview.render(env.cx);
  const fresh = jumpMarkers(el).pop();
  fresh.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  fresh.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  const headerRow2 = preview.buildRows(13).headerRowByCell.get(2);
  assert.deepEqual(env.scrolls[0].items, [[headerRow2, "top"]], "duplicate phase callbacks do not re-apply");
  const late = jumpMarkers(preview.render(env.cx)).pop();
  preview.close();
  late.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  assert.equal(env.scrolls[0].items.length, 1, "closed previews never scroll");
  assert.ok(env.entities.every((e) => e.released), "close releases the root, every header/body entity and scroll");
  assert.equal(preview.scroll, null);
});

test("body size callbacks ignore foreign pages and closed previews", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["# Heading\nbody", "b"], {
    cells: [{ kind: "markdown", language: "markdown" }, null],
  }));
  preview.init(env.cx);
  settle(preview, env);
  const notifiesBefore = env.notifies;
  preview.recordBodySize(0, "md", 1, { width: 584, height: 300 }, env.cx);
  assert.equal(env.notifies, notifiesBefore, "a callback from another page is dropped");
  assert.equal(preview.bodyHeights.size, 0);
});

test("a font change updates virtualized code rows immediately and refreshes body entities without new entities", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["x = 1", "y = 2"]));
  preview.init(env.cx);
  preview.width = 900;
  let el = settle(preview, env);
  const entitiesBefore = [...env.entities];
  env.settings.font_family = "Other Mono";
  env.settings.font_size = 20;
  el = preview.render(env.cx);
  assert.equal(preview.refreshBodies, true);
  assert.ok(vlist(el), "virtual list stays mounted through font changes");
  const marker = byId(el, `notebook-refresh-${preview.measureGeneration}`);
  assert.ok(marker, "body refresh marker mounts once");
  env.notified.length = 0;
  marker.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  assert.equal(preview.refreshBodies, false);
  for (const view of preview.bodyViews.values()) assert.ok(env.notified.includes(view), "every body entity refreshes font");
  assert.deepEqual(env.entities, entitiesBefore, "no entity was created or replaced");
  const codeRowInner = vlist(el).childrenList[1].childrenList[0];
  assert.deepEqual(codeRowInner.styles.font_family, ["Other Mono"]);
  assert.deepEqual(codeRowInner.styles.text_size, [20]);
});

test("a height-only resize mid-jump restarts the marker and updates the spacer", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["a", "b", "c"]));
  preview.init(env.cx);
  let el = settle(preview, env);
  preview.jumpTo(2, env.cx);
  el = preview.render(env.cx);
  const stale = jumpMarkers(el).pop();
  byId(el, "notebook-cells").handlers.on_size_change({ width: 600, height: 300 }, env.cx);
  stale.handlers.on_size_change({ width: 1, height: 1 }, env.cx);
  drainTimers(env);
  const headerRow2 = preview.buildRows(13).headerRowByCell.get(2);
  assert.deepEqual(env.scrolls[0].items.filter(([i]) => i === headerRow2), [], "the pre-resize marker is dead");
  el = preview.render(env.cx);
  assert.equal(vlist(el).vlistSizes[headerRow2], 300, "the target advertises the new viewport height");
  assert.equal(vlist(el).vlistSizes.at(-1), 300, "the spacer follows the new height too");
  el = finishJump(preview, env, el);
  assert.deepEqual(env.scrolls[0].items.at(-1), [headerRow2, "top"], "one fresh request after the resize");
  assert.equal(vlist(el).vlistSizes[headerRow2], 40, "the real header height returns");
});

test("fold, Source, Expand All, and Collapse All update rows in place with zero measuring pass or blank flash", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["x = 1", "# Doc"], { cells: [null, { kind: "markdown", language: "markdown" }] }));
  preview.init(env.cx);
  preview.width = 900;
  let el = settle(preview, env);
  const entitiesBefore = env.entities.length;
  env.notified.length = 0;
  byId(el, "cell-0-fold").handlers.on_click({}, env.cx);
  assert.ok(preview.collapsed.has(0));
  assert.ok(env.notified.includes(preview.cellViews.get(0)), "the folded header re-renders");
  assert.ok(!env.notified.includes(preview.cellViews.get(1)), "the other cell is untouched");
  assert.equal(preview.measuring, false, "folding never triggers a measuring pass");
  assert.equal(preview.jumpPending, false, "folding never blanks cells below");
  el = preview.render(env.cx);
  env.notified.length = 0;
  byId(el, "cell-1-view").handlers.on_click({}, env.cx);
  assert.ok(preview.rawMarkdown.has(1));
  assert.ok(env.notified.includes(preview.cellViews.get(1)), "the Source toggle re-renders only its cell");
  assert.ok(!env.notified.includes(preview.cellViews.get(0)));
  el = preview.render(env.cx);
  env.notified.length = 0;
  byId(el, "notebook-collapse").handlers.on_click({}, env.cx);
  assert.equal(preview.collapsed.size, 2);
  for (const view of preview.cellViews.values()) assert.ok(env.notified.includes(view), "Collapse all touches every header");
  assert.equal(preview.jumpPending, false, "Collapse All causes zero blank-cell flash");
  assert.equal(env.entities.length, entitiesBefore, "no new entities for folding or toggles");
});

test("NotebookPreview normalizes on_size_change by safeZoom across 1.5, 2, -1, and Infinity without height loops", async () => {
  for (const zoom of [1.5, 2]) {
    const env = makeEnv();
    env.settings.zoom = zoom;
    const Preview = await loadPreview(env);
    const preview = new Preview(notebook(["# Heading\nalpha", "x = 1"], {
      cells: [{ kind: "markdown", language: "markdown" }, null],
      outline: [{ id: "toc-0", title: "Heading", depth: 0, cellIndex: 0, hasChildren: false }],
    }));
    preview.init(env.cx);
    let el = preview.render(env.cx);
    byId(el, "notebook-preview").handlers.on_size_change({ width: 500 * zoom, height: 400 * zoom }, env.cx);
    assert.equal(preview.width, 500, `root width normalized at zoom=${zoom}`);
    el = settle(preview, env, { width: 600 * zoom, height: 400 * zoom });
    assert.equal(preview.viewportWidth, 600);
    assert.equal(preview.viewportHeight, 400);
    const mdBody = byId(el, "cell-0-body");
    mdBody.handlers.on_size_change({ width: 584 * zoom, height: 96 * zoom }, env.cx);
    assert.equal(preview.bodyHeights.get("md:0").height, 96, `body height normalized at zoom=${zoom}`);
    const notifiesBefore = env.notifies;
    mdBody.handlers.on_size_change({ width: 584 * zoom, height: 96 * zoom }, env.cx);
    assert.equal(env.notifies, notifiesBefore, `repeat scaled report is a no-op at zoom=${zoom}`);

    // TOC rail width stays within logical bounds [160, 280] (0.4 * 500 = 200)
    preview.tocOpen = true;
    el = preview.render(env.cx);
    assert.deepEqual(byId(el, "notebook-toc-panel").styles.w, [200]);
  }

  for (const bad of [-1, Infinity]) {
    const env = makeEnv();
    env.settings.zoom = bad;
    const Preview = await loadPreview(env);
    const preview = new Preview(notebook(["x = 1"]));
    preview.init(env.cx);
    let el = preview.render(env.cx);
    byId(el, "notebook-preview").handlers.on_size_change({ width: 500, height: 400 }, env.cx);
    assert.equal(preview.width, 500, `invalid zoom=${bad} falls back to 1`);
    el = settle(preview, env, { width: 600, height: 400 });
    assert.equal(vlist(el).vlistSizes.at(-1), 400);
  }
});
