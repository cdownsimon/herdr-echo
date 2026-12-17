import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { macShortcut, recentCommands, rememberCommand } from "../../echo-picker/palette.js";

const AGENTS = "echo-new-menu.agents";
const MACHINES = "echo.connected-machines";
const agent = key => ({ key, name: key, installed: true, run: [key] });
const machines = name => ({ code: 0, stdout: JSON.stringify({ machines: [{ name, state: "connected" }] }) });

function element() {
  const state = { childrenList: [], styles: {}, transitions: {}, springs: {}, handlers: {} };
  const el = new Proxy(state, {
    get(t, prop) {
      if (prop in t) return t[prop];
      return (...args) => {
        if (prop === "id") t.elementId = args[0];
        else if (prop === "child") t.childrenList.push(args[0]);
        else if (prop === "children") t.childrenList.push(...args[0]);
        else if (prop === "when") {
          if (args[0] && args[1](el) !== el) throw new Error("when(...) must return the element");
        }
        else if (prop === "on_mouse_down") {
          const [button, handler] = args;
          assert.ok(["left", "right", "middle", "back", "forward"].includes(button), "on_mouse_down requires a valid mouse button");
          assert.equal(typeof handler, "function", "on_mouse_down requires a handler as its second argument");
          t.mouseDownButton = button;
          t.handlers[prop] = handler;
        } else if (prop.startsWith("on_")) t.handlers[prop] = args.at(-1);
        else {
          if (prop === "transition") t.transitions[args[0]] = args[1];
          else if (prop === "spring") t.springs[args[0]] = args[1];
          t.styles[prop] = args;
        }
        return el;
      };
    },
  });
  return el;
}

function find(el, id) {
  if (!el || typeof el !== "object") return null;
  if (el.elementId === id) return el;
  for (const child of el.childrenList) {
    const match = find(child, id);
    if (match) return match;
  }
  return null;
}

function words(el) {
  return typeof el === "string" ? [el] : el.childrenList.flatMap(words);
}

async function open(mod, sharedInit = {}, fixtures = {}) {
  const store = fixtures.store ?? new Map(Object.entries(sharedInit));
  const closed = [], timers = [], tasks = [], runs = [], overlays = fixtures.overlays ?? [], scrollCalls = [];
  const storage = fixtures.storage ?? new Map();
  let input, inputEvents, machineReads = 0, agentReads = 0;
  let paneReads = 0;
  let resolve, stopped = 0;
  const pending = new Promise(ready => { resolve = ready; });
  const newHandle = () => ({ foci: 0, releases: 0, focus() { this.foci++; }, release() { this.releases++; } });
  const focusHandles = [];
  const newInput = (options = {}) => {
    inputEvents = new Map();
    input = {
      ...newHandle(), placeholder: options.placeholder, text: options.value ?? "",
      on: (event, handler) => inputEvents.set(event, handler),
      value() { return this.text; },
      set_value(text) { this.text = text; },
      set_selected_range(range) { this.selection = range; },
    };
    return input;
  };
  const cx = {
    focus_handle() {
      const handle = newHandle();
      focusHandles.push(handle);
      return handle;
    },
    stop_propagation: () => { stopped++; },
    notify() {},
    spawn: fn => { tasks.push(fn(cx)); },
    timer: { after(ms, fn) {
      const timer = { ms, cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(timer);
      timer.fire = () => { if (!timer.cancelled) fn(cx); };
      return timer;
    } },
  };
  const theme = new Proxy({ selected: "#444444", hover: "#333333", popover: "#262933", ...fixtures.colors }, { get: (t, key) => t[key] ?? "#444444" });
  const stubs = {
    herdr: {
      closeOverlay: id => closed.push(id), appHome: () => "/app", exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      focused: () => fixtures.focused ?? null, nextCommand: () => new Promise(() => {}),
      home: () => "/home", layout: () => fixtures.layout ?? {},
      checking: () => fixtures.checking ?? false, spaces: () => fixtures.spaces ?? [{ id: "s", active: true, tabs: [] }],
      panes: () => { paneReads++; return fixtures.panes ?? []; },
      terminals: () => fixtures.terminals ?? [], agents: () => fixtures.agents ?? [], keys: () => fixtures.keys ?? [],
      commands: () => fixtures.commands ?? [], layouts: () => fixtures.layouts ?? [], themes: () => fixtures.themes ?? [],
      knownAgents: () => { agentReads++; return pending; }, hc: () => { machineReads++; return pending; },
      run: (command, args) => runs.push([command, args]), openOverlay: spec => `overlay-${overlays.push(spec)}`,
      props: () => ({ overlay: "overlay", ...fixtures.props }),
      settings: () => ({
        zoom: fixtures.zoom ?? 1, theme: fixtures.theme,
        ...(fixtures.font_family !== undefined ? { font_family: fixtures.font_family } : {}),
        ...(fixtures.font !== undefined ? { font: fixtures.font } : {}),
      }),
      theme: () => theme,
      window: () => ({ visible: fixtures.visible, active: fixtures.active ?? true, platform: "macos" }),
      shared: key => store.get(key), setShared: (key, value) => store.set(key, value),
    },
    "fs/promises": fixtures.fs ?? { readdir: async () => [], readFile: async () => "{}" },
    "gpui-kit": {
      View: class {}, div: element,
      svg: icon => Object.assign(element(), { icon, nodeType: "svg" }),
      image: icon => Object.assign(element(), { icon, nodeType: "image" }),
      Background: { linear_gradient: (angle, from, to) => ({ angle, from, to }) }, PathBuilder: { fill: element, stroke: element },
    },
    "gpui-base": { Popup: element, Button: { new: id => element().id(id) }, Scrollbar: { vertical: id => Object.assign(element(), { list: id }), horizontal: id => Object.assign(element(), { list: id }) }, ScrollHandle: { new: () => ({ scroll_to_item: i => scrollCalls.push(i), offset: () => ({ x: 0, y: 0 }), content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }), release() {} }) }, h_flex: element, v_flex: element, InputState: { new: newInput }, Input: { new: element } },
  };
  const context = vm.createContext({ localStorage: { getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v) }, window: { viewport_size: fixtures.viewport_size, paint_path: (path, background) => Object.assign(element(), { path, background }) } });
  if (fixtures.now) context.Date = class extends Date { static now() { return fixtures.now(); } };
  const modules = new Map();
  function load(url) {
    if (!modules.has(url.href)) modules.set(url.href, new vm.SourceTextModule(readFileSync(url, "utf8"), { context, identifier: url.href }));
    return modules.get(url.href);
  }
  const module = load(new URL(`../../echo-${mod}/main.js`, import.meta.url));
  await module.link((name, ref) => {
    const stub = stubs[name];
    return stub ? new vm.SyntheticModule(Object.keys(stub), function () {
      for (const [key, value] of Object.entries(stub)) this.setExport(key, value);
    }, { context }) : load(new URL(name, ref.identifier));
  });
  await module.evaluate();
  const view = new module.namespace.default();
  view.init({}, cx);
  return { view, store, storage, timers, handle: focusHandles[0], focusHandles, scrollCalls, get input() { return input; }, get inputEvents() { return inputEvents; },
    machineReads: () => machineReads, agentReads: () => agentReads, closed, cx, runs, overlays, paneReads: () => paneReads, stopped: () => stopped,
    async resolve(value) { resolve(value); await Promise.all(tasks); } };
}

for (const config of [
  { mod: "new-menu", key: AGENTS, timeout: 350, row: name => name, height: el => find(el, "new-menu-agents").styles.h[0],
    cached: name => ({ "": [agent(name)] }), result: name => [agent(name)], read: cache => cache[""][0].key },
  { mod: "picker", key: MACHINES, timeout: 300, row: name => `pk-space-${name}`,
    height: el => find(el, "pk-list-viewport").styles.h[0],
    cached: name => [name], result: machines, read: cache => cache[0] },
]) {
  const { mod, key, timeout, row, height, cached, result, read } = config;
  test(`${mod} paints a warm snapshot immediately and preserves height on a same-size refresh`, async () => {
    const env = await open(mod, { [key]: cached("Ready") });
    const first = env.view.render();
    assert.equal(first.elementId, mod);
    assert.ok(find(first, row("Ready")));
    await env.resolve(result("Next"));
    const next = env.view.render();
    assert.equal(height(next), height(first));
    assert.ok(find(next, row(mod === "picker" ? "Next" : "Ready")));
    assert.equal(find(next, row(mod === "picker" ? "Ready" : "Next")), null);
    assert.equal(read(env.store.get(key)), "Next");
  });

  test(`${mod} handles cold discovery and cancels its timeout on success`, async () => {
    const env = await open(mod);
    const before = env.view.render();
    if (mod === "picker") assert.equal(before.elementId, "picker-pending");
    else {
      assert.equal(before.elementId, "new-menu");
      assert.ok(find(before, "terminal"));
      assert.equal(find(before, row("Ready")), null);
    }
    assert.equal(env.handle.foci, 1);
    assert.equal(env.timers[0].ms, timeout);
    await env.resolve(result("Ready"));
    assert.ok(env.timers[0].cancelled);
    assert.ok(find(env.view.render(), row("Ready")));
  });

  test(`${mod} unlocks at its deadline and handles late discovery`, async () => {
    const env = await open(mod);
    env.timers[0].fire();
    const first = env.view.render();
    assert.equal(first.elementId, mod);
    await env.resolve(result("Late"));
    const next = env.view.render();
    if (mod === "picker") assert.ok(find(next, row("Late")));
    else {
      assert.equal(height(next), height(first));
      assert.equal(find(next, row("Late")), null);
    }
    assert.equal(read(env.store.get(key)), "Late");
  });

  test(`${mod} lets Escape dismiss a cold overlay and releases focus once`, async () => {
    const env = await open(mod);
    env.view.render().handlers.on_key_down({ key: "escape" }, env.cx);
    assert.equal(env.stopped(), 1);
    assert.deepEqual(env.closed, ["overlay"]);
    env.view.close();
    env.view.close();
    await env.resolve(result("Late"));
    assert.equal(env.view.ready, false);
    assert.equal(env.handle.releases, 1);
    assert.ok(env.timers[0].cancelled);
    if (mod === "picker") {
      assert.equal(env.input.releases, 1);
      assert.deepEqual(env.focusHandles.map(handle => handle.releases), [1, 1, 1, 1, 1]);
    }
  });
}

test("Spotlight keeps cached choices on failure and skips redraws for identical discovery", async () => {
  for (const result of [{ code: 1 }, machines("Studio")]) {
    const env = await open("picker", { [MACHINES]: ["Studio"] });
    let notifies = 0;
    env.cx.notify = () => notifies++;
    await env.resolve(result);
    assert.ok(find(env.view.render(), "pk-space-Studio"));
    assert.equal(notifies, 0);
  }
});

test("new-menu ignores the stock cache and refreshes its own per-machine cache", async () => {
  const env = await open("new-menu", {
    "new-menu.agents": { "": [agent("Legacy")] }, [AGENTS]: { Remote: [agent("Remote")] },
  });
  assert.equal(find(env.view.render(), "Legacy"), null);
  await env.resolve([agent("Fresh")]);
  assert.equal(env.store.get(AGENTS).Remote[0].key, "Remote");
  assert.equal(env.store.get(AGENTS)[""][0].key, "Fresh");
  assert.ok(find(env.view.render(), "Fresh"));
  assert.equal(find(env.view.render(), "Legacy"), null);
});

test("toast without a viewport fades in place on a transparent wrapper", async () => {
  const { view, cx, timers } = await open("toast", {}, { props: { title: "Notification", timeout: 4000 } });
  const frame = view.render(cx);
  assert.equal(frame.elementId, "notification");
  assert.equal(frame.styles.bg, undefined);
  assert.equal(frame.styles.rounded, undefined);
  assert.deepEqual(frame.styles.top, [10]);
  assert.deepEqual(plain(frame.transitions.opacity), { duration: 0, easing: "ease-out" });
  assert.deepEqual(plain(frame.transitions.top), { duration: 0, easing: "ease-out" });
  assert.equal(timers.length, 1);
});

const toastThemeFiles = {
  dark: "echo-dark",
  "dark-contrast": "echo-contrast-dark",
  light: "echo-light",
  "light-contrast": "echo-contrast-light",
};
const toastColors = mode => JSON.parse(readFileSync(
  new URL(`../../../themes/${toastThemeFiles[mode]}.json`, import.meta.url), "utf8")).colors;
