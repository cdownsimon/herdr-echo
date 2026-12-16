import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { toastHoles } from "../../mods/echo-browser/dock.js";
import {
  WORKSPACE_MODS,
  LAYOUTS_DIR,
  MODS_DIR,
  PKG_ROOT,
  THEME_NAMES,
  alphaOf,
  contrastRatio,
  createHostEnv,
  element,
  fail,
  find,
  findAll,
  findLayoutNode,
  flushMicrotasks,
  loadAllThemes,
  loadLayoutJson,
  mountHigUi,
  ok,
  plain,
  strings,
} from "./harness.mjs";

const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("Tier 4 Scenarios: Real-World End-to-End Multi-Mod Workflows", () => {
  it("Spaces, Needs You and toast clicks reveal the destination in the Agents scroll area", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const env = createHostEnv({
      spaces: ids.map(id => ({ id, name: id, active: id === "a", tabs: [{ id: "tab-" + id, active: true }] })),
      panes: ids.map(id => ({ pane: "pane-" + id, tab: "tab-" + id, terminal: id })),
      agents: ids.map(id => ({ address: id, space: id, tab: "tab-" + id, pane: "pane-" + id,
        title: id, status: id === "b" ? "blocked" : "working" })),
      focused: { space: "a", tab: "tab-a", terminal: "a" },
      sharedInit: { "echo-agents.sort": "grouped" },
    });
    const sidebar = await env.mount("echo-spaces");
    const list = () => find(sidebar.render(), "glass-spaces-list");
    const scroll = list().scrollHandle;
    list().handlers.on_size_change({ width: 220, height: 100 }, sidebar.cx);
    scroll.items.length = 0;
    const expectReveal = async (id, inView = false) => {
      assert.equal(env.focused.terminal, id);
      let frame = list();
      const reveal = sidebar.view.reveal;
      if (reveal.pendingSeed) {
        find(frame, "space-target-seed-" + reveal.token).handlers.on_size_change({}, sidebar.cx);
        await env.advanceTimers(0);
        frame = list();
      }
      assert.deepEqual(scroll.items.splice(0), inView ? [] : [0]);
      const target = frame.childrenList[0];
      assert.equal(target.elementId, "space-target");
      // Machine header (31) + index * (space 34 + agent 31) + space 34 + topInset 3
      const rowTop = 3 + 31 + ids.indexOf(id) * (34 + 31) + 34;
      assert.ok(target.styles.top[0] <= rowTop && target.styles.top[0] + target.styles.h[0] >= rowTop + 28);
      assert.deepEqual(find(frame, "ag-" + id).styles.aria_selected, [true]);
      const lens = find(frame, "space-selection");
      if (inView) {
        assert.equal(target.transitions.top.duration, 0);
        assert.ok(lens.springs.top.response > 0);
      } else assert.deepEqual(lens.transitions.top, target.transitions.top);
      list().handlers.on_scroll_wheel({ delta: { y: -60 } }, sidebar.cx);
      list();
      assert.deepEqual(scroll.items, [], "manual scrolling must not snap back");
    };
    const space = find(sidebar.render(), "space-f");
    space.handlers["on_mouse_down:left"]({}, sidebar.cx);
    space.handlers["on_mouse_up:left"]({}, sidebar.cx);
    await expectReveal("f");

    const menu = await env.mount("echo-chrome", { role: "needs-you-menu", overlay: "needs" });
    find(await menu.pumpLayout(), "needs-you-row-b").handlers.on_click({}, menu.cx);
    await env.advanceTimers(200);
    await expectReveal("b", false);

    const toast = await env.mount("echo-toast", { overlay: "toast", custom: true, title: "Done",
      action: { name: "tab.select", args: { id: "tab-e" } } });
    find(toast.render(), "notification-card").handlers.on_click({}, toast.cx);
    await expectReveal("e");
    toast.close();
    menu.close();
    sidebar.close();
  });

  it("Scenario 1: Spotlight -> drill into Themes -> switch to Dark HC -> Backspace -> Esc -> mid-exit reopen -> Close space confirmation", async () => {
    const env = createHostEnv({ autoMountOverlays: true });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-palette");
    await env.mountPendingOverlays();
    let picker = env.mountedByMod.get("echo-picker")[0];
    await picker.pumpLayout();
    picker.inputStates.at(-1).set_value("Switch theme");
    picker.inputStates.at(-1).emit("change", {}, picker.cx);
    const pkTree1 = await picker.pumpLayout();

    // Drill into Themes
    findAll(pkTree1, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, picker.cx);
    await env.advanceTimers(50);
    const themesTree = await picker.pumpLayout();
    assert.equal(strings(find(themesTree, "picker-mode")), "Theme");

    // Verify opaque theme swatch (R6), switch to Dark HC, then Backspace back to Commands
    const darkHcRow = findAll(themesTree, n => strings(n).includes("echo-contrast-dark") && n.styles.role?.[0] === "button")[0];
    assert.ok(darkHcRow, "Dark Contrast theme row must render");
    const swatch = findAll(darkHcRow, n => n.styles.rounded?.[0] === 5 && n.styles.bg)[0];
    assert.ok(swatch, "theme swatch must render");
    assert.equal(alphaOf(swatch.styles.bg[0]), 1, "R6: theme swatch must be 100% opaque");
    darkHcRow.handlers.on_click({}, picker.cx);
    await env.advanceTimers(100);
    assert.equal(env.themeName, "echo-contrast-dark", "selecting Dark Contrast must switch theme");

    // Reopen palette -> drill into Themes -> Backspace back to Commands
    await tabs.dispatch("open-palette");
    await env.mountPendingOverlays();
    picker = env.mountedByMod.get("echo-picker").at(-1);
    await picker.pumpLayout();
    picker.inputStates.at(-1).set_value("Switch theme");
    picker.inputStates.at(-1).emit("change", {}, picker.cx);
    const pkTreeRe = await picker.pumpLayout();
    findAll(pkTreeRe, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, picker.cx);
    await env.advanceTimers(50);
    const themesTree2 = await picker.pumpLayout();
    const keyNode = findAll(themesTree2, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "backspace" }, picker.cx);
    await env.advanceTimers(50);
    const cmdTree = await picker.pumpLayout();
    assert.equal(strings(find(cmdTree, "picker-mode")), "Commands");

    // Escape starts 100ms exit -> mid-exit reopen with open-search
    findAll(cmdTree, n => typeof n.handlers?.on_key_down === "function")[0].handlers.on_key_down({ keystroke: "escape" }, picker.cx);
    await env.advanceTimers(40);
    await tabs.dispatch("open-search");
    await picker.pumpLayout();
    await env.mountPendingOverlays();
    await env.advanceTimers(100);
    picker = env.mountedByMod.get("echo-picker")?.at(-1);
    assert.ok(picker, "Scenario 1: mid-exit open-search must keep echo-picker mounted");
    assert.equal(picker.isClosed, false);

    // Switch to Commands and invoke Close space -> opens confirm-close-space dialog
    await tabs.dispatch("open-palette");
    await picker.pumpLayout();
    picker.inputStates.at(-1).set_value("Close space");
    picker.inputStates.at(-1).emit("change", {}, picker.cx);
    const filtered = await picker.pumpLayout();
    findAll(filtered, n => strings(n).includes("Close space") && n.styles.role?.[0] === "button")[0]
      .handlers.on_click({}, picker.cx);
    await env.advanceTimers(100);
    assert.ok(env.overlays.some(o => o.mod === "echo-tabs" && o.props?.role === "confirm-close-space"));
    tabs.close();
  });

  it("Scenario 2: Multi-machine Spaces + Worktree -> drag & hover-exit cancel -> Agents collapse/Pin/spaceLens -> Peek Sheet at zoom=2", async () => {
    const env = createHostEnv({
      settings: { zoom: 2, font_family: "JetBrains Mono" },
      spaces: [
        { id: "s1", active: true, name: "Main", folder: "/repo", machine: null, tabs: [{ id: "t1", active: true }] },
        { id: "s2", active: false, name: "WT", folder: "/repo-wt", parent: "s1", worktree: true, machine: null, tabs: [{ id: "t2", active: true }] },
        { id: "s3", active: false, name: "Remote", folder: "/srv", machine: "box-b", tabs: [{ id: "t3", active: true }] },
      ],
      agents: [{ address: "ag-1", space: "s1", title: "Claude", status: "working", started_at: 1_700_000_000_000 }],
      terminals: [
        { address: "ag-1", state: "live" },
        { address: "sub-1", state: "live", parent: "ag-1", title: "Sub", status: "working" },
      ],
      panes: [{ pane: "p1", tab: "t1", terminal: "ag-1" }],
      focused: { space: "s1", tab: "t1", pane: "p1", terminal: "sub-1", cwd: "/repo" },
      hc: async args => args[0] === "machine"
        ? ok(JSON.stringify({ machines: [{ name: "box-b", state: "connected" }] }))
        : ok(JSON.stringify({ lines: ["output"] })),
      exec: async (bin, args, opts) => {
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
    });
    const spaces = await env.mount("echo-spaces", {});
    await env.advanceTimers(250);
    await flushMicrotasks(8);
    const tree1 = await spaces.pumpLayout();

    // Agents list: tab_stop/focusHalo, spaceLens, Pin Crossfade, and fold spine continuity (M11)
    const agRow = find(tree1, "ag-ag-1");
    assert.ok(agRow && agRow.styles.tab_stop?.[0] === true && agRow.styles.border?.[0] === 2,
      "M11: agent row must have tab_stop + focusHalo");
    const subRow = find(tree1, "sub-sub-1");
    assert.ok(subRow, "sub-sub-1 row must render");
    const subLens = findAll(subRow, n => n.styles.border_color && n.styles.bg)[0]
      ?? findAll(tree1, n => (n.springs.top || n.transitions.top) && n.styles.border_color && n.styles.bg)[0];
    assert.ok(subLens, "M11: selected sub-agent must render sculpted spaceLens");

    agRow.handlers.on_hover(true, spaces.cx);
    spaces.render();
    const treeHover = await spaces.pumpLayout();
    const agHover = find(treeHover, "ag-ag-1");
    const pinFadeLive = findAll(agHover, n =>
      (n.elementId ?? "").endsWith("-live") && !n.elementId.startsWith("status-") && Boolean(find(n, "pin-ag-1")))[0];
    assert.ok(pinFadeLive?.transitions?.opacity?.duration > 0, "M11: duration<->Pin must Crossfade on hover");

    find(tree1, "fold-ag-1").handlers.on_click({ click_count: 1 }, spaces.cx);
    const collapseSeed = spaces.render();
    const guides = findAll(collapseSeed, n => (n.elementId ?? "").startsWith("tree-guide-") && n.styles.w?.[0] === 1);
    assert.ok(guides.length >= 2 && find(collapseSeed, "sub-departing-sub-1"),
      "M11: straight vertical tree guides must remain visible during sub-agent collapse");

    // Drag start survives viewport hover exit and cancels on orphaned window mouse move
    const row1 = findAll(tree1, n => typeof n.handlers?.["on_mouse_down:left"] === "function" && strings(n).includes("Main"))[0];
    row1.handlers["on_mouse_down:left"]({}, spaces.cx);
    assert.equal(spaces.view.pressed, "s1");
    const vp = find(spaces.render(), "glass-spaces-list-viewport");
    vp.handlers.on_hover(false, spaces.cx);
    assert.equal(spaces.view.pressed, "s1");
    vp.handlers.on_window_mouse_move({ position: { x: 10, y: 10 }, pressed_button: undefined }, spaces.cx);
    assert.equal(spaces.view.pressed, null);

    // Step into worktree s2 -> spaceLens indents 14px (clear of left-aligned vertical guide)
    env.run("space.select", { id: "s2" });
    const tree2 = spaces.render();
    assert.equal(find(tree2, "space-selection")?.styles?.left?.[0], 14);

    // Peek sheet at zoom=2 (R1) + font_family (R11) + Option A close (U1)
    const peek = await env.mount("echo-agents", { role: "peek-sheet", terminal: "sub-1", overlay: "ov-pk" });
    const pkTree = peek.render();
    find(pkTree, "peek-sheet-root").handlers.on_size_change({ width: 2000, height: 1400 }, peek.cx);
    assert.equal(peek.view.peek.rootSize.width, 1000);
    const hdr = await env.mount("echo-agents", { role: "peek-header", terminal: "sub-1" });
    const hdrTree = hdr.render();
    assert.equal(findAll(hdrTree, n => strings(n).includes("sub-1") && n.styles.font_family)[0].styles.font_family[0], "JetBrains Mono");
    const peekClose = findAll(hdrTree, n => n.styles.accessibility_label?.[0]?.toLowerCase().includes("close"))[0];
    assert.ok(peekClose?.styles.hover && peekClose?.styles.active, "U1: peek close must have Option A hover/active smoked well");

    peek.close();
    hdr.close();
    spaces.close();
    assert.equal(env.activeTimers().length, 0);
  });

  it("Scenario 3: Chrome shell & Tabs lifecycle (Search, inspector toggle, Needs You mid-exit, open-mentioned fallback, close cleanup)", async () => {
    const env = createHostEnv({
      autoMountOverlays: true,
      agents: [
        { address: "a1", status: "blocked", title: "Need 1", space: "space-1" },
        { address: "a2", status: "blocked", title: "Need 2", space: "space-1" },
      ],
      panes: [
        { pane: "p1", tab: "tab-1", mod: "echo-files", terminal: null, cwd: "/repo" },
      ],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: null, cwd: "/repo" },
    });
    const chrome = await env.mount("echo-chrome", {});
    const inspTabs = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const tabs = await env.mount("echo-tabs", {});

    // 1) Sidebar search -> echo-tabs.open-search -> picker
    const cTree1 = await chrome.pumpLayout();
    const sidebar = await env.mount("echo-spaces", {});
    find(await sidebar.pumpLayout(), "command-center").handlers.on_click({}, sidebar.cx);
    sidebar.close();
    await flushMicrotasks(8);
    assert.ok(
      env.ran.some(([cmd, args]) => cmd === "echo-tabs.open-search" && Object.keys(args ?? {}).length === 0),
      "Scenario 3: Sidebar Search must invoke echo-tabs.open-search",
    );
    await env.mountPendingOverlays();
    assert.ok(env.mountedByMod.get("echo-picker")?.length > 0);

    // 2) Inspector toggle (trafficRoom spacer + (⌥⌘I) tooltip) & inspector-tabs baseline alignment (U4)
    const inspToggle = find(cTree1, "inspector-toggle");
    assert.ok(
      inspToggle?.styles?.tooltip?.[0]?.includes("(⌥⌘I)") ||
        findAll(inspToggle, n => n.styles?.tooltip?.[0]?.includes("(⌥⌘I)")).length > 0,
      "M7: inspector-toggle tooltip must include (⌥⌘I)",
    );
    inspToggle.handlers.on_click({}, chrome.cx);
    const cTree2 = await chrome.pumpLayout();
    const toolbar2 = find(cTree2, "hig-toolbar");
    const spacer = find(toolbar2, "traffic-room") ?? toolbar2.childrenList.find(c => c.transitions?.width || c.springs?.width);
    assert.ok(spacer && (spacer.springs.width || spacer.transitions.width), "M7: #hig-toolbar must animate trafficRoom spacer");
    assert.equal(find(await inspTabs.pumpLayout(), "hig-inspector-tabs").styles.pt?.[0], 4);
    assert.equal(find(await inspTabs.pumpLayout(), "hig-inspector-tabs").styles.pb?.[0], 8);

    // 3) Needs You mid-exit toggle (#5)
    const nyBtn = find(cTree2, "needs-you");
    nyBtn.handlers.on_click({}, chrome.cx);
    await env.mountPendingOverlays();
    const nyMenu = env.mountedByMod.get("echo-chrome").find(i => i.props.role === "needs-you-menu");
    const nyTree = await nyMenu.pumpLayout();
    findAll(nyTree, n => n.styles.role?.[0] === "menu")[0].handlers.on_key_down({ keystroke: "escape" }, nyMenu.cx);
    await env.advanceTimers(40);
    nyBtn.handlers.on_click({}, chrome.cx);
    await env.mountPendingOverlays();
    await env.advanceTimers(100);
    assert.ok([...env.activeOverlays.values()].some(o => o.spec.props?.role === "needs-you-menu"),
      "#5: mid-exit click on Needs You pill must keep needs-you-menu active");

    // 4) Non-terminal open-mentioned fallback (R5)
    await tabs.dispatch("open-mentioned");
    assert.ok(env.ran.some(([c, a]) => c === "mod.open" && a.name === "echo-files"));

    // 5) Teardown
    chrome.close();
    inspTabs.close();
    tabs.close();
    assert.equal(env.activeTimers().length, 0);
  });

  it("Scenario 4: Inspector Files workflow (r=17 capsule, Find cmd-g/cmd-shift-g, Composer Disclosure cmd-enter/Esc, Chooser mid-exit, PDF/NB rails, inactive palette)", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      sharedInit: {
        "echo-files.editors": [
          { bundle: "com.microsoft.VSCode", name: "VS Code" },
          { bundle: "com.sublimetext.4", name: "Sublime Text" },
        ],
      },
      agents: [{ address: "term-1", space: "space-1", title: "Claude", status: "idle" }],
      hc: async () => ok(""),
      panes: [
        { pane: "pane-1", tab: "tab-1", mod: "echo-files", terminal: null },
        { pane: "pane-2", tab: "tab-1", terminal: "term-1" },
      ],
      focused: { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: null, cwd: "/repo" },
      texts: {
        "/repo/sub/readme.md": "# Title\nword one word two word",
        "/repo/nb.ipynb": JSON.stringify({
          nbformat: 4, nbformat_minor: 5, metadata: {},
          cells: [{ cell_type: "markdown", source: ["# Intro\nHi"], metadata: {} }],
        }),
      },
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0sub/readme.md\0");
        if (bin === "sh" && args[2] === "inspector-folder") return ok("/repo\0");
        if (bin === "mdfind") return ok("/Applications/App.app\n");
        if (bin === "python3") throw Object.assign(new Error("cannot start python3"), { code: "ENOENT" });
        return ok("");
      },
    });
    const sidebar = await env.mount("echo-files", { bordered: false, glassInspector: true });
    const viewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1",
      file: { path: "/repo/sub/readme.md", name: "readme.md", relative: "sub/readme.md", root: "/repo" },
    });
    const { palette: filesPalette } = await viewer.evaluateFile("hig-ui.js");
    await flushMicrotasks(8);

    // r=17 glass capsule + t.surface
    const vTree = await viewer.pumpLayout();
    assert.ok(findAll(vTree, n => typeof n.elementId === "string" && n.elementId === "viewer-actions-capsule" && n.styles.rounded?.[0] === 17)[0]);

    // Find with OverlayMotion + cmd-g / cmd-shift-g
    await viewer.dispatch("find");
    const vTree2 = await viewer.pumpLayout();
    assert.ok(findAll(vTree2, n => n.springs.top && find(n, "viewer-find-v1")).length > 0);
    viewer.view.find.input.set_value("word");
    viewer.view.find.input.emit("change", {}, viewer.cx);
    const beforeHit = viewer.view.find.index;
    const findKeyTarget = findAll(viewer.render(), n => typeof n.handlers?.on_key_down === "function" && find(n, "viewer-find-v1"))[0]
      ?? find(viewer.render(), "viewer-find-v1");
    findKeyTarget.handlers?.on_key_down?.({ keystroke: "cmd-g" }, viewer.cx);
    assert.equal(viewer.view.find.index, beforeHit + 1);
    findKeyTarget.handlers?.on_key_down?.({ keystroke: "cmd-shift-g" }, viewer.cx);
    assert.equal(viewer.view.find.index, beforeHit);

    // Composer Disclosure + cmd-enter + Escape
    sidebar.view.composer = { target: { relative: "sub/readme.md", path: "/repo/sub/readme.md" }, address: "term-1", sending: false };
    sidebar.view.editor.set_value("Summarize this file");
    const sTree = await sidebar.pumpLayout();
    const composer = find(sTree, "files-composer");
    assert.ok(composer);
    assert.ok(findAll(sTree, n => n.transitions.height && find(n, "files-composer")).length > 0);
    const compKeyNode = findAll(composer, n => typeof n.handlers?.on_key_down === "function")[0]
      ?? findAll(sTree, n => typeof n.handlers?.on_key_down === "function" && find(n, "files-composer"))[0];
    compKeyNode.handlers.on_key_down({ keystroke: "cmd-enter", key: "enter", modifiers: { platform: true } }, sidebar.cx);
    await flushMicrotasks(8);
    assert.ok(env.hcs.some(a => a[0] === "send"));

    sidebar.view.composer = { target: { relative: "sub/readme.md", path: "/repo/sub/readme.md" }, address: "term-1", sending: false };
    const sTree2 = await sidebar.pumpLayout();
    const escKeyNode = findAll(find(sTree2, "files-composer"), n => typeof n.handlers?.on_key_down === "function")[0]
      ?? findAll(sTree2, n => typeof n.handlers?.on_key_down === "function" && find(n, "files-composer"))[0];
    escKeyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, sidebar.cx);
    assert.equal(sidebar.view.composer, null);

    // Open-in chooser sliding pill + mid-exit reopen
    find(sTree2, "files-folder").handlers.on_open_change(true, sidebar.cx);
    const chooserTree = await sidebar.pumpLayout();
    const folderMenu = find(chooserTree, "files-folder-menu");
    assert.ok(folderMenu);
    folderMenu.handlers.on_key_down({ key: "down", keystroke: "down" }, sidebar.cx);
    assert.ok(findAll(sidebar.render(), n => n.springs.top?.response === 170).length > 0);
    folderMenu.handlers.on_key_down({ key: "escape", keystroke: "escape" }, sidebar.cx);
    await env.advanceTimers(40);
    assert.equal(sidebar.view.chooserMotion?.exiting, true);
    const folderPopover = find(sidebar.render(), "files-folder");
    assert.ok(folderPopover?.handlers?.on_open_change, "files-folder popover must expose on_open_change");
    folderPopover.handlers.on_open_change(true, sidebar.cx);
    await env.advanceTimers(100);
    assert.equal(sidebar.view.openMenu, "files-folder");

    // PDF Pages & Notebook TOC rails
    const pdfViewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v-pdf", space: "space-1",
      file: { path: "/repo/doc.pdf", name: "doc.pdf", relative: "doc.pdf", root: "/repo" },
    });
    await flushMicrotasks(8);
    pdfViewer.view.pdf.total = 5;
    pdfViewer.view.pdf.error = null;
    pdfViewer.view.pdf.pages.manual = false;
    find(await pdfViewer.pumpLayout(), "pdf-pages-toggle").handlers.on_click({}, pdfViewer.cx);
    const pdfRailTree = await pdfViewer.pumpLayout();
    assert.ok(find(pdfRailTree, "pdf-pages-rail")?.transitions?.width && find(pdfRailTree, "pdf-pages")?.transitions?.opacity);
    pdfViewer.close();

    const nbViewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v-nb", space: "space-1",
      file: { path: "/repo/nb.ipynb", name: "nb.ipynb", relative: "nb.ipynb", root: "/repo" },
    });
    await flushMicrotasks(8);
    find(await nbViewer.pumpLayout(), "notebook-toc").handlers.on_click({}, nbViewer.cx);
    const nbRailTree = await nbViewer.pumpLayout();
    assert.ok(find(nbRailTree, "notebook-toc-rail")?.transitions?.width && find(nbRailTree, "notebook-toc-panel")?.transitions?.opacity);
    nbViewer.close();

    // Inactive window desaturation via palette() on composer path
    sidebar.view.composer = { target: { relative: "sub/readme.md", path: "/repo/sub/readme.md" }, address: "term-1", sending: false };
    env.windowState.active = true;
    const compActive = findAll(find(await sidebar.pumpLayout(), "files-composer"), n => strings(n) === "sub/readme.md" && n.styles.text_color)[0];
    assert.equal(compActive?.styles?.text_color?.[0], env.colors.dim);
    env.windowState.active = false;
    const compInactive = findAll(find(await sidebar.pumpLayout(), "files-composer"), n => strings(n) === "sub/readme.md" && n.styles.text_color)[0];
    assert.notEqual(compInactive?.styles?.text_color?.[0], env.colors.dim);
    assert.equal(compInactive?.styles?.text_color?.[0], filesPalette().dim);

    sidebar.close();
    viewer.close();
    assert.equal(sidebar.view.treeClosed, true);
    assert.equal(sidebar.view.notebookClosed, true);
    for (const h of [...sidebar.focusHandles, ...viewer.focusHandles]) assert.equal(h.released, true);
  });

  it("Scenario 5: Inspector Source Control (echo-git) full workflow (snapshots skip, Manygit preserve, zoom scale, race guard, details Disclosure, SectionHeader focus, OverlayMotion, close)", async () => {
    const hash = "d".repeat(40);
    let resolveAdd;
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (_bin, args) => {
        if (args.includes("add")) return new Promise(r => { resolveAdd = r; });
        return undefined;
      },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["symbolic-ref"], handler: async () => ok("main\n") },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00HEAD -> main\x00Feat\x00`) },
        { prefix: ["show"], handler: async () => ok("Dev\x1fdev@x\x1fDev\x1f1700000000\x1fFeat\n") },
        { prefix: ["diff-tree"], handler: async (_bin, args) => ok(args.includes("--numstat") ? "2\t1\tapp.js\x00" : "A\x00app.js\x00") },
        { prefix: ["checkout"], handler: async () => ok("") },
      ],
    });
    findLayoutNode(env.layout, "inspector-body").active = "source-control";
    const sc = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await sc.pumpLayout();
    await flushMicrotasks(12);
    const { panelCommands } = await sc.evaluateFile("changes/panel.js");
    const openCmds = panelCommands(loadLayoutJson(), "echo-git", true);
    assert.ok(openCmds.some(([c, a]) => c === "layout.select" && a.stack === "inspector-body" && a.child === "source-control"));

    // Click commit row via v_virtual_list.on_item_click & closeDetail
    const scTree1 = await sc.pumpLayout();
    const scVlist = findAll(scTree1, n => n.kind === "vlist")[0];
    assert.ok(scVlist, "SourceControl vlist must render");
    scVlist.handlers.on_item_click(hash, sc.cx);
    await flushMicrotasks(10);
    assert.equal(sc.view.part.selected, hash);
    sc.view.part.closeDetail(sc.cx);
    await env.advanceTimers(200);
    assert.equal(sc.view.part.selected, null);
    assert.equal(sc.view.part.detailSelection, null);

    // SectionHeader focus & stop_propagation
    const graphToggle = find(scTree1, "sc-graph-toggle");
    assert.ok(graphToggle?.styles?.track_focus, "R10: #sc-graph-toggle must use track_focus");
    const prevStopped = sc.cx.stopped;
    graphToggle.handlers.on_key_down({ keystroke: "enter" }, sc.cx);
    assert.equal(sc.cx.stopped, prevStopped + 1, "R10: SectionHeader must call stop_propagation()");
    graphToggle.handlers.on_key_down({ keystroke: "enter" }, sc.cx);

    // Async race guard on BetterChanges.indexAction
    const changes = sc.view.part.changes;
    changes.sourceOverride = null;
    changes.source = { cwd: "/repoA", on: null };
    changes.root = "/repoA";
    changes.busy = false;
    changes.context = changes.contextKey();
    changes.indexAction("stage", "app.js", sc.cx);
    changes.source = { cwd: "/repoB", on: null };
    changes.root = "/repoB";
    changes.context = changes.contextKey();
    await flushMicrotasks(2);
    assert.equal(typeof resolveAdd, "function");
    resolveAdd(ok(""));
    await flushMicrotasks(8);
    assert.equal(env.store.get("echo-git.reload"), undefined);

    sc.view.part.state = "workspace";
    sc.view.part.workspace = { root: "/ws", repos: [] };
    sc.view.part.adoptSource({ key: "null|/ws", state: "norepo", cwd: "/ws", on: null }, { key: "null|/ws", limit: 200 }, sc.cx);
    assert.equal(sc.view.part.state, "workspace");

    env.settings.zoom = 2;
    sc.render();
    assert.equal(sc.view.part.unit(), 2);

    sc.close();
    assert.equal(sc.view.part.closed, true);
    assert.equal(sc.view.part.changes.watched, null);
    assert.equal(env.activeTimers().length, 0);
    assert.equal(env.activeWatches().length, 0,
      "Scenario 5: SourceControl.close() must stop all watches (including sourceSnapshots)");
    for (const h of sc.focusHandles) assert.equal(h.released, true);
    for (const i of sc.inputStates) assert.equal(i.released, true);
    for (const s of sc.scrollHandles) assert.equal(s.released, true);

    const snapshots = await env.mount("echo-git", { role: "snapshots" });
    await env.advanceTimers(1000);
    await flushMicrotasks(12);
    snapshots.close();
    assert.equal(env.activeTimers().length, 0);
    assert.equal(env.activeWatches().length, 0);

    // Standalone Graph detailsPane Disclosure + #graph-details-close
    const g = await env.mount("echo-git", { role: "graph", folder: "/repo" });
    await flushMicrotasks(12);
    const gTree1 = await g.pumpLayout();
    findAll(gTree1, n => n.kind === "vlist")[0].handlers.on_item_click(hash, g.cx);
    await flushMicrotasks(12);
    const gTree2 = await g.pumpLayout();
    const gClose = find(gTree2, "graph-details-close");
    assert.ok(gClose);
    assert.ok(findAll(gTree2, n => (n.transitions.height || n.springs.height) && find(n, "graph-details-close")).length > 0);
    gClose.handlers.on_click({}, g.cx);
    await env.advanceTimers(200);
    assert.equal(g.view.part.selected, null);
    assert.equal(g.view.part.detailSelection, null);
    g.close();

    // OverlayMotion on Settings, Update, Menu, Dialog confirm fade
    for (const [role, id] of [
      ["settings", "git-graph-settings"],
      ["update", "git-graph-update"],
      ["menu", "git-graph-menu"],
      ["dialog", "git-graph-dialog"],
    ]) {
      const props = role === "menu"
        ? { role, overlay: `ov-s5-${role}`, target: { kind: "commit", commit: { hash, subject: "Feat", parents: [] } }, ctx: { root: "/repo" } }
        : role === "dialog"
          ? { role, overlay: `ov-s5-${role}`, action: { type: "checkout", name: "feat" }, ctx: { root: "/repo", head: hash, current: "main" } }
          : { role, overlay: `ov-s5-${role}` };
      const ov = await env.mount("echo-git", props);
      const ovTree = await ov.pumpLayout();
      assert.ok(findAll(ovTree, n => n.springs.top && n.transitions.opacity && (n.elementId === id || find(n, id))).length > 0);
      if (role === "dialog") {
        find(ovTree, "gd-ok").handlers.on_click({}, ov.cx);
        await flushMicrotasks(8);
        await env.advanceTimers(40);
        assert.equal(env.closedOverlays.includes(`ov-s5-${role}`), false);
        await env.advanceTimers(70);
        assert.equal(env.closedOverlays.includes(`ov-s5-${role}`), true);
      }
      ov.close();
    }
    assert.equal(env.activeTimers().length, 0);
  });

  it("Scenario 6: Toast Shape B lifecycle + echo-menu (nativeFrame vs global v2 themes) + echo-new-menu keyHint + echo-pane hover stability", async () => {
    const env = createHostEnv({
      keys: [{ section: "layout:echo", keys: "cmd-shift-t", action: "tab.new" }],
      panes: [
        { pane: "pane-1", tab: "tab-1", focused: true, terminal: "t1", status: "working" },
        { pane: "p2", tab: "tab-1", focused: false, terminal: "t2", status: "idle" },
      ],
    });
    const toast = await env.mount("echo-toast", {
      overlay: "ov-t", custom: true, title: "Done", level: "info", icon: "icons/claude.svg",
    });
    assert.equal(find(toast.render(), "notification").styles.top?.[0], 10);
    const toastTree = await toast.pumpLayout();
    const badge = find(toastTree, "notification-status-badge");
    assert.ok(badge);
    const badgeSvg = findAll(badge, n => n !== badge && (n.nodeType === "svg" || n.styles?.text_color || n.styles?.bg))[0];
    assert.ok(contrastRatio(badgeSvg?.styles?.text_color?.[0] ?? badgeSvg?.styles?.bg?.[0], badge.styles.bg[0], env.colors.surface) >= 4.5,
      "R6/P3: info toast badge contrast must be >= 4.5:1");
    find(toastTree, "notification-dismiss").handlers.on_click({}, toast.cx);
    assert.equal(find(toast.render(), "notification").styles.top?.[0], 6);
    await env.advanceTimers(100);
    assert.ok(env.closedOverlays.includes("ov-t"));

    const menuGlobal = await env.mount("echo-menu", { overlay: "ov-m", tab: "global" });
    const mText = strings(await menuGlobal.pumpLayout());
    assert.equal(mText.includes("Graphite"), false);
    menuGlobal.close();

    const menuPane = await env.mount("echo-menu", { overlay: "ov-mp", tab: "pane", glassFrame: true, target: { pane: "pane-1" } });
    const mpTree = await menuPane.pumpLayout();
    const paneRow = find(mpTree, "mi-0");
    assert.equal(paneRow.styles.rounded?.[0], paneRow.styles.h[0] / 2);
    find(mpTree, "mi-0").handlers.on_hover(true, menuPane.cx);
    const mpH1 = menuPane.render();
    find(mpH1, "mi-1").handlers.on_hover(true, menuPane.cx);
    assert.ok(findAll(menuPane.render(), n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88).length > 0,
      "#1: echo-menu hover must glide shared sliding pill");
    menuPane.close();

    const nm = await env.mount("echo-new-menu", { overlay: "ov-nm", agents: [] });
    assert.ok(strings(find(await nm.pumpLayout(), "terminal")).includes("⇧⌘T"));
    nm.close();

    const pane2 = await env.mount("echo-pane", { pane: "p2" });
    const unhovered = await pane2.pumpLayout();
    const actionsRest = find(unhovered, "ph-actions-p2");
    assert.ok(actionsRest && actionsRest.styles.w === undefined && actionsRest.styles.h?.[0] === 24,
      "U6a: unhovered inactive split-pane must reserve natural width and 24px height for #ph-actions-p2");
    assert.equal(find(unhovered, "ph-x-p2"), null,
      "U6a: unhovered inactive split-pane must not mount #ph-x-p2");
    find(unhovered, "pane-head-p2").handlers.on_hover(true, pane2.cx);
    const hovered = await pane2.pumpLayout();
    const actionsHovered = find(hovered, "ph-actions-p2");
    assert.ok(actionsHovered && actionsHovered.styles.w === undefined && actionsHovered.styles.h?.[0] === 24,
      "U6a: hovered inactive split-pane must preserve natural width and 24px height for #ph-actions-p2");
    assert.ok(find(hovered, "ph-x-p2"), "U6a: hovered inactive split-pane must reveal #ph-x-p2");
    assert.ok(
      findAll(actionsHovered, n => (n.elementId ?? "").endsWith("-live") && Boolean(find(n, "ph-x-p2")) && n.transitions?.opacity).length > 0,
      "U6a: hovered inactive split-pane must reveal #ph-x-p2 inside Crossfade",
    );
    const splitRight = find(hovered, "ph-r-p2");
    assert.ok(splitRight?.styles.tooltip?.[0]?.includes("⌘") || findAll(splitRight, n => n.styles.tooltip?.[0]?.includes("⌘")).length > 0,
      "U6a: hovered inactive split-pane actions must include shortcut tooltips");
    pane2.close();
  });

  it("Toast piles only expose visible windows through Browser across zoom, themes and accessibility settings", async () => {
    const mod = "echo-toast";
    const env = createHostEnv({ autoMountOverlays: true, settings: { zoom: 1.5 }, viewport: { width: 1500, height: 348 } });
    const tabs = await env.mount("echo-tabs");
    const holes = () => toastHoles(env.store.get(mod + ".stack"), env.store.get(mod + ".session"), env.viewport, 1.5);
    const visible = async () => {
      await env.mountPendingOverlays();
      for (const rec of [...env.activeOverlays.values()]) {
        if (env.activeOverlays.has(rec.id)) await rec.instance.pumpLayout();
      }
      const windows = [...env.activeOverlays.values()].map(rec => rec.instance);
      const currentHoles = holes();
      assert.equal(currentHoles.length > 0, windows.length > 0);
      for (let i = 0; i < currentHoles.length; i++) {
        for (let j = i + 1; j < currentHoles.length; j++) {
          const a = currentHoles[i], b = currentHoles[j];
          const overlap = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
          assert.equal(overlap, false, "toast cutouts must remain disjoint under the native even-odd mask");
        }
      }
      return windows;
    };
    const click = (toast, id) => find(toast.render(), id).handlers.on_click({}, toast.cx);
    for (const [i, title] of ["One", "Two", "Three", "Four", "Five", "Six"].entries())
      await env.mount(mod, { overlay: "host-" + i, title, timeout: 2000 });
    const [pile] = await visible();
    assert.equal(env.activeOverlays.size, 1);
    assert.equal(holes()[0].height, (60 + 10 + 4) * 1.5);
    assert.equal(strings(find(pile.render(), "notification-pile-badge")).trim(), "+5");
    for (const theme of THEME_NAMES) {
      env.setTheme(theme);
      for (const system of [{}, { reduceTransparency: true }, { increaseContrast: true, reduceMotion: true }]) {
        env.store.set("echo.system", system);
        const tree = pile.render();
        assert.equal(find(tree, "notification-repeat-badge"), null);
        const pill = find(tree, "notification-pile-badge");
        assert.ok(contrastRatio(pill.styles.text_color[0], pill.styles.bg[0]) >= 4.5);
        const edge = find(tree, "notification-pile-edge-1");
        assert.deepEqual(edge.styles.bg, find(tree, "notification-swipe-surface").styles.bg);
        if (system.reduceTransparency) assert.equal(alphaOf(edge.styles.bg[0]), 1);
        if (system.increaseContrast) assert.deepEqual(edge.styles.border_1, []);
      }
    }
    click(pile, "notification-pile-badge");
    const [expandedPanel] = await visible();
    assert.equal(env.activeOverlays.size, 1);
    assert.equal(holes().length, 2, "expanded panel exposes both its scroll body and bottom action controls");
    assert.equal(expandedPanel.focusHandles.length, 0);
    const scrollList = find(expandedPanel.render(), "notification-scroll-list");
    assert.deepEqual(scrollList.styles.overflow_y_scroll, []);
    assert.equal(scrollList.childrenList.length, 6);
    click(expandedPanel, "notification-show-less");
    const [again] = await visible();
    assert.equal(holes().length, 2, "collapsed pile exposes both its card and +N badge above it");
    assert.equal(env.activeTimers().filter(t => t.ms === 1900).length, 1);
    click(again, "notification-pile-badge");
    const [clearing] = await visible();
    click(clearing, "notification-clear-all");
    await clearing.pumpLayout();
    assert.ok(!env.activeTimers().some(t => t.ms === 1900));
    await env.advanceTimers(100);
    assert.equal(env.activeOverlays.size, 0);
    assert.equal(holes().length, 0);
    assert.deepEqual(env.activeTimers(), []);
    tabs.close();
  });

  it("Scenario 7: Package-wide integrity & accessibility audit across all 11 mods, layouts, themes, RECIPE, and icons", async () => {
    // 11x hig-ui.js parity
    const hashes = WORKSPACE_MODS.map(m => sha256(path.join(MODS_DIR, m, "hig-ui.js")));
    assert.equal(new Set(hashes).size, 1);

    // 11x mod.json Echo titles
    for (const m of WORKSPACE_MODS) {
      const mj = JSON.parse(fs.readFileSync(path.join(MODS_DIR, m, "mod.json"), "utf8"));
      assert.ok(mj.title.startsWith("Echo "));
    }

    // Layout JSON + SVG
    const layout = loadLayoutJson();
    assert.equal(layout.terminal_line_height, 1.08);

    // 4-theme x 3-accessibility-mode contrast check
    const themes = loadAllThemes();
    assert.ok(contrastRatio(themes["echo-dark"].colors.accent_foreground, themes["echo-dark"].colors.accent) >= 4.5);
    for (const name of THEME_NAMES) {
      for (const solid of [false, true]) {
        for (const contrast of [false, true]) {
          const { env, higUi } = await mountHigUi(name, {
            sharedInit: { "echo.system": { reduceTransparency: solid, increaseContrast: contrast } },
          });
          const m = higUi.glassMaterial(env.colors);
          assert.equal(m.dangerForeground, "#ffffff");
          assert.ok(contrastRatio(m.dangerForeground, m.dangerFill) >= 4.5);
          const lens = higUi.spaceLens(element(), higUi.glassLook(env.colors));
          if (solid || contrast) assert.equal(alphaOf(lens.styles.bg[0]), 1);
        }
      }
    }
  });
});
