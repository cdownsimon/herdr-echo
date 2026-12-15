(() => {
  "use strict";

  const app = document.getElementById("app");
  const H = window.__herdrShared || {};
  const setScrollTop = H.setScrollTop || ((y) => window.scrollTo(0, y));
  const escHtml = H.escHtml || ((s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"));
  const highlightCode = H.highlightCode || ((c) => escHtml(c));
  const highlightCodeLines = H.highlightCodeLines || ((lines, lang) => lines.map((line) => highlightCode(line, lang)));
  const renderMarkdownToHtml = H.renderMarkdownToHtml || ((s) => `<p>${escHtml(s)}</p>`);
  const post = H.post || ((msg) => { try { window.webkit?.messageHandlers?.herdr?.postMessage(msg); } catch {} });
  const SVG_CHEVRON = H.SVG_CHEVRON || `<svg class="chev-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.75L10.25 8L6 12.25"/></svg>`;
  const postSettledSnapshot = H.postSettledSnapshot;

  let nbState = null;
  let preferredTocOpen = false;
  let tocAnimGen = 0;
  let cancelTocAnimation;
  let codeState = null;
  let lastCodeSelection = "";
  // Retain at most one same-document reload record; discard prior document diffs on identity switch.
  let lastCodePrefs = null;

  window.__herdrResetM3State = (keepLogicalId = null) => {
    cancelTocAnimation?.();
    nbState = null;
    codeState = null;
    lastCodeSelection = "";
    if (!keepLogicalId || !lastCodePrefs || lastCodePrefs.logicalId !== keepLogicalId) {
      lastCodePrefs = null;
    }
  };

  document.addEventListener("selectionchange", () => {
    if (!codeState) { lastCodeSelection = ""; return; }
    const sel = window.getSelection ? window.getSelection() : null;
    const text = sel && !sel.isCollapsed ? sel.toString() : "";
    if (text) {
      lastCodeSelection = text;
    } else if (typeof document.hasFocus === "function" && document.hasFocus()) {
      // Clear only when the document itself is focused; preserve selection across toolbar focus handoff.
      lastCodeSelection = "";
    }
  });

  document.addEventListener("mousedown", () => {
    if (!codeState) return;
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) lastCodeSelection = "";
  });

  // --- ANSI SGR Color Formatter for Notebook Stream & Error Outputs ---
  const ANSI_COLORS = {
    30: "var(--dim)", 31: "var(--syn-1)", 32: "var(--syn-2)", 33: "var(--syn-3)",
    34: "var(--syn-4)", 35: "var(--syn-5)", 36: "var(--syn-6)", 37: "var(--fg)",
    90: "var(--muted)", 91: "var(--syn-1)", 92: "var(--syn-2)", 93: "var(--syn-3)",
    94: "var(--syn-4)", 95: "var(--syn-5)", 96: "var(--syn-6)", 97: "var(--fg)",
  };

  const ansiToHtml = (raw) => {
    const s = String(raw ?? "");
    const re = /\x1b\[([0-9;]*)m/g;
    let out = "";
    let last = 0;
    let fg = null;
    let bold = false;
    let open = false;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) out += escHtml(s.slice(last, m.index));
      const codes = (m[1] || "0").split(";").map((x) => parseInt(x, 10) || 0);
      for (const c of codes) {
        if (c === 0) { fg = null; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c === 39) fg = null;
        else if (c in ANSI_COLORS) fg = ANSI_COLORS[c];
      }
      if (open) { out += "</span>"; open = false; }
      if (fg || bold) {
        const st = `${fg ? `color:${fg};` : ""}${bold ? "font-weight:600;" : ""}`;
        out += `<span style="${st}">`;
        open = true;
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) out += escHtml(s.slice(last));
    if (open) out += "</span>";
    return out;
  };

  // --- Strictly Allowlisted Inert HTML / SVG Output Sanitizer ---
  const SAFE_HTML_TAGS = new Set([
    "div", "span", "p", "br", "hr", "pre", "code", "blockquote",
    "ul", "ol", "li", "dl", "dt", "dd",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "strong", "b", "em", "i", "u", "s", "del", "ins", "sub", "sup", "small", "mark", "abbr",
    "details", "summary", "figure", "figcaption", "img",
  ]);
  const SAFE_HTML_ATTRS = new Set([
    "colspan", "rowspan", "scope", "headers", "align", "valign", "title", "alt", "width", "height", "open", "start",
  ]);
  const SAFE_SVG_TAGS = new Set([
    "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
    "text", "tspan", "defs", "lineargradient", "radialgradient", "stop", "clippath", "mask", "title", "desc",
  ]);
  const SAFE_SVG_ATTRS = new Set([
    "viewbox", "width", "height", "x", "y", "dx", "dy", "cx", "cy", "r", "rx", "ry",
    "x1", "y1", "x2", "y2", "d", "points", "fill", "fill-opacity", "fill-rule",
    "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
    "stroke-dasharray", "opacity", "transform", "font-size", "font-family", "font-weight",
    "text-anchor", "dominant-baseline", "offset", "stop-color", "stop-opacity", "preserveaspectratio", "xmlns",
  ]);
  const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i;
  const SAFE_B64_RE = /^[A-Za-z0-9+/=]+$/;

  const rebuildSafeHtml = (node, depth = 0) => {
    if (depth > 32) return "";
    if (node.nodeType === Node.TEXT_NODE) return escHtml(node.nodeValue || "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "iframe" || tag === "object" || tag === "embed" || tag === "form" || tag === "template") {
      return "";
    }
    if (!SAFE_HTML_TAGS.has(tag)) {
      let inner = "";
      for (const ch of Array.from(node.childNodes)) inner += rebuildSafeHtml(ch, depth + 1);
      return inner;
    }
    let attrs = "";
    for (const a of Array.from(node.attributes)) {
      const name = a.name.toLowerCase();
      const val = a.value.trim();
      if (name === "src" && tag === "img") {
        if (SAFE_DATA_IMG_RE.test(val)) attrs += ` src="${escHtml(val)}"`;
        continue;
      }
      if (!SAFE_HTML_ATTRS.has(name)) continue;
      if (name === "width" || name === "height" || name === "colspan" || name === "rowspan" || name === "start") {
        if (!/^\d{1,5}(?:px|%)?$/.test(val)) continue;
      }
      attrs += ` ${name}="${escHtml(val)}"`;
    }
    if (tag === "br" || tag === "hr" || tag === "img" || tag === "col") return `<${tag}${attrs}>`;
    let inner = "";
    for (const ch of Array.from(node.childNodes)) inner += rebuildSafeHtml(ch, depth + 1);
    return `<${tag}${attrs}>${inner}</${tag}>`;
  };

  const rebuildSafeSvg = (node, depth = 0) => {
    if (depth > 32) return "";
    if (node.nodeType === Node.TEXT_NODE) return escHtml(node.nodeValue || "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (!SAFE_SVG_TAGS.has(tag)) return "";
    let attrs = "";
    for (const a of Array.from(node.attributes)) {
      const name = a.name.toLowerCase();
      const val = a.value.trim();
      if (!SAFE_SVG_ATTRS.has(name)) continue;
      if (/(?:javascript|data|vbscript|http|https|file|url\s*\()/i.test(val)) continue;
      attrs += ` ${a.name}="${escHtml(val)}"`;
    }
    let inner = "";
    for (const ch of Array.from(node.childNodes)) inner += rebuildSafeSvg(ch, depth + 1);
    return `<${node.tagName}${attrs}>${inner}</${node.tagName}>`;
  };

  const sanitizeOutputHtml = (rawHtml) => {
    const doc = new DOMParser().parseFromString(String(rawHtml ?? ""), "text/html");
    let out = "";
    for (const ch of Array.from(doc.body.childNodes)) out += rebuildSafeHtml(ch, 0);
    return out;
  };

  const sanitizeOutputSvg = (rawSvg) => {
    const doc = new DOMParser().parseFromString(String(rawSvg ?? ""), "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return "";
    return rebuildSafeSvg(root, 0);
  };

  // --- Parse Jupyter (.ipynb) or Databricks (.py) Notebook ---
  const joinSource = (src) => Array.isArray(src) ? src.join("") : String(src ?? "");

  const parseDatabricksNotebook = (text) => {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const chunks = [];
    let cur = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (i === 0 && /^#\s*Databricks notebook source\b/i.test(l)) continue;
      if (/^#\s*COMMAND\s*-{5,}\s*$/.test(l)) {
        chunks.push(cur);
        cur = [];
      } else {
        cur.push(l);
      }
    }
    if (cur.length) chunks.push(cur);

    const cells = [];
    for (const rawLines of chunks) {
      let title = "";
      let bodyLines = [...rawLines];
      while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
      while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
      if (!bodyLines.length) continue;

      if (/^#\s*DBTITLE\s+\d+,/.test(bodyLines[0])) {
        title = bodyLines[0].replace(/^#\s*DBTITLE\s+\d+,/, "").trim();
        bodyLines.shift();
      }
      const magicHead = /^#\s*MAGIC\s+%([a-zA-Z0-9_-]+)\s*(.*)$/.exec(bodyLines[0] || "");
      let cellType = "code";
      let language = "python";
      if (magicHead) {
        const directive = magicHead[1].toLowerCase();
        const restFirst = magicHead[2] ? [magicHead[2]] : [];
        const rest = bodyLines.slice(1).map((l) => l.replace(/^#\s*MAGIC ?/, ""));
        bodyLines = [...restFirst, ...rest];
        if (directive === "md" || directive === "markdown") {
          cellType = "markdown";
          language = "markdown";
        } else {
          language = directive === "sh" ? "bash" : directive;
        }
      } else if (bodyLines.every((l) => /^#\s*MAGIC\b/.test(l))) {
        bodyLines = bodyLines.map((l) => l.replace(/^#\s*MAGIC ?/, ""));
      }
      cells.push({
        cellType,
        language,
        title,
        executionCount: null,
        source: bodyLines.join("\n"),
        outputs: [],
      });
    }
    return { format: "databricks", language: "python", cells };
  };

  const parseJupyterNotebook = (text) => {
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("Notebook root must be a JSON object");
    }
    if (typeof doc.nbformat !== "number" || !Number.isInteger(doc.nbformat) || doc.nbformat < 3 || doc.nbformat > 5) {
      throw new Error(`Expected valid nbformat, got ${String(doc.nbformat)}`);
    }
    if (!Array.isArray(doc.cells)) {
      throw new Error("Notebook has no cells array");
    }
    const defaultLang =
      doc?.metadata?.language_info?.name ||
      doc?.metadata?.kernelspec?.language ||
      doc?.metadata?.["application/vnd.databricks.v1+notebook"]?.language ||
      "python";
    const VALID_CELL_TYPES = new Set(["code", "markdown", "raw"]);
    const cells = doc.cells.map((c, idx) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) {
        throw new Error(`Notebook cell ${idx + 1} must be an object`);
      }
      if (typeof c.cell_type !== "string" || !VALID_CELL_TYPES.has(c.cell_type)) {
        throw new Error(`Notebook cell ${idx + 1} has invalid or missing cell_type`);
      }
      if (!Object.prototype.hasOwnProperty.call(c, "source")) {
        throw new Error(`Notebook cell ${idx + 1} is missing source`);
      }
      const src = c.source;
      const validSrc =
        typeof src === "string" ||
        (Array.isArray(src) && src.every((part) => typeof part === "string"));
      if (!validSrc) {
        throw new Error(`Notebook cell ${idx + 1} has invalid source`);
      }
      const db = c?.metadata?.["application/vnd.databricks.v1+cell"];
      const title = typeof db?.title === "string" ? db.title : "";
      const lang = db?.language || c?.metadata?.language || defaultLang;
      return {
        cellType: c.cell_type,
        language: c.cell_type === "markdown" ? "markdown" : String(lang || "python").toLowerCase(),
        title,
        executionCount: c.execution_count ?? null,
        source: joinSource(src),
        outputs: Array.isArray(c.outputs) ? c.outputs : [],
      };
    });
    return { format: "jupyter", language: defaultLang, cells };
  };

  const renderCellOutputsHtml = (outputs, mdCtx, pendingImages) => {
    if (!Array.isArray(outputs) || !outputs.length) return "";
    const blocks = [];
    for (const out of outputs) {
      const otype = out?.output_type;
      if (otype === "stream") {
        const text = joinSource(out.text);
        const cls = out.name === "stderr" ? "nb-out-stream nb-out-stderr" : "nb-out-stream";
        blocks.push(`<pre class="${cls}">${ansiToHtml(text)}</pre>`);
      } else if (otype === "error") {
        const tb = Array.isArray(out.traceback) && out.traceback.length
          ? out.traceback.join("\n")
          : `${out.ename || "Error"}: ${out.evalue || ""}`;
        blocks.push(`<pre class="nb-out-error">${ansiToHtml(tb)}</pre>`);
      } else if (otype === "execute_result" || otype === "display_data") {
        const data = out?.data || {};
        const imgMime = ["image/png", "image/jpeg", "image/gif", "image/webp"].find((m) => Boolean(data[m]));
        if (imgMime) {
          const b64 = joinSource(data[imgMime]).replace(/\s+/g, "");
          if (b64 && SAFE_B64_RE.test(b64)) {
            const imgIdx = pendingImages.length;
            pendingImages.push({ mime: imgMime, b64 });
            blocks.push(`<div class="nb-out-img" data-nb-img-idx="${imgIdx}"></div>`);
          }
        } else if (data["image/svg+xml"]) {
          const svg = sanitizeOutputSvg(joinSource(data["image/svg+xml"]));
          if (svg) blocks.push(`<div class="nb-out-svg">${svg}</div>`);
        } else if (data["text/html"]) {
          const safe = sanitizeOutputHtml(joinSource(data["text/html"]));
          blocks.push(`<div class="nb-out-html">${safe}</div>`);
        } else if (data["text/markdown"]) {
          blocks.push(`<div class="nb-out-md">${renderMarkdownToHtml(joinSource(data["text/markdown"]), mdCtx)}</div>`);
        } else if (data["text/plain"]) {
          blocks.push(`<pre class="nb-out-plain">${ansiToHtml(joinSource(data["text/plain"]))}</pre>`);
        }
      }
    }
    return blocks.length ? `<div class="nb-outputs">${blocks.join("")}</div>` : "";
  };

  window.__herdrRenderNotebook = (payload, sameFile, savedScroll) => {
    cancelTocAnimation?.();
    codeState = null;
    const isIpynb = /\.ipynb$/i.test(payload.filePath || "");
    let parsed;
    try {
      parsed = isIpynb ? parseJupyterNotebook(payload.text || "") : parseDatabricksNotebook(payload.text || "");
    } catch (err) {
      app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">Unable to parse notebook: ${escHtml(err?.message || err)}</div>`;
      if (!sameFile) {
        setScrollTop(0);
        H.resetScrollNextFrame?.(payload);
      }
      post({ type: "docState", kind: "notebook", ready: false, error: String(err?.message || err) });
      return;
    }

    const prevToc = sameFile && nbState ? nbState.tocOpen : preferredTocOpen;
    const prevCollapsed = sameFile && nbState ? nbState.collapsed : new Set();

    const tocItems = [];
    const cellHtml = [];
    const pendingImages = [];
    const mdCtx = {
      baseDir: payload.baseDir || "/",
      logicalBaseDir: payload.logicalBaseDir || payload.baseDir || "/",
      docVersion: payload.docVersion || "",
    };

    parsed.cells.forEach((cell, idx) => {
      const cid = `nb-cell-${idx}`;
      const num = idx + 1;
      const isCol = prevCollapsed.has(idx);
      if (cell.cellType === "markdown") {
        const headingMatch = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/m.exec(cell.source);
        if (headingMatch) {
          tocItems.push({ idx, cid, level: headingMatch[1].length, label: headingMatch[2].replace(/[*_`[\]()]/g, "").trim() });
        } else if (cell.title) {
          tocItems.push({ idx, cid, level: 2, label: cell.title });
        }
        const rendered = renderMarkdownToHtml(cell.source, mdCtx);
        cellHtml.push(
          `<section class="nb-cell nb-cell-md ${isCol ? "collapsed" : ""}" id="${cid}" data-cell-idx="${idx}">` +
            `<div class="nb-md-body">${rendered}</div>` +
          `</section>`
        );
      } else {
        if (cell.title) tocItems.push({ idx, cid, level: 2, label: cell.title });
        const execLabel = cell.executionCount != null ? `In [${cell.executionCount}]` : `Cell ${num}`;
        const copyB64 = H.utf8ToBase64 ? H.utf8ToBase64(cell.source) : btoa(unescape(encodeURIComponent(cell.source)));
        const outs = renderCellOutputsHtml(cell.outputs, mdCtx, pendingImages);
        const langChip = escHtml(cell.language || "code");
        const titleChip = cell.title ? `<span class="nb-cell-title">${escHtml(cell.title)}</span>` : "";
        cellHtml.push(
          `<section class="nb-cell nb-cell-code ${isCol ? "collapsed" : ""}" id="${cid}" data-cell-idx="${idx}">` +
            `<div class="nb-cell-head">` +
              `<button class="nb-collapse-btn" type="button" data-toggle-cell="${idx}" aria-expanded="${!isCol}" title="${isCol ? "Expand cell" : "Collapse cell"}">${SVG_CHEVRON}</button>` +
              `<span class="nb-exec-badge">${escHtml(execLabel)}</span>` +
              `<span class="code-lang">${langChip}</span>` +
              titleChip +
              `<span class="nb-spacer"></span>` +
              `<div class="glass-btn-group"><button class="card-btn" data-copy-b64="${copyB64}">${H.SVG_COPY || ""}<span class="btn-lbl">Copy</span></button></div>` +
            `</div>` +
            `<div class="nb-cell-body">` +
              `<pre class="nb-code-pre"><code>${highlightCode(cell.source, cell.language)}</code></pre>` +
              outs +
            `</div>` +
          `</section>`
        );
      }
    });

    const tocListHtml = tocItems.length
      ? tocItems.map((t, i) =>
          `<button class="nb-toc-item nb-toc-lvl-${t.level}${i === 0 ? " active" : ""}" data-jump-cell="${t.cid}">${escHtml(t.label)}</button>`
        ).join("")
      : `<div class="nb-toc-empty">No headings or titled cells</div>`;

    app.innerHTML =
      `<div class="nb-layout ${prevToc ? "toc-open" : ""}" id="nb-layout">` +
        `<aside class="nb-toc" id="nb-toc">` +
          `<div class="nb-toc-head">Contents <span class="nb-toc-count">${parsed.cells.length} cells</span></div>` +
          `<div class="nb-toc-list">${tocListHtml}</div>` +
        `</aside>` +
        `<div class="nb-main" id="nb-main">` +
          cellHtml.join("\n") +
        `</div>` +
      `</div>`;

    // Hydrate validated notebook output images via DOM properties (never HTML attribute interpolation)
    for (let imgIdx = 0; imgIdx < pendingImages.length; imgIdx++) {
      const host = app.querySelector(`.nb-out-img[data-nb-img-idx="${imgIdx}"]`);
      if (!host) continue;
      const spec = pendingImages[imgIdx];
      const el = document.createElement("img");
      el.alt = "Cell output";
      el.setAttribute("data-zoomable", "1");
      el.src = `data:${spec.mime};base64,${spec.b64}`;
      host.appendChild(el);
    }

    nbState = {
      format: parsed.format,
      language: parsed.language,
      cellCount: parsed.cells.length,
      tocCount: tocItems.length,
      tocOpen: prevToc,
      collapsed: prevCollapsed,
      isDatabricks: parsed.format === "databricks",
    };

    const emitNbState = (animating = false) => {
      post({
        type: "docState",
        kind: "notebook",
        ready: true,
        format: nbState.format,
        language: nbState.language,
        isDatabricks: nbState.isDatabricks,
        cellCount: nbState.cellCount,
        tocCount: nbState.tocCount,
        tocOpen: nbState.tocOpen,
        animating: Boolean(animating),
      });
    };

    const toggleToc = (next) => {
      cancelTocAnimation?.();
      const nextOpen = typeof next === "boolean" ? next : !nbState.tocOpen;
      nbState.tocOpen = nextOpen;
      preferredTocOpen = nextOpen;
      const layout = document.getElementById("nb-layout");
      const reduced = document.body.classList.contains("reduce-motion") ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      if (!layout || reduced || layout.classList.contains("toc-open") === nextOpen) {
        layout?.classList.remove("toc-animating");
        layout?.classList.toggle("toc-open", nextOpen);
        emitNbState();
        postSettledSnapshot();
        return;
      }

      const gen = ++tocAnimGen;
      const toc = document.getElementById("nb-toc");
      const stopTransition = () => {
        clearTimeout(timer);
        toc?.removeEventListener?.("transitionend", onEnd);
        layout.classList.remove("toc-animating");
      };
      const settled = () => {
        if (gen !== tocAnimGen) return;
        cancelTocAnimation();
        post({ type: "snapshotDirty" });
      };
      const finish = () => {
        if (gen !== tocAnimGen || !layout.classList.contains("toc-animating")) return;
        stopTransition();
        postSettledSnapshot(settled);
      };
      const onEnd = (e) => {
        if (e.target === toc && e.propertyName === "width") finish();
      };
      const timer = setTimeout(finish, 150);
      // WebKit can suspend animation frames when a popover hides the panel.
      const watchdog = setTimeout(settled, 220);
      cancelTocAnimation = () => {
        tocAnimGen++;
        stopTransition();
        clearTimeout(watchdog);
        cancelTocAnimation = null;
      };
      toc?.addEventListener("transitionend", onEnd);
      layout.classList.add("toc-animating");
      layout.classList.toggle("toc-open", nextOpen);
      post({ type: "snapshotDirty", delayMs: 180 });
      emitNbState(true);
    };
    nbState.toggleToc = toggleToc;

    const tocButtons = Array.from(app.querySelectorAll("[data-jump-cell]"));
    const setActiveToc = (cid) => {
      tocButtons.forEach((b) => b.classList.toggle("active", b.getAttribute("data-jump-cell") === cid));
    };
    tocButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const cid = btn.getAttribute("data-jump-cell");
        setActiveToc(cid);
        const target = document.getElementById(cid);
        const beh = typeof H.scrollBehavior === "function" ? H.scrollBehavior() : "auto";
        if (target) target.scrollIntoView({ behavior: beh, block: "start" });
      });
    });
    app.querySelectorAll("[data-toggle-cell]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-toggle-cell"));
        const sec = app.querySelector(`section[data-cell-idx="${idx}"]`);
        if (!sec) return;
        const willCollapse = !sec.classList.contains("collapsed");
        sec.classList.toggle("collapsed", willCollapse);
        btn.setAttribute("aria-expanded", String(!willCollapse));
        btn.title = willCollapse ? "Expand cell" : "Collapse cell";
        if (willCollapse) nbState.collapsed.add(idx);
        else nbState.collapsed.delete(idx);
        postSettledSnapshot();
      });
    });

    setScrollTop(sameFile ? savedScroll : 0, sameFile ? undefined : 0);
    if (!sameFile) H.resetScrollNextFrame?.(payload);

    // Kick off vector SVG rendering for any Mermaid blocks inside Markdown cells
    if (typeof H.triggerMermaid === "function") H.triggerMermaid();
    emitNbState();
  };

  // --- Native Code Viewer with Syntax Highlighting, Code Folding, Line Wrap & Inline Git Diff Hunks ---
  const detectLangFromPath = (filePath) => {
    const base = String(filePath || "").split("/").pop() || "";
    const lower = base.toLowerCase();
    if (lower === "dockerfile") return "bash";
    if (lower === "makefile") return "bash";
    const ext = lower.includes(".") ? lower.split(".").pop() : "";
    const map = {
      js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "ts", tsx: "ts", mts: "ts", cts: "ts",
      py: "python", swift: "swift", rs: "rust", go: "go", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
      java: "java", kt: "kotlin", rb: "ruby", php: "php", sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
      sql: "sql", css: "css", html: "html", htm: "html", vue: "html", svelte: "html",
      json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "toml", md: "markdown", diff: "diff", patch: "diff",
    };
    return map[ext] || ext || "text";
  };

  // Compute structural fold ranges in strictly O(N) linear time, ignoring braces inside strings,
  // multiline template literals, and comments, and requiring matching structural closers.
  const computeFoldRanges = (lines, lang = "") => {
    const ranges = new Map(); // startLine (1-based) -> endLine (1-based)
    const l = String(lang || "").toLowerCase();
    const allowTemplate = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "javascript", "typescript", "bash", "go"].includes(l) || !l;
    const allowRegex = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "javascript", "typescript"].includes(l);
    const allowSlashComment = !["python", "ruby", "bash", "yaml", "toml"].includes(l);
    const allowHashComment = ["python", "ruby", "bash", "yaml", "toml", "text"].includes(l);
    const REGEX_PRE_KW = new Set(["return", "throw", "case", "in", "of", "typeof", "void", "delete", "yield", "await", "else", "do", "new"]);
    const CONTROL_KW = new Set(["if", "while", "for", "with"]);
    const REGEX_PRE_CHARS = "([{:;,=!&|?+-*/%^~<>";
    const indentOf = (s) => {
      let n = 0;
      for (let i = 0; i < s.length; i++) {
        if (s[i] === " ") n++;
        else if (s[i] === "\t") n += 2;
        else break;
      }
      return n;
    };

    // Pass 1: Syntax-aware single-pass brace matcher (strictly O(N))
    const braceStack = []; // { lineIdx }
    const parenIsControl = [];
    let inBlockComment = false;
    let inTemplate = false;
    let templateExprDepth = 0;
    let inPyTriple = ""; // '"""' or "'''"
    let expectRegex = true;
    let lastWordWasControl = false;
    let prevWasDot = false;

    const lineStartsOutsideLiteral = new Uint8Array(lines.length);
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      lineStartsOutsideLiteral[li] = (!inBlockComment && !inTemplate && !inPyTriple) ? 1 : 0;
      let inSingle = false;
      let inDouble = false;
      const len = line.length;
      // Precompute last '/' and ']' once per line plus a lazy per-line DFA failure bitmap
      // so repeated failed regex scans on pathological lines stay strictly O(N).
      const lastSlash = allowRegex ? line.lastIndexOf("/") : -1;
      const lastCloseBracket = allowRegex ? line.lastIndexOf("]") : -1;
      let failedRegexState = null;
      for (let i = 0; i < len; i++) {
        const ch = line[i];
        const next = i + 1 < len ? line[i + 1] : "";
        if (inBlockComment) {
          if (ch === "*" && next === "/") { inBlockComment = false; i++; }
          continue;
        }
        if (inPyTriple) {
          if (ch === "\\") { i++; continue; }
          if (line.startsWith(inPyTriple, i)) { inPyTriple = ""; i += 2; }
          continue;
        }
        if (inSingle) {
          if (ch === "\\") { i++; continue; }
          if (ch === "'") { inSingle = false; expectRegex = false; lastWordWasControl = false; prevWasDot = false; }
          continue;
        }
        if (inDouble) {
          if (ch === "\\") { i++; continue; }
          if (ch === '"') { inDouble = false; expectRegex = false; lastWordWasControl = false; prevWasDot = false; }
          continue;
        }
        if (inTemplate && templateExprDepth === 0) {
          if (ch === "\\") { i++; continue; }
          if (ch === "`") { inTemplate = false; expectRegex = false; lastWordWasControl = false; prevWasDot = false; continue; }
          if (ch === "$" && next === "{") { templateExprDepth = 1; expectRegex = true; lastWordWasControl = false; prevWasDot = false; i++; continue; }
          continue;
        }
        // Outside string/comment (or inside template ${...} expression)
        if (ch === " " || ch === "\t" || ch === "\r") continue;
        if (allowSlashComment && ch === "/" && next === "/") break;
        if (allowSlashComment && ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
        if (allowHashComment && ch === "#") break;
        if (allowRegex && ch === "/" && expectRegex && i < lastSlash) {
          // Scan single-line JS/TS regex literal in strict O(N) total time across the line
          // via memoized (index, inRegexClass) failure states.
          let j = i + 1;
          let inRegexClass = false;
          let closedRegex = false;
          const visited = [];
          while (j < len && j <= lastSlash) {
            const stateBit = inRegexClass ? 2 : 1;
            if (failedRegexState && (failedRegexState[j] & stateBit)) break;
            visited.push(j, stateBit);
            const rc = line[j];
            if (rc === "\\") { j += 2; continue; }
            if (inRegexClass) {
              if (j > lastCloseBracket) break;
              if (rc === "]") inRegexClass = false;
              j++;
              continue;
            }
            if (rc === "[") {
              if (j >= lastCloseBracket) break;
              inRegexClass = true;
              j++;
              continue;
            }
            if (rc === "/") { closedRegex = true; j++; break; }
            j++;
          }
          if (closedRegex) {
            while (j < len && /[a-z]/i.test(line[j])) j++;
            i = j - 1;
            expectRegex = false;
            lastWordWasControl = false;
            prevWasDot = false;
            continue;
          }
          if (!failedRegexState) failedRegexState = new Uint8Array(len);
          for (let v = 0; v < visited.length; v += 2) {
            failedRegexState[visited[v]] |= visited[v + 1];
          }
        }
        if (l === "python" && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
          inPyTriple = line.slice(i, i + 3);
          i += 2;
          continue;
        }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (allowTemplate && ch === "`") { inTemplate = true; continue; }
        if (ch === "{") {
          if (inTemplate && templateExprDepth > 0) {
            templateExprDepth++;
          } else {
            braceStack.push(li);
          }
          expectRegex = true;
          lastWordWasControl = false;
          prevWasDot = false;
          continue;
        }
        if (ch === "}") {
          if (inTemplate && templateExprDepth > 0) {
            templateExprDepth--;
          } else if (braceStack.length > 0) {
            const openLine = braceStack.pop();
            if (li - openLine >= 3 && !ranges.has(openLine + 1)) {
              ranges.set(openLine + 1, li + 1);
            }
          }
          expectRegex = true;
          lastWordWasControl = false;
          prevWasDot = false;
          continue;
        }
        if (allowRegex) {
          if (ch === ".") {
            prevWasDot = true;
            lastWordWasControl = false;
            expectRegex = false;
            continue;
          }
          if (/[A-Za-z_$]/.test(ch)) {
            let j = i + 1;
            while (j < len && /[A-Za-z0-9_$]/.test(line[j])) j++;
            const word = line.slice(i, j);
            lastWordWasControl = !prevWasDot && CONTROL_KW.has(word);
            expectRegex = !prevWasDot && REGEX_PRE_KW.has(word);
            prevWasDot = false;
            i = j - 1;
            continue;
          }
          if (/[0-9]/.test(ch)) {
            let j = i + 1;
            while (j < len && /[0-9A-Za-z._]/.test(line[j])) j++;
            expectRegex = false;
            lastWordWasControl = false;
            prevWasDot = false;
            i = j - 1;
            continue;
          }
          if (ch === "(") {
            parenIsControl.push(lastWordWasControl);
            lastWordWasControl = false;
            prevWasDot = false;
            expectRegex = true;
            continue;
          }
          if (ch === ")") {
            const wasCtrl = parenIsControl.length > 0 ? parenIsControl.pop() : false;
            expectRegex = Boolean(wasCtrl);
            lastWordWasControl = false;
            prevWasDot = false;
            continue;
          }
          if (ch === "]") {
            expectRegex = false;
            lastWordWasControl = false;
            prevWasDot = false;
            continue;
          }
          lastWordWasControl = false;
          prevWasDot = false;
          if (REGEX_PRE_CHARS.includes(ch)) {
            expectRegex = true;
          }
        }
      }
    }

    // Pass 2: Monotonic indentation stack for Python/colon blocks (O(N))
    const indentStack = []; // { startLine, baseIndent }
    let lastNonEmpty = -1;
    const colonRe = /^(?:def|async\s+def|class|if|elif|else|for|while|try|except|finally|with)\b.*:\s*(?:#.*)?$/;
    for (let li = 0; li < lines.length; li++) {
      if (!lineStartsOutsideLiteral[li]) continue;
      const trimmed = lines[li].trim();
      if (!trimmed) continue;
      const ind = indentOf(lines[li]);
      while (indentStack.length > 0 && ind <= indentStack[indentStack.length - 1].baseIndent) {
        const top = indentStack.pop();
        if (lastNonEmpty - top.startLine >= 3 && !ranges.has(top.startLine + 1)) {
          ranges.set(top.startLine + 1, lastNonEmpty + 1);
        }
      }
      lastNonEmpty = li;
      if (!trimmed.startsWith("#") && !trimmed.startsWith("//") && colonRe.test(trimmed)) {
        indentStack.push({ startLine: li, baseIndent: ind });
      }
    }
    while (indentStack.length > 0) {
      const top = indentStack.pop();
      if (lastNonEmpty - top.startLine >= 3 && !ranges.has(top.startLine + 1)) {
        ranges.set(top.startLine + 1, lastNonEmpty + 1);
      }
    }
    return ranges;
  };

  const MAX_CODE_RENDER_LINES = 20000;
  const hunkKey = (h) => `${h.line}:${h.oldStart}:${h.kind}`;
  const HUNK_TOGGLE_TITLE = "Click to toggle previous lines";

  window.__herdrRenderCode = (payload, sameFile, savedScroll) => {
    cancelTocAnimation?.();
    nbState = null;
    lastCodeSelection = "";
    const docId = payload.logicalId || payload.filePath || "";
    const rawText = String(payload.text ?? "").replace(/\r\n?/g, "\n");
    const lines = rawText.length ? rawText.split("\n") : [""];
    const lang = detectLangFromPath(payload.filePath);
    const renderLimit = Math.min(lines.length, MAX_CODE_RENDER_LINES);
    const highlighted = highlightCodeLines(lines.slice(0, renderLimit), lang);
    const fileTruncated = lines.length > MAX_CODE_RENDER_LINES;
    const foldRanges = lines.length <= 15000 ? computeFoldRanges(lines, lang) : new Map();

    // Compare strictly against the retained model's own logical ID (never inherit across distinct files)
    const liveSame = Boolean(codeState && codeState.logicalId && docId && codeState.logicalId === docId);
    const cachedSame = !liveSame && Boolean(sameFile && docId && lastCodePrefs && lastCodePrefs.logicalId === docId);
    const retained = liveSame ? codeState : (cachedSame ? lastCodePrefs : null);
    if (!liveSame && !cachedSame) lastCodePrefs = null;

    const prevWrap = retained ? Boolean(retained.wrap) : false;
    const prevFolded = retained ? new Set(retained.folded || []) : new Set();
    const prevOpenHunks = retained ? new Set(retained.openHunks || []) : new Set();
    const prevHunks = retained && Array.isArray(retained.hunks) ? retained.hunks : [];

    codeState = {
      logicalId: docId,
      filePath: payload.filePath,
      lang,
      lines,
      highlighted,
      lineCount: lines.length,
      renderLimit,
      fileTruncated,
      truncated: fileTruncated,
      foldRanges,
      folded: prevFolded,
      wrap: prevWrap,
      hunks: Array.isArray(payload.hunks) ? payload.hunks : prevHunks,
      openHunks: prevOpenHunks,
      selStart: null,
      selEnd: null,
    };
    paintCodeView(false, sameFile && (liveSame || cachedSame) ? savedScroll : 0, sameFile);
    if (!sameFile) H.resetScrollNextFrame?.(payload);
  };

  const emitCodeState = () => {
    if (!codeState) return;
    const collapsibleHunks = codeState.hunks.filter((h) => Array.isArray(h.old) && h.old.length > 0);
    post({
      type: "docState",
      kind: "code",
      ready: true,
      language: codeState.lang,
      lineCount: codeState.lineCount,
      truncated: Boolean(codeState.truncated),
      wrap: codeState.wrap,
      hunkCount: codeState.hunks.length,
      expandableHunks: collapsibleHunks.length,
      allHunksOpen: collapsibleHunks.length > 0 && collapsibleHunks.every((h) => codeState.openHunks.has(hunkKey(h))),
      foldCount: codeState.foldRanges.size,
      foldedCount: codeState.folded.size,
    });
  };

  const paintCodeView = (updateHunks = false, savedY = H.getScrollTop(), preserveX = true) => {
    if (!codeState) return;
    const { lines, highlighted, foldRanges, folded, wrap, hunks, openHunks, selStart, selEnd } = codeState;
    const renderEnd = codeState.renderLimit;
    const shell = app.querySelector?.("#code-shell");
    const savedX = preserveX && !wrap && shell?.scrollLeft;
    const liveShell = updateHunks ? shell : null;
    const liveRows = liveShell?.querySelectorAll(".code-row");

    // Index Git hunks strictly within the rendered line budget so huge files never build unbounded maps
    const hunkByLine = new Map(); // lineNum -> { kind, hunkKey, old }
    const deletedBefore = new Map(); // lineNum -> hunk
    for (const h of hunks) {
      const hKey = hunkKey(h);
      if (h.kind === "deleted") {
        const anchor = Math.max(1, Math.min(lines.length, (h.line || 0) + 1));
        if (anchor <= renderEnd) deletedBefore.set(anchor, { ...h, hKey });
      } else if (h.line === 0 && h.count >= lines.length) {
        for (let ln = 1; ln <= renderEnd; ln++) hunkByLine.set(ln, { kind: "added", hKey, old: [] });
      } else {
        const startLn = Math.max(1, h.line);
        if (startLn > renderEnd) continue;
        const end = Math.min(renderEnd, h.line + Math.max(1, h.count) - 1);
        for (let ln = startLn; ln <= end; ln++) {
          hunkByLine.set(ln, {
            kind: h.kind,
            hKey,
            oldStart: h.oldStart || 1,
            old: ln === h.line ? (h.old || []) : [],
            isHead: ln === h.line,
          });
        }
      }
    }

    const hunkAt = (ln) => hunkByLine.get(ln) ?? deletedBefore.get(ln);
    const barClass = (ln, h, clickable) => {
      if (!h) return "code-hunk-bar";
      const prev = hunkAt(ln - 1)?.kind === h.kind;
      const next = hunkAt(ln + 1)?.kind === h.kind;
      const position = prev ? (next ? "mid" : "end") : (next ? "start" : "single");
      return `code-hunk-bar hunk-${h.kind} hunk-${position}${clickable ? " clickable" : ""}`;
    };

    // Build hidden line mask from active folds
    const hidden = new Set();
    for (const startLn of folded) {
      const endLn = foldRanges.get(startLn);
      if (endLn) {
        const capEnd = Math.min(renderEnd, endLn);
        for (let x = startLn + 1; x <= capEnd; x++) hidden.add(x);
      }
    }

    const loSel = selStart != null && selEnd != null ? Math.min(selStart, selEnd) : null;
    const hiSel = selStart != null && selEnd != null ? Math.max(selStart, selEnd) : null;

    const CHUNK = 80;
    const isLarge = renderEnd > 2000;
    const chunksHtml = [];
    const barUpdates = [];
    const hunkDetails = new Map();
    let oldRowBudget = MAX_CODE_RENDER_LINES;
    let oldRowsTruncated = 0;
    const renderOldBlock = (oldLines, oldStart) => {
      if (!Array.isArray(oldLines) || oldLines.length === 0) return "";
      const take = Math.min(oldLines.length, 500, oldRowBudget);
      oldRowBudget -= take;
      const omitted = oldLines.length - take;
      if (omitted > 0) oldRowsTruncated += omitted;
      const body = oldLines
        .slice(0, take)
        .map((ol, idx) => `<div class="code-old-row"><span class="code-ln">−${(oldStart || 1) + idx}</span><span class="code-text">${escHtml(ol)}</span></div>`)
        .join("");
      const more = omitted > 0
        ? `<div class="code-old-row"><span class="code-ln">…</span><span class="code-text">${omitted.toLocaleString()} deleted line${omitted === 1 ? "" : "s"} omitted to keep WebKit responsive</span></div>`
        : "";
      return `<div class="code-old-block">${body}${more}</div>`;
    };

    let paintedLines = 0;
    for (let start = 0; start < renderEnd; start += CHUNK) {
      const rows = [];
      const end = Math.min(renderEnd, start + CHUNK);
      for (let i = start; i < end; i++) {
        const ln = i + 1;
        if (hidden.has(ln)) continue;
        let details = "";
        const delHunk = deletedBefore.get(ln);
        if (delHunk) {
          const isOpen = openHunks.has(delHunk.hKey);
          const oldCount = delHunk.old?.length ?? 0;
          details +=
            `<div class="code-del-strip ${isOpen ? "open" : ""}" data-toggle-hunk="${escHtml(delHunk.hKey)}">` +
              `<span class="code-del-badge">− ${oldCount} deleted line${oldCount === 1 ? "" : "s"} (${isOpen ? "hide" : "show"})</span>` +
            `</div>`;
          if (isOpen) {
            details += renderOldBlock(delHunk.old, delHunk.oldStart);
          }
        }

        const hm = hunkAt(ln);
        const toggleKey = hm?.old?.length ? hm.hKey : "";
        if (hm?.isHead && toggleKey && openHunks.has(toggleKey)) {
          details += renderOldBlock(hm.old, hm.oldStart);
        }
        if (details) hunkDetails.set(ln, details);

        const hunkCls = barClass(ln, hm, toggleKey);
        const row = liveRows?.[paintedLines];
        if (row && paintedLines === barUpdates.length && Number(row.dataset.line) === ln && row.firstElementChild) {
          barUpdates.push({ row, ln, hunkCls, toggleKey });
          paintedLines++;
          continue;
        }

        const foldEnd = foldRanges.get(ln);
        const isFolded = folded.has(ln);
        const foldBtn = foldEnd
          ? `<button class="code-fold-btn" type="button" data-fold-line="${ln}" aria-expanded="${!isFolded}" title="${isFolded ? "Unfold" : "Fold"}">${SVG_CHEVRON}</button>`
          : `<span class="code-fold-spacer"></span>`;
        const hunkClick = toggleKey ? ` data-toggle-hunk="${escHtml(toggleKey)}" title="${HUNK_TOGGLE_TITLE}"` : "";
        const selCls = loSel != null && ln >= loSel && ln <= hiSel ? " selected-line" : "";
        const foldPill = isFolded && foldEnd ? `<button class="code-fold-pill" data-fold-line="${ln}">⋯ ${foldEnd - ln} lines</button>` : "";
        const htmlLine = highlighted[i] || "\u200b";

        rows.push(
          details +
          `<div class="code-row${selCls}" data-line="${ln}">` +
            `<span class="${hunkCls}"${hunkClick}></span>` +
            `<span class="code-ln" data-select-line="${ln}">${ln}</span>` +
            foldBtn +
            `<span class="code-text">${htmlLine}${foldPill}</span>` +
          `</div>`
        );
        paintedLines++;
      }
      if (rows.length) {
        const chunkStyle = isLarge ? ` style="contain-intrinsic-block-size:auto ${Math.max(22, Math.round(rows.length * 21.5))}px"` : "";
        chunksHtml.push(`<div class="code-chunk"${chunkStyle}>${rows.join("")}</div>`);
      }
    }

    // Recompute actual truncation strictly from file/row limits (never from intentional folds).
    const isTruncated = codeState.fileTruncated || oldRowsTruncated > 0;
    codeState.truncated = isTruncated;
    const truncNotice = isTruncated
      ? `<div class="data-empty" style="padding:14px 18px;font-size:12px;">Showing first ${paintedLines.toLocaleString()} of ${lines.length.toLocaleString()} lines${oldRowsTruncated > 0 ? ` (${oldRowsTruncated.toLocaleString()} expanded deleted lines omitted)` : ""} to keep WebKit responsive. Copy still copies the full file.</div>`
      : "";

    if (liveRows) {
      const removeHunkDetails = (row) => {
        while (row.previousElementSibling?.matches(".code-del-strip, .code-old-block")) {
          row.previousElementSibling.remove();
        }
      };
      for (let i = liveRows.length - 1; i >= barUpdates.length; i--) {
        const row = liveRows[i];
        const chunk = row.parentElement;
        removeHunkDetails(row);
        row.remove();
        if (!chunk.firstElementChild) chunk.remove();
      }
      for (const { row, ln, hunkCls, toggleKey } of barUpdates) {
        const bar = row.firstElementChild;
        if (bar.className !== hunkCls) bar.className = hunkCls;
        if ((bar.dataset.toggleHunk || "") !== toggleKey) {
          if (toggleKey) {
            bar.dataset.toggleHunk = toggleKey;
            bar.title = HUNK_TOGGLE_TITLE;
          } else {
            bar.removeAttribute("data-toggle-hunk");
            bar.removeAttribute("title");
          }
        }
        const details = hunkDetails.get(ln);
        if (details === codeState.hunkDetails.get(ln)) continue;
        removeHunkDetails(row);
        if (details) row.insertAdjacentHTML("beforebegin", details);
      }
      if (chunksHtml.length || truncNotice !== codeState.truncNotice) {
        liveShell.querySelector(".data-empty")?.remove();
        const suffix = chunksHtml.join("") + truncNotice;
        if (suffix) liveShell.insertAdjacentHTML("beforeend", suffix);
      }
    } else {
      app.innerHTML =
        `<div class="code-shell ${wrap ? "wrap-on" : "wrap-off"}${isLarge ? " is-large" : ""}" id="code-shell">` +
          chunksHtml.join("") +
          truncNotice +
        `</div>`;

      document.getElementById("code-shell")?.addEventListener("click", handleCodeClick);
    }

    codeState.truncNotice = truncNotice;
    codeState.hunkDetails = hunkDetails;
    if (codeState.logicalId) {
      lastCodePrefs = {
        logicalId: codeState.logicalId,
        wrap: codeState.wrap,
        folded: new Set(codeState.folded),
        openHunks: new Set(codeState.openHunks),
        hunks: codeState.hunks,
      };
    }
    const nextX = savedX ? Number(savedX) : 0;
    setScrollTop(savedY, nextX);
    const nextShell = document.getElementById("code-shell");
    if (nextShell) {
      nextShell.scrollLeft = nextX;
      nextShell.classList?.toggle?.("scrolled-x", nextX > 1);
    }
    H.syncScrollbars?.();
    emitCodeState();
  };

  const handleCodeClick = (e) => {
    const foldEl = e.target.closest("[data-fold-line]");
    if (foldEl) {
      e.stopPropagation();
      const ln = Number(foldEl.getAttribute("data-fold-line"));
      if (codeState.folded.has(ln)) codeState.folded.delete(ln);
      else codeState.folded.add(ln);
      paintCodeView();
      postSettledSnapshot();
      return;
    }
    const hunkEl = e.target.closest("[data-toggle-hunk]");
    if (hunkEl) {
      e.stopPropagation();
      const hk = hunkEl.getAttribute("data-toggle-hunk");
      if (codeState.openHunks.has(hk)) codeState.openHunks.delete(hk);
      else codeState.openHunks.add(hk);
      paintCodeView(true);
      postSettledSnapshot();
      return;
    }
    const lineEl = e.target.closest("[data-select-line]");
    if (lineEl) {
      lastCodeSelection = "";
      const ln = Number(lineEl.getAttribute("data-select-line"));
      if (e.shiftKey && codeState.selStart != null) {
        codeState.selEnd = ln;
      } else if (codeState.selStart === ln && codeState.selEnd === ln) {
        codeState.selStart = null;
        codeState.selEnd = null;
      } else {
        codeState.selStart = ln;
        codeState.selEnd = ln;
      }
      paintCodeView();
      postSettledSnapshot();
    }
  };

  window.__herdrCodeHunks = (hunks) => {
    if (!codeState) return;
    codeState.hunks = Array.isArray(hunks) ? hunks : [];
    paintCodeView(true);
    postSettledSnapshot();
  };

  window.__herdrM3Command = (cmd, arg) => {
    if (nbState) {
      if (cmd === "notebook.toggleToc") { nbState.toggleToc(typeof arg === "boolean" ? arg : undefined); return true; }
      if (cmd === "notebook.collapseAll") {
        app.querySelectorAll("section.nb-cell-code").forEach((s) => {
          const idx = Number(s.getAttribute("data-cell-idx"));
          s.classList.add("collapsed");
          nbState.collapsed.add(idx);
          const b = s.querySelector(".nb-collapse-btn");
          if (b) { b.setAttribute("aria-expanded", "false"); b.title = "Expand cell"; }
        });
        postSettledSnapshot();
        return true;
      }
      if (cmd === "notebook.expandAll") {
        nbState.collapsed.clear();
        app.querySelectorAll("section.nb-cell-code").forEach((s) => {
          s.classList.remove("collapsed");
          const b = s.querySelector(".nb-collapse-btn");
          if (b) { b.setAttribute("aria-expanded", "true"); b.title = "Collapse cell"; }
        });
        postSettledSnapshot();
        return true;
      }
    }
    if (codeState) {
      if (cmd === "code.toggleWrap") {
        const savedY = H.getScrollTop();
        const shell = document.getElementById("code-shell");
        codeState.wrap = typeof arg === "boolean" ? arg : !codeState.wrap;
        if (lastCodePrefs) lastCodePrefs.wrap = codeState.wrap;
        shell?.classList.toggle("wrap-on", codeState.wrap);
        shell?.classList.toggle("wrap-off", !codeState.wrap);
        if (shell && codeState.wrap) {
          shell.scrollLeft = 0;
          shell.classList?.remove?.("scrolled-x");
        }
        setScrollTop(savedY, codeState.wrap ? 0 : undefined);
        H.syncScrollbars?.();
        emitCodeState();
        postSettledSnapshot();
        return true;
      }
      if (cmd === "code.toggleAllHunks") {
        const keys = codeState.hunks
          .filter((h) => Array.isArray(h.old) && h.old.length > 0)
          .map(hunkKey);
        const allOpen = keys.length > 0 && keys.every((k) => codeState.openHunks.has(k));
        codeState.openHunks = new Set(allOpen ? [] : keys);
        paintCodeView(true);
        postSettledSnapshot();
        return true;
      }
      if (cmd === "code.foldAll") {
        codeState.folded = new Set(codeState.foldRanges.keys());
        paintCodeView();
        postSettledSnapshot();
        return true;
      }
      if (cmd === "code.unfoldAll") {
        codeState.folded.clear();
        paintCodeView();
        postSettledSnapshot();
        return true;
      }
      if (cmd === "code.copySelected") {
        const liveSel = window.getSelection && !window.getSelection().isCollapsed ? window.getSelection().toString() : "";
        const chosenText = liveSel || lastCodeSelection;
        if (chosenText) {
          post({ type: "copy", text: chosenText });
        } else if (codeState.selStart != null && codeState.selEnd != null) {
          const lo = Math.min(codeState.selStart, codeState.selEnd);
          const hi = Math.max(codeState.selStart, codeState.selEnd);
          post({ type: "copy", text: codeState.lines.slice(lo - 1, hi).join("\n") });
        } else {
          post({ type: "copy", text: codeState.lines.join("\n") });
        }
        return true;
      }
    }
    return false;
  };
})();
