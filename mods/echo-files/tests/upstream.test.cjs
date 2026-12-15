// The panel against stand-ins for Herdr. Nothing here starts an agent or opens an app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const FILES = ['settings.js', 'files/model.js', 'files/viewer-reads.js', 'files/probe.js', 'files/file-icons.js', 'files/preview-images.js', 'files/mermaid-preview.js', 'files/file-find.js', 'hig-ui.js', 'empty-state.js', 'material.js', 'views/ui.js', 'files/reads.js', 'actions/open.js', 'link.js', 'actions/outside.js', 'actions/agents.js', 'actions/menus.js', 'views/tree.js', 'views/image-viewport.js', 'views/pdf-viewport.js', 'views/pdf-pages.js', 'files/pdf-preview.js', 'views/viewer.js', 'views/file-find.js', 'views/context-menu.js', 'views/mentioned-files.js', 'notebook-code.js', 'main.js'];
// syntax.js keeps a scope of its own, as a module does: its languageOf isn't model.js's.
const lexer = fs.readFileSync(path.join(root, 'syntax.js'), 'utf8').replace(/^export /gm, '');
const NOTEBOOK_STUBS = `const canReadNotebook = () => false;
const notebookFileKey = (file) => JSON.stringify([file?.on ?? null, file?.root ?? null, file?.path ?? null]);
const notebookMethods = { resetNotebook() {}, readNotebook() {}, readNotebookSource() {}, notebookView() { return "notebook"; }, setNotebookView() {}, notebookBody() { return div(); } };
const isStructuredTextFile = () => false;
const isPythonStructuredFile = () => false;
const structuredMethods = { isStructuredCandidate() { return false; }, showsStructuredPreview() { return false; }, resetStructured() {}, structuredPreviewView() { return div(); } };
const isDocReaderFile = () => false;
const isRichBinaryFile = () => false;
const richPreviewMethods = { isRichCandidate() { return false; }, resetRich() { return Promise.resolve(); }, readRichFile() {}, richView() { return div(); } };
const isMediaPreviewFile = () => false;
const mediaPreviewMethods = { isMediaCandidate() { return false; }, resetMedia() { return Promise.resolve(); }, pauseMedia() {}, readMedia() {}, mediaView() { return div(); } };
const openAppsMethods = {};
const NATIVE_PREVIEW_KEY = "echo-files.native-preview";
const NATIVE_PROBE_KEY = "echo-files.native-probe";
const DOCK_ERROR_KEY = "echo-files.native-error";
const NATIVE_QUEUE_BUSY_MSG = "Preview command queue is busy; try again in a moment.";
const DOCK_SLOTS_KEY = "echo-files.dock-slots";
const DOCK_STATE_KEY = "echo-files.dock-state";
const nativePreviewEnabled = () => false;
const isOfficeQuickLookFile = () => false;
const isOfficeDocQuickLook = () => false;
const isOfficeSlideQuickLook = () => false;
const isQuickLookFile = () => false;
const isNativeMarkdownFile = () => false;
const isNativeImageFile = () => false;
const isNativeNotebookFile = () => false;
const isNativeCodeEligibleFile = () => false;
const isNativeEligibleForToggle = () => false;
const resolveNativeDocKind = () => null;
const readDockDocState = () => null;
const pendingDockCommandCount = () => 0;
const reconcileSharedBusyError = () => false;
const clearDockCommands = () => {};
const sendDockCommand = () => {};
const hostAppHome = () => "";
const hostWindow = () => null;
const paneOrder = () => "";
const geometryKeys = () => ({ key: "", cornerKey: "" });
const rememberDockSlot = () => {};
const forgetDockSlot = () => {};
const flushNativeDock = () => {};
class NativePreviewHostController { handleCommand() { return false; } update() {} close() { return Promise.resolve(); } }\n`;
const source = `const { highlightLines, tokenizeLine, syntaxColors, languageOf: lexerLanguage, WHOLE_FILE_LINES } = (() => {\n${lexer}\nreturn { highlightLines, tokenizeLine, syntaxColors, languageOf, WHOLE_FILE_LINES };\n})();\n` + NOTEBOOK_STUBS
  + FILES.map((f) => fs.readFileSync(path.join(root, f), 'utf8'))
    .join('\n')
    .replace(/^import\s+[\s\S]*?;$/gm, '')
    .replace(/^export default (\w+);$/m, 'globalThis.Mod = $1;')
    .replace(/^export \{ glassMaterial \};$/gm, '')
    .replace('const NBSP', 'const shortcutGlyph = shortcut;\nconst NBSP')
    .replace(/^export /gm, '')
  + '\nObject.assign(globalThis, { fileIcon, parseStatus, parseHunks, buildRows, highlightLines, tokenizeLine, lexerLanguage, viewable, languageOf, sortEntries, markdownBlocks, imageRowItems, mentionCandidates, resolvePath, isMarkdown, MAX_CHARS, PdfPreview, stepHit });';

const TREE = { '/repo': [['d', 'src'], ['f', 'b.md'], ['f', 'a.md']], '/repo/src': [['f', 'main.go']] };

