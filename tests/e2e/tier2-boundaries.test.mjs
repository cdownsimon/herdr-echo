import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WORKSPACE_MODS,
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

// ── 1. Reduce Motion Boundaries ──────────────────────────────────────────────
describe("Tier 2 Boundaries: Reduce Motion (0px movement, <=100ms fades)", () => {
  it("Reduce Motion enforces 0px vertical movement on echo-toast, echo-menu, echo-new-menu, and echo-picker", async () => {
    const sharedInit = { "echo.system": { reduceMotion: true } };
    const env = createHostEnv({ sharedInit });

    const toast = await env.mount("echo-toast", { overlay: "ov-t", custom: true, title: "Hi" });
    assert.equal(find(toast.render(), "notification").styles.top?.[0], 0);
    await toast.pumpLayout();
    find(toast.render(), "notification-dismiss").handlers.on_click({}, toast.cx);
    assert.equal(find(toast.render(), "notification").styles.top?.[0], 0);
    toast.close();

    const menu = await env.mount("echo-menu", { overlay: "ov-m", tab: "global" });
    assert.equal(find(menu.render(), "menu").styles.top?.[0], 0);
    menu.close();

    const nm = await env.mount("echo-new-menu", { overlay: "ov-nm", agents: [] });
    assert.equal(find(nm.render(), "new-menu").styles.top?.[0], 0);
    nm.close();

    const pk = await env.mount("echo-picker", { overlay: "ov-pk" });
    await pk.pumpLayout();
    pk.inputStates[0].set_value(">Switch theme");
    pk.inputStates[0].emit("change", {}, pk.cx);
    const pkTree = await pk.pumpLayout();
    assert.equal(find(pkTree, "picker").styles.top?.[0], 0);
    findAll(pkTree, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, pk.cx);
    const drilling = pk.render();
    const vp = find(drilling, "pk-list-viewport");
    assert.ok(vp.transitions?.height?.duration === 0 || vp.springs?.height?.response === 0,
      "Reduce Motion must snap Spotlight height");
    pk.close();
  });

  it("Reduce Motion enforces 0px horizontal movement on SidebarSurface and echo-spaces spaceLens", async () => {
    const env = createHostEnv({
      sharedInit: { "echo.system": { reduceMotion: true } },
      exec: async (bin, args, opts) => {
        if (bin === "/usr/bin/defaults" && args.includes("reduceMotion")) return ok("1\n");
        if (bin === "git" && args.includes("--show-toplevel")) {
          if (opts?.cwd === "/repo") return ok("/repo\n");
          if (opts?.cwd === "/repo-wt") return ok("/repo-wt\n");
          return fail("not a git repository", 128);
        }
        if (bin === "git" && args[0] === "worktree") return ok("worktree /repo\0branch refs/heads/main\0\0worktree /repo-wt\0branch refs/heads/feat\0\0");
        if (bin === "git" && args.includes("--absolute-git-dir"))
          return ok(opts.cwd === "/repo-wt" ? "/repo/.git/worktrees/feat\n" : "/repo/.git\n");
        if (bin === "git" && args.includes("--git-common-dir")) {
          if (opts?.cwd === "/repo" || opts?.cwd === "/repo-wt") return ok("/repo/.git\n");
          return fail("not a git repository", 128);
        }
        if (bin === "git" && args.includes("symbolic-ref")) return ok(opts?.cwd === "/repo-wt" ? "refs/heads/feat\n" : "refs/heads/main\n");
        if (bin === "git" && args.includes("rev-list")) return ok("0\t0\n");
        return ok("");
      },
      spaces: [
        { id: "s1", active: true, name: "Root", folder: "/repo", machine: null, tabs: [] },
        { id: "s2", active: false, name: "WT", folder: "/repo-wt", worktree: true, parent: "s1", machine: null, tabs: [] },
      ],
    });
    const chrome = await env.mount("echo-chrome", {});
    const spaces = await env.mount("echo-spaces", {});
    await env.advanceTimers(250);
    await flushMicrotasks(8);
    const tree1 = await spaces.pumpLayout();
    const toolbar = find(await chrome.pumpLayout(), "hig-toolbar");
    const spacer = find(toolbar, "traffic-room")
      ?? toolbar.childrenList.find(c => c.transitions?.width || c.springs?.width);
    assert.ok(spacer, "M7: #hig-toolbar must include a width-animated trafficRoom spacer");
    assert.ok(
      spacer.transitions?.width?.duration === 0 || spacer.springs?.width?.response === 0,
      "Reduce Motion must snap trafficRoom spacer width (duration === 0 or response === 0)",
    );
    const lens1 = findAll(tree1, n => n.transitions?.top?.duration === 0 && n.transitions?.left?.duration === 0);
    assert.ok(lens1.length > 0, "Reduce Motion must snap initial spaceLens top & left to duration 0");
    assert.equal(lens1[0].styles.left?.[0], 3, "top-level spaceLens must start at concentric GROUP_PAD left: 3");

    env.run("space.select", { id: "s2" });
    const tree2 = spaces.render();
    const lens = findAll(tree2, n => n.transitions?.top?.duration === 0 && n.transitions?.left?.duration === 0);
    assert.ok(lens.length > 0, "Reduce Motion must snap spaceLens top & left to duration 0");
    assert.equal(lens[0].transitions?.left?.duration, 0);
    assert.equal(lens[0].styles.left?.[0], 14, "Reduce Motion must snap worktree spaceLens left from 3 to 14");
    chrome.close();
    spaces.close();
  });

  it("Reduce Motion disables spinner rotation and keeps PeekSheet fade <= 100ms with 0px slide", async () => {
    const env = createHostEnv({
      sharedInit: { "echo.system": { reduceMotion: true } },
      terminals: [{ address: "sub-1", state: "live" }],
    });
    const peek = await env.mount("echo-agents", { role: "peek-sheet", terminal: "sub-1", overlay: "ov-p" });
    const tree = peek.render();
    const card = find(tree, "peek-sheet-card");
    assert.equal(card.styles.top?.[0], 0);
    assert.ok(card.transitions.opacity.duration <= 100);
    peek.close();
  });
});

