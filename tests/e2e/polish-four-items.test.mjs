import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHostEnv, find, findAll, flushMicrotasks, strings } from "./harness.mjs";

const INSPECTOR_MOTION = "echo.inspector-motion";

describe("Item 1: Right panel expand/collapse sync & inspector scrollbar cleanup", () => {
  it("InspectorSurface uses left(0), visible 0.28 enter seed, and suppresses hover scrollbars on exit", async () => {
    const env = createHostEnv({
      layout: {
        id: "root",
        children: [
          {
            id: "inspector",
            type: "column",
            hidden: false,
            children: [
              { id: "inspector-tabs", type: "block" },
              {
                id: "inspector-body",
                type: "stack",
                active: "files",
                children: [
                  { id: "files", type: "block" },
                  { id: "source-control", type: "block" },
                ],
              },
            ],
          },
        ],
      },
      sharedInit: {
        [INSPECTOR_MOTION]: { kind: "enter", space: "space-1", view: "files", serial: 1, seed: true, from: 0, at: Date.now() },
      },
    });
    const chrome = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const files = await env.mount("echo-files", { mode: "sidebar", glassInspector: true, hoverScrollbars: true });

    const topSeed = find(chrome.render(), "hig-inspector-surface");
    assert.deepEqual(topSeed.styles.left, [0], "inspector header must stay at left(0) without right-edge clipping");
    assert.deepEqual(topSeed.styles.opacity, [0.28], "inspector header frame-1 seed must be 0.28 matching SidebarSurface");
    assert.equal(topSeed.springs.left, undefined);

    // Trigger lead prime to animate enter -> 1 over 180ms
    await chrome.pumpLayout();
    const topLive = find(chrome.render(), "hig-inspector-surface");
    assert.deepEqual(topLive.styles.left, [0]);
    assert.deepEqual(topLive.styles.opacity, [1]);
    assert.equal(topLive.transitions.opacity.duration, 180);

    // Populate hovered scrollbar in Files, then trigger inspector exit -> cleared & suppressed
    files.view.hoveredScrollbars = new Set(["files-list"]);
    files.view.entries.set("", [{ name: "a.js", dir: false }]);
    files.view.root = "/repo";
    files.view.key = JSON.stringify({ cwd: "/repo", on: null });
    env.store.set(INSPECTOR_MOTION, { kind: "exit", space: "space-1", view: "files", serial: 2, seed: false, at: Date.now() });
    const exitTree = files.render();
    assert.equal(files.view.hoveredScrollbars.size, 0, "inspector exit must clear hoveredScrollbars in Files");
    assert.equal(find(exitTree, "scrollbar-files-list"), null, "inspector exit must not mount hover scrollbar");
    const bottomExit = find(exitTree, "hig-inspector-surface");
    assert.deepEqual(bottomExit.styles.left, [0]);
    assert.deepEqual(bottomExit.styles.opacity, [0]);
    assert.equal(bottomExit.transitions.opacity.duration, 140);

    chrome.close();
    files.close();
  });
});

