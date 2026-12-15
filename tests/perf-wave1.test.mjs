import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, find, findAll, flushMicrotasks, mountHigUi, ok, plain } from "./e2e/harness.mjs";
import { element, find as findFixture, fixture } from "../mods/echo-chrome/tests/fixture.mjs";

test("hig-ui cachedGradient caches repeated internal paints while keeping gradient() uncached", async () => {
  let gradientCalls = 0;
  const ui = await fixture({
    linearGradient: (angle, from, to) => {
      gradientCalls++;
      return { angle, from, to, seq: gradientCalls };
    },
  });
  const { palette, gradient, glassSurface, specularHighlight, crystalPill } = ui.helpers;
  const t = palette();

  const g1 = gradient(180, "#ff0000", "#0000ff");
  const g2 = gradient(180, "#ff0000", "#0000ff");
  assert.notEqual(g1, g2);
  assert.equal(gradientCalls, 2);

  glassSurface(element(), t, 14, "toolbar");
  specularHighlight(t, 14);
  crystalPill(element(), t, 14);
  const afterFirst = gradientCalls;
  assert.ok(afterFirst > 2);

  // Repeat identical renders: internal paints must hit cachedGradient with zero extra allocations.
  glassSurface(element(), t, 14, "toolbar");
  specularHighlight(t, 14);
  crystalPill(element(), t, 14);
  assert.equal(gradientCalls, afterFirst);
});

test("hig-ui GlassTransition preserves outgoing rim paint across 8-color FIFO boundary, clear(), and Tabs teardown", async () => {
  const ui = await fixture();
  const { GlassTransition, palette } = ui.helpers;
  const transition = new GlassTransition();

  ui.look.dark = false;
  ui.data.set(ui.systemKey, { increaseContrast: true });
  const renderWithBorder = border => {
    const t = { ...palette(), border };
    return transition.render("card", element().id("body"), t, 14, "fill");
  };

  // Exact 8-color prefix (0..7), revisit 0, then transition to 8 — fails FIFO-8 eviction, passes direct tracking.
  for (let i = 0; i < 8; i++) renderWithBorder(`#00000${i}`);
  renderWithBorder("#000000");
  const crossfade = renderWithBorder("#000008");
  const prevEdge = findFixture(crossfade, "card-edge-previous");
  const liveEdge = findFixture(crossfade, "card-edge-live");
  assert.ok(prevEdge, "outgoing rim is rendered during crossfade");
  assert.ok(liveEdge, "incoming rim is rendered during crossfade");
  assert.equal(prevEdge.childrenList[0].childrenList[0].styles.border_color[0], "#000000",
    "outgoing rim paints the actual previous border (#000000), not the incoming border (#000008)");
  assert.equal(liveEdge.childrenList[0].childrenList[0].styles.border_color[0], "#000008");

  // clear() resets active transition while Crossfade retains its current key (#000008);
  // transitioning next to #000001 must still paint #000008 as the outgoing rim.
  transition.clear();
  assert.equal(transition.previousLook, null);
  const afterClear = renderWithBorder("#000001");
  const prevAfterClear = findFixture(afterClear, "card-edge-previous");
  assert.ok(prevAfterClear);
  assert.equal(prevAfterClear.childrenList[0].childrenList[0].styles.border_color[0], "#000008");
  assert.equal(findFixture(afterClear, "card-edge-live").childrenList[0].childrenList[0].styles.border_color[0], "#000001");

  // Tabs teardown must invoke material.clear() so previousLook is released on close.
  const tabsEnv = createHostEnv();
  const tabs = await tabsEnv.mount("echo-tabs");
  tabs.render();
  tabsEnv.setTheme("echo-light");
  tabs.render();
  assert.ok(tabs.view.material.previousLook);
  tabs.close();
  assert.equal(tabs.view.material.previousLook, null);
});

test("hig-ui title/shortcut caches stay accurate across keys and platforms, and scroll thumb ticks at 60 Hz and self-cancels when quiet", async () => {
  const { env, higUi } = await mountHigUi("echo-dark");
  const { cleanAgentTitle, agentTitleIsPath, shortcut, trackScrollThumb } = higUi;
  const claude = { key: "claude", name: "Claude Code", agent: true };
  const codex = { key: "codex", name: "Codex", agent: true };

  assert.equal(cleanAgentTitle("⠋ claude: Fix auth", claude, "claude"), "Fix auth");
  assert.equal(cleanAgentTitle("⠋ claude: Fix auth", claude, "claude"), "Fix auth");
  assert.equal(cleanAgentTitle("⠋ claude: Fix auth", codex, "codex"), "claude: Fix auth");

  assert.equal(agentTitleIsPath("claude: ~/repo/src", claude, "claude"), true);
  assert.equal(agentTitleIsPath("claude: ~/repo/src", claude, "claude"), true);
  assert.equal(agentTitleIsPath("claude: Fix auth", claude, "claude"), false);

  assert.equal(shortcut("cmd-shift-k"), "⇧⌘K");
  assert.equal(shortcut("cmd-shift-k"), "⇧⌘K");
  env.windowState.platform = "linux";
  assert.equal(shortcut("cmd-shift-k"), "cmd-shift-k");
  env.windowState.platform = "macos";
  assert.equal(shortcut("cmd-shift-k"), "⇧⌘K");

  // Exercise actual 16ms ticks through motion and 180ms of quiet self-cancellation.
  let offsetY = 0;
  const handle = {
    offset: () => ({ x: 0, y: offsetY }),
    content_size: () => ({ width: 200, height: 600 }),
    viewport_size: () => ({ width: 200, height: 200 }),
  };
  const view = {};
  let notifies = 0;
  const timers = [];
  const fakeCx = {
    notify() { notifies++; },
    timer: {
      every(ms, cb) {
        const t = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        timers.push(t);
        return t;
      },
    },
  };
  trackScrollThumb(view, "demo-scroll", handle, fakeCx);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 16);
  const state = view._scrollThumbState.get("demo-scroll");
  assert.equal(state.active, true);
  const startNotifies = notifies;

  // Motion tick notifies the thumb.
  env.now += 16;
  offsetY = -40;
  timers[0].cb(fakeCx);
  assert.equal(notifies, startNotifies + 1);
  assert.equal(timers[0].cancelled, false);

  // Quiet for >180 ms self-cancels the 60 Hz timer and deactivates the thumb.
  env.now += 200;
  timers[0].cb(fakeCx);
  assert.equal(timers[0].cancelled, true);
  assert.equal(state.active, false);
  assert.equal(state.timer, null);
});

