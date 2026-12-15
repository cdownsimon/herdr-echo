// What the folder, Git and editors say, as plain data. No drawing and no side effects.
export const PER_FOLDER = 500;
export const TOTAL_ROWS = 5000;
export const MAX_CHARS = 400000;

// Editors found by app ID: a Nix or per-user install isn't in /Applications.
// More can be added under `settings.editors` in mod.json.
export const EDITORS = [
  { name: "Zed", bundle: "dev.zed.Zed" },
  { name: "VS Code", bundle: "com.microsoft.VSCode" },
  { name: "Cursor", bundle: "com.todesktop.230313mzl4w4u92" },
  { name: "Windsurf", bundle: "com.exafunction.windsurf" },
  { name: "Sublime Text", bundle: "com.sublimetext.4" },
  { name: "Nova", bundle: "com.panic.Nova" },
];

const LANGUAGES = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  toml: "yaml",
  jsonc: "json",
  svelte: "html",
  vue: "html",
};

export const baseName = (path) => path.split("/").pop();
export const parentOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";

const extOf = (path) => {
  const name = baseName(path);
  return name.includes(".") ? name.split(".").pop().toLowerCase() : "";
};
const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);
export const MEDIA_EXTENSIONS = [...IMAGES, "pdf"];
export const isImage = (path) => IMAGES.has(extOf(path));
export const isMarkdown = (path) => ["md", "markdown"].includes(extOf(path));