function world({ copyImage, rm, renderPdf, renderMermaid, appHome = '/app', diff = '', layout = {}, mode, overlay = mode ? 'ov1' : undefined, viewer, file, target, origin, focused, panes, tree = TREE, physicalFolders = {}, status = ' M b.md\0M  src/main.go\0?? new.txt\0', editors = ['dev.zed.Zed'], top = '/repo', machine = null, cwd = '/repo', texts = {}, agents = [], known = [], sharedInit = {}, hcResult, storage = new Map(), autoPdfDecode = true, now } = {}) {
  const store = new Map(Object.entries(sharedInit));
  const ran = [], execs = [], sent = [], clipboard = [], closed = [], overlays = [], urls = [];
  const live = { layout, panes: panes ?? [{ pane: 'p1', tab: 'tab1', cwd }], focused: focused ?? { space: 's', tab: 'tab1', pane: 'p1', cwd }, agents, texts: { ...texts }, status, watches: [], pendingReads: [], commands: [], commandWaiter: null, holdDirectoryReads: false, holdGit: false, notifies: 0, spaces: [{ id: 's', active: true, folder: '/repo', machine, tabs: [{ id: 'tab1' }] }] };
  if (mode === 'viewer' && !focused) {
    const tab = sharedInit['echo-files.viewers']?.[viewer]?.tab;
    if (tab) {
      live.focused.tab = tab;
      live.spaces[0].tabs = [{ id: tab, active: true }];
    }
  }
  const timers = [];
  const afters = [];
  let clock = 0;
  const pending = [];
  const cx = {
    focus_handle: () => ({ focused: false, released: false, focus() { this.focused = true; }, is_focused() { return this.focused; }, release() { this.released = true; return true; } }), stop_propagation() { live.stopped = (live.stopped ?? 0) + 1; }, notify() { live.notifies++; },
    // Native spawn returns a Task, not a Promise — mod code must not chain it.
    spawn(fn) { const p = fn(cx); pending.push(p); return { cancel() {}, is_done() { return false; } }; },
    timer: {
      every: (_ms, fn) => timers.push(fn),
      after: (ms, fn) => { const task = { at: clock + ms, fn, canceled: false, cancel() { task.canceled = true; } }; afters.push(task); return task; },
    },
    write_to_clipboard: (text) => clipboard.push(text),
    open_url: (url) => urls.push(url),
  };
  function el() {
    const data = { nodes: [], handlers: {}, colors: [], styles: {} };
    const proxy = new Proxy(data, {
      get(t, k) {
        if (k in t) return t[k];
        if (k === 'child' || k === 'trigger' || k === 'content') return (c) => { t.nodes.push(c); return proxy; };
        if (k === 'children') return (c) => { t.nodes.push(...c); return proxy; };
        if (k === 'when') return (b, f) => { if (b) f(proxy); return proxy; };
        return (...a) => {
          if (k === 'id') t.elementId = a[0];
          if (k === 'text_color') t.colors.push(a[0]);
          if (k === 'on_click') t.handlers.click = a[0];
          if (k === 'on_item_click') t.handlers.item = a[0];
          if (k === 'on_item_secondary_click') t.handlers.secondary = a[0];
          if (k === 'on_link_click') t.handlers.link = a[0];
          if (k === 'on_open_change') t.handlers.open = a[0];
          if (k === 'on_selection_change') t.handlers.selection = a[0];
          if (k === 'on_action') (t.actions ??= {})[a[0]] = a[1];
          if (k === 'on_mouse_down') t.handlers[`down-${a[0]}`] = a[1];
          if (k === 'on_mouse_up') t.handlers[`up-${a[0]}`] = a[1];
          if (k === 'on_pinch' || k === 'on_scroll_wheel' || k === 'on_mouse_move' || k === 'on_hover' || k === 'on_size_change' || k === 'on_key_down') t.handlers[k] = a[0];
          t.styles[k] = a;
          return proxy;
        };
      },
    });
    return proxy;
  }
  const state = (o = {}) => ({ text: o.value ?? '', opts: o, sets: 0, handlers: {}, value() { return this.text; }, set_value(v) { this.text = v; this.sets++; }, on(ev, fn) { this.handlers[ev] = fn; return true; }, focus() { this.focused = true; }, set_selected_range(r) { this.range = r; this.ranges = (this.ranges ?? 0) + 1; }, release() { this.released = true; } });
  let pdfRenders = 0, pdfSessions = 0;
  const renderPdfDefault = (a) => {
    if (a[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: `pdf-view-session${++pdfSessions}` }) };
    if (a[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    const page = Number(a[3]);
    if (a[4] === 'v1' && Number(a[5]) > 0 && page === Number(a[6])) return { code: 0, stdout: JSON.stringify({ same: true }) };
    return { code: 0, stdout: JSON.stringify({ version: 'v1', page, total: 2, asset: `cache/echo-files/${a[7]}/pdf-p${page}-n${++pdfRenders}.png` }) };
  };
  const context = {
    checking: () => false,
    Background: { linear_gradient: (...args) => args },
      PathBuilder: {
        fill: () => (() => { const path = { add_polygon: () => path, move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, build: () => ({}) }; return path; })(),
        stroke: () => (() => { const path = { add_polygon: () => path, move_to: () => path, arc_to: () => path, line_to: () => path, close: () => path, build: () => ({}) }; return path; })(),
      },
    View: class {}, div: el, svg: (p) => { const e = el(); e.child(`svg:${p}`); return e; }, image: (p) => { const e = el(); e.child(`image:${p}`); return e; }, h_flex: el, v_flex: el,
    Popover: { new: (id) => el().id(id) }, EmptyButton: { new: (id) => el().id(id) }, Textarea: { new: () => el() }, TextareaState: { new: state },
    Scrollbar: { vertical: (id) => Object.assign(el(), { scrollTarget: id }) }, TextView: { markdown: (id, text) => el().id(id).child(`md:${text}`), html: (id, text) => el().id(id).child(text) }, Input: { new: () => el() }, InputState: { new: state }, VirtualListScrollHandle: { new: () => ({ calls: [], scroll_to_item(i, s) { this.calls.push([i, s]); }, scroll_to_bottom() {}, release() { this.released = true; return true; } }) }, ScrollHandle: { new: () => ({ calls: [], scroll_to_item(i) { this.calls.push(i); }, release() { this.released = true; } }) }, v_virtual_list: (_id, count, sizes, key, render) => { const e = el().id(_id === 'pdf-pages-list' || _id === 'files-list' ? _id : 'viewer-list'); if (Array.isArray(sizes) && sizes.length !== count) throw new Error('sizes'); for (let i = 0; i < count; i++) key(i); e.children(render({ start: 0, end: Math.min(count, 60) })); return e; }, Editor: { new: (s) => el().child(s.text) }, EditorState: { new: (o) => { const s = state(o); context.lastCode = s; return s; } },
    theme: () => Object.fromEntries("surface background raised hover selected chrome popover muted dim foreground working blocked done idle input border solid solid_foreground accent selection ansi1 ansi2 ansi3 ansi4 ansi5 ansi6".split(" ").map(key => [key, `#${key}`])),
    settings: () => ({ font_family: 'Code', font_size: 14 }), window: Object.assign(() => ({ platform: 'macos', visible: live.visible !== false }), { paint_path: () => el() }), appWindow: () => ({ platform: 'macos', visible: live.visible !== false }),
    props: () => ({ mode, viewer, file, target, space: 's', overlay, ...(origin === undefined ? {} : { origin }) }),
    spaces: () => live.spaces,
    panes: () => live.panes, focused: () => live.focused, agents: () => live.agents,
    shared: (k) => store.get(k), setShared: (k, v) => { store.set(k, v); return null; },
    run: (name, args) => {
      ran.push([name, JSON.parse(JSON.stringify(args))]);
      if (name === 'tab.new' && args.mod) live.panes.push({ pane: `p${live.panes.length + 1}`, tab: `tab${live.panes.length + 1}`, mod: args.mod });
    },
    openOverlay: (spec) => { overlays.push(JSON.parse(JSON.stringify(spec))); return 'ov1'; }, closeOverlay: (id) => closed.push(id),
    layout: () => live.layout, appHome: () => appHome, home: () => '/home/u',
    nextCommand: () => (live.commands.length ? Promise.resolve(live.commands.shift()) : new Promise((r) => (live.commandWaiter = r))),
    watchFolder: (folder) => {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      const record = { root: folder, promise, done: false, resolve: (paths) => { record.done = true; resolve(paths); } };
      promise.cancel = () => record.resolve([]);
      live.watches.push(record);
      return promise;
    },
    readTextFile: async (p) => { if (p.endsWith('echo-git/mod.json')) return '{}'; if (live.texts[p] instanceof Error) throw live.texts[p]; return live.texts[p] ?? null; },
    knownAgents: async () => known,
    hc: async (args) => { sent.push(args); return hcResult ?? { code: 0, stdout: '', stderr: '' }; },
    exec: async (bin, args, options) => {
      execs.push([bin, ...args]);
      if (bin === 'sh' && args[2] === 'copy-image') return typeof copyImage === 'function' ? copyImage(args) : copyImage ?? { code: 0 };
      if (bin === 'sh' && args[2] === 'mentioned-files') {
        const paths = args.slice(4);
        return { code: 0, stdout: [top, ...paths, ''].join('\0') };
      }
      if (bin === '/usr/bin/python3' && args[0] === '-c' && String(args[1]).includes('os.path.realpath')) {
        const target = physicalFolders[args[2]] ?? args[2];
        const base = physicalFolders[args[3]] ?? args[3];
        return { code: 0, stdout: `${target}\0${base}` };
      }
      if (bin === 'python3' && args[0] === '-B' && args[1]?.endsWith('/render_pdf.py')) return typeof renderPdf === 'function' ? renderPdf(args) : renderPdf ?? renderPdfDefault(args);
      if (bin === 'python3' && args[0] === '-B' && args[1]?.endsWith('/render_mermaid.py')) return typeof renderMermaid === 'function' ? renderMermaid(args) : renderMermaid ?? { code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-t0000000.png', width: 120, height: 80 }) };
      if (bin === 'rm' && rm) return typeof rm === 'function' ? rm(args) : rm;
      if (bin === 'sh') {
        const path = args.at(-1), physical = physicalFolders[path] ?? path;
        const entries = (tree[physical] ?? []).map(([kind, name]) => `${kind}\0${name}\0`).join('');
        const result = { code: 0, stdout: args[2] === 'files' ? `${physical}\0${entries}` : entries };
        if (args[2] === 'files' && live.holdDirectoryReads) return new Promise((res, rej) => live.pendingReads.push({ result, resolve: res, reject: rej }));
        return result;
      }
      if (bin === 'mdfind') return { code: 0, stdout: editors.some((b) => args[0].includes(b)) ? '/Apps/It.app\n' : '' };
      if (bin === 'git') {
        const result = args[0] === 'rev-parse'
          ? (top ? { code: 0, stdout: `${top}\n` } : { code: 128, stdout: '' })
          : { code: 0, stdout: args.includes('diff') ? diff : live.status };
        if (live.holdGit) return new Promise((res) => live.pendingReads.push({ result, resolve: res }));
        return result;
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) }, console,
    // Gesture tests can use the timer clock or supply their own time.
    ...(now ? { Date: class extends Date { static now() { return now(clock); } } } : {}),
  };
  vm.createContext(context);
  context.herdr = context;
  vm.runInContext(source, context);
  // Mock PDF PNGs are natively decodable here: a staged candidate's probe
  // would report a positive size at the next layout, which the harness does
  // not run — so autoPdfDecode finishes it inside present(). Targeted tests
  // pass false to drive the probe's on_size_change themselves. This wrapper
  // is the raster-ready/native-paint-ready seam, never a production flag.
  if (autoPdfDecode) {
    const original = context.PdfPreview.prototype.present;
    context.PdfPreview.prototype.present = function present(page, asset, cx) {
      original.call(this, page, asset, cx);
      if (this.decode) this.finishDecode(this.decode, { width: 1, height: 1 }, cx);
    };
  }
  const mod = new context.Mod();
  mod.init({}, cx);
  const flush = async () => { for (let i = 0; i < 25; i++) await new Promise(setImmediate); };
  const advance = async (ms) => {
    const end = clock + ms;
    for (;;) {
      const due = afters.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      afters.splice(afters.indexOf(due), 1);
      clock = due.at;
      if (!due.canceled) { due.fn(cx); await flush(); }
    }
    clock = end;
    await flush();
  };
  const emitWatch = async (paths) => {
    const record = live.watches.findLast((w) => !w.done && w.root === mod.root);
    assert.ok(record, 'no pending folder watch');
    record.resolve(paths);
    await flush();
  };
  const releaseRead = async (read = live.pendingReads[0], result = read?.result) => {
    assert.ok(read, 'no held directory read');
    live.pendingReads.splice(live.pendingReads.indexOf(read), 1);
    read.resolve(result);
    await flush();
  };
  const pushCommand = (command) => {
    if (live.commandWaiter) { const waiter = live.commandWaiter; live.commandWaiter = null; waiter(command); }
    else live.commands.push(command);
  };
  return { mod, cx, store, ran, execs, sent, clipboard, closed, overlays, urls, live, context, flush, storage, afters, advance, emitWatch, releaseRead, pushCommand, tick: () => { for (const fn of timers) fn(cx); } };
}
const ready = async (o) => { const h = world(o); await h.flush(); return h; };
const find = (node, id) => (node?.elementId === id ? node : node?.nodes?.map((n) => find(n, id)).find(Boolean));
const findPrefix = (node, prefix) => (node?.elementId?.startsWith?.(prefix) ? node : node?.nodes?.map((n) => findPrefix(n, prefix)).find(Boolean));
const strings = (node) => (typeof node === 'string' ? node : (node?.nodes ?? []).map(strings).join(' '));
const settleDisclosures = async (h) => {
  for (let pass = 0; pass < 4; pass++) {
    const marker = findPrefix(h.mod.render(), 'files-disclosure-');
    if (!marker?.handlers?.on_size_change) break;
    marker.handlers.on_size_change({}, h.cx);
    await h.advance(200);
  }
};
const click = (h, id, event = { click_count: 1 }) => {
  const tree = h.mod.render();
  const node = find(tree, id);
  assert.ok(node, `no ${id}`);
  if (id.startsWith('files-row-')) {
    assert.equal(node.handlers.click, undefined, `${id} must not register a per-row click handler inside v_virtual_list`);
    const list = find(tree, 'files-list');
    assert.ok(list?.handlers.item, `${id} isn't clickable`);
    find(tree, 'files-list-body')?.handlers?.['down-left']?.(event, h.cx);
    return list.handlers.item(id, h.cx);
  }
  assert.ok(node.handlers.click, `${id} isn't clickable`);
  return node.handlers.click(event, h.cx);
};
const tabs = (h) => h.ran.filter(([n]) => n === 'tab.new');
const viewers = (h) => Object.values(h.store.get('echo-files.viewers') ?? {});
const AGENT = (address, over = {}) => ({ address, space: 's', tab_name: `Agent ${address}`, status: 'idle', program: { key: 'claude' }, ...over });
const CLAUDE = { key: 'claude', name: 'Claude Code', run: ['claude'], installed: true };

test('the tree lists folders first, opens lazily and marks what changed', async () => {
  const h = await ready();
  const list = strings(find(h.mod.render(), 'files-list'));
  assert.match(list, /src[\s\S]*a\.md[\s\S]*b\.md M/);
  assert.equal(find(h.mod.render(), 'files-row-src/main.go'), undefined);
  click(h, 'files-row-src');
  await h.flush();
  await settleDisclosures(h);
  assert.match(strings(find(h.mod.render(), 'files-row-src/main.go')), /main\.go M/);
  click(h, 'files-row-src');
  assert.equal(find(h.mod.render(), 'files-row-src/main.go'), undefined);
});

const HIDDEN_TREE = {
  '/repo': [['d', 'src'], ['f', '.hidden.md'], ['d', '.hidden-folder'], ['d', '.git'], ['f', 'visible.md'], ['f', 'a.b']],
  '/repo/src': [['f', '.nested'], ['f', 'main.py']],
  '/repo/.hidden-folder': [['f', 'visible.md']],
};

test('hidden names stay out until the eye toggle shows them, and the choice persists', async () => {
  const h = await ready({ tree: HIDDEN_TREE, top: null, status: '' });
  const row = (id) => find(h.mod.render(), `files-row-${id}`);
  assert.ok(row('visible.md'));
  assert.ok(row('a.b'), 'a dot inside a name is not hidden');
  for (const n of ['.hidden.md', '.hidden-folder', '.git']) assert.equal(row(n), undefined, n);
  const off = find(h.mod.render(), 'files-hidden');
  assert.deepEqual(off.styles.accessibility_label, ['Show hidden files and folders']);
  assert.equal(off.styles.bg, undefined, 'not highlighted while off');

  const reads = h.execs.length;
  click(h, 'files-hidden');
  assert.equal(h.execs.length, reads, 'the toggle re-reads nothing');
  for (const n of ['.hidden.md', '.hidden-folder', '.git']) assert.ok(row(n), n);
  const on = find(h.mod.render(), 'files-hidden');
  assert.deepEqual(on.styles.accessibility_label, ['Hide hidden files and folders']);
  assert.deepEqual(on.styles.bg, ['#selected']);
  assert.equal(h.storage.get('echo-files.show-hidden'), 'true');

  click(h, 'files-row-.hidden-folder');
  await h.flush();
  await settleDisclosures(h);
  assert.ok(row('.hidden-folder/visible.md'), 'an expanded hidden folder lists its children');
  click(h, 'files-hidden');
  assert.equal(row('.hidden-folder'), undefined);
  assert.equal(row('.hidden-folder/visible.md'), undefined, 'the hidden subtree goes with it');
  assert.ok(h.mod.folders.has('.hidden-folder'), 'expansion stays cached');

  click(h, 'files-row-src');
  await h.flush();
  await settleDisclosures(h);
  assert.ok(row('src/main.py'));
  assert.equal(row('src/.nested'), undefined, 'a nested hidden name is filtered too');

  const again = h.execs.length;
  click(h, 'files-hidden');
  assert.equal(h.execs.length, again, 'showing again still re-reads nothing');
  assert.ok(row('.hidden-folder/visible.md'), 'the expanded hidden subtree is restored');
  assert.ok(row('.git'));

  const next = await ready({ tree: HIDDEN_TREE, top: null, status: '', storage: h.storage });
  assert.ok(find(next.mod.render(), 'files-row-.git'), 'the setting survives a new sidebar');
  const remote = await ready({ tree: HIDDEN_TREE, top: null, status: '', machine: 'box' });
  assert.equal(find(remote.mod.render(), 'files-row-.git'), undefined, 'remote folders filter the same');
});

test('the real directory script lists hidden names and .git, never . or ..', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bf list '));
  fs.mkdirSync(path.join(tmp, '.git'));
  fs.mkdirSync(path.join(tmp, '.hidden-dir'));
  fs.writeFileSync(path.join(tmp, '.dotfile'), '');
  fs.writeFileSync(path.join(tmp, 'visible.txt'), '');
  try {
    const h = await ready({ cwd: tmp, top: null, status: '', tree: { [tmp]: [] } });
    const call = h.execs.find(([bin, ...args]) => bin === 'sh' && args.includes('files'));
    const out = spawnSync('sh', ['-c', call[2], 'files', tmp], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const [folder, ...entries] = out.stdout.split('\0');
    assert.equal(folder, fs.realpathSync(tmp));
    const names = entries.filter((_, i) => i % 2 === 1);
    assert.ok(names.includes('.git'));
    assert.ok(names.includes('.hidden-dir'));
    assert.ok(names.includes('.dotfile'));
    assert.ok(names.includes('visible.txt'));
    assert.ok(!names.includes('.'));
    assert.ok(!names.includes('..'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a changed file and a folder holding one are coloured by what happened', async () => {
  const h = await ready();
  const color = (id) => { const seen = []; const walk = (n) => { if (n?.colors) seen.push(...n.colors); (n?.nodes ?? []).forEach(walk); }; walk(find(h.mod.render(), id)); return seen; };
  assert.ok(color('files-row-b.md').includes('#blocked'), 'edited');
  assert.ok(!color('files-row-a.md').includes('#blocked'), 'unchanged stays plain');
  assert.ok(color('files-row-src').includes('#blocked'), 'a folder holding a change');
  const added = await ready({ status: '?? a.md\0D  b.md\0' });
  const of = (id) => { const seen = []; const walk = (n) => { if (n?.colors) seen.push(...n.colors); (n?.nodes ?? []).forEach(walk); }; walk(find(added.mod.render(), id)); return seen; };
  assert.ok(of('files-row-a.md').includes('#ansi2'), 'new');
  assert.ok(of('files-row-b.md').includes('#ansi1'), 'gone');
});

test('the title names the folder in plain muted text, and there is no Changed tab', async () => {
  const h = await ready({ cwd: '/work/trailhead', tree: { '/work/trailhead': [] } });
  assert.match(strings(find(h.mod.render(), 'files-title')), /Files\s+trailhead/);
  assert.equal(find(h.mod.render(), 'files-tab-changed'), undefined);
  const long = await ready({ cwd: `/work/${'x'.repeat(40)}`, tree: {} });
  assert.match(strings(find(long.mod.render(), 'files-title')), /x{28}…/);
});

test('a focused original Files pane is followed through the original registry, read-only', async () => {
  const file = { path: '/A/doc.md', root: '/A' };
  const original = { v: { space: 's', tab: 'tab1', file, preview: true } };
  const h = await ready({ sharedInit: { 'better-files.viewers': original } });
  h.live.panes = [{ pane: 'p1', tab: 'tab1', mod: 'better-files' }];
  h.live.focused = { space: 's', tab: 'tab1', pane: 'p1' };
  h.mod.refresh(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A', "the clone's tree follows the original pane's file");

  h.live.panes = [{ pane: 'p2', tab: 'tab1', cwd: '/B' }];
  h.live.focused = { space: 's', tab: 'tab1', pane: 'p2', cwd: '/B' };
  h.mod.refresh(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B', 'a terminal moves the tree again');

  h.live.panes = [{ pane: 'p1', tab: 'tab1', mod: 'better-files' }];
  h.live.focused = { space: 's', tab: 'tab1', pane: 'p1' };
  h.mod.refresh(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A', 'refocusing the original pane returns to its file');
  assert.deepEqual(h.store.get('better-files.viewers'), original, 'the original registry is read, never written');
});

test('a space switch paints the destination at once — never the old rows', async () => {
  const h = await ready({
    tree: { '/repo': [['f', 'only-A.txt']], '/B': [['f', 'only-B.txt']] },
    top: null,
  });
  assert.match(strings(find(h.mod.render(), 'files-list')), /only-A\.txt/);
  h.mod.treeError = 'stale read failure';
  h.live.holdGit = true;
  // Space A → B while focus still reports the old space.
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [{ id: 't2' }] }];
  const execsAt = h.execs.length;
  const frame = h.mod.render();
  const body = find(frame, 'files-list');
  assert.match(strings(find(frame, 'files-title')), /Files\s+B/, 'the badge already names the destination');
  assert.ok(find(frame, 'files-switch-placeholder'), 'a quiet placeholder stands in');
  assert.ok(!strings(body).includes('only-A.txt'), 'no old rows leak through');
  assert.ok(!strings(frame).includes('stale read failure'), 'the old error does not leak through');
  assert.ok(!find(frame, 'files-folder-trigger'), 'the previous root has no open-folder trigger');
  assert.equal(h.execs.length, execsAt, 'the switch render does no IO');
  // The keyed post-layout marker schedules exactly one destination read.
  const keyB = h.mod.placeKey();
  const marker = find(frame, `files-follow-${keyB}`);
  assert.ok(marker, 'a per-location post-layout marker is mounted');
  marker.handlers.on_size_change({}, h.cx);
  marker.handlers.on_size_change({}, h.cx); // repeated callbacks still start one read
  assert.equal(h.execs.length, execsAt, 'the layout callback leaves IO to the task');
  await h.advance(0);
  // Root rows are up even while the Git read is still pending.
  assert.match(strings(find(h.mod.render(), 'files-list')), /only-B\.txt/, 'B rows paint before Git settles');
  assert.ok(!find(h.mod.render(), 'files-switch-placeholder'), 'the placeholder is gone after the first root load');
  const dirReads = h.execs.filter((e) => e[0] === 'sh' && e[3] === 'files' && e.at(-1) === '/B');
  assert.equal(dirReads.length, 1, 'exactly one directory read, against the B directory');
  assert.equal(h.mod.root, '/B');
  assert.equal(h.mod.treeError, null, 'the stale error is cleared by the new read');
  await h.releaseRead(); // let Git finish
  h.live.holdGit = false;
});

test('a warm tree keeps its rows when Herdr reports the canonical folder mid-read', async () => {
  const alias = '/tmp/fixture', physical = '/private/tmp/fixture';
  const h = await ready({
    tree: { '/repo': [['f', 'origin.txt']], [physical]: [['f', 'stable.txt']] },
    physicalFolders: { [alias]: physical },
    top: null,
  });
  const inactive = { id: 'scratch', active: false, folder: alias, machine: null, tabs: [] };
  h.live.spaces.push(inactive);
  h.tick();
  await h.flush();

  h.live.spaces = [{ ...inactive, active: true }];
  h.live.holdDirectoryReads = true;
  let frame = h.mod.render();
  assert.ok(find(frame, 'files-row-stable.txt'), 'the warmed row paints on the first frame');
  const key = h.mod.placeKey();
  find(frame, `files-follow-${key}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.live.pendingReads.length, 1);
  h.live.spaces = [{ ...inactive, active: true, folder: physical }];
  frame = h.mod.render();
  assert.equal(h.mod.placeKey(), key);
  assert.ok(find(frame, 'files-row-stable.txt'));
  assert.equal(find(frame, 'files-switch-placeholder'), undefined);
  await h.releaseRead();
  frame = h.mod.render();
  assert.ok(find(frame, 'files-row-stable.txt'));
  assert.equal(h.mod.treeMotion.effects.size, 0, 'the native path spelling does not seed a row fade');
});

test('a dropped switch frame cannot start a stale read, and stale rows go inert', async () => {
  const h = await ready({
    tree: {
      '/repo': [['f', 'only-A.txt'], ['d', 'dirA']],
      '/B': [['f', 'only-B.txt']],
      '/C': [['f', 'only-C.txt'], ['f', 'only-A.txt']],
    },
    top: null,
  });
  const frameA = h.mod.render();
  const rowA = find(frameA, 'files-row-only-A.txt');
  const listA = find(frameA, 'files-list');
  assert.ok(rowA);
  assert.equal(rowA.handlers.click, undefined, 'virtualized tree rows carry no per-row click handler');
  assert.ok(listA?.handlers.item);
  // A → B paints the marker; C wins before B's layout callback lands.
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [] }];
  const frameB = h.mod.render();
  const markerB = find(frameB, `files-follow-${h.mod.placeKey()}`);
  assert.ok(markerB);
  h.live.spaces = [{ id: 's3', active: true, folder: '/C', machine: null, tabs: [] }];
  const execsAt = h.execs.length;
  markerB.handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.execs.length, execsAt, 'the dropped B frame starts no read');
  assert.equal(h.mod.root, '/repo', 'still committed to A');
  const frameC = h.mod.render();
  find(frameC, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.mod.root, '/C');
  assert.match(strings(find(h.mod.render(), 'files-list')), /only-C\.txt/);
  // The captured A list handler is inert — C even has a file of the same name.
  const ranAt = h.ran.length, execsAt2 = h.execs.length, overlaysAt = h.overlays.length;
  listA.handlers.item('files-row-only-A.txt', h.cx);
  listA.handlers.secondary('files-row-only-A.txt', {}, h.cx);
  assert.equal(h.ran.length, ranAt, 'a stale row opens no tab');
  assert.equal(h.execs.length, execsAt2, 'a stale row issues no IO');
  assert.equal(h.overlays.length, overlaysAt, 'a stale row opens no menu');
});

test('a same-folder background refresh keeps painted rows; a space with no folder shows the empty state', async () => {
  const h = await ready({
    tree: { '/repo': [['f', 'only-A.txt']], '/B': [['f', 'only-B.txt']] },
    top: null,
  });
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [] }];
  const frameB = h.mod.render();
  find(frameB, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.match(strings(find(h.mod.render(), 'files-list')), /only-B\.txt/);
  // A held background read over the same root never blanks the painted rows.
  h.live.holdDirectoryReads = true;
  h.mod.refresh(h.cx);
  const held = h.mod.render();
  assert.match(strings(find(held, 'files-list')), /only-B\.txt/, 'existing rows stay during the refresh');
  await h.releaseRead();
  h.live.holdDirectoryReads = false;
  await h.flush();
  // Switching to a space without a folder lands on the no-files message.
  h.live.spaces = [{ id: 's3', active: true, machine: null, tabs: [] }];
  const frameEmpty = h.mod.render();
  const bodyEmpty = find(frameEmpty, 'files-no-folder');
  assert.match(strings(bodyEmpty), /No Folder/);
  assert.ok(!strings(bodyEmpty).includes('only-B.txt'));
  find(frameEmpty, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.mod.root, undefined);
  assert.match(strings(find(h.mod.render(), 'files-no-folder')), /No Folder/);
});

test('a cold first read stays quiet for 300 ms, and the hint dies with the session', async () => {
  const h = await ready({ tree: { '/repo': [['f', 'a.md']], '/B': [['f', 'b.md']], '/C': [['f', 'c.md']] }, top: null, status: '' });
  h.live.holdDirectoryReads = true;
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [] }];
  const first = h.mod.render();
  const body = find(first, 'files-list');
  assert.ok(find(first, 'files-switch-placeholder'), 'a quiet placeholder stands in');
  assert.ok(!strings(body).includes('Reading folder…'), 'no Loading text before the hint');
  assert.ok(!strings(body).includes('a.md'), 'no old rows, ever');
  find(first, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.live.pendingReads.length, 1, 'the cold B read is in flight');
  const bHint = h.afters.at(-1);
  await h.advance(299);
  assert.ok(!strings(h.mod.render()).includes('Reading folder…'), 'still quiet at 299 ms');
  await h.advance(1);
  assert.ok(strings(h.mod.render()).includes('Reading folder…'), 'the hint appears once the wait is real');
  h.live.holdGit = true;
  await h.releaseRead(); // B's directory read; Git is still held behind it
  assert.match(strings(find(h.mod.render(), 'files-list')), /b\.md/, 'B rows land before Git settles');
  assert.ok(!strings(h.mod.render()).includes('Reading folder…'), 'the hint is gone once rows land');
  // A switch retires hint work with its session — even a late-fired callback.
  h.live.spaces = [{ id: 's3', active: true, folder: '/C', machine: null, tabs: [] }];
  const cFrame = h.mod.render();
  find(cFrame, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  bHint.fn(h.cx); // the stale callback, delivered after the switch
  assert.ok(!h.mod.treeSession.showHint, 'a stale hint cannot surface inside C');
  await h.advance(299);
  assert.ok(!strings(h.mod.render()).includes('Loading'), "C's countdown is its own");
  await h.advance(1);
  assert.ok(strings(h.mod.render()).includes('Reading folder…'), 'C hints on its own clock');
  h.live.holdGit = false;
  h.live.holdDirectoryReads = false;
  await h.releaseRead(); // B's stale Git read: dropped by its dead session
  await h.releaseRead(); // C's directory read
  assert.match(strings(find(h.mod.render(), 'files-list')), /c\.md/);
  assert.ok(!strings(h.mod.render()).includes('Reading folder…'), 'the hint is gone once rows land');
});

test('a revisited space paints its cached rows at once, then revalidates', async () => {
  const tree = { '/repo': [['f', 'only-A.txt'], ['d', 'dirA']], '/repo/dirA': [['f', 'inner.txt']], '/B': [['f', 'only-B.txt']] };
  const h = await ready({ tree, top: null, status: '' });
  // Expand a folder on A so the cached listing carries the child rows too.
  click(h, 'files-row-dirA');
  await h.flush();
  await settleDisclosures(h);
  assert.match(strings(find(h.mod.render(), 'files-list')), /inner\.txt/);
  // Visit B so A is cached, then mutate what a re-read will find.
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [] }];
  find(h.mod.render(), `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.match(strings(find(h.mod.render(), 'files-list')), /only-B\.txt/);
  tree['/repo'] = [['f', 'renamed.txt'], ['d', 'dirA']];
  tree['/repo/dirA'] = [['f', 'renamed-inner.txt']];
  h.live.spaces = [{ id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1' }] }];
  h.live.holdDirectoryReads = true;
  const execsAt = h.execs.length;
  const back = h.mod.render();
  const bodyBack = strings(find(back, 'files-list'));
  assert.match(bodyBack, /only-A\.txt/, 'the first returning frame is already the destination');
  assert.match(bodyBack, /inner\.txt/, 'the expanded folder comes back with its rows');
  assert.ok(!bodyBack.includes('only-B.txt'), 'no B rows mix into A');
  assert.equal(h.execs.length, execsAt, 'the cached frame reads nothing');
  // The cached frame's rows are inert until the post-layout commit.
  const ranAt = h.ran.length, overlaysAt = h.overlays.length;
  const listBack = find(back, 'files-list');
  listBack.handlers.item('files-row-only-A.txt', h.cx);
  listBack.handlers.secondary('files-row-only-A.txt', {}, h.cx);
  assert.equal(h.ran.length, ranAt, 'a cached row opens nothing');
  assert.equal(h.overlays.length, overlaysAt, 'a cached row opens no menu');
  find(back, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  // The revalidation holds: rows stay up; releasing it shows the new names.
  assert.equal(h.live.pendingReads.length, 1, 'the re-read runs behind the cached rows');
  await h.releaseRead();
  const refreshed = h.mod.render();
  const listRefreshed = find(refreshed, 'files-list');
  assert.match(strings(listRefreshed), /renamed\.txt/, 'the fresh listing paints on arrival');
  const leaving = find(refreshed, 'files-departing-only-A.txt');
  assert.ok(leaving, 'the removed row stays in its slot while fading');
  assert.equal(leaving.handlers.click, undefined);
  assert.equal(leaving.handlers['down-right'], undefined);
  listRefreshed.handlers.item('files-departing-only-A.txt', h.cx);
  listRefreshed.handlers.secondary('files-departing-only-A.txt', {}, h.cx);
  assert.equal(h.ran.length, ranAt, 'the outgoing row cannot open a file');
  assert.equal(h.overlays.length, overlaysAt, 'the outgoing row cannot open a menu');
  find(refreshed, `files-refresh-${h.mod.treeMotion.token}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  await h.advance(120);
  await h.advance(140);
  assert.ok(!strings(find(h.mod.render(), 'files-list')).includes('only-A.txt'));
  h.live.holdDirectoryReads = false;
  await h.releaseRead(); // dirA's expanded read, still queued behind the root
  assert.match(strings(find(h.mod.render(), 'files-list')), /renamed-inner\.txt/);
  // The same path under another space is its own key: no borrowed expansion.
  h.live.spaces = [{ id: 's3', active: true, folder: '/repo', machine: null, tabs: [] }];
  const cFrame = h.mod.render();
  find(cFrame, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  const bodyC = strings(find(h.mod.render(), 'files-list'));
  assert.match(bodyC, /renamed\.txt/);
  assert.ok(!bodyC.includes('renamed-inner.txt'), "space C does not inherit A's expansion");
});

test('a failed revalidation discards the cached rows for the real error', async () => {
  const h = await ready({ tree: { '/repo': [['f', 'a.md']], '/B': [['f', 'b.md']] }, top: null, status: '' });
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [] }];
  find(h.mod.render(), `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  h.live.spaces = [{ id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1' }] }];
  h.live.holdDirectoryReads = true;
  const back = h.mod.render();
  assert.match(strings(find(back, 'files-list')), /a\.md/, 'the cached A listing paints first');
  find(back, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  h.live.pendingReads[0].reject(new Error('the folder is gone'));
  await h.flush();
  const settled = h.mod.render();
  assert.ok(strings(settled).includes('the folder is gone'), 'the real error shows');
  assert.ok(!strings(find(settled, 'files-list')).includes('a.md'), 'stale rows cannot stand in for an error');
  assert.equal(h.mod.entries.has(''), false);
});

test('inactive local spaces are warmed one read per tick, never remote ones', async () => {
  const tree = { '/repo': [['f', 'a.md']], '/B': [['f', 'b.md']], '/C': [['f', 'c.md']] };
  const h = await ready({ tree, top: null, status: '' });
  h.live.spaces = [
    { id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1', active: true }] },
    { id: 's2', active: false, folder: '/B', machine: null, tabs: [{ id: 'tB' }] }, // no active flag: the first tab stands in
    { id: 's3', active: false, folder: '/C', machine: 'remote1', tabs: [{ id: 'tC', active: true }] },
    { id: 's4', active: false, folder: '/R', machine: null, tabs: [{ id: 'tF', active: true }] },
  ];
  // A lone Files pane without focus or a cwd still says what it backs: this
  // one shows a remote file, so the space offers no local folder to warm.
  h.live.panes.push({ pane: 'pf', tab: 'tF', mod: 'echo-files' });
  h.store.set('echo-files.viewers', {
    vr: { space: 's4', tab: 'tF', file: { path: '/R/x.md', root: '/R', on: 'remote9' }, preview: false },
  });
  const reads = () => h.execs.filter((e) => e[0] === 'sh' && e[3] === 'files').map((e) => e.at(-1));
  const base = reads().length;
  h.tick();
  await h.flush();
  assert.deepEqual(reads().slice(base), ['/B'], 'one candidate per tick — the local space only');
  h.tick();
  h.tick();
  await h.flush();
  assert.deepEqual(reads().slice(base), ['/B'], 'tried keys and remote machines are not re-read');
  // The warm listing greets the switch even while the revalidation is held.
  h.live.holdDirectoryReads = true;
  h.live.spaces = h.live.spaces.map((s) => ({ ...s, active: s.id === 's2' }));
  const frame = h.mod.render();
  assert.match(strings(find(frame, 'files-list')), /b\.md/, 'the warm listing paints at once');
  find(frame, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.live.pendingReads.length, 1, 'the live revalidation still runs behind the rows');
  await h.releaseRead();
  assert.match(strings(find(h.mod.render(), 'files-list')), /b\.md/);
});

test('warming covers at most six destinations and never retries a failure', async () => {
  const tree = { '/repo': [['f', 'a.md']] };
  for (let i = 0; i < 8; i++) tree[`/w${i}`] = [['f', `w${i}.md`]];
  const h = await ready({ tree, top: null, status: '' });
  h.live.spaces = [
    { id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1', active: true }] },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, active: false, folder: `/w${i}`, machine: null, tabs: [{ id: `t${i}`, active: true }] })),
  ];
  const reads = () => h.execs.filter((e) => e[0] === 'sh' && e[3] === 'files').map((e) => e.at(-1));
  // A foreground read in flight postpones warming entirely.
  h.live.holdDirectoryReads = true;
  h.mod.refresh(h.cx, true);
  h.tick();
  assert.equal(h.live.pendingReads.length, 1, 'the busy foreground owns the read slot');
  await h.releaseRead();
  h.tick();
  assert.equal(h.live.pendingReads.length, 1, 'one warm read at a time');
  h.tick();
  assert.equal(h.live.pendingReads.length, 1, 'a second tick cannot overlap the first');
  h.live.pendingReads[0].reject(new Error('gone')); // a failed warm is dropped, not kept
  await h.flush();
  h.live.holdDirectoryReads = false;
  for (let i = 0; i < 10; i++) { h.tick(); await h.flush(); }
  assert.deepEqual(reads().slice(-6), ['/w0', '/w1', '/w2', '/w3', '/w4', '/w5'],
    'at most six local destinations, each exactly once — the failed one never again');
  assert.ok(!reads().includes('/w6') && !reads().includes('/w7'), 'the cap is real');
});

test('a visit supersedes a warm read still in flight', async () => {
  const tree = { '/repo': [['f', 'a.md']], '/B': [['f', 'b.md']], '/C': [['f', 'c.md']] };
  const h = await ready({ tree, top: null, status: '' });
  h.live.spaces = [
    { id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1', active: true }] },
    { id: 's2', active: false, folder: '/B', machine: null, tabs: [{ id: 'tB', active: true }] },
    { id: 's3', active: false, folder: '/C', machine: null, tabs: [{ id: 'tC', active: true }] },
  ];
  h.live.holdDirectoryReads = true;
  h.tick();
  await h.flush();
  assert.equal(h.live.pendingReads.length, 1, 'the warm read of /B is held');
  // Visit B, then leave again while both reads are still held.
  h.live.spaces = h.live.spaces.map((s) => ({ ...s, active: s.id === 's2' }));
  find(h.mod.render(), `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.live.pendingReads.length, 2, 'the foreground read runs beside the held warm');
  const keyB = h.mod.key;
  h.live.spaces = h.live.spaces.map((s) => ({ ...s, active: s.id === 's3' }));
  find(h.mod.render(), `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  // The warm's late reply is thrown away — never reinserted for a key the
  // foreground already entered, even after it left again.
  await h.releaseRead(h.live.pendingReads[0], { code: 0, stdout: 'f\0warm-ghost.md\0' });
  assert.equal(h.mod.treeSnapshots.has(keyB), false, 'no snapshot from the superseded warm');
  h.tick();
  await h.flush();
  assert.equal(h.mod.treeSnapshots.has(keyB), false, 'and its tried key is not re-warmed either');
  assert.ok(!strings(find(h.mod.render(), 'files-list')).includes('warm-ghost.md'));
});

test('a cached empty listing keeps its empty message through revalidation', async () => {
  const tree = { '/repo': [], '/B': [['f', 'b.md']] };
  const h = await ready({ tree, top: null, status: '' });
  h.live.spaces = [{ id: 's2', active: true, folder: '/B', machine: null, tabs: [{ id: 'tB', active: true }] }];
  find(h.mod.render(), `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  h.live.holdDirectoryReads = true;
  h.live.spaces = [{ id: 's', active: true, folder: '/repo', machine: null, tabs: [{ id: 'tab1', active: true }] }];
  const back = h.mod.render();
  assert.match(strings(back), /This folder is empty/, 'the cached empty listing says so at once');
  find(back, `files-follow-${h.mod.placeKey()}`).handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(h.live.pendingReads.length, 1, 'the revalidation runs behind it');
  assert.match(strings(h.mod.render()), /This folder is empty/, 'and keeps saying it while the re-read is held');
  assert.ok(!strings(h.mod.render()).includes('Reading folder…'), 'an empty listing is not a cold read');
  await h.releaseRead();
  assert.match(strings(h.mod.render()), /This folder is empty/);
});

test('a click uses one shared tab; a double-click keeps it, and the next click starts another', async () => {
  const h = await ready();
  click(h, 'files-row-a.md');
  assert.equal(tabs(h).length, 1);
  const [, args] = tabs(h)[0];
  assert.equal(args.mod, 'echo-files');
  assert.equal(args.name, 'a.md');
  assert.equal(args.props.mode, 'viewer');
  viewers(h); // the new tab's viewer claims it as it opens
  const id = args.props.viewer;
  h.mod.setViewer(id, { tab: 'tab2' });
  click(h, 'files-row-b.md');
  assert.equal(tabs(h).length, 1, 'the same tab shows the next file');
  assert.deepEqual(h.ran.filter(([n]) => n === 'tab.rename').at(-1)[1], { id: 'tab2', name: 'b.md' });
  assert.equal(viewers(h)[0].file.path, '/repo/b.md');
  click(h, 'files-row-b.md', { click_count: 2 });
  assert.equal(viewers(h)[0].preview, false);
  assert.equal(tabs(h).length, 1, 'keeping never opens a second tab');
  click(h, 'files-row-a.md');
  assert.equal(tabs(h).length, 2, 'the kept tab keeps its file');
  assert.equal(viewers(h)[0].file.path, '/repo/b.md');
});

test('a file already open goes to its tab, and rapid clicks never open two', async () => {
  const h = await ready();
  click(h, 'files-row-a.md');
  click(h, 'files-row-b.md');
  assert.equal(tabs(h).length, 1, 'still opening: the pick just changes');
  assert.equal(viewers(h)[0].file.path, '/repo/b.md');
  h.mod.setViewer(tabs(h)[0][1].props.viewer, { tab: 'tab2' });
  click(h, 'files-row-b.md');
  assert.deepEqual(h.ran.at(-1), ['tab.select', { id: 'tab2' }]);
  assert.equal(h.ran.filter(([n]) => n === 'tab.rename').length, 0);
});

test('after a restart, a file open in a tab that came back goes to that tab', async () => {
  const file = { path: '/repo/a.md', root: '/repo', on: null };
  const h = await ready({ sharedInit: { 'echo-files.viewers': { v: { space: 's', tab: 'tab7', file, preview: false } } } });
  h.tick();
  h.live.panes.push({ pane: 'p7', tab: 'tab7', mod: 'echo-files' });
  click(h, 'files-row-a.md');
  assert.equal(tabs(h).length, 0);
  assert.deepEqual(h.ran.at(-1), ['tab.select', { id: 'tab7' }]);
});

test('a viewer records its own tab, and closed tabs leave the registry', async () => {
  const file = { path: '/repo/a.md', root: '/repo', on: null };
  const h = world({ mode: 'viewer', viewer: 'v1', file, texts: { '/repo/a.md': 'hello' }, sharedInit: { 'echo-files.viewers': { v1: { space: 's', file, preview: true, tab: null, at: Date.now() } } } });
  h.live.panes.push({ pane: 'p2', tab: 'tab2', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'tab2', pane: 'p2' };
  h.tick();
  await h.flush();
  assert.equal(viewers(h)[0].tab, 'tab2');
  const side = await ready({ sharedInit: { 'echo-files.viewers': { gone: { space: 's', tab: 'closed', file } } } });
  side.tick();
  assert.equal(viewers(side).length, 1, 'just started: tabs may still be coming back');
  side.mod.startedAt = 0;
  side.tick();
  assert.equal(viewers(side).length, 0);
  const other = world({ mode: 'viewer', viewer: 'v2', file, sharedInit: { 'echo-files.viewers': { v1: { space: 's', tab: 'tab2', file }, v2: { space: 's', tab: null, file, at: Date.now() } } } });
  other.live.panes.push({ pane: 'p2', tab: 'tab2', mod: 'echo-files' });
  other.live.focused = { space: 's', tab: 'tab2', pane: 'p2' };
  other.tick();
  assert.equal(other.store.get('echo-files.viewers').v2.tab, null, 'never takes another viewer\'s tab');
});

test('a new viewer never claims a tab that was already open, such as the one it was opened from', async () => {
  const file = { path: '/repo/a.md', root: '/repo', on: null };
  const h = world({ mode: 'viewer', viewer: 'v', file, sharedInit: { 'echo-files.viewers': { v: { space: 's', file, tab: null, others: ['tab1'], at: Date.now() } } } });
  h.live.panes[0] = { pane: 'p1', tab: 'tab1', mod: 'echo-files' };
  h.tick();
  assert.equal(h.store.get('echo-files.viewers').v.tab, null);
  h.live.panes.push({ pane: 'p2', tab: 'tab2', mod: 'echo-files' });
  h.live.focused = { space: 'elsewhere', tab: 'other-tab', pane: 'other-pane' };
  h.live.panes.push({ pane: 'other-pane', tab: 'other-tab', mod: 'echo-files' });
  h.tick();
  assert.equal(h.store.get('echo-files.viewers').v.tab, null);
  h.live.focused = { space: 's', tab: 'tab2', pane: 'p2' };
  h.tick();
  assert.equal(h.store.get('echo-files.viewers').v.tab, 'tab2');
});

test('the viewer follows the file, and keeps the same rows until it really changes', async () => {
  const file = { path: '/repo/src/main.go', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/src/main.go': 'one' } });
  assert.match(strings(h.mod.render()), /main\.go[\s\S]*src[\s\S]*1[\s\S]*one/);
  const first = h.mod.fileLines();
  h.mod.readFile(h.cx); await h.flush();
  assert.equal(h.mod.fileLines(), first, 'same text: nothing is rebuilt');
  h.live.texts['/repo/src/main.go'] = 'two\nthree';
  h.mod.readFile(h.cx); await h.flush();
  assert.match(strings(find(h.mod.render(), 'viewer-lines')), /two[\s\S]*2[\s\S]*three/);
  h.live.texts['/repo/src/main.go'] = null;
  h.mod.readFile(h.cx); await h.flush();
  assert.match(strings(h.mod.render()), /no longer available/);
});

const CHANGES = { mode: 'viewer', viewer: 'v', file: { path: '/repo/b.txt', root: '/repo', on: null }, texts: { '/repo/b.txt': 'a\nb\nc' }, status: ' M b.txt\n', diff: '@@ -1 +1 @@\n-old a\n+a\n@@ -3,2 +1,0 @@\n-gone 1\n-gone 2\n@@ -9,0 +3 @@\n+c\n' };
const clickRow = (h, key) => find(h.mod.render(), 'viewer-list').handlers.item(key, h.cx);

test('rows put each mark with its own line, and a removal gets a thin row of its own', async () => {
  const { context: m } = await ready();
  const rows = (hunks, open = new Set()) => JSON.parse(JSON.stringify(m.buildRows(['a', 'b'], hunks, open).map((r) => r.key)));
  const removed = { line: 1, count: 0, kind: 'removed', oldStart: 4, old: ['x'] };
  assert.deepEqual(rows([removed]), ['line-0', 'removed-1', 'line-1']);
  assert.deepEqual(rows([{ ...removed, line: 9 }]), ['line-0', 'line-1', 'removed-2'], 'past the end is the end');
  const h = await ready(CHANGES);
  const tree = h.mod.render();
  assert.ok(find(find(tree, 'viewer-line-0'), 'viewer-mark-0'), 'the mark is inside its own row');
  assert.ok(find(tree, 'viewer-removed-1'));
  assert.equal(find(find(tree, 'viewer-line-1'), 'viewer-mark-1'), undefined);
  assert.ok(find(find(tree, 'viewer-line-2'), 'viewer-mark-2'));
});

test('clicking a change opens the old lines in place, and clicking again closes it', async () => {
  const h = await ready(CHANGES);
  clickRow(h, 'line-1');
  assert.equal(h.mod.openHunks.size, 0, 'an unchanged line does nothing');
  clickRow(h, 'line-2');
  assert.equal(h.mod.openHunks.size, 0, 'added lines replaced nothing');
  clickRow(h, 'line-0');
  let list = strings(find(h.mod.render(), 'viewer-lines'));
  assert.match(list, /1\s+old a\s+1\s+a/, 'old above new');
  clickRow(h, 'removed-1');
  list = strings(find(h.mod.render(), 'viewer-lines'));
  assert.match(list, /3\s+gone 1\s+4\s+gone 2\s+2\s+b/, 'old numbers, where they were');
  assert.equal(find(h.mod.render(), 'viewer-removed-1'), undefined);
  clickRow(h, 'old-1');
  assert.doesNotMatch(strings(find(h.mod.render(), 'viewer-lines')), /old a/, 'an old line closes it too');
  clickRow(h, 'old-3');
  assert.ok(find(h.mod.render(), 'viewer-removed-1'), 'back to the thin line');
  clickRow(h, 'line-0');
  h.store.set('echo-files.viewers', { v: { file: { path: '/repo/a.md', root: '/repo', on: null }, tab: 'tab1' } });
  h.tick();
  assert.equal(h.mod.openHunks.size, 0, 'another file starts closed');
});

test('a line is coloured by what its words are', async () => {
  const { context: m } = await ready();
  const runs = (line, lang) => JSON.parse(JSON.stringify(m.tokenizeLine(line, lang).runs));
  const tokens = (line, lang, state) => JSON.parse(JSON.stringify(m.tokenizeLine(line, lang, state).runs.filter((r) => r.kind).map((r) => [r.text, r.kind])));
  assert.deepEqual(runs('const a = "b"; // "c"', 'js'), [{ text: 'const', kind: 'keyword' }, { text: ' a = ', kind: null }, { text: '"b"', kind: 'string' }, { text: '; ', kind: null }, { text: '// "c"', kind: 'comment' }]);
  assert.deepEqual(runs('x = 12 # note', 'py'), [{ text: 'x = ', kind: null }, { text: '12', kind: 'number' }, { text: ' ', kind: null }, { text: '# note', kind: 'comment' }]);
  assert.deepEqual(runs('"http://x" y', 'js'), [{ text: '"http://x"', kind: 'string' }, { text: ' y', kind: null }], 'no comment inside a string');
  assert.deepEqual(runs("don't return", 'md'), [{ text: "don't return", kind: null }], 'prose is left alone');
  assert.equal(m.tokenizeLine('', 'go').runs.length, 1);
  assert.deepEqual(tokens('export function load(id: string): Promise<User> {', 'ts'), [['export', 'keyword'], ['function', 'keyword'], ['load', 'function'], ['string', 'type'], ['Promise', 'type'], ['User', 'type']]);
  assert.deepEqual(tokens('  const user = await api.fetchUser(id) ?? null; // MAX_SIZE', 'ts'), [['const', 'keyword'], ['await', 'keyword'], ['fetchUser', 'function'], ['null', 'constant'], ['// MAX_SIZE', 'comment']]);
  assert.deepEqual(tokens('@Component({ max: MAX_SIZE, at: new Date(0) })', 'ts'), [['@Component', 'function'], ['MAX_SIZE', 'constant'], ['new', 'keyword'], ['Date', 'type'], ['0', 'number']]);
  assert.deepEqual(tokens('<MyButton :label="title" @click="go(1)" disabled />', 'vue'), [['<MyButton', 'tag'], [':label', 'attribute'], ['"title"', 'string'], ['@click', 'attribute'], ['"go(1)"', 'string'], ['disabled', 'attribute']]);
  const tag = m.tokenizeLine('<input', 'vue');
  assert.deepEqual(tokens('  v-model="x">', 'vue', tag.state), [['v-model', 'attribute'], ['"x"', 'string']], 'a tag carries to the next line');
  assert.deepEqual(tokens('  "name": "herdr",', 'json'), [['"name"', 'property'], ['"herdr"', 'string']]);
  assert.deepEqual(tokens('  "private": true, "n": 1', 'json'), [['"private"', 'property'], ['true', 'constant'], ['"n"', 'property'], ['1', 'number']]);
  assert.deepEqual(tokens('- name: herdr # app', 'yaml'), [['name', 'property'], ['# app', 'comment']]);
});

test('comments, template strings and tags carry from one line to the next', async () => {
  const { context: m } = await ready();
  const tokens = (lines, lang) => JSON.parse(JSON.stringify(m.highlightLines(lines, lang).map((runs) => runs.filter((r) => r.kind).map((r) => [r.text, r.kind]))));
  assert.deepEqual(tokens(['/* one', 'two */ let s = `a', '${b}` + C'], 'ts'), [
    [['/* one', 'comment']],
    [['two */', 'comment'], ['let', 'keyword'], ['`a', 'string']],
    [['${b}`', 'string']],
  ]);
  assert.deepEqual(tokens(['<!-- a', 'b --> <div>'], 'vue'), [[['<!-- a', 'comment']], [['b -->', 'comment'], ['<div', 'tag']]]);
  assert.deepEqual(tokens(['"""Doc', 'more"""', 'x = 1'], 'py'), [[['"""Doc', 'string']], [['more"""', 'string']], [['1', 'number']]]);
});

test('colouring never changes a line\'s text', async () => {
  const { context: m } = await ready();
  const repo = path.join(__dirname, '../..');
  const files = ['echo-files'].filter((mod) => fs.existsSync(path.join(repo, mod))).flatMap((mod) => [
    ...fs.readdirSync(path.join(repo, mod), { recursive: true }).filter((f) => /\.(js|cjs|md|json|sh)$/.test(f)).map((f) => path.join(repo, mod, f)),
  ]);
  assert.ok(files.length > 20, 'the mods\' own files are read');
  const samples = { 'a.vue': '<template>\n  <a :href="x"\n     @click.prevent="go">{{ y }}</a>\n</template>\n<script setup lang="ts">\nconst y = `${1}\n`\n</script>', 'a.go': 'x := `raw\nstring`\nfmt.Println("a\\"b")', 'a.rs': "let c = 'x'; // it's", 'a.sql': 'SELECT * FROM t -- c\n/* a\n b */', 'a.toml': 'key = "v"\n[table]' };
  const texts = [...files.map((f) => [f, fs.readFileSync(f, 'utf8')]), ...Object.entries(samples)];
  for (const [name, text] of texts) {
    const lines = text.split('\n');
    const joined = JSON.parse(JSON.stringify(m.highlightLines(lines, m.lexerLanguage(name)).map((runs) => runs.map((r) => r.text).join(''))));
    assert.deepEqual(joined, lines, name);
  }
});

test('the row view colours a file from the top, so a comment carries to the next row', async () => {
  const file = { path: '/repo/x.ts', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/x.ts': '/* note\nstill note */ const A = 1' } });
  const colorOf = (node, text) => (node?.nodes?.includes(text) ? node.colors.at(-1) : node?.nodes?.map((n) => colorOf(n, text)).find(Boolean));
  const row = find(h.mod.render(), 'viewer-line-1');
  assert.ok(row, 'the second row is drawn');
  assert.equal(colorOf(row, 'still note */'), '#dim', 'still a comment');
  assert.equal(colorOf(row, 'const'), '#ansi5');
});

test('binary, large and unreadable files say what is going on', async () => {
  const file = { path: '/repo/x', root: '/repo', on: null };
  const binary = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/x': 'a\0b' } });
  assert.match(strings(binary.mod.render()), /binary file/);
  const failing = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/x': new Error('too big') } });
  assert.match(strings(failing.mod.render()), /can't be shown/);
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/x': 'y'.repeat(400001) } });
  assert.match(strings(h.mod.render()), /file truncated/);
});

test('viewer and sidebar editor choosers open without allocating a scroll handle during render', async t => {
  const file = { path: '/repo/a.txt', root: '/repo', on: null };
  const sharedInit = { 'echo-files.editors': [{ name: 'Zed', bundle: 'dev.zed.Zed' }] };
  for (const [id, options] of [
    ['viewer-open-in', { mode: 'viewer', viewer: 'v', file, texts: { [file.path]: 'hello' } }],
    ['files-folder', {}],
  ]) await t.test(id, async () => {
    const h = await ready({ ...options, sharedInit });
    const handle = h.mod.chooserScroll;
    const render = () => {
      const create = h.context.ScrollHandle.new;
      h.context.ScrollHandle.new = () => assert.fail('ScrollHandle.new() during render');
      try { return h.mod.render(); }
      finally { h.context.ScrollHandle.new = create; }
    };
    for (let i = 0; i < 2; i++) {
      find(render(), id).handlers.open(true, h.cx);
      const open = render();
      assert.ok(find(open, id + '-option-dev.zed.Zed'));
      assert.ok(handle && h.mod.chooserScroll === handle, 'reuses the handle created in init');
      find(open, id).handlers.open(false, h.cx);
      assert.equal(find(render(), id + '-menu'), undefined);
    }
    await h.mod.close();
    assert.ok(handle.released);
    assert.equal(h.mod.chooserScroll, null);
  });
});

test('Open in scrolls back to its first editor and completes selection and Escape on the timer context', async () => {
  const file = { path: '/repo/a.txt', root: '/repo', on: null };
  const editors = Array.from({ length: 20 }, (_, i) => ({ name: 'Editor ' + i, bundle: 'editor.' + i }));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { [file.path]: 'hello' },
    sharedInit: { 'echo-files.editors': editors } });
  const chooser = h.mod.chooser.bind(h.mod);
  h.mod.chooser = options => chooser({ ...options, onChoose(id, cx) {
    assert.equal(cx, h.cx, 'the editor action receives the timer context');
    options.onChoose(id, cx);
  } });
  const node = id => find(h.mod.render(), 'viewer-open-in' + id);
  for (const action of ['choose', 'escape']) {
    node('').handlers.open(true, h.cx);
    assert.equal(h.mod.menuIndex, 0);
    assert.equal(h.mod.chooserScroll.calls.at(-1), 1);
    node('-menu-enter').handlers.on_size_change({}, h.cx);
    await h.advance(0);
    node('-menu').handlers.on_key_down({ key: 'up' }, h.cx);
    assert.equal(h.mod.chooserScroll.calls.at(-1), 20);
    const event = Proxy.revocable(h.cx, {});
    if (action === 'choose') node('-option-editor.19').handlers.click({}, event.proxy);
    else node('-menu').handlers.on_key_down({ key: 'escape' }, event.proxy);
    event.revoke();
    await h.advance(99);
    assert.equal(h.mod.openMenu, 'viewer-open-in');
    const before = h.live.notifies;
    await h.advance(1);
    assert.equal(h.live.notifies, before + 1);
    assert.equal(h.mod.openMenu, null);
  }
  assert.deepEqual(h.execs.filter(([bin]) => bin === 'open'), [['open', '-b', 'editor.19', file.path]]);
});

test('a chooser without init can render open and recover its missing handle on the next open event', () => {
  const h = world();
  const view = new h.context.Mod();
  const options = { id: 'bare', label: 'Editors', choices: [] };
  view.openMenu = options.id;
  const open = view.chooser(options);
  assert.equal(view.chooserScroll, undefined);
  open.handlers.open(false, h.cx);
  view.chooser(options).handlers.open(true, h.cx);
  assert.ok(view.chooserScroll);
});

test('the viewer can keep its tab and open in an editor found here, and offers none elsewhere', async () => {
  const file = { path: '/repo/a.md', root: '/repo', on: null };
  const zed = [{ name: 'Zed', bundle: 'dev.zed.Zed' }];
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/a.md': 'x' }, sharedInit: { 'echo-files.editors': zed, 'echo-files.viewers': { v: { file, preview: true, tab: 't', space: 's' } } } });
  assert.equal(find(h.mod.render(), 'viewer-keep'), undefined, 'no Keep button while previewing');
  h.live.panes.push({ pane: 'p9', tab: 't', mod: 'echo-files' });
  h.mod.keepFile(file, h.cx);
  assert.equal(viewers(h)[0].preview, false);
  assert.equal(find(h.mod.render(), 'viewer-keep'), undefined, 'still no Keep button once kept');
  find(h.mod.render(), 'viewer-open-in').handlers.open(true, h.cx);
  click(h, 'viewer-open-in-option-dev.zed.Zed');
  await h.flush();
  assert.deepEqual(h.execs.find(([b]) => b === 'open'), ['open', '-b', 'dev.zed.Zed', '/repo/a.md']);
  const far = await ready({ mode: 'viewer', viewer: 'v', file: { ...file, on: 'box' }, texts: { '/repo/a.md': 'x' }, sharedInit: { 'echo-files.editors': zed } });
  assert.equal(find(far.mod.render(), 'viewer-open-in'), undefined);
});

test('there is one title: the pane header with the Source Control pane header, else the file\'s own row', async () => {
  const file = { path: '/repo/src/main.go', root: '/repo', on: null };
  const entry = { v: { space: 's', file, preview: true, tab: 'tab2' } };
  const header = { content: { tab: 'active', pane: { lone: true, header: { content: { mod: 'echo-git' } } } } };
  const h = await ready({ layout: header, mode: 'viewer', viewer: 'v', file, texts: { '/repo/src/main.go': 'x' }, sharedInit: { 'echo-files.viewers': entry, 'echo-files.editors': [{ name: 'Zed', bundle: 'dev.zed.Zed' }] } });
  h.live.panes.push({ pane: 'p2', tab: 'tab2', mod: 'echo-files' });
  h.tick();
  const head = h.store.get('echo.pane-heads').p2;
  assert.equal(head.title, 'main.go');
  assert.equal(head.detail, 'src');
  assert.equal(h.store.get('echo-files.viewers').v.preview, true);
  assert.equal(head.icon, 'mods/echo-files/icons/file.svg');
  const tree = h.mod.render();
  assert.equal(find(tree, 'viewer-bar'), undefined, 'no second title');
  assert.equal(find(tree, 'viewer-keep'), undefined, 'no Keep button');
  assert.ok(find(tree, 'viewer-open-in'));
  h.mod.keepFile(file, h.cx);
  h.tick();
  assert.equal(h.store.get('echo-files.viewers').v.preview, false);
  assert.equal(h.store.get('echo.pane-heads').p2.detail, 'src');
  const own = await ready({ layout: { content: { pane: { header: { content: { mod: 'pane' } } } } }, mode: 'viewer', viewer: 'v', file, texts: { '/repo/src/main.go': 'x' } });
  assert.match(strings(find(own.mod.render(), 'viewer-bar')), /main\.go[\s\S]*src/);
});

test('with Better Icons installed, rows and the title show its icons; without it, the plain ones', async () => {
  const PACK = { '/app/mods/echo-icons/icons.json': JSON.stringify({
    file: 'file', folder: 'folder',
    fileNames: { dockerfile: 'docker' },
    fileExtensions: { md: 'markdown', go: 'go' },
    folderNames: { src: 'folder-src' },
    open: { 'folder-src': 'folder-src-open' },
  }) };
  const icon = (h, id) => strings(find(h.mod.render(), id).nodes[2]);
  const h = await ready({ texts: PACK });
  assert.equal(icon(h, 'files-row-src'), 'image:mods/echo-icons/icons/folder-src.svg');
  assert.equal(icon(h, 'files-row-a.md'), 'image:mods/echo-icons/icons/markdown.svg');
  click(h, 'files-row-src');
  await h.flush();
  await settleDisclosures(h);
  assert.equal(icon(h, 'files-row-src'), 'image:mods/echo-icons/icons/folder-src-open.svg');
  assert.equal(icon(h, 'files-row-src/main.go'), 'image:mods/echo-icons/icons/go.svg');
  const plain = await ready();
  assert.equal(icon(plain, 'files-row-src'), 'svg:mods/echo-files/icons/folder.svg');
  assert.equal(icon(plain, 'files-row-a.md'), 'svg:mods/echo-files/icons/file.svg');
  assert.doesNotMatch(strings(plain.mod.render()), /image:/);
  const file = { path: '/repo/src/main.go', root: '/repo', on: null };
  const bar = (texts) => ready({ layout: { content: { pane: { header: { content: { mod: 'pane' } } } } }, mode: 'viewer', viewer: 'v', file, texts: { '/repo/src/main.go': 'x', ...texts } });
  assert.equal(strings(find((await bar(PACK)).mod.render(), 'viewer-bar').nodes[0]), 'image:mods/echo-icons/icons/go.svg');
  assert.equal(strings(find((await bar({})).mod.render(), 'viewer-bar').nodes[0]), 'svg:mods/echo-files/icons/file.svg');
  const outside = await ready({ layout: { content: { pane: { header: { content: { mod: 'pane' } } } } }, mode: 'viewer', viewer: 'v', file: { path: '/elsewhere/Dockerfile', root: '/repo/src', on: null }, texts: { '/elsewhere/Dockerfile': 'x', ...PACK } });
  assert.equal(strings(find(outside.mod.render(), 'viewer-bar').nodes[0]), 'image:mods/echo-icons/icons/docker.svg');
});

test('git diff becomes changes by the file\'s lines as they are now, with what they replaced', async () => {
  const { context: m } = await ready();
  const hunks = m.parseHunks('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n@@ -5 +7 @@\n-x\n+y\n@@ -9,3 +11,2 @@ func\n-p\n-- q\n-r\n+s\n+t\n@@ -20,2 +18,0 @@\n-z\n-w\n\\\\ No newline at end of file\n');
  assert.deepEqual(JSON.parse(JSON.stringify(hunks)), [
    { line: 0, count: 2, kind: 'added', oldStart: 0, old: [] },
    { line: 6, count: 1, kind: 'changed', oldStart: 5, old: ['x'] },
    { line: 10, count: 2, kind: 'changed', oldStart: 9, old: ['p', '- q', 'r'] },
    { line: 18, count: 0, kind: 'removed', oldStart: 20, old: ['z', 'w'] },
  ]);
});

const gutterFile = { path: '/repo/b.txt', root: '/repo', on: null };
const markBars = (h) => { const out = []; const walk = (n) => { if (n?.elementId?.startsWith?.('viewer-mark-')) out.push(n.elementId); (n?.nodes ?? []).forEach(walk); }; walk(h.mod.render()); return out; };

test('a changed file shows marks, an untracked one is all new, and a clean one has none', async () => {
  const opts = { mode: 'viewer', viewer: 'v', file: gutterFile, texts: { '/repo/b.txt': 'one\ntwo\nthree\nfour' } };
  const changed = await ready({ ...opts, status: ' M b.txt\n', diff: '@@ -1 +1 @@\n-x\n+one\n@@ -3,0 +4,1 @@\n+z\n' });
  assert.equal(markBars(changed).length, 2);
  const fresh = await ready({ ...opts, status: '?? b.txt\n' });
  assert.equal(JSON.stringify(fresh.mod.hunks), JSON.stringify([{ line: 0, count: null, kind: 'added', oldStart: 0, old: [] }]));
  assert.equal(markBars(fresh).length, 4, 'every line is new');
  const clean = await ready({ ...opts, status: '' });
  assert.equal(markBars(clean).length, 0);
  assert.ok(!clean.execs.some((e) => e.includes('diff')), 'nothing changed: no diff to read');
  changed.mod.readHunks(changed.cx);
  await changed.flush();
  assert.equal(markBars(changed).length, 2, 'unchanged marks stay');
  const args = changed.execs.find((e) => e.includes('diff'));
  for (const flag of ['--no-ext-diff', '--no-textconv', '-U0']) assert.ok(args.includes(flag), flag);
});

test('the setting can use Herdr\'s own editor instead', async () => {
  const h = await ready({ mode: 'viewer', viewer: 'v', file: gutterFile, texts: { '/repo/b.txt': 'x', '/app/mods/echo-files/mod.json': null }, status: ' M b.txt\n', diff: '@@ -1 +1 @@\n' });
  assert.equal(h.mod.gutterOn, true);
  h.mod.gutterOn = false;
  h.mod.code = null; h.mod.text = undefined; h.mod.hunks = [];
  h.mod.readFile(h.cx);
  await h.flush();
  assert.equal(h.context.lastCode.opts.readonly, true);
  assert.equal(h.context.lastCode.opts.language, 'txt');
  assert.deepEqual(Object.keys(h.context.lastCode.opts.syntax).sort(), ['boolean', 'comment', 'constant', 'function', 'keyword', 'number', 'operator', 'string', 'string.escape', 'type']);
  assert.equal(find(h.mod.render(), 'viewer-lines'), undefined);
  assert.equal(markBars(h).length, 0);
});

const copyArgs = (h) => h.execs.filter((e) => e[1] === '-c' && e[3] === 'copy-image');
const rmTargets = (h) => h.execs.filter((e) => e[0] === 'rm').flatMap((e) => e.slice(e.indexOf('--') + 1));
const CACHE = '/app/cache/echo-files/';

test('an image shows as a picture, with no text read and no gutter', async () => {
  const file = { path: '/repo/shot.PNG', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, status: ' M shot.PNG\n', diff: '@@ -1 +1 @@\n' });
  const shown = () => strings(find(h.mod.render(), 'viewer-image'));
  assert.match(shown(), /image:cache\/echo-files\/[^/]+\.png/);
  assert.equal(h.context.lastCode, undefined);
  const copy = copyArgs(h)[0];
  assert.equal(copy[4], '/repo/shot.PNG');
  assert.equal(copy[5], '', 'no previous copy for a fresh read');
  const first = copy[6];
  assert.match(first, /^\/app\/cache\/echo-files\/[^/]+\.png$/, 'the candidate lives in the cache');
  h.store.set('echo-files.viewers', { v: { file: { ...file, path: '/repo/other.jpg' }, tab: 'tab1' } });
  h.tick();
  await h.flush();
  assert.match(shown(), /cache\/echo-files\/[^/]+\.jpg/, 'a new file, a new name');
  assert.ok(rmTargets(h).includes(first), 'the old copy goes');
  await h.mod.close();
  assert.ok(rmTargets(h).length >= 2, 'the shown copy goes with the tab');
  assert.ok(rmTargets(h).every((p) => p.startsWith(CACHE)), 'rm only ever touches the cache');
  const gone = await ready({ mode: 'viewer', viewer: 'v', file, copyImage: { code: 1 } });
  assert.match(strings(gone.mod.render()), /no longer available/);
  assert.equal(markBars(h).length, 0);
  assert.ok(!h.execs.some((e) => e.includes('diff')));
  const far = await ready({ mode: 'viewer', viewer: 'v', file: { ...file, on: 'box' } });
  assert.match(strings(far.mod.render()), /another machine/);
  const text = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/png', root: '/repo', on: null }, texts: { '/repo/png': 'x' } });
  assert.equal(find(text.mod.render(), 'viewer-image'), undefined);
});

test('the copy script really runs: same bytes keep the copy, new bytes get a new name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-images-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    const sourcePath = path.join(dir, 'src', 'shot.png');
    fs.writeFileSync(sourcePath, 'first-bytes');
    // Run the generated script for real; deletions must stay in the temp cache.
    const realCopy = (args) => { const r = spawnSync('sh', args, { encoding: 'utf8' }); return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; };
    const realRm = (args) => {
      for (const target of args.slice(args.indexOf('--') + 1)) {
        assert.ok(target.startsWith(path.join(dir, 'cache') + path.sep), `rm stays inside the temp cache: ${target}`);
        fs.rmSync(target, { force: true });
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const file = { path: sourcePath, root: path.join(dir, 'src'), on: null };
    const h = await ready({ mode: 'viewer', viewer: 'v', file, appHome: dir, copyImage: realCopy, rm: realRm });
    const cache = path.join(dir, 'cache', 'echo-files');
    const names = () => fs.readdirSync(cache);
    const shown = () => strings(find(h.mod.render(), 'viewer-image'));
    assert.deepEqual(names().length, 1);
    const first = names()[0];
    assert.ok(shown().includes(`image:cache/echo-files/${first}`));
    assert.equal(fs.readFileSync(path.join(cache, first), 'utf8'), 'first-bytes');
    h.tick();
    await h.flush();
    assert.deepEqual(names(), [first], 'unchanged bytes keep the same name and no extra file');
    fs.writeFileSync(sourcePath, 'changed-bytes!');
    h.tick();
    await h.flush();
    assert.equal(names().length, 1, 'the replaced copy goes');
    const second = names()[0];
    assert.notEqual(second, first, 'changed bytes get a fresh name');
    assert.ok(shown().includes(`image:cache/echo-files/${second}`));
    assert.equal(fs.readFileSync(path.join(cache, second), 'utf8'), 'changed-bytes!');
    await h.mod.close();
    assert.deepEqual(names(), [], 'close takes the copies with it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the standalone image zooms around the pointer, pans, and resets to fit', async () => {
  const file = { path: '/repo/shot.png', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file });
  const vp = () => find(h.mod.render(), 'image-viewport');
  const ivp = () => h.mod.imageViewport;
  const state = () => [ivp().scale, ivp().x, ivp().y];
  const at = (x, y, over = {}) => ({ bounds: { width: 400, height: 200 }, local_position: { x, y }, modifiers: {}, click_count: 1, ...over });
  const execsAt = h.execs.length, ranAt = h.ran.length;

  // A noncentral pinch stays anchored under the pointer.
  vp().handlers.on_pinch({ ...at(100, 150), delta: 1, touch_phase: 'moved' }, h.cx);
  assert.deepEqual(state(), [2, -0.25, -0.75]);
  vp().handlers.on_pinch({ ...at(100, 150), delta: -0.5, touch_phase: 'ended' }, h.cx);
  assert.deepEqual(state(), [1, 0, 0], 'reversing the pinch fits again');

  // Zoom clamps at 0.25 and 8, never past them.
  assert.equal(ivp().zoomBy(100, { x: 0.5, y: 0.5 }), true);
  assert.equal(ivp().scale, 8);
  assert.equal(ivp().zoomBy(100, { x: 0.5, y: 0.5 }), false, 'already at the limit');
  ivp().zoomBy(0.001);
  assert.equal(ivp().scale, 0.25);

  // Double-click resets.
  ivp().zoomBy(3);
  const notifies = h.live.notifies;
  vp().handlers['down-left'](at(200, 100, { click_count: 2 }), h.cx);
  assert.deepEqual(state(), [1, 0, 0]);
  assert.ok(h.live.notifies > notifies, 'a reset repaints');

  // A notched wheel zooms; Ctrl-scroll zooms out even without lines.
  vp().handlers.on_scroll_wheel(at(200, 100, { delta: { x: 0, y: 0 }, delta_lines: { x: 0, y: 3 } }), h.cx);
  assert.ok(ivp().scale > 1, 'a notched wheel zooms');
  const zoomed = ivp().scale;
  vp().handlers.on_scroll_wheel(at(200, 100, { delta: { x: 0, y: -30 }, modifiers: { control: true } }), h.cx);
  assert.ok(ivp().scale < zoomed, 'Ctrl-scroll zooms out');

  // Precise unmodified scrolling pans only while enlarged.
  const pan = [ivp().x, ivp().y];
  vp().handlers.on_scroll_wheel(at(200, 100, { delta: { x: 12, y: -24 } }), h.cx);
  assert.notDeepEqual([ivp().x, ivp().y], pan);
  ivp().reset();
  vp().handlers.on_scroll_wheel(at(200, 100, { delta: { x: 12, y: -24 } }), h.cx);
  assert.deepEqual(state(), [1, 0, 0], 'precise scrolling does nothing fitted');

  // Left-drag pans; pointer up and pointer leave both end it.
  ivp().zoomBy(4);
  vp().handlers['down-left'](at(200, 100), h.cx);
  vp().handlers.on_mouse_move(at(240, 120), h.cx);
  const dragged = state();
  vp().handlers['up-left'](at(240, 120), h.cx);
  vp().handlers.on_mouse_move(at(320, 160), h.cx);
  assert.deepEqual(state(), dragged, 'no pan after release');
  vp().handlers['down-left'](at(200, 100), h.cx);
  vp().handlers.on_hover(false, h.cx);
  const left = state();
  vp().handlers.on_mouse_move(at(320, 160), h.cx);
  assert.deepEqual(state(), left, 'no pan after leaving');

  assert.equal(h.execs.length, execsAt, 'gestures issue no IO');
  assert.equal(h.ran.length, ranAt, 'gestures issue no tab commands');

  // Same-path updates keep the transform; a real file switch refits.
  h.tick();
  await h.flush();
  assert.deepEqual(state(), left, 'the same file keeps its zoom');
  h.store.set('echo-files.viewers', { v: { file: { ...file, path: '/repo/other.png' }, tab: 'tab1' } });
  h.tick();
  await h.flush();
  assert.deepEqual(state(), [1, 0, 0], 'a new file fits again');
  const md = await mdWorld();
  assert.equal(find(md.mod.render(), 'image-viewport'), undefined, 'inline Markdown pictures keep plain images');
});

test('a local PDF renders one page at a time, navigates, and survives polls', async () => {
  const file = { path: '/repo/report.pdf', root: '/repo', on: null };
  // readTextFile would throw for this path if the bytes were ever read as text.
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/report.pdf': new Error('never as text') } });
  const pdf = () => h.mod.pdf;
  assert.equal(pdf().page, 1);
  assert.equal(pdf().total, 2);
  assert.equal(pdf().shown, 1);
  const first = pdf().asset;
  assert.match(first, /^cache\/echo-files\/pdf-view-session\d+\/pdf-p1-n\d+\.png$/);
  assert.equal(h.execs.filter((c) => c[0] === 'python3' && c[3] === '--new').length, 1, 'one private session per document');
  assert.ok(find(h.mod.render(), 'image-viewport'), 'a rendered page uses the shared viewport');

  // Next renders the next page; the replaced one is remembered.
  find(h.mod.render(), 'pdf-next').handlers.click({}, h.cx);
  assert.equal(pdf().page, 2);
  assert.equal(find(h.mod.render(), 'pdf-next').handlers.click, undefined, 'nav is paused while a render runs');
  await h.flush();
  assert.equal(pdf().shown, 2);
  assert.notEqual(pdf().asset, first);
  assert.equal(pdf().cache.get(1), first, 'the replaced page is remembered, not deleted');
  assert.equal(find(h.mod.render(), 'pdf-next').handlers.click, undefined, 'last page cannot go forward');

  // Previous returns; page one cannot go back. Out-of-range requests clamp.
  find(h.mod.render(), 'pdf-prev').handlers.click({}, h.cx);
  assert.equal(pdf().page, 1);
  await h.flush();
  assert.equal(pdf().shown, 1);
  assert.equal(pdf().asset, first, 'going back reuses the remembered raster');
  assert.equal(find(h.mod.render(), 'pdf-prev').handlers.click, undefined);
  pdf().go(9, h.cx);
  assert.equal(pdf().page, 2, 'requests clamp to the document');
  await h.flush();

  // An unchanged stat poll repaints nothing and keeps the zoom.
  pdf().viewport.zoomBy(2, { x: 0.5, y: 0.5 });
  const notifies = h.live.notifies;
  h.tick();
  await h.flush();
  assert.equal(pdf().viewport.scale, 2, 'zoom survives an unchanged check');
  assert.equal(h.live.notifies, notifies, 'an unchanged check never repaints');
  assert.equal(pdf().shown, 2);

  // No text read, no Git: the helper's python3 is the only worker.
  assert.equal(h.mod.text, undefined);
  assert.ok(!h.execs.some((c) => c[0] === 'git'), 'PDFs never touch Git');
  assert.ok(!h.execs.some((c) => c[0] === 'sh' && c[2] === 'copy-image'), 'PDFs never touch the image cache');
  const renders = h.execs.filter((c) => c[0] === 'python3' && c[3] === '/repo/report.pdf').length;
  assert.equal(renders, 3, 'initial, next and the stat poll; cached pages never re-render');

  // A different file retires the document and its page.
  const oldDoc = pdf();
  h.store.set('echo-files.viewers', { v: { file: { ...file, path: '/repo/other.pdf' }, tab: 'tab1' } });
  h.tick();
  await h.flush();
  assert.notEqual(h.mod.pdf, oldDoc);
  assert.equal(h.mod.pdf.page, 1);
  assert.ok(h.execs.some((c) => c[0] === 'python3' && c[3] === '--close'), 'the switch retired the old session');
  assert.match(strings(find(h.mod.render(), 'image-viewport')), /image:cache\/echo-files\/pdf-view-session\d+\/pdf-p1/, 'the new document renders its first page');
});

test('a remote or unreadable PDF never runs the renderer, and Retry recovers', async () => {
  const remote = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/report.pdf', root: '/repo', on: 'box' } });
  await remote.flush();
  assert.equal(remote.mod.pdf, null);
  assert.ok(!remote.execs.some((c) => c[0] === 'python3'), 'remote PDFs never reach the helper');
  assert.match(strings(remote.mod.render()), /local files only/);

  let attempts = 0;
  const renderPdf = (a) => {
    if (a[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: 'pdf-view-retrysess' }) };
    if (a[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    attempts++;
    if (attempts === 1) return { code: 1, stderr: 'This PDF needs a password. Open it in its default app to unlock it.' };
    return { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(a[3]), total: 2, asset: 'cache/echo-files/pdf-view-retrysess/pdf-ok.png' }) };
  };
  const h = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/SCAN.PDF', root: '/repo', on: null }, renderPdf });
  assert.equal(h.mod.pdf.error, 'This PDF needs a password. Open it in its default app to unlock it.');
  assert.match(strings(h.mod.render()), /password/);
  assert.equal(find(h.mod.render(), 'image-viewport'), undefined, 'no page behind an error');
  find(h.mod.render(), 'pdf-retry').handlers.click({}, h.cx);
  await h.flush();
  assert.equal(h.mod.pdf.error, null);
  assert.equal(h.mod.pdf.asset, 'cache/echo-files/pdf-view-retrysess/pdf-ok.png');
  assert.ok(find(h.mod.render(), 'image-viewport'), 'an uppercase .PDF previews too');
});

test('a late PDF render after close or a file switch is removed, never shown', async () => {
  const file = { path: '/repo/report.pdf', root: '/repo', on: null };
  const releases = [];
  let sessions = 0;
  const held = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: `pdf-view-heldsess${++sessions}` }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : new Promise((resolve) => releases.push(resolve));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf: held });
  assert.equal(releases.length, 1);
  const session = h.mod.pdf.session;
  assert.equal(session, 'pdf-view-heldsess1');

  const closing = h.mod.close();
  // --close must already be running before the deferred render resolves.
  assert.ok(
    h.execs.some((c) => c[0] === 'python3' && c[3] === '--close' && c[4] === session),
    'close retires the session immediately, without waiting on the render',
  );
  releases[0]({ code: 0, stdout: JSON.stringify({ version: 'v1', page: 1, total: 2, asset: `cache/echo-files/${session}/pdf-late.png` }) });
  await closing;
  await h.flush();
  assert.equal(h.mod.pdf.asset, null, 'the late page is never published');
  assert.equal(h.mod.pdf.session, null);
  assert.ok(!h.execs.some((c) => c[0] === 'rm'), 'the session directory removes the page, not a JS rm');

  releases.length = 0;
  const g = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf: held });
  const old = g.mod.pdf;
  const oldSession = old.session;
  g.store.set('echo-files.viewers', { v: { file: { ...file, path: '/repo/other.pdf' }, tab: 'tab1' } });
  g.tick();
  await g.flush();
  assert.notEqual(g.mod.pdf, old, 'a new file owns a new document');
  assert.ok(
    g.execs.some((c) => c[0] === 'python3' && c[3] === '--close' && c[4] === oldSession),
    'the switch retired the old session',
  );
  releases[0]({ code: 0, stdout: JSON.stringify({ version: 'v1', page: 1, total: 2, asset: `cache/echo-files/${oldSession}/pdf-stale.png` }) });
  await g.flush();
  assert.equal(old.asset, null);
  assert.ok(!g.execs.some((c) => c[0] === 'rm'), 'stale output retires with the session, not a JS rm');
});

test('a reply naming another session is an error, never a delete', async () => {
  const h = await ready({
    mode: 'viewer',
    viewer: 'v',
    file: { path: '/repo/report.pdf', root: '/repo', on: null },
    renderPdf: (a) =>
      a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-session1' }) }
      : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
      : { code: 0, stdout: JSON.stringify({ version: 'v1', page: 1, total: 2, asset: 'cache/echo-files/pdf-view-otherses/pdf-x.png' }) },
  });
  assert.equal(h.mod.pdf.error, 'The PDF renderer gave an unusable answer.');
  assert.equal(h.mod.pdf.asset, null);
  assert.ok(!h.execs.some((c) => c[0] === 'rm'), "another session's page is never removed");
});

test('PDF page rail jumps directly without rendering intermediate pages', async () => {
  const file = { path: '/repo/big.pdf', root: '/repo', on: null };
  let conversions = 0;
  const renderPdf = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-railsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : (conversions++, { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(a[3]), total: 140, asset: `cache/echo-files/${a[7]}/pdf-p${a[3]}-n${conversions}.png` }) });
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf });
  const pdf = () => h.mod.pdf;
  assert.equal(pdf().total, 140);
  assert.equal(pdf().shown, 1);
  assert.equal(conversions, 1);

  // Closed until measured wide: a narrow reader keeps the rail hidden.
  assert.equal(pdf().pages.open, false);
  assert.equal(find(h.mod.render(), 'pdf-pages'), undefined);
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 300, height: 600 }, h.cx);
  assert.equal(pdf().pages.open, false, 'a narrow reader keeps the rail hidden');
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 800, height: 600 }, h.cx);
  assert.equal(pdf().pages.open, true, 'a wide reader opens the rail');
  assert.ok(find(h.mod.render(), 'pdf-pages'), 'the rail mounts');
  assert.ok(find(h.mod.render(), 'pdf-pages-toggle').styles.on_click, 'the toggle is live while open');
  assert.deepEqual(pdf().pages.scroll.calls, [[0, 'center']], 'opening reveals the selected page');

  // Clicking row 119 jumps straight there: one conversion, no walk through pages.
  find(h.mod.render(), 'pdf-pages-list').handlers.item('119', h.cx);
  assert.equal(pdf().page, 119);
  await h.flush();
  assert.equal(pdf().shown, 119);
  assert.equal(conversions, 2, 'a jump renders only the selected page');
  assert.deepEqual(pdf().pages.scroll.calls.at(-1), [118, 'center'], 'the selected row scrolls into view');

  // The jump field rejects junk and out-of-range pages without any render.
  for (const bad of ['ten', '141', '0']) {
    pdf().pages.input.set_value(bad);
    pdf().pages.input.handlers.submit({}, h.cx);
    assert.equal(pdf().pages.invalid, true, `'${bad}' is rejected`);
    assert.match(strings(h.mod.render()), /Enter 1–140/);
  }
  assert.equal(conversions, 2, 'invalid jumps never reach the renderer');
  pdf().pages.input.handlers.change({}, h.cx);
  assert.equal(pdf().pages.invalid, false, 'typing clears the range warning');

  // A valid jump works from the field too, and clears the input.
  pdf().pages.input.set_value('6');
  pdf().pages.input.handlers.submit({}, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 6);
  assert.equal(pdf().pages.input.value(), '', 'the field clears after a jump');
  assert.equal(conversions, 3);
  assert.deepEqual(pdf().pages.scroll.calls.at(-1), [5, 'center']);

  // Toggling collapses the rail; the page and its zoom do not move.
  const zoom = [pdf().viewport.scale, pdf().viewport.x, pdf().viewport.y];
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  assert.equal(pdf().pages.open, false);
  assert.equal(find(h.mod.render(), 'pdf-pages'), undefined);
  assert.deepEqual([pdf().viewport.scale, pdf().viewport.x, pdf().viewport.y], zoom, 'the transform survives a toggle');
  assert.equal(conversions, 3, 'toggling does no disk work');

  // An explicit toggle overrides the width heuristic both ways.
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 300, height: 600 }, h.cx);
  assert.equal(pdf().pages.open, false, 'an explicit close overrides width');
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  assert.equal(pdf().pages.open, true, 'an explicit open overrides narrow width');
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 800, height: 600 }, h.cx);
  assert.equal(pdf().pages.open, true, 'an explicit open overrides width too');

  // Stale handlers on a closed document are inert; close releases the handles.
  const closed = pdf();
  const deletesAtClose = h.execs.filter((c) => c[0] === 'rm').length;
  await h.mod.close();
  assert.equal(closed.pages.input.released, true);
  assert.equal(closed.pages.scroll.released, true);
  assert.ok(h.execs.some((c) => c[0] === 'python3' && c[3] === '--close' && c[4] === 'pdf-view-railsess'));
  closed.pages.input.set_value('7');
  closed.pages.input.handlers.submit({}, h.cx);
  assert.equal(closed.page, 6, 'a stale submit cannot move a closed document');
  assert.equal(conversions, 3, 'no range exec or page paint happens after close');
  assert.equal(h.execs.filter((c) => c[0] === 'rm').length, deletesAtClose, 'stale page rows delete nothing');
});

