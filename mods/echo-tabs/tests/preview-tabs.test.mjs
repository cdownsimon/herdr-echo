import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

function makeElement(kind) {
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
        else if (prop.startsWith("on_")) {
          const fn = args.slice(-1)[0];
          if (args.length > 1) {
            // Button-qualified handlers keep the primary ("left") binding on the bare name.
            t.handlers[`${prop}:${args[0]}`] = fn;
            if (args[0] === "left" || t.handlers[prop] === undefined) t.handlers[prop] = fn;
          } else t.handlers[prop] = fn;
        }
        else if (prop === "transition" || prop === "spring") t.styles[`${prop}:${args[0]}`] = args;
        else t.styles[prop] = args;
        return proxy;
      };
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
  return proxy;
}

function pathBuilder() {
  const ops = [];
  const builder = {};
  for (const method of ["move_to", "line_to", "curve_to", "cubic_bezier_to", "arc_to", "add_polygon", "close", "dash_array"]) {
    builder[method] = (...args) => (ops.push([method, ...args]), builder);
  }
  builder.build = () => ({ kind: "path", ops });
  return builder;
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

function strings(el) {
  if (el === null || el === undefined) return "";
  if (typeof el === "string") return el;
  if (typeof el !== "object") return "";
  return (el.childrenList ?? []).map(strings).join(" ");
}

async function loadMod(env) {
  const el = () => makeElement("div");
  const stubs = {
    "gpui-kit": {
      View: class {},
      div: el,
      svg: (icon) => Object.assign(makeElement("svg"), { icon }),
      image: (icon) => Object.assign(makeElement("image"), { icon }),
      PathBuilder: { fill: () => pathBuilder(), stroke: () => pathBuilder() },
      Background: {
        solid: (color) => ({ kind: "background", color }),
        stop: (color, percentage) => ({ kind: "stop", color, percentage }),
        linear_gradient: (angle, from, to) => ({ kind: "background", angle, from, to }),
      },
    },
    "gpui-base": {
      h_flex: el,
      v_flex: () => makeElement("v_flex"),
      Input: { new: (state) => Object.assign(makeElement("input"), { state }) },
      InputState: {
        new: ({ value = "", placeholder = "" } = {}) => {
          const listeners = new Map();
          const state = {
            _value: value, placeholder, focused: false, released: false,
            value() { return this._value; },
            set_value(next) { this._value = next; },
            focus() { this.focused = true; },
            blur() { this.focused = false; },
            release() { this.released = true; },
            on(event, fn) { listeners.set(event, fn); return true; },
            emit(event, payload, cx) { listeners.get(event)?.(payload, cx); },
          };
          env.inputs ??= [];
          env.inputs.push(state);
          return state;
        },
      },
      Scrollbar: { horizontal: (id) => makeElement("scrollbar").id(`scrollbar-${id}`) },
      Button: { new: (id) => makeElement("button").id(id) },
      ScrollHandle: { new: () => ({ items: [], scroll_to_item(i) { this.items.push(i); }, release() {} }) },
    },
    herdr: {
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      spaces: () => env.spaces,
      panes: () => env.panes,
      terminals: () => env.terminals ?? [],
      notify: n => env.toasts.push({ ...n }),
      focused: () => env.focused ?? null,
      run: (name, args) => {
        // VM-realm args would fail assert.deepEqual across realms; clone to host.
        env.ran.push([name, args === undefined ? args : JSON.parse(JSON.stringify(args))]);
        if (name === "mod.open") env.overlayEvents.push(args.name);
      },
      openOverlay: (spec) => {
        const id = `overlay-${env.overlays.length + 1}`;
        env.overlays.push({ ...JSON.parse(JSON.stringify(spec)), id });
        return id;
      },
      closeOverlay: (id) => {
        env.closedOverlays.push(id);
        env.overlayEvents.push(id);
        const layer = env.layers.get(id);
        if (layer) { env.layers.delete(id); layer.close(); }
      },
      theme: () => Object.fromEntries("surface background raised hover selected chrome popover muted dim foreground working blocked done idle input border solid solid_foreground accent selection ansi1 ansi2 ansi3 ansi4 ansi5 ansi6".split(" ").map(key => [key, `#${key}`])),
      window: () => env.win,
      shared: (k) => env.store.get(k),
      setShared: (k, v) => { env.sharedWrites.push([k, v]); env.store.set(k, v); },
      layout: () => env.layout,
      settings: () => ({ zoom: env.zoom, dark: env.dark ?? true }),
      props: () => env.props ?? {},
      checking: () => false,
      keys: () => env.keys ?? [],
      nextCommand: () => env.commands.length
        ? Promise.resolve(env.commands.shift())
        : new Promise((r) => env.commandWaiters.push(r)),
    },
  };
  const context = vm.createContext({
    localStorage: { getItem: (k) => env.storage.get(k) ?? null, setItem: (k, v) => env.storage.set(k, String(v)) },
    // The native window handle rim.js paints paths through; main.js's own
    // `window` comes from the herdr stub instead.
    window: { paint_path: () => makeElement("path"), viewport_size: () => env.viewport },
  });
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    cache.set(name, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context }));
  }
  const linker = async (specifier) => {
    // Local modules resolve from the same cache, so a transitively imported
    // file (rim.js via close-tab.js) is evaluated once.
    if (!cache.has(specifier) && specifier.startsWith("./"))
      cache.set(specifier, new vm.SourceTextModule(fs.readFileSync(path.join(ROOT, specifier), "utf8"), { context }));
    return cache.get(specifier);
  };
  const mod = new vm.SourceTextModule(fs.readFileSync(path.join(ROOT, "main.js"), "utf8"), { context });
  await mod.link(linker);
  await mod.evaluate();
  env.inspector = cache.get("./hig-ui.js").namespace;
  env.alertFooter = cache.get("./close-tab.js").namespace.alertFooter;
  return mod.namespace.default;
}

function world({ tabs, panes = [], viewers = {}, layout = {}, storage = new Map(), platform = "linux" } = {}) {
  const env = {
    spaces: [{ id: "s", active: true, tabs }],
    panes, ran: [], overlays: [], layout,
    win: { platform, buttons: null, active: true },
    store: new Map(Object.entries({ "better-files.viewers": viewers })),
    storage,
    timers: [],
    zoom: 1,
    props: {},
    sharedWrites: [],
    closedOverlays: [],
    overlayEvents: [],
    layers: new Map(),
    pollers: [],
    copied: [], toasts: [],
    commands: [],
    commandWaiters: [],
    spawns: [],
    boundKeys: [],
  };
  env.cx = {
    stop_propagation() {}, notify() {},
    bind_keys(bindings) { env.boundKeys.push(...bindings.map((binding) => ({ ...binding }))); return bindings.length; },
    spawn(fn) { const p = Promise.resolve().then(() => fn({ write_to_clipboard: id => env.copied.push(id) })); env.spawns.push(p); return p; },
    focus_handle() {
      return { focused: false, focus() { this.focused = true; },
        is_focused() { return this.focused; }, release() {} };
    },
    timer: {
      after(ms, cb) {
        const timer = Object.assign(context => { if (!timer.cancelled) cb(context); }, {
          ms, cancelled: false, cancel() { this.cancelled = true; },
        });
        env.timers.push(timer);
        return timer;
      },
      every(_ms, cb) {
        const entry = { cb, cancelled: false, cancel() { this.cancelled = true; } };
        env.pollers.push(entry);
        return entry;
      },
    },
  };
  return env;
}

async function view(env) {
  const Cls = await loadMod(env);
  const v = new Cls();
  v.init(undefined, env.cx);
  return v;
}

// An overlay copy of the mod, the way openLayer instantiates it: props()
// returns the spec's props plus the overlay handle for the init call only.
async function prompt(env, props) {
  const Cls = await loadMod(env);
  env.props = props;
  const v = new Cls();
  v.init(undefined, env.cx);
  env.props = {};
  return v;
}

const fileTab = { id: "t1", name: "a.md", active: true };
const filePane = { pane: "p1", tab: "t1", mod: "better-files" };
const subdued = (el, id) => findById(el, `tab-title-${id}`)?.styles?.text_color?.[0] === "#muted";

const settle = () => new Promise((r) => setTimeout(r, 0));
// The strip's command loop waits on nextCommand; a queued value resolves its
// pending waiter, an early one is buffered for the loop's next call.
async function sendCommand(env, cmd) {
  if (env.commandWaiters.length) env.commandWaiters.shift()(cmd);
  else env.commands.push(cmd);
  await settle();
  await settle();
}

test("a live Better Files preview tab renders its title in subdued color", async () => {
  const env = world({ tabs: [fileTab], panes: [filePane], viewers: { v: { space: "s", tab: "t1", preview: true } } });
  const v = await view(env);
  assert.ok(subdued(v.render(), "t1"), "preview tab is subdued color");
  assert.equal(strings(findById(v.render(), "tab-title-t1")), "a.md");
});

test("kept, pending and stale entries render normal; the registry drives live updates", async () => {
  const env = world({
    tabs: [fileTab, { id: "t2", name: "kept.md", active: false }, { id: "t3", name: "term", active: false }],
    panes: [filePane, { pane: "p2", tab: "t2", mod: "better-files" }, { pane: "p3", tab: "t3" }],
    viewers: {
      live: { space: "s", tab: "t1", preview: true },
      kept: { space: "s", tab: "t2", preview: false },
      pending: { space: "s", tab: null, preview: true, at: Date.now() },
      stale: { space: "s", tab: "t3", preview: true },
    },
  });
  const v = await view(env);
  const el = v.render();
  assert.ok(subdued(el, "t1"), "live preview subdued color");
  assert.ok(subdued(el, "t2"), "inactive non-preview tab uses muted ink");
  assert.equal(findById(el, "tab-title-t2").styles.italic, undefined, "kept inactive file is not italic");
  assert.ok(subdued(el, "t3"), "inactive terminal uses muted ink");
  assert.equal(findById(el, "tab-title-t3").styles.italic, undefined, "stale entry does not italicize terminal tab");

  env.spaces[0].tabs[0].active = false;
  env.spaces[0].tabs[1].active = true;
  assert.equal(subdued(v.render(), "t2"), false, "activating a kept file gives foreground ink");
  env.spaces[0].tabs[0].active = true;
  env.spaces[0].tabs[1].active = false;

  const registry = env.store.get("better-files.viewers");
  env.store.set("better-files.viewers", { ...registry, live: { ...registry.live, preview: false } });
  const next = v.render();
  assert.equal(subdued(next, "t1"), false, "keeping removes the subdued color on the same tab");
});

test("preview and kept labels use the layout font on macOS and Linux", async () => {
  const env = world({
    tabs: [fileTab, { id: "t2", name: "kept.md", active: false }],
    panes: [filePane, { pane: "p2", tab: "t2", mod: "better-files" }],
    viewers: { live: { space: "s", tab: "t1", preview: true }, kept: { space: "s", tab: "t2", preview: false } },
    platform: "macos",
  });
  const v = await view(env);
  for (const platform of ["macos", "linux"]) {
    env.win.platform = platform;
    const rendered = v.render();
    const preview = findById(rendered, "tab-title-t1"), kept = findById(rendered, "tab-title-t2");
    assert.equal(preview.styles.font_family, undefined);
    assert.equal(kept.styles.font_family, undefined);
    assert.deepEqual(preview.styles.italic, []);
    assert.equal(kept.styles.italic, undefined);
    assert.ok(subdued(rendered, "t1"));
    assert.ok(subdued(rendered, "t2"));
  }
});

test("a renamed preview file keeps the subdued color and shows the exact new name", async () => {
  const renamed = { id: "t1", name: "b final.ipynb", active: true };
  const env = world({ tabs: [renamed], panes: [filePane], viewers: { v: { space: "s", tab: "t1", preview: true } } });
  const v = await view(env);
  const title = findById(v.render(), "tab-title-t1");
  assert.ok(title?.styles?.text_color?.[0] === "#muted", "still subdued color after the rename");
  assert.equal(strings(title), "b final.ipynb", "the exact filename, no asterisks or substitutions");
});

test("cloned Files panes pair with their own registry, leaving the original untouched", async () => {
  const env = world({
    tabs: [fileTab, { id: "t2", name: "clone.md", active: false }, { id: "t3", name: "term", active: false }],
    panes: [filePane, { pane: "p2", tab: "t2", mod: "echo-files" }, { pane: "p3", tab: "t3" }],
    viewers: {
      live: { space: "s", tab: "t1", preview: true },
      stale: { space: "s", tab: "t2", preview: true },
    },
  });
  env.store.set("echo-files.viewers", { kept: { space: "s", tab: "t2", preview: false } });
  const v = await view(env);
  const el = v.render();
  assert.ok(subdued(el, "t1"), "the original live preview is subdued color");
  assert.equal(findById(el, "tab-title-t2").styles.italic, undefined, "a stale original entry must not mark the clone's kept tab as preview");
  assert.equal(findById(el, "tab-title-t3").styles.italic, undefined, "the terminal stays non-preview");

  const before = JSON.stringify(env.store.get("better-files.viewers"));
  env.store.set("echo-files.viewers", { kept: { space: "s", tab: "t2", preview: true } });
  const next = v.render();
  assert.ok(subdued(next, "t1"), "the original preview stays subdued color");
  assert.ok(subdued(next, "t2"), "the clone registry's preview marks its own tab");
  assert.deepEqual(findById(next, "tab-title-t2").styles.italic, []);
  assert.equal(JSON.stringify(env.store.get("better-files.viewers")), before, "the original registry is never written");
});

test("the close glyph opens this mod's confirm prompt for the clicked tab", async () => {
  const env = world({ tabs: [{ id: "t1", name: "a.md", active: false }, { id: "t9", name: "other", active: true }], panes: [filePane] });
  const v = await view(env);
  const el = v.render();
  assert.ok(findById(el, "tab-t1").handlers.on_mouse_down);
  assert.ok(findById(el, "tab-t1").handlers.on_mouse_up);
  findById(el, "close-t1").handlers.on_click({}, env.cx);
  const spec = env.overlays.at(-1);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "mod.json"), "utf8")).overlay;
  assert.equal(spec.mod, "echo-tabs", "the prompt is an overlay copy of this mod");
  assert.equal(spec.kind, manifest.kind);
  assert.equal(spec.modal, manifest.modal);
  assert.equal(spec.frame, manifest.frame);
  assert.equal(spec.width, 420);
  assert.equal(manifest.height, undefined, "the dialog measures its content");
  assert.equal(spec.height, manifest.height);
  assert.deepEqual(spec.props, { role: "confirm-close", spaceId: "s", tabId: "t1" }, "pinned to the clicked background tab, not the active one");
  assert.equal("confirmed" in spec.props, false, "no bypass flag — core's last-tab protection applies");
  assert.equal(env.ran.length, 0, "the click itself selects, closes and runs nothing");
  // The overlay copy renders the prompt frozen on the clicked tab's name.
  const dlg = await prompt(env, { ...spec.props, overlay: spec.id });
  const dEl = dlg.render();
  assert.equal(findById(dEl, "tab-close-dialog").styles.role[0], "alert_dialog");
  const text = strings(dEl);
  assert.ok(text.includes("This tab will close."));
  assert.ok(text.includes("Close “a.md”?"), "the dialog shows the clicked tab's displayed name");
  assert.equal(findById(dEl, "tab-close-confirm").styles.disabled, undefined, "Close is enabled for a live target");
  // The buttons only display their labels. The dialog root owns the keyboard.
  const cancel = findById(dEl, "tab-close-cancel"), confirm = findById(dEl, "tab-close-confirm");
  assert.equal(strings(cancel), "Cancel");
  assert.equal(strings(confirm), "Close Tab");
  assert.deepEqual(confirm.styles.text_color, ["#ffffff"]);
  assert.deepEqual(cancel.styles.accessibility_label, ["Cancel"]);
  assert.deepEqual(confirm.styles.accessibility_label, ["Close Tab"]);
  assert.equal(dEl.styles.track_focus[0].focused, true, "the dialog root holds the focus");
  // Focus moving while the dialog is up cannot redirect the close; it runs once.
  env.spaces[0].tabs[0].active = true;
  env.spaces[0].tabs[1].active = false;
  findById(dEl, "tab-close-confirm").handlers.on_click({}, env.cx);
  findById(dEl, "tab-close-confirm").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "confirm closes the clicked tab exactly once");
  assert.ok(env.closedOverlays.includes(spec.id));

});

test("close copy follows the target tab's live Browser, mod and terminal panes", async () => {
  const browser = { tab: "a", pane: "browser", mod: "echo-browser" };
  const terminal = { tab: "a", pane: "shell", terminal: "t1" };
  const env = world({ tabs: dragTabs(), panes: [browser, { ...terminal, tab: "b" }] });
  const dlg = await prompt(env, { overlay: "close" });
  const text = () => strings(dlg.render());
  const warning = "Its terminals and running programs will end.";
  const saved = "Your open pages stay saved in the Browser inspector.";
  assert.ok(text().includes(saved));
  assert.ok(!text().includes(warning));
  env.panes.push({ ...browser, pane: "second" });
  assert.ok(text().includes(saved));
  env.panes.push(terminal);
  assert.ok(text().includes(warning));
  env.panes = [terminal];
  assert.ok(text().includes(warning));
  env.panes = [];
  assert.ok(text().includes(warning), "an unknown pane list cannot rule out terminals");

  env.spaces[0].tabs = [env.spaces[0].tabs[0]];
  env.panes = [browser];
  assert.ok(text().includes("Closing its last tab (“First”) will also close this space."));
  assert.ok(!text().includes(warning) && !text().includes(saved));
  env.panes = [terminal];
  assert.ok(text().includes("Closing its last tab (“First”) will also close this space. " + warning));
});

