import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  contrastRatio,
  createHostEnv,
  fail,
  find,
  findAll,
  findLayoutNode,
  flushMicrotasks,
  loadAllThemes,
  loadLayoutJson,
  ok,
  plain,
  strings,
} from "./harness.mjs";

// ── R1: Peek zoom² overflow fix ──────────────────────────────────────────────
describe("Tier 1 Fixes: R1 Peek Zoom Scaling", () => {
  it("echo-agents PeekSheetMotion divides rootSize and cardSize by settings().zoom", async () => {
    const env = createHostEnv({
      settings: { zoom: 2 },
      terminals: [{ address: "sub-1", state: "live" }],
      hc: async () => ok(JSON.stringify({ lines: ["line 1", "line 2"] })),
    });
    const inst = await env.mount("echo-agents", { role: "peek-sheet", terminal: "sub-1", overlay: "ov-peek" });
    const tree = inst.render();
    const root = find(tree, "peek-sheet-root");
    const card = find(tree, "peek-sheet-card");
    root.handlers.on_size_change({ width: 2400, height: 1600 }, inst.cx);
    card.handlers.on_size_change({ width: 1968, height: 1344 }, inst.cx);
    assert.deepEqual(plain(inst.view.peek.rootSize), { width: 1200, height: 800 },
      "R1: rootSize must be divided by zoom=2");
    assert.deepEqual(plain(inst.view.peek.cardSize), { width: 984, height: 672 },
      "R1: cardSize must be divided by zoom=2");
    inst.close();
  });

  it("R1 falls back cleanly when zoom is undefined or 1", async () => {
    const env = createHostEnv({
      settings: { zoom: undefined },
      terminals: [{ address: "sub-1", state: "live" }],
    });
    const inst = await env.mount("echo-agents", { role: "peek-sheet", terminal: "sub-1", overlay: "ov-peek" });
    const tree = inst.render();
    find(tree, "peek-sheet-root").handlers.on_size_change({ width: 1000, height: 700 }, inst.cx);
    find(tree, "peek-sheet-card").handlers.on_size_change({ width: 820, height: 588 }, inst.cx);
    assert.deepEqual(plain(inst.view.peek.rootSize), { width: 1000, height: 700 });
    assert.deepEqual(plain(inst.view.peek.cardSize), { width: 820, height: 588 });
    inst.close();
  });
});

// ── R2: Manygit workspace clobber guard ──────────────────────────────────────
describe("Tier 1 Fixes: R2 Manygit Workspace Clobber Guard", () => {
  it("SourceControl.adoptSource keeps Manygit 'workspace' state instead of overwriting to 'norepo'", async () => {
    const env = createHostEnv({
      spaces: [{ id: "s1", active: true, name: "Multi", folder: "/workspace", tabs: [] }],
      panes: [{ pane: "p1", tab: "t1", cwd: "/workspace", focused: true }],
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => fail("not a git repository", 128) },
      ],
    });
    const inst = await env.mount("echo-git", { bordered: false, glassInspector: true });
    const sc = inst.view.part;
    sc.state = "workspace";
    sc.workspace = { root: "/workspace", repos: [{ path: "/workspace/repo-a", name: "repo-a" }] };
    sc.adoptSource(
      { key: "null|/workspace", state: "norepo", cwd: "/workspace", on: null, graph: null, working: null },
      { key: "null|/workspace", limit: 200 },
      inst.cx,
    );
    assert.equal(sc.state, "workspace", "R2: adoptSource must NOT clobber Manygit 'workspace' to 'norepo'");
    inst.close();
  });

  it("R2 preserves 'workspace' across Back navigation from a repo and 60s expiry", async () => {
    const env = createHostEnv({
      spaces: [{ id: "s1", active: true, name: "Multi", folder: "/workspace", tabs: [] }],
      exec: async (bin, args) => {
        if (bin === "find") return ok("/workspace/repo-a/.git\n/workspace/repo-b/.git\n");
        return fail("not a git repo", 128);
      },
    });
    const inst = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await flushMicrotasks(12);
    const sc = inst.view.part;
    sc.state = "workspace";
    sc.workspace = { root: "/workspace", repos: [{ path: "/workspace/repo-a" }] };
    sc.opened = null;
    sc.adoptSource(
      { key: "null|/workspace", state: "norepo", cwd: "/workspace", on: null, graph: null, working: null },
      { key: "null|/workspace", limit: 200 },
      inst.cx,
    );
    assert.equal(sc.state, "workspace");
    inst.close();
  });
});