test('PDF scroll and arrow keys page the document, zoom stays gesture-only', async () => {
  const file = { path: '/repo/scroll.pdf', root: '/repo', on: null };
  let conversions = 0;
  let time = 1000;
  const renderPdf = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-scrollsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : (conversions++, { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(a[3]), total: 4, asset: `cache/echo-files/${a[7]}/pdf-p${a[3]}-n${conversions}.png` }) });
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf, now: () => time });
  const pdf = () => h.mod.pdf;
  const vp = () => find(h.mod.render(), 'image-viewport');
  const wheel = (over) => find(h.mod.render(), 'pdf-scroll-surface').handlers.on_scroll_wheel({ bounds: { width: 400, height: 200 }, modifiers: {}, ...over }, h.cx);
  const key = (over) => vp().handlers.on_key_down({ modifiers: {}, ...over }, h.cx);
  assert.equal(pdf().shown, 1);
  assert.equal(conversions, 1);
  // The canvas owns the wheel exactly once — on the persistent surface, never
  // the frame — while keys, pinch, drag and click stay on the frame.
  assert.equal(vp().handlers.on_scroll_wheel, undefined);

  // The canvas owns keys and scroll; the rail and jump field do not.
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 800, height: 600 }, h.cx);
  assert.ok(vp().handlers.on_key_down, 'the document canvas takes the keyboard');
  assert.equal(find(h.mod.render(), 'pdf-pages-list').handlers.on_key_down, undefined);
  assert.equal(find(h.mod.render(), 'pdf-page-jump').handlers.on_key_down, undefined);

  // A short swipe accumulates; crossing the threshold turns exactly one page.
  wheel({ delta: { x: 0, y: -20 }, touch_phase: 'started' });
  wheel({ delta: { x: 0, y: -10 }, touch_phase: 'moved' });
  assert.equal(pdf().page, 1, 'below the threshold nothing turns');
  wheel({ delta: { x: 0, y: -15 }, touch_phase: 'moved' });
  assert.equal(pdf().page, 2);
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(conversions, 2, 'inertia after a turn is dropped');
  assert.equal(pdf().shown, 2);

  // A fresh swipe the other way turns one page back — for free, from memory.
  time += 260;
  wheel({ delta: { x: 0, y: 55 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 1);
  assert.equal(conversions, 2, 'a cached page returns without a render');
  time += 260;
  wheel({ delta: { x: 0, y: 60 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 1, 'the first page cannot scroll further');
  assert.equal(conversions, 2);

  // A notched wheel pages rather than zooms.
  time += 260;
  wheel({ delta: { x: 0, y: -90 }, delta_lines: { x: 0, y: -3 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 2);
  assert.equal(pdf().viewport.scale, 1, 'notches page rather than zoom');
  assert.equal(conversions, 2);

  // Horizontal-only and cancelled packets change nothing.
  wheel({ delta: { x: -60, y: -10 }, touch_phase: 'started' });
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'cancelled' });
  await h.flush();
  assert.equal(pdf().page, 2);
  assert.equal(conversions, 2);

  // Ctrl/Cmd wheel and pinch still zoom instead of paging.
  wheel({ delta: { x: 0, y: -30 }, modifiers: { control: true } });
  assert.notEqual(pdf().viewport.scale, 1, 'ctrl-scroll zooms');
  assert.equal(pdf().page, 2);
  pdf().viewport.reset();
  vp().handlers.on_pinch({ delta: 1, touch_phase: 'moved', bounds: { width: 400, height: 200 }, local_position: { x: 200, y: 100 } }, h.cx);
  assert.equal(pdf().viewport.scale, 2);
  assert.equal(pdf().page, 2, 'pinch zooms rather than pages');

  // Zoomed: a swipe pans to the bottom edge; its tail cannot turn, a new
  // burst can.
  time += 260;
  wheel({ delta: { x: 0, y: -500 }, touch_phase: 'started' });
  assert.equal(pdf().page, 2, 'the first motion pans');
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(conversions, 2, 'a swipe that panned cannot turn at the edge');
  time += 260;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'a fresh swipe at the edge turns one page');
  assert.equal(pdf().viewport.scale, 1, 'paging fits the new page');
  assert.equal(conversions, 3);

  // The last page clamps.
  time += 260;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4);
  assert.equal(conversions, 4);
  time += 260;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'the last page cannot scroll further');
  assert.equal(conversions, 4);

  // Arrow keys only work with the canvas focused, one step per press.
  key({ keystroke: 'up' });
  assert.equal(pdf().page, 4, 'keys without canvas focus are ignored');
  vp().handlers['down-left']({ click_count: 1, local_position: { x: 10, y: 10 }, bounds: { width: 400, height: 200 }, modifiers: {} }, h.cx);
  key({ keystroke: 'up' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'a focused Up steps one page');
  key({ keystroke: 'up', is_held: true });
  await h.flush();
  assert.equal(pdf().shown, 3, 'a held key does not repeat pages');
  key({ keystroke: 'cmd-up' });
  assert.equal(pdf().page, 3, 'modified chords pass through');
  assert.equal(conversions, 4);

  // A key mid-render is consumed, not queued into a second page: page 4 is
  // forgotten first so the jump really does render.
  pdf().cache.delete(4);
  pdf().go(4, h.cx);
  key({ keystroke: 'down' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'the pressed key did not queue page 4 again');
  assert.equal(conversions, 5);

  // Standalone images keep gesture-only input: no keyboard or paging at all.
  const img = await ready({ mode: 'viewer', viewer: 'v2', file: { path: '/repo/shot.png', root: '/repo', on: null } });
  assert.equal(find(img.mod.render(), 'image-viewport').handlers.on_key_down, undefined);
});

test('a PDF scroll burst turns one page until 250 ms of quiet', async () => {
  const file = { path: '/repo/burst.pdf', root: '/repo', on: null };
  let conversions = 0;
  let time = 1000;
  const renderPdf = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-burstsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : (conversions++, { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(a[3]), total: 12, asset: `cache/echo-files/${a[7]}/pdf-p${a[3]}-n${conversions}.png` }) });
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf, now: () => time });
  const pdf = () => h.mod.pdf;
  const vp = () => find(h.mod.render(), 'image-viewport');
  const wheel = (over) => find(h.mod.render(), 'pdf-scroll-surface').handlers.on_scroll_wheel({ bounds: { width: 400, height: 200 }, modifiers: {}, ...over }, h.cx);
  assert.equal(pdf().shown, 1);

  // One physical flick — started -52, ended 0, started 0, moved -49 — turns
  // once, never twice: the synthesized tail rides the same burst.
  wheel({ delta: { x: 0, y: -52 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 2, 'crossing the threshold turns once');
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' });
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'started' });
  wheel({ delta: { x: 0, y: -49 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 2, 'the synthesized tail cannot turn a second page');
  assert.equal(conversions, 2);

  // A reverse-sign tail inside the burst never bounces back either.
  wheel({ delta: { x: 0, y: 60 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 2);

  // Continuous motion packets keep the latch: ~100 ms apart for >500 ms is
  // one burst — a `moved` tail can't fake a fresh contact.
  for (let i = 0; i < 6; i++) {
    time += 100;
    wheel({ delta: { x: 0, y: -60 }, touch_phase: 'moved' });
  }
  await h.flush();
  assert.equal(pdf().shown, 2, 'a fast packet train is still one burst');
  assert.equal(conversions, 2);

  // 249 ms is not enough quiet; 250 ms re-arms the latch.
  time += 249;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 2, 'a packet inside the quiet window is still the same burst');
  time += 250;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'a deliberate scroll after quiet turns once');
  assert.equal(conversions, 3);

  // Notched packets: a rapid train is one page, whatever phase the OS sends.
  time += 260;
  wheel({ delta_lines: { x: 0, y: -1 }, touch_phase: 'started' });
  wheel({ delta_lines: { x: 0, y: -1 }, touch_phase: 'moved' });
  wheel({ delta_lines: { x: 0, y: -1 }, touch_phase: 'started' });
  time += 120;
  wheel({ delta_lines: { x: 0, y: -1 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'a rapid notch train is one page, not one per packet');
  assert.equal(conversions, 4);

  // Both input units share the latch: a px tail after the notches adds nothing.
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 4);
  assert.equal(conversions, 4);

  // A deliberate reverse scroll after quiet turns back exactly one page.
  time += 260;
  wheel({ delta_lines: { x: 0, y: 1 }, touch_phase: 'moved' });
  wheel({ delta_lines: { x: 0, y: 1 }, touch_phase: 'ended' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'reverse after quiet turns one page back');
  assert.equal(conversions, 4, 'a cached page costs nothing');

  // Zoomed: a burst that panned can't turn at the edge — 'ended' and a fresh
  // 'started' change nothing; it needs real quiet.
  pdf().viewport.zoomBy(2, { x: 0.5, y: 0.5 });
  time += 260;
  wheel({ delta: { x: 0, y: -300 }, touch_phase: 'started' });
  assert.equal(pdf().page, 3, 'the swipe pans first');
  wheel({ delta: { x: 0, y: -40 }, touch_phase: 'ended' });
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'an edge turn needs a new burst, not a new phase');
  assert.equal(conversions, 4);
  time += 260;
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'the new burst at the edge turns');
  assert.equal(pdf().viewport.scale, 1, 'paging refits');
  assert.equal(conversions, 4, 'the edge target was already cached');

  // A spent burst blocks the wheel, never the keyboard.
  wheel({ delta: { x: 0, y: -60 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 4, "the turn's own burst cannot add a page");
  vp().handlers['down-left']({ click_count: 1, local_position: { x: 10, y: 10 }, bounds: { width: 400, height: 200 }, modifiers: {} }, h.cx);
  vp().handlers.on_key_down({ keystroke: 'down', modifiers: {} }, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 5, 'a key turns immediately inside a scroll burst');
  assert.equal(conversions, 5);

  // Modifier zoom is untouched, and its unmodified tail cannot page.
  time += 260;
  wheel({ delta: { x: 0, y: -120 }, modifiers: { control: true } });
  assert.notEqual(pdf().viewport.scale, 1, 'ctrl-scroll still zooms');
  assert.equal(pdf().page, 5, 'and never pages');
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 5, "the zoom burst's unmodified tail stays blocked");

  // A swipe mid-render is consumed whole; its tail can't queue a second page.
  pdf().viewport.reset();
  time += 260;
  pdf().go(6, h.cx);
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'started' }); // during the render
  await h.flush();
  assert.equal(pdf().shown, 6);
  assert.equal(conversions, 6);
  wheel({ delta: { x: 0, y: -80 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 6, 'the burst blocked while rendering queues nothing');
  assert.equal(conversions, 6);
});

test('a PDF scroll re-arms on a fresh contact or real-motion quiet', async () => {
  const file = { path: '/repo/recontact.pdf', root: '/repo', on: null };
  let conversions = 0;
  let time = 1000;
  const renderPdf = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-recontactsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : (conversions++, { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(a[3]), total: 12, asset: `cache/echo-files/${a[7]}/pdf-p${a[3]}-n${conversions}.png` }) });
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf, now: () => time });
  const pdf = () => h.mod.pdf;
  const surf = () => find(h.mod.render(), 'pdf-scroll-surface');
  // Every wheel packet arrives at the same fixed point on the persistent
  // surface — no click, hover or move to re-acquire the target.
  const wheel = (over) => surf().handlers.on_scroll_wheel({ bounds: { width: 400, height: 200 }, local_position: { x: 200, y: 100 }, modifiers: {}, ...over }, h.cx);
  assert.equal(pdf().shown, 1);

  // The surface is a transparent absolute inset-0 layer above the leaf
  // raster, still there unchanged after a page swap.
  assert.equal(surf().styles.absolute !== undefined, true);
  assert.equal(surf().styles.inset_0 !== undefined, true);
  assert.equal(find(h.mod.render(), 'image-viewport').handlers.on_scroll_wheel, undefined, 'the frame never duplicates the wheel handler');

  // The reported trace: flick at t=0, end at t=335, a real re-touch at
  // t=470, motion at t=480 — the second swipe turns without the full quiet.
  wheel({ delta: { x: 0, y: -52 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 2);
  assert.ok(find(h.mod.render(), 'pdf-scroll-surface'), 'the surface survives the page swap');
  time += 335;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' });
  time += 135;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'started' });
  time += 10;
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 3, 'a re-touch long after the end is a fresh contact');
  assert.equal(conversions, 3);

  // A `started` inside 60 ms of the end is still the synthesized tail.
  time += 400;
  wheel({ delta: { x: 0, y: -52 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4);
  time += 40;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' });
  time += 30;
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'a started inside the recontact window stays latched');
  time += 60;
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 4, 'and its tail stays latched too');

  // A genuine re-touch — a `started` >60 ms after an end — opens a fresh
  // contact even though a moved tail has kept arriving inside 250 ms.
  time += 120;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' }); // repeated end noise moves nothing
  time += 70;
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 5, 'a started >60 ms after an end re-arms immediately');
  assert.equal(conversions, 5);

  // With no fresh contact at all, 250 ms of real-motion silence re-arms —
  // end and zero packets keep arriving but move no clock.
  time += 100;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' });
  time += 80;
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'moved' });
  time += 80;
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'moved' });
  await h.flush();
  assert.equal(pdf().shown, 6, '250 ms since the last motion re-arms through end/zero noise');
  assert.equal(conversions, 6);

  // A bare `started` with no intervening end is just another packet — it
  // can't re-arm the latch by itself.
  wheel({ delta: { x: 0, y: -50 }, touch_phase: 'started' });
  await h.flush();
  assert.equal(pdf().shown, 6, 'a started without an end cannot fake a new contact');
  assert.equal(conversions, 6);
});