test("a proven preview tab closes directly from the glyph — no prompt", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "a.md", active: false }, { id: "t9", name: "other", active: true }],
    panes: [filePane],
    viewers: { v: { space: "s", tab: "t1", preview: true } },
  });
  const v = await view(env);
  // The clicked tab is inactive; the exact id still decides what closes.
  findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "the disposable tab closes at once, no bypass flag");
  assert.equal(env.overlays.length, 0, "no prompt for a proven preview");
});

test("the glyph only skips the prompt when the preview is provable", async () => {
  const cases = [
    ["kept", { viewers: { v: { space: "s", tab: "t1", preview: false } } }],
    ["a registry miss", { viewers: {} }],
    ["a mismatched space", { viewers: { v: { space: "other", tab: "t1", preview: true } } }],
    ["duplicate records", { viewers: { a: { space: "s", tab: "t1", preview: true }, b: { space: "s", tab: "t1", preview: true } } }],
    ["a terminal split", { panes: [filePane, { pane: "p2", tab: "t1", terminal: "term" }], viewers: { v: { space: "s", tab: "t1", preview: true } } }],
    ["a second file pane", { panes: [filePane, { pane: "p2", tab: "t1", mod: "better-files" }], viewers: { v: { space: "s", tab: "t1", preview: true } } }],
    ["a pure terminal tab", { panes: [{ pane: "p1", tab: "t1", terminal: "term" }], viewers: {} }],
  ];
  for (const [why, extra] of cases) {
    const env = world({ tabs: [fileTab, { id: "other", name: "Other" }], panes: [filePane], viewers: {}, ...extra });
    const v = await view(env);
    findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
    assert.equal(env.ran.length, 0, `${why}: no direct close`);
    const spec = env.overlays.at(-1);
    assert.equal(spec?.props?.role, "confirm-close", `${why}: the prompt still opens`);
    assert.deepEqual([spec?.props?.spaceId, spec?.props?.tabId], ["s", "t1"], why);
  }
});

test("a preview flag flipped after render still asks — the check is live", async () => {
  const env = world({
    tabs: [fileTab, { id: "other", name: "Other" }], panes: [filePane],
    viewers: { v: { space: "s", tab: "t1", preview: true } },
  });
  const v = await view(env);
  v.render(); // paints subdued color from the live registry
  // A double-click "keeps" the file; the registry flips after the frame.
  env.store.set("better-files.viewers", { v: { space: "s", tab: "t1", preview: false } });
  findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
  assert.equal(env.ran.length, 0, "a kept tab never bypasses the prompt");
  assert.equal(env.overlays.at(-1)?.props?.role, "confirm-close");
});

test("closing a pane only bypasses confirmation for a proven split or disposable preview", async () => {
  const tab = { id: "t1", active: true, panes: 1 };
  const env = world({ tabs: [tab], panes: [{ pane: "p1", tab: "t1", terminal: "t" }] });
  env.store.set("layout", "echo");
  env.focused = { tab: "t1", pane: "p1" };
  await view(env);
  for (const command of ["request-close-pane", "request-close-pane:p1"]) {
    await sendCommand(env, command);
    assert.deepEqual({ ...env.overlays.pop().props }, { role: "confirm-close", spaceId: "s", tabId: "t1" });
  }
  env.panes.push({ pane: "p2", tab: "t1", zoomed: true });
  await sendCommand(env, "request-close-pane:p2");
  assert.equal(env.ran.length, 0, "a stale pane count cannot authorize a close");
  tab.panes = 2;
  await sendCommand(env, "request-close-pane:p2");
  await sendCommand(env, "request-close-pane");
  assert.deepEqual(env.ran.splice(0), [["pane.close", { pane: "p2" }], ["pane.close", { pane: "p1" }]]);
  env.panes = [filePane];
  tab.panes = 1;
  env.store.set("better-files.viewers", { v: { space: "s", tab: "t1", preview: true } });
  await sendCommand(env, "request-close-pane:p2");
  assert.equal(env.overlays.length, 0, "a stale click cannot close the replacement pane");
  await sendCommand(env, "request-close-pane");
  assert.equal(env.overlays.pop().props.tabId, "t1", "last preview still protects the space");
  env.spaces[0].tabs.push({ id: "other" });
  await sendCommand(env, "request-close-pane");
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]]);
});

test("the request-close command drives the same disposable-tab check", async () => {
  const env = world({
    tabs: [fileTab, { id: "other", name: "Other" }], panes: [filePane],
    viewers: { v: { space: "s", tab: "t1", preview: true } },
  });
  env.store.set("layout", "echo");
  const v = await view(env);
  await settle();
  assert.equal(env.commandWaiters.length, 1, "the strip listens for its command");
  env.commandWaiters.shift()("request-close");
  await settle();
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "the active preview tab closes directly");
  assert.equal(env.overlays.length, 0, "no prompt, no overlay");
  assert.equal(env.commandWaiters.length, 1, "the loop re-arms after each command");
  // A kept active tab takes the toggleable prompt path instead of closing.
  env.store.set("better-files.viewers", { v: { space: "s", tab: "t1", preview: false } });
  env.ran.length = 0;
  await sendCommand(env, "request-close");
  assert.deepEqual(env.ran, [["mod.open", { name: "echo-tabs" }]],
    "a non-preview target gets the prompt toggle, never a close");
});

test("remembered Changes and Git inspectors migrate to Source Control", async () => {
  const key = "echo-tabs.inspectors";
  const legacy = JSON.stringify({ s: "changes", other: { view: "git", open: false }, third: "files", fourth: null });
  const storage = new Map([[key, legacy]]);
  const env = world({ tabs: [{ id: "t1", name: "Terminal", active: true }], storage });
  const v = await view(env);
  const records = () => JSON.parse(JSON.stringify(env.store.get("echo.inspector-records")));
  assert.equal(storage.get(key), legacy);
  assert.deepEqual(records(), {
    s: { view: "source-control" }, other: { view: "source-control", open: false }, third: { view: "files" }, fourth: { open: false },
  });
  v.syncInspector(env.spaces[0], { hidden: false, active: "files" });
  assert.deepEqual(env.ran, [
    ["layout.select", { stack: "inspector", child: "source-control" }],
  ]);
  v.syncInspector(env.spaces[0], { hidden: false, active: "source-control" });
  v.syncInspector(env.spaces[0], { hidden: true, active: "source-control" });
  v.syncInspector({ id: "third" }, { hidden: true, active: "source-control" });
  assert.equal(env.ran.length, 1, "selection would reveal the hidden stack");
  assert.deepEqual(records().third, { open: false, view: "files" });
  v.syncInspector({ id: "third" }, { hidden: false, active: "source-control" });
  assert.equal(env.ran.length, 1, "an explicit reopen chooses its own view");
  assert.deepEqual(records().third, { open: true, view: "source-control" });
  v.syncInspector(env.spaces[0], { hidden: false, active: "source-control" });
  env.store.set("layout", "echo");
  assert.deepEqual(env.ran.at(-1), ["echo-chrome.finish-panel", undefined]);
  env.inspector.schedulePanelFinish(env.cx);
  env.timers.at(-1)(env.cx);
  assert.deepEqual(env.ran.at(-1), ["layout.hide", { id: "inspector" }]);
  assert.deepEqual(records().s, { open: false, view: "source-control" });
});

test("routed navigation prepares a different view and visibility before selecting the tab", async () => {
  const node = { id: "inspector", hidden: true, active: "source-control" };
  const env = world({ layout: { children: [{ id: "work", children: [node] }] }, tabs: [] });
  env.store.set("layout", "echo");
  const key = "echo.inspector-records";
  const outgoing = { open: false, view: "source-control" };
  env.store.set(key, { s: outgoing, other: { open: true, view: "files" } });
  const target = { id: "other", tabs: [{ id: "t2" }] };
  env.spaces.push(target);
  const v = await view(env);
  v.syncInspector(env.spaces[0], node);
  env.inspector.runWithInspector("tab.select", { id: "t2" });
  assert.deepEqual(env.ran, [
    ["layout.select", { stack: "inspector", child: "files" }],
    ["layout.show", { id: "inspector" }],
    ["tab.select", { id: "t2" }],
  ]);
  v.syncInspector(env.spaces[0], { hidden: false, active: "files" });
  assert.deepEqual(env.store.get(key).s, outgoing, "a staged panel cannot overwrite the outgoing record");
  v.syncInspector(target, { hidden: false, active: "files" });
  assert.equal(env.store.get("echo.inspector-switch"), null);
  env.spaces[0].active = false;
  target.active = true;
  env.inspector.selectWithInspector("s");
  assert.deepEqual(env.ran.slice(3), [["space.select", { id: "s" }]], "the live stack is already hidden");
  env.spaces[0].active = true;
  target.active = false;
  node.active = "files";
  env.inspector.showInspector(null);
  assert.deepEqual(env.store.get(key).s, outgoing, "hiding a hidden panel preserves its remembered view");
});

test("reopening cancels the pending hide and a five-toggle burst hides only once", async () => {
  const node = { id: "inspector", hidden: false, active: "files" };
  const env = world({ layout: { children: [node] }, tabs: [{ id: "t1", active: true }],
    panes: [{ tab: "t1", pane: "p1", terminal: "term" }] });
  env.store.set("layout", "echo");
  await view(env);
  const { showInspector, schedulePanelFinish } = env.inspector;
  let task;
  for (const requested of [null, "files", null, "files", null]) {
    showInspector(requested);
    task = schedulePanelFinish(env.cx, task);
  }
  assert.ok(env.ran.some(([cmd, args]) => cmd === "pane.focus" && args.pane === "p1"));
  assert.ok(!env.ran.some(([cmd]) => cmd === "layout.hide"));
  for (const cb of env.timers) cb(env.cx);
  assert.deepEqual(env.ran.filter(([cmd]) => cmd === "layout.hide"), [["layout.hide", { id: "inspector" }]]);
});

test("returning to a space cannot replay its previous inspector view fade", async () => {
  const env = world({ tabs: [] });
  env.spaces.push({ id: "destination", active: false, tabs: [] });
  await view(env);
  const { InspectorSurface, palette } = env.inspector;
  env.store.set("echo.inspector-motion", {
    kind: "reveal", space: "destination", view: "files", serial: 4, at: Date.now(), seed: true,
  });
  const panel = new InspectorSurface();
  panel.render(makeElement("div").child("Outgoing"), "files", palette());
  env.spaces[0].active = false;
  env.spaces[1].active = true;
  const incoming = panel.render(makeElement("div").child("Destination"), "files", palette());
  assert.equal(findById(incoming, "hig-inspector-content").styles.opacity[0], 1);
  assert.equal(findById(incoming, "inspector-motion-4"), null);
  assert.match(strings(incoming), /Destination/);
});

test("the overflowing tab viewport mounts its scrollbar only until pointer exit", async () => {
  const env = world({ tabs: [{ id: "t1", name: "Terminal", active: true }, { id: "t2", name: "Other" }] });
  const v = await view(env);
  const wrap = () => findById(v.render(), "hig-tab-strip");
  const resize = width => findById(wrap(), "tab-scroll").handlers.on_size_change({ width }, env.cx);
  let notified = 0;
  env.cx.notify = () => notified++;
  resize(500);
  const hover = value => findById(wrap(), "tab-viewport").handlers.on_hover(value, env.cx);
  hover(true);
  resize(500);
  assert.equal(notified, 1, "hover-in and a repeated size report do not repaint");
  assert.equal(findById(wrap(), "scrollbar-tab-scroll"), null);
  resize(112);
  const scrollbar = findById(wrap(), "scrollbar-tab-scroll");
  assert.deepEqual(scrollbar.styles.left, [1]);
  assert.deepEqual(scrollbar.styles.right, [0]);
  assert.deepEqual(scrollbar.styles.bottom, [0]);
  assert.deepEqual(scrollbar.styles.h, [8]);
  assert.deepEqual(scrollbar.styles.viewport_from_layout, []);
  assert.deepEqual(scrollbar.styles.mode, ["always"]);
  hover(true);
  hover(false);
  hover(false);
  assert.equal(notified, 3);
  assert.equal(findById(wrap(), "scrollbar-tab-scroll"), null);
  assert.ok(findById(wrap(), "tab-scroll"));
});

test("render remembers the current view in the inspector-body stack", async () => {
  const inspector = { id: "inspector", type: "column", hidden: false, children: [
    { id: "inspector-tabs", type: "block" },
    { id: "inspector-body", type: "stack", active: "source-control", children: [
      { id: "files", type: "block" }, { id: "source-control", type: "block" },
    ] },
  ] };
  const env = world({ tabs: [fileTab], layout: { id: "root", children: [
    { id: "shell", children: [{ id: "work-body", children: [inspector] }] },
  ] } });
  env.store.set("layout", "echo");
  const v = await view(env);
  v.render();
  const records = env.store.get("echo.inspector-records");
  assert.deepEqual({ ...records.s }, { open: true, view: "source-control" });
});

test("equal widths give way to compact icons and an active title", async () => {
  const tabs = [...Array(25)].map((_, i) => ({ id: `t${i}`, name: `Long tab ${i}`, active: i === 0 }));
  const env = world({ tabs: tabs.slice(0, 2) });
  const v = await view(env);
  const snap = () => v.render();
  const resize = width => findById(snap(), "tab-scroll").handlers.on_size_change({ width }, env.cx);
  const tab = id => findById(snap(), `tab-${id}`);
  const tabWidth = id => tab(id).styles.w[0];

  resize(790);
  assert.equal(tabWidth("t0"), 200);
  env.spaces[0].tabs = tabs.slice(0, 6);
  const changed = snap(), pill = findById(changed, "tab-selection");
  assert.equal(pill.styles.w[0], (790 - 5 * 4) / 6);
  for (const property of ["left", "width"]) assert.equal(pill.styles["transition:" + property][1].duration, 0);
  assert.equal(tabWidth("t0"), (790 - 5 * 4) / 6);
  env.spaces[0].tabs = tabs.slice(0, 12);
  assert.equal(tabWidth("t0"), 160);
  assert.equal(tabWidth("t1"), 36);
  assert.equal(tab("t1").styles.tooltip[0], "Long tab 1");
  assert.equal(findById(tab("t1"), "tab-title-t1"), null);
  assert.equal(findById(tab("t1"), "close-t1"), null);
  tab("t1").handlers.on_hover(true, env.cx);
  assert.ok(findById(tab("t1"), "close-t1"));
  assert.ok(findById(tab("t0"), "tab-title-t0"));
  env.spaces[0].tabs = tabs;
  assert.equal(tabWidth("t0"), 160);
  assert.equal(tabWidth("t24"), 36);
});

test("closing a tab freezes the surviving widths until the pointer leaves", async () => {
  const tabs = [...Array(6)].map((_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 0 }));
  const env = world({ tabs });
  const v = await view(env);
  const snap = () => v.render();
  const wrap = () => findById(snap(), "hig-tab-strip");
  findById(wrap(), "tab-scroll").handlers.on_size_change({ width: 770 }, env.cx);
  wrap().handlers.on_hover(true, env.cx);
  const tab = id => findById(wrap(), `tab-${id}`);
  const before = tab("t1").styles.w[0];
  env.spaces[0].tabs = tabs.filter(tab => tab.id !== "t2");
  assert.equal(tab("t1").styles.w[0], before);
  assert.equal(tab("t1").styles["transition:width"][1].duration, 0);
  wrap().handlers.on_hover(false, env.cx);
  assert.equal(tab("t1").styles.w[0], (770 - 16) / 5);
  assert.equal(tab("t1").styles["spring:width"][1].response, 240);
  env.store.set("echo.system", { reduceMotion: true });
  assert.equal(tab("t1").styles["transition:width"][1].duration, 0);
});

test("a Source Control diff tab with a published head closes directly", async () => {
  const diffPane = { pane: "pc", tab: "t1", mod: "echo-git" };
  for (const active of [true, false]) {
    const env = world({
      tabs: [{ id: "t1", name: "app.js", active }, { id: "t9", name: "other", active: !active }],
      panes: [diffPane],
    });
    env.store.set("echo-git.diff-tabs", {
      s: { source: {}, selection: { path: "src/app.js" }, pending: null, tab: "t1", pane: "pc" },
    });
    env.store.set("echo.pane-heads", { pc: { title: "app.js", add: 3, del: 1 } });
    const v = await view(env);
    findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
    assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], `diff tab closes directly (active=${active})`);
    assert.equal(env.overlays.length, 0);
  }
});

test("a stock Better Changes diff tab still inside its open window closes before the head lands", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "app.js", active: true }, { id: "other", name: "Other" }],
    panes: [{ pane: "pc", tab: "t1", mod: "better-changes" }],
  });
  env.store.set("better-changes.diff-tabs", {
    s: { source: {}, selection: { path: "src/app.js" }, pending: Date.now(), before: [] },
  });
  const v = await view(env);
  findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "the fresh open is proven by its pending record");
  assert.equal(env.overlays.length, 0);
});

