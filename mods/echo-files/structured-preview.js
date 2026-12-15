import { appHome, exec } from "herdr";
import { whenWindowVisible } from "./hig-ui.js";
import { baseName } from "./files/model.js";
import { DataGridState } from "./views/data-grid.js";
import { TreeDataState, jsonToTree, makeLosslessNum } from "./views/tree-data.js";
import { PreviewLoading, PreviewNotice } from "./views/ui.js";
import { parseToml, parseYaml } from "./yaml-toml.js";

const TABLE_EXTS = new Set(["csv", "tsv", "tab"]);
const JSON_EXTS = new Set(["json", "jsonc", "jsonl", "ndjson"]);
const XML_EXTS = new Set(["xml"]);
const YAML_EXTS = new Set(["yaml", "yml"]);
const TOML_EXTS = new Set(["toml"]);
const PY_TREE_EXTS = new Set(["plist"]);
const MAX_TABLE_ROWS = 5000;
const MAX_TABLE_COLS = 100;
const MAX_XML_NODES = 50000;
const MAX_XML_DEPTH = 128;
const JSONC_FILENAME_RE = /^(?:tsconfig(?:\.[^/]+)?|jsconfig(?:\.[^/]+)?|\.babelrc|\.eslintrc|\.prettierrc|devcontainer)\.json$/i;
const JSONC_VSCODE_RE = /(?:^|\/)\.vscode\/[^/]+\.json$/i;

function isJsoncPath(path) {
  if (!path) return false;
  const name = baseName(path);
  return JSONC_FILENAME_RE.test(name) || JSONC_VSCODE_RE.test(String(path));
}

const HELPER = () => `${appHome()}/mods/echo-files/read_rich_file.py`;

function extOf(path) {
  const name = baseName(path ?? "");
  return name.includes(".") ? name.split(".").pop().toLowerCase() : "";
}

export function structuredKindOf(path) {
  const ext = extOf(path);
  if (TABLE_EXTS.has(ext)) return "table";
  if (JSON_EXTS.has(ext) || XML_EXTS.has(ext) || YAML_EXTS.has(ext) || TOML_EXTS.has(ext) || PY_TREE_EXTS.has(ext)) return "tree";
  return null;
}

export const isStructuredTextFile = (path) => structuredKindOf(path) !== null;
export const isPythonStructuredFile = (path) => PY_TREE_EXTS.has(extOf(path));

const TRUNCATION_SUFFIX = "\n… (file truncated)";

// RFC-4180 compliant delimited text parser (handles quoted delimiters, escaped "", embedded newlines).
export function parseDelimited(text, delimiter = ",", options = {}) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const inputTruncated = Boolean(options?.inputTruncated);
  if (!source.length) return { columns: [], rows: [], totalRows: 0, truncated: inputTruncated, colsTruncated: false, inputTruncated };
  let rawHead = null;
  const retained = [];
  let totalBodyRows = 0;
  let rawMaxCols = 0;
  const commitRow = (r) => {
    if (r.length > rawMaxCols) rawMaxCols = r.length;
    if (rawHead === null) {
      rawHead = r;
    } else {
      totalBodyRows++;
      if (retained.length < MAX_TABLE_ROWS) retained.push(r);
    }
  };
  let row = [];
  let field = "";
  let inQuotes = false;
  let afterQuote = false;
  let fieldStarted = false;
  let hasRecord = false;
  const n = source.length;
  for (let i = 0; i < n; i++) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        const start = i;
        while (i + 1 < n && source[i + 1] !== '"') i++;
        field += source.slice(start, i + 1);
      }
      continue;
    }
    if (afterQuote) {
      if (ch === delimiter) {
        row.push(field);
        field = "";
        fieldStarted = false;
        afterQuote = false;
        hasRecord = true;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && source[i + 1] === "\n") i++;
        row.push(field);
        commitRow(row);
        row = [];
        field = "";
        fieldStarted = false;
        afterQuote = false;
        hasRecord = false;
      } else {
        throw new Error("Unexpected character after closing quote.");
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      hasRecord = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStarted = false;
      hasRecord = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      row.push(field);
      commitRow(row);
      row = [];
      field = "";
      fieldStarted = false;
      hasRecord = false;
    } else {
      const start = i;
      while (i + 1 < n) {
        const next = source[i + 1];
        if (next === delimiter || next === "\r" || next === "\n") break;
        i++;
      }
      field += source.slice(start, i + 1);
      fieldStarted = true;
      hasRecord = true;
    }
  }
  if (inputTruncated) {
    // Discard any partial record cut off at the 400 KB read limit (whether mid-quote or unquoted).
  } else {
    if (inQuotes) throw new Error("Unterminated quoted field.");
    if (hasRecord) {
      row.push(field);
      commitRow(row);
    }
  }
  if (!rawHead) return { columns: [], rows: [], totalRows: 0, truncated: inputTruncated, colsTruncated: false, inputTruncated };
  const colsTruncated = rawMaxCols > MAX_TABLE_COLS;
  const maxCols = Math.min(MAX_TABLE_COLS, rawMaxCols);
  const columns = Array.from({ length: maxCols }, (_, i) => {
    const h = rawHead[i];
    return h !== undefined && h !== "" ? String(h) : `Col ${i + 1}`;
  });
  const truncated = inputTruncated || totalBodyRows > MAX_TABLE_ROWS || colsTruncated;
  const rows = retained.map((r) =>
    Array.from({ length: maxCols }, (_, i) => (i < r.length ? r[i] : "")),
  );
  return { columns, rows, totalRows: totalBodyRows, truncated, colsTruncated, inputTruncated };
}

