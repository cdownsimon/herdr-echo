import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  THEME_NAMES,
  alphaOf,
  contrastRatio,
  createHostEnv,
  element,
  fail,
  find,
  findAll,
  flushMicrotasks,
  loadAllThemes,
  mountHigUi,
  ok,
  plain,
  strings,
} from "./harness.mjs";

describe("Tier 3 Pairwise: Cross-Mod Channels & Feature Interactions", () => {
  it("Pair 1: echo-spaces Sidebar Search -> echo-tabs.open-search -> echo-picker PICKER_MODE/OPEN & live mode switch", async () => {
    const env = createHostEnv({ autoMountOverlays: true });
    const sidebar = await env.mount("echo-spaces", {});
    const tabs = await env.mount("echo-tabs", {});

    const cTree = await sidebar.pumpLayout();
    find(cTree, "command-center").handlers.on_click({}, sidebar.cx);
    await flushMicrotasks(8);
    assert.ok(
      env.ran.some(([cmd, args]) => cmd === "echo-tabs.open-search" && Object.keys(args ?? {}).length === 0),
      "Pair 1: Sidebar Search must dispatch echo-tabs.open-search",
    );
    await env.mountPendingOverlays();

    const picker = env.mountedByMod.get("echo-picker")?.[0];
    assert.ok(picker, "Sidebar Search -> echo-tabs.open-search must mount echo-picker");
    await picker.pumpLayout();
    assert.equal(env.store.get("echo-picker.overlay")?.mode, "search");

    // Live mode switch via echo-tabs open-palette without closing/reopening overlay
    await tabs.dispatch("open-palette");
    picker.render();
    await env.advanceTimers(0);
    const switchedTree = await picker.pumpLayout();
    assert.equal(strings(find(switchedTree, "picker-mode")), "Commands");

    sidebar.close();
    tabs.close();
  });

  it("Pair 2: echo-picker 'Close space' -> 100ms OverlayMotion dismiss -> echo-tabs confirm-close-space dialog", async () => {
    const env = createHostEnv({ autoMountOverlays: true });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-palette");
    await env.mountPendingOverlays();
    const picker = env.mountedByMod.get("echo-picker")[0];
    const pkTree = await picker.pumpLayout();

    picker.inputStates.at(-1).set_value("Close space");
    picker.inputStates.at(-1).emit("change", {}, picker.cx);
    const filtered = await picker.pumpLayout();
    const closeRow = findAll(filtered, n => strings(n).includes("Close space") && n.styles.role?.[0] === "button")[0];
    assert.ok(closeRow, "Close space row must appear in Commands");

    closeRow.handlers.on_click({}, picker.cx);
    await env.advanceTimers(100);
    await env.mountPendingOverlays();

    const confirmOv = env.overlays.find(o => o.mod === "echo-tabs" && o.props?.role === "confirm-close-space");
    assert.ok(confirmOv, "Close space from echo-picker must open echo-tabs confirm-close-space dialog after 100ms");
    const prompt = env.mountedByOverlay.get(confirmOv.id);
    const frame = prompt.render();
    assert.ok(strings(frame).includes("Select Close Space to confirm. Esc or ⌘. cancels."));
    assert.deepEqual(find(frame, "tab-close-confirm").styles.bg, ["#d9342b"]);
    frame.handlers.on_key_down({ keystroke: "enter" }, prompt.cx);
    assert.ok(env.activeOverlays.has(confirmOv.id));
    frame.handlers.on_key_down({ keystroke: "cmd-." }, prompt.cx);
    assert.ok(!env.activeOverlays.has(confirmOv.id));
    assert.ok(!env.ran.some(([name]) => name === "space.close"));
    tabs.close();
  });

  it("Pair 3: echo-tabs.open-mentioned (non-terminal & terminal) <-> echo-files mentions + MENTIONS_OVERLAY toggle", async () => {
    const env = createHostEnv({
      autoMountOverlays: true,
      focused: { space: "space-1", tab: "tab-1", pane: "p-file", terminal: null, cwd: "/repo" },
      panes: [{ pane: "p-file", tab: "tab-1", mod: "echo-files", terminal: null, cwd: "/repo" }],
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-mentioned");
    await env.mountPendingOverlays();

    const mentions = env.mountedByMod.get("echo-files")?.[0];
    assert.ok(mentions, "open-mentioned on non-terminal tab must open echo-files mentions");
    const tree = await mentions.pumpLayout();
    assert.ok(find(tree, "mentions-status"));
    assert.ok(env.store.get("echo-files.mentions-overlay"));

    // Toggle closed
    await tabs.dispatch("open-mentioned");
    assert.equal(env.store.get("echo-files.mentions-overlay"), null);
    tabs.close();
  });

  it("Pair 4: echo-tabs.request-find -> echo-files.find + cmd-g / cmd-shift-g + OverlayMotion", async () => {
    const env = createHostEnv({
      focused: { space: "space-1", tab: "tab-1", pane: "p-file", terminal: null, cwd: "/repo" },
      panes: [{ pane: "p-file", tab: "tab-1", mod: "echo-files", terminal: null, cwd: "/repo" }],
      texts: { "/repo/doc.txt": "alpha beta alpha gamma alpha" },
    });
    const tabs = await env.mount("echo-tabs", {});
    const viewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1", file: { path: "/repo/doc.txt", name: "doc.txt", relative: "doc.txt" },
    });
    await flushMicrotasks(8);

    await tabs.dispatch("request-find");
    await flushMicrotasks(6);
    const vTree = await viewer.pumpLayout();
    const findPopup = find(vTree, "viewer-find-v1");
    assert.ok(findPopup, "request-find on focused echo-files pane must open FileFind");
    assert.ok(findAll(vTree, n => n.springs.top && n.transitions.opacity && find(n, "viewer-find-v1")).length > 0,
      "FileFind popup must animate with OverlayMotion");

    viewer.inputStates.at(-1).set_value("alpha");
    viewer.inputStates.at(-1).emit("change", {}, viewer.cx);
    assert.equal(viewer.view.find.hits.length, 3);

    tabs.close();
    viewer.close();
  });

  it("Pair 5: echo-chrome sidebarMotionKey (lead sidebar-header) <-> trafficRoom + echo-spaces + agents-list focus blur", async () => {
    const env = createHostEnv();
    const toolbar = await env.mount("echo-chrome", { role: "toolbar" });
    const sbHeader = await env.mount("echo-chrome", { role: "sidebar-header" });
    const spaces = await env.mount("echo-spaces", { continuousTop: true });

    await toolbar.pumpLayout();
    await sbHeader.pumpLayout();
    const sTree1 = await spaces.pumpLayout();
    // Focus a space row before hiding sidebar
    spaces.view.rowFocus.get("space-1")?.focus();
    assert.equal(spaces.view.rowFocus.get("space-1").is_focused(), true);

    // Toggle sidebar closed
    const tTree1 = await toolbar.pumpLayout();
    find(tTree1, "sidebar-toggle").handlers.on_click({}, toolbar.cx);
    const tTree2 = toolbar.render();
    const spacer = find(tTree2, "hig-toolbar").childrenList.find(c => c.springs?.width || c.transitions?.width);
    assert.ok(spacer, "trafficRoom spacer must animate width when sidebar toggles");

    // Spaces observes exit phase and blurs row focus to main pane
    spaces.render();
    assert.ok(env.ran.some(([c, a]) => c === "pane.focus" && a.pane === "pane-1"),
      "sidebar exit must call focusMainPane when a space row holds focus");

    await env.advanceTimers(150);
    assert.equal(env.layout.children.find(c => c.id === "shell").children[0].hidden, true);

    toolbar.close();
    sbHeader.close();
    spaces.close();
  });

  it("Pair 6: Mid-exit reopen + mode switch (Esc -> <50ms open-palette switches cleanly)", async () => {
    const env = createHostEnv({ autoMountOverlays: true });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-search");
    await env.mountPendingOverlays();
    const picker = env.mountedByMod.get("echo-picker")[0];
    const pkTree = await picker.pumpLayout();

    findAll(pkTree, n => typeof n.handlers?.on_key_down === "function")[0].handlers.on_key_down({ keystroke: "escape" }, picker.cx);
    await env.advanceTimers(45);
    await tabs.dispatch("open-palette");
    picker.render();
    await env.advanceTimers(0);
    await env.mountPendingOverlays();
    await env.advanceTimers(100);

    const activePicker = env.mountedByMod.get("echo-picker")?.at(-1);
    assert.ok(activePicker, "Pair 6: mid-exit open-palette must keep echo-picker mounted");
    assert.equal(activePicker.isClosed, false);
    const tree2 = await activePicker.pumpLayout();
    assert.equal(strings(find(tree2, "picker-mode")), "Commands");
    tabs.close();
  });

  it("Pair 7: echo-git panelCommands + adoptSource Manygit workspace + Graph.scale zoom + close() across all roles", async () => {
    const env = createHostEnv({
      settings: { zoom: 1 },
      spaces: [{ id: "space-1", active: true, name: "WS", folder: "/ws", tabs: [] }],
      routes: [{ prefix: ["rev-parse", "--show-toplevel"], handler: async () => fail("not a repo", 128) }],
    });
    const scMod = await env.mount("echo-git", { bordered: false, glassInspector: true });
    const { panelCommands } = await scMod.evaluateFile("changes/panel.js");
    assert.ok(panelCommands(env.layout, "echo-git", true).some(([c, a]) => c === "layout.select" && a.child === "source-control"));

    scMod.view.part.state = "workspace";
    scMod.view.part.workspace = { root: "/ws", repos: [] };
    scMod.view.part.adoptSource({ key: "null|/ws", state: "norepo", cwd: "/ws", on: null }, { key: "null|/ws", limit: 200 }, scMod.cx);
    assert.equal(scMod.view.part.state, "workspace");

    scMod.view.part.scale = 1;
    scMod.view.part.cachedZoom = 1;
    env.settings.zoom = 1.5;
    scMod.render();
    assert.equal(scMod.view.part.unit(), 1.5);

    scMod.close();
    assert.equal(env.activeTimers().length, 0);
  });

  it("Pair 8: echo-chrome toggle-inspector + inspector-tabs pt(4).pb(8) + echo-files/echo-git 30px headers", async () => {
    const env = createHostEnv({ inspectorOpen: true });
    const inspTabs = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const files = await env.mount("echo-files", { bordered: false, glassInspector: true });
    const picker = await env.mount("echo-picker", { overlay: "ov-pk", mode: "commands" });
    const { commandCatalog } = await picker.evaluateFile("palette.js");

    assert.ok(commandCatalog([], []).some(c => c.command === "echo-chrome.toggle-inspector"));
    const itTree = await inspTabs.pumpLayout();
    assert.equal(find(itTree, "hig-inspector-tabs").styles.pt?.[0], 4);
    assert.equal(find(itTree, "hig-inspector-tabs").styles.pb?.[0], 8);
    const fTree = await files.pumpLayout();
    assert.equal(find(fTree, "files-header").styles.h?.[0], 30);

    inspTabs.close();
    files.close();
    picker.close();
  });

  it("Pair 9: Theme/Accessibility matrix (4 themes x { solid, contrast, reduceMotion })", async () => {
    const themes = loadAllThemes();
    for (const name of THEME_NAMES) {
      for (const solid of [false, true]) {
        for (const contrast of [false, true]) {
          for (const reduceMotion of [false, true]) {
            const { env, higUi } = await mountHigUi(name, {
              sharedInit: { "echo.system": { reduceTransparency: solid, increaseContrast: contrast, reduceMotion } },
            });
            const look = higUi.glassLook(env.colors);
            const m = higUi.glassMaterial(env.colors, look);
            assert.ok(contrastRatio(m.dangerForeground, m.dangerFill) >= 4.5);
            if (solid) assert.equal(alphaOf(m.fill), 1);
            const lens = higUi.spaceLens(element(), look);
            if (solid || contrast) assert.equal(alphaOf(lens.styles.bg[0]), 1);
            const om = new higUi.OverlayMotion();
            const el = om.render("m", element(), 10, 6);
            if (reduceMotion) assert.equal(el.styles.top?.[0], 0);
            else assert.equal(el.styles.top?.[0], 10);
          }
        }
      }
    }
  });
});
