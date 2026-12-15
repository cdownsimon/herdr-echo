import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const { codeMarkdown, codeLanguage, expandTabs, codeLines } = await import(path.join(ROOT, "notebook-code.js"));

test("the fence outgrows the longest backtick run in the source", () => {
  assert.equal(codeMarkdown("x = 1", "python"), "```python\nx = 1\n```");
  assert.equal(codeMarkdown("a ``` b", "python"), "````python\na ``` b\n````");
  const long = "`".repeat(7);
  const out = codeMarkdown(`inner ${long} run`, "sql");
  assert.ok(out.startsWith("`".repeat(8) + "sql\n"));
  assert.ok(out.endsWith("\n" + "`".repeat(8)));
});

test("fences, prose, markup and links inside a cell stay literal code", () => {
  const sentinel = "```\n<script>alert(1)</script>\n# not a heading\n[click](https://evil.example)\n*not* italic";
  const out = codeMarkdown(sentinel, "python");
  assert.ok(out.includes(sentinel), "the source is embedded verbatim");
  const fence = out.match(/^`+/)[0];
  assert.ok(fence.length >= 4, "the outer fence outruns the embedded one");
  assert.ok(out.endsWith("\n" + fence));
});

test("unicode, indentation, blank lines and tabs are preserved byte for byte", () => {
  const source = "\tdef f():\n    return 'héllo → λ'\n\n\n\tx = 'tab\\tend'";
  const out = codeMarkdown(source, "python");
  assert.equal(out, "```python\n" + source + "\n```");
  const noNewline = codeMarkdown("x = 1", "text");
  assert.equal(noNewline, "```text\nx = 1\n```");
  const withNewline = codeMarkdown("x = 1\n", "text");
  assert.equal(withNewline, "```text\nx = 1\n```");
});

test("a language with whitespace or newlines degrades to text", () => {
  for (const bad of ["py\nth\non", "c++</script>", "", "a b", "`evil`", "lang\n# heading"]) {
    const out = codeMarkdown("x = 1", bad);
    assert.ok(out.startsWith("```text\n"), `${JSON.stringify(bad)} → text`);
  }
  for (const good of ["python", "sql", "c++", "c#", "f-star.v2", "r"]) {
    assert.ok(codeMarkdown("x", good).startsWith("```" + good + "\n"));
  }
});

test("codeLanguage maps cell languages onto lexer names", () => {
  assert.deepEqual(
    ["python", "python3", "cython", "markdown", "shell", "bash", "text", "plaintext"].map(codeLanguage),
    ["py", "py", "py", "md", "sh", "sh", "txt", "txt"],
  );
  assert.equal(codeLanguage("sql"), "sql");
  assert.equal(codeLanguage("scala"), "scala");
  assert.equal(codeLanguage(undefined), "txt");
  assert.equal(codeLanguage(null), "txt");
});

test("expandTabs aligns to tab stops without touching other characters", () => {
  assert.equal(expandTabs("\treturn"), "    return");
  assert.equal(expandTabs("ab\tx"), "ab  x");
  assert.equal(expandTabs("\t\tx"), "        x");
  assert.equal(expandTabs("abcd\tx"), "abcd    x");
  assert.equal(expandTabs("héllo\t→", 4), "héllo   →");
  assert.equal(expandTabs(""), "");
});

test("codeLines fragments rejoin to the expanded line and carry syntax kinds", () => {
  const lines = codeLines('def f():\n    return "s"\n', "python");
  assert.equal(lines.length, 3);
  assert.equal(lines[0].number, 1);
  assert.equal(lines[0].text, "def f():");
  assert.equal(lines[0].fragments.map((f) => f.text).join(""), "def f():");
  const kinds = (line) => Object.fromEntries(line.fragments.map((f) => [f.text, f.kind]));
  assert.equal(kinds(lines[0]).def, "keyword");
  assert.equal(kinds(lines[1]).return, "keyword");
  assert.equal(kinds(lines[1])['"s"'], "string");
  assert.equal(lines[2].text, "");
  assert.deepEqual(lines[2].fragments, []);
});

test("codeLines carries lexer state across lines and stays plain for unknown languages", () => {
  const lines = codeLines('s = """\nmiddle\nend = 1', "python");
  assert.equal(lines[1].fragments.every((f) => f.kind === "string"), true, "inside the triple string");
  const unknown = codeLines("+++[>+++<-]>.", "brainfuck");
  assert.ok(unknown[0].fragments.every((f) => f.kind === null));
  const sql = codeLines("SELECT * FROM t", "sql");
  assert.equal(sql[0].fragments.find((f) => f.text === "SELECT").kind, "keyword");
});