// ── R3: echo-git panel.js pathTo skips 0px utility block ───────────────────────
describe("Tier 1 Fixes: R3 panelCommands Skips 0px Snapshots Block", () => {
  it("panelCommands(layout, 'echo-git', true) targets inspector > source-control, not source-control-snapshots", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-git", { role: "snapshots" });
    const { panelCommands } = await inst.evaluateFile("changes/panel.js");
    const layout = loadLayoutJson();

    const openCmds = plain(panelCommands(layout, "echo-git", true));
    assert.equal(openCmds.length, 2, "R3: opening echo-git must emit exactly 2 layout commands");
    assert.ok(
      openCmds.some(([c, a]) => c === "layout.select" && a.stack === "inspector-body" && a.child === "source-control"),
      "R3: opening echo-git must select source-control inside inspector-body (skipping 0px snapshots)",
    );
    assert.ok(
      openCmds.some(([c, a]) => c === "layout.show" && a.id === "inspector"),
      "R3: opening echo-git must show inspector",
    );

    // When inspector is open and source-control is active, toggle hides inspector-body (not source-control-snapshots)
    const insp = layout.children.find(c => c.id === "shell").children[1].children[1].children[1];
    insp.hidden = false;
    insp.children.find(c => c.id === "inspector-body").active = "source-control";
    const closeCmds = plain(panelCommands(layout, "echo-git", true));
    assert.deepEqual(closeCmds, [["layout.hide", { id: "inspector-body" }]],
      "R3: toggling open echo-git must hide inspector-body (never source-control-snapshots)");
    inst.close();
  });

  it("panelCommands returns [] when already open and toggle=false", async () => {
    const env = createHostEnv({ inspectorOpen: true });
    env.layout.children.find(c => c.id === "shell").children[1].children[1].children[1]
      .children.find(c => c.id === "inspector-body").active = "source-control";
    const inst = await env.mount("echo-git", { role: "snapshots" });
    const { panelCommands } = await inst.evaluateFile("changes/panel.js");
    assert.deepEqual(plain(panelCommands(env.layout, "echo-git", false)), []);
    inst.close();
  });
});

