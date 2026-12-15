import { readFileSync } from "node:fs";
import vm from "node:vm";

export const read = file => readFileSync(new URL(file, import.meta.url), "utf8");

const elements = new WeakSet();
const attached = new WeakSet();
function attach(el) {
  if (!elements.has(el)) return el;
  if (attached.has(el)) throw new Error("GPUI elements can only be attached to one parent once");
  attached.add(el);
  return el;
}

export function element() {
  const target = { childrenList: [], styles: {}, handlers: {}, transitions: {}, springs: {} };
  const node = new Proxy(target, {
    get(state, method) {
      if (method in state) return state[method];
      if (typeof method !== "string") return undefined;
      return (...args) => {
        if (method === "id") state.id = args[0];
        else if (method === "child") state.childrenList.push(attach(args[0]));
        else if (method === "children") state.childrenList.push(...args[0].map(attach));
        else if (method === "when") { if (args[0]) args[1](node); }
        else if (method.startsWith("on_")) state.handlers[method] = args.at(-1);
        else {
          if (method === "transition") state.transitions[args[0]] = args[1];
          if (method === "spring") state.springs[args[0]] = args[1];
          state.styles[method] = args;
        }
        return node;
      };
    },
  });
  elements.add(node);
  return node;
}

export function find(node, id) {
  if (typeof node !== "object" || !node) return;
  if (node.id === id) return node;
  for (const child of node.childrenList) {
    const match = find(child, id);
    if (match) return match;
  }
}

export const strings = node => typeof node === "string" ? node : (node?.childrenList ?? []).map(strings).join(" ");
export const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

