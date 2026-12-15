import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

const THEME = Object.fromEntries(
  [
    "ansi0", "ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6",
    "dim", "muted", "foreground", "background", "surface", "raised",
    "hover", "border", "accent", "accent_foreground", "blocked",
    "solid", "solid_foreground", "input", "chrome", "canvas", "popover", "selected",
  ].map((k) => [k, `#${k.slice(0, 6).padEnd(6, "0")}`]),
);

function pathBuilder() {
  const p = {
    add_polygon: () => p, move_to: () => p, line_to: () => p,
    arc_to: () => p, close: () => p, build: () => ({}),
  };
  return p;
}

function makeElement(kind) {
  const target = { kind, childrenList: [], handlers: {}, actions: {}, styles: {} };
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
        else if (prop === "on_mouse_down") t.handlers[`down-${args[0]}`] = args[1];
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

function findById(el, id) {
  if (!el || typeof el !== "object") return null;
  if (el.elementId === id) return el;
  for (const child of el.childrenList ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function findAll(el, pred, out = []) {
  if (!el || typeof el !== "object") return out;
  if (pred(el)) out.push(el);
  for (const child of el.childrenList ?? []) findAll(child, pred, out);
  return out;
}

function textOf(el) {
  if (el == null) return "";
  if (typeof el === "string") return el;
  if (typeof el !== "object") return "";
  return (el.childrenList ?? []).map(textOf).join(" ");
}

function click(el, cx) {
  assert.ok(el?.handlers?.on_click, `element ${el?.elementId} is not clickable`);
  el.handlers.on_click({ click_count: 1 }, cx);
}

const flush = () => new Promise((r) => setTimeout(r, 15));

function makeEnv({ file, texts = {}, sharedInit = {}, execHandler, visible = true } = {}) {
  const env = {
    props: { mode: "viewer", viewer: "v", file, space: "s" },
    texts: { ...texts },
    store: new Map(Object.entries(sharedInit)),
    execs: [],
    clipboard: [],
    timers: [],
    intervals: [],
    keyBinds: [],
    notifies: 0,
    visible,
    theme: { ...THEME },
    settings: { font_family: "Code", font_size: 14, nativePreview: false },
    focused: { space: "s", tab: "tab1", pane: "p1", cwd: "/repo" },
    panes: [{ pane: "p1", tab: "tab1", mod: "echo-files", cwd: "/repo" }],
    spaces: [{ id: "s", active: true, folder: "/repo", machine: null, tabs: [{ id: "tab1", active: true }] }],
    layout: {},
  };
  env.exec = (bin, args = [], opts = {}) => {
    const rec = { bin, args: [...args], opts };
    env.execs.push(rec);
    if (execHandler) {
      const out = execHandler(bin, args, opts, rec);
      if (out !== undefined) return Promise.resolve(out);
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  env.cx = {
    notify() { env.notifies++; },
    spawn(fn) { fn(env.cx); return { cancel() {}, is_done() { return false; } }; },
    timer: {
      every(ms, fn) {
        const task = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
        env.intervals.push(task);
        return task;
      },
      after(ms, fn) {
        const task = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
        env.timers.push(task);
        return task;
      },
    },
    focus_handle() {
      return { focused: false, released: false, focus() { this.focused = true; }, is_focused() { return this.focused; }, release() { this.released = true; return true; } };
    },
    bind_keys(bindings) { env.keyBinds.push(...bindings); },
    stop_propagation() {},
    write_to_clipboard(text) { env.clipboard.push(text); },
    open_url() {},
    new(Cls, props) {
      const instance = new Cls();
      instance.init?.(props, env.cx);
      return {
        instance,
        release() {},
        get childrenList() { const el = instance.render(env.cx); return el ? [el] : []; },
      };
    },
  };
  return env;
}

async function loadModules(env) {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, Date, Math, Number, String, Boolean, Array, Object, Set, Map, WeakMap, JSON, RegExp, Error, Promise,
    window: { paint_path: () => makeElement("path") },
    localStorage: { getItem: () => null, setItem() {} },
  });
  const state = (opts = {}) => ({
    opts, text: opts.value ?? "", released: false, events: {}, selection: { start: 0, end: 0 },
    value() { return this.text; },
    set_value(v) { this.text = v; },
    on(ev, fn) { this.events[ev] = fn; },
    focus() {},
    selected_range() { return { ...this.selection }; },
    set_selected_range(r) { this.selection = { ...r }; },
    release() { this.released = true; return true; },
  });
  const stubs = {
    herdr: {
      appHome: () => env.appHome ?? "/app",
      home: () => "/home/u",
      checking: () => false,
      exec: (...a) => env.exec(...a),
      focused: () => env.focused,
      layout: () => env.layout,
      panes: () => env.panes,
      props: () => env.props,
      readTextFile: (p) => Promise.resolve(env.texts[p] ?? null),
      run: (...a) => env.onRun?.(...a),
      setShared: (k, v) => { env.store.set(k, v); return null; },
      shared: (k) => env.store.get(k),
      spaces: () => env.spaces,
      settings: () => env.settings,
      theme: () => env.theme,
      window: Object.assign(() => ({ platform: "macos", visible: env.visible, zoom: 1 }), { paint_path: () => makeElement("path") }),
      nextCommand: () => new Promise(() => {}),
      openOverlay: () => "ov1",
      closeOverlay: () => {},
      watchFolder: (dir) => (typeof env.watchFolder === "function" ? env.watchFolder(dir) : Object.assign(new Promise(() => {}), { cancel() {} })),
      agents: () => [],
      knownAgents: async () => [],
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      terminals: () => [],
    },
    "gpui-kit": {
      View: class {},
      div: () => makeElement("div"),
      svg: (p) => makeElement("svg").child(`svg:${p}`),
      image: (p) => makeElement("image").child(`image:${p}`),
      Background: { linear_gradient: (...a) => a },
      PathBuilder: { fill: pathBuilder, stroke: pathBuilder },
    },
    "gpui-base": {
      h_flex: () => makeElement("h_flex"),
      v_flex: () => makeElement("v_flex"),
      Editor: { new: (s) => makeElement("editor").child(s.text) },
      EditorState: { new: state },
      Input: { new: () => makeElement("input") },
      InputState: { new: state },
      Textarea: { new: () => makeElement("textarea") },
      TextareaState: { new: state },
      Popover: { new: (id) => makeElement("popover").id(id) },
      Button: { new: (id) => makeElement("button").id(id) },
      EmptyButton: { new: (id) => makeElement("button").id(id) },
      Scrollbar: { vertical: (id) => makeElement("scrollbar").id(`sb-${id}`) },
      ScrollHandle: {
        new: () => {
          if (env.rendering) throw new Error("ScrollHandle.new() cannot run during render");
          return { calls: [], scroll_to_item(i) { this.calls.push(i); }, release() { this.released = true; } };
        },
      },
      VirtualListScrollHandle: {
        new: () => {
          if (env.rendering) throw new Error("VirtualListScrollHandle.new() cannot run during render");
          return { calls: [], scroll_to_item(i, a) { this.calls.push([i, a]); }, release() { this.released = true; } };
        },
      },
      TextView: { markdown: (id, text) => makeElement("markdown").id(id).child(text), html: (id, text) => makeElement("html").id(id).child(text) },
      v_virtual_list: (id, count, _sizes, key, render) => {
        const el = makeElement("v_virtual_list").id(id);
        for (let i = 0; i < count; i++) key(i);
        el.children(render({ start: 0, end: Math.min(count, 60) }));
        return el;
      },
    },
  };

  const cache = new Map();
  function resolveMod(spec, fromDir) {
    if (stubs[spec]) {
      if (!cache.has(spec)) {
        const exp = stubs[spec];
        cache.set(spec, new vm.SyntheticModule(Object.keys(exp), function () {
          for (const [k, v] of Object.entries(exp)) this.setExport(k, v);
        }, { context: ctx }));
      }
      return cache.get(spec);
    }
    const full = path.resolve(fromDir, spec);
    if (!cache.has(full)) {
      cache.set(full, new vm.SourceTextModule(fs.readFileSync(full, "utf8"), { context: ctx, identifier: full }));
    }
    return cache.get(full);
  }
  async function load(entry) {
    const mod = resolveMod(entry, ROOT);
    if (mod.status === "unlinked") {
      await mod.link((s, ref) => resolveMod(s, path.dirname(ref.identifier)));
    }
    if (mod.status === "linked") await mod.evaluate();
    return mod;
  }

  const mainMod = await load("./main.js");
  const structMod = await load("./structured-preview.js");
  const yamlTomlMod = await load("./yaml-toml.js");
  const gridMod = await load("./views/data-grid.js");
  const treeMod = await load("./views/tree-data.js");
  const viewerMod = await load("./views/viewer.js");
  const mediaMod = await load("./media-preview.js");
  const nbPreviewMod = await load("./notebook-preview.js");
  const imageVpMod = await load("./views/image-viewport.js");
  const previewImagesMod = await load("./files/preview-images.js");
  const higUiMod = await load("./hig-ui.js");
  return {
    BetterFiles: mainMod.namespace.default,
    previewImages: previewImagesMod.namespace,
    structured: structMod.namespace,
    yamlToml: yamlTomlMod.namespace,
    grid: gridMod.namespace,
    tree: treeMod.namespace,
    viewer: viewerMod.namespace,
    media: mediaMod.namespace,
    nbPreview: nbPreviewMod.namespace,
    imageViewport: imageVpMod.namespace,
    higUi: higUiMod.namespace,
  };
}

test("structured parsers handle RFC-4180 CSV/TSV, JSONC/JSONL, XML, and Markdown table TSV", async () => {
  const env = makeEnv({});
  const { structured, viewer } = await loadModules(env);

  const csv = '\uFEFFName,Notes,Amount\n"Alice, Jr.","Says ""hi""\nline2",1200\nBob,Plain,350\n';
  const parsedCsv = structured.parseDelimited(csv, ",");
  assert.deepEqual([...parsedCsv.columns], ["Name", "Notes", "Amount"]);
  assert.equal(parsedCsv.rows.length, 2);
  assert.equal(parsedCsv.rows[0][0], "Alice, Jr.");
  assert.equal(parsedCsv.rows[0][1], 'Says "hi"\nline2');
  assert.equal(parsedCsv.rows[1][2], "350");

  const tsv = "colA\tcolB\n1\t2\n";
  const parsedTsv = structured.parseDelimited(tsv, "\t");
  assert.deepEqual([...parsedTsv.columns], ["colA", "colB"]);
  assert.deepEqual(JSON.parse(JSON.stringify(parsedTsv.rows)), [["1", "2"]]);

  const jsonc = `{
    // line comment
    "name": "herdr", /* block */
    "items": [1, 2,],
  }`;
  const jsonTree = structured.parseJsonLike(jsonc, "jsonc");
  assert.equal(jsonTree.kind, "object");
  assert.equal(jsonTree.children[0].key, "name");
  assert.equal(jsonTree.children[0].value, "herdr");

  const jsonl = '{"id":1}\n{"id":2}\n';
  const jsonlTree = structured.parseJsonLike(jsonl, "jsonl");
  assert.equal(jsonlTree.kind, "array");
  assert.equal(jsonlTree.children.length, 2);

  const xml = '<catalog version="2"><book id="b1"><title><![CDATA[Glass & Light]]></title></book></catalog>';
  const xmlTree = structured.parseXml(xml);
  assert.equal(xmlTree.key, "catalog");
  assert.equal(xmlTree.attrs.version, "2");
  assert.equal(xmlTree.children[0].xpath, "/catalog[1]/book[1]");
  assert.equal(xmlTree.children[0].children[0].value, "Glass & Light");

  const mdTable = "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | A\\|B | 99 |\n| Bob | Dev | 88 |";
  assert.equal(viewer.parseMarkdownTableToTsv(mdTable), "Name\tRole\tScore\nAlice\tA|B\t99\nBob\tDev\t88");
});

test("DataGridState sorts 3-state, copies Row/TSV/Markdown, and reveals Find hits", async () => {
  const env = makeEnv({});
  const { grid } = await loadModules(env);

  const dg = new grid.DataGridState({
    badge: "CSV",
    columns: ["Name", "Count"],
    rows: [["Charlie", "20"], ["Alice", "5"], ["Bob", "100"]],
  });
  assert.deepEqual([...dg.numericCols], [false, true]);

  // Asc numeric sort (5, 20, 100 — not lexicographical "100", "20", "5")
  dg.toggleSort(1, env.cx);
  assert.deepEqual([...dg.sortedRows.map((r) => r[0])], ["Alice", "Charlie", "Bob"]);
  // Desc numeric sort
  dg.toggleSort(1, env.cx);
  assert.deepEqual([...dg.sortedRows.map((r) => r[0])], ["Bob", "Charlie", "Alice"]);
  // Back to original order
  dg.toggleSort(1, env.cx);
  assert.deepEqual([...dg.sortedRows.map((r) => r[0])], ["Charlie", "Alice", "Bob"]);

  dg.selectRow(1, env.cx);
  assert.equal(dg.hasSelection(), true);
  assert.equal(dg.selectedText(), "Alice\t5");
  assert.ok(dg.tableAsMarkdown().includes("| --- | ---: |"));

  dg.revealRow(2, "Bob", env.cx);
  assert.equal(dg.findRow, 2);
  assert.equal(dg.scroll.calls.at(-1)[0], 2);
  dg.clearFind(env.cx);
  assert.equal(dg.findRow, -1);
  dg.close();
  assert.equal(dg.closed, true);
});

test("TreeDataState expands, collapses, generates paths, and auto-expands ancestors on Find", async () => {
  const env = makeEnv({});
  const { tree } = await loadModules(env);

  const root = tree.jsonToTree({ service: { deep: { targetKey: "needle-value" } } }, "root", "$");
  const td = new tree.TreeDataState(root, "JSON");

  td.collapseAll(env.cx);
  assert.equal(td.visible.length, 2); // root + service

  const parts = td.searchParts();
  const match = parts.find((p) => p.text.includes("needle-value"));
  assert.ok(match);
  td.revealNode(match.nodeId, "needle", env.cx);

  assert.equal(td.selectedPath(), "$.service.deep.targetKey");
  assert.equal(td.selectedText(), "needle-value");
  assert.ok(td.visible.some((v) => v.node.id === match.nodeId), "ancestors expanded automatically");

  td.expandAll(env.cx);
  assert.ok(td.visible.length >= 4);
  td.close();
  assert.equal(td.closed, true);
});

test("Universal Copy: Markdown selection + Cmd+C + table Copy TSV/MD + linesView range copy + native Editor guard", async () => {
  const mdPath = "/repo/doc.md";
  const mdText = "# Heading\n\nParagraph text here.\n\n| Col1 | Col2 |\n| --- | --- |\n| X | 1 |\n";
  const env = makeEnv({
    file: { path: mdPath, root: "/repo", on: null },
    texts: {
      "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: true } }),
      [mdPath]: mdText,
    },
    sharedInit: { layout: "echo" },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: mdPath, root: "/repo", on: null } }, env.cx);
  await flush();

  // Verify cmd-c binding excludes Input and Editor
  assert.ok(env.keyBinds.some((b) => b.keystroke === "cmd-c" && b.context.includes("!Input") && b.context.includes("!Editor")));

  env.rendering = true;
  let root = view.render(env.cx);
  env.rendering = false;
  const copyBtn = findById(root, "viewer-copy");
  assert.ok(copyBtn, "#viewer-copy present in Markdown preview");
  assert.equal(textOf(copyBtn).trim(), "Copy");

  // Simulate drag-selection inside Markdown TextView
  const mdEls = findAll(root, (el) => el.kind === "markdown");
  assert.ok(mdEls.length >= 1);
  mdEls[0].handlers.on_selection_change({ text: "Paragraph text" }, env.cx);
  root = view.render(env.cx);
  assert.equal(textOf(findById(root, "viewer-copy")).trim(), "Copy Selection");

  // Fire Cmd+C action
  root.actions["echo-files.copy-preview"]({ action: "echo-files.copy-preview" }, env.cx);
  assert.equal(env.clipboard.at(-1), "Paragraph text");

  // Click Copy TSV on the Markdown table card
  const tsvBtn = findAll(root, (el) => String(el.elementId ?? "").endsWith("-copy-tsv"))[0];
  assert.ok(tsvBtn, "Markdown table exposes Copy TSV button");
  click(tsvBtn, env.cx);
  assert.equal(env.clipboard.at(-1), "Col1\tCol2\nX\t1");

  // Switch to Code (gutter linesView) and test click + Shift-click line-range copy
  click(findById(root, "viewer-view-code"), env.cx);
  root = view.render(env.cx);
  const linesWrap = findById(root, "viewer-lines");
  const list = findAll(root, (el) => el.kind === "v_virtual_list")[0];
  assert.ok(linesWrap && list);
  linesWrap.handlers["down-left"]({ modifiers: { shift: false } }, env.cx);
  list.handlers.on_item_click("line-0", env.cx);
  linesWrap.handlers["down-left"]({ modifiers: { shift: true } }, env.cx);
  list.handlers.on_item_click("line-2", env.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(view.selectedLines)), { anchor: 1, start: 1, end: 3 });

  view.copyPreview(env.cx);
  assert.equal(env.clipboard.at(-1), "# Heading\n\nParagraph text here.");

  // Native Editor guard: gutter=false on ordinary .js leaves Editor untouched
  view.gutterOn = false;
  view.file = { path: "/repo/app.js", root: "/repo", on: null };
  view.text = "const x = 1;\n";
  view.code = view.newCode(view.file, view.text);
  assert.equal(view.usesNativeEditor(), true);
  const edRoot = view.render(env.cx);
  assert.equal(findById(edRoot, "viewer-copy"), null);
  assert.equal(edRoot.actions["echo-files.copy-preview"], undefined);

  await view.close();
});

test("Rich .docx Reader resolves extracted cache images directly and PDF Copy Page calls --text", async () => {
  const docxPath = "/repo/spec.docx";
  const session = "rich-view-abc12345";
  const asset = `cache/echo-files/${session}/doc-media-1.png`;
  const env = makeEnv({
    file: { path: docxPath, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) {
        return { code: 0, stdout: JSON.stringify({ session }) };
      }
      if (bin === "python3" && args.includes("--doc")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            version: "v1",
            format: "DOCX",
            markdown: `# Spec\n\n![Diagram](${asset})\n`,
            assets: [asset],
          }),
        };
      }
      if (bin === "python3" && args.includes("--text")) {
        return { code: 0, stdout: JSON.stringify({ page: 1, version: "v1", text: "PDF Page One Text" }) };
      }
      if (bin === "python3" && args[1]?.endsWith("render_pdf.py") && !args.includes("--new") && !args.includes("--close")) {
        return { code: 0, stdout: JSON.stringify({ version: "v1", page: 1, total: 2, asset: "cache/echo-files/pdf-view-12345678/p1.png" }) };
      }
      return { code: 0, stdout: JSON.stringify({ closed: true }) };
    },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: docxPath, root: "/repo", on: null } }, env.cx);
  await flush();

  assert.equal(view.richKind, "doc");
  const root = view.render(env.cx);
  const imgs = findAll(root, (el) => el.kind === "image");
  assert.ok(imgs.some((im) => textOf(im).includes(asset)), ".docx extracted image renders directly");

  // Also test PDF copyPageText
  const pdfFile = { path: "/repo/doc.pdf", root: "/repo", on: null };
  view.viewerFile = pdfFile;
  view.setViewer(view.viewerId, { file: pdfFile });
  view.syncViewer(env.cx);
  await flush();
  // Simulate loaded page on view.pdf
  view.pdf.error = null;
  view.pdf.asset = "cache/echo-files/pdf-view-12345678/p1.png";
  view.pdf.version = "v1";
  view.pdf.shown = 1;
  view.pdf.total = 2;
  await view.pdf.copyPageText(env.cx);
  await flush();
  assert.equal(env.clipboard.at(-1), "PDF Page One Text");
  assert.equal(view.pdf.copiedPage, "Copied");

  await view.close();
});

