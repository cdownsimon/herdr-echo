import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const { parseNotebook } = await import(path.join(ROOT, "notebook.js"));
const { buildTableOfContents, visibleTableOfContents, tableOfContentsPath } = await import(path.join(ROOT, "notebook-toc.js"));

const md = (source, metadata = {}) => ({ cell_type: "markdown", source, metadata });
const code = (source, metadata = {}) => ({ cell_type: "code", source, execution_count: null, metadata });
const raw = (source) => ({ cell_type: "raw", source, metadata: {} });
const titled = (title) => ({ "application/vnd.databricks.v1+cell": { title, showTitle: true } });
const nb = (cells) => parseNotebook(JSON.stringify({ nbformat: 4, metadata: {}, cells }), "nb.ipynb");
const titles = (nodes) => nodes.map((n) => n.title);

test("headings nest by level and headingless cells join the current section", () => {
  const toc = buildTableOfContents(nb([
    md("# Title"),
    md("## Initialisation"),
    md("### Widget creation"),
    code("x = 1"),
    code("# comments only", titled("Install dependencies")),
    md("### Standard library imports"),
    code("import os"),
    md("## Core logic"),
    code("q = 1", titled("Load datasource")),
    md("## Wrapping up"),
    code("done = True"),
  ]));
  assert.equal(toc.length, 1);
  const [title] = toc;
  assert.equal(title.title, "Title");
  assert.equal(title.kind, "heading");
  assert.equal(title.level, 1);
  assert.equal(title.unnamed, false);
  assert.equal(title.cellIndex, 0);
  assert.deepEqual(titles(title.children), ["Initialisation", "Core logic", "Wrapping up"]);
  const init = title.children[0];
  assert.equal(init.level, 2);
  assert.deepEqual(titles(init.children), ["Widget creation", "Standard library imports"]);
  const widgets = init.children[0];
  assert.deepEqual(widgets.children.map((c) => [c.title, c.kind, c.unnamed]),
    [["Cell 4", "cell", true], ["Install dependencies", "cell", false]]);
  const imports = init.children[1];
  assert.deepEqual(titles(imports.children), ["Cell 7"]);
  const core = title.children[1];
  assert.deepEqual(core.children.map((c) => [c.title, c.kind, c.unnamed]), [["Load datasource", "cell", false]]);
  const wrap = title.children[2];
  assert.deepEqual(titles(wrap.children), ["Cell 11"]);
});

test("heading ids stay stable and unique for duplicate titles", () => {
  const toc = buildTableOfContents(nb([md("# Same"), md("# Same"), md("## Same")]));
  const ids = [];
  const visit = (n) => { ids.push(n.id); (n.children ?? []).forEach(visit); };
  toc.forEach(visit);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(toc[0].id, "toc-heading-0-0");
  assert.equal(toc[1].id, "toc-heading-1-0");
});

test("a level skip like h1 to h4 nests under the last smaller heading", () => {
  const toc = buildTableOfContents(nb([md("# Outer"), md("#### Deep")]));
  assert.equal(toc[0].title, "Outer");
  assert.equal(toc[0].children.length, 1);
  assert.equal(toc[0].children[0].title, "Deep");
  const rows = visibleTableOfContents(toc);
  assert.equal(rows[1].depth, 1, "one parent-child depth, not three blank indents");
});

test("a titled but headingless cell is a leaf that never resets the hierarchy", () => {
  const toc = buildTableOfContents(nb([
    md("# Section"),
    code("x = 1", titled("Setup")),
    code("y = 2"),
  ]));
  assert.equal(toc.length, 1);
  assert.deepEqual(toc[0].children.map((c) => [c.title, c.unnamed]), [["Setup", false], ["Cell 3", true]]);
});

test("cells before the first heading and code-only notebooks sit at the root", () => {
  const mixed = buildTableOfContents(nb([code("x = 1"), md("# Later"), code("y = 2")]));
  assert.deepEqual(mixed.map((n) => n.kind), ["cell", "heading"]);
  assert.equal(mixed[0].title, "Cell 1");
  assert.deepEqual(titles(mixed[1].children), ["Cell 3"]);
  const plain = buildTableOfContents(nb([code("a"), code("b"), code("c")]));
  assert.deepEqual(plain.map((n) => [n.title, n.unnamed]), [["Cell 1", true], ["Cell 2", true], ["Cell 3", true]]);
});

test("raw cells get a leaf and markdown titles inside fences are not headings", () => {
  const toc = buildTableOfContents(nb([md("# Real\n\n```\n# fake\n```"), raw("payload")]));
  assert.equal(toc.length, 1);
  assert.equal(toc[0].title, "Real");
  assert.deepEqual(toc[0].children.map((c) => [c.title, c.kind]), [["Cell 2", "cell"]]);
});