test("git Graph bounds cached graphCell paths, invalidates on geometry/palette/dim/segment changes, and reuses continuation geometry across color changes", async () => {
  const env = createHostEnv({ checking: true });
  const mounted = await env.mount("echo-git", { role: "graph" });
  const graph = mounted.view.part;
  const row = {
    lane: 1,
    segments: [
      [0, 0, 0, 1, 0, false],
      [1, 0, 2, 1, 1, false],
      [2, 0, 2, 1, 2, true],
    ],
  };
  const commit = { head: false, uncommitted: false };
  const colors = ["#5e9eff", "#5ad19a", "#f2b866"];
  const t = { dim: "#888888", background: "#111111" };

  let rowHCalls = 0;
  let currentRowH = 28;
  let currentScale = 1;
  graph.rowH = () => { rowHCalls++; return currentRowH; };
  graph.pathScale = () => currentScale;

  const first = graph.graphCell(row, commit, colors, t, 80);
  assert.equal(rowHCalls, 1, "graphCell reads rowH() once per call");
  const firstEntry = graph._cellPathCache.get(row);
  assert.ok(firstEntry);
  assert.deepEqual(plain(firstEntry.items.map(i => i.color)), ["#5e9eff", "#5ad19a", "#888888"]);
  assert.deepEqual(plain(firstEntry.items[0].path.commands), [["move_to", 12, 0], ["line_to", 12, 28]]);
  assert.deepEqual(plain(firstEntry.items[2].path.commands[0]), ["dash_array", [3, 3]]);

  const second = graph.graphCell(row, commit, colors, t, 80);
  assert.equal(rowHCalls, 2);
  assert.equal(graph._cellPathCache.get(row).items, firstEntry.items, "identical graphCell reuses cached built paths");
  assert.equal(first.childrenList[0].path, second.childrenList[0].path);

  // Changing rowH updates coordinates and invalidates cache.
  currentRowH = 32;
  graph.graphCell(row, commit, colors, t, 80);
  assert.deepEqual(plain(graph._cellPathCache.get(row).items[0].path.commands), [["move_to", 12, 0], ["line_to", 12, 32]]);

  // Changing pathScale updates scaled coordinates and dash lengths.
  currentScale = 1.5;
  graph.graphCell(row, commit, colors, t, 80);
  assert.deepEqual(plain(graph._cellPathCache.get(row).items[0].path.commands), [["move_to", 18, 0], ["line_to", 18, 48]]);
  assert.deepEqual(plain(graph._cellPathCache.get(row).items[2].path.commands[0]), ["dash_array", [4.5, 4.5]]);

  // Changing t.dim invalidates and repaints dashed segments.
  graph.graphCell(row, commit, colors, { ...t, dim: "#aaaaaa" }, 80);
  assert.equal(graph._cellPathCache.get(row).items[2].color, "#aaaaaa");

  // Changing ordered palette colors invalidates and repaints solid segments.
  const altColors = ["#ff5555", "#55ff55", "#5555ff"];
  graph.graphCell(row, commit, altColors, t, 80);
  assert.deepEqual(plain(graph._cellPathCache.get(row).items.map(i => i.color)), ["#ff5555", "#55ff55", "#888888"]);

  // Changing segments reference invalidates cache.
  const beforeSeg = graph._cellPathCache.get(row).items;
  row.segments = [...row.segments];
  graph.graphCell(row, commit, altColors, t, 80);
  assert.notEqual(graph._cellPathCache.get(row).items, beforeSeg);

  // Bounded at 256 rows across large history; revisiting an evicted row rebuilds cleanly.
  const manyRows = Array.from({ length: 300 }, (_, i) => ({
    lane: 0,
    segments: [[0, 0, 0, 1, i % 3, false]],
  }));
  for (const r of manyRows) graph.graphCell(r, commit, colors, t, 80);
  assert.equal(graph._cellPathCache.size, 256);
  assert.equal(graph._cellPathCache.has(manyRows[0]), false);
  const rebuilt = graph.graphCell(manyRows[0], commit, colors, t, 80);
  assert.ok(rebuilt.childrenList[0].path);
  assert.equal(graph._cellPathCache.size, 256);

  // continuation() reuses path geometry across color-only changes and invalidates on height/scale.
  currentScale = 1;
  const c1 = graph.continuation(row, 80, 44, colors, t);
  const cColor = graph.continuation(row, 80, 44, altColors, { ...t, dim: "#cccccc" });
  assert.equal(c1.childrenList.length, 3);
  assert.equal(c1.childrenList[0].path, cColor.childrenList[0].path, "color change reuses rail path geometry");
  assert.equal(c1.childrenList[2].path, cColor.childrenList[2].path);
  assert.equal(cColor.childrenList[0].background, "#ff5555");
  assert.equal(cColor.childrenList[2].background, "#cccccc");

  const cTall = graph.continuation(row, 80, 60, colors, t);
  assert.notEqual(c1.childrenList[0].path, cTall.childrenList[0].path);
  currentScale = 2;
  const cZoom = graph.continuation(row, 80, 44, colors, t);
  assert.notEqual(c1.childrenList[0].path, cZoom.childrenList[0].path);
  assert.deepEqual(plain(cZoom.childrenList[2].path.commands[0]), ["dash_array", [6, 6]]);

  mounted.close();
  assert.equal(graph._cellPathCache.size, 0);
  assert.equal(graph._contPathCache.size, 0);
});