test("the stock better-changes clone gets the same direct close", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "app.js", active: true }, { id: "other", name: "Other" }],
    panes: [{ pane: "pc", tab: "t1", mod: "better-changes" }],
  });
  env.store.set("better-changes.diff-tabs", {
    s: { source: {}, selection: { path: "src/app.js" }, pending: null, tab: "t1", pane: "pc" },
  });
  env.store.set("pane-heads", { pc: { title: "app.js", add: 0, del: 0 } });
  const v = await view(env);
  findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]]);
  assert.equal(env.overlays.length, 0);
});

test("request-close closes an active diff tab through the command too", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "app.js", active: true }, { id: "other", name: "Other" }],
    panes: [{ pane: "pc", tab: "t1", mod: "echo-git" }],
  });
  env.store.set("layout", "echo");
  env.store.set("echo-git.diff-tabs", {
    s: { source: {}, selection: { path: "src/app.js" }, pending: null, tab: "t1", pane: "pc" },
  });
  env.store.set("echo.pane-heads", { pc: { title: "app.js", add: 1, del: 2 } });
  const v = await view(env);
  await settle();
  await sendCommand(env, "request-close");
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]]);
  assert.equal(env.overlays.length, 0);
});

test("ambiguous or unproven diff tabs still get the prompt", async () => {
  const registry = { s: { source: {}, selection: { path: "src/app.js" }, pending: null, tab: "t1", pane: "pc" } };
  const diffPane = { pane: "pc", tab: "t1", mod: "echo-git" };
  const cases = [
    ["no registry entry", { diff: {} }],
    ["an empty selection path", { diff: { s: { source: {}, selection: {} } } }],
    ["a stale pending open without a head", { diff: { s: { source: {}, selection: { path: "src/app.js" }, pending: Date.now() - 4000, before: [] } } }],
    ["a fresh pending open with a different name", { diff: { s: { source: {}, selection: { path: "src/other.js" }, pending: Date.now(), before: [] } } }],
    ["the other clone's registry", { diff: {}, otherRegistry: { s: { source: {}, selection: { path: "src/app.js" }, pending: null, tab: "t1", pane: "pc" } }, heads: { pc: { add: 1, del: 1 } } }],
    ["a Graph pane unrelated to a bound diff", { diff: { s: { ...registry.s, tab: "t9", pane: "pc2" } }, heads: { pc: { add: 1, del: 1 } }, panes: [diffPane, { pane: "pc2", tab: "t9", mod: "echo-git" }] }],
    ["an unbound Source Control open with matching name", { diff: { s: { source: {}, selection: { path: "src/app.js" }, pending: Date.now(), before: [] } } }],
    ["a Graph tab that existed before a pending open", { diff: { s: { source: {}, selection: { path: "src/app.js" }, pending: Date.now(), before: ["t1"] } } }],
    ["a reported extra pane", { diff: registry, heads: { pc: { add: 1, del: 1 } }, tabPanes: 2 }],
    ["a terminal split", { diff: registry, heads: { pc: { add: 1, del: 1 } }, panes: [diffPane, { pane: "pt", tab: "t1", terminal: "term" }] }],
  ];
  for (const [why, opts] of cases) {
    const env = world({
      tabs: [{ id: "t1", name: "app.js", active: true, ...(opts.tabPanes ? { panes: opts.tabPanes } : {}) }, { id: "t9", name: "other", active: false }],
      panes: opts.panes ?? [diffPane],
    });
    env.store.set("echo-git.diff-tabs", opts.diff ?? registry);
    env.store.set("better-changes.diff-tabs", opts.otherRegistry ?? {});
    if (opts.heads) env.store.set("echo.pane-heads", opts.heads);
    const v = await view(env);
    findById(v.render(), "close-t1").handlers.on_click({}, env.cx);
    assert.equal(env.ran.length, 0, `${why}: no direct close`);
    assert.equal(env.overlays.at(-1)?.props?.role, "confirm-close", `${why}: the prompt still opens`);
  }
});

test("request-close stays inert outside liquid-glass, mid-drag or for unknown commands", async () => {
  const env = world({
    tabs: [fileTab, { id: "other", name: "Other" }], panes: [filePane],
    viewers: { v: { space: "s", tab: "t1", preview: true } },
  });
  const v = await view(env);
  await settle();
  await sendCommand(env, "request-close"); // no layout entry in shared state
  assert.equal(env.ran.length, 0, "another layout's key never reaches the close");
  await sendCommand(env, "something-else");
  assert.equal(env.ran.length, 0, "unknown commands are ignored");
  env.store.set("layout", "echo");
  v.capture = {};
  await sendCommand(env, "request-close");
  assert.equal(env.ran.length, 0, "a mid-drag strip does not close anything");
  v.capture = null;
  await sendCommand(env, "request-close");
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "released capture resumes dispatch");
  env.ran.length = 0;
  v.requestClose("s", "gone");
  assert.equal(env.ran.length, 0, "a vanished target is a no-op");
  assert.equal(env.overlays.length, 0, "and opens no prompt");
});

test("the prompt overlay copy never consumes strip commands", async () => {
  const env = world({ tabs: [fileTab], panes: [filePane], viewers: { v: { space: "s", tab: "t1", preview: true } } });
  await prompt(env, { overlay: "overlay-1", role: "confirm-close", spaceId: "s", tabId: "t1" });
  await settle();
  assert.equal(env.spawns.length, 0, "the prompt copy spawns no command loop");
  assert.equal(env.commandWaiters.length, 0);
});

test("the Cmd+W prompt asks about the active tab and dismisses without a command", async () => {
  const env = world({
    tabs: [{ id: "a", name: "tb1", active: true, named: false }, { id: "b", name: "b.md", active: false }],
    panes: [
      { pane: "p1", tab: "a", focused: true, program: { agent: true, name: "devin", key: "devin" }, title: "✦ devin: Review notebook" },
      { pane: "p2", tab: "b", mod: "better-files" },
    ],
  });
  // mod.open passes no role: the prompt follows the active tab of the active space.
  const dlg = await prompt(env, { overlay: "ov-1" });
  const dEl = dlg.render();
  const text = strings(dEl);
  assert.ok(text.includes("Its terminals and running programs will end."));
  assert.ok(text.includes("Close “Review notebook”?"), "the prompt uses the same agent title presentation");
  assert.deepEqual(findById(dEl, "tab-close-confirm").styles.tab_index, [0]);
  assert.deepEqual(findById(dEl, "tab-close-cancel").styles.tab_index, [1]);
  assert.equal(env.ran.length, 0, "opening the dialog runs nothing");
  // Escape cancels; a toggled-off (closed) copy runs nothing either.
  dEl.handlers.on_key_down({ keystroke: "cmd-." }, env.cx);
  assert.deepEqual(env.closedOverlays, ["ov-1"]);
  assert.deepEqual(env.ran, [["pane.focus", { pane: "p1" }]]);
  const dlg2 = await prompt(env, { overlay: "ov-2" });
  dlg2.close();
  assert.deepEqual(env.ran, [["pane.focus", { pane: "p1" }], ["pane.focus", { pane: "p1" }]], "closing the prompt restores focus and never closes the tab");
  // A fresh copy confirmed targets the active tab — once, with no bypass flag.
  const dlg3 = await prompt(env, { overlay: "ov-3" });
  const dEl3 = dlg3.render();
  findById(dEl3, "tab-close-cancel").handlers.on_click({}, env.cx);
  assert.ok(env.closedOverlays.includes("ov-3"));
  assert.deepEqual(env.ran, [["pane.focus", { pane: "p1" }], ["pane.focus", { pane: "p1" }], ["pane.focus", { pane: "p1" }]], "Cancel leaves the tab open and restores focus");
  const dlg4 = await prompt(env, { overlay: "ov-4" });
  findById(dlg4.render(), "tab-close-confirm").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran.at(-1), ["tab.close", { id: "a" }], "confirm closes the active tab of the active space");
  // A plain Enter on the dialog root is the same confirmation, once.
  const dlg5 = await prompt(env, { overlay: "ov-5" });
  dlg5.render().handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.equal(env.ran.filter(([n]) => n === "tab.close").length, 2, "the Cmd+W path confirms on Enter too");
  assert.deepEqual(env.ran.at(-1), ["tab.close", { id: "a" }]);
});

test("the close prompt fails closed on a missing, malformed or unknown target", async () => {
  const env = world({ tabs: [{ id: "a", name: "First", active: true }] });
  for (const props of [
    { overlay: "x1", role: "confirm-close", spaceId: "s", tabId: "gone" },
    { overlay: "x2", role: "confirm-close", spaceId: "missing", tabId: "a" },
    { overlay: "x3", role: "confirm-close", spaceId: "s", tabId: 7 },
    { overlay: "x4", role: "unknown-role" }, // never falls back to the active tab
  ]) {
    const dlg = await prompt(env, props);
    const dEl = dlg.render();
    assert.ok(strings(dEl).includes("This tab is no longer open."), props.overlay);
    const close = findById(dEl, "tab-close-confirm");
    assert.deepEqual(close.styles.disabled, [true], `Close is disabled for ${props.overlay}`);
    assert.equal(close.styles.tab_index, undefined);
    assert.deepEqual(close.styles.tab_stop, [false]);
    for (const style of ["cursor_pointer", "hover", "active", "focus"]) assert.equal(close.styles[style], undefined);
    assert.equal(close.handlers.on_click, undefined);
    assert.equal(close.handlers.on_key_down, undefined);
    assert.doesNotMatch(strings(dEl), /Esc or ⌘/);
    assert.deepEqual(findById(dEl, "tab-close-cancel").styles.tab_index, [0]);
    findById(dEl, "tab-close-cancel").handlers.on_click({}, env.cx);
    assert.ok(env.closedOverlays.includes(props.overlay), "Cancel always dismisses");
  }
  assert.equal(env.ran.length, 0);
});

test("a target that disappears while the dialog is up closes nothing", async () => {
  const env = world({ tabs: [{ id: "a", name: "First", active: true }, { id: "b", name: "Second", active: false }] });
  const dlg = await prompt(env, { overlay: "ov-g", role: "confirm-close", spaceId: "s", tabId: "b" });
  const dEl = dlg.render();
  assert.ok(strings(dEl).includes("Close “Second”?"), "the frozen name is still shown");
  const confirmHandler = findById(dEl, "tab-close-confirm").handlers.on_click;
  env.spaces[0].tabs = env.spaces[0].tabs.filter(t => t.id !== "b");
  const stale = dlg.render();
  assert.ok(strings(stale).includes("This tab is no longer open."), "a re-render reflects the vanished target");
  assert.deepEqual(findById(stale, "tab-close-confirm").styles.disabled, [true], "Close is disabled for a vanished target");
  stale.handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.equal(env.closedOverlays.length, 0, "a guarded Enter cannot even dismiss");
  confirmHandler({}, env.cx); // even the originally captured handler stays inert
  assert.equal(env.ran.length, 0, "no close lands on a shifted or absent tab");
  assert.ok(env.closedOverlays.includes("ov-g"));
});

test("plain Enter on the dialog root confirms; held, repeated or modified Enter does not", async () => {
  const env = world({ tabs: [{ id: "t1", name: "a.md", active: false }, { id: "t9", name: "other", active: true }], panes: [filePane] });
  const dlg = await prompt(env, { overlay: "ov-e", role: "confirm-close", spaceId: "s", tabId: "t1" });
  const dEl = dlg.render();
  // Key repeats and modifier chords are not confirmations.
  dEl.handlers.on_key_down({ keystroke: "enter", is_held: true }, env.cx);
  dEl.handlers.on_key_down({ keystroke: "cmd-enter" }, env.cx);
  dEl.handlers.on_key_down({ keystroke: "shift-enter" }, env.cx);
  assert.equal(env.ran.length, 0, "held or modified Enter is inert");
  assert.equal(env.closedOverlays.length, 0);
  // Focus moving while the dialog is up cannot redirect a plain Enter.
  env.spaces[0].tabs[0].active = true;
  env.spaces[0].tabs[1].active = false;
  dEl.handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1" }]], "plain Enter closes the frozen target once");
  dEl.handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.equal(env.ran.length, 1, "a second Enter is inert — the dialog is finished");
});

const DRAG_KEY = "echo-tabs.drag";
const dragTabs = () => [
  { id: "a", name: "First", active: true },
  { id: "b", name: "Second", active: false },
  { id: "c", name: "Third", active: false },
];
const widths = { a: 100, b: 140, c: 80 };
const starts = { a: 0, b: 104, c: 248 };

async function dragWorld(zoom = 1) {
  const env = world({ tabs: dragTabs() });
  env.zoom = zoom;
  const v = await view(env);
  const el = v.render();
  for (const id of ["a", "b", "c"])
    findById(el, `tab-${id}`).handlers.on_size_change({ width: widths[id] * zoom, height: 34 * zoom }, env.cx);
  return { env, v };
}

// The source opens a real second copy of the mod as the capture layer; the
// harness instantiates it from the emitted overlay spec, same VM and stubs.
function openLayer(h) {
  const spec = h.env.overlays.at(-1);
  h.env.props = { ...spec.props, overlay: spec.id };
  const layer = new h.v.constructor();
  layer.init(undefined, h.env.cx);
  h.env.props = {};
  h.env.layers.set(spec.id, layer);
  h.layer = layer;
  h.overlayId = spec.id;
}

function tick(h) {
  for (const poller of h.env.pollers) if (!poller.cancelled) poller.cb(h.env.cx);
}

function down(h, id, { origin = 200, grab = 20, grabY = 10, count = 1, layer = true,
  capture = true, viewportWidth = 500 } = {}) {
  const z = h.env.zoom;
  findById(h.v.render(), `tab-${id}`).handlers.on_mouse_down({
    click_count: count,
    position: { x: (origin + starts[id] + grab) * z, y: (60 + grabY) * z },
    local_position: { x: grab * z, y: grabY * z },
    bounds: { x: (origin + starts[id]) * z, y: 60 * z, width: widths[id] * z, height: 34 * z },
  }, h.env.cx);
  if (count < 2 && capture) {
    // The press bubbles to the viewport, whose own bounds start the capture.
    findById(h.v.render(), "tab-viewport").handlers.on_mouse_down({
      position: { x: (origin + starts[id] + grab) * z, y: (60 + grabY) * z },
      local_position: { x: (starts[id] + grab) * z, y: (60 + grabY - 57) * z },
      bounds: { x: 200 * z, y: 57 * z, width: viewportWidth * z, height: 40 * z },
    }, h.env.cx);
    if (layer) openLayer(h);
  }
}

function move(h, x, { y = 70, viewportX = 200 } = {}) {
  const z = h.env.zoom;
  h.last = { x: viewportX + x, y };
  findById(h.layer.render(), "tab-drag-capture").handlers.on_mouse_move({
    position: { x: h.last.x * z, y: y * z },
    local_position: { x: h.last.x * z, y: y * z },
    bounds: { x: 0, y: 0, width: 1000 * z, height: 700 * z },
  }, h.env.cx);
  tick(h);
}

function release(h, { x, y } = {}) {
  const z = h.env.zoom;
  const point = { x: x ?? h.last.x, y: y ?? h.last.y };
  const root = findById(h.layer.render(), "tab-drag-capture");
  root.handlers.on_mouse_up({
    position: { x: point.x * z, y: point.y * z },
    local_position: { x: point.x * z, y: point.y * z },
    bounds: { x: 0, y: 0, width: 1000 * z, height: 700 * z },
  }, h.env.cx);
  tick(h);
}
const moves = h => h.env.ran.filter(([name]) => name === "tab.move");

test("a click stays a click below the drag threshold", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 23);
  assert.equal(findById(h.v.render(), "tab-drop-indicator"), null);
  assert.equal(findById(h.layer.render(), "tab-captured-ghost"), null);
  release(h); // inside the source pill bounds: treated as a click
  assert.equal(moves(h).length, 0);
  assert.equal(JSON.stringify(h.env.ran.at(-1)), '["tab.select",{"id":"a"}]');
  assert.equal(h.env.store.get(DRAG_KEY), null);
});

test("scrolling browses the tab strip without switching tabs", async () => {
  const h = await dragWorld();
  const bar = findById(h.v.render(), "hig-tab-strip");
  const scroller = findById(bar, "tab-scroll");
  scroller.handlers.on_size_change({ width: 140, height: 40 }, h.env.cx);
  const reveals = h.v.scroll.items.length;
  assert.equal(h.v.scroll.items.at(-1), h.env.spaces[0].tabs.findIndex(tab => tab.active) + 1,
    "the reveal targets the actual tab after the leading indicator");
  const ranAt = h.env.ran.length;
  const bubble = { ...h.env.cx, stop_propagation() { assert.fail("idle wheel must not consume native scrolling"); } };
  for (const [x, y] of [[-22, 1], [18, -2], [0, 24], [0, -12], [8, 0]])
    bar.handlers.on_scroll_wheel({ delta: { x, y } }, bubble);
  assert.deepEqual(h.env.ran.slice(ranAt), [], "the wheel never runs tab.prev/next");
  assert.equal(h.v.scroll.items.length, reveals, "lateral pan stays the native scroller's");
  down(h, "b");
  move(h, 290);
  findById(h.layer.render(), "tab-drag-capture").handlers.on_scroll_wheel({ delta: { x: 12, y: 1 } }, h.env.cx);
  tick(h);
  assert.equal(h.v.pressed, null, "a wheel mid-drag still cancels the press");
  assert.equal(moves(h).length, 0);
  assert.ok(h.env.ran.slice(ranAt).every(([name, args]) => name === "tab.select" && args.id === "a"),
    "cancel may only restore the already-active tab");
});