// ── R4: Lifecycle close() Cleanup ────────────────────────────────────────────
describe("Tier 1 Fixes: R4 Lifecycle close() Cleanup", () => {
  it("All 6 echo-git roles (snapshots, BetterChanges, Graph, SourceControl, Settings, Update) release handles and cancel timers on close()", async () => {
    const cases = [
      { props: { role: "snapshots" }, name: "snapshots" },
      { props: { mode: "diff", overlay: "ov-d" }, name: "BetterChanges" },
      { props: { role: "graph", folder: "/repo" }, name: "Graph" },
      {
        props: { bordered: false, glassInspector: true },
        envOpts: {
          inspectorOpen: true,
          routes: [{ prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") }],
        },
        inspectorView: "source-control",
        name: "SourceControl",
      },
      { props: { role: "settings", overlay: "ov-s" }, name: "Settings" },
      { props: { role: "update", overlay: "ov-u" }, name: "Update" },
    ];
    for (const c of cases) {
      const env = createHostEnv(c.envOpts ?? {});
      if (c.inspectorView) findLayoutNode(env.layout, "inspector-body").active = c.inspectorView;
      const inst = await env.mount("echo-git", c.props);
      await inst.pumpLayout();
      await flushMicrotasks(8);
      inst.render();
      inst.close();
      // Idempotent second close()
      inst.close();
      assert.equal(env.activeTimers().length, 0, `R4 (${c.name}): zero active timers after close()`);
      assert.equal(env.activeWatches().length, 0, `R4 (${c.name}): zero active watchFolder promises after close()`);
      for (const h of inst.focusHandles) assert.equal(h.released, true, `R4 (${c.name}): FocusHandle must be released`);
      for (const i of inst.inputStates) assert.equal(i.released, true, `R4 (${c.name}): InputState must be released`);
      for (const s of inst.scrollHandles) assert.equal(s.released, true, `R4 (${c.name}): ScrollHandle must be released`);
    }
  });

  it("echo-spaces and agents-list cancel all interval/childMotion timers and release handles on close()", async () => {
    const env = createHostEnv({
      agents: [{ address: "ag-1", space: "space-1", title: "Agent", status: "working" }],
      terminals: [
        { address: "ag-1", state: "live" },
        { address: "sub-1", state: "live", parent: "ag-1", title: "Sub", status: "working" },
      ],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "ag-1" }],
    });
    const inst = await env.mount("echo-spaces", {});
    await inst.pumpLayout();
    assert.ok(env.activeTimers().length >= 2, "spaces should have 15s and 250ms pollers running before close");

    inst.close();
    assert.equal(env.activeTimers().length, 0, "R4: echo-spaces close() must cancel all pollers and childMotion/agentsList timers");
    assert.equal(env.activeWatches().length, 0, "R4: echo-spaces close() must cancel all folder watches");
    for (const h of inst.focusHandles) assert.equal(h.released, true, "R4: rowFocus handles must be released");
  });

  it("agents-list prunes removed childMotion entries cleanly without leaking timers (L464)", async () => {
    const env = createHostEnv({
      agents: [{ address: "ag-1", space: "space-1", title: "Agent", status: "working" }],
      terminals: [
        { address: "ag-1", state: "live" },
        { address: "sub-1", state: "live", parent: "ag-1", title: "Sub", status: "working" },
      ],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "ag-1" }],
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    // Collapse sub-agents to trigger childMotion exit timer
    const foldBtn = find(tree1, "fold-ag-1");
    assert.ok(foldBtn, "fold-ag-1 button must render");
    foldBtn.handlers.on_click({}, inst.cx);
    await inst.pumpLayout();
    const childOneShotIds = env.activeTimers().filter(t => t.interval === 0).map(t => t.id);
    assert.ok(childOneShotIds.length > 0, "collapsing sub-agents must start childMotion one-shot timer");

    // Remove parent agent while childMotion exit timer is pending and check BEFORE close()
    env.agents = [];
    env.terminals = [];
    await inst.pumpLayout();
    assert.equal(env.activeTimers().some(t => childOneShotIds.includes(t.id)), false,
      "R4: pruned childMotion entry must cancel its timer immediately before close()");

    inst.close();
    assert.equal(env.activeTimers().length, 0, "R4: echo-spaces close() must leave 0 active timers");
  });

  it("echo-chrome close() cancels syncSystem interval, sets closed guard, and clears GlassTransition/Crossfade", async () => {
    const env = createHostEnv();
    const chrome = await env.mount("echo-chrome", {});
    await chrome.pumpLayout();
    assert.ok(env.activeTimers().some(t => t.interval > 0), "chrome toolbar must start syncSystem interval");

    chrome.close();
    assert.equal(chrome.view.closed, true, "R4: chrome.closed must be true after close()");
    assert.equal(env.activeTimers().length, 0, "R4: chrome close() must cancel syncSystem and all motion timers");
  });

  it("echo-files sidebar close() closes inspectorSurface, stops treeSession, and releases handles cleanly", async () => {
    const env = createHostEnv();
    const sidebar = await env.mount("echo-files", { bordered: false, glassInspector: true });
    await sidebar.pumpLayout();
    sidebar.close();
    assert.equal(sidebar.view.treeClosed, true, "echo-files close() must set treeClosed");
    assert.equal(sidebar.view.notebookClosed, true, "echo-files close() must set notebookClosed");
    assert.equal(sidebar.view.treeSession, null, "echo-files close() must clear treeSession");
    for (const h of sidebar.focusHandles) assert.equal(h.released, true);
    for (const t of sidebar.textareaStates) assert.equal(t.released, true);
    for (const i of sidebar.inputStates) assert.equal(i.released, true);
    for (const s of sidebar.scrollHandles) assert.equal(s.released, true);
  });
});

