import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const web = new URL("../native/HerdrPreviewHost/web/", import.meta.url);
const scripts = ["preview.js", "notebook-code.js", "data-views.js"].map((name) => new vm.Script(
  readFileSync(new URL(name, web), "utf8"), { filename: name },
));

function loadPreview() {
  const listeners = new Map();
  const eventTarget = (target) => ({
    addEventListener(type, fn, options) {
      const key = `${target}:${type}`;
      const prior = listeners.get(key)?.fn;
      listeners.set(key, { fn: prior ? e => { prior(e); fn(e); } : fn, options });
    },
    querySelectorAll: () => [],
    scrollTop: 0,
  });
  const classes = new Set();
  const makeClasses = (classes = new Set()) => ({
    add: (name) => classes.add(name),
    remove: (name) => classes.delete(name),
    toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    contains: (name) => classes.has(name),
  });
  const classList = makeClasses(classes);
  const timers = new Map();
  const frames = [];
  let frameId = 0;
  const posted = [];
  let now = 0;
  let rewrites = 0;
  let html = "";
  let rows = [];

  // Model row and gutter nodes so a full repaint visibly replaces their identities.
  const chunk = { get firstElementChild() { return rows[0]; }, remove() {} };
  const parseRows = (markup) => Array.from(
    markup.matchAll(/<div class="code-row[^"]*" data-line="(\d+)"><span class="([^"]*)"([^>]*)>/g),
    ([, line, className, attrs]) => {
      const toggleHunk = /data-toggle-hunk="([^"]*)"/.exec(attrs)?.[1];
      const bar = {
        className,
        dataset: toggleHunk ? { toggleHunk } : {},
        title: /title="([^"]*)"/.exec(attrs)?.[1],
        removeAttribute(name) {
          if (name === "title") delete this.title;
          if (name === "data-toggle-hunk") delete this.dataset.toggleHunk;
        },
      };
      const details = [];
      const row = {
        dataset: { line },
        firstElementChild: bar,
        parentElement: chunk,
        remove() { rows.splice(rows.indexOf(row), 1); },
        get previousElementSibling() { return details.at(-1); },
        insertAdjacentHTML(position, markup) {
          assert.equal(position, "beforebegin");
          details.push({ markup, matches: () => true, remove: () => details.pop() });
        },
      };
      return row;
    });
  const shell = {
    ...eventTarget("shell"),
    classList: makeClasses(),
    querySelector: () => null,
    querySelectorAll(selector) { return selector === ".code-row" ? rows : []; },
    insertAdjacentHTML(position, markup) {
      assert.equal(position, "beforeend");
      rows.push(...parseRows(markup));
    },
  };
  let layout;
  const app = {
    scrollTop: 0,
    appendChild() {},
    querySelectorAll: () => [],
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      rewrites++;
      rows = parseRows(value);
      shell.scrollLeft = shell.scrollTop = 0;
      shell.classList.toggle("wrap-off", value.includes("code-shell wrap-off"));
      shell.classList.toggle("wrap-on", value.includes("code-shell wrap-on"));
      layout = { classList: makeClasses() };
      layout.classList.toggle("toc-open", value.includes("nb-layout toc-open"));
    },
    querySelector: (selector) => selector === "#code-shell" && html.includes('id="code-shell"') ? shell : null,
  };
  const lightboxClasses = new Set(["hidden"]);
  const controls = Object.fromEntries(["lightbox-close", "lightbox-title", "lightbox-title-pill", "lightbox-stage"]
    .map(id => [id, { ...eventTarget(id), classList: makeClasses(), isConnected: true,
      focus() { document.activeElement = this; }, appendChild(child) { this.lastChild = child; } }]));
  const lightbox = {
    ...eventTarget("lightbox"),
    setAttribute(key, value) { this[key] = value; },
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 14, left: 16, bottom: 46, right: 784 }) }),
    classList: {
      add: (name) => lightboxClasses.add(name),
      remove: (name) => lightboxClasses.delete(name),
      contains: (name) => lightboxClasses.has(name),
    },
  };
  const makeRail = () => {
    const railCls = new Set();
    const evs = {};
    const thumb = { style: {}, classList: makeClasses() };
    return {
      firstElementChild: thumb,
      style: {},
      classList: makeClasses(railCls),
      addEventListener(type, fn) { evs[type] = fn; },
      setPointerCapture() {},
      releasePointerCapture() {},
      events: evs,
      thumb,
    };
  };
  const sbV = makeRail();
  const sbH = makeRail();
  const document = {
    ...eventTarget("document"),
    scrollingElement: { scrollTop: 0, scrollLeft: 0, scrollHeight: 0, clientHeight: 600, clientWidth: 800 },
    documentElement: { style: {}, classList, scrollTop: 0, scrollLeft: 0 },
    body: { classList, scrollTop: 0, scrollLeft: 0 },
    createElement: tag => ({ ...eventTarget(tag), tagName: tag, classList, style: {}, append() {}, appendChild() {}, setAttribute() {}, removeAttribute() {} }),
    getElementById(id) {
      if (id === "app") return app;
      if (id === "code-shell") return app.querySelector("#code-shell");
      if (id === "nb-layout") return layout;
      if (id === "lightbox") return lightbox;
      if (controls[id]) return controls[id];
      if (id === "herdr-sb-v") return sbV;
      if (id === "herdr-sb-h") return sbH;
      return eventTarget(id);
    },
  };
  const window = {
    ...eventTarget("window"),
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
    scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
    requestAnimationFrame(fn) {
      const id = ++frameId;
      frames.push(Object.assign(() => fn(), { id }));
      return id;
    },
    cancelAnimationFrame(id) {
      const index = frames.findIndex(fn => fn.id === id);
      if (index >= 0) frames.splice(index, 1);
    },
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(target) { if (target === app) listeners.set("app:resize", this); }
    },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(target, options) {
        if (target === document.body && options.attributes && options.attributeFilter.includes("class"))
          listeners.set("body:class", this);
      }
    },
    webkit: { messageHandlers: { herdr: { postMessage: (message) => posted.push(message) } } },
  };
  const context = vm.createContext({
    document, window, btoa,
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) {
      const id = Symbol();
      timers.set(id, { fn, delay, at: now + delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  for (const script of scripts) script.runInContext(context);
  const advanceTo = ms => {
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > ms) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = ms;
  };
  const holds = () => posted.filter(m => m.type === "snapshotDirty").map(m => m.delayMs);
  return { context, makeClasses, window, document, app, shell, sbV, sbH, lightbox, listeners, classes, timers, frames, posted,
    holds, advanceTo, setNow: ms => { now = ms; }, rewrites: () => rewrites };
}

function renderTable(markdown) {
  const { window } = loadPreview();
  const html = window.__herdrShared.renderMarkdownToHtml(markdown, {
    baseDir: "/repo", logicalBaseDir: "/repo", docVersion: "1",
  });
  const [tsv, raw] = Array.from(html.matchAll(/data-copy-b64="([^"]*)"/g),
    ([, value]) => Buffer.from(value, "base64").toString("utf8"));
  const body = /<tbody>(.*?)<\/tbody>/s.exec(html)[1];
  const rows = Array.from(body.matchAll(/<tr>(.*?)<\/tr>/gs),
    ([, row]) => Array.from(row.matchAll(/<td[^>]*>(.*?)<\/td>/gs), ([, cell]) => cell));
  return { rows, tsv: tsv.split("\n").map((line) => line.split("\t")), raw };
}

test("README package table keeps the full Echo description and copy data", () => {
  const markdown = [
    "| Package | Features |", "| --- | --- |", "| Files | Search |", "| Git | Staging |", "| Tabs | Rename |",
    "| [Echo](./) | `[ + | ◧ ◨ | ⚙ ]` toolbar pill, polished Files context menu, instant hover scrollbars, and deep scroll/folder optimizations |",
    "| Menu | Commands |", "| Toast | Alerts |",
  ].join("\n");
  const { rows, tsv, raw } = renderTable(markdown);
  const trailing = "toolbar pill, polished Files context menu, instant hover scrollbars, and deep scroll/folder optimizations";
  assert.deepEqual(rows.map((r) => r.length), Array(6).fill(2));
  assert.match(rows[3][0], />Echo<\/a>/);
  assert.ok(rows[3][1].endsWith(`<code class="inline-code">[ + | ◧ ◨ | ⚙ ]</code> ${trailing}`));
  assert.deepEqual(tsv.map((r) => r.length), Array(7).fill(2));
  assert.ok(tsv[4][1].endsWith("`[ + | ◧ ◨ | ⚙ ]` " + trailing));
  assert.equal(raw, markdown);
});

test("table spans match whole backtick runs and TSV normalizes the same rows as the display", () => {
  const markdown = [
    "| A | B |", "| --- | --- |",
    "| ``a ` | b`` | x\\|y |",
    "| `a \\| b | c` | tail |",
    "| stray `` | still a column |",
    "| ``unmatched | one `x | y` |",
    "| only |",
    "| wide | middle | extra |",
    "| tabs | an\tinternal tab |",
    "| trailing | unwrapped escaped \\|",
  ].join("\n");
  const { rows, tsv, raw } = renderTable(markdown);
  assert.deepEqual(rows, [
    ['<code class="inline-code">a ` | b</code>', "x|y"],
    ['<code class="inline-code">a | b | c</code>', "tail"],
    ["stray ``", "still a column"],
    ["``unmatched", 'one <code class="inline-code">x | y</code>'],
    ["only", ""],
    ["wide", "middle | extra"],
    ["tabs", "an internal tab"],
    ["trailing", "unwrapped escaped |"],
  ]);
  assert.deepEqual(tsv, [
    ["A", "B"], ["``a ` | b``", "x|y"], ["`a | b | c`", "tail"],
    ["stray ``", "still a column"], ["``unmatched", "one `x | y`"],
    ["only", ""], ["wide", "middle | extra"], ["tabs", "an internal tab"], ["trailing", "unwrapped escaped |"],
  ]);
  assert.equal(raw, markdown);
});

test("table and inline code parsing honor odd and even backtick escapes", () => {
  const slash = "\\";
  const cases = [
    ["\\`literal | tail`", "`literal", "tail`", "`literal"],
    [slash.repeat(3) + "`literal | tail`", slash + "`literal", "tail`", slash + "`literal"],
    [slash.repeat(2) + "`a | b` | tail", slash + '<code class="inline-code">a | b</code>', "tail", slash + "`a | b`"],
    ["\\``a | b` | tail", '`<code class="inline-code">a | b</code>', "tail", "``a | b`"],
    ["`a\\` | b\\\\|c", '<code class="inline-code">a\\</code>', "b\\|c", "`a\\`"],
    ["\\*plain* \\& | tail", "*plain* &amp;", "tail", "*plain* &"],
  ];
  const header = "| A | B |\n| --- | --- |\n";
  for (const [row, first, second, tsvFirst] of cases) {
    const markdown = header + `| ${row} |`;
    const actual = renderTable(markdown);
    assert.deepEqual(actual.rows, [[first, second]], row);
    assert.deepEqual(actual.tsv, [["A", "B"], [tsvFirst, second]], row);
    assert.equal(actual.raw, markdown);
  }
  const { window } = loadPreview();
  assert.equal(window.__herdrShared.renderMarkdownToHtml("\\`literal and tail`", { baseDir: "/repo" }),
    "<p>`literal and tail`</p>");

  const large = "`a | b` ".repeat(6250);
  assert.equal(large.length, 50_000);
  const start = performance.now();
  assert.deepEqual(renderTable(header + `| ${large}| tail |`).tsv[1], [large.trim(), "tail"]);
  assert.ok(performance.now() - start < 1000, "50 KB of code-delimited pipes should render promptly");
});

test("Markdown keeps underscores in identifiers literal and emphasizes standalone words", () => {
  const { window } = loadPreview();
  const render = (markdown) => window.__herdrShared.renderMarkdownToHtml(markdown, { baseDir: "/repo" });
  for (const text of [
    "window.__xssFired = 1; window.__xssFired = 2", "foo_bar_baz", "foo__init__bar",
    "foo__init__", "__init__2", "foo_bar_", "_bar_2", "__ spaced __ and _ spaced _",
  ]) {
    assert.equal(render(text), "<p>" + text + "</p>");
  }
  assert.equal(render("hello __bold__ and _italic_"), "<p>hello <strong>bold</strong> and <em>italic</em></p>");
  assert.equal(render("(__bold__), _italic_!"), "<p>(<strong>bold</strong>), <em>italic</em>!</p>");
});

test("Markdown carousels render local pictures, defer other slides and keep captions searchable", () => {
  const { window } = loadPreview();
  const render = body => window.__herdrShared.renderMarkdownToHtml(
    "````Carousel\r\n" + body + "\r\n````", { baseDir: "/repo", docVersion: "v 2" });
  const html = render('![Demo <one>](demo.gif)\r\n<!-- slide -->\r\n![A & B](</repo/my pic.png>)');
  assert.match(html, /Slide 1 of 2/);
  assert.match(html, /aria-label="Previous slide"/);
  assert.match(html, /aria-label="Next slide"/);
  assert.match(html, /src="herdr-preview:\/\/file\/repo\/demo.gif\?v=v%202"/);
  assert.equal((html.match(/<img src=/g) || []).length, 1);
  assert.match(html, /data-src="herdr-preview:\/\/file\/repo\/my%20pic.png\?v=v%202"/);
  assert.match(html, />Demo &lt;one&gt;<\/span>/);
  assert.match(html, />A &amp; B<\/span>/);
  assert.doesNotMatch(render("![](solo.png)"), /Previous slide|Next slide|code-card-head.*Copy/);
  assert.match(render(Array(16).fill("![](a.png)").join("\n<!--slide-->\n")), /Slide 1 of 16/);
});

test("invalid or unclosed carousel fences stay literal without partial image loads", () => {
  const { window } = loadPreview();
  const render = text => window.__herdrShared.renderMarkdownToHtml(text, { baseDir: "/repo" });
  const first = "~~~carousel\n![one](ok.png)\n";
  for (const text of [first, ...["", "plain", "![two](bad.txt)", "![two](https://example.com/a.png)",
    "![two](//server/a.png)", "![two](file://server/a.png)", "![two](%2F%2Fserver/a.png)",
    "![two](a%00.png)", "![two](a.png) ![three](b.png)", "![two](a.png)\ncaption",
    Array(16).fill("![](a.png)").join("\n<!-- slide -->\n"),
  ].map(tail => first + "<!-- slide -->\n" + tail + "\n~~~")]) {
    const html = render(text);
    assert.match(html, /class="code-card"/);
    assert.doesNotMatch(html, /<img |md-carousel/);
  }
});

test("carousel navigation wraps, updates the lightbox target and leaves other captions hidden", () => {
  const { click, posted } = mediaPreview();
  const slides = ["one", "two", "three"].map((textContent, i) => ({
    textContent, hidden: i !== 0, dataset: { src: "herdr-preview://file/" + textContent + ".gif" },
  }));
  const img = {}, counter = {};
  const gallery = { querySelectorAll: () => slides, querySelector: sel => sel === "img" ? img : counter };
  const step = delta => click({ ".md-carousel button[data-step]": {
    dataset: { step: String(delta) }, closest: () => gallery,
  } });
  step(-1);
  assert.equal(counter.textContent, "Slide 3 of 3");
  assert.deepEqual(slides.map(s => s.hidden), [true, true, false]);
  click({ "button.slide-zoom": { querySelector: () => img } });
  assert.equal(posted.at(-1).src, slides[2].dataset.src);
  assert.equal(posted.at(-1).title, "three");
  step(1);
  assert.equal(counter.textContent, "Slide 1 of 3");
  assert.equal(img.src, slides[0].dataset.src);
});

test("Markdown links and images decode escaped destination and title punctuation", () => {
  const { window } = loadPreview();
  const render = (markdown) => window.__herdrShared.renderMarkdownToHtml(markdown, { baseDir: "/repo" });
  const guide = String.raw`[Guide](docs/guide.md "Use \* to select")`;
  const guideHtml = '<a href="#" data-file="/repo/docs/guide.md" title="Use * to select">Guide</a>';
  assert.equal(render(guide), `<p>${guideHtml}</p>`);
  assert.deepEqual(renderTable(`| Link | Other |\n| --- | --- |\n| ${guide} | tail |`).rows, [[guideHtml, "tail"]]);
  assert.equal(render(String.raw`[File](docs/my\-file.md)`),
    '<p><a href="#" data-file="/repo/docs/my-file.md">File</a></p>');
  assert.equal(render(String.raw`[File](docs/my\)file.md "\"Quote\"")`),
    '<p><a href="#" data-file="/repo/docs/my)file.md" title="&quot;Quote&quot;">File</a></p>');
  const image = String.raw`![Pic](docs/my\-img.png "Alt \* text")`;
  assert.match(render(`See ${image}`), /<img class="md-inline-img" src="herdr-preview:\/\/file\/repo\/docs\/my-img.png" alt="Pic" title="Alt \* text"/);
  assert.match(render(image), /src="herdr-preview:\/\/file\/repo\/docs\/my-img.png".*<figcaption>Alt \* text<\/figcaption>/);
});

test("Markdown checks decoded link schemes and escapes decoded attributes", () => {
  const { window } = loadPreview();
  const render = (markdown) => window.__herdrShared.renderMarkdownToHtml(markdown, { baseDir: "/repo" });
  for (const href of [String.raw`java\script:example`, String.raw`javascript\:example`]) {
    assert.equal(render(`[Blocked](${href})`), "<p>Blocked</p>");
    assert.doesNotMatch(render(`![Blocked](${href})`), /<img\b/);
  }
  assert.equal(render(String.raw`[Docs](https\://example.test/q\" "Use \"quotes\"")`),
    '<p><a href="https://example.test/q&quot;" data-external="https://example.test/q&quot;" title="Use &quot;quotes&quot;">Docs</a></p>');
});

// Exact first 31 lines of drafts/hig-v2-perf-showcase/preview.html from the video audit.
const showcase = `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Echo — Performance Optimization Showcase (Waves 1–3)</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0e16;
      --card: #131722;
      --card-2: #0f131d;
      --border: rgba(255, 255, 255, 0.09);
      --fg: #eef1f8;
      --muted: #9da6ba;
      --green: #3ed690;
      --green-soft: rgba(62, 214, 144, 0.14);
      --blue: #6aa8f6;
      --blue-soft: rgba(106, 168, 246, 0.15);
      --cyan: #4ccee2;
      --cyan-soft: rgba(76, 206, 226, 0.14);
      --violet: #b28cfa;
      --violet-soft: rgba(178, 140, 250, 0.14);
      --amber: #f4b856;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 34px 24px 80px;
      background:
        radial-gradient(circle at 14% 0%, rgba(56, 98, 178, 0.22) 0%, transparent 46%),
`.slice(1, -1);

test("preview.html highlights its tags and embedded CSS while keeping title text neutral", () => {
  const { window } = loadPreview();
  const { highlightCode, highlightCodeLines } = window.__herdrShared;
  const lines = showcase.split("\n");
  const html = highlightCodeLines(lines, "html");
  assert.equal(lines.length, 31);
  assert.equal(highlightCode(showcase, "html"), html.join("\n"));
  assert.match(html[0], /&lt;<span class="tok-kw">!doctype<\/span> <span class="tok-kw">html<\/span>&gt;/);
  assert.match(html[1], /tok-kw">html<\/span> <span class="tok-attr">lang<\/span>=<span class="tok-str">&quot;en&quot;<\/span>/);
  assert.match(html[3], /tok-attr">charset<\/span>=<span class="tok-str">&quot;utf-8&quot;<\/span>/);
  assert.match(html[4], /tok-attr">name<\/span>.*tok-attr">content<\/span>/);
  assert.match(html[5], /&gt;Echo — Performance Optimization Showcase \(Waves 1–3\)&lt;\//);
  assert.doesNotMatch(html[5], /tok-(?:type|num)/);
  for (const [index, color] of [[9, "#0b0e16"], [10, "#131722"], [11, "#0f131d"],
    [13, "#eef1f8"], [14, "#9da6ba"], [15, "#3ed690"]]) {
    assert.ok(html[index].includes(`<span class="tok-hex">${color}</span>;`));
  }
  assert.doesNotMatch(html.slice(9, 16).join("\n"), /tok-com/);
  assert.match(html[11], /--card-2:/);
  assert.doesNotMatch(html[11], /tok-num/);
  assert.match(html[12], /tok-fn">rgba<\/span>\(.*tok-num">0\.09<\/span>/);
  assert.match(html[28], /tok-num">34px<\/span> <span class="tok-num">24px<\/span>/);
  assert.match(html[30], /tok-fn">radial-gradient<\/span>\(.*tok-num">14%<\/span>.*tok-num">46%<\/span>/);
});

test("code viewer carries markup, style and script state across rows and escapes source", () => {
  const { window, app } = loadPreview();
  const source = [
    "<!-- Multi-line", "Body --> <STYLE media=", '"screen">',
    "/* CSS", "comment */ @media screen {", '  #panel { color: #fff; content: "<&>"; }', "}",
    "</STYLE><script>", "/* JS", "comment */ const n = 1;", "alert(n)</script>",
    "<div>English 123 & #plain</div>",
  ].join("\n");
  const { highlightCode, renderMarkdownToHtml } = window.__herdrShared;
  const expected = highlightCode(source, "html").split("\n");
  window.__herdrRenderCode({ filePath: "/repo/sample.html", text: source }, false, 0);
  const rows = Array.from(app.innerHTML.matchAll(/<span class="code-text">(.*?)<\/span><\/div>/g),
    ([, line]) => line);
  assert.deepEqual(rows, expected);
  assert.match(rows[1], /tok-com">Body --&gt;<\/span>.*tok-kw">STYLE<\/span>.*tok-attr">media<\/span>/);
  assert.match(rows[2], /tok-str">&quot;screen&quot;<\/span>/);
  assert.match(rows[4], /tok-com">comment \*\/<\/span>.*tok-kw">@media<\/span>/);
  assert.match(rows[5], /#panel \{ color: <span class="tok-hex">#fff<\/span>;.*&quot;&lt;&amp;&gt;&quot;/);
  assert.match(rows[9], /tok-com">comment \*\/<\/span>.*tok-kw">const<\/span>.*tok-num">1<\/span>/);
  assert.match(rows[11], /&gt;English 123 &amp; #plain&lt;\//);
  for (const lang of ["html", "htm", "xml", "svg"]) {
    const unsafeSource = "<script>alert(1)</script>";
    const highlighted = highlightCode(unsafeSource, lang);
    assert.doesNotMatch(highlighted, /<\/?script/i);
    assert.equal(highlighted.replace(/<\/?span[^>]*>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">"), unsafeSource);
  }
  const fenced = renderMarkdownToHtml("```html\n" + source + "\n```", { baseDir: "/repo" });
  assert.ok(fenced.includes(highlightCode(source, "html")));
});

test("standalone stylesheet modes recognize hex colors, identifiers, functions and units", () => {
  const { window, app } = loadPreview();
  const source = '/* opener\ncloser */ @keyframes foo { to { --card-2: #3ed690ff;\n color: #fff; padding: 0 -2.5rem; font-family: "A&B"; } }';
  for (const ext of ["css", "scss", "less"]) {
    window.__herdrRenderCode({ filePath: "/repo/style." + ext, text: source }, false, 0);
    const html = app.innerHTML;
    assert.match(html, /tok-com">\/\* opener<\/span>/);
    assert.match(html, /tok-com">closer \*\/<\/span> <span class="tok-kw">@keyframes<\/span>/);
    assert.match(html, /--card-2: <span class="tok-hex">#3ed690ff<\/span>;/);
    assert.match(html, /tok-hex">#fff<\/span>;/);
    assert.match(html, /tok-num">0<\/span> <span class="tok-num">-2\.5rem<\/span>/);
    assert.match(html, /tok-str">&quot;A&amp;B&quot;<\/span>/);
  }
});

test("SCSS viewer highlights Sass comments and only styles hex colors in declaration values", () => {
  const { window, app, posted } = loadPreview();
  const source = [
    "#abc { color: #abc; }",
    "// A Sass comment #eee",
    "#def {",
    "  --bg: #0b0e16;",
    "  a:hover",
    "    #aaa, &:has(#bad) {",
    "    border: 1px solid #cafe;",
    "    background: linear-gradient(#111,",
    "      #222);",
    "  }",
    "  #bbb { color: #ccc }",
    "}",
    "#ddd { color: #eee; }",
  ].join("\n");
  window.__herdrRender({ kind: "code", filePath: "/repo/sample.scss", text: source });
  assert.equal(posted.findLast((m) => m.type === "docState").language, "scss");
  assert.match(app.innerHTML, /tok-com">\/\/ A Sass comment #eee<\/span>/);
  assert.deepEqual(Array.from(app.innerHTML.matchAll(/tok-hex">([^<]+)/g), (m) => m[1]),
    ["#abc", "#0b0e16", "#cafe", "#111", "#222", "#ccc", "#eee"]);
  assert.match(app.innerHTML, /#abc \{ color: <span class="tok-hex">#abc<\/span>/);
  assert.equal(window.__herdrShared.highlightCode("#abc { color: #abc; }", "css"),
    '#abc { color: <span class="tok-hex">#abc</span>; }');
});

test("CSS highlights colors in @supports declaration tests and leaves ID selectors plain", () => {
  const { window } = loadPreview();
  const { highlightCode } = window.__herdrShared;
  const cases = [
    ["@supports (color: #abc) { .x { color: #def; } }", ["#abc", "#def"]],
    ["@supports not (color: #abc) { .x { color: #def; } }", ["#abc", "#def"]],
    ["@supports ((color: #abc) and\n (background: #123456)) { #aaa { color: #def; } }",
      ["#abc", "#123456", "#def"]],
    ["@supports selector(a:hover #abc) { .x { color: #def; } }", ["#def"]],
    ["#abc { color: #def; }", ["#def"]],
    [".x { &:hover #abc { color: #def; } }", ["#def"]],
  ];
  for (const [source, colors] of cases) {
    const html = highlightCode(source, "css");
    assert.deepEqual(Array.from(html.matchAll(/tok-hex">([^<]+)/g), (m) => m[1]), colors, source);
  }
});

test("HTML title and XML CDATA keep markup-like text escaped without highlighting", () => {
  const { window } = loadPreview();
  const { highlightCode } = window.__herdrShared;
  const tag = (name) => `<span class="tok-kw">${name}</span>`;
  assert.equal(highlightCode("<title>Text <em> and 3</title>", "html"),
    `&lt;${tag("title")}&gt;Text &lt;em&gt; and 3&lt;/${tag("title")}&gt;`);
  assert.equal(highlightCode('<TITLE>Text & <em>\nmore "4" </titlecase>\n</TiTlE><p>after</p>', "html"),
    `&lt;${tag("TITLE")}&gt;Text &amp; &lt;em&gt;\nmore &quot;4&quot; &lt;/titlecase&gt;\n&lt;/${tag("TiTlE")}&gt;&lt;${tag("p")}&gt;after&lt;/${tag("p")}&gt;`);
  assert.equal(highlightCode("<root><![CDATA[<p>example</p>]]></root>", "xml"),
    `&lt;${tag("root")}&gt;&lt;![CDATA[&lt;p&gt;example&lt;/p&gt;]]&gt;&lt;/${tag("root")}&gt;`);
  assert.equal(highlightCode('<root><![CDATA[<p>\n& "3"</p>\n]]><b/></root>', "xml"),
    `&lt;${tag("root")}&gt;&lt;![CDATA[&lt;p&gt;\n&amp; &quot;3&quot;&lt;/p&gt;\n]]&gt;&lt;${tag("b")}/&gt;&lt;/${tag("root")}&gt;`);
});

test("hash comments are limited to comment languages and applicable first-line shebangs", () => {
  const { window } = loadPreview();
  const { highlightCode } = window.__herdrShared;
  for (const lang of "py python sh bash zsh shell yaml yml toml rb ruby r perl pl dockerfile makefile mk ini conf cfg env gitignore cmake nim elixir ex exs ps1 powershell coffee graphql gql".split(" ")) {
    assert.match(highlightCode("value # comment", lang), /tok-com"># comment<\/span>/, lang);
  }
  for (const lang of "html htm xml svg css scss less js jsx ts tsx c cpp h hpp java swift rs rust go kt cs php unknown".split(" ")) {
    assert.doesNotMatch(highlightCode('#include "#literal"\n# comment', lang), /tok-com/, lang);
  }
  assert.equal(highlightCode("#!/usr/bin/env node\n#!/second", "js"),
    '<span class="tok-com">#!/usr/bin/env node</span>\n#!/second');
});

test("async Git updates position contiguous gutters and keep the same rows and bars", () => {
  const { window, shell, posted, rewrites } = loadPreview();
  const payload = { filePath: "/repo/a.js", text: "1\n2\n3\n4\n5\n6\n7\n8\n9" };
  const hunks = [
    { line: 1, count: 2, kind: "added", oldStart: 0, old: [] },
    { line: 3, count: 1, kind: "added", oldStart: 0, old: [] },
    { line: 4, count: 1, kind: "modified", oldStart: 1, old: ["old"] },
    { line: 5, count: 2, kind: "modified", oldStart: 2, old: ["old 2"] },
    { line: 5, count: 0, kind: "deleted", oldStart: 8, old: ["hidden by overlap"] },
    { line: 7, count: 0, kind: "deleted", oldStart: 10, old: ["gone"] },
  ];
  window.__herdrRenderCode(payload, false, 0);
  const originalRows = shell.querySelectorAll(".code-row").slice();
  const originalBars = originalRows.map((row) => row.firstElementChild);
  shell.scrollTop = 180;
  window.__herdrCodeHunks(hunks);
  const positions = [
    "hunk-added hunk-start", "hunk-added hunk-mid", "hunk-added hunk-end",
    "hunk-modified hunk-start clickable", "hunk-modified hunk-mid clickable", "hunk-modified hunk-end",
    "", "hunk-deleted hunk-single clickable", "",
  ].map((position) => position ? "code-hunk-bar " + position : "code-hunk-bar");
  assert.deepEqual(originalBars.map((bar) => bar.className), positions);
  assert.equal(originalBars[3].dataset.toggleHunk, "4:1:modified");
  assert.equal(originalBars[7].dataset.toggleHunk, "7:10:deleted");
  assert.match(originalRows[5].previousElementSibling.markup, /deleted line \(show\)/);
  assert.match(originalRows[7].previousElementSibling.markup, /deleted line \(show\)/);
  assert.equal(posted.findLast((m) => m.type === "docState").hunkCount, hunks.length);
  assert.equal(shell.scrollTop, 180);

  window.__herdrCodeHunks([]);
  assert.equal(rewrites(), 1);
  shell.querySelectorAll(".code-row").forEach((row, i) => {
    assert.equal(row, originalRows[i]);
    assert.equal(row.firstElementChild, originalBars[i]);
    assert.equal(row.firstElementChild.className, "code-hunk-bar");
    assert.equal(row.firstElementChild.title, undefined);
    assert.equal(row.firstElementChild.dataset.toggleHunk, undefined);
    assert.equal(row.previousElementSibling, undefined);
  });
  window.__herdrRenderCode({ ...payload, hunks }, true, 180);
  assert.deepEqual(shell.querySelectorAll(".code-row").map((row) => row.firstElementChild.className), positions);
});

test("expanded Git details at the source-row limit preserve existing rows when cleared", () => {
  const { window, shell, listeners, posted, rewrites } = loadPreview();
  const payload = {
    kind: "code", filePath: "/repo/large.js", docGen: 1,
    text: Array.from({ length: 20_000 }, (_, i) => `const row${i + 1} = ${i};`).join("\n"),
    hunks: [{ line: 1, count: 1, kind: "modified", oldStart: 1, old: ["const old = 0;"] }],
  };
  const rows = () => shell.querySelectorAll(".code-row");
  window.__herdrRender(payload);
  const [first, second] = rows();
  listeners.get("shell:click").fn({
    target: { closest: (selector) => selector === "[data-toggle-hunk]"
      ? { getAttribute: () => first.firstElementChild.dataset.toggleHunk }
      : null },
    stopPropagation() {},
  });
  assert.equal(rows().length, 20_000);
  assert.match(first.previousElementSibling.markup, /code-old-row.*const old = 0;/);
  assert.equal(posted.findLast((m) => m.type === "docState").truncated, false);

  window.__herdrCodeHunks([]);
  assert.equal(rows().length, 20_000);
  assert.equal(rows()[0], first);
  assert.equal(rows()[1], second);
  assert.equal(first.previousElementSibling, undefined);
  assert.equal(first.firstElementChild.className, "code-hunk-bar");
  assert.equal(rewrites(), 1);

  // Simulate different live row counts and verify only the mismatching suffix is replaced.
  rows().pop();
  window.__herdrCodeHunks([]);
  assert.equal(rows().length, 20_000);
  const last = rows().at(-1);
  assert.equal(last.dataset.line, "20000");
  rows().push({ ...last, dataset: { line: "20001" }, remove() { rows().pop(); } });
  window.__herdrCodeHunks([]);
  assert.equal(rows().length, 20_000);
  assert.equal(rows().at(-1), last);
  assert.equal(rows()[0], first);
  assert.equal(rows()[1], second);
  assert.equal(rewrites(), 1);
});

test("scrollbar hooks reveal nested scrolls and viewport edge hover, then clear them", () => {
  const { listeners, classes, timers } = loadPreview();
  const scroll = listeners.get("document:scroll");
  assert.equal(scroll.options.capture, true);
  assert.equal(scroll.options.passive, true);
  scroll.fn({ target: { className: "table-scroll" } });
  assert.ok(classes.has("herdr-scrolling"));
  const [first] = Array.from(timers).find(([, timer]) => timer.delay === 850);
  scroll.fn({ target: { className: "grid-body" } });
  const fadeTimers = Array.from(timers.values()).filter((timer) => timer.delay === 850);
  assert.equal(fadeTimers.length, 1);
  assert.ok(!timers.has(first));
  fadeTimers[0].fn();
  assert.ok(!classes.has("herdr-scrolling"));

  const move = listeners.get("window:pointermove");
  assert.equal(move.options.passive, true);
  move.fn({ clientX: 780, clientY: 100 });
  assert.ok(classes.has("herdr-sb-hover"));
  move.fn({ clientX: 779, clientY: 579 });
  assert.ok(!classes.has("herdr-sb-hover"));
  for (const event of ["document:pointerleave", "document:mouseleave", "window:blur"]) {
    move.fn({ clientX: 300, clientY: 580 });
    assert.ok(classes.has("herdr-sb-hover"));
    listeners.get(event).fn();
    assert.ok(!classes.has("herdr-sb-hover"));
  }
});

test("switching from scrolled Markdown resets all scroll owners while a refresh preserves the viewport", () => {
  const { window, document, app, classes, listeners, posted } = loadPreview();
  const owners = [document.scrollingElement, document.documentElement, document.body, app];
  const scroll = y => {
    window.scrollY = y;
    for (const owner of owners) owner.scrollTop = y;
    listeners.get("document:scroll").fn();
  };
  const offsets = () => [window.scrollY, ...owners.map(owner => owner.scrollTop)];
  const readme = { kind: "markdown", filePath: "/README.md", text: "# Hello" };
  let docGen = 0;
  for (const next of [
    { kind: "code", filePath: "/NOTICE", text: "Notice" },
    { kind: "code", filePath: "/preview.html", text: "<p>Preview</p>" },
    { kind: "markdown", filePath: "/other.md", text: "# Other" },
    { kind: "notebook", filePath: "/a.ipynb", text: '{"nbformat":4,"cells":[]}' },
    { kind: "table", filePath: "/a.csv", text: "key,value\na,1" },
    { kind: "tree", filePath: "/a.json", text: '{"ok":true}' },
    { kind: "archive", filePath: "/a.zip", richData: { entries: [] } },
    { kind: "image", filePath: "/a.png" },
    { kind: "code", filePath: "/loading", loading: true },
    { kind: "code", filePath: "/error", error: "Unreadable" },
  ]) {
    window.__herdrRender({ ...readme, docGen: ++docGen });
    scroll(330);
    assert.ok(classes.has("scrolled"));
    window.__herdrRender({ ...next, docGen: ++docGen });
    assert.deepEqual(offsets(), [0, 0, 0, 0, 0], next.filePath);
    assert.ok(!classes.has("scrolled"));
    if (["code", "markdown", "notebook"].includes(next.kind) && !next.loading && !next.error) {
      const owner = document.getElementById("code-shell") || document.body;
      owner.scrollTop = 173;
      listeners.get("document:scroll").fn();
      assert.ok(classes.has("scrolled"));
      window.__herdrRender({ ...next, docGen: ++docGen });
      if (next.kind === "code") assert.equal(document.getElementById("code-shell").scrollTop, 173);
      else assert.deepEqual(offsets(), [173, 173, 173, 173, 173], next.filePath);
      if (next.kind === "markdown") assert.equal(posted.at(-1).scrollY, 173);
    }
  }
  scroll(330);
  window.__herdrClearForSwitch(++docGen);
  assert.deepEqual(offsets(), [0, 0, 0, 0, 0]);
});

test("structured renderers independently clear scroll on switches and leave same-file scroll alone", () => {
  const { window, document, app } = loadPreview();
  const { getScrollTop, setScrollTop } = window.__herdrShared;
  for (const render of [window.__herdrRenderTable, window.__herdrRenderTree, window.__herdrRenderArchive]) {
    const pending = { filePath: "/data", loading: true };
    setScrollTop(330);
    render(pending, true);
    assert.equal(getScrollTop(), 330);
    render(pending, false);
    assert.equal(getScrollTop(), 0);
  }
  for (const owner of [app, document.body, document.documentElement, document.scrollingElement]) {
    owner.scrollTop = 42;
    assert.equal(getScrollTop(), 42);
    setScrollTop(-1);
    assert.equal(getScrollTop(), 0);
  }
});

test("the one-frame WebKit reset ignores stale renders and respects immediate wheel, pointer and key scrolling", () => {
  const { window, document, frames, listeners } = loadPreview();
  let docGen = 0;
  for (const [kind, filePath, event] of [["markdown", "/a.md", "wheel"], ["code", "/NOTICE", "pointerdown"], ["notebook", "/a.ipynb", "keydown"]]) {
    const render = (gen = ++docGen) => window.__herdrRender({ kind, filePath, logicalId: String(gen), docGen: gen, text: '{"nbformat":4,"cells":[]}' });
    render();
    assert.equal(frames.length, 1);
    const owner = document.getElementById("code-shell") || document.body;
    owner.scrollTop = 330;
    listeners.get("document:scroll").fn();
    frames.shift()();
    assert.equal(owner.scrollTop, 0, kind);
    render();
    listeners.get("window:" + event).fn({ key: "PageDown" });
    owner.scrollTop = 84;
    frames.shift()();
    assert.equal(owner.scrollTop, 84, event);
    render();
    const stale = frames.shift();
    render(docGen);
    owner.scrollTop = 42;
    stale();
    assert.equal(owner.scrollTop, 42, "a same-generation refresh invalidates the old reset");
    assert.equal(frames.length, 0);
  }
});

test("captured scrolls send throttled leading and debounced trailing snapshot updates", () => {
  const { window, listeners, timers, posted, setNow } = loadPreview();
  window.__herdrRender({ kind: "code", filePath: "/repo/a.js", docGen: 1, text: "let a = 1;" });
  const scroll = listeners.get("document:scroll").fn;
  const dirty = () => posted.filter((message) => message.type === "snapshotDirty");
  const idle = () => Array.from(timers).filter(([, timer]) => timer.delay === 160);

  scroll({ target: { className: "table-scroll" } });
  assert.deepEqual(dirty().map(m => m.delayMs), [420]);
  assert.equal(idle().length, 1);
  const [[first]] = idle();
  for (const ms of [100, 200, 300, 399]) {
    setNow(ms);
    scroll();
    assert.equal(dirty().length, 1);
  }
  assert.ok(!timers.has(first));
  setNow(400);
  scroll();
  assert.deepEqual(dirty().map(m => m.delayMs), [420, 420]);
  assert.equal(idle().length, 1);
  const [[trailing, timer]] = idle();
  setNow(560);
  timers.delete(trailing);
  timer.fn();
  assert.deepEqual(dirty().map(m => m.delayMs), [420, 420, undefined]);
  scroll();
  assert.deepEqual(dirty().map(m => m.delayMs), [420, 420, undefined, 420], "a new gesture marks dirty immediately");
  assert.ok(dirty().every((message) => message.docGen === 1));
});

test("sparse scrolls renew at 400 ms without an event and settle once after 160 ms idle", () => {
  for (const last of [399, 450]) {
    const { advanceTo, scroll, render, holds, timers } = scrollableCode();
    render();
    for (const ms of [0, 100, 200, 300, 399]) {
      advanceTo(ms);
      scroll();
      assert.deepEqual(holds(), [420]);
    }
    assert.equal([...timers.values()].filter(t => t.delay === 400).length, 1);
    advanceTo(400);
    assert.deepEqual(holds(), [420, 420]);
    if (last === 450) {
      advanceTo(last);
      scroll();
    }
    advanceTo(last + 159);
    assert.deepEqual(holds(), [420, 420]);
    advanceTo(last + 160);
    assert.deepEqual(holds(), [420, 420, undefined]);
    assert.ok(![...timers.values()].some(t => t.delay === 400));
    advanceTo(1000);
    assert.equal(holds().length, 3);
  }
});

test("scrolls and pending settle timers preserve the notebook TOC snapshot hold", () => {
  const { window, listeners, timers, holds, setNow, advanceTo } = loadPreview();
  window.__herdrRender({ kind: "notebook", docGen: 1, filePath: "/n.py", text: "# Databricks notebook source\nx = 1" });
  const scroll = listeners.get("document:scroll").fn;
  scroll();
  const [id, settle] = [...timers].find(([, t]) => t.delay === 160);
  setNow(100);
  window.__herdrCommand("notebook.toggleToc", true);
  assert.ok(![...timers.values()].some(t => t.delay === 400));
  setNow(160);
  timers.delete(id);
  settle.fn();
  scroll();
  assert.deepEqual(holds(), [420, 180]);
  assert.ok(![...timers.values()].some(t => t.delay === 160));
  advanceTo(500);
  assert.deepEqual(holds(), [420, 180, undefined], "only the notebook watchdog settles");
});

test("delayed notebook TOC settles respect a newer scroll hold through frames and watchdog", () => {
  for (const path of ["frames", "watchdog"]) {
    for (const scrolling of [false, true]) {
      const { window, document, frames, listeners, timers, holds, advanceTo } = loadPreview();
      const frame = () => frames.splice(0).forEach(fn => fn());
      const scroll = listeners.get("document:scroll").fn;
      window.__herdrRender({ kind: "notebook", docGen: 1, filePath: "/n.py", text: "# Databricks notebook source\nx = 1" });
      frame();
      window.__herdrCommand("notebook.toggleToc", true);
      const layout = document.getElementById("nb-layout").classList;
      assert.ok(layout.contains("toc-animating"));
      advanceTo(151);
      assert.ok(!layout.contains("toc-animating"));
      if (scrolling) scroll();
      if (path === "frames") {
        frame();
        frame();
      } else {
        advanceTo(220);
      }
      assert.ok(![...timers.values()].some(t => t.delay === 220), path);
      assert.deepEqual(holds(), scrolling ? [180, 420] : [180, undefined], path);
      if (scrolling) {
        for (const ms of [251, 351, 451, 550]) {
          advanceTo(ms);
          scroll();
        }
        advanceTo(551);
        assert.deepEqual(holds(), [180, 420, 420]);
        advanceTo(709);
        assert.deepEqual(holds(), [180, 420, 420]);
        advanceTo(710);
        assert.deepEqual(holds(), [180, 420, 420, undefined]);
      }
      frame();
      frame();
      advanceTo(1200);
      assert.deepEqual(holds(), scrolling ? [180, 420, 420, undefined] : [180, undefined], path);
    }
  }
});

test("deferred and atomic document switches cancel pending scroll captures", () => {
  const { window, app, lightbox, listeners, timers, classes, posted, frames } = loadPreview();
  const render = (docGen, findOpen = true) => window.__herdrRender({
    kind: "code", filePath: `/repo/${docGen}.js`, docGen, findOpen, text: `let doc = ${docGen};`,
  });
  const scroll = listeners.get("document:scroll").fn;
  const hasIdle = () => Array.from(timers.values()).some((timer) => timer.delay === 160);
  render(1);
  frames.shift()();
  scroll();
  assert.ok(hasIdle());
  window.__herdrClearForSwitch(1);
  assert.ok(hasIdle(), "stale clear keeps the current document's capture");
  assert.equal(frames.length, 1);
  window.__herdrClearForSwitch(2, true);
  assert.ok(!hasIdle());
  assert.ok(![...timers.values()].some(t => t.delay === 400));
  assert.equal(frames.length, 0);
  render(2);
  frames.shift()();
  scroll();
  assert.ok(hasIdle());
  lightbox.classList.remove("hidden");
  render(3);
  assert.ok(!hasIdle());
  assert.equal(frames.length, 1, "only the new document's scroll reset remains");
  assert.ok(lightbox.classList.contains("hidden"));
  assert.ok(classes.has("find-open"));
  assert.match(app.innerHTML, /doc = <span[^>]*>3<\/span>/);
  scroll();
  assert.deepEqual(posted.filter(m => m.type === "snapshotDirty").map(m => [m.docGen, m.delayMs]),
    [[1, 420], [2, 420], [3, 420]]);
  render(4, false);
  assert.ok(!classes.has("find-open"));
});

function scrollableCode() {
  const env = loadPreview();
  const { shell, window, frames } = env;
  const rect = { top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600 };
  let reads = 0;
  Object.assign(shell, {
    clientWidth: 800, clientHeight: 600, scrollWidth: 1600, scrollHeight: 2400,
    getBoundingClientRect() { reads++; return { ...rect }; },
  });
  const render = (text = "let a = 1;") => {
    window.__herdrRender({ kind: "code", docGen: 1, filePath: "/a.js", text });
    for (const fn of frames.splice(0)) fn();
  };
  return { ...env, render, rect, reads: () => reads, scroll: env.listeners.get("document:scroll").fn };
}

test("native Find class changes refresh overflow once even with zero matches and a stationary edge hover", () => {
  const { render, shell, listeners, frames, window, document, context, reads, sbV } = scrollableCode();
  const move = clientX => listeners.get("window:pointermove").fn({ clientX, clientY: 150 });
  const observe = () => listeners.get("body:class").fn();
  const line = "const a = 1;";
  context.NodeFilter = { SHOW_TEXT: 4 };
  document.createTreeWalker = () => {
    let left = 25;
    return { nextNode: () => left-- > 0 ? { nodeValue: line, parentElement: { closest: () => null } } : null };
  };
  shell.scrollWidth = 800;
  shell.scrollHeight = 600;
  render(Array(25).fill(line).join("\n"));
  move(785);
  frames.shift()();
  const before = reads();
  assert.ok(!sbV.classList.contains("has-overflow"));
  document.body.classList.add("find-open");
  shell.scrollHeight = 625;
  assert.equal(window.__herdrFind("absent").total, 0);
  move(787);
  assert.ok(sbV.classList.contains("has-overflow"));
  observe();
  assert.equal(reads(), before + 1);
  document.body.classList.remove("find-open");
  shell.scrollHeight = 600;
  window.__herdrFindClear();
  move(788);
  assert.ok(!sbV.classList.contains("has-overflow"));
  observe();
  assert.equal(reads(), before + 2);
  assert.equal(frames.length, 0);

  document.body.classList.add("find-open");
  shell.scrollHeight = 625;
  observe();
  assert.ok(sbV.classList.contains("has-overflow"), "native open before typing");
  document.body.classList.add("scrolled");
  observe();
  assert.equal(reads(), before + 3);
  window.__herdrFindClear();
  observe();
  assert.equal(reads(), before + 4, "JS changes do not trigger another observer sync");
});

test("paired scroll events share one frame and steady scroll writes only the moving thumb", () => {
  const { shell, document, render, frames, listeners, scroll, reads, sbV, sbH } = scrollableCode();
  render();
  const initial = reads();
  shell.scrollTop = 100;
  scroll();
  frames.shift()();
  const writes = [];
  for (const [name, node] of Object.entries({ sbV, sbH, thumbV: sbV.thumb, thumbH: sbH.thumb, shell, body: document.body })) {
    if (node.style) node.style = new Proxy(node.style, {
      set(style, prop, value) { writes.push(name + "." + prop); style[prop] = value; return true; },
    });
    for (const method of ["add", "remove", "toggle"]) {
      const original = node.classList[method];
      node.classList[method] = (...args) => { writes.push(name + "." + args[0]); return original(...args); };
    }
  }
  for (const top of [200, 300, 400]) {
    shell.scrollTop = top;
    scroll();
    listeners.get("window:scroll").fn();
  }
  assert.deepEqual(writes, []);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(writes, ["thumbV.transform"]);
  assert.equal(sbV.thumb.style.transform, "translate3d(0,97px,0)");
  listeners.get("window:scroll").fn();
  frames.shift()();
  assert.deepEqual(writes, ["thumbV.transform"]);
  assert.equal(reads(), initial);
});

test("scrollbar geometry refreshes on layout changes and synchronous sync supersedes queued frames", () => {
  const { window, shell, frames, listeners, render, rect, scroll, reads, sbV } = scrollableCode();
  render();
  for (const refresh of [listeners.get("window:resize").fn, listeners.get("app:resize").fn,
    render, () => window.__herdrFind("a", 0, false), window.__herdrFindClear, window.__herdrShared.syncScrollbars]) {
    scroll();
    const stale = frames[0];
    rect.top += 10;
    const before = reads();
    refresh();
    assert.ok(reads() > before);
    assert.equal(sbV.style.top, `${rect.top + 6}px`);
    assert.equal(frames.length, 0);
    const previous = sbV.thumb.style.transform;
    shell.scrollTop += 100;
    scroll();
    stale();
    assert.equal(sbV.thumb.style.transform, previous, "a stale callback cannot move the thumb");
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.notEqual(sbV.thumb.style.transform, previous);
  }
  window.innerWidth += 20;
  scroll();
  frames.shift()();
  assert.equal(sbV.style.right, "20px");
  window.requestAnimationFrame = undefined;
  window.innerHeight += 20;
  rect.top = 42;
  scroll();
  assert.equal(sbV.style.top, "48px");
});

test("hiding both rails clears overflow and restores them when the lightbox closes", () => {
  const { render, window, lightbox, sbV, sbH } = scrollableCode();
  render();
  lightbox.classList.remove("hidden");
  window.__herdrShared.syncScrollbars();
  for (const rail of [sbV, sbH]) assert.ok(!rail.classList.contains("has-overflow"));
  lightbox.classList.add("hidden");
  window.__herdrShared.syncScrollbars();
  for (const rail of [sbV, sbH]) assert.ok(rail.classList.contains("has-overflow"));
});

test("a zero-sized initial scrollbar rect is retried after layout", () => {
  const { rect, render, scroll, frames, sbV, reads } = scrollableCode();
  rect.width = rect.height = 0;
  render();
  const initial = reads();
  Object.assign(rect, { width: 800, height: 580, top: 20 });
  scroll();
  frames.shift()();
  assert.equal(reads(), initial + 1);
  assert.equal(sbV.style.top, "26px");
});

test("pointer movement schedules scrollbar sync only on edge entry", () => {
  const { render, listeners, frames, reads } = scrollableCode();
  render();
  const initial = reads();
  const move = clientX => listeners.get("window:pointermove").fn({ clientX, clientY: 50 });
  for (const leave of [() => move(100), listeners.get("window:blur").fn]) {
    move(790);
    assert.equal(frames.length, 1);
    frames.shift()();
    move(791);
    move(792);
    assert.equal(frames.length, 0);
    leave();
  }
  move(790);
  assert.equal(frames.length, 1);
  assert.equal(reads(), initial);
});

function pressThumb(sbV) {
  sbV.events.pointerdown({ button: 0, pointerId: 1, clientY: 50, target: sbV.thumb, preventDefault() {}, stopPropagation() {} });
}

test("thumb drag measures on press, reuses the rect during movement and settles once on release", () => {
  const { render, rect, shell, sbV, reads, scroll, timers, holds } = scrollableCode();
  render();
  rect.top = 20;
  const initial = reads();
  pressThumb(sbV);
  assert.equal(sbV.style.top, "26px");
  assert.equal(reads(), initial + 1);
  for (const clientY of [100, 150, 200]) {
    const before = sbV.thumb.style.transform;
    sbV.events.pointermove({ pointerId: 1, clientY, preventDefault() {} });
    assert.notEqual(sbV.thumb.style.transform, before);
    scroll();
  }
  assert.ok(shell.scrollTop > 0);
  assert.equal(reads(), initial + 1);
  assert.ok(![...timers.values()].some(t => t.delay === 160));
  sbV.events.pointerup({ pointerId: 1 });
  assert.ok(![...timers.values()].some(t => t.delay === 400));
  assert.deepEqual(holds(), [420, undefined]);
});

test("lost thumb capture and window blur settle only the matching drag once", () => {
  for (const event of ["lostpointercapture", "blur", "pointerup", "pointercancel"]) {
    const { render, shell, sbV, listeners, scroll, timers, holds, advanceTo } = scrollableCode();
    render();
    pressThumb(sbV);
    sbV.events.pointermove({ pointerId: 2, clientY: 90, preventDefault() {} });
    assert.equal(shell.scrollTop, 0);
    sbV.events.pointerup({ pointerId: 2 });
    assert.ok(sbV.classList.contains("dragging"));
    sbV.events.pointermove({ pointerId: 1, clientY: 100, preventDefault() {} });
    assert.ok(shell.scrollTop > 0);
    scroll();
    let releases = 0;
    sbV.hasPointerCapture = () => event !== "lostpointercapture";
    sbV.releasePointerCapture = pointerId => {
      assert.equal(pointerId, 1);
      assert.equal(sbV.classList.contains("dragging"), false);
      if (++releases === 1) sbV.events.lostpointercapture({ pointerId });
    };
    if (event === "blur") listeners.get("window:blur").fn();
    else sbV.events[event]?.({ pointerId: 1 });
    assert.ok(!sbV.classList.contains("dragging"), event);
    assert.equal(releases, event === "lostpointercapture" ? 0 : 1);
    assert.ok(![...timers.values()].some(t => t.delay === 400));
    assert.deepEqual(holds(), [420, undefined]);
    listeners.get("document:pointerup")?.fn({ pointerId: 1 });
    sbV.events.pointerup({ pointerId: 1 });
    advanceTo(1600);
    assert.deepEqual(holds(), [420, undefined]);
  }
});

test("document changes abort a thumb drag without scrolling or settling into the replacement", () => {
  for (const change of ["file", "generation", "clear", "error", "zoom"]) {
    const { render, shell, sbV, classes, window, scroll, timers, holds, advanceTo } = scrollableCode();
    render();
    pressThumb(sbV);
    const move = clientY => sbV.events.pointermove({ pointerId: 1, clientY, preventDefault() {} });
    move(100);
    scroll();
    let released;
    sbV.releasePointerCapture = pointerId => {
      released = pointerId;
      sbV.events.lostpointercapture({ pointerId });
    };
    const replace = () => window.__herdrRender({
      kind: "code", filePath: change === "generation" ? "/a.js" : "/b.js", docGen: 2, text: "b",
    });
    if (change === "clear") window.__herdrClearForSwitch(2);
    else if (change === "error") window.__herdrRenderError("file");
    else if (change === "zoom") window.__herdrOpenLightbox({ mediaKind: "image", src: "herdr-preview://file/image.png" });
    else replace();
    assert.equal(released, 1, change);
    assert.ok(!sbV.classList.contains("dragging") && !classes.has("herdr-scrolling"), change);
    assert.ok(![...timers.values()].some(t => t.delay === 400 || t.delay === 160));
    if (["clear", "error", "zoom"].includes(change)) replace();
    const top = shell.scrollTop;
    move(300);
    sbV.events.pointerup({ pointerId: 1 });
    assert.equal(shell.scrollTop, top, change);
    assert.deepEqual(holds(), [420], change);
    advanceTo(150);
    scroll();
    advanceTo(309);
    assert.deepEqual(holds(), [420, 420]);
    advanceTo(310);
    assert.deepEqual(holds(), [420, 420, undefined]);
    advanceTo(1600);
    assert.deepEqual(holds(), [420, 420, undefined]);
  }
});

test("a stationary thumb cancels pre-drag idle, renews the hold and settles only on release", () => {
  const { render, sbV, scroll, timers, holds, advanceTo } = scrollableCode();
  render();
  scroll();
  advanceTo(50);
  pressThumb(sbV);
  assert.ok(![...timers.values()].some(t => t.delay === 160));
  sbV.events.pointermove({ pointerId: 1, clientY: 100, preventDefault() {} });
  scroll();
  advanceTo(375);
  assert.deepEqual(holds(), [420]);
  advanceTo(800);
  assert.deepEqual(holds(), [420, 420, 420]);
  sbV.events.pointerup({ pointerId: 1 });
  advanceTo(1300);
  assert.deepEqual(holds(), [420, 420, 420, undefined]);
});

test("thumb release consumes only one matching queued scroll and preserves real gestures", () => {
  for (const kind of ["queued", "new top", "new left", "expired", "other scroller", "new document"]) {
    const { render, shell, sbV, scroll, timers, holds, advanceTo, window, frames } = scrollableCode();
    render();
    pressThumb(sbV);
    sbV.events.pointermove({ pointerId: 1, clientY: 100, preventDefault() {} });
    sbV.events.pointerup({ pointerId: 1 });
    const when = kind === "expired" ? 81 : 48;
    advanceTo(when);
    if (kind === "new top") shell.scrollTop++;
    if (kind === "new left") shell.scrollLeft++;
    if (kind === "new document") {
      const top = shell.scrollTop;
      window.__herdrRender({ kind: "code", docGen: 2, filePath: "/b.js", text: "b" });
      shell.scrollTop = top;
    }
    scroll({ target: kind === "other scroller" ? {} : shell });
    if (kind === "queued") {
      assert.deepEqual(holds(), [undefined]);
      assert.equal(frames.length, 1);
      assert.ok(![...timers.values()].some(t => t.delay === 160 || t.delay === 400));
      scroll({ target: shell });
    }
    assert.deepEqual(holds(), [undefined, 420], kind);
    advanceTo(when + 160);
    assert.deepEqual(holds(), [undefined, 420, undefined], kind);
  }
});

test("scrollbar hover clears on viewport resize and on document generation or identity changes", () => {
  const { window, listeners, classes } = loadPreview();
  const render = (logicalId, docGen) => window.__herdrRender({
    kind: "code", filePath: "/repo/a.js", logicalId, docGen, text: "let a = 1;",
  });
  const hover = (x) => listeners.get("window:pointermove").fn({ clientX: x, clientY: 100 });
  const isHovered = () => classes.has("herdr-sb-hover");
  render("a", 1);
  window.innerWidth = 196;
  hover(193);
  assert.ok(isHovered());
  window.innerWidth = 426;
  listeners.get("window:resize").fn();
  assert.ok(!isHovered());
  render("b", 2);
  assert.ok(!isHovered());
  hover(423);
  render("b", 2);
  assert.ok(isHovered());
  render("b", 3);
  assert.ok(!isHovered());
  hover(423);
  render("c", 3);
  assert.ok(!isHovered());
});

test("a warm document switch clears the content and overlays before deferred loading", () => {
  const { window, app, lightbox, classes } = loadPreview();
  const render = (docGen, text, loading = false) => window.__herdrRender({
    kind: "code", filePath: `/repo/${docGen}.js`, docGen, text, loading,
  });
  render(1, "QASWARM_DOC_A");
  window.__herdrClearForSwitch(1);
  assert.match(app.innerHTML, /QASWARM_DOC_A/);

  classes.add("find-open");
  lightbox.classList.remove("hidden");
  window.__herdrClearForSwitch(2, true);
  assert.equal(app.innerHTML, "");
  assert.ok(lightbox.classList.contains("hidden"));
  assert.ok(classes.has("find-open"), "A1-R3-P3: keepFindOpen=true preserves find-open inset during same-kind file switch");

  window.__herdrClearForSwitch(2, false);
  assert.ok(!classes.has("find-open"), "keepFindOpen=false removes find-open when Find closes");

  render(2, "", true);
  assert.match(app.innerHTML, /Loading/);
  window.__herdrClearForSwitch(2);
  assert.match(app.innerHTML, /Loading/);
  render(2, "QASWARM_DOC_B");
  window.__herdrClearForSwitch(1);
  window.__herdrClearForSwitch(2);
  assert.match(app.innerHTML, /QASWARM_DOC_B/);
});

test("notebook TOC opens immediately on switches and animates only explicit toggles", () => {
  const { window, app, document, posted, timers } = loadPreview();
  const render = name => window.__herdrRender({
    kind: "notebook", filePath: "/" + name + ".py", text: "# Databricks notebook source\nx = 1",
  });
  const layout = () => document.getElementById("nb-layout").classList;
  render("first");
  assert.ok(!layout().contains("toc-open"));
  window.__herdrCommand("notebook.toggleToc");
  assert.ok(layout().contains("toc-animating") && layout().contains("toc-open"));
  assert.equal(posted.at(-1).tocOpen, true);
  const timer = [...timers.values()].find(t => t.delay === 220);
  timer.fn();
  assert.ok(!layout().contains("toc-animating"));
  window.__herdrResetM3State();
  render("second");
  assert.match(app.innerHTML, /class="nb-layout toc-open"/);
  assert.equal(posted.at(-1).tocOpen, true);
  assert.ok(!layout().contains("toc-animating"));
  window.__herdrCommand("notebook.toggleToc");
  assert.ok(layout().contains("toc-animating") && !layout().contains("toc-open"));
  render("third");
  assert.equal(posted.at(-1).tocOpen, false);
  assert.ok(!layout().contains("toc-animating"));
});

test("code repaints preserve both offsets and Wrap transfers vertical scroll between shell and window", () => {
  const { window, shell, listeners, classes, posted } = loadPreview();
  const code = { kind: "code", filePath: "/a.js", text: "function f() {\n  return 1;\n}" };
  window.__herdrRender(code);
  shell.scrollTop = 240;
  shell.scrollLeft = 73;
  listeners.get("document:scroll").fn();
  assert.ok(classes.has("scrolled"));
  const offsets = () => [shell.scrollLeft, shell.scrollTop, window.scrollY];
  window.__herdrCodeHunks([{ line: 2, kind: "modified", count: 1, old: ["  return 0;"] }]);
  window.__herdrCommand("code.toggleAllHunks");
  assert.deepEqual(offsets(), [73, 240, 0]);
  listeners.get("shell:click").fn({ target: { closest: sel => sel === "[data-select-line]" ? { getAttribute: () => "2" } : null } });
  assert.deepEqual(offsets(), [73, 240, 0]);
  window.__herdrRender(code);
  assert.deepEqual(offsets(), [73, 240, 0]);
  window.__herdrCommand("code.toggleWrap");
  assert.ok(shell.classList.contains("wrap-on"));
  assert.equal(shell.scrollLeft, 0);
  assert.equal(window.scrollY, 240);
  window.scrollY = 380;
  window.__herdrCommand("code.toggleWrap");
  assert.deepEqual(offsets(), [0, 380, 0]);
  assert.equal(posted.findLast(m => m.type === "docState").wrap, false);
  shell.scrollTop = 0;
  listeners.get("document:scroll").fn();
  assert.ok(!classes.has("scrolled"));
  shell.scrollLeft = 155;
  window.__herdrRender({ ...code, filePath: "/b.js" });
  assert.deepEqual(offsets(), [0, 0, 0]);
});

function mediaPreview() {
  const env = loadPreview();
  const { context, makeClasses, app, document, lightbox, listeners } = env;
  const element = tagName => {
    const attrs = new Map();
    return {
      tagName, children: [], events: {}, style: {}, classList: makeClasses(), isConnected: true,
      focus() { document.activeElement = this; },
      setAttributeNS(_, name, value) { attrs.set(name, value); },
      removeAttribute(name) { attrs.delete(name); },
      set innerHTML(value) { this.html = value; this.children = []; },
      get innerHTML() { return this.html; },
      setPointerCapture(id) { this.captured = id; },
      hasPointerCapture(id) { return this.captured === id; },
      releasePointerCapture(id) { assert.equal(this.captured, id); this.captured = null; },
      querySelectorAll: () => [],
      clientWidth: 800, clientHeight: 600,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 800, height: 600 }),
      addEventListener(name, fn) { this.events[name] = fn; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      setAttribute(name, value) { attrs.set(name, value); },
      getAttribute(name) { return attrs.get(name); },
    };
  };
  document.createElement = element;
  document.createElementNS = (_, name) => element(name);
  const stageEl = document.getElementById("lightbox-stage");
  const close = document.getElementById("lightbox-close");
  const pill = document.getElementById("lightbox-title-pill");
  const title = document.getElementById("lightbox-title");
  app.appendChild = child => { app.lastChild = child; };
  stageEl.querySelectorAll = () => stageEl.lastChild?.children[1]?.children.filter(el => el.tagName === "button") || [];
  Object.defineProperty(stageEl, "innerHTML", { set() { this.lastChild = null; } });
  document.querySelector = () => null;
  context.XMLSerializer = class { serializeToString(svg) { return svg.outerHTML; } };
  context.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  context.DOMParser = class {
    parseFromString(svg) {
      const doc = { childNodes: [], querySelector: () => null };
      const stack = [doc];
      for (const token of svg.match(/<[^>]*>|[^<]+/g) || []) {
        if (token.startsWith("</")) { stack.pop(); continue; }
        if (!token.startsWith("<")) { stack.at(-1).textContent = token; continue; }
        const tagName = token.match(/^<([\w:-]+)/)[1];
        const attributes = Array.from(token.matchAll(/([\w:-]+)="([^"]+)"/g), ([, name, value]) => ({ name, value }));
        const el = { tagName, nodeType: 1, attributes, childNodes: [],
          getAttribute: key => attributes.find(a => a.name === key)?.value };
        stack.at(-1).childNodes.push(el);
        if (!token.endsWith("/>")) stack.push(el);
      }
      doc.documentElement = doc.childNodes[0];
      return doc;
    }
  };
  const click = matches => listeners.get("document:click").fn({
    target: { closest: selector => matches[selector] }, preventDefault() {},
  });
  const key = (key, options = {}) => listeners.get("window:keydown").fn({ key, preventDefault() {}, ...options });
  return { ...env, click, key, close, stageEl, title, pill };
}

test("Mermaid, Markdown GIFs and notebook plots open media without enabling notebook actions", () => {
  const { window, document, app, posted, click } = mediaPreview();
  window.__herdrRender({
    kind: "markdown", filePath: "/repo/index.md", baseDir: "/repo", docGen: 4,
    text: "~~~mermaid\ngraph TD\nA --> B\n~~~\n\n![Demo](demo.gif)",
  });
  assert.match(app.lastChild.innerHTML, /data-zoom-mermaid="mmd-1" title="Open in lightbox".+>Zoom<\/span>/);
  assert.match(app.lastChild.innerHTML, /demo\.gif[^>]+data-zoomable/);
  const svg = { outerHTML: '<svg viewBox="0 0 80 40" width="80" height="40"><rect/></svg>' };
  const get = document.getElementById;
  document.getElementById = id => id === "mmd-1" ? { querySelector: () => svg } : get(id);
  posted.length = 0;
  click({ ".mermaid-stage svg": svg });
  click({ "button[data-zoom-mermaid]": { dataset: { zoomMermaid: "mmd-1" } } });
  const action = { "button[data-copy-b64]": {}, a: { getAttribute: () => "file:///etc/passwd" } };
  click({ ".nb-out-svg": {}, ".nb-out-svg svg": svg, ...action });
  click({ ".nb-out-svg": {}, ...action });
  click({ ".nb-out-html": {}, "img[data-zoomable]": {}, ...action });
  assert.deepEqual(posted.map(m => m.title), ["Mermaid Diagram", "Mermaid Diagram", "Notebook Plot"]);
  assert.ok(posted.every(m => m.mediaKind === "svg" && m.svg === svg.outerHTML));
  for (const [src, alt, title] of [
    ["herdr-preview://file/repo/demo.gif", "Demo", "Demo"],
    ["herdr-preview://file/repo/my%20plot.png?v=2", "", "my plot.png"],
    ["data:image/gif;base64,R0lGODlh", "Cell output", "Cell output"],
  ]) {
    click({ "img[data-zoomable]": { src, alt } });
    assert.deepEqual({ ...posted.at(-1) }, { type: "openMediaWindow", mediaKind: "image", src, title, docGen: 4 });
  }
  assert.ok(posted.every(m => m.type === "openMediaWindow"));
});

test("native pinch, DOM gestures and modified wheel zoom at the cursor in images and lightboxes", () => {
  for (const lightbox of [false, true]) {
    const { window, app, stageEl } = mediaPreview();
    if (lightbox) {
      window.__herdrRender({ kind: "markdown", filePath: "/index.md", docGen: 1, text: "Reading" });
      window.__herdrOpenLightbox({ mediaKind: "image", src: "herdr-preview://file/photo.png" }, 1);
    } else {
      window.__herdrRender({ kind: "image", filePath: "/photo.png" });
    }
    const stage = (lightbox ? stageEl : app).lastChild;
    const layer = stage.children[0];
    const img = layer.children[0];
    img.naturalWidth = 400;
    img.naturalHeight = 200;
    img.onload();
    const point = { clientX: 310, clientY: 270, preventDefault() {} };
    const check = (x, y, scale) => assert.equal(layer.style.transform, `translate3d(${x}px, ${y}px, 0) scale(${scale})`);
    window.__herdrPinchZoom(2, 310, 270);
    check(100, 150, 2);
    window.__herdrPinchZoom(0.5, 310, 270);
    window.__herdrPinchZoom(NaN, 310, 270);
    window.__herdrPinchZoom(2, Infinity, 270);
    stage.classList.add("has-error");
    window.__herdrPinchZoom(2, 310, 270);
    stage.classList.remove("has-error");
    check(200, 200, 1);
    stage.events.gesturestart(point);
    stage.events.gesturechange({ ...point, scale: 1.5 });
    check(150, 175, 1.5);
    stage.events.gesturechange({ ...point, scale: 2 });
    check(100, 150, 2);
    stage.events.wheel({ ...point, ctrlKey: true, deltaY: Math.log(2) * 100 });
    check(200, 200, 1);
    stage.events.wheel({ ...point, metaKey: true, deltaY: -Math.log(2) * 100 });
    check(100, 150, 2);
    if (!lightbox) {
      stage.events.wheel({ ...point, deltaX: 5, deltaY: 15 });
      check(95, 135, 2);
    }
  }
});

test("in-pane GIF retains the document, zooms around the pointer, pans, fits, and closes", () => {
  const { window, app, posted, key, listeners, stageEl, title, pill } = mediaPreview();
  window.__herdrRender({ kind: "markdown", filePath: "/index.md", docGen: 8, text: "Reading" });
  const article = app.lastChild;
  posted.length = 0;
  const src = "herdr-preview://file/repo/demo.gif";
  assert.equal(window.__herdrOpenLightbox({ mediaKind: "image", src }, 7), false);
  assert.equal(window.__herdrOpenLightbox({ mediaKind: "image", src, title: "Demo" }, 8, 41), true);
  assert.equal(title.textContent, "Demo");
  assert.ok(!pill.classList.contains("hidden"));
  assert.equal(app.lastChild, article);
  const stage = stageEl.lastChild;
  const [layer, hud] = stage.children;
  const img = layer.children[0];
  assert.equal(img.tagName, "img");
  assert.equal(img.src, src);
  img.naturalWidth = 1424;
  img.naturalHeight = 600;
  img.onload();
  const pct = () => hud.children[1].textContent;
  assert.equal(pct(), "50%");
  window.__herdrCommand("zoom.actual");
  assert.equal(pct(), "100%");
  window.__herdrCommand("zoom.in");
  assert.equal(pct(), "125%");
  window.__herdrCommand("zoom.out");
  assert.equal(pct(), "100%");
  window.__herdrCommand("zoom.toggleBackdrop");
  assert.ok(stage.classList.contains("checker"));
  window.__herdrCommand("zoom.fit");
  assert.equal(pct(), "50%");
  const point = { clientX: 54, clientY: 170, preventDefault() {}, target: { closest: () => null } };
  stage.events.wheel({ ...point, deltaY: -1000 });
  assert.equal(pct(), "800%");
  assert.match(layer.style.transform, /translate3d\(44px, 150px,/);
  stage.events.wheel({ ...point, deltaY: 1000, ctrlKey: true });
  assert.equal(pct(), "20%");
  stage.events.gesturestart(point);
  stage.events.gesturechange({ ...point, scale: 2 });
  assert.equal(pct(), "40%");
  stage.events.mousedown({ ...point, button: 0 });
  listeners.get("window:mousemove").fn({ clientX: 64, clientY: 150 });
  listeners.get("window:mouseup").fn();
  assert.match(layer.style.transform, /translate3d\(54px, 130px,/);
  for (const [k, expected] of [["0", "50%"], ["1", "100%"], ["=", "125%"], ["-", "100%"], ["+", "125%"]]) {
    key(k);
    assert.equal(pct(), expected);
  }
  assert.equal(layer.children[0], img);
  key("Escape");
  assert.deepEqual(posted.map(m => [m.type, m.open, m.docGen, m.id]),
    [["lightboxState", true, 8, 41], ["lightboxState", false, 8, 41]]);
  assert.equal(app.lastChild, article);
  assert.equal(stageEl.lastChild, null);
});

test("in-pane and fallback zoom rebuild sanitized vectors at full resolution", () => {
  for (const fallback of [false, true]) {
    const { window, stageEl, lightbox, click, key } = mediaPreview();
    const svg = '<svg viewBox="0 0 80 40" width="80" height="40" onload="bad()"><script/></svg>';
    if (fallback) {
      delete window.webkit;
      click({ ".mermaid-stage svg": { outerHTML: svg } });
      assert.ok(!lightbox.classList.contains("hidden"));
    } else {
      window.__herdrOpenLightbox({ mediaKind: "svg", svg, title: "Mermaid Diagram" });
    }
    const stage = stageEl.lastChild;
    const vector = stage.children[0].children[0];
    assert.equal(vector.tagName, "svg");
    assert.equal(vector.getAttribute("viewBox"), "0 0 80 40");
    assert.equal(vector.getAttribute("onload"), undefined);
    assert.equal(vector.children.length, 0);
    const event = { target: { closest: () => null } };
    stage.events.dblclick(event);
    assert.equal(vector.style.width, "160px");
    stage.events.dblclick(event);
    assert.equal(vector.style.width, "80px");
    for (let i = 0; i < 12; i++) window.__herdrCommand("zoom.in");
    assert.equal(vector.style.width, "640px");
    key("Escape");
    assert.ok(lightbox.classList.contains("hidden"));
  }
});

test("dialog header survives errors, traps Tab, restores focus and preserves both scroll axes", () => {
  const markup = readFileSync(new URL("index.html", web), "utf8");
  assert.match(markup, /class="lightbox-header"[\s\S]*id="lightbox-close"[\s\S]*?<\/button>\s*<\/div>\s*<div id="lightbox-stage"/);
  const { window, document, app, close, lightbox, stageEl, key, posted, pill } = mediaPreview();
  window.__herdrRender({ kind: "markdown", docGen: 2, filePath: "/notes", text: "Page" });
  const trigger = document.createElement("button");
  trigger.focus();
  window.scrollTo(25, 487);
  window.__herdrOpenLightbox({ mediaKind: "image", src: "herdr-preview://file/plot.gif", title: "" });
  assert.equal(lightbox["aria-hidden"], "false");
  assert.equal(document.activeElement, close);
  assert.ok(app.inert && pill.classList.contains("hidden"));
  const buttons = stageEl.querySelectorAll("button");
  assert.equal(buttons.length, 5, "no duplicate close in the HUD");
  key("Tab", { shiftKey: true });
  assert.equal(document.activeElement, buttons.at(-1));
  key("Tab");
  assert.equal(document.activeElement, close);
  key("Tab");
  assert.equal(document.activeElement, buttons[0]);
  const img = stageEl.lastChild.children[0].children[0];
  img.onerror();
  assert.equal(document.activeElement, close);
  assert.equal(lightbox["aria-hidden"], "false");
  key("Tab");
  assert.equal(document.activeElement, close);
  window.scrollTo(0, 0);
  close.onclick();
  assert.equal(document.activeElement, trigger);
  assert.ok(!app.inert);
  assert.deepEqual([window.scrollX, window.scrollY], [25, 487]);
  assert.equal(lightbox["aria-hidden"], "true");
  assert.equal(stageEl.lastChild, null);
  assert.equal(posted.at(-1).open, false);
  window.__herdrOpenLightbox({ mediaKind: "svg", svg: "<invalid/>" });
  assert.match(stageEl.lastChild.innerHTML, /Unable to display/);
  close.onclick();
  assert.ok(lightbox.classList.contains("hidden"));
});

test("the zoom vector has private IDs, references and scoped styles without changing the source", () => {
  const { window, document, stageEl } = mediaPreview();
  const svg = '<svg id="mmd-svg-mmd-1" aria-labelledby="name description"><title id="name"/><desc id="description"/>' +
    '<defs><linearGradient id="paint"/><linearGradient id="copy" href="#paint" xlink:href="#paint"/>' +
    '<clipPath id="clip"/><marker id="arrow"/><mask id="mask"/></defs>' +
    '<style>#mmd-svg-mmd-1 #node { fill: url(#paint); stroke: #fff; background: url(https://evil); }' +
    '@media (prefers-color-scheme: dark) { #node { marker-end: url(#arrow) } }</style>' +
    '<path id="node" fill="url(#paint)" stroke="url(#copy)" clip-path="url(#clip)" mask="url(#mask)" ' +
    'filter="url(#fx)" marker-start="url(#arrow)" marker-mid="url(#arrow)" marker-end="url(#arrow)" href="https://bad"/></svg>';
  const sourceIDs = new Set(Array.from(svg.matchAll(/\bid="([^"]+)"/g), m => m[1]));
  sourceIDs.add("mmd-svg-zoom-1-paint");
  document.querySelector = selector => [...sourceIDs].find(id => id.startsWith(selector.split('"')[1]));
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    window.__herdrOpenLightbox({ mediaKind: "svg", svg });
    const vector = stageEl.lastChild.children[0].children[0];
    const root = vector.getAttribute("id");
    assert.notEqual(root, last);
    last = root;
    const [title, desc, defs, style, node] = vector.children;
    const ids = [vector, title, desc, defs, ...defs.children, node].map(el => el.getAttribute("id")).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every(id => !sourceIDs.has(id) && id.startsWith(root)));
    assert.equal(vector.getAttribute("aria-labelledby"), root + "-name " + root + "-description");
    for (const name of ["href", "xlink:href"]) assert.equal(defs.children[1].getAttribute(name), "#" + root + "-paint");
    for (const [key, id] of Object.entries({ "clip-path": "clip", mask: "mask", filter: "fx", fill: "paint",
      stroke: "copy", "marker-start": "arrow", "marker-mid": "arrow", "marker-end": "arrow" })) {
      assert.equal(node.getAttribute(key), "url(#" + root + "-" + id + ")");
    }
    assert.equal(node.getAttribute("href"), undefined);
    assert.ok(style.textContent.includes("#" + root + " #" + root + "-node"));
    assert.ok(style.textContent.includes("url(#" + root + "-paint)") && style.textContent.includes("url(#" + root + "-arrow)"));
    assert.match(style.textContent, /stroke: #fff/);
    assert.doesNotMatch(style.textContent, /evil|#mmd-svg-mmd-1/);
    window.__herdrCloseLightbox();
  }
});

function openLargeImage() {
  const env = mediaPreview();
  env.window.__herdrOpenLightbox({ mediaKind: "image", src: "herdr-preview://file/photo.jpg" });
  const stage = env.stageEl.lastChild;
  const [layer, hud] = stage.children;
  const img = layer.children[0];
  img.naturalWidth = 5000;
  img.naturalHeight = 1800;
  img.onload();
  img.getBoundingClientRect = () => ({ top: 172, bottom: 428, left: 44, right: 756 });
  return { ...env, stage, layer, hud, img };
}

test("Fit below 20% shows all 5000px in 800px and zooms continuously in both directions", () => {
  const { window, layer, key } = openLargeImage();
  const scale = () => Number(layer.style.transform.match(/scale\(([^)]+)\)/)[1]);
  const fit = scale();
  assert.equal(fit, 712 / 5000);
  assert.ok(5000 * fit <= 800);
  key("+", { metaKey: true });
  assert.equal(scale(), fit, "WebKit cannot duplicate an AppKit Command shortcut");
  window.__herdrCommand("zoom.in");
  assert.equal(scale(), fit * 1.25);
  window.__herdrCommand("zoom.fit");
  window.__herdrCommand("zoom.out");
  assert.equal(scale(), fit * 0.8);
});

test("only a true backdrop click dismisses, never the media, header, HUD or a click after pan", () => {
  const { lightbox, listeners, stage } = openLargeImage();
  const point = { button: 0, clientX: 4, clientY: 500, target: { closest: () => null } };
  const click = options => listeners.get("lightbox:click").fn({ ...point, ...options });
  click({ clientX: 400, clientY: 300 });
  click({ clientX: 100, clientY: 22 });
  click({ target: { closest: selector => selector.includes(".img-hud") } });
  assert.ok(!lightbox.classList.contains("hidden"));
  stage.events.pointerdown({ ...point, pointerId: 1 });
  listeners.get("window:pointermove").fn({ clientX: 30, clientY: 550, buttons: 1, pointerId: 1 });
  listeners.get("window:pointerup").fn({ pointerId: 1 });
  click({});
  assert.ok(!lightbox.classList.contains("hidden"));
  stage.events.pointerdown({ ...point, pointerId: 2 });
  listeners.get("window:pointerup").fn({ pointerId: 2 });
  click({});
  assert.ok(lightbox.classList.contains("hidden"));
});

test("cancel, blur, lost buttons and hide release pan capture and stop further movement", () => {
  for (const event of ["pointercancel", "blur", "pointermove", "mousemove", "visibilitychange", "hide"]) {
    const { document, window, stage, listeners, layer } = openLargeImage();
    const point = { button: 0, pointerId: 5, clientX: 10, clientY: 10, target: { closest: () => null } };
    stage.events.pointerdown(point);
    assert.equal(stage.captured, 5);
    assert.ok(stage.classList.contains("grabbing"));
    const before = layer.style.transform;
    if (event === "hide") window.__herdrPreviewHidden();
    else if (event === "visibilitychange") {
      document.hidden = true;
      listeners.get("document:visibilitychange").fn();
    } else listeners.get("window:" + event).fn({ ...point, clientX: 70, buttons: 0 });
    listeners.get("window:pointermove").fn({ ...point, buttons: 1, clientX: 90 });
    assert.equal(layer.style.transform, before, event);
    assert.equal(stage.captured, null, event);
    assert.ok(!stage.classList.contains("grabbing"), event);
  }
});

test("same-file generation change, hide and source loss cancel pending decode and refresh clean snapshots", () => {
  for (const operation of ["reload", "clear", "error", "hide", "close"]) {
    const { window, lightbox, stageEl, frames, posted } = mediaPreview();
    const doc = { kind: "markdown", docGen: 3, filePath: "/index.md", text: "# Notes" };
    window.__herdrRender(doc);
    window.__herdrOpenLightbox({ mediaKind: "image", src: "herdr-preview://file/loading.png" });
    const img = stageEl.lastChild.children[0].children[0];
    const late = img.onload;
    if (operation === "reload") window.__herdrRender({ ...doc, docGen: 4 });
    if (operation === "clear") window.__herdrClearForSwitch(4);
    if (operation === "error") window.__herdrRenderError("notes");
    if (operation === "hide") window.__herdrPreviewHidden();
    if (operation === "close") window.__herdrCloseLightbox();
    assert.equal(img.onload, null);
    assert.equal(img.onerror, null);
    late();
    assert.equal(stageEl.lastChild, null);
    assert.ok(lightbox.classList.contains("hidden"));
    assert.deepEqual(posted.filter(m => m.type === "lightboxState").map(m => [m.open, m.docGen]), [[true, 3], [false, 3]]);
    if (operation === "close") {
      frames.splice(0).forEach(fn => fn());
      frames.splice(0).forEach(fn => fn());
      assert.equal(posted.at(-1).type, "snapshotDirty");
    }
  }
});

test("code viewer avoids phantom 1680px horizontal width, locks sticky gutter at 56px, resets scrollLeft on file switch, and drives 4px pill scrollbars", () => {
  const css = readFileSync(new URL("preview.css", web), "utf8");
  const html = readFileSync(new URL("index.html", web), "utf8");

  // 1. CSS structural guarantees: no global 1680px intrinsic width, exact 56px sticky gutter, slim 4px overlay pill scrollbars
  assert.doesNotMatch(css, /contain-intrinsic-size:\s*auto\s+1680px/);
  assert.match(css, /\.code-shell\.is-large\s+\.code-chunk\s*\{[^}]*contain-intrinsic-width:\s*auto\s+none;/s);
  assert.match(css, /\.code-shell\.wrap-off\s+\.code-row\s*>\s*\.code-ln\s*\{[^}]*width:\s*56px;/s);
  assert.match(css, /\.code-shell\.wrap-off\s+\.code-row\s*>\s*\.code-fold-btn,\s*\.code-shell\.wrap-off\s+\.code-row\s*>\s*\.code-fold-spacer\s*\{[^}]*left:\s*56px;/s);
  assert.match(css, /\.herdr-sb-v\s+\.herdr-sb-thumb\s*\{[^}]*width:\s*4px;/s);
  assert.match(css, /\.herdr-sb-h\s+\.herdr-sb-thumb\s*\{[^}]*height:\s*4px;/s);
  assert.match(html, /id="herdr-sb-v"/);
  assert.match(html, /id="herdr-sb-h"/);

  // 2. Normal-length files (<=2000 lines) omit is-large; huge files (>2000 lines) emit exact per-chunk block sizes
  const { window, app, shell, sbV, sbH, listeners, frames } = loadPreview();
  shell.clientHeight = 600;
  shell.clientWidth = 800;
  shell.scrollHeight = 2600;
  shell.scrollWidth = 800;
  shell.getBoundingClientRect = () => ({ top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600 });

  window.__herdrRender({
    kind: "code",
    docGen: 1,
    logicalId: "local:/repo/pg_search.py",
    filePath: "/repo/pg_search.py",
    text: Array.from({ length: 120 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n"),
  });
  assert.doesNotMatch(app.innerHTML, /class="code-shell wrap-off is-large"/);
  assert.doesNotMatch(app.innerHTML, /contain-intrinsic-block-size/);
  assert.equal(sbV.classList.contains("has-overflow"), true, "vertical pill scrollbar active when vertically scrollable");
  assert.equal(sbH.classList.contains("has-overflow"), false, "horizontal pill scrollbar hidden when all lines fit");

  for (const fn of frames.splice(0)) fn();
  // Simulate wide file scrolled both vertically and horizontally
  shell.scrollWidth = 1400;
  shell.scrollTop = 500;
  shell.scrollLeft = 420;
  listeners.get("document:scroll").fn({ target: shell });
  assert.equal(shell.classList.contains("scrolled-x"), true, "scrolled-x enables sticky gutter shadow");
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(sbH.classList.contains("has-overflow"), true, "horizontal pill scrollbar activates when content overflows");
  assert.match(sbV.thumb.style.transform, /translate3d\(0,\d+px,0\)/);
  assert.match(sbH.thumb.style.transform, /translate3d\(\d+px,0,0\)/);

  // Dragging vertical pill thumb updates shell.scrollTop smoothly
  const topBeforeDrag = shell.scrollTop;
  sbV.events.pointerdown({ button: 0, pointerId: 1, clientY: 120, target: sbV.thumb, preventDefault() {}, stopPropagation() {} });
  sbV.events.pointermove({ pointerId: 1, clientY: 220, preventDefault() {} });
  sbV.events.pointerup({ pointerId: 1 });
  assert.ok(shell.scrollTop > topBeforeDrag, "dragging vertical 4px pill thumb scrolls code shell");

  // Switching to another file resets BOTH scrollTop and scrollLeft (including rAF WebKit leak recovery)
  frames.length = 0;
  window.__herdrRender({
    kind: "code",
    docGen: 2,
    logicalId: "local:/repo/embedder.py",
    filePath: "/repo/embedder.py",
    text: Array.from({ length: 109 }, (_, i) => `val_${i + 1} = ${i}`).join("\n"),
  });
  assert.equal(shell.scrollTop, 0, "file switch resets scrollTop to 0");
  assert.equal(shell.scrollLeft, 0, "file switch resets scrollLeft to 0");
  assert.equal(shell.classList.contains("scrolled-x"), false, "file switch clears scrolled-x");

  // Simulate WebKit restoring stale scrollLeft before next animation frame
  shell.scrollLeft = 380;
  assert.ok(frames.length >= 1, "resetScrollNextFrame scheduled");
  for (const fn of frames.splice(0)) fn();
  assert.equal(shell.scrollLeft, 0, "resetScrollNextFrame clears leaked horizontal scrollLeft");

  // Huge file (>2000 lines) adds is-large with exact tail chunk height (not hardcoded 1680px)
  window.__herdrRender({
    kind: "code",
    docGen: 3,
    logicalId: "local:/repo/huge.py",
    filePath: "/repo/huge.py",
    text: Array.from({ length: 2010 }, (_, i) => `x_${i + 1} = ${i}`).join("\n"),
  });
  assert.match(app.innerHTML, /class="code-shell wrap-off is-large"/);
  assert.match(app.innerHTML, /contain-intrinsic-block-size:auto 215px/);
});