test("dragging right previews shifting tabs and commits once on release", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  const el = h.v.render();
  const rail = findById(h.layer.render(), "tab-capture-rail");
  assert.deepEqual(Array.from(rail.childrenList, child => child.elementId),
    ["tab-captured-ghost", "tab-drop-indicator"]);
  assert.equal(findById(el, "drag-tab-a"), null, "the window layer draws the only ghost");
  assert.equal(findById(el, "tab-drop-indicator"), null);
  assert.equal(findById(el, "tab-a").styles.left[0], 228);
  assert.equal(findById(el, "tab-b").styles.left[0], -104);
  assert.equal(findById(el, "tab-c").styles.left[0], -104);
  assert.equal(moves(h).length, 0);
  assert.deepEqual(h.env.spaces[0].tabs.map(t => t.id), ["a", "b", "c"]);
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"a","index":3}]]');
  assert.ok(h.v.dropPreview);
  assert.equal(findById(h.v.render(), "tab-b").styles.left[0], -104);
  h.env.spaces[0].tabs = [h.env.spaces[0].tabs[1], h.env.spaces[0].tabs[2], h.env.spaces[0].tabs[0]];
  const acknowledged = h.v.render();
  assert.equal(h.v.dropPreview, null);
  assert.equal(findById(acknowledged, "tab-a").styles.left[0], 0);
  assert.equal(findById(acknowledged, "tab-a").styles["transition:left"][1].duration, 0);
});

test("dragging left works at non-default zoom", async () => {
  const h = await dragWorld(1.5);
  down(h, "c"); move(h, 10);
  const el = h.v.render();
  assert.equal(findById(el, "tab-c").styles.left[0], -248);
  assert.equal(findById(el, "tab-a").styles.left[0], 84);
  assert.equal(findById(el, "tab-b").styles.left[0], 84);
  const layer = h.layer.render();
  assert.equal(findById(layer, "tab-capture-rail").styles.top[0], 57);
  assert.equal(findById(layer, "tab-captured-ghost").styles.top[0], 6, "zoomed ghost still pinned to the rail");
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"c","index":1}]]');
});

test("a horizontally scrolled starting position still produces the right destination", async () => {
  const h = await dragWorld();
  // The first tab starts 80px before the viewport.
  down(h, "b", { origin: 120 }); move(h, 240);
  assert.equal(h.v.pressed.target, 2);
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"b","index":3}]]');
});

test("leaving the strip keeps a captured drag; Escape on the capture cancels", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  findById(h.v.render(), "tab-viewport").handlers.on_hover(false, h.env.cx);
  assert.ok(h.v.pressed, "underlay hover exit never ends a captured drag");
  assert.equal(h.v.pressed.target, 2);
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"a","index":3}]]');

  const h2 = await dragWorld();
  down(h2, "a"); move(h2, 300);
  assert.ok(h2.v.pressed.dragging, "the drag reached drag state before cancelling");
  findById(h2.layer.render(), "tab-drag-capture").handlers.on_key_down({ key: "escape" }, h2.env.cx);
  tick(h2);
  assert.equal(h2.v.pressed, null);
  assert.equal(moves(h2).length, 0);
  assert.equal(findById(h2.v.render(), "tab-drop-indicator"), null);
  assert.equal(h2.env.store.get(DRAG_KEY), null);
});

test("a changed tab list or space invalidates stale drag indices", async () => {
  for (const change of ["tabs", "space"]) {
    const h = await dragWorld();
    down(h, "a"); move(h, 300);
    assert.ok(h.v.pressed.dragging, "the drag reached drag state before invalidating");
    if (change === "tabs") h.env.spaces[0].tabs = h.env.spaces[0].tabs.filter(t => t.id !== "b");
    else h.env.spaces[0].id = "other-space";
    h.v.render();
    release(h);
    assert.equal(h.v.pressed, null);
    assert.equal(moves(h).length, 0);
  }
});

test("dropping over a close glyph cannot close the target tab", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  // The capture layer consumes the mouse-up; it can only drop, never close.
  release(h, { x: 508, y: 70 });
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"a","index":3}]]');
  assert.equal(h.env.ran.filter(([name]) => name === "tab.close").length, 0);
  // A bare click while the drop is still suppressed asks nothing and closes nothing.
  const before = h.env.overlays.length;
  const close = () => findById(h.v.render(), "close-c");
  close().handlers.on_click({}, h.env.cx);
  assert.equal(h.env.overlays.length, before, "no confirm dialog while suppressed");
  assert.equal(h.env.ran.filter(([name]) => name === "tab.close").length, 0);
  // A deliberate press and click asks once — the click never runs the close.
  close().handlers.on_mouse_down({}, h.env.cx);
  close().handlers.on_mouse_up({}, h.env.cx);
  close().handlers.on_click({}, h.env.cx);
  assert.equal(h.env.overlays.length, before + 1, "exactly one confirm dialog opens");
  const spec = h.env.overlays.at(-1);
  assert.equal(spec.mod, "echo-tabs");
  assert.equal(spec.kind, "dialog");
  assert.equal(spec.modal, true);
  assert.deepEqual(spec.props, { role: "confirm-close", spaceId: "s", tabId: "c" });
  assert.equal("confirmed" in spec.props, false);
  assert.equal(h.env.ran.filter(([name]) => name === "tab.close").length, 0, "asking is not closing");
});

test("double-click opens the Liquid Glass rename dialog without starting a drag", async () => {
  const h = await dragWorld();
  down(h, "b", { count: 2 });
  assert.equal(h.v.pressed, null);
  assert.equal(h.env.overlays.length, 1);
  assert.equal(h.env.overlays[0].mod, "echo-tabs");
  assert.equal(h.env.overlays[0].kind, "dialog");
  assert.equal(h.env.overlays[0].frame, "none");
  assert.equal(h.env.overlays[0].width, 484);
  assert.deepEqual(h.env.overlays[0].props, { role: "rename-tab", spaceId: "s", tabId: "b" });
  assert.equal(h.env.ran.length, 0);
});

test("empty-space double-click opens one terminal alongside the separate New Terminal button", async () => {
  const h = await dragWorld();
  const strip = findById(h.v.render(), "hig-tab-strip");
  assert.ok(findById(strip, "tab-new-inline"));
  const viewport = findById(strip, "tab-viewport");
  assert.deepEqual(viewport.styles.h, [36]);
  const stopped = [];
  for (const count of [1, 2, 3]) {
    viewport.handlers["on_mouse_down:left"]({ click_count: count }, {
      ...h.env.cx, stop_propagation: () => stopped.push(count),
    });
  }
  assert.deepEqual(h.env.ran, [["tab.new", { space: "s" }]]);
  assert.deepEqual(stopped, [2], "only the handled double-click stops propagation");
  assert.equal(h.env.overlays.length, 0, "no new-menu or drag overlay");
});

test("an unacknowledged drop preview expires", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  release(h);
  assert.ok(h.v.dropPreview);
  h.env.timers.at(-1)(h.env.cx);
  assert.equal(h.v.dropPreview, null);
  assert.equal(findById(h.v.render(), "tab-a").styles.left[0], 0);
});

test("captured drag continues outside the strip and releases once", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300, { y: 350 });
  findById(h.v.render(), "tab-viewport").handlers.on_hover(false, h.env.cx);
  assert.ok(h.v.pressed, "strip exit keeps the captured press");
  assert.equal(h.v.pressed.target, 2);
  assert.equal(findById(h.v.render(), "tab-b").styles.left[0], -104);
  const layer = h.layer.render();
  const rail = findById(layer, "tab-capture-rail");
  assert.equal(rail.styles.left[0], 176);
  assert.equal(rail.styles.top[0], 57);
  assert.equal(rail.styles.w[0], 548);
  assert.equal(rail.styles.h[0], 40);
  const ghost = findById(layer, "tab-captured-ghost");
  assert.equal(ghost.styles.top[0], 6); // vertically pinned inside the rail
  assert.equal(rail.styles.left[0] + ghost.styles.left[0], 480); // window x500 - grab20
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"a","index":3}]]');
  assert.equal(h.env.store.get(DRAG_KEY), null);
  assert.equal(h.v.capture, null);
  assert.ok(h.env.pollers.every(p => p.cancelled), "owner timer cancelled");
  assert.ok(h.env.closedOverlays.includes(h.overlayId));
  assert.equal(h.env.ran.filter(([name]) => name === "tab.close").length, 0);
});

test("captured click and fast release still select", async () => {
  const h = await dragWorld();
  down(h, "b");
  release(h, { x: 324, y: 70 }); // released on the source pill: still a click
  assert.equal(moves(h).length, 0);
  assert.equal(JSON.stringify(h.env.ran.at(-1)), '["tab.select",{"id":"b"}]');

  const h2 = await dragWorld();
  // A mouse-up can beat the overlay's first paint; the source consumes the
  // queued capture state directly and still cleans everything up.
  down(h2, "a", { layer: false });
  findById(h2.v.render(), "tab-a").handlers.on_mouse_up({}, h2.env.cx);
  assert.equal(JSON.stringify(h2.env.ran.at(-1)), '["tab.select",{"id":"a"}]');
  assert.equal(h2.env.store.get(DRAG_KEY), null);
  assert.equal(h2.v.capture, null);
  assert.ok(h2.env.pollers.every(p => p.cancelled));
});

test("Browser keyboard focus keeps the first captured click through render and polling", async () => {
  const h = await dragWorld();
  h.env.win.active = false;
  h.env.store.set("echo-browser.has-keyboard", true);
  down(h, "b");
  h.v.render(h.env.cx);
  assert.equal(h.v.capture.seen, 0, "the strip applies the tracking frame immediately");
  tick(h);
  assert.equal(h.v.pressed?.id, "b");
  release(h, { x: 324, y: 70 });
  assert.deepEqual(h.env.ran, [["tab.select", { id: "b" }]]);
});

test("captured drags track with Browser focus and cancel only on external deactivation", async () => {
  for (const deactivate of [false, true]) {
    const h = await dragWorld();
    h.env.win.active = false;
    h.env.store.set("echo-browser.has-keyboard", true);
    down(h, "a");
    move(h, 300);
    assert.equal(h.v.captureState()?.phase, "tracking");
    assert.ok(h.v.pressed.dragging);
    if (deactivate) {
      h.env.store.delete("echo-browser.has-keyboard");
      tick(h);
      assert.deepEqual(h.env.ran, []);
    } else {
      release(h);
      assert.deepEqual(h.env.ran, [["tab.move", { id: "a", index: 3 }], ["tab.select", { id: "a" }]]);
    }
    assert.equal(h.v.pressed, null);
    assert.equal(h.env.store.get(DRAG_KEY), null);
  }
});

test("pixel motion does not broadcast whole-app state", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300, { y: 350 });
  const writes = h.env.sharedWrites.length;
  move(h, 301, { y: 351 });
  assert.equal(h.env.sharedWrites.length, writes, "same target: no shared write per pixel");
  const preview = h.layer.render();
  assert.equal(findById(preview, "tab-capture-rail").styles.left[0]
    + findById(preview, "tab-captured-ghost").styles.left[0], 481);
  release(h);
  assert.equal(h.env.store.get(DRAG_KEY), null);
});

test("Escape, whole-window exit and deactivation cancel", async () => {
  for (const cancel of ["escape", "exit", "inactive"]) {
    const h = await dragWorld();
    down(h, "a"); move(h, 300);
    assert.ok(h.v.pressed.dragging, "the drag reached drag state before cancelling");
    const root = findById(h.layer.render(), "tab-drag-capture");
    if (cancel === "escape") root.handlers.on_key_down({ key: "escape" }, h.env.cx);
    else if (cancel === "exit") root.handlers.on_hover(false, h.env.cx);
    else h.env.win.active = false;
    tick(h);
    assert.equal(h.v.pressed, null);
    assert.equal(moves(h).length, 0);
    assert.equal(h.env.store.get(DRAG_KEY), null);
    assert.equal(h.v.capture, null);
    assert.ok(h.env.pollers.every(p => p.cancelled));
    h.env.win.active = true;
  }
});

test("late overlay events cannot overwrite another capture", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  const oldLayer = h.layer, oldToken = h.v.capture.token;
  h.v.cancelPress(h.env.cx);
  assert.equal(h.env.store.get(DRAG_KEY), null);
  down(h, "b");
  const newToken = h.v.capture.token;
  assert.notEqual(newToken, oldToken);
  oldLayer.captureLayer.report("drop");
  oldLayer.captureLayer.close();
  assert.equal(h.env.store.get(DRAG_KEY).token, newToken, "stale layer cannot write");
  assert.equal(moves(h).length, 0);
  h.v.cancelPress(h.env.cx);
});

test("source close cleans an active capture", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300);
  h.v.close();
  assert.equal(h.v.capture, null);
  assert.equal(h.env.store.get(DRAG_KEY), null);
  assert.ok(h.env.pollers.every(p => p.cancelled));
  assert.ok(h.env.closedOverlays.includes(h.overlayId));
});

test("a click-sized release outside the original pill cancels", async () => {
  const h = await dragWorld();
  down(h, "a", { grabY: 30 }); // pressed near the pill's bottom edge (down y90)
  // Moved <6px total but released below the source pill's bounds (y95 > 94).
  release(h, { x: 222, y: 95 });
  assert.equal(h.v.pressed, null);
  assert.equal(moves(h).length, 0);
  assert.equal(h.env.ran.filter(([name, args]) => name === "tab.select" && args.id !== "a").length, 0,
    "no selection of a different tab");
  assert.equal(h.env.store.get(DRAG_KEY), null);
});

test("an underlay release cannot override Escape before the owner poll", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300, { y: 350 });
  assert.equal(h.v.pressed.dragging, true);
  findById(h.layer.render(), "tab-drag-capture").handlers.on_key_down({ key: "escape" }, h.env.cx);
  assert.equal(h.env.store.get(DRAG_KEY).phase, "cancel");
  // Intentionally no tick: the old underlay callback wins the scheduling race.
  findById(h.v.render(), "tab-c").handlers.on_mouse_up({}, h.env.cx);
  tick(h);
  assert.equal(moves(h).length, 0);
  assert.equal(h.v.pressed, null);
  assert.equal(h.v.capture, null);
  assert.equal(h.env.store.get(DRAG_KEY), null);
  assert.ok(h.env.pollers.every(p => p.cancelled));
});

test("a confirmed captured click survives viewport release before the poll", async () => {
  const h = await dragWorld();
  down(h, "b");
  findById(h.layer.render(), "tab-drag-capture").handlers.on_mouse_up({
    position: { x: 324, y: 70 }, local_position: { x: 324, y: 70 },
    bounds: { x: 0, y: 0, width: 1000, height: 700 },
  }, h.env.cx);
  assert.equal(h.env.store.get(DRAG_KEY).phase, "drop");
  assert.equal(h.env.store.get(DRAG_KEY).dragging, false);
  findById(h.v.render(), "tab-viewport").handlers.on_mouse_up({}, h.env.cx);
  tick(h);
  assert.equal(moves(h).length, 0);
  assert.equal(JSON.stringify(h.env.ran), '[["tab.select",{"id":"b"}]]');
  assert.equal(h.env.store.get(DRAG_KEY), null);
  assert.ok(h.env.pollers.every(p => p.cancelled));
});

test("pressing a tab during pending reorder never starts a window drag", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300); release(h);
  assert.ok(h.v.dropPreview);
  let stopped = 0;
  const cx = { ...h.env.cx, stop_propagation() { stopped++; } };
  findById(h.v.render(), "tab-b").handlers.on_mouse_down({
    click_count: 1, position: { x: 324, y: 70 },
    local_position: { x: 20, y: 10 },
    bounds: { x: 304, y: 60, width: 140, height: 34 },
  }, cx);
  assert.equal(h.v.pressed, null);
  assert.equal(stopped, 1);
  assert.equal(moves(h).length, 1);
});

test("the ghost stays in the rail whether the pointer is above or below the strip", async () => {
  const h = await dragWorld();
  down(h, "a"); move(h, 300, { y: 350 });
  let layer = h.layer.render();
  assert.equal(findById(layer, "tab-capture-rail").styles.top[0], 57);
  assert.equal(findById(layer, "tab-captured-ghost").styles.top[0], 6);
  assert.ok(h.v.capture, "capture alive below the strip");
  move(h, 300, { y: 10 });
  layer = h.layer.render();
  assert.equal(findById(layer, "tab-capture-rail").styles.top[0], 57);
  assert.equal(findById(layer, "tab-captured-ghost").styles.top[0], 6);
  assert.ok(h.v.capture, "capture alive above the strip");
  release(h);
  assert.equal(JSON.stringify(moves(h)), '[["tab.move",{"id":"a","index":3}]]');
});