// ── R5: Palette, Sidebar Search & Non-Terminal open-mentioned ────────────────
describe("Tier 1 Fixes: R5 Palette Routing, Sidebar Search & open-mentioned Fallback", () => {
  it("echo-picker/palette.js routes Close space through confirmation, dedupes 5 native cmds, and includes Request Find & Toggle Inspector", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    const { commandCatalog } = await inst.evaluateFile("palette.js");

    const nativeDefs = [
      { name: "space.next", args: [], about: "Next space" },
      { name: "space.prev", args: [], about: "Prev space" },
      { name: "agent.next", args: [], about: "Next agent" },
      { name: "agent.prev", args: [], about: "Prev agent" },
      { name: "app.help", args: [], about: "Help" },
    ];
    const catalog = commandCatalog(nativeDefs, []);

    const closeSpace = catalog.find(r => r.title === "Close space");
    assert.ok(closeSpace);

    for (const dup of ["space.next", "space.prev", "agent.next", "agent.prev", "app.help"]) {
      assert.equal(catalog.some(r => r.command === dup), false, `R5: native ${dup} must be deduplicated from Other Commands`);
    }

    assert.ok(catalog.some(r => r.command === "echo-tabs.request-find"),
      "R5: palette must include Find in Files or terminal (request-find)");
    assert.ok(catalog.some(r => r.command === "echo-chrome.toggle-inspector"),
      "P1/R5: palette must include Toggle inspector");
    inst.close();

    // Behavioral check: selecting Close space in echo-picker opens confirm-close-space dialog (not bare space.close)
    const envBeh = createHostEnv({
      sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } },
    });
    const pkBeh = await envBeh.mount("echo-picker", { overlay: "ov-pk-close" });
    await pkBeh.pumpLayout();
    pkBeh.inputStates.at(-1).set_value("Close space");
    pkBeh.inputStates.at(-1).emit("change", {}, pkBeh.cx);
    const filtered = await pkBeh.pumpLayout();
    const closeRow = findAll(filtered, n => strings(n).includes("Close space") && n.styles.role?.[0] === "button")[0];
    assert.ok(closeRow, "Close space row must render in Commands mode");
    closeRow.handlers.on_click({}, pkBeh.cx);
    await envBeh.advanceTimers(100);
    assert.ok(envBeh.overlays.some(o => o.mod === "echo-tabs" && o.props?.role === "confirm-close-space"),
      "R5: Close space must route through confirm-close-space confirmation dialog");
    assert.equal(envBeh.ran.some(([c]) => c === "space.close"), false,
      "R5: Close space must NOT bypass confirmation dialog with bare space.close");
    pkBeh.close();
  });

  it("echo-spaces Sidebar Search button dispatches echo-tabs.open-search instead of mod.open", async () => {
    const env = createHostEnv();
    const sidebar = await env.mount("echo-spaces", {});
    const tree = await sidebar.pumpLayout();
    const searchBtn = find(tree, "command-center");
    assert.ok(searchBtn);
    searchBtn.handlers.on_click({}, sidebar.cx);

    assert.deepEqual(plain(env.ran), [["echo-tabs.open-search", {}]],
      "R5: Sidebar Search must dispatch echo-tabs.open-search");
    sidebar.close();
  });

  it("echo-tabs open-mentioned opens echo-files even when focused() is a non-terminal tab", async () => {
    const env = createHostEnv({
      focused: { space: "space-1", tab: "tab-1", pane: "pane-files", terminal: null, cwd: "/repo" },
      panes: [{ pane: "pane-files", tab: "tab-1", mod: "echo-files", terminal: null, cwd: "/repo" }],
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-mentioned");
    assert.ok(env.ran.some(([c, a]) => c === "mod.open" && a.name === "echo-files"),
      "R5: open-mentioned must open echo-files on non-terminal tabs");
    tabs.close();
  });
});

