import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNotebook, resolveFilePath, editorLanguage } from "../notebook.js";

const HEADER = "# Databricks notebook source\n";
const SEP = "# COMMAND ----------";

function databricks(...cells) {
  return HEADER + cells.join(`\n${SEP}\n`);
}

test("plain python stays a single code cell, comments untouched", () => {
  const source = "# just a comment\n# COMMAND ----------\n# MAGIC %md hi\nx = 1\n";
  const nb = parseNotebook(source, "script.py");
  assert.equal(nb.format, "Python source");
  assert.equal(nb.language, "python");
  assert.equal(nb.name, "script");
  assert.equal(nb.cells.length, 1);
  assert.equal(nb.cells[0].kind, "code");
  assert.equal(nb.cells[0].source, source);
  assert.equal(nb.cells[0].magic, null);
});

test("databricks marker must be the first nonblank line", () => {
  const nb = parseNotebook("\n\n" + HEADER + "y = 2\n", "nb.py");
  assert.equal(nb.format, "Databricks source");
  assert.equal(nb.cells.length, 1);
  assert.equal(nb.cells[0].source, "y = 2");
  const notMarker = parseNotebook("x = 0\n" + HEADER + "y = 1\n", "nb.py");
  assert.equal(notMarker.format, "Python source");
  assert.equal(notMarker.cells.length, 1);
});

test("databricks split only on canonical separator line", () => {
  const nb = parseNotebook(databricks("a = 1", "# COMMAND ---\nc = 3", "d = 4"), "nb.py");
  assert.equal(nb.cells.length, 3);
  assert.equal(nb.cells[0].source, "a = 1");
  assert.equal(nb.cells[1].source, "# COMMAND ---\nc = 3");
  assert.equal(nb.cells[2].source, "d = 4");
  const spaced = parseNotebook(HEADER + "a = 1\n" + SEP + "   \n" + "b = 2\n", "nb.py");
  assert.equal(spaced.cells.length, 2);
});

test("databricks keeps blank cells between and after separators", () => {
  const nb = parseNotebook(HEADER + "a = 1\n" + SEP + "\n\n\n" + SEP + "\n", "nb.py");
  assert.equal(nb.cells.length, 3);
  assert.equal(nb.cells[0].source, "a = 1");
  assert.equal(nb.cells[1].source, "");
  assert.equal(nb.cells[2].source, "");
});

test("databricks strips only framing blank lines, keeps inner indentation", () => {
  const nb = parseNotebook(databricks("\n\n  indented = 1\n\n    more = 2\n\n", "b = 2"), "nb.py");
  assert.equal(nb.cells[0].source, "  indented = 1\n\n    more = 2");
});

test("databricks dbtitle gives a title and outline entry", () => {
  const nb = parseNotebook(databricks("# DBTITLE 1,Load, clean & report — étape 1\nx = 1", "y = 2"), "nb.py");
  assert.equal(nb.cells[0].title, "Load, clean & report — étape 1");
  assert.equal(nb.cells[1].title, null);
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "Load, clean & report — étape 1", level: 0 }]);
});

test("databricks dbtitle 0 removes line but shows no title", () => {
  const nb = parseNotebook(databricks("# DBTITLE 0,hidden\nx = 1"), "nb.py");
  assert.equal(nb.cells[0].title, null);
  assert.equal(nb.cells[0].source, "x = 1");
  assert.equal(nb.outline.length, 0);
});

test("magic unwrap only when every nonblank line is magic", () => {
  const nb = parseNotebook(
    databricks("# MAGIC %md\n# MAGIC # Hello\n# MAGIC\n# MAGIC body text", "# MAGIC kept = 1\nplain = 2"),
    "nb.py");
  assert.equal(nb.cells[0].kind, "markdown");
  assert.equal(nb.cells[0].source, "# Hello\n\nbody text");
  assert.equal(nb.cells[1].kind, "code");
  assert.equal(nb.cells[1].source, "# MAGIC kept = 1\nplain = 2");
});

test("magic unwrap preserves indentation after the prefix", () => {
  const nb = parseNotebook(databricks("# MAGIC %sql\n# MAGIC   select 1\n# MAGIC from t"), "nb.py");
  assert.equal(nb.cells[0].kind, "code");
  assert.equal(nb.cells[0].language, "sql");
  assert.equal(nb.cells[0].source, "  select 1\nfrom t");
  const mixed = parseNotebook(databricks("# MAGIC %sql\n# MAGIC\tfrom t"), "nb.py");
  assert.equal(mixed.cells[0].kind, "code");
  assert.equal(mixed.cells[0].source, "# MAGIC %sql\n# MAGIC\tfrom t");
});

