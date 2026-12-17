import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";

const MOD_ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");

async function loadNativeDock(overrides = {}) {
  const store = new Map(Object.entries(overrides.sharedInit ?? {}));
  const execCalls = [];
  const written = [];
  const files = new Map(Object.entries(overrides.files ?? {}));
  let checkingFlag = overrides.checking === true;
  let winState = overrides.window ?? { platform: "macos", visible: true, active: true, fullscreen: false };
  let settingsState = overrides.settings ?? { zoom: 1, dark: true };
  let layoutState = overrides.layout ?? makeLayout();
  let spacesState = overrides.spaces ?? [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }];
  let panesState = overrides.panes ?? [{ pane: "p1", tab: "t1", mod: "echo-files" }];
  const appHomePath = overrides.appHome ?? "/tmp/herdr-test-home";

  const herdrExports = {
    appHome: () => appHomePath,
    checking: () => checkingFlag,
    exec: async (bin, args = [], opts = {}) => {
      execCalls.push({ bin, args: [...args], opts });
      if (overrides.onExec) return overrides.onExec(bin, args, opts);
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: `${appHomePath}/cache/echo-files/native-session-abc123\n`, stderr: "" };
      if (bin === "/bin/test") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    layout: () => layoutState,
    openOverlay: () => {},
    panes: () => panesState,
    readTextFile: async (p) => {
      if (overrides.onReadTextFile) return overrides.onReadTextFile(p);
      if (files.has(p)) return files.get(p);
      throw new Error(`ENOENT: ${p}`);
    },
    writeTextFile: async (p, text, expected) => {
      if (overrides.onWriteTextFile) await overrides.onWriteTextFile(p, text, expected);
      written.push({ path: p, text });
      files.set(p, text);
    },
    settings: () => settingsState,
    shared: (k) => (store.has(k) ? store.get(k) : null),
    setShared: (k, v) => {
      if (v === undefined || v === null) store.delete(k);
      else store.set(k, v);
    },
    spaces: () => spacesState,
    window: () => winState,
    theme: () => ({
      background: "#1c1c1e",
      surface: "#232326",
      raised: "#2c2c30",
      border: "#3a3a3f",
      accent: "#0a84ff",
      foreground: "#f2f2f7",
      muted: "#98989d",
      dim: "#6e6e73",
      hover: "#323236",
      selected: "#0a84ff33",
      chrome: "#18181b",
      canvas: "#141416",
      popover: "#26262a",
      input: "#2c2c30",
      solid: "#0a84ff",
      solid_foreground: "#ffffff",
      blocked: "#ff453a",
      ansi1: "#ff6b6b",
      ansi2: "#7ee787",
      ansi3: "#e3b341",
      ansi4: "#79c0ff",
      ansi5: "#d2a8ff",
      ansi6: "#56d4dd",
    }),
  };
  if (overrides.run) herdrExports.run = overrides.run;

  const context = vm.createContext({
    console,
    Date: overrides.Date ?? Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    RegExp,
    window: {
      bounds: () => overrides.hostBounds ?? { x: 100, y: 80, width: 1400, height: 900 },
      viewport_size: () => overrides.viewportSize ?? { width: 1400, height: 900 },
    },
  });

  const herdrMod = new vm.SyntheticModule(
    Object.keys(herdrExports),
    function () {
      for (const [k, v] of Object.entries(herdrExports)) this.setExport(k, v);
    },
    { context, identifier: "herdr" },
  );

  const gpuiKitMod = new vm.SyntheticModule(
    ["Background", "PathBuilder", "View", "div", "image", "svg"],
    function () {
      this.setExport("Background", { solid: () => ({}), linear: () => ({}) });
      this.setExport("PathBuilder", { fill: () => ({}), stroke: () => ({}) });
      this.setExport("View", class View {});
      const el = () => ({});
      this.setExport("div", el);
      this.setExport("image", el);
      this.setExport("svg", el);
    },
    { context, identifier: "gpui-kit" },
  );

  const cache = new Map([["herdr", herdrMod], ["gpui-kit", gpuiKitMod]]);
  async function loadModule(filePath) {
    const abs = path.resolve(filePath);
    if (cache.has(abs)) return cache.get(abs);
    const src = fs.readFileSync(abs, "utf8");
    const mod = new vm.SourceTextModule(src, { context, identifier: abs });
    cache.set(abs, mod);
    await mod.link(async (spec) => {
      if (spec === "herdr") return herdrMod;
      if (spec === "gpui-kit") return gpuiKitMod;
      if (spec.startsWith(".")) return loadModule(path.resolve(path.dirname(abs), spec));
      throw new Error(`Unexpected import: ${spec}`);
    });
    await mod.evaluate();
    return mod;
  }

  const nativeDockMod = await loadModule(path.join(MOD_ROOT, "native-dock.js"));
  const higUiMod = await loadModule(path.join(MOD_ROOT, "hig-ui.js"));
  const remoteStageMod = await loadModule(path.join(MOD_ROOT, "remote-stage.js"));

  return {
    mod: nativeDockMod.namespace,
    higUi: higUiMod.namespace,
    remoteStage: remoteStageMod.namespace,
    loadModule,
    store,
    execCalls,
    written,
    files,
    setWindow: (w) => { winState = w; },
    setSettings: (s) => { settingsState = s; },
    setLayout: (l) => { layoutState = l; },
    setSpaces: (s) => { spacesState = s; },
    setPanes: (p) => { panesState = p; },
    setChecking: (c) => { checkingFlag = c; },
  };
}