const toastSystem = "echo.system";
const blendOpaque = (fg, bg) => {
  const a = fg.length === 9 ? Number.parseInt(fg.slice(7, 9), 16) / 255 : 1;
  const ch = (s, i) => Number.parseInt(s.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => Math.round(ch(fg, i) * a + ch(bg, i) * (1 - a)).toString(16).padStart(2, "0")).join("");
};
const wcagLuminance = hex => [1, 3, 5].reduce((sum, i, idx) => {
  const s = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
  return sum + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][idx];
}, 0);
const wcagContrast = (a, b) => {
  const la = wcagLuminance(a), lb = wcagLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const toastStack = "echo-toast.stack";

test("toast timeout defaults to six seconds, and only explicit zero persists", async () => {
  for (const [props, delays] of [
    [{}, [5900]], [{ timeout: null }, [5900]], [{ timeout: 4000 }, [3900]], [{ timeout: 0 }, []],
    ...[-1, NaN, Infinity, -Infinity, "4000", false].map(timeout => [{ timeout }, [5900]]),
  ]) {
    const { timers } = await open("toast", {}, { props });
    assert.deepEqual(timers.map(timer => timer.ms), delays);
  }
});

test("short positive timeouts close a visible toast on time and can be paused", async () => {
  for (const timeout of [50, 100]) {
    for (const pause of [false, true]) {
      const { view, cx, timers, closed } = await open("toast", {}, { props: { timeout } });
      const [initial] = timers;
      find(view.render(), "notification-enter").handlers.on_size_change({}, cx);
      timers.at(-1).fire();
      assert.equal(initial.ms, timeout);
      const hover = find(view.render(), "notification-card").handlers.on_hover;
      if (pause) {
        hover(true, cx);
        initial.fire();
        assert.deepEqual(closed, []);
        hover(false, cx);
        const resumed = timers.at(-1);
        assert.equal(resumed.ms, 800);
        resumed.fire();
      } else initial.fire();
      assert.deepEqual(closed, ["overlay"]);
    }
  }
});

test("toast hover saves the remaining time and gives at least 800 ms on resume", async () => {
  let now = 1000;
  const { view, cx, timers, closed } = await open("toast", {}, { now: () => now });
  const hover = value => find(view.render(), "notification-card").handlers.on_hover(value, cx);
  const [initial] = timers;
  find(view.render(), "notification-enter").handlers.on_size_change({}, cx);
  timers.at(-1).fire();
  now += 1000;
  hover(true);
  assert.ok(initial.cancelled);
  now += 5000;
  initial.fire();
  assert.deepEqual(closed, []);
  hover(false);
  const resumed = timers.at(-1);
  assert.equal(resumed.ms, 4900);
  now += 4700;
  hover(true);
  assert.ok(resumed.cancelled);
  hover(false);
  const last = timers.at(-1);
  assert.equal(last.ms, 800);
  last.fire();
  const fade = timers.at(-1);
  assert.equal(fade.ms, 100);
  hover(true);
  hover(false);
  assert.equal(timers.at(-1), fade);
  fade.fire();
  assert.deepEqual(closed, ["overlay"]);
});

test("toast hands the host notification to a bottom-right frameless window without taking focus", async () => {
  const props = { overlay: "host", title: "Ready", level: "info", timeout: 4500, action: { name: "tab.new" } };
  const before = Date.now();
  const fixtures = { viewport_size: () => ({ width: 1800, height: 1200 }), zoom: 1.5, props };
  const host = await open("toast", { [toastStack]: [{ id: "expired", slot: 0, height: 60, expiresAt: before }] }, fixtures);
  assert.deepEqual(plain(host.overlays), [{
    mod: "echo-toast", kind: "window", frame: "none", width: 368, height: 88,
    at: { x: 1242, y: 1062 },
    props: { custom: true, parentViewport: { width: 1800, height: 1200 }, toastSession: host.store.get("echo-toast.session"), title: "Ready", level: "info", timeout: 4500, action: { name: "tab.new" } },
  }]);
  assert.deepEqual(host.closed, ["host"]);
  assert.equal(host.timers.length, 0);
  assert.deepEqual(host.view.render().styles.size_0, []);
  assert.equal(host.view.render().childrenList.length, 0);
  host.view.close();
  const stack = host.store.get(toastStack);
  assert.equal(stack.length, 1);
  const [{ id, bottom, height }] = stack;
  assert.deepEqual([id, bottom, height], ["overlay-1", 0, 60]);

  const custom = await open("toast", {}, { ...fixtures, store: host.store, props: { ...host.overlays[0].props, overlay: id } });
  const wrapper = custom.view.render();
  assert.deepEqual([wrapper.styles.p, wrapper.styles.size_full, wrapper.styles.bg, wrapper.styles.rounded, wrapper.styles.top],
    [[14], [], undefined, undefined, [10]]);
  assert.equal(custom.focusHandles.length + host.focusHandles.length, 0);
  assert.equal(custom.overlays.length, 0);
  assert.equal(custom.timers.length, 1);
  const card = find(wrapper, "notification-card");
  assert.equal(card.mouseDownButton, "left");
  card.handlers.on_mouse_down({}, custom.cx);
  assert.equal(custom.stopped(), 1);
  assert.deepEqual(custom.runs, []);
  custom.timers[0].fire();
  assert.deepEqual(custom.closed, [id]);
  assert.equal(host.store.get(toastStack).length, 0);

  const check = await open("toast", {}, { ...fixtures, checking: true });
  assert.equal(check.overlays.length, 0);
  assert.equal(check.timers.length, 0);
  assert.ok(find(check.view.render(), "notification-card"));
});

const toastSession = "echo-toast.session";
const toastQueue = "echo-toast.queue";

function toastWindows({ zoom = 1, height = 800 } = {}) {
  let now = 1000, host = 0;
  const store = new Map([[toastSession, "layout-1"]]), overlays = [];
  const fixtures = { store, overlays, zoom, now: () => now, viewport_size: () => ({ width: 1000 * zoom, height: height * zoom }) };
  const post = props => open("toast", {}, { ...fixtures, props: { overlay: "host-" + ++host, ...props } });
  const mount = index => open("toast", {}, { ...fixtures,
    viewport_size: () => ({ width: overlays[index].width * zoom, height: overlays[index].height * zoom }),
    props: { ...overlays[index].props, overlay: "overlay-" + (index + 1) } });
  return { post, mount, store, overlays, stack: () => plain(store.get(toastStack)), advance: ms => { now += ms; } };
}

const measureCard = (env, pixels) => find(env.view.render(), "notification-card").handlers.on_size_change({ height: pixels }, env.cx);
const clickToast = (env, id) => find(env.view.render(), id).handlers.on_click({}, env.cx);
const clickDismiss = env => clickToast(env, "notification-dismiss");

test("wrapped banners keep measured intervals at zoom through collapse and expansion", async () => {
  const { post, mount, store, stack, overlays } = toastWindows({ zoom: 2 });
  await post({ title: "Capsule" });
  const banner = await post({ fitHeight: true, title: "Report", body: "words ".repeat(32) });
  assert.equal(stack().at(-1).measuring, true);
  assert.equal(overlays.length, 1);
  measureCard(banner, 244);
  banner.view.close();
  assert.deepEqual(stack().map(e => [e.bottom, e.height, Boolean(e.stackPanel)]), [[0, 192, true]]);
  assert.deepEqual(plain(overlays[1].at), { x: 1256, y: 1152 });
  const custom = await mount(1);
  const bannerOrder = plain(store.get(toastQueue)).stacked.find(item => item.props.title === "Report").order;
  find(custom.view.render(), `notification-card-${bannerOrder}`).handlers.on_size_change({ height: 220 }, custom.cx);
  assert.equal(stack()[0].height, 180);
  assert.deepEqual(plain(overlays[2].props.retireIds), ["overlay-2"]);
  const resized = await mount(2);
  assert.equal(overlays[2].height, 180 + 28);
  assert.ok(find(resized.view.render(), `notification-card-${bannerOrder}`));
  await post({ title: "Third" });
  await post({ title: "Fourth" });
  assert.deepEqual(stack().map(e => [e.bottom, e.height, Boolean(e.stackPanel)]), [[0, 320, true]]);
  const host = await post({ title: "Fifth collapses" });
  assert.deepEqual(host.closed, ["host-5"]);
  assert.ok(overlays[5].props.retireIds.includes("overlay-5"));
  assert.deepEqual(stack().map(e => [e.bottom, e.height]), [[0, 70]]);
  const pile = await mount(5);
  clickToast(pile, "notification-pile-badge");
  assert.equal(stack().length, 1);
  assert.equal(stack()[0].expandedPanel, true);
  assert.equal(overlays.at(-1).props.expandedStack, true);
  const expanded = plain(store.get(toastQueue)).expanded;
  assert.deepEqual(expanded.map(e => [e.props.title, e.naturalHeight]), [
    ["Capsule", 60], ["Report", 110], ["Third", 60], ["Fourth", 60], ["Fifth collapses", 60],
  ]);
});

test("a measuring banner that closes never opens a replacement, and an oversized banner fits the viewport", async () => {
  const w = toastWindows({ height: 200, zoom: 2 });
  const props = { fitHeight: true, body: "Long line ".repeat(150) };
  const retiring = await w.post(props);
  const late = find(retiring.view.render(), "notification-card").handlers.on_size_change;
  retiring.view.close();
  late({ height: 800 }, retiring.cx);
  assert.equal(w.overlays.length, 0);
  assert.deepEqual(w.stack(), []);
  const host = await w.post(props);
  measureCard(host, 800);
  const banner = await w.mount(0);
  const card = find(banner.view.render(), "notification-card");
  assert.equal(w.overlays[0].at.y, 0);
  assert.deepEqual(card.styles.max_h, [168]);
  assert.deepEqual(card.styles.overflow_y_scroll, []);
  await w.post({ title: "Queued" });
  assert.equal(w.overlays.length, 1);
  clickDismiss(banner);
  assert.equal(w.overlays[1].props.title, "Queued");
});

test("persistent and hovered windows retain ownership across time and stale layout sessions are pruned", async () => {
  const w = toastWindows();
  await w.post({ title: "Persistent", timeout: 0 });
  await w.post({ title: "Hovered" });
  const hovered = await w.mount(1);
  find(hovered.view.render(), "notification-scroll-viewport").handlers.on_hover(true, hovered.cx);
  w.advance(120000);
  await w.post({ title: "Third" });
  await w.post({ title: "Fourth" });
  assert.deepEqual(w.stack().map(e => [e.bottom, e.height, Boolean(e.stackPanel)]), [[0, 270, true]]);
  await w.post({ title: "Fifth" });
  assert.deepEqual(w.stack().map(e => [e.bottom, e.height]), [[0, 70]]);
  assert.equal(plain(w.store.get(toastQueue)).parked.length, 4);
  assert.ok(w.stack().every(e => e.session === "layout-1"));
  w.store.set(toastSession, "layout-2");
  w.store.set(toastQueue, { session: "layout-1", items: [{ props: { title: "Stale" }, height: 60 }] });
  await w.post({ title: "Fresh" });
  hovered.view.close();
  assert.deepEqual(w.stack().map(e => [e.session, e.bottom]), [["layout-2", 0]]);
  assert.equal(w.store.get(toastQueue), null);
  assert.equal(w.overlays.length, 6);
});

test("toast overflow is bounded, expands into a scrollable list, and survives Show less", async () => {
  const w = toastWindows({ height: 162 }); // Two 60 px cards plus their gap and margins.
  const latest = () => w.mount(w.overlays.length - 1);
  const queued = () => plain(w.store.get(toastQueue).items).map(item => item.props.title);
  for (let i = 0; i < 37; i++) {
    const host = await w.post({ title: "Item " + i });
    host.view.close();
  }
  assert.equal(queued().length, 32);
  assert.equal(queued()[0], "Item 3");
  assert.deepEqual(w.stack().map(e => e.props.title), ["Item 36"]);
  const pile = await latest();
  assert.deepEqual(words(find(pile.view.render(), "notification-pile-badge")), ["+33"]);
  clickToast(pile, "notification-pile-badge");
  assert.equal(w.stack().length, 1);
  assert.equal(w.stack()[0].expandedPanel, true);
  assert.equal(w.overlays.at(-1).at.y, 0);
  const panel = await latest();
  const list = find(panel.view.render(), "notification-scroll-list");
  assert.deepEqual(list.styles.overflow_y_scroll, []);
  assert.equal(list.childrenList.length, 34);
  assert.equal(plain(w.store.get(toastQueue)).expanded.at(-1).props.title, "Item 36");
  const panelCount = w.overlays.length;
  await w.post({ title: "Item 37" });
  assert.equal(w.overlays.length, panelCount, "streaming toasts into expanded scroll panel does not reopen window");
  assert.equal(plain(w.store.get(toastQueue)).expanded.length, 35);
  clickToast(panel, "notification-show-less");
  assert.equal(panel.view.collapsing, true, "Show less animates retraction before swapping back to the collapsed pile");
  panel.timers.at(-1).fire();
  assert.equal(w.stack().length, 1);
  assert.equal(w.stack()[0].props.title, "Item 37");
  assert.equal(queued().length, 32);
  clickToast(await latest(), "notification-pile-badge");
  const reopened = await latest();
  const topOrder = plain(w.store.get(toastQueue)).expanded.at(-1).order;
  clickToast(reopened, `notification-dismiss-${topOrder}`);
  assert.equal(plain(w.store.get(toastQueue)).expanded.length, 34, "a fading card stays until its exit finishes");
  reopened.timers.at(-1).fire();
  assert.equal(reopened.view.exitingCards.get(topOrder)?.phase, "collapse", "faded card collapses height before removal");
  assert.equal(find(reopened.view.render(), `notification-item-${topOrder}`).styles.h[0], 0);
  reopened.timers.at(-1).fire();
  assert.equal(plain(w.store.get(toastQueue)).expanded.length, 33);
  reopened.view.close();
});

test("toast capsule uses popover glass, with shared contrast, transparency and inactive treatments", async () => {
  for (const mode of ["dark", "light"]) {
    const dark = mode === "dark";
    const colors = toastColors(mode);
    const fixtures = { colors, props: { custom: true, icon: "agent.png", level: "info" } };
    const { view, store } = await open("toast", {}, fixtures);
    const surface = () => view.render().childrenList[0];
    const glass = surface();
    assert.deepEqual([glass.styles.size_full, glass.styles.rounded, glass.styles.bg, glass.styles.shadow_lg],
      [[], [30], [colors.popover], []]);
    assert.equal(glass.childrenList.length, 4);
    const [dome, bevel, card, highlight] = glass.childrenList;
    assert.equal(bevel.elementId, "hig-inner-bevel");
    assert.deepEqual(dome.childrenList[0].styles.size, [29]);
    assert.equal(card.elementId, "notification-card");
    assert.deepEqual(highlight.childrenList[0].styles.rounded, [30]);
    assert.deepEqual(highlight.childrenList[1].styles.size, [30]);
    assert.deepEqual(highlight.childrenList[3].styles.size, [30]);

    store.set(toastSystem, { reduceTransparency: true });
    const solid = surface();
    assert.deepEqual(solid.styles.bg, [colors.popover.slice(0, 7)]);
    assert.equal(solid.childrenList[0].elementId, "notification-card");
    assert.deepEqual(find(solid, "notification-status-badge").styles.border_color, [colors.popover.slice(0, 7)]);
    store.set(toastSystem, { increaseContrast: true });
    const contrast = surface();
    assert.equal(contrast.childrenList[0].elementId, "notification-card");
    const [rim] = contrast.childrenList.at(-1).childrenList;
    assert.deepEqual([rim.styles.rounded, rim.styles.border_1, rim.styles.border_color], [[30], [], [dark ? "#ffffff66" : colors.border]]);
    assert.equal(contrast.childrenList.at(-1).childrenList.length, 1);
    store.clear();
    fixtures.active = false;
    const inactive = surface();
    assert.equal(inactive.styles.shadow_lg, undefined);
    assert.deepEqual(inactive.styles.bg, [dark ? "#303030" : "#ebebeb"]);
    assert.equal(inactive.childrenList[0].elementId, "notification-card");
    assert.deepEqual(toastIcon(view).glyph.styles.opacity, [0.72]);
  }
});

test("toast badges and iconless tiles use the semantic color and glyph for each level", async () => {
  for (const mode of ["dark", "light"]) {
    const dark = mode === "dark";
    const colors = toastColors(mode);
    const props = {};
    const { view } = await open("toast", {}, { colors, props });
    for (const [level, color, ink, fill = color] of [
      ["success", colors.done, dark ? "#131c17" : "#ffffff"],
      ["warning", colors.blocked, dark ? "#1c160d" : "#ffffff"],
      ["error", dark ? "#ff453a" : "#ff3b30", "#ffffff", dark ? "#d9342b" : "#d72c23"],
      ["info", colors.accent, colors.accent_foreground],
    ]) {
      props.level = level;
      for (const icon of ["mods/agents/devin.svg", null]) {
        props.icon = icon;
        const well = find(view.render(), "notification-icon-well");
        const tile = well.childrenList[0], badge = find(well, "notification-status-badge");
        assert.deepEqual([well.styles.size, well.styles.overflow_hidden, tile.styles.rounded], [[36], undefined, [18]]);
        const tint = icon && level === "info" ? (dark ? "#ffffff24" : "#00000014") : color + (dark ? "44" : "3a");
        assert.deepEqual(tile.styles.border_color, [tint]);
        if (icon) {
          assert.deepEqual(tile.styles.bg, [dark ? "#ffffff16" : "#ffffffd8"]);
          const agent = tile.childrenList.at(-1);
          assert.deepEqual([agent.nodeType, agent.icon, agent.styles.size, agent.styles.text_color], ["svg", icon, [20], [colors.foreground]]);
          assert.deepEqual([badge.styles.size, badge.styles.bg, badge.styles.right, badge.styles.bottom,
            badge.styles.border, badge.styles.border_color], [[14], [fill], [-1], [-1], [1.5], [colors.popover.slice(0, 7)]]);
        } else {
          assert.equal(badge, null);
          assert.deepEqual(tile.styles.bg, [blendOpaque(color + (dark ? "24" : "18"), dark ? "#1a1a1d" : "#ffffff")]);
        }
        const glyph = (badge ?? tile).childrenList.at(-1);
        const glyphColor = icon ? ink : color;
        if (level === "warning") {
          const [bar, dot] = glyph.childrenList;
          assert.deepEqual([glyph.styles.gap, bar.styles.w, bar.styles.h, bar.styles.bg, dot.styles.size, dot.styles.bg],
            [[1], [icon ? 1.5 : 2], [icon ? 4.5 : 7], [glyphColor], [icon ? 1.5 : 2.5], [glyphColor]]);
        } else if (level === "info") {
          assert.deepEqual([glyph.styles.size, glyph.styles.rounded_full, glyph.styles.bg], [[icon ? 4 : 8], [], [glyphColor]]);
        } else {
          const check = level === "success";
          assert.deepEqual([glyph.icon, glyph.styles.size, glyph.styles.text_color],
            [check ? "mods/echo-git/icons/check.svg" : "mods/echo-pane/close.svg",
              [check ? (icon ? 8 : 15) : (icon ? 7 : 13)], [glyphColor]]);
        }
      }
    }
    props.icon = "agent.png";
    delete props.level;
    assert.equal(find(view.render(), "notification-status-badge"), null);
  }
});

function toastIcon(view) {
  const well = find(view.render(), "notification-icon-well");
  const tile = well.childrenList[0];
  return { glyph: tile.childrenList.at(-1), tile, badge: find(well, "notification-status-badge") };
}

test("native toast titles and machine login bodies infer status while explicit semantic levels take priority", async () => {
  const colors = toastColors("dark");
  const props = { title: "Codex finished", body: "~ / 1", level: "info" };
  const { view } = await open("toast", {}, { colors, props });
  const icon = () => toastIcon(view);
  const success = icon();
  assert.deepEqual(success.tile.styles.border_color, [colors.done + "44"]);
  assert.deepEqual(success.badge.styles.bg, [colors.done]);
  assert.equal(success.badge.childrenList[0].icon, "mods/echo-git/icons/check.svg");

  props.title = "Claude Code needs you";
  const warning = icon().badge;
  assert.deepEqual(warning.styles.bg, [colors.blocked]);
  const [bar, dot] = warning.childrenList[0].childrenList;
  assert.deepEqual([bar.styles.w, bar.styles.h, dot.styles.size, dot.styles.rounded_full], [[1.5], [4.5], [1.5], []]);

  props.title = "Heads up";
  const info = icon();
  assert.equal(info.badge, null);
  assert.deepEqual([info.glyph.styles.bg, info.glyph.styles.rounded_full], [[colors.accent], []]);

  for (const [title, color] of [
    ["Build finished with an error", "#ff453a"], ["Build failed", "#ff453a"],
    ["Waiting room opened", colors.accent], ["Error log opened", colors.accent], ["Newsletter completed", colors.accent],
    ["Needs login", colors.blocked], ["Codex needs you", colors.blocked], ["Codex is waiting for approval", colors.blocked],
    ["Claude Code finished", colors.done],
  ]) {
    props.title = title;
    const { tile, badge } = icon();
    if (badge) assert.deepEqual(badge.styles.bg, [color], title);
    else assert.deepEqual(tile.styles.bg, [blendOpaque(color + "24", "#1a1a1d")], title);
  }
  props.title = "Heads up";
  delete props.level;
  props.body = "prod needs login; run hc machine login prod";
  assert.deepEqual(icon().tile.styles.bg, [blendOpaque(colors.blocked + "24", "#1a1a1d")]);
  props.title = "Job failed";
  assert.equal(icon().glyph.icon, "mods/echo-pane/close.svg");
  props.level = "success";
  assert.equal(icon().glyph.icon, "mods/echo-git/icons/check.svg");

  // Herdr's native host sends level: "error" for agent "needs you" and login alerts; keep them amber warning,
  // while genuine error alerts remain red.
  props.body = "orbit / 1";
  props.level = "error";
  for (const title of ["Antigravity needs you", "Kiro needs you", "Codex is waiting for approval"]) {
    props.title = title;
    const { tile, badge } = icon();
    if (badge) assert.deepEqual(badge.styles.bg, [colors.blocked], title);
    else assert.deepEqual(tile.styles.bg, [blendOpaque(colors.blocked + "24", "#1a1a1d")], title);
  }
  props.title = "Git didn't run";
  assert.equal(icon().glyph.icon, "mods/echo-pane/close.svg");
  assert.deepEqual(icon().tile.styles.bg, [blendOpaque("#ff453a24", "#1a1a1d")]);
});

test("toast resolves Antigravity by terminal and pane even when the supplied icon is missing or stale", async () => {
  const agy = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", agent: true };
  const props = { level: "success", action: { name: "agent.focus", args: { terminal: "t172" } } };
  const fixtures = { props, agents: [{ address: "t172", program: agy }],
    panes: [{ pane: "p1", terminal: "t172", program: { icon: "pane.svg" } }],
    terminals: [{ address: "t172", state: "live", program: { icon: "terminal.svg" } }] };
  const { view } = await open("toast", {}, fixtures);
  const expectIcon = expected => {
    const { glyph, badge } = toastIcon(view);
    assert.deepEqual([glyph.nodeType, glyph.icon, glyph.styles.size], ["image", expected, [20]]);
    assert.ok(badge);
  };
  expectIcon(agy.icon);
  props.icon = "stale.svg";
  expectIcon(agy.icon);
  delete props.icon;
  props.action = { name: "pane.focus", args: { pane: "p1" } };
  expectIcon(agy.icon);
  fixtures.agents.length = 0;
  expectIcon("terminal.svg");
  props.action.args.terminal = "t172";
  expectIcon("pane.svg");
  props.action.name = "terminal.peek";
  delete fixtures.panes[0].program;
  fixtures.terminals[0].program = agy;
  expectIcon(agy.icon);
});

test("tab and space toasts use the focused agent in the target tab, with a shell fallback only for tab selection", async () => {
  const props = { level: "info", action: { name: "tab.select", args: { id: "work" } } };
  const { view } = await open("toast", {}, { props,
    spaces: [{ id: "s", active: true, index: 7, tabs: [{ id: "shell" }, { id: "work", active: true }] },
      { id: "quiet", tabs: [{ id: "shell", active: true }] }],
    panes: [
      { tab: "work", terminal: "t1", program: { shell: true, icon: "shell.svg" } },
      { tab: "work", terminal: "t2", program: { agent: true, icon: "first-agent.svg" } },
      { tab: "work", terminal: "t3", focused: true },
      { tab: "shell", terminal: "t4", program: { shell: true, icon: "shell.svg" } },
    ], agents: [{ address: "t3", program: { agent: true, icon: "focused-agent.svg" } }],
  });
  assert.equal(toastIcon(view).glyph.icon, "focused-agent.svg");
  props.action.args.id = "shell";
  assert.equal(toastIcon(view).glyph.icon, "shell.svg");
  props.action = { name: "space.select", args: { id: "s" } };
  assert.equal(toastIcon(view).glyph.icon, "focused-agent.svg");
  props.action.args.id = "quiet";
  assert.equal(toastIcon(view).badge, null);
  props.icon = "supplied.svg";
  for (const [name, index, icon] of [
    ["space.select", 7, "focused-agent.svg"], ["space.select", 1, "focused-agent.svg"],
    ["tab.select", 2, "focused-agent.svg"], ["tab.select", 1, "shell.svg"],
    ["tab.select", 0, "supplied.svg"], ["space.select", 99, "supplied.svg"],
  ]) {
    props.action = { name, args: { index } };
    assert.equal(toastIcon(view).glyph.icon, icon);
  }
});

test("toast uses a leading agent name after exit and keeps system and login titles iconless", async () => {
  const props = { level: "info", action: { name: "agent.focus", args: { terminal: "gone" } } };
  const colors = toastColors("dark");
  const terminals = [{ address: "gone", state: "finished" }];
  const { view } = await open("toast", {}, { colors, props, terminals });
  for (const [title, icon] of [
    ["Antigravity finished", "icons/antigravity.svg"], ["AGY: done", "icons/antigravity.svg"],
    ["Codex finished", "icons/codex.svg"], ["Claude Code finished", "icons/claude.svg"],
    ["Devin finished", "mods/echo-agents/devin.svg"],
  ]) {
    props.title = title;
    const { glyph, badge } = toastIcon(view);
    assert.equal(glyph.icon, icon);
    assert.ok(badge);
  }
  props.icon = "  custom.svg  ";
  assert.equal(toastIcon(view).glyph.icon, "custom.svg");
  props.icon = "  ";
  for (const title of ["Workspace synced", "prod-box needs a login: run", "Codexample", "Updates for agy"]) {
    props.title = title;
    const { tile, badge } = toastIcon(view);
    assert.deepEqual(tile.styles.bg, [blendOpaque((title === "prod-box needs a login: run" ? colors.blocked : colors.accent) + "24", "#1a1a1d")]);
    assert.equal(badge, null);
  }
  terminals[0].state = "live";
  props.title = "Codex finished";
  assert.equal(toastIcon(view).badge, null, "a matched live target without an icon suppresses title guessing");
});

test("toast resolves a live Devin entry to its tinted SVG", async () => {
  const colors = toastColors("light");
  const { view } = await open("toast", {}, { colors, panes: [{ pane: "p1", terminal: "t1", app: "devin" }],
    props: { action: { name: "pane.focus", args: { pane: "p1" } }, level: "info" } });
  const { glyph, badge } = toastIcon(view);
  assert.deepEqual([glyph.nodeType, glyph.icon, glyph.styles.size, glyph.styles.text_color],
    ["svg", "mods/echo-agents/devin.svg", [20], [colors.foreground]]);
  assert.ok(badge);
});

test("card hover pauses the toast with a transparent dismiss button, and dismiss consumes the click", async () => {
  const colors = toastColors("dark");
  const { view, cx, stopped, timers, closed, runs } = await open("toast", {}, {
    colors, props: { action: { name: "tab.new" }, timeout: 4000 },
  });
  let notifications = 0;
  cx.notify = () => notifications++;
  const card = () => find(view.render(), "notification-card");
  const hover = value => card().handlers.on_hover(value, cx);
  const dismiss = () => find(card(), "notification-dismiss");
  const glyph = () => dismiss().childrenList[0];
  assert.deepEqual([dismiss().styles.bg, glyph().styles.text_color, glyph().styles.opacity], [undefined, [colors.dim], [0.5]]);
  hover(false);
  hover(true);
  hover(true);
  assert.equal(notifications, 1);
  assert.ok(timers[0].cancelled);
  timers[0].fire();
  assert.deepEqual(closed, []);
  const wash = view.render().childrenList[0].childrenList.find(el => el.styles.bg?.[0] === colors.hover);
  assert.deepEqual([wash.styles.inset, wash.styles.rounded], [[1], [29]]);
  assert.deepEqual(dismiss().styles.mr, [6]);
  assert.deepEqual([dismiss().styles.size, dismiss().styles.bg, dismiss().styles.border_color, glyph().styles.text_color, glyph().styles.opacity],
    [[24], undefined, ["#00000000"], [colors.dim], [0.78]]);
  hover(false);
  assert.equal(notifications, 2);
  assert.equal(dismiss().styles.bg, undefined);
  dismiss().handlers.on_mouse_down({}, cx);
  assert.equal(stopped(), 1);
  dismiss().handlers.on_click({}, cx);
  assert.equal(stopped(), 2);
  assert.deepEqual(closed, ["overlay"]);
  assert.ok(timers[0].cancelled);
  assert.deepEqual(runs, []);
});

test("the toast dismiss well responds only to direct hover in both appearances and accessibility modes", async () => {
  for (const mode of ["dark", "light"]) {
    const colors = toastColors(mode), dark = mode === "dark";
    for (const system of [{}, { increaseContrast: true }, { reduceTransparency: true }]) {
      const { view, cx, timers } = await open("toast", { [toastSystem]: system }, { colors });
      const solid = system.increaseContrast || system.reduceTransparency;
      const fill = solid ? colors.selected : dark ? "#00000052" : "#0000001a";
      const rim = solid ? colors.border : dark ? "#ffffff26" : "#00000014";
      const ink = solid ? colors.foreground : dark ? "#f5f5f7" : "#1d1d1f";
      const card = () => find(view.render(), "notification-card");
      const button = () => find(card(), "notification-dismiss");
      const appearance = () => {
        const { styles, childrenList: [glyph] } = button();
        return [styles.bg, styles.border_color, glyph.styles.text_color, glyph.styles.opacity];
      };
      const atRest = opacity => [undefined, ["#00000000"], [colors.dim], [opacity]];
      assert.deepEqual(appearance(), atRest(0.5));
      assert.deepEqual(button().styles.border_1, []);
      const backup = button().styles.hover[0](element()).styles;
      const pressed = button().styles.active[0](element()).styles;
      assert.deepEqual([backup.bg, backup.border_color], [[fill], [rim]]);
      assert.deepEqual([pressed.bg, pressed.border_color], [
        [solid ? colors.selected : dark ? "#0000006e" : "#00000028"],
        [solid ? colors.border : dark ? "#ffffff36" : "#00000022"],
      ]);
      card().handlers.on_hover(true, cx);
      assert.deepEqual(appearance(), atRest(0.78));
      button().handlers.on_hover(true, cx);
      assert.deepEqual(appearance(), [[fill], [rim], [ink], [1]]);
      button().handlers.on_hover(false, cx);
      assert.deepEqual(appearance(), atRest(0.78));
      assert.equal(timers.length, 1, "leaving the button keeps the card countdown paused");
      button().handlers.on_hover(true, cx);
      card().handlers.on_hover(false, cx);
      assert.deepEqual(appearance(), atRest(0.5));
      assert.equal(timers.length, 2);
      view.close();
    }
  }
});

test("toast card dispatches its action through the inspector and dismisses once", async () => {
  const env = await open("toast", { layout: "echo" }, {
    terminals: [{ address: "t1", state: "live" }], panes: [{ terminal: "t1", tab: "tab" }],
    spaces: [{ id: "space", active: true, tabs: [{ id: "tab" }] }],
    props: { action: { name: "terminal.peek", args: { terminal: "t1" } } },
  });
  const card = find(env.view.render(), "notification-card");
  card.handlers.on_click({}, env.cx);
  card.handlers.on_click({}, env.cx);
  assert.deepEqual(plain(env.runs), [["space.select", { id: "space" }]]);
  assert.equal(env.overlays.length, 1);
  assert.equal(env.overlays[0].props.terminal, "t1");
  assert.deepEqual(env.closed, ["overlay"]);
});

test("login toast copies the machine command from its crystal pill and cleans up pending timers", async () => {
  const colors = toastColors("light");
  const { view, cx, stopped, timers, runs, closed } = await open("toast", {}, {
    colors, props: { body: "work-1 needs login; run hc machine login work-1", action: { name: "tab.new" }, timeout: 4000 },
  });
  const clipboard = [];
  cx.write_to_clipboard = text => clipboard.push(text);
  const button = () => find(view.render(), "notification-login-copy");
  const copy = button();
  assert.deepEqual([copy.styles.h, copy.styles.px, copy.styles.rounded, copy.styles.bg, copy.styles.border_color,
    copy.styles.text_size, copy.styles.font_medium], [[22], [9], [11], ["#ffffff"], ["#00000018"], [11.5], []]);
  assert.equal(copy.childrenList[0].childrenList.length, 3);
  assert.deepEqual(words(find(copy, "notification-copied-live")), ["Copy"]);
  copy.handlers.on_mouse_down({}, cx);
  assert.equal(stopped(), 1);
  copy.handlers.on_click({}, cx);
  assert.equal(stopped(), 2);
  assert.deepEqual(clipboard, ["hc machine login work-1"]);
  const after = button();
  assert.deepEqual(words(find(after, "notification-copied-live")), ["Copied"]);
  assert.deepEqual(words(find(after, "notification-copied-previous")), ["Copy"]);
  assert.deepEqual([runs, closed], [[], []]);
  const prime = id => {
    find(view.render(), id).handlers.on_size_change({}, cx);
    timers.at(-1).fire();
  };
  prime("notification-copied-fade-1");
  const fade = timers.at(-1);
  prime("notification-enter");
  find(view.render(), "notification-dismiss").handlers.on_click({}, cx);
  const exit = timers.at(-1);
  view.close();
  for (const timer of [timers[0], fade, exit]) {
    assert.ok(timer.cancelled);
    timer.fire();
  }
  assert.deepEqual(closed, []);
});

test("fitHeight banner grows from 60 px and keeps the complete title and body", async () => {
  const props = { title: "One\r\nTwo", body: "Three\nFour" };
  const { view } = await open("toast", {}, { props });
  const card = () => find(view.render(), "notification-card");
  const text = () => card().childrenList.at(-2).childrenList;
  assert.deepEqual(card().styles.size_full, []);
  assert.deepEqual(words(card()), ["One", "Three"]);
  assert.ok(text().every(line => line.styles.truncate));
  props.fitHeight = true;
  const styles = card().styles;
  assert.deepEqual(view.render().childrenList[0].styles.rounded, [22]);
  assert.deepEqual(toastIcon(view).tile.styles.rounded, [10]);
  assert.deepEqual([styles.w_full, styles.min_h, styles.flex_none, styles.py, styles.size_full], [[], [60], [], [10], undefined]);
  assert.deepEqual(words(card()), [props.title, props.body]);
  assert.ok(text().every(line => line.styles.truncate === undefined));
});

const codex = { key: "codex", name: "Codex", agent: true };
const shell = { key: "zsh", name: "Zsh" };
const autoTab = { id: "tab-4", name: "4", named: false };
const busySpace = tabs => ({ id: "busy", name: "Current Work", status: "idle", active: true, tabs });

function titleCell(env, id = autoTab.id) {
  const row = find(env.view.render(), `pk-${id}`);
  assert.ok(row);
  return {
    title: row.childrenList[1].childrenList[0],
    tooltip: row.childrenList[1].styles.tooltip[0],
    details: row.childrenList.slice(2).flatMap(el => el.childrenList),
  };
}

function applyFilter(env, text) {
  env.input.text = text;
  env.inputEvents.get("change")({}, env.cx);
}

function pickerGroups(view) {
  return Array.from(view.rows().filter(row => row.kind === "head"), row => row.w.name);
}

const listChildren = list => list.childrenList.filter(el => el.elementId !== "pk-selection");

function finishDrill(env) {
  env.timers.at(-1).fire();
  const list = find(env.view.render(env.cx), "pk-list");
  const seed = list?.childrenList.find(el => /^pk-drill-fade-/.test(el.elementId ?? ""));
  if (seed) {
    seed.handlers.on_size_change({}, env.cx);
    env.timers.at(-1).fire();
  }
}

test("picker keeps the current quiet space first and opens on its active tab", async () => {
  const spaces = [
    { id: "working", name: "Working Space", status: "working", tabs: [{ id: "working-tab", name: "Running" }] },
    { id: "blocked", name: "Blocked Space", status: "blocked", tabs: [{ id: "blocked-tab", name: "Waiting" }] },
    { id: "earlier", name: "Other Quiet Space", tabs: [{ id: "earlier-tab", name: "Earlier work" }] },
    { id: "current", name: "Current Quiet Space", active: true, tabs: [
      { id: "first-tab", name: "First draft" },
      { id: "active-tab", name: "Active draft", active: true },
    ] },
  ];
  const { view } = await open("picker", { [MACHINES]: [] }, { spaces });
  const frame = view.render();
  assert.equal(listChildren(find(frame, "pk-list"))[0].childrenList[1].childrenList[0], "Current Quiet Space");
  assert.deepEqual(pickerGroups(view), ["Current Quiet Space", "Blocked Space", "Working Space"]);
  assert.equal(view.at, 1);
  assert.ok(find(frame, "pk-selection").styles.bg);
  assert.deepEqual(find(frame, "pk-active-tab").styles.aria_active_descendant, []);
  assert.equal(find(frame, "pk-active-tab").styles.bg, undefined);
  assert.equal(find(frame, "pk-first-tab").styles.aria_active_descendant, undefined);
  assert.match(find(frame, "pk-earlier").childrenList[1].childrenList.at(-1), /^Earlier — 1 Quiet Space$/);

  spaces.splice(2, 1);
  assert.equal(find(view.render(), "pk-earlier"), null);
});

test("picker pins the current busy workspace when it has a matching tab", async () => {
  for (const status of ["idle", "working", "done"]) {
    const spaces = [
      { id: "other", name: "Other Space", status: "working", tabs: [{ id: "other-tab", name: "Shared Research" }] },
      { id: "blocked", name: "Blocked Space", status: "blocked",
        tabs: [{ id: "blocked-tab", name: "Shared Research Exclusive" }] },
      { id: "current", name: "Current Busy Space", status, active: true,
        tabs: [{ id: "current-tab", name: "Shared Research Active", active: true }] },
    ];
    const env = await open("picker", { [MACHINES]: [] }, { spaces });
    for (const filter of ["", "shared research"]) {
      if (filter) applyFilter(env, filter);
      const frame = env.view.render();
      assert.equal(listChildren(find(frame, "pk-list"))[0].childrenList[1].childrenList[0], "Current Busy Space", status);
      assert.deepEqual(pickerGroups(env.view), ["Current Busy Space", "Blocked Space", "Other Space"], status);
      assert.equal(env.view.at, 0);
      assert.ok(find(frame, "pk-selection").styles.bg);
      assert.deepEqual(find(frame, "pk-current-tab").styles.aria_active_descendant, []);
    }
    applyFilter(env, "exclusive");
    assert.deepEqual(pickerGroups(env.view), ["Blocked Space"], status);
    const frame = env.view.render();
    assert.equal(find(frame, "pk-current-tab"), null);
    assert.ok(find(frame, "pk-selection").styles.bg);
    assert.deepEqual(find(frame, "pk-blocked-tab").styles.aria_active_descendant, []);
  }
});

test("picker renders and updates the cleaned live title and keeps a distinct agent label", async () => {
  const pane = { tab: autoTab.id, title: "✦ [ ! ] Build Test Matrix ", program: codex, focused: true };
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([autoTab])], panes: [pane], agents: [{ tab: autoTab.id, address: "lead", program: codex }],
  });
  const before = env.paneReads();
  assert.deepEqual(titleCell(env), { title: "Build Test Matrix", tooltip: "Build Test Matrix", details: ["Codex"] });
  assert.equal(env.paneReads() - before, 1);
  pane.title = "✦ [ . ] Verify Test Matrix";
  assert.equal(titleCell(env).title, "Verify Test Matrix");
});