test("Browser controller sleeps cleanly, wakes via recorded reactive dependencies, requires ready local layout before pruning, guards Linux/absent-window commands, and harness enforces writeTextFile CAS", async () => {
  const env = createHostEnv({
    machines: [
      { name: null, layout: "loading" },
      { name: "nuc", layout: "ready" },
    ],
    spaces: [
      { id: "nuc/s2", active: false, machine: "nuc", tabs: [{ id: "nuc/t2", active: true }] },
    ],
    panes: [{ pane: "nuc/p2", tab: "nuc/t2", terminal: "nuc/term-2", focused: false }],
    sharedInit: {},
  });

  // Dependency-driven reactive host simulator: records reads during each render and re-renders
  // the controller ONLY when a dependency read by the previous render actually mutates.
  let tracking = false;
  let lastDeps = new Set();
  let ctrl = null;
  const setCalls = [];
  const origGet = env.store.get.bind(env.store);
  const origSet = env.store.set.bind(env.store);
  const renderTracked = () => {
    const nextDeps = new Set();
    const prevTracking = tracking;
    tracking = true;
    const saved = lastDeps;
    lastDeps = nextDeps;
    try { ctrl.render(); } finally { tracking = prevTracking; if (!nextDeps.size) lastDeps = saved; }
  };
  const notifyDep = dep => {
    if (ctrl && !ctrl.isClosed && lastDeps.has(dep)) renderTracked();
  };
  env.store.get = k => { if (tracking) lastDeps.add(`shared:${k}`); return origGet(k); };
  env.store.set = (k, v) => {
    setCalls.push([k, v]);
    const out = origSet(k, v);
    notifyDep(`shared:${k}`);
    return out;
  };
  let rawPanes = env.panes, rawSpaces = env.spaces, rawWindow = env.windowState, rawMachines = env.machines;
  Object.defineProperty(env, "panes", {
    get() { if (tracking) lastDeps.add("panes"); return rawPanes; },
    set(v) { rawPanes = v; notifyDep("panes"); },
    configurable: true,
  });
  Object.defineProperty(env, "spaces", {
    get() { if (tracking) lastDeps.add("spaces"); return rawSpaces; },
    set(v) { rawSpaces = v; notifyDep("spaces"); },
    configurable: true,
  });
  Object.defineProperty(env, "machines", {
    get() { if (tracking) lastDeps.add("machines"); return rawMachines; },
    set(v) { rawMachines = v; notifyDep("machines"); },
    configurable: true,
  });
  Object.defineProperty(env, "windowState", {
    get() { if (tracking) lastDeps.add("window"); return rawWindow; },
    set(v) { rawWindow = v; notifyDep("window"); },
    configurable: true,
  });

  ctrl = await env.mount("echo-browser", { controller: true });
  assert.equal(setCalls.some(([k]) => k === "echo-browser.error"), false);

  // Initial armed render records all wake/prune dependencies including window and machines.
  renderTracked();
  for (const dep of [
    "shared:echo-browser.open-request",
    "shared:echo-browser.pages",
    "shared:echo-browser.has-keyboard",
    "shared:echo-tabs.drag",
    "panes", "spaces", "machines", "window",
  ]) assert.ok(lastDeps.has(dep), `armed render must subscribe to ${dep}`);

  // First 200ms tick finds no work -> sleeps with 0 timers.
  await env.advanceTimers(200);
  assert.equal(ctrl.view.tick, null);
  assert.equal(env.activeTimers().length, 0);

  // Late arrival of saved local pages during grace while local layout is still "loading"
  // and only remote space "nuc/s2" is visible: deadline must NOT erase local pages!
  env.store.set("echo-browser.pages", {
    spaces: {
      "space-1": { active: "p1", pages: [{ id: "p1", url: "https://keep.example" }] },
      "gone": { active: "p2", pages: [{ id: "p2", url: "https://old.example" }] },
    },
  });
  assert.equal(ctrl.view.tick, null, "saved pages must NOT arm 200ms polling");
  assert.ok(ctrl.view.pruneTimer, "late saved pages during grace schedules one-shot pruneTimer");
  // Even if window clears before the deadline while local layout is loading, both local lists survive!
  env.windowState = null;
  await env.advanceTimers(14_800);
  assert.deepEqual(Object.keys(origGet("echo-browser.pages").spaces).sort(), ["gone", "space-1"],
    "must not erase saved local pages when window is absent or local layout is still loading");
  assert.equal(env.activeTimers().length, 0);

  // Also isolate machine readiness with a macOS window PRESENT and only a remote space visible:
  // both dormant and active-poll paths must preserve saved local pages until local layout is "ready".
  env.windowState = { platform: "macos", active: true, visible: false, fullscreen: false };
  await flushMicrotasks();
  assert.deepEqual(Object.keys(origGet("echo-browser.pages").spaces).sort(), ["gone", "space-1"],
    "dormant path preserves local pages with macOS window present while local layout is loading");
  env.panes = [...rawPanes, { pane: "nuc/p-browser", tab: "nuc/t2", mod: "echo-browser", focused: false }];
  await env.advanceTimers(200);
  assert.deepEqual(Object.keys(origGet("echo-browser.pages").spaces).sort(), ["gone", "space-1"],
    "active polling path preserves local pages with macOS window present while local layout is loading");
  env.panes = rawPanes.filter(p => p.pane !== "nuc/p-browser");
  await env.advanceTimers(200);
  assert.equal(ctrl.view.tick, null);

  // Restore local space-1, then switch ONLY local readiness loading -> ready ->
  // dependency invalidation on machines prunes ONLY "gone" and keeps "space-1"!
  env.spaces = [
    { id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1", active: true }] },
    ...rawSpaces,
  ];
  env.panes = [
    { pane: "pane-1", tab: "tab-1", terminal: "term-1", focused: true },
    ...rawPanes,
  ];
  assert.deepEqual(Object.keys(origGet("echo-browser.pages").spaces).sort(), ["gone", "space-1"],
    "still preserves local pages until local machine reports ready");
  env.machines = [
    { name: null, layout: "ready" },
    { name: "nuc", layout: "ready" },
  ];
  await flushMicrotasks();
  assert.deepEqual(Object.keys(origGet("echo-browser.pages").spaces), ["space-1"]);
  assert.equal(origGet("echo-browser.pages").spaces["space-1"].pages[0].url, "https://keep.example");
  assert.equal(env.activeTimers().length, 0);

  // Exact-deadline orphan pruning when local layout is already ready (fresh controller).
  const envExact = createHostEnv({
    machines: [{ name: null, layout: "ready" }],
    spaces: [{ id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1", active: true }] }],
    panes: [{ pane: "pane-1", tab: "tab-1", terminal: "term-1", focused: true }],
    sharedInit: {
      "echo-browser.pages": {
        spaces: {
          "space-1": { active: null, pages: [] },
          "orphan-local": { active: "o1", pages: [{ id: "o1", url: "https://orphan.example" }] },
        },
      },
    },
  });
  const ctrlExact = await envExact.mount("echo-browser", { controller: true });
  await envExact.advanceTimers(200);
  assert.equal(ctrlExact.view.tick, null);
  assert.ok(ctrlExact.view.pruneTimer);
  await envExact.advanceTimers(14_800);
  assert.deepEqual(Object.keys(envExact.store.get("echo-browser.pages").spaces), ["space-1"]);
  assert.equal(envExact.activeTimers().length, 0);
  ctrlExact.close();

  // Dormant render kept full read-set subscriptions.
  for (const dep of [
    "shared:echo-browser.open-request",
    "shared:echo-browser.pages",
    "shared:echo-browser.has-keyboard",
    "shared:echo-tabs.drag",
    "panes", "spaces", "machines", "window",
  ]) assert.ok(lastDeps.has(dep), `dormant render must subscribe to ${dep}`);

  // Linux & absent-window guard: command received before platform resolves or on Linux must NOT
  // arm timers or leave KEYBOARD true.
  env.windowState = null;
  await env.dispatch("echo-browser", "keyboard-on");
  await flushMicrotasks();
  assert.equal(origGet("echo-browser.has-keyboard") ?? null, null);
  assert.equal(ctrl.view.tick, null);

  env.windowState = { platform: "linux", active: true, visible: false, fullscreen: false };
  env.store.set("echo-browser.open-request", { url: "file:///repo/index.html", space: "space-1", seq: 1 });
  await env.dispatch("echo-browser", "keyboard-on");
  await flushMicrotasks();
  assert.equal(ctrl.view.tick, null);
  assert.equal(env.activeTimers().length, 0);
  assert.equal(origGet("echo-browser.has-keyboard") ?? null, null);

  // Window/platform change from linux -> macos wakes dormant controller via recorded window dep,
  // consumes pending OPEN_REQUEST once, and adds the page without any manual ctrl.render() call!
  env.windowState = { platform: "macos", active: true, visible: false, fullscreen: false };
  await flushMicrotasks();
  assert.ok(ctrl.view.tick);
  assert.equal(env.activeTimers().filter(t => t.interval === 200).length, 1);
  assert.equal(origGet("echo-browser.open-request"), null);
  assert.equal(origGet("echo-browser.pages").spaces["space-1"].pages.length, 2);

  // Without a Browser pane, next 200ms tick returns to dormancy; adding a Browser pane wakes via panes dep!
  await env.advanceTimers(200);
  assert.equal(ctrl.view.tick, null);
  env.panes = [...rawPanes, { pane: "pane-browser", tab: "tab-1", mod: "echo-browser", focused: true }];
  await flushMicrotasks();
  assert.ok(ctrl.view.tick);

  // Verify harness writeTextFile CAS semantics (create-only for null, reject duplicate & stale).
  env.execHandler = async bin => bin === "/usr/bin/mktemp" ? ok("/tmp/browser-session\n") : ok("");
  const firstWrite = await ctrl.view.publish({ slot: null }, "{}", ctrl.view.publishGen);
  assert.equal(firstWrite, undefined);
  assert.ok(Object.hasOwn(env.texts, "/tmp/browser-session/slot.json"));
  const savedSlot = env.texts["/tmp/browser-session/slot.json"];
  ctrl.view.last = null;
  await assert.rejects(() => ctrl.view.publish({ slot: null }, '{"dup":true}', ctrl.view.publishGen), /File already exists/);
  assert.equal(env.texts["/tmp/browser-session/slot.json"], savedSlot);
  ctrl.view.last = savedSlot;
  env.texts["/tmp/browser-session/slot.json"] = '{"external":true}';
  await assert.rejects(() => ctrl.view.publish({ slot: null }, '{"next":1}', ctrl.view.publishGen), /Stale snapshot/);
  assert.equal(env.texts["/tmp/browser-session/slot.json"], '{"external":true}');

  ctrl.close();
  assert.equal(env.activeTimers().length, 0);
});

test("Files and Git skip all post-render/resume I/O under checking() and avoid redundant mod-icons and diff-layout writes", async () => {
  // Check mode: properly registered viewer & diff panes become hidden, set needsReadOnShow / stale,
  // then become visible again and pump layout/callbacks -> zero execs, watches, or timers.
  const checkEnv = createHostEnv({
    checking: true,
    inspectorOpen: true,
    panes: [
      { pane: "pane-file", tab: "tab-1", mod: "echo-files", focused: true },
      { pane: "pane-diff", tab: "tab-1", mod: "echo-git", focused: false },
    ],
    sharedInit: {
      "echo-files.viewers": {
        v1: { pane: "pane-file", tab: "tab-1", space: "space-1", file: { path: "/repo/README.md" } },
      },
      "echo-git.diff-tabs": {
        "space-1": { pane: "pane-diff", tab: "tab-1", source: { cwd: "/repo" }, selection: { path: "README.md" } },
      },
    },
  });
  const filesSide = await checkEnv.mount("echo-files", { mode: "sidebar", glassInspector: true });
  await filesSide.pumpLayout();
  const filesViewer = await checkEnv.mount("echo-files", { mode: "viewer", viewer: "v1", space: "space-1" });
  const gitDiff = await checkEnv.mount("echo-git", { mode: "diff", space: "space-1" });

  const readCalls = [];
  checkEnv.readTextFileHandler = async filePath => {
    readCalls.push(filePath);
    return "# README\n";
  };

  // Hide active tab/window so both registered panes record their deferred resume flags.
  checkEnv.spaces[0].tabs[0].active = false;
  checkEnv.windowState.visible = false;
  filesViewer.render();
  gitDiff.render();
  assert.equal(filesViewer.view.needsReadOnShow, true, "registered viewer records needsReadOnShow while hidden");
  assert.equal(gitDiff.view.part.stale, true, "registered diff records stale while hidden");

  // Restore visibility, render, and drain microtasks + timers -> zero file reads, timers, watches, or execs.
  const timersCreatedBeforeShow = checkEnv.timers.length;
  checkEnv.spaces[0].tabs[0].active = true;
  checkEnv.windowState.visible = true;
  filesViewer.render();
  gitDiff.render();
  assert.equal(checkEnv.timers.length, timersCreatedBeforeShow, "no resume timers scheduled under checking()");
  await flushMicrotasks(20);
  await checkEnv.advanceTimers(1000);
  assert.equal(readCalls.length, 0, "no file reads triggered on check-mode visibility restore");
  assert.equal(checkEnv.activeTimers().length, 0);
  assert.equal(checkEnv.activeWatches().length, 0);
  assert.equal(checkEnv.execs.length, 0);
  filesSide.close();
  filesViewer.close();
  gitDiff.close();

  // Normal (non-checking) sidebar mounts: duplicate Files & Git mounts each write mod-icons once,
  // default diff-layout is written once, and a non-default mod.json layout ("split") propagates.
  const env = createHostEnv({
    checking: false,
    texts: { "/app/mods/echo-git/mod.json": JSON.stringify({ settings: { default: { diff: "inline" } } }) },
  });
  const writes = [];
  const origSet = env.store.set.bind(env.store);
  env.store.set = (k, v) => { writes.push([k, v]); return origSet(k, v); };

  const f1 = await env.mount("echo-files", { mode: "sidebar" });
  const f2 = await env.mount("echo-files", { mode: "sidebar" });
  const g1 = await env.mount("echo-git", { mode: "sidebar" }, { entry: "changes/main.js" });
  const g2 = await env.mount("echo-git", { mode: "sidebar" }, { entry: "changes/main.js" });
  await flushMicrotasks(20);
  assert.equal(writes.filter(([k]) => k === "echo.mod-icons").length, 2,
    "mod-icons written once for Files and once for Git across 4 sidebar mounts");
  assert.equal(writes.filter(([k]) => k === "echo-git.diff-layout").length, 1);

  env.texts["/app/mods/echo-git/mod.json"] = JSON.stringify({ settings: { default: { diff: "split" } } });
  const g3 = await env.mount("echo-git", { mode: "sidebar" }, { entry: "changes/main.js" });
  await flushMicrotasks(20);
  assert.equal(env.store.get("echo-git.diff-layout"), "split");

  f1.close(); f2.close(); g1.close(); g2.close(); g3.close();
});

test("long-lived files-snapshots prunes closed pane-heads safely across startup grace, remote/cross-machine readiness, and short-lived viewer churn without slowing publishHead()", async () => {
  // 1. Startup grace test with an already-absent head on an already-ready local machine:
  // preserved just before 15s grace, removed once due (fails if grace guard is removed).
  const graceEnv = createHostEnv({
    machines: [
      { name: null, layout: "ready" },
      { name: "nuc", layout: "ready" },
    ],
    spaces: [{ id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1", active: true }] }],
    panes: [{ pane: "pane-live", tab: "tab-1", mod: "echo-files", focused: true }],
    sharedInit: {
      "echo.pane-heads": {
        "pane-live": { title: "README.md" },
        "pane-absent-at-start": { title: "gone.js" },
      },
    },
  });
  const graceBg = await graceEnv.mount("echo-files", { mode: "snapshots" });
  await graceEnv.advanceTimers(14_000);
  assert.ok("pane-absent-at-start" in graceEnv.store.get("echo.pane-heads"),
    "absent head on ready machine is preserved before 15s startup grace expires");
  await graceEnv.advanceTimers(2_000);
  assert.deepEqual(Object.keys(graceEnv.store.get("echo.pane-heads")), ["pane-live"],
    "absent head on ready machine is pruned once 15s grace expires");
  graceBg.close();

  // 2. Cross-machine source readiness test: local panes reading remote content (file.on / source.on === "nuc")
  // must obey the LOCAL layout authority (pane ID has no "nuc/" prefix), never the content server's readiness!
  const crossEnv = createHostEnv({
    machines: [
      { name: null, layout: "loading" },
      { name: "nuc", layout: "ready" },
    ],
    spaces: [{ id: "nuc/s1", active: false, machine: "nuc", tabs: [{ id: "nuc/t1", active: true }] }],
    panes: [],
    sharedInit: {
      "echo.pane-heads": {
        "local-file-of-remote": { title: "remote.ts" },
        "local-diff-of-remote": { title: "remote.diff" },
        "local-file-of-local": { title: "local.ts" },
      },
      "echo-files.viewers": {
        vCross: { pane: "local-file-of-remote", tab: "tab-1", space: "space-1", file: { path: "/srv/remote.ts", on: "nuc" } },
      },
      "echo-git.diff-tabs": {
        "space-1": { pane: "local-diff-of-remote", tab: "tab-1", source: { cwd: "/srv", on: "nuc" } },
      },
    },
  });
  const crossBg = await crossEnv.mount("echo-files", { mode: "snapshots" });
  await crossEnv.advanceTimers(16_000);
  assert.deepEqual(Object.keys(crossEnv.store.get("echo.pane-heads")).sort(),
    ["local-diff-of-remote", "local-file-of-local", "local-file-of-remote"],
    "local loading + remote ready must preserve local panes viewing remote content");

  // Reverse readiness: local ready + remote unavailable -> closed local panes viewing remote content ARE pruned!
  crossEnv.machines = [
    { name: null, layout: "ready" },
    { name: "nuc", layout: "unavailable" },
  ];
  await crossEnv.advanceTimers(6_000);
  assert.deepEqual(Object.keys(crossEnv.store.get("echo.pane-heads")), [],
    "local ready + remote unavailable prunes closed local panes even when their content source is remote");
  crossBg.close();

  // 3. Remote disconnect/reconnect + 50 short-lived viewer churn + pure fast publishHead().
  const remoteSpaces = [{ id: "nuc/s1", active: false, machine: "nuc", tabs: [{ id: "nuc/t1", active: true }] }];
  const remotePanes = Array.from({ length: 17 }, (_, i) => ({
    pane: `nuc/p${i}`, tab: "nuc/t1", mod: "echo-files", focused: false,
  }));
  const remoteViewers = Object.fromEntries(remotePanes.map((p, i) => [
    `rv${i}`, { pane: p.pane, tab: p.tab, space: "nuc/s1", file: { path: `/srv/f${i}.js`, on: "nuc" } },
  ]));
  const initialHeads = Object.fromEntries(remotePanes.map((p, i) => [p.pane, { title: `f${i}.js` }]));
  initialHeads["pane-local"] = { title: "README.md", detail: "", icon: "mods/echo-files/icons/file.svg" };

  const env = createHostEnv({
    machines: [
      { name: null, layout: "loading" },
      { name: "nuc", layout: "ready" },
    ],
    spaces: [
      { id: "space-1", active: true, machine: null, tabs: [{ id: "tab-1", active: true }] },
      ...remoteSpaces,
    ],
    panes: [
      { pane: "pane-local", tab: "tab-1", mod: "echo-files", focused: true },
      ...remotePanes,
    ],
    sharedInit: {
      "echo.pane-heads": initialHeads,
      "echo-files.viewers": {
        vLocal: { pane: "pane-local", tab: "tab-1", space: "space-1", file: { path: "/repo/README.md" } },
        ...remoteViewers,
      },
    },
  });

  const bg = await env.mount("echo-files", { mode: "snapshots" });

  // While local machine is still "loading", zero heads are pruned.
  await env.advanceTimers(16_000);
  assert.equal(Object.keys(env.store.get("echo.pane-heads")).length, 18);

  // Local machine becomes ready; remote machine "nuc" disconnects (unavailable) and drops
  // its spaces and panes from reported layout -> ALL 17 remote heads must be preserved!
  env.machines = [
    { name: null, layout: "ready" },
    { name: "nuc", layout: "unavailable" },
  ];
  env.spaces = env.spaces.filter(s => s.machine !== "nuc");
  env.panes = env.panes.filter(p => !p.pane.startsWith("nuc/"));
  await env.advanceTimers(6_000);
  assert.equal(Object.keys(env.store.get("echo.pane-heads")).length, 18,
    "remote disconnect preserves all 17 registered remote headers");

  // Remote machine reconnects ("ready") with nuc/p0..15 back and nuc/p16 genuinely closed ->
  // nuc/p16 is pruned while nuc/p0..15 and pane-local survive.
  env.machines = [
    { name: null, layout: "ready" },
    { name: "nuc", layout: "ready" },
  ];
  env.spaces.push(...remoteSpaces);
  env.panes.push(...remotePanes.slice(0, 16));
  await env.advanceTimers(6_000);
  const afterReconnect = env.store.get("echo.pane-heads");
  assert.equal(Object.keys(afterReconnect).length, 17);
  assert.equal("nuc/p16" in afterReconnect, false);
  assert.ok("nuc/p0" in afterReconnect && "pane-local" in afterReconnect);

  // Churn 50 short-lived Files viewers (each publishes its real title, asserted before close,
  // then closes -> 0 viewers left live): long-lived files-snapshots drains all 50 stale heads cleanly!
  for (let i = 0; i < 50; i++) {
    const paneId = `churn-${i}`;
    const vid = `vc-${i}`;
    env.panes.push({ pane: paneId, tab: "tab-1", mod: "echo-files", focused: false });
    env.store.set("echo-files.viewers", {
      ...env.store.get("echo-files.viewers"),
      [vid]: { pane: paneId, tab: "tab-1", space: "space-1", file: { path: `/repo/c${i}.js` } },
    });
    const v = await env.mount("echo-files", { mode: "viewer", viewer: vid, space: "space-1" });
    v.view.file = { path: `/repo/c${i}.js`, root: "/repo" };
    v.view.fileIcons = null;
    v.view.publishHead();
    assert.equal(env.store.get("echo.pane-heads")[paneId]?.title, `c${i}.js`,
      "each short-lived viewer actually published its head before closing");
    v.close();
    env.panes = env.panes.filter(p => p.pane !== paneId);
    await env.advanceTimers(1_000);
  }
  await env.advanceTimers(6_000);
  const afterChurn = env.store.get("echo.pane-heads");
  assert.equal(Object.keys(afterChurn).filter(k => k.startsWith("churn-")).length, 0,
    "all 50 short-lived closed viewers drained from pane-heads");

  // 5. Files viewer publishHead() stays pure/fast: cloned shared() snapshots cause 0 viewerHead()
  // rebuilds and 0 cross-mod prune scans across both unchanged calls and 10 file changes.
  const origGet = env.store.get.bind(env.store);
  let diffTabsReads = 0;
  env.store.get = k => {
    if (k === "echo-git.diff-tabs") diffTabsReads++;
    const v = origGet(k);
    return v && typeof v === "object" ? structuredClone(v) : v;
  };
  const vFast = await env.mount("echo-files", { mode: "viewer", viewer: "vLocal", space: "space-1" });
  vFast.view.file = { path: "/repo/README.md", root: "/repo" };
  vFast.view.fileIcons = null;
  vFast.view.publishHead();

  let headBuilds = 0, panesReads = 0;
  const origViewerHead = vFast.view.viewerHead.bind(vFast.view);
  vFast.view.viewerHead = () => { headBuilds++; return origViewerHead(); };
  const rawPanes = env.panes;
  Object.defineProperty(env, "panes", { get() { panesReads++; return rawPanes; }, configurable: true });
  diffTabsReads = 0;
  for (let i = 0; i < 10; i++) vFast.view.publishHead();
  assert.equal(headBuilds, 0, "cloned shared() snapshots do not force viewerHead() rebuilds");
  assert.equal(panesReads, 10, "fast-path publishHead() runs only the single ownedPane() check, no extra prune scans");
  assert.equal(diffTabsReads, 0, "publishHead() performs zero owner-registry prune scans");
  for (let i = 0; i < 10; i++) {
    vFast.view.file = { path: `/repo/file-${i}.md`, root: "/repo" };
    vFast.view.publishHead();
  }
  assert.equal(diffTabsReads, 0, "10 file changes trigger zero owner-registry prune scans in publishHead()");

  vFast.close();
  bg.close();
});

test("Picker renders a single non-mutating pk-empty on no match, dispatches New Tab on submit, and reflects live model changes cleanly", async () => {
  const extraTerminals = Array.from({ length: 300 }, (_, i) => ({
    address: `bg-${i}`, state: "live", parent: null, title: `idle-${i}`,
  }));
  const env = createHostEnv({
    spaces: [{
      id: "s1", name: "Studio", folder: "/repo", active: true,
      tabs: [{ id: "t1", name: "Working tab", active: true }],
    }],
    panes: [{
      pane: "p1", tab: "t1", terminal: "term-1", title: "claude: Live task", focused: true, status: "working",
      program: { key: "claude", name: "Claude Code", agent: true, icon: "icons/claude.svg", tint: false, shell: false },
    }],
    agents: [{
      address: "term-1", tab: "t1", title: "claude: Live task", status: "working", focused: false,
      program: { key: "claude", name: "Claude Code", agent: true, icon: "icons/claude.svg", tint: false, shell: false },
    }],
    terminals: [{ address: "term-1", state: "live" }, ...extraTerminals],
    sharedInit: { "echo.connected-machines": [] },
  });
  const picker = await env.mount("echo-picker", { overlay: "spotlight" });
  assert.equal(picker.view.rows().find(r => r.kind === "ctx").title, "Working tab");

  // Changing tab.named from undefined -> false switches to live agent title.
  env.spaces[0].tabs[0].named = false;
  assert.equal(picker.view.rows().find(r => r.kind === "ctx").title, "Live task");

  // Flipping program.tint switches rendered glyph from image to tinted svg.
  assert.equal(find(picker.render(), "pk-t1").childrenList[0].kind, "image");
  env.panes[0].program = { ...env.panes[0].program, tint: true };
  env.agents[0].program = { ...env.agents[0].program, tint: true };
  assert.equal(find(picker.render(), "pk-t1").childrenList[0].kind, "svg");

  // No-match query renders exact count of 1 pk-empty across repeated renders and dispatches New Tab on submit.
  picker.view.input.set_value("zzzz-no-match-xyz");
  picker.view.input.emit("change");
  const t1 = picker.render();
  const t2 = picker.render();
  assert.equal(findAll(t1, n => n.elementId === "pk-empty").length, 1);
  assert.equal(findAll(t2, n => n.elementId === "pk-empty").length, 1);
  assert.ok(find(t2, "pk-new"));

  picker.view.input.emit("submit");
  await flushMicrotasks();
  await env.advanceTimers(300);
  assert.ok(env.ran.some(([cmd]) => cmd === "tab.new"),
    "pressing Enter/submit on an empty search selects and dispatches the New Tab action");

  picker.close();
});

test("Pane skips spaces() on normal focus while preserving last-focused split pane controls across Peek handoff", async () => {
  let spacesReads = 0;
  const env = createHostEnv({
    panes: [
      { pane: "pane-1", tab: "tab-1", terminal: "term-1", focused: false, title: "zsh" },
      { pane: "pane-2", tab: "tab-1", terminal: "term-2", focused: true, title: "claude" },
    ],
    focused: { space: "space-1", tab: "tab-1", pane: "pane-2", terminal: "term-2" },
  });
  const rawSpaces = env.spaces;
  Object.defineProperty(env, "spaces", {
    get() { spacesReads++; return rawSpaces; },
    configurable: true,
  });

  const p1 = await env.mount("echo-pane", { pane: "pane-1" });
  const p2 = await env.mount("echo-pane", { pane: "pane-2" });
  spacesReads = 0;

  // Render both split headers while pane-2 has real focus: 0 spaces() reads, pane-2 owns interactive controls.
  const t1Active = p1.render();
  const t2Active = p2.render();
  assert.equal(spacesReads, 0, "normal focused split renders skip spaces() scan");
  assert.equal(find(t1Active, "ph-x-pane-1"), null);
  assert.ok(find(t2Active, "ph-x-pane-2"));

  // Overlay/Peek takes keyboard focus: both pane focus flags clear and focus.pane becomes null.
  env.panes[0].focused = false;
  env.panes[1].focused = false;
  env.focused = { space: "space-1", tab: "tab-1", pane: null, terminal: "peek-term" };

  const t1Peek = p1.render();
  const t2Peek = p2.render();
  assert.equal(find(t1Peek, "ph-x-pane-1"), null, "first split pane must NOT steal interactive Close button on Peek");
  assert.ok(find(t2Peek, "ph-x-pane-2"), "previously focused second split pane keeps interactive Close button on Peek");
  assert.ok(find(t2Peek, "ph-r-pane-2"));

  p1.close();
  p2.close();
});

test("Spaces detects a new Git repo initialized by a short foreground command in a non-repo folder", async () => {
  let isRepo = false;
  let gitProbeCount = 0;
  const env = createHostEnv({
    spaces: [{
      id: "space-1", active: true, name: "Scratch", folder: "/tmp/nonrepo",
      tabs: [{ id: "tab-1", active: true, name: "Shell" }],
    }],
    panes: [{
      pane: "pane-1", tab: "tab-1", terminal: "term-1", cwd: "/tmp/nonrepo", focused: true,
      status: "idle", program: { key: "zsh", name: "zsh", shell: true },
    }],
    exec: async (bin, args) => {
      if (bin === "git" && args.includes("rev-parse")) {
        gitProbeCount++;
        return isRepo
          ? ok("true\n/tmp/nonrepo/.git\n/tmp/nonrepo\n")
          : { code: 128, stdout: "", stderr: "not a git repository" };
      }
      if (bin === "git" && args.includes("symbolic-ref")) return ok("refs/heads/main\n");
      if (bin === "git" && args.includes("rev-list")) return ok("0\t0\n");
      return ok("");
    },
  });

  const spacesView = await env.mount("echo-spaces");
  await env.advanceTimers(300);
  await flushMicrotasks();
  const probesAfterInit = gitProbeCount;
  assert.ok(probesAfterInit >= 1);
  const key = JSON.stringify([null, "/tmp/nonrepo"]);
  assert.equal(spacesView.view.git[key], null);

  // Simulate a 500ms foreground command (`git init`) starting and finishing cleanly.
  env.panes[0].program = { key: "git", name: "git", shell: false, agent: false };
  await env.advanceTimers(250);
  isRepo = true;
  env.panes[0].program = { key: "zsh", name: "zsh", shell: true };
  await env.advanceTimers(250);
  await flushMicrotasks();

  assert.ok(gitProbeCount > probesAfterInit, "short foreground command busy->idle queues a fresh git probe");
  assert.equal(spacesView.view.git[key]?.branch, "main");

  spacesView.close();
});