test("%md and %md-sandbox become markdown keeping same-line content", () => {
  const nb = parseNotebook(databricks("%md # Title\nbody", "%md-sandbox <b>hi</b>"), "nb.py");
  assert.equal(nb.cells[0].kind, "markdown");
  assert.equal(nb.cells[0].source, "# Title\nbody");
  assert.equal(nb.cells[0].magic, "%md");
  assert.equal(nb.cells[1].kind, "markdown");
  assert.equal(nb.cells[1].source, "<b>hi</b>");
  assert.equal(nb.cells[1].magic, "%md-sandbox");
});

test("sql magic keeps same-line content and shows directive", () => {
  const nb = parseNotebook(databricks("%sql select 1\nselect 2", "%sql\nselect 3"), "nb.py");
  assert.equal(nb.cells[0].kind, "code");
  assert.equal(nb.cells[0].language, "sql");
  assert.equal(nb.cells[0].magic, "%sql");
  assert.equal(nb.cells[0].source, "select 1\nselect 2");
  assert.equal(nb.cells[1].source, "select 3");
});

test("language magics map languages; unknown and kept magics stay in code", () => {
  const nb = parseNotebook(
    databricks("%scala\nval x = 1", "%sh echo hi", "%bash\nls", "%r\nx <- 1",
      "%python\nprint(1)", "%run ./other", "%pip install x", "%load_ext a", "%matplotlib inline\nplot()"),
    "nb.py");
  assert.equal(nb.cells[0].language, "scala");
  assert.equal(nb.cells[0].source, "val x = 1");
  assert.equal(nb.cells[1].language, "bash");
  assert.equal(nb.cells[1].source, "echo hi");
  assert.equal(nb.cells[2].language, "bash");
  assert.equal(nb.cells[3].language, "r");
  assert.equal(nb.cells[4].language, "python");
  for (const [i, magic] of [[5, "%run"], [6, "%pip"], [7, "%load_ext"], [8, "%matplotlib"]]) {
    assert.equal(nb.cells[i].kind, "code");
    assert.equal(nb.cells[i].magic, magic);
    assert.ok(nb.cells[i].source.includes(magic));
  }
  assert.equal(nb.cells[8].source, "%matplotlib inline\nplot()");
});

test("%%cython stays code with python-compatible language", () => {
  const nb = parseNotebook(databricks("%%cython\ndef f(): pass"), "nb.py");
  assert.equal(nb.cells[0].kind, "code");
  assert.equal(nb.cells[0].magic, "%%cython");
  assert.ok(nb.cells[0].source.includes("%%cython"));
  assert.equal(editorLanguage(nb.cells[0].language), "py");
});

test("crlf and bom normalize; indentation preserved", () => {
  const nb = parseNotebook("﻿" + databricks("x = 1\n  y = 2\n", "z = 3").replace(/\n/g, "\r\n"), "nb.py");
  assert.equal(nb.format, "Databricks source");
  assert.equal(nb.cells[0].source, "x = 1\n  y = 2");
});

test("ipynb parses code, markdown, raw and name from databricks metadata", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, nbformat_minor: 5,
    metadata: {
      language_info: { name: "Python" },
      "application/vnd.databricks.v1+notebook": { notebookName: "My Report", language: "sql" },
      kernelspec: { language: "scala" },
    },
    cells: [
      { cell_type: "code", source: ["import os\n", "print(os.name)"], execution_count: 3, metadata: {} },
      { cell_type: "markdown", source: "# Hi\n\ntext", metadata: {} },
      { cell_type: "raw", source: "literal", metadata: {} },
    ],
  }), "file.ipynb");
  assert.equal(nb.format, "Jupyter notebook");
  assert.equal(nb.name, "My Report");
  assert.equal(nb.language, "python");
  assert.equal(nb.cells.length, 3);
  assert.equal(nb.cells[0].source, "import os\nprint(os.name)");
  assert.equal(nb.cells[0].executionCount, 3);
  assert.equal(nb.cells[1].kind, "markdown");
  assert.equal(nb.cells[1].source, "# Hi\n\ntext");
  assert.equal(nb.cells[2].kind, "raw");
  assert.equal(nb.cells[2].language, "txt");
});