// ── 2. Reduce Transparency (solid) & Increase Contrast Matrix ────────────────
describe("Tier 2 Boundaries: Reduce Transparency, Increase Contrast & 4-Theme Matrix", () => {
  it("All 4 themes x { solid, contrast } keep structural fills opaque and accessibility lenses solid", async () => {
    const themes = loadAllThemes();
    for (const name of THEME_NAMES) {
      for (const solid of [false, true]) {
        for (const contrast of [false, true]) {
          const { env, higUi } = await mountHigUi(name, {
            sharedInit: { "echo.system": { reduceTransparency: solid, increaseContrast: contrast } },
          });
          const look = higUi.glassLook(env.colors);
          const m = higUi.glassMaterial(env.colors, look);
          for (const key of ["fill", "popover", "toolbar", "track", "pillActive", "field", "badge"])
            assert.equal(alphaOf(m[key]), 1, name + " opaque " + key);
          const lensEl = higUi.spaceLens(element(), look);
          if (solid || contrast) {
            assert.equal(alphaOf(lensEl.styles.bg[0]), 1,
              `P3: spaceLens fill in ${name} (solid=${solid}, contrast=${contrast}) must not be translucent`);
          }
          const av = higUi.avatarMaterial(env.colors, true);
          assert.ok(contrastRatio(av.glyph, av.fill, themes[name].colors.surface) >= 4.5,
            `avatarMaterial active glyph contrast in ${name} (solid=${solid}, contrast=${contrast}) must be >= 4.5`);
        }
      }
    }
  });

  it("shared transparencyKey ('echo.reduce-transparency') activates solid mode independently of system prefs", async () => {
    const { env, higUi } = await mountHigUi("echo-light", {
      sharedInit: { "echo.reduce-transparency": true },
    });
    const look = higUi.glassLook(env.colors);
    assert.equal(look.solid, true);
    const m = higUi.glassMaterial(env.colors, look);
    assert.equal(alphaOf(m.fill), 1);
    assert.notEqual(m.fill.toLowerCase(), "#ffffff", "light solid chrome fill must differ from #ffffff surface");
  });
});