test("captured and inline drags resist both edges while keeping insertion inside the viewport", async () => {
  for (const capture of [true, false]) {
    const z = 1.5, viewportX = 200, viewportWidth = 145, grab = 20;
    const h = await dragWorld(z);
    const maxLeft = viewportWidth - widths.b;
    const leftBand = h.env.inspector.rubberBand(220, capture ? 22 : 4, 0.55);
    const rightBand = h.env.inspector.rubberBand(220, 22, 0.55);
    const bounds = { x: viewportX * z, y: 57 * z, width: viewportWidth * z, height: 40 * z };
    down(h, "b", { capture, viewportWidth, grab, origin: 188 });
    for (const [rawLeft, expected, edge] of [
      [-220, -leftBand, 0], [0, 0], [2, 2], [maxLeft, maxLeft], [maxLeft + 220, maxLeft + rightBand, 2],
    ]) {
      const x = rawLeft + grab;
      if (capture) move(h, x, { viewportX });
      else findById(h.v.render(), "tab-viewport").handlers.on_mouse_move({
        position: { x: (viewportX + x) * z, y: 70 * z },
        local_position: { x: x * z, y: 13 * z },
        bounds,
      }, h.env.cx);
      const frame = capture ? h.layer.render() : h.v.render();
      const rail = findById(frame, capture ? "tab-capture-rail" : "tab-inline-drag-rail");
      const shift = rail.styles.left[0] - (capture ? viewportX : 4);
      const ghost = findById(frame, capture ? "tab-captured-ghost" : "drag-tab-b");
      const indicator = findById(frame, "tab-drop-indicator");
      const left = ghost.styles.left[0] + shift;
      if (edge === undefined) assert.equal(left, expected);
      else assert.ok(Math.abs(left - expected) < 1e-9, "the ghost position follows the rubber-band curve");
      assert.ok(ghost.styles.left[0] >= 0, "left overhang fits inside the rail");
      assert.ok(ghost.styles.left[0] + ghost.styles.w[0] <= viewportWidth - 2 * shift,
        "right overhang fits inside the rail");
      if (!capture) {
        assert.deepEqual(rail.styles.right, [12], "inline drag rail right inset reserves 28 px New Terminal button");
        const viewport = findById(frame, "tab-viewport");
        assert.deepEqual(viewport.styles.overflow_hidden, []);
        assert.equal(findById(viewport, "drag-tab-b"), null);
        assert.equal(findById(viewport, "tab-drop-indicator"), null);
        assert.ok(findById(frame, "hig-tab-strip").childrenList.includes(rail));
      }
      if (edge !== undefined) {
        assert.equal(h.v.pressed.target, edge);
        assert.equal(indicator.styles.left[0] + shift, edge === 0 ? 0 : viewportWidth - 2);
      }
    }
    h.v.cancelPress(h.env.cx);
    assert.equal(findById(h.v.render(), "tab-inline-drag-rail"), null);
  }
});

test("a narrow viewport clips rather than squashes the ghost", async () => {
  const h = await dragWorld();
  down(h, "a");
  h.layer.captureLayer.viewport.width = 80; // zoom 1: an 80px rail
  move(h, 300, { y: 350 });
  const layer = h.layer.render();
  const rail = findById(layer, "tab-capture-rail");
  assert.equal(rail.styles.w[0], 128);
  assert.ok(rail.styles.overflow_hidden !== undefined);
  const ghost = findById(layer, "tab-captured-ghost");
  assert.equal(ghost.styles.w[0], 100, "the ghost keeps its natural frozen width");
  assert.ok(ghost.styles.left[0] + ghost.styles.w[0] > rail.styles.w[0], "the rail still clips the oversized ghost");
  assert.ok(h.v.capture);
  h.v.cancelPress(h.env.cx);
  assert.equal(h.env.store.get(DRAG_KEY), null);
});

test("tab close hover paints a glass disc and brightens the SVG in both appearances and accessibility modes", async () => {
  const env = world({ tabs: dragTabs() }), v = await view(env);
  const close = id => findById(v.render(), "close-" + id);
  const hover = (id, over) => close(id).handlers.on_hover(over, env.cx);
  let notifications = 0;
  env.cx.notify = () => notifications++;
  for (const dark of [true, false]) {
    env.dark = dark;
    for (const system of [{}, { increaseContrast: true }, { reduceTransparency: true }]) {
      env.store.set("echo.system", system);
      const solid = system.increaseContrast || system.reduceTransparency;
      const disc = solid ? "#selected" : dark ? "#00000052" : "#0000001a";
      const rim = solid ? "#border" : dark ? "#ffffff26" : "#00000014";
      const rest = close("a");
      assert.deepEqual([rest.styles.size, rest.styles.rounded, rest.styles.border_1, rest.styles.border_color,
        rest.styles.bg, rest.childrenList[0].styles.text_color], [[20], [10], [], ["#00000000"], undefined, ["#dim"]]);
      const backup = rest.styles.hover[0](makeElement("style")).styles;
      assert.deepEqual([backup.bg, backup.border_color], [[disc], [rim]]);
      const pressed = rest.styles.active[0](makeElement("style")).styles;
      assert.deepEqual([pressed.bg, pressed.border_color], [
        [solid ? "#selected" : dark ? "#0000006e" : "#00000028"], [solid ? "#border" : dark ? "#ffffff36" : "#00000022"],
      ]);
      const before = notifications;
      hover("a", true);
      hover("a", true);
      hover("b", false);
      assert.equal(notifications, before + 1);
      const hovered = close("a");
      assert.deepEqual([hovered.styles.bg, hovered.styles.border_color, hovered.childrenList[0].styles.text_color],
        [[disc], [rim], [solid ? "#foreground" : dark ? "#f5f5f7" : "#1d1d1f"]]);
      hover("a", false);
      hover("a", false);
      assert.equal(notifications, before + 2);
      assert.deepEqual(close("a").childrenList[0].styles.text_color, ["#dim"]);
      hover("b", true);
      findById(v.render(), "hig-tab-strip").handlers.on_hover(false, env.cx);
      assert.equal(close("b").styles.bg, undefined);
      assert.deepEqual(close("b").childrenList[0].styles.text_color, ["#dim"]);
    }
  }
});

test("removing a tab or starting a drag clears the close hover", async () => {
  const h = await dragWorld();
  const close = id => findById(h.v.render(), "close-" + id);
  close("b").handlers.on_hover(true, h.env.cx);
  h.env.spaces[0].tabs = h.env.spaces[0].tabs.filter(tab => tab.id !== "b");
  assert.equal(close("b"), null);
  h.env.spaces[0].tabs = dragTabs();
  assert.deepEqual(close("b").childrenList[0].styles.text_color, ["#dim"]);
  close("b").handlers.on_hover(true, h.env.cx);
  down(h, "a");
  move(h, 300);
  close("b").handlers.on_hover(true, h.env.cx);
  assert.deepEqual(close("b").childrenList[0].styles.text_color, ["#dim"]);
  h.v.cancelPress(h.env.cx);
});

test("pointer cursor and tooltip on close glyph, arrow cursor on tab body and during dragging", async () => {
  const h = await dragWorld();
  const el = h.v.render();
  const pill = findById(el, "tab-a");
  assert.ok(pill.styles.cursor_default !== undefined);
  assert.equal(pill.styles.cursor_grab, undefined);
  const close = findById(el, "close-a");
  assert.ok(close.styles.cursor_pointer !== undefined);
  assert.equal(close.styles.cursor_default, undefined);
  assert.deepEqual(close.styles.tooltip, ["Close Tab (⌘W)"]);
  down(h, "a"); move(h, 300);
  const layer = h.layer.render();
  const root = findById(layer, "tab-drag-capture");
  assert.ok(root.styles.cursor_default !== undefined);
  assert.equal(root.styles.cursor_grabbing, undefined);
  const ghost = findById(layer, "tab-captured-ghost");
  assert.ok(ghost.styles.cursor_default !== undefined);
  assert.equal(ghost.styles.cursor_grabbing, undefined);
  h.v.cancelPress(h.env.cx);
  assert.equal(h.env.store.get(DRAG_KEY), null);
});

function descendants(el, out = []) {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  for (const c of el.childrenList ?? []) descendants(c, out);
  return out;
}

test("working tabs use the native SVG spinner and honor Reduce Motion", async () => {
  const env = world({ tabs: [{ id: "t1", name: "agent", active: true, status: "working" }] });
  const v = await view(env);
  const spinners = (el) => {
    const all = descendants(findById(el, "tab-t1"));
    return {
      images: all.filter(e => e.kind === "image"),
      svg: all.filter(e => e.kind === "svg" && e.icon === "mods/echo-icons/ui/spinner.svg"),
    };
  };

  for (const active of [true, false, true]) {
    env.win.active = active;
    const s = spinners(v.render());
    assert.equal(s.images.length, 0);
    assert.equal(s.svg.length, 1);
    assert.deepEqual(s.svg[0].styles.spin, [900]);
    assert.deepEqual(s.svg[0].styles.text_color, ["#working"]);
  }
  env.store.set("echo.system", { reduceMotion: true });
  const still = spinners(v.render());
  assert.equal(still.svg.length, 1);
  assert.equal(still.svg[0].styles.spin, undefined);
  env.store.delete("echo.system");

  env.spaces[0].tabs[0].status = "idle";
  const idle = v.render();
  const live = descendants(findById(idle, "tab-symbol-t1-live"));
  assert.equal(live.filter(e => e.icon === "mods/echo-icons/ui/spinner.svg").length, 0,
    "idle tabs show no live working indicator");
  assert.ok(findById(idle, "tab-symbol-t1-previous"), "the departing indicator is kept for its fade");
});

const DEVIN_ICON = "mods/echo-agents/devin.svg";
const DEVIN_PROGRAM = { agent: true, name: "Devin", key: "devin", icon: DEVIN_ICON, tint: true };
const agentPane = (pane, tab, over = {}) => ({
  pane, tab, terminal: `term-${pane}`,
  program: { ...DEVIN_PROGRAM },
  title: "", ...over,
});

test("an automatic agent tab follows the focused pane's live title", async () => {
  const env = world({
    tabs: [
      { id: "t1", name: "tb4", named: false, active: true },
      { id: "t2", name: "other", active: false },
    ],
    panes: [
      agentPane("p1", "t1", { title: "✦ devin: Older task" }),
      agentPane("p2", "t1", { focused: true, title: "✦ devin: Review notebook" }),
      { pane: "p3", tab: "t2", focused: true }, // focus in another tab must not win
    ],
  });
  const v = await view(env);
  const title = () => findById(v.render(), "tab-title-t1");
  assert.equal(strings(title()), "Review notebook", "the focused agent's title shows");
  assert.deepEqual(findById(v.render(), "tab-t1").styles.accessibility_label, ["Review notebook"]);

  env.panes[1].title = "✦ devin: Ship it";
  assert.equal(strings(title()), "Ship it", "live title changes re-render");
  env.panes[1].focused = false;
  env.panes[0].focused = true;
  assert.equal(strings(title()), "Older task", "the newly focused agent takes over");
  assert.equal(env.ran.filter(([n]) => n === "tab.rename").length, 0, "no persistent rename happens");
});

test("split tabs retain the last pane across tab changes, overlays and pane removal", async () => {
  const tabs = [{ id: "work", name: "3", named: false, active: true }, { id: "other", name: "4" }];
  const first = { tab: "work", pane: "a", terminal: "t1", program: { shell: true, icon: "left.svg" } };
  const second = { tab: "work", pane: "b", terminal: "t2", focused: true, program: { shell: true, icon: "right.svg" } };
  const env = world({ tabs, panes: [first, second] });
  const strip = await view(env);
  const tab = () => findById(strip.render(), "tab-work");
  const icons = node => [node.icon, ...node.childrenList.filter(n => typeof n === "object" && n).flatMap(icons)];
  assert.ok(icons(tab()).includes("right.svg"));
  const writes = env.sharedWrites.length;
  second.focused = tabs[0].active = false;
  tabs[1].active = true;
  assert.ok(icons(tab()).includes("right.svg"));
  assert.equal(env.sharedWrites.length, writes);
  tab().handlers["on_mouse_down:right"]({}, env.cx);
  assert.equal(env.overlays.at(-1).props.target.terminal, "t2");
  Object.assign(first, agentPane("a", "work", { title: "First" }));
  Object.assign(second, agentPane("b", "work", { title: "Live title" }));
  assert.deepEqual(tab().styles.accessibility_label, ["Live title"]);
  const rename = await prompt(env, { role: "rename-tab", spaceId: "s", tabId: "work", overlay: "rename" });
  assert.equal(rename.renameDialog.value, "Live title");
  const close = await prompt(env, { role: "confirm-close", spaceId: "s", tabId: "work", overlay: "close" });
  assert.equal(close.closePrompt.name, "Live title");
  tabs[0].active = true;
  tabs[1].active = false;
  env.inspector.focusMainPane();
  assert.deepEqual(env.ran.at(-1), ["pane.focus", { pane: "b" }]);
  second.tab = "other";
  assert.deepEqual(tab().styles.accessibility_label, ["First"]);
  assert.equal(close.closePrompt.name, "Live title");
});

test("a named tab keeps its name unless it was named after the program", async () => {
  const env = world({
    tabs: [
      { id: "t1", name: "My review", named: true, active: true },
      { id: "t2", name: "Devin", named: true, active: false },
      { id: "t3", name: "tb12", named: true, active: false },
    ],
    panes: [
      agentPane("p1", "t1", { title: "✦ devin: Review notebook" }),
      agentPane("p2", "t2", { title: "✦ devin: Review notebook" }),
      agentPane("p3", "t3", { title: "✦ devin: Review notebook" }),
    ],
  });
  const v = await view(env);
  const el = v.render();
  assert.equal(strings(findById(el, "tab-title-t1")), "My review", "a custom name survives");
  assert.equal(strings(findById(el, "tab-title-t2")), "Review notebook", "a tab named after its program follows the title like stock");
  assert.equal(strings(findById(el, "tab-title-t3")), "tb12", "an explicit tb-prefixed name is preserved");
  assert.equal(env.ran.filter(([n]) => n === "tab.rename").length, 0);
});

test("agent titles that are paths, prompts or echoes fall back to the program name", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "tb9", named: false, active: true }],
    panes: [agentPane("p1", "t1", { focused: true })],
  });
  const v = await view(env);
  const title = () => strings(findById(v.render(), "tab-title-t1"));
  for (const raw of ["", "~/work", "/tmp", "C:\\work", "user@host", "term-p1", "devin", "DEVIN"])
    assert.equal((env.panes[0].title = raw, title()), "Devin", JSON.stringify(raw));
  env.panes[0].title = "✦ [ ! ] devin: Real work";
  assert.equal(title(), "Real work", "status glyphs and [!] markers are stripped");
});

test("fallback Devin resolution covers unnamed and legacy Agent tabs", async () => {
  const fallback = { key: "agent", name: "Agent", agent: true };
  const env = world({
    tabs: [
      { id: "t1", name: "tb31", named: false, active: true },
      { id: "t2", name: "Agent", named: true, active: false },
      { id: "t3", name: "My explicit Devin tab", named: true, active: false },
    ],
    panes: [
      agentPane("p1", "t1", { focused: true, app: "devin", title: "✦ [ ! ] devin: Learn How to Create a Mod", program: { ...fallback } }),
      agentPane("p2", "t2", { focused: true, app: "devin", title: "devin: Fix icon alignment", program: { ...fallback } }),
      agentPane("p3", "t3", { focused: true, app: "devin", title: "devin: Hidden title", program: { ...fallback } }),
    ],
  });
  const v = await view(env), el = v.render();
  const one = findById(el, "tab-t1"), two = findById(el, "tab-t2");
  assert.equal(strings(findById(el, "tab-title-t1")), "Learn How to Create a Mod");
  assert.equal(strings(findById(el, "tab-title-t2")), "Fix icon alignment", "a legacy Agent name is still automatic");
  assert.equal(strings(findById(el, "tab-title-t3")), "My explicit Devin tab", "an explicit user name survives");
  for (const row of [one, two]) {
    const images = (function collect(node, out = []) {
      if (node?.icon === DEVIN_ICON) out.push(node);
      for (const child of node?.childrenList ?? []) collect(child, out);
      return out;
    })(row);
    assert.ok(images.some(node => node.kind === "svg"), "the fallback Devin glyph renders through svg()");
    assert.ok(!images.some(node => node.kind === "image"), "the adaptive Devin glyph is not rasterized as an image");
  }
});

test("cleaned Devin titles keep unrelated and interior colons intact", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "tb32", named: false, active: true }],
    panes: [agentPane("p1", "t1", { focused: true })],
  });
  const v = await view(env);
  const title = () => strings(findById(v.render(), "tab-title-t1"));
  env.panes[0].title = "PR #5: Echo";
  assert.equal(title(), "PR #5: Echo");
  env.panes[0].title = "Fix devin: icon";
  assert.equal(title(), "Fix devin: icon");
  for (const raw of ["devin: ", "devin: ~/repo", "devin: /tmp"])
    assert.equal((env.panes[0].title = raw, title()), "Devin", JSON.stringify(raw));
});

test("a file tab keeps its filename and subdued color even beside an agent", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "Devin", named: true, active: true }],
    panes: [filePane, agentPane("p2", "t1", { focused: true, title: "✦ devin: Review notebook" })],
    viewers: { v: { space: "s", tab: "t1", preview: true } },
  });
  const v = await view(env);
  const el = v.render();
  assert.equal(strings(findById(el, "tab-title-t1")), "Devin", "the filename wins over the agent title");
  assert.ok(subdued(el, "t1"), "file preview subdued color preserved");
});