test('PDF caches ten pages in memory and warms only one neighbor', async () => {
  const file = { path: '/repo/cache.pdf', root: '/repo', on: null };
  let conversions = 0;
  let ver = 'v1';
  const renderPdf = (a) => {
    if (a[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: 'pdf-view-cachesess' }) };
    if (a[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    const page = Math.min(Number(a[3]), 12);
    if (a[4] === ver && Number(a[5]) > 0 && page === Number(a[6])) return { code: 0, stdout: JSON.stringify({ same: true }) };
    conversions++;
    return { code: 0, stdout: JSON.stringify({ version: ver, page, total: 12, asset: `cache/echo-files/${a[7]}/pdf-p${page}-n${conversions}.png` }) };
  };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf });
  const pdf = () => h.mod.pdf;
  assert.equal(pdf().shown, 1);
  assert.equal(conversions, 1, 'the first open renders one page, no faster');

  // After the pause exactly one speculative neighbor renders — quietly.
  const notifies = h.live.notifies;
  await h.advance(0);
  assert.equal(conversions, 2, 'one neighbor warms after the pause, nothing cascades');
  assert.equal(pdf().shown, 1, 'the warm never moves the view');
  assert.equal(h.live.notifies, notifies, 'a warm paints nothing');
  assert.ok(pdf().cache.has(2));

  // The warmed page and the way back are synchronous — no helper round trips.
  pdf().go(2, h.cx);
  assert.equal(pdf().shown, 2);
  assert.equal(conversions, 2, 'a warmed page is free');
  pdf().go(1, h.cx);
  assert.equal(pdf().shown, 1);
  assert.equal(conversions, 2, 'going back is free too');

  // A long jump renders only its target, then warms its neighbor.
  pdf().go(8, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 8);
  assert.equal(conversions, 3, 'a jump renders its page, not the pages between');
  await h.advance(0);
  assert.equal(conversions, 4);
  assert.ok(pdf().cache.has(9));
  assert.ok(!pdf().cache.has(10), 'no chained speculation');

  // Reversing warms the neighbor in the new direction only.
  pdf().go(6, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 6);
  assert.equal(conversions, 5);
  await h.advance(0);
  assert.equal(conversions, 6);
  assert.ok(pdf().cache.has(5));

  // Eleven distinct rasters: the map caps at ten — the least recently used
  // owned raster is deleted, the displayed page survives.
  pdf().go(4, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 4);
  assert.equal(conversions, 7);
  await h.advance(0); // warms 3
  assert.equal(conversions, 8);
  pdf().go(10, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 10);
  assert.equal(conversions, 9);
  await h.advance(0); // warms 11
  assert.equal(conversions, 10);
  assert.equal(pdf().cache.size, 10, 'ten rasters is the cap, none evicted yet');
  pdf().go(12, h.cx);
  await h.flush();
  assert.equal(pdf().shown, 12);
  assert.equal(conversions, 11);
  assert.equal(pdf().cache.size, 10);
  assert.ok(pdf().cache.has(12), 'the displayed page is never evicted');
  assert.ok(!pdf().cache.has(2), 'the least recently used page is evicted');
  assert.ok(
    h.execs.some((c) => c[0] === 'rm' && c.at(-1).endsWith('/pdf-p2-n2.png')),
    "eviction removes only this session's raster",
  );
  await h.advance(0);
  assert.equal(conversions, 11, 'the last page warms nothing');

  // A modified file invalidates every remembered page; zoom survives.
  pdf().viewport.zoomBy(2, { x: 0.5, y: 0.5 });
  ver = 'v2';
  h.tick();
  await h.flush();
  assert.equal(pdf().version, 'v2');
  assert.equal(pdf().cache.size, 1, 'only the re-rendered page is kept');
  assert.equal(pdf().shown, 12);
  assert.equal(pdf().viewport.scale, 2, 'the transform survives a republish');

  // Close drops the cache without an rm storm and retires the session.
  const rms = h.execs.filter((c) => c[0] === 'rm').length;
  await h.mod.close();
  assert.equal(h.execs.filter((c) => c[0] === 'rm').length, rms, 'close never deletes cached files');
  assert.equal(pdf().preloadTimer, null);
  assert.ok(h.execs.some((c) => c[0] === 'python3' && c[3] === '--close' && c[4] === 'pdf-view-cachesess'));
});

test('a held PDF warm promotes, obsolete and stale warms drop, close is quiet', async () => {
  const file = { path: '/repo/warm.pdf', root: '/repo', on: null };
  const calls = [];
  let ver = 'v1';
  const held = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-warmsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : new Promise((resolve) => calls.push({ a, resolve }));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf: held });
  const pdf = () => h.mod.pdf;
  const answer = (call, page, version = ver) =>
    call.resolve({ code: 0, stdout: JSON.stringify({ version, page, total: 12, asset: `cache/echo-files/pdf-view-warmsess/pdf-p${page}-${version}.png` }) });
  assert.equal(calls.length, 1);
  answer(calls[0], 1);
  await h.flush();
  assert.equal(pdf().shown, 1);

  // The neighbor warms on the next turn — nothing speculative before it.
  await h.flush();
  assert.equal(calls.length, 1, 'no speculative read before the next turn');
  await h.advance(0);
  assert.equal(calls.length, 2);
  assert.equal(Number(calls[1].a[3]), 2, 'the warm asks only for the next page');

  // Jumping far while the warm is held starts the real page immediately.
  pdf().go(9, h.cx);
  assert.equal(calls.length, 3, 'the foreground does not wait on a held warm');
  assert.equal(Number(calls[2].a[3]), 9);
  answer(calls[2], 9);
  await h.flush();
  assert.equal(pdf().shown, 9);

  // The obsolete warm's late reply is dropped — not shown, not cached.
  answer(calls[1], 2);
  await h.flush();
  assert.equal(pdf().shown, 9);
  assert.ok(!pdf().cache.has(2), 'obsolete warm output is released');

  // Its finish re-evaluates the real neighbor once: 10 warms next.
  await h.advance(0);
  assert.equal(calls.length, 4);
  assert.equal(Number(calls[3].a[3]), 10);

  // A jump onto the warm's own target reuses it — no duplicate call.
  pdf().go(10, h.cx);
  assert.equal(calls.length, 4, 'a promoted warm is never duplicated');
  answer(calls[3], 10);
  await h.flush();
  assert.equal(pdf().shown, 10, 'the held warm publishes when promoted');

  // Page 11 renders foreground, then the source changes under a held warm.
  pdf().go(11, h.cx);
  assert.equal(calls.length, 5);
  answer(calls[4], 11);
  await h.flush();
  assert.equal(pdf().shown, 11);
  await h.advance(0);
  assert.equal(calls.length, 6);
  assert.equal(Number(calls[5].a[3]), 12, 'a warm was in flight when the file changed');
  ver = 'v2';
  h.tick();
  await h.flush();
  assert.equal(calls.length, 7);
  answer(calls[6], 11, 'v2');
  await h.flush();
  assert.equal(pdf().version, 'v2');
  assert.equal(pdf().cache.size, 1, 'the version change invalidated old rasters');

  // The stale warm answering v1 cannot repopulate or invalidate the new cache.
  answer(calls[5], 12, 'v1');
  await h.flush();
  assert.equal(pdf().shown, 11);
  assert.equal(pdf().cache.size, 1, 'a stale-version reply is dropped only');

  // The real neighbor re-arms under the live version.
  await h.advance(0);
  assert.equal(calls.length, 8);
  assert.equal(Number(calls[7].a[3]), 12);
  answer(calls[7], 12, 'v2');
  await h.flush();
  assert.ok(pdf().cache.has(12));

  // A warm that fails while promoted falls back to a real foreground render.
  pdf().go(9, h.cx); // evicted by the invalidation: a genuine render
  assert.equal(calls.length, 9);
  answer(calls[8], 9, 'v2');
  await h.flush();
  assert.equal(pdf().shown, 9);
  await h.advance(0); // direction now backwards: 8 warms
  assert.equal(calls.length, 10);
  assert.equal(Number(calls[9].a[3]), 8);
  pdf().go(8, h.cx);
  assert.equal(calls.length, 10, 'a promoted warm is reused, not redone');
  calls[9].resolve({ code: 1, stderr: 'render blew up' });
  await h.flush();
  assert.equal(calls.length, 11, 'the promoted failure fell back to the foreground');
  answer(calls[10], 8, 'v2');
  await h.flush();
  assert.equal(pdf().shown, 8);
  assert.equal(pdf().error, null, 'a speculative failure never shows an error');

  // Close while warming drops the worker and publishes nothing late.
  await h.advance(0); // warms 7
  assert.equal(calls.length, 12);
  const closing = h.mod.close();
  assert.equal(pdf().warming, null, 'close drops the pending warm');
  calls[11].resolve({ code: 1, stderr: 'late' });
  await closing;
  await h.flush();
  assert.equal(pdf().shown, 8, 'nothing publishes after close');
  assert.equal(pdf().error, null);
});

test('PDF epochs drop stale stat replies and failures release every raster', async () => {
  const file = { path: '/repo/epochs.pdf', root: '/repo', on: null };
  const calls = [];
  const held = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-epochsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : new Promise((resolve) => calls.push({ a, resolve }));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf: held });
  const pdf = () => h.mod.pdf;
  const answer = (call, page, version) =>
    call.resolve({ code: 0, stdout: JSON.stringify({ version, page, total: 12, asset: `cache/echo-files/pdf-view-epochsess/pdf-p${page}-${version}.png` }) });
  const same = (call) => call.resolve({ code: 0, stdout: JSON.stringify({ same: true }) });
  assert.equal(calls.length, 1);
  answer(calls[0], 1, 'v1');
  await h.flush();
  assert.equal(pdf().shown, 1);

  // A stat read held while a warm is promoted must not duplicate it.
  await h.advance(0); // warms 2
  assert.equal(calls.length, 2);
  h.tick();
  await h.flush();
  assert.equal(calls.length, 3, 'the stat read on the displayed page runs');
  pdf().go(2, h.cx);
  assert.equal(calls.length, 3, 'the promoted warm suppresses the foreground');
  same(calls[2]); // replies for the superseded request
  await h.flush();
  assert.equal(calls.length, 3, 'no second render for the warming page');
  assert.equal(pdf().shown, 1, 'the view still waits on the warm');
  answer(calls[1], 2, 'v1');
  await h.flush();
  assert.equal(pdf().shown, 2, 'the warm publishes when it lands');
  assert.equal(calls.length, 3);

  // A warm that sees a new version invalidates; the stale stat is dropped.
  await h.advance(0); // warms 3
  assert.equal(calls.length, 4);
  h.tick();
  await h.flush();
  assert.equal(calls.length, 5, 'a stat read on page 2 is held');
  answer(calls[3], 3, 'v2'); // the file changed under the warm
  await h.flush();
  assert.equal(pdf().version, '', 'every old raster was dropped');
  assert.equal(pdf().shown, 0);
  const rms = () => h.execs.filter((c) => c[0] === 'rm').map((c) => c.at(-1));
  assert.ok(rms().some((p) => p.endsWith('/pdf-p3-v2.png')), 'the speculative raster is released');
  assert.ok(rms().some((p) => p.endsWith('/pdf-p2-v1.png')), 'the displayed raster is released');
  assert.ok(rms().some((p) => p.endsWith('/pdf-p1-v1.png')), 'cached pages go too');
  same(calls[4]); // the stat computed under the old fingerprint lands late
  await h.flush();
  assert.equal(calls.length, 6, 'a fresh foreground read runs with a clean slate');
  assert.equal(calls[5].a[4], '', 'the old version is forgotten');
  assert.equal(Number(calls[5].a[6]), 0, 'no stale page counts as shown');
  answer(calls[5], 2, 'v2');
  await h.flush();
  assert.equal(pdf().version, 'v2');
  assert.equal(pdf().shown, 2);
  assert.equal(pdf().cache.size, 1);

  // A foreground failure deletes every raster this viewer knew about.
  await h.advance(0); // warms 3
  assert.equal(calls.length, 7);
  answer(calls[6], 3, 'v2');
  await h.flush();
  assert.ok(pdf().cache.has(3));
  const before = h.execs.filter((c) => c[0] === 'rm').length;
  pdf().go(4, h.cx);
  assert.equal(calls.length, 8);
  calls[7].resolve({ code: 1, stderr: 'disk full' });
  await h.flush();
  assert.equal(pdf().error, 'disk full');
  assert.equal(pdf().asset, null);
  const gone = rms().slice(before);
  assert.ok(gone.some((p) => p.endsWith('/pdf-p2-v2.png')), 'the displayed raster is deleted');
  assert.ok(gone.some((p) => p.endsWith('/pdf-p3-v2.png')), 'the warmed raster is deleted');
  await h.mod.close();
});

test('a held PDF turn keeps the old page, zoom and rail until the swap', async () => {
  const file = { path: '/repo/turns.pdf', root: '/repo', on: null };
  const calls = [];
  const held = (a) =>
    a[2] === '--new' ? { code: 0, stdout: JSON.stringify({ session: 'pdf-view-turnsess' }) }
    : a[2] === '--close' ? { code: 0, stdout: JSON.stringify({ closed: true }) }
    : new Promise((resolve) => calls.push({ a, resolve }));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf: held });
  const pdf = () => h.mod.pdf;
  const answer = (call, page, version = 'v1') =>
    call.resolve({ code: 0, stdout: JSON.stringify({ version, page, total: 12, asset: `cache/echo-files/pdf-view-turnsess/pdf-p${page}-${version}.png` }) });
  assert.equal(calls.length, 1);
  answer(calls[0], 1);
  await h.flush();
  assert.equal(pdf().shown, 1);
  assert.equal(pdf().waitingHint, false, 'a first open never hints');

  pdf().pages.measure(800, h.cx); // open the rail so reveals are observable
  const reveals = pdf().pages.scroll.calls.length;
  pdf().viewport.zoomBy(2, { x: 0.5, y: 0.5 });

  // A held turn: everything on screen still describes the old page.
  pdf().go(5, h.cx);
  assert.equal(calls.length, 2, 'the turn starts one real render');
  assert.equal(pdf().page, 5);
  assert.equal(pdf().shown, 1);
  const mid = h.mod.render();
  assert.ok(
    strings(find(mid, 'viewer-pdf')).includes('image:cache/echo-files/pdf-view-turnsess/pdf-p1-v1.png'),
    'the old raster keeps painting',
  );
  assert.ok(strings(find(mid, 'pdf-bar')).includes('Page 1 of 12'), 'the label still names the old page');
  assert.equal(pdf().viewport.scale, 2, 'the zoom survives the wait');
  assert.equal(pdf().pages.scroll.calls.length, reveals, 'the rail does not move at request time');

  // A slow turn raises the toolbar hint — never the canvas.
  await h.advance(299);
  assert.ok(!find(h.mod.render(), 'pdf-turn-status'), 'no hint before 300 ms');
  await h.advance(1);
  assert.equal(pdf().waitingHint, true);
  const status = find(h.mod.render(), 'pdf-turn-status');
  assert.ok(status && strings(status).includes('Loading page 5…'));

  // Redirecting mid-turn drops the hint instantly; A's late raster is kept
  // in memory, never flashed.
  pdf().go(8, h.cx);
  assert.equal(pdf().waitingHint, false, 'redirect clears the hint now');
  assert.ok(!find(h.mod.render(), 'pdf-turn-status'));
  assert.equal(calls.length, 2, 'the redirect reuses the in-flight poll');
  answer(calls[1], 5);
  await h.flush();
  assert.equal(pdf().shown, 1, 'stale A never flashes');
  assert.equal(calls.length, 3);
  assert.ok(pdf().cache.has(5), 'the finished raster is kept, not shown');

  // B lands: asset, label, zoom and rail selection move together.
  answer(calls[2], 8);
  await h.flush();
  assert.equal(pdf().shown, 8);
  assert.equal(pdf().viewport.scale, 1, 'a real turn refits');
  assert.equal(pdf().waitingHint, false);
  const done = h.mod.render();
  assert.ok(strings(find(done, 'viewer-pdf')).includes('pdf-p8-v1.png'));
  assert.ok(strings(find(done, 'pdf-bar')).includes('Page 8 of 12'));
  assert.deepEqual(pdf().pages.scroll.calls.at(-1), [7, 'center'], 'the rail reveal lands with the swap');

  // A cached way back is synchronous and never hints.
  pdf().go(5, h.cx);
  assert.equal(pdf().shown, 5, 'a cached page swaps synchronously');
  assert.equal(calls.length, 3, 'a memory hit never renders');
  assert.equal(pdf().waitingHint, false);
  assert.ok(!find(h.mod.render(), 'pdf-turn-status'), 'a synchronous hit never hints');

  // Closing mid-turn leaves no timer to fire or hint to raise.
  pdf().go(9, h.cx);
  assert.equal(calls.length, 4);
  const closing = h.mod.close();
  calls[3].resolve({ code: 1, stderr: 'late' });
  await closing;
  await h.flush();
  await h.advance(400);
  assert.equal(pdf().waitingHint, false, 'close cancels the pending hint');
  assert.equal(pdf().error, null, 'the late failure publishes nothing');
});

test('a PDF raster paints only after its native decode reports a size', async () => {
  const file = { path: '/repo/decode.pdf', root: '/repo', on: null };
  let conversions = 0;
  const renderPdf = (a) => {
    if (a[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: 'pdf-view-decodesess' }) };
    if (a[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    const page = Math.min(Number(a[3]), 12);
    if (a[4] === 'v1' && Number(a[5]) > 0 && page === Number(a[6])) return { code: 0, stdout: JSON.stringify({ same: true }) };
    conversions++;
    return { code: 0, stdout: JSON.stringify({ version: 'v1', page, total: 12, asset: `cache/echo-files/pdf-view-decodesess/pdf-p${page}-n${conversions}.png` }) };
  };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf, autoPdfDecode: false });
  const pdf = () => h.mod.pdf;
  const probe = (asset) => find(h.mod.render(), `pdf-decode-${asset}`);
  const measure = (el, size) => el.handlers.on_size_change(size, h.cx);
  const p1 = 'cache/echo-files/pdf-view-decodesess/pdf-p1-n1.png';

  // The PNG is on disk but nothing has painted: no asset, no page label.
  assert.equal(pdf().shown, 0, 'a raster on disk is not yet a painted page');
  assert.equal(pdf().asset, null);

  const firstProbe = probe(p1);
  assert.ok(firstProbe, 'an invisible probe measures the raster');
  const boot = h.mod.render();
  assert.ok(strings(find(boot, 'image-viewport')).includes('Rendering page…'), 'the placeholder holds until paintable');
  assert.ok(!strings(find(boot, 'image-viewport')).includes('image:'), 'nothing is mounted as the page yet');

  // A zero report is still decoding; the canvas does not move.
  measure(firstProbe, { width: 0, height: 0 });
  assert.equal(pdf().shown, 0);
  assert.equal(pdf().decode?.asset, p1, 'the candidate waits for a positive size');

  // The real size publishes label, image and reveal together.
  pdf().pages.measure(800, h.cx); // open the rail so reveals are observable
  const reveals = pdf().pages.scroll.calls.length;
  measure(firstProbe, { width: 2048, height: 2048 });
  assert.equal(pdf().shown, 1);
  assert.equal(pdf().asset, p1);
  assert.equal(pdf().decode, null);
  const painted = h.mod.render();
  assert.ok(!find(painted, 'pdf-decode'), 'no hidden probe outlives its raster');
  assert.ok(strings(find(painted, 'image-viewport')).includes(`image:${p1}`));
  assert.ok(strings(find(painted, 'pdf-bar')).includes('Page 1 of 12'));
  assert.equal(pdf().pages.scroll.calls.length, reveals + 1, 'the reveal lands with the swap');
  assert.deepEqual(pdf().pages.scroll.calls.at(-1), [0, 'center']);

  // A fresh turn stages the next raster; the old page holds and still zooms.
  pdf().viewport.zoomBy(2, { x: 0.5, y: 0.5 });
  await h.advance(0); // warms 2
  pdf().go(3, h.cx);
  await h.flush();
  const p3 = 'cache/echo-files/pdf-view-decodesess/pdf-p3-n3.png';
  assert.equal(conversions, 3, 'the first page, one warm, the jump');
  assert.equal(pdf().decode?.asset, p3);
  assert.equal(pdf().shown, 1, 'the rendered raster waits for its size');
  assert.equal(pdf().viewport.scale, 2, 'the zoom survives the whole wait');
  const mid = h.mod.render();
  assert.ok(strings(find(mid, 'image-viewport')).includes(`image:${p1}`), 'the old raster keeps painting');
  assert.ok(strings(find(mid, 'pdf-bar')).includes('Page 1 of 12'));
  const p3Probe = probe(p3);
  assert.ok(p3Probe, 'the new raster gets its own probe key');

  // The 300 ms hint still answers a slow native decode.
  await h.advance(299);
  assert.ok(!find(h.mod.render(), 'pdf-turn-status'), 'no hint before 300 ms');
  await h.advance(1);
  assert.ok(strings(find(h.mod.render(), 'pdf-turn-status')).includes('Loading page 3…'));

  // Redirecting retires the candidate; its late callback publishes nothing.
  pdf().go(5, h.cx);
  assert.equal(pdf().decode, null, 'the staged candidate dies with its request');
  assert.equal(pdf().waitingHint, false, 'redirect clears the hint now');
  await h.flush();
  const p5 = 'cache/echo-files/pdf-view-decodesess/pdf-p5-n4.png';
  assert.equal(pdf().decode?.asset, p5);
  measure(p3Probe, { width: 2048, height: 2048 }); // the dropped probe fires late
  assert.equal(pdf().shown, 1, 'a stale decode callback publishes nothing');
  assert.equal(pdf().decode?.asset, p5);

  // The live candidate decodes: asset, label, zoom and rail move together.
  measure(probe(p5), { width: 2048, height: 2048 });
  assert.equal(pdf().shown, 5);
  assert.equal(pdf().asset, p5);
  assert.equal(pdf().viewport.scale, 1, 'a real turn refits');
  assert.deepEqual(pdf().pages.scroll.calls.at(-1), [4, 'center']);
  const done = h.mod.render();
  assert.ok(strings(find(done, 'image-viewport')).includes(`image:${p5}`));
  assert.ok(strings(find(done, 'pdf-bar')).includes('Page 5 of 12'));

  // Going back to the displayed page is immediate — no probe, no hint.
  pdf().go(4, h.cx);
  await h.flush();
  const p4 = 'cache/echo-files/pdf-view-decodesess/pdf-p4-n5.png';
  assert.equal(pdf().decode?.asset, p4);
  pdf().go(5, h.cx);
  assert.equal(pdf().decode, null, 'the displayed page needs no probe');
  assert.ok(!find(h.mod.render(), 'pdf-decode'));
  assert.equal(pdf().shown, 5);
  assert.equal(pdf().waitingHint, false);

  // A cache hit still needs its native measure — and costs zero renders.
  pdf().go(3, h.cx); // p3's raster survived its dropped probe
  assert.equal(pdf().decode?.asset, p3);
  assert.equal(pdf().shown, 5, 'a cached raster waits for paint like any page');
  assert.equal(conversions, 5, 'a revisit never re-renders');
  measure(probe(p3), { width: 2048, height: 2048 });
  assert.equal(pdf().shown, 3);

  // A stat poll on a pending candidate answers {same:true}: the helper knows
  // the raster exists and re-renders nothing.
  pdf().go(4, h.cx);
  assert.equal(pdf().decode?.asset, p4);
  const stats = conversions;
  h.tick(); // the periodic stat check
  await h.flush();
  assert.equal(conversions, stats, 'a stat on a pending candidate renders nothing');
  assert.equal(pdf().decode?.asset, p4, 'the candidate survives its own stat');

  // Invalidation retires the candidate and every raster; its probe can no
  // longer publish.
  const deadProbe = probe(p4);
  pdf().clearCache();
  assert.equal(pdf().decode, null);
  assert.equal(pdf().asset, null);
  assert.ok(h.execs.some((c) => c[0] === 'rm' && c.at(-1).endsWith('/pdf-p4-n5.png')), 'the pending raster is deleted');
  assert.ok(h.execs.some((c) => c[0] === 'rm' && c.at(-1).endsWith('/pdf-p3-n3.png')), 'the displayed raster is deleted');
  measure(deadProbe, { width: 2048, height: 2048 });
  assert.equal(pdf().shown, 0, 'invalidated callbacks publish nothing');

  // A re-render stages under the new epoch; closing drops it too — its probe
  // can't resurrect the document.
  pdf().refresh(h.cx);
  await h.flush();
  const refetched = pdf().decode?.asset;
  assert.ok(refetched?.includes('pdf-p4'), 'a re-render stages a fresh candidate');
  assert.equal(conversions, stats + 1, 'invalidation really re-renders');
  const lastProbe = probe(refetched);
  await h.mod.close();
  measure(lastProbe, { width: 2048, height: 2048 });
  assert.equal(pdf().asset, null, 'close drops the pending candidate');
});