test("picker rejects generic terminal titles, deduplicates the program, and retains the team count", async () => {
  const pane = { tab: autoTab.id, terminal: "t47", program: codex };
  const lead = { tab: autoTab.id, address: "t47", program: codex };
  const terminals = [
    { state: "live", address: "t48", parent: "t47" },
    { state: "live", address: "t49", parent: "t48" },
    { state: "finished", address: "t50", parent: "t47" },
  ];
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([autoTab])], panes: [pane], agents: [lead], terminals,
  });
  for (const title of ["", "   ", "~/repo", "✦ /private/tmp/repo", "C:\\Work\\repo", "user@host", "t47", "Codex", "CODEX"]) {
    pane.title = title;
    assert.deepEqual(titleCell(env), { title: "Codex", tooltip: "Codex", details: ["+2"] }, title);
  }
  pane.title = "Runtime Check";
  assert.deepEqual(titleCell(env).details, ["Codex", "+2"]);
  terminals.length = 0;
  pane.title = "/repo";
  assert.deepEqual(titleCell(env).details, []);
  lead.program = shell;
  pane.program = shell;
  assert.deepEqual(titleCell(env), { title: "Zsh", tooltip: "Zsh", details: [] });
});

test("picker preserves custom names and file or diff titles", async () => {
  const fileMods = ["better-files", "echo-files", "echo-git"];
  const tabs = [{ id: "named", name: "Release checklist", named: true },
    ...fileMods.map((mod, index) => ({ id: mod, name: `file-${index}.md`, named: false }))];
  const panes = tabs.map(tab => ({ tab: tab.id, program: codex, title: "Session Title" }));
  fileMods.forEach((mod, index) => { panes[index + 1].mod = mod; });
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [busySpace(tabs)], panes });
  for (const tab of tabs) assert.equal(titleCell(env, tab.id).title, tab.name);
});

test("picker follows the lead-pane order and searches every pane in a split", async () => {
  const panes = [
    { tab: autoTab.id, title: "First Shell", program: shell },
    { tab: autoTab.id, title: "Focused Shell", program: { key: "fish", name: "Fish" } },
    { tab: autoTab.id, title: "First Agent", program: codex },
    { tab: autoTab.id, title: "Focused Agent", app: "pi", program: { key: "pi", name: "Pi" }, focused: true },
  ];
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([autoTab])], panes,
    agents: [{ tab: autoTab.id, program: codex }, { tab: autoTab.id, program: { name: "Pi" } }],
  });
  assert.deepEqual(titleCell(env), { title: "Focused Agent", tooltip: "Focused Agent", details: ["Codex · Pi"] });
  applyFilter(env, "fIrSt sHeLl");
  assert.equal(titleCell(env).title, "Focused Agent");
  applyFilter(env, "Fish");
  assert.equal(titleCell(env).title, "Focused Agent");
  applyFilter(env, "");
  panes[3].focused = false;
  panes[1].focused = true;
  assert.equal(titleCell(env).title, "First Agent");
  panes.length = 2;
  assert.equal(titleCell(env).title, "Focused Shell");
  panes[1].focused = false;
  assert.equal(titleCell(env).title, "First Shell");
});

test("Picker and Toast keep the background split's last focused agent until it moves", async () => {
  const saved = { "echo-tabs.focused-panes": { [autoTab.id]: "b" }, [MACHINES]: [] };
  const panes = [
    { tab: autoTab.id, pane: "a", terminal: "t1", title: "First", program: { agent: true, icon: "first.svg" } },
    { tab: autoTab.id, pane: "b", terminal: "t2", title: "Second", program: { agent: true, icon: "second.svg" } },
  ];
  const fixtures = { spaces: [busySpace([autoTab])], panes };
  const picker = await open("picker", saved, fixtures);
  const toast = await open("toast", saved, { ...fixtures, props: { level: "info", action: { name: "tab.select", args: { id: autoTab.id } } } });
  assert.equal(titleCell(picker).title, "Second");
  assert.equal(toastIcon(toast.view).glyph.icon, "second.svg");
  panes[1].tab = "elsewhere";
  assert.equal(titleCell(picker).title, "First");
  assert.equal(toastIcon(toast.view).glyph.icon, "first.svg");
});

test("picker uses focused agent records when pane metadata is missing", async () => {
  const tab = { ...autoTab, name: "tb40", named: undefined };
  const panes = [];
  const agents = [
    { tab: tab.id, title: "First Report", program: { name: "Pi" } },
    { tab: tab.id, title: "Focused Report", program: codex, focused: true },
  ];
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [busySpace([tab])], panes, agents });
  assert.equal(titleCell(env).title, "Focused Report");
  agents[1].focused = false;
  assert.equal(titleCell(env).title, "First Report");
  agents.length = 0;
  assert.equal(titleCell(env).title, "Terminal");
});

test("picker filters quiet tabs by visible and raw title, space, and agent fields, then submits the match", async () => {
  const fixtures = {
    spaces: [
      busySpace([{ id: "other", name: "Unrelated" }]),
      { id: "quiet", name: "QA Scratch", tabs: [autoTab] },
    ],
    panes: [{ tab: autoTab.id, title: "✦ [ ! ] Render Inventory", program: shell }],
    agents: [{ tab: autoTab.id, title: "Background Report", program: codex }],
  };
  const env = await open("picker", { [MACHINES]: [] }, fixtures);
  assert.equal(find(env.view.render(), `pk-${autoTab.id}`), null);
  assert.ok(find(env.view.render(), "pk-earlier"));
  for (const filter of ["render inventory", "4", "qa scratch", "qa scratch 4", "coDEX", "background report"]) {
    applyFilter(env, filter);
    assert.equal(titleCell(env).title, "Render Inventory");
    assert.equal(find(env.view.render(), "pk-other"), null);
  }
  env.inputEvents.get("submit")({}, env.cx);
  assert.deepEqual(env.closed, ["overlay"]);
  assert.equal(env.runs.length, 1);
  assert.equal(env.runs[0][0], "tab.select");
  assert.equal(env.runs[0][1].id, autoTab.id);
});

test("new-menu shows a registered Devin agent through the adaptive svg icon", async () => {
  const devin = {
    key: "devin", name: "Devin", icon: "mods/echo-agents/devin.svg",
    run: ["devin"], match: ["devin-cli"], tint: true, installed: true,
  };
  const env = await open("new-menu", { [AGENTS]: { "": [devin] } });
  const row = find(env.view.render(), "devin");
  assert.ok(row, "the Devin launcher row renders");
  const glyphs = [];
  (function collect(node) {
    if (node?.icon === devin.icon) glyphs.push(node);
    for (const child of node?.childrenList ?? []) collect(child);
  })(row);
  assert.ok(glyphs.some(node => node.nodeType === "svg"), "tint:true uses svg()");
  assert.ok(!glyphs.some(node => node.nodeType === "image"), "the adaptive icon is not rasterized");
});

test("picker cleans Devin titles, labels the summary Devin, and filters the fallback agent shape", async () => {
  const fallback = { key: "agent", name: "Agent", agent: true };
  const title = "✦ [ ! ] devin: Learn How to Create a Mod";
  const panes = [{ tab: autoTab.id, title, program: { ...fallback }, app: "devin", focused: true }];
  const agents = [{ tab: autoTab.id, title, program: { ...fallback }, app: "devin", focused: true }];
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([autoTab])], panes, agents,
  });
  assert.deepEqual(titleCell(env), {
    title: "Learn How to Create a Mod",
    tooltip: "Learn How to Create a Mod",
    details: ["Devin"],
  });
  applyFilter(env, "devin");
  assert.equal(titleCell(env).title, "Learn How to Create a Mod", "the fallback agent is searchable as Devin");

  panes[0].title = "devin: ~/repo";
  agents[0].title = "devin: ~/repo";
  applyFilter(env, "");
  assert.equal(titleCell(env).title, "Devin", "a Devin-prefixed path falls back to the program name");
  panes[0].title = "PR #5: HIG";
  agents[0].title = "PR #5: HIG";
  assert.equal(titleCell(env).title, "PR #5: HIG", "unrelated colons are preserved");
});