test("a drag capture snapshot uses the same agent title presentation", async () => {
  const h = await dragWorld();
  Object.assign(h.env.spaces[0].tabs[0], { name: "tb7", named: false });
  h.env.panes.push(agentPane("p1", "a", { focused: true, title: "✦ devin: Fix layout" }));
  down(h, "a");
  const spec = h.env.overlays.at(-1);
  assert.equal(spec.props.meta.name, "Fix layout", "capture metadata carries the live title");
  assert.equal(spec.props.meta.fileTab, false);
  move(h, 300);
  assert.ok(strings(findById(h.layer.render(), "tab-captured-ghost")).includes("Fix layout"), "the ghost shows the captured title");
  h.env.panes[0].title = "✦ devin: Renamed later";
  assert.ok(strings(findById(h.layer.render(), "tab-captured-ghost")).includes("Fix layout"), "the capture label stays frozen");
});

test("request-find reaches only the focused clone Files pane; a terminal keeps native search", async () => {
  const env = world({
    tabs: [fileTab],
    panes: [{ pane: "p1", tab: "t1", mod: "echo-files" }],
  });
  env.store.set("layout", "echo");
  await view(env);
  env.focused = { pane: "p1", tab: "t1" };
  await sendCommand(env, "request-find");
  assert.deepEqual(env.ran, [["echo-files.find", undefined]], "the focused Files pane is asked");
  env.ran.length = 0;
  env.focused = { pane: "p1", tab: "t1", terminal: true };
  await sendCommand(env, "request-find");
  assert.deepEqual(env.ran, [["terminal.search", undefined]], "a real terminal keeps its own search");
  env.ran.length = 0;
  env.focused = { pane: "p1", tab: "t2" };
  await sendCommand(env, "request-find");
  assert.deepEqual(env.ran, [], "a mismatched tab is ignored");
  env.focused = { pane: "p9", tab: "t1" };
  await sendCommand(env, "request-find");
  assert.deepEqual(env.ran, [], "an unknown pane is ignored");
  env.focused = null;
  await sendCommand(env, "request-find");
  assert.deepEqual(env.ran, [], "nothing focused stays inert");
});

const mentionsOverlayKey = "echo-files.mentions-overlay";

const nativeFilesToggle = ["mod.open", { name: "echo-files" }];

test("open-mentioned uses the native Files toggle and opens on non-terminal tabs too", async () => {
  const env = world({ tabs: [fileTab] });
  env.store.set("layout", "echo");
  env.store.set(mentionsOverlayKey, "previous-session");
  const tabs = await view(env);
  env.focused = { pane: "p1", tab: "t1" };
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.ran, [nativeFilesToggle]);
  assert.equal(tabs.mentionsOpened, true);

  // Files registers the native overlay ID on mount.
  env.store.set(mentionsOverlayKey, "mounted");
  env.focused = null;
  await sendCommand(env, "open-mentioned");
  assert.equal(tabs.mentionsOpened, false);
  assert.equal(env.store.get(mentionsOverlayKey), null);
  assert.deepEqual(env.ran, [nativeFilesToggle, nativeFilesToggle]);
  assert.deepEqual(env.overlays, []);
  assert.deepEqual(env.closedOverlays, []);
  env.store.set(mentionsOverlayKey, "other");
  tabs.close();
  assert.equal(env.store.get(mentionsOverlayKey), "other");
  assert.deepEqual(env.closedOverlays, []);
});

test("external dismissal permits immediate reopening and Tabs teardown closes the mounted picker", async () => {
  const env = world({ tabs: [fileTab] });
  env.store.set("layout", "echo");
  const tabs = await view(env);
  env.focused = { space: "s", tab: "t1", pane: "p1", terminal: "t9" };
  await sendCommand(env, "open-mentioned");
  env.store.set(mentionsOverlayKey, null);
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.ran, [nativeFilesToggle, nativeFilesToggle]);
  assert.equal(tabs.mentionsOpened, true);
  env.store.set(mentionsOverlayKey, "reopened");
  tabs.close();
  assert.equal(tabs.mentionsOpened, false);
  assert.equal(env.store.get(mentionsOverlayKey), null);
  assert.deepEqual(env.closedOverlays, ["reopened"]);
});

test("the deep Input Cmd+F binding is installed only when the user's keys route to find", async () => {
  const env = world({ tabs: [fileTab], panes: [filePane] });
  env.boundKeys = [];
  env.keys = [{ section: "layout:echo", keys: "cmd-f", action: "echo-tabs.request-find" }];
  await view(env);
  assert.deepEqual(env.boundKeys, [
    { keystroke: "cmd-f", context: "EchoFileViewer > Input", action: "echo-tabs.request-find" },
  ], "the routed binding reaches deep input context");
  const bare = world({ tabs: [fileTab], panes: [filePane] });
  bare.boundKeys = [];
  await view(bare);
  assert.deepEqual(bare.boundKeys, [], "no layout cmd-f means no hijack");
});

const selection = (view, cx) => findById(view.render(cx), "tab-selection").styles;
const durations = styles => ["left", "width"].map(property => {
  const spring = styles[`spring:${property}`]?.[1];
  if (spring) {
    assert.equal(spring.damping, 1.0);
    return spring.response;
  }
  const transition = styles[`transition:${property}`][1];
  assert.equal(transition.easing, "ease-out");
  return transition.duration;
});

test("the tab selection pill slides within one space in equal and compact modes", async () => {
  for (const count of [2, 8]) {
    const tabs = Array.from({ length: count }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 0 }));
    const env = world({ tabs });
    const v = await view(env);
    const first = v.render();
    assert.deepEqual(durations(findById(first, "tab-selection").styles), [0, 0]);
    findById(first, "tab-scroll").handlers.on_size_change({ width: 550 }, env.cx);
    const before = selection(v);
    tabs[0].active = false;
    tabs[1].active = true;
    const after = selection(v, env.cx);
    const boost = v.pillBoostTimer;
    assert.ok(boost);
    assert.equal(after.left[0], (count === 2 ? 200 : 36) + 4);
    assert.equal(after.w[0], before.w[0]);
    assert.deepEqual(durations(after), [230, 230]);
    assert.deepEqual(durations(selection(v)), [230, 230], "an unrelated rerender preserves the glide");

    env.spaces[0].active = false;
    env.spaces.push({ id: "other", active: true, tabs: dragTabs() });
    assert.deepEqual(durations(selection(v, env.cx)), [0, 0]);
    assert.equal(boost.cancelled, true, "switching spaces cancels the peak hold");
    assert.equal(v.pillBoostTimer, null);
    env.store.set("echo.system", { reduceMotion: true });
    env.spaces[1].tabs[0].active = false;
    env.spaces[1].tabs[1].active = true;
    assert.deepEqual(durations(selection(v)), [0, 0]);
  }
});

test("the tab selection snaps on order changes, drag and pending drop", async () => {
  const h = await dragWorld();
  const space = h.env.spaces[0];
  const original = space.tabs;
  space.tabs = [...original, { id: "d", name: "Added" }];
  assert.equal(durations(selection(h.v))[0], 0);
  findById(h.v.render(), "hig-tab-strip").handlers.on_hover(true, h.env.cx);
  space.tabs = original;
  assert.deepEqual(durations(selection(h.v)), [0, 0], "a close preserves the frozen width");
  findById(h.v.render(), "hig-tab-strip").handlers.on_hover(false, h.env.cx);
  const activate = id => original.forEach(tab => { tab.active = tab.id === id; });
  activate("b");
  space.tabs = [...original].reverse();
  assert.equal(durations(selection(h.v, h.env.cx))[0], 0);
  assert.equal(h.v.pillBoostTimer, null, "a selection change during reorder does not flash");
  space.tabs = original;
  h.v.render();

  down(h, "a");
  move(h, 300);
  activate("c");
  const drag = selection(h.v, h.env.cx);
  assert.equal(durations(drag)[0], 0);
  assert.deepEqual(drag.opacity, [0]);
  assert.equal(h.v.pillBoostTimer, null, "a selection change during drag does not flash");
  release(h);
  assert.ok(h.v.dropPreview);
  activate("a");
  assert.equal(durations(selection(h.v, h.env.cx))[0], 0);
  assert.equal(h.v.pillBoostTimer, null, "a selection change during pending drop does not flash");
});

test("the Close Space prompt freezes its name and tab count and rechecks the exact space", async () => {
  for (const count of [0, 1, 3]) {
    const env = world({ tabs: Array.from({ length: count }, (_, i) => ({ id: `t${i}` })) });
    const original = env.spaces[0];
    original.name = "Scratch original";
    const dlg = await prompt(env, { role: "confirm-close-space", spaceId: original.id, overlay: "space-dialog" });
    original.name = "Renamed";
    original.tabs.push({ id: "another" });
    env.spaces.push({ id: "other", name: "Other", active: true, tabs: [] });
    original.active = false;
    const frame = dlg.render();
    assert.match(strings(frame), /Close “Scratch original”\?/);
    const expected = count === 0 ? "Its terminals and running programs will end."
      : count === 1 ? "Its tab and running programs will end." : "Its 3 tabs and running programs will end.";
    assert.ok(strings(frame).includes(expected));
    assert.equal(strings(findById(frame, "tab-close-confirm")), "Close Space");
    assert.ok(strings(frame).includes("Select Close Space to confirm. Esc or ⌘. cancels."));
    for (const event of [{ keystroke: "enter" }, { keystroke: "enter", is_held: true }, { keystroke: "cmd-enter" },
      { keystroke: "enter", modifiers: { control: true } }])
      frame.handlers.on_key_down(event, env.cx);
    assert.equal(env.ran.length, 0);
    const confirm = findById(frame, "tab-close-confirm");
    confirm.handlers.on_key_down({ keystroke: "space" }, env.cx);
    frame.handlers.on_key_down({ keystroke: "enter" }, env.cx);
    assert.deepEqual(env.ran, [["space.close", { id: "s", confirmed: true }]]);
    assert.deepEqual(env.closedOverlays, ["space-dialog"]);
  }
});

test("the Close Space prompt cancels and disables missing or vanished targets", async () => {
  for (const spaceId of ["", 7, "absent", "s"]) {
    const env = world({ tabs: [fileTab] });
    const dlg = await prompt(env, { role: "confirm-close-space", spaceId, overlay: "space-dialog" });
    env.spaces.length = 0;
    const frame = dlg.render();
    assert.match(strings(frame), /This space is no longer open/);
    assert.deepEqual(findById(frame, "tab-close-confirm").styles.disabled, [true]);
    frame.handlers.on_key_down({ keystroke: "enter" }, env.cx);
    assert.equal(env.closedOverlays.length, 0);
    frame.handlers.on_key_down({ keystroke: spaceId === "s" ? "cmd-." : "escape" }, env.cx);
    assert.deepEqual(env.closedOverlays, ["space-dialog"]);
    assert.equal(env.ran.length, 0);
  }
});

test("a sole disposable tab gets the Close Space dialog and only confirms a still-sole tab", async () => {
  for (const type of ["preview", "diff"]) {
    const env = world({ tabs: [fileTab], panes: [type === "preview" ? filePane
      : { pane: "diff", tab: "t1", mod: "echo-git" }] });
    env.spaces[0].name = "Scratch Space";
    env.store.set("better-files.viewers", { v: { space: "s", tab: "t1", preview: true } });
    env.store.set("echo-git.diff-tabs", { s: { tab: "t1", pane: "diff", selection: { path: "a.md" } } });
    env.store.set("echo.pane-heads", { diff: { add: 0, del: 1 } });
    const v = await view(env);
    v.requestClose("s", "t1");
    assert.equal(env.ran.length, 0);
    const { props, id } = env.overlays[0];
    const dlg = await prompt(env, { ...props, overlay: id });
    const frame = dlg.render();
    assert.match(strings(frame), /Close “Scratch Space”\?/);
    assert.match(strings(frame), /Closing its last tab \(“a.md”\) will also close this space/);
    assert.equal(strings(findById(frame, "tab-close-confirm")), "Close Space");
    if (type === "diff") {
      env.spaces[0].tabs = [...env.spaces[0].tabs, { id: "added", name: "Keep this" }];
      assert.equal(strings(findById(dlg.render(), "tab-close-confirm")), "Close Tab");
    }
    dlg.render().handlers.on_key_down({ keystroke: "enter" }, env.cx);
    if (type === "preview") {
      assert.deepEqual(env.ran, []);
      findById(dlg.render(), "tab-close-confirm").handlers.on_key_down({ keystroke: "enter" }, env.cx);
    }
    assert.deepEqual(env.ran, [["tab.close", type === "preview" ? { id: "t1", confirmed: true } : { id: "t1" }]]);
  }
});

test("the bare Cmd+W overlay recognizes the sole active tab as a space close", async () => {
  const env = world({ tabs: [fileTab] });
  env.spaces[0].name = "One tab";
  const dlg = await prompt(env, { overlay: "shortcut" });
  assert.match(strings(dlg.render()), /Close “One tab”\?/);
  dlg.render().handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.deepEqual(env.ran, []);
  findById(dlg.render(), "tab-close-confirm").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.close", { id: "t1", confirmed: true }]]);
});

test("the tab strip reserves a separate 28 px New Terminal button without taking over its viewport", async () => {
  const env = world({ tabs: [fileTab], panes: [filePane] });
  const tabs = await view(env);
  const frame = tabs.render(env.cx);
  const button = findById(frame, "tab-new-inline");
  assert.deepEqual(button.styles.size, [28]);
  assert.deepEqual(button.styles.rounded, [14]);
  assert.deepEqual(button.styles.tooltip, ["New Terminal Tab (⌘T)"]);
  button.handlers.on_click({}, env.cx);
  button.handlers.on_key_down({ keystroke: "space" }, env.cx);
  button.handlers.on_key_down({ keystroke: "enter", is_held: true }, env.cx);
  assert.deepEqual(env.ran, [["tab.new", { space: "s" }], ["tab.new", { space: "s" }]]);
  assert.ok(findById(frame, "tab-viewport"));
});

test("Close Tab and Close Space share the destructive stack and explain when Return is guarded", async () => {
  for (const state of ["idle", "working", "blocked", "last", "space"]) {
    const env = world({ tabs: state === "last" ? [fileTab] : [fileTab, { id: "other" }],
      panes: [{ tab: "other", status: "working" }, { tab: "t1", status: "idle" }, { tab: "t1", status: state }] });
    const role = state === "space" ? "confirm-close-space" : "confirm-close";
    const dlg = await prompt(env, { role, spaceId: "s", tabId: "t1", overlay: "close" });
    const frame = dlg.render(), card = findById(frame, "tab-close-dialog-card");
    const label = state === "space" || state === "last" ? "Close Space" : "Close Tab";
    const hint = card.childrenList.find(n => n.styles?.text_size?.[0] === 11);
    assert.deepEqual(hint.styles.text_color, ["#dim"]);
    assert.equal(strings(hint), state === "idle" ? "Return confirms. Esc or ⌘. cancels."
      : `Select ${label} to confirm. Esc or ⌘. cancels.`);
    const confirm = findById(card, "tab-close-confirm"), cancel = findById(card, "tab-close-cancel");
    const footer = card.childrenList.find(n => n.childrenList?.includes(confirm));
    assert.equal(footer.kind, "v_flex");
    assert.deepEqual(footer.styles.gap, [8]);
    assert.deepEqual(footer.childrenList, [confirm, cancel]);
    for (const [i, button] of footer.childrenList.entries()) {
      assert.deepEqual(button.styles.w_full, []);
      assert.deepEqual(button.styles.tab_index, [i]);
      assert.deepEqual(button.styles.cursor_pointer, []);
    }
    assert.equal(strings(confirm), label);
    assert.deepEqual(confirm.styles.bg, ["#d9342b"]);
    assert.deepEqual(confirm.styles.text_color, ["#ffffff"]);
    assert.deepEqual(confirm.styles.font_semibold, []);
    const focused = makeElement("style");
    confirm.styles.focus[0](focused);
    assert.deepEqual(focused.styles.border_color, ["#ffffff"]);
    frame.handlers.on_key_down({ keystroke: "enter" }, env.cx);
    if (state !== "idle") {
      assert.deepEqual(env.ran, []);
      assert.deepEqual(env.closedOverlays, []);
      confirm.handlers.on_key_down({ keystroke: "enter" }, env.cx);
    }
    assert.deepEqual(env.ran, state === "space" ? [["space.close", { id: "s", confirmed: true }]]
      : [["tab.close", state === "last" ? { id: "t1", confirmed: true } : { id: "t1" }]]);
  }
});

test("Return rechecks activity and last-tab status even before the close alert repaints", async () => {
  const env = world({ tabs: [fileTab, { id: "other" }], panes: [{ tab: "t1", status: "idle" }] });
  const dlg = await prompt(env, { role: "confirm-close", spaceId: "s", tabId: "t1", overlay: "close" });
  const idle = dlg.render();
  env.panes[0].status = "working";
  idle.handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.ok(strings(dlg.render()).includes("Select Close Tab to confirm."));
  env.panes[0].status = "idle";
  env.spaces[0].tabs.pop();
  idle.handlers.on_key_down({ keystroke: "enter" }, env.cx);
  assert.ok(strings(dlg.render()).includes("Select Close Space to confirm."));
  assert.deepEqual(env.ran, []);
  assert.deepEqual(env.closedOverlays, []);
});