function makeLayout({ sidebarHidden = false, inspectorHidden = true, inspectorPx = 280 } = {}) {
  return {
    id: "root",
    padding: 8,
    gap: 4,
    children: [
      {
        id: "shell",
        gap: 4,
        children: [
          { id: "sidebar", hidden: sidebarHidden, size: { px: 244 } },
          {
            id: "work",
            gap: 4,
            children: [
              { id: "toolbar", size: { px: 30 } },
              {
                id: "work-body",
                gap: 4,
                children: [
                  {
                    id: "center",
                    gap: 4,
                    children: [
                      { id: "tabs", size: { px: 36 } },
                      {
                        id: "main",
                        content: {
                          pane: {
                            radius: 18,
                            gap: 4,
                            border: { width: 1.5 },
                            header: { position: "top", height: 28, reveal: "always" },
                          },
                        },
                      },
                    ],
                  },
                  { id: "inspector", hidden: inspectorHidden, size: { px: inspectorPx } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

test("hashSources produces deterministic 16-hex digest sensitive to edits", async () => {
  const { mod } = await loadNativeDock();
  const a = mod.hashSources(["plist", "host", "main"]);
  const b = mod.hashSources(["plist", "host", "main"]);
  const c = mod.hashSources(["plist", "host", "main!"]);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("a locally installed preview host skips source reads and compilation", async () => {
  const bundle = "/tmp/herdr-test-home/mods/echo-files/HerdrPreviewHost.app";
  const env = await loadNativeDock({
    onExec: async (bin, args) => {
      assert.equal(bin, "/bin/test");
      assert.deepEqual(Array.from(args), ["-x", bundle + "/Contents/MacOS/HerdrPreviewHost"]);
      return { code: 0 };
    },
  });
  assert.equal(await new env.mod.NativePreviewHostController().ensureBuilt(), bundle);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.written.length, 0);
});

test("the stable preview bundle requires an executable and matching external source hash", async () => {
  const root = "/tmp/herdr-home with spaces/cache/echo-files";
  const bundle = `${root}/HerdrPreviewHost.app`;
  const hashFile = `${root}/HerdrPreviewHost.hash`;
  let executable = true;
  let changed = "";
  let retry = false;
  const env = await loadNativeDock({
    appHome: "/tmp/herdr-home with spaces",
    onReadTextFile: async file => {
      if (file === hashFile) return env.files.get(file) ?? null;
      return changed && file.endsWith(changed) ? '{"updated":true}' : "{}";
    },
    onWriteTextFile: async (file, text, expected) => {
      assert.equal(file, hashFile);
      assert.equal(expected, env.files.get(file) ?? null);
      if (retry) {
        retry = false;
        env.files.set(file, "concurrent write");
        throw new Error("hash changed");
      }
    },
    onExec: async (bin, args) => ({ code: bin === "/bin/test" && (!executable || !args[1].startsWith(bundle)) ? 1 : 0 }),
  });
  const controller = new env.mod.NativePreviewHostController();
  const build = async () => {
    assert.equal(await controller.ensureBuilt(), bundle);
    return env.files.get(hashFile);
  };
  const original = await build();
  assert.match(original, /^[0-9a-f]{16}$/);
  assert.deepEqual(env.execCalls.find(c => c.bin === "/bin/test" && c.args[1].startsWith(bundle)).args, ["-x", `${bundle}/Contents/MacOS/HerdrPreviewHost`]);
  env.files.set(hashFile, original + "\n");
  await build();
  assert.equal(env.written.length, 1, "cache hit");
  executable = false;
  assert.equal(await build(), original);
  assert.equal(env.written.length, 2, "missing executable forces rebuild");
  executable = true;
  retry = true;
  for (const theme of ["dark", "light"]) {
    changed = `/web/mermaid-${theme}.json`;
    assert.notEqual(await build(), original, changed);
  }
  assert.equal(env.written.length, 4);
  const builds = env.execCalls.filter(c => c.args[0]?.endsWith("/build.sh"));
  assert.deepEqual(builds.map(c => c.args[1]), Array(4).fill(bundle));
  const cleanup = env.execCalls.find(c => c.args[2] === "clean");
  assert.equal(cleanup.args[3], root);
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "preview cache "));
  try {
    for (const name of ["HerdrPreviewHost-abcdef0123456789.app", "HerdrPreviewHost.app", "Unrelated.app"]) {
      fs.mkdirSync(path.join(dir, name));
    }
    fs.writeFileSync(path.join(dir, "HerdrPreviewHost.hash"), original);
    execFileSync(cleanup.bin, [...cleanup.args.slice(0, 3), dir]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["HerdrPreviewHost.app", "HerdrPreviewHost.hash", "Unrelated.app"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed detached launch reports the shell error without awaiting a handshake", async () => {
  const env = await loadNativeDock({
    onExec: async (bin, args) => {
      assert.equal(bin, "/bin/sh");
      assert.equal(args[2], "herdr-preview-launch");
      return { code: 1, stderr: "could not fork" };
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = "/tmp/test-session";
  ctrl.collectSlots = () => [{ id: "v" }];
  ctrl.ensureBuilt = async () => "/tmp/HerdrPreviewHost.app";
  await assert.rejects(ctrl.publish({ slots: [{ id: "v" }] }, "launch"), /could not fork/);
  assert.equal(ctrl.started, false);
  assert.equal(ctrl.awaitingReady, false);
  assert.match(env.store.get(env.mod.DOCK_ERROR_KEY), /could not fork/);
});

test("a rejected launch clears readiness only for the matching generation", async () => {
  let rejectLaunch;
  const env = await loadNativeDock({
    panes: [],
    onExec: () => new Promise((_, reject) => { rejectLaunch = reject; }),
  });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = "/tmp/test-session";
  ctrl.collectSlots = () => [{ id: "v" }];
  ctrl.ensureBuilt = async () => "/tmp/HerdrPreviewHost.app";
  const launch = () => ctrl.publish({ slots: [{ id: "v" }], liveSlotIds: ["v"] }, "launch");
  const first = launch();
  await new Promise(setImmediate);
  const gen = ctrl.sessionLaunchGen;
  rejectLaunch(new Error("launch denied"));
  await assert.rejects(first, /launch denied/);
  assert.equal(ctrl.sessionLaunchGen, gen + 1);
  assert.equal(ctrl.awaitingReady, false);
  assert.equal(ctrl.needsFastPoll(), false);
  assert.equal(ctrl.launchFailureCount, 1);
  assert.match(env.store.get(env.mod.DOCK_ERROR_KEY), /launch denied/);

  const stale = launch();
  await new Promise(setImmediate);
  ctrl.sessionLaunchGen++;
  rejectLaunch(new Error("late rejection"));
  await assert.doesNotReject(stale, "an older launch cannot fail a replacement session");
  assert.equal(ctrl.awaitingReady, true);
  assert.equal(ctrl.launchFailureCount, 1);
  assert.match(env.store.get(env.mod.DOCK_ERROR_KEY), /launch denied/);
});

test("late launch failures cannot undo a reset or disable preview during close", async () => {
  for (const command of ["native-preview-on", "toggle-native-preview", "close"]) {
    let fail;
    const env = await loadNativeDock({
      onExec: bin => bin === "/bin/rm" ? { code: 0 } : new Promise((resolve, reject) => {
        fail = () => command === "toggle-native-preview" ? resolve({ code: 1, stderr: "late" }) : reject(new Error("late"));
      }),
    });
    const ctrl = new env.mod.NativePreviewHostController();
    ctrl.dir = "/app/cache/mock-session";
    ctrl.ensureBuilt = async () => "/app/cache/HerdrPreviewHost.app";
    ctrl.launchFailureCount = 1;
    ctrl.collectSlots = () => [{ id: "v" }];
    ctrl.update();
    await new Promise(setImmediate);
    assert.equal(ctrl.awaitingReady, true);
    let closing;
    if (command === "close") {
      closing = ctrl.close();
    } else {
      ctrl.collectSlots = () => [];
      ctrl.handleCommand("native-preview-off");
      ctrl.handleCommand(command);
    }
    fail();
    await (closing ?? ctrl.publishPromise);
    assert.equal(ctrl.awaitingReady, false);
    assert.equal(ctrl.launchFailureCount, closing ? 1 : 0);
    assert.equal(env.store.has(env.mod.DOCK_ERROR_KEY), false);
    assert.ok(env.mod.nativePreviewEnabled());
  }
});

test("an abandoned empty host retires before deduplication and replays a pending flush", async () => {
  let finish;
  const env = await loadNativeDock({
    panes: [],
    onExec: bin => {
      assert.equal(bin, "/bin/rm");
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = "/tmp/test-session";
  ctrl.started = ctrl.awaitingReady = true;
  ctrl.launchedAt = Date.now() - 6000;
  ctrl.lastWrittenAt = Date.now();
  ctrl.lastPayload = JSON.stringify({ slots: [], liveSlotIds: [], tabCapture: false });
  ctrl.lastPublishedEmpty = true;
  ctrl.emptyWhileAwaiting = true;
  ctrl.launchFailureCount = 1;
  ctrl.update();
  assert.ok(ctrl.busy);
  await new Promise(setImmediate);
  assert.equal(typeof finish, "function");
  ctrl.handleCommand("dock-flush");
  assert.ok(ctrl.pendingFlush);
  let replays = 0;
  ctrl.update = () => replays++;
  finish();
  await ctrl.publishPromise;
  assert.equal(replays, 1);
  assert.equal(ctrl.busy, false);
  assert.equal(ctrl.pendingFlush, false);
  assert.equal(ctrl.needsFastPoll(), false);
  assert.equal(ctrl.lastPayload, null);
  assert.equal(ctrl.lastPublishedEmpty, false);
  assert.equal(ctrl.emptyWhileAwaiting, false);
  assert.equal(ctrl.launchFailureCount, 1);
  assert.equal(ctrl.buildUnavailable, false);
  assert.ok(env.mod.nativePreviewEnabled());
  assert.equal(env.store.has(env.mod.DOCK_ERROR_KEY), false);
});

test("the final state read rechecks session identity, closure, reset and returning slots", async () => {
  for (const change of ["directory", "launch", "closed", "reset", "slot", "stalled", "reset while stalled", "reset before stalled sync"]) {
    let reply, expire;
    const env = await loadNativeDock({
      panes: [], Date: { now: () => 6000 },
      onReadTextFile: () => new Promise(resolve => { reply = resolve; }),
    });
    const ctrl = new env.mod.NativePreviewHostController({
      after(ms, fn) {
        assert.equal(ms, 150);
        expire = fn;
        return { cancel() { expire = null; } };
      },
    });
    ctrl.dir = "/app/cache/mock-session";
    ctrl.started = ctrl.awaitingReady = true;
    ctrl.update();
    let replays = 0;
    ctrl.update = () => replays++;
    if (change === "directory") ctrl.dir += "-new";
    if (change === "launch") ctrl.sessionLaunchGen++;
    if (change === "closed") ctrl.closed = true;
    const reset = change.startsWith("reset");
    const stalled = change.includes("stalled");
    if (change === "reset before stalled sync") ctrl.handleCommand("dock-state-sync");
    if (reset) ctrl.handleCommand("native-preview-on");
    if (change === "reset before stalled sync") {
      reply(null);
      await new Promise(setImmediate);
      assert.ok(ctrl.busy && expire, "reset must keep waiting for the queued sync");
    }
    if (change === "slot") ctrl.collectSlots = () => [{ id: "v" }];
    if (stalled) expire();
    else reply(null);
    await ctrl.publishPromise;
    assert.equal(expire, null);
    assert.equal(ctrl.started, change !== "stalled", change);
    assert.equal(replays, change === "slot" || reset ? 1 : 0, change);
    if (stalled) {
      assert.ok(!ctrl.stateReadToken, change);
      reply(JSON.stringify({ pid: 11, hostPid: 22, run: "too late" }));
      await new Promise(setImmediate);
      assert.equal(env.store.has(env.mod.DOCK_STATE_KEY), false);
    }
  }
});

test("an empty publication renews readiness once when a pane returns before timeout", async () => {
  let now = 10;
  const dir = "/app/cache/mock-session";
  const env = await loadNativeDock({ Date: { now: () => now }, files: { [dir + "/pid"]: "11" } });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = dir;
  ctrl.started = ctrl.awaitingReady = true;
  let slots = [];
  ctrl.collectSlots = () => slots;
  ctrl.update();
  await ctrl.publishPromise;
  assert.equal(ctrl.emptyWhileAwaiting, true);
  now = 5999;
  slots = [{ id: "v" }];
  ctrl.update();
  await ctrl.publishPromise;
  assert.equal(ctrl.emptyWhileAwaiting, false);
  now = 6000;
  ctrl.update();
  assert.equal(ctrl.launchedAt, 5999);
  assert.equal(ctrl.launchFailureCount, 0);
  assert.equal(ctrl.dir, dir);
  slots = [];
  ctrl.update();
  assert.equal(ctrl.emptyWhileAwaiting, false, "the helper still has the previous visible batch");
  await ctrl.publishPromise;
  assert.equal(ctrl.emptyWhileAwaiting, true);
  env.files.set(dir + "/state.json", JSON.stringify({ pid: 11, hostPid: 22, run: "ok" }));
  await ctrl.readHostState();
  assert.equal(ctrl.awaitingReady, false);
  assert.equal(ctrl.emptyWhileAwaiting, false);
});

test("failed visible retries keep the first return's readiness deadline", async () => {
  let now = 10, attempts = 0;
  const dir = "/app/cache/mock-session";
  const env = await loadNativeDock({
    Date: { now: () => now }, files: { [dir + "/pid"]: "11" },
    onExec: () => ({ code: 0 }),
    onWriteTextFile: (_, text) => {
      if (!JSON.parse(text).slots.length) return;
      attempts++;
      throw new Error("write failed");
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = dir;
  ctrl.started = ctrl.awaitingReady = true;
  env.mod.rememberDockSlot("v", { pane: "p1", tab: "t1" });
  ctrl.collectSlots = () => [];
  ctrl.update();
  await ctrl.publishPromise;
  ctrl.collectSlots = () => [{ id: "v" }];
  for (now of [5999, 6000, 6150, 8700, 11250]) {
    ctrl.update();
    await ctrl.publishPromise;
    assert.equal(ctrl.launchedAt, 5999, `retry at ${now}`);
    assert.equal(ctrl.lastPublishedEmpty, true, "a failed write preserves the last successful batch");
    assert.equal(ctrl.dir, dir);
  }
  assert.equal(attempts, 10);
  assert.equal(env.written.length, 1);
  assert.equal(ctrl.launchFailureCount, 0);
  env.store.set("echo-tabs.drag", { token: "capture" });
  ctrl.collectSlots = () => [];
  ctrl.update();
  assert.ok(ctrl.lastPublishedActive, "retained slots still need eviction");
  assert.ok(ctrl.emptyWhileAwaiting, "changed tab capture still rearms before the hidden write");
  await ctrl.publishPromise;
  assert.equal(JSON.parse(env.written.at(-1).text).tabCapture, true);
  assert.equal(ctrl.lastPublishedEmpty, true);
});

test("final readiness shares one deadline with a queued sync and cancels it on every exit", async () => {
  for (const outcome of ["ready", "rejected", "unconfirmed", "stuck", "expired"]) {
    let now = 6000, reads = 0;
    const pending = [], timers = [];
    const env = await loadNativeDock({
      panes: [], Date: { now: () => now },
      onReadTextFile: () => ++reads > 2 ? null : new Promise((resolve, reject) => pending.push({ resolve, reject })),
    });
    const ctrl = new env.mod.NativePreviewHostController({
      after(ms, fn) {
        const timer = { at: now + ms, fn, canceled: false, cancel() { this.canceled = true; } };
        timers.push(timer);
        return timer;
      },
    });
    ctrl.dir = "/app/cache/mock-session";
    ctrl.started = ctrl.awaitingReady = true;
    ctrl.launchFailureCount = 1;
    ctrl.update();
    assert.equal(ctrl.readHostState(), ctrl.stateReadToken.promise);
    ctrl.handleCommand("dock-state-sync");
    assert.equal(pending.length, 1);
    now = outcome === "expired" ? 6150 : 6020;
    pending.shift().resolve(null);
    await new Promise(setImmediate);
    assert.equal(pending.length, 1);
    assert.deepEqual(timers.map(t => t.at), [6150]);
    const ready = JSON.stringify({ pid: 11, hostPid: 22, run: "ready" });
    const reply = pending.shift();
    if (outcome !== "expired") {
      assert.ok(ctrl.busy && ctrl.started, outcome);
      assert.equal(timers[0].canceled, false);
      now = outcome === "stuck" ? 6150 : 6030;
      if (outcome === "stuck") timers[0].fn();
      else if (outcome === "rejected") reply.reject(new Error("missing"));
      else reply.resolve(outcome === "ready" ? ready : JSON.stringify({ pid: 11, hostPid: 0, run: "empty" }));
    }
    await new Promise(setImmediate);
    assert.equal(ctrl.busy, false, outcome);
    assert.ok(timers[0].canceled);
    assert.equal(ctrl.started, outcome === "ready");
    assert.equal(ctrl.launchFailureCount, outcome === "ready" ? 0 : 1);
    assert.ok(env.mod.nativePreviewEnabled());
    if (outcome === "stuck" || outcome === "expired") {
      now++;
      reply.resolve(ready);
      await new Promise(setImmediate);
      assert.equal(env.store.has(env.mod.DOCK_STATE_KEY), false);
    }
  }
});

test("toastHoles maps active-session toasts into zoomed pixel holes", async () => {
  const { mod } = await loadNativeDock();
  const stack = [
    { session: "s1", bottom: 0, height: 54 },
    { session: "s1", bottom: 68, height: 84 },
    { session: "other", bottom: 0, height: 50 },
  ];
  const holes = mod.toastHoles(stack, "s1", { width: 1200, height: 800 }, 1.2);
  assert.equal(holes.length, 2);
  assert.ok(holes[0].width > 340 * 1.2);
  assert.ok(holes[0].radius > holes[1].radius, "capsule toast uses larger radius than multi-line banner");
});

test("resolveViewerSlot prefers exact pointer bounds and supports single + dual split panes on frame 0", async () => {
  const { mod } = await loadNativeDock();
  const root = makeLayout({ sidebarHidden: false, inspectorHidden: false, inspectorPx: 260 });
  const host = { x: 100, y: 80, width: 1400, height: 900 };
  const zoom = 1.2;
  const localPanes = [
    { pane: "p1", tab: "t1", mod: "echo-files" },
    { pane: "p2", tab: "t1", mod: "echo-files" },
  ];
  const order = mod.paneOrder(localPanes);
  const { key, cornerKey } = mod.geometryKeys(root, { host, zoom, fullscreen: false, inspectorWidth: 312, order });

  // Exact pointer measurement takes precedence
  const measuredSlot = mod.resolveViewerSlot(
    root,
    {
      id: "v1",
      pane: "p1",
      size: { width: 420, height: 700 },
      bounds: { x: 310, y: 120, width: 420, height: 700, window: { width: 1400, height: 900 }, key },
    },
    { host, zoom, tab: "t1", localPanes, key, cornerKey, inspectorWidth: 312, corner: null, meta: { id: "v1", pane: "p1" } },
  );
  assert.ok(measuredSlot);
  assert.equal(measuredSlot.width, 420);
  assert.equal(measuredSlot.right, 1400 - (310 + 420));
  assert.equal(measuredSlot.bottom, 900 - (120 + 700));
  assert.ok(Math.abs(measuredSlot.radius - (18 - 1.5) * 1.2) < 0.01);

  // Frame-0 dual split panes (no pointer move yet)
  const leftSlot = mod.resolveViewerSlot(
    root,
    { id: "v1", pane: "p1", size: { width: 380, height: 700 } },
    { host, zoom, tab: "t1", localPanes, key, cornerKey, inspectorWidth: 312, corner: null, meta: { id: "v1", pane: "p1" } },
  );
  const rightSlot = mod.resolveViewerSlot(
    root,
    { id: "v2", pane: "p2", size: { width: 380, height: 700 } },
    { host, zoom, tab: "t1", localPanes, key, cornerKey, inspectorWidth: 312, corner: null, meta: { id: "v2", pane: "p2" } },
  );
  assert.ok(leftSlot && rightSlot, "both split panes resolve on frame 0");
  assert.ok(leftSlot.right > rightSlot.right + rightSlot.width - 2, "left split sits to the left of right split without overlap");

  // Zoomed sibling hides non-zoomed pane
  const zoomedPanes = [
    { pane: "p1", tab: "t1", mod: "echo-files", zoomed: true },
    { pane: "p2", tab: "t1", mod: "echo-files" },
  ];
  const hiddenSibling = mod.resolveViewerSlot(
    root,
    { id: "v2", pane: "p2", size: { width: 380, height: 700 } },
    { host, zoom, tab: "t1", localPanes: zoomedPanes, key, cornerKey, inspectorWidth: 312, corner: null, meta: { id: "v2", pane: "p2" } },
  );
  assert.equal(hiddenSibling, null);
});

test("a learned corner docks only the upper pane of a vertical split before pointer movement", async () => {
  const { mod } = await loadNativeDock();
  const root = makeLayout();
  const host = { x: 0, y: 0, width: 1200, height: 800 };
  const localPanes = [{ pane: "top", mod: mod.MOD_NAME }, { pane: "bottom", mod: "terminal" }];
  const { key, cornerKey } = mod.geometryKeys(root, { host, zoom: 1, order: mod.paneOrder(localPanes) });
  const size = { width: 933, height: 310 };
  const resolve = (corner, pane = "top") => mod.resolveViewerSlot(root, { pane, size }, {
    host, zoom: 1, tab: "t1", localPanes, key, cornerKey, corner, meta: { id: "v", pane },
  });
  const corner = { key: cornerKey, x: 9.5, y: 156.5 };
  assert.equal(resolve(null), null);
  assert.equal(resolve({ ...corner, key: "old" }), null);
  assert.equal(resolve({ ...corner, y: NaN }), null);
  assert.equal(resolve(corner, "bottom"), null);
  const slot = resolve(corner);
  assert.ok(slot);
  assert.equal(slot.width, size.width);
  assert.equal(slot.height, size.height);
  assert.equal(slot.right, host.width - (244 + 4 + corner.x + size.width));
  assert.equal(slot.bottom, host.height - (corner.y + size.height));
});

test("leading split keeps its measured work-area corner across sidebar resize, gap and visibility changes", async () => {
  const root = makeLayout();
  const shell = root.children[0], sidebar = shell.children[0];
  const host = { x: 100, y: 80, width: 1400, height: 900 };
  const panes = [
    { pane: "p1", tab: "t1", mod: "echo-files" },
    { pane: "p2", tab: "t1", mod: "terminal" },
  ];
  const zoom = 1.25;
  const { mod, store } = await loadNativeDock({
    layout: root, panes, hostBounds: host, settings: { zoom }, sharedInit: { layout: "echo" },
  });
  const keys = () => mod.geometryKeys(root, { host, zoom, fullscreen: false, inspectorWidth: null, order: mod.paneOrder(panes) });
  const { key, cornerKey } = keys();
  const size = { width: 400, height: 680 };
  mod.rememberDockSlot("v", {
    pane: "p1", tab: "t1", kind: "code", size, bounds: { ...size, x: 327.5, y: 180, window: host, key },
  });
  const ctrl = new mod.NativePreviewHostController();
  const left = () => {
    const [slot] = ctrl.collectSlots();
    return host.width - slot.right - slot.width;
  };
  assert.equal(left(), 327.5);
  assert.equal(store.get(mod.DOCK_CORNER_KEY).x, 17.5);
  for (const [px, gap, hidden, expected] of [[292, 4, false, 387.5], [292, 8, false, 392.5], [292, 8, true, 17.5]]) {
    const before = keys().key;
    sidebar.size.px = px;
    shell.gap = gap;
    sidebar.hidden = hidden;
    assert.equal(keys().cornerKey, cornerKey);
    assert.notEqual(keys().key, before);
    assert.equal(left(), expected);
  }
});

test("rememberDockSlot deduplicates unchanged payloads and forgetDockSlot cleans up", async () => {
  const { mod, store } = await loadNativeDock();
  mod.rememberDockSlot("v1", { pane: "p1", tab: "t1", label: "a.md", size: { width: 500, height: 600 } });
  const first = store.get(mod.DOCK_SLOTS_KEY);
  assert.equal(first.v1.label, "a.md");
  mod.rememberDockSlot("v1", { pane: "p1", tab: "t1", label: "a.md", size: { width: 500, height: 600 } });
  assert.strictEqual(store.get(mod.DOCK_SLOTS_KEY), first, "unchanged slot avoids redundant shared write");
  mod.forgetDockSlot("v1");
  assert.deepEqual(Object.keys(store.get(mod.DOCK_SLOTS_KEY)), []);
});

test("NativePreviewHostController compiles once, launches helper, handshakes keyboard, and cleans up on close", async () => {
  const home = "/tmp/herdr-test-home";
  const srcDir = `${home}/mods/echo-files/native/HerdrPreviewHost`;
  let builtBundle = false;
  const env = await loadNativeDock({
    appHome: home,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "spec.pdf", kind: "pdf", filePath: "/repo/spec.pdf", fileRoot: "/repo", docVersion: "1", size: { width: 800, height: 700 } },
      },
    },
    files: {
      [`${srcDir}/Info.plist`]: "<plist/>",
      [`${srcDir}/build.sh`]: "#!/bin/sh",
      [`${srcDir}/Host.swift`]: "// host",
      [`${srcDir}/GlassFindBar.swift`]: "// findbar",
      [`${srcDir}/PdfSlotView.swift`]: "// pdf",
      [`${srcDir}/MediaSlotView.swift`]: "// media",
      [`${srcDir}/QuickLookSlotView.swift`]: "// ql",
      [`${srcDir}/WebSlotView.swift`]: "// web",
      [`${srcDir}/main.swift`]: "// main",
      [`${srcDir}/web/index.html`]: "<html/>",
      [`${srcDir}/web/preview.css`]: "body{}",
      [`${srcDir}/web/preview.js`]: "// js",
      [`${srcDir}/web/notebook-code.js`]: "// nb-code",
      [`${srcDir}/web/data-views.js`]: "// data-views",
      [`${srcDir}/web/mermaid-dark.json`]: "{}",
      [`${srcDir}/web/mermaid-light.json`]: "{}",
      [`${home}/mods/echo-files/yaml-toml.js`]: "// yaml-toml",
    },
    onExec: async (bin, args) => {
      if (bin === "/bin/test") return { code: builtBundle ? 0 : 1, stdout: "", stderr: "" };
      if (bin === "/bin/sh" && args[0].endsWith("build.sh")) {
        builtBundle = true;
        return { code: 0, stdout: "ok\n", stderr: "" };
      }
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: `${home}/cache/echo-files/native-session-xyz\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.update();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(ctrl.started, true);
  assert.ok(env.execCalls.some((c) => c.bin === "/bin/sh" && c.args[0].endsWith("build.sh")), "compiled Swift helper on cache miss");
  const launch = env.execCalls.find(c => c.bin === "/bin/sh" && c.args[2] === "herdr-preview-launch");
  assert.deepEqual(launch.args, [
    "-c", '"$1" "$2" "$3" </dev/null >/dev/null 2>&1 &', "herdr-preview-launch",
    `${home}/cache/echo-files/HerdrPreviewHost.app/Contents/MacOS/HerdrPreviewHost`,
    ctrl.dir, home,
  ]);
  assert.equal(launch.opts.timeout, 10000);
  assert.ok(!env.execCalls.some(c => c.bin === "/usr/bin/open"));

  const slotsWrite = env.written.find((w) => w.path.endsWith("/slots.json"));
  assert.ok(slotsWrite);
  const parsedSlots = JSON.parse(slotsWrite.text);
  assert.equal(parsedSlots.slots.length, 1);
  assert.equal(parsedSlots.slots[0].label, "spec.pdf");
  assert.equal(parsedSlots.slots[0].kind, "pdf");
  assert.equal(parsedSlots.slots[0].filePath, "/repo/spec.pdf");
  assert.equal(parsedSlots.slots[0].fileRoot, "/repo");
  assert.equal(parsedSlots.slots[0].docVersion, "1");
  assert.equal(parsedSlots.slots[0].foregroundHex, "#f2f2f7");
  assert.equal(parsedSlots.slots[0].ansi5Hex, "#d2a8ff");

  // Keyboard handshake keeps hig-ui activeWindow() true while Herdr is not key
  env.setWindow({ platform: "macos", visible: true, active: false, fullscreen: false });
  assert.equal(env.higUi.activeWindow(), false);
  assert.equal(ctrl.handleCommand("keyboard-on"), true);
  assert.equal(env.store.get(env.mod.NATIVE_KEYBOARD_KEY), true);
  assert.equal(env.higUi.activeWindow(), true, "Liquid Glass chrome stays active while preview panel holds keyboard");

  // Handing focus back to Herdr preserves flag until Herdr reports active=true
  assert.equal(ctrl.handleCommand("keyboard-to-herdr"), true);
  assert.equal(env.higUi.activeWindow(), true);
  env.setWindow({ platform: "macos", visible: true, active: true, fullscreen: false });
  ctrl.update();
  assert.equal(env.store.has(env.mod.NATIVE_KEYBOARD_KEY), false);

  // Close cleans up session directory and clears shared session key
  await ctrl.close();
  assert.ok(env.execCalls.some((c) => c.bin === "/bin/rm" && c.args.includes("-rf")));
  assert.equal(env.store.has(env.mod.DOCK_SESSION_KEY), false);
});

test("needsFastPoll covers pending work, keyboard ownership, background panes and slot eviction", async () => {
  const env = await loadNativeDock({ panes: [{ mod: "terminal" }] });
  const { mod, store } = env;
  const ctrl = new mod.NativePreviewHostController();
  assert.equal(ctrl.lastPublishedActive, false);
  assert.equal(ctrl.lastPublishedEmpty, false);
  assert.equal(ctrl.needsFastPoll(), false);
  store.set(mod.DOCK_SLOTS_KEY, { v: {} });
  assert.equal(ctrl.needsFastPoll(), true);
  store.set(mod.DOCK_SLOTS_KEY, {});
  assert.equal(ctrl.needsFastPoll(), false);
  env.setPanes([{ mod: mod.MOD_NAME, tab: "background" }]);
  assert.equal(ctrl.needsFastPoll(), true);
  store.set(mod.NATIVE_PREVIEW_KEY, false);
  store.set(mod.DOCK_SLOTS_KEY, { v: {} });
  assert.equal(ctrl.needsFastPoll(), false);
  for (const flag of ["busy", "building", "pendingFlush", "awaitingReady", "handoff"]) {
    ctrl[flag] = true;
    assert.equal(ctrl.needsFastPoll(), true, flag);
    ctrl[flag] = false;
  }
  store.set(mod.NATIVE_KEYBOARD_KEY, false);
  assert.equal(ctrl.needsFastPoll(), true, "any non-null keyboard claim");
  store.delete(mod.NATIVE_KEYBOARD_KEY);

  const publish = body => {
    ctrl.collectBatch = () => body;
    return ctrl.publish(body, JSON.stringify(body));
  };
  await publish({ slots: [], liveSlotIds: ["pooled"] });
  assert.equal(ctrl.lastPublishedEmpty, true);
  assert.equal(ctrl.needsFastPoll(), false, "no running host");
  ctrl.started = true;
  ctrl.checkAt = Infinity;
  assert.equal(ctrl.needsFastPoll(), true, "pooled slots still need eviction");
  await publish({ slots: [], liveSlotIds: [] });
  assert.equal(ctrl.lastPublishedEmpty, true);
  assert.equal(ctrl.needsFastPoll(), false);
  await publish({ slots: [{ id: "visible" }], liveSlotIds: [] });
  assert.equal(ctrl.lastPublishedEmpty, false);
  assert.equal(ctrl.needsFastPoll(), true);
  await ctrl.retire();
  assert.equal(ctrl.lastPublishedActive, false);

  ctrl.busy = true;
  env.setWindow(null);
  assert.equal(ctrl.needsFastPoll(), false);
  env.setWindow({ platform: "linux" });
  assert.equal(ctrl.needsFastPoll(), false);
  env.setWindow({ platform: "macos" });
  env.setChecking(true);
  assert.equal(ctrl.needsFastPoll(), false);
  env.setChecking(false);
  await ctrl.close();
  assert.equal(ctrl.needsFastPoll(), false);
});

test("slots report active previews and sorted live viewers across spaces independently", async () => {
  const modName = "echo-files";
  const env = await loadNativeDock({
    sharedInit: { layout: "echo" },
    spaces: [
      { id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "toast" }] },
      { id: "s2", tabs: [{ id: "t2", active: true }] },
    ],
    panes: [
      { pane: "p1", tab: "t1", mod: modName },
      { pane: "p2", tab: "t2", mod: modName },
      { pane: "toast", tab: "toast", mod: "echo-toast" },
    ],
  });
  const { mod } = env;
  mod.rememberDockSlot("z-active", { tab: "t1", pane: "p1", kind: "code", size: { width: 800, height: 700 } });
  mod.rememberDockSlot("a-hidden", { tab: "t2", kind: "markdown" });
  mod.rememberDockSlot("b-hidden", { tab: "t2", pane: "p2", kind: "pdf" });
  mod.rememberDockSlot("removed-pane", { tab: "t1", pane: "gone", kind: "code" });
  mod.rememberDockSlot("removed-tab", { tab: "gone", kind: "code" });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.started = true;
  ctrl.checkAt = Infinity;
  ctrl.dir = "/tmp/mock-session";
  const published = () => JSON.parse(env.written.at(-1).text);
  ctrl.update();
  await new Promise(setImmediate);
  assert.deepEqual(published().slots.map(slot => slot.id), ["z-active"]);
  assert.deepEqual(published().liveSlotIds, ["a-hidden", "b-hidden", "z-active"]);
  env.setSpaces([{ id: "s1", active: true, tabs: [{ id: "t1" }, { id: "toast", active: true }] }]);
  ctrl.update();
  await new Promise(setImmediate);
  assert.deepEqual(published().slots, []);
  assert.deepEqual(published().liveSlotIds, ["a-hidden", "b-hidden", "z-active"]);
  env.setPanes([{ pane: "p1", tab: "t1", mod: modName }]);
  ctrl.update();
  await new Promise(setImmediate);
  assert.deepEqual(published().liveSlotIds, ["z-active"], "closed inactive viewers change the published payload");
});

test("disabling native preview evicts pooled slots after any in-flight publish", async () => {
  let finishWrite;
  const firstWrite = new Promise(resolve => { finishWrite = resolve; });
  const env = await loadNativeDock({
    sharedInit: { layout: "echo" },
    onWriteTextFile: (_, text) => JSON.parse(text).seq === 1 ? firstWrite : undefined,
  });
  const { mod } = env;
  mod.rememberDockSlot("active", { pane: "p1", kind: "code", size: { width: 800, height: 700 } });
  mod.rememberDockSlot("pooled", { tab: "t2", kind: "markdown" });
  env.setSpaces([{ id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t2" }] }]);
  env.setPanes([
    { pane: "p1", tab: "t1", mod: "echo-files" },
    { pane: "p2", tab: "t2", mod: "echo-files" },
  ]);
  const ctrl = new mod.NativePreviewHostController();
  ctrl.started = true;
  ctrl.checkAt = Infinity;
  ctrl.update();
  await new Promise(setImmediate);
  assert.equal(ctrl.busy, true);
  assert.equal(ctrl.handleCommand("native-preview-off"), true);
  finishWrite();
  await new Promise(setImmediate);
  const [before, after] = env.written.map(write => JSON.parse(write.text));
  assert.deepEqual(before.liveSlotIds, ["active", "pooled"]);
  assert.deepEqual(after.slots, []);
  assert.deepEqual(after.liveSlotIds, []);
});

test("publishing reuses the session without directory probes and recovers on deletion", async () => {
  let allocations = 0;
  let deletedDir;
  const writeAttempts = [];
  const env = await loadNativeDock({
    onExec: (bin, args) => {
      if (bin === "/usr/bin/mktemp" && deletedDir) {
        assert.equal(ctrl.lastPublishedActive, false);
        assert.equal(ctrl.lastPublishedEmpty, false);
        assert.equal(ctrl.emptyWhileAwaiting, false);
      }
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: `/tmp/mock-session-${++allocations}\n` };
      if (bin === "/bin/test") return { code: args[1] === deletedDir ? 1 : 0 };
      return { code: 0 };
    },
    onWriteTextFile: (path) => {
      writeAttempts.push(path);
      if (path.startsWith(`${deletedDir}/`)) throw new Error("ENOENT");
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  const body = { slots: [], liveSlotIds: ["pooled"], tabCapture: false };
  ctrl.collectBatch = () => body;
  const payload = JSON.stringify(body);
  await ctrl.publish(body, payload);
  const dir = ctrl.dir;
  await ctrl.publish(body, payload);
  assert.equal(allocations, 1);
  assert.equal(env.execCalls.some(call => call.bin === "/bin/test"), false);

  deletedDir = dir;
  assert.equal(ctrl.lastPublishedEmpty, true);
  ctrl.awaitingReady = ctrl.emptyWhileAwaiting = true;
  await ctrl.publish(body, payload);
  assert.equal(allocations, 2);
  assert.notEqual(ctrl.dir, dir);
  assert.deepEqual(env.execCalls.filter(call => call.bin === "/bin/test").map(call => call.args), [["-d", dir]]);
  assert.deepEqual(writeAttempts.slice(2), [`${dir}/slots.json`, `${dir}/slots.json`, `${ctrl.dir}/slots.json`]);
  assert.equal(env.store.get(env.mod.DOCK_SESSION_KEY), ctrl.dir);
  assert.deepEqual(JSON.parse(env.written.at(-1).text).liveSlotIds, ["pooled"]);
});

test("dock flush publishes immediately and replays the newest state after an in-flight write", async () => {
  let finishFirstWrite;
  const firstWrite = new Promise(resolve => { finishFirstWrite = resolve; });
  const commands = [];
  const env = await loadNativeDock({
    sharedInit: { layout: "echo" },
    run: command => commands.push(command),
    onWriteTextFile: (_, text) => JSON.parse(text).seq === 1 ? firstWrite : undefined,
  });
  const { mod } = env;
  const ctrl = new mod.NativePreviewHostController();
  ctrl.started = true;
  ctrl.checkAt = Infinity;
  ctrl.dir = "/tmp/mock-session";
  mod.flushNativeDock();
  assert.deepEqual(commands, ["echo-files.dock-flush"]);
  mod.rememberDockSlot("v", { tab: "t1", pane: "p1", kind: "code", popoverOpen: true, size: { width: 800, height: 700 } });
  assert.equal(ctrl.handleCommand("dock-flush"), true);
  assert.equal(ctrl.busy, true);
  await new Promise(setImmediate);
  mod.rememberDockSlot("v", { popoverOpen: false });
  assert.equal(ctrl.handleCommand("dock-flush"), true);
  assert.equal(ctrl.handleCommand("dock-flush"), true);
  finishFirstWrite();
  await new Promise(setImmediate);
  const reports = env.written.map(write => JSON.parse(write.text));
  assert.deepEqual(reports.map(report => report.slots[0].popoverOpen), [true, false]);
  assert.equal(ctrl.pendingFlush, false);
  assert.equal(ctrl.busy, false);
  const headless = await loadNativeDock();
  assert.doesNotThrow(() => headless.mod.flushNativeDock());
});

test("close drains the pending slots.json write before retiring the session", async () => {
  let finishWrite;
  const pending = new Promise(resolve => { finishWrite = resolve; });
  const events = [];
  const { mod } = await loadNativeDock({
    onWriteTextFile: async path => {
      assert.equal(path, "/tmp/mock-session/slots.json");
      events.push("writing");
      await pending;
      events.push("written");
    },
    onExec: async bin => {
      if (bin === "/bin/rm") events.push("retired");
      return { code: 0 };
    },
  });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.dir = "/tmp/mock-session";
  ctrl.started = true;
  ctrl.update();
  await new Promise(setImmediate);
  const closed = ctrl.close();
  await new Promise(setImmediate);
  assert.deepEqual(events, ["writing"]);
  finishWrite();
  await closed;
  assert.deepEqual(events, ["writing", "written", "retired"]);
  assert.equal(ctrl.publishPromise, null);
});

test("dock state sync reads immediately and queues a fresh read behind an in-flight one", async () => {
  const dir = "/tmp/mock-session";
  const paths = [];
  let snapshotPath = "snap-1.png";
  let finishRead;
  let deferRead = false;
  const env = await loadNativeDock({
    onReadTextFile(path) {
      paths.push(path);
      const state = JSON.stringify({ pid: 1, hostPid: 2, run: "test", snapshotDocs: { v: { path: snapshotPath } } });
      if (deferRead) return new Promise(resolve => { finishRead = () => resolve(state); });
      return state;
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.dir = dir;
  const publishedPath = () => env.store.get(env.mod.DOCK_STATE_KEY)?.snapshotDocs.v.path;
  assert.equal(ctrl.handleCommand("dock-state-sync"), true);
  assert.deepEqual(paths, [`${dir}/state.json`]);
  await new Promise(setImmediate);
  assert.equal(publishedPath(), "snap-1.png");

  deferRead = true;
  ctrl.readHostState();
  snapshotPath = "snap-2.png";
  assert.equal(ctrl.handleCommand("dock-state-sync"), true);
  assert.equal(ctrl.handleCommand("dock-state-sync"), true);
  assert.equal(paths.length, 2);
  deferRead = false;
  finishRead();
  await new Promise(setImmediate);
  assert.equal(publishedPath(), "snap-2.png");
  assert.deepEqual(paths, Array(3).fill(`${dir}/state.json`));
  assert.deepEqual(env.written, []);
  assert.deepEqual(env.execCalls, []);
});

test("dock document state rejects known stale identity, epoch and kind", async () => {
  const { mod, store } = await loadNativeDock();
  const doc = { logicalId: "local:README.md", docVersion: "3", viewerEpoch: 0, kind: "markdown", ready: true };
  const setDoc = value => store.set(mod.DOCK_STATE_KEY, { docs: { v: value } });
  setDoc(doc);
  assert.equal(mod.readDockDocState("v"), doc);
  assert.equal(mod.readDockDocState("v", { logicalId: doc.logicalId, viewerEpoch: 0, kind: "markdown" }), doc);
  assert.equal(mod.readDockDocState("v", { logicalId: "local:NOTICE" }), null);
  assert.equal(mod.readDockDocState("v", { viewerEpoch: 1 }), null);
  assert.equal(mod.readDockDocState("v", { kind: "code" }), null);
  const notebook = { ...doc, kind: "notebook" };
  setDoc(notebook);
  assert.equal(mod.readDockDocState("v", { kind: "code" }), notebook);
  const legacy = { ready: true };
  setDoc(legacy);
  assert.equal(mod.readDockDocState("v", { logicalId: "local:NOTICE", viewerEpoch: 1, kind: "code" }), legacy);
  assert.equal(mod.readDockDocState("missing", { kind: "code" }), null);
});

test("opening files in existing viewers requests sync after the registry write", async () => {
  const key = "echo-files.viewers";
  const syncCommand = "echo-files.sync-viewers";
  const entriesAtSync = [];
  const env = await loadNativeDock({
    sharedInit: {
      [key]: { v: { space: "s1", tab: "t1", pane: "p1", file: { path: "/old.md" }, preview: true } },
    },
    run: name => {
      if (name === syncCommand) entriesAtSync.push(env.store.get(key).v);
    },
  });
  const { openMethods } = (await env.loadModule(path.join(MOD_ROOT, "actions/open.js"))).namespace;
  const next = { path: "/next.md" };
  const back = [{ path: "/old.md" }];
  assert.equal(openMethods.openFile(next, null), "v");
  assert.equal(openMethods.openFile(next, null, { back }), "v");
  assert.equal(entriesAtSync.length, 2);
  assert.equal(entriesAtSync[0].file, next);
  assert.equal(entriesAtSync[1].back, back);
});

test("Native Preview defaults on only on macOS and shared overrides take priority over settings", async () => {
  const env = await loadNativeDock();
  const { nativePreviewEnabled, NATIVE_PREVIEW_KEY } = env.mod;
  assert.equal(nativePreviewEnabled(), true);
  assert.equal(env.store.has(NATIVE_PREVIEW_KEY), false);
  env.store.set(NATIVE_PREVIEW_KEY, false);
  assert.equal(nativePreviewEnabled(), false);
  env.store.delete(NATIVE_PREVIEW_KEY);
  env.setSettings({ nativePreview: false });
  assert.equal(nativePreviewEnabled(), false);
  env.setSettings({ nativePreview: true, "echo-files.nativePreview": false });
  assert.equal(nativePreviewEnabled(), false);
  env.store.set(NATIVE_PREVIEW_KEY, true);
  assert.equal(nativePreviewEnabled(), true);
  for (const window of [{ platform: "linux" }, {}, null]) {
    env.setWindow(window);
    assert.equal(nativePreviewEnabled(), false);
  }
});

test("NativePreviewHostController does nothing during checking() or non-macos", async () => {
  const env = await loadNativeDock({
    checking: true,
    sharedInit: { layout: "echo" },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  assert.equal(env.mod.nativePreviewEnabled(), true);
  ctrl.update();
  assert.equal(env.execCalls.length, 0);
  assert.equal(env.written.length, 0);
  assert.deepEqual([...env.store], [["layout", "echo"]]);

  env.setChecking(false);
  env.setWindow({ platform: "linux", visible: true, active: true, fullscreen: false });
  assert.equal(env.mod.nativePreviewEnabled(), false);
  ctrl.update();
  assert.equal(env.execCalls.length, 0);
});

test("resolveNativeDocKind routes M1/M2/M3/M4 formats (PDF, Media, Quick Look, Markdown, Images, Notebooks, Code, Tables, Trees, Archives) while keeping remote files & opaque binaries on GPUI", async () => {
  const env = await loadNativeDock({
    sharedInit: { "echo-files.native-preview": true },
  });
  const {
    resolveNativeDocKind,
    isOfficeQuickLookFile,
    isQuickLookFile,
    isNativeMarkdownFile,
    isNativeImageFile,
    isNativeNotebookFile,
    isNativeTableFile,
    isNativeTreeFile,
    isNativeArchiveFile,
    isNativeM4File,
  } = env.mod;

  assert.equal(resolveNativeDocKind({ path: "/docs/report.pdf" }), "pdf");
  assert.equal(resolveNativeDocKind({ path: "/media/demo.mp4" }), "media");
  assert.equal(resolveNativeDocKind({ path: "/media/track.mp3" }), "media");
  assert.equal(resolveNativeDocKind({ path: "/docs/proposal.docx" }), "quicklook");
  assert.equal(resolveNativeDocKind({ path: "/docs/deck.pptx" }), "quicklook");
  assert.equal(resolveNativeDocKind({ path: "/docs/notes.pages" }), "quicklook");
  assert.equal(resolveNativeDocKind({ path: "/models/chair.usdz" }), "quicklook");

  // M2 Markdown & Images
  assert.equal(resolveNativeDocKind({ path: "/repo/README.md" }), "markdown");
  assert.equal(resolveNativeDocKind({ path: "/repo/notes.markdown" }, { markdownMode: "preview" }), "markdown");
  assert.equal(resolveNativeDocKind({ path: "/repo/README.md" }, { markdownMode: "code" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/photo.png" }), "image");
  assert.equal(resolveNativeDocKind({ path: "/repo/diagram.svg" }), "image");
  assert.equal(resolveNativeDocKind({ path: "/repo/shot.webp" }), "image");
  assert.equal(isNativeMarkdownFile("/repo/README.md"), true);
  assert.equal(isNativeImageFile("/repo/diagram.svg"), true);

  // M3 Notebooks & Source Code
  assert.equal(resolveNativeDocKind({ path: "/repo/nb.ipynb" }), "notebook");
  assert.equal(resolveNativeDocKind({ path: "/repo/nb.ipynb" }, { notebookMode: "source" }), "code");
  assert.equal(isNativeNotebookFile("/repo/nb.ipynb"), true);
  assert.equal(resolveNativeDocKind({ path: "/repo/main.py" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/App.swift" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/index.ts" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/Makefile" }), "code");

  // M4 Virtualized Data Grids (CSV/TSV/XLSX/ODS/SQLite/Parquet)
  assert.equal(resolveNativeDocKind({ path: "/repo/data.csv" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/data.tsv" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/data.csv" }, { structuredMode: "code" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/sheet.xlsx" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/sheet.ods" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/app.sqlite" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/app.db" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/repo/data.parquet" }), "table");
  assert.equal(isNativeTableFile("/repo/data.parquet"), true);

  // M4 Interactive Structured Trees (JSON/JSONC/JSONL/YAML/TOML/XML/Plist)
  assert.equal(resolveNativeDocKind({ path: "/repo/config.json" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/tsconfig.json" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/events.jsonl" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/deploy.yaml" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/Cargo.toml" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/Info.plist" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/layout.xml" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/repo/config.json" }, { structuredMode: "code" }), "code");
  assert.equal(resolveNativeDocKind({ path: "/repo/Info.plist" }, { structuredMode: "code" }), "code");
  assert.equal(isNativeTreeFile("/repo/deploy.yaml"), true);

  // M4 Interactive Archive Explorer (ZIP/TAR/TAR.GZ/TGZ/TAR.BZ2/TAR.XZ)
  assert.equal(resolveNativeDocKind({ path: "/repo/bundle.zip" }), "archive");
  assert.equal(resolveNativeDocKind({ path: "/repo/release.tar.gz" }), "archive");
  assert.equal(resolveNativeDocKind({ path: "/repo/pkg.tgz" }), "archive");
  assert.equal(resolveNativeDocKind({ path: "/repo/backup.tar.xz" }), "archive");
  assert.equal(isNativeArchiveFile("/repo/bundle.zip"), true);
  assert.equal(isNativeM4File("/repo/bundle.zip"), true);

  // Opaque non-text binaries stay on GPUI
  assert.equal(resolveNativeDocKind({ path: "/repo/mod.wasm" }), null);
  assert.equal(resolveNativeDocKind({ path: "/repo/installer.dmg" }), null);

  // M5 Remote SSH files route natively (staged via RemoteStageController), respecting allowRemote & gpuiFallback
  assert.equal(resolveNativeDocKind({ path: "/remote/report.pdf", on: "vps" }), "pdf");
  assert.equal(resolveNativeDocKind({ path: "/remote/README.md", on: "vps" }), "markdown");
  assert.equal(resolveNativeDocKind({ path: "/remote/nb.ipynb", on: "vps" }), "notebook");
  assert.equal(resolveNativeDocKind({ path: "/remote/data.csv", on: "vps" }), "table");
  assert.equal(resolveNativeDocKind({ path: "/remote/config.yaml", on: "vps" }), "tree");
  assert.equal(resolveNativeDocKind({ path: "/remote/bundle.zip", on: "vps" }), "archive");
  assert.equal(resolveNativeDocKind({ path: "/remote/mod.wasm", on: "vps" }), null);
  assert.equal(resolveNativeDocKind({ path: "/remote/report.pdf", on: "vps" }, { allowRemote: false }), null);
  assert.equal(resolveNativeDocKind({ path: "/remote/report.pdf", on: "vps" }, { gpuiFallback: true }), null);

  // Per-viewer GPUI fallback override
  assert.equal(resolveNativeDocKind({ path: "/docs/proposal.docx" }, { gpuiFallback: true }), null);
  assert.equal(resolveNativeDocKind({ path: "/repo/nb.ipynb" }, { gpuiFallback: true }), null);
  assert.equal(resolveNativeDocKind({ path: "/repo/data.csv" }, { gpuiFallback: true }), null);
  assert.equal(resolveNativeDocKind({ path: "/repo/app.sqlite" }, { gpuiFallback: true }), null);
  assert.equal(resolveNativeDocKind({ path: "/repo/bundle.zip" }, { gpuiFallback: true }), null);

  // Office vs Apple-only Quick Look helpers
  assert.equal(isOfficeQuickLookFile("/docs/proposal.docx"), true);
  assert.equal(isOfficeQuickLookFile("/docs/deck.pptx"), true);
  assert.equal(isOfficeQuickLookFile("/docs/notes.pages"), false);
  assert.equal(isQuickLookFile("/docs/notes.pages"), true);

  // Diagnostic M0 probe override
  env.store.set(env.mod.NATIVE_PROBE_KEY, true);
  assert.equal(resolveNativeDocKind({ path: "/repo/data.csv" }), "m0-probe");
});

test("reloaded command sequences clear the host ack and live queue, preserving explicit toggle flags", async () => {
  const { mod, store } = await loadNativeDock();
  store.set(mod.DOCK_STATE_KEY, { ackSeq: { nb: 12, code: 8 } });
  store.set(mod.DOCK_SLOTS_KEY, {
    nb: { filePath: "/n.py", commands: [{ seq: 90, docId: "/old.py" }, { seq: 80, viewerEpoch: 3 }] },
    code: { filePath: "/c.js", commands: [{ seq: 19, name: "code.foldAll" }] },
  });
  assert.equal(mod.sendDockCommand("nb", "notebook.toggleToc", { flag: false }).seq, 13);
  assert.equal(mod.sendDockCommand("code", "code.toggleWrap", { flag: true }).seq, 20);
  const { nb, code } = store.get(mod.DOCK_SLOTS_KEY);
  assert.equal(nb.command.flag, false);
  assert.equal(code.command.flag, true);
  assert.deepEqual(Array.from(code.commands, c => c.seq), [19, 20]);
  assert.equal(mod.sendDockCommand("nb", "notebook.toggleToc").seq, 21);
});

test("sendDockCommand, readDockDocState, and toggle-native-preview update shared state cleanly", async () => {
  const flushes = [];
  const env = await loadNativeDock({
    run: command => flushes.push([command, env.store.get(env.mod.DOCK_SLOTS_KEY).v1.command.name]),
    sharedInit: {
      layout: "echo",
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", kind: "pdf", filePath: "/docs/a.pdf", size: { width: 800, height: 700 } },
      },
      "echo-files.dock-state": {
        visibleSlots: ["v1"],
        docs: { v1: { kind: "pdf", page: 3, total: 12, sidebarOpen: true } },
      },
    },
  });
  const { sendDockCommand, readDockDocState, NativePreviewHostController, NATIVE_PREVIEW_KEY } = env.mod;

  const doc = readDockDocState("v1");
  assert.equal(doc.page, 3);
  assert.equal(doc.total, 12);

  sendDockCommand("v1", "pdf.gotoPage", { num: 7 });
  assert.deepEqual(flushes, [["echo-files.dock-flush", "pdf.gotoPage"]]);
  const c1 = env.store.get(env.mod.DOCK_SLOTS_KEY).v1.command;
  assert.equal(c1.name, "pdf.gotoPage");
  assert.equal(c1.num, 7);

  sendDockCommand("v1", "pdf.findQuery", { str: "Architecture" });
  const c2 = env.store.get(env.mod.DOCK_SLOTS_KEY).v1.command;
  assert.equal(c2.name, "pdf.findQuery");
  assert.equal(c2.str, "Architecture");
  assert.ok(c2.seq > c1.seq, "command seq increases monotonically");

  const ctrl = new NativePreviewHostController();
  ctrl.started = true;
  let published;
  ctrl.publish = async ({ slots }) => { published = slots; };
  assert.equal(ctrl.collectSlots()[0].id, "v1");
  ctrl.handleCommand("keyboard-on");
  assert.equal(ctrl.handleCommand("toggle-native-preview"), true);
  assert.equal(env.store.get(NATIVE_PREVIEW_KEY), false);
  assert.equal(env.mod.nativePreviewEnabled(), false);
  assert.equal(env.store.has(env.mod.NATIVE_KEYBOARD_KEY), false);
  assert.equal(published.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctrl.handleCommand("toggle-native-preview"), true);
  assert.equal(env.store.get(NATIVE_PREVIEW_KEY), true);
  assert.equal(env.mod.nativePreviewEnabled(), true);
  assert.equal(published[0].id, "v1");
});

test("M5 resolveViewerSlot resolves 3-pane horizontal splits on frame 0 and isolates slots by windowKey", async () => {
  const hostA = { x: 100, y: 80, width: 1500, height: 900 };
  const hostB = { x: 240, y: 140, width: 1200, height: 800 };
  const root = makeLayout({ sidebarHidden: false, inspectorHidden: true });
  const localPanes = [
    { pane: "p1", tab: "t1", mod: "echo-files" },
    { pane: "p2", tab: "t1", mod: "echo-files" },
    { pane: "p3", tab: "t1", mod: "echo-files" },
  ];
  const env = await loadNativeDock({
    hostBounds: hostA,
    viewportSize: { width: 1500, height: 900 },
    layout: root,
    panes: localPanes,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
    },
  });
  const { resolveViewerSlot, geometryKeys, paneOrder, hostWindowKey, NativePreviewHostController, DOCK_SLOTS_KEY } = env.mod;
  const order = paneOrder(localPanes);
  const { key, cornerKey } = geometryKeys(root, { host: hostA, zoom: 1, fullscreen: false, inspectorWidth: null, order });
  const siblingWidths = new Map([["p1", 390], ["p2", 390], ["p3", 390]]);

  const s0 = resolveViewerSlot(root, { id: "v1", pane: "p1", size: { width: 390, height: 700 } }, { host: hostA, zoom: 1, tab: "t1", localPanes, key, cornerKey, inspectorWidth: null, corner: null, siblingWidths, meta: { id: "v1", pane: "p1" } });
  const s1 = resolveViewerSlot(root, { id: "v2", pane: "p2", size: { width: 390, height: 700 } }, { host: hostA, zoom: 1, tab: "t1", localPanes, key, cornerKey, inspectorWidth: null, corner: null, siblingWidths, meta: { id: "v2", pane: "p2" } });
  const s2 = resolveViewerSlot(root, { id: "v3", pane: "p3", size: { width: 390, height: 700 } }, { host: hostA, zoom: 1, tab: "t1", localPanes, key, cornerKey, inspectorWidth: null, corner: null, siblingWidths, meta: { id: "v3", pane: "p3" } });

  assert.ok(s0 && s1 && s2, "all three split panes resolve on frame 0");
  assert.ok(s0.right > s1.right + s1.width - 2, "pane 0 sits cleanly left of middle pane 1");
  assert.ok(s1.right > s2.right + s2.width - 2, "middle pane 1 sits cleanly left of right pane 2");

  // Multi-window isolation: window A controller only collects window A's slots, ignoring window B's
  const keyA = hostWindowKey(hostA);
  const keyB = hostWindowKey(hostB);
  assert.notEqual(keyA, keyB);
  env.store.set(DOCK_SLOTS_KEY, {
    vA: { id: "vA", pane: "p1", tab: "t1", space: "s1", windowKey: keyA, kind: "code", filePath: "/a.py", size: { width: 390, height: 700 }, bounds: { x: 260, y: 120, width: 390, height: 700, window: { width: hostA.width, height: hostA.height }, key } },
    vB: { id: "vB", pane: "p2", tab: "t1", space: "s1", windowKey: keyB, kind: "pdf", filePath: "/b.pdf", size: { width: 390, height: 700 }, bounds: { x: 260, y: 120, width: 390, height: 700, window: { width: hostB.width, height: hostB.height }, key } },
  });
  const ctrl = new NativePreviewHostController();
  const collected = ctrl.collectSlots();
  assert.deepEqual(Array.from(collected, (s) => s.id), ["vA"], "window A ignores window B slots");
});

test("M5 RemoteStageController stages text and binary SSH files, skips unchanged polls, enforces limits, and cleans up", async () => {
  let statReply = "15:100:1700000001";
  let b64Reads = 0;
  let b64Reply = () => `15\n${Buffer.from("# Hello Remote\n", "utf8").toString("base64")}`;
  const env = await loadNativeDock({
    appHome: "/tmp/herdr-m5-test",
    onExec: async (bin, args, opts) => {
      if (bin === "/usr/bin/mktemp") {
        // Real BSD/macOS mktemp produces a 6-char suffix (Codex 2.11)
        return { code: 0, stdout: "/tmp/herdr-m5-test/cache/echo-files/remote-stage-aB3d9Z\n", stderr: "" };
      }
      if (bin === "sh" && opts?.on === "devbox") {
        if (args[1]?.includes("__MISSING__")) return { code: 0, stdout: `${statReply}\n`, stderr: "" };
        if (args[1]?.includes("base64")) {
          b64Reads++;
          return { code: 0, stdout: b64Reply(), stderr: "" };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const { RemoteStageController, isBinaryRemoteKind, sanitizeStageFilename, parseRemoteB64Transfer } = env.remoteStage;

  assert.equal(isBinaryRemoteKind("pdf", "/r/a.pdf"), true);
  assert.equal(isBinaryRemoteKind("table", "/r/a.parquet"), true);
  assert.equal(isBinaryRemoteKind("table", "/r/a.csv"), false);
  assert.equal(isBinaryRemoteKind("markdown", "/r/a.md"), false);
  assert.equal(sanitizeStageFilename("/remote/my report (v2).pdf"), "my_report__v2_.pdf");
  // N4: Empty 0-byte transfer preserves length header before trimming
  const emptyParsed = parseRemoteB64Transfer("0\n", 99);
  assert.equal(emptyParsed.expectedBytes, 0);
  assert.equal(emptyParsed.b64, "");

  const stage = new RemoteStageController();

  // 1. Initial text stage (uses bounded base64 transfer + post-transfer stat check)
  const r1 = await stage.sync({ path: "/remote/doc.md", on: "devbox" }, "markdown");
  assert.equal(r1.changed, true);
  assert.match(r1.localPath, /\/cache\/echo-files\/remote-stage-aB3d9Z\/op1-doc\.md$/);
  const firstWrites = env.written.length;

  // 2. Unchanged poll -> zero bytes transferred
  const r2 = await stage.sync({ path: "/remote/doc.md", on: "devbox" }, "markdown", { poll: true });
  assert.equal(r2.unchanged, true);
  assert.equal(env.written.length, firstWrites, "unchanged poll transfers zero bytes");

  // 3. Modified remote mtime -> new revision + cleans up previous staged file
  statReply = "18:100:1700000099";
  b64Reply = () => `18\n${Buffer.from("# Hello Remote v2\n", "utf8").toString("base64")}`;
  const r3 = await stage.sync({ path: "/remote/doc.md", on: "devbox" }, "markdown", { poll: true });
  assert.equal(r3.changed, true);
  assert.notEqual(r3.localPath, r1.localPath);
  assert.ok(!env.execCalls.some(c => c.bin === "/bin/rm" && c.args.includes(r1.localPath)));
  stage.retirePrevious();
  assert.ok(env.execCalls.some((c) => c.bin === "/bin/rm" && c.args.includes(r1.localPath)));

  // 4. Binary PDF staging via base64 + local python decode (exact byte count verified)
  statReply = "9:200:1700000200";
  b64Reply = () => "9\nJVBERi0xLjQK";
  const rPdf = await stage.sync({ path: "/remote/spec.pdf", on: "devbox" }, "pdf");
  assert.equal(rPdf.changed, true);
  assert.match(rPdf.localPath, /spec\.pdf$/);
  assert.ok(env.execCalls.some((c) => c.bin === "/usr/bin/python3"));

  // 4b. Byte-count mismatch between stat and transfer is rejected (Codex 1.9)
  statReply = "1024:200:1700000250";
  const rMismatch = await stage.sync({ path: "/remote/spec.pdf", on: "devbox" }, "pdf");
  assert.match(rMismatch.error, /changed during transfer|verification/i);

  assert.equal(stage.stagedPath, rPdf.localPath);
  assert.ok(!env.execCalls.some(c => c.bin === "/bin/rm" && c.args.includes(rPdf.localPath)));

  // 4c. Empty 0-byte binary file stages cleanly (Codex N4)
  statReply = "0:201:1700000260";
  b64Reply = () => "0\n";
  const rEmpty = await stage.sync({ path: "/remote/empty.png", on: "devbox" }, "image");
  assert.equal(rEmpty.changed, true, "0-byte binary file stages without failing header parse");
  assert.equal(rEmpty.size, 0);
  stage.retirePrevious();
  assert.ok(env.execCalls.some(c => c.bin === "/bin/rm" && c.args.includes(rPdf.localPath)));

  // 5. Oversized file rejected before transfer
  const readsBeforeBig = b64Reads;
  statReply = String(30 * 1024 * 1024) + ":202:1700000300";
  const rBig = await stage.sync({ path: "/remote/huge.pdf", on: "devbox" }, "pdf");
  assert.match(rBig.error, /exceeds the 24 MiB/i);
  assert.equal(b64Reads, readsBeforeBig, "oversized file never starts base64 transfer");

  // 6. Close removes real 6-char private stage dir via shared REMOTE_STAGE_DIR_RE in releasePreview (Codex 2.11)
  const dirName = stage.dirName;
  assert.equal(dirName, "remote-stage-aB3d9Z");
  await stage.close();
  assert.ok(
    env.execCalls.some((c) => c.bin === "/bin/rm" && c.args.includes("-rf") && c.args.some((a) => a.endsWith(dirName))),
    "close removes real 6-char private remote-stage directory",
  );
});

test("M6 NativePreviewHostController gracefully disables native preview and falls back to GPUI when swiftc is absent", async () => {
  const home = "/tmp/herdr-m6-noswift";
  const srcDir = `${home}/mods/echo-files/native/HerdrPreviewHost`;
  const env = await loadNativeDock({
    appHome: home,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.pdf", kind: "pdf", filePath: "/repo/a.pdf", size: { width: 800, height: 700 } },
      },
    },
    files: {
      [`${srcDir}/Info.plist`]: "<plist/>",
      [`${srcDir}/build.sh`]: "#!/bin/sh",
      [`${srcDir}/Host.swift`]: "// host",
      [`${srcDir}/GlassFindBar.swift`]: "// findbar",
      [`${srcDir}/PdfSlotView.swift`]: "// pdf",
      [`${srcDir}/MediaSlotView.swift`]: "// media",
      [`${srcDir}/QuickLookSlotView.swift`]: "// ql",
      [`${srcDir}/WebSlotView.swift`]: "// web",
      [`${srcDir}/main.swift`]: "// main",
      [`${srcDir}/web/index.html`]: "<html/>",
      [`${srcDir}/web/preview.css`]: "body{}",
      [`${srcDir}/web/preview.js`]: "// js",
      [`${srcDir}/web/notebook-code.js`]: "// nb-code",
      [`${srcDir}/web/data-views.js`]: "// data-views",
      [`${srcDir}/web/mermaid-dark.json`]: "{}",
      [`${srcDir}/web/mermaid-light.json`]: "{}",
      [`${home}/mods/echo-files/yaml-toml.js`]: "// yaml-toml",
    },
    onExec: async (bin, args) => {
      if (bin === "/bin/test") return { code: 1, stdout: "", stderr: "" };
      if (bin === "/bin/sh" && args[0].endsWith("build.sh")) {
        return { code: 127, stdout: "", stderr: "swiftc not found" };
      }
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: `${home}/cache/echo-files/native-session-noswift\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const ctrl = new env.mod.NativePreviewHostController();
  ctrl.update();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(ctrl.started, false, "helper does not start without swiftc");
  assert.equal(ctrl.buildUnavailable, true, "marks build unavailable to avoid retry loops");
  assert.equal(env.store.get(env.mod.NATIVE_PREVIEW_KEY), false, "automatically falls back to GPUI");
  assert.match(env.store.get(env.mod.DOCK_ERROR_KEY), /swiftc/i);
});

test("Liquid Glass polish: collectSlots forwards popover, chrome, contrast, solid, reduceMotion, and windowActive tokens", async () => {
  const env = await loadNativeDock({
    settings: { zoom: 1, dark: true, theme: "echo-contrast-dark", nativePreview: true },
    window: { platform: "macos", visible: true, active: false, fullscreen: false },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo.reduce-transparency": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "doc.md", kind: "markdown", filePath: "/repo/doc.md", size: { width: 800, height: 700 } },
      },
    },
  });
  const ctrl = new env.mod.NativePreviewHostController();
  const slots = ctrl.collectSlots();
  assert.equal(slots.length, 1);
  const s = slots[0];
  assert.equal(s.popoverHex, "#26262a");
  assert.equal(s.chromeHex, "#18181b");
  assert.equal(s.contrast, true);
  assert.equal(s.solid, true);
  assert.equal(s.windowActive, false);
  assert.equal(typeof s.reduceMotion, "boolean");
});

test("Codex review regressions: vertical split guard, rapid command queue, stale pane filter, toggle eligibility, and build failure fallback", async () => {
  const env = await loadNativeDock({
    panes: [
      { pane: "p1", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p2", tab: "t1", mod: "echo-files", zoomed: false },
    ],
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "top.md", kind: "markdown", filePath: "/repo/top.md", logicalId: "local:/repo/top.md", popoverOpen: true, size: { width: 924, height: 340 } },
        vStale: { id: "vStale", pane: "p-closed", tab: "t1", space: "s1", label: "gone.md", kind: "markdown", filePath: "/repo/gone.md", size: { width: 450, height: 700 } },
      },
    },
  });
  const { resolveViewerSlot, sendDockCommand, isNativeEligibleForToggle, NativePreviewHostController, DOCK_SLOTS_KEY } = env.mod;

  // 1.11: Full-width vertical split without exact bounds returns null rather than overlapping bottom pane
  const host = { x: 0, y: 0, width: 1200, height: 800 };
  const vertSlot = resolveViewerSlot(env.layoutObj, { id: "v1", pane: "p1", size: { width: 924, height: 340 } }, {
    host, zoom: 1, tab: "t1",
    localPanes: [{ pane: "p1", tab: "t1", mod: "echo-files", zoomed: false }, { pane: "p2", tab: "t1", mod: "echo-files", zoomed: false }],
    key: "k", cornerKey: "ck", inspectorWidth: null, corner: null,
    meta: { id: "v1", pane: "p1", kind: "markdown" },
  });
  assert.equal(vertSlot, null, "vertical split without measured bounds defers docking");

  // 2.7: Rapid commands accumulate in ordered queue without overwriting
  sendDockCommand("v1", "pdf.nextPage");
  sendDockCommand("v1", "pdf.nextPage");
  const slotEntry = env.store.get(DOCK_SLOTS_KEY).v1;
  assert.equal(slotEntry.commands.length, 2);
  assert.ok(slotEntry.commands[1].seq > slotEntry.commands[0].seq);

  // 2.25: Toggle eligibility includes Markdown Code mode and Apple iWork/3D Quick Look
  assert.equal(isNativeEligibleForToggle({ path: "/repo/README.md" }, { markdownMode: "code" }), true);
  assert.equal(isNativeEligibleForToggle({ path: "/repo/deck.key" }), true);
  assert.equal(isNativeEligibleForToggle({ path: "/repo/model.usdz" }), true);
  assert.equal(isNativeEligibleForToggle({ path: "/repo/mod.wasm" }), false);

  // 2.33: collectSlots rejects closed pane entries
  const ctrl = new NativePreviewHostController();
  const collected = ctrl.collectSlots();
  assert.equal(collected.some((s) => s.id === "vStale"), false, "closed pane slot filtered out");

  // 1.8, 1.9, 1.10: RemoteStageController malformed stat, WAL refusal, and chmod fail-closed
  const { parseRemoteStatOutput, RemoteStageController } = env.remoteStage;
  assert.equal(parseRemoteStatOutput("not-a-size:123").invalid, true, "malformed stat size rejected");
  assert.equal(parseRemoteStatOutput("4096:99:1700|wal:512:1701").hasWal, true, "detects SQLite WAL sidecar");

  const walEnv = await loadNativeDock({
    appHome: "/tmp/herdr-wal-test",
    onExec: async (bin, args, opts) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-wal-test/cache/echo-files/remote-stage-wal12345\n", stderr: "" };
      if (bin === "/bin/chmod") return { code: 0, stdout: "", stderr: "" };
      if (bin === "sh" && opts?.on === "box") {
        if (args[1]?.includes("__MISSING__")) return { code: 0, stdout: "4096:10:1700000000|wal:1024:1700000005\n", stderr: "" };
        if (args[1]?.includes("sqlite3")) return { code: 19, stdout: "", stderr: "python3 missing" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const walStage = new walEnv.remoteStage.RemoteStageController();
  const walRes = await walStage.sync({ path: "/srv/app.sqlite", on: "box" }, "table");
  assert.match(walRes.error, /WAL/i, "declines remote WAL SQLite when snapshot helper unavailable");

  const chmodEnv = await loadNativeDock({
    appHome: "/tmp/herdr-chmod-test",
    onExec: async (bin, args, opts) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-chmod-test/cache/echo-files/remote-stage-chm12345\n", stderr: "" };
      if (bin === "/bin/chmod") return { code: 1, stdout: "", stderr: "Operation not permitted" };
      if (bin === "sh" && opts?.on === "box" && args[1]?.includes("__MISSING__")) return { code: 0, stdout: "10:1:1700\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const chStage = new chmodEnv.remoteStage.RemoteStageController();
  const chRes = await chStage.sync({ path: "/srv/a.md", on: "box" }, "markdown");
  assert.match(chRes.error, /0700/i, "fails closed when chmod 700 fails");
});

test("Codex WebKit runtime regressions: lossless JSON/JSONL, JSONC strings, spaced frac, blank first sheet, zero lookbehind, and build.sh guard", async () => {
  const webDir = path.join(MOD_ROOT, "native/HerdrPreviewHost/web");
  const previewSrc = fs.readFileSync(path.join(webDir, "preview.js"), "utf8");
  const nbSrc = fs.readFileSync(path.join(webDir, "notebook-code.js"), "utf8");
  const dataSrc = fs.readFileSync(path.join(webDir, "data-views.js"), "utf8");

  // 2.32: No ES2018 lookbehind in preview.js (macOS 13.0 Safari 16.0 compatibility)
  assert.equal(/\(\?<[=!]/.test(previewSrc), false, "preview.js contains no lookbehind regex");

  // Execute web scripts inside a lightweight DOM-stub VM to test real parser/renderer logic
  const posted = [];
  const appEl = {
    innerHTML: "",
    appendChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const bodyCls = new Set(["dark"]);
  const stubWindow = {
    scrollY: 0,
    scrollTo() {},
    addEventListener() {},
    removeEventListener() {},
    getSelection() { return { isCollapsed: true, toString: () => "", removeAllRanges() {} }; },
    webkit: { messageHandlers: { herdr: { postMessage: (m) => posted.push(m) } } },
    __herdrYamlToml: await import(path.join(MOD_ROOT, "yaml-toml.js")),
  };
  const stubDoc = {
    documentElement: { style: { setProperty() {} }, classList: { remove() {}, toggle() {} } },
    body: { classList: { toggle(c, v) { if (v) bodyCls.add(c); else bodyCls.delete(c); }, add(c) { bodyCls.add(c); }, remove(c) { bodyCls.delete(c); }, contains(c) { return bodyCls.has(c); } } },
    getElementById: (id) => (id === "app" ? appEl : { style: {}, innerHTML: "", scrollTop: 0, scrollLeft: 0, clientHeight: 600, clientWidth: 800, classList: { add() {}, remove() {}, toggle() {}, contains: () => true }, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null }),
    addEventListener() {},
    createElement: (tag) => ({ tagName: tag.toUpperCase(), className: "", innerHTML: "", style: {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [], addEventListener() {} }),
    querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    window: stubWindow,
    document: stubDoc,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, CDATA_SECTION_NODE: 4 },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(previewSrc, ctx);
  vm.runInContext(nbSrc, ctx);
  vm.runInContext(dataSrc, ctx);

  // 2.18: Spaced \frac{1} {2} renders cleanly without throwing Assignment to constant variable
  const mdHtml = stubWindow.__herdrShared.renderMarkdownToHtml("Inline $\\frac{1} {2}$ works.", { baseDir: "/", logicalBaseDir: "/", docVersion: "1" });
  assert.match(mdHtml, /math-frac/, "spaced fraction renders cleanly");

  // 2.30: Deep blockquotes (depth 40) do not overflow stack
  const deepQuote = Array.from({ length: 40 }, () => ">").join(" ") + " hello";
  const bqHtml = stubWindow.__herdrShared.renderMarkdownToHtml(deepQuote, { baseDir: "/", logicalBaseDir: "/", docVersion: "1" });
  assert.match(bqHtml, /hello/);

  // 1.12 & 2.16 & 2.17: Lossless 64-bit JSON + JSONC string "x,]" + literal __lossless key preserved
  posted.length = 0;
  stubWindow.__herdrRenderTree({
    kind: "tree",
    filePath: "/repo/data.jsonc",
    logicalId: "local:/repo/data.jsonc",
    text: '{\n  // comment\n  "id": 9007199254740993,\n  "pattern": "x,]",\n  "userObj": { "__lossless": "keep", "other": 1 },\n}\n',
  }, false);
  stubWindow.__herdrM4Command("tree.copyValue");
  const copiedJson = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.match(copiedJson, /"id": 9007199254740993/, "64-bit integer preserved without precision loss or quotes");
  assert.match(copiedJson, /"pattern": "x,\]"/, "JSONC string comma preserved");
  assert.match(copiedJson, /"__lossless": "keep"/, "literal user __lossless object preserved");

  // 2.17: Python plist `num` tag decoded cleanly at richData boundary
  posted.length = 0;
  stubWindow.__herdrRenderTree({
    kind: "tree",
    filePath: "/repo/info.plist",
    logicalId: "local:/repo/info.plist",
    richData: { format: "PLIST", data: { big: { __herdr_t__: "num", v: "9007199254740995" } } },
  }, false);
  stubWindow.__herdrM4Command("tree.copyValue");
  const copiedPlist = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.match(copiedPlist, /"big": 9007199254740995/, "plist num tag decoded cleanly");

  // 2.15: Blank first worksheet still renders sheet tabs
  appEl.innerHTML = "";
  stubWindow.__herdrRenderTable({
    kind: "table",
    filePath: "/repo/book.xlsx",
    logicalId: "local:/repo/book.xlsx",
    richData: { format: "XLSX", columns: [], rows: [], totalRows: 0, sheets: ["EmptySheet", "RealData"], activeSheet: 0 },
  }, false);
  assert.match(appEl.innerHTML, /data-sheet-idx="1"/, "sheet switcher renders even when first sheet is empty");
  assert.match(appEl.innerHTML, /class="data-shell grid-shell has-dock"/);
  for (const [tabs, hasDock] of [
    [{ sheets: ["A", "B"] }, true],
    [{ tables: [{ name: "A" }, { name: "B" }] }, true],
    [{ sheets: ["A"] }, false],
    [{ tables: [{ name: "A" }] }, false],
    [{}, false],
  ]) {
    stubWindow.__herdrRenderTable({
      kind: "table", filePath: "/repo/table", richData: { columns: ["id"], rows: [[1]], ...tabs },
    }, false);
    assert.equal(appEl.innerHTML.includes('class="data-shell grid-shell has-dock"'), hasDock);
  }

  // 1.3: build.sh refuses non-.app or unrelated destination
  const { execFileSync } = await import("node:child_process");
  let refused = false;
  try {
    execFileSync("/bin/sh", [path.join(MOD_ROOT, "native/HerdrPreviewHost/build.sh"), "/tmp/not-an-app"], { stdio: "pipe" });
  } catch {
    refused = true;
  }
  assert.equal(refused, true, "build.sh refuses non-.app output destination");

  // Codex re-review 1.5, 2.21, 2.27: failed/loading switch A -> B never leaks A's code on Copy or A's hunks/wrap on B render
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/a.js", logicalId: "local:/repo/a.js", text: "const secretA = 1;" });
  stubWindow.__herdrCodeHunks([{ line: 1, count: 1, kind: "modified", oldStart: 1, old: ["const secretA = 0;"] }]);
  stubWindow.__herdrCommand("code.toggleWrap");
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/b.js", logicalId: "local:/repo/b.js", loading: true, label: "b.js" });
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/b.js", logicalId: "local:/repo/b.js", error: "Read failed", label: "b.js" });
  posted.length = 0;
  stubWindow.__herdrCommand("code.copySelected");
  assert.equal(posted.some((m) => m.type === "copy"), false, "Copy on failed B preview must not return A's code");
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/b.js", logicalId: "local:/repo/b.js", text: "const b = 2;" });
  const bState = posted.find((m) => m.type === "docState" && m.kind === "code");
  assert.equal(bState?.hunkCount, 0, "B does not inherit A's git hunks after loading/error");
  assert.equal(bState?.wrap, false, "B does not inherit A's wrap state");

  // Codex re-review 1.12 & 2.17: lossless decimal/exponent precision + literal __proto__ key preserved on Copy Value
  posted.length = 0;
  stubWindow.__herdrRender({
    kind: "tree",
    filePath: "/repo/precision.json",
    logicalId: "local:/repo/precision.json",
    text: '{"bigDec": 9007199254740993.0, "tinyEps": 1.0000000000000001, "__proto__": 42, "ok": 1}',
  });
  stubWindow.__herdrCommand("tree.copyValue");
  const precCopy = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.match(precCopy, /"bigDec": 9007199254740993\.0/, "preserves 9007199254740993.0 without rounding");
  assert.match(precCopy, /"tinyEps": 1\.0000000000000001/, "preserves 1.0000000000000001 without rounding to 1");
  assert.match(precCopy, /"__proto__": 42/, "preserves literal __proto__ own property");

  // Codex re-review 2.30: deeply nested JSON copies faithfully without '<max depth>' corruption and displays partial banner
  const deepJson = "[".repeat(100) + "1" + "]".repeat(100);
  posted.length = 0;
  appEl.innerHTML = "";
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/deep.json", logicalId: "local:/repo/deep.json", text: deepJson });
  assert.match(appEl.innerHTML, /Partial tree/, "truncated tree renders visible partial banner");
  stubWindow.__herdrCommand("tree.copyValue");
  const deepCopy = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.equal(deepCopy.includes("<max depth>"), false, "deep Copy Value never injects '<max depth>' placeholder");
  assert.equal(JSON.parse(deepCopy).flat(Infinity)[0], 1, "deep Copy Value produces valid complete JSON");

  // Codex re-review 2.28: invalid regex clears active table query so sorting does not resurrect old matches
  posted.length = 0;
  stubWindow.__herdrRender({
    kind: "table",
    filePath: "/repo/items.csv",
    logicalId: "local:/repo/items.csv",
    text: "name,val\nalpha,2\nbeta,1\n",
  });
  const okFind = stubWindow.__herdrFind("alpha", 0, true, { regex: true });
  assert.equal(okFind.total, 1);
  const badFind = stubWindow.__herdrFind("[", 0, true, { regex: true });
  assert.equal(badFind.invalidRegex, true);
  posted.length = 0;
  stubWindow.__herdrCommand("table.sortCol", 1);
  const syncMsg = posted.find((m) => m.type === "findSync");
  assert.equal(syncMsg?.invalidRegex, true, "sorting after invalid regex keeps invalidRegex=true");
  assert.equal(syncMsg?.total, 0, "sorting after invalid regex does not resurrect prior hits");

  // Codex re-review 2.31: partial archive Copy Listing explicitly annotates partial status
  posted.length = 0;
  stubWindow.__herdrRender({
    kind: "archive",
    filePath: "/repo/huge.zip",
    logicalId: "local:/repo/huge.zip",
    richData: { format: "ZIP", entries: [{ path: "a.txt", size: 10, dir: false }], entryCount: 9999, fileCount: 9999, dirCount: 0, totalSize: 100000, compressedSize: 50000, truncated: true },
  });
  stubWindow.__herdrCommand("archive.copyListing");
  const arcCopy = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.match(arcCopy, /^# Partial archive listing \(1 of 9999 entries shown\)/, "partial archive listing copy includes header");

  // Codex re-review N3: 1,600 price tokens render in linear O(N) time without quadratic stall
  const priceLine = Array.from({ length: 1600 }, (_, i) => `$${i + 1}`).join(" ");
  const t0 = performance.now();
  const priceHtml = stubWindow.__herdrShared.renderMarkdownToHtml(priceLine, { baseDir: "/", logicalBaseDir: "/", docVersion: "1" });
  const elapsedMs = performance.now() - t0;
  assert.match(priceHtml, /\$1600/, "price list text preserved intact");
  assert.ok(elapsedMs < 80, `1,600 prices rendered in ${elapsedMs.toFixed(2)}ms (expected linear O(N))`);
});

test("Codex re-review host/bridge regressions: mixed split bounds, readiness fallback, command overflow, post-stat mismatch, SQLite no-raw-fallback, and build.sh rebuild", async () => {
  const env = await loadNativeDock({
    appHome: "/tmp/herdr-rereview-bridge",
    panes: [
      { pane: "p1", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p2", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p3", tab: "t1", mod: "echo-files", zoomed: false },
    ],
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.md", kind: "markdown", filePath: "/repo/a.md", logicalId: "local:/repo/a.md", viewerEpoch: 2, size: { width: 450, height: 320 } },
      },
    },
  });
  const { resolveViewerSlot, sendDockCommand, DOCK_SLOTS_KEY } = env.mod;

  // 1.11: Mixed horizontal+vertical split (narrower than full width, shorter than full height) defers docking without measured bounds
  const host = { x: 0, y: 0, width: 1200, height: 800 };
  const mixedSlot = resolveViewerSlot(env.layoutObj, { id: "v1", pane: "p1", size: { width: 450, height: 320 } }, {
    host, zoom: 1, tab: "t1",
    localPanes: [
      { pane: "p1", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p2", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p3", tab: "t1", mod: "echo-files", zoomed: false },
    ],
    key: "k", cornerKey: "ck", inspectorWidth: null, corner: null,
    meta: { id: "v1", pane: "p1", kind: "markdown" },
  });
  assert.equal(mixedSlot, null, "mixed horizontal+vertical split without pointer bounds defers docking");

  // 2.7: Command queue stamps docId/viewerEpoch, coalesces findQuery, and explicitly reports overflow without dropping command #1
  for (let i = 0; i < 16; i++) {
    const r = sendDockCommand("v1", "pdf.nextPage");
    assert.equal(r.queued, true);
  }
  const firstSeq = env.store.get(DOCK_SLOTS_KEY).v1.commands[0].seq;
  assert.equal(env.store.get(DOCK_SLOTS_KEY).v1.commands[0].docId, "local:/repo/a.md");
  assert.equal(env.store.get(DOCK_SLOTS_KEY).v1.commands[0].viewerEpoch, 2);
  const overflowRes = sendDockCommand("v1", "pdf.nextPage");
  assert.equal(overflowRes.queued, false, "17th non-coalesceable command reports overflow");
  assert.equal(overflowRes.overflow, true);
  assert.equal(env.store.get(DOCK_SLOTS_KEY).v1.commands[0].seq, firstSeq, "first unacknowledged command is not silently evicted");

  // 1.6: Helper launch where the launcher exits 0 but helper exits before readiness falls back to GPUI after 2 failures
  const readyEnv = await loadNativeDock({
    appHome: "/tmp/herdr-unready-test",
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.pdf", kind: "pdf", filePath: "/repo/a.pdf", size: { width: 800, height: 700 } },
      },
    },
    onExec: async (bin) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-unready-test/cache/echo-files/native-session-unr123\n", stderr: "" };
      if (bin === "/bin/test") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/kill") return { code: 1, stdout: "", stderr: "no such process" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const unreadyCtrl = new readyEnv.mod.NativePreviewHostController();
  unreadyCtrl.ensureBuilt = async () => "/tmp/herdr-unready-test/cache/echo-files/HerdrPreviewHost.app";
  const slots1 = unreadyCtrl.collectSlots();
  await unreadyCtrl.publish({ slots: slots1, tabCapture: false }, "p1");
  assert.equal(unreadyCtrl.started, true);
  assert.equal(unreadyCtrl.awaitingReady, true);
  // First readiness check sees helper died before answering -> increments failure count, does not disable yet
  unreadyCtrl.checkAt = 0;
  await unreadyCtrl.publish({ slots: slots1, tabCapture: false }, "p2");
  assert.equal(unreadyCtrl.launchFailureCount, 1);
  // Second readiness check sees helper died again before answering -> disables native mode and falls back to GPUI
  unreadyCtrl.checkAt = 0;
  await unreadyCtrl.publish({ slots: slots1, tabCapture: false }, "p3");
  assert.equal(unreadyCtrl.buildUnavailable, true, "disables native mode after repeated startup exits without readiness");
  assert.equal(readyEnv.store.get(readyEnv.mod.NATIVE_PREVIEW_KEY), false, "falls back to GPUI after repeated startup exits");

  // 1.8: Non-WAL remote SQLite STILL refuses raw copy when snapshot helper fails
  let rawCopyAttempted = false;
  const sqlEnv = await loadNativeDock({
    appHome: "/tmp/herdr-sql-noraw",
    onExec: async (bin, args, opts) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-sql-noraw/cache/echo-files/remote-stage-sql99x\n", stderr: "" };
      if (bin === "/bin/chmod") return { code: 0, stdout: "", stderr: "" };
      if (bin === "sh" && opts?.on === "box") {
        if (args[1]?.includes("__MISSING__")) return { code: 0, stdout: "4096:10:1700000000\n", stderr: "" };
        if (args[1]?.includes("sqlite3")) return { code: 19, stdout: "", stderr: "python3 missing" };
        if (args[1]?.includes("head -c")) rawCopyAttempted = true;
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const sqlStage = new sqlEnv.remoteStage.RemoteStageController();
  const sqlRes = await sqlStage.sync({ path: "/srv/no-wal.sqlite", on: "box" }, "table");
  assert.match(sqlRes.error, /consistent WAL-safe snapshot/i);
  assert.equal(rawCopyAttempted, false, "never falls back to raw copy on SQLite backup failure");

  // 1.9: Post-transfer revision change rejects torn transfer before publishing
  let statSeq = 0;
  const tornEnv = await loadNativeDock({
    appHome: "/tmp/herdr-torn-test",
    onExec: async (bin, args, opts) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-torn-test/cache/echo-files/remote-stage-trn123\n", stderr: "" };
      if (bin === "sh" && opts?.on === "box") {
        if (args[1]?.includes("__MISSING__")) {
          statSeq++;
          return { code: 0, stdout: statSeq === 1 ? "5:10:1700000001\n" : "5:10:1700000002\n", stderr: "" };
        }
        if (args[1]?.includes("base64")) return { code: 0, stdout: `5\n${Buffer.from("hello").toString("base64")}`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const tornStage = new tornEnv.remoteStage.RemoteStageController();
  const tornRes = await tornStage.sync({ path: "/srv/changing.txt", on: "box" }, "code");
  assert.match(tornRes.error, /changed during transfer/i, "post-transfer stat mismatch rejects torn transfer");

  // N1: build.sh accepts rebuilding an existing bundle with shipped CFBundleIdentifier, rejects unrelated identifier
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-build-check-"));
  try {
    const hostDir = path.join(MOD_ROOT, "native/HerdrPreviewHost");
    const buildScript = path.join(hostDir, "build.sh");
    const validApp = path.join(tmpRoot, "HerdrPreviewHost.app");
    fs.mkdirSync(path.join(validApp, "Contents"), { recursive: true });
    fs.copyFileSync(path.join(hostDir, "Info.plist"), path.join(validApp, "Contents/Info.plist"));
    // Run real build.sh against existing shipped-plist bundle (reproduces Codex N1!)
    execFileSync("/bin/sh", [buildScript, validApp], { stdio: "pipe" });
    assert.equal(fs.existsSync(path.join(validApp, "Contents/MacOS/HerdrPreviewHost")), true, "build.sh successfully rebuilds existing helper bundle");
    for (const file of ["mermaid-dark.json", "mermaid-light.json"]) {
      const bundled = fs.readFileSync(path.join(validApp, "Contents/Resources/web", file));
      assert.deepEqual(bundled, fs.readFileSync(path.join(hostDir, "web", file)), `build.sh bundles ${file}`);
    }

    execFileSync("codesign", ["--verify", "--deep", "--strict", validApp]);
    const webTests = path.join(tmpRoot, "web-slot-tests");
    // Compile the app declarations with the headless test entry point.
    const host = fs.readFileSync(path.join(hostDir, "main.swift"), "utf8");
    const entry = host.indexOf("guard CommandLine.arguments.count");
    assert.ok(entry > 0);
    const declarations = path.join(tmpRoot, "PreviewHostApp.swift");
    fs.writeFileSync(declarations, host.slice(0, entry));
    execFileSync("swiftc", [
      "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`,
      "-D", "WEB_SLOT_TESTS", "Host.swift", "GlassFindBar.swift", "WebSlotView.swift", "PdfSlotView.swift",
      "QuickLookSlotView.swift", "MediaSlotView.swift", declarations, "tests/main.swift", "-o", webTests,
    ], { cwd: hostDir });
    // The headless fixture resolves module-relative paths, including when Node starts at the repo root.
    execFileSync(webTests, [], { cwd: MOD_ROOT });

    const foreignApp = path.join(tmpRoot, "Foreign.app");
    fs.mkdirSync(path.join(foreignApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(foreignApp, "Contents/Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>');
    let foreignRefused = false;
    try {
      execFileSync("/bin/sh", [buildScript, foreignApp], { stdio: "pipe" });
    } catch {
      foreignRefused = true;
    }
    assert.equal(foreignRefused, true, "build.sh refuses bundle with foreign CFBundleIdentifier");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Codex final frontend regressions: short lower split guard (1.11), live-PID readiness separation (1.6), cross-CSV drag reset (2.13), escaped JSON key (2.17), fold truncation (N5), code diff eviction (N6), wide scalar array cap (N7), GPUI anchors & engine-switch callback guard (2.9, 2.33)", async () => {
  // 1.11: Short lower terminal (95pt deficit, 450x540 upper-left Files body in 1200x800, zoom 1, no sibling Files slots)
  const env = await loadNativeDock({
    appHome: "/tmp/herdr-final-fe",
    panes: [
      { pane: "p-files-top", tab: "t1", mod: "echo-files", zoomed: false },
      { pane: "p-term-bottom", tab: "t1", mod: "terminal", zoomed: false },
      { pane: "p-term-right", tab: "t1", mod: "terminal", zoomed: false },
    ],
  });
  const { resolveViewerSlot } = env.mod;
  const host = { x: 0, y: 0, width: 1200, height: 800 };
  const root = makeLayout();
  const shortLowerSlot = resolveViewerSlot(
    root,
    { id: "v1", pane: "p-files-top", size: { width: 450, height: 540 } },
    {
      host, zoom: 1, tab: "t1",
      localPanes: [
        { pane: "p-files-top", tab: "t1", mod: "echo-files", zoomed: false },
        { pane: "p-term-bottom", tab: "t1", mod: "terminal", zoomed: false },
        { pane: "p-term-right", tab: "t1", mod: "terminal", zoomed: false },
      ],
      key: "k", cornerKey: "ck", inspectorWidth: null, corner: null,
      meta: { id: "v1", pane: "p-files-top", kind: "markdown" },
    },
  );
  assert.equal(shortLowerSlot, null, "1.11: upper-left 450x540 over short lower terminal defers docking until bounds arrive");
  // Even a 2-pane split with 450x540 (short lower pane) defers docking
  const twoPaneShort = resolveViewerSlot(
    root,
    { id: "v1", pane: "p-files-top", size: { width: 450, height: 540 } },
    {
      host, zoom: 1, tab: "t1",
      localPanes: [
        { pane: "p-files-top", tab: "t1", mod: "echo-files", zoomed: false },
        { pane: "p-term-bottom", tab: "t1", mod: "terminal", zoomed: false },
      ],
      key: "k", cornerKey: "ck", inspectorWidth: null, corner: null,
      meta: { id: "v1", pane: "p-files-top", kind: "markdown" },
    },
  );
  assert.equal(twoPaneShort, null, "1.11: 2-pane short height body defers docking");

  // 1.6 & N8: Live PID without confirmed-parent state.json does NOT clear awaitingReady;
  // timeout retires the old session dir WITHOUT sending SIGTERM to an unverified PID and retries in a fresh dir.
  const killedPids = [];
  const removedDirs = [];
  let mktempSeq = 0;
  const sessionDirFor = (n) => `/tmp/herdr-liveness-test/cache/echo-files/native-session-liv${n}`;
  const stateJsonReply = JSON.stringify({ pid: 9999, hostPid: 0, run: "run-0" });
  const liveNoHandshake = await loadNativeDock({
    appHome: "/tmp/herdr-liveness-test",
    files: {
      [`${sessionDirFor(1)}/pid`]: "9999\n",
      [`${sessionDirFor(1)}/state.json`]: stateJsonReply,
      [`${sessionDirFor(2)}/pid`]: "9998\n",
      [`${sessionDirFor(2)}/state.json`]: stateJsonReply,
    },
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.pdf", kind: "pdf", filePath: "/repo/a.pdf", size: { width: 800, height: 700 } },
      },
    },
    onExec: async (bin, args) => {
      if (bin === "/usr/bin/mktemp") {
        mktempSeq += 1;
        return { code: 0, stdout: `${sessionDirFor(mktempSeq)}\n`, stderr: "" };
      }
      if (bin === "/bin/test") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/kill" && args[0] === "-0") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/kill" && args[0] === "-TERM") { killedPids.push(args[1]); return { code: 0, stdout: "", stderr: "" }; }
      if (bin === "/bin/rm" && args[0] === "-rf") { removedDirs.push(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const liveCtrl = new liveNoHandshake.mod.NativePreviewHostController();
  liveCtrl.ensureBuilt = async () => "/tmp/herdr-liveness-test/cache/echo-files/HerdrPreviewHost.app";
  const slots = liveCtrl.collectSlots();
  await liveCtrl.publish({ slots, tabCapture: false }, "p1");
  assert.equal(liveCtrl.dir, sessionDirFor(1), "N8: launch 1 allocates first session directory");
  liveCtrl.readHostState();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(liveCtrl.awaitingReady, true, "1.6: state.json with hostPid=0 does not satisfy readiness");
  // Heartbeat at 4s sees live PID -> keeps awaitingReady=true
  liveCtrl.checkAt = 0;
  liveCtrl.launchedAt = Date.now() - 4000;
  await liveCtrl.publish({ slots, tabCapture: false }, "p2");
  assert.equal(liveCtrl.awaitingReady, true, "1.6: live PID at 4s does not clear awaitingReady");
  // Past 6s deadline -> retires old session dir without SIGTERM, increments failure #1, retries in fresh dir #2
  liveCtrl.checkAt = 0;
  liveCtrl.launchedAt = Date.now() - 7000;
  await liveCtrl.publish({ slots, tabCapture: false }, "p3");
  assert.equal(liveCtrl.launchFailureCount, 1, "1.6: expired unready launch increments failure counter");
  assert.deepEqual(killedPids, [], "N8: timeout never sends SIGTERM to an unverified PID from pid file");
  assert.equal(removedDirs.includes(sessionDirFor(1)), true, "N8: timeout removes retired session directory");
  assert.equal(liveCtrl.dir, sessionDirFor(2), "N8: retry allocates a brand-new session directory");
  // Second expired unready launch -> retires dir #2 without SIGTERM and disables native mode
  liveCtrl.checkAt = 0;
  liveCtrl.launchedAt = Date.now() - 7000;
  await liveCtrl.publish({ slots, tabCapture: false }, "p4");
  assert.equal(liveCtrl.buildUnavailable, true, "1.6: second unready timeout disables native mode");
  assert.equal(liveNoHandshake.store.get(liveNoHandshake.mod.NATIVE_PREVIEW_KEY), false);
  assert.deepEqual(killedPids, [], "N8: second timeout also never sends SIGTERM to an unverified PID");
  assert.equal(removedDirs.includes(sessionDirFor(2)), true, "N8: second timeout removes retired retry directory");

  // 1.6 early handshake race: confirmed-parent state.json arrives while the launcher is still resolving
  let resolveLaunch;
  let earlyLaunchCalls = 0;
  const earlyDir = "/tmp/herdr-early-test/cache/echo-files/native-session-early1";
  const earlyFiles = {
    [`${earlyDir}/pid`]: "4242\n",
  };
  const earlyDock = await loadNativeDock({
    appHome: "/tmp/herdr-early-test",
    files: earlyFiles,
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: { id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.pdf", kind: "pdf", filePath: "/repo/a.pdf", size: { width: 800, height: 700 } },
      },
    },
    onExec: async (bin, args) => {
      if (bin === "/usr/bin/mktemp") return { code: 0, stdout: `${earlyDir}\n`, stderr: "" };
      if (bin === "/bin/test") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/kill" && args[0] === "-0") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/sh" && args[2] === "herdr-preview-launch") {
        earlyLaunchCalls += 1;
        return new Promise((r) => { resolveLaunch = r; });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    onReadTextFile: async (p) => {
      if (Object.prototype.hasOwnProperty.call(earlyFiles, p)) return earlyFiles[p];
      throw new Error(`ENOENT: ${p}`);
    },
  });
  const earlyCtrl = new earlyDock.mod.NativePreviewHostController();
  earlyCtrl.ensureBuilt = async () => "/tmp/herdr-early-test/cache/echo-files/HerdrPreviewHost.app";
  const earlySlots = earlyCtrl.collectSlots();
  const launchPromise = earlyCtrl.publish({ slots: earlySlots, tabCapture: false }, "early-1");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(earlyLaunchCalls, 1, "1.6 early: launch is in flight");
  // Helper finishes parent handshake BEFORE the launcher exits
  earlyFiles[`${earlyDir}/state.json`] = JSON.stringify({ pid: 4242, hostPid: 1111, run: "run-early", slots: {} });
  earlyCtrl.readHostState();
  await new Promise((r) => setTimeout(r, 15));
  resolveLaunch({ code: 0, stdout: "", stderr: "" });
  await launchPromise;
  assert.equal(earlyCtrl.started, true, "1.6 early: controller marked started");
  assert.equal(earlyCtrl.awaitingReady, false, "1.6 early: early confirmed-parent handshake preserved after launch returns");
  assert.equal(earlyCtrl.launchFailureCount, 0);
  // Advance past 6s deadline -> must NOT false-timeout or relaunch
  earlyCtrl.checkAt = 0;
  earlyCtrl.launchedAt = Date.now() - 8000;
  await earlyCtrl.publish({ slots: earlySlots, tabCapture: false }, "early-2");
  assert.equal(earlyLaunchCalls, 1, "1.6 early: no spurious relaunch after 6s");
  assert.equal(earlyCtrl.buildUnavailable, false);

  // 1.6 late reply race + generation-scoped state read token:
  // Even while session 1's state.json read is STILL pending/unsettled, session 2 polls dir2/state.json immediately
  // and accepts its healthy replacement handshake BEFORE session 1's read ever resolves; releasing session 1 late
  // does not overwrite session 2's state or prune commands.
  let lateMkSeq = 0;
  const lateDirFor = (n) => `/tmp/herdr-late-test/cache/echo-files/native-session-late${n}`;
  let resolveStaleState;
  let dir2ReadyPayload = null;
  let dir2StateReads = 0;
  const lateDock = await loadNativeDock({
    appHome: "/tmp/herdr-late-test",
    sharedInit: {
      layout: "echo",
      "echo-files.native-preview": true,
      "echo-files.dock-slots": {
        v1: {
          id: "v1", pane: "p1", tab: "t1", space: "s1", label: "a.pdf", kind: "pdf", filePath: "/repo/a.pdf",
          size: { width: 800, height: 700 },
          commands: [{ seq: 5, name: "pdf.nextPage" }],
        },
      },
    },
    onExec: async (bin, args) => {
      if (bin === "/usr/bin/mktemp") {
        lateMkSeq += 1;
        return { code: 0, stdout: `${lateDirFor(lateMkSeq)}\n`, stderr: "" };
      }
      if (bin === "/bin/test") return { code: 0, stdout: "", stderr: "" };
      if (bin === "/bin/kill" && args[0] === "-0") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    onReadTextFile: async (p) => {
      if (p === `${lateDirFor(1)}/pid`) return "7777\n";
      if (p === `${lateDirFor(2)}/pid`) return "8888\n";
      if (p === `${lateDirFor(1)}/state.json`) {
        return new Promise((r) => { resolveStaleState = r; });
      }
      if (p === `${lateDirFor(2)}/state.json`) {
        dir2StateReads += 1;
        if (dir2ReadyPayload) return dir2ReadyPayload;
      }
      throw new Error(`ENOENT: ${p}`);
    },
  });
  const lateCtrl = new lateDock.mod.NativePreviewHostController();
  lateCtrl.ensureBuilt = async () => "/tmp/herdr-late-test/cache/echo-files/HerdrPreviewHost.app";
  const lateSlots = lateCtrl.collectSlots();
  await lateCtrl.publish({ slots: lateSlots, tabCapture: false }, "late-1");
  // Start reading launch 1's state.json and keep it HELD unsettled
  lateCtrl.readHostState();
  // Launch 1 times out -> retires dir1 and launches fresh dir2
  lateCtrl.checkAt = 0;
  lateCtrl.launchedAt = Date.now() - 7000;
  await lateCtrl.publish({ slots: lateSlots, tabCapture: false }, "late-2");
  assert.equal(lateCtrl.dir, lateDirFor(2), "1.6 late: retried in fresh dir2");
  assert.equal(lateCtrl.launchFailureCount, 1);
  assert.equal(lateCtrl.awaitingReady, true);
  // While dir1's read is STILL unresolved, session 2 becomes ready and MUST be polled immediately
  dir2ReadyPayload = JSON.stringify({ pid: 8888, hostPid: 1111, run: "run-new", docs: {} });
  lateCtrl.readHostState();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(dir2StateReads >= 1, "1.6: stale dir1 in-flight read did NOT block polling dir2/state.json");
  assert.equal(lateCtrl.awaitingReady, false, "1.6: replacement session 2 accepted ready BEFORE dir1 read resolved");
  assert.equal(lateCtrl.launchFailureCount, 0, "1.6: healthy replacement reset failure counter");
  assert.equal(lateDock.store.get(lateDock.mod.DOCK_STATE_KEY)?.run, "run-new");
  // Advance past second deadline -> healthy replacement must stay alive without falling back
  lateCtrl.checkAt = 0;
  lateCtrl.launchedAt = Date.now() - 8000;
  await lateCtrl.publish({ slots: lateSlots, tabCapture: false }, "late-3");
  assert.equal(lateCtrl.buildUnavailable, false, "1.6: healthy replacement stays enabled past deadline");
  assert.equal(lateDock.store.get(lateDock.mod.NATIVE_PREVIEW_KEY), true);
  // Now release the old dir1 state.json read with confirmed parent + ackSeq=5 -> must be discarded completely
  resolveStaleState(JSON.stringify({ pid: 7777, hostPid: 1111, run: "run-old", ackSeq: { v1: 5 } }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(lateDock.store.get(lateDock.mod.DOCK_STATE_KEY)?.run, "run-new", "1.6 late: stale dir1 reply does NOT overwrite session 2 DOCK_STATE_KEY");
  assert.equal(lateDock.store.get(lateDock.mod.DOCK_SLOTS_KEY).v1.commands.length, 1, "1.6 late: stale dir1 reply does NOT prune session 2 commands");

  // WebKit runtime VM probes (2.13, 2.17, N5, N6, N7)
  const webDir = path.join(MOD_ROOT, "native/HerdrPreviewHost/web");
  const previewSrc = fs.readFileSync(path.join(webDir, "preview.js"), "utf8");
  const nbSrc = fs.readFileSync(path.join(webDir, "notebook-code.js"), "utf8");
  const dataSrc = fs.readFileSync(path.join(webDir, "data-views.js"), "utf8");

  const posted = [];
  const winListeners = new Map();
  const bodyListeners = new Map();
  const appEl = { innerHTML: "", appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; } };
  const stubEls = new Map();
  const treeBodyListeners = new Map();
  const makeStubEl = (id) => {
    if (stubEls.has(id)) return stubEls.get(id);
    const el = {
      id,
      style: {},
      innerHTML: "",
      textContent: "",
      scrollTop: 0,
      scrollLeft: 0,
      clientHeight: 600,
      clientWidth: 800,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => true },
      addEventListener(type, fn) {
        if (id === "grid-body") {
          const list = bodyListeners.get(type) || [];
          list.push(fn);
          bodyListeners.set(type, list);
        } else if (id === "tree-body") {
          const list = treeBodyListeners.get(type) || [];
          list.push(fn);
          treeBodyListeners.set(type, list);
        }
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    stubEls.set(id, el);
    return el;
  };
  let stubSelText = "";
  const bodyCls = new Set(["dark"]);
  const stubWindow = {
    scrollY: 0,
    scrollTo() {},
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      winListeners.set(type, list.filter((x) => x !== fn));
    },
    getSelection() { return { isCollapsed: !stubSelText, toString: () => stubSelText, removeAllRanges() { stubSelText = ""; } }; },
    webkit: { messageHandlers: { herdr: { postMessage: (m) => posted.push(m) } } },
    __herdrYamlToml: await import(path.join(MOD_ROOT, "yaml-toml.js")),
  };
  const stubDoc = {
    documentElement: { style: { setProperty() {} }, classList: { remove() {}, toggle() {} } },
    body: { classList: { toggle(c, v) { if (v) bodyCls.add(c); else bodyCls.delete(c); }, add(c) { bodyCls.add(c); }, remove(c) { bodyCls.delete(c); }, contains(c) { return bodyCls.has(c); } } },
    getElementById: (id) => (id === "app" ? appEl : makeStubEl(id)),
    addEventListener() {},
    hasFocus: () => true,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), className: "", innerHTML: "", style: {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [], addEventListener() {} }),
    querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    window: stubWindow,
    document: stubDoc,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, CDATA_SECTION_NODE: 4 },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(previewSrc, ctx);
  vm.runInContext(nbSrc, ctx);
  vm.runInContext(dataSrc, ctx);

  // 2.13: Multi-row drag on A.csv does NOT carry over to B.csv or survive sorting
  bodyListeners.clear();
  stubWindow.__herdrRender({ kind: "table", filePath: "/repo/a.csv", logicalId: "local:/repo/a.csv", text: "k,v\nA,1\nB,2\n" });
  const rowEl = (pos) => ({ closest: () => ({ getAttribute: () => String(pos) }) });
  for (const fn of bodyListeners.get("mousedown") || []) fn({ button: 0, target: rowEl(0), clientY: 35 });
  for (const fn of winListeners.get("mousemove") || []) fn({ target: rowEl(1), clientY: 65 });
  for (const fn of winListeners.get("mouseup") || []) fn({});
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.find((m) => m.type === "copy")?.text, "A\t1\nB\t2", "2.13: collapsed virtual drag copies A's dragged rows");
  // Switch to B.csv -> drag endpoints must be cleared
  stubWindow.__herdrRender({ kind: "table", filePath: "/repo/b.csv", logicalId: "local:/repo/b.csv", text: "k,v\nX,99\nY,88\n" });
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.some((m) => m.type === "copy"), false, "2.13: drag selection from A.csv does not leak into B.csv");
  // Re-drag on B.csv then sort -> drag selection must be cleared
  for (const fn of bodyListeners.get("mousedown") || []) fn({ button: 0, target: rowEl(0), clientY: 35 });
  for (const fn of winListeners.get("mousemove") || []) fn({ target: rowEl(1), clientY: 65 });
  for (const fn of winListeners.get("mouseup") || []) fn({});
  stubWindow.__herdrCommand("table.sortCol", 1);
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.some((m) => m.type === "copy"), false, "2.13: sorting clears stale drag row indices");

  // 2.17: Escaped user key matching old sentinel name produces valid JSON retaining both fields
  posted.length = 0;
  stubWindow.__herdrRender({
    kind: "tree",
    filePath: "/repo/esc.json",
    logicalId: "local:/repo/esc.json",
    text: '{"wide":9007199254740993,"obj":{"\\u005f_hn0__":"hello"}}',
  });
  stubWindow.__herdrCommand("tree.copyValue");
  const escCopied = posted.find((m) => m.type === "copy")?.text ?? "";
  assert.match(escCopied, /"wide": 9007199254740993/, "2.17: retains wide integer");
  const parsedEsc = JSON.parse(escCopied);
  assert.equal(parsedEsc.obj.__hn0__, "hello", "2.17: escaped user key __hn0__ stays a valid string property");

  // N7: Wide scalar array (250,001 zeros) triggers node cap refusal + visible inline notice + docState.copyRefused
  // for BOTH toolbar Copy Value and keyboard __herdrVirtualCopy(), and clears on a subsequent valid copy.
  posted.length = 0;
  const wideZeros = "[" + "0,".repeat(250000) + "0]";
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/wide.json", logicalId: "local:/repo/wide.json", text: wideZeros });
  const noticeEl = makeStubEl("tree-copy-notice");
  noticeEl.textContent = "";
  noticeEl.style.display = "none";
  posted.length = 0;
  stubWindow.__herdrCommand("tree.copyValue");
  assert.equal(posted.some((m) => m.type === "copy"), false, "N7: wide 250,001-scalar array refuses Copy Value");
  assert.equal(posted.some((m) => m.type === "copyRefused"), true, "N7: surfaces explicit copyRefused event");
  const refusedDoc1 = posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1);
  assert.match(refusedDoc1?.copyRefused ?? "", /250,000 nodes/, "N7: docState exposes copyRefused reason");
  assert.match(noticeEl.textContent, /Copy declined:.*Clipboard unchanged\./, "N7: renders visible inline notice");
  assert.equal(noticeEl.style.display, "block", "N7: inline notice is visible");
  // Keyboard virtual copy on same wide root also refuses with visible notice
  noticeEl.textContent = "";
  noticeEl.style.display = "none";
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.some((m) => m.type === "copy"), false, "N7: keyboard Cmd+C also refuses wide array");
  assert.equal(posted.some((m) => m.type === "copyRefused"), true, "N7: keyboard Cmd+C posts copyRefused");
  assert.match(noticeEl.textContent, /Copy declined:.*Clipboard unchanged\./, "N7: keyboard Cmd+C displays visible notice");
  assert.equal(noticeEl.style.display, "block");
  // Selecting a small child node and pressing Cmd+C clears notice + docState.copyRefused and copies cleanly
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/small.json", logicalId: "local:/repo/small.json", text: '{"ok":42}' });
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.some((m) => m.type === "copy"), true, "N7: valid copy succeeds after refusal");
  // Verify every successful tree copy path clears active refusal notice AND docState.copyRefused:
  // (a) Copy Path
  treeBodyListeners.clear();
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/wide.json", logicalId: "local:/repo/wide.json", text: wideZeros });
  stubWindow.__herdrCommand("tree.copyValue");
  assert.equal(noticeEl.style.display, "block");
  posted.length = 0;
  stubWindow.__herdrCommand("tree.copyPath");
  assert.equal(posted.find((m) => m.type === "copy")?.text, "$", "N7: Copy Path posts root path");
  assert.equal(noticeEl.style.display, "none", "N7: Copy Path hides inline refusal notice");
  assert.equal(noticeEl.textContent, "", "N7: Copy Path clears inline notice text");
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1)?.copyRefused ?? "", "", "N7: Copy Path clears docState.copyRefused");
  // (b) Selected text keyboard copy
  stubWindow.__herdrCommand("tree.copyValue");
  assert.equal(noticeEl.style.display, "block");
  posted.length = 0;
  stubSelText = "selected-tree-text";
  stubWindow.__herdrVirtualCopy();
  stubSelText = "";
  assert.equal(posted.find((m) => m.type === "copy")?.text, "selected-tree-text", "N7: selected-text copy posts selection");
  assert.equal(noticeEl.style.display, "none", "N7: selected-text copy hides inline refusal notice");
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1)?.copyRefused ?? "", "", "N7: selected-text copy clears docState.copyRefused");
  // (c) Multi-row drag copy on tree
  stubWindow.__herdrCommand("tree.copyValue");
  assert.equal(noticeEl.style.display, "block");
  const treeRowEl = (pos) => ({ closest: () => ({ getAttribute: () => String(pos) }) });
  for (const fn of treeBodyListeners.get("mousedown") || []) fn({ button: 0, target: treeRowEl(0), clientY: 30 });
  for (const fn of winListeners.get("mousemove") || []) fn({ target: treeRowEl(1), clientY: 56 });
  for (const fn of winListeners.get("mouseup") || []) fn({});
  posted.length = 0;
  stubWindow.__herdrVirtualCopy();
  assert.equal(posted.some((m) => m.type === "copy"), true, "N7: multi-row drag copy posts tree lines");
  assert.equal(noticeEl.style.display, "none", "N7: multi-row drag copy hides inline refusal notice");
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1)?.copyRefused ?? "", "", "N7: multi-row drag copy clears docState.copyRefused");
  // (d) File switch clears state
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/tiny.json", logicalId: "local:/repo/tiny.json", text: "[1]" });
  const tinyState = posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1);
  assert.equal(tinyState?.copyRefused ?? "", "", "N7: switching files clears docState.copyRefused");

  // N5: Folding a 4-line JS function does NOT trigger truncation notice on Fold All or Unfold All
  posted.length = 0;
  appEl.innerHTML = "";
  stubWindow.__herdrRender({
    kind: "code",
    filePath: "/repo/small.js",
    logicalId: "local:/repo/small.js",
    text: "function ok() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}",
  });
  posted.length = 0;
  stubWindow.__herdrCommand("code.foldAll");
  const foldedState = posted.find((m) => m.type === "docState" && m.kind === "code");
  assert.equal(foldedState?.truncated, false, "N5: Fold All does not set truncated=true");
  assert.equal(appEl.innerHTML.includes("Showing first"), false, "N5: Fold All shows no truncation banner");
  posted.length = 0;
  stubWindow.__herdrCommand("code.unfoldAll");
  const unfoldedState = posted.find((m) => m.type === "docState" && m.kind === "code");
  assert.equal(unfoldedState?.truncated, false, "N5: Unfold All keeps truncated=false");
  assert.equal(appEl.innerHTML.includes("Showing first"), false, "N5: Unfold All shows no truncation banner");

  // N6: Visiting 32 distinct code files does NOT retain old files' Git hunks when revisiting file 0
  for (let i = 0; i < 32; i++) {
    stubWindow.__herdrRender({ kind: "code", filePath: `/repo/f${i}.js`, logicalId: `local:/repo/f${i}.js`, text: `const x = ${i};` });
    stubWindow.__herdrCodeHunks([{ line: 1, count: 1, kind: "modified", oldStart: 1, old: [`old_${i}`] }]);
  }
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/f0.js", logicalId: "local:/repo/f0.js", text: "const x = 0;" });
  const revisitState = posted.find((m) => m.type === "docState" && m.kind === "code");
  assert.equal(revisitState?.hunkCount, 0, "N6: obsolete Git diff from earlier file was evicted on switch");

  // 2.9 & 2.33: Verify GPUI cross-file anchor resolves against previewParts() text chunks,
  // publishHead() ignores claimed fallbackDockPane, and engine switch invalidates delayed callbacks.
  const viewerSrc = fs.readFileSync(path.join(MOD_ROOT, "views/viewer.js"), "utf8");
  assert.match(viewerSrc, /this\.previewParts\?\.\(\)/, "2.9: GPUI anchor resolves against previewParts()");
  assert.match(viewerSrc, /claimedDockPanes\(/, "2.9: publishHead reuses claimed-pane ownership check");
  assert.match(viewerSrc, /this\.activeNativeKind\(\) === nativeKind/, "2.33: slot callback verifies active native engine");
});

test("Red-team & deep QA WebKit/controller regressions (SEC-1, SEC-8, SEC-12, SEC-14, SEC-15, SEC-16, QA-1, QA-6..11, QA-13..15, QA-17, QA-18, QA-20)", async () => {
  const webDir = path.join(MOD_ROOT, "native/HerdrPreviewHost/web");
  const previewSrc = fs.readFileSync(path.join(webDir, "preview.js"), "utf8");
  const nbSrc = fs.readFileSync(path.join(webDir, "notebook-code.js"), "utf8");
  const dataSrc = fs.readFileSync(path.join(webDir, "data-views.js"), "utf8");

  const posted = [];
  const winListeners = new Map();
  const elListeners = new Map();
  const stubEls = new Map();
  let scrolledAnchorId = null;
  const appEl = {
    innerHTML: "",
    appendChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const makeStubEl = (id) => {
    if (stubEls.has(id)) return stubEls.get(id);
    const el = {
      id,
      style: {},
      innerHTML: "",
      textContent: "",
      scrollTop: 0,
      scrollLeft: 0,
      clientHeight: 600,
      clientWidth: 800,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener(type, fn) {
        const key = `${id}:${type}`;
        const list = elListeners.get(key) || [];
        list.push(fn);
        elListeners.set(key, list);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      getBoundingClientRect: () => ({ top: 0 }),
      scrollIntoView() { scrolledAnchorId = id; },
    };
    stubEls.set(id, el);
    return el;
  };
  const anchorIds = new Set();
  const bodyCls = new Set(["dark"]);
  const stubWindow = {
    scrollY: 0,
    scrollTo() {},
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      winListeners.set(type, list.filter((x) => x !== fn));
    },
    getSelection() { return { isCollapsed: true, toString: () => "", removeAllRanges() {} }; },
    webkit: { messageHandlers: { herdr: { postMessage: (m) => posted.push(m) } } },
    __herdrYamlToml: await import(path.join(MOD_ROOT, "yaml-toml.js")),
  };
  const stubDoc = {
    documentElement: { style: { setProperty() {} }, classList: { remove() {}, toggle() {} } },
    body: { classList: { toggle(c, v) { if (v) bodyCls.add(c); else bodyCls.delete(c); }, add(c) { bodyCls.add(c); }, remove(c) { bodyCls.delete(c); }, contains(c) { return bodyCls.has(c); } } },
    getElementById: (id) => {
      if (id === "app") return appEl;
      if (anchorIds.has(id)) return { id, scrollIntoView() { scrolledAnchorId = id; } };
      if (/^(?:grid|tree|arc|nb|lightbox|code|img)-|^lightbox$/.test(id)) return makeStubEl(id);
      return null;
    },
    addEventListener() {},
    hasFocus: () => true,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), className: "", innerHTML: "", style: {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [], addEventListener() {} }),
    querySelectorAll: () => [],
  };
  const ctx = vm.createContext({
    window: stubWindow,
    document: stubDoc,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, CDATA_SECTION_NODE: 4 },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(previewSrc, ctx);
  vm.runInContext(nbSrc, ctx);
  vm.runInContext(dataSrc, ctx);

  // SEC-1: Autolink + placeholder & emphasis must NOT break out of href/data-external attributes
  const sec1Html = stubWindow.__herdrShared.renderMarkdownToHtml(
    "https://example.com/[click](#/style=position:fixed;inset:0;background:red/data-file=/etc/passwd/x)\n\nhttps://example.com/__foo__bar",
    { baseDir: "/repo", logicalBaseDir: "/repo", docVersion: "1" },
  );
  assert.doesNotMatch(sec1Html, /href="[^"]*<a\b/, "SEC-1: autolink does not swallow stashed link placeholder into href");
  assert.doesNotMatch(sec1Html, /href="[^"]*<strong>/, "SEC-1: emphasis does not inject tags inside autolink href");
  assert.match(sec1Html, /href="https:\/\/example\.com\/__foo__bar"/, "SEC-1: underscored URL preserved intact");

  // SEC-14: MATH_SYMS does not resolve Object.prototype keys
  const mathProto = stubWindow.__herdrShared.renderMarkdownToHtml("$\\constructor$ $\\toString$ $\\hasOwnProperty$", { baseDir: "/repo", docVersion: "1" });
  assert.doesNotMatch(mathProto, /native code|function Object/, "SEC-14: MATH_SYMS ignores prototype properties");

  // SEC-12: Deep math, O(N) highlightCode, lone surrogates, and ReDoS rejection
  assert.doesNotThrow(() => {
    stubWindow.__herdrShared.renderMarkdownToHtml("$" + "^{".repeat(4000) + "x" + "}".repeat(4000) + "$", { baseDir: "/repo", docVersion: "1" });
  }, "SEC-12: deep LaTeX nesting does not overflow stack");
  const tHi = Date.now();
  stubWindow.__herdrShared.highlightCode("/* ".repeat(40000), "js");
  assert.ok(Date.now() - tHi < 500, "SEC-12: unclosed /* highlightCode runs in linear O(N) time");
  assert.doesNotThrow(() => {
    stubWindow.__herdrShared.renderMarkdownToHtml("```js\n\uD800\n```", { baseDir: "/repo", docVersion: "1" });
  }, "SEC-12: lone surrogate in fenced code does not throw URIError");
  const redosRes = stubWindow.__herdrShared.compileSafeFindRegex("(a+)+$", false, true);
  assert.equal(redosRes.invalidRegex, true, "SEC-12: nested-quantifier ReDoS pattern rejected safely");

  // SEC-8: Mermaid scopeSvgCss blocks string brace breakout, CSS escapes, image-set, and deep @media
  const scopeMatch = previewSrc.match(/const MAX_CSS_NEST_DEPTH =[\s\S]*?return out;\s*\};/);
  assert.ok(scopeMatch, "SEC-8: scopeSvgCss extracted");
  const scopeFn = vm.runInNewContext(`(() => { ${scopeMatch[0]}; return scopeSvgCss; })()`);
  const cssBreakout = scopeFn('rect { content: "}"; } body { display: none; }', "sc");
  assert.doesNotMatch(cssBreakout, /(?:^|\n|\s)body\s*\{/, "SEC-8: string brace cannot leak unscoped body rule");
  const cssEsc = scopeFn("rect { fill: u\\72 l(https://evil.example/x.png); background: image-set('https://evil.example/y.png' 1x); }", "sc");
  assert.doesNotMatch(cssEsc, /evil\.example/, "SEC-8: CSS escape u\\72 l() and image-set() neutralized");
  assert.doesNotThrow(() => scopeFn("@media screen { ".repeat(3000) + "rect{}" + "}".repeat(3000), "sc"), "SEC-8: nested @media depth capped");

  // QA-8: Unicode slugify & percent-decoded fragment anchors
  const cafeHtml = stubWindow.__herdrShared.renderMarkdownToHtml("# café\n\n# café\n", { baseDir: "/repo", docVersion: "1" });
  assert.match(cafeHtml, /id="café"/, "QA-8: preserves Unicode heading slug");
  assert.match(cafeHtml, /id="café-1"/, "QA-8: preserves duplicate Unicode heading slug");
  anchorIds.clear();
  anchorIds.add("café");
  anchorIds.add("café-1");
  stubWindow.__herdrRender({ kind: "markdown", filePath: "/repo/u.md", logicalId: "local:/repo/u.md", text: "# café\n\n# café\n" });
  scrolledAnchorId = null;
  stubWindow.__herdrCommand("web.scrollAnchor", "caf%C3%A9");
  assert.equal(scrolledAnchorId, "café", "QA-8: percent-encoded #caf%C3%A9 scrolls to id='café'");
  scrolledAnchorId = null;
  stubWindow.__herdrCommand("web.scrollAnchor", "caf%C3%A9%2D1");
  assert.equal(scrolledAnchorId, "café-1", "QA-8: percent-encoded duplicate #caf%C3%A9%2D1 scrolls to id='café-1'");

  // QA-9: Case-insensitive literal Find handles Turkish İ expansion without offset drift
  const reI = stubWindow.__herdrShared.compileSafeFindRegex("x", false, false).regex;
  const sampleI = "İx Alpha alpha";
  const matchI = reI.exec(sampleI);
  assert.equal(matchI?.index, 1, "QA-9: literal case-insensitive Find matches exact UTF-16 offset after İ");
  assert.equal(sampleI.slice(matchI.index, matchI.index + matchI[0].length), "x");

  // QA-10: Structurally invalid .ipynb fails with explicit error instead of blank ready=true
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/bad.ipynb", logicalId: "local:/repo/bad.ipynb", text: '{"nbformat":4}' });
  const badNb = posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1);
  assert.equal(badNb?.ready, false, "QA-10: notebook without cells array reports ready=false");
  assert.match(badNb?.error ?? "", /cells/i);
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/bad2.ipynb", logicalId: "local:/repo/bad2.ipynb", text: '{"nbformat":4,"cells":[{"cell_type":"code","source":123}]}' });
  const badNb2 = posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1);
  assert.equal(badNb2?.ready, false, "QA-10: numeric cell source rejected");
  // Valid empty cells array + lone surrogate in code cell source succeed
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/empty.ipynb", logicalId: "local:/repo/empty.ipynb", text: '{"nbformat":4,"cells":[]}' });
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1)?.ready, true, "QA-10: empty cells array still valid");
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/surr.ipynb", logicalId: "local:/repo/surr.ipynb", text: '{"nbformat":4,"cells":[{"cell_type":"code","source":"\\uD800"}]}' });
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1)?.ready, true, "SEC-12: lone surrogate in notebook cell renders without crash");

  // QA-14 & SEC-12: Template literal '{' does not fold unrelated code; 14,000 unclosed '{' completes in linear O(N) time
  const tplCode = "const data = `\ntext {\nx\ny\nz\n`;\nnext();\n";
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/tpl.js", logicalId: "local:/repo/tpl.js", text: tplCode });
  assert.doesNotMatch(appEl.innerHTML, /data-fold-line="2"/, "QA-14: brace inside multiline template literal offers no fold");
  const tFold = Date.now();
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/unclosed.js", logicalId: "local:/repo/unclosed.js", text: "{\n".repeat(14000) });
  assert.ok(Date.now() - tFold < 600, "SEC-12: 14,000 unclosed '{' finishes in linear O(N) time");

  // QA-6, QA-15, QA-18: Strict weak ordering on mixed numeric/text sort (all 6 permutations + huge/high-precision numbers), lossless quoted TSV, and zero-width Find consistency
  const permutations = [
    ["-10", "-2", "-2x"],
    ["-10", "-2x", "-2"],
    ["-2", "-10", "-2x"],
    ["-2", "-2x", "-10"],
    ["-2x", "-10", "-2"],
    ["-2x", "-2", "-10"],
  ];
  for (let pi = 0; pi < permutations.length; pi++) {
    const perm = permutations[pi];
    stubWindow.__herdrRender({ kind: "table", filePath: `/repo/sort-${pi}.csv`, logicalId: `local:/repo/sort-${pi}.csv`, text: "v\n" + perm.join("\n") + "\n" });
    stubWindow.__herdrCommand("table.sortCol", 0);
    posted.length = 0;
    stubWindow.__herdrCommand("table.copyTsv");
    assert.equal(posted.find((m) => m.type === "copy")?.text, "v\n-10\n-2\n-2x", `QA-6: consistent strict weak order for ${JSON.stringify(perm)}`);
  }
  stubWindow.__herdrRender({
    kind: "table",
    filePath: "/repo/sort-big.csv",
    logicalId: "local:/repo/sort-big.csv",
    text: "v\n1e500\n9007199254740993\n9007199254740992\n9007199254740992.5\n-1e500\ntext\n",
  });
  stubWindow.__herdrCommand("table.sortCol", 0);
  posted.length = 0;
  stubWindow.__herdrCommand("table.copyTsv");
  assert.equal(
    posted.find((m) => m.type === "copy")?.text,
    "v\n-1e500\n9007199254740992\n9007199254740992.5\n9007199254740993\n1e500\ntext",
    "QA-6: exact total preorder across BigInt-range integers, decimals, scientific notation, and text",
  );
  stubWindow.__herdrRender({ kind: "table", filePath: "/repo/ml.csv", logicalId: "local:/repo/ml.csv", text: 'v,n\n"a\nb","say ""hi"""\n' });
  posted.length = 0;
  stubWindow.__herdrCommand("table.copyTsv");
  assert.equal(posted.find((m) => m.type === "copy")?.text, 'v\tn\n"a\nb"\t"say ""hi"""', "QA-15: Copy TSV preserves multiline and quoted cells losslessly");
  const zwRes = stubWindow.__herdrFind("^", 0, true, { regex: true });
  assert.equal(zwRes.total, 0, "QA-18: zero-width regex '^' reports 0 matches in Table matching Markdown");
  const redosTableRes = stubWindow.__herdrFind("(a+)+$", 0, true, { regex: true });
  assert.equal(redosTableRes.invalidRegex, true, "SEC-12: ReDoS rejected in Table Find");

  // QA-11: Incomplete drag/resize window listeners are removed on document replacement and blur
  elListeners.clear();
  stubWindow.__herdrRender({ kind: "table", filePath: "/repo/d1.csv", logicalId: "local:/repo/d1.csv", text: "a,b\n1,2\n3,4\n" });
  const beforeMove = (winListeners.get("mousemove") || []).length;
  const beforeUp = (winListeners.get("mouseup") || []).length;
  for (const fn of elListeners.get("grid-body:mousedown") || []) {
    fn({ button: 0, target: { closest: () => ({ getAttribute: () => "0" }) }, clientY: 35 });
  }
  assert.equal((winListeners.get("mousemove") || []).length, beforeMove + 1);
  // Replace document without mouseup -> handlers MUST be cleaned up immediately
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/next.js", logicalId: "local:/repo/next.js", text: "const x = 1;" });
  assert.equal((winListeners.get("mousemove") || []).length, beforeMove, "QA-11: document replacement removes dangling mousemove listener");
  assert.equal((winListeners.get("mouseup") || []).length, beforeUp, "QA-11: document replacement removes dangling mouseup listener");

  // QA-20: Bare CR-only JSONL parses cleanly in WebKit tree
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/cr.jsonl", logicalId: "local:/repo/cr.jsonl", text: '{"x":1}\r{"x":2}\r' });
  const crState = posted.filter((m) => m.type === "docState" && m.kind === "tree").at(-1);
  assert.equal(crState?.ready, true, "QA-20: CR-only JSONL succeeds in WebKit tree");
  assert.equal(crState?.nodeCount, 5, "QA-20: CR-only JSONL parsed both records");

  // QA-7, QA-13 & SEC-12: Archive Tree keeps duplicate members, Flat Find focuses ./lead, and 6000-deep path does not stack overflow
  stubWindow.__herdrRender({
    kind: "archive",
    filePath: "/repo/dup.zip",
    logicalId: "local:/repo/dup.zip",
    richData: {
      format: "ZIP",
      entryCount: 3,
      fileCount: 3,
      dirCount: 1,
      totalSize: 13,
      compressedSize: 10,
      entries: [
        { path: "folder/same", dir: false, size: 1, compressed: 1, modified: "" },
        { path: "folder/same", dir: false, size: 2, compressed: 2, modified: "" },
        { path: "./lead", dir: false, size: 10, compressed: 7, modified: "" },
      ],
    },
  });
  const arcBody = makeStubEl("arc-body");
  assert.equal((arcBody.innerHTML.match(/arc-name">same</g) || []).length, 2, "QA-7: Archive Tree preserves both duplicate folder/same entries");
  assert.match(arcBody.innerHTML, /\(2\)/, "QA-7: directory file count reflects both duplicate members");
  assert.match(arcBody.innerHTML, />3 B</, "QA-7: directory size sums both 1 B + 2 B duplicate members");
  stubWindow.__herdrCommand("archive.setView", "flat");
  const flatFind = stubWindow.__herdrFind("lead", 0, true, {});
  assert.equal(flatFind.total, 1, "QA-13: Flat Find counts ./lead");
  assert.match(arcBody.innerHTML, /tree-hit-active[\s\S]*?\.\/lead/, "QA-13: Flat Find highlights and focuses ./lead");
  assert.doesNotThrow(() => {
    stubWindow.__herdrRender({
      kind: "archive",
      filePath: "/repo/deep.zip",
      logicalId: "local:/repo/deep.zip",
      richData: {
        format: "ZIP",
        entryCount: 1,
        fileCount: 1,
        dirCount: 0,
        totalSize: 1,
        compressedSize: 1,
        entries: [{ path: "a/".repeat(6000) + "leaf.txt", dir: false, size: 1, compressed: 1, modified: "" }],
      },
    });
  }, "SEC-12: 6,000-deep archive path does not overflow call stack");

  // QA-1: an unavailable stage is invalid until Retry publishes a new private revision.
  const rmPaths = [];
  const stageMod = await (async () => {
    const store = new Map();
    const herdrStub = {
      appHome: () => "/tmp/herdr-qa1",
      exec: async (bin, args) => {
        if (bin === "/bin/mkdir" || bin === "/bin/chmod") return { code: 0, stdout: "", stderr: "" };
        if (bin === "/usr/bin/mktemp") return { code: 0, stdout: "/tmp/herdr-qa1/cache/echo-files/remote-stage-abc123\n", stderr: "" };
        if (bin === "/bin/rm") { rmPaths.push(...args.slice(args.indexOf("--") + 1)); return { code: 0, stdout: "", stderr: "" }; }
        if (bin === "sh" && args[1]?.includes("__MISSING__")) {
          if (store.get("missing")) return { code: 2, stdout: "__MISSING__\n", stderr: "" };
          return { code: 0, stdout: `5:1:${store.get("mtime")}\n`, stderr: "" };
        }
        if (bin === "sh") return { code: 0, stdout: `5\n${Buffer.from("hello").toString("base64")}`, stderr: "" };
        if (bin === "/usr/bin/python3") return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      writeTextFile: async () => {},
      readTextFile: async () => "",
      checking: () => false,
      layout: () => null,
      panes: () => [],
      settings: () => ({}),
      spaces: () => [],
      window: () => ({ platform: "macos", visible: true, active: true, fullscreen: false }),
      theme: () => ({}),
      shared: (k) => store.get(k),
      setShared: (k, v) => store.set(k, v),
    };
    const context = vm.createContext({ console, Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean, Promise, Error, RegExp, Buffer });
    const cache = new Map();
    cache.set("herdr", new vm.SyntheticModule(Object.keys(herdrStub), function () {
      for (const [k, v] of Object.entries(herdrStub)) this.setExport(k, v);
    }, { context }));
    cache.set("gpui-kit", new vm.SyntheticModule(
      ["Background", "PathBuilder", "View", "div", "image", "svg"],
      function () {
        this.setExport("Background", { solid: () => ({}), linear: () => ({}) });
        this.setExport("PathBuilder", { fill: () => ({}), stroke: () => ({}) });
        this.setExport("View", class View {});
        const el = () => ({});
        this.setExport("div", el);
        this.setExport("image", el);
        this.setExport("svg", el);
      },
      { context },
    ));
    const loadF = async (file) => {
      if (!cache.has(file)) cache.set(file, new vm.SourceTextModule(fs.readFileSync(file, "utf8"), { context, identifier: file }));
      const m = cache.get(file);
      if (m.status === "unlinked") await m.link((spec, ref) => cache.has(spec) ? cache.get(spec) : loadF(path.resolve(path.dirname(ref.identifier), spec)));
      if (m.status === "linked") await m.evaluate();
      return m;
    };
    const m = await loadF(path.join(MOD_ROOT, "remote-stage.js"));
    return { RemoteStageController: m.namespace.RemoteStageController, store };
  })();
  const stCtrl = new stageMod.RemoteStageController();
  stageMod.store.set("mtime", "100");
  const r1 = await stCtrl.sync({ path: "/srv/a.md", on: "box" }, "markdown");
  assert.ok(r1?.localPath, "QA-1: initial remote stage succeeded");
  stageMod.store.set("missing", true);
  const rMissing = await stCtrl.sync({ path: "/srv/a.md", on: "box" }, "markdown", { poll: true });
  assert.ok(rMissing?.error, "QA-1: missing poll reported error");
  assert.equal(rmPaths.includes(r1.localPath), false);
  assert.equal(stCtrl.fingerprint, null);
  stageMod.store.set("missing", false);
  const replacement = await stCtrl.sync({ path: "/srv/a.md", on: "box" }, "markdown");
  assert.notEqual(replacement.localPath, r1.localPath);
  stCtrl.retirePrevious();
  assert.equal(rmPaths.includes(r1.localPath), true);
  await stCtrl.close();

  // SEC-15 & SEC-16: Static verification of dash-safe path normalization, rm --, and 0700 cacheRoot
  const remoteSrc = fs.readFileSync(path.join(MOD_ROOT, "remote-stage.js"), "utf8");
  const probeSrc = fs.readFileSync(path.join(MOD_ROOT, "files/probe.js"), "utf8");
  const dockSrc = fs.readFileSync(path.join(MOD_ROOT, "native-dock.js"), "utf8");
  assert.match(remoteSrc, /case "\$P" in -\*\) P="\.\/\$P"/, "SEC-15: remote-stage normalizes dash-prefixed filenames");
  assert.match(probeSrc, /case "\$candidate" in -\*\) candidate="\.\/\$candidate"/, "SEC-15: probe.js normalizes dash-prefixed filenames");
  assert.match(dockSrc, /"-rf", "--", dir/, "SEC-15: native-dock passes -- to /bin/rm -rf");
  assert.match(dockSrc, /"-p", "-m", "700", cacheRoot/, "SEC-16: native-dock creates cacheRoot with mode 0700");

  // Re-verification round 2 regressions (R4, R6, R7, R10, SEC-8, SEC-12, SEC-13, NEW-2)
  // R4: JS regex literal /[{]/ and /[}]/ keep function fold on line 1
  stubWindow.__herdrRender({
    kind: "code", filePath: "/repo/re1.js", logicalId: "local:/repo/re1.js",
    text: "function f() {\n  const re = /[{]/;\n  a();\n  b();\n  c();\n}\nnext();\n",
  });
  assert.match(appEl.innerHTML, /data-fold-line="1"/, "R4: /[{]/ regex keeps function fold on line 1");
  assert.doesNotMatch(appEl.innerHTML, /data-fold-line="2"/, "R4: /[{]/ regex does not create spurious fold on line 2");
  stubWindow.__herdrRender({
    kind: "code", filePath: "/repo/re2.js", logicalId: "local:/repo/re2.js",
    text: "function f() {\n  const re = /[}]/;\n  a();\n  b();\n  c();\n}\nnext();\n",
  });
  assert.match(appEl.innerHTML, /data-fold-line="1"/, "R4: /[}]/ regex keeps function fold on line 1");

  // R6 & SEC-12: (ab|ac)+ succeeds (3 matches), all 7 ReDoS bypasses rejected with unsafeRegex=true, syntax error '[' has unsafeRegex=false
  const { compileSafeFindRegex, highlightCode } = stubWindow.__herdrShared;
  const fixedAlt = compileSafeFindRegex("(ab|ac)+", false, true);
  assert.equal(fixedAlt.invalidRegex, false, "R6: prefix-free fixed-width alternation (ab|ac)+ is allowed");
  assert.equal(("abc abc abc".match(fixedAlt.regex) || []).length, 3, "R6: (ab|ac)+ matches 3 times");
  const syntaxErr = compileSafeFindRegex("[", false, true);
  assert.equal(syntaxErr.invalidRegex, true);
  assert.equal(syntaxErr.unsafeRegex, false, "R6: syntax error distinguished from unsafe backtracking pattern");
  for (const risky of ["(a?a)+$", "(a|A)+$", "(a|\\x61)+$", "((a)b|ab)+$", "(?<x>a|aa)+$", ".*.*.*.*.*x", "a+a+a+a+a+b", "(?<g>a+)\\k<g>"]) {
    const r = compileSafeFindRegex(risky, false, true);
    assert.equal(r.invalidRegex, true, `SEC-12: risky regex ${risky} blocked`);
    assert.equal(r.unsafeRegex, true, `SEC-12: risky regex ${risky} flagged unsafeRegex`);
  }
  const tQuote = Date.now();
  highlightCode('"\\'.repeat(40000) + "x", "js");
  assert.ok(Date.now() - tQuote < 200, "SEC-12: highlightCode unclosed quote with backslash runs in linear O(N) time");

  // R7: Missing cell_type or missing source rejected in WebKit notebook parser; valid empty source accepted
  for (const bad of ['{"nbformat":4,"cells":[{}]}', '{"nbformat":4,"cells":[{"cell_type":"code"}]}']) {
    posted.length = 0;
    stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/missing.ipynb", logicalId: "local:/repo/missing.ipynb", text: bad });
    assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1)?.ready, false, `R7: rejects ${bad}`);
  }
  posted.length = 0;
  stubWindow.__herdrRender({ kind: "notebook", filePath: "/repo/empty-src.ipynb", logicalId: "local:/repo/empty-src.ipynb", text: '{"nbformat":4,"cells":[{"cell_type":"code","source":""}]}' });
  assert.equal(posted.filter((m) => m.type === "docState" && m.kind === "notebook").at(-1)?.ready, true, "R7: valid empty string source accepted");

  // R10: Literal heading suffix # café-1 never collides with duplicate # café
  const r10Html = stubWindow.__herdrShared.renderMarkdownToHtml("# café\n\n# café-1\n\n# café\n", { baseDir: "/repo", docVersion: "1" });
  assert.match(r10Html, /id="café"[\s\S]*id="café-1"[\s\S]*id="café-2"/, "R10: third duplicate café heading allocated café-2 without colliding with literal café-1");

  // NEW-2: Formatted Markdown link labels (code/math/image) render properly and href never contains \u0000 sentinels
  const new2Html = stubWindow.__herdrShared.renderMarkdownToHtml(
    "[`code`](https://example.com) [$x^2$](https://example.com) [![alt](a.png)](https://example.com) [click](https://e.com/`x`)",
    { baseDir: "/repo", logicalBaseDir: "/repo", docVersion: "1" },
  );
  assert.match(new2Html, /<a[^>]+href="https:\/\/example\.com"[^>]*><code class="inline-code">code<\/code><\/a>/, "NEW-2: code span inside link label preserved");
  assert.match(new2Html, /<a[^>]+href="https:\/\/example\.com"[^>]*><span class="math-inline">x<sup>2<\/sup><\/span><\/a>/, "NEW-2: math inside link label preserved");
  assert.match(new2Html, /<a[^>]+href="https:\/\/example\.com"[^>]*><img /, "NEW-2: image inside link label preserved");
  assert.equal(new2Html.includes("\u0000"), false, "NEW-2: zero raw NUL sentinels in rendered HTML");

  // SEC-8: All 5 CSS escape / quote / double-escape / @media header bypasses neutralized
  const cssBypasses = [
    `rect { content: "\\"} body { display: none; } a { x: \\""; }`,
    `rect { content: "\\22 } body { display: none; } a { x: \\22 "; }`,
    `rect { fill: u\\5c 72 l(herdr-preview://file/etc/a.png); }`,
    `rect { background: image\\5c 2d set('herdr-preview://file/etc/a.png' 1x); }`,
    `@media screen \\7d body \\7b display: none \\7d @media all { rect { fill: red; } }`,
  ];
  for (const rawCss of cssBypasses) {
    const scoped = scopeFn(rawCss, "sc");
    assert.doesNotMatch(scoped, /(?:^|\s)body\s*\{/, "SEC-8: no unscoped body rule emitted");
    assert.doesNotMatch(scoped, /herdr-preview:|image\\|u\\72/i, "SEC-8: no external URL or live escape emitted");
  }
  const validSvgCss = scopeFn('@media (prefers-color-scheme: dark) { .node rect { fill: #232326; filter: url(#shadow); font-family: "Inter", sans-serif; } }', "sc");
  assert.match(validSvgCss, /@media \(prefers-color-scheme: dark\)[\s\S]*#sc \.node rect[\s\S]*url\(#shadow\)/, "SEC-8: valid Mermaid SVG CSS and @media preserved");

  // SEC-13 residual: WebKit serializeTreeValue emits valid JSON (null for YAML .inf/-.inf/.nan)
  stubWindow.__herdrRender({
    kind: "tree", filePath: "/repo/nonfin.yaml", logicalId: "local:/repo/nonfin.yaml",
    text: "pos: .inf\nneg: -.inf\nnan: .nan\nok: 9007199254740993\n",
  });
  posted.length = 0;
  stubWindow.__herdrCommand("tree.copyValue");
  const yamlCopy = posted.find((m) => m.type === "copy")?.text || "";
  const parsedYamlCopy = JSON.parse(yamlCopy);
  assert.equal(parsedYamlCopy.pos, null, "SEC-13: WebKit YAML .inf serializes as JSON null");
  assert.equal(parsedYamlCopy.neg, null, "SEC-13: WebKit YAML -.inf serializes as JSON null");
  assert.equal(parsedYamlCopy.nan, null, "SEC-13: WebKit YAML .nan serializes as JSON null");
  assert.match(yamlCopy, /9007199254740993/, "SEC-13: lossless integer still preserved");

  // Round-3 regressions: F3, NEW-5, F6, SEC-8 comment-split, SEC-12 4 bypass classes, NEW-2 image alt, NEW-1 rememberDockSlot
  // F3 & NEW-5: Multiline division, control paren regex, division-before-regex, and O(N) unclosed regex class
  stubWindow.__herdrRender({
    kind: "code", filePath: "/repo/f3-div.js", logicalId: "local:/repo/f3-div.js",
    text: "function f(a) {\n  const x = a\n    / sum({ // weights\n      b: 1,\n      c: 2,\n    });\n  return x;\n}\nnext();\n",
  });
  assert.match(appEl.innerHTML, /data-fold-line="1"/, "F3: multiline division preserves function fold on line 1");
  assert.match(appEl.innerHTML, /data-fold-line="3"/, "F3: multiline division preserves inner object fold on line 3");
  for (const snippet of [
    "function f() {\n  if (a) /[{]/.test(s);\n  a();\n  b();\n  c();\n}\nnext();\n",
    "function f() {\n  const n = a / /[{]/.test(s);\n  a();\n  b();\n  c();\n}\nnext();\n",
  ]) {
    stubWindow.__herdrRender({ kind: "code", filePath: "/repo/f3-re.js", logicalId: "local:/repo/f3-re.js", text: snippet });
    assert.match(appEl.innerHTML, /data-fold-line="1"/, "F3: control/division regex keeps fold on line 1");
    assert.doesNotMatch(appEl.innerHTML, /data-fold-line="2"/, "F3: control/division regex does not fold line 2");
  }
  const tUnclosedRe = Date.now();
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/new5.js", logicalId: "local:/repo/new5.js", text: "(/[".repeat(40000) });
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/new5b.js", logicalId: "local:/repo/new5b.js", text: "(/[".repeat(40000) + "]" });
  stubWindow.__herdrRender({ kind: "code", filePath: "/repo/new5c.js", logicalId: "local:/repo/new5c.js", text: "(/[".repeat(40000) + "\\]\\/" });
  assert.ok(Date.now() - tUnclosedRe < 400, "NEW-5: 40,000 unclosed regex char classes (with or without trailing ] / \\]\\/) finish in O(N) time");

  // F3 Round-3: Member calls obj.if(a) / sum({ and obj.for(a) / sum({ are division, not control statements
  for (const methodName of ["if", "for"]) {
    stubWindow.__herdrRender({
      kind: "code", filePath: `/repo/f3-member-${methodName}.js`, logicalId: `local:/repo/f3-member-${methodName}.js`,
      text: `function f(a) {\n  const x = obj.${methodName}(a) / sum({ // weights\n    b: 1,\n    c: 2,\n  });\n  return a;\n}\nnext();\n`,
    });
    assert.match(appEl.innerHTML, /data-fold-line="1"/, `F3: obj.${methodName}(a) / sum({ keeps outer fold on line 1`);
    assert.match(appEl.innerHTML, /data-fold-line="2"/, `F3: obj.${methodName}(a) / sum({ keeps inner object fold on line 2`);
  }

  // SEC-8: Comment-split url()/image-set()/behavior and CSS 4 image()/src()/svg sibling combinator dropped
  const commentSplitCss = [
    `rect { background-image: url("herdr-preview://file/etc/hosts" //**/* ; x: */**// ); }`,
    `rect { background-image: url("data:image/svg+xml,foo" //**/* ; x: */**// ); }`,
    `rect { background: -webkit-image-set("herdr-preview://file/etc/hosts" 1x //**/* ; x: */**// ); }`,
    `rect { behavior//**/*x*/**//: url(evil.htc); }`,
    `rect { background-image: image("herdr-preview://file/etc/hosts"); }`,
    `rect { background-image: src("herdr-preview://file/etc/hosts"); }`,
    `svg ~ * { display: none; }`,
    `svg + div { display: none; }`,
    `svg.cls ~ * { display: none; }`,
    `svg:hover ~ * { display: none; }`,
    `svg[width] + div { display: none; }`,
    `svg:not(.x) ~ * { display: none; }`,
    `svg:not(.a, .b) ~ * { display: none; }`,
    `svg:is(.a, .b) ~ * { display: none; }`,
    `svg:where(.a, .b) + div { display: none; }`,
    `svg[data-x="] > "] ~ * { display: none; }`,
    `~ * { display: none; }`,
    `+ div { display: none; }`,
    `div, ~ * { display: none; }`,
    `@media all { ~ * { display: none; } }`,
    `svg \f~ * { fill: red; }`,
  ];
  for (const raw of commentSplitCss) {
    const out = scopeFn(raw, "sc");
    assert.doesNotMatch(out, /herdr-preview:|data:|image-set|behavior|image\(|src\(|~|\+|\/\*|\*\//i, "SEC-8: unsafe CSS/combinator bypass dropped completely");
  }
  assert.match(scopeFn(`svg .node ~ rect { fill: #fff; }`, "sc"), /#sc \.node ~ rect/, "SEC-8: descendant sibling combinator inside svg remains allowed");
  assert.match(scopeFn(`svg [id] + rect { fill: #155c2b; }`, "sc"), /#sc \[id\] \+ rect/, "R5-4: descendant attribute + sibling combinator preserved");
  assert.match(scopeFn(`svg [width] ~ .node { fill: #155c2b; }`, "sc"), /#sc \[width\] ~ \.node/, "R5-4: descendant attribute ~ sibling combinator preserved");

  // SEC-12: All ReDoS bypass classes (including overlapping-separator reset gaps, trailing-branch unbounded, and fixed-{n} prefix-free spoofing) rejected
  const fixedSpoofGrp = "(a{7}b|aa{6}b|aaa{5}b|aaaa{4}b|aaaaa{3}b|aaaaaa{2}b|aaaaaaab)";
  for (const risky of [
    "(a+){16}b", "(a+){16,16}b", "((a+){8}){4}b", "((a|a){16}){16}b", "(a|a){16}(a|a){16}b",
    "([a-z]|a){16}([a-z]|a){16}b", "(a|a)?".repeat(16) + "b", "a?".repeat(16) + "a".repeat(16) + "b",
    ".*(?:).*(?:).*x", "a+b?a+b?a+c", "\\w+\\W?\\w+\\W?\\w+x", "(\u00b5|\u03bc)+$",
    "((a|a))+$", "(a|aa)(a|aa)(a|aa)$",
    "\\u{(a+)+b}", "\\p{(a+)+b}", "\\P{(a+)+b}", "\\k<(a+)+b>", "\\u(a+)+b",
    "a+(?=[a])a+b", "a+a{1}a+b", "[a-z]+a{1}[a-z]+b", "a+(a){1}a+b", "a+(?:a){1}a+b", "a+(a)?a+b",
    "(a|a){1}".repeat(10) + "b", "(?:a|a|a){1,1}".repeat(10) + "b", "(a|a){1}?".repeat(10) + "b",
    "a+(?:|a)a+b",
    "(?:a+|x)a+b", "(?:a+|x)(?:a+|y)b", "(?:a+|x)(?:y|a+)b", "(?:a+|x)b?a+b",
    "a+(?:a)+b", "(?:a+|x)(?:a)+b", "a+(?:a|b)a+b", "a+aa+b",
    "a+.a+!", ".+..+!", "a+[a-z]a+!", "a+[a]a+!", "[a-z]+a[a-z]+!", "[a-z]+[a-z][a-z]+!",
    "\\d+0\\d+!", "\\d+\\d\\d+!", "\\d+[0-9]\\d+!", "\\w+a\\w+!", "\\w+\\w\\w+!",
    "\\s+ \\s+!", "\\s+\\s\\s+!", "[^x]+a[^x]+!", "\\S+a\\S+!", "\\D+a\\D+!", "\\W+-\\W+!",
    ".+a.+!", ".+bar.+!", "a+\\x61a+!", "a+\\u0061a+!", "a+\\aa+!", "a+\\wa+!",
    "(?:a+|x)aa+!", "(?:a+|x)(?:a)a+!", "(a+)a(a+)!", "(?:a)+a(?:a)+!",
    "[a-z]+(a)[a-z]+!", "\\d+(0)\\d+!", "(?:a|b)+a(?:a|b)+!", "\\.+\\x2e\\.+!",
    "a+[\\b-z]a+!", "\\d+[\\b-z]\\d+!", "\\s+[\\b-z]\\s+!",
    "\\s+\\cI\\s+!", "\\s+\\cJ\\s+!", "\\W+\\cA\\W+!",
    "\\s+\\040\\s+!", "\\W+\\040\\W+!", "\\D+\\040\\D+!", "\\W+\\055\\W+!",
    "foo.+bar.+!", "ab.*cde.*!", "foo.*bar.*baz",
    "a+[\\s\\S]a+!", "[a-z]+[\\w-][a-z]+!",
    fixedSpoofGrp.repeat(4) + "c",
  ]) {
    const r = compileSafeFindRegex(risky, false, true);
    assert.equal(r.invalidRegex, true, `SEC-12: blocks ${risky}`);
    assert.equal(r.unsafeRegex, true, `SEC-12: marks ${risky} unsafeRegex=true`);
  }
  for (const csRisky of ["(?i:(a|A)+)$", "(?i:(\u00b5|\u03bc)+)$", "\\x08+[\\b]\\x08+!", "\\x01+\\cA\\x01+!", "[^a-z]+A[^a-z]+!"]) {
    const r = compileSafeFindRegex(csRisky, true, true);
    assert.equal(r.invalidRegex, true, `SEC-12: blocks ${csRisky} in case-sensitive mode`);
    assert.equal(r.unsafeRegex, true);
  }
  assert.equal(compileSafeFindRegex("foo.*bar", false, true).invalidRegex, false, "SEC-12: single-wildcard pattern allowed");
  // G5, R5-3, R6-3 & R7-3: Fixed-width date/time/hex, mandatory disjoint separator alternatives, grouped disjoint whitespace/punctuation, and provably-disjoint negated/mixed classes remain allowed
  for (const okPat of [
    "\\d{4}-\\d{2}-\\d{2}", "[0-9]{2}:[0-9]{2}:[0-9]{2}", "^[0-9a-f]{32}$",
    "\\d+(?:ms|s)\\s+", "[a-z]+(?:-|\\.)[a-z]+", "\\d+(?:-|\\.)\\d+", "\\w+(?:-|\\.)\\w+",
    "a+(\\s)b+", "a+(?:\\s)b+", "a+([.-])b+", "a+(?:[.-])b+", "a+\\sb+", "a+[.-]b+",
    "[^@ ]+@[^@ ]+", "[^/]+/[^/]+", "\\w+[^\\w]\\w+",
    "[a-z]+[\\s.-][a-z]+", "[a-z]+[\\d-][a-z]+", "\\w+[-\\s]\\w+",
  ]) {
    const r = compileSafeFindRegex(okPat, false, true);
    assert.equal(r.invalidRegex, false, `G5/R5-3/R6-3/R7-3: allows ${okPat}`);
    assert.equal(r.unsafeRegex, false);
  }
  const r63Sample = "aaa bbb aa-bb aa.bb";
  assert.equal(r63Sample.match(compileSafeFindRegex("a+(\\s)b+", false, true).regex)?.length, 1, "R6-3: a+(\\s)b+ matches 1");
  assert.equal(r63Sample.match(compileSafeFindRegex("a+(?:[.-])b+", false, true).regex)?.length, 2, "R6-3: a+(?:[.-])b+ matches 2");
  assert.deepEqual([...("foo@example.com".match(compileSafeFindRegex("[^@ ]+@[^@ ]+", false, true).regex) || [])], ["foo@example.com"], "R7-3: email negated class matches");
  assert.deepEqual([...("docs/guide".match(compileSafeFindRegex("[^/]+/[^/]+", false, true).regex) || [])], ["docs/guide"], "R7-3: path negated class matches");
  assert.deepEqual([...("docs/guide".match(compileSafeFindRegex("\\w+[^\\w]\\w+", false, true).regex) || [])], ["docs/guide"], "R7-3: \\w+[^\\w]\\w+ matches");
  assert.deepEqual([ ...(r63Sample.match(compileSafeFindRegex("[a-z]+[\\s.-][a-z]+", false, true).regex) || [])], ["aaa bbb", "aa-bb", "aa.bb"], "R7-3: [a-z]+[\\s.-][a-z]+ matches 3");
  assert.deepEqual([ ...(r63Sample.match(compileSafeFindRegex("[a-z]+[\\d-][a-z]+", false, true).regex) || [])], ["aa-bb"], "R7-3: [a-z]+[\\d-][a-z]+ matches 1");
  assert.deepEqual([ ...(r63Sample.match(compileSafeFindRegex("\\w+[-\\s]\\w+", false, true).regex) || [])], ["aaa bbb", "aa-bb"], "R7-3: \\w+[-\\s]\\w+ matches 2");
  const sepSample = "123ms 45s abc-def abc.def 2026-12-13 3.14 9-8";
  const rAlt = compileSafeFindRegex("\\d+(?:-|\\.)\\d+", false, true);
  const rCls = compileSafeFindRegex("\\d+[.-]\\d+", false, true);
  assert.deepEqual(sepSample.match(rAlt.regex), sepSample.match(rCls.regex), "R5-3: \\d+(?:-|.)\\d+ matches identically to \\d+[.-]\\d+");

  // F6: Table, Tree, and Archive Find propagate unsafeRegex=true vs false
  stubWindow.__herdrRender({ kind: "table", filePath: "/repo/f6.csv", logicalId: "local:/repo/f6.csv", text: "a\nabc\n" });
  const tUnsafe = stubWindow.__herdrFind("(a?a)+$", 0, true, { regex: true });
  const tSyntax = stubWindow.__herdrFind("[", 0, true, { regex: true });
  const tGood = stubWindow.__herdrFind("(ab|ac)+", 0, true, { regex: true });
  assert.deepEqual([tUnsafe.invalidRegex, tUnsafe.unsafeRegex], [true, true], "F6: Table Find surfaces unsafeRegex=true");
  assert.deepEqual([tSyntax.invalidRegex, tSyntax.unsafeRegex], [true, false], "F6: Table Find distinguishes syntax error");
  assert.deepEqual([tGood.invalidRegex, tGood.unsafeRegex, tGood.total], [false, false, 1], "F6: Table Find matches (ab|ac)+");
  stubWindow.__herdrRender({ kind: "tree", filePath: "/repo/f6.json", logicalId: "local:/repo/f6.json", text: '{"k":"abc"}' });
  assert.deepEqual([stubWindow.__herdrFind("(a?a)+$", 0, true, { regex: true }).unsafeRegex, stubWindow.__herdrFind("[", 0, true, { regex: true }).unsafeRegex], [true, false], "F6: Tree Find propagates unsafeRegex");
  stubWindow.__herdrRender({ kind: "archive", filePath: "/repo/f6.zip", logicalId: "local:/repo/f6.zip", format: "ZIP", entries: [{ path: "abc.txt", dir: false, size: 1 }] });
  assert.deepEqual([stubWindow.__herdrFind("(a?a)+$", 0, true, { regex: true }).unsafeRegex, stubWindow.__herdrFind("[", 0, true, { regex: true }).unsafeRegex], [true, false], "F6: Archive Find propagates unsafeRegex");

  // NEW-2: Inline image alt containing backtick code or math never leaks HTML tags into alt/title attributes
  const imgAltHtml = stubWindow.__herdrShared.renderMarkdownToHtml(
    "Hello ![`code`](a.png) and ![$x^2$](b.png) world",
    { baseDir: "/repo", logicalBaseDir: "/repo", docVersion: "1" },
  );
  assert.match(imgAltHtml, /alt="code" title="code" data-zoomable="1"/, "NEW-2: code inside image alt rendered as plain alt text");
  assert.match(imgAltHtml, /alt="x\^2" title="x\^2" data-zoomable="1"/, "NEW-2: math inside image alt rendered as plain alt text");
  assert.doesNotMatch(imgAltHtml, /alt="[^"]*<|title="[^"]*</, "NEW-2: zero HTML tags inside img alt/title attributes");

  // NEW-1 residual: rememberDockSlot detects logicalRoot-only changes
  const dockModR3 = await loadNativeDock();
  dockModR3.mod.rememberDockSlot("v-lr", { filePath: "/tmp/s/a.md", fileRoot: "/tmp/s", logicalId: "r:/a.md", logicalPath: "/srv/a/a.md", logicalRoot: "/srv/a" });
  dockModR3.mod.rememberDockSlot("v-lr", { filePath: "/tmp/s/a.md", fileRoot: "/tmp/s", logicalId: "r:/a.md", logicalPath: "/srv/a/a.md", logicalRoot: "/srv/b" });
  assert.equal(dockModR3.store.get("echo-files.dock-slots")["v-lr"].logicalRoot, "/srv/b", "NEW-1: rememberDockSlot updates when only logicalRoot changes");
});

function loadFindPreview(textBlocks = [], now = Date.now) {
  const makeElement = () => ({
    style: {}, scrollTop: 0, scrollLeft: 0,
    classList: { add() {}, toggle() {}, remove() {}, contains: () => false },
    addEventListener() {}, scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [],
  });
  const app = makeElement();
  const posted = [];
  const window = {
    addEventListener() {},
    scrollTo() {},
    webkit: { messageHandlers: { herdr: { postMessage: (msg) => posted.push(msg) } } },
  };
  const makeBlock = (text, blockSelector) => {
    const node = {
      children: [],
      closest: (selector) => selector.includes(blockSelector) ? node : null,
      normalize() {},
      replaceChild(replacement, old) {
        const children = replacement.children ?? [replacement];
        for (const child of children) child.parentNode = child.parentElement = node;
        node.children.splice(node.children.indexOf(old), 1, ...children);
      },
    };
    node.children.push({ nodeValue: text, parentNode: node, parentElement: node });
    return node;
  };
  let blocks = textBlocks.map((text) => makeBlock(text, "pre, p, li"));
  const NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
  const document = {
    documentElement: makeElement(),
    body: makeElement(),
    getElementById: (id) => id === "app" ? app : makeElement(),
    addEventListener() {},
    querySelectorAll: () => [],
    createTreeWalker(_root, _show, filter) {
      if (app.innerHTML?.includes('id="code-shell"')) {
        // The plain-text Code fixtures render one unstyled span per line.
        const lines = app.innerHTML.matchAll(/<span class="code-text">([^<]*)<\/span>/g);
        blocks = Array.from(lines, ([, text]) => makeBlock(text, ".code-text"));
      }
      const nodes = blocks.flatMap((p) => p.children)
        .filter((node) => filter.acceptNode(node) === NodeFilter.FILTER_ACCEPT);
      return { nextNode: () => nodes.shift() };
    },
    createDocumentFragment() {
      const children = [];
      return { children, appendChild: (child) => children.push(child) };
    },
    createTextNode: (nodeValue) => ({ nodeValue }),
    createElement: makeElement,
  };
  const context = vm.createContext({ window, document, NodeFilter, Date: { now }, setTimeout, clearTimeout, btoa });
  const webDir = path.join(MOD_ROOT, "native/HerdrPreviewHost/web");
  for (const file of ["preview.js", "notebook-code.js", "data-views.js"]) {
    vm.runInContext(fs.readFileSync(path.join(webDir, file), "utf8"), context);
  }
  const marks = () => blocks.flatMap((p) => p.children)
    .filter((node) => node.className === "herdr-find-hit").map((node) => node.textContent);
  return { window, posted, marks, context };
}

function loadImagePreview(payload) {
  const { window, posted, context: { document } } = loadFindPreview();
  const app = document.getElementById("app");
  const frames = [];
  const frame = () => frames.splice(0).forEach(fn => fn());
  window.requestAnimationFrame = fn => frames.push(fn);
  const events = {};
  window.addEventListener = (name, fn) => { events[name] = fn; };
  app.appendChild = child => { app.lastChild = child; };
  document.createElement = tagName => {
    const classes = new Set();
    return {
      tagName, style: {}, children: [], events: {}, clientWidth: 800, clientHeight: 600,
      classList: {
        add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      },
      setAttribute() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      addEventListener(name, fn) { this.events[name] = fn; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      set innerHTML(html) { this.children = []; this.html = html; },
      get innerHTML() { return this.html; },
    };
  };
  if (payload.mediaKind) window.__herdrRenderZoom(payload);
  else window.__herdrRender({ kind: "image", docGen: 1, ...payload });
  const stage = app.lastChild;
  const [layer, hud] = stage.children;
  return { window, posted, frame, events, stage, layer, hud, img: layer.children[0] };
}

test("viewBox-only SVG gets explicit pixel dimensions and repaints at 1600% zoom", () => {
  const { img, stage, layer, posted, frame } = loadImagePreview({ filePath: "/repo/viewBox.svg" });
  // WebKit reports intrinsic dimensions for viewBox="0 0 320 140" even with a collapsed layout box.
  Object.assign(img, { naturalWidth: 300, naturalHeight: 131, width: 0, height: 0 });
  img.onload();
  assert.equal(img.style.width, "300px");
  assert.equal(img.style.height, "131px");
  assert.equal(posted.at(-1).ready, true);
  frame();
  assert.equal(posted.length, 1);
  frame();
  assert.deepEqual({ ...posted.at(-1) }, { type: "snapshotDirty", docGen: 1 });
  stage.events.wheel({ ctrlKey: true, deltaY: -1000, preventDefault() {} });
  assert.equal(posted.at(-1).zoom, 16);
  assert.equal(img.style.width, "4800px");
  assert.equal(img.style.height, "2096px");
  assert.match(layer.style.transform, /scale\(1\)$/);
});

test("zoom window resizes versioned SVGs and keeps raster images at intrinsic size", () => {
  for (const ext of ["SVG", "png"]) {
    const { window, img, layer, posted, frame } = loadImagePreview({
      mediaKind: "image", src: "herdr-preview://file/repo/plot." + ext + "?v=2",
    });
    Object.assign(img, { naturalWidth: 320, naturalHeight: 140 });
    img.onload();
    window.__herdrCommand("zoom.in");
    assert.equal(img.style.width, ext === "SVG" ? "400px" : "320px");
    assert.equal(img.style.height, ext === "SVG" ? "175px" : "140px");
    assert.match(layer.style.transform, ext === "SVG" ? /scale\(1\)$/ : /scale\(1\.25\)$/);
    frame();
    frame();
    assert.equal(posted.length, 0);
  }
});

test("broken image replaces the canvas and HUD with a centered, inert error", () => {
  const { img, stage, layer, hud, posted, events, frame } = loadImagePreview({ filePath: "/repo/<broken>.png" });
  assert.equal(hud.className, "img-hud");
  img.onerror();
  assert.ok(stage.classList.contains("has-error"));
  assert.ok(!stage.children.includes(hud) && !stage.children.includes(layer));
  assert.equal(stage.innerHTML, '<div class="img-error">Unable to decode image: /repo/&lt;broken&gt;.png</div>');
  const css = fs.readFileSync(path.join(MOD_ROOT, "native/HerdrPreviewHost/web/preview.css"), "utf8");
  const rule = /^\.img-stage\s*\{([^}]+)\}/m.exec(css)[1];
  assert.match(rule, /display:\s*flex/);
  assert.match(rule, /align-items:\s*center/);
  assert.match(rule, /justify-content:\s*center/);
  assert.deepEqual({ ...posted.at(-1) }, {
    type: "docState", kind: "image", ready: false, error: "Unable to decode image.", docGen: 1,
  });
  frame();
  frame();
  assert.deepEqual({ ...posted.at(-1) }, { type: "snapshotDirty", docGen: 1 });
  const point = { button: 0, clientX: 10, clientY: 20, target: { closest: () => null } };
  stage.events.mousedown(point);
  assert.ok(!stage.classList.contains("grabbing"));
  events.mousemove({ clientX: 60, clientY: 80 });
  stage.events.wheel({ deltaX: 0, deltaY: 30, preventDefault: () => assert.fail("wheel intercepted") });
  stage.events.dblclick(point);
  assert.equal(layer.style.transform, undefined);
  assert.equal(posted.length, 2);
});

test("TOC snapshots wait for the latest width transition and two frames, with a timeout and reduced motion", () => {
  const { window, posted, context } = loadFindPreview();
  const { document } = context;
  const classes = new Set();
  const layout = { classList: {
    add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
    toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
  } };
  const toc = new EventTarget();
  const get = document.getElementById;
  document.getElementById = id => id === "nb-layout" ? layout : id === "nb-toc" ? toc : get(id);
  const end = propertyName => toc.dispatchEvent(Object.assign(new Event("transitionend"), { propertyName }));
  const timers = new Map();
  context.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  context.clearTimeout = fn => timers.delete(fn);
  const frames = [];
  const frame = () => frames.splice(0).forEach(fn => fn());
  const dirty = () => posted.filter(m => m.type === "snapshotDirty" && !m.delayMs);
  const toggle = open => window.__herdrCommand("notebook.toggleToc", open);
  const doc = { kind: "notebook", docGen: 1, filePath: "/n.py", text: "# Databricks notebook source\nx = 1" };
  window.__herdrRender(doc);
  window.requestAnimationFrame = fn => frames.push(fn);
  toggle(true);
  assert.ok(classes.has("toc-animating") && classes.has("toc-open"));
  assert.ok(posted.at(-1).animating && posted.at(-1).tocOpen);
  assert.equal(posted.find(m => m.type === "snapshotDirty").delayMs, 180);
  end("opacity");
  assert.equal(frames.length, 0);
  end("width");
  assert.ok(!classes.has("toc-animating"));
  frame();
  assert.equal(dirty().length, 0);
  toggle(false);
  frame();
  assert.equal(dirty().length, 0, "a previous toggle's second frame cannot release a newer hold");
  assert.ok(classes.has("toc-animating") && !classes.has("toc-open"));
  const fallback = [...timers].find(([, ms]) => ms === 150)[0];
  fallback();
  end("width");
  assert.equal(frames.length, 1, "the fallback and transitionend finish only once");
  frame();
  assert.equal(dirty().length, 0);
  frame();
  assert.deepEqual(dirty().map(m => m.docGen), [1]);
  assert.equal(timers.size, 0);

  toggle(false);
  assert.equal(posted.at(-1).animating, false, "an explicit matching target skips animation");
  window.matchMedia = () => ({ matches: true });
  toggle(true);
  assert.equal(posted.at(-1).animating, false);
  assert.ok(classes.has("toc-open") && !classes.has("toc-animating"));
  frame();
  window.__herdrRender({ ...doc, docGen: 2 });
  frame();
  assert.equal(dirty().length, 1, "a new document invalidates queued frames");
});

test("Wrap keeps explicit values through reload and posts settled snapshots without animation frames", () => {
  const { window, posted, context } = loadFindPreview();
  const timers = [];
  context.setTimeout = (fn, ms) => { assert.equal(ms, 16); timers.push(fn); };
  const doc = { kind: "code", docGen: 4, filePath: "/c.js", text: "const x = 0;" };
  window.__herdrRender(doc);
  for (const flag of [false, true, true]) {
    posted.length = 0;
    window.__herdrCommand("code.toggleWrap", flag);
    assert.equal(posted.at(-1).wrap, flag);
    timers.shift()();
    assert.equal(posted.length, 1);
    timers.shift()();
    assert.deepEqual({ ...posted.at(-1) }, { type: "snapshotDirty", docGen: 4 });
  }
  window.__herdrRender({ ...doc, loading: true });
  window.__herdrRender(doc);
  assert.equal(posted.at(-1).wrap, true);
});

test("Find regex guard expands finite sets and honors Annex B class ranges", () => {
  const { window } = loadFindPreview();
  const { compileSafeFindRegex } = window.__herdrShared;
  const sample = "abc-xyz ABC.XYZ 123-456 aa.aa bzb b-b A\n\t!@ 9_9";
  const controls = [
    "[a-z]+[^a-z0-9][a-z]+", "[a-z]+[^a-z\\d][a-z]+", "[a-z]+[^a-z][a-z]+",
    "\\d+[^0-9-]\\d+", "\\d+[^\\d-]\\d+", "\\w+[^\\dA-Z_a-z]\\w+",
    "[\\s.-]", "[\\d-]", "[-\\s]", "[^\\d\\-a-z]", "[a-\\d-z]",
    "\\w+[\\s.-]\\w+", "[a-z]+[\\d-][a-z]+", "a+[-\\s]a+",
    "[b-y]+[^\\d\\-a-z][b-y]+", "b+[a-\\d-z]b+",
  ];
  const annexBOverlaps = [
    "b+[^\\d-a-z]b+!", "[b-y]+[^\\s-a-z][b-y]+!", ":+[^\\d--a]:+!", ":+[^\\w- -@]:+!",
  ];
  for (const caseSensitive of [true, false]) {
    const flags = caseSensitive ? "g" : "gi";
    for (const pattern of caseSensitive ? [...controls, "[a-z]+[\\sA-Z][A-Z]+"] : controls) {
      const { regex, invalidRegex, unsafeRegex } = compileSafeFindRegex(pattern, caseSensitive, true);
      assert.deepEqual([invalidRegex, unsafeRegex], [false, false], pattern + flags);
      assert.deepEqual([...(sample.match(regex) || [])], [...(sample.match(new RegExp(pattern, flags)) || [])], pattern + flags);
    }
    const overlaps = caseSensitive
      ? ["[a-zA-Z]+[^a-z][a-zA-Z]+", "A+[^\\d--a]A+!"]
      : ["[a-z]+[\\sA-Z][A-Z]+"];
    for (const pattern of [...annexBOverlaps, ...overlaps]) {
      const { invalidRegex, unsafeRegex } = compileSafeFindRegex(pattern, caseSensitive, true);
      assert.deepEqual([invalidRegex, unsafeRegex], [true, true], pattern + flags);
    }
  }
});

test("Find requires a disjoint separator immediately after an unbounded run", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const pattern of [
    "a+" + ".".repeat(14) + "b.+" + "\\B".repeat(7) + "\\d",
    "a+" + ".".repeat(11) + "b.+a{4}\\d", "a+(?:" + ".".repeat(14) + "b).+",
    "a+(?:.)b.+", "a+(?:.)?b.+", "a+(?:.){1}b.+", "a+.{6}b.+", "a+.?b.+",
    "a+a{4}b.+", "a+(?:b|c)?d.+", "a+[ab]b.+", "a+(?:[ab]b|c).+",
  ]) {
    const { invalidRegex, unsafeRegex, regex } = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([invalidRegex, unsafeRegex, regex], [true, true, null], pattern);
  }
  for (const pattern of ["a+ba+", "a+(?:b|c)a+", "a+()b.+", "a+(?=.)b.+", "[a-z]+-[a-z]+"]) {
    assert.equal(compileSafeFindRegex(pattern, true, true).invalidRegex, false, pattern);
  }
});

test("Find weights character class entries and non-ASCII ranges in repeat and width budgets", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const chars = Array.from({ length: 470 }, (_, i) => String.fromCharCode(0x200 + i * 13)).join("");
  const last = chars.at(-1);
  const large = "[" + chars + "]";
  const negated = "[^" + chars + "]";
  const ascii = Array.from({ length: 42 }, (_, i) => String.fromCharCode(32 + i * 2)).join("").replace("\\", "");
  for (const pattern of [
    last + "+" + large + "{7}\\d", "\\u0101+" + negated + "{7}\\d", large + "+\\d", large + "+",
    large + "{63}\\d", negated + "{63}\\d", "()".repeat(7) + (last + "?").repeat(3) + "(" + large + ")+\\d",
    ascii.at(-1) + "+[" + ascii + "]{7}\\d", "(?<=" + large + ")b", "[\\u0100\\x80\\xFF]+" + ".".repeat(29),
    "([" + chars.slice(0, 13) + "])+",
  ]) {
    const { invalidRegex, unsafeRegex, regex } = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([invalidRegex, unsafeRegex, regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "^[0-9a-f]{64}$", "[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+", "[\\u4e00-\\u9fff]+",
    "[\\u3040-\\u309f\\u30a0-\\u30ff]+", "[\\s\\S]+", last + "+[" + chars.slice(-2) + "]{7}\\d",
    "([" + chars.slice(0, 12) + "])+", large + "a+", large + "\\w+",
  ]) {
    assert.equal(compileSafeFindRegex(pattern, true, true).invalidRegex, false, pattern);
  }
  for (const [body, linear] of [
    ["abcdefghijkl", true], ["abcdefghijklm", false], ["^abcdefghijkl", true],
    ["\\cA\\077\\x41\\u0062cdefghij", true], ["\\u3040-\\u309f\\u30a0-\\u30ff", true],
    ["\\x7f-\\x80\\u0101\\u0102", false], [ascii, false],
  ]) {
    const result = compileSafeFindRegex("[" + body + "]{63}\\d", true, true);
    assert.deepEqual([result.invalidRegex, result.isLinear], [false, linear], body);
  }
});

test("Find accounts for named classes, octal escapes and case folding in class ranges", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const folded = "[^\\u01c0-\\u03bf\\u1b80-\\u1f7f]";
  const mixed = "[\u0200-\u0201\u0204-\u0205a-ce-gi-km-o]";
  for (const [pattern, caseSensitive] of [
    ["\\ua7ca+" + folded + "{7}\\d", false],
    ["\\ua7ca+" + "[^\u01c0-\u03bf\u1b80-\u1f7f]".repeat(30) + "\\d", false],
    ["(" + folded + ")+" + folded + "{3}\\d", false],
    ["\\S+" + "[\\S]".repeat(30) + "\\d", true], ["\\s+[\\s]{7}\\d", true],
    ["\\W+" + "[\\W]".repeat(30) + "\\d", true], ["\\D+" + "[\\D]".repeat(30) + "\\d", true],
    ["\\u0205+" + mixed.repeat(24) + "\\d", true], ["\\x86+[\\200\\202\\204\\206]{7}\\d", true],
  ]) {
    const { invalidRegex, unsafeRegex, regex } = compileSafeFindRegex(pattern, caseSensitive, true);
    assert.deepEqual([invalidRegex, unsafeRegex, regex], [true, true, null], pattern);
  }
  for (const [pattern, caseSensitive, linear] of [
    [folded + "{63}\\d", false, false], [folded + "{63}\\d", true, true],
    ["[\\s]{63}\\d", true, false], ["[\\200\\202\\204\\206]{63}\\d", true, false],
    ["[\\400\\401\\402]{63}\\d", true, true], ["[\\375\\376\\377]{63}\\d", true, false],
    ["[abcdefghija-\\d]{63}\\d", true, false], ["[abcdefghij\\d-a]{63}\\d", true, false],
    ["[\\s]{12}\\d", true, true], ["[\\s]{13}\\d", true, false],
    ["[\\W]{15}\\d", true, true], ["[\\W]{16}\\d", true, false],
  ]) {
    const result = compileSafeFindRegex(pattern, caseSensitive, true);
    assert.deepEqual([result.invalidRegex, result.isLinear], [false, linear], pattern);
  }
  for (const caseSensitive of [true, false]) {
    for (const [pattern, sample] of [
      ["[é]+", "éé"], ["[αβ]+", "αβ"],
      ["[\\u4e00-\\u9fff]+", "中文"], ["[\\u3040-\\u309f\\u30a0-\\u30ff]+", "かなカナ"],
      ["[\\s\\S]+", "a\nb"], ["https?://[^\\s]+", "https://example.com"], ["\\w+[\\s.-]\\w+", "foo-bar"],
      ["^[0-9a-f]{64}$", "0123456789abcdef".repeat(4)], ["[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+", "a+b@example.com"],
    ]) {
      const { regex } = compileSafeFindRegex(pattern, caseSensitive, true);
      assert.equal(regex?.exec(sample)?.[0], sample, pattern);
    }
  }
});

test("Find charges for case-folded letters and bounds expanded prefixes on linear repeats", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const letters = "[acegikmoqsuw]";
  for (const pattern of [
    "w+" + letters + "{7}\\d", "(" + letters + ")+" + letters + "{2}\\d",
    "\\u1fbe+" + "[\\u0399\\u039c]".repeat(30) + "\\d", "\\u1fbe+" + "[\\u0399]".repeat(30) + "\\d",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  const folded = "[^\u01c0-\u03bf\u1b80-\u1f7f]";
  const wide = "[" + Array.from({ length: 28 }, (_, i) => String.fromCharCode(0x200 + i * 13)).join("") + "]";
  for (const [pattern, caseSensitive, linear] of [
    [letters + "{63}\\d", false, false], [letters + "{63}\\d", true, true],
    ["[\\d-é]{16}\\d", false, false], ["[é-\\w]{16}\\d", false, false],
    [folded.repeat(32) + "\\d+", false, false], [wide.repeat(16) + ".".repeat(16) + "\\d+", true, false],
    ["[é]".repeat(15) + "xxxa+", false, true], ["[é]".repeat(15) + "xxxxa+", false, false],
    ["[\\u3040-\\u309f\\u30a0-\\u30ff]{63}\\d", true, true],
  ]) {
    const result = compileSafeFindRegex(pattern, caseSensitive, true);
    assert.deepEqual([result.invalidRegex, result.isLinear], [false, linear], pattern);
  }
  for (const caseSensitive of [true, false]) {
    for (const pattern of ["a+", "Sa+E", "[\\u4e00-\\u9fff]+", "[\\u3040-\\u309f\\u30a0-\\u30ff]+", "[\\s\\S]+", "x".repeat(32) + "a+"]) {
      assert.equal(compileSafeFindRegex(pattern, caseSensitive, true).isLinear, true, pattern);
    }
  }
});

test("Find keeps lookarounds quantifier-free, including nested groups", () => {
  const { window } = loadFindPreview();
  const { compileSafeFindRegex } = window.__herdrShared;
  for (const pattern of [
    "a+(?<=!.*)", "a+(?<=[^a].*)", "a+(?<!b.*)!", "a+(?<=!a+)", "\\w+(?<=!.*)",
    "a+(?<=b(?<=!.*))", "a+(?:(?<=!.*))", "a+(?<=(?:!|@).*)", "a+(?=b.*!)",
    "a+b(?<=!.*)$", "(?<=!.*)a+$", "(?<=[^a].*)a+$", "(?=a+b$)",
    "(?=a{1,3}b)", "(?!(?:ab)+)", "(?<=(?:ab){2})", "(?<!a{2,})",
    "a(?=a?b)", "a(?=(?:a)?b)", "(?<=a{2})b", "(?<=(?:a){2})b", "(?<=a{1,2})b", "(?<=a+)b",
    "(?=\\w{0,1})", "(?![a-z]{1})", "(?<=a(?:b){1})", "(?=(?:a){0,1})", "(?!(?=a?))",
    "(?=a)?b", "(?=a){1}b", "(?<=a)?b",
  ]) {
    const { invalidRegex, unsafeRegex } = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([invalidRegex, unsafeRegex], [true, true], pattern);
  }
  for (const pattern of [
    "a+(?=b)", "(?<=aa)b", "(?<=foo)bar", "(?<=foo)\\w+", "\\w+(?=\\s)", "(?<!x)foo",
    "(?<=x)foo", "foo(?!x)", "foo.*bar(?!ba)", "(?=[?+*]\\?)", "(?<!x)foo.*bar$",
  ]) {
    const { invalidRegex, unsafeRegex } = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([invalidRegex, unsafeRegex], [false, false], pattern);
  }
});

test("Find rejects numeric and named backreferences even without quantifiers", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const numeric = [1, 2, 3, 4, 5].map((n) => "(" + ("\\" + n).repeat(8) + ")").join("");
  const named = "(?<a>a)(?<b>" + "\\k<a>".repeat(4) + ")(?<c>" + "\\k<b>".repeat(4) + ")!";
  for (const pattern of ["(a)\\1", "(?<letter>a)\\k<letter>", "(a)" + numeric + "!", named]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
    assert.equal(compileSafeFindRegex(pattern, true, false).regex.test(pattern), true);
  }
  for (const pattern of ["\\\\1", "\\\\k<a>", "[\\1]", "[\\k]", "(?<letter>a)"]) {
    assert.equal(compileSafeFindRegex(pattern, true, true).invalidRegex, false, pattern);
  }
});

test("Find counts structural tokens, assertion work and lookbehind cost at the budget boundaries", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const optional = "a?".repeat(6);
  const prefix = optional + "(?<=" + ".".repeat(16) + ")";
  for (const pattern of [
    "a+" + "(?=)".repeat(125) + "(?!)", "a?a?a?a+" + "\\B".repeat(245) + "\\b",
    "a?a?a?a+" + "()".repeat(250) + "!", "(?<=a)a+" + ".".repeat(31) + "\\d",
    optional + "(?<=" + ".".repeat(32) + ")" + ".".repeat(450) + "\\d",
    optional + ".".repeat(450) + "\\d", optional + "()".repeat(240) + "!",
    prefix + ".".repeat(41) + "\\d", prefix + ".".repeat(38) + "\\d",
    "a+" + "(?=)".repeat(8) + "$", "a+" + "\\B".repeat(16) + "!",
    "a+" + "()".repeat(16) + "!", "(?<=a)a+" + ".".repeat(8) + "\\d",
    "(?<=" + "x".repeat(31) + "())b", "(?<=" + "x".repeat(29) + "(?=))b",
    "(?<=" + "x".repeat(31) + "\\b)b", "(?<=" + "x".repeat(32) + "$)b",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "a?a?a?a+(?!)", "a+" + "(?=)".repeat(7) + "(?!)", "(?<=a)a+" + ".".repeat(7) + "\\d",
    prefix + ".".repeat(37) + "\\d", "a+" + "\\B".repeat(16), "a+" + "()".repeat(16),
    "(?<=" + "x".repeat(30) + "())b", "(?<=" + "x".repeat(28) + "(?=))b",
    "(?<!x)foo.*bar", "(?<!x)foo.*bar$", "foo.*bar(?!ba)", "foo.*bar(?=b\\b)",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex], [false, false], pattern);
  }
});

test("Find counts repeated group bodies, loop overhead and closing groups during backtracking", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const branches = "bcdefghijklmnopqrstuvwxyz0123456789!@#%&-_=;:,<>/~`a".split("").join("|");
  const wrapped = "(?<=a)" + "(".repeat(240) + "a+" + ")".repeat(240);
  for (const pattern of [
    "(a" + "()".repeat(240) + ")+!", "(a" + "(?:)".repeat(120) + ")+!",
    "a?a?a?(" + "\\B".repeat(200) + "a)+!", "a?a?a?" + "(".repeat(100) + "a" + ")".repeat(100) + "+!",
    "a?a?a?(a" + "()".repeat(200) + "){1,16}!", "(?<=a)(" + branches + ")+!",
    wrapped + "!", wrapped + "{1}!", "(?<=a)" + "(?:".repeat(120) + "a+" + ")".repeat(120) + "!",
    "(a" + "()".repeat(4) + ")+!", "(a" + "$".repeat(15) + ")+!",
    "(".repeat(16) + "a+" + ")".repeat(16) + "!", "a?((" + "a".repeat(126) + ")){16}",
    "(?<=a)(a)+" + ".".repeat(6) + "\\d",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "(ab|ac)+", "(GET|POST|PUT|DELETE)+", "(foo){16}", "(ab|cd){8}",
    "(a" + "()".repeat(3) + ")+!", "(a" + "$".repeat(14) + ")+!",
    "(".repeat(15) + "a+" + ")".repeat(15) + "!", "a?((" + "a".repeat(125) + ")){16}",
    "(?<=a)(a)+" + ".".repeat(5) + "\\d",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex], [false, false], pattern);
  }
});

test("Find limits total groups across branches only when repeats require it", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const repeat = "(a)+" + ".".repeat(29) + "\\d";
  for (const pattern of [
    "()".repeat(50) + repeat, "(?:)".repeat(75) + repeat, "()".repeat(23) + "(?=)".repeat(100) + repeat,
    "()".repeat(50) + "(a\\B)+" + ".".repeat(25) + "\\d", "()".repeat(35) + "(a)+" + "()".repeat(14) + "!",
    "()".repeat(245) + "b|a?a?a?(a)+!", "()".repeat(8) + "(a)+", "(a)+" + "()".repeat(8),
    "(?<=a)" + "()".repeat(50) + "a+" + ".".repeat(7) + "\\d", "()".repeat(17) + "a+",
    "a?a?a?" + "()".repeat(50) + "a+...\\d", "(?=)".repeat(8) + "(a){2}",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "()".repeat(7) + "(a)+", "()".repeat(7) + repeat, "()".repeat(16) + "a+",
    "a?a?a?" + "(?=)".repeat(120) + "(?!)", "(?<=" + ".".repeat(16) + ")" + "()".repeat(240) + "!",
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex], [false, false], pattern);
  }
});

test("Find distinguishes extendable greedy repeats from lazy and disjoint runs", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const [pattern, unbounded, group, extendable] of [
    ["abc", false, false, false], ["(a){2}", true, true, false], ["(a)+", true, true, false],
    ["(a)+!", true, true, true], ["(a)+?!", true, true, false], ["(a+){1}b", true, false, true],
    ["a+c|a", true, false, true], ["(a+|b)c", true, false, true], ["foo.*bar", true, false, true],
    ["foo.*(?=x)", true, false, true], ["foo.*?bar(?!ba)|ZZ", true, false, false],
    ["(?:a+?b)?a", true, false, true], ["(?:a+b)??a", true, false, false], ["a+?b|a", true, false, false],
    ["(" + "a".repeat(16) + "){1,16}b", true, true, false],
    ["(" + "a".repeat(17) + "){1,16}b", true, true, true],
    ["(" + "a".repeat(17) + "){1,16}?b", true, true, false],
    ["a+\\b", true, false, true], ["a+\\B", true, false, true], ["a+$", true, false, true],
    ["a+b?", true, false, true], ["a+(b)", true, false, true], ["a+-b?", true, false, false],
    ["[a-z]+-[a-z]+", true, false, false], ["a+\\|b", true, false, false],
  ]) {
    const result = compileSafeFindRegex(pattern, true, true);
    assert.deepEqual([result.invalidRegex, result.hasUnbounded, result.hasRepeatingGroup, result.hasGreedyExtendable],
      [false, unbounded, group, extendable], pattern);
  }
  const literal = compileSafeFindRegex("(a)+!", true, false);
  assert.deepEqual([literal.hasUnbounded, literal.hasRepeatingGroup, literal.hasGreedyExtendable], [false, false, false]);
  assert.deepEqual([literal.heavyRepeat, literal.hasAnyAlt], [false, false]);
  assert.equal(compileSafeFindRegex("a+?b|a", true, true).hasAnyAlt, true);
  assert.equal(compileSafeFindRegex("a+\\|b", true, true).hasAnyAlt, false);
});

test("Find detects overlapping alternatives only after a branch with an unbounded repeat", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const [overlaps, patterns] of [
    [true, ["(a)+?b|a", "(a)*?b|a", "a+?b|a", "(?:a+?b|a)", "(?:a+?b)|a", "a{1,}?b|a",
      "(?:foo.*?bar(?!ba))|foo", "foo.*?bar(?!ba)|(?:foo)", "(?:foo|cat).*?bar|cat",
      "(foo)?.*?bar|ZZ", "(foo){0,1}.*?bar|ZZ", "(foo)*?bar|ZZ", "(?:|foo).*?bar|ZZ",
      "foo.*?bar(?!ba)|foo", "x|a+?b|a", "a?b+?c|d", "[a-c]+?x|b"]],
    [false, ["a|a+?b", "foo.*?bar(?!ba)|ZZ", "^foo.*?bar|ZZ", "(?<=x)foo.*?bar|ZZ", "\\bfoo.*?bar|ZZ"]],
  ]) {
    for (const pattern of patterns) {
      const result = compileSafeFindRegex(pattern, true, true);
      assert.deepEqual([result.invalidRegex, result.hasUnboundedAltFallback], [false, overlaps], pattern);
    }
  }
  assert.equal(compileSafeFindRegex("a+?b|A", false, true).hasUnboundedAltFallback, true);
  assert.equal(compileSafeFindRegex("a+?b|A", true, true).hasUnboundedAltFallback, false);
  assert.equal(compileSafeFindRegex("a+?b|a", true, false).hasUnboundedAltFallback, false);
});

test("Find checks possible starts of unbounded branches using the query's case mode", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const [pattern, sensitive, yes, no] of [
    ["(?:foo|cat).*?bar|ZZ", true, "fc", "FZ"],
    ["foo.*?bar|ZZ", false, "fFé", "z0"],
    ["é.*?x|Z", true, "é", "eZ"],
    ["\\d+?a|\\s+?b|Z", true, "1 ", "aZ"],
    ["[^b]+?c|b", true, "ac", "b"],
    [".+?a|b", true, "b ", "\n\r"],
  ]) {
    const { mayStartUnbounded } = compileSafeFindRegex(pattern, sensitive, true);
    for (const ch of yes) assert.equal(mayStartUnbounded(ch), true, pattern);
    for (const ch of no) assert.equal(mayStartUnbounded(ch), false, pattern);
  }
  assert.equal(compileSafeFindRegex("foo|bar", true, true).mayStartUnbounded, null);
  assert.equal(compileSafeFindRegex("a+", true, false).mayStartUnbounded, null);
});

test("Find caps cumulative fixed repeats, lookbehind width and work after a repeat", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const pattern of [
    "a?a?a?" + ".{64}".repeat(100) + "\\d", ".{64}".repeat(16), ".{64}".repeat(100) + "\\d+",
    ".{32}\\w{33}", "a?a?a?a+.{64}\\d", "a+.{8}\\d", "a?a?a?a+....\\d",
    "a?a?a?a+(?<=a)!", "a+(?<=a)!", "a+(?<=" + ".".repeat(490) + ")\\d",
    "a+" + ".".repeat(470) + "\\d", "a?a?a?a+" + ".".repeat(470) + "\\d",
    "!" + ".".repeat(31) + "\\w+" + ".".repeat(470) + "\\W", "a?a?a?(?<=a)a+!", "(?<=a)a+!?",
    "(?<!" + "x".repeat(257) + ")foo.*bar", "(?<=" + "[a-z]".repeat(32) + "\\d)b",
    "a+" + "\\w".repeat(32) + "[0-9]",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "^[0-9a-f]{64}$", "^[0-9a-f]{32}$", "\\d{4}-\\d{2}-\\d{2}", ".{32}\\w{32}",
    "START.*END", "Sa+E", "STARTa+END", "https?://[^\\s]+", "(foo|foobar).*", "(ab|ac)+",
    "a+.{8}", "a+" + "\\w".repeat(32), "a?a?a?a+...\\d", "(?<=" + "[a-z]".repeat(32) + ")b",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex], [false, false], pattern);
  }
});

test("Find classifies assertion context and bounds the cost of full-text scans", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const [pattern, regex, assertion, behind, factor] of [
    ["(?<=foo)\\b", false, false, false, 1], ["[\\b]\\\\b", true, false, false, 1],
    ["foo\\B", true, true, false, 1], ["\\bfoo", true, true, false, 1],
    ["foo(?!a)", true, true, false, 1], ["(?=foo)foo", true, true, false, 1],
    ["(?<=x)foo", true, true, true, 1], ["(?<!x)foo", true, true, true, 1],
    ["(a|aa)bc?", true, false, false, 4],
  ]) {
    const result = compileSafeFindRegex(pattern, false, regex);
    assert.deepEqual([result.hasAssertion, result.hasLookbehind, result.backtrackFactor], [assertion, behind, factor], pattern);
  }
  for (const [linear, bounded] of [
    ["\\w{64}", "\\w{64}x"], ["a?b{31}", "a?b{32}"],
    ["^[0-9a-f]{64}$", "[0-9a-f]{64}^"], ["a{64}$", "$a{64}"],
    ["a|b|c|d|e|f|g|h", "a|b|c|d|e|f|g|h|i"],
    ["(?<=" + "x".repeat(16) + ")foo", "(?<=" + "x".repeat(17) + ")foo"],
    ["(?<=x)foo", "(?<=x)fo?o"], ["x".repeat(32) + "a+", "x".repeat(33) + "a+"],
    ["xa+", "x{2}a+"], ["foo\\w+", "\\bfoo\\w+"],
    ["x".repeat(32) + "a+....", "x".repeat(32) + "a+....."],
  ]) {
    for (const [pattern, expected] of [[linear, true], [bounded, false]]) {
      const result = compileSafeFindRegex(pattern, false, true);
      assert.deepEqual([result.invalidRegex, result.isLinear], [false, expected], pattern);
    }
  }
});

test("Find caps the combined cost of ambiguous branches, optional atoms and groups", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const tenBranches = "(a|aa|aaa|aaaa|aaaaa|aaaaaa|aaaaaaa|aaaaaaaa|aaaaaaaaa|aaaaaaaaaa)";
  const nineBranches = "(a|a|a|a|a|a|a|a|a)";
  for (const pattern of [
    "a+" + "a?".repeat(8) + "!", "a?".repeat(8) + "a+!", tenBranches.repeat(2) + "a+!",
    nineBranches.repeat(2) + "!", nineBranches + "{1}" + nineBranches + "{1,1}!",
    "a?".repeat(7), "(a){0,1}".repeat(7), "a{0,1}".repeat(4) + "a+",
    "a+" + "(a)?".repeat(4), "a?".repeat(4) + "(ab|ac)+", "(a|aa)(b|bb)c?d?e+",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex, result.regex], [true, true, null], pattern);
  }
  for (const pattern of [
    "https?://[^\\s]+", "(foo|foobar).*", "(ab|ac)+", "a?".repeat(6), "a?".repeat(3) + "a+",
    "(a|aa){1}(b|bb){1,1}c?d+", "(GET|POST|PUT|DELETE)".repeat(3) + "a+",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.unsafeRegex], [false, false], pattern);
  }
});

test("Find classifies linear scans and real line anchors independently", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  for (const pattern of [
    "\\d{3}", "\\bfoo", "\\Bfoo", "foo\\b", "(?<!x)foo", "(?<=x)foo", "foo(?!x)",
    "^foo", "foo$", "\\d{4}-\\d{2}-\\d{2}", "^[0-9a-f]{32}$", "(GET|POST)", "a?".repeat(3),
    "a+", "\\w+", "foo\\w+", "foo.*", "a{3,}", "Sa+E", "STARTa+END", "foo\\d+bar",
    "[^a]a*E", "x".repeat(32) + "a+E",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.isLinear], [false, true], pattern);
  }
  for (const pattern of [
    "aa+E", "Aa+E", "START.*END", "a+!", "[a-z]+[\\s.-][a-z]+", "a+?", "x.*?", "a{1,3}",
    "Sa{2,}E", "Sa+E{2}", "Sa+\\b", "x".repeat(33) + "a+E", "a?".repeat(4),
    "(ab|ac)+", "(foo)a+", "a|b+", "a+(?=b)", "^a+", "a+$",
  ]) {
    const result = compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([result.invalidRegex, result.isLinear], [false, false], pattern);
  }
  assert.equal(compileSafeFindRegex("Aa+E", true, true).isLinear, true);
  const literal = compileSafeFindRegex("^a+$", false, false);
  assert.deepEqual([literal.isLinear, literal.anchorMode], [true, "none"]);
  for (const [mode, patterns] of Object.entries({
    none: ["a+", "[^$^]", "\\^foo\\$", "[\\]^$]"],
    start: ["^foo", "^(foo|bar)", "^foo\\|bar", "^[a-z]+[\\s.-][a-z]+"],
    end: ["foo$", "(foo|bar)$", "\\\\$", "a+!$"],
    complex: ["^foo$", "^foo|bar", "foo|bar$", "(?!^)foo", "fo^o", "foo$bar", "^^foo", "foo$$"],
  })) {
    for (const pattern of patterns) {
      const result = compileSafeFindRegex(pattern, false, true);
      assert.deepEqual([result.invalidRegex, result.anchorMode], [false, mode], pattern);
    }
  }
});

function checkFindViews(pattern, text, expectedMarks, truncated = false, { treeKey = false, caseSensitive = false } = {}) {
  const { window, marks } = loadFindPreview([text]);
  const expected = {
    current: expectedMarks.length ? 1 : 0, total: expectedMarks.length,
    invalidRegex: false, unsafeRegex: false, truncated,
  };
  const find = () => ({ ...window.__herdrFind(pattern, 0, true, { regex: true, caseSensitive }) });
  assert.deepEqual(find(), expected, "document " + pattern);
  assert.deepEqual(marks(), expectedMarks, pattern);
  for (const payload of [
    { kind: "code", filePath: "/find.txt", text },
    { kind: "table", filePath: "/find.csv", text: "name\n" + text + "\n" },
    { kind: "tree", filePath: "/find.json", text: JSON.stringify(treeKey ? { [text]: 0 } : [text]) },
    { kind: "archive", filePath: "/find.zip", richData: { entries: [{ path: text }] } },
  ]) {
    window.__herdrRender(payload);
    // Data views count matching values, while Code and documents count individual spans.
    const total = payload.kind === "code" ? expected.total : Math.min(1, expected.total);
    assert.deepEqual(find(), { ...expected, total }, payload.filePath + " " + pattern);
    if (payload.kind === "code") assert.deepEqual(marks(), expectedMarks, pattern);
  }
}

function checkWindowedFind(query, text, expectedHits, truncated = true) {
  const { compileSafeFindRegex, scanFindMatches } = loadFindPreview().window.__herdrShared;
  const compiled = compileSafeFindRegex(query, true, true);
  const hits = [];
  const result = scanFindMatches(compiled, text, Date.now() + 250, 90, hits, 2000);
  assert.deepEqual({ ...result }, { matched: expectedHits.length > 0, truncated }, query);
  assert.deepEqual(hits.map((hit) => [...hit]), expectedHits, query);
  const marks = expectedHits.map(([start, end]) => text.slice(start, end));
  checkFindViews(query, text, marks, truncated, { treeKey: true, caseSensitive: true });
}

test("Find scans simple repeating groups directly and suppresses clipped suffixes in later windows", () => {
  for (const [count, size] of [[1792, 2048], [1792, 2049], [1792, 4096], [1791, 2049]]) {
    const expected = [[0, count + 1]];
    checkWindowedFind("(a)+b", ("a".repeat(count) + "b").padEnd(size, "0"), expected, false);
    checkWindowedFind("foo(a|Z)+bar|ZZ", ("fooZZ" + "a".repeat(count - 7) + "bar").padEnd(size, "0"), expected, false);
  }
  const crossing = "a".repeat(1792) + "b";
  checkWindowedFind("(a)+b", crossing.padEnd(4097, "0"), []);
  checkWindowedFind("()()()(a)+b", crossing.padEnd(2049, "0"), []);
  checkWindowedFind("(a)+b", (crossing + "0aab").padEnd(4097, "0"), [[1794, 1797]]);
  // The apparent word boundary at the second slice's left edge must not hide ZZ.
  const falseStart = "0".repeat(1280) + "foo" + "a".repeat(300) + "ZZ" + "a".repeat(210) + "bar";
  checkWindowedFind("\\bfoo.*bar|ZZ", falseStart.padEnd(5000, "0"), [[1583, 1585]]);
});

test("Find recovers an earlier spanning alternative before accepting interior hits", () => {
  const pattern = "foo(a|Z)+bar|ZZ";
  const single = "fooZZ" + "a".repeat(1785) + "bar";
  const double = "fooZZZZ" + "a".repeat(1783);
  for (const size of [4097, 8192]) checkWindowedFind(pattern, single.padEnd(size, "0"), [[0, 1793]]);
  checkWindowedFind("()()" + pattern, single.padEnd(2049, "0"), [[0, 1793]]);
  checkWindowedFind(pattern, (double + "bar").padEnd(4097, "0"), [[0, 1793]]);
  checkWindowedFind(pattern, (double + "bar").padEnd(4095, "0") + "ZZ", [[0, 1793], [4095, 4097]]);
  checkWindowedFind(pattern, (double + "000").padEnd(4097, "0"), [[3, 5], [5, 7]]);
  checkWindowedFind(pattern, single.padEnd(10000, "0"), []);
});

test("Find preserves disjoint grouped alternatives past the verification limit across all five views", () => {
  const { compileSafeFindRegex } = loadFindPreview().window.__herdrShared;
  const text = "0".repeat(1501) + "foo" + "z".repeat(285) + "barbcZZ" + "z".repeat(66000) + "barbc";
  for (const pattern of [
    "(?:foo).*?bar(?!ba)|ZZ", "(foo).*?bar(?!ba)|ZZ", "(?:foo.*?bar(?!ba))|ZZ", "foo.*?bar(?!ba)|(?:ZZ)",
    "()foo.*?bar(?!ba)|ZZ", "(?:foo|dog).*?bar(?!ba)|ZZ",
  ]) {
    assert.equal(compileSafeFindRegex(pattern, true, true).hasUnboundedAltFallback, false, pattern);
    checkWindowedFind(pattern, text, [[1501, 1792], [1794, 1796]]);
  }
  // The c between hits could start the cat branch beyond the verification limit.
  checkWindowedFind("(?:foo|cat).*?bar(?!ba)|ZZ", text, [[1501, 1792]]);
  for (const pattern of ["(?:foo.*?bar(?!ba))|foo", "foo.*?bar(?!ba)|(?:foo)"]) {
    checkWindowedFind(pattern, text, []);
  }
});

test("Find carries unchecked starts across windows and keeps the hit after a recovered span", () => {
  const pattern = "foo(a|Z)+bar|ZZ";
  const span = "foo" + "a".repeat(1533) + "ZZZZ" + "a".repeat(360) + "bar";
  checkWindowedFind(pattern, span.padEnd(4097, "0"), [[0, 1903]]);
  checkWindowedFind(pattern, (span + "ZZ").padEnd(4097, "0"), [[0, 1903], [1903, 1905]]);
  for (const offset of [1534, 1535, 1536, 1537, 1792, 1800]) {
    const body = ("foo".padEnd(offset, "a") + "ZZ").padEnd(1900, "a") + "bar";
    checkWindowedFind(pattern, body.padEnd(4097, "0"), [[0, 1903]]);
  }
  for (const count of [360, 1785, 1786]) {
    const body = "0".repeat(1535) + "fooZZ" + "a".repeat(count) + "bar";
    checkWindowedFind(pattern, (body + "ZZ").padEnd(4097, "0"), [[1535, body.length], [body.length, body.length + 2]]);
  }
});

test("Find withholds interior alternatives when a possible earlier start has an unresolved end", () => {
  const pattern = "foo.*?bar(?!ba)|ZZ";
  const text = (count) => "fooZZ" + "z".repeat(count) + "barbc" + "0".repeat(2000);
  checkWindowedFind(pattern, text(65019), [[0, 65027]]);
  for (const count of [65531, 65532]) checkWindowedFind(pattern, text(count), []);
  checkWindowedFind(pattern, "fooZZZZ" + "z".repeat(66000) + "barbc", []);
  checkWindowedFind("foo(a|Z)+?bar|ZZ", "foo" + "ZZ".repeat(500) + "a".repeat(8000) + "bar", []);
  checkWindowedFind("foo.*?bar|ZZ", "foo" + "ZZ".repeat(500) + "a".repeat(66000) + "bar", []);
  checkWindowedFind("a[^b]+?b|Z", "a" + "Z".repeat(500) + "0".repeat(66000) + "b", []);
});

test("Find checks the deadline between probes and skips disproved starts on retry", () => {
  let clock = 0;
  const { compileSafeFindRegex, scanFindMatches } = loadFindPreview([], () => ++clock).window.__herdrShared;
  const compiled = compileSafeFindRegex("foo.*bar(?!ba)|OK", true, true);
  const text = "000fooOK" + "z".repeat(1781) + "barba" + "0".repeat(3000);
  const probes = [];
  compiled.verifyRegex = new RegExp(compiled.regex.source, "y");
  compiled.verifyRegex.exec = function (input) {
    probes.push(this.lastIndex);
    return RegExp.prototype.exec.call(this, input);
  };
  assert.deepEqual({ ...scanFindMatches(compiled, text, 5, 90) }, { matched: false, truncated: true });
  assert.deepEqual(probes, [0]);
  probes.length = 0;
  assert.deepEqual({ ...scanFindMatches(compiled, text, 100, 90) }, { matched: true, truncated: true });
  assert.deepEqual(probes, [0, 1, 2, 3, 4, 5, 6]);
});

test("Find withholds overlapping lazy alternatives beyond the verification limit", () => {
  const grouped = "a".repeat(8500) + "b" + "0".repeat(1000);
  const plain = "a".repeat(70000) + "b" + "0".repeat(10000);
  for (const pattern of ["(a)+?b|a", "(a)*?b|a"]) checkWindowedFind(pattern, grouped, []);
  for (const pattern of ["a+?b|a", "(?:a+?b|a)", "a{1,}?b|a"]) checkWindowedFind(pattern, plain, []);
  checkWindowedFind("foo.*?bar(?!ba)|foo", "0".repeat(1501) + "foo" + "z".repeat(66000) + "barbc", []);
});

test("Find verifies optional groups, wide bounded repeats and lazy alternatives across windows", () => {
  const left = "0".repeat(1501);
  const right = "0".repeat(3000);
  for (const pattern of ["(?:a+b)?a", "(a+b)?a", "(?:a+b){0,1}a", "(?:a+?b)?a", "(?:(?:a+b))?a"]) {
    checkWindowedFind(pattern, left + "a".repeat(500) + "ba" + right, [[1501, 2003]]);
  }
  checkWindowedFind("(" + "a".repeat(64) + "){1,16}b|a", left + "a".repeat(512) + "b" + right, [[1501, 2014]]);
  checkWindowedFind("a+?b|a", left + "a".repeat(500) + "b" + right, [[1501, 2002]]);
});

test("Find resumes inside a discarded assertion span across all five views", () => {
  const run = "foo" + "z".repeat(285);
  const pattern = "foo.*bar(?!ba)";
  const longer = run + "barba000bar";
  for (const [query, offset, body, expected, start] of [
    [pattern + "|oo", 1500, run + "barba", "oo", 1501],
    ["oo|" + pattern, 1500, run + "barba", "oo", 1501],
    [pattern + "|oo", 1499, run + "barba", "oo", 1500],
    [pattern + "|oo", 1502, run + "barba", "oo", 1503],
    [pattern + "|oo", 3036, run + "barba", "oo", 3037],
    [pattern + "|OK", 1500, "fooOK" + "z".repeat(283) + "barba", "OK", 1503],
    // The provisional match ends exactly at the right edge of the first or second window.
    [pattern + "|oo", 1501, run + "barba", "oo", 1502],
    ["oo|" + pattern, 1501, run + "barba", "oo", 1502],
    [pattern + "|oo", 3037, run + "barba", "oo", 3038],
    ["oo|" + pattern, 3037, run + "barba", "oo", 3038],
    [pattern + "|OK", 1501, "fooOK" + "z".repeat(283) + "barba", "OK", 1504],
    [pattern, 1501, run + "barbc", run + "bar", 1501],
    [pattern + "|oo", 1500, longer + "bc", longer, 1500],
    [pattern + "|oo", 1501, longer + "bc", longer, 1501],
    [pattern + "|oo", 3036, longer + "bc", longer, 3036],
  ]) {
    const text = "0".repeat(offset) + body + "0".repeat(3000);
    checkWindowedFind(query, text, [[start, start + expected.length]]);
  }
});

test("Find resolves greedy endpoints past the assertion context and preserves lazy alternatives", () => {
  const left = "0".repeat(1501);
  const right = "0".repeat(3000);
  const lookahead = left + "foo" + "z".repeat(287) + "x";
  const run = left + "foo" + "z".repeat(285) + "bar";
  const both = run + "bcZZ" + "z".repeat(506) + "barbc" + right;
  const lazyHits = [[1501, 1792], [1794, 1796]];
  checkWindowedFind("foo.*(?=x)", lookahead + "z".repeat(510) + "x" + right, [[1501, 2302]]);
  checkWindowedFind("foo.*(?=x)", lookahead + "z".repeat(511) + "x" + right, [[1501, 2303]]);
  checkWindowedFind("foo.*bar(?!ba)", both, [[1501, 2305]]);
  checkWindowedFind("foo.*bar(?!ba)|ZZ", both, [[1501, 2305]]);
  checkWindowedFind("foo.*?bar(?!ba)|ZZ", both, lazyHits);
  checkWindowedFind("foo.*bar", run + "z".repeat(2000) + "bar" + right, [[1501, 3795]]);
  checkWindowedFind("a+c|a", left + "a".repeat(291) + "c" + right, [[1501, 1793]]);

  const distant = run + "bcZZ" + "z".repeat(66000) + "barbc";
  checkWindowedFind("foo.*(?=x)", lookahead + "z".repeat(66000) + "x", []);
  checkWindowedFind("foo.*bar(?!ba)|ZZ", distant, []);
  checkWindowedFind("foo.*?bar(?!ba)|ZZ", distant, lazyHits);
  // The first bar fails verification and the next one is out of reach, so oo is still inside a possible hit.
  checkWindowedFind("foo.*?bar(?!ba)|oo", run + "ba" + "z".repeat(66000) + "bar", []);
  checkWindowedFind("[a-z]+-[a-z]+", left + "a-b" + "0".repeat(70000), [[1501, 1504]]);
  checkWindowedFind("[a-z]+-[a-z]+", left + "a-b" + "c".repeat(70000), []);
});

test("Find limits greedy verification from the candidate start according to pattern complexity", () => {
  const left = "0".repeat(1501);
  for (const [query, span] of [
    ["foo.*bar", 65536], ["a?foo.*bar", 8192], ["(?<=0)foo.*bar", 8192], ["(foo)+bar", 8192],
  ]) {
    const text = left + "foobar".padEnd(span, "0");
    checkWindowedFind(query, text, [[1501, 1507]]);
    checkWindowedFind(query, text + "0", []);
  }
});

test("Find verifies sliced assertions at the candidate start and marks the genuine end", () => {
  // Tree keys preserve the exact offsets. Displayed string values include JSON quotes.
  const check = (pattern, text, marks) => checkFindViews(pattern, text, marks, true, { treeKey: true });
  const left = "0".repeat(1500);
  const right = "0".repeat(3000);
  const run = "foo" + "z".repeat(285);
  for (const [pattern, validTail] of [["foo.*bar(?!ba)", "bc"], ["foo.*bar(?=b\\b)", "b!"]]) {
    check(pattern, left + run + "barba" + right, []);
    check(pattern, left + run + "bar" + validTail + right, [run + "bar"]);
    const earlier = "FOO" + "z".repeat(20) + "bar";
    const both = (earlier + validTail).padEnd(run.length, "z") + "barba";
    check(pattern, left + both + right, [earlier]);
  }
  // The b and c in barbc are both word characters.
  check("foo.*bar(?=b\\b)", left + run + "barbc" + right, []);
  const longer = run + "barba000bar";
  check("foo.*bar(?!ba)", left + longer + "bc" + right, [longer]);
  check("foo.*bar(?!ba)", "0".repeat(4572) + longer + "bc", [longer]);
  check("^foo.*bar(?!ba)", "foo" + "z".repeat(4345) + "barba" + "0".repeat(1000), []);
  const behind = "(?<!" + "x".repeat(32) + ")foo.*bar";
  check(behind, "x".repeat(1536) + "foozbar" + right, []);
  check(behind + "$", "x".repeat(2500) + "foo" + "z".repeat(2042) + "bar", []);
});

test("Find checks its deadline before sticky verification and preserves case sensitivity", () => {
  let clock = 0;
  const { compileSafeFindRegex, scanFindMatches } = loadFindPreview([], () => ++clock).window.__herdrShared;
  const text = "foo" + "z".repeat(1785) + "barBA" + "0".repeat(3000);
  const compiled = compileSafeFindRegex("foo.*bar(?!ba)", true, true);
  const timedOut = scanFindMatches(compiled, text, 2, 90);
  assert.deepEqual({ ...timedOut }, { matched: false, truncated: true });
  assert.equal(compiled.verifyRegex, undefined);
  const result = scanFindMatches(compiled, text, 100, 90);
  assert.deepEqual({ ...result }, { matched: true, truncated: true });
  assert.equal(compiled.verifyRegex.flags, "y");
  const insensitive = compileSafeFindRegex("foo.*bar(?!ba)", false, true);
  assert.equal(scanFindMatches(insensitive, text, 100, 90).matched, false);
});

test("Find reserves the prior sticky verification cost before starting the next one", () => {
  let clock = 0;
  const { compileSafeFindRegex, scanFindMatches } = loadFindPreview([], () => ++clock).window.__herdrShared;
  const compiled = compileSafeFindRegex("foo.*?bar(?=x)", true, true);
  const hits = [];
  const result = scanFindMatches(compiled, "foobarxfoobarx" + "0".repeat(5000), 6, 90, hits, 2000);
  assert.deepEqual({ ...result }, { matched: true, truncated: true });
  assert.deepEqual(hits.map((hit) => [...hit]), [[0, 6]]);
});

test("Find uses the smaller direct limit for branching, lookbehind and heavy repeating groups", () => {
  for (const [pattern, limit] of [
    ["(a)+", 4096], ["(a)+b", 4096], ["(ab|cd)+", 4096], ["foo(a|Z)+bar|ZZ", 4096],
    ["()(a)+", 2048], ["()()(a)+", 2048], ["(a)+" + ".".repeat(5) + "\\d", 2048],
    ["(a\\B)+...\\d", 2048], ["(a|b|c|d|e)+!", 2048], ["(a)+" + ".".repeat(15) + "\\d", 2048],
    ["()(a)+" + ".".repeat(13) + "\\d", 2048], ["(a()()())+!", 2048], ["(a|b|c|d|e|f|g|h|i|j|k|l|m|n)+!", 2048],
    ["a?foo.*bar", 2048], ["(?<!x)foo.*bar", 2048], ["^a?foo.*bar", 2048],
    ["(?<!x)foo.*bar$", 2048], ["\\bfoo.*bar$", 4096], ["^foo.*bar\\b", 4096],
  ]) {
    for (const size of [limit, limit + 1]) {
      const { window } = loadFindPreview(["0".repeat(size)]);
      const result = window.__herdrFind(pattern, 0, true, { regex: true });
      assert.deepEqual([result.invalidRegex, result.truncated], [false, size > limit], pattern);
    }
  }
  checkFindViews("(?<=x)foo", "x".repeat(5000) + "foo", ["foo"]);
});

test("Find reaches the fourth value after three expensive misses in Table, Tree and Archive", () => {
  const pattern = "()(a)+" + ".".repeat(13) + "\\d";
  for (const n of [4096, 4097]) {
    const values = ["a".repeat(n), "a".repeat(n - 1) + "X", "a".repeat(n - 2) + "XX", "a".repeat(19) + "1"];
    const { window } = loadFindPreview();
    for (const payload of [
      { kind: "table", filePath: "/find.csv", text: "name\n" + values.join("\n") + "\n" },
      { kind: "tree", filePath: "/find.json", text: JSON.stringify(Object.fromEntries(values.map((key) => [key, 0]))) },
      { kind: "archive", filePath: "/find.zip", richData: { entries: values.map((path) => ({ path })) } },
    ]) {
      window.__herdrRender(payload);
      const result = window.__herdrFind(pattern, 0, true, { regex: true });
      assert.deepEqual([result.current, result.total, result.truncated], [1, 1, true], payload.kind + " " + n);
    }
  }
});

test("Find bounds expensive allowed patterns on 64 KiB documents and CSV cells", () => {
  for (const [pattern, text] of [
    ["a?a?a?" + "(?=)".repeat(120) + "(?!)", "a".repeat(65536)],
    ["(?<=" + ".".repeat(16) + ")" + "()".repeat(240) + "!", "a".repeat(65536)],
    ["a?a?a?" + ".".repeat(500) + "\\d", "a".repeat(65536)],
    ["!" + ".".repeat(31) + "\\w+" + ".".repeat(10) + "\\W", "!".repeat(32) + "a".repeat(65504)],
  ]) {
    const { window } = loadFindPreview([text]);
    const compiled = window.__herdrShared.compileSafeFindRegex(pattern, false, true);
    assert.deepEqual([compiled.invalidRegex, compiled.isLinear], [false, false], pattern);
    for (const mode of ["document", "table"]) {
      if (mode === "table") window.__herdrRender({ kind: "table", filePath: "/find.csv", text: "name\n" + text + "\n" });
      const start = Date.now();
      const result = window.__herdrFind(pattern, 0, true, { regex: true });
      assert.ok(Date.now() - start < 250, mode + " " + pattern);
      assert.deepEqual([result.total, result.invalidRegex, result.truncated], [0, false, true], mode + " " + pattern);
    }
  }
});

test("Find preserves entire spans across old window edges in documents and data views", () => {
  for (const count of [255, 256, 4200]) {
    const span = "S" + "a".repeat(count) + "E";
    checkFindViews("Sa+E", "x".repeat(1791) + span + "x".repeat(1000), [span]);
  }
  const span = "START" + "a".repeat(550) + "END";
  for (const pattern of ["STARTa+END", "START.*END"]) {
    checkFindViews(pattern, "x".repeat(1700) + span + "x".repeat(1000), [span]);
  }
  checkFindViews("a+", "x".repeat(1700) + "a".repeat(550) + "x".repeat(1000), ["a".repeat(550)]);
  checkFindViews("a+", "a".repeat(4200), ["a".repeat(4200)]);
  const longSpan = "START" + "a".repeat(3500) + "END";
  const longText = "x".repeat(1700) + longSpan + "x".repeat(1000);
  checkFindViews("STARTa+END", longText, [longSpan]);
  checkFindViews("START.*END", longText, [], true);
  for (const size of [4096, 4097]) {
    const { window, marks } = loadFindPreview([longSpan.padEnd(size, "x")]);
    const result = window.__herdrFind("START.*END", 0, true, { regex: true });
    assert.equal(result.truncated, size > 4096);
    assert.deepEqual(marks(), size === 4096 ? [longSpan] : []);
  }
});

test("Find keeps word boundaries and lookaround context in documents and data views", () => {
  for (const padding of [1000, 4000]) {
    const left = "x".repeat(1792) + "foo" + "x".repeat(padding);
    for (const pattern of ["\\bfoo", "(?<!x)foo"]) checkFindViews(pattern, left, []);
    for (const pattern of ["\\Bfoo", "(?<=x)foo"]) checkFindViews(pattern, left, ["foo"]);
    const right = "x".repeat(2045) + "foo" + "x".repeat(padding);
    for (const pattern of ["foo\\b", "foo(?!x)"]) checkFindViews(pattern, right, []);
  }
  const words = "\\b[a-z]+[\\s.-][a-z]+\\b";
  const prefix = "x".repeat(1536);
  const suffix = "x".repeat(3000);
  checkFindViews(words, prefix + "foo-bar" + suffix, [prefix + "foo-bar" + suffix], true);
  // Each space separates a pair of words, including the runs of padding.
  checkFindViews(words, prefix + " foo-bar " + suffix, [prefix + " foo", "bar " + suffix], true);
  checkFindViews(words, "0".repeat(1536) + " foo-bar " + "0".repeat(3000), ["foo-bar"], true);
  checkFindViews("(?<!x)foo.*!", prefix + "foo!" + suffix, [], true);
  checkFindViews("(?<=x)foo.*!", prefix + "foo!" + suffix, ["foo!"], true);
});

test("document Find resumes adjacent matches at the last accepted end", () => {
  const opts = { regex: true };
  for (const offset of [1790, 1791, 3583]) {
    const { window, marks } = loadFindPreview(["x".repeat(offset) + "123456" + "z".repeat(350)]);
    const first = window.__herdrFind("\\d{3}", 0, true, opts);
    const next = window.__herdrFind("\\d{3}", 1, false, opts);
    assert.deepEqual([first.current, first.total, first.truncated, next.current, next.truncated], [1, 2, false, 2, false]);
    assert.deepEqual(marks(), ["123", "456"]);
  }
  for (const [pattern, text, expected] of [
    ["[a-z]+-[a-z]+", "0".repeat(1535) + "a-b c-d" + "0".repeat(3000), ["a-b", "c-d"]],
    ["[a-z]+-[a-z]+", "x".repeat(1535) + "a-b c-d" + "x".repeat(3000), ["x".repeat(1535) + "a-b", "c-d" + "x".repeat(3000)]],
    ["[a-z]+-[a-z]+", "x".repeat(1535) + "a-b c-d" + "x".repeat(70000), ["x".repeat(1535) + "a-b"]],
    ["\\d{3}|Z.*!", "x".repeat(1535) + "123456" + "z".repeat(3000), ["123", "456"]],
  ]) {
    const { window, marks } = loadFindPreview([text]);
    const result = window.__herdrFind(pattern, 0, true, opts);
    assert.deepEqual([result.total, result.truncated], [expected.length, true], pattern);
    assert.deepEqual(marks(), expected, pattern);
  }
});

test("Find bounds non-linear anchors at the true ends of long documents and CSV cells", () => {
  const pair = "[a-z]+[\\s.-][a-z]+";
  const letters = "a".repeat(65536);
  const padding = "0".repeat(32768);
  for (const [pattern, text, expected] of [
    [pair + "$", letters, []], ["^x|" + pair, letters, []], ["(?!^)" + pair, letters, []],
    ["a+!$", letters, []], ["^" + pair, letters, []],
    ["^" + pair, "foo-bar" + padding, ["foo-bar"]], ["^" + pair, padding + "foo-bar", []],
    [pair + "$", padding + "foo-bar", ["foo-bar"]], [pair + "$", "foo-bar" + padding, []],
    ["^x|" + pair, "x" + padding + "foo-bar", []],
    ["\\bfoo.*bar$", "x".repeat(904) + "foo" + "z".repeat(4090) + "bar", []],
    ["^foo.*bar\\b", "foo" + "z".repeat(4090) + "bar" + "x".repeat(904), []],
  ]) {
    const { window, marks } = loadFindPreview([text]);
    for (const mode of ["document", "table"]) {
      if (mode === "table") window.__herdrRender({ kind: "table", filePath: "/find.csv", text: "name\n" + text + "\n" });
      const start = Date.now();
      const result = window.__herdrFind(pattern, 0, true, { regex: true });
      assert.ok(Date.now() - start < 250, mode + " " + pattern);
      assert.deepEqual([result.total, result.invalidRegex, result.truncated], [expected.length, false, true], mode + " " + pattern);
      if (mode === "document") assert.deepEqual(marks(), expected, pattern);
    }
  }
  const { window: qAnchorWin } = loadFindPreview();
  assert.equal(qAnchorWin.__herdrShared.compileSafeFindRegex("^?foo", true, true).invalidRegex, true, "quantified ^? is rejected as invalid syntax");
});

test("document Find bounds long blocks and marks straddling matches once", () => {
  const opts = { regex: true };
  const { window, marks } = loadFindPreview(["a".repeat(24576), "foo-bar"]);
  const complete = { current: 1, total: 1, invalidRegex: false, unsafeRegex: false, truncated: false };
  for (const pattern of ["[a-z]+[\\s.-][a-z]+", "[a-z]+[\\d-][a-z]+", "\\w+[-\\s]\\w+"]) {
    const start = Date.now();
    assert.deepEqual({ ...window.__herdrFind(pattern, 0, true, opts) }, { ...complete, truncated: true }, pattern);
    assert.ok(Date.now() - start < 250, pattern);
    assert.deepEqual(marks(), ["foo-bar"], pattern);
  }
  for (const [pattern, text, marked] of [
    ["foo-[a-z]+", "a".repeat(2044) + "foo-bar" + "z".repeat(500), "foo-bar" + "z".repeat(500)],
    ["a+z", " ".repeat(1788) + "aaaaaaz" + " ".repeat(500), "aaaaaaz"],
    ["[$^]foo", "a".repeat(2047) + "$foo" + "z".repeat(500), "$foo"],
    ["\\^foo", "a".repeat(2047) + "^foo" + "z".repeat(500), "^foo"],
  ]) {
    const fixture = loadFindPreview([text]);
    assert.deepEqual({ ...fixture.window.__herdrFind(pattern, 0, true, opts) }, complete, pattern);
    assert.deepEqual(fixture.marks(), [marked], pattern);
  }
  const anchored = loadFindPreview(["a".repeat(1792) + "foo" + "z".repeat(256)]);
  for (const pattern of ["^foo", "foo" + "z".repeat(253) + "$"]) {
    assert.equal(anchored.window.__herdrFind(pattern, 0, true, opts).total, 0, pattern);
  }
});

test("document Find reports partial scans, preserves them when stepping, and clears them on reset", () => {
  const opts = { regex: true };
  const { window } = loadFindPreview(["foo ".repeat(2001)]);
  for (const options of [opts, {}]) {
    const capped = window.__herdrFind("foo", 0, true, options);
    const next = window.__herdrFind("foo", 1, false, options);
    assert.deepEqual([capped.current, capped.total, capped.truncated], [1, 2000, true]);
    assert.deepEqual([next.current, next.total, next.truncated], [2, 2000, true]);
  }
  assert.equal(window.__herdrFind("[", 0, true, opts).truncated, false);
  assert.equal(window.__herdrFind("", 0, true, opts).truncated, false);

  let clock = 0;
  // The first window costs 62 ms, leaving 28 ms for the next one. Later blocks still get searched.
  const partial = loadFindPreview(["a".repeat(2000) + "foo-slowbar" + "a".repeat(3000), "foo-bar"], () => clock += 31);
  const laterHit = partial.window.__herdrFind("foo-.*bar", 0, true, opts);
  assert.deepEqual([laterHit.current, laterHit.total, laterHit.truncated], [1, 1, true]);
  assert.deepEqual(partial.marks(), ["foo-bar"]);
  for (const [blocks, truncated] of [[["foo"], false], [["foo", "foo"], true]]) {
    const fixture = loadFindPreview(blocks, () => clock += 100);
    const res = fixture.window.__herdrFind("^foo$", 0, true, opts);
    assert.deepEqual([res.total, res.truncated], [1, truncated]);
  }
});

test("Find enforces deadlines during direct scans with repeated zero-width matches", () => {
  let clock = 0;
  const text = "a".repeat(100) + "end";
  const { window } = loadFindPreview([text], () => clock += 10);
  for (const mode of ["document", "table"]) {
    if (mode === "table") window.__herdrRender({ kind: "table", filePath: "/find.csv", text: "name\n" + text + "\n" });
    const result = window.__herdrFind("(?=a)|end", 0, true, { regex: true });
    assert.deepEqual([result.total, result.invalidRegex, result.truncated], [0, false, true], mode);
  }
});

test("data Find reports value and hit caps in results and table findSync", () => {
  const opts = { regex: true };
  const longValue = "a".repeat(24576) + "foo-bar";
  const fixtures = [
    { kind: "table", filePath: "/find.csv", text: "name\n" + longValue + "\nfoo-bar\n" },
    { kind: "tree", filePath: "/find.json", text: JSON.stringify([longValue, "foo-bar"]) },
    { kind: "archive", filePath: "/find.zip", richData: { entries: [{ path: longValue }, { path: "foo-bar" }] } },
  ];
  for (const payload of fixtures) {
    let clock = 0;
    let tick = 0;
    const { window, posted } = loadFindPreview([], () => clock += tick);
    window.__herdrRender(payload);
    const complete = window.__herdrFind("foo-bar", 0, true, opts);
    assert.deepEqual([complete.total, complete.truncated], [2, false], payload.kind);
    const pattern = "foo-.*bar";
    const bounded = window.__herdrFind(pattern, 0, true, opts);
    assert.deepEqual([bounded.total, bounded.truncated], [2, true], payload.kind);
    tick = 10;
    const partial = window.__herdrFind(pattern, 0, true, opts);
    const step = window.__herdrFind(pattern, 1, false, opts);
    assert.deepEqual([partial.total, partial.truncated, step.truncated], [1, true, true], payload.kind);
    if (payload.kind === "table") {
      window.__herdrCommand("table.clearSort");
      assert.equal(posted.findLast((msg) => msg.type === "findSync")?.truncated, true);
    }
    assert.equal(window.__herdrFind("[", 0, true, opts).truncated, false, payload.kind);
    assert.equal(window.__herdrFind("", 0, true, opts).truncated, false, payload.kind);
  }
  const { window } = loadFindPreview([], () => 0);
  window.__herdrRender({ kind: "table", filePath: "/cap.csv", text: "name\n" + "foo\n".repeat(5001) });
  const capped = window.__herdrFind("foo", 0, true);
  assert.deepEqual([capped.total, capped.truncated], [5000, true]);
});

test("last drawable slot starts one bounded handback until Herdr becomes active or 1200 ms elapse", async () => {
  let now = 100;
  const win = { platform: "macos", visible: true, active: false };
  const { mod, store } = await loadNativeDock({ Date: { now: () => now }, window: win, sharedInit: { layout: "echo" } });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.started = true;
  ctrl.publish = async () => {};
  const key = mod.NATIVE_KEYBOARD_KEY;
  ctrl.handleCommand("keyboard-on");
  now = 500;
  ctrl.update();
  assert.equal(ctrl.handoff, true);
  for (now of [1000, 1500, 1699]) {
    ctrl.handleCommand("keyboard-to-herdr");
    ctrl.update();
    assert.equal(ctrl.keyboardAt, 500);
    assert.equal(store.get(key), true);
  }
  now++;
  ctrl.update();
  assert.equal(store.has(key), false);
  ctrl.handleCommand("keyboard-on");
  ctrl.update();
  win.active = true;
  ctrl.update();
  assert.equal(store.has(key), false);
  ctrl.handleCommand("keyboard-on");
  ctrl.update();
  assert.equal(store.has(key), false, "already active with no slots");
});

test("keyboard-on survives makeKey and an unchanged live report until release or session loss", async () => {
  let now = 100;
  const win = { platform: "macos", visible: true, active: true };
  const { mod, store, files } = await loadNativeDock({ Date: { now: () => now }, window: win, sharedInit: { layout: "echo" } });
  const ctrl = new mod.NativePreviewHostController();
  const key = mod.NATIVE_KEYBOARD_KEY;
  ctrl.started = true;
  ctrl.dir = "/mock";
  ctrl.publish = async () => {};
  ctrl.handleCommand("keyboard-on");
  mod.rememberDockSlot("v", { kind: "code", tab: "t1", pane: "p1", size: { width: 800, height: 610 } });
  const report = async (run, keyboardClaimed = true) => {
    files.set("/mock/state.json", JSON.stringify({ run, pid: 22, hostPid: 33, keyboardClaimed }));
    await ctrl.readHostState();
  };
  await report("first", false);
  now += 1199;
  ctrl.update();
  assert.equal(store.get(key), true, "Herdr still active before makeKey");
  await ctrl.stateReadToken.promise;
  win.active = false;
  await report("first");
  now += 5500;
  ctrl.update();
  assert.equal(store.get(key), true, "confirmed keyboard ownership does not expire between reads");
  await ctrl.stateReadToken.promise;
  assert.equal(ctrl.reportAt, now);
  ctrl.update();
  await ctrl.stateReadToken.promise;
  assert.equal(store.get(key), true, "unchanged state keeps Files active");
  await report("first", false);
  ctrl.reconcileKeyboard(win, [{}]);
  assert.equal(store.has(key), false, "helper released keyboard");
  ctrl.handleCommand("keyboard-on");
  await report("first");
  win.active = true;
  now += 1200;
  ctrl.reconcileKeyboard(win, [{}]);
  assert.equal(store.has(key), false, "Herdr remained active through confirmation");
  win.active = false;
  ctrl.handleCommand("keyboard-on");
  await report("first");
  files.delete("/mock/state.json");
  await ctrl.readHostState();
  assert.equal(store.get(key), true, "a single missing report is transient");
  now += 1500;
  await ctrl.readHostState();
  assert.equal(store.has(key), false, "missing state cannot sustain a claim");
  ctrl.handleCommand("keyboard-on");
  await report("second");
  ctrl.handleCommand("keyboard-to-herdr");
  await report("third");
  assert.equal(store.has(key), false);
  assert.equal(ctrl.handoff, false);
  ctrl.handleCommand("keyboard-on");
  ctrl.handleCommand("keyboard-off");
  assert.equal(store.has(key), false);
  ctrl.handleCommand("keyboard-on");
  files.set("/mock/state.json", "{invalid");
  await ctrl.readHostState();
  assert.equal(store.has(key), false);
  ctrl.handleCommand("keyboard-on");
  store.set("echo-browser.has-keyboard", true);
  ctrl.update();
  assert.equal(store.has(key), false);
  assert.equal(store.get("echo-browser.has-keyboard"), true);
  await ctrl.retire();
  assert.deepEqual([ctrl.reportRun, ctrl.reportAt, ctrl.reportKey, ctrl.handoff], [null, 0, false, false]);
});

async function readyKeyboard() {
  let now = 50;
  const win = { platform: "macos", visible: true, active: false };
  const report = JSON.stringify({ run: "same", pid: 22, hostPid: 33, keyboardClaimed: true });
  const env = await loadNativeDock({
    Date: { now: () => now }, window: win, sharedInit: { layout: "echo" },
    files: { "/mock/state.json": report, "/mock/pid": "22" },
  });
  const { mod, store, higUi, files } = env;
  mod.rememberDockSlot("v", { kind: "code", tab: "t1", pane: "p1", size: { width: 800, height: 610 } });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.dir = "/mock";
  ctrl.started = true;
  ctrl.handleCommand("keyboard-on");
  await ctrl.readHostState();
  const tick = async (ms, state = report) => {
    now += ms;
    files.set("/mock/state.json", state);
    ctrl.update();
    await ctrl.stateReadToken.promise;
    await ctrl.publishPromise;
  };
  const claimed = expected => {
    assert.equal(store.get(mod.NATIVE_KEYBOARD_KEY), expected || undefined, String(now));
    assert.equal(higUi.activeWindow(), expected, String(now));
  };
  claimed(true);
  return { ...env, ctrl, win, tick, claimed, advance: ms => now += ms };
}

test("ready keyboard survives a transient fault, recovers after expiry and stays live on identical reads", async () => {
  const { tick, claimed } = await readyKeyboard();
  for (const fault of [() => Promise.reject(new Error("I/O")), () => null, () => "{bad"]) {
    await tick(100, fault());
    claimed(true);
    await tick(100);
    claimed(true);
    await tick(1500, fault());
    claimed(false);
    await tick(150);
    claimed(true);
  }
  for (let i = 0; i < 80; ++i) {
    await tick(150);
    claimed(true);
  }
});

test("hung ready read expires despite live PID, retries and discards late replies", async () => {
  const { ctrl, files, advance, claimed, execCalls, tick } = await readyKeyboard();
  let finish;
  files.set("/mock/state.json", new Promise(resolve => { finish = resolve; }));
  advance(100);
  ctrl.update();
  const hung = ctrl.stateReadToken;
  ctrl.handleCommand("dock-state-sync");
  await ctrl.publishPromise;
  assert.ok(execCalls.some(c => c.bin === "/bin/kill" && c.args[1] === "22"));
  for (let i = 0; i < 12; i++) {
    advance(150);
    ctrl.update();
    await ctrl.publishPromise;
  }
  claimed(false);
  assert.notEqual(ctrl.stateReadToken, hung);
  assert.ok(ctrl.started);
  await tick(1500);
  claimed(true);
  assert.equal(ctrl.stateReadToken, null);
  finish(JSON.stringify({ run: "late", pid: 22, hostPid: 33, keyboardClaimed: false }));
  await hung.promise;
  assert.equal(ctrl.reportRun, "same");
  claimed(true);
});

test("stale claims cannot undo explicit release, handoff, Browser takeover, activation or run change", async () => {
  const { ctrl, store, win, tick, claimed } = await readyKeyboard();
  const browser = "echo-browser.has-keyboard";
  for (const expired of [false, true]) {
    for (const reason of ["keyboard-off", "keyboard-to-herdr", "browser", "host", "run", "native-preview-off"]) {
      ctrl.handleCommand("keyboard-on");
      await tick(150);
      claimed(true);
      if (expired) {
        await tick(1500, null);
        claimed(false);
      }
      if (reason === "browser") store.set(browser, true);
      else if (reason === "host") win.active = true;
      else if (reason === "run") await tick(150, JSON.stringify({ run: "other", pid: 22, hostPid: 33, keyboardClaimed: true }));
      else ctrl.handleCommand(reason);
      await tick(1200);
      store.delete(browser);
      win.active = false;
      claimed(false);
      if (reason === "native-preview-off") ctrl.handleCommand("native-preview-on");
      await tick(150);
      claimed(false);
    }
  }
  ctrl.handleCommand("keyboard-on");
  await tick(150);
  claimed(true);
});

test("a dead helper PID retires even a confirmed keyboard claim", async () => {
  const { mod, store, execCalls } = await loadNativeDock({
    files: { "/mock/pid": "22", "/mock/state.json": JSON.stringify({ run: "first", pid: 22, hostPid: 33, keyboardClaimed: true }) },
    onExec: bin => ({ code: bin === "/bin/kill" ? 1 : 0 }),
  });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.started = true;
  ctrl.dir = "/mock";
  ctrl.handleCommand("keyboard-on");
  await ctrl.readHostState();
  assert.equal(ctrl.reportKey, true);
  await ctrl.publish({ slots: [{ id: "v" }] });
  assert.ok(execCalls.some(c => c.bin === "/bin/kill" && c.args[1] === "22"));
  assert.equal(ctrl.started, false);
  assert.equal(store.has(mod.NATIVE_KEYBOARD_KEY), false);
  assert.equal(ctrl.reportKey, false);
});

test("exact lower split ignores background tab order, excludes a zoomed sibling and relearns y-only changes", async () => {
  const root = makeLayout();
  const host = { x: 20, y: 40, width: 1400, height: 900 };
  const siblings = [{ tab: "t1", pane: "top", mod: "terminal" }, { tab: "t1", pane: "p1", mod: "echo-files" }];
  const env = await loadNativeDock({ layout: root, hostBounds: host, panes: [...siblings, { tab: "other", pane: "shell" }],
    sharedInit: { layout: "echo" } });
  const { mod, store } = env;
  const ctrl = new mod.NativePreviewHostController();
  const register = (local, y) => {
    const order = mod.paneOrder(local);
    const { key } = mod.geometryKeys(root, { host, zoom: 1, fullscreen: false, inspectorWidth: null, order });
    const size = { width: 1130, height: 320 };
    mod.rememberDockSlot("v", { tab: "t1", pane: "p1", kind: "code", size,
      bounds: { ...size, window: host, x: 260, y, key } });
  };
  register(siblings, 550);
  assert.equal(ctrl.collectSlots()[0].bottom, 30);
  siblings[0].zoomed = true;
  register(siblings, 550);
  assert.equal(ctrl.collectSlots().length, 0, "matching exact bounds cannot bypass zoom");
  env.setPanes([siblings[1]]);
  for (const y of [130, 165]) {
    register([siblings[1]], y);
    ctrl.collectSlots();
    assert.equal(store.get(mod.DOCK_CORNER_KEY).y, y);
  }
});

test("stale batches are collected again after session setup and write conflicts", async () => {
  let release;
  let conflict = true;
  const env = await loadNativeDock({
    sharedInit: { layout: "echo" },
    onWriteTextFile: (_, body) => {
      assert.ok(!body.includes("/repo/old.md"));
      if (conflict) {
        conflict = false;
        env.mod.forgetDockSlot("v");
        throw new Error("write conflict");
      }
    },
  });
  const { mod } = env;
  const ctrl = new mod.NativePreviewHostController();
  ctrl.dir = "/mock";
  ctrl.started = true;
  ctrl.checkAt = Infinity;
  ctrl.ensureSessionDir = () => new Promise(resolve => { release = resolve; });
  mod.rememberDockSlot("v", { tab: "t1", pane: "p1", kind: "markdown", filePath: "/repo/old.md", size: { width: 800, height: 610 } });
  ctrl.update();
  mod.rememberDockSlot("v", { filePath: "/repo/new.md" });
  release(ctrl.dir);
  await ctrl.publishPromise;
  assert.equal(conflict, false);
  assert.equal(env.written.length, 1);
  assert.deepEqual(JSON.parse(env.written[0].text).slots, []);
});

test("dock state changes wake viewers for each new link or helper run", async () => {
  const calls = [];
  const { mod, files } = await loadNativeDock({ run: name => calls.push(name) });
  const ctrl = new mod.NativePreviewHostController();
  ctrl.dir = "/mock";
  for (const [run, seq, visible] of [["a", 4, true], ["a", 4, false], ["b", 1, true], ["b", 2, true]]) {
    files.set("/mock/state.json", JSON.stringify({ pid: 1, hostPid: 2, run, pendingLinks: { v: { seq } }, visibleSlots: visible ? ["v"] : [] }));
    await ctrl.readHostState(true);
  }
  assert.deepEqual(calls, Array(3).fill(mod.MOD_NAME + ".sync-viewers"));
});
