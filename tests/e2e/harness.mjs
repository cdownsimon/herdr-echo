import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

export const PKG_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
export const MODS_DIR = path.join(PKG_ROOT, "mods");
export const THEMES_DIR = path.join(PKG_ROOT, "themes");
export const LAYOUTS_DIR = path.join(PKG_ROOT, "layouts");

export const WORKSPACE_MODS = [
  "echo-agents",
  "echo-chrome",
  "echo-files",
  "echo-git",
  "echo-menu",
  "echo-new-menu",
  "echo-pane",
  "echo-picker",
  "echo-spaces",
  "echo-tabs",
  "echo-toast",
];

export const THEME_NAMES = [
  "echo-dark",
  "echo-contrast-dark",
  "echo-light",
  "echo-contrast-light",
];

export function loadThemeJson(name) {
  return JSON.parse(fs.readFileSync(path.join(THEMES_DIR, `${name}.json`), "utf8"));
}

export function loadAllThemes() {
  return Object.fromEntries(THEME_NAMES.map(name => [name, loadThemeJson(name)]));
}

export function loadLayoutJson() {
  return JSON.parse(fs.readFileSync(path.join(LAYOUTS_DIR, "echo.json"), "utf8"));
}

// ── WCAG sRGB Luminance, Alpha Compositing & Contrast Helpers ────────────────
const channel = (color, i) => Number.parseInt(color.slice(i, i + 2), 16);
const colorBytes = color => [1, 3, 5].map(i => channel(color, i));
const toHex2 = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

export function isHexColor(color) {
  return typeof color === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color);
}

export function alphaOf(color) {
  if (!isHexColor(color)) return 1;
  return color.length === 9 ? channel(color, 7) / 255 : 1;
}

export function blend(fg, bg, opacity = alphaOf(fg)) {
  if (!isHexColor(fg) || !isHexColor(bg)) return fg ?? bg;
  const base = colorBytes(bg);
  return "#" + colorBytes(fg).map((c, i) => toHex2(c * opacity + base[i] * (1 - opacity))).join("");
}

export function luminance(color) {
  return colorBytes(color).reduce((sum, n, i) => {
    const s = n / 255;
    const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][i];
  }, 0);
}

export function contrastRatio(a, b, backdrop) {
  const fg = backdrop && alphaOf(a) < 1 ? blend(a, backdrop) : a;
  const bg = backdrop && alphaOf(b) < 1 ? blend(b, backdrop) : b;
  const la = luminance(fg), lb = luminance(bg);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// ── Cross-Realm Safe Plain Clone & Tree Helpers ──────────────────────────────
export function plain(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

let vlistRenderDepth = 0;

export function element(kind = "div") {
  const target = {
    kind,
    elementId: undefined,
    childrenList: [],
    styles: {},
    styleCallbacks: {},
    handlers: {},
    transitions: {},
    springs: {},
    springHistory: {},
    calls: [],
  };
  const node = new Proxy(target, {
    get(state, method) {
      if (method in state) return state[method];
      if (typeof method !== "string" || method === "then") return undefined;
      return (...args) => {
        if (method === "aria_checked") throw new TypeError("unknown element method aria_checked");
        if (vlistRenderDepth > 0 && method.startsWith("on_")) {
          throw new Error(`GPUI v_virtual_list forbids registering ${method}() inside render(range)`);
        }
        state.calls.push([method, ...args]);
        if (method === "id") {
          state.elementId = args[0];
        } else if (method === "child") {
          if (args[0] !== undefined && args[0] !== null) state.childrenList.push(args[0]);
        } else if (method === "children") {
          for (const c of args[0] ?? []) {
            if (c !== undefined && c !== null) state.childrenList.push(c);
          }
        } else if (method === "when") {
          if (args[0] && args[1](node) !== node) throw new Error("when(...) must return the element");
        } else if (method === "trigger" || method === "content") {
          state[method] = args[0];
          state.styles[method] = args;
          if (args[0] && typeof args[0] === "object") state.childrenList.push(args[0]);
        } else if (method === "track_scroll") {
          state.scrollHandle = args[0];
          state.styles[method] = args;
        } else if (method === "on_mouse_down" || method === "on_mouse_up" || method === "on_window_mouse_up") {
          if (args.length >= 2) {
            const [button, handler] = args;
            assert.ok(["left", "right", "middle", "back", "forward"].includes(button),
              `${method} requires a valid mouse button, got: ${String(button)}`);
            assert.equal(typeof handler, "function", `${method} requires a handler function`);
            if (method === "on_mouse_down") state.mouseDownButton = button;
            else state.mouseUpButton = button;
            state.handlers[`${method}:${button}`] = handler;
            if (button === "left") state.handlers[method] = handler;
          } else {
            state.handlers[method] = args[0];
          }
        } else if (method.startsWith("on_")) {
          state.handlers[method] = args.at(-1);
        } else {
          if (method === "transition") state.transitions[args[0]] = args[1];
          if (method === "spring") {
            state.springs[args[0]] = args[1];
            (state.springHistory[args[0]] ??= []).push(args[1]);
          }
          if (method === "hover" || method === "active" || method === "focus") {
            (state.styleCallbacks[method] ??= []).push(args[0]);
          }
          state.styles[method] = args;
        }
        return node;
      };
    },
    set(state, prop, value) {
      state[prop] = value;
      return true;
    },
  });
  return node;
}

export function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.elementId === id) return node;
  for (const child of node.childrenList ?? []) {
    const match = find(child, id);
    if (match) return match;
  }
  return null;
}