test("close and rename dialogs use active dialog shadows and concentric footer corners", async () => {
  const env = world({ tabs: [fileTab, { id: "other", name: "Other" }] });
  for (const [role, id, cardId, cancelId, radius] of [
    ["confirm-close", "tab-close-dialog", "tab-close-dialog-card", "tab-close-cancel", 26],
    ["rename-tab", "rename-dialog", "rename-dialog-card", "rename-cancel", 24],
    ["rename-space", "rename-dialog", "rename-dialog-card", "rename-cancel", 24],
  ]) {
    const dialog = await prompt(env, { role, spaceId: "s", tabId: "t1", overlay: "dialog" });
    const shell = findById(dialog.render(), id);
    const frame = findById(shell, cardId);
    const cancel = findById(frame, cancelId);
    const footer = frame.childrenList.find(child => child.childrenList?.includes(cancel));
    assert.deepEqual(shell.styles.p, [32]);
    assert.deepEqual(frame.styles.rounded, [radius]);
    assert.deepEqual(frame.styles.shadow_xl, []);
    assert.equal(frame.styles.shadow_lg, undefined);
    const inset = frame.styles.p?.[0] ?? frame.styles.px[0] + footer.styles.mx[0];
    assert.equal(inset, 12);
    assert.deepEqual(frame.styles.pb ?? frame.styles.p, [inset]);
    if (role.startsWith("rename-")) {
      assert.deepEqual(frame.styles.p, [12]);
      assert.equal(footer.styles.mx, undefined);
      assert.deepEqual(findById(frame, "rename-input").styles.accessibility_label, [role === "rename-tab" ? "Tab name" : "Space name"]);
      assert.doesNotMatch(strings(frame), /ESC|⎋/);
      for (const width of [639, 640]) {
        env.viewport = { width };
        const card = findById(dialog.render(), cardId);
        const row = card.childrenList.find(n => findById(n, "rename-save"));
        assert.deepEqual(row.childrenList.map(strings), width < 640 ? ["Rename", "Cancel"] : ["Cancel", "Rename"]);
        assert.deepEqual(row.childrenList.map(n => n.styles.tab_index[0]), [0, 1]);
        assert.deepEqual(row.styles.gap, [width < 640 ? 8 : 10]);
      }
      const save = findById(frame, "rename-save"), focused = makeElement("style");
      assert.equal(save.handlers.on_hover, undefined);
      save.styles.focus[0](focused);
      assert.deepEqual(focused.styles.border_color, save.styles.text_color);
      assert.notDeepEqual(focused.styles.border_color, save.styles.bg);
    }
    for (const button of footer.childrenList) {
      assert.deepEqual(button.styles.h, [32]);
      assert.deepEqual(button.styles.rounded, [radius - inset]);
    }
    env.win.active = false;
    assert.equal(findById(dialog.render(), cardId).styles.shadow_xl, undefined);
    env.win.active = true;
    dialog.close();
  }
});

test("the rename input uses the glass field style in light and dark mode", async () => {
  const env = world({ tabs: [fileTab] });
  env.dark = false;
  const dialog = await prompt(env, { role: "rename-tab", overlay: "rename" });
  const input = () => findById(dialog.render(), "rename-input").styles;
  assert.deepEqual(input().rounded, [12]);
  assert.deepEqual(input().h, [36]);
  assert.deepEqual(input().px, [12]);
  assert.deepEqual(input().bg, ["#ffffff"]);
  assert.deepEqual(input().border, [1]);
  assert.equal(input().shadow_sm, undefined);

  env.inputs[0].emit("focus", {}, env.cx);
  assert.deepEqual(input().border, [1.5]);
  assert.deepEqual(input().border_color, ["#accent"]);
  assert.deepEqual(input().shadow_sm, []);

  env.dark = true;
  assert.deepEqual(input().bg, ["#1a1a1d"]);
  assert.deepEqual(input().border, [1.5]);
  assert.equal(input().shadow_sm, undefined);
  env.inputs[0].emit("blur", {}, env.cx);
  assert.deepEqual(input().border, [1]);
  dialog.close();
});

test("the alert footer stacks three actions or when requested, with the primary action first", async () => {
  const env = world({ tabs: [fileTab] });
  await loadMod(env);
  const buttons = (...ids) => ids.map(id => makeElement("div").id(id));
  const ids = row => Array.from(row.childrenList, button => button.elementId);
  const row = env.alertFooter(buttons("cancel", "primary"));
  assert.deepEqual(row.styles.gap, [10]);
  assert.deepEqual(ids(row), ["cancel", "primary"]);
  for (const button of row.childrenList) {
    assert.deepEqual(button.styles.flex_1, []);
    assert.deepEqual(button.styles.flex_basis, [0]);
  }
  for (const [actions, options] of [
    [buttons("cancel", "secondary", "primary"), undefined],
    [buttons("cancel", "primary"), { stack: true }],
  ]) {
    const original = actions.map(button => button.elementId);
    const column = env.alertFooter(actions, options);
    assert.equal(column.kind, "v_flex");
    assert.deepEqual(column.styles.gap, [8]);
    assert.deepEqual(ids(column), [...original].reverse());
    assert.deepEqual(actions.map(button => button.elementId), original);
    column.childrenList.forEach((button, i) => {
      assert.deepEqual(button.styles.w_full, []);
      assert.deepEqual(button.styles.tab_index, [i]);
    });
  }
});

test("the same-space selection rim holds for 65 ms and then fades over 240 ms", async () => {
  const env = world({ tabs: ["a", "b", "c"].map((id, i) => ({ id, name: id, active: i === 0 })) });
  const v = await view(env);
  const pill = () => findById(v.render(env.cx), "tab-selection");
  const rim = (selection = pill()) => findById(selection, "tab-pill-boost");
  const activate = id => env.spaces[0].tabs.forEach(tab => { tab.active = tab.id === id; });
  assert.deepEqual(pill().styles.border_color, ["#ffffff2a"]);
  assert.deepEqual(pill().styles.shadow_sm, []);
  assert.deepEqual(pill().styles.rounded, [14]);
  assert.deepEqual(pill().styles.absolute, []);
  assert.equal(pill().styles.relative, undefined);
  assert.equal(pill().styles["spring:left"]?.[1].response, 230, "after the first seed native motion is armed");
  assert.deepEqual(rim().styles.opacity, [0], "the idle rim is already mounted");
  activate("b");
  const boosted = pill();
  assert.deepEqual(boosted.styles.border_color, ["#ffffff2a"]);
  assert.deepEqual(rim(boosted).styles.border_color, ["#ffffff66"]);
  assert.deepEqual(rim(boosted).styles.opacity, [1]);
  assert.equal(rim(boosted).styles["transition:opacity"][1].duration, 0);
  assert.equal(boosted.styles["spring:left"][1].response, 230);
  const first = env.timers.at(-1);
  assert.equal(first.ms, 65);
  activate("c");
  assert.deepEqual(rim().styles.opacity, [1]);
  const second = env.timers.at(-1);
  assert.equal(second.ms, 65);
  assert.equal(first.cancelled, true);
  first(env.cx);
  assert.deepEqual(rim().styles.opacity, [1]);
  let notifications = 0;
  second({ ...env.cx, notify: () => notifications++ });
  assert.equal(notifications, 1, "the timer repaints the resting rim");
  assert.equal(v.pillBoostTimer, null);
  const fading = rim();
  assert.deepEqual(fading.styles.opacity, [0]);
  assert.equal(fading.styles["transition:opacity"][1].duration, 240);
  activate("a");
  pill();
  const pending = env.timers.at(-1);
  v.close();
  assert.equal(pending.cancelled, true);

  env.store.set("echo.system", { reduceMotion: true });
  const reduced = await view(env);
  reduced.render(env.cx);
  activate("b");
  const snapped = findById(reduced.render(env.cx), "tab-selection");
  assert.equal(snapped.styles["spring:left"], undefined);
  assert.equal(snapped.styles["transition:left"][1].duration, 0);
  assert.deepEqual(snapped.styles.border_color, ["#ffffff2a"]);
  assert.deepEqual(rim(snapped).styles.opacity, [0]);
  assert.equal(rim(snapped).styles["transition:opacity"][1].duration, 0);
});

test("picker shortcuts switch modes on the mounted picker and toggle the active mode closed", async () => {
  const env = world({ tabs: [fileTab] });
  const sessionKey = "echo-picker.session";
  const openKey = "echo-picker.overlay";
  const modeKey = "echo-picker.mode";
  env.store.set("layout", "echo");
  env.store.set(openKey, { overlay: "old", session: "previous", mode: "search" });
  env.store.set(modeKey, { mode: "commands", seq: 99 });
  const tabs = await view(env);
  const session = env.store.get(sessionKey);
  assert.ok(session && session !== "previous");
  assert.equal(env.store.get(modeKey), null);
  const toggle = ["mod.open", { name: "echo-picker" }];
  await sendCommand(env, "open-search");
  assert.deepEqual(env.ran, [toggle]);
  assert.deepEqual({ ...env.store.get(modeKey) }, { mode: "search", seq: 1 });
  // The first mod.open has not mounted its overlay yet.
  await sendCommand(env, "open-search");
  await sendCommand(env, "open-palette");
  await sendCommand(env, "open-search");
  assert.deepEqual(env.ran, [toggle]);
  assert.deepEqual({ ...env.store.get(modeKey) }, { mode: "search", seq: 3 });
  env.store.set(openKey, { overlay: "live", mode: "search", session });
  env.store.set(modeKey, null); // Picker acknowledges the initial request on mount.
  for (const [i, [key, mode]] of [["open-palette", "commands"], ["open-search", "search"],
    ["open-keybinds", "keybinds"], ["open-layouts", "layouts"]].entries()) {
    await sendCommand(env, key);
    assert.deepEqual({ ...env.store.get(modeKey) }, { mode, seq: i + 4 });
    assert.equal(env.store.get(openKey).overlay, "live");
    assert.deepEqual(env.overlayEvents, [toggle[1].name]);
  }
  await sendCommand(env, "open-layouts");
  assert.deepEqual(env.ran, [toggle, toggle]);
  assert.equal(env.store.get(openKey), null);
  assert.equal(env.store.get(modeKey), null);

  // Sidebar Search registers the same session without a mode request.
  env.store.set(openKey, { overlay: "toolbar", mode: "search", session });
  await sendCommand(env, "open-search");
  assert.deepEqual(env.ran, [toggle, toggle, toggle]);
  await sendCommand(env, "open-keybinds");
  // Outside dismissal clears the picker while Tabs still has the same layout session.
  env.store.set(openKey, null);
  env.store.set(modeKey, null);
  await sendCommand(env, "open-keybinds");
  assert.deepEqual(env.ran, [toggle, toggle, toggle, toggle, toggle]);
  env.store.set(openKey, { overlay: "owned", mode: "commands", session });
  tabs.close();
  assert.deepEqual(env.closedOverlays, ["owned"]);
  for (const key of [sessionKey, openKey, modeKey]) assert.equal(env.store.get(key), null);
});

test("chooser shortcuts close only tracked overlays before opening the next chooser", async () => {
  const env = world({ tabs: [fileTab] });
  env.store.set("layout", "echo");
  await view(env);
  const picker = "echo-picker";
  const files = "echo-files";
  const session = env.store.get(picker + ".session");
  const newMenu = "echo-new-menu";
  const needs = "echo-chrome.needs-you-";
  env.store.set(picker + ".overlay", { overlay: "search", mode: "search", session });
  env.store.set(newMenu + ".overlay", "new");
  env.store.set(newMenu + ".pending", "waiting");
  env.store.set(needs + "exiting", "needs");
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.overlayEvents, ["search", "new", "needs", files]);
  assert.equal(env.store.get(newMenu + ".pending"), null);
  assert.deepEqual(Array.from(env.store.get(needs + "suppress")), ["needs"]);
  env.store.set(mentionsOverlayKey, "mentioned");
  await sendCommand(env, "open-palette");
  assert.deepEqual(env.overlayEvents.slice(-2), ["mentioned", picker]);
  assert.equal(env.store.get(mentionsOverlayKey), null);

  // A switch before the native mod has mounted cancels that pending frame.
  await sendCommand(env, "open-mentioned");
  assert.equal(env.store.get(picker + ".overlay").cancelled, true);
  await sendCommand(env, "open-search");
  assert.equal(env.store.get(mentionsOverlayKey).cancelled, true);
  assert.equal(env.store.get(picker + ".overlay").cancelled, undefined);
  assert.deepEqual(env.overlayEvents.slice(-2), [picker, files]);
});

test("a retiring Tabs instance leaves a replacement picker session intact", async () => {
  const env = world({ tabs: [fileTab] });
  const tabs = await view(env);
  const key = suffix => "echo-picker." + suffix;
  env.store.set(key("session"), "replacement");
  env.store.set(key("overlay"), { session: "replacement", mode: "layouts", overlay: "new" });
  env.store.set(key("mode"), { mode: "layouts", seq: 1 });
  tabs.close();
  assert.equal(env.store.get(key("session")), "replacement");
  assert.equal(env.store.get(key("overlay")).overlay, "new");
  assert.equal(env.store.get(key("mode")).mode, "layouts");
  assert.deepEqual(env.closedOverlays, []);
});

test("tab tooltips identify only sole terminals and right-click targets the clicked tab's lead terminal", async () => {
  const tabs = [{ id: "files", name: "Diff", active: true }, { id: "work", name: "Build", named: true }];
  const local = [{ tab: "work", terminal: "box:t12" }, { tab: "work", terminal: "agent", program: { agent: true } },
    { tab: "work", terminal: "focused", focused: true }];
  const env = world({ tabs, panes: [{ tab: "files", mod: "echo-git", focused: true }, ...local] });
  const viewTabs = await view(env);
  function check(id, tooltip, terminal) {
    const pill = findById(viewTabs.render(), "tab-" + id);
    assert.deepEqual(pill.styles.tooltip, [tooltip]);
    pill.handlers["on_mouse_down:right"]({}, env.cx);
    const popup = env.overlays.at(-1);
    assert.deepEqual(popup.props.target, { id, space: "s", terminal });
    assert.deepEqual([popup.width, popup.height], terminal ? [236, 139] : [220, 109]);
  }
  check("files", "Diff", null);
  check("work", "Build", "focused");
  local[2].focused = false;
  check("work", "Build", "agent");
  env.panes.splice(-2);
  check("work", "Build · box:t12", "box:t12");
  env.panes.push({ tab: "work", focused: true, terminal: null });
  check("work", "Build", "box:t12");
});

test("copy-terminal-id uses the async clipboard for Peek and workspace focus, and skips a file-only tab", async () => {
  const env = world({ tabs: [{ id: "t", name: "Build", active: true }, { id: "file", name: "File" }],
    panes: [{ pane: "p", tab: "t", terminal: "t172" }, { pane: "file-pane", tab: "file", terminal: null }] });
  env.spaces[0].name = "Scratch";
  env.terminals = [{ address: "box:t12", program: { icon: "child.svg" } }];
  env.store.set("layout", "echo");
  await view(env);
  env.focused = { space: "s", pane: null, terminal: "box:t12" };
  await sendCommand(env, "copy-terminal-id");
  env.focused = null;
  await sendCommand(env, "copy-terminal-id");
  env.spaces[0].tabs[0].active = false;
  env.spaces[0].tabs[1].active = true;
  await sendCommand(env, "copy-terminal-id");
  assert.deepEqual(env.copied, ["box:t12", "t172"]);
  assert.deepEqual(env.toasts, [
    { title: "Copied box:t12", body: "Terminal ID", level: "success", timeout: 2200, icon: "child.svg" },
    { title: "Copied t172", body: "Scratch / Build · Terminal ID", level: "success", timeout: 2200 },
  ]);
  assert.deepEqual(env.ran, []);
});

test("new tabs acquire their status fade on measurement and release its timer on teardown", async () => {
  const env = world({ tabs: [{ id: "first", active: true, name: "Shell" }] });
  const strip = await view(env);
  strip.render();
  const tab = { id: "new", name: "Agent", status: "working" };
  env.spaces[0].tabs.push(tab);
  const firstFrame = findById(strip.render(), "tab-new");
  assert.ok(descendants(firstFrame).some(el => el.icon === "mods/echo-icons/ui/spinner.svg"));
  assert.equal(strip.symbolMotion.has("new"), false);
  firstFrame.handlers.on_size_change({ width: 120 }, env.cx);
  assert.ok(findById(strip.render(), "tab-symbol-new-live"));
  tab.status = "done";
  const marker = findById(strip.render(), "tab-symbol-new-fade-1");
  marker.handlers.on_size_change({}, env.cx);
  env.timers.at(-1)(env.cx);
  const animation = env.timers.at(-1);
  assert.ok(animation.ms > 0);
  strip.close();
  assert.ok(animation.cancelled);
});