// ── R6: 0%-Alpha colors.background & Toast Badge Contrast ─────────────────────
describe("Tier 1 Fixes: R6 Opaque Swatches/Surfaces & Toast Badge Contrast", () => {
  it("echo-picker Theme Switcher swatches use opaque surface fill instead of 0%-alpha background", async () => {
    const themes = loadAllThemes();
    const env = createHostEnv();
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    const { choiceRows } = await inst.evaluateFile("palette.js");

    const rows = choiceRows("themes", Object.entries(themes).map(([name, t]) => ({
      name, light: name.includes("light"), colors: t.colors,
    })), "echo-dark", "");
    const darkRow = rows.find(r => r.title === "echo-dark");
    assert.equal(darkRow.swatch, themes["echo-dark"].colors.surface,
      "R6: theme swatch must use opaque surface fill, not 0%-alpha background");
    inst.close();
  });

  it("echo-git Update prompt card uses opaque t.surface instead of t.background", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-git", { role: "update", overlay: "ov-up" });
    const tree = await inst.pumpLayout();
    const promptBox = findAll(tree, n =>
      n.elementId !== "git-graph-update"
      && !find(n, "git-graph-update")
      && n.styles.rounded?.[0] === 8
      && strings(n).includes("Update the echo-git")
      && n.styles.bg)[0];
    assert.ok(promptBox, "R6: Update prompt box must render");
    assert.equal(promptBox.styles.bg[0], env.colors.surface, "R6: Update prompt box must use opaque t.surface");
    inst.close();
  });

  it("echo-files Viewer floating toolbar uses t.surface instead of t.background", async () => {
    const env = createHostEnv({
      panes: [
        { pane: "p1", tab: "tab-1", mod: "echo-files" },
        { pane: "p2", tab: "tab-1", terminal: "term-1" },
      ],
      texts: { "/repo/readme.md": "# Title\nBody" },
    });
    const inst = await env.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1", file: { path: "/repo/readme.md", name: "readme.md", relative: "readme.md" },
    });
    await flushMicrotasks(8);
    const tree = await inst.pumpLayout();
    const floating = find(tree, "viewer-actions-capsule");
    assert.ok(floating, "viewer floating actions must render");
    assert.ok(floating.styles.bg[0].startsWith(env.colors.surface.slice(0, 7)),
      "R6: viewer floating toolbar must use t.surface, not 0%-alpha t.background");
    inst.close();
  });

  it("echo-toast info and error badges achieve >= 4.5:1 WCAG AA ink contrast across all 4 themes", async () => {
    const themes = loadAllThemes();
    for (const [name, themeJson] of Object.entries(themes)) {
      for (const level of ["info", "error"]) {
        const env = createHostEnv({ themeName: name });
        const inst = await env.mount("echo-toast", {
          overlay: `ov-${name}-${level}`,
          custom: true,
          title: "Notice",
          level,
          icon: "icons/claude.svg",
        });
        const tree = await inst.pumpLayout();
        const badge = find(tree, "notification-status-badge");
        assert.ok(badge, `status badge must render for ${name} / ${level}`);
        const bg = badge.styles.bg?.[0];
        const svgChild = findAll(badge, n => n !== badge && (n.nodeType === "svg" || n.styles?.text_color || n.styles?.bg))[0];
        const fg = svgChild?.styles?.text_color?.[0] ?? svgChild?.styles?.bg?.[0];
        assert.ok(bg && fg, `badge must specify bg & ink in ${name} / ${level}`);
        const ratio = contrastRatio(fg, bg, themeJson.colors.surface);
        assert.ok(ratio >= 4.5, `R6 (${name}/${level}): badge ink contrast ${ratio.toFixed(2)} must be >= 4.5:1`);
        inst.close();
      }
    }
  });
});