function nextNonTriviaChar(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    return ch;
  }
  return "";
}

function stripJsonc(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      let hadNewline = false;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          out += "\n";
          hadNewline = true;
        }
        i++;
      }
      if (i >= text.length) throw new Error("Unterminated block comment.");
      if (!hadNewline) out += " ";
      i++;
    } else if (ch === ",") {
      const ahead = nextNonTriviaChar(text, i + 1);
      if (ahead === "}" || ahead === "]") continue;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

const JSON_NUM_STICKY = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function canonicalDecimalKey(s) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return null;
  const sign = m[1];
  const intPart = m[2];
  const fracPart = m[3] || "";
  let exp = m[4] ? parseInt(m[4], 10) : 0;
  if (!Number.isSafeInteger(exp)) return null;
  const digits = (intPart + fracPart).replace(/^0+/, "");
  if (!digits) return "0";
  exp -= fracPart.length;
  const trimmed = digits.replace(/0+$/, "");
  exp += digits.length - trimmed.length;
  return `${sign}${trimmed}e${exp}`;
}

function jsonNumberLosesPrecision(raw) {
  if (raw === "-0" || /^-0(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(raw)) return true;
  const num = Number(raw);
  if (!Number.isFinite(num) || Object.is(num, -0)) return true;
  const rawKey = canonicalDecimalKey(raw);
  const numKey = canonicalDecimalKey(String(num));
  if (!rawKey || !numKey) return true;
  return rawKey !== numKey;
}

// Self-contained iterative lossless JSON parser (RFC 8259):
// zero sentinel tags (immune to Unicode-escaped key collisions like "\u005f_hn0__"),
// null-prototype objects (preserves literal "__proto__" own properties),
// and exact token preservation for non-round-tripping integers/decimals/exponents.
function parseJsonLossless(source) {
  const s = String(source ?? "");
  const n = s.length;
  let i = 0;

  const skipWs = () => {
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };

  const readString = () => {
    const start = i;
    i++;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 34) {
        i++;
        return JSON.parse(s.slice(start, i));
      }
      if (c < 0x20) throw new SyntaxError(`Unescaped control character at ${i}`);
      i++;
    }
    throw new SyntaxError("Unterminated JSON string");
  };

  const readPrimitive = () => {
    const ch = s[i];
    if (ch === '"') return readString();
    if (ch === "t" && s.startsWith("true", i)) { i += 4; return true; }
    if (ch === "f" && s.startsWith("false", i)) { i += 5; return false; }
    if (ch === "n" && s.startsWith("null", i)) { i += 4; return null; }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      JSON_NUM_STICKY.lastIndex = i;
      const m = JSON_NUM_STICKY.exec(s);
      if (!m) throw new SyntaxError(`Invalid JSON number at ${i}`);
      const raw = m[0];
      i += raw.length;
      const isShortInt = !raw.includes(".") && !raw.includes("e") && !raw.includes("E") && raw.length <= 15 && raw !== "-0";
      if (!isShortInt && jsonNumberLosesPrecision(raw)) return makeLosslessNum(raw);
      return Number(raw);
    }
    throw new SyntaxError(`Unexpected token '${ch ?? "EOF"}' at ${i}`);
  };

  const stack = [];
  let rootVal;
  let hasRoot = false;
  let expectValue = true;

  const attach = (val) => {
    if (stack.length === 0) {
      rootVal = val;
      hasRoot = true;
    } else {
      const top = stack[stack.length - 1];
      if (top.type === "arr") {
        top.val.push(val);
      } else {
        Object.defineProperty(top.val, top.key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        top.key = null;
      }
    }
  };

  while (true) {
    skipWs();
    if (expectValue) {
      if (i >= n) throw new SyntaxError("Unexpected end of JSON input");
      const ch = s[i];
      if (ch === "[") {
        i++;
        const arr = [];
        attach(arr);
        skipWs();
        if (s[i] === "]") { i++; expectValue = false; continue; }
        stack.push({ type: "arr", val: arr });
        expectValue = true;
        continue;
      }
      if (ch === "{") {
        i++;
        const obj = Object.create(null);
        attach(obj);
        skipWs();
        if (s[i] === "}") { i++; expectValue = false; continue; }
        if (s[i] !== '"') throw new SyntaxError(`Expected property name at ${i}`);
        const key = readString();
        skipWs();
        if (s[i] !== ":") throw new SyntaxError(`Expected ':' at ${i}`);
        i++;
        stack.push({ type: "obj", val: obj, key });
        expectValue = true;
        continue;
      }
      attach(readPrimitive());
      expectValue = false;
      continue;
    }

    if (stack.length === 0) break;
    const top = stack[stack.length - 1];
    const ch = s[i];
    if (top.type === "arr") {
      if (ch === ",") { i++; expectValue = true; continue; }
      if (ch === "]") { i++; stack.pop(); expectValue = false; continue; }
      throw new SyntaxError(`Expected ',' or ']' at ${i}`);
    } else {
      if (ch === ",") {
        i++;
        skipWs();
        if (s[i] !== '"') throw new SyntaxError(`Expected property name at ${i}`);
        top.key = readString();
        skipWs();
        if (s[i] !== ":") throw new SyntaxError(`Expected ':' at ${i}`);
        i++;
        expectValue = true;
        continue;
      }
      if (ch === "}") { i++; stack.pop(); expectValue = false; continue; }
      throw new SyntaxError(`Expected ',' or '}' at ${i}`);
    }
  }

  skipWs();
  if (!hasRoot || i < n) throw new SyntaxError(`Unexpected trailing token at ${i}`);
  return rootVal;
}