test("codeLines preserves tabs expanded, unicode, blanks and a trailing newline", () => {
  const source = "\tx = 'héllo'\n\nend";
  const lines = codeLines(source, "python");
  assert.equal(lines[0].text, "    x = 'héllo'");
  assert.equal(lines[0].fragments.map((f) => f.text).join(""), "    x = 'héllo'");
  assert.deepEqual(lines[1].fragments, []);
  assert.equal(lines.length, 3);
  const token = "x".repeat(2000) + "END_OF_LONG_LINE";
  const long = codeLines(token, "python");
  assert.equal(long[0].text, token);
  assert.ok(long[0].fragments.map((f) => f.text).join("").includes("END_OF_LONG_LINE"));
});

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

function byId(el, id) {
  return find(el, (e) => e.elementId === id)[0] ?? null;
}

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
      checking: () => false,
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
    clipboard: [],
    entities: [],
    theme: {
      dim: "#dim", muted: "#mut", hover: "#hov", border: "#bor", surface: "#sur", raised: "#rai",
      accent: "#acc", ansi1: "#a1", ansi2: "#a2", ansi3: "#a3", ansi4: "#a4", ansi5: "#a5", ansi6: "#a6",
      foreground: "#fg", chrome: "#chr", selected: "#sel", blocked: "#blk", canvas: "#cv", background: "#bg",
    },
    settings: { font_family: "Code Mono", font_size: 13 },
    cx: {
      notify() { env.notifies++; },
      spawn: (body) => body(env.cx),
      write_to_clipboard(v) { env.clipboard.push(v); },
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      timer: { every() {}, after(ms, fn) { (env.timers ??= []).push(fn); } },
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

const notebook = (cells, extra = {}) => ({
  name: "nb", format: "Jupyter notebook", language: "python",
  cells: cells.map((source, i) => ({
    id: `cell-${i}`, index: i, kind: "code", language: "python",
    source, magic: null, title: null, executionCount: null, ...extra,
  })),
  outline: [],
});

const NO_SCROLL = ["h", "max_h", "overflow_y_scrollbar", "overflow_y_scroll", "overflow_x_scrollbar", "overflow_x_scroll", "overflow_scroll"];

const codeLineRows = (el) => {
  const vlist = byId(el, "notebook-virtual-cells");
  return (vlist?.childrenList ?? []).filter((r) => r.childrenList?.[0]?.styles?.font_family);
};

test("code cells render numbered colourised virtualized line rows with pre-wrapped fragments", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(['def f():\n\treturn "s"\n']));
  preview.init(env.cx);
  const el = preview.render(env.cx);
  const rows = codeLineRows(el);
  assert.ok(rows.length >= 2, "code line rows exist in the virtual list");
  const inner = rows[0].childrenList[0];
  for (const style of NO_SCROLL) if (style !== "h") assert.equal(inner.styles[style], undefined, `no ${style} on code row`);
  assert.deepEqual(inner.styles.font_family, ["Code Mono"]);
  assert.deepEqual(inner.styles.text_size, [13]);
  assert.deepEqual(inner.styles.line_height, ["20px"], "line_height takes a px string, a bare number is a multiplier");
  assert.ok(inner.styles.items_start, "rows align at the top");
  const gutter = inner.childrenList[0];
  assert.ok(gutter);
  assert.equal(gutter.childrenList[0], "1");
  assert.ok(gutter.styles.flex_none, "the gutter cannot shrink");
  assert.ok(gutter.styles.text_right);
  assert.deepEqual(gutter.styles.text_color, ["#dim"]);
  const def = find(el, (e) => e.childrenList[0] === "def")[0];
  assert.ok(def);
  assert.deepEqual(def.styles.text_color, ["#a5"], "keywords take the theme's keyword colour");
  const content = inner.childrenList[1];
  assert.ok(content.styles.whitespace_nowrap, "virtual code line rows avoid per-frame flex_wrap overhead");
  const spaces = find(el, (e) => typeof e.childrenList[0] === "string" && e.childrenList[0].includes("\u00a0"));
  assert.ok(spaces.length > 0, "indentation is kept as non-breaking spaces");
  preview.close();
  assert.equal(env.scrolls[0].released, true);
});