test('a switch retires a late copy, close awaits cleanup, and another viewer keeps its own', async () => {
  const file = { path: '/repo/shot.png', root: '/repo', on: null };
  const releases = [];
  const held = () => new Promise((resolve) => releases.push(resolve));
  const h = await ready({ mode: 'viewer', viewer: 'v', file, copyImage: held });
  const first = copyArgs(h)[0][6];
  h.store.set('echo-files.viewers', { v: { file: { ...file, path: '/repo/other.png' }, tab: 'tab1' } });
  h.tick();
  await h.flush();
  assert.equal(releases.length, 2, "the new file's copy started while the old one was in flight");
  releases[0]({ code: 0, stdout: '' }); // the stale copy lands after the switch
  releases[1]({ code: 0, stdout: '' });
  await h.flush();
  assert.ok(rmTargets(h).includes(first), 'the late candidate is retired');
  assert.ok(rmTargets(h).every((p) => p.startsWith(CACHE)));
  const other = await ready({ mode: 'viewer', viewer: 'w', file });
  const otherCopy = copyArgs(other)[0][6];
  await h.mod.close();
  await h.flush();
  assert.ok(otherCopy && !rmTargets(h).includes(otherCopy), 'another viewer keeps its copies');
  assert.match(strings(find(other.mod.render(), 'viewer-image')), /image:cache\/echo-files\//);
});

test('a viewer id never reaches a cache name', async () => {
  const h = await ready({ mode: 'viewer', viewer: '../../outside', file: { path: '/repo/shot.png', root: '/repo', on: null } });
  const flat = h.execs.flat().filter((a) => typeof a === 'string');
  assert.ok(flat.every((a) => !a.includes('outside') && !a.includes('..')), 'no prop text in any argument');
  assert.match(strings(find(h.mod.render(), 'viewer-image')), /image:cache\/echo-files\//);
});

test('the folder icon opens the whole folder in an editor or Finder, here only', async () => {
  const zed = [{ name: 'Zed', bundle: 'dev.zed.Zed' }];
  const h = await ready({ sharedInit: { 'echo-files.editors': zed } });
  find(h.mod.render(), 'files-folder').handlers.open(true, h.cx);
  assert.match(strings(find(h.mod.render(), 'files-folder-menu')), /Open in Zed[\s\S]*Open in Finder/);
  click(h, 'files-folder-option-dev.zed.Zed');
  find(h.mod.render(), 'files-folder').handlers.open(true, h.cx);
  click(h, 'files-folder-option-finder');
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(h.execs.filter(([b]) => b === 'open'))), [['open', '-b', 'dev.zed.Zed', '/repo'], ['open', '/repo']]);
  const far = await ready({ machine: 'box', sharedInit: { 'echo-files.editors': zed } });
  assert.equal(find(far.mod.render(), 'files-folder'), undefined);
});

test('only editors that are installed are found', async () => {
  const h = await ready({ editors: ['dev.zed.Zed'] });
  assert.deepEqual([...h.store.get('echo-files.editors').map((e) => e.name)], ['Zed']);
});

const FILE_TARGET = { path: '/repo/b.md', root: '/repo', on: null, top: '/repo', dir: false, relative: 'b.md', changed: true, staged: false };
const composeKey = 'echo-files.compose';

async function assertComposerStaysClosedOnRemount(h) {
  await h.mod.close();
  const remount = await ready({ sharedInit: Object.fromEntries(h.store) });
  remount.tick();
  assert.ok(!find(remount.mod.render(), 'files-composer'));
}
const menuOf = (o) => ready({ mode: 'menu', target: FILE_TARGET, ...o });
const labels = (h) => strings(find(h.mod.render(), 'files-menu'));

test('right-click opens a menu at the pointer for that row', async () => {
  const h = await ready();
  find(h.mod.render(), 'files-list').handlers.secondary('files-row-b.md', {}, h.cx);
  const spec = h.overlays[0];
  assert.equal(spec.kind, 'popup');
  assert.equal(spec.mod, 'echo-files');
  assert.equal(spec.props.target.path, '/repo/b.md');
  assert.equal(spec.props.target.changed, true);
  assert.equal(spec.props.target.relative, 'b.md');
});

test('Files menu selection defers hover, snaps keyboard movement during wheel scrolling and resumes its spring afterward', async () => {
  const editors = Array.from({ length: 14 }, (_, i) => ({ name: `Editor ${i}`, bundle: `editor.${i}` }));
  const h = await menuOf({ now: clock => 10_000 + clock, sharedInit: { 'echo-files.editors': editors } });
  let elapsed = 0;
  const advance = async ms => {
    const end = elapsed + ms;
    while (elapsed < end) {
      const step = Math.min(end - elapsed, 16 - elapsed % 16);
      await h.advance(step);
      elapsed += step;
      if (elapsed % 16 === 0) h.tick();
    }
  };
  const select = (id) => {
    find(h.mod.render(), `files-menu-${id}`).handlers.on_hover(true, h.cx);
    return find(h.mod.render(), 'files-menu-selection');
  };
  select('open');
  const initial = select('open-tab');
  assert.deepEqual(initial.styles.top, [30]);
  assert.equal(initial.styles.spring?.[1].response, 170);
  const wheel = () => find(h.mod.render(), 'files-menu-viewport').handlers.on_scroll_wheel({ delta: { y: -60 } }, h.cx);
  wheel();
  assert.deepEqual(select('editor-editor.0').styles.top, [30]);
  const deferred = h.mod._scrollHover.timer;
  await advance(100);
  assert.deepEqual(find(h.mod.render(), 'files-menu-selection').styles.top, [30]);
  find(h.mod.render(), 'files-menu').handlers.on_key_down({ key: 'down' }, h.cx);
  assert.ok(deferred.canceled);
  const snapped = find(h.mod.render(), 'files-menu-selection');
  assert.deepEqual(snapped.styles.top, [2 * 30 + 9]);
  assert.equal(snapped.styles.transition?.[1].duration, 0);

  wheel();
  assert.deepEqual(select('editor-editor.1').styles.top, [2 * 30 + 9]);
  await advance(159);
  assert.deepEqual(find(h.mod.render(), 'files-menu-selection').styles.top, [2 * 30 + 9]);
  await advance(1);
  assert.deepEqual(find(h.mod.render(), 'files-menu-selection').styles.top, [3 * 30 + 9]);
  await advance(48);
  const thumb = h.mod._scrollThumbState.get('files-menu-list');
  assert.equal(thumb.active, false);
  assert.equal(thumb.timer, null);
  assert.equal(select('editor-editor.2').styles.spring?.[1].response, 170);
});

test('each Files menu activation executes once and closes its own overlay', async () => {
  const sharedInit = { 'echo-files.editors': [{ name: 'Zed', bundle: 'dev.zed.Zed' }], 'echo-files.has-changes': true };
  const cases = [
    ['copy-relative', h => assert.deepEqual(h.clipboard, ['b.md'])],
    ['copy-path', h => assert.deepEqual(h.clipboard, ['/repo/b.md'])],
    ['reveal', h => assert.deepEqual(h.execs[0], ['open', '-R', '/repo/b.md'])],
    ['default', h => assert.deepEqual(h.execs[0], ['open', '/repo/b.md'])],
    ['editor-dev.zed.Zed', h => assert.deepEqual(h.execs[0], ['open', '-b', 'dev.zed.Zed', '/repo/b.md'])],
    ['open-tab', h => {
      assert.equal(tabs(h).at(-1)[1].props.mode, 'viewer');
      assert.equal(viewers(h)[0].preview, false);
    }],
  ];
  for (const [id, check] of cases) {
    const h = await menuOf({ sharedInit });
    assert.match(labels(h), /Open[\s\S]*Open in New Tab[\s\S]*Open in Zed[\s\S]*Open in Default App[\s\S]*Show in Finder[\s\S]*Show Diff[\s\S]*Copy Relative Path[\s\S]*Copy Full Path/);
    click(h, `files-menu-${id}`);
    click(h, `files-menu-${id}`);
    await h.flush();
    assert.equal(h.closed.length, 1);
    check(h);
  }
});

test('Show Diff hands the file to Source Control the way its own list does', async () => {
  const h = await menuOf({ sharedInit: { 'echo-files.has-changes': true }, target: { ...FILE_TARGET, path: '/repo/src/main.go', root: '/repo/src', relative: 'src/main.go', staged: true } });
  click(h, 'files-menu-diff');
  const args = h.overlays.find(overlay => overlay.props?.role === 'open-diff');
  assert.equal(args.mod, 'echo-git');
  assert.equal(args.props.space, 's');
  assert.equal(args.props.selection.path, 'src/main.go', 'by path from the Git root');
  assert.equal(args.props.selection.scope, 'staged');
  assert.equal(args.props.selection.context, JSON.stringify({ cwd: '/repo', on: null }));
});

test('what does not apply is not offered', async () => {
  const unchanged = await menuOf({ target: { ...FILE_TARGET, changed: false }, sharedInit: { 'echo-files.has-changes': true } });
  assert.doesNotMatch(labels(unchanged), /Show Diff/);
  const noChanges = await menuOf({ sharedInit: { 'echo-files.has-changes': false } });
  assert.doesNotMatch(labels(noChanges), /Show Diff/);
  const folder = await menuOf({ target: { ...FILE_TARGET, dir: true, changed: false }, sharedInit: { 'echo-files.editors': [{ name: 'Zed', bundle: 'dev.zed.Zed' }] } });
  assert.doesNotMatch(labels(folder), /Open in New Tab|default app|Show Diff/);
  assert.match(labels(folder), /Open in Zed[\s\S]*Show in Finder[\s\S]*Copy/);
  const far = await menuOf({ target: { ...FILE_TARGET, on: 'box' }, sharedInit: { 'echo-files.editors': [{ name: 'Zed', bundle: 'dev.zed.Zed' }] } });
  assert.doesNotMatch(labels(far), /Zed|Finder|default app/);
  assert.match(labels(far), /Copy Full Path/);
});

test('sending to an agent asks for a prompt, then sends the path and not the file', async () => {
  const known = [CLAUDE];
  const h = await ready({ agents: [AGENT('t1')], known });
  const menu = await menuOf({ agents: [AGENT('t1')], sharedInit: { 'echo-files.new-agents.': [{ key: 'claude', name: 'Claude Code', run: ['claude'] }] } });
  assert.match(labels(menu), /Send to Agent[\s\S]*Agent t1[\s\S]*Agent t1 Sub-agent[\s\S]*Send to New Agent[\s\S]*Claude Code/);
  click(menu, 'files-menu-agent-t1');
  const asked = menu.store.get(composeKey);
  assert.equal(asked.address, 't1');
  assert.equal(asked.space, 's');
  h.store.set(composeKey, asked);
  h.tick();
  assert.equal(h.store.get(composeKey), null, 'consumed before the user starts typing');
  assert.match(strings(find(h.mod.render(), 'files-composer')), /Send to Agent t1[\s\S]*b\.md/);
  assert.equal(find(h.mod.render(), 'files-prompt-send').handlers.click, undefined, 'a prompt is required');
  h.mod.editor.set_value('Summarise this');
  h.store.set(composeKey, asked); // A replay of the same request is retired on send.
  click(h, 'files-prompt-send');
  await h.flush();
  assert.deepEqual([...h.sent[0]], ['send', 't1', 'Summarise this\n\nFile: /repo/b.md']);
  assert.equal(h.mod.composer, null);
  assert.equal(h.mod.notice, 'Sent to Agent t1.');
  assert.equal(h.store.get(composeKey), null);
  await assertComposerStaysClosedOnRemount(h);
});

test('closing a composer retires its request across remounts and preserves a newer handoff', async () => {
  const h = await ready();
  const first = { at: 1, target: FILE_TARGET, address: 't1' };
  const next = { ...first, at: 2 };
  h.store.set(composeKey, first);
  h.tick();
  assert.equal(h.mod.composer.space, 's', 'legacy requests inherit the active space');
  assert.equal(h.store.get(composeKey), null);
  h.store.set(composeKey, next);
  click(h, 'files-prompt-close');
  assert.equal(h.store.get(composeKey), next);
  h.tick();
  assert.equal(h.mod.composer.at, 2);
  h.store.set(composeKey, next);
  click(h, 'files-prompt-close');
  assert.equal(h.store.get(composeKey), null);
  await assertComposerStaysClosedOnRemount(h);
});

test('a composer disappears on the first space-switch frame and stays closed after the tree settles', async () => {
  const h = await ready();
  h.mod.askForPrompt(FILE_TARGET, 't1', 's');
  h.tick();
  const composerA = h.mod.composer;
  assert.ok(find(h.mod.render(), 'files-composer'));
  const spacesA = h.live.spaces;
  h.live.spaces = [{ id: 's2', active: true, folder: '/repo', tabs: [] }];
  assert.ok(!find(h.mod.render(), 'files-composer'));
  h.tick();
  await h.flush();
  assert.equal(h.mod.composer, null, 'a new space clears the draft even with the same folder');
  assert.ok(!find(h.mod.render(), 'files-composer'));
  h.mod.composer = composerA;
  assert.ok(!find(h.mod.render(), 'files-composer'), 'a foreign composer cannot render in a settled tree');
  h.live.spaces = spacesA;
  h.tick();
  await h.flush();
  assert.equal(h.mod.composer, null);
});

test('late compose handoffs are consumed without opening in the wrong space or legacy root', async () => {
  const h = await ready();
  h.mod.askForPrompt(FILE_TARGET, 't1', 's');
  const asked = h.store.get(composeKey);
  h.live.spaces = [{ id: 's2', active: true, folder: '/repo', tabs: [] }];
  h.tick();
  assert.equal(h.mod.composeSeen, asked.at);
  assert.equal(h.store.get(composeKey), null);
  assert.ok(!h.mod.composer);
  await h.flush();
  h.store.set(composeKey, { at: asked.at + 1, target: { ...FILE_TARGET, root: '/elsewhere' }, address: 't1' });
  h.tick();
  assert.equal(h.store.get(composeKey), null);
  assert.ok(!h.mod.composer);
});

test('a send completing after a space switch leaves the destination composer open', async () => {
  let delivered;
  const hcResult = new Promise(resolve => { delivered = resolve; });
  const h = await ready({ agents: [AGENT('t1')], hcResult });
  h.store.set(composeKey, { at: 1, target: FILE_TARGET, address: 't1', space: 's' });
  h.tick();
  h.mod.editor.set_value('First prompt');
  click(h, 'files-prompt-send');
  const firstComposer = h.mod.composer;
  assert.equal(firstComposer.sending, true);
  h.live.spaces = [{ id: 's2', active: true, folder: '/repo', tabs: [] }];
  h.store.set(composeKey, { at: 2, target: FILE_TARGET, address: 't2', space: 's2' });
  h.tick();
  h.mod.editor.set_value('Second prompt');
  delivered({ code: 0 });
  await h.flush();
  assert.equal(firstComposer.sending, false);
  assert.equal(h.mod.composer.address, 't2');
  assert.equal(h.mod.editor.value(), 'Second prompt');
  assert.ok(!h.mod.notice);
});

test('a replacement composer can edit and send before the previous delivery finishes', async () => {
  const h = await ready({ agents: [AGENT('first'), AGENT('second')] });
  const pending = [];
  h.context.hc = args => new Promise(resolve => pending.push({ args: [...args], resolve }));
  const compose = (at, address) => {
    h.store.set(composeKey, { at, target: FILE_TARGET, address, space: 's' });
    h.tick();
    h.mod.editor.set_value('For ' + address);
  };
  compose(1, 'first');
  click(h, 'files-prompt-send');
  click(h, 'files-prompt-close');
  compose(2, 'second');
  const send = () => find(h.mod.render(), 'files-prompt-send');
  assert.equal(strings(send()), 'Send');
  click(h, 'files-prompt-send');
  assert.equal(strings(send()), 'Sending…');
  assert.equal(send().handlers.click, undefined);
  assert.deepEqual(pending.map(p => p.args.slice(1)), [
    ['first', 'For first\n\nFile: /repo/b.md'], ['second', 'For second\n\nFile: /repo/b.md'],
  ]);
  pending[0].resolve({ code: 1, stderr: 'first failed' });
  await h.flush();
  assert.equal(strings(send()), 'Sending…');
  assert.equal(h.mod.error, null);
  pending[1].resolve({ code: 0 });
  await h.flush();
  assert.equal(h.mod.composer, null);
  assert.match(h.mod.notice, /Sent to Agent second/);
});

test('(spawn) starts a sub-agent with no shell, and a new agent gets its own tab', async () => {
  const h = await ready({ agents: [AGENT('t1', { status: 'working' })], known: [CLAUDE] });
  h.store.set('echo-files.compose', { at: 1, target: FILE_TARGET, address: 'spawn:t1' });
  h.tick();
  assert.match(strings(find(h.mod.render(), 'files-composer')), /Send to Agent t1 \(spawn\)/);
  h.mod.editor.set_value('Do it');
  click(h, 'files-prompt-send');
  await h.flush();
  assert.deepEqual([...h.sent[0]], ['run', '--bg', '--json', '--parent', 't1', '--cwd', '/repo', 'claude', 'Do it\n\nFile: /repo/b.md']);
  assert.equal(h.mod.notice, 'Started a sub-agent under Agent t1.');
  h.store.set('echo-files.compose', { at: 2, target: FILE_TARGET, address: 'new:claude' });
  h.tick();
  h.mod.editor.set_value('Do it');
  click(h, 'files-prompt-send');
  await h.flush();
  assert.deepEqual(h.ran.at(-1), ['tab.new', { space: 's', folder: '/repo', argv: ['claude'], task: 'Do it\n\nFile: /repo/b.md' }]);
  assert.equal(h.sent.length, 1);
});

test('a failed delivery keeps what was typed and says why', async () => {
  const h = await ready({ agents: [AGENT('t1')], hcResult: { code: 1, stderr: 'gone' } });
  h.store.set('echo-files.compose', { at: 1, target: FILE_TARGET, address: 't1' });
  h.tick();
  h.mod.editor.set_value('Keep me');
  click(h, 'files-prompt-send');
  await h.flush();
  assert.match(strings(h.mod.render()), /gone/);
  assert.ok(h.mod.composer);
  assert.equal(h.mod.editor.value(), 'Keep me');
});