test("New Tab menu wraps keyboard selection, skips unavailable agents, and keeps number shortcuts", async () => {
  const entries = [agent("One"), agent("Two"), { ...agent("Unavailable"), installed: false }];
  const env = await open("new-menu", {}, { props: { agents: entries } });
  const render = () => env.view.render();
  const key = key => render().handlers.on_key_down({ keystroke: key }, env.cx);
  assert.equal(render().styles.h[0], 260);
  const terminalRow = find(render(), "terminal");
  assert.equal(terminalRow.styles.h[0], 30);
  assert.deepEqual([terminalRow.styles.px, terminalRow.styles.gap], [[8], [9]]);
  assert.equal(find(render(), "Unavailable").handlers.on_hover, undefined);
  key("up");
  let frame = render();
  assert.equal(find(frame, "new-menu-highlight").styles.bg[0], "#444444");
  assert.deepEqual(find(frame, "worktree-open").styles.aria_active_descendant, []);
  assert.equal(find(frame, "worktree-open").styles.bg, undefined);
  key("down");
  frame = render();
  assert.equal(find(frame, "new-menu-highlight").styles.bg[0], "#444444");
  assert.deepEqual(find(frame, "new-menu-highlight").styles.top, [5]);
  assert.deepEqual(find(frame, "terminal").styles.aria_active_descendant, []);
  find(render(), "Two").handlers.on_hover(true, env.cx);
  key("down");
  frame = render();
  assert.equal(find(frame, "Two").styles.aria_active_descendant, undefined);
  assert.equal(find(frame, "Two").styles.bg, undefined);
  assert.deepEqual(find(frame, "space").styles.aria_active_descendant, []);
  assert.ok(find(frame, "new-menu-highlight").styles.bg);
  key("2");
  assert.equal(env.runs[0][0], "tab.new");
  assert.equal(env.runs[0][1].name, "Two");
  assert.deepEqual(env.closed, ["overlay"]);

  const large = await open("new-menu", {}, { props: { agents: Array.from({ length: 20 }, (_, i) => agent("Agent" + i)) } });
  const largeFrame = large.view.render();
  assert.deepEqual(largeFrame.styles.h, [492]);
  const largeList = find(largeFrame, "new-menu-agents");
  assert.ok(largeList.styles.overflow_y_scroll);
  assert.deepEqual(largeList.styles.px, [5], "scrolling agent list keeps symmetric horizontal inset");
  assert.equal(largeList.styles.pr, undefined, "no extra right-only scrollbar gutter");
  assert.ok(find(largeFrame, "worktree-open"));
});

test("New Tab renders a terminal glyph for an agent without an icon", async () => {
  const env = await open("new-menu", {}, { props: { agents: [agent("Iconless")] } });
  const row = find(env.view.render(), "Iconless");
  assert.equal(row.childrenList[0].icon, "mods/echo-icons/ui/terminal.svg");
  assert.ok(row.childrenList.every(child => child != null));
  row.handlers.on_click({}, env.cx);
  assert.equal(env.runs[0][1].name, "Iconless");
});

test("Search finds a nested live headless agent and opens its Peek Sheet", async () => {
  const space = busySpace([autoTab]);
  const root = { address: "parent", tab: autoTab.id, program: codex };
  const env = await open("picker", { [MACHINES]: [], layout: "echo" }, {
    spaces: [space], agents: [root], panes: [{ tab: autoTab.id, terminal: "parent", title: "Parent" }],
    terminals: [
      { address: "parent", state: "live" },
      { address: "first", parent: "parent", state: "live", name: "First" },
      { address: "nested", parent: "first", state: "live", name: "Nested worker", program: codex },
      { address: "stopped", parent: "parent", state: "ended", name: "Nested old" },
      { address: "outside", parent: "unknown", state: "live", name: "Nested outside" },
    ],
  });
  applyFilter(env, "nested");
  const frame = env.view.render();
  assert.ok(find(frame, "pk-sub-nested"));
  assert.equal(find(frame, "pk-sub-stopped"), null);
  assert.equal(find(frame, "pk-sub-outside"), null);
  env.inputEvents.get("submit")({}, env.cx);
  assert.deepEqual(env.closed, ["overlay"]);
  assert.equal(env.overlays[0].mod, "echo-agents");
  assert.equal(env.overlays[0].props.role, "peek-sheet");
  assert.equal(env.overlays[0].props.terminal, "nested");
});

test("Search reveals the complete Earlier row at a viewport edge, with one hover selection", async () => {
  const current = busySpace(Array.from({ length: 9 }, (_, i) => ({ id: `tab-${i}`, name: `Tab ${i}`, active: i === 0 })));
  const quiet = { id: "quiet", name: "Quiet", tabs: [{ id: "quiet-tab", name: "Other" }] };
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [current, quiet] });
  const render = () => env.view.render();
  const key = key => render().handlers.on_key_down({ keystroke: key }, env.cx);
  find(render(), "pk-list-viewport").handlers.on_size_change({ height: 140 }, env.cx);
  for (let i = 0; i < 9; i++) key("down");
  const earlier = () => find(render(), "pk-earlier");
  const button = () => earlier().childrenList[1];
  assert.equal(earlier().styles.top[0] + earlier().styles.h[0], 140 - 16);
  assert.ok(find(render(), "pk-fade-bottom"));
  assert.match(button().childrenList[0].icon, /chevron-right/);
  assert.ok(find(render(), "pk-selection").styles.bg);
  assert.deepEqual(button().styles.aria_active_descendant, []);
  key("down");
  find(render(), "pk-new").handlers.on_hover(true, env.cx);
  assert.equal(button().styles.aria_active_descendant, undefined);
  assert.deepEqual(find(render(), "pk-new").styles.aria_active_descendant, []);
  button().handlers.on_click({}, env.cx);
  assert.match(button().childrenList[0].icon, /chevron-down/);
  assert.equal(env.view.showEarlier, true);
});

function navigatePicker(env, height) {
  find(env.view.render(), "pk-list-viewport").handlers.on_size_change({ height }, env.cx);
  return key => {
    env.view.render().handlers.on_key_down({ key }, env.cx);
    return env.view.render();
  };
}

function selectedBounds(frame, id) {
  const row = listChildren(find(frame, "pk-list")).find(row => find(row, id));
  assert.ok(row && find(row, id).styles.aria_active_descendant && find(frame, "pk-selection").styles.bg, `${id} is visible and selected`);
  const top = row.styles.top[0];
  return { top, bottom: top + row.styles.h[0] };
}

test("arrow navigation keeps Space titles visible, clears the fades and stays put inside the reveal band", async () => {
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([{ id: "a", name: "A", active: true }]),
      { id: "middle", name: "Middle Space", status: "idle", tabs: [{ id: "b", name: "B" }] },
      { id: "last", name: "Last Space", status: "idle", tabs: [{ id: "c", name: "C" }] }],
    panes: [{ tab: "b", terminal: "parent" }],
    terminals: [{ address: "child", parent: "parent", state: "live", name: "Worker" }],
  });
  const height = 146, key = navigatePicker(env, height);
  const headerTop = (frame, name) => find(frame, "pk-list").childrenList
    .find(row => words(row).includes(name)).styles.top[0];
  key("down");
  let frame = key("down");
  assert.equal(selectedBounds(frame, "pk-sub-child").bottom, height - 16);
  assert.ok(headerTop(frame, "Middle Space") >= 16);
  assert.ok(find(frame, "pk-fade-bottom"));
  frame = key("down");
  assert.equal(selectedBounds(frame, "pk-c").bottom, height - 16);

  frame = key("up");
  assert.equal(headerTop(frame, "Middle Space"), 16);
  assert.ok(find(frame, "pk-fade-top"));
  assert.ok(selectedBounds(frame, "pk-sub-child").bottom <= height - 16);
  const offset = env.view.scroll;
  frame = key("up");
  assert.ok(selectedBounds(frame, "pk-b").top >= 16);
  assert.equal(env.view.scroll, offset);
  frame = key("up");
  selectedBounds(frame, "pk-a");
  assert.equal(headerTop(frame, "Current Work"), 0);
  assert.equal(env.view.scroll, 0);
  assert.equal(find(frame, "pk-fade-top"), null);

  for (let i = 0; i < 4; i++) frame = key("down");
  assert.equal(selectedBounds(frame, "pk-new").bottom, height - 16);
  assert.ok(find(frame, "pk-fade-bottom"));
  frame = key("down");
  assert.equal(selectedBounds(frame, "pk-space-here").bottom, height);
  assert.equal(env.view.scroll, 3 * 30 + 6 * 34 - height);
  assert.equal(find(frame, "pk-fade-bottom"), null);
});

test("tall Spaces reveal the selected tab with clearance, then use whole-row bounds in a short viewport", async () => {
  const tabs = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: `Tab ${i}`, active: i === 0 }));
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [busySpace(tabs)] });
  const height = 108, key = navigatePicker(env, height);
  let frame;
  for (let i = 0; i < 8; i++) frame = key("down");
  assert.equal(selectedBounds(frame, "pk-8").bottom, height - 16);
  assert.equal(words(find(frame, "pk-list")).includes("Current Work"), false);
  assert.ok(find(frame, "pk-fade-bottom"));
  key("up");
  frame = key("up");
  assert.equal(selectedBounds(frame, "pk-6").top, 16);
  assert.ok(find(frame, "pk-fade-top"));

  const short = navigatePicker(env, 48);
  assert.equal(selectedBounds(short("down"), "pk-7").bottom, 48);
  assert.equal(selectedBounds(short("up"), "pk-6").top, 0);
});

test("picker keeps the final action mounted through fractional shrink and spring growth", async () => {
  const tabs = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: `Tab ${i}`, active: i === 0 }));
  for (const zoom of [1, 1.2]) {
    const remotes = ["studio", "cdown-nucboxg3-plus"];
    const env = await open("picker", { [MACHINES]: remotes }, { spaces: [busySpace(tabs)], zoom });
    const draw = () => env.view.render({ ...env.cx, timer: { after: assert.fail }, notify: assert.fail });
    let notifications = 0;
    env.cx.notify = () => { notifications++; };
    const viewport = () => find(draw(), "pk-list-viewport");
    const measure = h => viewport().handlers.on_size_change({ height: h * zoom }, env.cx);
    assert.deepEqual(viewport().styles.h, [356]);
    measure(220);
    assert.equal(env.view.listHeight, 220, "short window clamps immediately on open");
    measure(356);
    find(draw(), "picker-enter").handlers.on_size_change({}, env.cx);
    env.timers.at(-1).fire();
    draw();
    applyFilter(env, "no match");
    assert.deepEqual(viewport().styles.h, [170]);
    let before = notifications;
    for (const h of [169.4, 169.99, 170]) {
      measure(h);
      const list = find(draw(), "pk-list");
      assert.deepEqual(Array.from(listChildren(list), row => row.elementId),
        ["pk-empty", "pk-new", "pk-space-here", "pk-space-studio", "pk-space-cdown-nucboxg3-plus"]);
      assert.equal(viewport().handlers.on_scroll_wheel, undefined);
      assert.equal(notifications, before);
    }
    env.store.set(MACHINES, [...remotes, "office"]);
    assert.deepEqual(viewport().styles.h, [204]);
    for (const h of [175, 195]) {
      measure(h);
      assert.equal(env.view.listHeight, undefined);
      assert.ok(find(draw(), "pk-space-office"));
      assert.equal(viewport().handlers.on_scroll_wheel, undefined);
      assert.equal(notifications, before);
    }
    const settle = env.timers.at(-1);
    measure(203.8);
    assert.equal(settle.cancelled, true);
    assert.equal(notifications, before);

    env.store.set(MACHINES, remotes);
    measure(170);
    applyFilter(env, "");
    assert.deepEqual(viewport().styles.h, [356]);
    before = notifications;
    for (const h of [175, 195, 220]) {
      measure(h);
      assert.equal(env.view.listHeight, undefined);
      assert.equal(notifications, before);
    }
    assert.equal(env.timers.at(-1).ms, 260);
    env.timers.at(-1).fire();
    assert.equal(env.view.listHeight, 220);
    assert.equal(notifications, before + 1);
    assert.equal(typeof viewport().handlers.on_scroll_wheel, "function");
    assert.equal(find(draw(), "pk-list").handlers.on_scroll_wheel, undefined);
    measure(220);
    assert.equal(notifications, before + 1);

    applyFilter(env, "no match");
    measure(170);
    applyFilter(env, "");
    find(draw(), "pk-viewport-grow-356").handlers.on_size_change({}, env.cx);
    const stationary = env.timers.at(-1);
    stationary.fire();
    assert.equal(env.view.listHeight, 170, "parent can constrain growth without a new size event");
    applyFilter(env, "no match");
    measure(170);
    applyFilter(env, "");
    measure(175);
    const closing = env.timers.at(-1);
    env.view.close();
    assert.equal(closing.cancelled, true);
  }
});

test("wheel deltas retain fractional offsets and use the original one-pixel fade thresholds", async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: `Tab ${i}`, active: i === 0 }));
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [busySpace(tabs)] });
  const render = () => env.view.render(), height = 108;
  find(render(), "pk-list-viewport").handlers.on_size_change({ height }, env.cx);
  const wheel = y => {
    find(render(), "pk-list-viewport").handlers.on_scroll_wheel({ delta: { y } }, env.cx);
    return render();
  };
  assert.equal(find(wheel(-1), "pk-fade-top"), null);
  assert.ok(find(wheel(-0.25), "pk-fade-top"));
  assert.equal(env.view.scroll, 1.25);
  const frame = wheel(-40);
  assert.equal(find(frame, "pk-0"), null, "the partially clipped selected tab stays offscreen");
  assert.ok(find(frame, "pk-1"));
  render();
  assert.equal(env.view.scroll, 41.25);
  const max = 30 + (tabs.length + 2) * 34 - height;
  assert.equal(find(wheel(-max), "pk-fade-bottom"), null);
  assert.equal(env.view.scroll, max);
  assert.equal(find(wheel(1), "pk-fade-bottom"), null);
  assert.ok(find(wheel(0.25), "pk-fade-bottom"));
  assert.equal(env.view.scroll, max - 1.25);
  wheel(max);
  assert.equal(env.view.scroll, 0);
});

test("Search renders only whole rows and marks file tabs without agent status", async () => {
  const current = busySpace(Array.from({ length: 8 }, (_, i) => ({
    id: `tab-${i}`, name: `Tab ${i}`, active: i === 0,
  })));
  const panes = [
    { tab: "tab-0", mod: "echo-files" },
    { tab: "tab-1", mod: "echo-git" },
  ];
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [current], panes });
  const frame = () => env.view.render();
  const list = () => find(frame(), "pk-list");
  const height = 108;
  find(frame(), "pk-list-viewport").handlers.on_size_change({ height }, env.cx);
  const file = find(list(), "pk-tab-0");
  const diff = find(list(), "pk-tab-1");
  assert.equal(file.childrenList[0].icon, "mods/echo-files/icons/file.svg");
  assert.equal(diff.childrenList[0].icon, file.childrenList[0].icon);
  assert.deepEqual(words(file).slice(-1), ["File"]);
  assert.equal(find(list(), "pk-tab-2"), null, "the otherwise partially visible third row is omitted");

  find(frame(), "pk-list-viewport").handlers.on_scroll_wheel({ delta: { y: -35 } }, env.cx);
  assert.equal(find(list(), "pk-tab-0"), null, "a partially visible top row is omitted too");
  assert.ok(find(list(), "pk-tab-2"));
  for (const row of list().childrenList) {
    assert.ok(row.styles.top[0] >= 0);
    assert.ok(row.styles.top[0] + row.styles.h[0] <= height);
  }
});

test("Spotlight search opens focused, clears inline back to the active tab, and dismisses with ESC", async () => {
  const env = await open("picker", { [MACHINES]: [] }, { spaces: [
    busySpace([{ id: "first", name: "First" }, { id: "active", name: "Active", active: true }]),
    { id: "archive", name: "Archive", tabs: [{ id: "old", name: "Old" }] },
  ] });
  const draw = () => env.view.render();
  const bar = find(draw(), "pk-search-bar");
  assert.deepEqual(bar.styles.h, [46]);
  assert.deepEqual(bar.styles.border_b, [1]);
  assert.equal(bar.childrenList[0].icon, "mods/echo-icons/ui/search.svg");
  assert.deepEqual(find(bar, "pk-input-wrap").childrenList[0].styles.accessibility_label, ["Search"]);
  assert.equal(words(draw()).includes("Search"), false);
  const trailing = find(bar, "pk-search-trailing");
  assert.deepEqual(bar.childrenList.slice(2), [trailing]);
  assert.equal(trailing.styles.gap, undefined);
  const clearWrapEmpty = find(trailing, "picker-clear-wrap");
  assert.deepEqual(clearWrapEmpty.styles.w, [0]);
  assert.deepEqual(clearWrapEmpty.styles.opacity, [0]);
  applyFilter(env, "old");
  assert.ok(find(draw(), "pk-selection").styles.bg);
  assert.deepEqual(find(draw(), "pk-old").styles.aria_active_descendant, []);
  const clearWrapShown = find(draw(), "picker-clear-wrap");
  assert.deepEqual(clearWrapShown.styles.w, [30]);
  assert.deepEqual(clearWrapShown.styles.opacity, [1]);
  const clear = find(draw(), "picker-clear");
  assert.equal(clear.childrenList[0].icon, "mods/echo-pane/close.svg");
  const foci = env.input.foci;
  clear.handlers.on_click({}, env.cx);
  assert.equal(env.input.foci, foci + 1);
  assert.equal(env.input.value(), "");
  assert.equal(env.view.filter, "");
  assert.equal(env.view.at, null);
  assert.equal(env.view.scroll, 0);
  assert.equal(env.view.revealSelection, true);
  assert.equal(env.view.showEarlier, false);
  assert.ok(find(draw(), "pk-selection").styles.bg);
  assert.deepEqual(find(draw(), "pk-active").styles.aria_active_descendant, []);
  assert.equal(find(draw(), "pk-old"), null);
  const clearWrapCleared = find(draw(), "picker-clear-wrap");
  assert.deepEqual(clearWrapCleared.styles.w, [0]);
  assert.deepEqual(clearWrapCleared.styles.opacity, [0]);
  const esc = find(draw(), "picker-esc");
  assert.deepEqual(words(esc), ["ESC"]);
  esc.handlers.on_click({}, env.cx);
  assert.deepEqual(env.closed, ["overlay"]);
});

for (const dark of [false, true]) {
  const appearance = dark ? "dark" : "light";
  test(`Spotlight renders program glyphs, status pills and a stable selection rim in ${appearance} appearance`, async () => {
    const { colors } = JSON.parse(readFileSync(new URL(`../../../themes/echo-${appearance}.json`, import.meta.url)));
    const program = { ...codex, icon: "programs/codex.png" };
    const tabs = ["blocked", "done", "working", "idle"].map(status => ({
      id: status, status, active: status === "blocked", name: status + " | Current Work",
    }));
    const env = await open("picker", { [MACHINES]: [] }, {
      colors, spaces: [busySpace(tabs)],
      panes: [{ tab: "blocked", terminal: "root", program: { key: "agent" } },
        { tab: "done", app: "devin", mod: "echo-files" }],
      agents: [{ tab: "blocked", address: "root", program }],
      terminals: [{ address: "child", state: "live", parent: "root", title: "Worker", program },
        { address: "plain", state: "live", parent: "root", name: "Helper" }],
    });
    const draw = () => env.view.render();
    const frame = draw(), head = listChildren(find(frame, "pk-list"))[0];
    assert.deepEqual(head.styles.h, [30]);
    assert.deepEqual(head.childrenList.at(-1).styles.bg, [dark ? "#ffffff1c" : "#00000014"]);
    assert.deepEqual(words(head), ["C", "Current Work", "Current"]);
    assert.deepEqual(head.childrenList[0].styles.border_color, [colors.accent + "55"]);
    const blocked = find(frame, "pk-blocked"), done = find(frame, "pk-done");
    assert.equal(blocked.childrenList[0].icon, program.icon);
    assert.equal(blocked.childrenList[0].nodeType, "image");
    assert.deepEqual(blocked.childrenList[0].styles.size, [15]);
    assert.deepEqual(words(blocked), ["blocked", "Codex", "+2", "Needs You"]);
    assert.ok(blocked.childrenList[1].styles.font_semibold);
    assert.deepEqual(blocked.childrenList[1].styles.tooltip, [tabs[0].name]);
    assert.equal(done.childrenList[0].icon, "mods/echo-agents/devin.svg");
    assert.equal(done.childrenList[0].nodeType, "svg");
    for (const [row, label, fill, edge] of [
      [blocked, "Needs You", blendOpaque(colors.blocked + (dark ? "22" : "14"), dark ? "#1a1a1d" : "#ffffff"), colors.blocked + (dark ? "4c" : "3d")],
      [done, "Done", blendOpaque(colors.done + (dark ? "22" : "14"), dark ? "#1a1a1d" : "#ffffff"), colors.done + (dark ? "4c" : "3d")],
    ]) {
      const pill = row.childrenList.at(-1);
      assert.deepEqual(words(pill), [label]);
      assert.deepEqual(pill.styles.bg, [fill]);
      assert.deepEqual(pill.styles.border_color, [edge]);
      assert.deepEqual(pill.styles.rounded, [9]);
    }
    const working = find(frame, "pk-working"), idle = find(frame, "pk-idle");
    assert.equal(working.childrenList[0].icon, "mods/echo-icons/ui/terminal.svg");
    assert.equal(working.childrenList.at(-1).icon, "mods/echo-icons/ui/spinner.svg");
    assert.deepEqual(idle.childrenList.at(-1).styles.border_color, [colors.idle]);
    const child = find(frame, "pk-sub-child");
    assert.equal(child.childrenList[0].icon, program.icon);
    assert.deepEqual(child.childrenList[0].styles.size, [14]);
    assert.deepEqual(child.childrenList[1].styles.text_color, [colors.foreground]);
    assert.deepEqual(words(child), ["Worker", tabs[0].name, "Peek"]);
    assert.equal(find(frame, "pk-sub-plain").childrenList[0].icon, "mods/echo-pane/split-right.svg");
    const rim = dark ? "#ffffff22" : "#00000014";
    assert.deepEqual(find(frame, "pk-selection").styles.border_color, [rim]);
    const selection = find(frame, "pk-selection");
    assert.deepEqual(selection.styles.bg, [colors.selected]);
    assert.deepEqual(selection.styles.rounded, [14]);
    assert.deepEqual(blocked.styles.border_color, ["#00000000"]);
    assert.equal(blocked.styles.bg, undefined);
    assert.deepEqual(child.styles.border_color, ["#00000000"]);
    frame.handlers.on_key_down({ key: "down" }, env.cx);
    const next = draw(), previous = find(next, "pk-blocked"), selected = find(next, "pk-sub-child");
    assert.equal(previous.styles.bg, undefined);
    assert.equal(previous.styles.aria_active_descendant, undefined);
    assert.deepEqual(previous.styles.border_color, ["#00000000"]);
    assert.deepEqual(selected.styles.aria_active_descendant, []);
    assert.deepEqual(find(next, "pk-selection").styles.border_color, [rim]);
    assert.deepEqual(find(next, "pk-selection").styles.bg, [colors.selected]);
    for (const style of ["ml", "px", "gap", "border_1", "rounded"]) {
      assert.deepEqual(previous.styles[style], blocked.styles[style]);
      assert.deepEqual(selected.styles[style], child.styles[style]);
    }
    env.store.set("echo.system", { reduceTransparency: true });
    const solidFrame = draw();
    assert.deepEqual(find(solidFrame, "pk-selection").styles.border_color, ["#00000000"]);
    assert.deepEqual(find(solidFrame, "pk-selection").styles.bg, [colors.selected]);
    assert.deepEqual(find(solidFrame, "pk-sub-child").styles.aria_active_descendant, []);
  });
}