test("MediaPreview pauses audio on hidden tab and closes session cleanly", async () => {
  const mp4Path = "/repo/clip.mp4";
  const session = "media-view-1234abcd";
  const env = makeEnv({
    file: { path: mp4Path, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) return { code: 0, stdout: JSON.stringify({ session }) };
      if (bin === "python3" && args.includes("--probe")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            kind: "video",
            format: "MP4",
            duration: 5.0,
            width: 640,
            height: 360,
            fps: 24,
            videoCodec: "H264",
            audioCodec: "AAC",
            hasAudio: true,
            hasFfmpeg: true,
            hasAfplay: true,
            poster: `cache/echo-files/${session}/poster.jpg`,
            thumbs: [{ time: 0, asset: `cache/echo-files/${session}/thumb-0.jpg` }],
          }),
        };
      }
      if (bin === "python3" && args.includes("--batch")) {
        return { code: 0, stdout: JSON.stringify({ start: 0, fps: 12, frames: [{ time: 0, asset: `cache/echo-files/${session}/b-1.jpg` }] }) };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: mp4Path, root: "/repo", on: null } }, env.cx);
  await flush();

  assert.ok(view.media);
  assert.equal(view.media.meta.kind, "video");
  view.media.play(env.cx);
  assert.equal(view.media.playing, true);

  // Hiding the window/tab must pause media and call --stop-audio
  env.visible = false;
  view.updateViewer(env.cx);
  assert.equal(view.media.playing, false);
  assert.ok(env.execs.some((e) => e.args.includes("--stop-audio") && e.args.includes(session)));

  env.visible = true;
  await view.close();
  assert.ok(env.execs.some((e) => e.args.includes("--close") && e.args.includes(session)));
});

test("NotebookPreview flashes Copied on cell copy and forwards Markdown selection", async () => {
  const env = makeEnv({});
  const { nbPreview } = await loadModules(env);
  const selections = [];
  const nb = {
    format: "Jupyter",
    cells: [
      { id: "cell-0", index: 0, kind: "markdown", language: "markdown", source: "# Notebook Note", title: null, magic: null, executionCount: null },
      { id: "cell-1", index: 1, kind: "code", language: "python", source: "print(42)", title: null, magic: null, executionCount: 1 },
    ],
  };
  const preview = new nbPreview.NotebookPreview(nb, {
    onSelectionChange: (key, sel) => selections.push([key, sel?.text]),
  });
  preview.init(env.cx);

  const mdCard = preview.renderCell(nb.cells[0], env.theme);
  const mdEl = findAll(mdCard, (el) => el.kind === "markdown")[0];
  mdEl.handlers.on_selection_change({ text: "Notebook Note" }, env.cx);
  assert.deepEqual(selections, [["nb-0", "Notebook Note"]]);

  const codeCard = preview.renderCell(nb.cells[1], env.theme);
  const copyBtn = findById(codeCard, "cell-1-copy");
  assert.equal(textOf(copyBtn).trim(), "Copy");
  click(copyBtn, env.cx);
  assert.equal(env.clipboard.at(-1), "print(42)");
  assert.equal(preview.copiedCell, 1);
  assert.equal(textOf(findById(preview.renderCell(nb.cells[1], env.theme), "cell-1-copy")).trim(), "Copied");

  // Expire 1500ms timer
  env.timers.at(-1).fn(env.cx);
  assert.equal(preview.copiedCell, null);
  preview.close();
});

test("Find works across CSV DataGrid, JSON TreeData, and ZIP Archive views", async () => {
  const csvPath = "/repo/sales.csv";
  const env = makeEnv({
    file: { path: csvPath, root: "/repo", on: null },
    texts: { [csvPath]: "Region,Lead\nEMEA,Ada\nAPAC,Grace\n" },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: csvPath, root: "/repo", on: null } }, env.cx);
  await flush();

  view.openFind(env.cx);
  view.find.input.set_value("grace");
  view.syncFind(env.cx);
  assert.equal(view.find.hits.length, 1);
  assert.equal(view.structuredGrid.findRow, 1);
  env.rendering = true;
  const csvRendered = view.render(env.cx);
  env.rendering = false;
  assert.ok(findById(csvRendered, "dg-root-v"), "CSV renders DataGrid without allocating handles during render");
  view.closeFind(env.cx, false, true);
  assert.equal(view.structuredGrid.findRow, -1);

  // Switch to JSON with collapsed deeply nested value
  const jsonPath = "/repo/cfg.json";
  env.texts[jsonPath] = JSON.stringify({ a: { b: { c: { secretToken: "quartz" } } } });
  view.viewerFile = { path: jsonPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile });
  view.syncViewer(env.cx);
  await flush();
  env.rendering = true;
  const jsonRendered = view.render(env.cx);
  env.rendering = false;
  assert.ok(findById(jsonRendered, "td-root-v"), "JSON renders TreeData without allocating handles during render");
  view.structuredTree.collapseAll(env.cx);
  view.openFind(env.cx);
  view.find.input.set_value("quartz");
  view.syncFind(env.cx);
  assert.equal(view.find.hits.length, 1);
  assert.equal(view.structuredTree.selectedPath(), "$.a.b.c.secretToken");
  view.closeFind(env.cx, false, true);
  assert.equal(view.structuredTree.findId, null);

  await view.close();
});

test("Codex parser regressions: CSV, JSONC, JSONL, strict XML + rawXml Copy Value, and Markdown TSV", async () => {
  const env = makeEnv({});
  const { structured, viewer, tree } = await loadModules(env);

  // CSV: single-column "" record preserved, untrimmed headers kept, column added past row 200 kept, unterminated quote rejected
  const csvEmptyRec = structured.parseDelimited('  Name  \n""\n"Ada"\n', ",");
  assert.deepEqual(csvEmptyRec.columns, ["  Name  "]);
  assert.equal(csvEmptyRec.rows.length, 2);
  assert.deepEqual(csvEmptyRec.rows[0], [""]);
  assert.deepEqual(csvEmptyRec.rows[1], ["Ada"]);

  const lateColLines = ["a"];
  for (let i = 0; i < 205; i++) lateColLines.push(i === 204 ? "v,extraCol" : `r${i}`);
  const csvLateCol = structured.parseDelimited(lateColLines.join("\n"), ",");
  assert.equal(csvLateCol.columns.length, 2);
  assert.equal(csvLateCol.rows[204][1], "extraCol");

  assert.throws(() => structured.parseDelimited('a\n"unterminated', ","), /Unterminated quoted field/);

  // JSONC: trailing comma inside string "x,]" stays untouched while real trailing commas are stripped
  const jsonc = structured.parseJsonLike('{\n  // comment\n  "keep": "x,]",\n  "arr": [1, 2, ],\n}', "jsonc");
  assert.equal(jsonc.children.find((c) => c.key === "keep").value, "x,]");
  assert.equal(jsonc.children.find((c) => c.key === "arr").children.length, 2);

  // JSONL: physical line numbers preserved across blank lines
  assert.throws(() => structured.parseJsonLike('{"ok":1}\n\n{bad}\n', "jsonl"), /Line 3:/);

  // XML: malformed mismatched tags rejected; mixed content & entity attributes copy losslessly via rawXml
  assert.throws(() => structured.parseXml("<one><two></one>"), /Mismatched closing tag/);
  assert.throws(() => structured.parseXml("<one><two>"), /Unclosed tag/);
  const xmlSrc = '<doc title="A &amp; B"><p>Hello <b>world</b>!</p></doc>';
  const xmlTree = structured.parseXml(xmlSrc);
  assert.equal(tree.formatNodeValue(xmlTree), xmlSrc);
  assert.equal(tree.formatNodeValue(xmlTree.children[0]), "<p>Hello <b>world</b>!</p>");

  // Markdown Table Copy TSV: keeps --- body row, preserves C:\tmp, decodes &vert;/&#124;
  const mdTable = [
    "| Key | Path | Pipe |",
    "| --- | --- | --- |",
    "| --- | C:\\tmp | a\\|b &vert; &#124; |",
  ].join("\n");
  assert.equal(viewer.parseMarkdownTableToTsv(mdTable), "Key\tPath\tPipe\n---\tC:\\tmp\ta|b | |");
});

test("Codex refresh, O(1) canCopyPreview, wide-grid horizontal Find, empty Preview/Code, and selection hygiene", async () => {
  // 1. Middle-of-file JSON edit refreshes structured preview without stale slice cache key
  const pad = "x".repeat(80);
  const jsonPath = "/repo/middle.json";
  const env = makeEnv({
    file: { path: jsonPath, root: "/repo", on: null },
    texts: { [jsonPath]: JSON.stringify({ head: pad, mid: "OldMiddle", tail: pad }) },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: jsonPath, root: "/repo", on: null } }, env.cx);
  await flush();
  assert.equal(view.structuredTree.root.children.find((c) => c.key === "mid").value, "OldMiddle");

  env.texts[jsonPath] = JSON.stringify({ head: pad, mid: "NewMiddle", tail: pad });
  view.readFile(env.cx);
  await flush();
  assert.equal(view.structuredTree.root.children.find((c) => c.key === "mid").value, "NewMiddle");

  // 2. Oversized >400KB JSON shows a clean limit error instead of a syntax error
  env.texts[jsonPath] = `{"big":"${"a".repeat(405000)}"}`;
  view.readFile(env.cx);
  await flush();
  assert.equal(view.textTruncated, true);
  assert.match(view.structuredError, /400 KB structured preview limit/);

  // 3. Empty JSON defaults to Code (preserving native editor), clicking Preview shows clean empty message
  const emptyJson = "/repo/empty.json";
  env.texts[emptyJson] = "";
  view.gutterOn = false;
  view.viewerFile = { path: emptyJson, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.equal(view.showsStructuredPreview(), false);
  view.setStructuredViewMode("preview", env.cx);
  assert.equal(view.showsStructuredPreview(), true);
  assert.equal(view.structuredEmpty, true);
  assert.equal(view.structuredError, null);

  // 4. Wide-grid horizontal Find + NULL search + O(1) canCopyPreview (no tableAsTsv call)
  const wideCsv = "/repo/wide.csv";
  const cols = Array.from({ length: 30 }, (_, i) => `Col${i + 1}`);
  const row0 = cols.map((_, i) => (i === 26 ? "NeedleGrid" : `v${i}`));
  env.texts[wideCsv] = `${cols.join(",")}\n${row0.join(",")}\n`;
  view.viewerFile = { path: wideCsv, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  let tsvCalls = 0;
  const origTsv = view.structuredGrid.tableAsTsv.bind(view.structuredGrid);
  view.structuredGrid.tableAsTsv = () => { tsvCalls++; return origTsv(); };
  assert.equal(view.canCopyPreview(), true);
  view.render(env.cx);
  assert.equal(tsvCalls, 0, "canCopyPreview/render must never serialize full TSV");

  view.openFind(env.cx);
  view.find.input.set_value("NeedleGrid");
  view.syncFind(env.cx);
  assert.equal(view.structuredGrid.findRow, 0);
  assert.equal(view.structuredGrid.findCol, 26);
  const gridRendered = view.render(env.cx);
  assert.ok(findById(gridRendered, "dg-hanchor-v-26"), "wide grid mounts horizontal scroll anchor for matching column");

  // NULL value indexed identically to displayed NULL, with header part at index 0
  view.structuredGrid.update({ badge: "SQLITE", columns: ["id", "note"], rows: [[1, null]] });
  const parts = view.structuredGrid.searchParts();
  assert.equal(parts[0].kind, "grid-header");
  assert.equal(parts[0].text, "id\tnote");
  assert.equal(parts[1].kind, "grid-row");
  assert.equal(parts[1].text, "1\tNULL");

  await view.close();
});

test("Codex XLSX poll preserves active sheet/sort, Notebook rapid copy invalidates prior cell, and Media batch error surfaces cleanly", async () => {
  // 1. XLSX poll preserves active sheet (sheet 1) and does not revert to sheet 0
  const xlsxPath = "/repo/book.xlsx";
  const calls = [];
  const env = makeEnv({
    file: { path: xlsxPath, root: "/repo", on: null },
    execHandler: (bin, args) => {
      calls.push(args);
      if (bin === "python3" && args.includes("--sheet")) {
        const sheetIdx = Number(args[args.indexOf("--sheet") + 2] ?? 0);
        const known = args[args.indexOf("--sheet") + 3] ?? "";
        if (known === "ver1") return { code: 0, stdout: JSON.stringify({ same: true, version: "ver1" }) };
        return {
          code: 0,
          stdout: JSON.stringify({
            version: "ver1",
            format: "XLSX",
            sheets: ["First", "Second"],
            activeSheet: sheetIdx,
            columns: ["Col"],
            columnTypes: [""],
            rows: [[sheetIdx === 1 ? "NeedleXlsx" : "FirstVal"]],
            totalRows: 1,
            truncated: false,
          }),
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const { BetterFiles, nbPreview } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: xlsxPath, root: "/repo", on: null } }, env.cx);
  await flush();
  assert.equal(view.richActiveSheet, 0);

  // User clicks Second sheet
  view.readRichFile(env.cx, { sheet: 1, force: true });
  await flush();
  assert.equal(view.richActiveSheet, 1);
  assert.equal(view.richGrid.rawRows[0][0], "NeedleXlsx");

  // 2s poll runs readFile -> must query sheet 1 with knownVersion "ver1" and stay on sheet 1!
  view.readFile(env.cx);
  await flush();
  assert.equal(view.richActiveSheet, 1);
  assert.equal(view.richGrid.rawRows[0][0], "NeedleXlsx");
  const lastSheetCall = calls.filter((a) => a.includes("--sheet")).at(-1);
  assert.equal(lastSheetCall[lastSheetCall.indexOf("--sheet") + 2], "1");
  assert.equal(lastSheetCall[lastSheetCall.indexOf("--sheet") + 3], "ver1");

  // 2. Notebook rapid A -> B copy notifies previous copied cell view + collapsing clears selection
  const notified = [];
  const nb = {
    format: "Jupyter",
    cells: [
      { id: "cell-0", index: 0, kind: "markdown", language: "markdown", source: "Alpha", title: null, magic: null, executionCount: null },
      { id: "cell-1", index: 1, kind: "code", language: "python", source: "Beta", title: null, magic: null, executionCount: 1 },
    ],
  };
  const clearedSelections = [];
  const preview = new nbPreview.NotebookPreview(nb, {
    onSelectionChange: (k, s) => clearedSelections.push([k, s?.text]),
  });
  preview.init(env.cx);
  const trackCx = { ...env.cx, notify: (target) => { notified.push(target); env.cx.notify(target); } };
  click(findById(preview.renderCell(nb.cells[0], env.theme), "cell-0-copy"), trackCx);
  notified.length = 0;
  click(findById(preview.renderCell(nb.cells[1], env.theme), "cell-1-copy"), trackCx);
  assert.ok(notified.includes(preview.cellViews.get(0)), "previous copied cell 0 was notified when cell 1 was copied");
  assert.ok(notified.includes(preview.cellViews.get(1)), "newly copied cell 1 was notified");

  // Collapse cell 0 clears its Markdown selection
  click(findById(preview.renderCell(nb.cells[0], env.theme), "cell-0-fold"), env.cx);
  assert.deepEqual(clearedSelections.at(-1), ["nb-0", ""]);
  preview.close();

  await view.close();
});

test("Codex media batch failure stops playback cleanly and early close retires pre-allocated token", async () => {
  const mp4Path = "/repo/broken.mp4";
  const env = makeEnv({
    file: { path: mp4Path, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) {
        const hint = args[args.indexOf("--new") + 1];
        return { code: 0, stdout: JSON.stringify({ session: hint, retired: false }) };
      }
      if (bin === "python3" && args.includes("--probe")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            version: "mv1",
            kind: "video",
            format: "MP4",
            duration: 4.0,
            width: 320,
            height: 240,
            fps: 12,
            hasAudio: false,
            hasFfmpeg: true,
            hasAfplay: true,
            poster: null,
            thumbs: [],
          }),
        };
      }
      if (bin === "python3" && args.includes("--batch")) {
        return { code: 1, stderr: "corrupt stream", stdout: "" };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: mp4Path, root: "/repo", on: null } }, env.cx);
  await flush();

  // Pre-assigned session token was passed to --new
  const newCall = env.execs.find((e) => e.args.includes("--new"));
  assert.ok(/^media-view-/.test(newCall.args[newCall.args.indexOf("--new") + 1]));

  // Without a poster frame or audio track, canPlay() refuses to start stalled playback
  assert.equal(view.media.canPlay(), false);

  // With a decoded poster frame, failing first batch must stop playback and surface error instead of stalling!
  view.media.asset = "cache/echo-files/media-view-1234/poster.jpg";
  assert.equal(view.media.canPlay(), true);
  view.media.play(env.cx);
  await flush();
  assert.equal(view.media.playing, false, "failed first batch must stop playback instead of stalling");
  assert.match(view.media.error, /corrupt stream/i);

  await view.close();
});