function decodePythonStructured(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(decodePythonStructured);
  if (Object.prototype.hasOwnProperty.call(val, "__herdr_t__")) {
    const kind = val.__herdr_t__;
    if (kind === "num" && typeof val.v === "string") return makeLosslessNum(val.v);
    if (kind === "dict" && val.v && typeof val.v === "object" && !Array.isArray(val.v)) {
      const out = {};
      for (const [k, child] of Object.entries(val.v)) {
        Object.defineProperty(out, k, { value: decodePythonStructured(child), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
  }
  const out = {};
  for (const [k, child] of Object.entries(val)) {
    Object.defineProperty(out, k, { value: decodePythonStructured(child), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function parseJsonLike(text, ext, path = "") {
  const sourceText = String(text ?? "").replace(/^\uFEFF/, "");
  if (!sourceText.trim()) return null;
  if (ext === "jsonl" || ext === "ndjson") {
    const rawLines = sourceText.replace(/\r\n?/g, "\n").split("\n");
    const records = [];
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line.trim()) continue;
      try {
        records.push(parseJsonLossless(line));
      } catch (e) {
        throw new Error(`Line ${i + 1}: ${e.message}`);
      }
    }
    return jsonToTree(records, "records", "$");
  }
  const trimmed = sourceText.trim();
  const source = ext === "jsonc" || isJsoncPath(path) ? stripJsonc(trimmed) : trimmed;
  const parsed = parseJsonLossless(source);
  return jsonToTree(parsed, "root", "$");
}

function isValidXmlCodePoint(cp) {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(s) {
  return String(s ?? "").replace(/&([^;&\s]*);?/g, (m, code) => {
    if (!m.endsWith(";")) throw new Error("Unterminated XML entity reference.");
    if (code === "lt") return "<";
    if (code === "gt") return ">";
    if (code === "quot") return '"';
    if (code === "apos") return "'";
    if (code === "amp") return "&";
    if (/^#x[0-9a-fA-F]+$/.test(code)) {
      const cp = Number.parseInt(code.slice(2), 16);
      if (!Number.isFinite(cp) || !isValidXmlCodePoint(cp)) throw new Error(`Invalid XML character reference '${m}'.`);
      return String.fromCodePoint(cp);
    }
    if (/^#\d+$/.test(code)) {
      const cp = Number.parseInt(code.slice(1), 10);
      if (!Number.isFinite(cp) || !isValidXmlCodePoint(cp)) throw new Error(`Invalid XML character reference '${m}'.`);
      return String.fromCodePoint(cp);
    }
    throw new Error(`Undeclared XML entity '${m}'.`);
  });
}

const XML_NAME_STICKY = /[\p{L}_:][\p{L}\p{N}\p{Mn}\p{Mc}:._-]*/uy;

export function parseXml(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  if (!source.trim()) return null;
  const root = { id: "x-root", key: "document", kind: "element", attrs: {}, value: "", children: [], xpath: "" };
  const stack = [root];
  const siblingCounts = new WeakMap();
  let seq = 0;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const lt = source.indexOf("<", i);
    if (lt < 0) {
      const tail = source.slice(i);
      if (tail.trim()) {
        if (stack.length === 1) throw new Error("Unexpected text outside root element.");
        const val = decodeXmlEntities(tail).trim();
        if (val) {
          const parent = stack[stack.length - 1];
          parent.value = parent.value ? `${parent.value} ${val}` : val;
        }
      }
      break;
    }
    if (lt > i) {
      const chunk = source.slice(i, lt);
      if (chunk.includes("]]>")) throw new Error("Unexpected ']]>' in character data.");
      if (chunk.trim()) {
        if (stack.length === 1) throw new Error("Unexpected text outside root element.");
        const val = decodeXmlEntities(chunk).trim();
        if (val) {
          const parent = stack[stack.length - 1];
          parent.value = parent.value ? `${parent.value} ${val}` : val;
        }
      }
    }
    i = lt;
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      if (end < 0) throw new Error("Unterminated XML comment.");
      i = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", i)) {
      if (stack.length === 1) throw new Error("CDATA section outside root element.");
      const end = source.indexOf("]]>", i + 9);
      if (end < 0) throw new Error("Unterminated CDATA section.");
      const val = source.slice(i + 9, end).trim();
      if (val) {
        const parent = stack[stack.length - 1];
        parent.value = parent.value ? `${parent.value} ${val}` : val;
      }
      i = end + 3;
      continue;
    }
    if (source.startsWith("<?", i)) {
      const end = source.indexOf("?>", i + 2);
      if (end < 0) throw new Error("Unterminated processing instruction.");
      i = end + 2;
      continue;
    }
    if (source.startsWith("<!", i)) {
      // Non-resolving DOCTYPE / declaration skip (handles internal [...] subset).
      let j = i + 2;
      let bracketDepth = 0;
      let quote = "";
      while (j < n) {
        const ch = source[j];
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth++;
        } else if (ch === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (ch === ">" && bracketDepth === 0) {
          break;
        }
        j++;
      }
      if (j >= n) throw new Error("Unterminated XML declaration.");
      i = j + 1;
      continue;
    }
    if (source.startsWith("</", i)) {
      XML_NAME_STICKY.lastIndex = i + 2;
      const nameMatch = XML_NAME_STICKY.exec(source);
      if (!nameMatch) throw new Error("Malformed XML closing tag.");
      const closeTag = nameMatch[0];
      let j = i + 2 + closeTag.length;
      while (j < n && /\s/.test(source[j])) j++;
      if (source[j] !== ">") throw new Error(`Malformed closing tag </${closeTag}>.`);
      const closeEnd = j + 1;
      if (stack.length <= 1 || stack[stack.length - 1].key !== closeTag) {
        throw new Error(`Mismatched closing tag </${closeTag}>.`);
      }
      const node = stack.pop();
      node.rawXml = source.slice(node._start, closeEnd);
      delete node._start;
      i = closeEnd;
      continue;
    }
    const tagStart = i;
    XML_NAME_STICKY.lastIndex = i + 1;
    const nameMatch = XML_NAME_STICKY.exec(source);
    if (!nameMatch) throw new Error("Malformed XML tag.");
    const openTag = nameMatch[0];
    let j = i + 1 + openTag.length;
    const attrs = {};
    let selfClose = false;
    while (j < n) {
      const wsStart = j;
      while (j < n && /\s/.test(source[j])) j++;
      if (j >= n) throw new Error(`Unterminated tag <${openTag}>.`);
      if (source[j] === ">") {
        j++;
        break;
      }
      if (source[j] === "/" && source[j + 1] === ">") {
        selfClose = true;
        j += 2;
        break;
      }
      if (j === wsStart) throw new Error(`Malformed attribute in <${openTag}>.`);
      XML_NAME_STICKY.lastIndex = j;
      const attrMatch = XML_NAME_STICKY.exec(source);
      if (!attrMatch) throw new Error(`Invalid attribute name in <${openTag}>.`);
      const attrName = attrMatch[0];
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
        throw new Error(`Duplicate attribute '${attrName}' in <${openTag}>.`);
      }
      j += attrName.length;
      while (j < n && /\s/.test(source[j])) j++;
      if (source[j] !== "=") throw new Error(`Expected '=' after attribute '${attrName}'.`);
      j++;
      while (j < n && /\s/.test(source[j])) j++;
      const quote = source[j];
      if (quote !== '"' && quote !== "'") throw new Error(`Expected quoted value for attribute '${attrName}'.`);
      j++;
      const valEnd = source.indexOf(quote, j);
      if (valEnd < 0) throw new Error(`Unterminated value for attribute '${attrName}'.`);
      const rawVal = source.slice(j, valEnd);
      if (rawVal.includes("<")) throw new Error(`Invalid '<' in attribute '${attrName}'.`);
      Object.defineProperty(attrs, attrName, {
        value: decodeXmlEntities(rawVal),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      j = valEnd + 1;
    }
    const parent = stack[stack.length - 1];
    if (stack.length === 1 && root.children.length > 0) {
      throw new Error("XML document must have a single root element.");
    }
    let counts = siblingCounts.get(parent);
    if (!counts) {
      counts = new Map();
      siblingCounts.set(parent, counts);
    }
    const nextIdx = (counts.get(openTag) ?? 0) + 1;
    counts.set(openTag, nextIdx);
    const xpath = `${parent.xpath}/${openTag}[${nextIdx}]`;
    if (++seq > MAX_XML_NODES) throw new Error("XML document exceeds the 50,000-node preview limit.");
    const node = {
      id: `x-${seq}`,
      key: openTag,
      kind: "element",
      attrs,
      value: "",
      children: [],
      xpath,
      path: xpath,
      rawXml: selfClose ? source.slice(tagStart, j) : "",
    };
    if (!selfClose) node._start = tagStart;
    parent.children.push(node);
    if (!selfClose) {
      if (stack.length > MAX_XML_DEPTH) throw new Error("XML nesting exceeds preview depth limit.");
      stack.push(node);
    }
    i = j;
  }

  if (stack.length > 1) {
    throw new Error(`Unclosed tag <${stack[stack.length - 1].key}>.`);
  }
  if (!root.children.length) throw new Error("No XML elements found.");
  return root.children[0];
}

export function parseYamlTree(text) {
  const parsed = parseYaml(text);
  if (!parsed) return null;
  return jsonToTree(parsed.data, parsed.multi ? "documents" : "root", "$");
}

export function parseTomlTree(text) {
  const parsed = parseToml(text);
  if (!parsed) return null;
  return jsonToTree(parsed, "root", "$");
}

export const structuredMethods = {
  structuredViewMode() {
    const chosen = this.viewerEntry()?.structured;
    if (chosen) return chosen;
    if (
      typeof this.text === "string" &&
      !this.text.trim() &&
      !(isPythonStructuredFile(this.file?.path) && !this.file?.on)
    ) {
      return "code";
    }
    return "preview";
  },

  isStructuredCandidate() {
    return Boolean(this.file && isStructuredTextFile(this.file.path));
  },

  showsStructuredPreview() {
    return this.isStructuredCandidate() && this.structuredViewMode() === "preview";
  },

  setStructuredViewMode(mode, cx) {
    if (this.isClosed || this.notebookClosed) return;
    if (mode === this.structuredViewMode() || this.isUnverifiedLocalLink?.()) return;
    this.setViewer(this.viewerId, { structured: mode });
    if (this.activeNativeKind?.()) return this.switchNativeMode(cx);
    if (mode === "preview") {
      this.ensureStructuredModel();
    } else if (mode === "code" && !this.gutterOn && typeof this.text === "string" && !this.code) {
      this.code = this.newCode(this.file, this.text);
    }
    this.syncFind?.(cx);
    cx.notify();
  },

  resetStructured() {
    this.structuredGeneration = (this.structuredGeneration ?? 0) + 1;
    this.structuredReading = false;
    this.structuredPath = null;
    this.structuredText = null;
    this.structuredTruncated = false;
    this.structuredEmpty = false;
    this.structuredVersion = null;
    this.structuredRawVersion = "";
    this.structuredFailedVersion = "";
    this.structuredCodeText = null;
    this.structuredError = null;
    this.structuredGrid?.close();
    this.structuredGrid = null;
    this.structuredTree?.close();
    this.structuredTree = null;
  },

  readStructuredPython(cx) {
    const file = this.file;
    if (this.isUnverifiedLocalLink?.()) return this.readFile?.(cx);
    if (!file || file.on || !isPythonStructuredFile(file.path) || this.structuredReading) return;
    const generation = this.structuredGeneration;
    const nav = this.navigation;
    const verification = this.linkVerifySeq;
    const current = () => !this.isClosed && !this.notebookClosed && generation === this.structuredGeneration &&
      verification === this.linkVerifySeq && this.canRead?.(nav) !== false;
    const knownVersion = this.structuredPath === file.path
      ? (this.structuredError ? (this.structuredFailedVersion || "") : (this.structuredRawVersion || ""))
      : "";
    const isPoll = Boolean(knownVersion && this.structuredTree);
    this.structuredReading = true;
    cx.spawn(async (taskCx) => {
      try {
        if (!current()) return;
        const args = ["-B", HELPER(), "--structured", file.path];
        if (knownVersion) args.push(knownVersion);
        const res = await whenWindowVisible(() => current() && exec("python3", args, { timeout: 10000 }));
        if (!current()) return;
        if (res.code !== 0) {
          let errPayload = null;
          try { errPayload = JSON.parse(res.stdout); } catch {}
          this.structuredPath = file.path;
          this.structuredFailedVersion = errPayload?.version || "";
          this.structuredRawVersion = "";
          this.structuredCodeText = null;
          this.structuredError = res.stderr.trim() || errPayload?.error || "Could not parse this structured file.";
          if (/\.plist$/i.test(file.path) && this.text === undefined) {
            this.problem = this.structuredError;
          }
          this.structuredTree?.close();
          this.structuredTree = null;
          taskCx.notify();
          return;
        }
        const payload = JSON.parse(res.stdout);
        if (payload?.same === true) return;
        const nextVersion = `${file.path}|${payload.version ?? ""}`;
        if (this.structuredVersion === nextVersion && this.structuredTree && !this.structuredError) return;
        this.structuredError = null;
        this.structuredEmpty = false;
        this.structuredPath = file.path;
        this.structuredRawVersion = payload.version ?? "";
        this.structuredFailedVersion = "";
        if (typeof payload.codeText === "string") {
          this.structuredCodeText = payload.codeText;
          this.problem = null;
          this.text = payload.codeText;
          if (!this.gutterOn) {
            if (this.code) this.code.set_value(payload.codeText);
            else this.code = this.newCode(file, payload.codeText, payload.language ?? "xml");
          }
        }
        const treeRoot = jsonToTree(decodePythonStructured(payload.data), payload.rootLabel ?? "root", "$");
        this.setStructuredTree(treeRoot, payload.format ?? extOf(file.path).toUpperCase(), { preserveState: isPoll });
        this.structuredVersion = nextVersion;
        this.syncFind?.(taskCx);
        taskCx.notify();
      } catch (err) {
        if (!current()) return;
        this.structuredPath = file.path;
        this.structuredError = String(err?.message ?? "Could not parse this structured file.");
        this.structuredRawVersion = "";
        if (/\.plist$/i.test(file.path) && this.text === undefined) {
          this.problem = this.structuredError;
        }
        taskCx.notify();
      } finally {
        if (generation === this.structuredGeneration) this.structuredReading = false;
      }
    });
  },

  setStructuredTree(root, badge, { preserveState = false } = {}) {
    if (this.structuredTree) {
      this.structuredTree.update(root, badge, { preserveState });
    } else {
      this.structuredTree = new TreeDataState(root, badge);
    }
    this.structuredTree.onCopyAction = () => this.clearCopiedAction?.();
  },

  ensureStructuredModel() {
    if (!this.file || !isStructuredTextFile(this.file.path)) return;
    if (isPythonStructuredFile(this.file.path) && !this.file.on) return;
    if (typeof this.text !== "string") return;
    const ext = extOf(this.file.path);
    const truncated = Boolean(this.textTruncated);
    if (this.structuredPath === this.file.path && this.structuredText === this.text && this.structuredTruncated === truncated) return;
    const samePath = this.structuredPath === this.file.path;
    this.structuredPath = this.file.path;
    this.structuredText = this.text;
    this.structuredTruncated = truncated;
    this.structuredError = null;
    this.structuredEmpty = false;
    try {
      const cleanText = truncated && this.text.endsWith(TRUNCATION_SUFFIX)
        ? this.text.slice(0, -TRUNCATION_SUFFIX.length)
        : this.text;
      if (TABLE_EXTS.has(ext)) {
        const delim = ext === "csv" ? "," : "\t";
        const parsed = parseDelimited(cleanText, delim, { inputTruncated: truncated });
        const data = {
          badge: ext.toUpperCase(),
          onSortChange: (sortCx) => this.syncFind?.(sortCx),
          ...parsed,
        };
        if (this.structuredGrid) this.structuredGrid.update(data, { preserveState: samePath });
        else this.structuredGrid = new DataGridState(data);
        this.structuredTree?.close();
        this.structuredTree = null;
      } else if (JSON_EXTS.has(ext)) {
        if (truncated && ext !== "jsonl" && ext !== "ndjson") {
          this.structuredError = "This file exceeds the 400 KB structured preview limit. Switch to Code to inspect the truncated source.";
          this.structuredTree?.close();
          this.structuredTree = null;
          this.structuredGrid?.close();
          this.structuredGrid = null;
          return;
        }
        const sourceForJson = truncated ? cleanText.slice(0, Math.max(0, cleanText.lastIndexOf("\n"))) : cleanText;
        const root = parseJsonLike(sourceForJson, ext, this.file.path);
        if (!root) {
          this.structuredEmpty = true;
          this.structuredTree?.close();
          this.structuredTree = null;
        } else {
          this.setStructuredTree(root, ext.toUpperCase(), { preserveState: samePath });
        }
        this.structuredGrid?.close();
        this.structuredGrid = null;
      } else if (XML_EXTS.has(ext)) {
        if (truncated) {
          this.structuredError = "This XML file exceeds the 400 KB structured preview limit. Switch to Code to inspect the truncated source.";
          this.structuredTree?.close();
          this.structuredTree = null;
          this.structuredGrid?.close();
          this.structuredGrid = null;
          return;
        }
        const root = parseXml(cleanText);
        if (!root) {
          this.structuredEmpty = true;
          this.structuredTree?.close();
          this.structuredTree = null;
        } else {
          this.setStructuredTree(root, "XML", { preserveState: samePath });
        }
        this.structuredGrid?.close();
        this.structuredGrid = null;
      } else if (YAML_EXTS.has(ext)) {
        if (truncated) {
          this.structuredError = "This YAML file exceeds the 400 KB structured preview limit. Switch to Code to inspect the truncated source.";
          this.structuredTree?.close();
          this.structuredTree = null;
          this.structuredGrid?.close();
          this.structuredGrid = null;
          return;
        }
        const root = parseYamlTree(cleanText);
        if (!root) {
          this.structuredEmpty = true;
          this.structuredTree?.close();
          this.structuredTree = null;
        } else {
          this.setStructuredTree(root, "YAML", { preserveState: samePath });
        }
        this.structuredGrid?.close();
        this.structuredGrid = null;
      } else if (TOML_EXTS.has(ext)) {
        if (truncated) {
          this.structuredError = "This TOML file exceeds the 400 KB structured preview limit. Switch to Code to inspect the truncated source.";
          this.structuredTree?.close();
          this.structuredTree = null;
          this.structuredGrid?.close();
          this.structuredGrid = null;
          return;
        }
        const root = parseTomlTree(cleanText);
        if (!root) {
          this.structuredEmpty = true;
          this.structuredTree?.close();
          this.structuredTree = null;
        } else {
          this.setStructuredTree(root, "TOML", { preserveState: samePath });
        }
        this.structuredGrid?.close();
        this.structuredGrid = null;
      } else {
        this.structuredError = "Remote Plist tree previews require a local file. Switch to Code to inspect the raw source.";
        this.structuredTree?.close();
        this.structuredTree = null;
        this.structuredGrid?.close();
        this.structuredGrid = null;
      }
    } catch (err) {
      const detail = String(err?.message ?? err).trim().replace(/\.+$/, "");
      this.structuredError = `Parse error: ${detail}. Switch to Code to view raw text.`;
      this.structuredGrid?.close();
      this.structuredGrid = null;
      this.structuredTree?.close();
      this.structuredTree = null;
    }
  },

  structuredPreviewView(t) {
    const ext = extOf(this.file?.path ?? "").toUpperCase() || null;
    if (this.structuredError) {
      const raw = String(this.structuredError);
      const isLimit = /400 KB structured preview limit/i.test(raw);
      const isRemote = /require a local file|local files only/i.test(raw);
      const isParse = /^Parse error:\s*/i.test(raw);
      const diag = isParse
        ? raw.replace(/^Parse error:\s*/i, "").replace(/\s*Switch to Code to view raw text\.?$/i, "").trim()
        : null;
      const canCode = typeof this.text === "string";
      const isLocal = Boolean(this.file && !this.file.on);
      const actions = [];
      if (canCode) {
        actions.push({
          id: "structured-switch-code",
          label: "Switch to Code",
          primary: true,
          onClick: (cx) => this.setStructuredViewMode?.("code", cx),
        });
      } else if (isLocal && isPythonStructuredFile(this.file.path)) {
        actions.push({
          id: "structured-retry",
          label: "Retry",
          primary: true,
          onClick: (cx) => {
            if (this.isUnverifiedLocalLink?.()) {
              this.readFile?.(cx);
              return;
            }
            this.structuredError = null;
            this.structuredFailedVersion = "";
            this.readStructuredPython(cx);
          },
        });
      }
      return PreviewNotice(
        {
          id: "structured-error",
          tone: isLimit || isRemote ? "caution" : "error",
          title: isLimit
            ? "File Too Large for Structured Preview"
            : isRemote
              ? "Local Files Only"
              : isParse
                ? (ext ? `Invalid ${ext} Syntax` : "Could Not Parse File")
                : (ext ? `Unable to Preview ${ext}` : "Unable to Preview File"),
          body: isParse ? "This file could not be parsed for structured preview." : raw,
          detail: diag || null,
          actions,
        },
        t,
      );
    }
    if (this.structuredEmpty) {
      return PreviewNotice(
        {
          id: "structured-empty",
          tone: "neutral",
          title: "Empty Document",
          body: "This file contains no structured content to preview.",
          actions: typeof this.text === "string"
            ? [{ id: "structured-switch-code", label: "Switch to Code", primary: false, onClick: (cx) => this.setStructuredViewMode?.("code", cx) }]
            : [],
        },
        t,
      );
    }
    const opts = {
      onFocus: () => this.focusViewerForCopy?.(),
      onSelectionChange: (key, sel, cx) => this.handlePreviewSelection?.(key, sel, cx),
    };
    if (this.structuredGrid) return this.structuredGrid.render(this.viewerId, t, opts);
    if (this.structuredTree) {
      this.structuredTree.onCopyAction = () => this.clearCopiedAction?.();
      return this.structuredTree.render(this.viewerId, t, opts);
    }
    return PreviewLoading("Parsing…", t);
  },
};