test("picker reopens the same overlay during an exit in either mode", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "Term", active: true }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term1", focused: true }],
  });
  const sessionKey = "echo-picker.session";
  const openKey = "echo-picker.overlay";
  const modeKey = "echo-picker.mode";
  env.store.set("layout", "echo");
  const tabs = await view(env);
  const session = env.store.get(sessionKey);
  const toggle = ["mod.open", { name: "echo-picker" }];

  // Same-mode mid-exit reopen does NOT toggle closed via mod.open.
  env.store.set(openKey, { overlay: "live", mode: "search", session, exiting: true });
  await sendCommand(env, "open-search");
  assert.deepEqual(env.ran, []);
  assert.deepEqual({ ...env.store.get(modeKey) }, { mode: "search", seq: 1 });
  assert.deepEqual({ ...env.store.get(openKey) }, { overlay: "live", mode: "search", session, exiting: false, opening: true });

  // Rapid duplicate open-search while opening is a no-op.
  await sendCommand(env, "open-search");
  assert.deepEqual(env.ran, []);

  // A different shortcut reopens the exiting picker and requests its new mode.
  env.store.set(openKey, { overlay: "live", mode: "search", session, exiting: true });
  await sendCommand(env, "open-palette");
  assert.deepEqual(env.ran, []);
  assert.deepEqual({ ...env.store.get(modeKey) }, { mode: "commands", seq: 2 });
  assert.deepEqual({ ...env.store.get(openKey) }, { overlay: "live", mode: "search", session, exiting: false, opening: true });

  // Steady toggle-off restores focus to main pane.
  env.store.set(openKey, { overlay: "live", mode: "commands", session });
  env.store.set(modeKey, null);
  await sendCommand(env, "open-palette");
  assert.deepEqual(env.ran, [toggle, ["pane.focus", { pane: "p1" }]]);

  // Teardown still closes an owned overlay.
  env.store.set(openKey, { overlay: "live", mode: "commands", session });
  tabs.close();
  assert.deepEqual(env.closedOverlays, ["live"]);
  assert.equal(tabs.closed, true);
});

test("#5 open-mentioned mid-exit reopen and steady toggle-off focus return", async () => {
  const env = world({
    tabs: [{ id: "t1", name: "Term", active: true }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term1", focused: true }],
  });
  env.store.set("layout", "echo");
  const tabs = await view(env);
  const session = env.store.get("echo-picker.session");
  tabs.mentionsOpened = true;
  env.store.set(mentionsOverlayKey, { overlay: "m1", exiting: true });
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.closedOverlays, ["m1"]);
  assert.deepEqual({ ...env.store.get(mentionsOverlayKey) }, { session, opening: true });
  assert.equal(tabs.mentionsOpened, true);
  assert.deepEqual(env.ran, [nativeFilesToggle]);

  // Rapid duplicate open-mentioned while opening is a no-op.
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.ran, [nativeFilesToggle]);

  // Mid-exit reopen when mentionsOpened === false still closes exiting overlay and opens once.
  tabs.mentionsOpened = false;
  env.store.set(mentionsOverlayKey, { overlay: "m3", exiting: true });
  await sendCommand(env, "open-mentioned");
  assert.deepEqual(env.closedOverlays, ["m1", "m3"]);
  assert.deepEqual({ ...env.store.get(mentionsOverlayKey) }, { session, opening: true });
  assert.equal(tabs.mentionsOpened, true);
  assert.deepEqual(env.ran, [nativeFilesToggle, nativeFilesToggle]);

  // Steady toggle-off restores focus to main pane.
  env.store.set(mentionsOverlayKey, { overlay: "m2", exiting: false });
  await sendCommand(env, "open-mentioned");
  assert.equal(tabs.mentionsOpened, false);
  assert.equal(env.store.get(mentionsOverlayKey), null);
  assert.deepEqual(env.ran, [nativeFilesToggle, nativeFilesToggle, nativeFilesToggle, ["pane.focus", { pane: "p1" }]]);

  // close() clears owned opening marker without touching foreign non-opening values.
  await sendCommand(env, "open-mentioned");
  assert.deepEqual({ ...env.store.get(mentionsOverlayKey) }, { session, opening: true });
  tabs.close();
  assert.equal(env.store.get(mentionsOverlayKey), null);

  const envOther = world({
    tabs: [{ id: "t1", name: "Term", active: true }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term1", focused: true }],
  });
  envOther.store.set("layout", "echo");
  const tabsOther = await view(envOther);
  envOther.store.set(mentionsOverlayKey, "other");
  tabsOther.close();
  assert.equal(envOther.store.get(mentionsOverlayKey), "other");
});

test("#5 CloseTabPrompt cancel focus restoration, exiting guard, and opaque card", async () => {
  for (const dark of [true, false]) {
    const env = world({
      tabs: [{ id: "a", name: "Work", active: true }, { id: "b", name: "Other", active: false }],
      panes: [{ pane: "p1", tab: "a", focused: true }],
    });
    env.dark = dark;
    const dlg = await prompt(env, { role: "confirm-close", spaceId: "s", tabId: "a", overlay: "dlg-1" });
    const frame = dlg.render();
    const card = tree => findById(tree, "tab-close-dialog-card");
    assert.deepEqual(card(frame).styles.bg, [dark ? "#262933" : "#ffffff"]);
    assert.ok(findById(card(frame), "hig-inner-bevel"));
    for (const pref of ["reduceTransparency", "increaseContrast"]) {
      env.store.set("echo.system", { [pref]: true });
      assert.ok(!findById(card(dlg.render()), "hig-inner-bevel"));
    }
    env.store.clear();
    env.win.active = false;
    assert.deepEqual(card(dlg.render()).styles.bg, [dark ? "#303030" : "#ebebeb"]);
    env.win.active = true;

    if (!dark) continue;
    // Settle enter motion -> cancel -> verify exiting guard + post-dismiss focusMainPane.
    findById(frame, "tab-close-dialog-enter").handlers.on_size_change({}, env.cx);
    env.timers.at(-1)(env.cx);
    findById(dlg.render(), "tab-close-cancel").handlers.on_click({}, env.cx);
    assert.equal(dlg.closePrompt.motion.exiting, true);
    assert.equal(env.closedOverlays.length, 0);
    // Keystrokes/clicks during exiting are ignored cleanly.
    dlg.render().handlers.on_key_down({ keystroke: "enter" }, env.cx);
    findById(dlg.render(), "tab-close-confirm").handlers.on_click({}, env.cx);
    assert.equal(env.ran.length, 0);
    env.timers.at(-1)(env.cx);
    assert.deepEqual(env.closedOverlays, ["dlg-1"]);
    assert.deepEqual(env.ran, [["pane.focus", { pane: "p1" }]]);
  }
});

test("U3 tab hierarchy, hover gate, compact Crossfade, #tab-new-inline, and P1 local icons", async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 0 }));
  const env = world({ tabs, panes: [{ pane: "p0", tab: "t0", mod: "echo-files" }] });
  const v = await view(env);
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 550 }, env.cx);

  const frame = v.render();
  // Active tab omits hover and has foreground ink; inactive non-preview tab keeps hover and muted ink.
  const activeTab = findById(frame, "tab-t0");
  const inactiveTab = findById(frame, "tab-t1");
  assert.equal(activeTab.styles.hover, undefined);
  assert.ok(inactiveTab.styles.hover);
  assert.deepEqual(findById(frame, "tab-title-t0").styles.text_color, ["#foreground"]);
  // Compact tab t1 wraps glyph <-> close in Crossfade; close-t1 absent before hover.
  assert.ok(findById(inactiveTab, "tab-compact-t1-live"));
  assert.equal(findById(inactiveTab, "close-t1"), null);

  // Hovering compact tab shows close-t1 with P1 local close.svg icon and tooltip.
  inactiveTab.handlers.on_hover(true, env.cx);
  const hoveredFrame = v.render();
  const closeBtn = findById(hoveredFrame, "close-t1");
  assert.ok(closeBtn);
  assert.deepEqual(closeBtn.styles.tooltip, ["Close Tab (⌘W)"]);
  assert.equal(closeBtn.childrenList[0].icon, "mods/echo-pane/close.svg");

  // Hovering out fades inert close visual without close-t1 ID or handlers.
  findById(hoveredFrame, "tab-t1").handlers.on_hover(false, env.cx);
  const leavingFrame = v.render();
  assert.equal(findById(leavingFrame, "close-t1"), null);
  const prevCompact = findById(leavingFrame, "tab-compact-t1-previous");
  assert.ok(prevCompact);
  assert.equal(prevCompact.handlers.on_click, undefined);
  assert.equal(prevCompact.childrenList[0].icon, "mods/echo-pane/close.svg");

  // P1 local fallback file icon on compact tab with no program icon.
  const glyphIcons = descendants(findById(leavingFrame, "tab-compact-t1-live")).map(el => el.icon).filter(Boolean);
  assert.ok(glyphIcons.includes("mods/echo-files/icons/file.svg"));

  // Prime compact Crossfade timer, then verify widening clears timer, and tabs.close() clears all timers.
  findById(leavingFrame, "tab-compact-t1-fade-2").handlers.on_size_change({}, env.cx);
  env.timers.at(-1)(env.cx);
  const compactTimer = env.timers.at(-1);
  assert.equal(compactTimer.cancelled, false);
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 2000 }, env.cx);
  v.render();
  assert.equal(compactTimer.cancelled, true);

  // #tab-new-inline has active() and hover brightening on both button and child plus.svg.
  const newBtn = findById(v.render(), "tab-new-inline");
  assert.ok(newBtn.styles.active);
  assert.deepEqual(newBtn.styles.active[0](makeElement("div")).styles.bg, ["#selected"]);
  const hoverStyle = newBtn.styles.hover[0](makeElement("div"));
  assert.deepEqual(hoverStyle.styles.bg, ["#hover"]);
  assert.deepEqual(hoverStyle.styles.text_color, ["#foreground"]);
  assert.deepEqual(newBtn.childrenList[0].styles.text_color, ["#muted"]);
  newBtn.handlers.on_hover(true, env.cx);
  assert.deepEqual(findById(v.render(), "tab-new-inline").childrenList[0].styles.text_color, ["#foreground"]);

  v.close();
  assert.equal(v.compactMotion.size, 0);
  assert.equal(v.symbolMotion.size, 0);
});

test("compact tab clears stale hoveredTab and hoveredClose across uncompact and re-compact", async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 7 }));
  const env = world({ tabs, panes: [{ pane: "p0", tab: "t0", mod: "echo-files" }] });
  const v = await view(env);
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 400 }, env.cx);

  // Hover compact t0 and its close glyph.
  findById(v.render(), "tab-t0").handlers.on_hover(true, env.cx);
  const closeBtn = findById(v.render(), "close-t0");
  assert.ok(closeBtn);
  closeBtn.handlers.on_hover(true, env.cx);
  assert.equal(v.hoveredTab, "t0");
  assert.equal(v.hoveredClose, "t0");

  // Activate t0 so it uncompacts while pointer stays inside #hig-tab-strip, then activate t1 so t0 re-compacts.
  env.spaces[0].tabs[7].active = false;
  env.spaces[0].tabs[0].active = true;
  v.render();
  assert.equal(v.hoveredTab, null);
  assert.equal(v.hoveredClose, null);

  env.spaces[0].tabs[0].active = false;
  env.spaces[0].tabs[1].active = true;
  const recompacted = v.render();
  assert.equal(findById(recompacted, "close-t0"), null);
  assert.equal(v.hoveredTab, null);
  assert.equal(v.hoveredClose, null);

  v.close();
});

test("compactMotion Crossfade resets on uncompact so re-compacting does not phantom-crossfade from X to glyph", async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 7 }));
  const env = world({ tabs, panes: [{ pane: "p0", tab: "t0", mod: "echo-files" }] });
  const v = await view(env);
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 400 }, env.cx);

  // Hover compact t0 so compactFade sets value = true.
  findById(v.render(), "tab-t0").handlers.on_hover(true, env.cx);
  assert.ok(findById(v.render(), "close-t0"));

  // Widen strip so t0 uncompacts, hover out of strip, then shrink back to compact width.
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 2000 }, env.cx);
  v.render();
  assert.equal(v.compactMotion.has("t0"), false);

  findById(v.render(), "hig-tab-strip").handlers.on_hover(false, env.cx);
  findById(v.render(), "tab-scroll").handlers.on_size_change({ width: 400 }, env.cx);
  const recompacted = v.render();
  assert.equal(findById(recompacted, "close-t0"), null);
  assert.equal(findById(recompacted, "tab-compact-t0-previous"), null);

  v.close();
});

test("sibling measurements retain every width and defer a single active-tab reveal and repaint", async () => {
  const tabs = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, active: i === 7, name: `Tab ${i}` }));
  const env = world({ tabs }), strip = await view(env);
  env.spaces[0].tabs.push({ id: "new", name: "New Tab" });
  const frame = strip.render();
  let notifies = 0;
  env.cx.notify = () => notifies++;
  const start = env.timers.length;
  strip.scroll.items.length = 0;
  for (const [i, tab] of env.spaces[0].tabs.entries()) {
    findById(frame, `tab-${tab.id}`).handlers.on_size_change({ width: 101 + i }, env.cx);
    assert.equal(strip.widths.get(tab.id), 101 + i);
  }
  assert.ok(strip.symbolMotion.has("new"));
  assert.deepEqual(strip.scroll.items, []);
  assert.equal(notifies, 0);
  assert.equal(env.timers.length, start + 1);
  assert.equal(env.timers.at(-1).ms, 0);
  env.timers.at(-1)(env.cx);
  assert.deepEqual(strip.scroll.items, [8]);
  assert.equal(notifies, 1);
  findById(frame, "tab-t0").handlers.on_size_change({ width: 120 }, env.cx);
  const pending = env.timers.at(-1);
  strip.close();
  assert.equal(pending.cancelled, true);
});

test("compact hover repaints on state changes and its inert fade settles silently", async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, name: `Tab ${i}`, active: i === 0 }));
  const env = world({ tabs }), strip = await view(env);
  findById(strip.render(), "tab-scroll").handlers.on_size_change({ width: 400 }, env.cx);
  const tab = findById(strip.render(), "tab-t1");
  let notifies = 0;
  env.cx.notify = () => notifies++;
  tab.handlers.on_hover(false, env.cx);
  tab.handlers.on_hover(true, env.cx);
  tab.handlers.on_hover(true, env.cx);
  assert.equal(notifies, 1);
  const frame = strip.render();
  findById(frame, "tab-compact-t1-fade-1").handlers.on_size_change({}, env.cx);
  env.timers.at(-1)(env.cx);
  assert.equal(notifies, 2);
  const settle = env.timers.at(-1);
  assert.ok(settle.ms > 0);
  settle(env.cx);
  assert.equal(notifies, 2);

  findById(frame, "close-t1").handlers.on_hover(true, env.cx);
  findById(frame, "tab-t2").handlers.on_hover(true, env.cx);
  tab.handlers.on_hover(false, env.cx);
  tab.handlers.on_hover(false, env.cx);
  assert.equal(strip.hoveredTab, "t2");
  assert.equal(strip.hoveredClose, null);
  assert.equal(notifies, 5);
});

test("creating a new tab while focused on a file preview follows the active space and its live folder", async () => {
  const env = world({
    tabs: [{ id: "t-term", name: "1", active: false }, { id: "t-file", name: "README.md", active: true }],
    panes: [
      { pane: "p-a", tab: "t-a", terminal: "term-a", cwd: "/repo-a", focused: true },
      { pane: "p-b-term", tab: "t-term", terminal: "term-b", cwd: "/repo-b", focused: false },
      { pane: "p-b-file", tab: "t-file", mod: "echo-files", terminal: null, cwd: null, focused: false },
    ],
  });
  env.spaces = [
    { id: "space-a", name: "repo-a", folder: "/repo-a", active: false, tabs: [{ id: "t-a", name: "1", active: true }] },
    { id: "space-b", name: "repo-b", folder: "/Users/stale-home", active: true, tabs: [{ id: "t-term", name: "1", active: false }, { id: "t-file", name: "README.md", active: true }] },
  ];
  env.store.set("layout", "echo");
  env.focused = { space: "space-a", tab: "t-a", pane: "p-a", terminal: "term-a", cwd: "/repo-a" };
  const strip = await view(env);
  const frame = strip.render(env.cx);
  findById(frame, "tab-new-inline").handlers.on_click({}, env.cx);
  findById(frame, "tab-viewport").handlers["on_mouse_down:left"]({ click_count: 2 }, env.cx);
  await sendCommand(env, "new-tab");
  assert.deepEqual(env.ran, [
    ["tab.new", { space: "space-b", folder: "/repo-b" }],
    ["tab.new", { space: "space-b", folder: "/repo-b" }],
    ["tab.new", { space: "space-b", folder: "/repo-b" }],
  ]);

  // Even when a space only has a standalone File Preview tab (no terminal panes), fall back to the viewer's file.root before stale space.folder.
  env.ran.length = 0;
  env.spaces[1].tabs = [{ id: "t-file", name: "README.md", active: true }];
  env.panes = [
    { pane: "p-a", tab: "t-a", terminal: "term-a", cwd: "/repo-a", focused: true },
    { pane: "p-b-file", tab: "t-file", mod: "echo-files", terminal: null, cwd: null, focused: true },
  ];
  env.store.set("echo-files.viewers", {
    v1: { space: "space-b", tab: "t-file", file: { path: "/repo-b/docs/README.md", root: "/repo-b", on: null }, preview: true },
  });
  findById(strip.render(env.cx), "tab-new-inline").handlers.on_click({}, env.cx);
  assert.deepEqual(env.ran, [["tab.new", { space: "space-b", folder: "/repo-b" }]]);
  strip.close();
});