test("R2 parser & grid regressions: CSV quoting/truncation/cols, JSONC/big-int, strict XML, Markdown TSV, and Grid selection/header Find", async () => {
  const env = makeEnv({});
  const { structured, grid: dataGrid, tree: treeData, viewer } = await loadModules(env);

  // CSV rejects trailing garbage after closing quote, keeps interior blank lines, drops cut 400KB record, flags >100 cols
  assert.throws(() => structured.parseDelimited('a,b\n"hello"x,2\n', ","), /closing quote/i);
  const withBlank = structured.parseDelimited("a,b\n1,2\n\n3,4\n", ",");
  assert.equal(withBlank.rows.length, 3);
  assert.deepEqual(withBlank.rows[1], ["", ""]);
  const cutCsv = structured.parseDelimited('id,val\n1,"ok"\n2,"cut_mid_quo', ",", { inputTruncated: true });
  assert.equal(cutCsv.rows.length, 1);
  assert.deepEqual(cutCsv.rows[0], ["1", "ok"]);
  assert.equal(cutCsv.inputTruncated, true);
  assert.equal(cutCsv.truncated, true);
  const wideHead = Array.from({ length: 105 }, (_, i) => `C${i + 1}`).join(",");
  const wideParsed = structured.parseDelimited(`${wideHead}\n${Array(105).fill("1").join(",")}\n`, ",");
  assert.equal(wideParsed.columns.length, 100);
  assert.equal(wideParsed.colsTruncated, true);
  assert.equal(wideParsed.truncated, true);

  // JSONC block comments act as separators; tsconfig.json supports JSONC; >2^53 ints & 1e400 stay lossless
  assert.throws(() => structured.parseJsonLike('{"id":1/*x*/2}', "jsonc"));
  const tsTree = structured.parseJsonLike('{\n  // comment\n  "compilerOptions": { "strict": true, }\n}', "json", "/repo/tsconfig.json");
  assert.equal(tsTree.children[0].key, "compilerOptions");
  const bigTree = structured.parseJsonLike('{"id": 9007199254740993, "huge": 1e400}', "json");
  assert.equal(bigTree.children[0].value, "9007199254740993");
  assert.equal(treeData.formatNodeValue(bigTree.children[0]), "9007199254740993");
  assert.equal(treeData.formatNodeValue(bigTree.children[1]), "1e400");
  const rootSerialized = treeData.formatNodeValue(bigTree);
  assert.ok(rootSerialized.includes("9007199254740993"), rootSerialized);
  assert.ok(rootSerialized.includes("1e400"), rootSerialized);

  // XML accepts Unicode tag names, rejects duplicate attrs and undeclared entities
  const uniXml = structured.parseXml("<café>ok</café>");
  assert.equal(uniXml.key, "café");
  assert.throws(() => structured.parseXml('<item a="1" a="2"/>'), /Duplicate attribute/);
  assert.throws(() => structured.parseXml("<item>&foo;</item>"), /Undeclared XML entity/);
  assert.throws(() => structured.parseXml("<item>a & b</item>"), /Unterminated XML entity/);

  // Markdown TSV pads short body rows to header width and escapes lone \r
  const mdTable = "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |\n";
  assert.equal(viewer.parseMarkdownTableToTsv(mdTable), "A\tB\tC\n1\t2\t");
  const grid = new dataGrid.DataGridState({
    badge: "CSV",
    columns: ["ID", "Label"],
    rows: [[1, "alpha"], [2, "beta\rnext"]],
  });
  assert.equal(grid.rowAsTsv(1), '2\t"beta\rnext"');

  // Selection stays on the same record across refresh insert & sort (and clears if ambiguous)
  grid.selectRow(1, env.cx);
  assert.equal(grid.rowAsTsv(grid.selectedRow), '2\t"beta\rnext"');
  grid.update({ badge: "CSV", columns: ["ID", "Label"], rows: [[0, "zero"], [1, "alpha"], [2, "beta\rnext"]] }, { preserveState: true });
  assert.equal(grid.selectedRow, 2);
  assert.equal(grid.rowAsTsv(grid.selectedRow), '2\t"beta\rnext"');
  grid.toggleSort(0, env.cx); // asc
  grid.toggleSort(0, env.cx); // desc -> ID 2 moves to row 0
  assert.equal(grid.selectedRow, 0);
  assert.equal(grid.rowAsTsv(grid.selectedRow), '2\t"beta\rnext"');
  grid.close();
});

