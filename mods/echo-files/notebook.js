const DATABRICKS_MARKER = "# Databricks notebook source";
const COMMAND_SEPARATOR = /^# COMMAND -{10,}\s*$/;
const DBTITLE = /^# DBTITLE (\d+),(.*)$/;
const MAGIC_LINE = /^# MAGIC(?: |$)/;
const CELL_MAGIC = /^(%%?)([\w-]+)(?:[ \t]+(.*))?$/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const DATABRICKS_NOTEBOOK_META = "application/vnd.databricks.v1+notebook";
const DATABRICKS_CELL_META = "application/vnd.databricks.v1+cell";
const DIRECTIVE_LANGUAGES = {
  "%python": "python", "%sql": "sql", "%scala": "scala",
  "%r": "r", "%sh": "bash", "%bash": "bash",
};
const MARKDOWN_DIRECTIVES = new Set(["%md", "%md-sandbox"]);

export function editorLanguage(language) {
  return ({ python: "py", python3: "py", shell: "bash", sh: "bash", markdown: "markdown", text: "txt", cython: "py" })[language] ?? language;
}

export function resolveFilePath(value, home, cwd) {
  if (typeof value !== "string") throw new Error("Enter a local .py or .ipynb path");
  let path = value.trim();
  if (path.length >= 2 && ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'")))) {
    path = path.slice(1, -1).trim();
  }
  if (!path) throw new Error("Enter a local .py or .ipynb path");
  if (path === "~" || path.startsWith("~/")) path = home + path.slice(1);
  else if (!path.startsWith("/") && !/^[A-Za-z]:([\\/]|$)/.test(path)) {
    const base = cwd || home;
    path = base.endsWith("/") ? base + path : base + "/" + path;
  }
  if (!/\.(py|ipynb)$/i.test(path)) throw new Error("Choose a .py or .ipynb file");
  return path;
}

function normalizeText(text) {
  if (typeof text !== "string") throw new Error("Notebook is not text");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.includes("\r")) return text;
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function basename(path) {
  const name = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

function cellAt(index, fields) {
  return { id: "cell-" + index, index, kind: "code", language: "python", source: "", magic: null, title: null, executionCount: null, ...fields };
}

function isBlank(line) {
  return /^[ \t]*$/.test(line);
}

function stripEdgeBlanks(lines) {
  let start = 0, end = lines.length;
  while (start < end && isBlank(lines[start])) start++;
  while (end > start && isBlank(lines[end - 1])) end--;
  return lines.slice(start, end);
}

function applyCellMagic(cell) {
  const lines = cell.source.split("\n");
  const first = lines.findIndex((line) => !isBlank(line));
  if (first < 0) return cell;
  const match = lines[first].match(CELL_MAGIC);
  if (!match) return cell;
  const directive = match[1] + match[2];
  const sameLine = match[3] ?? "";
  cell.magic = directive;
  if (MARKDOWN_DIRECTIVES.has(directive)) {
    cell.kind = "markdown";
    cell.language = "markdown";
    cell.source = (sameLine ? [sameLine] : []).concat(lines.slice(first + 1)).join("\n");
  } else if (directive in DIRECTIVE_LANGUAGES) {
    cell.language = DIRECTIVE_LANGUAGES[directive];
    cell.source = (sameLine ? [sameLine] : []).concat(lines.slice(first + 1)).join("\n");
  } else if (directive === "%%cython") {
    cell.language = "cython";
  }
  return cell;
}

function parseSourceCell(lines, index) {
  lines = stripEdgeBlanks(lines);
  let title = null;
  if (lines.length) {
    const dbtitle = lines[0].match(DBTITLE);
    if (dbtitle) {
      if (dbtitle[1] !== "0") title = dbtitle[2].trim() || null;
      lines = lines.slice(1);
    }
  }
  const nonblank = lines.filter((line) => !isBlank(line));
  if (nonblank.length && nonblank.every((line) => MAGIC_LINE.test(line))) {
    lines = lines.map((line) => MAGIC_LINE.test(line) ? line.slice("# MAGIC".length).replace(/^ /, "") : line);
  }
  const cell = cellAt(index, { source: lines.join("\n"), title });
  return applyCellMagic(cell);
}

function lowerName(value) {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function normalizeSource(value, position) {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join("");
  throw new Error(`Cell ${position}: source must be a string or an array of strings`);
}

function parseJupyter(text, name) {
  let doc;
  try { doc = JSON.parse(text); }
  catch (error) { throw new Error(`Not valid JSON: ${error.message}`); }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new Error("Notebook root must be a JSON object");
  }
  if (doc.nbformat !== 4) throw new Error(`Expected nbformat 4, got ${JSON.stringify(doc.nbformat)}`);
  if (!Array.isArray(doc.cells)) throw new Error("Notebook has no cells array");
  const meta = (typeof doc.metadata === "object" && doc.metadata !== null) ? doc.metadata : {};
  const databricks = (typeof meta[DATABRICKS_NOTEBOOK_META] === "object" && meta[DATABRICKS_NOTEBOOK_META] !== null) ? meta[DATABRICKS_NOTEBOOK_META] : {};
  const language = lowerName(meta.language_info?.name) ?? lowerName(databricks.language) ?? lowerName(meta.kernelspec?.language) ?? "python";
  if (typeof databricks.notebookName === "string" && databricks.notebookName.trim()) name = databricks.notebookName.trim();
  const cells = doc.cells.map((raw, i) => {
    const position = i + 1;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`Cell ${position}: not a cell object`);
    }
    const source = normalizeText(normalizeSource(raw.source, position));
    const cellMeta = (typeof raw.metadata === "object" && raw.metadata !== null && typeof raw.metadata[DATABRICKS_CELL_META] === "object" && raw.metadata[DATABRICKS_CELL_META] !== null)
      ? raw.metadata[DATABRICKS_CELL_META] : {};
    const showTitle = cellMeta.showTitle !== false;
    const title = showTitle && typeof cellMeta.title === "string" && cellMeta.title.trim() ? cellMeta.title.trim() : null;
    if (raw.cell_type === "code") {
      const cell = cellAt(i, {
        source, title,
        language: lowerName(cellMeta.language) ?? language,
        executionCount: typeof raw.execution_count === "number" ? raw.execution_count : null,
      });
      return applyCellMagic(cell);
    }
    if (raw.cell_type === "markdown") return cellAt(i, { kind: "markdown", language: "markdown", source, title });
    if (raw.cell_type === "raw") return cellAt(i, { kind: "raw", language: "txt", source, title });
    throw new Error(`Cell ${position}: unknown cell type ${JSON.stringify(raw.cell_type)}`);
  });
  return { name, format: "Jupyter notebook", language, cells, outline: buildOutline(cells) };
}