test("Space and tab guides align the three levels and stop at their own last child", async () => {
  const tabs = [{ id: "a", name: "Shared title" }, { id: "b", name: "Shared title" }];
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace(tabs), { id: "quiet", name: "Quiet", tabs: [{ id: "q", name: "Other" }] }],
    panes: tabs.map(tab => ({ tab: tab.id, terminal: tab.id })),
    terminals: [["first", "a"], ["second", "a"], ["third", "b"]].map(([address, parent]) =>
      ({ address, parent, state: "live", name: "Worker " + address })),
  });
  const list = () => find(env.view.render(), "pk-list");
  const branch = id => list().childrenList.find(row => find(row, id));
  function guide(node, geometry) {
    assert.ok(node.styles.absolute);
    for (const [property, value] of Object.entries(geometry)) assert.deepEqual(node.styles[property], [value], property);
    if ("bottom" in geometry && "top" in geometry) assert.equal(node.styles.h, undefined);
    if ("h" in geometry && "top" in geometry) assert.equal(node.styles.bottom, undefined);
  }
  const head = listChildren(list())[0];
  assert.deepEqual(head.styles.px, [14]);
  assert.deepEqual(head.childrenList[0].styles.size, [18]);
  const stem = head.childrenList.at(-1);
  guide(stem, { left: 22.5, bottom: 0, w: 1, h: 4 });
  function checkBranch(id, sub, outerEnd, innerEnd) {
    const row = branch(id), pill = find(row, id);
    assert.ok(row.styles.relative);
    assert.deepEqual(pill.styles.ml, [sub ? 54 : 30]);
    assert.ok(pill.styles.flex_1);
    assert.ok(pill.styles.h_full);
    assert.deepEqual(pill.styles.min_w, [0]);
    assert.equal(row.childrenList.at(-1), pill);
    assert.ok(pill.childrenList[0].icon);
    assert.deepEqual(row.childrenList[0].styles.bg, stem.styles.bg);
    guide(row.childrenList[0], { left: 22.5, top: 0, w: 1, ...outerEnd });
    if (sub) {
      guide(row.childrenList[1], { left: 46.5, top: 0, w: 1, ...innerEnd });
      guide(row.childrenList[2], { left: 46.5, top: 16.5, w: 7, h: 1 });
      assert.deepEqual(row.childrenList[1].styles.bg, stem.styles.bg);
      assert.deepEqual(row.childrenList[2].styles.bg, stem.styles.bg);
    }
  }
  const full = { bottom: 0 };
  checkBranch("pk-a", false, full);
  checkBranch("pk-sub-first", true, full, full);
  checkBranch("pk-sub-second", true, full, { h: 17.5 });
  checkBranch("pk-b", false, full);
  checkBranch("pk-sub-third", true, { h: 26 }, { h: 17.5 });
  for (const id of ["pk-earlier", "pk-new", "pk-space-here"]) {
    const row = branch(id);
    assert.equal(row.elementId, id);
    assert.equal(row.styles.ml, undefined);
  }
  applyFilter(env, "Worker");
  // Both parent tabs are hidden and have identical titles. Their guides still end separately.
  assert.equal(find(list(), "pk-a"), null);
  assert.equal(find(list(), "pk-b"), null);
  checkBranch("pk-sub-second", true, full, { h: 17.5 });
  checkBranch("pk-sub-third", true, { h: 26 }, { h: 17.5 });
  applyFilter(env, "Shared title");
  checkBranch("pk-b", false, { h: 26 });
});

test("keyboard selection and Return work across Earlier and empty states", async () => {
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([{ id: "root", name: "PR #5: HIG", active: true }]),
      { id: "quiet", name: "Quiet", tabs: [{ id: "old", name: "Task · Quiet" }] }],
    panes: [{ tab: "root", terminal: "parent" }],
    terminals: [{ address: "child", parent: "parent", title: "Worker", state: "live" }],
  });
  const draw = () => env.view.render();
  const key = key => draw().handlers.on_key_down({ key }, env.cx);
  assert.deepEqual(find(draw(), "pk-root").styles.aria_active_descendant, []);
  key("down");
  assert.deepEqual(find(draw(), "pk-sub-child").styles.aria_active_descendant, []);
  key("down");
  assert.deepEqual(find(draw(), "pk-earlier").childrenList[1].styles.aria_active_descendant, []);
  env.inputEvents.get("submit")({}, env.cx);
  assert.deepEqual(titleCell(env, "old"), { title: "Task", tooltip: "Task · Quiet", details: [] });
  applyFilter(env, "Quiet");
  assert.deepEqual(find(draw(), "pk-old").styles.aria_active_descendant, []);
  key("up");
  env.inputEvents.get("submit")({}, env.cx);
  assert.equal(find(draw(), "pk-old"), null);
  assert.equal(find(draw(), "pk-empty"), null);
  applyFilter(env, "missing");
  const list = find(draw(), "pk-list");
  assert.deepEqual(Array.from(listChildren(list), el => el.elementId), ["pk-empty", "pk-new", "pk-space-here"]);
  assert.deepEqual(words(listChildren(list)[0]), ["No matching tabs or agents"]);
  assert.deepEqual(find(list, "pk-new").styles.aria_active_descendant, []);
  key("up");
  assert.deepEqual(find(draw(), "pk-space-here").styles.aria_active_descendant, []);
  key("down");
  env.inputEvents.get("submit")({}, env.cx);
  assert.equal(env.runs[0][0], "tab.new");
});

test("Close Tab targets the selected tab and command-period dismisses without dispatching an action", async () => {
  const fixtures = {
    spaces: [busySpace([{ id: "active", name: "Active", active: true }, { id: "second", name: "Second" }])],
  };
  const env = await open("picker", { [MACHINES]: [] }, fixtures);
  const key = key => env.view.render().handlers.on_key_down({ key }, env.cx);
  key("down");
  key("ctrl-d");
  assert.deepEqual(env.closed, ["overlay"]);
  assert.equal(env.overlays.length, 1);
  assert.equal(env.overlays[0].props.role, "confirm-close");
  assert.equal(env.overlays[0].props.spaceId, "busy");
  assert.equal(env.overlays[0].props.tabId, "second");
  const empty = await open("picker", { [MACHINES]: [] }, fixtures);
  applyFilter(empty, "missing");
  empty.view.render().handlers.on_key_down({ key: "ctrl-d" }, empty.cx);
  assert.deepEqual(empty.closed, []);
  empty.view.render().handlers.on_key_down({ key: "cmd-." }, empty.cx);
  assert.deepEqual(empty.closed, ["overlay"]);
  assert.deepEqual(empty.overlays, []);
  assert.deepEqual(empty.runs, []);
});

test("viewport fades track the scroll limits and the proportional thumb hides on pointer exit", async () => {
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace(Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: `Tab ${i}` })))],
  });
  const viewport = () => find(env.view.render(), "pk-list-viewport");
  assert.equal(find(env.view.render(), "pk-footer"), null);
  assert.deepEqual(find(env.view.render(), "picker-card").styles.pb, [8]);
  assert.deepEqual(viewport().styles.h, [356]);
  assert.ok(find(viewport(), "pk-8"), "the ninth complete tab fits in the reclaimed height");
  assert.equal(find(viewport(), "pk-9"), null);
  const height = 120, total = 30 + 12 * 34, max = total - height;
  const trackH = height - 12;
  const thumbHeight = Math.min(trackH, Math.max(24, Math.round(trackH * (height / total))));
  viewport().handlers.on_size_change({ height }, env.cx);
  const wheel = delta => viewport().handlers.on_scroll_wheel({ delta: { y: delta } }, env.cx);
  const fade = edge => find(viewport(), `pk-fade-${edge}`);
  const thumb = () => find(viewport(), "pk-scroll-thumb");
  assert.equal(fade("top"), null);
  assert.equal(thumb(), null);
  assert.deepEqual(fade("bottom").styles.h, [14]);
  assert.deepEqual(fade("bottom").childrenList[0].background, { angle: 0, from: "#262933", to: "#26293300" });
  assert.deepEqual([find(viewport(), "pk-list-clip").styles.left, find(viewport(), "pk-list-clip").styles.right, find(viewport(), "pk-list-clip").styles.overflow_hidden], [[8], [8], []]);
  assert.deepEqual(find(viewport(), "pk-selection").styles.right, [0], "selection fills inset clip symmetrically");
  viewport().handlers.on_hover(true, env.cx);
  assert.deepEqual(thumb().styles.h, [thumbHeight]);
  assert.deepEqual(thumb().styles.w, [4]);
  assert.deepEqual(thumb().styles.right, [2]);
  assert.deepEqual(thumb().styles.top, [6]);
  wheel(-max / 2);
  assert.deepEqual(fade("top").childrenList[0].background, { angle: 180, from: "#262933", to: "#26293300" });
  assert.ok(fade("bottom"));
  assert.deepEqual(thumb().styles.top, [6 + Math.round((trackH - thumbHeight) / 2)]);
  const timers = env.timers.length;
  viewport().handlers.on_hover(false, env.cx);
  assert.equal(thumb(), null);
  assert.equal(env.timers.length, timers);
  wheel(-total);
  assert.ok(fade("top"));
  assert.equal(fade("bottom"), null);
  viewport().handlers.on_hover(true, env.cx);
  assert.deepEqual(thumb().styles.top, [6 + trackH - thumbHeight]);
  viewport().handlers.on_size_change({ height: 170 }, env.cx);
  applyFilter(env, "Tab 0");
  assert.equal(fade("top"), null);
  assert.equal(fade("bottom"), null);
  assert.equal(thumb(), null);
});

test("Sort Agents keeps keyboard and pointer selection in sync, with 30 px rows", async () => {
  const options = [{ id: "priority", label: "Priority", icon: "clock" },
    { id: "name", label: "Name", icon: "file-text" }];
  const env = await open("agents", {}, { props: { options } });
  const draw = () => env.view.render(env.cx);
  const key = key => draw().handlers.on_key_down({ keystroke: key }, env.cx);
  assert.ok(draw().styles.track_focus);
  const sortCard = draw();
  const sortHeader = sortCard.childrenList.find(c => c?.childrenList?.includes?.("Sort Agents"));
  assert.deepEqual(sortHeader.styles.h, [22], "Sort Agents rendered header height matches 22 px menu standard");
  assert.deepEqual(find(sortCard, "sort-name").styles.h, [30]);
  assert.equal(2 * sortCard.styles.p[0] + sortHeader.styles.h[0] + options.length * find(sortCard, "sort-name").styles.h[0], 92);
  find(draw(), "sort-name").handlers.on_hover(true, env.cx);
  assert.deepEqual(find(draw(), "sort-agents-selection").styles.top, [30]);
  key("down");
  const after = draw();
  assert.ok(find(after, "sort-agents-selection").styles.bg);
  assert.deepEqual(find(after, "sort-agents-selection").styles.top, [0]);
  assert.deepEqual(find(after, "sort-priority").styles.aria_active_descendant, []);
  assert.equal(find(after, "sort-name").styles.aria_active_descendant, undefined);
  key("enter");
  assert.equal(env.store.get("echo-agents.sort"), "priority");
  assert.deepEqual(env.closed, ["overlay"]);
});

test("pane controls suppress their tooltip on press and keep using the pane under Peek focus", async () => {
  const pane = { pane: "file", tab: "tab", cwd: "/home/repo", mod: "echo-files", focused: false };
  const env = await open("pane", { "echo.pane-heads": { file: { title: "report.md", detail: "docs" } } }, {
    props: { pane: "file" }, panes: [pane, { pane: "other", tab: "tab" }],
    spaces: [{ id: "space", active: true, tabs: [{ id: "tab", active: true }] }],
    focused: { pane: null, space: "space", tab: "tab", shown: "file" },
  });
  const frame = () => env.view.render(env.cx);
  frame().handlers.on_hover(true, env.cx);
  const control = () => find(frame(), "ph-d-file");
  const hasHint = () => control().childrenList.some(c => /^hint-ph-d-file-Split Down/.test(c.elementId ?? ""));
  assert.ok(hasHint());
  control().handlers.on_mouse_down({}, env.cx);
  assert.equal(hasHint(), false);
  control().handlers.on_click({}, env.cx);
  assert.equal(env.runs[0][0], "pane.split");
  assert.equal(env.runs[0][1].pane, "file");
  assert.equal(env.runs[0][1].direction, "down");
  control().handlers.on_hover(false, env.cx);
  assert.ok(hasHint());
  assert.ok(frame().childrenList.some(el => el.childrenList?.includes("report.md")));
});

const pickerSession = "echo-picker.session";
const pickerMode = "echo-picker.mode";
const pickerOpen = "echo-picker.overlay";
const higKeys = "layout:echo";
const paletteFixtures = {
  keys: [
    { section: "global", keys: "cmd-t", action: "tab.new" },
    { section: higKeys, keys: "ctrl-shift-tab", action: "tab.new" },
    { section: "global", keys: "ctrl-shift-tab", action: "tab.prev" },
    { section: "layout:liquid-glass-hig", keys: "cmd-t", action: "space.new" },
    { section: "layout:liquid-glass", keys: "cmd-r", action: "layout.reset" },
    { section: "terminal", keys: "cmd-c", action: "terminal.copy" },
    { section: "global", keys: "cmd-alt-left", action: "pane.go:left" },
    { section: "global", keys: "cmd-2", action: "tab.select:2" },
    { section: "terminal", keys: "alt-backspace", action: "send:abc" },
  ],
  commands: [
    { name: "pane.go", args: [{ name: "direction", required: true }] },
    { name: "tab.select", args: [{ name: "index", required: false }] },
    { name: "future.example", args: [{ name: "optional", required: false }] },
    { name: "future.required", args: [{ name: "id", required: true }] },
  ],
  themes: [{ name: "Night", light: false, colors: { background: "#123456", accent: "#abcdef" } },
    { name: "Day", light: true, colors: { background: "#ffffff", accent: "#555555" } }],
  theme: "Night", layouts: ["main", "echo"],
};
const openPalette = (mode, extras = {}) => open("picker", {
  [pickerSession]: "tabs-1", [pickerMode]: { mode, seq: 1 }, layout: "echo",
}, { ...paletteFixtures, ...extras });
const frame = env => env.view.render(env.cx);
function layoutModeRequest(env) {
  const seq = env.store.get(pickerMode).seq;
  const guard = { timer: { after: assert.fail }, notify: assert.fail };
  const marker = find(env.view.render(guard), `pk-mode-request-${seq}`);
  marker?.handlers.on_size_change({}, env.cx);
}
const submitPicker = env => { frame(env); env.inputEvents.get("submit")({}, env.cx); };
const pressPicker = (env, key) => frame(env).handlers.on_key_down({ key }, env.cx);
const plain = value => JSON.parse(JSON.stringify(value));

test("picker discards an opening that a different chooser replaced", async () => {
  const env = await open("picker", {
    [pickerSession]: "tabs-1",
    [pickerOpen]: { session: "tabs-1", opening: true, cancelled: true },
  }, paletteFixtures);
  assert.deepEqual(env.closed, ["overlay"]);
  assert.equal(env.store.get(pickerOpen), null);
  assert.equal(frame(env), null);
  env.view.close();
});

test("Open mentioned file leaves dismissal to the replacement command", async () => {
  const env = await openPalette("commands");
  const command = "echo-tabs.open-mentioned";
  const action = env.view.rows().find(row => row.command === command);
  env.view.go(action, env.cx);
  assert.deepEqual(plain(env.runs), [[command, {}]]);
  assert.ok(!env.view.motion.exiting);
  assert.deepEqual(env.closed, []);
});

test("command palette filters live commands, prefers the layout keycap, and persists a recent execution", async () => {
  const env = await openPalette("commands");
  assert.equal(env.machineReads(), 0);
  assert.equal(frame(env).elementId, "picker");
  assert.deepEqual(words(find(frame(env), "picker-mode")), ["Commands"]);
  assert.equal(env.input.placeholder, "Search commands…");
  assert.deepEqual(plain(env.store.get(pickerOpen)), { overlay: "overlay", mode: "commands", session: "tabs-1" });
  const first = find(frame(env), "pk-action-Tab-tab.new");
  assert.deepEqual(words(first), ["New tab", "⌃⇧⇥"]);
  const cap = first.childrenList.at(-1);
  assert.deepEqual([cap.styles.h, cap.styles.px, cap.styles.rounded], [[18], [6], [6]]);
  assert.deepEqual(listChildren(find(frame(env), "pk-list"))[0].styles.h, [28]);
  assert.deepEqual(first.styles.h, [34]);
  applyFilter(env, "future");
  assert.deepEqual(words(find(frame(env), "pk-list")), ["Other Commands", "Future example"]);
  applyFilter(env, "new tab");
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["tab.new", { space: "s" }]]);
  assert.deepEqual(env.closed, ["overlay"]);
  env.view.close();
  assert.equal(env.store.get(pickerOpen), null);
  const next = await openPalette("commands", { storage: env.storage });
  assert.deepEqual(words(find(frame(next), "pk-list")).slice(0, 3), ["Recent", "New tab", "⌃⇧⇥"]);
  applyFilter(next, "new tab");
  assert.ok(!words(frame(next)).includes("Recent"));
});

test("close pane search exposes only the guarded layout action", async () => {
  const env = await openPalette("commands", { commands: [{ name: "pane.close", args: [], about: "Close pane" }] });
  applyFilter(env, "close pane");
  assert.deepEqual(Array.from(env.view.rows().filter(row => row.kind === "action"), row => row.command),
    ["echo-tabs.request-close-pane"]);
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["echo-tabs.request-close-pane", {}]]);
});

test("close tab search exposes only the guarded layout action", async () => {
  const env = await openPalette("commands", { commands: [{ name: "tab.close", args: [], about: "Close tab" }] });
  applyFilter(env, "close tab");
  assert.deepEqual(Array.from(env.view.rows().filter(row => row.kind === "action"), row => row.command),
    ["echo-tabs.request-close"]);
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["echo-tabs.request-close", {}]]);
});