test("R2 viewer regressions: Cmd+C selection-only, closeFind focus, Grid header Find + sort sync, plist Code mode, and Notebook notifyViewer", async () => {
  const mdPath = "/repo/doc.md";
  const jsonPath = "/repo/data.json";
  const csvPath = "/repo/grid.csv";
  const xmlPlistPath = "/repo/Info.plist";
  const binPlistPath = "/repo/broken.plist";

  const env = makeEnv({
    file: { path: mdPath, root: "/repo", on: null },
    texts: {
      [mdPath]: "# Title\n\nBody copy text.\n",
      [jsonPath]: '{"alpha": 1, "beta": 2}',
      [csvPath]: "UniqueHeader,Name\n1,Beta\n2,Alpha\n",
      [xmlPlistPath]: '<?xml version="1.0"?>\n<!-- keep comment -->\n<plist version="1.0"><dict><key>K</key><string>V</string></dict></plist>\n',
      [binPlistPath]: "bplist00\u0000corrupt",
    },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--structured")) {
        const target = args[args.indexOf("--structured") + 1];
        const known = args[args.indexOf("--structured") + 2] ?? "";
        if (target === xmlPlistPath) {
          return { code: 0, stdout: JSON.stringify({ version: "xv1", format: "PLIST", data: { K: "V" }, codeText: null }) };
        }
        if (target === binPlistPath) {
          if (known === "bv1") return { code: 0, stdout: JSON.stringify({ same: true, version: "bv1" }) };
          return { code: 1, stdout: JSON.stringify({ error: "Corrupt binary plist", version: "bv1" }), stderr: "Corrupt binary plist" };
        }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });

  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: mdPath, root: "/repo", on: null } }, env.cx);
  await flush();

  // 1. Cmd+C with nothing selected leaves clipboard intact; toolbar Copy still copies full document
  env.clipboard.push("previous clipboard");
  let root = view.render(env.cx);
  root.actions["echo-files.copy-preview"]({ action: "echo-files.copy-preview" }, env.cx);
  assert.equal(env.clipboard.at(-1), "previous clipboard");
  click(findById(root, "viewer-copy"), env.cx);
  assert.equal(env.clipboard.at(-1), "# Title\n\nBody copy text.\n");

  // 2. closeFind over JSON structured Preview focuses findFocus, NOT hidden native code editor
  view.gutterOn = false;
  view.viewerFile = { path: jsonPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.equal(view.showsStructuredPreview(), true);
  assert.equal(view.usesNativeEditor(), false);
  let editorFocused = 0;
  let viewerFocused = 0;
  view.code.focus = () => { editorFocused++; };
  view.findFocus.focus = () => { viewerFocused++; };
  view.openFind(env.cx);
  view.closeFind(env.cx, true, true);
  assert.equal(editorFocused, 0, "hidden native editor must not receive focus when closing Find over Preview");
  assert.equal(viewerFocused, 1, "viewer findFocus must receive focus");

  // 3. Grid Find finds headers and re-syncs + preserves hit across toggleSort
  view.viewerFile = { path: csvPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  view.openFind(env.cx);
  view.find.input.set_value("UniqueHeader");
  view.syncFind(env.cx);
  assert.equal(view.find.hits.length, 1);
  assert.equal(view.structuredGrid.findHeader, true);
  assert.equal(view.structuredGrid.findCol, 0);
  view.find.input.set_value("Alpha");
  view.syncFind(env.cx);
  assert.equal(view.structuredGrid.findRow, 1);
  view.structuredGrid.toggleSort(1, env.cx); // Alpha sorts to row 0
  assert.equal(view.structuredGrid.findRow, 0, "sorting grid must re-sync Find highlight to new row position");

  // 4. XML plist keeps raw comments in Code mode
  view.viewerFile = { path: xmlPlistPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.ok(view.text.includes("<!-- keep comment -->"));

  // 5. Corrupt binary plist surfaces error in Code mode (never stuck on Loading) and short-circuits poll
  view.viewerFile = { path: binPlistPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.match(view.structuredError, /Corrupt binary plist/);
  assert.match(view.problem, /Corrupt binary plist/);
  view.setStructuredViewMode("code", env.cx);
  const codeRoot = view.render(env.cx);
  assert.ok(textOf(codeRoot).includes("Corrupt binary plist"));
  assert.ok(!textOf(codeRoot).includes("Loading"));
  // Second poll passes knownVersion "bv1" and returns { same: true }
  view.readStructuredPython(env.cx);
  await flush();
  const lastStructArgs = env.execs.filter((e) => e.args.includes("--structured")).at(-1).args;
  assert.equal(lastStructArgs.at(-1), "bv1");

  // 6. Notebook page-turn clears selection and handlePreviewSelection notifies viewer
  let parentNotifies = 0;
  view.notifyViewer = () => { parentNotifies++; };
  view.handlePreviewSelection("nb-0", { text: "Picked" }, { notify: () => {} });
  assert.equal(parentNotifies, 1);
  view.handlePreviewSelection(null, { text: "", clearAll: true }, { notify: () => {} });
  assert.equal(view.previewSelection, null);
  assert.equal(parentNotifies, 2);

  await view.close();
});

test("R2 media & rich regressions: Retry async cx, scrub coalescing, Mute/hidden close, queued sheet click, and clamped/in-place slides", async () => {
  // 1. Media Retry uses spawned taskCx (not expired click cx), scrub coalesces, Mute stops audio, hidden close runs --close
  const mp4 = "/repo/clip.mp4";
  let probeAttempt = 0;
  let resolveAudio;
  const env = makeEnv({
    file: { path: mp4, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) {
        const hint = args[args.indexOf("--new") + 1];
        return { code: 0, stdout: JSON.stringify({ session: hint, retired: false }) };
      }
      if (bin === "python3" && args.includes("--probe")) {
        probeAttempt++;
        if (probeAttempt === 1) return { code: 1, stdout: JSON.stringify({ error: "transient", version: "mv1" }), stderr: "transient" };
        return {
          code: 0,
          stdout: JSON.stringify({
            version: "mv2",
            kind: "video",
            format: "MP4",
            duration: 60.0,
            width: 320,
            height: 240,
            fps: 12,
            hasAudio: true,
            hasFfmpeg: true,
            hasAfplay: true,
            poster: "cache/echo-files/media-view-x/poster.jpg",
            thumbs: [],
          }),
        };
      }
      if (bin === "python3" && args.includes("--play-audio")) {
        return new Promise((res) => {
          resolveAudio = () => res({ code: 0, stdout: JSON.stringify({ playing: true, pid: 999, token: args.at(-1), gen: 1, chunkDuration: 25 }) });
        });
      }
      if (bin === "python3" && args.includes("--batch")) {
        return { code: 0, stdout: JSON.stringify({ start: 0, fps: 12, frames: [{ time: 0, asset: "cache/echo-files/media-view-x/b-1.jpg" }] }) };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: mp4, root: "/repo", on: null } }, env.cx);
  await flush();
  assert.match(view.media.error, /transient/);

  // Click Retry with a context that expires immediately upon synchronous return
  let expired = false;
  const clickCx = {
    ...env.cx,
    notify: () => { if (expired) throw new Error("Context used after its host call returned"); env.cx.notify(); },
    spawn: (fn) => env.cx.spawn(fn),
  };
  view.media.retry(clickCx);
  expired = true;
  await flush();
  assert.equal(view.media.error, null);
  assert.equal(view.media.meta.duration, 60);

  // Dragging across 10 move events spawns 0 frame/batch decodes until mouse up commits 1 seek
  const framesBefore = env.execs.filter((e) => e.args.includes("--frame")).length;
  view.media.scrubWidth = 200;
  view.media.beginScrub({ local_position: { x: 20 }, bounds: { width: 200 } }, env.cx, 0);
  for (let i = 1; i <= 10; i++) {
    view.media.moveScrub({ local_position: { x: 20 + i * 10 }, bounds: { width: 200 } }, env.cx, 0);
  }
  assert.equal(env.execs.filter((e) => e.args.includes("--frame")).length, framesBefore);
  view.media.endScrub(env.cx);
  await flush();
  assert.equal(env.execs.filter((e) => e.args.includes("--frame")).length, framesBefore + 1);

  // Seek to end (60s) while playing with loop=false pauses at 60s instead of looping to 0
  view.media.play(env.cx);
  await flush();
  view.media.seek(60, env.cx);
  assert.equal(view.media.playing, false);
  assert.equal(view.media.position, 60);

  // Mute while --play-audio is in flight sends --stop-audio gen:<N>, and late resolve stops itself
  view.media.position = 0;
  view.media.play(env.cx);
  await flush();
  const stopsBeforeMute = env.execs.filter((e) => e.args.includes("--stop-audio")).length;
  view.media.toggleMute(env.cx);
  assert.ok(env.execs.filter((e) => e.args.includes("--stop-audio")).length > stopsBeforeMute);
  resolveAudio?.();
  await flush();
  assert.equal(view.media.audioActive, false);

  // Hidden close invokes --close directly instead of only deferring
  const closedSession = view.media.session;
  env.visible = false;
  await view.close();
  assert.ok(env.execs.some((e) => e.args.includes("--close") && e.args.includes(closedSession)));

  // 2. Queued XLSX sheet click during in-flight poll wins
  const xlsx = "/repo/multi.xlsx";
  let resolvePoll;
  const env2 = makeEnv({
    file: { path: xlsx, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--sheet")) {
        const idx = Number(args[args.indexOf("--sheet") + 2] ?? 0);
        const known = args[args.indexOf("--sheet") + 3] ?? "";
        if (idx === 0 && known === "v1") {
          return new Promise((res) => {
            resolvePoll = () => res({
              code: 0,
              stdout: JSON.stringify({ version: "v2", format: "XLSX", sheets: ["S0", "S1"], activeSheet: 0, columns: ["A"], rows: [["old"]], totalRows: 1 }),
            });
          });
        }
        return {
          code: 0,
          stdout: JSON.stringify({ version: "v1", format: "XLSX", sheets: ["S0", "S1"], activeSheet: idx, columns: ["A"], rows: [[idx === 1 ? "won" : "init"]], totalRows: 1 }),
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const mod2 = await loadModules(env2);
  const v2 = new mod2.BetterFiles();
  v2.init({ mode: "viewer", viewer: "v2", space: "s", file: { path: xlsx, root: "/repo", on: null } }, env2.cx);
  await flush();
  v2.readRichFile(env2.cx); // starts in-flight poll on sheet 0
  v2.readRichFile(env2.cx, { sheet: 1, force: true }); // queued while poll is in flight
  resolvePoll();
  await flush();
  assert.equal(v2.richActiveSheet, 1);
  assert.equal(v2.richGrid.rawRows[0][0], "won");
  await v2.close();

  // 3. Clamped slide render terminates cleanly, same-path poll preserves Text mode, and Text Find updates Copy Slide
  const pptx = "/repo/deck.pptx";
  let slideRenderCalls = 0;
  let metaCalls = 0;
  const env3 = makeEnv({
    file: { path: pptx, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) return { code: 0, stdout: JSON.stringify({ session: args.at(-1), retired: false }) };
      if (bin === "python3" && args.includes("--pptx-meta")) {
        metaCalls++;
        return {
          code: 0,
          stdout: JSON.stringify({
            version: `pv${metaCalls}`,
            format: "PPTX",
            hasSoffice: true,
            slides: [
              { number: 1, title: "Intro", text: "One", notes: "" },
              { number: 2, title: "Deep Dive", text: "Two", notes: "UniqueNoteWord" },
            ],
          }),
        };
      }
      if (bin === "python3" && args.includes("--pptx-slide")) {
        slideRenderCalls++;
        return {
          code: 0,
          stdout: JSON.stringify({
            version: "pv1",
            page: 2,
            total: 2,
            clamped: true,
            asset: `cache/echo-files/rich-view-1/slide-p2-${slideRenderCalls}.png`,
          }),
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const mod3 = await loadModules(env3);
  const v3 = new mod3.BetterFiles();
  v3.init({ mode: "viewer", viewer: "v3", space: "s", file: { path: pptx, root: "/repo", on: null } }, env3.cx);
  await flush();
  slideRenderCalls = 0;
  v3.richSlides.page = 5; // impossible target beyond 2-page PDF
  v3.richSlides.decode = null;
  v3.richSlides.renderSlide(5, env3.cx);
  await flush();
  assert.equal(slideRenderCalls, 1, "clamped slide request must terminate in 1 call without infinite retry");
  assert.equal(v3.richSlides.page, 2);

  // Switch to Text mode, find UniqueNoteWord in slide 2, verify Copy Slide matches slide 2, then poll preserves Text mode
  v3.richSlides.mode = "text";
  v3.richSlides.activeTextSlide = 1;
  v3.openFind(env3.cx);
  v3.find.input.set_value("UniqueNoteWord");
  v3.syncFind(env3.cx);
  assert.equal(v3.richSlides.activeTextSlide, 2);
  assert.ok(v3.richSlides.currentSlideText().includes("UniqueNoteWord"));
  const deckBeforePoll = v3.richSlides;
  v3.readRichFile(env3.cx);
  await flush();
  assert.equal(v3.richSlides, deckBeforePoll, "same-path poll updates deck in place");
  assert.equal(v3.richSlides.mode, "text", "same-path poll preserves Text mode");
  await v3.close();
});

test("Pure-JS YAML & TOML parsers: full syntax, lossless big-int/non-finite, alias bomb DoS, and __proto__ safety", async () => {
  const env = makeEnv({});
  const { structured, yamlToml, tree } = await loadModules(env);

  // 1. YAML: anchors, aliases, merge keys (<<), block scalars (|, >), tags, Core Schema, big-int, non-finite, __proto__
  const yamlDoc = [
    "defaults: &def",
    "  timeout: 30",
    "  retries: 3",
    "service:",
    "  <<: *def",
    "  retries: 5",
    "  enabled: true",
    "  empty: null",
    "  big_id: 9007199254740993",
    "  pos_inf: .inf",
    "  neg_inf: -.inf",
    "  not_num: .nan",
    "  forced_str: !!str 123",
    "  literal: |-",
    "    line one",
    "    line two",
    "  folded: >-",
    "    hello",
    "    world",
    "  __proto__: safe_val",
    "",
  ].join("\n");
  const yTree = structured.parseYamlTree(yamlDoc);
  const svc = yTree.children.find((c) => c.key === "service");
  assert.ok(svc);
  assert.equal(svc.children.find((c) => c.key === "timeout").rawValue, 30);
  assert.equal(svc.children.find((c) => c.key === "retries").rawValue, 5);
  assert.equal(svc.children.find((c) => c.key === "enabled").rawValue, true);
  assert.equal(svc.children.find((c) => c.key === "empty").rawValue, null);
  assert.equal(tree.formatNodeValue(svc.children.find((c) => c.key === "big_id")), "9007199254740993");
  assert.equal(tree.formatNodeValue(svc.children.find((c) => c.key === "pos_inf")), "Infinity");
  assert.equal(tree.formatNodeValue(svc.children.find((c) => c.key === "neg_inf")), "-Infinity");
  assert.equal(tree.formatNodeValue(svc.children.find((c) => c.key === "not_num")), "NaN");
  assert.equal(svc.children.find((c) => c.key === "forced_str").value, "123");
  assert.equal(svc.children.find((c) => c.key === "literal").value, "line one\nline two");
  assert.equal(svc.children.find((c) => c.key === "folded").value, "hello world");
  assert.equal(svc.children.find((c) => c.key === "__proto__").value, "safe_val");
  assert.equal(({}).safe_val, undefined, "__proto__ key must not pollute Object.prototype");

  // 2. YAML multi-document stream produces "documents" root
  const multiYaml = "---\nkind: ConfigMap\n---\nkind: Deployment\n";
  const multiTree = structured.parseYamlTree(multiYaml);
  assert.equal(multiTree.key, "documents");
  assert.equal(multiTree.children.length, 2);

  // 3. YAML 9-level billion laughs alias bomb rejected swiftly (<50ms) and cyclic alias rejected
  const bombLines = ['a: &a ["x","x","x","x","x","x","x","x","x"]'];
  let prev = "a";
  for (const ch of "bcdefghi") {
    bombLines.push(`${ch}: &${ch} [*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev}]`);
    prev = ch;
  }
  const t0 = Date.now();
  assert.throws(() => yamlToml.parseYaml(bombLines.join("\n")), /limit|nodes|budget/i);
  assert.ok(Date.now() - t0 < 200, "billion-laughs bomb must be rejected swiftly");
  assert.throws(() => yamlToml.parseYaml("a: &a\n  self: *a\n"), /circul|cycl|unknown alias|unresolved/i);

  // 4. TOML: tables, array-of-tables, inline tables, dotted keys, multiline strings, hex/oct/bin, big-int, inf/nan, dates, __proto__
  const tomlDoc = [
    "[package]",
    'name = "herdr"',
    "big = 9007199254740993",
    "hex_v = 0xdead_beef",
    "oct_v = 0o755",
    "bin_v = 0b1010",
    "pos_inf = inf",
    "not_num = nan",
    "released = 2026-12-07T10:30:00Z",
    'meta.owner = { name = "Alex", active = true }',
    '__proto__ = "safe_toml"',
    'desc = """',
    'multi line"""',
    "[[products]]",
    'sku = "A1"',
    "[[products]]",
    'sku = "B2"',
    "",
  ].join("\n");
  const tTree = structured.parseTomlTree(tomlDoc);
  const pkg = tTree.children.find((c) => c.key === "package");
  assert.ok(pkg);
  assert.equal(pkg.children.find((c) => c.key === "name").value, "herdr");
  assert.equal(tree.formatNodeValue(pkg.children.find((c) => c.key === "big")), "9007199254740993");
  assert.equal(pkg.children.find((c) => c.key === "hex_v").rawValue, 0xdeadbeef);
  assert.equal(pkg.children.find((c) => c.key === "oct_v").rawValue, 0o755);
  assert.equal(pkg.children.find((c) => c.key === "bin_v").rawValue, 0b1010);
  assert.equal(tree.formatNodeValue(pkg.children.find((c) => c.key === "pos_inf")), "Infinity");
  assert.equal(tree.formatNodeValue(pkg.children.find((c) => c.key === "not_num")), "NaN");
  assert.equal(pkg.children.find((c) => c.key === "released").value, "2026-12-07T10:30:00Z");
  assert.equal(pkg.children.find((c) => c.key === "__proto__").value, "safe_toml");
  assert.equal(pkg.children.find((c) => c.key === "desc").value, "multi line");
  const prods = tTree.children.find((c) => c.key === "products");
  assert.equal(prods.children.length, 2);
  assert.throws(() => yamlToml.parseToml('a = 1\na = 2\n'), /duplicate/i);
});

test("BetterFiles renders local and remote SSH .yaml/.toml purely in JS with zero Python spawns", async () => {
  const localYaml = "/repo/config.yaml";
  const remoteToml = "/srv/Cargo.toml";
  const emptyYaml = "/repo/comments.yaml";
  const bigYaml = "/repo/huge.yaml";

  const env = makeEnv({
    file: { path: localYaml, root: "/repo", on: null },
    texts: {
      [localYaml]: "server:\n  host: localhost\n  port: 8080\n",
      [remoteToml]: '[package]\nname = "remote-app"\nversion = "1.0.0"\n',
      [emptyYaml]: "# only comments here\n",
      [bigYaml]: `key: "${"a".repeat(405000)}"\n`,
    },
    execHandler: () => ({ code: 0, stdout: "" }),
  });

  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v", space: "s", file: { path: localYaml, root: "/repo", on: null } }, env.cx);
  await flush();

  assert.equal(view.showsStructuredPreview(), true);
  assert.ok(view.structuredTree);
  assert.equal(view.structuredTree.format, "YAML");
  assert.equal(env.execs.filter((e) => e.bin === "python3").length, 0, "YAML must parse purely in JS without python3");

  // Find inside YAML tree
  view.openFind(env.cx);
  view.find.input.set_value("8080");
  view.syncFind(env.cx);
  assert.equal(view.find.hits.length, 1);
  assert.equal(view.structuredTree.selectedPath(), "$.server.port");
  view.closeFind(env.cx, false, true);

  // Comment-only YAML shows clean empty state without error
  view.viewerFile = { path: emptyYaml, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.equal(view.structuredError, null);
  assert.equal(view.structuredEmpty, true);

  // Oversized >400KB YAML surfaces clean limit error
  view.viewerFile = { path: bigYaml, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.equal(view.textTruncated, true);
  assert.match(view.structuredError, /400 KB structured preview limit/);

  // Remote SSH .toml parses directly in JS with zero python3 calls!
  view.viewerFile = { path: remoteToml, root: "/srv", on: "devbox" };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  assert.equal(view.showsStructuredPreview(), true);
  assert.ok(view.structuredTree, "remote SSH .toml must render interactive tree");
  assert.equal(view.structuredTree.format, "TOML");
  const pkg = view.structuredTree.root.children.find((c) => c.key === "package");
  assert.equal(pkg.children.find((c) => c.key === "name").value, "remote-app");
  assert.equal(env.execs.filter((e) => e.bin === "python3").length, 0, "remote TOML must spawn zero python3 processes");

  await view.close();
});

test("R3 regressions: unspoofable lossless numbers, YAML/TOML/XML fidelity, exact INT64 sort, PDF recovery, and slide/media revision races", async () => {
  const env = makeEnv({});
  const { structured, yamlToml, grid: dataGrid, tree } = await loadModules(env);

  // 1. Unspoofable lossless-number tokens: ordinary {"__herdr_num__":"account label"} stays a plain object in JSON, YAML & TOML (Codex #15)
  const spoofJson = structured.parseJsonLike('{"x":{"__herdr_num__":"account label"}}', "json");
  const xNode = spoofJson.children.find((c) => c.key === "x");
  assert.equal(xNode.kind, "object");
  assert.equal(xNode.children[0].key, "__herdr_num__");
  assert.equal(xNode.children[0].value, "account label");
  assert.doesNotThrow(() => JSON.parse(tree.formatNodeValue(spoofJson)));

  const tomlUserKey = yamlToml.parseToml('[data]\n__herdr_num__ = "we use this name"\n[data.child]\nk = 1\n');
  assert.equal(tomlUserKey.data.__herdr_num__, "we use this name");
  assert.equal(tomlUserKey.data.child.k, 1);

  // 2. TOML dotted keys under implicit headerSuper table + -0.0 preservation (Codex #17, Kiro L8)
  const tomlSuper = yamlToml.parseToml("[a.b.c]\nval = 1\n[a]\nb.x = 2\nneg_zero = -0.0\n");
  assert.equal(tomlSuper.a.b.c.val, 1);
  assert.equal(tomlSuper.a.b.x, 2);
  const tomlTree = structured.parseTomlTree("[a.b.c]\nval = 1\n[a]\nb.x = 2\nneg_zero = -0.0\n");
  assert.equal(tree.formatNodeValue(tomlTree.children[0].children.find((c) => c.key === "neg_zero")), "-0.0");
  assert.throws(() => yamlToml.parseToml("[a.b]\n[a]\nb.x = 2\n"), /Cannot add keys/);

  // 3. YAML explicit empty documents preserved, duplicate explicit keys & colliding typed keys rejected (Codex #16, Kiro L8)
  const emptyDocs = yamlToml.parseYaml("---\n---\nvalue: 2\n---\n");
  assert.equal(emptyDocs.multi, true);
  assert.equal(emptyDocs.data.length, 3);
  assert.equal(emptyDocs.data[0], null);
  assert.equal(emptyDocs.data[1].value, 2);
  assert.equal(emptyDocs.data[2], null);
  assert.throws(() => yamlToml.parseYaml("name: first\nname: second\n"), /Duplicate YAML mapping key/);
  assert.throws(() => yamlToml.parseYaml('{name: first, name: second}'), /Duplicate YAML mapping key/);
  assert.throws(() => yamlToml.parseYaml('1: num\n"1": str\n'), /Colliding YAML mapping key/);

  // 4. XML preserves __proto__ attribute as own enumerable property (Kiro L9)
  const xmlProto = structured.parseXml('<item __proto__="safe" id="1"/>');
  assert.equal(Object.prototype.hasOwnProperty.call(xmlProto.attrs, "__proto__"), true);
  assert.equal(xmlProto.attrs.__proto__, "safe");

  // 5. DataGrid exact INT64/DECIMAL sort and reversible TSV quoting (Codex #14, #23)
  const dg = new dataGrid.DataGridState({
    badge: "PARQUET",
    columns: ["big", "text"],
    columnTypes: ["INT64", "STRING"],
    rows: [
      ["9007199254740993", "a\tb\nline 2"],
      ["9007199254740992", 'say "hi"'],
      ["9007199254740994", "plain"],
    ],
  });
  dg.toggleSort(0, env.cx); // asc
  assert.deepEqual(
    [...dg.sortedRows.map((r) => r[0])],
    ["9007199254740992", "9007199254740993", "9007199254740994"],
  );
  assert.equal(dg.rowAsTsv(0), '9007199254740992\t"say ""hi"""');
  assert.equal(dg.rowAsTsv(1), '9007199254740993\t"a\tb\nline 2"');
  dg.close();

  // 6. PDF session recovery uses makePdfSessionToken without ReferenceError (Kiro M2)
  let pdfRenderCalls = 0;
  const pdfEnv = makeEnv({
    file: { path: "/repo/doc.pdf", root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) {
        return { code: 0, stdout: JSON.stringify({ session: args.at(-1), retired: false }) };
      }
      if (bin === "python3" && args[1]?.endsWith("render_pdf.py") && !args.includes("--close") && !args.includes("--text")) {
        pdfRenderCalls++;
        if (pdfRenderCalls === 1) {
          return { code: 1, stdout: "", stderr: "This PDF preview is no longer available." };
        }
        return { code: 0, stdout: JSON.stringify({ version: "pv1", page: 1, total: 1, asset: `cache/echo-files/${args.at(-1)}/pdf-p1.png` }) };
      }
      return { code: 0, stdout: JSON.stringify({ closed: true }) };
    },
  });
  const pdfMods = await loadModules(pdfEnv);
  const pdfView = new pdfMods.BetterFiles();
  pdfView.init({ mode: "viewer", viewer: "vp", space: "s", file: { path: "/repo/doc.pdf", root: "/repo", on: null } }, pdfEnv.cx);
  await flush();
  assert.equal(pdfView.pdf.error, "This PDF preview is no longer available.", "readPage must not throw makePdfSessionHint ReferenceError");
  pdfView.pdf.retry(pdfEnv.cx);
  await flush();
  assert.equal(pdfView.pdf.error, null, "PDF retry session recovery must succeed with makePdfSessionToken");
  assert.ok(pdfRenderCalls >= 2);
  await pdfView.close();

  // 7. Slide revision race: late rev-1 render is dropped & released when rev-2 meta arrives (Codex #8)
  let resolveSlideRev1;
  let slideMetaRev = 1;
  let slideRenderCount = 0;
  const slideEnv = makeEnv({
    file: { path: "/repo/live.pptx", root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.includes("--new")) {
        return { code: 0, stdout: JSON.stringify({ session: args.at(-1), retired: false }) };
      }
      if (bin === "python3" && args.includes("--pptx-meta")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            version: `rev${slideMetaRev}`,
            format: "PPTX",
            hasSoffice: true,
            slides: [{ number: 1, title: `Title ${slideMetaRev}`, text: "Body", notes: "" }],
          }),
        };
      }
      if (bin === "python3" && args.includes("--pptx-slide")) {
        slideRenderCount++;
        const reqVer = args[args.indexOf("--pptx-slide") + 3];
        if (slideRenderCount === 1) {
          return new Promise((res) => {
            resolveSlideRev1 = () =>
              res({
                code: 0,
                stdout: JSON.stringify({
                  version: "rev1",
                  page: 1,
                  total: 1,
                  clamped: false,
                  asset: "cache/echo-files/rich-view-11111111/slide-p1-old.png",
                }),
              });
          });
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            version: reqVer || "rev2",
            page: 1,
            total: 1,
            clamped: false,
            asset: "cache/echo-files/rich-view-11111111/slide-p1-new.png",
          }),
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const slideMods = await loadModules(slideEnv);
  const slideView = new slideMods.BetterFiles();
  slideView.init({ mode: "viewer", viewer: "vs", space: "s", file: { path: "/repo/live.pptx", root: "/repo", on: null } }, slideEnv.cx);
  await flush();
  assert.equal(slideRenderCount, 1);
  // Rev 2 metadata arrives while rev 1 slide render is still in flight
  slideMetaRev = 2;
  slideView.readRichFile(slideEnv.cx);
  await flush();
  // Now resolve stale rev 1 slide render
  resolveSlideRev1();
  await flush();
  await flush();
  assert.equal(slideView.richSlides.version, "rev2");
  assert.ok(slideRenderCount >= 2, "controller must request fresh slide render for rev2 even on same page 1");
  assert.ok(slideView.richSlides.decode?.asset?.endsWith("slide-p1-new.png") || slideView.richSlides.asset?.endsWith("slide-p1-new.png"));
  await slideView.close();
});

test("R4 UI/UX regressions: non-overlapping actions row, YAML flow boundaries, filmstrip sampling, TreeData key cap, PDF page border, waveform bars, and archive time basis", async () => {
  const mdFile = { path: "/repo/notes.md", root: "/repo", on: null };
  const env = makeEnv({
    file: mdFile,
    texts: {
      "/repo/notes.md": "# Needle Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n",
      "/repo/config.json": JSON.stringify({
        long_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx: "visible_value",
      }),
    },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ ok: true }) }),
  });
  const mods = await loadModules(env);

  // H3: Malformed YAML flow continuations rejected, valid multiline flow collections accepted
  assert.throws(() => mods.yamlToml.parseYaml("title: [one, two\n  nested:\n- ]\n"));
  assert.throws(() => mods.yamlToml.parseYaml("title: [one, two\n  nested:\n  bar]\n"));
  assert.throws(() => mods.yamlToml.parseYaml("title: [one,\n  - two]\n"));
  assert.throws(() => mods.yamlToml.parseYaml("{\n  a\n  b: 1\n}\n"));
  assert.throws(() => mods.yamlToml.parseYaml("root:\n  items: [one,\ntwo]\n"));
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const okMultiline = plain(mods.yamlToml.parseYaml("title: [\n  one,\n  {\n    a: 1,\n    b: 2\n  }\n]\n").data);
  assert.deepEqual(okMultiline.title, ["one", { a: 1, b: 2 }]);
  const okSinglePair = plain(mods.yamlToml.parseYaml("title: [\n  one,\n  nested: bar\n]\n").data);
  assert.deepEqual(okSinglePair.title, ["one", { nested: "bar" }]);
  const okNestedClose = plain(mods.yamlToml.parseYaml("root:\n  items: [\n    one,\n    two\n  ]\n").data);
  assert.deepEqual(okNestedClose.root.items, ["one", "two"]);

  // H1 + M1 + L3: Non-overlapping #viewer-actions-row, compact wrapping, TABLE nowrap, and narrow #viewer-bar
  env.panes = [{ pane: "p1", tab: "tab1", mod: "echo-files" }];
  env.layout = { content: { tab: "active", pane: { radius: 18, lone: true, header: { reveal: "always", content: { mod: "echo-pane" } } } } };
  const mdView = new mods.BetterFiles();
  mdView.init({ mode: "viewer", viewer: "vr4", space: "s", file: mdFile }, env.cx);
  await flush();
  mdView.findWidth = 310; // narrow 130% split
  const inHeaderTree = mdView.render(env.cx);
  const actRow = findById(inHeaderTree, "viewer-actions-row");
  assert.ok(actRow, "inHeader mounts non-overlapping #viewer-actions-row");
  const capsule = findById(actRow, "viewer-actions-capsule");
  assert.ok(capsule);
  assert.equal(capsule.styles.absolute, undefined);
  const actionsEl = findById(actRow, "viewer-actions");
  assert.ok(actionsEl.styles.flex_wrap, "actions wrap instead of overflowing left at 130% zoom");
  const findPopup = findAll(actRow, (n) => typeof n.elementId === "string" && n.elementId.startsWith("viewer-find-popup-"))[0];
  const findTrigger = findPopup?.styles?.trigger?.[0];
  assert.deepEqual([findTrigger.styles.size, findTrigger.styles.rounded], [[24], [12]], "S1: viewer Find icon button matches 24px control height");
  const tableEl = findAll(inHeaderTree, (n) => typeof n.elementId === "string" && n.elementId.startsWith("viewer-table-"))[0];
  assert.ok(tableEl);
  const tableLabel = findAll(tableEl, (n) => textOf(n).trim() === "TABLE" && Array.isArray(n.styles?.whitespace_nowrap));
  assert.ok(tableLabel.length > 0, "TABLE badge uses whitespace_nowrap to prevent vertical letter wrapping");

  // L3: Non-inHeader narrow #viewer-bar preserves FileIcon first child, readable min_w(120) title, and wraps actions
  env.layout = { content: { tab: "active", pane: { radius: 18, lone: false, header: { reveal: "hover", content: { mod: "echo-pane" } } } } };
  const barTree = mdView.render(env.cx);
  const viewerBar = findById(barTree, "viewer-bar");
  assert.ok(viewerBar);
  assert.ok(viewerBar.styles.flex_wrap, "narrow #viewer-bar wraps actions onto row 2");
  assert.ok(findAll(viewerBar, (n) => n.styles?.min_w?.[0] === 120 && textOf(n).trim() === "notes.md").length > 0);
  await mdView.close();

  // M2 + L2: Narrow video filmstrip samples whole unclipped slots including first & last; audio renders vector waveform bars
  const vPlayer = new mods.media.MediaPreview(null, { path: "/repo/demo.mp4", root: "/repo", on: null }, env.cx);
  vPlayer.loading = false;
  vPlayer.stageWidth = 280; // ~248 avail -> fits 3 slots cleanly
  vPlayer.meta = {
    kind: "video",
    format: "MP4",
    duration: 15,
    width: 1280,
    height: 720,
    thumbs: [0, 3, 6, 9, 12, 15].map((t, i) => ({ time: t, asset: `cache/echo-files/media-view-abc12345/t${i}.jpg` })),
  };
  const vTree = vPlayer.render("vm2", env.theme);
  const filmstrip = findById(vTree, "media-filmstrip-vm2");
  assert.ok(filmstrip);
  assert.equal(filmstrip.childrenList.length, 3, "narrow filmstrip samples whole slots without clipping");
  assert.equal(filmstrip.childrenList[0].elementId, "media-thumb-vm2-0", "includes first thumbnail");
  assert.equal(filmstrip.childrenList[2].elementId, "media-thumb-vm2-5", "includes last thumbnail");
  await vPlayer.close();

  const aPlayer = new mods.media.MediaPreview(null, { path: "/repo/chime.m4a", root: "/repo", on: null }, env.cx);
  aPlayer.loading = false;
  aPlayer.stageWidth = 400;
  aPlayer.meta = {
    kind: "audio",
    format: "M4A",
    duration: 6,
    waveform: "cache/echo-files/media-view-abc12345/waveform-aa.png",
    waveformPeaks: [0.1, 0.5, 0.9, 0.4, 0.7, 0.2],
  };
  env.store.set("echo.system", { increaseContrast: true });
  const aTree = aPlayer.render("va2", { ...env.theme, background: "#ffffff", surface: "#ffffff", raised: "#f4f5f7", border: "#000000", accent: "#0040dd" });
  const waveBars = findById(aTree, "media-waveform-bars-va2");
  assert.ok(waveBars, "audio preview renders dynamic high-contrast vector waveform bars when peaks exist");
  assert.ok(findAll(waveBars, (n) => n.styles?.bg?.[0] === "#1d4ed8").length > 0, "Contrast Light uses high-contrast #1d4ed8 waveform ink");
  env.store.set("echo.system", {});
  await aPlayer.close();

  // M3: Long TreeData keys are bounded with max_w and truncate while leaving value visible
  const longKey = "long_" + "x".repeat(80);
  const treeState = new mods.tree.TreeDataState(mods.tree.jsonToTree({ [longKey]: "visible_value" }), "JSON");
  treeState.viewWidth = 380;
  const tTree = treeState.render("vt3", env.theme);
  const longRow = findAll(tTree, (n) => typeof n.elementId === "string" && n.elementId.startsWith("td-row-") && textOf(n).includes("visible_value"))[0];
  assert.ok(longRow, "row with 85-char key still renders its value");
  assert.ok(findAll(longRow, (n) => Number.isFinite(n.styles?.max_w?.[0]) && n.styles.max_w[0] <= 260).length > 0, "long key has bounded max_w");
  treeState.close();

  // L1: ImageViewport page-aligned outline computes exact fitted rect across zoom & pan
  const ivp = new mods.imageViewport.ImageViewport();
  ivp.vpWidth = 400;
  ivp.vpHeight = 800;
  const fit = ivp.fittedRect({ width: 600, height: 800 });
  assert.equal(fit.left, 0);
  assert.ok(Math.abs(fit.top - 1 / 6) < 1e-6);
  assert.equal(fit.width, 1);
  assert.ok(Math.abs(fit.height - 2 / 3) < 1e-6);
  ivp.zoomBy(2, { x: 0.5, y: 0.5 });
  const zoomed = ivp.fittedRect({ width: 600, height: 800 });
  assert.equal(zoomed.width, 2);
  assert.ok(Math.abs(zoomed.height - 4 / 3) < 1e-6);
  const framed = ivp.render("cache/echo-files/pdf-view-12345678/p1.png", null, null, {
    pageBorder: "#00000026",
    intrinsicSize: { width: 600, height: 800 },
  });
  const borderEl = findById(framed, "image-viewport-page-border");
  assert.ok(borderEl, "PDF page renders page-aligned border overlay");
  assert.deepEqual(borderEl.styles.border_color, ["#00000026"]);

  // L4: Archive Modified header distinguishes UTC vs unspecified ZIP time basis
  const arView = new mods.BetterFiles();
  arView.viewerId = "var4";
  arView.richArchive = {
    format: "TAR.GZ",
    timeBasis: "UTC",
    fileCount: 1,
    dirCount: 0,
    totalSize: 10,
    compressedSize: 8,
    entries: [{ path: "a.txt", dir: false, size: 10, modified: "2026-12-07 16:00 UTC" }],
  };
  assert.ok(textOf(arView.richArchiveView(env.theme)).includes("Modified (UTC)"));
  arView.richArchive.format = "ZIP";
  arView.richArchive.timeBasis = "local-unspecified";
  assert.ok(textOf(arView.richArchiveView(env.theme)).includes("Modified (No TZ)"));
});

test("Embedded PreviewNotice states render without card overlays or duplicate Open in buttons", async () => {
  const bigJson = '{"k":"' + "a".repeat(410 * 1024) + '"}';
  const badYaml = "title: [one, two\n  nested:\n- ]\n";
  const env = makeEnv({
    texts: {
      "/repo/bad.yaml": badYaml,
      "/repo/oversize.json": bigJson,
    },
    execHandler: (bin, args) => {
      if (bin === "/usr/bin/python3" && args.includes("--open-apps")) {
        return { code: 0, stdout: "" };
      }
      if (bin === "python3" && args.includes("--new")) {
        return { code: 0, stdout: JSON.stringify({ session: args.at(-1), retired: false }) };
      }
      if (bin === "python3" && args.includes("--close")) {
        return { code: 0, stdout: JSON.stringify({ closed: true }) };
      }
      if (bin === "python3" && args.some((a) => String(a).endsWith("/render_pdf.py"))) {
        return { code: 1, stderr: "This PDF needs a password. Open it in its default app to unlock it." };
      }
      if (bin === "python3" && args.some((a) => String(a).endsWith("/read_rich_file.py"))) {
        return { code: 1, stderr: "File is not a valid DOCX archive." };
      }
      if (bin === "python3" && args.some((a) => String(a).endsWith("/render_media.py")) && args.includes("--probe")) {
        return { code: 1, stderr: "WEBM requires optional ffmpeg (brew install ffmpeg) to preview inside Herdr." };
      }
      if (bin === "python3" && args.some((a) => String(a).endsWith("/read_notebook.py"))) {
        return { code: 0, stdout: '{"nbformat":4,"cells":[{broken' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const mods = await loadModules(env);
  const openViewer = async (viewer, file) => {
    env.props = { mode: "viewer", viewer, space: "s", file };
    const v = new mods.BetterFiles();
    v.init(env.props, env.cx);
    await flush();
    return v;
  };

  // 1. YAML parse error: embedded notice (no card overlay), monospace detail pill, no double period, Switch to Code only
  const yamlView = await openViewer("vn1", { path: "/repo/bad.yaml", root: "/repo", on: null });
  assert.ok(yamlView.structuredError && !yamlView.structuredError.includes(".."), "no double period in structuredError");
  const yamlTree = yamlView.render(env.cx);
  assert.ok(findById(yamlTree, "structured-error"), "YAML error renders embedded PreviewNotice");
  assert.equal(findById(yamlTree, "structured-error-card"), null, "no overlay window card around embedded notice");
  assert.equal(findById(yamlTree, "structured-open-app"), null, "no duplicate Open in Default App inside notice");
  const yamlDetail = findById(yamlTree, "structured-error-detail");
  assert.ok(yamlDetail && textOf(yamlDetail).length > 0, "YAML error exposes syntax diagnostic in subtle monospace pill");
  assert.ok(textOf(yamlTree).includes("Invalid YAML Syntax"));
  const switchBtn = findById(yamlTree, "structured-switch-code");
  assert.ok(switchBtn, "YAML error offers primary Switch to Code button");
  click(switchBtn, env.cx);
  assert.equal(yamlView.showsStructuredPreview(), false, "clicking Switch to Code leaves structured preview");
  await yamlView.close();

  // 2. Oversized 400 KB JSON: embedded caution notice + Switch to Code
  const jsonView = await openViewer("vn2", { path: "/repo/oversize.json", root: "/repo", on: null });
  const jsonTree = jsonView.render(env.cx);
  assert.ok(findById(jsonTree, "structured-error"));
  assert.equal(findById(jsonTree, "structured-error-card"), null);
  const jsonText = textOf(jsonTree);
  assert.ok(jsonText.includes("File Too Large for Structured Preview"));
  assert.ok(jsonText.includes("400 KB structured preview limit"));
  assert.ok(findById(jsonTree, "structured-switch-code"));
  assert.equal(findById(jsonTree, "structured-open-app"), null);
  await jsonView.close();

  // 3. Password-protected PDF: embedded caution notice, omits dead #pdf-bar, keeps #pdf-retry, no duplicate #pdf-open
  const pdfView = await openViewer("vn3", { path: "/repo/locked.pdf", root: "/repo", on: null });
  const pdfTree = pdfView.render(env.cx);
  assert.ok(findById(pdfTree, "pdf-reader"), "preserves #pdf-reader wrapper");
  assert.equal(findById(pdfTree, "pdf-bar"), null, "omits disabled #pdf-bar on error");
  assert.ok(findById(pdfTree, "pdf-notice"), "PDF error renders embedded PreviewNotice");
  assert.equal(findById(pdfTree, "pdf-notice-card"), null);
  assert.ok(textOf(pdfTree).includes("Password-Protected PDF"));
  assert.ok(findById(pdfTree, "pdf-retry"));
  assert.equal(findById(pdfTree, "pdf-open"), null, "external open is merged into top-right capsule");
  await pdfView.close();

  // 4. Rich DOCX error: embedded notice with #rich-retry only (no duplicate #rich-open-app)
  const docxView = await openViewer("vn4", { path: "/repo/corrupt.docx", root: "/repo", on: null });
  const docxTree = docxView.render(env.cx);
  assert.ok(findById(docxTree, "rich-error"));
  assert.equal(findById(docxTree, "rich-error-card"), null);
  assert.ok(textOf(docxTree).includes("Unable to Preview DOCX"));
  assert.ok(findById(docxTree, "rich-retry"));
  assert.equal(findById(docxTree, "rich-open-app"), null);
  await docxView.close();

  // 5. Media optional ffmpeg WebM error: embedded caution notice with #media-retry only
  const mediaView = await openViewer("vn5", { path: "/repo/clip.webm", root: "/repo", on: null });
  const mediaTree = mediaView.render(env.cx);
  assert.ok(findById(mediaTree, "media-error-vn5"));
  assert.equal(findById(mediaTree, "media-error-vn5-card"), null);
  assert.ok(textOf(mediaTree).includes("WEBM Codec Needs Optional ffmpeg"));
  assert.ok(findById(mediaTree, "media-retry-vn5"));
  assert.equal(findById(mediaTree, "media-open-err-vn5"), null);
  await mediaView.close();

  // 6. Notebook parse error: embedded notice preserving notebookProblem + working View Source button
  const nbView = await openViewer("vn6", { path: "/repo/bad.ipynb", root: "/repo", on: null });
  assert.ok(nbView.notebookProblem);
  const nbTree = nbView.render(env.cx);
  assert.ok(findById(nbTree, "notebook-error"));
  assert.equal(findById(nbTree, "notebook-error-card"), null);
  assert.ok(textOf(nbTree).includes(nbView.notebookProblem), "preserves verbatim notebookProblem");
  const viewSourceBtn = findById(nbTree, "notebook-view-source");
  assert.ok(viewSourceBtn, "Notebook error offers View Source action");
  assert.equal(findById(nbTree, "notebook-open-default"), null);
  click(viewSourceBtn, env.cx);
  assert.equal(nbView.notebookView(), "source", "clicking View Source switches to source mode");
  await nbView.close();
});

test("local HTML source has two ways to request the rendered Echo Browser page", async () => {
  const path = "/repo/index #+ 測試.HTM";
  const file = { path, root: "/repo", on: null };
  const app = { name: "Safari", bundle: "com.apple.Safari" };
  const env = makeEnv({ file, texts: { [path]: "<h1>Hello</h1>" }, sharedInit: {
    "echo-files.open-apps-cache": { htm: { defaultApp: app, apps: [app] } },
  } });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init(env.props, env.cx);
  await flush();
  const header = findById(view.render(env.cx), "viewer-actions");
  const ids = header.childrenList.map(el => el.elementId);
  assert.equal(ids.indexOf("viewer-open-browser") + 1, ids.indexOf("viewer-open-in"));
  const spec = view.viewerOpenSpec(env.theme);
  assert.equal(spec.triggerLabel, "Open in Safari");
  assert.deepEqual(Array.from(spec.choices.slice(0, 2), choice => choice.label), ["Echo Browser", "Safari"]);
  assert.equal(spec.choices[0].icon, "mods/echo-icons/ui/globe.svg");
  const request = "echo-browser.open-request";
  const expected = { space: "s", url: "file:///repo/index%20%23%2B%20%E6%B8%AC%E8%A9%A6.HTM" };
  click(findById(header, "viewer-open-browser"), env.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(env.store.get(request))), { ...expected, seq: env.store.get(request).seq });
  assert.ok(Number.isFinite(env.store.get(request).seq));
  env.store.delete(request);
  spec.runChoice("herdr-browser");
  assert.equal(env.store.get(request)?.url, expected.url);
  assert.equal(env.store.has("echo-browser.pages"), false);

  env.spaces[0].machine = "remote";
  assert.equal(findById(view.render(env.cx), "viewer-open-browser"), null);
  assert.equal(view.viewerOpenSpec(env.theme).choices.some(choice => choice.id === "herdr-browser"), false);
  view.file = { ...view.file, on: "remote" };
  assert.equal(view.viewerOpenSpec(env.theme), null);
});

test("Unified suffix-smart Open in pre-warms once at startup and queries only on uncached binary suffixes", async () => {
  const warmPayload = {
    pdf: {
      ext: "pdf",
      defaultApp: { name: "Preview", bundle: "com.apple.Preview" },
      apps: [
        { name: "Preview", bundle: "com.apple.Preview" },
        { name: "Adobe Acrobat Reader", bundle: "com.adobe.Reader" },
        { name: "Microsoft Word", bundle: "com.microsoft.Word" },
        { name: "VS Code", bundle: "com.microsoft.VSCode" },
      ],
    },
    docx: {
      ext: "docx",
      defaultApp: { name: "Microsoft Word", bundle: "com.microsoft.Word" },
      apps: [
        { name: "Microsoft Word", bundle: "com.microsoft.Word" },
        { name: "Pages", bundle: "com.apple.iWork.Pages" },
        { name: "LibreOffice", bundle: "org.libreoffice.script" },
      ],
    },
    csv: {
      ext: "csv",
      defaultApp: { name: "Numbers", bundle: "com.apple.iWork.Numbers" },
      apps: [
        { name: "Numbers", bundle: "com.apple.iWork.Numbers" },
        { name: "Microsoft Excel", bundle: "com.microsoft.Excel" },
      ],
    },
    sqlite: {
      ext: "sqlite",
      defaultApp: null,
      apps: [],
    },
    __code__: {
      ext: "__code__",
      defaultApp: { name: "Xcode", bundle: "com.apple.dt.Xcode" },
      apps: [
        { name: "Xcode", bundle: "com.apple.dt.Xcode" },
        { name: "VS Code", bundle: "com.microsoft.VSCode" },
        { name: "TeXShop", bundle: "TeXShop" },
      ],
    },
  };

  const env = makeEnv({
    texts: {
      "/repo/data.csv": "a,b\n1,2\n",
      "/repo/config.yaml": "name: test\n",
      "/repo/main.rs": "fn main() {}\n",
    },
    sharedInit: {
      "echo-files.has-changes": true,
    },
    execHandler: (bin, args) => {
      if (bin === "mdfind") {
        const q = String(args[0] ?? "");
        const matched = q.includes("com.microsoft.VSCode") || q.includes("com.sublimetext.4");
        return { code: 0, stdout: matched ? "/Applications/App.app\n" : "" };
      }
      if (bin === "/usr/bin/python3" && args.includes("--warm-open-apps")) {
        return { code: 0, stdout: JSON.stringify(warmPayload) };
      }
      if (bin === "/usr/bin/python3" && args.includes("--open-apps")) {
        const target = String(args.at(-1) ?? "");
        if (target.endsWith(".blend")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ext: "blend",
              defaultApp: { name: "Blender", bundle: "org.blenderfoundation.blender" },
              apps: [{ name: "Blender", bundle: "org.blenderfoundation.blender" }],
            }),
          };
        }
        return { code: 0, stdout: "" };
      }
      if (bin === "python3" && args.includes("--new")) {
        return { code: 0, stdout: JSON.stringify({ session: args.at(-1), retired: false }) };
      }
      if (bin === "python3" && args.includes("--close")) {
        return { code: 0, stdout: JSON.stringify({ closed: true }) };
      }
      if (bin === "python3" && args.includes("--doc")) {
        return { code: 0, stdout: JSON.stringify({ version: "v1", format: "DOCX", markdown: "# Hello" }) };
      }
      if (bin === "python3" && args.includes("--sqlite")) {
        return { code: 0, stdout: JSON.stringify({ version: "v1", format: "SQLITE", tables: ["t"], activeTable: "t", columns: ["id"], rows: [["1"]], totalRows: 1 }) };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });
  const mods = await loadModules(env);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const openAppsCalls = () => env.execs.filter((e) => e.bin === "/usr/bin/python3");

  // 0. Startup snapshots worker pre-warms editors + open-apps-cache in ONE batch call
  env.props = { mode: "snapshots" };
  const snapWorker = new mods.BetterFiles();
  snapWorker.init(env.props, env.cx);
  await flush();
  assert.equal(openAppsCalls().filter((e) => e.args.includes("--warm-open-apps")).length, 1, "startup runs --warm-open-apps once");
  assert.equal(openAppsCalls().filter((e) => e.args.includes("--open-apps")).length, 0, "startup runs zero per-file probes");
  await snapWorker.close();

  const openViewer = async (viewer, file) => {
    env.props = { mode: "viewer", viewer, space: "s", file };
    const v = new mods.BetterFiles();
    v.init(env.props, env.cx);
    await flush();
    return v;
  };
  const openTrigger = (tree) => findById(tree, "viewer-open-in")?.styles?.trigger?.[0] ?? null;

  // 1. PDF -> frame-0 "Open in Preview", excludes VS Code/Word noise, dispatches open -b & open -R, ZERO extra subprocesses
  const pdfView = await openViewer("vo1", { path: "/repo/guide.pdf", root: "/repo", on: null });
  const pdfTree = pdfView.render(env.cx);
  const pdfTrigger = openTrigger(pdfTree);
  assert.ok(pdfTrigger && textOf(pdfTrigger).includes("Open in Preview"), `expected Open in Preview, got: ${textOf(pdfTrigger)}`);
  assert.deepEqual([pdfTrigger.styles.h, pdfTrigger.styles.rounded], [[24], [12]], "S1: MenuButton matches 24px viewer action row");
  const pdfSpec = pdfView.viewerOpenSpec(env.theme);
  assert.deepEqual(
    plain(pdfSpec.choices.map((c) => c.id)),
    ["com.apple.Preview", "com.adobe.Reader", "finder"],
  );
  pdfSpec.runChoice("com.apple.Preview");
  pdfSpec.runChoice("finder");
  assert.ok(env.execs.some((e) => e.bin === "open" && e.args.join(" ") === "-b com.apple.Preview /repo/guide.pdf"));
  assert.ok(env.execs.some((e) => e.bin === "open" && e.args.join(" ") === "-R /repo/guide.pdf"));

  // Narrow pane (< 420px) shortens trigger to "Open in"
  pdfView.findWidth = 340;
  assert.equal(openTrigger(pdfView.render(env.cx)).childrenList[0], "Open in");
  await pdfView.close();

  // 2. DOCX -> trigger says "Open in Word", menu keeps full "Microsoft Word" + "Pages" + "LibreOffice", docBar has no duplicate Open in App
  const docxView = await openViewer("vo2", { path: "/repo/report.docx", root: "/repo", on: null });
  const docxTree = docxView.render(env.cx);
  assert.ok(textOf(openTrigger(docxTree)).includes("Open in Word"));
  assert.equal(findById(docxTree, "doc-open-app-vo2"), null, "docBar no longer has duplicate Open in App button");
  const docxSpec = docxView.viewerOpenSpec(env.theme);
  assert.deepEqual(
    plain(docxSpec.choices.map((c) => c.label)),
    ["Microsoft Word", "Pages", "LibreOffice", "Show in Finder"],
  );
  await docxView.close();

  // 3. CSV (hybrid) -> Spreadsheet apps first, then divided Code Editors, then divided Show in Finder
  const csvView = await openViewer("vo3", { path: "/repo/data.csv", root: "/repo", on: null });
  const csvSpec = csvView.viewerOpenSpec(env.theme);
  assert.equal(csvSpec.triggerLabel, "Open in Numbers");
  assert.deepEqual(
    plain(csvSpec.choices.map((c) => [c.label, Boolean(c.divided)])),
    [
      ["Numbers", false],
      ["Microsoft Excel", false],
      ["VS Code", true],
      ["Sublime Text", false],
      ["Show in Finder", true],
    ],
  );
  await csvView.close();

  // 4. YAML & arbitrary unlisted code suffix (.rs) -> hit pre-warmed __code__ bucket with ZERO extra subprocesses
  const yamlView = await openViewer("vo4", { path: "/repo/config.yaml", root: "/repo", on: null });
  const yamlSpec = yamlView.viewerOpenSpec(env.theme);
  assert.equal(yamlSpec.triggerLabel, "Open in VS Code");
  assert.deepEqual(
    plain(yamlSpec.choices.map((c) => c.label)),
    ["VS Code", "Sublime Text", "Xcode", "Show in Finder"],
  );
  await yamlView.close();

  const rsView = await openViewer("vo4b", { path: "/repo/main.rs", root: "/repo", on: null });
  assert.equal(rsView.viewerOpenSpec(env.theme).triggerLabel, "Open in VS Code");
  await rsView.close();

  // 5. SQLite with 0 installed GUI apps -> trigger says "Open in Finder"
  const dbView = await openViewer("vo5", { path: "/repo/store.sqlite", root: "/repo", on: null });
  const dbSpec = dbView.viewerOpenSpec(env.theme);
  assert.equal(dbSpec.triggerLabel, "Open in Finder");
  assert.deepEqual(plain(dbSpec.choices.map((c) => c.id)), ["finder", "default-app"]);
  await dbView.close();

  // Confirm ZERO per-file --open-apps calls happened across all 6 pre-warmed/code files above
  assert.equal(openAppsCalls().length, 1, "zero post-startup subprocesses across pre-warmed and code suffixes");

  // 6. Uncached exotic binary suffix (.blend) -> triggers ONE lazy lookup, shows "Open in Blender", caches for second .blend
  const blend1 = await openViewer("vo6a", { path: "/repo/scene.blend", root: "/repo", on: null });
  assert.equal(openAppsCalls().filter((e) => e.args.includes("--open-apps")).length, 1, "one-time lookup for uncached binary suffix");
  assert.equal(blend1.viewerOpenSpec(env.theme).triggerLabel, "Open in Blender");
  await blend1.close();

  const blend2 = await openViewer("vo6b", { path: "/repo/character.blend", root: "/repo", on: null });
  assert.equal(openAppsCalls().filter((e) => e.args.includes("--open-apps")).length, 1, "second .blend reuses cache with zero subprocesses");
  assert.equal(blend2.viewerOpenSpec(env.theme).triggerLabel, "Open in Blender");
  await blend2.close();

  // 7. Remote file -> viewer-open-in is omitted
  const remoteView = await openViewer("vo7", { path: "/repo/guide.pdf", root: "/repo", on: "box" });
  assert.equal(findById(remoteView.render(env.cx), "viewer-open-in"), null);
  await remoteView.close();
});

test("File Preview scrollbars use corner insets + rounded_full and Cmd+T inside viewer follows active space live folder", async () => {
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const ran = [];
  const file = { path: "/repo-b/README.md", root: "/repo-b", on: null };
  const env = makeEnv({
    file,
    texts: { "/repo-b/README.md": "# Heading\n\nBody paragraph.\n" },
    sharedInit: { layout: "echo" },
  });
  env.props = { mode: "viewer", viewer: "v-sb", space: "space-b", file };
  env.onRun = (cmd, args) => ran.push([cmd, args]);
  env.spaces = [
    { id: "space-a", name: "repo-a", folder: "/repo-a", active: false, tabs: [{ id: "ta", name: "1", active: true }] },
    { id: "space-b", name: "repo-b", folder: "/Users/stale", active: true, tabs: [{ id: "tb-term", name: "1", active: false }, { id: "tb-file", name: "README.md", active: true }] },
  ];
  env.panes = [
    { pane: "pa", tab: "ta", terminal: "t1", cwd: "/repo-a", focused: true },
    { pane: "pb-term", tab: "tb-term", terminal: "t2", cwd: "/repo-b", focused: false },
    { pane: "pb-file", tab: "tb-file", mod: "echo-files", terminal: null, cwd: null, focused: false },
  ];
  env.focused = { space: "space-b", tab: "tb-file", pane: "pb-file", terminal: null, cwd: null };
  const mods = await loadModules(env);
  const v = new mods.BetterFiles();
  v.init({ mode: "viewer", viewer: "v-sb", space: "space-b", file }, env.cx);
  await flush();
  assert.ok(
    env.keyBinds.some(b => b.keystroke === "cmd-t" && b.action === "echo-files.new-tab" && b.context === "EchoFileViewer"),
    "viewer binds cmd-t inside EchoFileViewer",
  );

  // Markdown preview scrollbar has viewport_from_layout, top=6, bottom=12, right=2, rounded_full.
  const previewTree = v.render(env.cx);
  const mdBar = findAll(previewTree, n => n?.kind === "scrollbar")[0];
  assert.ok(mdBar, "Markdown preview mounts a vertical scrollbar");
  assert.deepEqual(plain(mdBar.styles.viewport_from_layout), []);
  assert.deepEqual(plain(mdBar.styles.top), [6]);
  assert.deepEqual(plain(mdBar.styles.bottom), [10]);
  assert.deepEqual(plain(mdBar.styles.right), [2]);
  assert.deepEqual(plain(mdBar.styles.rounded_full), []);

  // Code linesView scrollbar also has viewport_from_layout, top=6, bottom=12, right=2, rounded_full.
  v.setViewer("v-sb", { markdown: "code" });
  const codeTree = v.render(env.cx);
  const codeBar = findAll(codeTree, n => n?.kind === "scrollbar")[0];
  assert.ok(codeBar, "Code linesView mounts a vertical scrollbar");
  assert.deepEqual(plain(codeBar.styles.viewport_from_layout), []);
  assert.deepEqual(plain(codeBar.styles.top), [6]);
  assert.deepEqual(plain(codeBar.styles.bottom), [10]);
  assert.deepEqual(plain(codeBar.styles.right), [2]);
  assert.deepEqual(plain(codeBar.styles.rounded_full), []);

  // Triggering echo-files.new-tab action dispatches tab.new with active space-b & /repo-b.
  const viewerRoot = findById(previewTree, "echo-files-viewer");
  assert.equal(typeof viewerRoot?.actions?.["echo-files.new-tab"], "function");
  viewerRoot.actions["echo-files.new-tab"]({}, env.cx);
  await flush();
  assert.deepEqual(plain(ran), [["tab.new", { space: "space-b", folder: "/repo-b" }]]);
  await v.close();
});

test("PillScrollbarThumbView isolates 60Hz scroll updates to child entity and keeps narrow edge hitbox", async () => {
  const env = makeEnv({});
  const { higUi } = await loadModules(env);
  const { pillScrollbar, trackScrollThumb, stopScrollThumbs } = higUi;

  let scrollY = 0;
  const handle = {
    offset: () => ({ x: 0, y: scrollY }),
    content_size: () => ({ width: 800, height: 4000 }),
    viewport_size: () => ({ width: 800, height: 500 }),
  };
  let parentNotifies = 0;
  let childNotifies = 0;
  const createdEntities = [];
  const tickTimers = [];
  const cx = {
    new(Cls, props) {
      const inst = new Cls();
      inst.init?.(props);
      const ent = { __entity: true, inst, released: false, release() { this.released = true; return true; } };
      createdEntities.push(ent);
      return ent;
    },
    notify(target) {
      if (target && target.__entity) childNotifies++;
      else parentNotifies++;
    },
    timer: {
      every(ms, fn) {
        const rec = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
        tickTimers.push(rec);
        return rec;
      },
    },
  };
  const view = { isClosed: false };

  // Before first scroll: narrow w(12) right strip, NEVER inset_0() over content
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const bar0 = makeElement("scrollbar");
  const layer0 = pillScrollbar(bar0, { id: "md-scroll", handle, view });
  assert.equal(layer0.elementId, "md-scroll-pill-scrollbar");
  assert.equal(layer0.styles.inset_0, undefined, "vertical pillScrollbar layer must not cover content with inset_0");
  assert.deepEqual(plain(layer0.styles.w), [12]);
  assert.deepEqual(plain(layer0.styles.right), [0]);

  // First wheel tick creates PillScrollbarThumbView and notifies parent ONCE to mount it
  trackScrollThumb(view, "md-scroll", handle, cx);
  assert.equal(createdEntities.length, 1, "created one isolated PillScrollbarThumbView entity");
  assert.equal(parentNotifies, 1, "parent notified once to mount child entity");
  assert.equal(tickTimers.length, 1);

  // Parent renders once and mounts child entity
  const bar1 = makeElement("scrollbar");
  const layer1 = pillScrollbar(bar1, { id: "md-scroll", handle, view });
  assert.ok(layer1.childrenList.includes(createdEntities[0]), "parent mounts isolated thumb entity");

  // Simulate 20 scroll frames: ONLY child entity is notified (0 parent re-renders!)
  for (let step = 1; step <= 20; step++) {
    scrollY = step * 80;
    tickTimers[0].fn(cx);
  }
  assert.equal(parentNotifies, 1, "parent receives ZERO re-renders during 20 scroll frames");
  assert.equal(childNotifies, 20, "only child thumb entity notified on every scroll offset change");

  // Child entity renders updated thumb geometry cleanly
  const thumbTree = createdEntities[0].inst.render();
  const thumb = findById(thumbTree, "md-scroll-scroll-thumb");
  assert.ok(thumb, "child entity renders rounded pill thumb");
  assert.ok(thumb.styles.top[0] > 6, "thumb top moved proportionally with scrollY");

  // Horizontal scrollbar constrains layer to bottom strip (not inset_0)
  const hLayer = pillScrollbar(makeElement("scrollbar"), { id: "tab-scroll", handle, axis: "horizontal", view });
  assert.equal(hLayer.styles.inset_0, undefined);
  assert.deepEqual(plain(hLayer.styles.bottom), [0]);

  // Cleanup releases child entity and cancels timer
  stopScrollThumbs(view);
  assert.equal(createdEntities[0].released, true, "stopScrollThumbs releases thumb entity");
  assert.equal(tickTimers[0].canceled, true, "stopScrollThumbs cancels timer");
});

test("Multi-block ordered Markdown + Code Fence selection and Cmd+C copy preserve full document order", async () => {
  const mdPath = "/repo/MULTI.md";
  const md = [
    "# Heading",
    "",
    "Paragraph One text.",
    "",
    "Paragraph Two text.",
    "",
    "```js",
    "const codeFenceVal = 42;",
    "```",
    "",
  ].join("\n");
  const env = makeEnv({
    file: { path: mdPath, root: "/repo", on: null },
    texts: { [mdPath]: md },
    sharedInit: { layout: "echo" },
  });
  env.props = { mode: "viewer", viewer: "v-multi", space: "s", file: { path: mdPath, root: "/repo", on: null } };
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-multi", space: "s", file: { path: mdPath, root: "/repo", on: null } }, env.cx);
  await flush();

  let root = view.render(env.cx);
  // Default code block is native selectable Markdown without duplicate language label
  const codeMd = findById(root, "viewer-code-v-multi-6-md");
  assert.ok(codeMd, "code fence defaults to native selectable TextView.markdown");
  assert.ok(!textOf(codeMd).startsWith("```js"), "nested fence omits duplicate language badge");
  assert.ok(textOf(codeMd).includes("const codeFenceVal = 42;"));

  // Report selections OUT OF ORDER across Code Fence, Paragraph 1, and Paragraph 2
  const mdEls = findAll(root, (el) => el.kind === "markdown");
  const p1 = mdEls.find((el) => textOf(el).includes("Paragraph One"));
  const p2 = mdEls.find((el) => textOf(el).includes("Paragraph Two"));
  assert.ok(p1 && p2);

  codeMd.handlers.on_selection_change({ text: "const codeFenceVal = 42;" }, env.cx);
  p2.handlers.on_selection_change({ text: "Paragraph Two" }, env.cx);
  p1.handlers.on_selection_change({ text: "Paragraph One" }, env.cx);

  // Cmd+C joins all three in EXACT document order (Paragraph 1 -> Paragraph 2 -> Code Fence)
  root = view.render(env.cx);
  assert.equal(textOf(findById(root, "viewer-copy")).trim(), "Copy Selection");
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "Paragraph One\n\nParagraph Two\n\nconst codeFenceVal = 42;");

  // Clearing one block keeps the remaining two in order
  p2.handlers.on_selection_change(null, env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "Paragraph One\n\nconst codeFenceVal = 42;");

  // Clearing remaining blocks resets selection state and toolbar button back to Copy
  p1.handlers.on_selection_change(null, env.cx);
  codeMd.handlers.on_selection_change(null, env.cx);
  assert.equal(view.hasActiveSelection(), false);
  view.copiedAction = null;
  root = view.render(env.cx);
  assert.equal(textOf(findById(root, "viewer-copy")).trim(), "Copy");

  await view.close();
});

test("Structured Tree/Grid, Archive, linesView focus viewer on click for Cmd+C and expose SelectableText strips", async () => {
  const jsonPath = "/repo/cfg.json";
  const csvPath = "/repo/metrics.csv";
  const env = makeEnv({
    file: { path: jsonPath, root: "/repo", on: null },
    texts: {
      [jsonPath]: JSON.stringify({ service: "liquid-glass", port: 8080 }, null, 2),
      [csvPath]: "Metric,Value\nFPS,120\nRenders,0\n",
    },
    sharedInit: { layout: "echo" },
  });
  env.props = { mode: "viewer", viewer: "v-sel", space: "s", file: { path: jsonPath, root: "/repo", on: null } };
  const { BetterFiles, nbPreview } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-sel", space: "s", file: { path: jsonPath, root: "/repo", on: null } }, env.cx);
  await flush();

  let focusCount = 0;
  view.findFocus.focus = () => { focusCount++; };

  // 1. JSON Tree Preview: clicking node focuses viewer -> Cmd+C copies node value; SelectableText allows substring highlight
  let root = view.render(env.cx);
  const treeList = findAll(root, (el) => el.kind === "v_virtual_list")[0];
  treeList.handlers.on_item_click("n0.0", env.cx);
  assert.ok(focusCount >= 1, "clicking tree node focuses findFocus for Cmd+C");
  root = view.render(env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "liquid-glass");

  const tdSel = findById(root, "td-sel-v-sel");
  assert.ok(tdSel && tdSel.kind === "html", "JSON Tree renders SelectableText value strip");
  tdSel.handlers.on_selection_change({ text: "liquid" }, env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "liquid", "substring highlight in SelectableText overrides whole-node Cmd+C");

  // 2. CSV DataGrid Preview: clicking row focuses viewer -> Cmd+C copies row TSV; SelectableText strip appears
  view.viewerFile = { path: csvPath, root: "/repo", on: null };
  view.setViewer(view.viewerId, { file: view.viewerFile, structured: undefined });
  view.syncViewer(env.cx);
  await flush();
  const fBefore = focusCount;
  root = view.render(env.cx);
  const gridList = findAll(root, (el) => el.kind === "v_virtual_list")[0];
  gridList.handlers.on_item_click("dg-r-0", env.cx);
  assert.ok(focusCount > fBefore, "clicking grid row focuses findFocus for Cmd+C");
  root = view.render(env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "FPS\t120");
  const dgSel = findById(root, "dg-sel-v-sel");
  assert.ok(dgSel && dgSel.kind === "html", "selected grid row exposes SelectableText strip");
  dgSel.handlers.on_selection_change({ text: "120" }, env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "120");

  // 3. Notebook code cell Select text toggle mounts selectable Markdown wired to onSelectionChange
  const nbSelections = [];
  const nb = new nbPreview.NotebookPreview(
    { cells: [{ id: "cell-0", index: 0, kind: "code", language: "python", source: "x = 123", executionCount: 1, title: null, magic: null }] },
    { onSelectionChange: (k, sel) => nbSelections.push([k, sel?.text ?? ""]) },
  );
  nb.init(env.cx);
  let cellEl = nb.renderCell(nb.notebook.cells[0], env.theme);
  const selToggle = findById(cellEl, "cell-0-select");
  assert.ok(selToggle, "notebook code cell has Select text toggle");
  click(selToggle, env.cx);
  cellEl = nb.renderCell(nb.notebook.cells[0], env.theme);
  const codeMdEl = findById(cellEl, "code-md-0");
  assert.ok(codeMdEl && codeMdEl.kind === "markdown", "toggling Select text renders selectable Markdown");
  codeMdEl.handlers.on_selection_change({ text: "x = 123" }, env.cx);
  assert.deepEqual(nbSelections.at(-1), ["nb-code-0", "x = 123"]);
  nb.close();

  await view.close();
});

test("Viewer skips git readHunks in Preview/Editor, watches local files with clean cancel, and throttles idle image polls", async () => {
  const mdPath = "/repo/docs/guide.md";
  const watches = [];
  const env = makeEnv({
    file: { path: mdPath, root: "/repo", on: null },
    texts: {
      [mdPath]: "# Guide\n\n![Shot](shot.png)\n",
      "/app/mods/echo-files/mod.json": JSON.stringify({ settings: { gutter: true } }),
    },
    execHandler: (bin, args) => {
      if (bin === "sh" && args[2] === "copy-image") return { code: 0, stdout: "" };
      if (bin === "git") return { code: 0, stdout: "" };
      return { code: 0, stdout: "" };
    },
  });
  const origWatch = env.watchFolder;
  env.watchFolder = (dir) => {
    let resolve;
    const p = new Promise((r) => { resolve = r; });
    const rec = { dir, canceled: false, resolve: (paths) => resolve(paths) };
    p.cancel = () => { rec.canceled = true; resolve([]); };
    watches.push(rec);
    return p;
  };

  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-opt", space: "s", file: { path: mdPath, root: "/repo", on: null } }, env.cx);
  await flush();

  // 1. In Markdown Preview mode, ZERO git status/diff spawns occur even with gutter: true!
  const fileWatches = () => watches.filter((w) => w.dir === "/repo/docs");
  assert.equal(env.execs.filter((e) => e.bin === "git").length, 0, "no git readHunks in Markdown Preview");
  assert.equal(fileWatches().length, 1, "local file starts one watchFolder on its parent directory");
  assert.equal(fileWatches()[0].dir, "/repo/docs");

  // 2. Idle background polls throttle redundant copy-image shell spawns for already-loaded images
  const imgExecs0 = env.execs.filter((e) => e.bin === "sh" && e.args[2] === "copy-image").length;
  assert.equal(imgExecs0, 1, "initial read copies embedded image once");
  view.readFile(env.cx, { poll: true });
  await flush();
  view.readFile(env.cx, { poll: true });
  await flush();
  const imgExecs2 = env.execs.filter((e) => e.bin === "sh" && e.args[2] === "copy-image").length;
  assert.equal(imgExecs2, 1, "unchanged idle polls skip redundant copy-image spawns");
  view.readFile(env.cx, { poll: true });
  await flush();
  const imgExecs3 = env.execs.filter((e) => e.bin === "sh" && e.args[2] === "copy-image").length;
  assert.equal(imgExecs3, 2, "3rd idle poll runs safety image recheck");

  // 3. Switching to Code mode with gutter: true triggers git readHunks immediately
  const root = view.render(env.cx);
  click(findById(root, "viewer-view-code"), env.cx);
  await flush();
  assert.ok(env.execs.filter((e) => e.bin === "git").length >= 1, "switching to Code with gutter triggers readHunks");

  // 4. Local file watch event refreshes text immediately; close cancels watch cleanly
  env.texts[mdPath] = "# Guide Updated\n\n![Shot](shot.png)\n";
  fileWatches()[0].resolve([mdPath]);
  await flush();
  assert.ok(view.text.includes("# Guide Updated"), "watchFolder event triggers immediate file reload");
  assert.equal(fileWatches().length, 2, "watch loop re-arms for next change");

  await view.close();
  assert.equal(fileWatches()[1].canceled, true, "close() cancels active file watch");
  env.watchFolder = origWatch;
});

test("Phase 2 Notebook optimizations: compacted code fragments, lazy markdown lexing, Select Code toolbar toggle, and --envelope poll", async () => {
  const nbPath = "/repo/analysis.ipynb";
  const longComment = "# This is a long explanatory comment with many separate words that should pack cleanly";
  const longStr = 'msg = "the quick brown fox jumps over the lazy dog across many words"';
  const docJson = JSON.stringify({
    nbformat: 4,
    metadata: { language_info: { name: "python" } },
    cells: [
      { cell_type: "markdown", source: "# Overview\nSome narrative prose", metadata: {} },
      { cell_type: "code", source: `${longComment}\n${longStr}\ndef run():\n    return 42`, execution_count: 1, metadata: {} },
      { cell_type: "code", source: "x = 1", execution_count: 2, metadata: {} },
    ],
  });
  let envCalls = 0;
  const env = makeEnv({
    file: { path: nbPath, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args[0]?.endsWith("/read_notebook.py")) {
        if (args[2] === "--envelope") {
          envCalls++;
          if (args[3] === "ver-1") return { code: 0, stdout: JSON.stringify({ same: true, version: "ver-1" }), stderr: "" };
          return { code: 0, stdout: JSON.stringify({ same: false, version: "ver-1", text: docJson }), stderr: "" };
        }
        return { code: 0, stdout: docJson, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const { BetterFiles } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-nb2", space: "s", file: { path: nbPath, root: "/repo", on: null } }, env.cx);
  await flush();

  const nb = view.notebookPreview;
  assert.ok(nb, "notebook preview mounted");
  // 1. Markdown cell 0 is NOT eagerly lexed into codeCache until Source is opened
  assert.equal(nb.codeCache.has(0), false, "markdown cells skip eager lexing on preparePage");
  assert.equal(nb.codeCache.has(1), true, "code cell 1 is lexed on preparePage");

  // 2. Compacted fragments dramatically cut token div count on comments/strings
  const lines1 = nb.linesFor(nb.notebook.cells[1]);
  assert.ok(lines1[0].fragments.length > 12, "raw fragments stay word-level for codeLines compatibility");
  assert.ok(lines1[0].compact.length <= 3, `compacted comment should be <=3 runs, got ${lines1[0].compact.length}`);
  assert.equal(lines1[0].compact.map((f) => f.text).join(""), lines1[0].text, "compacted comment preserves exact text");
  assert.ok(lines1[1].compact.length < lines1[1].fragments.length / 2, "compacted string reduces DOM count by >2x");

  // 3. Toolbar Select Code switches ALL code cells to selectable Markdown and back
  let root = view.render(env.cx);
  const selAllBtn = findById(root, "notebook-select-code");
  assert.ok(selAllBtn, "toolbar exposes Select Code toggle");
  click(selAllBtn, env.cx);
  assert.equal(nb.selectAllCode, true);
  root = view.render(env.cx);
  assert.ok(findById(root, "code-md-1"), "cell 1 switched to selectable Markdown");
  assert.ok(findById(root, "code-md-2"), "cell 2 switched to selectable Markdown");
  click(findById(root, "notebook-select-code"), env.cx);
  assert.equal(nb.selectAllCode, false);
  root = view.render(env.cx);
  assert.equal(findById(root, "code-md-1"), null, "cell 1 left selectable Markdown");
  assert.ok(nb.buildRows(13).rows.some((r) => r.kind === "code-line" && r.cellIndex === 1), "cell 1 returned to syntax-highlighted virtualized lines");

  // 4. --envelope polls short-circuit unchanged files without rebuilding preview
  const previewBefore = view.notebookPreview;
  view.readFile(env.cx, { poll: true });
  await flush();
  assert.equal(view.notebookPollVersion, "ver-1");
  const notifiesBefore = env.notifies;
  view.readFile(env.cx, { poll: true });
  await flush();
  assert.equal(envCalls, 2);
  assert.equal(view.notebookPreview, previewBefore, "unchanged --envelope poll preserves preview");
  assert.equal(env.notifies, notifiesBefore, "unchanged --envelope poll triggers zero renders");

  await view.close();
});

test("Phase 2 isolated viewports, PDF Select text mode with cache reuse, and isolated MediaPreview ticks", async () => {
  const notifyTargets = [];
  const pdfPath = "/repo/manual.pdf";
  let pdfTextCalls = 0;
  const env = makeEnv({
    file: { path: pdfPath, root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args[1]?.endsWith("/render_pdf.py")) {
        if (args[2] === "--new") return { code: 0, stdout: JSON.stringify({ session: "pdf-view-isol1234" }), stderr: "" };
        if (args[2] === "--close") return { code: 0, stdout: JSON.stringify({ closed: true }), stderr: "" };
        if (args[2] === "--text") {
          pdfTextCalls++;
          return { code: 0, stdout: JSON.stringify({ page: Number(args[4]), version: "v1", text: "Selectable PDF paragraph" }), stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ version: "v1", page: Number(args[3]), total: 2, asset: `cache/echo-files/${args[7]}/pdf-p${args[3]}.png` }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const origNotify = env.cx.notify;
  env.cx.notify = (target) => {
    notifyTargets.push(target);
    origNotify(target);
  };
  const { BetterFiles, media } = await loadModules(env);
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-pdf2", space: "s", file: { path: pdfPath, root: "/repo", on: null } }, env.cx);
  await flush();
  // Finish PDF decode probe so page 1 is shown
  let root = view.render(env.cx);
  const probe = findById(root, `pdf-decode-${view.pdf.decode.asset}`);
  probe.handlers.on_size_change({ width: 800, height: 1000 }, env.cx);
  root = view.render(env.cx);

  // 1. PdfViewport pinch-zoom and pan notify ONLY canvasEntity (0 parent renders!)
  assert.ok(view.pdf.viewport.canvasEntity, "PdfViewport creates retained canvasEntity");
  notifyTargets.length = 0;
  const vpEl = findById(root, "image-viewport");
  vpEl.handlers.on_pinch({ delta: 0.8, touch_phase: "moved", bounds: { width: 600, height: 800 }, local_position: { x: 300, y: 400 } }, env.cx);
  vpEl.handlers["down-left"]({ click_count: 1, bounds: { width: 600, height: 800 }, local_position: { x: 300, y: 400 } }, env.cx);
  vpEl.handlers.on_mouse_move({ bounds: { width: 600, height: 800 }, local_position: { x: 250, y: 360 } }, env.cx);
  assert.ok(notifyTargets.length >= 3);
  assert.ok(notifyTargets.every((t) => t === view.pdf.viewport.canvasEntity), "pinch & pan notify ONLY canvasEntity, 0 parent renders");

  // 2. PDF Select text mode extracts & caches text, supports Cmd+C, and reuses cache for Copy Page
  click(findById(root, "pdf-text-toggle"), env.cx);
  await flush();
  assert.equal(pdfTextCalls, 1);
  root = view.render(env.cx);
  const pdfSel = findById(root, `pdf-text-${view.viewerId}-1`);
  assert.ok(pdfSel && pdfSel.kind === "html", "PDF text mode mounts SelectableText");
  pdfSel.handlers.on_selection_change({ text: "PDF paragraph" }, env.cx);
  root.actions["echo-files.copy-preview"]({}, env.cx);
  assert.equal(env.clipboard.at(-1), "PDF paragraph");

  // Copy Page reuses textCache with ZERO extra python3 --text spawn
  await view.pdf.copyPageText(env.cx);
  assert.equal(pdfTextCalls, 1, "Copy Page reuses cached extracted page text without extra python spawn");
  assert.equal(env.clipboard.at(-1), "Selectable PDF paragraph");

  // 3. MediaPreview isolates playback ticks & scrubbing into viewEntity and memoizes waveform bars
  const player = new media.MediaPreview({ viewerId: "vm", viewerVisible: () => true }, { path: "/repo/song.wav", on: null }, env.cx);
  assert.ok(player.viewEntity, "MediaPreview creates retained viewEntity");
  player.meta = { kind: "audio", format: "WAV", duration: 30, hasAudio: true, hasAfplay: true, sampleRate: 44100, channels: 2, waveformPeaks: Array.from({ length: 120 }, (_, i) => (i % 10) / 10) };
  player.loading = false;
  player.playing = true;
  player.batchReady = true;
  player.playStartPos = 0;
  player.playStartWall = Date.now() - 1000;
  const bars1 = player.waveformBarsFor(player.meta.waveformPeaks, 48);
  const bars2 = player.waveformBarsFor(player.meta.waveformPeaks, 48);
  assert.equal(bars1, bars2, "waveformBarsFor memoizes binned bar heights");
  notifyTargets.length = 0;
  player.onTick(player.playEpoch, env.cx);
  assert.deepEqual(notifyTargets, [player.viewEntity], "MediaPreview playback tick notifies ONLY viewEntity, 0 parent renders");
  await player.close();
  assert.equal(player.viewEntity, null, "MediaPreview.close releases viewEntity");

  await view.close();
});

function makeTestPng(width, height, rgb = [245, 248, 252]) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function readPngSize(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf[0], 137);
  assert.equal(buf[1], 80);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test("Phase 3 Markdown image stability: PreviewImages downscales oversized inline rasters, reports dims, and viewer locks aspect-ratio frames", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p3-img-"));
  try {
    const srcDir = path.join(tmpDir, "src");
    const appHomeDir = path.join(tmpDir, "home");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(appHomeDir, { recursive: true });

    const bigPath = path.join(srcDir, "board.png");
    const smallPath = path.join(srcDir, "small.png");
    fs.writeFileSync(bigPath, makeTestPng(800, 600, [240, 244, 248]));
    fs.writeFileSync(smallPath, makeTestPng(280, 160, [40, 110, 210]));

    const env = makeEnv({
      execHandler(bin, args) {
        if (bin === "sh" && args[2] === "copy-image") {
          const r = spawnSync("sh", args, { encoding: "utf8" });
          return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        }
        if (bin === "rm") {
          const idx = args.indexOf("--");
          for (const target of args.slice(idx + 1)) {
            if (target.startsWith(appHomeDir)) fs.rmSync(target, { force: true });
          }
          return { code: 0, stdout: "" };
        }
        return { code: 0, stdout: "" };
      },
    });
    env.appHome = appHomeDir;

    const { previewImages } = await loadModules(env);
    const cache = new previewImages.PreviewImages();

    // 1. Inline Markdown cap (maxSide=400) downscales 800x600 -> 400x300 in cache while preserving source and reporting natural dims
    const changed1 = await cache.read(bigPath, { maxSide: 400 });
    assert.equal(changed1, true);
    const rel1 = cache.state(bigPath);
    assert.ok(rel1 && rel1.startsWith("cache/echo-files/"));
    assert.deepEqual({ ...cache.dimensions(bigPath) }, { width: 800, height: 600 });
    assert.deepEqual(readPngSize(bigPath), { width: 800, height: 600 }, "source PNG is never modified");
    if (fs.existsSync("/usr/bin/sips")) {
      assert.deepEqual(readPngSize(path.join(appHomeDir, rel1)), { width: 400, height: 300 }, "cached copy downscaled to maxSide");
    }

    // 2. Unchanged repeat poll returns false and keeps the exact same cache copy
    const changedRepeat = await cache.read(bigPath, { maxSide: 400 });
    assert.equal(changedRepeat, false, "unchanged downscaled image short-circuits as same");
    assert.equal(cache.state(bigPath), rel1);

    // 3. Updating source PNG produces a fresh cache copy with updated natural dims
    fs.writeFileSync(bigPath, makeTestPng(1000, 500, [200, 210, 220]));
    const changed2 = await cache.read(bigPath, { maxSide: 400 });
    assert.equal(changed2, true);
    const rel2 = cache.state(bigPath);
    assert.notEqual(rel2, rel1);
    assert.deepEqual({ ...cache.dimensions(bigPath) }, { width: 1000, height: 500 });

    // 4. Small PNG (<= maxSide) is copied verbatim and reports exact natural dims
    await cache.read(smallPath, { maxSide: 400 });
    const smallRel = cache.state(smallPath);
    assert.deepEqual({ ...cache.dimensions(smallPath) }, { width: 280, height: 160 });
    assert.deepEqual(readPngSize(path.join(appHomeDir, smallRel)), { width: 280, height: 160 });

    // 5. Standalone read (no maxSide) never downscales oversized rasters so 8x zoom stays full-res
    const standalone = new previewImages.PreviewImages();
    await standalone.read(bigPath);
    const fullRel = standalone.state(bigPath);
    assert.deepEqual(readPngSize(path.join(appHomeDir, fullRel)), { width: 1000, height: 500 }, "standalone viewer preserves full resolution");
    await standalone.close();
    await cache.close();

    // 6. BetterFiles Markdown viewer passes maxSide=2400 and wraps known-dim images in aspect-ratio frames
    const docPath = path.join(srcDir, "draft.md");
    const mdText = [
      "# Draft",
      "",
      `![Big](${bigPath})`,
      "",
      `<img src="${bigPath}" width="320" alt="Explicit"> [![Linked](${smallPath})](other.md)`,
      "",
      "````carousel",
      `![Slide 1](${smallPath})`,
      "````",
    ].join("\n");
    const file = { path: docPath, root: srcDir, on: null };
    const viewerEnv = makeEnv({
      file,
      texts: { [docPath]: mdText },
      sharedInit: {
        "echo-files.viewers": {
          v: { space: "s", tab: "tab1", pane: "p1", file, preview: false, markdown: "preview" },
        },
      },
      execHandler(bin, args) {
        if (bin === "sh" && args[2] === "copy-image") {
          const r = spawnSync("sh", args, { encoding: "utf8" });
          return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        }
        return { code: 0, stdout: "" };
      },
    });
    viewerEnv.appHome = appHomeDir;
    const { BetterFiles } = await loadModules(viewerEnv);
    const v = new BetterFiles();
    v.init({ mode: "viewer", viewer: "v", space: "s", file }, viewerEnv.cx);
    await flush();
    await flush();

    // Markdown image reads pass maxSide=2400
    const mdCopies = viewerEnv.execs.filter((e) => e.bin === "sh" && e.args[2] === "copy-image");
    assert.ok(mdCopies.length >= 2);
    assert.ok(mdCopies.every((e) => e.args[6] === "2400"), "inline Markdown images pass maxSide=2400");

    // Standalone image block reserves exact natural width (1000) + aspect-ratio pb(50.0000%)
    const framed = v.previewImage({ alt: "Big", path: bigPath });
    assert.equal(framed.styles.w?.[0], 1000, "outer frame keeps natural width bound");
    assert.ok(framed.styles.max_w_full, "outer frame caps at pane width");
    const ratioBox = framed.childrenList[0];
    assert.equal(ratioBox.styles.pb?.[0], "50.0000%", "inner frame reserves exact aspect ratio height");
    assert.equal(ratioBox.childrenList[0].kind, "image");
    assert.ok(ratioBox.childrenList[0].styles.absolute && ratioBox.childrenList[0].styles.size_full);

    // Image row respects explicit width=320 and adds max_w_full on linked items
    const row = v.previewImageRow({
      items: [
        { alt: "Explicit", path: bigPath, href: null, width: 320 },
        { alt: "Linked", path: smallPath, href: "other.md", width: 0 },
      ],
    }, 0);
    assert.equal(row.childrenList[0].styles.w?.[0], 320, "explicit width preserved on framed row item");
    assert.equal(row.childrenList[0].childrenList[0].styles.pb?.[0], "50.0000%");
    assert.ok(row.childrenList[1].styles.max_w_full, "linked image wrapper stays bounded inside row");

    // Carousel calls previewImage(..., { fill: true }) and gets direct image element
    const fillImg = v.previewImage({ alt: "Slide 1", path: smallPath }, { fill: true });
    assert.equal(fillImg.kind, "image", "fill mode returns direct image element for carousel");

    await v.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 4 smooth previews: Notebook wrapLineFragments + toggle labels, DOCX assetDims framing, and lean Grid/Archive virtual rows", async () => {
  let docxSession = "rich-view-test";
  const env = makeEnv({
    file: { path: "/repo/doc.docx", root: "/repo", on: null },
    execHandler: (bin, args) => {
      if (bin === "python3" && args.some((a) => String(a).endsWith("/read_rich_file.py"))) {
        if (args.includes("--new")) {
          docxSession = args[args.indexOf("--new") + 1];
          return { code: 0, stdout: JSON.stringify({ session: docxSession, retired: false }), stderr: "" };
        }
        if (args.includes("--doc")) {
          const rel = `cache/echo-files/${docxSession}/img0.png`;
          return {
            code: 0,
            stdout: JSON.stringify({
              version: "v-docx-1",
              format: "DOCX",
              markdown: `# Report\n\n![Chart](${rel})\n`,
              assets: [rel],
              assetDims: { [rel]: { width: 1200, height: 600 } },
            }),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const { BetterFiles, nbPreview, grid: gridMod } = await loadModules(env);

  // 1. wrapLineFragments splits long ASCII & CJK lines while keeping exact UTF-16 offsets
  const wrapped = nbPreview.wrapLineFragments(
    {
      number: 1,
      text: "alpha beta gamma delta epsilon",
      fragments: [
        { text: "alpha", kind: "keyword" }, { text: " ", kind: null },
        { text: "beta", kind: null }, { text: " ", kind: null },
        { text: "gamma", kind: null }, { text: " ", kind: null },
        { text: "delta", kind: null }, { text: " ", kind: null },
        { text: "epsilon", kind: null },
      ],
    },
    16,
  );
  assert.ok(wrapped.length >= 2, "long line wraps into multiple visual rows");
  assert.equal(wrapped[0].colStart, 0);
  assert.equal(wrapped.at(-1).colEnd, "alpha beta gamma delta epsilon".length);
  const cjkWrapped = nbPreview.wrapLineFragments(
    { number: 2, text: "中文测试字符宽度的自动换行验证", fragments: [{ text: "中文测试字符宽度的自动换行验证", kind: "string" }] },
    16,
  );
  assert.ok(cjkWrapped.length >= 2, "double-width CJK characters wrap within column limit");

  // 2. Notebook Select Code toggle keeps clear consistent label when active
  const nb = new nbPreview.NotebookPreview({
    format: "Databricks source",
    cells: [{ id: "cell-0", index: 0, kind: "code", language: "python", source: "x = 1", title: null, magic: null, executionCount: null }],
  });
  nb.init(env.cx);
  let nbEl = nb.render(env.cx);
  assert.equal(textOf(findById(nbEl, "notebook-select-code")).trim(), "Select Code");
  click(findById(nbEl, "notebook-select-code"), env.cx);
  nbEl = nb.render(env.cx);
  assert.equal(textOf(findById(nbEl, "notebook-select-code")).trim(), "Select Code", "active toggle keeps clear label");
  assert.equal(textOf(findById(nbEl, "cell-0-select")).trim(), "Select text", "active cell toggle keeps clear label");
  nb.close();

  // 3. DOCX embedded images lock aspect-ratio frames via assetDims
  const view = new BetterFiles();
  view.init({ mode: "viewer", viewer: "v-docx", space: "s", file: { path: "/repo/doc.docx", root: "/repo", on: null } }, env.cx);
  await flush();
  await flush();
  const framed = view.previewImage({ alt: "Chart", path: `/repo/cache/echo-files/${docxSession}/img0.png` });
  assert.equal(framed.styles.w?.[0], 1200, "DOCX image frame reserves natural width");
  assert.equal(framed.childrenList[0].styles.pb?.[0], "50.0000%", "DOCX image frame reserves exact aspect ratio");

  // 4. DataGrid virtual rows omit per-row native IDs
  const grid = new gridMod.DataGridState({
    badge: "CSV",
    columns: ["a", "b"],
    columnTypes: ["text", "number"],
    rows: [["one", 1], ["two", 2]],
    totalRows: 2,
  });
  const gridEl = grid.render("v-grid", env.theme);
  const gridRowIds = findAll(gridEl, (n) => typeof n.elementId === "string" && n.elementId.startsWith("dg-row-"));
  assert.equal(gridRowIds.length, 0, "DataGrid virtual rows carry no per-row element IDs");
  grid.close();

  await view.close();
});