export function findAll(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const child of node.childrenList ?? []) findAll(child, pred, out);
  return out;
}

export function strings(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return "";
  return (node.childrenList ?? []).map(strings).join(" ");
}

export function evalStyleCallbacks(node, kind) {
  const fns = node?.styleCallbacks?.[kind] ?? (node?.styles?.[kind] ? [node.styles[kind][0]] : []);
  const out = element();
  for (const fn of fns) if (typeof fn === "function") fn(out);
  return out;
}

export function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = findLayoutNode(child, id);
    if (hit) return hit;
  }
  return null;
}

export function ok(stdout = "", stderr = "") {
  return { code: 0, stdout, stderr };
}

export function fail(stderr = "error", code = 1, stdout = "") {
  return { code, stdout, stderr };
}

export async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function makePathBuilder(kind, strokeWidth) {
  const commands = [];
  const builder = { build: () => ({ kind, strokeWidth, commands }) };
  for (const method of ["move_to", "line_to", "arc_to", "cubic_bezier_to", "add_polygon", "dash_array", "close"]) {
    builder[method] = (...args) => {
      commands.push([method, ...args]);
      return builder;
    };
  }
  return builder;
}

const PRIME_ID_RE = /(-enter|^detail-enter-|^sidebar-entry-|^inspector(-tabs)?-motion-|^inspector-tab-focus-|^peek-sheet-seed|^pk-mode-request-|^pk-viewport-grow-|-fade-|-refresh-|^read-fade-|-phase-|^graph-heights-|-start-|^files-follow-)/;