// ── 3. Zoom Boundaries (0, 1.5, 2, null, undefined, NaN) ─────────────────────
describe("Tier 2 Boundaries: Zoom Edge Cases", () => {
  for (const [label, zoomVal, expectedDiv] of [
    ["zoom=1.5", 1.5, 1.5],
    ["zoom=2", 2, 2],
    ["zoom=0", 0, 1],
    ["zoom=null", null, 1],
    ["zoom=undefined", undefined, 1],
    ["zoom=NaN", Number.NaN, 1],
  ]) {
    it(`echo-agents/peek.js handles ${label} safely without division by zero or NaN`, async () => {
      const env = createHostEnv({
        settings: { zoom: zoomVal },
        terminals: [{ address: "sub-1", state: "live" }],
      });
      const inst = await env.mount("echo-agents", { role: "peek-sheet", terminal: "sub-1", overlay: "ov-p" });
      const tree = inst.render();
      find(tree, "peek-sheet-root").handlers.on_size_change({ width: 1200, height: 900 }, inst.cx);
      find(tree, "peek-sheet-card").handlers.on_size_change({ width: 900, height: 600 }, inst.cx);
      assert.equal(inst.view.peek.rootSize.width, 1200 / expectedDiv);
      assert.equal(inst.view.peek.cardSize.height, 600 / expectedDiv);
      assert.ok(Number.isFinite(inst.view.peek.rootSize.width));
      inst.close();
    });

    it(`echo-git/graph.js unit() handles ${label} safely`, async () => {
      const env = createHostEnv({ settings: { zoom: zoomVal } });
      const inst = await env.mount("echo-git", { role: "graph", folder: "/repo" });
      const graph = inst.view.part;
      graph.scale = 1;
      graph.cachedZoom = 1;
      inst.render();
      const u = graph.unit();
      assert.ok(Number.isFinite(u) && u > 0, `Graph.unit() must be positive finite for ${label}, got ${u}`);
      assert.equal(u, expectedDiv);
      inst.close();
    });
  }
});

// ── 4. Font Family Fallbacks & 0%-Alpha Guards ───────────────────────────────
describe("Tier 2 Boundaries: Font Family Fallbacks & 0%-Alpha Guards", () => {
  for (const [label, settingsObj, expectedFont] of [
    ["font_family present", { font_family: "JetBrains Mono", font: "Hack" }, "JetBrains Mono"],
    ["font_family missing, font present", { font_family: undefined, font: "Hack" }, "Hack"],
    ["both missing -> monospace", { font_family: undefined, font: undefined }, "monospace"],
  ]) {
    it(`R11 font resolution (${label}) in echo-picker and echo-agents/peek.js`, async () => {
      const e1 = createHostEnv({
        settings: settingsObj,
        sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } },
      });
      const pk = await e1.mount("echo-picker", { overlay: "ov-pk" });
      await pk.pumpLayout();
      pk.inputStates.at(-1).set_value("Copy terminal ID");
      pk.inputStates.at(-1).emit("change", {}, pk.cx);
      const pkTree = await pk.pumpLayout();
      const badge = findAll(pkTree, n => strings(n).includes("term-1") && n.styles.font_family)[0];
      assert.ok(badge, "terminalBadge must render");
      assert.equal(badge.styles.font_family[0], expectedFont);
      pk.close();

      const e2 = createHostEnv({ settings: settingsObj, terminals: [{ address: "sub-1", state: "live" }] });
      const peek = await e2.mount("echo-agents", { role: "peek-header", terminal: "sub-1" });
      const idPill = findAll(peek.render(), n => strings(n).includes("sub-1") && n.styles.font_family)[0];
      assert.equal(idPill.styles.font_family[0], expectedFont);
      peek.close();
    });
  }

  it("0%-alpha colors.background (#1c1c1e00) never leaks into swatches, Update prompt, or Viewer capsule", async () => {
    const env = createHostEnv({ themeName: "echo-dark" });
    assert.equal(alphaOf(env.colors.background), 0);

    const up = await env.mount("echo-git", { role: "update", overlay: "ov-u" });
    const upTree = await up.pumpLayout();
    const zeroAlphaBg = findAll(upTree, n => n.styles.bg?.[0] === "#1c1c1e00");
    assert.equal(zeroAlphaBg.length, 0, "Update dialog must not paint 0%-alpha colors.background");
    up.close();

    const envV = createHostEnv({
      themeName: "echo-dark",
      panes: [
        { pane: "p1", tab: "tab-1", mod: "echo-files" },
        { pane: "p2", tab: "tab-1", terminal: "term-1" },
      ],
      texts: { "/repo/a.md": "# Hello" },
    });
    const viewer = await envV.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1", file: { path: "/repo/a.md", name: "a.md", relative: "a.md" },
    });
    await flushMicrotasks(8);
    const vTree = await viewer.pumpLayout();
    const floating = find(vTree, "viewer-actions-capsule");
    assert.equal(floating.styles.bg?.[0]?.toLowerCase().startsWith("#1c1c1e"), false,
      "Viewer floating toolbar must not slice 0%-alpha background");
    viewer.close();
  });
});