describe("Item 2: Liquid Glass Rename Tab & Rename Space dialogs", () => {
  it("RenameDialog renders sculpted glass dialog, submits trimmed rename or empty reset, and dismisses cleanly", async () => {
    const env = createHostEnv({
      spaces: [
        {
          id: "sp-1", active: true, name: "CustomSpace", named: true, folder: "/tmp/my-repo",
          tabs: [{ id: "tab-1", index: 1, name: "1", named: false, active: true }],
        },
      ],
      panes: [{ pane: "pane-1", tab: "tab-1", terminal: "term-1", focused: true }],
    });

    // 1) Rename unnamed Tab -> presets original displayed name and selects all, Rename submits trimmed tab.rename
    const tabDlg = await env.mount("echo-tabs", { role: "rename-tab", spaceId: "sp-1", tabId: "tab-1", overlay: "ov-rt" });
    const tabTree = await tabDlg.pumpLayout();
    assert.ok(strings(tabTree).includes("Rename Tab"));
    assert.ok(strings(tabTree).includes("Leave empty to use its number."));
    assert.ok(!strings(tabTree).includes("ESC"));
    assert.deepEqual(find(tabTree, "rename-dialog-card").styles.bg, [env.colors.popover]);
    assert.equal(tabDlg.inputStates[0].value(), "1", "unnamed tab presets its current displayed name in the input");
    tabDlg.inputStates[0].set_value("  Build Logs  ");
    tabDlg.inputStates[0].emit("change", {}, tabDlg.cx);
    tabDlg.inputStates[0].emit("submit", {}, tabDlg.cx);
    assert.ok(env.closedOverlays.includes("ov-rt"));
    assert.ok(env.ran.some(([cmd, args]) => cmd === "tab.rename" && args.id === "tab-1" && args.name === "Build Logs"));
    assert.ok(env.ran.some(([cmd, args]) => cmd === "pane.focus" && args.pane === "pane-1"));

    // 1b) Unnamed Space presets its folder-derived original name; unchanged Rename is a clean no-op
    env.ran.length = 0;
    env.spaces.push({ id: "sp-auto", active: false, name: "my-project", named: false, folder: "/tmp/my-project", tabs: [{ id: "tab-a", index: 1, name: "1", named: false, active: true }] });
    const autoDlg = await env.mount("echo-tabs", { role: "rename-space", spaceId: "sp-auto", overlay: "ov-ra" });
    await autoDlg.pumpLayout();
    assert.equal(autoDlg.inputStates[0].value(), "my-project", "unnamed space presets its original name");
    autoDlg.inputStates[0].emit("submit", {}, autoDlg.cx);
    assert.equal(env.ran.filter(([cmd]) => cmd === "space.rename").length, 0, "saving unchanged unnamed space preserves dynamic naming");

    // 2) Rename named Space -> prefilled value, clearing to "" resets to folder name
    env.ran.length = 0;
    const spDlg = await env.mount("echo-tabs", { role: "rename-space", spaceId: "sp-1", overlay: "ov-rs" });
    const spTree = await spDlg.pumpLayout();
    assert.ok(strings(spTree).includes("Rename Space"));
    assert.ok(strings(spTree).includes("Leave empty to name after its folder."));
    assert.equal(spDlg.inputStates[0].value(), "CustomSpace", "named space prefills existing custom name");
    spDlg.inputStates[0].set_value("   ");
    spDlg.inputStates[0].emit("change", {}, spDlg.cx);
    find(spTree, "rename-save").handlers.on_click({}, spDlg.cx);
    assert.ok(env.closedOverlays.includes("ov-rs"));
    assert.ok(env.ran.some(([cmd, args]) => cmd === "space.rename" && args.id === "sp-1" && args.name === ""));

    // 3) Keep drafts on outside clicks. Escape dismisses without renaming.
    env.ran.length = 0;
    const cancelDlg = await env.mount("echo-tabs", { role: "rename-tab", spaceId: "sp-1", tabId: "tab-1", overlay: "ov-rc" });
    const cancelTree = await cancelDlg.pumpLayout();
    const outNode = findAll(cancelTree, n => typeof n.handlers?.on_mouse_down_out === "function")[0];
    assert.equal(outNode, undefined);
    find(cancelTree, "rename-dialog").handlers.on_key_down({ keystroke: "escape" }, cancelDlg.cx);
    await env.advanceTimers(120);
    assert.ok(env.closedOverlays.includes("ov-rc"));
    assert.equal(env.ran.filter(([cmd]) => cmd === "tab.rename").length, 0);
  });

  it("Menu, Picker, and Tabs commands route tab.rename and space.rename into v2 RenameDialog", async () => {
    const env = createHostEnv({
      keys: [
        { section: "layout:echo", keys: "f2", action: "echo-tabs.rename-tab" },
        { section: "layout:echo", keys: "shift-f2", action: "echo-tabs.rename-space" },
      ],
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("rename-tab");
    assert.deepEqual(env.overlays.at(-1).props, { role: "rename-tab", spaceId: "space-1", tabId: "tab-1" });
    await tabs.dispatch("rename-space");
    assert.deepEqual(env.overlays.at(-1).props, { role: "rename-space", spaceId: "space-1" });

    // Space context menu -> Rename shows ⇧F2 hint and opens rename-space dialog
    const spaceMenu = await env.mount("echo-menu", { tab: "space", target: { id: "space-1", folder: "/repo" }, git: null, overlay: "ov-sm" });
    const smTree = await spaceMenu.pumpLayout();
    const renameRow = findAll(smTree, n => n.styles.role?.[0] === "menu_item" && strings(n).includes("Rename"))[0];
    assert.ok(renameRow && strings(renameRow).includes("⇧F2"), "Space menu Rename row should show ⇧F2 shortcut hint");
    renameRow.handlers.on_click({}, spaceMenu.cx);
    await env.advanceTimers(120);
    assert.deepEqual(env.overlays.at(-1).props, { role: "rename-space", spaceId: "space-1" });

    // Tab context menu -> Rename shows F2 hint and opens rename-tab dialog
    const tabMenu = await env.mount("echo-menu", { tab: "tab", target: { id: "tab-1", space: "space-1" }, overlay: "ov-tm" });
    const tmTree = await tabMenu.pumpLayout();
    const tabRenameRow = findAll(tmTree, n => n.styles.role?.[0] === "menu_item" && strings(n).includes("Rename"))[0];
    assert.ok(tabRenameRow && strings(tabRenameRow).includes("F2"), "Tab menu Rename row should show F2 shortcut hint");
    tabRenameRow.handlers.on_click({}, tabMenu.cx);
    await env.advanceTimers(120);
    assert.deepEqual(env.overlays.at(-1).props, { role: "rename-tab", spaceId: "space-1", tabId: "tab-1" });

    // Picker Commands -> Rename tab opens Liquid Glass dialog without restoring pane focus
    env.ran.length = 0;
    const picker = await env.mount("echo-picker", { overlay: "ov-pk" });
    env.store.set("echo-picker.mode", { mode: "commands", seq: 1 });
    await picker.pumpLayout();
    picker.inputStates.at(-1).set_value("Rename tab");
    picker.inputStates.at(-1).emit("change", {}, picker.cx);
    const pkTree = await picker.pumpLayout();
    findAll(pkTree, n => n.styles.role?.[0] === "button" && strings(n).includes("Rename tab"))[0].handlers.on_click({}, picker.cx);
    await env.advanceTimers(120);
    assert.deepEqual(env.overlays.at(-1).props, { role: "rename-tab", spaceId: "space-1", tabId: "tab-1" });
    assert.equal(env.ran.filter(([cmd]) => cmd === "pane.focus").length, 0, "Picker must not steal focus away from RenameDialog");

    tabs.close();
  });
});

describe("Item 3: Space drag-and-drop accuracy when scrolled, stable slot IDs, threshold, and window-level tracking", () => {
  it("uses anchor-delta hit testing when scrolled (no double-counting), enforces drag threshold, and commits across viewport edge", async () => {
    const spaceList = Array.from({ length: 8 }, (_, i) => ({
      id: `s${i}`, active: i === 4, name: `Space ${i}`, folder: `/tmp/s${i}`, machine: null,
      tabs: [{ id: `t${i}`, active: true }],
    }));
    const env = createHostEnv({
      settings: { zoom: 1 },
      spaces: spaceList,
      panes: spaceList.map((s, i) => ({ pane: `p${i}`, tab: `t${i}`, terminal: `term-${i}`, focused: i === 4, cwd: s.folder })),
    });
    const inst = await env.mount("echo-spaces", {});
    // Simulate scrolled down 152px (4 rows of 38px scrolled off the top)
    inst.view.scroll.offset = () => ({ x: 0, y: 152 });
    const tree0 = await inst.pumpLayout();

    // Every space slot has a stable ID for GPUI spring keying
    for (const s of spaceList) {
      assert.ok(find(tree0, `space-row-${s.id}`), `slot for ${s.id} must have stable ID space-row-${s.id}`);
    }

    // Press s4 (origTop = 4 * 38 = 152) at window y = 95 (row bounds y = 80..114)
    const row4 = find(tree0, "space-s4");
    row4.handlers["on_mouse_down:left"]({ position: { x: 40, y: 95 }, bounds: { x: 10, y: 80, width: 200, height: 34 } }, inst.cx);
    const treePressed = inst.render();
    const vp = find(treePressed, "glass-spaces-list-viewport");

    // 3px jitter (< 6px threshold) must NOT start drag; releasing inside source selects s4
    vp.handlers.on_window_mouse_move({ position: { x: 41, y: 98 }, pressed_button: "left" }, inst.cx);
    assert.equal(inst.view.dragged, false, "movement below 6px drag threshold must stay a click");
    vp.handlers["on_window_mouse_up:left"]({ position: { x: 41, y: 98 } }, inst.cx);
    assert.ok(env.ran.some(([cmd, args]) => cmd === "space.select" && args.id === "s4"));
    assert.equal(env.ran.filter(([cmd]) => cmd === "space.move").length, 0);

    // Now drag s4 down by 1 row (+38px -> window y = 133): must hit s5 (NOT jump 4 rows down to s7!)
    env.ran.length = 0;
    const tree1 = inst.render();
    find(tree1, "space-s4").handlers["on_mouse_down:left"]({ position: { x: 40, y: 95 }, bounds: { x: 10, y: 80, width: 200, height: 34 } }, inst.cx);
    const vp1 = find(inst.render(), "glass-spaces-list-viewport");
    vp1.handlers.on_window_mouse_move({ position: { x: 40, y: 133 }, pressed_button: "left" }, inst.cx);
    assert.equal(inst.view.dragged, true);
    assert.equal(inst.view.over, "s5", "scrolled drag down 1 row must land on s5, not double-count scroll offset");

    // Dragged row renders elevated accent drag highlight (and hides underlying active space-selection double-rim)
    const dragTree = inst.render();
    const draggedRow = find(dragTree, "space-s4");
    const highlight = find(draggedRow, "space-drag-highlight");
    assert.ok(highlight, "actively dragged Space row must display #space-drag-highlight");
    assert.ok(highlight.styles.bg?.[0], "drag highlight must have accent-tinted background fill");
    assert.ok(highlight.styles.border_color?.[0], "drag highlight must have accent border");
    assert.equal(draggedRow.styles.opacity, undefined, "dragged Space must stay crisp instead of dimming to 0.5");
    assert.deepEqual(find(dragTree, "space-selection").styles.opacity, [0], "underlying active lens hides while active space is highlighted as dragged");

    // Drag far below viewport into Agents (window y = 500): stays alive and clamps cleanly to last space s7
    vp1.handlers.on_hover(false, inst.cx);
    vp1.handlers.on_window_mouse_move({ position: { x: 40, y: 500 }, pressed_button: "left" }, inst.cx);
    assert.equal(inst.view.pressed, "s4");
    assert.equal(inst.view.over, "s7", "dragging below list into Agents must clamp to last valid same-machine row");

    // Release anywhere in window commits space.move to index 8
    vp1.handlers["on_window_mouse_up:left"]({ position: { x: 40, y: 500 } }, inst.cx);
    assert.deepEqual(env.ran.filter(([cmd]) => cmd === "space.move"), [["space.move", { id: "s4", index: 8 }]]);
    inst.close();
  });
});

describe("Item 4: Pointer clicks suppress blue focusHalo while preserving keyboard Tab focus rings", () => {
  it("suppresses focusHalo on pointer hover/press for Spaces, Inspector tabs, and Tab + button, and restores pane focus on Inspector tab click", async () => {
    const env = createHostEnv({
      layout: {
        id: "root",
        children: [
          {
            id: "inspector",
            type: "column",
            hidden: false,
            children: [
              { id: "inspector-tabs", type: "block" },
              {
                id: "inspector-body",
                type: "stack",
                active: "files",
                children: [
                  { id: "files", type: "block" },
                  { id: "source-control", type: "block" },
                ],
              },
            ],
          },
        ],
      },
      panes: [{ pane: "pane-1", tab: "tab-1", terminal: "term-1", focused: true }],
    });

    // 1) Inspector tab: keyboard focus ring present initially, suppressed on hover & mouse-down, restores pane focus on click
    const chrome = await env.mount("echo-chrome", { role: "inspector-tabs" });
    await chrome.pumpLayout();
    const scTab = () => find(chrome.render(), "inspector-tab-source-control");
    assert.ok(scTab().styles.focus, "inspector tab keeps keyboard Tab focus ring at rest");
    scTab().handlers.on_hover(true, chrome.cx);
    assert.equal(scTab().styles.focus, undefined, "hovering inspector tab suppresses pointer blue focus ring before mouse-down");
    const scHandle = chrome.view.controlFocus.get("source-control");
    scHandle.focused = true;
    scTab().handlers["on_mouse_down:left"]({ bounds: { x: 0, y: 0, width: 100, height: 24 } }, chrome.cx);
    scTab().handlers.on_hover(false, chrome.cx);
    assert.equal(scTab().styles.focus, undefined, "pointer-focused inspector tab keeps blue focus ring suppressed even after hover leaves");
    scTab().handlers.on_click({}, chrome.cx);
    assert.ok(env.ran.some(([cmd, args]) => cmd === "pane.focus" && args.pane === "pane-1"),
      "clicking an inspector tab restores focus to the active pane");

    // 2) Space row: suppressed on hover and mouse-down/long-click, restored once focus leaves for keyboard Tab
    const spaces = await env.mount("echo-spaces", {});
    await spaces.pumpLayout();
    const spRow = () => find(spaces.render(), "space-space-1");
    assert.ok(spRow().styles.focus, "space row keeps keyboard Tab focus ring at rest");
    spRow().handlers.on_hover(true, spaces.cx);
    assert.equal(spRow().styles.focus, undefined, "hovering space row suppresses blue focus halo before mouse-down");
    const spHandle = spaces.view.rowFocus.get("space-1");
    spHandle.focused = true;
    spRow().handlers["on_mouse_down:left"]({}, spaces.cx);
    assert.equal(spRow().styles.focus, undefined, "long-clicking space row paints zero blue focus halo");
    spRow().handlers["on_mouse_up:left"]({}, spaces.cx);
    assert.equal(spRow().styles.focus, undefined, "single-clicking space row paints zero blue focus halo");
    spHandle.focused = false;
    spRow().handlers.on_hover(false, spaces.cx);
    assert.ok(spRow().styles.focus, "keyboard Tab focus ring returns once pointer focus clears");

    // 3) Inline + tab button: suppressed on hover/mouse-down
    const tabs = await env.mount("echo-tabs", {});
    const plusBtn = () => find(tabs.render(), "tab-new-inline");
    assert.ok(plusBtn().styles.focus, "tab + button keeps keyboard Tab focus ring at rest");
    plusBtn().handlers.on_hover(true, tabs.cx);
    assert.equal(plusBtn().styles.focus, undefined, "hovering tab + button suppresses blue focus halo");

    chrome.close();
    spaces.close();
    tabs.close();
  });
});

describe("Follow-up polish: Worktree close -> parent space & File preview close -> left tab", () => {
  it("closing an active worktree space via CloseTabPrompt or externally navigates to its parent space instead of next by order", async () => {
    const makeEnv = (activeId = "wt-1") => createHostEnv({
      spaces: [
        { id: "main", active: activeId === "main", name: "Main", folder: "/repo", machine: null, tabs: [{ id: "t-main", active: true }] },
        { id: "wt-1", active: activeId === "wt-1", name: "feat-1", folder: "/repo-wt1", machine: null, tabs: [{ id: "t-wt1", active: true }] },
        { id: "other", active: activeId === "other", name: "Other", folder: "/other", machine: null, tabs: [{ id: "t-other", active: true }] },
      ],
      panes: [
        { pane: "p-main", tab: "t-main", terminal: "term-m", cwd: "/repo" },
        { pane: "p-wt1", tab: "t-wt1", terminal: "term-w", cwd: "/repo-wt1", focused: activeId === "wt-1" },
        { pane: "p-other", tab: "t-other", terminal: "term-o", cwd: "/other", focused: activeId === "other" },
      ],
      sharedInit: {
        "echo.worktree-parents": { "wt-1": "main" },
      },
    });

    // 1) Closing active worktree via Close Space dialog selects parent "main" before space.close
    const env1 = makeEnv("wt-1");
    const dlg = await env1.mount("echo-tabs", { role: "confirm-close-space", spaceId: "wt-1", overlay: "ov-cw" });
    find(dlg.render(), "tab-close-confirm").handlers.on_click({}, dlg.cx);
    assert.deepEqual(
      env1.ran.filter(([cmd]) => cmd === "space.select" || cmd === "space.close"),
      [["space.select", { id: "main" }], ["space.close", { id: "wt-1", confirmed: true }]],
      "closing active worktree space must navigate to parent space before closing",
    );
    assert.equal(env1.spaces.find(s => s.active)?.id, "main");

    // 2) Closing an INACTIVE worktree space must NOT yank focus away from current active space
    const env2 = makeEnv("other");
    const dlg2 = await env2.mount("echo-tabs", { role: "confirm-close-space", spaceId: "wt-1", overlay: "ov-cw2" });
    find(dlg2.render(), "tab-close-confirm").handlers.on_click({}, dlg2.cx);
    assert.deepEqual(
      env2.ran.filter(([cmd]) => cmd === "space.select" || cmd === "space.close"),
      [["space.close", { id: "wt-1", confirmed: true }]],
      "closing an inactive worktree space must leave the active space untouched",
    );
    assert.equal(env2.spaces.find(s => s.active)?.id, "other");

    // 3) Closing an active worktree externally (e.g. terminal exit -> Herdr jumps to "other"): echo-spaces redirects to parent "main"
    const env3 = makeEnv("wt-1");
    const spView = await env3.mount("echo-spaces", {});
    spView.view.git[JSON.stringify([null, "/repo"])] = { name: "repo", branch: "main", ahead: 0, behind: 0, repo: JSON.stringify([null, "/repo/.git"]), linked: false };
    spView.view.git[JSON.stringify([null, "/repo-wt1"])] = { name: "repo", branch: "feat-1", ahead: 0, behind: 0, repo: JSON.stringify([null, "/repo/.git"]), linked: true };
    spView.render();
    await flushMicrotasks(4);
    assert.deepEqual(env3.store.get("echo.worktree-parents"), { "wt-1": "main" });

    // Simulate external close of wt-1 with Herdr auto-selecting "other" (next space in order)
    env3.spaces.splice(1, 1);
    env3.spaces[1].active = true; // "other"
    spView.render();
    await flushMicrotasks(4);
    assert.ok(env3.ran.some(([cmd, args]) => cmd === "space.select" && args.id === "main"),
      "external worktree closure must redirect from next space back to parent space");
    assert.equal(env3.spaces.find(s => s.active)?.id, "main");
    spView.close();
  });

  it("closing an active file preview tab selects the previous (left) tab instead of next (right)", async () => {
    const makeEnv = (activeTab = "t-prev") => createHostEnv({
      spaces: [{
        id: "sp-1", active: true, name: "Repo", folder: "/repo",
        tabs: [
          { id: "t-left", index: 1, name: "1", active: activeTab === "t-left" },
          { id: "t-prev", index: 2, name: "README.md", active: activeTab === "t-prev" },
          { id: "t-right", index: 3, name: "3", active: activeTab === "t-right" },
        ],
      }],
      panes: [
        { pane: "p-left", tab: "t-left", terminal: "term-1" },
        { pane: "p-prev", tab: "t-prev", mod: "echo-files" },
        { pane: "p-right", tab: "t-right", terminal: "term-2" },
      ],
      sharedInit: {
        "echo-files.viewers": {
          v1: { space: "sp-1", tab: "t-prev", preview: true, file: { path: "/repo/README.md" } },
        },
      },
    });

    // 1) Direct close via × glyph or ⌘W (requestClose) selects t-left before tab.close
    const env1 = makeEnv("t-prev");
    const tabs1 = await env1.mount("echo-tabs", {});
    tabs1.render();
    tabs1.view.requestClose("sp-1", "t-prev");
    assert.deepEqual(env1.ran, [
      ["tab.select", { id: "t-left" }],
      ["tab.close", { id: "t-prev" }],
    ], "closing active file preview tab must select the left tab first");
    assert.equal(env1.spaces[0].tabs.find(t => t.active)?.id, "t-left");
    tabs1.close();

    // 2) Closing an INACTIVE file preview tab must NOT switch the active tab
    const env2 = makeEnv("t-right");
    const tabs2 = await env2.mount("echo-tabs", {});
    tabs2.render();
    tabs2.view.requestClose("sp-1", "t-prev");
    assert.deepEqual(env2.ran, [["tab.close", { id: "t-prev" }]], "closing inactive preview tab must not steal focus");
    assert.equal(env2.spaces[0].tabs.find(t => t.active)?.id, "t-right");
    tabs2.close();

    // 3) External close (e.g. pane.close on header ×) where Herdr jumped right to t-right -> echo-tabs selects t-left
    const env3 = makeEnv("t-prev");
    const tabs3 = await env3.mount("echo-tabs", {});
    tabs3.render();
    env3.spaces[0].tabs.splice(1, 1); // remove t-prev
    env3.spaces[0].tabs[1].active = true; // Herdr picked t-right (right neighbor)
    tabs3.render();
    await flushMicrotasks(4);
    assert.deepEqual(env3.ran, [["tab.select", { id: "t-left" }]], "external preview tab close must redirect from right neighbor to left neighbor");
    assert.equal(env3.spaces[0].tabs.find(t => t.active)?.id, "t-left");
    tabs3.close();
  });
});