function markdownHeadings(source) {
  const headings = [];
  let fence = null;
  for (const line of source.split("\n")) {
    const marker = line.match(FENCE);
    if (marker) {
      const run = marker[1];
      const char = run[0];
      if (fence === null) {
        if (char === "~" || !marker[2].includes("`")) fence = { char, length: run.length };
      } else if (char === fence.char && run.length >= fence.length && /^\s*$/.test(marker[2])) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const heading = line.match(ATX_HEADING);
    if (heading) {
      const title = (heading[2] ?? "").replace(/[ \t]+#+$/, "").trim();
      headings.push({ title, level: heading[1].length });
    }
  }
  return headings;
}

function buildOutline(cells) {
  const outline = [];
  for (const cell of cells) {
    if (cell.title) outline.push({ cellIndex: cell.index, title: cell.title, level: 0 });
    if (cell.kind === "markdown") {
      for (const heading of markdownHeadings(cell.source)) {
        if (heading.title) outline.push({ cellIndex: cell.index, title: heading.title, level: heading.level });
      }
    }
  }
  return outline;
}

export function parseNotebook(text, filename = "notebook.py") {
  text = normalizeText(text);
  const name = basename(filename);
  if (/\.ipynb$/i.test(filename)) return parseJupyter(text, name);
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => !isBlank(line));
  if (marker >= 0 && lines[marker] === DATABRICKS_MARKER) {
    const cells = [];
    let current = [];
    for (let i = marker + 1; i < lines.length; i++) {
      if (COMMAND_SEPARATOR.test(lines[i])) {
        cells.push(current);
        current = [];
      } else current.push(lines[i]);
    }
    cells.push(current);
    const parsed = cells.map((cellLines, i) => parseSourceCell(cellLines, i));
    return { name, format: "Databricks source", language: "python", cells: parsed, outline: buildOutline(parsed) };
  }
  const cells = [cellAt(0, { source: text })];
  return { name, format: "Python source", language: "python", cells, outline: buildOutline(cells) };
}