test("a tall cell keeps one number per source line, wraps long lines into visual rows, and the whole notebook scrolls", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const tall = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const preview = new Preview(notebook([tall, "x".repeat(2000) + "END_OF_LONG_LINE"]));
  preview.init(env.cx);
  let el = preview.render(env.cx);
  const built = preview.buildRows(13);
  const cell0Lines = built.rows.filter((r) => r.kind === "code-line" && r.cellIndex === 0);
  assert.equal(cell0Lines.length, 100, "one virtual row per short source line");
  const numbers = Array.from(cell0Lines, (r) => String(r.lineNumber));
  assert.deepEqual(numbers, Array.from({ length: 100 }, (_, i) => String(i + 1)), "lines are numbered 1..100");
  const cell1Lines = built.rows.filter((r) => r.kind === "code-line" && r.cellIndex === 1);
  assert.ok(cell1Lines.length > 10, "a 2000-char line pre-wraps cleanly into visual sub-rows");
  assert.equal(cell1Lines[0].subIndex, 0);
  assert.ok(cell1Lines.slice(1).every((r) => r.subIndex > 0), "continuation sub-rows omit duplicate line numbers");
  assert.ok(cell1Lines.at(-1).frags.some((f) => f.text.includes("END_OF_LONG_LINE")), "wrapped continuations preserve the tail");
  byId(el, "notebook-cells").handlers.on_size_change({ width: 600, height: 400 }, env.cx);
  el = preview.render(env.cx);
  const scrollAreas = find(el, (e) => e.scrollHandle && typeof e.scrollHandle === "object");
  assert.equal(scrollAreas.length, 1, "one persistent scroll container for the whole notebook");
  preview.close();
});

test("code line content carries no element ids or handlers", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const tall = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const preview = new Preview(notebook([tall]));
  preview.init(env.cx);
  const el = preview.render(env.cx);
  const rows = codeLineRows(el);
  assert.equal(rows.length, 100);
  for (const row of rows) {
    const ids = find(row, (e) => typeof e.elementId === "string");
    assert.deepEqual(ids, [], "code line rows carry no element ids");
    const handled = find(row, (e) => Object.keys(e.handlers ?? {}).length > 0);
    assert.deepEqual(handled, [], "code line rows own no per-row handlers");
  }
  assert.ok(byId(el, "cell-0").handlers.on_click, "the header keeps its click handler");
  assert.ok(byId(el, "cell-0-fold").handlers.on_click, "the fold control keeps its handler");
  const copy = byId(el, "cell-0-copy");
  assert.ok(copy.handlers.on_click);
  copy.handlers.on_click({}, env.cx);
  assert.equal(env.clipboard[0], tall, "Copy still yields the exact source");
  preview.close();
});

test("the code cache is per page, not per render", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const cells = Array.from({ length: 26 }, (_, i) => `x = ${i}`);
  const preview = new Preview(notebook(cells));
  preview.init(env.cx);
  const first = preview.codeCache;
  assert.equal(first.size, 25);
  preview.render(env.cx);
  preview.render(env.cx);
  assert.equal(preview.codeCache, first, "renders reuse the page cache");
  preview.showPage(1, env.cx);
  assert.notEqual(preview.codeCache, first);
  assert.equal(preview.codeCache.size, 1);
  preview.close();
});

test("markdown cell Source uses the same numbered virtualized renderer and Copy is byte-exact", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const md = "# Title\n\nsome `inline` and\n\n```\ninner fence\n```";
  const preview = new Preview(notebook([md], { kind: "markdown", language: "markdown" }));
  preview.init(env.cx);
  let el = preview.render(env.cx);
  const rendered = byId(el, "md-0");
  assert.ok(rendered, "the markdown cell renders rich");
  assert.deepEqual(rendered.styles.scrollable, [false]);
  byId(el, "cell-0-view").handlers.on_click({}, env.cx);
  el = preview.render(env.cx);
  const rows = codeLineRows(el);
  assert.ok(rows.length >= 5, "the Source toggle shows numbered virtualized code rows");
  assert.ok(find(rows[0], (e) => typeof e.childrenList[0] === "string" && e.childrenList[0].includes("Title")).length > 0, "markdown source shows as tokens");
  byId(el, "cell-0-copy").handlers.on_click({}, env.cx);
  assert.equal(env.clipboard[0], md, "the clipboard gets the exact source");
});

test("font changes update code without allocating more entities", async () => {
  const env = makeEnv();
  const Preview = await loadPreview(env);
  const preview = new Preview(notebook(["x = 1"]));
  preview.init(env.cx);
  const entities = env.entities.length;
  env.settings.font_family = "Other Mono";
  env.settings.font_size = 15;
  const el = preview.render(env.cx);
  assert.equal(env.entities.length, entities, "the refresh reuses the retained entities");
  const inner = codeLineRows(el)[0].childrenList[0];
  assert.deepEqual(inner.styles.font_family, ["Other Mono"]);
  assert.deepEqual(inner.styles.text_size, [15]);
  assert.deepEqual(inner.styles.line_height, ["23px"], "15px code gives a 23px line height, never the bare 23 multiplier");
  preview.close();
});