test("ipynb name falls back to filename; language fallback chain", () => {
  const base = { nbformat: 4, cells: [] };
  assert.equal(parseNotebook(JSON.stringify({ ...base, metadata: {} }), "x.ipynb").name, "x");
  assert.equal(parseNotebook(JSON.stringify({ ...base, metadata: { "application/vnd.databricks.v1+notebook": { language: "SQL" } } }), "x.ipynb").language, "sql");
  assert.equal(parseNotebook(JSON.stringify({ ...base, metadata: { kernelspec: { language: "Scala" } } }), "x.ipynb").language, "scala");
  assert.equal(parseNotebook(JSON.stringify(base), "x.ipynb").language, "python");
});

test("ipynb cell databricks metadata title, showTitle and language", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [
      { cell_type: "code", source: "a = 1", execution_count: null,
        metadata: { "application/vnd.databricks.v1+cell": { title: "First", showTitle: true, language: "sql" } } },
      { cell_type: "code", source: "b = 2", execution_count: null,
        metadata: { "application/vnd.databricks.v1+cell": { title: "Hidden", showTitle: false } } },
    ],
  }), "x.ipynb");
  assert.equal(nb.cells[0].title, "First");
  assert.equal(nb.cells[0].language, "sql");
  assert.equal(nb.cells[1].title, null);
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "First", level: 0 }]);
});

test("ipynb code cell magics transform like source cells", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [
      { cell_type: "code", source: ["%md # T\n", "body"], execution_count: null, metadata: {} },
      { cell_type: "code", source: "%sql\nselect 1", execution_count: null, metadata: {} },
    ],
  }), "x.ipynb");
  assert.equal(nb.cells[0].kind, "markdown");
  assert.equal(nb.cells[0].source, "# T\nbody");
  assert.equal(nb.cells[1].language, "sql");
  assert.equal(nb.cells[1].source, "select 1");
});

test("ipynb outputs are not copied into the model", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "code", source: "x", execution_count: 1, metadata: {},
      outputs: [{ output_type: "stream", text: "secret output" }] }],
  }), "x.ipynb");
  assert.equal(JSON.stringify(nb).includes("secret output"), false);
  assert.equal("outputs" in nb.cells[0], false);
});

test("ipynb empty notebook allowed", () => {
  const nb = parseNotebook(JSON.stringify({ nbformat: 4, metadata: {}, cells: [] }), "empty.ipynb");
  assert.equal(nb.cells.length, 0);
  assert.equal(nb.outline.length, 0);
});

test("ipynb malformed inputs fail with clear errors", () => {
  assert.throws(() => parseNotebook("{not json", "x.ipynb"), /JSON/i);
  assert.throws(() => parseNotebook("[1,2]", "x.ipynb"), /object/i);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 3, cells: [] }), "x.ipynb"), /nbformat 4/i);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4 }), "x.ipynb"), /cells/i);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4, cells: {} }), "x.ipynb"), /cells/i);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4, cells: ["x"] }), "x.ipynb"), /[Cc]ell 1/);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4, cells: [{ cell_type: "stream", source: "x" }] }), "x.ipynb"), /[Cc]ell 1.*cell type/);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4, cells: [{ cell_type: "code", source: 4 }] }), "x.ipynb"), /[Cc]ell 1.*source/);
  assert.throws(() => parseNotebook(JSON.stringify({ nbformat: 4, cells: [{ cell_type: "code", source: ["a", 2] }] }), "x.ipynb"), /[Cc]ell 1.*source/);
});

test("outline collects markdown headings but ignores fenced code", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [
      { cell_type: "markdown", source: "# Title\n\n```\n# not a heading\n```\n\n~~~\n## nope\n~~~\n\n## Sub", metadata: {} },
      { cell_type: "code", source: "x = 1\n# not a heading either", execution_count: null, metadata: {} },
      { cell_type: "markdown", source: "### Deep", metadata: {} },
    ],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [
    { cellIndex: 0, title: "Title", level: 1 },
    { cellIndex: 0, title: "Sub", level: 2 },
    { cellIndex: 2, title: "Deep", level: 3 },
  ]);
});