test("a markdown cell with both a title and a heading uses the explicit title once", () => {
  const toc = buildTableOfContents(nb([md("# Heading", titled("Cell name")), code("x")]));
  assert.equal(toc.length, 1);
  assert.equal(toc[0].title, "Cell name");
  assert.equal(toc[0].kind, "heading");
  assert.equal(toc[0].level, 1, "the first heading still sets the nesting level");
  assert.deepEqual(titles(toc[0].children), ["Cell 2"]);
});

test("a markdown cell emits exactly one entry no matter how many headings it holds", () => {
  const intro = md(
    "# Notebook title\n\n### Description\n\nwords\n\n### Attributes and Dependencies\n\n" +
    "### Dependencies\n\n### Parameters\n\n### Notebook Properties\n\n### Instance Requirements\n\n" +
    "### Used in\n\n### See Also");
  const toc = buildTableOfContents(nb([intro, code("x = 1")]));
  assert.equal(toc.length, 1);
  assert.equal(toc[0].title, "Notebook title");
  assert.equal(toc[0].kind, "heading");
  assert.equal(toc[0].level, 1);
  assert.deepEqual(visibleTableOfContents(toc).map((r) => r.title), ["Notebook title", "Cell 2"]);
  assert.deepEqual(titles(toc[0].children), ["Cell 2"], "the next cell is a direct child, not under the last inner h3");
});

test("separate markdown cells still define the hierarchy around cell leaves", () => {
  const toc = buildTableOfContents(nb([
    md("# Notebook title\n\n### Inner\n\n### More inner"),
    code("early = 1"),
    md("## Initialisation"),
    md("### Widget creation"),
    code("w = 1"),
    md("## Core"),
    code("c = 1"),
  ]));
  assert.equal(toc.length, 1);
  assert.deepEqual(titles(toc[0].children), ["Cell 2", "Initialisation", "Core"]);
  const init = toc[0].children[1];
  assert.deepEqual(titles(init.children), ["Widget creation"]);
  assert.deepEqual(titles(init.children[0].children), ["Cell 5"]);
  assert.deepEqual(titles(toc[0].children[2].children), ["Cell 7"]);
});

test("every cell produces exactly one table entry", () => {
  const toc = buildTableOfContents(nb([
    md("# T\n\n### Inner"),
    code("x", titled("Named")),
    raw("payload"),
    md("plain words"),
    code("y"),
    md("## Section", titled("Explicit")),
  ]));
  const rows = visibleTableOfContents(toc);
  assert.equal(rows.length, 6, "one row per cell");
  assert.deepEqual(rows.map((r) => r.cellIndex).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "ids stay distinct");
  const last = rows.find((r) => r.cellIndex === 5);
  assert.equal(last.title, "Explicit", "metadata title wins over the heading text");
  assert.equal(last.level, 2);
  assert.equal(last.depth, 1, "a level-2 heading cell nests under the level-1 root");
});

test("visibleTableOfContents flattens pre-order and respects collapse", () => {
  const toc = buildTableOfContents(nb([md("# A"), code("x"), code("y", titled("Named")), md("## B")]));
  const flat = visibleTableOfContents(toc);
  assert.deepEqual(flat.map((r) => [r.id, r.depth, r.hasChildren]), [
    ["toc-heading-0-0", 0, true],
    ["toc-cell-1", 1, false],
    ["toc-cell-2", 1, false],
    ["toc-heading-3-0", 1, false],
  ]);
  const collapsed = visibleTableOfContents(toc, new Set(["toc-heading-0-0"]));
  assert.deepEqual(collapsed.map((r) => r.id), ["toc-heading-0-0"]);
  assert.equal(collapsed[0].hasChildren, true, "the arrow still shows while collapsed");
  const orphan = buildTableOfContents(nb([md("# A"), code("lone")]));
  assert.equal(visibleTableOfContents(orphan)[0].hasChildren, true, "unnamed children are always visible");
  assert.deepEqual(titles(toc[0].children), ["Cell 2", "Named", "B"], "input nodes are not mutated");
});

test("tableOfContentsPath returns the ancestor chain including the target", () => {
  const toc = buildTableOfContents(nb([md("# A"), md("## B"), code("x")]));
  assert.deepEqual(tableOfContentsPath(toc, "toc-cell-2"), ["toc-heading-0-0", "toc-heading-1-0", "toc-cell-2"]);
  assert.deepEqual(tableOfContentsPath(toc, "toc-heading-0-0"), ["toc-heading-0-0"]);
  assert.deepEqual(tableOfContentsPath(toc, "missing"), []);
});