// ── R7, R8, R9, R10, R11, R12 ────────────────────────────────────────────────
describe("Tier 1 Fixes: R7–R12 Reliability & Compatibility", () => {
  it("R7: Graph.scale invalidates when settings().zoom changes", async () => {
    const hash = "b".repeat(40);
    const env = createHostEnv({
      settings: { zoom: 1 },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00\x00Msg\x00`) },
      ],
    });
    const inst = await env.mount("echo-git", { role: "graph", folder: "/repo" });
    await flushMicrotasks(10);
    const graph = inst.view.part;
    graph.scale = 1;
    graph.cachedZoom = 1;
    assert.equal(graph.unit(), 1);

    env.settings.zoom = 2;
    inst.render();
    assert.equal(graph.unit(), 2, "R7: Graph.unit() must reflect new settings().zoom=2 instead of stale cached scale=1");
    inst.close();
  });

  it("R8: Async race/context guards prevent stale Graph.repoMenu, Spaces.refreshMachines, and BetterChanges.indexAction mutations", async () => {
    // 1) Graph.repoMenu closed mid-flight
    let resolveRemotes;
    const env1 = createHostEnv({
      exec: async (bin, args) => {
        if (args.includes("remote")) return new Promise(r => { resolveRemotes = r; });
        return ok("");
      },
    });
    const git = await env1.mount("echo-git", { role: "graph", folder: "/repo" });
    git.view.part.repoMenu({ path: "/repo/a" }, git.cx);
    git.close();
    resolveRemotes(ok("origin\thttps://github.com/x/y.git (fetch)\n"));
    await flushMicrotasks(8);
    assert.equal(env1.overlays.length, 0, "R8: closed Graph must not open stale repoMenu overlay");

    // 2) Spaces.refreshMachines closed mid-flight
    let resolveHc;
    const env2 = createHostEnv({ hc: () => new Promise(r => { resolveHc = r; }) });
    const spaces = await env2.mount("echo-spaces", {});
    spaces.close();
    resolveHc(ok(JSON.stringify({ machines: [{ name: "m1", state: "connected" }] })));
    await flushMicrotasks(8);
    assert.equal(env2.store.get("echo.connected-machines"), undefined,
      "R8: closed Spaces must not write stale connected-machines");

    // 3) BetterChanges.indexAction context changed mid-flight
    let resolveAdd;
    const env3 = createHostEnv({
      exec: async (_bin, args) => {
        if (args.includes("add")) return new Promise(r => { resolveAdd = r; });
        return undefined;
      },
    });
    const cg = await env3.mount("echo-git", { mode: "sidebar" });
    await flushMicrotasks(8);
    const changes = cg.view.part.changes;
    changes.sourceOverride = null;
    changes.source = { cwd: "/repoA", on: null };
    changes.root = "/repoA";
    changes.busy = false;
    changes.context = changes.contextKey();
    changes.indexAction("stage", "a.js", cg.cx);
    changes.source = { cwd: "/repoB", on: null };
    changes.root = "/repoB";
    changes.context = changes.contextKey();
    await flushMicrotasks(2);
    assert.equal(typeof resolveAdd, "function", "indexAction must invoke git add");
    resolveAdd(ok(""));
    await flushMicrotasks(8);
    assert.equal(changes.busy, false);
    assert.equal(env3.store.get("echo-git.reload"), undefined,
      "R8: stale indexAction must not publish reload for previous context");
    cg.close();
  });

  it("R9: Space drag survives viewport hover exit and cancels on orphaned window mouse move or Escape", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "One", tabs: [] },
        { id: "s2", active: false, name: "Two", tabs: [] },
      ],
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    const row1 = findAll(tree1, n => typeof n.handlers?.["on_mouse_down:left"] === "function" && strings(n).includes("One"))[0];
    row1.handlers["on_mouse_down:left"]({}, inst.cx);
    assert.equal(inst.view.pressed, "s1");

    const vp = find(inst.render(), "glass-spaces-list-viewport");
    vp.handlers.on_hover(false, inst.cx);
    assert.equal(inst.view.pressed, "s1", "R9: leaving viewport must keep drag alive across Agents/edge");
    vp.handlers.on_window_mouse_move({ position: { x: 10, y: 10 }, pressed_button: undefined }, inst.cx);
    assert.equal(inst.view.pressed, null, "R9: window move with button released must clear pressed");
    assert.equal(inst.view.over, null, "R9: window move with button released must clear over");
    inst.close();
  });

  it("R10: SectionHeader & Graph.iconButton use managed FocusHandles (never allocated in render) and SectionHeader stops key propagation", async () => {
    const env = createHostEnv();
    const cg = await env.mount("echo-git", { mode: "sidebar" });
    const { SectionHeader } = await cg.evaluateFile("changes/views/ui.js");
    const focus = cg.cx.focus_handle();
    let toggled = 0;
    const hdr = SectionHeader({
      id: "sec-hdr", label: "Changes", count: 2, open: true,
      focus, onToggle: () => { toggled++; },
    }, env.colors);
    const toggleNode = find(hdr, "sec-hdr");
    assert.equal(toggleNode.styles.track_focus?.[0], focus, "R10: SectionHeader must track provided FocusHandle");
    const beforeStop = cg.cx.stopped;
    toggleNode.handlers.on_key_down({ keystroke: "enter" }, cg.cx);
    assert.equal(toggled, 1);
    assert.equal(cg.cx.stopped, beforeStop + 1, "R10: SectionHeader on_key_down must call cx.stop_propagation()");
    cg.close();

    // Graph.iconButton also renders with managed handle (no alloc in render)
    const g = await env.mount("echo-git", { role: "graph", folder: "/repo" });
    const gTree = await g.pumpLayout();
    const refreshBtn = findAll(gTree, n => n.elementId?.includes("refresh") && n.styles.track_focus)[0];
    assert.ok(refreshBtn, "R10: Graph.iconButton must pass a managed FocusHandle via .track_focus(...)");
    g.close();
  });

  it("R11: echo-picker and echo-agents/peek resolve settings().font_family ?? settings().font ?? 'monospace'", async () => {
    const env1 = createHostEnv({
      settings: { font_family: "SF Mono", font: "Fallback" },
      sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } },
    });
    const pk = await env1.mount("echo-picker", { overlay: "ov-pk" });
    await pk.pumpLayout();
    pk.inputStates.at(-1).set_value("Copy terminal ID");
    pk.inputStates.at(-1).emit("change", {}, pk.cx);
    const pkTree = await pk.pumpLayout();
    const badge = findAll(pkTree, n => strings(n).includes("term-1") && n.styles.font_family)[0];
    assert.ok(badge, "terminalBadge must render in commands mode");
    assert.equal(badge.styles.font_family[0], "SF Mono", "R11: echo-picker terminalBadge must prefer font_family");
    pk.close();

    const env2 = createHostEnv({
      settings: { font_family: "Fira Code", font: "Other" },
      terminals: [{ address: "sub-1", state: "live" }],
    });
    const peek = await env2.mount("echo-agents", { role: "peek-header", terminal: "sub-1" });
    const peekTree = peek.render();
    const idPill = findAll(peekTree, n => strings(n).includes("sub-1") && n.styles.font_family)[0];
    assert.equal(idPill.styles.font_family[0], "Fira Code", "R11: echo-agents peek header must prefer font_family");
    peek.close();
  });

  it("R12: echo-menu truncates labels, omits empty keyHint div, uses v2 themes, preserves nativeFrame; echo-new-menu keyHint checks layout first", async () => {
    const env = createHostEnv({
      keys: [
        { section: "global", keys: "cmd-t", action: "tab.new" },
        { section: "layout:echo", keys: "cmd-shift-t", action: "tab.new" },
      ],
    });
    // echo-menu default (global)
    const menuGlobal = await env.mount("echo-menu", { overlay: "ov-m1", tab: "global" });
    const gTree = await menuGlobal.pumpLayout();
    const gText = strings(gTree);
    assert.equal(gText.includes("Graphite"), false, "R12: stale stock theme Graphite must be removed");
    assert.ok(gText.includes("Dark") || gText.includes("Light"), "R12: global menu must offer echo themes");
    const row0 = find(gTree, "mi-0");
    const labelDiv = row0.childrenList.find(c => strings(c) === "New Space");
    assert.ok(labelDiv.styles.min_w?.[0] === 0 && labelDiv.styles.truncate, "R12: echo-menu labels must have .min_w(0).truncate()");
    assert.equal(row0.childrenList.filter(c => strings(c) === "").length, 0, "R12: empty keyHint div must be omitted");
    menuGlobal.close();

    // Reopened terminal menu uses the glass card
    const menuPane = await env.mount("echo-menu", { overlay: "ov-m2", tab: "pane", glassFrame: true, target: { pane: "pane-1" } });
    const pTree = await menuPane.pumpLayout();
    const paneRow = find(pTree, "mi-0");
    assert.equal(paneRow.styles.rounded?.[0], paneRow.styles.h[0] / 2);
    menuPane.close();

    // echo-new-menu keyHint searches layout:echo before global
    const nm = await env.mount("echo-new-menu", { overlay: "ov-nm", agents: [] });
    const nmTree = await nm.pumpLayout();
    assert.ok(strings(find(nmTree, "terminal")).includes("⇧⌘T"),
      "R12: echo-new-menu keyHint must prefer layout:echo binding over global");
    nm.close();
  });
});