test("theme and layout choices open inline, carry the current marker and execute the selected name", async () => {
  const env = await openPalette("commands");
  const firstInput = env.input;
  applyFilter(env, "Switch theme");
  submitPicker(env);
  finishDrill(env);
  assert.deepEqual(env.closed, []);
  assert.equal(firstInput.releases, 1);
  assert.equal(env.input.placeholder, "Switch theme…");
  assert.ok(env.input.foci);
  const night = listChildren(find(frame(env), "pk-list"))[1];
  assert.deepEqual(words(night), ["Night", "Dark", "Current"]);
  assert.deepEqual([night.childrenList[0].styles.size, night.childrenList[0].styles.bg, night.childrenList[0].styles.border_color],
    [[10], ["#123456"], ["#abcdef"]]);
  pressPicker(env, "backspace");
  finishDrill(env);
  assert.equal(env.view.mode, "commands");
  assert.equal(env.input.value(), "");
  applyFilter(env, "switch layout");
  submitPicker(env);
  finishDrill(env);
  assert.deepEqual(words(find(frame(env), "pk-list")), ["Layouts", "main", "echo", "Current"]);
  find(frame(env), "picker-mode").handlers.on_click({}, env.cx);
  finishDrill(env);
  assert.equal(env.view.mode, "commands");
  applyFilter(env, "Switch theme");
  submitPicker(env);
  finishDrill(env);
  applyFilter(env, "light");
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["app.theme", { name: "Day" }]]);
  const direct = await openPalette("layouts");
  assert.equal(direct.machineReads(), 0);
  assert.deepEqual(words(find(frame(direct), "pk-list")).slice(-2), ["echo", "Current"]);
  submitPicker(direct);
  assert.deepEqual(plain(direct.runs), [["layout.switch", { name: "main" }]]);
});

test("keybinds keep the active sections, deduplicate overrides and execute the displayed binding", async () => {
  const env = await openPalette("keybinds");
  const rows = Array.from(env.view.rows().filter(r => r.kind === "action"));
  assert.equal(rows.length, 6);
  assert.equal(rows.some(r => r.command === "tab.prev" || r.command === "layout.reset" || r.command === "space.new"), false);
  assert.equal(rows.find(r => r.shortcut === "alt-backspace").disabled, true);
  assert.equal(rows.find(r => r.shortcut === "cmd-c").group, "Terminal");
  applyFilter(env, "focus pane left");
  assert.deepEqual(words(find(frame(env), "pk-list")), ["Panes", "Focus pane left", "⌥⌘←"]);
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["pane.go", { direction: "left" }]]);
  const index = await openPalette("keybinds");
  applyFilter(index, "cmd-2");
  submitPicker(index);
  assert.deepEqual(plain(index.runs), [["tab.select", { index: 2 }]]);
});

test("Keybinds preserves distinct Terminal and layout Cmd+F actions and deduplicates identical bindings", async () => {
  const findCommand = "echo-tabs.request-find";
  const env = await openPalette("keybinds", { keys: [
    { section: higKeys, keys: "cmd-f", action: findCommand },
    { section: "global", keys: "cmd-f", action: findCommand },
    { section: "terminal", keys: "cmd-f", action: "terminal.search" },
    { section: "global", keys: "cmd-c", action: "terminal.copy" },
    { section: "terminal", keys: "cmd-c", action: "terminal.copy" },
  ] });
  applyFilter(env, "cmd-f");
  const actions = env.view.rows().filter(row => row.kind === "action");
  assert.deepEqual(Array.from(actions, row => row.command).sort(), [findCommand, "terminal.search"]);
  assert.equal(actions.find(row => row.command === "terminal.search").group, "Terminal");
  assert.deepEqual(words(find(frame(env), "pk-action-View & Inspector-" + findCommand + "-cmd-f")),
    ["Find in Files or terminal", "Layout", "⌘F"]);
  assert.deepEqual(words(find(frame(env), "pk-action-Terminal-terminal.search-cmd-f")), ["Search terminal", "Terminal", "⌘F"]);
  applyFilter(env, "cmd-c");
  assert.equal(env.view.rows().filter(row => row.kind === "action").length, 1);
});

test("Search prefixes switch and clear in place, and a newer shared mode request resets the current input", async () => {
  const env = await open("picker", { [MACHINES]: [], [pickerSession]: "tabs-1" }, paletteFixtures);
  assert.equal(find(frame(env), "picker-mode"), null);
  assert.equal(env.store.get(pickerOpen).mode, "search");
  applyFilter(env, ">new tab");
  assert.equal(env.view.mode, "commands");
  assert.equal(env.view.filter, "new tab");
  assert.equal(env.input.value(), ">new tab");
  applyFilter(env, "");
  assert.equal(env.view.mode, "search");
  applyFilter(env, "?copy");
  assert.equal(env.view.mode, "keybinds");
  assert.deepEqual(words(find(frame(env), "pk-list")), ["Terminal", "Copy", "⌘C"]);
  find(frame(env), "picker-clear").handlers.on_click({}, env.cx);
  assert.equal(env.view.mode, "search");
  applyFilter(env, "?>");
  find(frame(env), "picker-mode").handlers.on_click({}, env.cx);
  finishDrill(env);
  assert.equal(env.view.mode, "search");
  applyFilter(env, "old query");
  const old = env.input;
  env.store.set(pickerMode, { mode: "commands", seq: 2 });
  layoutModeRequest(env);
  assert.equal(old.releases, 0, "no input is created or released during render");
  env.timers.at(-1).fire();
  assert.equal(old.releases, 1);
  assert.equal(env.store.get(pickerOpen).mode, "commands");
  assert.deepEqual([env.input.value(), env.view.scroll, env.view.at], ["", 0, 0]);
  assert.ok(env.input.foci);
  applyFilter(env, "zoom");
  frame(env);
  assert.equal(env.input.value(), "zoom", "a consumed request never resets the filter on redraw");
  assert.deepEqual(env.closed, []);
  assert.deepEqual(env.overlays, []);
});

test("discovery reads mod manifests once, tolerates broken entries, and supplies duplicate and reset choices", async () => {
  const reads = [];
  const fs = {
    readdir: async path => {
      assert.equal(path, "/app/mods");
      return ["notes", "broken", "readme.txt"].map(name => ({ name, isDirectory: () => !name.endsWith(".txt") }));
    },
    readFile: async path => {
      reads.push(path);
      if (!path.includes("/notes/")) throw Error("unreadable");
      return JSON.stringify({ palette: [null, { title: "Notes", command: "mod.open", args: { name: "notes" }, group: "Writing", words: "journal" },
        { title: "Same new tab", command: "tab.new" }] });
    },
  };
  for (const [query, name, command] of [["Duplicate mod", "notes", "mod.clone"], ["Reset layout", "main", "layout.reset"],
    ["Duplicate layout", "main", "layout.clone"]]) {
    const env = await openPalette("commands", { fs });
    await env.resolve();
    applyFilter(env, query);
    submitPicker(env);
    finishDrill(env);
    applyFilter(env, name);
    submitPicker(env);
    assert.deepEqual(plain(env.runs), [[command, { name }]]);
  }
  const env = await openPalette("commands", { fs });
  await env.resolve();
  applyFilter(env, "journal");
  assert.deepEqual(words(find(frame(env), "pk-list")), ["Writing", "Notes"]);
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [["mod.open", { name: "notes" }]]);
  assert.equal(reads.length, 8);
});

test("a pending cold Search can switch modes before discovery, and a dismissed picker ignores queued switches", async () => {
  const env = await open("picker", { [pickerSession]: "tabs-1" }, paletteFixtures);
  assert.equal(frame(env).elementId, "picker-pending");
  env.store.set(pickerMode, { mode: "commands", seq: 1 });
  layoutModeRequest(env);
  const delivery = env.timers.at(-1);
  env.store.set(pickerMode, { mode: "layouts", seq: 2 });
  layoutModeRequest(env);
  assert.equal(env.timers.at(-1), delivery);
  delivery.fire();
  assert.deepEqual(words(find(frame(env), "picker-mode")), ["Layout"]);
  await env.resolve(machines("remote"));
  assert.equal(env.view.mode, "layouts");
  env.store.set(pickerMode, { mode: "keybinds", seq: 3 });
  layoutModeRequest(env);
  const cancelled = env.timers.at(-1);
  env.store.set(pickerMode, null);
  env.store.set(pickerOpen, null);
  cancelled.fire();
  assert.equal(env.view.mode, "layouts");
  assert.equal(env.store.get(pickerOpen), null);
});

test("an opening picker acknowledges the requested mode, coalesces rapid switches and clears pending work on close", async () => {
  const env = await open("picker", { [MACHINES]: [], [pickerSession]: "tabs-1",
    [pickerOpen]: { opening: true, session: "tabs-1" }, [pickerMode]: { mode: "search", seq: 1 } }, paletteFixtures);
  assert.equal(env.store.get(pickerOpen).mode, "search");
  assert.equal(env.store.get(pickerMode), null);
  env.store.set(pickerMode, { mode: "commands", seq: 2 });
  layoutModeRequest(env);
  const delivery = env.timers.at(-1);
  env.store.set(pickerMode, { mode: "search", seq: 3 });
  layoutModeRequest(env);
  assert.equal(env.timers.at(-1), delivery);
  delivery.fire();
  assert.equal(env.view.mode, "search");
  assert.equal(env.store.get(pickerMode), null);
  assert.deepEqual(env.closed, []);
  env.store.set(pickerMode, { mode: "keybinds", seq: 4 });
  layoutModeRequest(env);
  const pending = env.timers.at(-1);
  pressPicker(env, "escape");
  env.view.close();
  pending.fire();
  assert.deepEqual(env.closed, ["overlay"]);
  assert.equal(env.store.get(pickerOpen), null);
  assert.equal(env.store.get(pickerMode), null);
});

test("recent commands retain five distinct IDs and shortcut keycaps follow macOS modifier order", () => {
  let ids = recentCommands("corrupt");
  for (const id of ["a", "b", "c", "d", "e", "f", "d"]) ids = rememberCommand(ids, id);
  assert.deepEqual(ids, ["d", "f", "e", "c", "b"]);
  assert.deepEqual(recentCommands(JSON.stringify([...ids, null, "a", "b"])), ids);
  assert.equal(macShortcut("cmd-shift-alt-ctrl-enter"), "⌃⌥⇧⌘↩");
  assert.equal(macShortcut("cmd--"), "⌘-");
  assert.deepEqual(["tab", "backspace", "left", "right", "up", "down"].map(macShortcut), ["⇥", "⌫", "←", "→", "↑", "↓"]);
});

test("switching from Commands into uncached Search keeps a focused input while machines load", async () => {
  const env = await openPalette("commands");
  applyFilter(env, "Go to space or tab");
  submitPicker(env);
  finishDrill(env);
  assert.equal(frame(env).elementId, "picker");
  assert.equal(env.view.mode, "search");
  assert.ok(env.input.foci);
  assert.equal(env.machineReads(), 1);
  applyFilter(env, "work");
  const input = env.input, foci = input.foci;
  await env.resolve(machines("remote"));
  assert.equal(env.input, input);
  assert.equal(input.value(), "work");
  assert.equal(input.foci, foci);
});

test("Search matches every split terminal address and shows the matching pane or Peek ID", async () => {
  const env = await open("picker", { [MACHINES]: [] }, {
    spaces: [busySpace([{ id: "work", name: "Build", active: true }])],
    panes: [{ tab: "work", terminal: "t172", focused: true }, { tab: "work", terminal: "box:t12" }],
    terminals: [{ parent: "box:t12", address: "box:t99", state: "live", name: "Worker" }],
  });
  for (const [id, address] of [["pk-work", "t172"], ["pk-work", "box:t12"], ["pk-sub-box:t99", "box:t99"]]) {
    assert.ok(!words(find(frame(env), id)).includes(address));
    applyFilter(env, address.toUpperCase());
    const row = find(frame(env), id);
    assert.ok(row);
    const badge = row.childrenList.find(el => words(el).includes(address));
    assert.deepEqual(badge.styles.font_family, ["monospace"]);
    assert.deepEqual(words(badge), [address]);
    applyFilter(env, "");
  }
});

test("Commands previews the live copy target next to its configured shortcut", async () => {
  const command = "echo-tabs.copy-terminal-id";
  const fixtures = {
    keys: [{ section: higKeys, keys: "cmd-alt-c", action: command }],
    spaces: [busySpace([{ id: "work", name: "Build", active: true }])],
    panes: [{ tab: "work", terminal: "t172" }],
    focused: { terminal: "box:t12", pane: null },
  };
  const env = await openPalette("commands", fixtures);
  applyFilter(env, "hc address");
  const row = () => find(frame(env), "pk-action-Terminal-" + command);
  assert.deepEqual(words(row()), ["Copy terminal ID", "box:t12", "⌥⌘C"]);
  assert.deepEqual(row().childrenList.at(-2).styles.font_family, ["monospace"]);
  fixtures.focused.terminal = null;
  assert.deepEqual(words(row()), ["Copy terminal ID", "t172", "⌥⌘C"]);
  fixtures.panes[0].terminal = null;
  fixtures.keys.length = 0;
  assert.deepEqual(words(row()), ["Copy terminal ID"]);
  submitPicker(env);
  assert.deepEqual(plain(env.runs), [[command, {}], ["pane.focus", {}]]);
});

// --- Milestone 2A Regression Tests (#1, #2, #3, #5, R5, R6, R11, R12, U1, U6d, U6f, P1) ---

test("M2A #3: toast enters at top 10, settles to 0 with OVERLAY_SPRING, exits to 6, and snaps under Reduce Motion", async () => {
  for (const fitHeight of [false, true]) {
    const { view, cx, timers, closed } = await open("toast", {}, { props: { title: "Alert", custom: true, fitHeight, timeout: 4000 } });
    const enter = view.render(cx);
    assert.deepEqual(enter.styles.top, [10]);
    assert.deepEqual(plain(enter.transitions.top), { duration: 0, easing: "ease-out" });
    assert.deepEqual(plain(enter.springs.top), { response: 0, damping: 0.82 });
    find(enter, "notification-enter").handlers.on_size_change({}, cx);
    timers.at(-1).fire();
    const settled = view.render(cx);
    assert.deepEqual(settled.styles.top, [0]);
    assert.equal(settled.transitions.top, undefined);
    assert.deepEqual(plain(settled.springs.top), { response: 220, damping: 0.82 });
    find(settled, "notification-dismiss").handlers.on_click({}, cx);
    const exiting = view.render(cx);
    assert.deepEqual(exiting.styles.top, [6]);
    assert.deepEqual(plain(exiting.transitions.opacity), { duration: 100, easing: "ease-in" });
    assert.deepEqual(plain(exiting.springs.top), { response: 220, damping: 0.82 });
    timers.at(-1).fire();
    assert.deepEqual(closed, ["overlay"]);
  }

  const reduced = await open("toast", { [toastSystem]: { reduceMotion: true } }, { props: { title: "RM", custom: true, timeout: 4000 } });
  const rmEnter = reduced.view.render(reduced.cx);
  assert.deepEqual(rmEnter.styles.top, [0]);
  assert.deepEqual(plain(rmEnter.transitions.top), { duration: 0, easing: "ease-out" });
  assert.deepEqual(rmEnter.springs, {});
  find(rmEnter, "notification-enter").handlers.on_size_change({}, reduced.cx);
  reduced.timers.at(-1).fire();
  find(reduced.view.render(reduced.cx), "notification-dismiss").handlers.on_click({}, reduced.cx);
  const rmExit = reduced.view.render(reduced.cx);
  assert.deepEqual(rmExit.styles.top, [0]);
  assert.deepEqual(rmExit.springs, {});
});