export const EDITOR_URI = /^(?:vscode|vscode-insiders|cursor|windsurf|vscodium|zed):\/\/file(\/[^?#]*)(?:\?[^#]*)?(#.*)?$/i;
export const FILE_URI = /^file:\/\/(?:localhost)?(\/[^?#]*)(?:\?[^#]*)?(#.*)?$/i;
export const LINE_SUFFIX = /:\d+(?::\d+|-\d+)?$/;
export const PLAIN_SUFFIX = /(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+|-\d+)?)$/;
export const BINARY_EXT = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|pkg|iso|mp3|mp4|mov|m4a|m4v|wav|flac|webm|mkv|avi|doc|docx|xls|xlsx|ppt|pptx|key|pages|numbers|exe|dll|so|dylib|a|o|wasm|pyc|class|jar|ttf|otf|woff|woff2|eot|sqlite|sqlite3|db|icns|ico|app|bin)$/i;
export const isMediaPath = path => MEDIA_EXTENSIONS.includes(extOf(path));

export function isValidPosixPath(path) {
  return typeof path === "string" && path.length > 0 && !path.startsWith("//") && !/[\\\x00-\x1f]/.test(path);
}

// Join the candidate without interpreting components before the target OS
// traverses them (a directory immediately before ".." may be a symlink).
export function absolutePosixPath(path, cwd, on, homeDir) {
  if (!isValidPosixPath(path)) return null;
  if (path.startsWith("~/")) {
    if (on) return path;
    cwd = homeDir;
    path = path.slice(2);
  } else if (path.startsWith("/")) return path;
  if (!isValidPosixPath(cwd) || !cwd.startsWith("/")) return null;
  return cwd.replace(/\/+$/, "") + "/" + path;
}

export function splitPathLocation(raw, suffix = PLAIN_SUFFIX) {
  const location = raw.match(suffix)?.[0] ?? null;
  return { literal: raw, base: location ? raw.slice(0, -location.length) : raw, location };
}

// Keep the decoded pathname intact so callers can try a literal colon in a
// filename first. A URI fragment is metadata and never part of that pathname.
export function parseFileOrEditorUri(raw) {
  if (typeof raw !== "string" || /[\x00-\x1f]/.test(raw)) return null;
  const file = FILE_URI.exec(raw);
  const match = file ?? EDITOR_URI.exec(raw);
  if (!match) return null;
  try {
    const path = decodeURIComponent(match[1]);
    if (!isValidPosixPath(path)) return null;
    const fragment = match[2];
    const location = path.match(LINE_SUFFIX)?.[0] ?? (/^#L\d+(?:-L?\d+)?$/.test(fragment) ? fragment : null);
    return { path, location, schemeKind: file ? "file" : "editor" };
  } catch {
    return null;
  }
}

// A link or image source in a Markdown file as an absolute path, from the file's folder.
// Web addresses and other schemes aren't paths, so they come back null.
export function resolvePath(folder, link) {
  let rel = String(link ?? "").replace(/^file:\/\//, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel)) return null;
  rel = rel.replace(/[?#].*$/, "");
  try {
    rel = decodeURIComponent(rel);
  } catch {}
  // An encoded `//host` decodes into a network share — reject it before the
  // normaliser would fold it into a local-looking path.
  if (!rel || rel.startsWith("//")) return null;
  const parts = rel.startsWith("/") ? [""] : folder.split("/");
  for (const part of rel.split("/")) {
    if (part === "..") parts.length > 1 && parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/") || "/";
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// A delimiter row's cells are only dashes with optional alignment colons.
const TABLE_DELIM = /^\s*:?-+:?\s*$/;

// A candidate table row as raw cells: `\|`-escaped pipes stay content, the
// optional edge pipes fall away. Indented, listed, quoted or pipe-free lines
// are never rows.
const tableCells = (line) => {
  if (!line || /^[ \t]/.test(line) || /^(?:[-+*]|\d+[.)]|>)\s/.test(line)) return null;
  const cells = [""];
  let esc = false;
  for (const ch of line) {
    if (esc) {
      cells[cells.length - 1] += ch;
      esc = false;
    } else if (ch === "\\") {
      cells[cells.length - 1] += ch;
      esc = true;
    } else if (ch === "|") cells.push("");
    else cells[cells.length - 1] += ch;
  }
  if (cells.length < 2) return null;
  const t = line.trim();
  if (t.startsWith("|")) cells.shift();
  if (t.endsWith("|") && !t.endsWith("\\|")) cells.pop();
  return cells.length ? cells : null;
};

// The isolated table a paragraph opens with: a header row, a delimiter row of
// dashes, then body rows with the same column count. Mid-paragraph lines,
// setext headings, and anything ambiguous return null — the lines stay text.
const tableAt = (raw, i) => {
  if (i > 0 && raw[i - 1].trim()) return null;
  const head = tableCells(raw[i]);
  const delim = tableCells(raw[i + 1]);
  if (!head || !delim || delim.length !== head.length || !delim.every((cell) => TABLE_DELIM.test(cell))) return null;
  let end = i + 2;
  while (end < raw.length && raw[end].trim()) {
    const row = tableCells(raw[end]);
    // A ragged or non-row continuation means this was never a table: native
    // Markdown would keep it one paragraph, so it stays one text block.
    if (!row || row.length !== head.length) return null;
    end++;
  }
  return end;
};

// Info strings readers often write that mean the same lexer the Source view uses.
const FENCE_LANGUAGES = { javascript: "js", typescript: "ts", python: "py", shell: "sh" };

// Image tokens as they appear inside an image-only line: a linked
// `[![alt](src)](href)` first, then a plain `![alt](src)`, then an `<img>` tag.
const IMG_LINKED = /^\[!\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/;
const IMG_MD = /^!\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/;
const IMG_TAG = /^<img\b[^>]*>/i;
const IMG_ATTR = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const IMG_WIDTH_CAP = 1200;

// A whole line of adjacent image items — `![alt](src)`, `[![alt](src)](href)`
// or `<img …>` tags — or null when it holds anything else. Each item's src must
// resolve to a local picture: URLs, `//host` paths, control characters and
// non-image targets leave the line to TextView untouched.
export function imageRowItems(line, folder) {
  let rest = line.trim();
  if (!rest || line[0] === " " || line[0] === "\t") return null;
  const items = [];
  while (rest.length) {
    const m = IMG_LINKED.exec(rest) ?? IMG_MD.exec(rest) ?? IMG_TAG.exec(rest);
    if (!m) return null;
    const item = { alt: "", src: null, href: null, width: 0 };
    if (rest[0] === "<") {
      const attrs = {};
      for (const a of m[0].matchAll(IMG_ATTR)) attrs[a[1].toLowerCase()] = a[2] ?? a[3];
      item.alt = attrs.alt ?? "";
      item.src = attrs.src ?? null;
      const width = Number(attrs.width);
      if (Number.isFinite(width) && width > 0) item.width = Math.min(width, IMG_WIDTH_CAP);
    } else if (rest[0] === "[") {
      item.alt = m[1];
      item.src = m[2] ?? m[3];
      item.href = m[4] ?? m[5] ?? null;
    } else {
      item.alt = m[1];
      item.src = m[2] ?? m[3];
    }
    // `file://host` is a remote share, not a local path; decoded controls and
    // `//host` are rejected too — anything unresolved stays text.
    if (
      typeof item.src !== "string" ||
      item.src.startsWith("//") ||
      /^file:\/\/[^/]/i.test(item.src) ||
      /[\x00-\x1f]/.test(item.src)
    )
      return null;
    const path = resolvePath(folder, item.src);
    if (!path || !isImage(path) || /[\x00-\x1f]/.test(path)) return null;
    item.path = path;
    items.push(item);
    rest = rest.slice(m[0].length).trimStart();
  }
  return items.length ? items : null;
}

// This extension accepts one local Markdown image per slide, not arbitrary
// embedded Markdown. Reject the whole gallery rather than silently omit a slide.
function carouselSlides(source, folder) {
  const pages = source.split(/^[ \t]*<!--\s*slide\s*-->[ \t]*\r?$/im);
  if (pages.length > 16) return null;
  const slides = [];
  for (const page of pages) {
    const line = page.trim();
    if (!line.startsWith("![") || /[\r\n]/.test(line)) return null;
    const items = imageRowItems(line, folder);
    if (items?.length !== 1) return null;
    const { path, alt } = items[0];
    slides.push({ path, alt });
  }
  return slides;
}

const ALERT = /^> ?\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\r?$/i;

// Markdown as blocks for the preview: Herdr's TextView draws the text, an image on a
// line of its own, from this computer, becomes an image block so it can be shown through
// the cache like the image viewer, a closed top-level `mermaid` fence becomes a
// diagram block that keeps its whole fence as the native source fallback, a closed
// top-level ordinary fence becomes a code block holding the exact bytes between its
// delimiters, and a line of only local images becomes an images block. Anything
// indented, listed, quoted or unclosed stays text: an unclosed fence never becomes
// a block — its raw lines stay, like any other unclosed fence.
export function markdownBlocks(text, folder) {
  const blocks = [];
  const raw = String(text ?? "").split("\n");
  // A document with reference-style link definitions keeps its Markdown whole:
  // splitting it at fences could orphan a definition from its links.
  const references = /^ {0,3}\[[^\]\n]+\]:\s*\S/m.test(text ?? "");
  let lines = [];
  let fence = null;
  const flush = () => {
    if (lines.some((line) => line.trim())) blocks.push({ type: "text", text: lines.join("\n") });
    lines = [];
  };
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    const opens = FENCE.exec(line);
    if (fence) {
      if (opens && opens[1][0] === fence.char && opens[1].length >= fence.len && !line.slice(opens[0].length).trim()) {
        // A fence kept as text flows back into the open text block unflushed,
        // so the native Markdown — and any references crossing it — stays whole.
        if (fence.keepText) {
          lines = lines.concat(raw.slice(fence.start, i + 1));
          fence = null;
          continue;
        }
        flush();
        if (fence.mermaid)
          blocks.push({
            type: "mermaid",
            source: fence.body.join("\n"),
            text: raw.slice(fence.start, i + 1).join("\n"),
            startLine: fence.start,
            endLine: i,
          });
        else {
          // The body's last line ending belongs to the closing delimiter's line;
          // interior CRLF and tabs stay exactly as the file has them.
          const source = fence.body.join("\n").replace(/\r$/, "");
          const slides = fence.lang.toLowerCase() === "carousel" ? carouselSlides(source, folder) : null;
          blocks.push(slides ? { type: "carousel", slides, startLine: fence.start } : {
            type: "code",
            language: Object.hasOwn(FENCE_LANGUAGES, fence.lang.toLowerCase())
              ? FENCE_LANGUAGES[fence.lang.toLowerCase()]
              : fence.lang,
            source,
            startLine: fence.start,
            endLine: i,
          });
        }
        fence = null;
        continue;
      }
      fence.body.push(fence.mermaid ? line.replace(/\r$/, "") : line);
      continue;
    } else if (opens) {
      const info = line.slice(opens[0].length).trim().split(/\s+/)[0] ?? "";
      // An indented fence may be inside a list item's continuation lines, and a
      // document carrying reference definitions could orphan them — either way
      // the fence stays ordinary text.
      const indented = opens[0][0] === " ";
      if (indented || references) {
        fence = { char: opens[1][0], len: opens[1].length, keepText: true, start: i, body: [] };
        continue;
      }
      if (info.toLowerCase() === "mermaid") {
        fence = { char: opens[1][0], len: opens[1].length, mermaid: true, start: i, body: [] };
        continue;
      }
      fence = { char: opens[1][0], len: opens[1].length, lang: info, start: i, body: [] };
      continue;
    } else {
      const alert = !references && (!i || !raw[i - 1].trim()) && ALERT.exec(line);
      if (alert) {
        let end = i + 1;
        while (end < raw.length && raw[end].startsWith(">")) end++;
        // Leave lazy quote continuations to the Markdown engine rather than
        // change the enclosing quote's meaning by splitting it in two.
        if (end === raw.length || !raw[end].trim()) {
          flush();
          const label = alert[1][0].toUpperCase() + alert[1].slice(1).toLowerCase();
          const body = raw.slice(i + 1, end).map((s) => s.replace(/^> ?/, "")).join("\n");
          blocks.push({ type: "alert", text: `**${label}**\n\n${body}` });
          i = end - 1;
          continue;
        }
      }
      const row = imageRowItems(line, folder);
      if (row) {
        flush();
        while (i + 1 < raw.length) {
          const next = imageRowItems(raw[i + 1], folder);
          if (!next) break;
          for (const item of next) row.push(item);
          i++;
        }
        if (row.length === 1 && !row[0].href && !row[0].width)
          blocks.push({ type: "image", alt: row[0].alt, path: row[0].path });
        else
          blocks.push({
            type: "images",
            items: row.map(({ alt, path, href, width }) => ({ alt, path, href, width })),
          });
        continue;
      }
      // Keep an isolated table intact for Find and Back.
      const table = references ? null : tableAt(raw, i);
      if (table) {
        flush();
        blocks.push({ type: "table", text: raw.slice(i, table).join("\n") });
        i = table - 1;
        continue;
      }
    }
    lines.push(line);
  }
  if (fence) lines = lines.concat(raw.slice(fence.start));
  flush();
  return blocks;
}

export function languageOf(path) {
  const name = baseName(path);
  const ext = name.includes(".") ? name.split(".").pop() : "txt";
  return LANGUAGES[ext] ?? ext;
}

// Directories first, each kind by name, the way a file browser reads.
export function sortEntries(entries) {
  return [...entries].sort(
    (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name),
  );
}

// `git status --porcelain=v1 -z`, keyed by absolute path. `staged` is true when the only
// change is in the index, which is where a diff of it has to look.
export function parseStatus(stdout, top) {
  const marks = {};
  for (const entry of stdout.split("\0").filter(Boolean).slice(0, TOTAL_ROWS)) {
    const xy = entry.slice(0, 2);
    const untracked = xy === "??";
    marks[`${top}/${entry.slice(3)}`] = {
      mark: untracked || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M",
      staged: !untracked && xy[0] !== " " && xy[1] === " ",
    };
  }
  return marks;
}

// `git diff -U0` as changes, by 0-based line in the file as it is now, each with the old
// lines it replaced. A hunk with new lines and none removed is added; with both, changed;
// with only removed lines, there's no line to colour, so it marks the place they were.
export function parseHunks(diff) {
  const hunks = [];
  let current = null;
  for (const text of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (header) {
      const [, oldStart, removed, start, added] = header;
      const gone = removed === undefined ? 1 : Number(removed);
      const fresh = added === undefined ? 1 : Number(added);
      current = {
        line: fresh ? Number(start) - 1 : Number(start),
        count: fresh,
        kind: !fresh ? "removed" : gone ? "changed" : "added",
        oldStart: Number(oldStart),
        old: [],
      };
      hunks.push(current);
    } else if (current && text.startsWith("-")) current.old.push(text.slice(1));
  }
  return hunks;
}

const cleanLine = (line) => line.replace(/\r$/, "").replace(/\t/g, "    ");
export const fileLinesOf = (text) => text.split("\n").map(cleanLine);

// What to draw, top to bottom: the file's lines, and where a change is open, the lines it
// replaced. A closed removal is a thin row of its own, so it can be clicked without a line.
export function buildRows(lines, hunks, open) {
  const covering = new Map();
  const startingAt = new Map();
  const removedAt = new Map();
  for (const hunk of hunks) {
    if (hunk.kind === "removed") removedAt.set(Math.min(hunk.line, lines.length), hunk);
    else {
      startingAt.set(hunk.line, hunk);
      for (let i = hunk.line; i < Math.min(hunk.line + (hunk.count ?? lines.length), lines.length); i++)
        covering.set(i, hunk);
    }
  }
  const rows = [];
  const oldRows = (hunk) =>
    hunk.old.forEach((text, n) =>
      rows.push({
        key: `old-${hunk.oldStart + n}`,
        type: "old",
        number: hunk.oldStart + n,
        text: cleanLine(text),
        hunk,
      }),
    );
  for (let i = 0; i <= lines.length; i++) {
    const removal = removedAt.get(i);
    if (removal) {
      if (open.has(hunkKey(removal))) oldRows(removal);
      else rows.push({ key: `removed-${i}`, type: "removed", hunk: removal });
    }
    const starting = startingAt.get(i);
    if (starting && open.has(hunkKey(starting))) oldRows(starting);
    if (i < lines.length)
      rows.push({ key: `line-${i}`, type: "line", number: i + 1, text: lines[i], hunk: covering.get(i) });
  }
  return rows;
}

export const hunkKey = (hunk) => `${hunk.kind}-${hunk.oldStart}`;

// A folder holds a change if any changed file is inside it.
export const holdsChange = (marks, folder) =>
  Object.keys(marks).some((path) => path.startsWith(`${folder}/`));

export function changedDirectories(marks) {
  const dirs = new Set();
  for (const path of Object.keys(marks)) {
    let slash = path.lastIndexOf("/");
    while (slash >= 0) {
      const dir = path.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      if (slash === 0) break;
      slash = path.lastIndexOf("/", slash - 1);
    }
  }
  return dirs;
}

// Read-only view text: what can't be shown says why.
export function viewable(text) {
  if (text === null) return { problem: "This file is no longer available." };
  if (text.includes("\0")) return { problem: "This is a binary file, so there's no text to show." };
  return text.length > MAX_CHARS
    ? { text: `${text.slice(0, MAX_CHARS)}\n… (file truncated)` }
    : { text };
}