export function createHostEnv(options = {}) {
  const themes = loadAllThemes();
  const initialThemeName = options.themeName ?? "echo-dark";
  const layout = options.layout ?? loadLayoutJson();
  if (options.inspectorOpen) {
    const insp = findLayoutNode(layout, "inspector");
    if (insp) insp.hidden = false;
  }
  const store = options.store ?? new Map(Object.entries({ layout: "echo", ...(options.sharedInit ?? {}) }));
  const storage = options.storage ?? new Map(Object.entries(options.storageInit ?? {}));

  const defaultSpaces = options.spaces ?? [
    {
      id: "space-1",
      active: true,
      name: "Workspace",
      folder: "/repo",
      branch: "main",
      machine: null,
      tabs: [{ id: "tab-1", active: true, name: "Terminal" }],
    },
  ];
  const defaultPanes = options.panes ?? [
    {
      pane: "pane-1",
      id: "pane-1",
      tab: "tab-1",
      cwd: "/repo",
      focused: true,
      terminal: "term-1",
      title: "claude: Implement feature",
      status: "idle",
      program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", agent: true },
    },
  ];

  let nextTimerId = 1;
  let nextOverlaySeq = 0;
  const allTimers = [];
  const allWatches = [];
  const allFocusHandles = [];
  const allInputStates = [];
  const allTextareaStates = [];
  const allEditorStates = [];
  const allScrollHandles = [];
  const mountedByMod = new Map();
  const mountedByOverlay = new Map();
  const activeOverlays = new Map();
  const commandQueues = new Map(); // modName -> Array<{ resolve } | string>
  const commandWaiters = new Map(); // modName -> Array<resolve>

  const env = {
    now: options.now ?? 1_700_000_000_000,
    themes,
    themeName: initialThemeName,
    colors: options.colors ?? structuredClone(themes[initialThemeName].colors),
    settings: {
      dark: !initialThemeName.includes("light"),
      zoom: 1,
      font_family: "JetBrains Mono",
      font: "Hack Nerd Font Mono",
      font_size: 14,
      theme: initialThemeName,
      nativePreview: false,
      ...(options.settings ?? {}),
    },
    windowState: {
      platform: "macos",
      active: true,
      fullscreen: false,
      maximized: false,
      buttons: false,
      ...(options.window ?? {}),
    },
    viewport: { width: 1280, height: 800, ...(options.viewport ?? {}) },
    pointer: { x: 200, y: 200, ...(options.pointer ?? {}) },
    layout,
    spaces: structuredClone(defaultSpaces),
    panes: structuredClone(defaultPanes),
    terminals: structuredClone(options.terminals ?? [{ address: "term-1", state: "live" }]),
    terminalRowsHandler: options.terminalRows ?? null,
    agents: structuredClone(options.agents ?? []),
    knownAgentsList: structuredClone(options.knownAgents ?? [
      { key: "claude", name: "Claude Code", installed: true, run: ["claude"], icon: "icons/claude.svg", tint: false },
      { key: "codex", name: "Codex", installed: true, run: ["codex"], icon: "icons/codex.svg", tint: false },
    ]),
    machines: structuredClone(options.machines ?? []),
    focused: options.focused !== undefined
      ? structuredClone(options.focused)
      : { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: "term-1", cwd: "/repo" },
    keys: structuredClone(options.keys ?? []),
    commands: structuredClone(options.commands ?? []),
    themesList: options.themesList ?? THEME_NAMES.map(name => ({
      name,
      light: name.includes("light"),
      colors: structuredClone(themes[name].colors),
    })),
    layoutsList: options.layoutsList ?? ["echo", "default"],
    updates: structuredClone(options.updates ?? { app: { version: "0.3.3", ready: false } }),
    texts: { ...(options.texts ?? {}) },
    fsEntries: options.fsEntries ?? null,
    fsFiles: options.fsFiles ?? {},
    store,
    storage,
    ran: [],
    overlays: [],
    closedOverlays: [],
    notifications: [],
    clipboard: [],
    openedUrls: [],
    titles: [],
    execs: [],
    hcs: [],
    agentOrders: [],
    checking: Boolean(options.checking),
    execHandler: options.exec ?? null,
    hcHandler: options.hc ?? null,
    routes: options.routes ? [...options.routes] : [],
    timers: allTimers,
    watches: allWatches,
    focusHandles: allFocusHandles,
    inputStates: allInputStates,
    textareaStates: allTextareaStates,
    editorStates: allEditorStates,
    scrollHandles: allScrollHandles,
    mountedByMod,
    mountedByOverlay,
    activeOverlays,
    autoMountOverlays: options.autoMountOverlays ?? false,
    pendingOverlayMounts: [],

    setTheme(name) {
      env.themeName = name;
      env.settings.theme = name;
      env.settings.dark = !name.includes("light");
      env.colors = structuredClone(themes[name].colors);
    },

    activeTimers() {
      return allTimers.filter(t => !t.cancelled && t.active);
    },

    activeWatches() {
      return allWatches.filter(w => !w.cancelled && !w.settled);
    },

    setCommandHandler(modName, fn) {
      // Optional hook
    },

    async dispatch(modName, command) {
      const waiters = commandWaiters.get(modName) ?? [];
      while (waiters.length) {
        const entry = waiters[0];
        if (!entry.isClosed()) {
          entry.resolve(command);
          await flushMicrotasks();
          return true;
        }
        waiters.shift();
      }
      const q = commandQueues.get(modName) ?? [];
      q.push(command);
      commandQueues.set(modName, q);
      await flushMicrotasks();
      return false;
    },

    async advanceTimers(ms) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError(`advanceTimers(ms) requires a finite non-negative number, got: ${ms}`);
      }
      const target = env.now + ms;
      const maxTicks = options.maxTimerTicks ?? Math.max(100_000, Math.ceil(ms) * 2);
      let guard = 0;
      while (true) {
        let next = null;
        for (const t of allTimers) {
          if (t.cancelled || !t.active || t.at > target) continue;
          if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t;
        }
        if (!next) break;
        if (guard++ >= maxTicks) {
          throw new Error(`advanceTimers(${ms}) exceeded maxTicks (${maxTicks})`);
        }
        env.now = next.at;
        if (next.interval > 0) next.at += next.interval;
        else next.active = false;
        next.cb(next.cx);
        await flushMicrotasks(6);
      }
      env.now = target;
      await flushMicrotasks(4);
    },

    async mountPendingOverlays() {
      while (env.pendingOverlayMounts.length) {
        const spec = env.pendingOverlayMounts.shift();
        if (!activeOverlays.has(spec.id)) continue;
        if (spec.mod?.startsWith("echo-")) {
          const inst = await env.mount(spec.mod, { ...(spec.props ?? {}), overlay: spec.id });
          const rec = activeOverlays.get(spec.id);
          if (rec) rec.instance = inst;
        }
      }
    },

    openOverlay(spec) {
      const id = `ov-${++nextOverlaySeq}`;
      const record = { id, ...plain(spec) };
      env.overlays.push(record);
      activeOverlays.set(id, { id, spec: record, instance: null });
      if (env.autoMountOverlays && record.mod?.startsWith("echo-")) {
        env.pendingOverlayMounts.push(record);
      }
      return id;
    },

    closeOverlay(id) {
      if (!id) return;
      env.closedOverlays.push(id);
      const rec = activeOverlays.get(id);
      activeOverlays.delete(id);
      const inst = mountedByOverlay.get(id) ?? rec?.instance;
      if (inst) {
        mountedByOverlay.delete(id);
        inst.close();
      }
    },

    run(command, args = {}) {
      const cleanArgs = plain(args) ?? {};
      env.ran.push([command, cleanArgs]);

      if (command === "layout.hide" && cleanArgs.id) {
        const node = findLayoutNode(env.layout, cleanArgs.id);
        if (node) node.hidden = true;
      } else if (command === "layout.show" && cleanArgs.id) {
        const node = findLayoutNode(env.layout, cleanArgs.id);
        if (node) node.hidden = false;
      } else if (command === "layout.select" && cleanArgs.stack) {
        const stack = findLayoutNode(env.layout, cleanArgs.stack);
        if (stack) stack.active = cleanArgs.child;
      } else if (command === "layout.resize" && cleanArgs.id && Number.isFinite(cleanArgs.px)) {
        const node = findLayoutNode(env.layout, cleanArgs.id);
        if (node) node.size = { ...(node.size ?? {}), px: cleanArgs.px };
      } else if (command === "layout.switch" && cleanArgs.name) {
        store.set("layout", cleanArgs.name);
      } else if (command === "app.theme" && cleanArgs.name && themes[cleanArgs.name]) {
        env.setTheme(cleanArgs.name);
      } else if (command === "space.select") {
        let target = env.spaces.find(s => s.id === cleanArgs.id);
        if (!target && Number.isInteger(cleanArgs.index)) target = env.spaces[cleanArgs.index - 1];
        if (target) {
          for (const s of env.spaces) s.active = s.id === target.id;
          const activeTab = target.tabs?.find(t => t.active) ?? target.tabs?.[0];
          const pane = env.panes.find(p => p.tab === activeTab?.id);
          env.focused = {
            space: target.id,
            tab: activeTab?.id ?? null,
            pane: pane?.pane ?? null,
            terminal: pane?.terminal ?? null,
            cwd: pane?.cwd ?? target.folder ?? null,
          };
        }
      } else if (command === "tab.select") {
        for (const s of env.spaces) {
          const hit = s.tabs?.find(t => t.id === cleanArgs.id);
          if (hit) {
            for (const sp of env.spaces) sp.active = sp.id === s.id;
            for (const tb of s.tabs) tb.active = tb.id === hit.id;
            const pane = env.panes.find(p => p.tab === hit.id);
            env.focused = {
              space: s.id,
              tab: hit.id,
              pane: pane?.pane ?? null,
              terminal: pane?.terminal ?? null,
              cwd: pane?.cwd ?? s.folder ?? null,
            };
          }
        }
      } else if (command === "tab.close" && cleanArgs.id) {
        for (const s of env.spaces) {
          const idx = (s.tabs ?? []).findIndex(t => t.id === cleanArgs.id);
          if (idx >= 0) {
            s.tabs.splice(idx, 1);
            if (s.tabs.length && !s.tabs.some(t => t.active)) s.tabs[Math.min(idx, s.tabs.length - 1)].active = true;
          }
        }
      } else if (command === "space.close" && cleanArgs.id) {
        const idx = env.spaces.findIndex(s => s.id === cleanArgs.id);
        if (idx >= 0) {
          env.spaces.splice(idx, 1);
          if (env.spaces.length && !env.spaces.some(s => s.active)) {
            env.spaces[Math.min(idx, env.spaces.length - 1)].active = true;
          }
        }
      } else if (command === "pane.focus" && cleanArgs.pane) {
        const pane = env.panes.find(p => p.pane === cleanArgs.pane);
        for (const p of env.panes) p.focused = p.pane === cleanArgs.pane;
        if (pane) {
          const space = env.spaces.find(s => s.tabs?.some(t => t.id === pane.tab));
          env.focused = { space: space?.id ?? null, tab: pane.tab, pane: pane.pane, terminal: pane.terminal ?? null, cwd: pane.cwd ?? null };
        }
      } else if (command === "agent.focus" && cleanArgs.terminal) {
        const pane = env.panes.find(p => p.terminal === cleanArgs.terminal);
        const agent = env.agents.find(a => a.address === cleanArgs.terminal);
        const spaceId = agent?.space ?? env.spaces.find(s => s.tabs?.some(t => t.id === pane?.tab))?.id ?? null;
        if (spaceId) for (const s of env.spaces) s.active = s.id === spaceId;
        env.focused = { space: spaceId, tab: pane?.tab ?? null, pane: pane?.pane ?? null, terminal: cleanArgs.terminal, cwd: pane?.cwd ?? null };
      } else if (command === "mod.open" && cleanArgs.name) {
        const existing = [...activeOverlays.values()].find(o => o.spec.mod === cleanArgs.name);
        if (existing) {
          env.closeOverlay(existing.id);
        } else {
          env.openOverlay({ mod: cleanArgs.name, kind: "popup", frame: "none", props: cleanArgs.props ?? {} });
        }
      } else {
        const dot = command.indexOf(".");
        if (dot > 0) {
          const modName = command.slice(0, dot);
          const subcmd = command.slice(dot + 1);
          const waiters = commandWaiters.get(modName) ?? [];
          let delivered = false;
          while (waiters.length) {
            const entry = waiters[0];
            if (!entry.isClosed()) {
              entry.resolve(subcmd);
              delivered = true;
              break;
            }
            waiters.shift();
          }
          if (!delivered && mountedByMod.get(modName)?.some(i => !i.isClosed)) {
            const q = commandQueues.get(modName) ?? [];
            q.push(subcmd);
            commandQueues.set(modName, q);
          }
        }
      }
    },

    async mount(modName, propsArg = {}, mountOpts = {}) {
      const modDir = path.join(MODS_DIR, modName);
      const entryFile = mountOpts.entry
        ? path.resolve(modDir, mountOpts.entry)
        : path.join(modDir, "main.js");
      const instanceProps = structuredClone(propsArg);
      const localTimers = [];
      const localWatches = [];
      const localFocusHandles = [];
      const localInputStates = [];
      const localTextareaStates = [];
      const localEditorStates = [];
      const localScrollHandles = [];
      const localEntities = [];
      const localWaiters = new Set();
      const localCommandQueue = [];
      let inRender = 0;
      let closed = false;

      const checkNotRendering = (kind) => {
        if (inRender > 0 && !mountOpts.allowAllocInRender) {
          throw new Error(`${kind} allocated during render() in ${modName}`);
        }
      };

      const makeHandle = (bucket, methods = {}) => {
        checkNotRendering("Handle");
        const h = {
          released: false,
          focused: false,
          focusCalls: 0,
          focus() { this.focused = true; this.focusCalls++; },
          is_focused() { return this.focused; },
          release() { this.released = true; this.focused = false; return true; },
          ...methods,
        };
        bucket.push(h);
        allFocusHandles.push(h);
        return h;
      };

      const makeInputState = (opts = {}, bucket = localInputStates, allBucket = allInputStates) => {
        checkNotRendering("InputState/TextareaState");
        const s = {
          opts,
          text: opts.value ?? "",
          released: false,
          focused: false,
          focusCalls: 0,
          sets: 0,
          selection: { start: 0, end: 0 },
          events: {},
          grow: null,
          on(ev, fn) { this.events[ev] = fn; },
          emit(ev, payload = {}, emitCx = cx) { this.events[ev]?.(payload, emitCx); },
          value() { return this.text; },
          set_value(v) { this.text = v; this.sets++; },
          selected_range() { return { ...this.selection }; },
          set_selected_range(r) { this.selection = { ...r }; },
          set_auto_grow(min, max) { this.grow = [min, max]; },
          focus() { this.focused = true; this.focusCalls++; this.events.focus?.({}, cx); },
          blur() { this.focused = false; this.events.blur?.({}, cx); },
          release() { this.released = true; this.focused = false; return true; },
        };
        bucket.push(s);
        allBucket.push(s);
        return s;
      };

      const makeScrollHandle = (isVirtual = false) => {
        checkNotRendering("ScrollHandle");
        const h = {
          isVirtual,
          items: [],
          released: false,
          scroll_to_item(i, mode) { this.items.push(mode !== undefined ? [i, mode] : i); },
          release() { this.released = true; return true; },
        };
        localScrollHandles.push(h);
        allScrollHandles.push(h);
        return h;
      };

      const cx = {
        notifies: 0,
        stopped: 0,
        boundKeys: [],
        notify() { this.notifies++; },
        stop_propagation() { this.stopped++; },
        focus_handle() { return makeHandle(localFocusHandles); },
        bind_keys(bindings) { this.boundKeys.push(...plain(bindings)); },
        write_to_clipboard(text) { env.clipboard.push(text); },
        open_url(url) { env.openedUrls.push(url); },
        spawn(fn) {
          let cancelled = false;
          let done = false;
          const taskCx = {
            ...cx,
            notify: () => cx.notify(),
            write_to_clipboard: text => cx.write_to_clipboard(text),
            open_url: url => cx.open_url(url),
            spawn: fn2 => cx.spawn(fn2),
          };
          Promise.resolve().then(() => fn(taskCx)).finally(() => { done = true; });
          return {
            cancel() { cancelled = true; },
            is_done() { return done || cancelled; },
          };
        },
        timer: {
          after(ms, cb) {
            const t = {
              id: nextTimerId++,
              at: env.now + Math.max(0, ms),
              interval: 0,
              ms,
              cb,
              cx,
              cancelled: false,
              active: true,
              cancel() { this.cancelled = true; this.active = false; },
              fire() { if (!this.cancelled && this.active) { this.active = false; cb(cx); } },
            };
            localTimers.push(t);
            allTimers.push(t);
            return t;
          },
          every(ms, cb) {
            const interval = Math.max(1, ms);
            const t = {
              id: nextTimerId++,
              at: env.now + interval,
              interval,
              ms,
              cb,
              cx,
              cancelled: false,
              active: true,
              cancel() { this.cancelled = true; this.active = false; },
              fire() { if (!this.cancelled && this.active) cb(cx); },
            };
            localTimers.push(t);
            allTimers.push(t);
            return t;
          },
        },
        new(Cls, entityProps) {
          checkNotRendering("cx.new");
          const instance = new Cls();
          instance.init?.(entityProps, cx);
          const entity = {
            instance,
            props: entityProps,
            released: false,
            release() { this.released = true; return true; },
            set_props(p) { this.props = p; },
            get childrenList() {
              inRender++;
              try {
                const el = instance.render(cx);
                return el ? [el] : [];
              } finally {
                inRender--;
              }
            },
          };
          localEntities.push(entity);
          return entity;
        },
      };

      const herdrStub = {
        props: () => instanceProps,
        shared: key => store.get(key),
        setShared: (key, value) => { store.set(key, value); return null; },
        checking: () => env.checking,
        nextCommand: () => {
          if (closed) return new Promise(() => {});
          if (localCommandQueue.length) return Promise.resolve(localCommandQueue.shift());
          const q = commandQueues.get(modName);
          if (q?.length) return Promise.resolve(q.shift());
          return new Promise(resolve => {
            const entry = {
              resolve: cmd => {
                localWaiters.delete(entry);
                const waiters = commandWaiters.get(modName);
                if (waiters) {
                  const idx = waiters.indexOf(entry);
                  if (idx >= 0) waiters.splice(idx, 1);
                }
                resolve(cmd);
              },
              isClosed: () => closed,
            };
            localWaiters.add(entry);
            const w = commandWaiters.get(modName) ?? [];
            w.push(entry);
            commandWaiters.set(modName, w);
          });
        },
        spaces: () => env.spaces,
        panes: () => env.panes,
        focused: () => env.focused,
        terminals: () => env.terminals,
        terminalRows: (terminal, from, count) => env.terminalRowsHandler?.(terminal, from, count) ?? null,
        agents: () => env.agents,
        knownAgents: async opts => {
          if (typeof env.knownAgentsHandler === "function") return env.knownAgentsHandler(opts);
          return env.knownAgentsList;
        },
        layout: () => env.layout,
        machines: () => env.machines,
        updates: () => env.updates,
        keys: () => env.keys,
        commands: () => env.commands,
        themes: () => env.themesList,
        layouts: () => env.layoutsList,
        theme: () => env.colors,
        settings: () => env.settings,
        window: () => env.windowState,
        appHome: () => options.appHome ?? "/app",
        home: () => options.home ?? "/home/u",
        readTextFile: async (filePath, opts) => {
          if (typeof env.readTextFileHandler === "function") return env.readTextFileHandler(filePath, opts);
          if (Object.hasOwn(env.texts, filePath)) {
            const val = env.texts[filePath];
            if (val instanceof Error) throw val;
            return val;
          }
          return null;
        },
        writeTextFile: async (filePath, content, expected = null) => {
          if (typeof env.writeTextFileHandler === "function") return env.writeTextFileHandler(filePath, content, expected);
          const has = Object.hasOwn(env.texts, filePath);
          const current = has ? env.texts[filePath] : null;
          if (expected === null) {
            if (has) throw new Error(`File already exists: ${filePath}`);
          } else if (!has || current !== expected) {
            throw new Error(`Stale snapshot for ${filePath}`);
          }
          env.texts[filePath] = content;
          return null;
        },
        watchFolder: (folderPath) => {
          if (typeof env.watchFolderHandler === "function") return env.watchFolderHandler(folderPath);
          let resolve;
          const pending = new Promise(r => { resolve = r; });
          const rec = { path: folderPath, cancelled: false, settled: false, promise: pending };
          pending.cancel = () => {
            rec.cancelled = true;
            rec.settled = true;
            resolve([]);
          };
          pending.trigger = (events = []) => {
            rec.settled = true;
            resolve(events);
          };
          localWatches.push(rec);
          allWatches.push(rec);
          return pending;
        },
        exec: async (bin, args = [], opts = {}) => {
          env.execs.push({ bin, args: [...args], opts });
          if (env.execHandler) {
            const handled = await env.execHandler(bin, args, opts);
            if (handled !== undefined) return handled;
          }
          const cmdArgs = bin === "env" && args.includes("git") ? args.slice(args.indexOf("git") + 1) : args;
          const clean = [];
          for (let i = 0; i < cmdArgs.length; i++) {
            if (cmdArgs[i] === "-c" || cmdArgs[i] === "-C") { i++; continue; }
            if (cmdArgs[i] === "--no-optional-locks") continue;
            clean.push(cmdArgs[i]);
          }
          const hit = env.routes.find(r => r.prefix.every((a, i) => clean[i] === a));
          if (hit) return hit.handler(bin, args, opts);
          return ok("");
        },
        hc: async (args = []) => {
          env.hcs.push([...args]);
          if (env.hcHandler) return env.hcHandler(args);
          return ok("");
        },
        run: (cmd, args) => env.run(cmd, args),
        openOverlay: spec => env.openOverlay(spec),
        closeOverlay: id => env.closeOverlay(id),
        notify: opts => env.notifications.push(plain(opts)),
        setWindowTitle: title => env.titles.push(title),
        setAgentOrder: order => env.agentOrders.push(plain(order)),
      };

      const gpuiKitStub = {
        View: class View {},
        div: () => element("div"),
        svg: icon => Object.assign(element("svg"), { icon, nodeType: "svg" }).child(`svg:${icon}`),
        image: icon => Object.assign(element("image"), { icon, nodeType: "image" }).child(`image:${icon}`),
        PathBuilder: {
          fill: () => makePathBuilder("fill"),
          stroke: width => makePathBuilder("stroke", width),
        },
        Background: {
          linear_gradient: (angle, from, to) => ({ angle, from, to }),
        },
      };

      const gpuiBaseStub = {
        h_flex: () => element("h_flex"),
        v_flex: () => element("v_flex"),
        Button: { new: id => element("button").id(id) },
        Popup: { new: (id, trigger) => {
          const e = element("popup").id(id);
          if (trigger) e.child(trigger);
          return e;
        } },
        Popover: { new: id => element("popover").id(id) },
        Scrollbar: {
          new: id => Object.assign(element("scrollbar").id(id), { barId: id, axes: "both" }),
          vertical: id => Object.assign(element("scrollbar").id(id), { barId: id, axes: "vertical" }),
          horizontal: id => Object.assign(element("scrollbar").id(id), { barId: id, axes: "horizontal" }),
        },
        TextView: {
          markdown: (id, text) => Object.assign(element("markdown").id(id), { markdownText: text }).child(`md:${text}`),
          html: (id, html) => Object.assign(element("html").id(id), { htmlText: html }).child(html),
        },
        Input: { new: s => Object.assign(element("input"), { inputState: s }) },
        InputState: { new: opts => makeInputState(opts, localInputStates, allInputStates) },
        Textarea: { new: s => Object.assign(element("textarea"), { textareaState: s }) },
        TextareaState: { new: opts => makeInputState(opts, localTextareaStates, allTextareaStates) },
        Editor: { new: s => Object.assign(element("editor"), { editorState: s }) },
        EditorState: { new: opts => makeInputState(opts, localEditorStates, allEditorStates) },
        ScrollHandle: { new: () => makeScrollHandle(false) },
        VirtualListScrollHandle: { new: () => makeScrollHandle(true) },
        v_virtual_list: (id, count, sizes, keyFn, renderFn) => {
          const e = element("vlist").id(id);
          e.vlistCount = count;
          e.vlistSizes = sizes;
          e.vlistKeyFn = keyFn;
          const runRender = range => {
            vlistRenderDepth++;
            try { return renderFn(range, cx); }
            finally { vlistRenderDepth--; }
          };
          e.vlistRender = runRender;
          if (count > 0) {
            const limit = Math.min(count, 100);
            for (let i = 0; i < limit; i++) keyFn?.(i);
            e.children(runRender({ start: 0, end: limit }));
          }
          return e;
        },
      };

      const fsPromisesStub = {
        readdir: async (dirPath, opts) => {
          if (typeof env.fsEntries === "function") return env.fsEntries(dirPath, opts);
          if (Array.isArray(env.fsEntries)) return env.fsEntries;
          return [];
        },
        readFile: async (filePath, enc) => {
          if (typeof env.fsReadFile === "function") return env.fsReadFile(filePath, enc);
          return env.fsFiles[filePath] ?? "{}";
        },
      };

      const stubs = {
        herdr: herdrStub,
        "gpui-kit": gpuiKitStub,
        "gpui-base": gpuiBaseStub,
        "fs/promises": fsPromisesStub,
      };

      const VirtualDate = class extends Date {
        constructor(...a) { super(...(a.length ? a : [env.now])); }
        static now() { return env.now; }
      };

      const context = vm.createContext({
        Date: VirtualDate,
        console,
        localStorage: {
          getItem: k => storage.get(k) ?? null,
          setItem: (k, v) => { storage.set(k, String(v)); },
          removeItem: k => { storage.delete(k); },
        },
        window: {
          paint_path: (p, bg) => Object.assign(element("path"), { path: p, background: bg }),
          viewport_size: () => env.viewport,
          bounds: () => ({ x: 0, y: 0, width: env.viewport.width, height: env.viewport.height }),
          mouse_position: () => env.pointer,
        },
      });

      const cache = new Map();
      for (const [name, exports] of Object.entries(stubs)) {
        const mod = new vm.SyntheticModule(Object.keys(exports), function () {
          for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
        }, { context });
        cache.set(name, mod);
      }

      const loadFile = file => {
        const abs = path.resolve(file);
        if (!cache.has(abs)) {
          cache.set(abs, new vm.SourceTextModule(fs.readFileSync(abs, "utf8"), { context, identifier: abs }));
        }
        return cache.get(abs);
      };

      const linker = (specifier, referencing) => {
        if (cache.has(specifier)) return cache.get(specifier);
        return loadFile(path.resolve(path.dirname(referencing.identifier), specifier));
      };

      const evaluateFile = async (file) => {
        const m = loadFile(file);
        if (m.status === "unlinked") await m.link(linker);
        if (m.status === "linked") await m.evaluate();
        return m;
      };

      const entryMod = await evaluateFile(entryFile);
      const Cls = mountOpts.exportName ? entryMod.namespace[mountOpts.exportName] : entryMod.namespace.default;
      const view = new Cls();
      view.init?.(instanceProps, cx);
      await flushMicrotasks(4);

      const primedNodes = new Set();

      const instance = {
        modName,
        props: instanceProps,
        view,
        exports: entryMod.namespace,
        cx,
        context,
        timers: localTimers,
        watches: localWatches,
        focusHandles: localFocusHandles,
        inputStates: localInputStates,
        textareaStates: localTextareaStates,
        editorStates: localEditorStates,
        scrollHandles: localScrollHandles,
        entities: localEntities,
        evaluateFile: async rel => (await evaluateFile(path.resolve(modDir, rel))).namespace,
        render() {
          inRender++;
          try {
            return view.render(cx);
          } finally {
            inRender--;
          }
        },
        async pumpLayout(opts = {}) {
          const w = opts.width ?? env.viewport.width;
          const h = opts.height ?? env.viewport.height;
          const z = opts.zoom ?? env.settings.zoom ?? 1;
          let tree = instance.render();
          for (let pass = 0; pass < 6; pass++) {
            const primes = findAll(tree, n =>
              typeof n.handlers?.on_size_change === "function"
              && PRIME_ID_RE.test(n.elementId ?? "")
              && !primedNodes.has(n.elementId));
            if (!primes.length) break;
            for (const p of primes) {
              primedNodes.add(p.elementId);
              p.handlers.on_size_change({ width: w * z, height: h * z }, cx);
            }
            await env.advanceTimers(0);
            tree = instance.render();
          }
          return tree;
        },
        async dispatch(cmd) {
          for (const entry of localWaiters) {
            if (!entry.isClosed()) {
              entry.resolve(cmd);
              await flushMicrotasks();
              return true;
            }
          }
          if (!closed) {
            localCommandQueue.push(cmd);
            await flushMicrotasks();
            return false;
          }
          return env.dispatch(modName, cmd);
        },
        close() {
          if (closed) return;
          closed = true;
          const waiters = commandWaiters.get(modName);
          if (waiters) {
            const remaining = waiters.filter(w => !localWaiters.has(w) && !w.isClosed());
            if (remaining.length) commandWaiters.set(modName, remaining);
            else commandWaiters.delete(modName);
          }
          localWaiters.clear();
          const mods = mountedByMod.get(modName);
          if (mods) {
            const remainingMods = mods.filter(m => m !== instance);
            if (remainingMods.length) mountedByMod.set(modName, remainingMods);
            else mountedByMod.delete(modName);
          }
          if (instanceProps.overlay && mountedByOverlay.get(instanceProps.overlay) === instance) {
            mountedByOverlay.delete(instanceProps.overlay);
          }
          view.close?.(cx);
        },
        get isClosed() { return closed; },
      };

      const list = mountedByMod.get(modName) ?? [];
      list.push(instance);
      mountedByMod.set(modName, list);
      if (instanceProps.overlay) mountedByOverlay.set(instanceProps.overlay, instance);

      return instance;
    },
  };

  return env;
}

export async function mountHigUi(themeName = "echo-dark", opts = {}) {
  const env = createHostEnv({ themeName, ...opts });
  const inst = await env.mount("echo-chrome", {}, { entry: "hig-ui.js", exportName: "OverlayMotion" });
  const higUi = await inst.evaluateFile("hig-ui.js");
  return { env, inst, higUi };
}