test("M2A R6: toast info/error badge ink and solid/contrast iconWell meet contrast across all 4 v2 themes", async () => {
  for (const mode of ["dark", "dark-contrast", "light", "light-contrast"]) {
    const colors = toastColors(mode);
    const dark = mode.startsWith("dark");
    for (const system of [{}, { reduceTransparency: true }, { increaseContrast: true }]) {
      const solidWell = mode.endsWith("-contrast") || Boolean(system.reduceTransparency || system.increaseContrast);
      const props = { level: "info", icon: "mods/agents/devin.svg" };
      const { view } = await open("toast", { [toastSystem]: system }, { colors, props, theme: toastThemeFiles[mode] });
      const infoWell = find(view.render(), "notification-icon-well");
      const infoBadge = find(infoWell, "notification-status-badge");
      assert.deepEqual(infoBadge.childrenList.at(-1).styles.bg, [colors.accent_foreground]);
      if (solidWell) {
        assert.match(infoWell.childrenList[0].styles.bg[0], /^#[0-9a-f]{6}$/i);
        assert.match(infoWell.childrenList[0].styles.border_color[0], /^#[0-9a-f]{6,8}$/i);
      }

      props.level = "error";
      const errWell = find(view.render(), "notification-icon-well");
      const errBadge = find(errWell, "notification-status-badge");
      const contrast = mode.endsWith("-contrast") || system.increaseContrast;
      const red = contrast ? (dark ? "#ff6961" : "#d70015") : (dark ? "#ff453a" : "#ff3b30");
      assert.deepEqual(errBadge.styles.bg, [contrast ? (dark ? "#c92820" : "#d70015") : (dark ? "#d9342b" : "#d72c23")]);
      assert.deepEqual(errBadge.childrenList.at(-1).styles.text_color, ["#ffffff"]);

      props.icon = null;
      const iconlessWell = find(view.render(), "notification-icon-well");
      if (solidWell) {
        assert.match(iconlessWell.childrenList[0].styles.bg[0], /^#[0-9a-f]{6}$/i);
        assert.equal(iconlessWell.childrenList[0].styles.border_color[0], red);
      } else {
        assert.equal(iconlessWell.childrenList[0].styles.bg[0], blendOpaque(red + (dark ? "24" : "18"), dark ? "#1a1a1d" : "#ffffff"));
      }
      view.close();
    }
  }
});

test("M2A #5: toast never allocates focus or runs pane.focus across init, hover, dismiss, and timeout", async () => {
  const fixtures = {
    spaces: [{ id: "s", active: true, tabs: [{ id: "t", active: true }] }],
    panes: [{ pane: "p-main", tab: "t", terminal: "term-1", focused: true }],
    props: { title: "Passive", timeout: 2000 },
  };
  const env = await open("toast", {}, fixtures);
  find(env.view.render(env.cx), "notification-enter").handlers.on_size_change({}, env.cx);
  env.timers.at(-1).fire();
  const card = find(env.view.render(env.cx), "notification-card");
  card.handlers.on_hover(true, env.cx);
  card.handlers.on_hover(false, env.cx);
  env.timers.at(-1).fire();
  env.timers.at(-1).fire();
  assert.equal(env.focusHandles.length, 0);
  assert.equal(env.runs.some(([cmd]) => cmd === "pane.focus"), false);

  const clickEnv = await open("toast", {}, fixtures);
  find(clickEnv.view.render(clickEnv.cx), "notification-dismiss").handlers.on_click({}, clickEnv.cx);
  assert.equal(clickEnv.focusHandles.length, 0);
  assert.equal(clickEnv.runs.some(([cmd]) => cmd === "pane.focus"), false);
});

test("New Menu cascades across Terminal, agents, and worktree actions before fading them out together", async () => {
  const { view, cx, timers, closed } = await open("new-menu", {}, {
    props: { agents: [agent("A1"), agent("A2"), agent("A3")] },
  });
  const seed = view.render(cx);
  find(seed, "new-menu-enter").handlers.on_size_change({}, cx);
  timers.at(-1).fire();
  const openFrame = view.render(cx);
  openFrame.handlers.on_key_down({ keystroke: "escape" }, cx);
  const exit = view.render(cx);
  for (const [i, id] of ["terminal", "A1", "A2", "A3", "space", "worktree", "worktree-open"].entries()) {
    const seeded = find(seed, id), entered = find(openFrame, id), exiting = find(exit, id);
    const delay = Math.min(i, 5) * 14;
    assert.deepEqual([seeded.styles.opacity, seeded.styles.top], [[0], [4]]);
    assert.deepEqual(entered.styles.opacity, [1]);
    assert.equal(entered.transitions.opacity.delay, delay);
    assert.equal(entered.transitions.top.delay, delay);
    assert.deepEqual(exiting.styles.opacity, [0]);
    assert.deepEqual(plain(exiting.transitions.opacity), { duration: 70, easing: "ease-in" });
  }
  assert.equal(exit.transitions.opacity.duration, 100);
  assert.deepEqual(closed, []);
  timers.at(-1).fire();
  assert.deepEqual(closed, ["overlay"]);
});

test("M2A #1, #5, R12, U6d: NewMenu SlidingHighlight (normal + scrolling), R12 keyHint, opaque popover, and mid-exit lifecycle", async () => {
  const colors = toastColors("dark");
  const env = await open("new-menu", {}, {
    colors,
    keys: [
      { section: "global", keys: "cmd-n", action: "tab.new" },
      { section: higKeys, keys: "cmd-t", action: "tab.new" },
      { section: "global", keys: "cmd-shift-n", action: "space.new" },
    ],
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term1", focused: true }],
    props: { overlay: "nm-1", agents: [agent("A1"), agent("A2")] },
  });
  const draw = () => env.view.render(env.cx);
  const initial = draw();
  assert.equal(find(initial, "new-menu-highlight"), null);
  assert.equal(find(initial, "new-menu-agent-highlight"), null);
  assert.deepEqual(words(find(initial, "terminal")), ["Terminal", "⌘T"], "R12 prefers layout:echo over global");
  assert.deepEqual(words(find(initial, "space")), ["New Space", "⇧⌘N"], "R12 falls back to global");
  assert.deepEqual(initial.styles.bg, [colors.popover]);
  assert.deepEqual(initial.styles.rounded, [20]);
  assert.ok(find(initial, "hig-inner-bevel"));

  // First move snaps from -1 -> 0
  initial.handlers.on_key_down({ keystroke: "down" }, env.cx);
  const firstSel = draw();
  const snapPill = find(firstSel, "new-menu-highlight");
  assert.deepEqual(snapPill.styles.rounded, [snapPill.styles.h[0] / 2]);
  assert.deepEqual(snapPill.styles.top, [5]);
  assert.deepEqual(plain(snapPill.springs.top), { response: 0, damping: 0.88 });

  // Subsequent move glides with SELECTION_SPRING
  firstSel.handlers.on_key_down({ keystroke: "down" }, env.cx);
  const secondSel = draw();
  const glidePill = find(secondSel, "new-menu-highlight");
  assert.deepEqual(glidePill.styles.top, [66]);
  assert.deepEqual(plain(glidePill.springs.top), { response: 170, damping: 0.88 });

  // U6d omitted in reduceTransparency / contrast / inactive
  env.store.set(toastSystem, { reduceTransparency: true });
  assert.deepEqual(draw().styles.bg, [colors.popover]);
  assert.equal(find(draw(), "hig-inner-bevel"), null);
  env.store.clear();

  // Large scrolling agent list (20 agents)
  const many = await open("new-menu", {}, {
    colors,
    props: { overlay: "nm-scroll", agents: Array.from({ length: 20 }, (_, i) => agent("Ag" + i)) },
  });
  const scrollFrame = many.view.render(many.cx);
  assert.ok(find(scrollFrame, "new-menu-agents").styles.overflow_y_scroll);
  assert.deepEqual(find(scrollFrame, "new-menu-agents").styles.px, [5]);
  assert.equal(find(scrollFrame, "new-menu-agents").styles.pr, undefined);
  scrollFrame.handlers.on_key_down({ keystroke: "down" }, many.cx);
  scrollFrame.handlers.on_key_down({ keystroke: "down" }, many.cx);
  const agFrame = many.view.render(many.cx);
  assert.equal(find(agFrame, "new-menu-highlight"), null);
  const agPill = find(find(agFrame, "new-menu-agents"), "new-menu-agent-highlight");
  assert.ok(agPill);
  assert.deepEqual([agPill.styles.left, agPill.styles.right], [[5], [5]], "scrolling agent highlight stays symmetric with outer menu rows");
  assert.deepEqual(many.scrollCalls, [1], "scroll_to_item accounts for leading agentHighlight child");
  find(agFrame, "new-menu-agents").handlers.on_scroll_wheel({}, many.cx);
  many.view.render(many.cx).handlers.on_key_down({ keystroke: "down" }, many.cx);
  assert.deepEqual(plain(find(many.view.render(many.cx), "new-menu-agent-highlight").springs.top), { response: 0, damping: 0.88 });

  // #5 mid-exit reopen, exiting guards, NEW_MENU_OPEN coordination, focusMainPane on cancel
  find(draw(), "new-menu-enter").handlers.on_size_change({}, env.cx);
  env.timers.at(-1).fire();
  draw().handlers.on_key_down({ keystroke: "escape" }, env.cx);
  assert.equal(env.view.motion.exiting, true);
  find(draw(), "A1").handlers.on_click({}, env.cx);
  assert.equal(env.runs.length, 0, "clicks ignored while exiting");
  assert.equal(env.view.reopen(env.cx), true);
  assert.equal(env.view.motion.exiting, false);
  env.timers.at(-1).fire();
  assert.deepEqual(env.closed, []);

  // Opening a second NewMenu mid-exit closes the first and blocks stale focusMainPane
  draw().handlers.on_key_down({ keystroke: "escape" }, env.cx);
  const staleExitTimer = env.timers.at(-1);
  const env2 = await open("new-menu", {}, {
    store: env.store, closed: env.closed,
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term1", focused: true }],
    props: { overlay: "nm-2", agents: [agent("A1")] },
  });
  assert.equal(env2.store.get("echo-new-menu.overlay"), "nm-2");
  staleExitTimer.fire();
  assert.equal(env.runs.some(([c]) => c === "pane.focus"), false, "stale exit must not steal focus");
  find(env2.view.render(env2.cx), "new-menu-enter").handlers.on_size_change({}, env2.cx);
  env2.timers.at(-1).fire();
  env2.view.render(env2.cx).handlers.on_key_down({ keystroke: "escape" }, env2.cx);
  env2.timers.at(-1).fire();
  assert.deepEqual(plain(env2.runs), [["pane.focus", { pane: "p1" }]]);
});

test("M2A #1, #2, #5, R5, R6, R11, U1, U6d, U6f, P1: Picker full regression suite", async () => {
  const darkColors = toastColors("dark");
  const lightContrastColors = toastColors("light-contrast");
  const darkContrastColors = toastColors("dark-contrast");

  // R5: Close space confirmation + 5 native duplicate suppression + View & Inspector additions
  const spacesList = [{ id: "sp-active", name: "Active", active: true, tabs: [{ id: "tb-1", name: "Tab", active: true }] }];
  const r5Env = await openPalette("commands", {
    spaces: spacesList,
    panes: [{ pane: "pn-1", tab: "tb-1", terminal: "term-1", focused: true }],
    commands: [
      { name: "space.close", args: [], about: "Close space" },
      { name: "space.next", args: [], about: "Next" },
      { name: "space.prev", args: [], about: "Prev" },
      { name: "agent.next", args: [], about: "Next agent" },
      { name: "agent.prev", args: [], about: "Prev agent" },
      { name: "app.help", args: [], about: "Help" },
    ],
    fs: {
      readdir: async () => [{ name: "echo-chrome", isDirectory: () => true }],
      readFile: async () => JSON.stringify({
        palette: [{ title: "Toggle inspector", group: "View & Inspector", command: "echo-chrome.toggle-inspector", words: "files source control panel" }],
      }),
    },
  });
  await r5Env.resolve();
  const cmdIds = r5Env.view.rows().filter(r => r.kind === "action").map(r => r.command);
  for (const dup of ["space.close", "space.next", "space.prev", "agent.next", "agent.prev", "app.help"]) {
    assert.equal(cmdIds.includes(dup), false, `${dup} must not duplicate in Other Commands`);
  }
  assert.equal(cmdIds.filter(c => c === "echo-chrome.toggle-inspector").length, 1, "Toggle inspector deduplicated");
  assert.ok(cmdIds.includes("echo-tabs.request-find"), "Find in Files or terminal included");
  applyFilter(r5Env, "Close space");
  submitPicker(r5Env);
  assert.equal(r5Env.overlays.length, 1);
  assert.equal(r5Env.overlays[0].mod, "echo-tabs");
  assert.equal(r5Env.overlays[0].props.role, "confirm-close-space");
  assert.equal(r5Env.overlays[0].props.spaceId, "sp-active");
  assert.equal(r5Env.runs.some(([c]) => c === "pane.focus"), false, "dialog action must not steal focus back to main pane");

  // R6: opaque surface swatch across all 4 themes
  const r6Env = await openPalette("themes", {
    themes: ["dark", "dark-contrast", "light", "light-contrast"].map(n => ({
      name: n, light: n.startsWith("light"), colors: toastColors(n),
    })),
  });
  for (const row of r6Env.view.rows().filter(r => r.kind === "action")) {
    assert.equal(row.swatch, toastColors(row.title).surface);
    assert.match(row.swatch, /^#[0-9a-f]{6}$/i);
  }

  // R11: settings().font_family preferred over font
  const r11Env = await openPalette("commands", {
    font_family: "SF Mono", font: "Menlo",
    spaces: spacesList, panes: [{ pane: "pn-1", tab: "tb-1", terminal: "term-x" }],
  });
  applyFilter(r11Env, "Copy terminal ID");
  const copyRow = find(frame(r11Env), "pk-action-Terminal-echo-tabs.copy-terminal-id");
  assert.deepEqual(copyRow.styles.px, [13], "bordered flat row uses 13 px + 1 px border = 14 px rail");
  assert.deepEqual(copyRow.styles.border_1, []);
  assert.deepEqual(copyRow.childrenList.find(c => c.styles.font_family).styles.font_family, ["SF Mono"]);

  // #1 + #2 + U1 + P1 + U6d + U6f in Picker
  const pkEnv = await open("picker", { [MACHINES]: [] }, {
    colors: darkColors,
    spaces: [
      { id: "s1", name: "Work", status: "idle", active: true, tabs: [
        { id: "t1", name: "Blocked", status: "blocked", active: true },
        { id: "t2", name: "Done", status: "done" },
      ] },
      { id: "s2", name: "Quiet", tabs: [{ id: "q1", name: "Old" }] },
    ],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
    terminals: [{ address: "sub-1", parent: "term-1", state: "live", name: "Sub" }],
  });

  // Pass 1 (initial) & Pass 2 (after picker-enter) both snap viewport & selection
  const p1 = frame(pkEnv);
  assert.deepEqual(find(p1, "picker-card").styles.bg, [darkColors.popover]);
  const vp1 = find(p1, "pk-list-viewport");
  assert.deepEqual(plain(vp1.springs.height), { response: 0, damping: 1 });
  const sel1 = find(p1, "pk-selection");
  assert.deepEqual(sel1.styles.left, [30]);
  assert.deepEqual(sel1.styles.right, [0]);
  assert.deepEqual(sel1.styles.h, [34]);
  assert.deepEqual(sel1.styles.rounded, [14]);
  assert.deepEqual(plain(sel1.springs.top), { response: 0, damping: 0.88 });
  assert.deepEqual(plain(sel1.springs.height), { response: 0, damping: 0.88 });
  find(p1, "picker-enter").handlers.on_size_change({}, pkEnv.cx);
  pkEnv.timers.at(-1).fire();
  const p2 = frame(pkEnv);
  assert.deepEqual(plain(find(p2, "pk-list-viewport").springs.height), { response: 0, damping: 1 });

  // Pass 3+ glides selection & springs viewport height
  pressPicker(pkEnv, "down");
  const p3 = frame(pkEnv);
  const sel3 = find(p3, "pk-selection");
  assert.deepEqual(sel3.styles.left, [54], "sub row indent 54 inside 8 px clip");
  assert.deepEqual(sel3.styles.right, [0]);
  assert.deepEqual(plain(sel3.springs.top), { response: 170, damping: 0.88 });
  assert.deepEqual(plain(sel3.springs.height), { response: 170, damping: 0.88 });
  assert.deepEqual(plain(find(p3, "pk-list-viewport").springs.height), { response: 200, damping: 1 });

  // U1 + P1: #picker-clear Option A smoked well + local close.svg
  applyFilter(pkEnv, "Blocked");
  const clrFrame = frame(pkEnv);
  const clearBtn = find(clrFrame, "picker-clear");
  assert.equal(clearBtn.childrenList[0].icon, "mods/echo-pane/close.svg");
  assert.deepEqual(clearBtn.styles.border_color, ["#00000000"]);
  clearBtn.handlers.on_hover(true, pkEnv.cx);
  const hoveredClr = find(frame(pkEnv), "picker-clear");
  assert.deepEqual(hoveredClr.styles.bg, ["#00000052"]);
  assert.deepEqual(hoveredClr.styles.border_color, ["#ffffff26"]);
  assert.deepEqual(hoveredClr.childrenList[0].styles.text_color, ["#f5f5f7"]);
  hoveredClr.handlers.on_click({}, pkEnv.cx);

  // U6f: contrast Needs You / Done pills
  for (const [themeName, c] of [["echo-contrast-dark", darkContrastColors], ["echo-contrast-light", lightContrastColors]]) {
    const hc = await open("picker", { [MACHINES]: [] }, {
      colors: c, theme: themeName,
      spaces: [{ id: "s1", name: "W", status: "idle", active: true, tabs: [
        { id: "b", name: "B", status: "blocked", active: true },
        { id: "d", name: "D", status: "done" },
      ] }],
    });
    const f = frame(hc);
    const needPill = find(f, "pk-b").childrenList.at(-1);
    const donePill = find(f, "pk-d").childrenList.at(-1);
    const dFlag = themeName.includes("dark");
    const field = dFlag ? "#101012" : "#ffffff";
    assert.equal(needPill.styles.bg[0], blendOpaque(c.blocked + (dFlag ? "24" : "14"), field));
    assert.equal(needPill.styles.border_color[0], c.blocked + (dFlag ? "88" : "66"));
    assert.equal(donePill.styles.bg[0], blendOpaque(c.done + (dFlag ? "24" : "14"), field));
    assert.equal(donePill.styles.border_color[0], c.done + (dFlag ? "88" : "66"));
  }

  // #2 Drill-in & back non-overlapping fade + rapid typing cancel + #5 mid-exit reopen & outside click
  const drillEnv = await openPalette("commands", {
    spaces: spacesList,
    panes: [{ pane: "pn-1", tab: "tb-1", terminal: "term-1", focused: true }],
  });
  find(frame(drillEnv), "picker-enter").handlers.on_size_change({}, drillEnv.cx);
  drillEnv.timers.at(-1).fire();
  applyFilter(drillEnv, "Switch theme");
  submitPicker(drillEnv);
  const outList = find(frame(drillEnv), "pk-list");
  assert.deepEqual(outList.styles.opacity, [0]);
  assert.deepEqual(outList.styles.left, [-6]);
  assert.deepEqual(plain(outList.transitions.opacity), { duration: 40, easing: "ease-in" });
  drillEnv.timers.at(-1).fire();
  const seedFrame = frame(drillEnv);
  const seedList = find(seedFrame, "pk-list");
  assert.deepEqual(seedList.styles.opacity, [0]);
  assert.deepEqual(seedList.styles.left, [6]);
  assert.ok(seedList.childrenList.some(c => /^pk-drill-fade-/.test(c.elementId ?? "")));
  seedList.childrenList.find(c => /^pk-drill-fade-/.test(c.elementId ?? "")).handlers.on_size_change({}, drillEnv.cx);
  drillEnv.timers.at(-1).fire();
  const inFrame = frame(drillEnv);
  assert.deepEqual(find(inFrame, "pk-list").styles.opacity, [1]);
  assert.deepEqual(find(inFrame, "pk-list").styles.left, [0]);
  assert.deepEqual(plain(find(inFrame, "pk-list").transitions.opacity), { duration: 90, easing: "ease-out" });

  // Rapid typing cancels drill-out before switching
  pressPicker(drillEnv, "backspace");
  assert.equal(drillEnv.view.drill.phase, "out");
  const cancelledTimer = drillEnv.timers.at(-1);
  applyFilter(drillEnv, "Night");
  assert.equal(drillEnv.view.drill, null);
  assert.equal(cancelledTimer.cancelled, true);
  assert.equal(drillEnv.view.mode, "themes");

  // #5 mid-exit reopen via PICKER_MODE + syncMode, then outside click restores focusMainPane
  pressPicker(drillEnv, "escape");
  assert.equal(drillEnv.store.get(pickerOpen).exiting, true);
  const exitTimer = drillEnv.timers.at(-1);
  drillEnv.store.set(pickerMode, { mode: "search", seq: 9 });
  layoutModeRequest(drillEnv);
  assert.equal(drillEnv.view.motion.exiting, false);
  assert.equal(drillEnv.store.get(pickerOpen).exiting, false);
  exitTimer.fire();
  assert.deepEqual(drillEnv.closed, []);
  drillEnv.timers.at(-1).fire(); // modeTimer -> switches to search
  find(frame(drillEnv), "picker").handlers.on_mouse_down_out({}, drillEnv.cx);
  drillEnv.timers.at(-1).fire();
  assert.deepEqual(drillEnv.closed, ["overlay"]);
  assert.deepEqual(plain(drillEnv.runs), [["pane.focus", { pane: "pn-1" }]]);

  // #2 Reduce Motion drill-in keeps 0px left nudge & snaps selection/viewport, and #picker-pending supports on_mouse_down_out + cmd-.
  const rmDrill = await openPalette("commands", {
    store: new Map([[toastSystem, { reduceMotion: true }], [pickerSession, "tabs-1"], [pickerMode, { mode: "commands", seq: 1 }]]),
  });
  find(frame(rmDrill), "picker-enter").handlers.on_size_change({}, rmDrill.cx);
  rmDrill.timers.at(-1).fire();
  applyFilter(rmDrill, "Switch theme");
  submitPicker(rmDrill);
  assert.deepEqual(find(frame(rmDrill), "pk-list").styles.left, [0]);
  rmDrill.timers.at(-1).fire();
  const rmSeed = frame(rmDrill);
  assert.deepEqual(find(rmSeed, "pk-list").styles.left, [0]);
  find(rmSeed, "pk-list").childrenList.find(c => /^pk-drill-fade-/.test(c.elementId ?? "")).handlers.on_size_change({}, rmDrill.cx);
  rmDrill.timers.at(-1).fire();
  assert.deepEqual(find(frame(rmDrill), "pk-list").styles.left, [0]);

  const cold1 = await open("picker", {}, { spaces: spacesList, panes: [{ pane: "pn-1", tab: "tb-1", focused: true }] });
  find(frame(cold1), "picker-pending").handlers.on_mouse_down_out({}, cold1.cx);
  assert.deepEqual(cold1.closed, ["overlay"]);
  assert.deepEqual(plain(cold1.runs), [["pane.focus", { pane: "pn-1" }]]);

  const cold2 = await open("picker", {}, { spaces: spacesList, panes: [{ pane: "pn-1", tab: "tb-1", focused: true }] });
  find(frame(cold2), "picker-pending").handlers.on_key_down({ key: "cmd-." }, cold2.cx);
  assert.deepEqual(cold2.closed, ["overlay"]);
  assert.deepEqual(plain(cold2.runs), [["pane.focus", { pane: "pn-1" }]]);
});

test("M2A Iter 2 U6f: Picker statusPill uses opaque backing and meets >= 4.5:1 across all themes, looks, selection, and wallpapers", async () => {
  for (const mode of ["dark", "dark-contrast", "light", "light-contrast"]) {
    const colors = toastColors(mode);
    const themeName = toastThemeFiles[mode];
    for (const system of [{}, { increaseContrast: true }, { reduceTransparency: true }]) {
      const env = await open("picker", { [MACHINES]: [], [toastSystem]: system }, {
        colors, theme: themeName,
        spaces: [{ id: "s1", name: "Work", status: "idle", active: true, tabs: [
          { id: "b", name: "Blocked", status: "blocked", active: true },
          { id: "d", name: "Done", status: "done" },
        ] }],
      });
      const f = frame(env);
      const selBg = find(f, "pk-selection").styles.bg[0];
      const pop = system.reduceTransparency ? colors.popover.slice(0, 7) : colors.popover;
      for (const [id, fg] of [["pk-b", colors.blocked], ["pk-d", colors.done]]) {
        const pill = find(f, id).childrenList.at(-1);
        const bg = pill.styles.bg[0];
        assert.match(bg, /^#[0-9a-f]{6}$/i, `${mode} ${id} bg must be opaque`);
        assert.equal(pill.styles.text_color[0], fg);
        for (const wp of ["#000000", "#ffffff"]) {
          const underRow = blendOpaque(pop, wp);
          const underSelected = blendOpaque(selBg, underRow);
          const unselectedComposite = blendOpaque(bg, underRow);
          const selectedComposite = blendOpaque(bg, underSelected);
          assert.ok(wcagContrast(fg, unselectedComposite) >= 4.5, `${mode} ${JSON.stringify(system)} ${id} wp=${wp} unselected`);
          assert.ok(wcagContrast(fg, selectedComposite) >= 4.5, `${mode} ${JSON.stringify(system)} ${id} wp=${wp} selected`);
        }
      }
      env.view.close();
    }
  }
});

test("M2A Iter 2 R6: Toast iconless iconWell uses opaque backing and meets >= 3.0:1 including light normal error over black wallpaper", async () => {
  for (const mode of ["dark", "dark-contrast", "light", "light-contrast"]) {
    const colors = toastColors(mode);
    const themeName = toastThemeFiles[mode];
    for (const system of [{}, { increaseContrast: true }, { reduceTransparency: true }]) {
      for (const level of ["error", "warning", "success", "info", "default"]) {
        const env = await open("toast", { [toastSystem]: system }, {
          colors, theme: themeName, props: { title: "Status", level },
        });
        const f = env.view.render(env.cx);
        const well = find(f, "notification-icon-well");
        const tile = well.childrenList[0];
        const glyph = tile.childrenList.at(-1);
        const glyphColor = level === "warning" || level === "info" || level === "default"
          ? (glyph.styles.bg?.[0] ?? glyph.childrenList[0].styles.bg[0])
          : glyph.styles.text_color[0];
        const tileBg = tile.styles.bg[0];
        assert.match(tileBg, /^#[0-9a-f]{6}$/i, `${mode} ${level} iconless tile must be opaque`);
        const pop = system.reduceTransparency ? colors.popover.slice(0, 7) : colors.popover;
        for (const wp of ["#000000", "#ffffff"]) {
          const composite = blendOpaque(tileBg, blendOpaque(pop, wp));
          assert.ok(wcagContrast(glyphColor, composite) >= 3.0,
            `${mode} ${JSON.stringify(system)} ${level} wp=${wp} contrast=${wcagContrast(glyphColor, composite).toFixed(2)}`);
        }
        env.view.close();
      }
    }
  }
});

test("M2A Iter 2 #5: Picker ignores row.on_hover, back(cx), and #picker-clear on_click while motion.exiting is true", async () => {
  const env = await openPalette("commands", {
    spaces: [{ id: "s1", name: "Work", active: true, tabs: [{ id: "t1", name: "Tab", active: true }] }],
    panes: [{ pane: "pn-1", tab: "t1", terminal: "term-1", focused: true }],
  });
  find(frame(env), "picker-enter").handlers.on_size_change({}, env.cx);
  env.timers.at(-1).fire();
  const initialAt = env.view.at;
  const actionRows = listChildren(find(frame(env), "pk-list")).filter(el => typeof el.elementId === "string" && el.elementId.startsWith("pk-action-"));
  assert.ok(actionRows.length >= 2, "need at least two rows to test hover mutation");
  const modePill = find(frame(env), "picker-mode");

  // Begin exit transition
  pressPicker(env, "escape");
  assert.equal(env.view.motion.exiting, true);

  // 1. row.on_hover on a different row must not mutate this.at while exiting
  actionRows[1].handlers.on_hover(true, env.cx);
  assert.equal(env.view.at, initialAt);

  // 2. back(cx) via mode pill or direct call must not start drill while exiting
  modePill.handlers.on_click({}, env.cx);
  env.view.back(env.cx);
  assert.equal(env.view.drill, null);
  assert.equal(env.view.mode, "commands");
  env.timers.at(-1).fire();
  assert.deepEqual(env.closed, ["overlay"]);

  // 3. #picker-clear on_click must not clear filter/mode while exiting
  const env2 = await openPalette("commands", {
    spaces: [{ id: "s1", name: "Work", active: true, tabs: [{ id: "t1", name: "Tab", active: true }] }],
    panes: [{ pane: "pn-1", tab: "t1", terminal: "term-1", focused: true }],
  });
  find(frame(env2), "picker-enter").handlers.on_size_change({}, env2.cx);
  env2.timers.at(-1).fire();
  applyFilter(env2, "Switch theme");
  const clearBtn = find(frame(env2), "picker-clear");
  pressPicker(env2, "escape");
  assert.equal(env2.view.motion.exiting, true);
  clearBtn.handlers.on_click({}, env2.cx);
  assert.equal(env2.view.filter, "Switch theme");
  assert.equal(env2.input.value(), "Switch theme");
  env2.timers.at(-1).fire();
  assert.deepEqual(env2.closed, ["overlay"]);
});

test("post-close & mid-exit parity: toast and picker direct close() return empty/null render and block stale actions, timers, runs, and notifies", async () => {
  // 1. Toast direct close() without dismiss()
  const toastEnv = await open("toast", {}, {
    props: { title: "Ready", timeout: 0, action: { name: "agent.focus", args: { terminal: "t1" } } },
  });
  let toastNotifies = 0;
  toastEnv.cx.notify = () => { toastNotifies++; };
  find(toastEnv.view.render(), "notification-enter").handlers.on_size_change({}, toastEnv.cx);
  toastEnv.timers.at(-1).fire();
  const toastTree = toastEnv.view.render();
  const toastCard = find(toastTree, "notification-card");
  const toastDismiss = find(toastTree, "notification-dismiss");
  toastEnv.view.close();
  const postToast = toastEnv.view.render();
  assert.deepEqual(postToast.styles.size_0, []);
  assert.equal(postToast.childrenList.length, 0);

  const toastTimersBefore = toastEnv.timers.filter(t => !t.cancelled).length;
  const toastRunsBefore = toastEnv.runs.length;
  const toastNotifiesBefore = toastNotifies;
  toastCard.handlers.on_hover(true, toastEnv.cx);
  toastCard.handlers.on_click({}, toastEnv.cx);
  toastDismiss.handlers.on_hover(true, toastEnv.cx);
  toastDismiss.handlers.on_click({}, toastEnv.cx);
  assert.equal(toastEnv.timers.filter(t => !t.cancelled).length, toastTimersBefore, "toast leaks 0 timers post-close");
  assert.equal(toastEnv.runs.length, toastRunsBefore, "toast runs 0 actions post-close");
  assert.equal(toastNotifies, toastNotifiesBefore, "toast emits 0 cx.notify() post-close");

  // 2. Picker direct close() without dismiss()
  const pkEnv = await openPalette("commands", {
    spaces: [{ id: "s1", name: "Work", active: true, tabs: [{ id: "t1", name: "Tab", active: true }] }],
    panes: [{ pane: "pn-1", tab: "t1", terminal: "term-1", focused: true }],
  });
  let pkNotifies = 0;
  pkEnv.cx.notify = () => { pkNotifies++; };
  find(frame(pkEnv), "picker-enter").handlers.on_size_change({}, pkEnv.cx);
  pkEnv.timers.at(-1).fire();
  applyFilter(pkEnv, "Switch");
  const pkTree = frame(pkEnv);
  const pkList = find(pkTree, "pk-list");
  const pkVp = find(pkTree, "pk-list-viewport");
  const pkClear = find(pkTree, "picker-clear");
  const pkEsc = find(pkTree, "picker-esc");
  const pkRow = listChildren(pkList).find(el => typeof el.elementId === "string" && el.elementId.startsWith("pk-action-"));
  assert.ok(pkRow);

  pkEnv.view.close();
  assert.equal(pkEnv.view.render(pkEnv.cx), null, "closed Picker.render() returns null");

  const pkTimersBefore = pkEnv.timers.filter(t => !t.cancelled).length;
  const pkRunsBefore = pkEnv.runs.length;
  const pkNotifiesBefore = pkNotifies;
  pkRow.handlers.on_hover(true, pkEnv.cx);
  pkRow.handlers.on_click({}, pkEnv.cx);
  pkTree.handlers.on_key_down({ keystroke: "down" }, pkEnv.cx);
  pkTree.handlers.on_key_down({ keystroke: "escape" }, pkEnv.cx);
  pkVp.handlers.on_scroll_wheel?.({ delta: { y: -20 } }, pkEnv.cx);
  pkVp.handlers.on_size_change({ height: 200 }, pkEnv.cx);
  pkVp.handlers.on_hover(true, pkEnv.cx);
  pkClear.handlers.on_hover(true, pkEnv.cx);
  pkClear.handlers.on_click({}, pkEnv.cx);
  pkEsc.handlers.on_click({}, pkEnv.cx);
  pkEnv.view.go(pkEnv.view.rows().find(r => r.kind === "action"), pkEnv.cx);
  assert.equal(pkEnv.timers.filter(t => !t.cancelled).length, pkTimersBefore, "picker leaks 0 timers post-close");
  assert.equal(pkEnv.runs.length, pkRunsBefore, "picker runs 0 commands post-close");
  assert.equal(pkNotifies, pkNotifiesBefore, "picker emits 0 cx.notify() post-close");
});

test("hidden Picker and New Menu defer discovery and start one lookup on presentation", async () => {
  for (const mod of ["picker", "new-menu"]) {
    const fixtures = { visible: false };
    const env = await open(mod, {}, fixtures);
    const reads = mod === "picker" ? env.machineReads : env.agentReads;
    for (const timer of env.timers.slice()) timer.fire();
    env.view.render(env.cx);
    assert.equal(reads(), 0);
    fixtures.visible = true;
    env.view.render(env.cx);
    env.view.render(env.cx);
    await env.resolve(mod === "picker" ? machines("Ready") : [agent("Ready")]);
    assert.equal(reads(), 1);
  }
});

test("NewMenu and Picker pass the active space and live folder when a file preview tab is focused, and recognize cmd-t layout binding", async () => {
  const sharedFixtures = {
    spaces: [
      { id: "space-a", name: "repo-a", folder: "/repo-a", active: false, tabs: [{ id: "ta", name: "1", active: true }] },
      { id: "space-b", name: "repo-b", folder: "/Users/stale", active: true, tabs: [{ id: "tb-term", name: "1", active: false }, { id: "tb-file", name: "README.md", active: true }] },
    ],
    panes: [
      { pane: "pa", tab: "ta", terminal: "t1", cwd: "/repo-a", focused: true },
      { pane: "pb-term", tab: "tb-term", terminal: "t2", cwd: "/repo-b", focused: false },
      { pane: "pb-file", tab: "tb-file", mod: "echo-files", terminal: null, cwd: null, focused: false },
    ],
    focused: { space: "space-b", tab: "tb-file", pane: "pb-file", terminal: null, cwd: null },
    keys: [
      { section: "global", keys: "cmd-t", action: "tab.new" },
      { section: higKeys, keys: "cmd-t", action: "echo-tabs.new-tab" },
    ],
  };

  // NewMenu Terminal & Agent both pass { space: "space-b", folder: "/repo-b" } and keep the ⌘T hint.
  const nm = await open("new-menu", {}, { ...sharedFixtures, props: { agents: [agent("claude")] } });
  const nmFrame = nm.view.render(nm.cx);
  assert.ok(words(find(nmFrame, "terminal")).includes("⌘T"), "NewMenu recognizes layout cmd-t -> echo-tabs.new-tab");
  find(nmFrame, "terminal").handlers.on_click({}, nm.cx);
  await new Promise(resolve => setImmediate(resolve));
  for (const timer of nm.timers.slice()) timer.fire();
  assert.deepEqual(plain(nm.runs), [["tab.new", { space: "space-b", folder: "/repo-b" }]]);
  nm.view.close();

  const nmAgent = await open("new-menu", {}, { ...sharedFixtures, props: { agents: [agent("claude")] } });
  find(nmAgent.view.render(nmAgent.cx), "claude").handlers.on_click({}, nmAgent.cx);
  await new Promise(resolve => setImmediate(resolve));
  for (const timer of nmAgent.timers.slice()) timer.fire();
  assert.deepEqual(plain(nmAgent.runs), [["tab.new", { name: "claude", argv: ["claude"], space: "space-b", folder: "/repo-b" }]]);
  nmAgent.view.close();

  // Picker Commands resolves echo-tabs.new-tab to New tab with ⌘T and passes active space + live folder.
  const pkCmd = await openPalette("commands", sharedFixtures);
  const cmdRow = find(frame(pkCmd), "pk-action-Tab-tab.new");
  assert.deepEqual(words(cmdRow), ["New tab", "⌘T"]);
  applyFilter(pkCmd, "new tab");
  submitPicker(pkCmd);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(pkCmd.runs), [["tab.new", { space: "space-b", folder: "/repo-b" }]]);
  pkCmd.view.close();

  // Picker Search "New Terminal Tab" passes active space + live folder.
  const pkSearch = await open("picker", { [MACHINES]: [] }, sharedFixtures);
  applyFilter(pkSearch, "zz-no-match");
  submitPicker(pkSearch);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(pkSearch.runs), [["tab.new", { space: "space-b", folder: "/repo-b" }]]);
  pkSearch.view.close();
});

test("Picker hardens scrolling render against malformed tabs, non-finite wheel deltas, duplicate machines/sub-agents, and hover churn", async () => {
  const tabs = Array.from({ length: 14 }, (_, i) => ({
    id: `t-${i}`,
    name: i === 6 ? undefined : i === 7 ? null : `Tab ${i} | Space`,
    active: i === 0,
    status: i === 2 ? "working" : i === 3 ? "done" : i === 4 ? "blocked" : i === 5 ? "idle" : undefined,
  }));
  const env = await open("picker", { [MACHINES]: ["box", "box", "here", ""] }, {
    colors: { idle: undefined },
    spaces: [
      { id: "s1", name: "Space", active: true, tabs },
      { id: "s2", name: "LoadingSpace", active: false, tabs: undefined },
    ],
    panes: [
      { pane: "p1", tab: "t-0", terminal: "term-root", focused: true },
      { pane: "p2", tab: "t-1", terminal: "term-root" },
    ],
    terminals: [
      { address: "term-root", state: "live" },
      { address: "sub-dup", parent: "term-root", state: "live", title: "Worker" },
    ],
  });
  const vp = () => find(env.view.render(env.cx), "pk-list-viewport");
  vp().handlers.on_size_change({ height: 140 }, env.cx);
  vp().handlers.on_hover(true, env.cx);

  // Non-finite wheel delta must not corrupt scroll offset or blank the list.
  vp().handlers.on_scroll_wheel({ delta: { y: Number.NaN } }, env.cx);
  vp().handlers.on_scroll_wheel({ delta: {} }, env.cx);
  assert.equal(env.view.scroll, 0);
  assert.ok(find(vp(), "pk-t-0"), "list remains rendered after malformed wheel events");

  // Scroll through every row including undefined/null tab names, working/done/blocked/idle statuses, and machine rows.
  for (let step = 0; step < 12; step++) {
    vp().handlers.on_scroll_wheel({ delta: { y: -48 } }, env.cx);
    const tree = vp();
    assert.ok(tree, `frame renders cleanly at scroll step ${step}`);
    const thumb = find(tree, "pk-scroll-thumb");
    assert.ok(thumb, "slim pill thumb stays visible while hovered");
    assert.deepEqual(thumb.styles.w, [4]);
    assert.deepEqual(thumb.styles.right, [2]);
    assert.deepEqual(thumb.styles.rounded_full, []);
  }

  // Duplicate sub-agent across tabs and duplicate/reserved machines appear at most once.
  const rows = env.view.rows();
  assert.equal(rows.filter(r => r.kind === "sub" && r.sub.address === "sub-dup").length, 1);
  assert.equal(rows.filter(r => r.kind === "space" && r.machine === "box").length, 1);
  assert.equal(rows.filter(r => r.kind === "space" && r.machine === "here").length, 0);

  // Active wheel scrolling suppresses row hover churn so stationary pointer does not fight scroll.
  const atBeforeHover = env.view.at;
  const visibleRow = listChildren(find(vp(), "pk-list")).find(el => el.handlers?.on_hover);
  assert.ok(visibleRow);
  visibleRow.handlers.on_hover(true, env.cx);
  assert.equal(env.view.at, atBeforeHover, "row hover suppressed during active wheel scroll");

  env.view.close();
});

test("Spotlight drill clips translated rows inside 8 px bounds and contrast themes tint shared thumbs", async () => {
  // #5: Drill animation translates #pk-list inside #pk-list-clip (8..W-8) without crossing stationary fades or outer thumb (2..6)
  const commands = Array.from({ length: 16 }, (_, i) => ({ name: `cmd.${i}`, args: [], about: `Command ${i}` }));
  const pk = await open("picker", {
    [MACHINES]: [],
    "echo-picker.mode": { mode: "commands", seq: 1 },
  }, {
    commands,
    themes: ["echo-dark", "echo-light", "echo-contrast-dark", "echo-contrast-light"],
  });
  const vp = () => find(pk.view.render(pk.cx), "pk-list-viewport");
  vp().handlers.on_size_change({ height: 140 }, pk.cx);
  vp().handlers.on_hover(true, pk.cx);
  assert.equal(find(vp(), "pk-list").handlers.on_scroll_wheel, undefined, "only full-width viewport handles wheel so thumb and rows share one handler");
  assert.equal(typeof vp().handlers.on_scroll_wheel, "function");
  vp().handlers.on_scroll_wheel({ delta: { y: -40 } }, pk.cx);
  assert.equal(pk.view.scroll, 40, "wheeling on full-width viewport advances list exactly once");
  const before = vp();
  const clipBefore = find(before, "pk-list-clip");
  assert.ok(find(clipBefore, "pk-fade-top") && find(clipBefore, "pk-fade-bottom"), "fades live inside 8 px clip");
  assert.equal(find(clipBefore, "pk-scroll-thumb"), null, "scroll thumb lives outside clip on full-width viewport");
  assert.deepEqual([find(before, "pk-scroll-thumb").styles.right, find(before, "pk-scroll-thumb").styles.w], [[2], [4]]);

  // Drill forward (dir = 1) and back (dir = -1): list translates ±6 px inside clip while thumb stays outside
  pk.view.beginDrill(1, pk.cx, () => {});
  const drillOutFwd = vp();
  assert.deepEqual(find(find(drillOutFwd, "pk-list-clip"), "pk-list").styles.left, [-6]);
  assert.equal(find(find(drillOutFwd, "pk-list-clip"), "pk-scroll-thumb"), null);
  assert.ok(find(drillOutFwd, "pk-scroll-thumb"));

  pk.view.beginDrill(-1, pk.cx, () => {});
  const drillOutBack = vp();
  assert.deepEqual(find(find(drillOutBack, "pk-list-clip"), "pk-list").styles.left, [6]);

  // Reduce Motion keeps zero horizontal displacement during drill
  pk.store.set("echo.system", { reduceMotion: true });
  pk.view.beginDrill(1, pk.cx, () => {});
  assert.deepEqual(find(vp(), "pk-list").styles.left, [0]);
  pk.view.close();

  // #2 & #6: New Tab menu 5 px drag track avoids row overlap, and manual echo-contrast-dark / echo-contrast-light themes get high-contrast thumbs
  for (const [themeName, surface, expectedBg] of [
    ["echo-contrast-dark", "#141414", "#ffffff66"],
    ["echo-contrast-light", "#f5f5f5", "#00000055"],
  ]) {
    const nm = await open("new-menu", { "echo.system": { increaseContrast: false } }, {
      theme: themeName,
      colors: { surface, background: surface },
      props: { agents: Array.from({ length: 20 }, (_, i) => agent("Ag" + i)) },
    });
    nm.view.scroll.content_size = () => ({ width: 220, height: 600 });
    nm.view.scroll.viewport_size = () => ({ width: 220, height: 300 });
    const initial = nm.view.render(nm.cx);
    find(initial, "new-menu-agents-viewport").handlers.on_hover(true, nm.cx);
    const hovered = nm.view.render(nm.cx);
    const pillBar = find(hovered, "new-menu-agents-pill-scrollbar");
    const nativeWrap = find(hovered, "new-menu-agents-native-scrollbar");
    const thumb = find(hovered, "new-menu-agents-scroll-thumb");
    assert.deepEqual([pillBar.styles.w, nativeWrap.styles.w, nativeWrap.styles.right], [[5], [5], [0]]);
    assert.deepEqual([thumb.styles.right, thumb.styles.w, thumb.styles.bg], [[1], [3], [expectedBg]], `${themeName} uses high-contrast 3 px thumb inside 5 px track`);
    nm.view.close();
  }
});

test("Focus removes split commands and bindings even after the picker cached them", async () => {
  for (const mode of ["commands", "keybinds"]) {
    const env = await openPalette(mode, { keys: [
      { section: higKeys, keys: "cmd-d", action: "echo-chrome.split-right" },
      { section: higKeys, keys: "cmd-shift-d", action: "echo-chrome.split-down" },
    ] });
    const splits = () => env.view.rows().filter(r => r.command?.startsWith("echo-chrome.split-"));
    const before = splits();
    assert.equal(before.length, 2);
    env.store.set("echo.focus-mode", { active: true });
    assert.equal(splits().length, 0);
    env.view.go(before[0], env.cx);
    assert.equal(env.runs.length, 0);
    env.store.delete("echo.focus-mode");
    assert.equal(splits().length, 2);
  }
});