export async function fixture({ clock = Date, linearGradient = (...args) => args } = {}) {
  const layout = JSON.parse(read("../../../layouts/echo.json"));
  const shell = layout.children.find(node => node.id === "shell");
  const [sidebar, work] = shell.children;
  const [, body] = work.children;
  const [, inspector] = body.children;
  const stack = inspector.children.find(node => node.id === "inspector-body");
  const space = { id: "a", active: true, name: "Scratch A", branch: "main", machine: "This Mac", tabs: [] };
  const spaces = [space];
  const agents = [{ status: "blocked", address: "agent-a", title: "Review changes" }, { status: "working", address: "agent-b" }];
  const data = new Map([["layout", "echo"]]);
  const reads = [];
  const scrolls = [];
  const env = { sidebar, inspector, stack, space, spaces, agents, scrolls, commands: [], titles: [], overlays: [], stop: 0, ready: false, timers: [], intervals: [], spawns: [], agentReads: [] };
  Object.assign(env, { panes: [], terminals: [], closedOverlays: [], pendingClose: [], deferClose: false, scrollHandles: [], focusHandles: [], exec: () => Promise.resolve(null) });
  const mounted = new Map();
  function handle(handles, methods) {
    if (env.renderingMenu) throw new Error("Handle allocation during chooser render");
    const handle = { ...methods, release() { this.released = true; } };
    handles.push(handle);
    return handle;
  }
  const cx = {
    focus_handle: () => handle(env.focusHandles, { focus() { this.focused = true; } }),
    stop_propagation() { env.stop++; },
    notify() {},
    spawn(fn) { env.spawns.push(fn); },
    timer: {
      every(ms, cb) {
        const timer = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        env.intervals.push(timer);
        return timer;
      },
      after(ms, cb) {
        const timer = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        env.timers.push(timer);
        return timer;
      },
    },
  };
  const colors = Object.fromEntries("surface background raised hover selected chrome popover muted dim foreground working blocked done idle input border solid solid_foreground accent selection ansi1 ansi2 ansi3 ansi4 ansi5 ansi6".split(" ").map(name => [name, "#" + name]));
  env.colors = colors;
  env.look = { zoom: 1, dark: true };
  const pathBuilder = (kind, strokeWidth) => {
    const commands = [];
    const builder = { build: () => ({ kind, strokeWidth, commands }) };
    for (const method of ["move_to", "line_to", "arc_to", "add_polygon", "close"]) {
      builder[method] = (...args) => { commands.push([method, ...args]); return builder; };
    }
    return builder;
  };
  env.settingsReads = 0;
  const stubs = {
    "gpui-kit": { View: class {}, div: element, svg: icon => Object.assign(element(), { icon }), image: element,
      PathBuilder: { stroke: width => pathBuilder("stroke", width), fill: () => pathBuilder("fill") },
      Background: { linear_gradient: linearGradient } },
    "gpui-base": { h_flex: element, v_flex: element,
      Scrollbar: { vertical: list => Object.assign(element(), { list }) },
      ScrollHandle: { new: () => handle(env.scrollHandles, { scroll_to_item: i => scrolls.push(i) }) } },
    herdr: {
      agents: () => env.agents,
      checking: () => false,
      exec: (...args) => env.exec(...args),
      knownAgents: options => new Promise((resolve, reject) => env.agentReads.push({ options: plain(options), resolve, reject })),
      layout: () => layout,
      nextCommand: () => new Promise(resolve => reads.push(resolve)),
      props: () => env.props,
      openOverlay: spec => env.overlays.push(plain(spec)),
      closeOverlay: id => {
        env.closedOverlays.push(id);
        if (env.deferClose) {
          const view = mounted.get(id);
          mounted.delete(id);
          if (view) env.pendingClose.push(() => view.close());
          return;
        }
        mounted.get(id)?.close();
        mounted.delete(id);
      },
      panes: () => env.panes,
      terminals: () => env.terminals,
      run: (name, args) => {
        env.commands.push([name, plain(args)]);
        const node = [sidebar, inspector].find(node => node.id === args?.id);
        if (node && name === "layout.hide") node.hidden = true;
        if (node && name === "layout.show") node.hidden = false;
        if (name === "layout.select" && args.stack === stack.id) stack.active = args.child;
      },
      settings: () => { env.settingsReads++; return env.look; },
      setShared: (key, value) => data.set(key, value),
      setWindowTitle: title => env.titles.push(title),
      shared: key => data.get(key),
      spaces: () => spaces,
      theme: () => colors,
      updates: () => ({ app: { ready: env.ready } }),
      window: () => ({ visible: env.visible !== false, platform: env.platform ?? "macos", fullscreen: env.fullscreen ?? false, buttons: env.windowButtons, active: env.windowActive ?? true }),
    },
  };
  const context = vm.createContext({ Date: clock, localStorage: { getItem: () => null }, window: { paint_path: (path, gradient) => Object.assign(element(), { path, gradient }), mouse_position: () => env.pointer, viewport_size: () => ({ width: 1010 }) } });
  const modules = new Map(Object.entries(stubs).map(([key, exports]) => [
    key, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context }),
  ]));
  modules.set("./hig-ui.js", new vm.SourceTextModule(read("../hig-ui.js"), { context }));
  modules.set("./needs-you.js", new vm.SourceTextModule(read("../needs-you.js"), { context }));
  const code = new vm.SourceTextModule(read("../main.js"), { context });
  await code.link(name => modules.get(name));
  await code.evaluate();
  const chrome = new code.namespace.default();
  chrome.init(undefined, cx);
  const render = () => chrome.render(cx);
  const commandLoop = env.spawns.at(-1);
  const header = new code.namespace.default();
  header.init({ role: "inspector-tabs" }, cx);
  const sidebarHeader = new code.namespace.default();
  sidebarHeader.init({ role: "sidebar-header" }, cx);
  const helpers = modules.get("./hig-ui.js").namespace;
  return Object.assign(env, { chrome, header, helpers, cx, render, layout, node: id => find(render(), id), data,
    systemKey: helpers.systemKey, sidebarHeader, renderSidebar: () => sidebarHeader.render(cx), renderHeader: () => header.render(cx),
    collectBlocked: modules.get("./needs-you.js").namespace.collectBlocked,
    mountMenu(id = env.overlays.length) {
      env.props = { ...env.overlays[id - 1].props, overlay: id };
      const view = new code.namespace.default();
      try { view.init(undefined, cx); } finally { env.props = undefined; }
      mounted.set(id, view);
      return {
        render() {
          env.renderingMenu = true;
          try { return view.render(cx); } finally { env.renderingMenu = false; }
        },
        close: () => stubs.herdr.closeOverlay(id),
      };
    },
    async dispatch(command) {
      if (!reads.length) commandLoop(cx);
      reads.shift()(command);
      await new Promise(resolve => setImmediate(resolve));
    },
  });
}