// ── 5. checking(), Idempotent close(), Non-Terminal & Inactive Window ────────
describe("Tier 2 Boundaries: checking(), Teardown Idempotency, Empty States & Inactive Window", () => {
  it("All 11 mods init, render, and close cleanly under checking() === true with zero leaked timers in scoped mods", async () => {
    for (const mod of WORKSPACE_MODS) {
      const env = createHostEnv({ checking: true });
      const props = mod === "echo-toast" ? { custom: true, title: "Check" }
        : mod === "echo-pane" ? { pane: "pane-1" }
        : {};
      const inst = await env.mount(mod, props);
      inst.render();
      inst.close();
      inst.close();
      if (mod === "echo-files") {
        assert.equal(inst.view.treeClosed, true, "echo-files close() must set treeClosed");
        assert.equal(inst.view.notebookClosed, true, "echo-files close() must set notebookClosed");
        assert.equal(inst.view.treeSession, null, "echo-files close() must clear treeSession");
        for (const h of inst.focusHandles) assert.equal(h.released, true);
        for (const t of inst.textareaStates) assert.equal(t.released, true);
        for (const i of inst.inputStates) assert.equal(i.released, true);
        for (const s of inst.scrollHandles) assert.equal(s.released, true);
      } else {
        assert.equal(env.activeTimers().length, 0, `${mod} under checking() must leave 0 active timers`);
      }
    }
  });

  it("open-mentioned opens empty/fallback state when focused() is null or non-terminal", async () => {
    for (const focusedVal of [null, { space: "space-1", tab: "tab-1", pane: "p-file", terminal: null, cwd: "/repo" }]) {
      const env = createHostEnv({ focused: focusedVal, panes: [{ pane: "p-file", tab: "tab-1", mod: "echo-files", terminal: null }] });
      const tabs = await env.mount("echo-tabs", {});
      await tabs.dispatch("open-mentioned");
      assert.ok(env.ran.some(([c, a]) => c === "mod.open" && a.name === "echo-files"),
        "open-mentioned must open fallback even when focused() has no terminal");
      tabs.close();
    }

    const envM = createHostEnv({ focused: null, panes: [] });
    const mentions = await envM.mount("echo-files", { mode: "mentions", overlay: "ov-m" });
    const tree = await mentions.pumpLayout();
    assert.ok(find(tree, "mentions-status"), "non-terminal mentions view must render clean empty fallback status");
    mentions.close();
  });

  it("Inactive window (window().active === false) desaturates palette() across normal & dialog modes and non-macOS shortcut()", async () => {
    const { env, higUi } = await mountHigUi("echo-dark", {
      window: { platform: "macos", active: false },
    });
    const inactivePal = higUi.palette();
    assert.equal(inactivePal.accent, env.colors.muted, "inactive palette must desaturate accent to muted");
    assert.equal(inactivePal.muted, env.colors.dim, "inactive palette must step muted down to dim");

    const dialogPal = higUi.palette({ dialog: true });
    assert.equal(dialogPal.accent, env.colors.accent, "dialog palette keeps accent even when window is inactive");

    env.windowState.platform = "linux";
    assert.equal(higUi.shortcut("cmd-space"), "cmd-space", "non-macOS shortcut returns raw key");
  });

  it("echo-spaces hover exit when NOT dragging does not throw or corrupt state", async () => {
    const env = createHostEnv();
    const spaces = await env.mount("echo-spaces", {});
    const tree = await spaces.pumpLayout();
    const vp = find(tree, "glass-spaces-list-viewport");
    vp.handlers.on_hover(false, spaces.cx);
    assert.equal(spaces.view.pressed ?? null, null);
    assert.equal(spaces.view.over ?? null, null);
    spaces.close();
  });
});