test("outline includes markdown headings in databricks %md cells", () => {
  const nb = parseNotebook(databricks("%md # Top\n%md body", "x = 1", "# DBTITLE 1,Section\n%md ## Inside"), "nb.py");
  assert.deepEqual(nb.outline, [
    { cellIndex: 0, title: "Top", level: 1 },
    { cellIndex: 2, title: "Section", level: 0 },
    { cellIndex: 2, title: "Inside", level: 2 },
  ]);
});

test("a shorter closing fence inside a longer one does not end it", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "````\n# inside outer\n```\n# still inside\n````\n\n## After" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "After", level: 2 }]);
});

test("a closing fence line with trailing text keeps the fence open", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "```python\n# inside\n``` more\n# still inside\n```\n\n## After" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "After", level: 2 }]);
});

test("a backtick fence line whose info holds a backtick opens nothing", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "``` a `b\n# Heading\n\n~~~ ok `ticks` fine\n# hidden\n~~~\n# After" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [
    { cellIndex: 0, title: "Heading", level: 1 },
    { cellIndex: 0, title: "After", level: 1 },
  ]);
});

test("fences allow up to three leading spaces; longer runs close shorter ones", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "   ```\n# inside\n    ```\n# fenced still\n   ~~~~\n# tilde too\n   ```\n\n  ## After" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "After", level: 2 }]);
});

test("four-space-indented text is code, never a heading or a fence", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "    # not a heading\n    ```\n# Heading\n    ~~~\n## After" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [
    { cellIndex: 0, title: "Heading", level: 1 },
    { cellIndex: 0, title: "After", level: 2 },
  ]);
});

test("an unclosed fence hides the rest; tilde closes need the same char", () => {
  const nb = parseNotebook(JSON.stringify({
    nbformat: 4, metadata: {},
    cells: [{ cell_type: "markdown", metadata: {},
      source: "# First\n~~~\n# hidden\n```\n# still hidden, ``` cannot close ~~~" }],
  }), "x.ipynb");
  assert.deepEqual(nb.outline, [{ cellIndex: 0, title: "First", level: 1 }]);
});

test("cell ids derive from index", () => {
  const nb = parseNotebook(databricks("a", "b"), "nb.py");
  assert.equal(nb.cells[0].id, "cell-0");
  assert.equal(nb.cells[1].id, "cell-1");
  assert.equal(nb.cells[0].index, 0);
});

test("resolveFilePath handles quotes, ~, relative, absolute and rejects", () => {
  const home = "/Users/me", cwd = "/tmp/work";
  assert.equal(resolveFilePath("~/nb.ipynb", home, cwd), "/Users/me/nb.ipynb");
  assert.equal(resolveFilePath("~/x y/nb.py", home, cwd), "/Users/me/x y/nb.py");
  assert.equal(resolveFilePath("\"/tmp/a b/nb.ipynb\"", home, cwd), "/tmp/a b/nb.ipynb");
  assert.equal(resolveFilePath("'/tmp/a/nb.py'", home, cwd), "/tmp/a/nb.py");
  assert.equal(resolveFilePath("rel/nb.PY", home, cwd), "/tmp/work/rel/nb.PY");
  assert.equal(resolveFilePath("nb.ipynb", home, null), "/Users/me/nb.ipynb");
  assert.equal(resolveFilePath("/abs/nb.ipynb", home, cwd), "/abs/nb.ipynb");
  assert.equal(resolveFilePath("C:\\docs\\nb.ipynb", home, cwd), "C:\\docs\\nb.ipynb");
  assert.equal(resolveFilePath("~/数据/nb.ipynb", home, cwd), "/Users/me/数据/nb.ipynb");
  assert.throws(() => resolveFilePath("", home, cwd));
  assert.throws(() => resolveFilePath("   ", home, cwd));
  assert.throws(() => resolveFilePath("nb.txt", home, cwd), /\.py.*\.ipynb/i);
  assert.throws(() => resolveFilePath("~/nb.csv", home, cwd));
  assert.throws(() => resolveFilePath("~", home, cwd));
  assert.throws(() => resolveFilePath(null, home, cwd));
});

test("editorLanguage maps known names and passes others through", () => {
  assert.equal(editorLanguage("python"), "py");
  assert.equal(editorLanguage("python3"), "py");
  assert.equal(editorLanguage("shell"), "bash");
  assert.equal(editorLanguage("sh"), "bash");
  assert.equal(editorLanguage("markdown"), "markdown");
  assert.equal(editorLanguage("text"), "txt");
  assert.equal(editorLanguage("cython"), "py");
  assert.equal(editorLanguage("sql"), "sql");
});