test('looking at a file tab leaves the tree where it was', async () => {
  const h = await ready({ cwd: '/repo/src' });
  assert.equal(h.mod.root, '/repo/src');
  h.live.panes.push({ pane: 'p9', tab: 'tab9', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'tab9', pane: 'p9' };
  h.tick();
  assert.equal(h.mod.root, '/repo/src');
});

const FILE_TAB_TREE = {
  '/A': [['d', 'src'], ['f', 'a.py']],
  '/A/src': [['f', 'nested.py']],
  '/B': [['f', 'b.py']],
  '/C': [['f', 'new.py']],
  '/L': [['f', 'f.py']],
  '/R': [['f', 'f.py']],
  '/': [['f', 'top.py']],
};

const fileTabWorld = (file) => ready({
  cwd: '/A', tree: FILE_TAB_TREE, top: null, status: '',
  sharedInit: { 'echo-files.viewers': { va: { space: 's', tab: 'file-a', preview: false, file } } },
});

test('the tree returns to a file tab\'s own folder when it is focused again', async () => {
  const h = await fileTabWorld({ path: '/A/src/nested.py', root: '/A', on: null });
  assert.equal(h.mod.root, '/A');
  h.mod.folders.add('src');
  h.mod.refresh(h.cx);
  await h.flush();
  assert.equal(h.mod.entries.get('src').map((e) => e.name).join(), 'nested.py');
  h.live.panes.push({ pane: 'pa', tab: 'file-a', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pa' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A');
  h.live.panes.push({ pane: 'pb', tab: 'tab-b', cwd: '/B' });
  h.live.focused = { space: 's', tab: 'tab-b', pane: 'pb', cwd: '/B' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B');
  assert.match(strings(find(h.mod.render(), 'files-list')), /b\.py/);
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pa' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A', 'the file tab brings its own folder back');
  assert.equal(h.mod.on, null);
  assert.ok(h.mod.folders.has('src'), 'the expanded folder state for A is restored');
  assert.equal(h.mod.entries.get('src').map((e) => e.name).join(), 'nested.py');
  assert.match(strings(find(h.mod.render(), 'files-list')), /a\.py/);
});

test('the tree follows the file a reused viewer tab is showing now', async () => {
  const h = await fileTabWorld({ path: '/A/a.py', root: '/A', on: null });
  h.live.panes.push({ pane: 'pa', tab: 'file-a', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pa' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A');
  h.mod.setViewer('va', { file: { path: '/C/new.py', root: '/C', on: null } });
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/C', 'a reused tab takes the tree to the file it shows now');
  assert.match(strings(find(h.mod.render(), 'files-list')), /new\.py/);
});

test('a terminal in a file tab keeps its own folder, and other panes keep the last one', async () => {
  const h = await fileTabWorld({ path: '/A/a.py', root: '/A', on: null });
  h.live.panes.push({ pane: 'pa', tab: 'file-a', mod: 'echo-files' });
  h.live.panes.push({ pane: 'pt', tab: 'file-a', cwd: '/B' });
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pt', cwd: '/B' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B', 'a focused terminal wins even in a tab that has a file pane');
  h.live.panes.push({ pane: 'pd', tab: 'tab-d', mod: 'echo-git' });
  h.live.focused = { space: 's', tab: 'tab-d', pane: 'pd' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B', 'an unrelated mod tab leaves the tree where it was');
  h.live.panes.push({ pane: 'px', tab: 'tab-x', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'tab-x', pane: 'px' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B', 'a file tab with no registry entry leaves the tree where it was');
});

test('a file tab without a root falls back to the file\'s parent folder', async () => {
  const h = await fileTabWorld({ path: '/A/a.py', on: null });
  h.live.panes.push({ pane: 'pa', tab: 'file-a', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pa' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/A', 'the file\'s parent is the folder');
  h.mod.setViewer('va', { file: { path: '/top.py', root: '/', on: null } });
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/', 'a filesystem root survives unchanged');
  h.store.set('echo-files.viewers', { vb: { space: 's', tab: 'file-a' } });
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/', 'an entry with no file leaves the tree alone');
});

test('a file tab carries its own machine, and a local file drops a stale remote', async () => {
  const h = await fileTabWorld({ path: '/R/f.py', root: '/R', on: 'workbox' });
  h.live.panes.push({ pane: 'pa', tab: 'file-a', mod: 'echo-files' });
  h.live.focused = { space: 's', tab: 'file-a', pane: 'pa' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/R');
  assert.equal(h.mod.on, 'workbox', 'the file\'s machine is used, not the space\'s');
  h.mod.setViewer('va', { file: { path: '/L/f.py', root: '/L', on: null } });
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/L');
  assert.equal(h.mod.on, null, 'a local file does not inherit the last remote machine');
  h.live.focused = { space: 's', tab: 'tab-t', pane: null, terminal: 'farbox/t9', cwd: '/B' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/B');
  assert.equal(h.mod.on, 'farbox', 'machine-prefixed terminals still resolve their own machine');
});

test('moving to another folder loads it even while the last one is still loading', async () => {
  const h = world({ cwd: '/repo' });
  h.live.panes[0].cwd = '/repo/src';
  h.live.focused.cwd = '/repo/src';
  h.tick();
  await h.flush();
  assert.equal(h.mod.root, '/repo/src');
  assert.equal(h.mod.loading, null);
  assert.match(strings(find(h.mod.render(), 'files-list')), /main\.go/);
});

test('the status parser and helpers', async () => {
  const { context: m } = await ready();
  const marks = m.parseStatus(' M a\0M  b\0?? c\0D  d\0UU e\0', '/r');
  assert.deepEqual(JSON.parse(JSON.stringify(marks)), {
    '/r/a': { mark: 'M', staged: false }, '/r/b': { mark: 'M', staged: true }, '/r/c': { mark: 'A', staged: false },
    '/r/d': { mark: 'D', staged: true }, '/r/e': { mark: 'U', staged: false },
  });
  assert.equal(m.languageOf('a/b.tsx'), 'js');
  assert.equal(m.languageOf('Makefile'), 'txt');
});

test('every icon is used, every used icon exists, and nothing here can write a file', () => {
  const code = [...FILES, 'syntax.js', 'notebook-preview.js'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const icons = fs.readdirSync(path.join(root, 'icons')).map((f) => f.replace('.svg', ''));
  for (const icon of icons) assert.ok(code.includes(`"${icon}"`), `unused icon ${icon}`);
  for (const [, name] of code.matchAll(/(?:icon: |Icon\()"([a-z-]+)"/g)) assert.ok(icons.includes(name), `missing icon ${name}`);
  assert.doesNotMatch(code, /writeTextFile|writeFile|readonly: false/);
  assert.doesNotMatch(code, /exec\("rm", \[[^\]]*"-[a-z]*r/i, 'no recursive delete');
  assert.doesNotMatch(code, /exec\("rm", \[[^\]]*\*/, 'deletions name files, not globs');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'mod.json'))).title, 'Echo Files');
  assert.doesNotMatch(code, /panel-body|better-tabs|estro/i);
});

test('Markdown blocks keep every element whole for TextView, and pull out pictures on their own line', async () => {
  const { context: m } = await ready();
  const blocks = (text, folder = '/repo/docs') => JSON.parse(JSON.stringify(m.markdownBlocks(text, folder)));
  const elements = [
    '# Title', '## Sub', 'A paragraph with **bold**, *italic*, `code` and [a link](other.md).',
    '- one\n  - nested\n    1. deeper\n- two', '1. first\n2. second',
    '> quoted\n> more', '---', '<https://example.com>',
  ];
  for (const element of elements) assert.deepEqual(blocks(element), [{ type: 'text', text: element }], element);
  const doc = elements.join('\n\n');
  assert.deepEqual(blocks(doc), [{ type: 'text', text: doc }], 'one document stays one block');
  assert.deepEqual(blocks('Intro\n\n![A shot](../pics/My%20Shot.PNG "title")\n\nAfter'), [
    { type: 'text', text: 'Intro\n' },
    { type: 'image', alt: 'A shot', path: '/repo/pics/My Shot.PNG' },
    { type: 'text', text: '\nAfter' },
  ]);
  assert.deepEqual(blocks('![x](<my pic.jpeg>)\r'), [{ type: 'image', alt: 'x', path: '/repo/docs/my pic.jpeg' }], 'angle brackets and CRLF');
  assert.deepEqual(blocks('![abs](/shots/a.gif)'), [{ type: 'image', alt: 'abs', path: '/shots/a.gif' }]);
  for (const stays of ['    ![x](a.png)', '- item\n  ![x](a.png)', 'see ![x](a.png) inline', '![web](https://x.dev/a.png)', '![doc](a.pdf)', '> ![x](a.png)'])
    assert.ok(blocks(stays).every((b) => b.type === 'text'), `stays text: ${stays}`);
  // An image inside a closed ordinary fence is code source, not a picture.
  assert.deepEqual(blocks('```\n![x](a.png)\n```'), [{ type: 'code', language: '', source: '![x](a.png)', startLine: 0, endLine: 2 }]);
  assert.deepEqual(blocks(''), []);
  assert.deepEqual(blocks('\n\n  \n'), []);
});

test('malformed Markdown never throws', async () => {
  const { context: m } = await ready();
  for (const text of ['```\nnever closed', '![broken](', '![](  )', '[link](', '| a |\n|', '**open', '> > > >', '- \n  -\n    -', '\0\u0001', '%E0%A4%A', '![x](%E0%A4%A.png)', null, undefined, 42, 'a'.repeat(100000)])
    assert.doesNotThrow(() => m.markdownBlocks(text, '/repo'), String(text).slice(0, 20));
  assert.equal(m.resolvePath('/repo', '%E0%A4%A.png'), '/repo/%E0%A4%A.png', 'a bad escape is kept as written');
  assert.equal(m.resolvePath('/repo/docs', '../a.md#part'), '/repo/a.md');
  assert.equal(m.resolvePath('/repo', './b/./c.md?x=1'), '/repo/b/c.md');
  assert.equal(m.resolvePath('/', '../../x'), '/x');
  assert.equal(m.resolvePath('/repo', 'file:///tmp/y.md'), '/tmp/y.md');
  for (const none of ['https://x.dev', 'mailto:a@b.c', '#top', '', null]) assert.equal(m.resolvePath('/repo', none), null, String(none));
  assert.ok(m.isMarkdown('/a/README.MD') && m.isMarkdown('/a/b.markdown') && !m.isMarkdown('/a/md') && !m.isMarkdown('/a/b.mdx'));
});

const MD = { path: '/repo/docs/guide.md', root: '/repo', on: null };
const mdWorld = (o = {}) => ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': '# Guide\n\nSee [next](next.md).\n\n![Shot](pics/shot.PNG)\n\nEnd' }, ...o });

test('a Markdown file opens in Preview; the toggle switches to Code and back, remembered per tab', async () => {
  const h = await mdWorld();
  const render = () => h.mod.render();
  assert.ok(find(render(), 'viewer-preview'), 'Preview by default');
  const preview = find(render(), 'viewer-preview');
  const body = find(preview, 'viewer-md-scroll-v');
  assert.ok(body.styles.overflow_y_scroll);
  assert.equal(body.styles.overflow_y_scrollbar, undefined);
  const nativeBar = find(preview, `${body.elementId}-native-scrollbar`)?.nodes?.[0];
  assert.ok(nativeBar && nativeBar.scrollTarget === body.elementId && nativeBar.styles.viewport_from_layout);
  assert.match(strings(find(render(), 'viewer-preview')), /md:# Guide/);
  assert.equal(find(render(), 'viewer-lines'), undefined);
  assert.equal(find(render(), 'viewer-show-old'), undefined, 'no Expand All in Preview');
  click(h, 'viewer-view-code');
  assert.equal(h.store.get('echo-files.viewers').v.markdown, 'code', 'kept with this tab');
  assert.ok(find(render(), 'viewer-lines'), 'the code view, with its gutter');
  assert.equal(find(render(), 'viewer-preview'), undefined);
  h.mod.markdownDefault = 'preview';
  assert.ok(find(render(), 'viewer-lines'), 'the tab\'s choice beats the default');
  click(h, 'viewer-view-preview');
  assert.ok(find(render(), 'viewer-preview'));
  const other = await mdWorld({ viewer: 'w' });
  assert.ok(find(other.mod.render(), 'viewer-md-scroll-w'));
  other.mod.markdownDefault = 'code';
  assert.ok(find(other.mod.render(), 'viewer-lines'), 'the setting picks the default for a tab with no choice');
  const text = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/a.txt', root: '/repo', on: null }, texts: { '/repo/a.txt': 'x' } });
  assert.equal(find(text.mod.render(), 'viewer-view'), undefined, 'only Markdown has the toggle');
});

test('the preview follows the file on disk, and shows its pictures through the cache', async () => {
  const h = await mdWorld();
  const copy = copyArgs(h)[0];
  assert.equal(copy[4], '/repo/docs/pics/shot.PNG');
  assert.equal(copy[5], '');
  const name = copy[6];
  assert.match(name, /^\/app\/cache\/echo-files\/[^/]+\.png$/);
  assert.match(strings(h.mod.render()), /image:cache\/echo-files\/[^/]+\.png/);
  h.live.texts['/repo/docs/guide.md'] = '# Changed';
  h.tick();
  await h.flush();
  assert.match(strings(find(h.mod.render(), 'viewer-preview')), /md:# Changed/);
  await h.mod.close();
  assert.ok(rmTargets(h).includes(name), 'the attachment copy goes');
  assert.ok(rmTargets(h).every((p) => p.startsWith(CACHE)), 'rm only ever touches the cache');
  const gone = await mdWorld({ copyImage: { code: 1 } });
  assert.match(strings(gone.mod.render()), /Shot isn't available/);
  const far = await mdWorld({ file: { ...MD, on: 'box' } });
  assert.match(strings(far.mod.render()), /another machine/);
});

test('mermaid fences become diagram blocks; other fences stay text', async () => {
  const { context: m } = await ready();
  const blocks = (text, folder = '/repo/docs') => JSON.parse(JSON.stringify(m.markdownBlocks(text, folder)));
  const doc = 'Intro\n\n```mermaid\nflowchart LR\n  A-->B\n```\n\nAfter\n\n![pic](a.png)\n';
  assert.deepEqual(blocks(doc), [
    { type: 'text', text: 'Intro\n' },
    { type: 'mermaid', source: 'flowchart LR\n  A-->B', text: '```mermaid\nflowchart LR\n  A-->B\n```', startLine: 2, endLine: 5 },
    { type: 'text', text: '\nAfter\n' },
    { type: 'image', alt: 'pic', path: '/repo/docs/a.png' },
  ]);
  // Tildes, a longer closer and options after the token all count.
  assert.deepEqual(blocks('~~~mermaid {init: true}\ngraph TD\nA\n~~~~'), [
    { type: 'mermaid', source: 'graph TD\nA', text: '~~~mermaid {init: true}\ngraph TD\nA\n~~~~', startLine: 0, endLine: 3 },
  ]);
  // The token is case-insensitive; CRLF normalises inside the source only.
  const crlf = blocks('```Mermaid\r\npie\r\n```\r\n');
  assert.equal(crlf[0].type, 'mermaid');
  assert.equal(crlf[0].source, 'pie');
  // Not the exact first token — `mermaid-example` is ordinary code, not a diagram.
  assert.equal(blocks('```mermaid-example\nA\n```')[0].type, 'code');
  assert.equal(blocks('```mermaidx\nA\n```')[0].language, 'mermaidx');
  // Nested inside a fence, unclosed, indented or quoted: literal text.
  for (const stays of [
    '```mermaid\nA\n', '    ```mermaid\n    A\n    ```',
    '> ```mermaid\n> A\n> ```', '- ```mermaid\n- A',
  ])
    assert.ok(blocks(stays).every((b) => b.type === 'text'), `stays text: ${stays}`);
  // A mermaid token inside an ordinary fence is code source, not a diagram.
  const nested = blocks('```\n```mermaid\nA\n```\n```');
  assert.equal(nested[0].type, 'code');
  assert.equal(nested[0].source, '```mermaid\nA');
  assert.equal(nested[1].type, 'text', 'the trailing unclosed fence stays text');
  const deep = blocks('````\n```mermaid\nA\n```\n````');
  assert.equal(deep.length, 1);
  assert.equal(deep[0].type, 'code');
  assert.equal(deep[0].source, '```mermaid\nA\n```');
});

test('closed ordinary fences become code blocks with their exact body bytes', async () => {
  const { context: m } = await ready();
  const blocks = (text, folder = '/repo/docs') => JSON.parse(JSON.stringify(m.markdownBlocks(text, folder)));
  assert.deepEqual(blocks('```sql\nselect 1;\n```'), [{ type: 'code', language: 'sql', source: 'select 1;', startLine: 0, endLine: 2 }]);
  assert.equal(blocks('```javascript\nconst x = 1;\n```')[0].language, 'js', "javascript aliases to the lexer's js");
  assert.equal(blocks('```typescript\nlet a;\n```')[0].language, 'ts');
  assert.equal(blocks('```python\nprint(1)\n```')[0].language, 'py');
  const tilde = blocks('~~~shell\nls -la\n~~~');
  assert.equal(tilde[0].type, 'code');
  assert.equal(tilde[0].language, 'sh', 'a tilde fence closes on tildes and aliases the same');
  const crlf = blocks('```js\r\nconst a = 1;\r\n\tlet b = 2;\r\n\r\n```');
  assert.equal(crlf[0].source, 'const a = 1;\r\n\tlet b = 2;\r\n', 'the body keeps its CRLF, tab and trailing blank');
  assert.equal(blocks('```py\na\n`````')[0].source, 'a', 'a longer closer still closes');
  assert.equal(blocks('```cobol\nPERFORM X.\n```')[0].language, 'cobol', 'unknown languages stay literal');
  for (const stays of ['```\nunclosed', '    ```\n    code\n    ```', '> ```\n> q\n> ```', '- ```\n- x'])
    assert.ok(blocks(stays).every((b) => b.type === 'text'), `stays text: ${stays}`);
  // A document carrying reference-style definitions keeps its fences as text:
  // splitting could orphan a definition from the links that use it.
  const referenced = '[x]: y.md\n\n```js\na\n```\n\n[the link][x]';
  assert.deepEqual(blocks(referenced), [{ type: 'text', text: referenced }]);
  // Native Markdown owns indented fences, including list continuation blocks.
  assert.equal(blocks('\n  ```js\n  a\n  ```')[0].type, 'text');
  assert.ok(blocks('- item\n  ```\n  a\n  ```').every((b) => b.type === 'text'), 'an indented fence under a list stays text');
});

test('a code block renders a card: header, exact-byte Copy, selectable default + Syntax toggle, Find marks', async () => {
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': 'Intro\n\n```sql\nselect needle_col from t where id = 1;\n```\n\nTail' } });
  const preview = find(h.mod.render(), 'viewer-preview');
  const card = find(preview, 'viewer-code-v-2');
  assert.ok(card, 'a closed fence is one flat card child');
  assert.match(strings(card), /SQL/, 'the info string heads the card');
  assert.ok(find(card, 'viewer-code-v-2-md'), 'default code fence renders as native selectable Markdown');
  assert.match(strings(card), /needle_col/, 'the source is present');
  find(card, 'viewer-code-v-2-copy').handlers.click({}, h.cx);
  assert.equal(h.clipboard.at(-1), 'select needle_col from t where id = 1;', 'Copy writes the exact bytes');
  find(card, 'viewer-code-v-2-select').handlers.click({}, h.cx);
  assert.ok(find(h.mod.render(), 'viewer-code-v-2-body'), 'Syntax toggle swaps in lexed syntax fragments');
  find(h.mod.render(), 'viewer-code-v-2-select').handlers.click({}, h.cx);
  assert.ok(find(h.mod.render(), 'viewer-code-v-2-md'), 'Select text swaps back to native selectable Markdown');
  h.mod.openFind(h.cx);
  h.mod.find.input.set_value('needle_col');
  h.mod.find.input.handlers.change({}, h.cx);
  assert.equal(h.mod.find.hits.length, 1, 'Find searches the code source');
  h.mod.closeFind(h.cx);
  const big = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': `\`\`\`js\n${Array(201).fill('x = 1;').join('\n')}\n\`\`\`` } });
  assert.ok(find(find(big.mod.render(), 'viewer-preview'), 'viewer-code-v-0-md'), 'a fence past the limit renders as native Markdown');
});

test('isolated tables become their own blocks regardless of column count', async () => {
  const { context: m } = await ready();
  const blocks = (text, folder = '/repo/docs') => JSON.parse(JSON.stringify(m.markdownBlocks(text, folder)));
  assert.deepEqual(blocks('| a | b |\n| --- | --- |\n| 1 | 2 |'), [
    { type: 'table', text: '| a | b |\n| --- | --- |\n| 1 | 2 |' },
  ], 'a two-column table is one narrow block');
  assert.equal(blocks('| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |')[0].type, 'table');
  assert.deepEqual(blocks('Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter'), [
    { type: 'text', text: 'Intro\n' },
    { type: 'table', text: '| a | b |\n| --- | --- |\n| 1 | 2 |' },
    { type: 'text', text: '\nAfter' },
  ], 'the table splits out, the prose around it stays prose');
  assert.equal(blocks('head | cell\n--- | ---\n1 | 2')[0].type, 'table', 'edge pipes are optional');
  for (const stays of [
    'text before\na | b\n- | -\n1 | 2', // not isolated: mid-paragraph is not a table
    '| a | b |\nno delimiter row',
    '| a | b |\n| --- |\n| 1 |', // unequal columns
    '  | a | b |\n  | --- | --- |', // indented
    '- | a | b |\n- | --- | --- |', // listed
    'a heading\n---', // no pipe: a setext heading, not a table
    '| a | b |\nnot | a | delim | row |', // the delimiter is really a row
    '| a | b |\n| - | - |\n| ragged |', // a ragged body keeps the paragraph native
    '| a | b |\n| - | - |\nplain continuation', // a non-row tail means it was never a table
  ])
    assert.ok(blocks(stays).every((b) => b.type === 'text'), `stays text: ${stays}`);
  // A document carrying reference definitions keeps its table native too.
  const referenced = '[x]: y.md\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n[the link][x]';
  assert.deepEqual(blocks(referenced), [{ type: 'text', text: referenced }]);
  // A table inside a fence is source, never a table block.
  assert.equal(blocks('```\n| a |\n| - |\n```')[0].type, 'code');
});

test('all block types share both reading edges and retain their Find indices', async () => {
  const doc = [
    'Intro words.',
    '',
    '```sql\nselect 1;\n```',
    '',
    '| Site | Users |\n| --- | --- |\n| Australia | 12 |',
    '',
    'between',
    '',
    '| a | b | c | d |\n| - | - | - | - |\n| 1 | 2 | 3 | 4 |',
    '',
    'tail',
    '', '![one](one.png)', '', '![two](two.png) ![three](three.png)', '',
    '````carousel\n![slide](four.png)\n````', '', '> [!NOTE]\n> Body', '',
    '```mermaid\ngraph LR\nA-->B\n```',
  ].join('\n');
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': doc } });
  const body = find(find(h.mod.render(), 'viewer-preview'), 'viewer-md-scroll-v');
  assert.equal(body.nodes.length, h.mod.previewParts().length);
  assert.ok(body.nodes.every(n => Object.hasOwn(n.styles, 'w_full') && !n.styles.max_w && !n.styles.w),
    'no fixed width or cap leaves an empty column when the side panel closes');
  for (const i of [0, 2, 3, 4, 5]) assert.equal(find(body, `viewer-md-v-${i}`).styles.text_size[0], 13, `chunk ${i} renders at 13`);
  assert.equal(find(body, 'viewer-code-v-2-md').styles.text_size[0], 15, 'the code body follows the terminal reading scale');
  // Find counts each table as one searchable chunk; Back counts one child.
  h.mod.openFind(h.cx);
  h.mod.find.input.set_value('Australia');
  h.mod.find.input.handlers.change({}, h.cx);
  assert.equal(h.mod.find.hits.length, 1, 'the table is searchable');
  const part = h.mod.find.parts[h.mod.find.hits[0].part];
  assert.equal(part.block, 2, 'its block index is the physical child index');
  assert.match(part.text, /\| Australia \|/, 'the whole table is one chunk');
  h.mod.closeFind(h.cx);
  const size = find(h.mod.render(), 'viewer-preview').handlers.on_size_change;
  size({ width: 780 }, h.cx);
  body.nodes[4].handlers.on_scroll_wheel({ delta: { x: 0, y: -18 } });
  const count = h.mod.mdScroll.calls.length;
  size({ width: 780, height: 500 }, h.cx);
  assert.equal(h.mod.mdScroll.calls.length, count, 'ordinary renders do not scroll');
  size({ width: 1280 }, h.cx);
  assert.equal(h.mod.mdScroll.calls.at(-1), 4, 'reflow follows reading, not the earlier Find result');
});

test('code card fragments stay compact, keep exact text, hits and wrap', async () => {
  const source = '// a long comment with several words inside it\nconst x = 1;  const y = 2;';
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': `Intro\n\n\`\`\`js\n${source}\n\`\`\`\n\nTail` } });
  const lines = h.mod.codeCardLines(h.mod.previewBlocks()[1]);
  assert.equal(lines[0].fragments.length, 1, 'a whole-comment line is one text node');
  assert.equal(
    lines.map((l) => l.fragments.map((f) => f.text).join('')).join('\n'),
    source,
    'compact fragments join back to the exact expanded source',
  );
  // Toggle into Syntax mode to exercise compact lexed fragments
  find(find(h.mod.render(), 'viewer-preview'), 'viewer-code-v-2-select').handlers.click({}, h.cx);
  const body = find(find(h.mod.render(), 'viewer-preview'), 'viewer-code-v-2-body');
  assert.equal(body.styles.text_size[0], 15, 'the code body follows the terminal reading scale');
  assert.equal(body.nodes[0].nodes.length, 1, 'a single-kind line is one element');
  assert.ok(body.nodes[1].nodes.length <= 10, 'a mixed line is a handful of runs, not one per word');
  // Narrow splits still wrap: interior spaces stay breakable, indent cannot.
  const first = body.nodes[0].nodes[0];
  assert.match(first.nodes[0], /a long comment/);
  // The same compact runs feed Find — no re-lex on a query change.
  h.mod.openFind(h.cx);
  h.mod.find.input.set_value('x = 1');
  h.mod.find.input.handlers.change({}, h.cx);
  assert.equal(h.mod.find.hits.length, 1, 'Find searches the compact source');
  const hit = (n, out = []) => {
    if (n?.styles?.bg?.[0] === '#76551f' || n?.styles?.bg?.[0] === '#ffe4a0') out.push(n);
    for (const c of n?.nodes ?? []) hit(c, out);
    return out;
  };
  const marked = hit(find(find(h.mod.render(), 'viewer-preview'), 'viewer-code-v-2-body'));
  assert.equal(marked.map((n) => strings(n)).join('').replace(/\u00a0/g, ' '), 'x = 1', 'only the active span is marked');
  find(find(h.mod.render(), 'viewer-preview'), 'viewer-code-v-2-select').handlers.click({}, h.cx);
  assert.equal(find(find(h.mod.render(), 'viewer-preview'), 'viewer-code-v-2-md').styles.text_size[0], 15, 'Select mode follows the same reading size');
});

test('an ASCII wireframe card keeps its columns and pans instead of wrapping', async () => {
  const border = `+${'-'.repeat(99)}+`; // a 101-column box
  const row = `|${' File   Edit   View'.padEnd(99)}|`;
  const doc = [
    'Wireframe below.',
    '',
    '```text',
    border,
    row,
    border,
    '```',
    '',
    '```text',
    'x = 1;',
    '```',
  ].join('\n');
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': doc } });
  const preview = find(h.mod.render(), 'viewer-preview');
  const body = find(preview, 'viewer-md-scroll-v');
  const children = body.nodes;
  assert.equal(children.length, 3, 'intro, wireframe card, ordinary card');
  const boxWidth = Math.ceil(101 * 15 * 0.62) + 22;
  // The strip, not the outer card, takes the drawing's full width.
  const pan = find(body, 'viewer-code-v-2-pan');
  assert.ok(pan?.styles.overflow_x_scrollbar, 'the wireframe body scrolls sideways');
  assert.equal(find(body, 'viewer-code-v-8-pan'), undefined, 'ordinary code never gets a strip');
  assert.deepEqual(children[1].styles.max_w, children[2].styles.max_w);
  const boxBody = find(body, 'viewer-code-v-2-body');
  assert.deepEqual(boxBody.styles.w, [boxWidth], 'the strip sizes to the drawing');
  assert.equal(boxBody.styles.w_full, undefined, 'a fixed picture does not stretch');
  assert.ok(boxBody.nodes[0].styles.flex_nowrap, 'a box row never wraps');
  assert.ok(boxBody.nodes[0].nodes[0].styles.whitespace_nowrap, 'box spans keep their columns');
  assert.ok(strings(boxBody).replace(/ /g, '').includes(border), 'the 101-column border renders whole');
  assert.match(strings(boxBody), /File\s+Edit/);
  const ordinary = find(body, 'viewer-code-v-8-md');
  assert.ok(ordinary && ordinary.styles.w_full !== undefined && !ordinary.styles.w, 'ordinary code renders selectable and fills its column');
  // The wheel router: horizontal on a narrow pane, vertical stays the page's;
  // a pane wide enough to fit routes nothing at all.
  const card = find(body, 'viewer-code-v-2');
  const wheel = card.nodes[1].handlers.on_scroll_wheel;
  assert.ok(wheel, 'the wireframe wrapper routes the wheel');
  const stops0 = h.live.stopped ?? 0;
  wheel({ bounds: { width: 400 }, delta: { x: 12, y: 2 }, touch_phase: 'moved' }, h.cx);
  assert.equal(h.live.stopped, stops0 + 1, 'a horizontal gesture stays inside the strip');
  wheel({ bounds: { width: 400 }, delta: { x: 2, y: 12 }, touch_phase: 'started' }, h.cx);
  assert.equal(h.live.stopped, stops0 + 1, 'a vertical gesture still belongs to the page');
  wheel({ bounds: { width: 2000 }, delta: { x: 12, y: 2 }, touch_phase: 'moved' }, h.cx);
  assert.equal(h.live.stopped, stops0 + 1, 'a fitting strip routes nothing');
  // Copy writes the exact bytes; Find still sees the source.
  find(card, 'viewer-code-v-2-copy').handlers.click({}, h.cx);
  assert.equal(h.clipboard.at(-1), [border, row, border].join('\n'), 'Copy writes the exact bytes');
  h.mod.openFind(h.cx);
  h.mod.find.input.set_value('Edit');
  h.mod.find.input.handlers.change({}, h.cx);
  assert.equal(h.mod.find.hits.length, 1, 'Find searches the wireframe source');
  assert.equal(h.mod.find.parts[h.mod.find.hits[0].part].block, 1, 'the hit is the wireframe child');
});

test('an unchanged file read never re-notifies, but still re-checks pictures', async () => {
  // 'same' keeps the shown copy: the picture pass exercises its own compare.
  const h = await mdWorld({ copyImage: { code: 0, stdout: 'same' } });
  await h.flush();
  const execs0 = h.execs.length;
  const notifies0 = h.live.notifies;
  h.mod.readFile(h.cx);
  await h.flush();
  assert.equal(h.live.notifies, notifies0, 'an identical file never repaints');
  assert.ok(h.execs.length > execs0, 'the picture pass still runs its own checks');
  h.live.texts['/repo/docs/guide.md'] = '# Changed';
  h.mod.readFile(h.cx);
  await h.flush();
  assert.ok(h.live.notifies > notifies0, 'a real change notifies');
});

test('image-only lines become grouped local images; anything else stays text', async () => {
  const { context: m } = await ready();
  const blocks = (text, folder = '/repo/docs') => JSON.parse(JSON.stringify(m.markdownBlocks(text, folder)));
  assert.deepEqual(blocks('![a](x.png) ![b](y.jpg)'), [{ type: 'images', items: [
    { alt: 'a', path: '/repo/docs/x.png', href: null, width: 0 },
    { alt: 'b', path: '/repo/docs/y.jpg', href: null, width: 0 }] }]);
  assert.deepEqual(blocks('[![a](x.png)](guide.md)'), [{ type: 'images', items: [{ alt: 'a', path: '/repo/docs/x.png', href: 'guide.md', width: 0 }] }]);
  assert.deepEqual(blocks('![a](x.png)\n![b](y.jpg)'), blocks('![a](x.png) ![b](y.jpg)'));
  assert.equal(blocks('![a](x.png)\n\n![b](y.jpg)').length, 2, 'an authored paragraph break ends a group');
  assert.deepEqual(blocks('<img src="big.png" alt="Big" width="320">'), [{ type: 'images', items: [{ alt: 'Big', path: '/repo/docs/big.png', href: null, width: 320 }] }]);
  assert.deepEqual(blocks('![a](x.png) <img src="y.png" width="9999">')[0].items[1].width, 1200, 'explicit widths are capped');
  for (const stays of ['![a](https://x.dev/a.png)', '![a](//cdn/x.png) ![b](y.png)', '![a](x.png) text', '- ![a](x.png)', '  ![a](x.png)', '| ![a](x.png) |', '<img src="x.png"> more', '<img src="https://x.dev/a.png">', '![a](x.txt)', 'text [![a](x.png)](b.md)'])
    assert.ok(blocks(stays).every((b) => b.type === 'text'), `stays text: ${stays}`);
  const grouped = blocks('```\n![a](x.png) ![b](y.png)\n```');
  assert.equal(grouped[0].type, 'code', 'an image row inside a fence is source, not pictures');
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': 'Pics\n\n![a](x.png) ![b](y.jpg)\n\nend' } });
  assert.match(strings(find(h.mod.render(), 'viewer-preview')), /image:cache/, 'grouped images render through the cache');
  const copies = copyArgs(h).map((c) => c[4]);
  assert.ok(copies.includes('/repo/docs/x.png') && copies.includes('/repo/docs/y.jpg'), 'every grouped path is retained');
  const external = await mdWorld({ texts: { [MD.path]: 'See ![web](https://example.org/x.png) or <img src="https://example.org/y.png">.' } });
  const prose = strings(find(external.mod.render(), 'viewer-preview'));
  assert.doesNotMatch(prose, /!\[web\]|<img\b/i, 'no fetchable image is passed to native Markdown');
  assert.deepEqual(copyArgs(external), [], 'external images never use the local cache');
});

test('preview extensions only consume explicit alerts and validated image slides', async () => {
  const {context:m} = await ready();
  const parse = s => m.markdownBlocks(s, '/repo');
  const card = source => parse('````carousel\n' + source + '\n````')[0];
  for (const label of ['NOTE','WARNING','TIP','IMPORTANT','CAUTION']) {
    const [b] = parse(`> [!${label}]\n> A **bold** word.\n>\n> [More](guide.md)`);
    assert.equal(b.type, 'alert');
    assert.match(b.text, /A \*\*bold\*\* word\.\n\n\[More\]\(guide.md\)/);
    assert.doesNotMatch(b.text, /\[!/);
  }
  for (const literal of ['> [!CUSTOM]\n> hi','> [!NOTE] with a suffix','> > [!TIP]\n> > nested',
    '> [!TIP]\n> first\nlazy continuation', '    > [!NOTE]']) assert.equal(parse(literal)[0].type,'text');
  assert.equal(parse('```md\n> [!NOTE]\n> example\n```')[0].type,'code');
  for (const src of ['![ok](a.jpg)\n<!-- slide -->\n![web](https://cdn.example/a.jpg)',
    '![web](//cdn.example/a.jpg)', '![share](file://host/x.jpg)', '![bad](x.pdf)',
    '![one](a.jpg)\n<!-- slide -->','a caption\n![one](a.jpg)', Array(17).fill('![x](a.jpg)').join('\n<!-- slide -->\n')]) {
    assert.equal(card(src).type,'code');
    assert.equal(card(src).source,src);
  }
  const b = card('![One](<a b.jpg>)\r\n<!-- slide -->\r\n![Two](/tmp/x.jpg)');
  assert.equal(b.type,'carousel');
  assert.deepEqual(Array.from(b.slides,s=>s.path),['/repo/a b.jpg','/tmp/x.jpg']);
});

test('carousel navigation and Find reveal actual local slides; updates discard stale slide state', async () => {
  const doc = '> [!NOTE]\n> A **callout**.\n\n````carousel\n![First](a.jpg)\n<!-- slide -->\n![Second](b.jpg)\n````\n\nTail';
  const h = await mdWorld({texts:{[MD.path]:doc}});
  const id = 'viewer-gallery-v-3';
  const gallery = () => find(h.mod.render(),id);
  assert.match(strings(gallery()),/Slide 1 of 2.*image:cache.*First/);
  click(h,id+'-next');
  assert.match(strings(gallery()),/Slide 2 of 2.*Second/);
  click(h,id+'-prev');
  assert.match(strings(gallery()),/Slide 1 of 2/);
  h.mod.openFind(h.cx);
  for (const [q,block] of [['Second',1],['callout',0],['Tail',2]]) {
    h.mod.find.input.set_value(q); h.mod.syncFind(h.cx);
    assert.equal(h.mod.findHitBlock(),block);
    if (q==='Second') assert.match(strings(gallery()),/Slide 2 of 2.*Second/);
  }
  h.live.texts[MD.path] = doc.replace('First','Updated');
  h.mod.readFile(h.cx); await h.flush();
  assert.match(strings(gallery()),/Slide 1 of 2.*Updated/);
  const far = await mdWorld({file:{...MD,on:'remote'}, texts:{[MD.path]:doc}});
  assert.deepEqual(copyArgs(far),[]);
  assert.match(strings(far.mod.render()),/another machine/);
});

test('a followed file link leaves a bounded trail Back can walk', async () => {
  const file = { path: '/repo/docs/a.md', root: '/repo', on: null };
  const h = await ready({
    mode: 'viewer', viewer: 'v', file,
    sharedInit: { 'echo-files.viewers': { v: { space: 's', tab: 't1', file, preview: true } } },
    texts: { '/repo/docs/a.md': 'One\n\n[b](b.md)\n\nend', '/repo/docs/b.md': 'Two\n\n[c](c.md)', '/repo/docs/c.md': 'Three' },
  });
  h.live.panes = [{ pane: 'p1', tab: 't1', mod: 'echo-files' }];
  const entry = () => h.store.get('echo-files.viewers').v;
  h.mod.followLink('https://x.dev', h.cx, 0);
  assert.deepEqual(h.urls, ['https://x.dev']);
  assert.ok(!entry().back?.length, 'external links never become history');
  // A→B→C in the same preview viewer: the trail lives on the destination entry.
  h.mod.followLink('b.md', h.cx, 1);
  assert.equal(entry().file.path, '/repo/docs/b.md');
  assert.equal(entry().back.length, 1);
  assert.equal(entry().back[0].block, 1);
  assert.equal(entry().back[0].viewerId, 'v');
  h.tick();
  await h.flush();
  h.mod.followLink('c.md', h.cx, 1);
  assert.equal(entry().file.path, '/repo/docs/c.md');
  assert.equal(entry().back.length, 2, 'the trail grows per hop');
  h.tick();
  await h.flush();
  assert.ok(find(h.mod.render(), 'viewer-back-v'), 'Back appears once a trail exists');
  h.mod.goBack(h.cx);
  assert.equal(entry().back.length, 1, 'Back pops without re-pushing');
  assert.equal(entry().file.path, '/repo/docs/b.md', 'Back restores the middle file');
  assert.equal(entry().landing.block, 1, 'the chunk the link left is the landing');
  h.tick();
  await h.flush();
  h.tick(); // A ready destination gets a frame before the scroll request.
  h.mod.render();
  h.tick();
  assert.equal(h.mod.mdScroll.calls.at(-1), 0, 'the landing is clamped to the single surviving chunk');
  assert.equal(entry().landing, null, 'the landing is consumed');
  h.mod.goBack(h.cx);
  h.tick();
  await h.flush();
  assert.equal(h.mod.file.path, '/repo/docs/a.md', 'Back twice returns to the start');
  assert.equal(find(h.mod.render(), 'viewer-back-v'), undefined, 'Back hides with an empty trail');
});

test('Back to a kept viewer reuses it; a moved-on viewer is reopened', async () => {
  const a = { path: '/repo/docs/a.md', root: '/repo', on: null };
  const c = { path: '/repo/docs/c.md', root: '/repo', on: null };
  const world = (v1file, back) => ready({
    mode: 'viewer', viewer: 'v2', file: c,
    sharedInit: { 'echo-files.viewers': {
      v1: { space: 's', tab: 't1', pane: 'p1', file: v1file, preview: false },
      v2: { space: 's', tab: 't2', pane: 'p2', file: c, preview: false, back },
    } },
    panes: [
      { pane: 'p1', tab: 't1', mod: 'echo-files' },
      { pane: 'p2', tab: 't2', mod: 'echo-files' },
    ],
    texts: { '/repo/docs/a.md': 'A', '/repo/docs/b.md': 'B', '/repo/docs/c.md': 'C', '/repo/docs/z.md': 'Z' },
  });
  const store = (h) => h.store.get('echo-files.viewers');
  // The recorded viewer still shows the file the link left: reuse it.
  const kept = await world(a, [{ file: a, block: 1, viewerId: 'v1' }]);
  kept.mod.goBack(kept.cx);
  assert.equal(store(kept).v1.file.path, '/repo/docs/a.md', 'a live viewer on the file is not rewritten');
  assert.ok(store(kept).v1.landing, 'the landing travels to the recorded viewer');
  assert.equal(store(kept).v2.back.length, 0, 'Back pops without re-pushing');
  assert.ok(kept.ran.some(([n, args]) => n === 'pane.focus' && args.pane === 'p1'), 'focus returns to the recorded pane');
  assert.ok(!kept.ran.some(([n]) => n === 'tab.new'), 'a live recorded viewer is never reopened');
  // The kept viewer moved on to another file: the saved file is reopened and
  // the remaining trail crosses with it.
  const b = { path: '/repo/docs/b.md', root: '/repo', on: null };
  const moved = await world({ path: '/repo/docs/z.md', root: '/repo', on: null }, [
    { file: a, block: 1, viewerId: 'v1' },
    { file: b, block: 0, viewerId: 'v2' },
  ]);
  moved.mod.goBack(moved.cx);
  assert.equal(store(moved).v1.file.path, '/repo/docs/z.md', 'a moved-on viewer is left alone');
  assert.ok(moved.ran.some(([n]) => n === 'tab.new'), 'the saved file opens somewhere live');
  const dest = Object.values(store(moved)).find((e) => e.file?.path === '/repo/docs/b.md' && e.preview);
  assert.ok(dest, 'the step file lands on the shared preview');
  assert.deepEqual(dest.back.map((s) => s.file.path), ['/repo/docs/a.md'], 'the remaining trail crossed with the file');
});

test('an explicit tree open clears the destination trail', async () => {
  const file = { path: '/repo/docs/a.md', root: '/repo', on: null };
  const h = await ready({
    mode: 'viewer', viewer: 'v', file,
    sharedInit: { 'echo-files.viewers': { v: { space: 's', tab: 't1', file, preview: true } } },
    texts: { '/repo/docs/a.md': 'One\n\n[b](b.md)', '/repo/docs/b.md': 'Two', '/repo/docs/x.md': 'Other' },
  });
  h.live.panes = [{ pane: 'p1', tab: 't1', mod: 'echo-files' }];
  h.mod.followLink('b.md', h.cx, 1);
  assert.equal(h.store.get('echo-files.viewers').v.back.length, 1);
  // A click in the tree is a fresh choice: the shared tab's trail is gone.
  h.mod.openFile({ path: '/repo/docs/x.md', root: '/repo', on: null }, h.cx);
  const entry = h.store.get('echo-files.viewers').v;
  assert.equal(entry.file.path, '/repo/docs/x.md');
  assert.equal(entry.back.length, 0, 'an unrelated open does not inherit the link trail');
});

test('the native Files popup matches Cmd+P and captures its terminal before focusing the input', async () => {
  const manifest = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.deepEqual(manifest('mod.json').overlay, manifest('../echo-picker/mod.json').overlay);
  assert.deepEqual(manifest('mod.json').overlay, { kind: 'popup', at: 'top', offset: 40, width: 640, height: 0.8, frame: 'none' });
  const focused = { space: 's', tab: 'tab1', pane: 'p1', terminal: 'box/t3', cwd: '/old' };
  const panes = [{ ...focused, cwd: '/work' }];
  const h = await ready({ overlay: 'native', focused, panes });
  assert.equal(h.mod.mode, 'mentions');
  assert.deepEqual(JSON.parse(JSON.stringify(h.mod.mentionOrigin)), { ...focused, cwd: '/work', on: 'box' });
  assert.deepEqual(Array.from(h.sent[0]), ['read', 'box/t3', '--json', '--lines', '400']);
  assert.equal((await ready()).mod.mode, 'sidebar');
  const empty = await ready({ overlay: 'native', origin: null, focused, panes });
  assert.deepEqual(empty.sent, []);
  assert.match(strings(empty.mod.render()), /Focus a terminal/);
});

test('native dismissal of the Files picker clears its overlay registration, even without a key event', async () => {
  const key = 'echo-files.mentions-overlay';
  const h = await ready({ mode: 'mentions' });
  assert.equal(h.store.get(key), 'ov1');
  // Let the entry animation start, then simulate a native close during exit.
  const enter = find(h.mod.render(), 'mentioned-files-enter');
  enter.handlers.on_size_change({}, h.cx);
  await h.advance(0);
  h.mod.mentionKey({ key: 'escape' }, h.cx);
  assert.deepEqual(h.closed, []);
  await h.mod.close();
  await h.advance(200);
  assert.equal(h.store.get(key), null);
  assert.deepEqual(h.closed, [], 'native dismissal already closed the overlay');
  const stale = await ready({ mode: 'mentions' });
  stale.store.set(key, 'new-overlay');
  await stale.mod.close();
  assert.equal(stale.store.get(key), 'new-overlay');
});

test('the mentions picker lists recent local files and opens them', async () => {
  const { context: m } = await ready();
  const candidates = (text, folder, homeDir) => JSON.parse(JSON.stringify(m.mentionCandidates(text, folder, homeDir)));
  assert.deepEqual(
    candidates('cat a.md\nhttps://x.io/c.md docs/e.md\nlatest: docs/b.md a.md', '/repo'),
    ['/repo/a.md', '/repo/docs/b.md', '/repo/docs/e.md'],
    'the most recent mention wins, URLs and their .md suffixes ignored',
  );
  assert.deepEqual(candidates('"docs/my file.md" ~/x.md', '/repo', '/home/u'), ['/home/u/x.md', '/repo/docs/my file.md'], 'quoted spaces and ~/ expand');
  assert.deepEqual(candidates("Here's the file: a.md", '/repo'), ['/repo/a.md'], 'an apostrophe does not swallow the rest of the line');
  assert.deepEqual(candidates('Read `docs/my file.md` and `review.md`.', '/repo'),
    ['/repo/review.md', '/repo/docs/my file.md'], 'terminal Markdown backticks delimit literal paths');
  const missing = await ready({ mode: 'mentions', origin: null });
  assert.match(strings(missing.mod.render()), /Focus a terminal/, 'no focused terminal is a helpful empty state');
  const remote = await ready({ mode: 'mentions', origin: { space: 's', tab: 'tab1', pane: 'p1', terminal: 'box/t3', cwd: '/w', on: 'box' },
    panes: [{ pane: 'p1', tab: 'tab1', terminal: 'box/t3' }] });
  assert.deepEqual(Array.from(remote.sent[0]), ['read', 'box/t3', '--json', '--lines', '400']);
  const mentions = () => ready({
    mode: 'mentions',
    origin: { space: 's', tab: 'tab1', pane: 'p1', terminal: 't9', cwd: '/repo', on: null },
    panes: [{ pane: 'p1', tab: 'tab1', terminal: 't9', cwd: '/repo' }],
    hcResult: { code: 0, stdout: JSON.stringify({ text: 'open a.md then docs/b.md' }) },
  });
  const h = await mentions();
  assert.deepEqual(Array.from(h.sent[0]), ['read', 't9', '--json', '--lines', '400'], 'the transcript is read once, bounded');
  assert.deepEqual(JSON.parse(JSON.stringify(h.mod.mentionRows)), [
    { path: '/repo/docs/b.md', location: null, originTag: null },
    { path: '/repo/a.md', location: null, originTag: null },
  ], 'validated candidates, most recent first');
  const list = find(h.mod.render(), 'mentions-list');
  assert.ok(find(list, 'mention-0'), 'a row renders per candidate');
  const search = find(h.mod.render(), 'mentions-search-bar');
  assert.equal(search.styles.h[0], 46);
  assert.ok(find(search, 'mentions-esc'));
  find(list, 'mention-1').handlers.on_hover(true, h.cx);
  assert.equal(h.mod.mentionIndex, 1);
  find(list, 'mention-0').handlers.on_hover(true, h.cx);
  assert.equal(h.mod.mentionIndex, 0);
  assert.match(strings(find(list, 'mention-0')), /docs\//, 'subdirectories are relative to the folder shown in the header');
  const stale = await ready({
    mode: 'mentions',
    origin: { space: 's', tab: 'tab1', pane: 'p1', terminal: 't9', cwd: '/repo', on: null },
  });
  stale.mod.submitMention(false, stale.cx);
  assert.match(stale.mod.mentionError, /isn't here anymore/, 'a stale origin refuses to open');
  assert.ok(!stale.ran.some(([n]) => n === 'tab.new'), 'a stale picker never opens');
  // The Input's own submit event is what Enter really fires.
  h.mod.mentionInput.handlers.submit({}, h.cx);
  await h.flush();
  assert.ok(h.ran.some(([n]) => n === 'tab.new'), 'Enter opens a preview tab');
  assert.ok(h.closed.includes('ov1'), 'opening closes the overlay');
  const split = await mentions();
  split.mod.mentionInput.handlers.submit({ secondary: true }, split.cx);
  await split.flush();
  const opened = split.ran.find(([n]) => n === 'pane.split');
  assert.ok(opened, 'the secondary submit asks for a companion pane');
  assert.equal(opened[1].direction, 'right');
  const entry = Object.values(split.store.get('echo-files.viewers')).find((e) => e.companion);
  assert.ok(entry.pending && entry.tab === 'tab1', 'the companion registers pending against the origin tab');
  // A second picker over the same terminal reuses the pending companion.
  split.mod.initMentions({ origin: split.mod.mentionOrigin }, split.cx);
  await split.flush();
  split.mod.mentionInput.handlers.submit({ secondary: true }, split.cx);
  await split.flush();
  assert.equal(split.ran.filter(([n]) => n === 'pane.split').length, 1, 'a second open reuses the pending companion');
  const esc = find(split.mod.render(), 'mentioned-files').handlers.on_key_down;
  esc({ key: 'escape' }, split.cx);
  assert.ok(split.closed.includes('ov1'), 'Escape closes the picker');
  // The arrow keys walk the filtered rows without firing an action.
  const walk = await mentions();
  const key = find(walk.mod.render(), 'mentioned-files').handlers.on_key_down;
  key({ key: 'arrowdown' }, walk.cx);
  assert.equal(walk.mod.mentionIndex, 1);
  key({ key: 'arrowdown' }, walk.cx);
  assert.equal(walk.mod.mentionIndex, 0, 'the index wraps');
  assert.ok(!walk.ran.some(([n]) => n === 'tab.new'), 'keys alone never open');
});

test('mentioned-file picker returns from a typed path to its completed empty state', async () => {
  const h = await ready({
    mode: 'mentions',
    origin: { space: 's', tab: 'tab1', pane: 'p1', terminal: 't9', cwd: '/repo', on: null },
    panes: [{ pane: 'p1', tab: 'tab1', terminal: 't9', cwd: '/repo' }],
    hcResult: { code: 0, stdout: JSON.stringify({ text: 'No paths here.' }) },
  });
  const input = h.mod.mentionInput;
  assert.match(strings(h.mod.render()), /Type a file path/);
  input.set_value('docs/');
  input.handlers.change({}, h.cx);
  assert.match(strings(h.mod.render()), /No matching files/);
  input.set_value('');
  input.handlers.change({}, h.cx);
  assert.match(strings(h.mod.render()), /No recent files/);
  assert.ok(!strings(h.mod.render()).includes('Reading recent output'));
});

const DIAGRAM_MD = 'Intro\n\n```mermaid\nflowchart LR\n  A-->B\n```\n\nTail\n';
const DIAGRAM = { path: '/repo/docs/d.md', root: '/repo', on: null };
const diagramWorld = (o = {}) => ready({ mode: 'viewer', viewer: 'v', file: DIAGRAM, texts: { '/repo/docs/d.md': DIAGRAM_MD }, ...o });
const mermaidCalls = (h) => h.execs.filter((e) => e[0] === 'python3' && e[2]?.endsWith?.('render_mermaid.py'));

test('a mermaid fence renders inline once, then an unchanged poll costs nothing', async () => {
  const h = await diagramWorld();
  assert.equal(mermaidCalls(h).length, 1, 'one render for one diagram');
  const call = mermaidCalls(h)[0];
  assert.equal(call[3], '/repo/docs/d.md');
  assert.deepEqual([call[4], call[5]], ['2', '5'], 'the fence bounds reach the helper');
  assert.match(call[7], /^(dark|modern)$/);
  assert.ok(!JSON.stringify(call).includes('flowchart'), 'no diagram text on the command line');
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.match(view, /image:cache\/echo-files\/mermaid-[^/]+\.png/);
  assert.match(view, /md:Intro/);
  assert.match(view, /Tail/);
  h.tick(); await h.flush();
  h.tick(); await h.flush();
  assert.equal(mermaidCalls(h).length, 1, 'an unchanged poll re-renders nothing');
});

test('a wide diagram keeps its natural size inside a horizontal scroller', async () => {
  const h = await diagramWorld({ renderMermaid: () => ({ code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-wide0000.png', width: 1600, height: 300 }) }) });
  const frame = find(h.mod.render(), 'viewer-mermaid-v-2-gesture');
  assert.ok(frame, 'a fixed-width frame wraps the diagram scroller');
  assert.deepEqual(frame.styles.h, [300], 'later Markdown blocks scroll into view after the diagram');
  assert.equal(frame.styles.overflow_x_scrollbar, undefined, 'the frame itself is not a scroller');
  const owner = find(h.mod.render(), 'viewer-mermaid-v-2');
  assert.ok(owner, 'the scroll owner is mounted for the diagram');
  assert.ok(owner.styles.overflow_x_scrollbar, 'a too-wide chart scrolls sideways, not squeezed');
  const img = owner.nodes.find((n) => n?.styles?.w);
  assert.ok(img);
  assert.deepEqual(img.styles.w, [1600], 'the raster keeps its logical width');
  assert.deepEqual(img.styles.h, [300]);
});

test('a wide diagram owns horizontal wheel gestures and lets vertical ones through', async () => {
  let time = 1000;
  const h = await diagramWorld({ renderMermaid: () => ({ code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-wide0000.png', width: 1600, height: 300 }) }), now: () => time });
  const frame = find(h.mod.render(), 'viewer-mermaid-v-2-gesture');
  assert.ok(frame?.handlers.on_scroll_wheel, 'only the outer frame routes the wheel');
  const wheel = (over) => {
    const before = h.live.stopped ?? 0;
    frame.handlers.on_scroll_wheel({ bounds: { width: 400, height: 300 }, modifiers: {}, ...over }, h.cx);
    return (h.live.stopped ?? 0) > before;
  };
  assert.equal(wheel({ delta: { x: -18, y: 2 }, touch_phase: 'started' }), true, 'a horizontal gesture is the diagram\'s');
  assert.equal(wheel({ delta: { x: -1, y: 2 }, touch_phase: 'moved' }), true, 'cross-axis noise keeps the owner');
  assert.equal(wheel({ delta: { x: 1, y: -23 }, touch_phase: 'moved' }), false, 'a decisive turn hands the page back');
  assert.equal(wheel({ delta: { x: 15, y: -2 }, touch_phase: 'moved' }), true, 'and turns back without waiting');
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'ended' });
  assert.equal(wheel({ delta: { x: 2, y: 1 }, touch_phase: 'moved' }), true, 'momentum keeps the last direction');
  wheel({ delta: { x: 0, y: 0 }, touch_phase: 'started' });
  assert.equal(wheel({ delta: { x: 0, y: -2 }, touch_phase: 'moved' }), false, 'a new vertical gesture bubbles');
  time += 200;
  assert.equal(wheel({ delta: { x: 1, y: -3 }, touch_phase: 'moved' }), false, 'a pause re-decides from the packet');
  assert.equal(wheel({ delta: { x: -9, y: 1 }, touch_phase: 'moved' }), true, 'a decisive horizontal turn is still the diagram\'s');
  const before = h.live.stopped ?? 0;
  h.mod.routeDiagramWheel('viewer-mermaid-v-9', 1600, { bounds: { width: 400 }, delta: { x: 1, y: -9 }, touch_phase: 'moved' }, h.cx);
  assert.equal(h.live.stopped ?? 0, before, 'a different diagram decides its own packet');
  assert.equal(wheel({ bounds: { width: 1800 }, delta: { x: -9, y: 1 }, touch_phase: 'moved' }), false, 'a diagram that fits never intercepts');
  assert.equal(h.mod.diagramGesture, null, 'and clears any held direction');
  assert.equal(wheel({ delta: { x: 0, y: -8 }, delta_lines: { x: 0, y: 1 } }), false, 'a notched vertical wheel scrolls the page');
  assert.equal(wheel({ delta: { x: -9, y: 1 }, delta_lines: { x: 0, y: 1 } }), true, 'a notched horizontal one scrolls the diagram');
});

test('an edited fence is re-rendered; the obsolete raster is released, never shown', async () => {
  const held = [];
  const h = await diagramWorld({ renderMermaid: (a) => new Promise((r) => held.push({ a, r })) });
  assert.equal(held.length, 1, 'the first render is in flight');
  h.live.texts['/repo/docs/d.md'] = 'Intro\n\n```mermaid\nflowchart LR\n  C-->D\n```\n\nTail\n';
  h.tick(); await h.flush();
  assert.equal(held.length, 1, 'the re-read queues behind it — one render at a time');
  const stale = 'cache/echo-files/mermaid-stale000.png';
  held[0].r({ code: 0, stdout: JSON.stringify({ asset: stale, width: 10, height: 10 }) });
  await h.flush();
  assert.equal(held.length, 2, 'the new diagram renders next');
  const fresh = 'cache/echo-files/mermaid-fresh000.png';
  held[1].r({ code: 0, stdout: JSON.stringify({ asset: fresh, width: 20, height: 20 }) });
  await h.flush();
  h.tick(); await h.flush();
  assert.ok(rmTargets(h).includes(`/app/${stale}`), 'the obsolete raster is deleted by name');
  assert.ok(!rmTargets(h).includes(`/app/${fresh}`));
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.match(view, /mermaid-fresh000\.png/);
  assert.ok(!view.includes(stale));
});

test('a switched-away or closed viewer releases a late diagram reply', async () => {
  for (const leave of ['switch', 'close']) {
    const held = [];
    const h = await diagramWorld({ renderMermaid: () => new Promise((r) => held.push(r)) });
    assert.equal(held.length, 1);
    const asset = `cache/echo-files/mermaid-${leave}0000.png`;
    if (leave === 'switch') {
      h.store.set('echo-files.viewers', { v: { file: { path: '/repo/docs/next.md', root: '/repo', on: null }, tab: 'tab1', space: 's' } });
      h.tick(); await h.flush();
      held[0]({ code: 0, stdout: JSON.stringify({ asset, width: 1, height: 1 }) });
      await h.flush();
    } else {
      const closing = h.mod.close();
      held[0]({ code: 0, stdout: JSON.stringify({ asset, width: 1, height: 1 }) });
      await closing;
      await h.flush();
    }
    assert.ok(rmTargets(h).includes(`/app/${asset}`), `${leave}: the late raster goes`);
  }
});

test('a failed render shows the fence and a note, and is not retried on a poll', async () => {
  const h = await diagramWorld({ renderMermaid: () => ({ code: 1, stderr: 'This diagram could not be rendered.' }) });
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.match(view, /could not be rendered/);
  assert.match(view, /flowchart LR/, 'the source fence stays visible');
  h.tick(); await h.flush();
  assert.equal(mermaidCalls(h).length, 1, 'a deterministic failure is not retried');
});

test('identical invalid fences share one failure — no copy stays pending', async () => {
  const md = '```mermaid\nbogus !!\n```\n\nBetween\n\n```mermaid\nbogus !!\n```\n';
  const h = await diagramWorld({ texts: { '/repo/docs/d.md': md }, renderMermaid: () => ({ code: 1, stderr: 'This diagram could not be rendered.' }) });
  assert.equal(mermaidCalls(h).length, 1, 'identical sources render once');
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.equal(view.match(/could not be rendered/g).length, 2, 'both copies show the failure');
  assert.equal(view.match(/bogus !!/g).length, 2, 'both fences keep their source');
  assert.ok(!view.includes('Rendering diagram'), 'no copy waits on a render that never comes');
});

test('remote Markdown shows the mermaid fence as source and renders nothing', async () => {
  const h = await diagramWorld({ file: { ...DIAGRAM, on: 'box' } });
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.match(view, /another machine/);
  assert.match(view, /flowchart LR/);
  assert.equal(mermaidCalls(h).length, 0, 'remote diagrams never reach the helper');
});

test('code mode retires pending diagrams once; returning to preview requeues', async () => {
  const held = [];
  const h = await diagramWorld({ renderMermaid: (a) => new Promise((r) => held.push({ a, r })) });
  assert.equal(held.length, 1);
  click(h, 'viewer-view-code');
  const dropped = 'cache/echo-files/mermaid-drop000.png';
  held[0].r({ code: 0, stdout: JSON.stringify({ asset: dropped, width: 1, height: 1 }) });
  await h.flush();
  assert.ok(rmTargets(h).includes(`/app/${dropped}`), 'the retired raster is released, not shown');
  h.live.texts['/repo/docs/d.md'] = 'Intro\n\n```mermaid\nflowchart LR\n  C-->D\n```\n\nTail\n';
  h.tick(); await h.flush();
  assert.equal(held.length, 1, 'no render while the code view is up');
  click(h, 'viewer-view-preview');
  h.tick(); await h.flush();
  assert.equal(held.length, 2, 'the new diagram renders once preview returns');
  held[1].r({ code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-back000.png', width: 2, height: 2 }) });
  await h.flush();
  assert.match(strings(find(h.mod.render(), 'viewer-preview')), /mermaid-back000\.png/);
});

test('a fence moved while its render was queued is retried, not error-cached', async () => {
  const held = [];
  const h = await diagramWorld({ renderMermaid: (a) => new Promise((r) => held.push({ a, r })) });
  assert.equal(held.length, 1);
  assert.deepEqual([held[0].a[3], held[0].a[4]], ['2', '5'], 'the first job took the old coordinates');
  // Same source, one line lower — the helper will refuse the stale bounds.
  h.live.texts['/repo/docs/d.md'] = 'Intro\n\n\n```mermaid\nflowchart LR\n  A-->B\n```\n\nTail\n';
  h.tick(); await h.flush();
  assert.equal(held.length, 1, 'an in-flight render of the same source is not duplicated');
  held[0].r({ code: 1, stderr: 'This file changed while the diagram was queued.' });
  await h.flush();
  assert.equal(held.length, 2, 'the moved fence is retried once');
  assert.deepEqual([held[1].a[3], held[1].a[4]], ['3', '6'], 'with its new coordinates');
  held[1].r({ code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-moved00.png', width: 8, height: 8 }) });
  await h.flush();
  const view = strings(find(h.mod.render(), 'viewer-preview'));
  assert.match(view, /mermaid-moved00\.png/);
  assert.ok(!view.includes('changed while'), 'no stale-coordinate error stays on screen');
});

test('md to non-md and back reconciles the same file from scratch', async () => {
  const h = await diagramWorld();
  assert.equal(mermaidCalls(h).length, 1);
  h.store.set('echo-files.viewers', { v: { file: { path: '/repo/src/main.go', root: '/repo', on: null }, tab: 'tab1', space: 's' } });
  h.tick(); await h.flush();
  h.store.set('echo-files.viewers', { v: { file: DIAGRAM, tab: 'tab1', space: 's' } });
  h.tick(); await h.flush();
  assert.equal(mermaidCalls(h).length, 2, 'the returned file reconciles afresh — no stale "settled" marker');
  assert.match(strings(find(h.mod.render(), 'viewer-preview')), /image:cache\/echo-files\/mermaid-/);
});

test('a native Task, not a Promise: the pump drains and close still waits it out', async () => {
  const held = [];
  const h = await diagramWorld({ renderMermaid: () => new Promise((r) => held.push(r)) });
  assert.equal(held.length, 1, 'the pump is mid-render');
  const closing = h.mod.close();
  held[0]({ code: 0, stdout: JSON.stringify({ asset: 'cache/echo-files/mermaid-task000.png', width: 4, height: 4 }) });
  await closing;
  await h.flush();
  assert.ok(rmTargets(h).includes('/app/cache/echo-files/mermaid-task000.png'), 'the late raster is released during close');
});

test('diagrams render one at a time, capped at sixteen per file', async () => {
  const md = Array.from({ length: 18 }, (_, i) => `\`\`\`mermaid\nflowchart LR\n  A${i}-->B${i}\n\`\`\``).join('\n\n');
  const held = [];
  const h = await diagramWorld({ texts: { '/repo/docs/d.md': md }, renderMermaid: () => new Promise((r) => held.push(r)) });
  assert.equal(held.length, 1, 'renders are serialised');
  for (let i = 0; i < 15; i++) {
    held[i]({ code: 0, stdout: JSON.stringify({ asset: `cache/echo-files/mermaid-d${String(i).padStart(6, '0')}.png`, width: 10, height: 10 }) });
    await h.flush();
  }
  assert.equal(held.length, 16, 'sixteen at most, the seventeenth never starts');
  assert.match(strings(h.mod.render()), /more diagrams than it can preview/);
});

test('links open on the web, or open a file here in the viewer', async () => {
  const h = await mdWorld();
  const link = find(h.mod.render(), 'viewer-md-v-0').handlers.link;
  link('https://example.com/x', h.cx);
  assert.deepEqual([...h.urls], ['https://example.com/x']);
  link('#section', h.cx);
  link('mailto:a@b.c', h.cx);
  assert.equal(tabs(h).length, 0);
  link('next.md', h.cx);
  const [, args] = tabs(h).at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(args.props.file)), { path: '/repo/docs/next.md', root: '/repo', on: null });
  const tabsBeforeOutside = tabs(h).length;
  link('../../elsewhere/x.md', h.cx);
  link('/etc/hosts', h.cx);
  assert.equal(tabs(h).length, tabsBeforeOutside, 'links outside file.root are confined and blocked');
  assert.equal(viewers(h).find((e) => e.file.path === '/elsewhere/x.md'), undefined);
});

test('env files, unknown types and each language\'s own keywords', async () => {
  const { context: m } = await ready();
  const tokens = (line, lang) => JSON.parse(JSON.stringify(m.tokenizeLine(line, lang).runs.filter((r) => r.kind).map((r) => [r.text, r.kind])));
  const env = '.' + 'env';
  assert.equal(m.lexerLanguage(env), 'env');
  assert.equal(m.lexerLanguage(`app/${env}.test`), 'env', 'whatever follows the dot');
  assert.deepEqual(tokens('### auth - needed only for local development', 'env'), [['### auth - needed only for local development', 'comment']]);
  assert.deepEqual(tokens('export APP_URL=http://localhost:3000', 'env'), [['APP_URL', 'property'], ['3000', 'number']]);
  assert.deepEqual(tokens('APP_ID=061abc', 'env'), [['APP_ID', 'property']], 'digits running into letters are a value');
  assert.deepEqual(tokens('for x in list return y', 'unknownext'), [], 'an unknown type stays plain');
  assert.deepEqual(tokens('local and or', 'ts'), [], 'not TypeScript keywords');
  assert.deepEqual(tokens('local x = 1', 'lua'), [['local', 'keyword'], ['1', 'number']]);
  assert.deepEqual(tokens('for i := range xs {', 'go'), [['for', 'keyword'], ['range', 'keyword']]);
  assert.deepEqual(tokens('fun main() { val x = 1 }', m.lexerLanguage('a.kt')), [['fun', 'keyword'], ['main', 'function'], ['val', 'keyword'], ['1', 'number']]);
  assert.deepEqual(tokens('FROM node:24 AS build', m.lexerLanguage('Dockerfile')), [['FROM', 'keyword'], ['24', 'number'], ['AS', 'keyword']]);
});

test('a file over the whole-file limit keeps its own text and is coloured a row at a time', async () => {
  const filler = Array.from({ length: 5001 }, (_, i) => `// line ${i}`);
  const text = ['/* note', 'still note */ const A = 1', ...filler].join('\n');
  const file = { path: '/repo/big.ts', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/big.ts': text } });
  const colorOf = (node, s) => (node?.nodes?.includes(s) ? node.colors.at(-1) : node?.nodes?.map((n) => colorOf(n, s)).find(Boolean));
  const row = find(h.mod.render(), 'viewer-line-1');
  assert.ok(row, 'the second row is drawn');
  assert.equal(colorOf(row, 'const'), '#ansi5', 'still coloured');
  assert.notEqual(colorOf(row, 'still note */'), '#dim', 'no comment carried from the line above');
});

test('the lexer\'s edge cases keep text and state right', async () => {
  const { context: m } = await ready();
  const lines = (list, lang) => JSON.parse(JSON.stringify(m.highlightLines(list, lang)));
  const coloured = (list, lang) => lines(list, lang).map((runs) => runs.filter((r) => r.kind).map((r) => [r.text, r.kind]));
  const text = (list, lang) => lines(list, lang).map((runs) => runs.map((r) => r.text).join(''));
  const css = ['/* old', '  color: red; */', 'a { color: red; }'];
  assert.deepEqual(text(css, 'css'), css, 'a key after a closed comment is not drawn twice');
  assert.deepEqual(coloured(['s = s.replace(/\\/*$/, "");', 'const x = 1;'], 'js'), [[['replace', 'function'], ['/\\/*$/', 'string'], ['""', 'string']], [['const', 'keyword'], ['1', 'number']]], 'a regex opens no comment');
  assert.deepEqual(coloured(['n = a / b / 2;'], 'ts'), [[['2', 'number']]], 'division is not a regex');
  assert.deepEqual(coloured(['re := `C:\\`', 'x := 1'], 'go'), [[['`C:\\`', 'string']], [['1', 'number']]], 'a Go raw string has no escapes');
  const long = 'x'.repeat(2100);
  assert.deepEqual(coloured(['/* a', long, 'b */ const y = 2'], 'js')[2], [['b */', 'comment'], ['const', 'keyword'], ['2', 'number']], 'a long line keeps the comment open');
  assert.deepEqual(coloured(['echo ${#arr[@]} $# done # note'], 'sh')[0].filter(([, k]) => k === 'comment'), [['# note', 'comment']], 'a # inside a word is no comment');
  assert.deepEqual(coloured(['<Button onClick={() => go()} disabled />'], 'tsx')[0].filter(([, k]) => k === 'attribute'), [['onClick', 'attribute'], ['disabled', 'attribute']], 'an arrow in a prop does not close the tag');
  assert.deepEqual(coloured(["$a = 'hello';"], m.lexerLanguage('a.php')), [[["'hello'", 'string']]], 'PHP single quotes are strings');
  assert.deepEqual(coloured(["let c = 'x';"], 'rs')[0].filter(([, k]) => k === 'string'), [["'x'", 'string']], 'Rust keeps its char literals');
});

test('the row view recolours when another file has the same text', async () => {
  const file = { path: '/repo/a.py', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/a.py': 'def f(): pass' } });
  const lines = ['let x = 1'];
  const kinds = () => JSON.parse(JSON.stringify(h.mod.lineRuns(lines)[0].filter((r) => r.kind).map((r) => r.kind)));
  assert.deepEqual(kinds(), ['number'], 'let is not a Python keyword');
  h.mod.file = { ...file, path: '/repo/a.js' };
  assert.deepEqual(kinds(), ['keyword', 'number'], 'the same lines, coloured as JavaScript');
});

test('syntax.js is the same file in Better Files and Better Changes', () => {
  const crypto = require('crypto');
  const ours = fs.readFileSync(path.join(__dirname, '../syntax.js'));
  const blob = crypto.createHash('sha1').update(`blob ${ours.length}\0`).update(ours).digest('hex');
  const tree = JSON.parse(fs.readFileSync(path.join(__dirname, 'snapshot.json'), 'utf8')).tree.tree;
  const sha = (p) => tree.find((e) => e.path === p)?.sha;
  // Snapshot paths describe upstream; cloning this mod must not rename the provenance.
  assert.equal(sha('better-changes/mods/better-changes/syntax.js'), sha('better-files/mods/better-files/syntax.js'));
  assert.equal(blob, sha('better-files/mods/better-files/syntax.js'));
});

// Folder refresh batches: watcher and timer work is quiet and coalesced, manual work shows itself.
const dirReads = (h) => h.execs.filter((e) => e[0] === 'sh' && e[3] === 'files').length;
const statusReads = (h) => h.execs.filter((e) => e[0] === 'git' && e.includes('status')).length;
const hasSpin = (node) => Boolean(node?.styles?.spin || (node?.nodes ?? []).some(hasSpin));
const spinning = (h) => hasSpin(find(h.mod.render(), 'files-refresh'));

test('FileIcon memoizes by table, scoped name, appearance and folder state with bounded eviction', async () => {
  const { context: { fileIcon } } = await ready();
  let resolutions = 0;
  const table = { file: 'file', folder: 'folder', get fileExtensions() { resolutions++; return { txt: 'text' }; },
    folderNames: { '.github/workflows': 'actions' }, open: { actions: 'actions-open' },
    light: { fileExtensions: { txt: 'light-text' } } };
  const icon = (path, options, icons = table) => fileIcon(icons, path, options).split('/').at(-1);
  assert.equal(icon('a/file.txt'), 'text.svg');
  assert.equal(icon('b/FILE.TXT'), 'text.svg');
  assert.equal(resolutions, 1);
  assert.equal(icon('a/file.txt', { light: true }), 'light-text.svg');
  assert.equal(icon('a/workflows', { dir: true }), 'folder.svg');
  assert.equal(icon('a/.github/workflows', { dir: true }), 'actions.svg');
  assert.equal(icon('a/.github/workflows', { dir: true, open: true }), 'actions-open.svg');
  assert.equal(icon('a/file.txt', {}, { ...table, fileExtensions: { txt: 'new' } }), 'new.svg');
  for (let i = 0; i < 2048; i++) icon(i + '.txt');
  const before = resolutions;
  assert.equal(icon('a/file.txt'), 'text.svg');
  assert.equal(resolutions, before + 1);
});

test('nested clean folders reopen from cache and watcher batches visit only visible dirty directories', async () => {
  const tree = { '/repo': [['d', 'src'], ['d', 'docs']], '/repo/docs': [['f', 'a']],
    '/repo/src': [['d', 'lib']], '/repo/src/lib': [['f', 'a']] };
  const h = await ready({ tree, status: '' });
  const reads = () => h.execs.filter(call => call[0] === 'sh' && call[3] === 'files').map(call => call.at(-1));
  const toggle = path => click(h, 'files-row-' + path);
  for (const folder of ['src', 'src/lib', 'docs']) { toggle(folder); await h.flush(); await settleDisclosures(h); }
  const listing = h.mod.entries.get('src/lib');
  let before = reads().length;
  let paints = h.live.notifies;
  await h.emitWatch(['/repo/src/lib/a']);
  await h.advance(750);
  assert.deepEqual(reads().slice(before), ['/repo/src/lib']);
  assert.equal(h.mod.entries.get('src/lib'), listing);
  assert.equal(h.live.notifies, paints, 'identical entries and Git marks cause no repaint');

  toggle('src');
  await h.emitWatch(['/repo/src/lib/new']);
  tree['/repo/src/lib'].push(['f', 'new']);
  before = reads().length;
  await h.advance(750);
  assert.deepEqual(reads().slice(before), [], 'the expanded child of a collapsed ancestor stays cold');
  toggle('src');
  await h.flush();
  await settleDisclosures(h);
  assert.deepEqual(reads().slice(before), ['/repo/src/lib']);
  assert.ok(find(h.mod.render(), 'files-row-src/lib/new'));

  toggle('docs');
  await settleDisclosures(h);
  before = reads().length;
  paints = h.live.notifies;
  toggle('docs');
  await h.flush();
  assert.equal(reads().length, before);
  assert.equal(h.live.notifies, paints + 1);
  await settleDisclosures(h);
  toggle('src');
  before = reads().length;
  h.mod.refresh(h.cx, true);
  await h.flush();
  assert.deepEqual(reads().slice(before), ['/repo', '/repo/docs']);
  toggle('src');
  await h.flush();
  assert.deepEqual(reads().slice(before + 2).sort(), ['/repo/src', '/repo/src/lib']);
});

test('a cold open, close and reopen share one in-flight folder read', async () => {
  const h = await ready();
  h.live.holdDirectoryReads = true;
  const before = dirReads(h);
  for (let i = 0; i < 3; i++) click(h, 'files-row-src');
  assert.equal(h.live.pendingReads.length, 1);
  await h.releaseRead();
  assert.equal(dirReads(h), before + 1);
  await settleDisclosures(h);
  assert.ok(find(h.mod.render(), 'files-row-src/main.go'));
});

test('watch notifications batch into one quiet refresh inside a fixed 750 ms window', async () => {
  const tree = { '/repo': [['d', 'src'], ['f', 'b.md'], ['f', 'a.md']], '/repo/src': [['f', 'main.go']] };
  const h = await ready({ tree });
  const dirs = dirReads(h), gits = statusReads(h);
  assert.equal(spinning(h), false);
  await h.emitWatch(['/repo/t0']);
  const scheduled = h.afters.at(-1);
  assert.ok(scheduled, 'the first change schedules a batch');
  for (let i = 0; i < 7; i++) {
    await h.advance(100);
    await h.emitWatch([`/repo/t${i + 1}`]);
  }
  assert.ok(h.afters.includes(scheduled), 'new events keep the first deadline, never slide it');
  assert.equal(dirReads(h), dirs, 'the whole burst is still one pending read at 700 ms');
  assert.equal(statusReads(h), gits);
  tree['/repo'].push(['f', 'late.md']);
  h.live.status = '?? late.md\0';
  await h.advance(49);
  assert.equal(dirReads(h), dirs);
  await h.advance(1);
  assert.equal(dirReads(h), dirs + 1, 'exactly one refresh at 750 ms');
  assert.equal(statusReads(h), gits + 1, 'with Git status in the same pass');
  assert.match(strings(find(h.mod.render(), 'files-list')), /late\.md A/, 'the read sees the latest names');
  assert.equal(spinning(h), false, 'background work never spins');

  h.live.holdDirectoryReads = true;
  await h.emitWatch(['/repo/again']);
  await h.advance(750);
  assert.equal(h.live.pendingReads.length, 1, 'the next batch reads');
  assert.equal(spinning(h), false, 'still quiet while the read is held');
  await h.releaseRead();
  assert.equal(spinning(h), false);
});

test('events during a slow refresh coalesce into exactly one follow-up batch', async () => {
  const h = await ready();
  const dirs = dirReads(h);
  h.live.holdDirectoryReads = true;
  await h.emitWatch(['/repo/a']);
  await h.advance(750);
  assert.equal(h.live.pendingReads.length, 1, 'the first batch is in flight');
  await h.emitWatch(['/repo/b']);
  await h.emitWatch(['/repo/c']);
  assert.equal(h.live.pendingReads.length, 1, 'no parallel read while busy');
  assert.equal(dirReads(h), dirs + 1);
  await h.releaseRead();
  await h.advance(749);
  assert.equal(dirReads(h), dirs + 1, 'the follow-up still waits out its own window');
  await h.advance(1);
  assert.equal(h.live.pendingReads.length, 1, 'exactly one follow-up');
  await h.releaseRead();
  await h.advance(2000);
  assert.equal(dirReads(h), dirs + 2, 'quiet once caught up');
});

test('a manual refresh starts now, cancels the pending batch and spins until it finishes', async () => {
  const h = await ready();
  const dirs = dirReads(h);
  await h.emitWatch(['/repo/a']);
  const task = h.afters.at(-1);
  assert.ok(task, 'a batch is scheduled');
  h.live.holdDirectoryReads = true;
  click(h, 'files-refresh');
  assert.ok(task.canceled, 'the pending batch is cancelled');
  assert.equal(h.live.pendingReads.length, 1, 'the manual read starts immediately');
  assert.equal(spinning(h), true, 'manual progress shows');
  task.fn(h.cx);
  await h.flush();
  assert.equal(dirReads(h), dirs + 1, 'a stale timer fire adds no read');
  assert.equal(h.live.pendingReads.length, 1);
  await h.releaseRead();
  assert.equal(spinning(h), false);
});

test('a manual click during a background read promotes it, then runs one immediate manual follow-up', async () => {
  const h = await ready();
  const dirs = dirReads(h);
  h.live.holdDirectoryReads = true;
  await h.emitWatch(['/repo/a']);
  await h.advance(750);
  assert.equal(h.live.pendingReads.length, 1, 'a background read is in flight');
  assert.equal(spinning(h), false, 'background progress stays hidden');
  click(h, 'files-refresh');
  click(h, 'files-refresh');
  assert.equal(spinning(h), true, 'the in-flight work is promoted to manual');
  assert.equal(h.live.pendingReads.length, 1, 'clicks coalesce into the one read');
  await h.emitWatch(['/repo/b']);
  await h.releaseRead();
  assert.equal(h.live.pendingReads.length, 1, 'one follow-up starts at once, not after another 750 ms');
  assert.equal(dirReads(h), dirs + 2);
  assert.equal(spinning(h), true, 'still spinning through the follow-up');
  await h.releaseRead();
  assert.equal(spinning(h), false);
});

test('folder switches cancel pending work and reject stale reads even after returning to the same path', async () => {
  const tree = { '/repo': [['f', 'a.md']], '/B': [['f', 'b.md']] };
  const h = await ready({ tree, top: null, status: '' });
  const dirs = dirReads(h);
  await h.emitWatch(['/repo/change']);
  const oldTimer = h.afters.at(-1);
  const oldWatch = h.live.watches.findLast((w) => !w.done && w.root === '/repo');
  h.live.panes[0].cwd = '/B';
  h.live.focused.cwd = '/B';
  h.mod.follow(h.cx);
  await h.flush();
  assert.ok(oldTimer.canceled);
  assert.ok(oldWatch.done);
  assert.equal(dirReads(h), dirs + 1, 'navigation loads B immediately');
  oldTimer.fn(h.cx);
  await h.flush();
  assert.equal(dirReads(h), dirs + 1, 'a stale timer does not reload B');

  h.live.panes[0].cwd = '/repo';
  h.live.focused.cwd = '/repo';
  h.mod.follow(h.cx);
  await h.flush();
  h.live.holdDirectoryReads = true;
  h.mod.refresh(h.cx);
  const staleA = h.live.pendingReads[0];
  h.live.panes[0].cwd = '/B';
  h.live.focused.cwd = '/B';
  h.mod.follow(h.cx);
  await h.flush();
  const staleB = h.live.pendingReads[1];
  tree['/repo'] = [['f', 'fresh-a.md']];
  h.live.panes[0].cwd = '/repo';
  h.live.focused.cwd = '/repo';
  h.mod.refresh(h.cx, true);
  await h.flush();
  const freshA = h.live.pendingReads[2];
  assert.ok(spinning(h));
  await h.releaseRead(staleA, { code: 0, stdout: 'f\0stale-a.md\0' });
  // A's cached listing came back with the revisit; the stale read adds nothing.
  assert.equal((h.mod.entries.get('') ?? []).map((e) => e.name).join(' '), 'a.md', 'old A cannot write into new A');
  assert.equal(h.mod.loading, h.mod.placeKey(), 'fresh A still owns loading');
  assert.ok(spinning(h), 'stale completion cannot clear manual progress');
  await h.releaseRead(staleB, { code: 1, stderr: 'stale B failed' });
  assert.equal(h.mod.treeError, null, 'stale failure is ignored');
  assert.equal(h.live.watches.filter((w) => !w.done && w.root === '/B').length, 0);
  assert.equal(h.live.watches.filter((w) => !w.done && w.root === '/repo').length, 1);
  await h.releaseRead(freshA);
  assert.match(strings(find(h.mod.render(), 'files-list')), /fresh-a\.md/);
  assert.doesNotMatch(strings(h.mod.render()), /stale-a\.md|b\.md/);
  assert.equal(h.mod.loading, null);
  assert.equal(spinning(h), false);
});

test('closing cancels pending batches and watches and discards in-flight results', async () => {
  const h = await ready();
  await h.emitWatch(['/repo/a']);
  const task = h.afters.at(-1);
  const watch = h.live.watches.findLast((w) => !w.done && w.root === h.mod.root);
  const execCount = h.execs.length;
  await h.mod.close();
  assert.ok(task.canceled, 'the pending batch is cancelled');
  assert.ok(watch.done, 'the folder watcher is cancelled');
  assert.equal(h.mod.loading, null);
  task.fn(h.cx);
  await h.flush();
  assert.equal(h.execs.length, execCount, 'a stale timer fire after close is a no-op');

  const h2 = await ready();
  h2.live.holdDirectoryReads = true;
  h2.mod.refresh(h2.cx);
  const held = h2.live.pendingReads[0];
  const notifies = h2.live.notifies;
  await h2.mod.close();
  const before = h2.execs.length;
  held.resolve({ code: 0, stdout: 'f\0stale.md\0' });
  await h2.flush();
  assert.equal(h2.execs.length, before, 'no follow-up work after close');
  assert.equal(h2.live.notifies, notifies, 'stale completions never notify');
  assert.ok(h2.mod.entries.get('').every((e) => e.name !== 'stale.md'), 'the stale result writes nothing');
  assert.equal(h2.mod.treeError, null);
  assert.equal(h2.mod.loading, null);

  const h3 = await ready();
  h3.live.holdDirectoryReads = true;
  h3.mod.refresh(h3.cx);
  const failing = h3.live.pendingReads.shift();
  await h3.mod.close();
  failing.reject(new Error('gone'));
  await h3.flush();
  assert.equal(h3.mod.treeError, null, 'a stale failure reports nothing');

  const h4 = await ready();
  const d4 = dirReads(h4);
  await h4.emitWatch([]);
  await h4.advance(2000);
  assert.equal(dirReads(h4), d4, 'an empty watcher batch is cancellation, not a change');
  assert.equal(h4.afters.filter((t) => !t.canceled).length, 0);
});

test('a failed manual refresh stops the spinner and keeps the error; remote folders still poll quietly', async () => {
  const h = await ready();
  h.live.holdDirectoryReads = true;
  click(h, 'files-refresh');
  assert.equal(spinning(h), true);
  const held = h.live.pendingReads.shift();
  held.reject(new Error('disk gone'));
  await h.flush();
  assert.equal(spinning(h), false, 'the spinner ends with the read');
  assert.match(h.mod.treeError, /disk gone/);
  assert.match(strings(h.mod.render()), /disk gone/);
  h.live.holdDirectoryReads = false;
  click(h, 'files-refresh');
  await h.flush();
  assert.equal(h.mod.treeError, null, 'the next refresh recovers');
  assert.match(strings(find(h.mod.render(), 'files-list')), /b\.md/);

  const remote = await ready({ machine: 'box', top: null, status: '' });
  assert.equal(remote.live.watches.filter((w) => w.root === remote.mod.root).length, 0, 'a remote folder registers no local watch');
  const dirs = dirReads(remote);
  remote.tick();
  assert.equal(dirReads(remote), dirs, 'the periodic tick only schedules a batch');
  await remote.advance(749);
  assert.equal(dirReads(remote), dirs);
  await remote.advance(1);
  assert.equal(dirReads(remote), dirs + 1, 'one quiet read at the deadline');
  assert.equal(spinning(remote), false);
});

test('the refresh command is a manual refresh', async () => {
  const h = await ready();
  const dirs = dirReads(h);
  h.live.holdDirectoryReads = true;
  h.pushCommand('refresh');
  await h.flush();
  assert.equal(dirReads(h), dirs + 1, 'the command starts a read now');
  assert.equal(h.live.pendingReads.length, 1);
  assert.equal(spinning(h), true, 'a command refresh shows progress like a click');
  await h.releaseRead();
  assert.equal(spinning(h), false);
});

test('find collects literal, case-insensitive, non-overlapping UTF-16 hits', () => {
  const { context: m } = world();
  const texts = ['aa aa', 'same LINE\nline 2'];
  const j = (v) => JSON.parse(JSON.stringify(v));
  let r = m.collectFindHits(texts, 'aa');
  assert.deepEqual(j(r.hits), [{ part: 0, start: 0, end: 2 }, { part: 0, start: 3, end: 5 }], 'two on one line');
  assert.equal(r.capped, false);
  r = m.collectFindHits(texts, 'line');
  assert.equal(r.hits.length, 2, 'case-insensitive across parts');
  assert.equal(r.hits[0].part, 1);
  assert.equal(m.collectFindHits(texts, '').hits.length, 0);
  assert.equal(m.collectFindHits(texts, 'zzz').hits.length, 0);
  r = m.collectFindHits(['a.b (c) [d]'], 'a.b (');
  assert.deepEqual(j(r.hits), [{ part: 0, start: 0, end: 5 }], 'regex specials stay literal');
  r = m.collectFindHits(['éÉ Emoji 😀😀 end'], 'É');
  assert.equal(r.hits.length, 2, 'Unicode case folds');
  r = m.collectFindHits(['😀😀x'], '😀');
  assert.deepEqual(j(r.hits.map((h) => [h.start, h.end])), [[0, 2], [2, 4]], 'offsets are UTF-16 units');
  const big = 'q'.repeat(10005);
  r = m.collectFindHits([big], 'q');
  assert.equal(r.hits.length, 10000);
  assert.equal(r.capped, true, 'the cap is signalled');
  assert.equal(m.stepHit(0, 1, 3), 1);
  assert.equal(m.stepHit(2, 1, 3), 0, 'wraps forward');
  assert.equal(m.stepHit(0, -1, 3), 2, 'wraps back');
  assert.equal(m.stepHit(-1, 1, 0), -1);
  assert.deepEqual(j(m.lineCol('a\nb\nneedle', 8)), { line: 3, col: 5 });
  const ex = m.findExcerpt('one two needle three four', 8, 14);
  assert.equal(ex.match, 'needle');
  assert.ok(ex.before.trim().endsWith('two') && ex.after.trim().startsWith('three'));
});

test('find selects in the editor, steps both ways, and keeps the field focused', async () => {
  const file = { path: '/repo/s.txt', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/s.txt': 'cat dog cat\npig cat', '/app/mods/echo-files/mod.json': '{"settings":{"gutter":false}}' } });
  find(h.mod.render(), 'viewer-find-popup-v').handlers.open(true, h.cx);
  const st = h.mod.find;
  assert.ok(st.open, 'the popup opened');
  const body = find(h.mod.render(), 'viewer-find-v');
  assert.ok(body, 'the popup mounts its compact content');
  body.handlers.on_size_change({}, h.cx);
  assert.ok(st.input.focused, 'the field takes focus once the popup is mounted');
  st.input.set_value('cat');
  st.input.handlers.change({}, h.cx);
  assert.equal(st.hits.length, 3);
  assert.equal(st.index, 0, 'first hit active on a fresh query');
  // An ordinary file keeps its native editor — the hit is its selection.
  const code = h.mod.code;
  assert.equal(find(h.mod.render(), 'viewer-lines'), undefined, 'no line rows over a native editor');
  assert.deepEqual({ ...code.range }, { start: 0, end: 3 }, 'the editor selects the first hit');
  st.input.handlers.submit({}, h.cx);
  assert.equal(st.index, 1, 'Enter steps forward once');
  assert.deepEqual({ ...code.range }, { start: 8, end: 11 }, 'the editor selects the active hit');
  st.input.set_value('ca');
  st.input.handlers.change({}, h.cx);
  assert.equal(st.index, 1, 'refining the query keeps the occurrence stepped to');
  st.input.handlers.submit({ shift: true }, h.cx);
  assert.equal(st.index, 0, 'Shift+Enter steps back once');
  assert.ok(st.input.focused && !code.focused, 'navigation leaves keyboard focus in Find');
  st.input.handlers.submit({ shift: true }, h.cx);
  assert.equal(st.index, 2, 'and wraps');
  const view = strings(find(h.mod.render(), 'viewer-find-v'));
  assert.match(view, /3 \/ 3/);
  assert.equal(h.mod.findDetail().where, '2:5', 'one-based line and column');
  // Only the genuine gutter — no editor at all — navigates its line rows.
  h.mod.gutterOn = true;
  assert.ok(find(h.mod.render(), 'viewer-lines'), 'the gutter renders its rows');
  st.input.handlers.submit({}, h.cx);
  assert.deepEqual(st.gutter.calls.at(-1), [0, 'center'], 'the gutter list centres the hit line');
  h.mod.gutterOn = false;
  h.mod.closeFind(h.cx);
  assert.ok(code.focused, 'closing returns focus to the editor');
  assert.equal(find(h.mod.render(), 'viewer-find-v'), undefined);
  assert.equal(find(h.mod.render(), 'viewer-lines'), undefined, 'the editor view returns on close');
});

test('find retains the occurrence when a refinement changes its result number', async () => {
  const file = { path: '/repo/s.txt', root: '/repo', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/s.txt': 'door dog dog', '/app/mods/echo-files/mod.json': '{"settings":{"gutter":false}}' } });
  h.mod.openFind(h.cx);
  const st = h.mod.find;
  const type = (q) => { st.input.set_value(q); st.input.handlers.change({}, h.cx); };
  type('do');
  st.input.handlers.submit({}, h.cx);
  assert.equal(h.mod.code.range.start, 5, 'next lands on the second do');
  type('dog');
  assert.equal(h.mod.code.range.start, 5, 'extending the query keeps the occurrence, not its old index');
  assert.equal(st.index, 0);
  st.input.handlers.submit({}, h.cx);
  assert.equal(h.mod.code.range.start, 9);
  type('DO');
  assert.equal(h.mod.code.range.start, 9, 'shortening the query with different casing keeps the occurrence');
  assert.equal(st.index, 2);
  type('o');
  assert.equal(st.index, 0);
  assert.equal(h.mod.code.range.start, 1, 'an unrelated query starts at the first hit');
  type('absent');
  assert.equal(st.index, -1);
});

test('find in a Markdown preview scrolls blocks and skips diagrams and images', async () => {
  const h = await ready({ mode: 'viewer', viewer: 'v', file: MD, texts: { '/repo/docs/guide.md': 'Alpha\n\n```mermaid\nflowchart LR\n A-->B\n```\n\nBeta needle\n\n![p](x.png)\n\nneedle tail' } });
  find(h.mod.render(), 'viewer-find-popup-v').handlers.open(true, h.cx);
  const st = h.mod.find;
  st.input.set_value('needle');
  st.input.handlers.change({}, h.cx);
  assert.equal(st.hits.length, 2, 'both prose hits; the mermaid fence contributes none');
  assert.ok(st.parts.every((p) => p.kind === 'block'));
  st.input.handlers.submit({}, h.cx);
  assert.equal(st.index, 1);
  assert.deepEqual(h.mod.mdScroll.calls.at(-1), st.parts[st.hits[1].part].block, 'reveal scrolls to the hit block');
  assert.match(strings(h.mod.render()), /<mark color="[^"]+">needle<\/mark> tail/, 'the second occurrence is marked inside the Markdown');
  const body = find(find(h.mod.render(), 'viewer-preview'), 'viewer-md-scroll-v');
  assert.equal(body.styles.track_scroll[0], h.mod.mdScroll, 'the retained handle is always attached');
  h.mod.closeFind(h.cx);
  assert.equal(find(find(h.mod.render(), 'viewer-preview'), 'viewer-md-scroll-v').styles.track_scroll[0], h.mod.mdScroll, 'and stays attached when closed — no jump');
});

test('find reports no searchable text for a PDF, and searches remote text already in memory', async () => {
  const pdf = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/r.pdf', root: '/repo', on: null } });
  find(pdf.mod.render(), 'viewer-find-popup-v').handlers.open(true, pdf.cx);
  pdf.mod.find.input.set_value('x');
  pdf.mod.find.input.handlers.change({}, pdf.cx);
  assert.match(strings(find(pdf.mod.render(), 'viewer-find-v')), /No text/);
  assert.equal(pdf.mod.find.hits.length, 0, 'PDF bytes are never scanned');
  const far = await ready({ mode: 'viewer', viewer: 'v', file: { path: '/repo/a.txt', root: '/repo', on: 'box' }, texts: { '/repo/a.txt': 'x' } });
  find(far.mod.render(), 'viewer-find-popup-v').handlers.open(true, far.cx);
  far.mod.find.input.set_value('x');
  far.mod.find.input.handlers.change({}, far.cx);
  assert.equal(far.mod.find.hits.length, 1, 'remote plaintext already in memory is searchable');
  assert.equal(far.mod.find.noText, false);
});

test('find answers only the viewer that owns the focused pane', async () => {
  const file = { path: '/repo/a.txt', root: '/repo', on: null };
  const h = await ready({
    mode: 'viewer', viewer: 'v', file, texts: { '/repo/a.txt': 'x' },
    sharedInit: { 'echo-files.viewers': { v: { space: 's', tab: 't1', file } } },
  });
  h.live.panes = [{ pane: 'p1', tab: 't1', mod: 'echo-files' }];
  h.live.focused = { pane: 'p1', tab: 't1' };
  h.mod.findRequested(h.cx);
  assert.ok(h.mod.find.open, 'the focused Files pane viewer opens');
  h.mod.closeFind(h.cx);
  h.live.focused = { pane: 'p1', tab: 't1', terminal: true };
  h.mod.findRequested(h.cx);
  assert.equal(h.mod.find.open, false, 'a terminal keeps its own search');
  h.live.focused = { pane: 'p1', tab: 't2' };
  h.mod.findRequested(h.cx);
  assert.equal(h.mod.find.open, false, 'another tab does not open it');
  h.live.focused = { pane: 'p1', tab: 't1' };
  h.live.panes.push({ pane: 'p2', tab: 't1', mod: 'echo-files' });
  h.mod.findRequested(h.cx);
  assert.equal(h.mod.find.open, false, 'two Files panes in one tab is ambiguous');
});

test('echo Files stays pinned to the active workspace pane while a Peek overlay is focused', async () => {
  const h = await ready({
    sharedInit: { layout: 'echo' },
    panes: [
      { pane: 'p1', tab: 'tab1', cwd: '/repo-left', focused: false },
      { pane: 'p2', tab: 'tab1', cwd: '/repo-right', focused: true },
    ],
    cwd: '/repo-right',
  });
  h.live.spaces[0].tabs[0].active = true;
  h.live.focused = { space: 's', tab: 'tab1', pane: 'p2', cwd: '/repo-right' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/repo-right');

  // Peek overlay takes keyboard focus: Herdr reports pane: null, cwd: peeked agent's folder, and clears pane.focused.
  h.live.panes.forEach((p) => { p.focused = false; });
  h.live.focused = { space: 's', tab: 'tab1', pane: null, terminal: 't99', cwd: '/peeked-subagent' };
  h.mod.follow(h.cx);
  await h.flush();
  assert.equal(h.mod.root, '/repo-right', 'Files ignores Peek overlay focus and keeps the split tab\'s active pane');
  assert.equal(h.mod.on, null);
});

test('a file viewer uses one bar across lone, split, hover-only and alternate pane headers', async () => {
  const file = { path: '/repo/b.md', root: '/repo', on: null };
  const pane = { radius: 14, lone: false, header: { reveal: 'always', content: { mod: 'echo-pane' } } };
  const layout = { content: { tab: 'active', pane }, radius: 18 };
  const sharedInit = { 'echo-files.viewers': { v: { space: 's', file, tab: 'tab1', pane: 'p1' } } };
  const h = await ready({ layout, mode: 'viewer', viewer: 'v', file, sharedInit, texts: { '/repo/b.md': 'content' },
    panes: [{ pane: 'p1', tab: 'tab1', mod: 'echo-files' }] });
  const bar = () => find(h.mod.render(), 'viewer-bar');
  assert.equal(bar().styles.h[0], 30);
  h.live.panes.push({ pane: 'different-tab', tab: 'tab2' });
  assert.ok(bar());
  h.live.panes.push({ pane: 'split', tab: 'tab1' });
  assert.equal(bar(), undefined);
  pane.header.reveal = 'hover';
  assert.ok(bar());
  pane.header.reveal = 'always';
  pane.header.content.mod = 'pane';
  assert.ok(bar());
  pane.header.content.mod = 'echo-pane';
  h.live.panes.pop();
  pane.lone = true;
  assert.equal(bar(), undefined);
});

test('viewerHead handles an open-file request without a root and keeps valid folders relative', async () => {
  const file = { path: '/repo/docs/b.md', on: null };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/docs/b.md': 'content' } });
  assert.equal(h.mod.viewerHead().title, 'b.md');
  assert.equal(h.mod.viewerHead().detail, '');
  assert.ok(find(h.mod.render(), 'viewer-bar'));

  for (const root of [undefined, null, '', 42, '/repo-old', '/repo/docs']) {
    h.mod.file = { ...file, root };
    assert.equal(h.mod.viewerHead().detail, '');
  }
  h.mod.file = { ...file, root: '/repo' };
  assert.equal(h.mod.viewerHead().detail, 'docs');
});

test('Files names the terminal mention action and gives Find a concentric 24 px capsule', async () => {
  const h = await ready();
  const mention = find(h.mod.render(), 'files-mentions');
  assert.equal(mention.styles.tooltip[0], 'Open file mentioned in terminal');
  assert.match(strings(mention), /svg:mods\/echo-icons\/ui\/file-text.svg/);

  const file = { path: '/repo/b.md', root: '/repo', on: null };
  const viewer = await ready({ mode: 'viewer', viewer: 'v', file, texts: { '/repo/b.md': 'content' } });
  viewer.mod.openFind(viewer.cx);
  const popup = find(viewer.mod.render(), 'viewer-find-v');
  assert.ok(popup);
  const input = find(popup, 'viewer-find-shake-v').nodes[0];
  assert.deepEqual([input.styles.h, input.styles.rounded], [[24], [12]]);
  const inset = (popup.styles.h[0] - input.styles.h[0]) / 2;
  assert.equal(inset, 3);
  assert.deepEqual([popup.styles.pl, popup.styles.pr, popup.styles.px], [[inset], [4], undefined]);
  assert.equal(input.styles.rounded[0] + inset, popup.styles.rounded[0]);
});

test('editor menus share color icons, a monochrome fallback and the compact sculpted chooser', async () => {
  const editors = [
    ['VS Code', 'com.microsoft.VSCode', 'vscode'], ['Visual Studio Code Insiders', 'custom.insiders', 'vscode'],
    ['VSCodium', 'custom.codium', 'vscode'], ['Sublime Text', 'com.sublimetext.4', 'sublime'],
    ['Cursor', 'custom.cursor', 'cursor'], ['Neovim', 'io.neovim', 'vim'], ['MacVim', 'org.vim.MacVim', 'vim'],
    ['Zed', 'dev.zed.Zed', null],
  ];
  const editorKey = 'echo-files.editors';
  const sharedInit = { [editorKey]: editors.map(([name, bundle]) => ({ name, bundle })) };
  const file = { path: '/repo/a.txt', root: '/repo', on: null };
  const viewer = await ready({ mode: 'viewer', viewer: 'v', file, texts: { [file.path]: 'hi' }, sharedInit });
  const select = () => find(viewer.mod.render(), 'viewer-open-in-menu');
  const first = () => find(select(), 'viewer-open-in-option-com.microsoft.VSCode');
  find(viewer.mod.render(), 'viewer-open-in').handlers.open(true, viewer.cx);
  assert.match(strings(first()), /svg:mods\/echo-icons\/ui\/square-pen.svg/);

  viewer.mod.fileIcons = {};
  const theme = viewer.context.theme();
  for (const dark of [true, false]) {
    const surface = dark ? '#222222' : '#ffffff';
    viewer.context.theme = () => ({ ...theme, surface, background: surface });
    const menu = select();
    assert.deepEqual([menu.styles.w, menu.styles.rounded, menu.styles.py], [[184], [20], [5]]);
    assert.deepEqual(find(menu, 'viewer-open-in-menu-list').styles.px, [5]);
    assert.deepEqual(menu.styles.bg, [dark ? '#262933' : '#ffffff']);
    const highlight = find(menu, 'viewer-open-in-highlight');
    assert.deepEqual([highlight.styles.h, highlight.styles.rounded, highlight.styles.bg], [[30], [15], [theme.selected]]);
    assert.deepEqual(highlight.styles.border_color, [dark ? '#ffffff22' : '#00000014']);
    const row = first();
    assert.deepEqual([row.styles.h, row.styles.rounded], [[30], [row.styles.h[0] / 2]]);
    assert.equal(row.styles.bg, undefined);
    assert.deepEqual(row.styles.border_color, ['#00000000']);
    for (const [, bundle, icon] of editors) {
      const choice = find(menu, 'viewer-open-in-option-' + bundle);
      const glyph = choice.nodes[0];
      const asset = !dark && icon === 'cursor' ? 'cursor_light' : icon;
      assert.equal(strings(glyph), icon ? 'image:mods/echo-icons/icons/' + asset + '.svg' : 'svg:mods/echo-icons/ui/square-pen.svg');
      assert.deepEqual(glyph.styles.size, [14]);
      if (icon) assert.equal(glyph.styles.text_color, undefined);
    }
  }
  viewer.store.set('echo.reduce-transparency', true);
  assert.deepEqual(find(select(), 'viewer-open-in-highlight').styles.border_color, ['#00000000']);
  assert.deepEqual(first().styles.border_color, ['#00000000']);

  const sidebar = await ready();
  sidebar.store.set(editorKey, sharedInit[editorKey]);
  sidebar.mod.fileIcons = {};
  find(sidebar.mod.render(), 'files-folder').handlers.open(true, sidebar.cx);
  const folder = sidebar.mod.render();
  assert.match(strings(find(folder, 'files-folder-option-com.microsoft.VSCode')), /image:mods\/echo-icons\/icons\/vscode.svg/);
  assert.match(strings(find(folder, 'files-folder-option-finder')), /svg:mods\/echo-icons\/ui\/folder.svg/);
  sidebar.mod.showRowMenu(FILE_TARGET);
  const popup = await menuOf({ sharedInit });
  popup.context.props = () => sidebar.overlays.at(-1).props;
  const tree = popup.mod.render();
  assert.match(strings(find(tree, 'files-menu-editor-com.microsoft.VSCode')), /image:mods\/echo-icons\/icons\/vscode.svg/);
  assert.match(strings(find(tree, 'files-menu-editor-dev.zed.Zed')), /svg:mods\/echo-icons\/ui\/square-pen.svg/);
});

test('PDF page rail slides width and opacity on toggle, respects Reduce Motion, and cancels timers on close', async () => {
  const file = { path: '/repo/doc.pdf', root: '/repo', on: null };
  const renderPdf = (args) => {
    if (args[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: 'pdf-view-railanim' }) };
    if (args[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    return { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(args[3]), total: 10, asset: `cache/echo-files/${args[7]}/pdf-p${args[3]}.png` }) };
  };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf });
  find(h.mod.render(), 'pdf-reader').handlers.on_size_change({ width: 800, height: 600 }, h.cx);
  let rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.ok(rail);
  assert.deepEqual(rail.styles.w, [0]);
  find(rail, 'pdf-pages-rail-phase-1').handlers.on_size_change({}, h.cx);
  await h.advance(0);
  rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.deepEqual(rail.styles.w, [140]);
  assert.equal(rail.styles.transition[0], 'width');
  assert.equal(rail.styles.transition[1].duration, 180);
  assert.deepEqual(find(rail, 'pdf-pages').styles.opacity, [1]);

  // Toggle closed after reveal: animates width -> 0 over 140ms then unmounts
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.ok(rail);
  assert.deepEqual(rail.styles.w, [0]);
  assert.equal(rail.styles.transition[1].duration, 140);
  find(rail, 'pdf-pages-rail-phase-2').handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.ok(h.mod.pdf.pages.railTimer);
  await h.advance(140);
  assert.equal(find(h.mod.render(), 'pdf-pages-rail'), undefined);

  // Reduce Motion uses duration 0 for width and <= 100ms for opacity; close() cancels pending timer
  h.store.set('echo.system', { reduceMotion: true });
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.equal(rail.styles.transition[1].duration, 0);
  find(rail, 'pdf-pages-rail-phase-3').handlers.on_size_change({}, h.cx);
  await h.advance(0);
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.equal(rail.styles.transition[1].duration, 0);
  find(rail, 'pdf-pages-rail-phase-4').handlers.on_size_change({}, h.cx);
  await h.advance(0);
  const timer = h.mod.pdf.pages.railTimer;
  assert.ok(timer);
  await h.mod.close();
  assert.equal(timer.canceled, true);
});

test('PDF page rail initialized open animates its first close and cancels prior railTimer on repeated prime', async () => {
  const file = { path: '/repo/doc-wide.pdf', root: '/repo', on: null };
  const renderPdf = (args) => {
    if (args[2] === '--new') return { code: 0, stdout: JSON.stringify({ session: 'pdf-view-wideopen1' }) };
    if (args[2] === '--close') return { code: 0, stdout: JSON.stringify({ closed: true }) };
    return { code: 0, stdout: JSON.stringify({ version: 'v1', page: Number(args[3]), total: 5, asset: `cache/echo-files/${args[7]}/pdf-p${args[3]}.png` }) };
  };
  const h = await ready({ mode: 'viewer', viewer: 'v', file, renderPdf });
  // Become wide (open === true) before first renderRail() so railOpen === undefined initializes open.
  h.mod.pdf.pages.measure(800, h.cx);
  let rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.ok(rail);
  assert.equal(h.mod.pdf.pages.railRevealed, true);
  assert.deepEqual(rail.styles.w, [140]);

  // First close animates width -> 0 over 140ms rather than snapping directly to null.
  find(h.mod.render(), 'pdf-pages-toggle').handlers.click({}, h.cx);
  rail = find(h.mod.render(), 'pdf-pages-rail');
  assert.ok(rail, 'initially-open rail stays mounted for EXIT_MS on first close');
  assert.deepEqual(rail.styles.w, [0]);
  assert.equal(rail.styles.transition[1].duration, 140);

  // Two renders before prime fires attach two prime elements; firing both cancels first railTimer;
  // re-render while railTimer active omits duplicate prime.
  const exitPrime1 = find(rail, 'pdf-pages-rail-phase-1');
  const exitPrime2 = find(find(h.mod.render(), 'pdf-pages-rail'), 'pdf-pages-rail-phase-1');
  exitPrime1.handlers.on_size_change({}, h.cx);
  await h.advance(0);
  const firstTimer = h.mod.pdf.pages.railTimer;
  assert.ok(firstTimer);
  assert.equal(find(h.mod.render(), 'pdf-pages-rail-phase-1'), undefined);
  exitPrime2.handlers.on_size_change({}, h.cx);
  await h.advance(0);
  assert.equal(firstTimer.canceled, true);
  const secondTimer = h.mod.pdf.pages.railTimer;
  assert.notEqual(secondTimer, firstTimer);
  await h.mod.close();
  assert.equal(secondTimer.canceled, true);
});

test('hidden tree watch bursts and polls produce one current listing and status on return', async () => {
  const h = await ready();
  const before = h.execs.length, dirs = dirReads(h), statuses = statusReads(h);
  await h.emitWatch(['/repo/before-minimize']);
  h.live.visible = false;
  await h.advance(750);
  for (let i = 0; i < 3; i++) {
    await h.emitWatch(['/repo/hidden']);
    h.tick();
    await h.advance(1000);
  }
  assert.equal(h.execs.length, before);
  h.live.visible = true;
  h.mod.follow(h.cx);
  await h.flush();
  h.mod.follow(h.cx);
  await h.advance(1000);
  assert.equal(dirReads(h), dirs + 1);
  assert.equal(statusReads(h), statuses + 1);
});

test('hidden preview cleanup survives closing the viewer and drains only its cache names once', async () => {
  const h = await ready();
  h.live.visible = false;
  const before = h.execs.length;
  await h.context.releasePreview('pdf-view-session123');
  const png = 'cache/echo-files/mermaid-session123.png';
  await h.context.releasePreview(png);
  await h.context.releasePreview(png);
  await h.context.releasePreview('cache/echo-files/../../other');
  await h.mod.close();
  assert.equal(h.execs.length, before);
  const next = world({ mode: 'snapshots', sharedInit: Object.fromEntries(h.store) });
  next.mod.render(next.cx);
  next.mod.render(next.cx);
  await next.advance(0);
  assert.equal(next.execs.filter(call => call.includes('--close') && call.includes('pdf-view-session123')).length, 1);
  assert.equal(next.execs.filter(call => call.includes('/app/' + png)).length, 1);
  assert.equal(next.execs.some(call => call.some(arg => String(arg).includes('../other'))), false);
});
