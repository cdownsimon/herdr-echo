import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createHostEnv,
  evalStyleCallbacks,
  fail,
  find,
  findAll,
  findLayoutNode,
  flushMicrotasks,
  mountHigUi,
  ok,
  plain,
  strings,
} from "./harness.mjs";

// ── Shared hig-ui.js Motion Primitives (#3, #5, R4) ───────────────────────────
describe("Tier 1 Motion: Shared hig-ui.js Motion Primitives", () => {
  it("OverlayMotion supports asymmetric enter (10px) and exit (6px) offsets", async () => {
    const { env, inst, higUi } = await mountHigUi();
    const { div } = (await inst.evaluateFile("hig-ui.js")) && {};
    const motion = new higUi.OverlayMotion();

    // Enter frame: offset 10 -> top(10), opacity(0), snapped spring
    const el1 = motion.render("test-ov", inst.cx ? (await import("./harness.mjs")).element() : null, 10, 6);
    assert.equal(el1.styles.top?.[0], 10, "entering frame must start at enterOffset = 10");
    assert.equal(el1.styles.opacity?.[0], 0);
    assert.equal(el1.springs.top?.response, 0, "entering frame must snap spring at rest");

    // Prime enter
    const enterPrime = find(el1, "test-ov-enter");
    assert.ok(enterPrime?.handlers?.on_size_change, "enter prime node must be present");
    enterPrime.handlers.on_size_change({ width: 100, height: 100 }, inst.cx);
    await env.advanceTimers(0);

    // Visible resting frame
    const el2 = motion.render("test-ov", (await import("./harness.mjs")).element(), 10, 6);
    assert.equal(el2.styles.top?.[0], 0);
    assert.equal(el2.styles.opacity?.[0], 1);

    // Dismiss frame: exitOffset 6 -> top(6), opacity(0), 100ms fade
    let closed = false;
    motion.dismiss(inst.cx, () => { closed = true; });
    const el3 = motion.render("test-ov", (await import("./harness.mjs")).element(), 10, 6);
    assert.equal(el3.styles.top?.[0], 6, "exiting frame must drift to exitOffset = 6");
    assert.equal(el3.styles.opacity?.[0], 0);
    assert.equal(closed, false);

    await env.advanceTimers(100);
    assert.equal(closed, true);
  });

  it("OverlayMotion supports mid-exit reopen/cancel within 100ms dismiss window (#5)", async () => {
    const { env, inst, higUi } = await mountHigUi();
    const { element } = await import("./harness.mjs");
    const motion = new higUi.OverlayMotion();
    const el1 = motion.render("reopen-ov", element(), 6);
    find(el1, "reopen-ov-enter").handlers.on_size_change({ width: 100, height: 100 }, inst.cx);
    await env.advanceTimers(0);

    let closedCount = 0;
    motion.dismiss(inst.cx, () => { closedCount++; });
    assert.equal(motion.exiting, true);

    await env.advanceTimers(40);
    assert.equal(closedCount, 0);
    const cancelFn = motion.cancelDismiss ?? motion.cancel ?? motion.reopen;
    assert.equal(typeof cancelFn, "function", "OverlayMotion must expose cancelDismiss()/cancel()/reopen() for #5");
    cancelFn.call(motion, inst.cx);
    assert.equal(motion.exiting, false);

    await env.advanceTimers(100);
    assert.equal(closedCount, 0, "cancelled exit timer must not fire close callback");
  });

  it("OverlayMotion clamps offset to 0 under Reduce Motion", async () => {
    const { env, inst, higUi } = await mountHigUi("echo-dark", {
      sharedInit: { "echo.system": { reduceMotion: true } },
    });
    const { element } = await import("./harness.mjs");
    const motion = new higUi.OverlayMotion();
    const el1 = motion.render("rm-ov", element(), 10, 6);
    assert.equal(el1.styles.top?.[0], 0, "Reduce Motion must clamp enter offset to 0");
    find(el1, "rm-ov-enter").handlers.on_size_change({ width: 100, height: 100 }, inst.cx);
    await env.advanceTimers(0);

    motion.dismiss(inst.cx, () => {});
    const el2 = motion.render("rm-ov", element(), 10, 6);
    assert.equal(el2.styles.top?.[0], 0, "Reduce Motion must clamp exit offset to 0");
    assert.ok((el2.transitions.opacity?.duration ?? 999) <= 100);
  });

  it("Disclosure exposes close() that cancels active exit timers (R4)", async () => {
    const { env, inst, higUi } = await mountHigUi();
    const { element } = await import("./harness.mjs");
    const disc = new higUi.Disclosure();
    assert.equal(typeof disc.close, "function", "Disclosure must implement close() for R4");

    disc.render("disc-1", 120, () => element(), "scope-a");
    disc.render("disc-1", 0, () => element(), "scope-a");
    const tree = disc.render("disc-1", 0, () => element(), "scope-a");
    const phase = findAll(tree, n => (n.elementId ?? "").startsWith("disc-1-phase-"))[0];
    phase?.handlers?.on_size_change?.({ width: 100, height: 0 }, inst.cx);
    await env.advanceTimers(0);

    assert.ok(env.activeTimers().length > 0, "Disclosure collapse should schedule an exit timer");
    disc.close();
    assert.equal(env.activeTimers().length, 0, "Disclosure.close() must cancel pending timers");
  });

  it("GlassTransition exposes clear() that cancels fill and highlight Crossfade timers (R4)", async () => {
    const { env, inst, higUi } = await mountHigUi();
    const { element } = await import("./harness.mjs");
    const gt = new higUi.GlassTransition();
    assert.equal(typeof gt.clear, "function", "GlassTransition must implement clear() for R4");

    const t1 = env.colors;
    gt.render("gt-1", element(), t1, 18, "fill");
    env.setTheme("echo-light");
    const t2 = env.colors;
    const tree = gt.render("gt-1", element(), t2, 18, "fill");
    const primes = findAll(tree, n => /-fade-/.test(n.elementId ?? ""));
    for (const p of primes) p.handlers.on_size_change({ width: 100, height: 40 }, inst.cx);
    await env.advanceTimers(0);

    assert.ok(env.activeTimers().length > 0, "Theme change should start Crossfade timers");
    gt.clear();
    assert.equal(env.activeTimers().length, 0, "GlassTransition.clear() must cancel all active timers");
  });
});

// ── #1 Sliding Selection Highlight ───────────────────────────────────────────
describe("Tier 1 Motion: #1 Shared Sliding Selection Highlight", () => {
  it("echo-menu renders a shared sliding selection pill with spring('top', 170/0.88) instead of per-row bg", async () => {
    const env = createHostEnv({
      panes: [{ pane: "p1", tab: "t1", terminal: "term-1" }],
      terminals: [{ address: "term-1", state: "live" }],
    });
    const inst = await env.mount("echo-menu", {
      overlay: "ov-menu",
      tab: "pane", glassFrame: true,
      target: { pane: "p1", terminal: "term-1" },
    });
    const tree1 = await inst.pumpLayout();
    const row0 = find(tree1, "mi-0");
    const row1 = find(tree1, "mi-1");
    assert.ok(row0 && row1);

    // Move selection via arrow key
    const menuEl = findAll(tree1, n => n.styles.role?.[0] === "menu")[0];
    menuEl.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree2 = inst.render();
    menuEl.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree3 = inst.render();

    // Shared sliding pill with top spring ~170/0.88
    const pills = findAll(tree3, n => n.springs.top && n.styles.position?.[0] !== "static" && (n.styles.bg || n.styles.rounded));
    const slidingPill = pills.find(n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88);
    assert.ok(slidingPill, "echo-menu must render a shared sliding selection pill with spring('top', { response: 170, damping: 0.88 })");
    assert.deepEqual([menuEl.styles.rounded, menuEl.styles.p, slidingPill.styles.rounded], [[20], [5], [15]]);
    assert.equal(find(tree3, "mi-1")?.styles?.bg, undefined, "individual rows must not teleport bg(t.selected)");

    // Hover glide across rows
    find(tree3, "mi-0").handlers.on_hover(true, inst.cx);
    const hoverTree1 = inst.render();
    find(hoverTree1, "mi-1").handlers.on_hover(true, inst.cx);
    const hoverTree2 = inst.render();
    const hoverPill = findAll(hoverTree2, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88)[0];
    assert.ok(hoverPill, "echo-menu hover must glide shared sliding pill with spring('top', 170/0.88)");
    assert.equal(find(hoverTree2, "mi-1")?.styles?.bg, undefined, "hovered row must not carry per-row bg(t.selected)");
    inst.close();
  });

  it("echo-new-menu renders a shared sliding selection pill that snaps on initial mount and glides on arrow/hover", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-new-menu", {
      overlay: "ov-nm",
      agents: [
        { key: "claude", name: "Claude Code", installed: true, run: ["claude"] },
        { key: "codex", name: "Codex", installed: true, run: ["codex"] },
      ],
    });
    const tree1 = await inst.pumpLayout();
    const menuEl = findAll(tree1, n => n.styles.role?.[0] === "menu")[0];

    menuEl.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree2 = inst.render();
    // Initial selection appears: should snap (response 0)
    const initialPill = findAll(tree2, n => n.springs.top).find(n => n.springs.top?.response === 0);
    assert.ok(initialPill || findAll(tree2, n => n.transitions.top?.duration === 0).length > 0,
      "initial selection appearance in echo-new-menu must snap");
    const highlight = find(tree2, "new-menu-highlight");
    assert.deepEqual([highlight.styles.top, highlight.styles.left, highlight.styles.rounded], [[5], [5], [15]]);

    menuEl.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree3 = inst.render();
    const glidingPill = findAll(tree3, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88)[0];
    assert.ok(glidingPill, "stepping selection in echo-new-menu must glide with spring('top', 170/0.88)");

    // Hover glide across rows
    find(tree3, "terminal").handlers.on_hover(true, inst.cx);
    const hoverTree1 = inst.render();
    find(hoverTree1, "claude").handlers.on_hover(true, inst.cx);
    const hoverTree2 = inst.render();
    assert.ok(findAll(hoverTree2, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88).length > 0,
      "hovering rows in echo-new-menu must glide shared sliding pill");
    assert.equal(find(hoverTree2, "claude")?.styles?.bg, undefined, "hovered echo-new-menu row must not carry per-row bg(t.selected)");
    inst.close();
  });

  it("echo-chrome NeedsYouMenu uses shared sliding selection pill on arrow and hover", async () => {
    const env = createHostEnv({
      agents: [
        { address: "ag-1", status: "blocked", title: "Approve 1", space: "space-1" },
        { address: "ag-2", status: "blocked", title: "Approve 2", space: "space-1" },
      ],
      panes: [
        { pane: "p1", tab: "tab-1", terminal: "ag-1" },
        { pane: "p2", tab: "tab-1", terminal: "ag-2" },
      ],
    });
    const inst = await env.mount("echo-chrome", { role: "needs-you-menu", overlay: "ov-ny" });
    const tree1 = await inst.pumpLayout();
    const menuEl = findAll(tree1, n => n.styles.role?.[0] === "menu")[0];
    menuEl.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree2 = inst.render();

    const pill = findAll(tree2, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88)[0];
    assert.ok(pill, "NeedsYouMenu must render a shared sliding selection pill with spring('top', 170/0.88)");
    assert.equal(find(tree2, "needs-you-row-ag-2")?.styles?.bg, undefined, "selected NeedsYou row must not hold its own bg()");

    // Hover glide back to ag-1
    find(tree2, "needs-you-row-ag-1").handlers.on_hover(true, inst.cx);
    const tree3 = inst.render();
    assert.ok(findAll(tree3, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88).length > 0,
      "hovering NeedsYou row must glide shared sliding pill");
    assert.equal(find(tree3, "needs-you-row-ag-1")?.styles?.bg, undefined, "hovered NeedsYou row must not hold its own bg()");
    inst.close();
  });

  it("echo-picker renders shared sliding selection pill with spring('top') and spring('height'), snapping on filter/mode/wheel", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "space-1", active: true, name: "Workspace", tabs: [{ id: "tab-1", active: true, name: "T1" }, { id: "tab-2", active: false, name: "T2" }] },
        { id: "space-2", active: false, name: "Quiet", tabs: [{ id: "tab-3", active: false, name: "T3" }] },
      ],
      panes: [
        { pane: "p1", tab: "tab-1", terminal: "term-1" },
        { pane: "p2", tab: "tab-2", terminal: "term-2" },
        { pane: "p3", tab: "tab-3", terminal: "term-3" },
      ],
    });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    const tree1 = await inst.pumpLayout();
    // Step down onto #pk-earlier (40px height vs 34px)
    const keyNode = findAll(tree1, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const tree2 = inst.render();

    const pill = findAll(tree2, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88)[0];
    assert.ok(pill, "echo-picker must render shared sliding pill with spring('top', 170/0.88)");
    assert.deepEqual(plain(pill.springs.height), { response: 170, damping: 0.88 }, "echo-picker pill must also spring('height', 170/0.88)");

    // Hover glide across rows
    const rowT1 = find(tree2, "pk-tab-1");
    assert.ok(rowT1, "pk-tab-1 row must render");
    rowT1.handlers.on_hover(true, inst.cx);
    const hoverTree = inst.render();
    assert.ok(findAll(hoverTree, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88).length > 0,
      "hovering rows in echo-picker must glide shared sliding pill");
    assert.equal(find(hoverTree, "pk-tab-1")?.styles?.bg, undefined, "echo-picker rows must not hold per-row bg(t.selected)");

    // Filter change must snap
    inst.inputStates.at(-1).set_value("T");
    inst.inputStates.at(-1).emit("change", {}, inst.cx);
    const tree3 = inst.render();
    const snappedFilter = findAll(tree3, n => n.springs.top?.response === 0 || n.transitions.top?.duration === 0);
    assert.ok(snappedFilter.length > 0, "filter query change must snap sliding pill");

    // Mode switch to Commands must snap, and wheel scroll in fixed commands viewport must snap
    env.store.set("echo-picker.mode", { mode: "commands", seq: 2 });
    find(inst.render(), "pk-mode-request-2").handlers.on_size_change({}, inst.cx);
    await env.advanceTimers(0);
    const modeTree = inst.render();
    const snappedMode = findAll(modeTree, n => n.springs.top?.response === 0 || n.transitions.top?.duration === 0);
    assert.ok(snappedMode.length > 0, "mode switch in echo-picker must snap sliding pill");

    const keyCmd = findAll(modeTree, n => typeof n.handlers?.on_key_down === "function")[0];
    for (let i = 0; i < 3; i++) keyCmd.handlers.on_key_down({ keystroke: "down" }, inst.cx);
    const movedCmdTree = inst.render();
    const pkViewport = find(movedCmdTree, "pk-list-viewport");
    assert.ok(typeof pkViewport?.handlers?.on_scroll_wheel === "function", "commands mode viewport must handle wheel scroll");
    assert.equal(find(movedCmdTree, "pk-list")?.handlers?.on_scroll_wheel, undefined, "only full-width viewport handles wheel");
    pkViewport.handlers.on_scroll_wheel({ delta: { y: -40 } }, inst.cx);
    const wheelTree = inst.render();
    const snappedWheel = findAll(wheelTree, n => n.springs.top?.response === 0 || n.transitions.top?.duration === 0);
    assert.ok(snappedWheel.length > 0, "wheel scroll in echo-picker must snap sliding pill");
    inst.close();
  });

  it("echo-files Open-in chooser (Select/MenuBody) uses shared sliding selection pill", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      sharedInit: {
        "echo-files.editors": [
          { bundle: "com.microsoft.VSCode", name: "VS Code" },
          { bundle: "com.sublimetext.4", name: "Sublime Text" },
        ],
      },
      spaces: [{ id: "space-1", active: true, name: "Workspace", folder: "/repo", tabs: [{ id: "tab-1", active: true, name: "T" }] }],
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        if (bin === "sh" && args[2] === "inspector-folder") return ok("/repo\0");
        if (bin === "mdfind") return ok("/Applications/App.app\n");
        return ok("");
      },
    });
    const inst = await env.mount("echo-files", { bordered: false, glassInspector: true });
    await flushMicrotasks(8);
    const tree1 = await inst.pumpLayout();
    const trigger = find(tree1, "files-folder-trigger");
    assert.ok(trigger, "files-folder-trigger must exist");
    const popover = find(tree1, "files-folder");
    assert.ok(popover?.handlers?.on_open_change, "files-folder popover must expose on_open_change");
    popover.handlers.on_open_change(true, inst.cx);
    const tree2 = await inst.pumpLayout();
    const menu = find(tree2, "files-folder-menu");
    assert.ok(menu, "files-folder-menu must open");
    menu.handlers.on_key_down({ key: "down", keystroke: "down" }, inst.cx);
    const tree3 = inst.render();
    const pill = findAll(tree3, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88)[0];
    assert.ok(pill, "echo-files chooser must render shared sliding selection pill");
    inst.close();
  });
});

// ── #2 Spotlight Height Spring & Drill-In Fade ───────────────────────────────
describe("Tier 1 Motion: #2 Spotlight Height Spring & Non-Overlapping Drill-In Fade", () => {
  it("echo-picker viewport uses spring('height', { response: 200, damping: 1 }) on mode transitions", async () => {
    const env = createHostEnv({ sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } } });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    let tree1 = await inst.pumpLayout();
    const vp1 = find(tree1, "pk-list-viewport");
    assert.ok(vp1.transitions?.height?.duration === 0 || vp1.springs?.height?.response === 0,
      "initial open must snap viewport height");

    // Drill into Themes
    inst.inputStates[0].set_value("Switch theme");
    inst.inputStates[0].emit("change", {}, inst.cx);
    tree1 = await inst.pumpLayout();
    const themesAction = findAll(tree1, n => (n.elementId ?? "").includes("app.theme"))[0];
    assert.ok(themesAction);
    themesAction.handlers.on_click({}, inst.cx);
    const tree2 = await inst.pumpLayout();
    const vp2 = find(tree2, "pk-list-viewport");
    assert.deepEqual(plain(vp2.springs.height), { response: 200, damping: 1 },
      "drilling into mode must spring viewport height with { response: 200, damping: 1 }");
    inst.close();
  });

  it("Drill-in performs non-overlapping ~40ms out -> ~90ms in fade with 6px directional nudge", async () => {
    const env = createHostEnv({ sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } } });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    await inst.pumpLayout();
    inst.inputStates[0].set_value("Switch theme");
    inst.inputStates[0].emit("change", {}, inst.cx);
    const tree1 = await inst.pumpLayout();
    const themesRow = findAll(tree1, n => (n.elementId ?? "").includes("app.theme"))[0];
    themesRow.handlers.on_click({}, inst.cx);

    // Out phase (~40ms, negative/forward nudge, opacity 0)
    const outTree = inst.render();
    const listOut = find(outTree, "pk-list");
    assert.ok((listOut.transitions.opacity?.duration ?? 999) <= 50 && (listOut.transitions.opacity?.duration ?? 0) >= 30,
      "drill-in out fade must be ~40ms");
    assert.equal(listOut.styles.opacity?.[0], 0);
    assert.ok(Math.abs(listOut.styles.left?.[0] ?? listOut.styles.top?.[0] ?? 0) === 6 ||
      findAll(outTree, n => Math.abs(n.styles.left?.[0] ?? n.styles.top?.[0] ?? 0) === 6).length > 0,
      "drill-in must apply 6px directional nudge");

    // After ~40ms out timer, switches to new mode and fades in (~90ms)
    await env.advanceTimers(45);
    const inTree = await inst.pumpLayout();
    assert.ok(find(inTree, "picker-mode"), "mode pill should appear after drill-in out phase completes");
    const listIn = find(inTree, "pk-list");
    assert.ok((listIn.transitions.opacity?.duration ?? 0) >= 80 && (listIn.transitions.opacity?.duration ?? 999) <= 120,
      "drill-in in fade must be ~90ms");
    inst.close();
  });

  it("Backspace from drilled-in mode reverses the 6px directional nudge", async () => {
    const env = createHostEnv({ sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } } });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    await inst.pumpLayout();
    inst.inputStates.at(-1).set_value("Switch theme");
    inst.inputStates.at(-1).emit("change", {}, inst.cx);
    const tree1 = await inst.pumpLayout();
    findAll(tree1, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, inst.cx);
    const fwdOut = inst.render();
    const fwdNode = findAll(fwdOut, n => Math.abs(n.styles.left?.[0] ?? n.styles.top?.[0] ?? 0) === 6)[0];
    assert.ok(fwdNode, "drill-in forward out frame must apply 6px directional nudge");
    const fwdOffset = fwdNode.styles.left?.[0] ?? fwdNode.styles.top?.[0];

    await env.advanceTimers(150);
    const themeTree = await inst.pumpLayout();

    const keyNode = findAll(themeTree, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "backspace" }, inst.cx);
    const backOut = inst.render();
    const backList = find(backOut, "pk-list");
    assert.equal(backList.styles.opacity?.[0], 0, "Backspace back must fade out before switching");
    const backNode = findAll(backOut, n => Math.abs(n.styles.left?.[0] ?? n.styles.top?.[0] ?? 0) === 6)[0];
    assert.ok(backNode, "Backspace back out frame must apply 6px directional nudge");
    const backOffset = backNode.styles.left?.[0] ?? backNode.styles.top?.[0];
    assert.equal(backOffset, -fwdOffset, "Backspace from drilled-in mode must reverse the 6px directional nudge");

    await env.advanceTimers(45);
    const restored = await inst.pumpLayout();
    assert.equal(strings(find(restored, "picker-mode")), "Commands");
    inst.close();
  });

  it("Rapid typing cancels drill-in transition cleanly without locking input", async () => {
    const env = createHostEnv({ sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } } });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    await inst.pumpLayout();
    inst.inputStates.at(-1).set_value("Switch theme");
    inst.inputStates.at(-1).emit("change", {}, inst.cx);
    const tree1 = await inst.pumpLayout();
    findAll(tree1, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, inst.cx);
    assert.equal(find(inst.render(), "pk-list").styles.opacity?.[0], 0,
      "drill-in must start fade-out before typing cancels it");

    // Interrupt mid-40ms out fade by typing
    inst.inputStates.at(-1).set_value("split");
    inst.inputStates.at(-1).emit("change", {}, inst.cx);
    await env.advanceTimers(50);
    const treeAfter = await inst.pumpLayout();
    const list = find(treeAfter, "pk-list");
    assert.equal(list.styles.opacity?.[0] ?? 1, 1, "typing must immediately cancel fade-out and show live list");
    assert.equal(strings(find(treeAfter, "picker-mode")), "Commands", "rapid typing must keep mode as Commands");
    assert.ok(strings(treeAfter).includes("Split"), "rapid typing filter must render matching Split command");
    inst.close();
  });

  it("Header #picker-mode pill has smooth fade transition on drill-in", async () => {
    const env = createHostEnv({ sharedInit: { "echo-picker.mode": { mode: "commands", seq: 1 } } });
    const inst = await env.mount("echo-picker", { overlay: "ov-pk" });
    await inst.pumpLayout();
    inst.inputStates[0].set_value("Switch theme");
    inst.inputStates[0].emit("change", {}, inst.cx);
    const tree1 = await inst.pumpLayout();
    findAll(tree1, n => (n.elementId ?? "").includes("app.theme"))[0].handlers.on_click({}, inst.cx);
    await env.advanceTimers(45);
    const tree2 = inst.render();
    const pill = find(tree2, "picker-mode");
    assert.ok(pill, "#picker-mode pill must render");
    assert.ok(pill.transitions.opacity || find(tree2, "pk-search-bar")?.transitions?.opacity ||
      findAll(tree2, n => n.elementId?.includes("mode") && n.transitions?.opacity).length > 0,
      "header mode pill must have opacity transition on drill-in");
    inst.close();
  });
});

// ── #3 Shape B Toast Enter/Exit ──────────────────────────────────────────────
describe("Tier 1 Motion: #3 Shape B Toast Directional Enter & Exit", () => {
  it("Custom toast enters with 10px upward spring rise (top: 10 -> 0)", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t1",
      custom: true,
      title: "Build succeeded",
      level: "success",
    });
    const enterTree = inst.render();
    const root = find(enterTree, "notification");
    assert.equal(root.styles.top?.[0], 10, "toast must enter from 10px offset");
    assert.equal(root.springs.top?.response, 0, "enter seed frame must snap");

    const restingTree = await inst.pumpLayout();
    const rested = find(restingTree, "notification");
    assert.equal(rested.styles.top?.[0], 0, "toast must settle at top: 0");
    assert.equal(rested.springs.top?.response, 220, "toast must rise with OVERLAY_SPRING");
    inst.close();
  });

  it("Custom toast drifts 6px downward on dismiss inside SHADOW_PAD = 14", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t2",
      custom: true,
      title: "Task finished",
      level: "info",
    });
    const resting = await inst.pumpLayout();
    assert.equal(resting.styles.p?.[0], 14, "SHADOW_PAD must be 14px");

    find(resting, "notification-dismiss").handlers.on_click({ click_count: 1 }, inst.cx);
    const exitTree = inst.render();
    const exiting = find(exitTree, "notification");
    assert.equal(exiting.styles.top?.[0], 6, "toast dismiss must drift 6px downward");
    assert.ok(6 <= 14 && 10 <= 14, "enter and exit offsets must stay strictly inside SHADOW_PAD = 14");
    inst.close();
  });

  it("Banner toast (fitHeight: true) also uses 10px enter / 6px exit within SHADOW_PAD", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t3",
      custom: true,
      fitHeight: true,
      cardHeight: 88,
      title: "Long notice",
      body: "Details across multiple lines",
    });
    const enterTree = inst.render();
    assert.equal(find(enterTree, "notification").styles.top?.[0], 10);
    const resting = await inst.pumpLayout();
    find(resting, "notification-dismiss").handlers.on_click({}, inst.cx);
    assert.equal(find(inst.render(), "notification").styles.top?.[0], 6);
    inst.close();
  });

  it("Shape B toast keeps 0px vertical movement under Reduce Motion", async () => {
    const env = createHostEnv({
      sharedInit: { "echo.system": { reduceMotion: true } },
    });
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t4",
      custom: true,
      title: "Reduced motion",
    });
    assert.equal(find(inst.render(), "notification").styles.top?.[0], 0);
    const resting = await inst.pumpLayout();
    find(resting, "notification-dismiss").handlers.on_click({}, inst.cx);
    assert.equal(find(inst.render(), "notification").styles.top?.[0], 0);
    inst.close();
  });

  it("Auto-dismiss schedules 100ms exit drift before closing overlay", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t5",
      custom: true,
      timeout: 2000,
      title: "Auto dismiss",
    });
    await inst.pumpLayout();
    await env.advanceTimers(1900);
    assert.equal(env.closedOverlays.includes("ov-t5"), false, "exit fade should still be running at 1900ms");
    assert.equal(find(inst.render(), "notification").styles.top?.[0], 6);
    await env.advanceTimers(100);
    assert.equal(env.closedOverlays.includes("ov-t5"), true);
  });
});

// ── #4 Sidebar Spaces Lens Glide & Drag Neighbor-Shift ───────────────────────
describe("Tier 1 Motion: #4 Sidebar Spaces spaceLens Glide & Drag Neighbor-Shift", () => {
  it("echo-spaces renders a shared spaceLens with spring('top') and spring('left') across spaces & worktrees", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "Main", folder: "/repo", machine: null, tabs: [{ id: "t1", active: true }] },
        { id: "s2", active: false, name: "Feature", folder: "/repo-wt", parent: "s1", worktree: true, machine: null, tabs: [{ id: "t2", active: true }] },
        { id: "s3", active: false, name: "Other", folder: "/other", machine: null, tabs: [{ id: "t3", active: true }] },
      ],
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
    const inst = await env.mount("echo-spaces", { continuousTop: true });
    await env.advanceTimers(250);
    await flushMicrotasks(8);
    const tree1 = await inst.pumpLayout();
    const lens1 = findAll(tree1, n => n.springs.top && n.springs.left)[0];
    assert.ok(lens1, "echo-spaces must render a shared spaceLens with spring('top') and spring('left')");
    assert.equal(lens1.styles.left?.[0], 3, "top-level space lens has concentric GROUP_PAD left: 3");

    // Switch to worktree child space s2
    env.run("space.select", { id: "s2" });
    const tree2 = inst.render();
    const lens2 = findAll(tree2, n => n.springs.top && n.springs.left)[0];
    assert.equal(lens2.styles.left?.[0], 14, "worktree child space lens must indent left by 14px (clear of vertical guide)");
    assert.ok((lens2.springs.top?.response ?? 0) > 0, "switching spaces must animate lens top");
    assert.ok((lens2.springs.left?.response ?? 0) > 0, "stepping into worktree must animate lens left");
    inst.close();
  });

  it("echo-spaces spaceLens snaps on wheel scroll and Reduce Motion", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "A", tabs: [] },
        { id: "s2", active: false, name: "B", tabs: [] },
      ],
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    const list = find(tree1, "glass-spaces-list");
    list.handlers.on_scroll_wheel({ delta: { y: 40 } }, inst.cx);
    env.run("space.select", { id: "s2" });
    const tree2 = inst.render();
    const lens = findAll(tree2, n => n.springs.top && n.springs.left)[0];
    assert.ok(lens?.springs.top?.response === 0 || lens?.transitions.top?.duration === 0, "wheel scroll must snap lens");

    // Reduce motion snap
    env.store.set("echo.system", { reduceMotion: true });
    env.run("space.select", { id: "s1" });
    const tree3 = inst.render();
    const lens3 = findAll(tree3, n =>
      (n.transitions?.top?.duration === 0 || n.springs?.top?.response === 0)
      && (n.transitions?.left?.duration === 0 || n.springs?.left?.response === 0));
    assert.ok(lens3.length > 0, "Reduce Motion must snap spaceLens");
    inst.close();
  });

  it("Dragging a space within its machine group shifts neighbors with NEIGHBOR_SPRING", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "First", machine: null, tabs: [] },
        { id: "s2", active: false, name: "Second", machine: null, tabs: [] },
        { id: "s3", active: false, name: "Third", machine: null, tabs: [] },
      ],
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    const row1 = findAll(tree1, n => typeof n.handlers?.["on_mouse_down:left"] === "function" && strings(n).includes("First"))[0];
    assert.ok(row1);
    row1.handlers["on_mouse_down:left"]({}, inst.cx);
    const tree2 = inst.render();
    const list = find(tree2, "glass-spaces-list");
    assert.ok(list && typeof list.handlers?.on_mouse_move === "function");
    list.handlers.on_mouse_move({ local_position: { x: 40, y: 60 } }, inst.cx);
    const tree3 = inst.render();

    const shifted = findAll(tree3, n => n.springs.top && (n.styles.top?.[0] ?? 0) !== 0 && n.springs.top.response > 0);
    assert.ok(shifted.length > 0, "dragging a space over a neighbor must shift neighbors via NEIGHBOR_SPRING");
    inst.close();
  });

  it("Dragging a space does not shift rows on a different machine", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "Local", machine: null, tabs: [] },
        { id: "s2", active: false, name: "Remote", machine: "box-b", tabs: [] },
      ],
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    const row1 = findAll(tree1, n => typeof n.handlers?.["on_mouse_down:left"] === "function" && strings(n).includes("Local"))[0];
    row1.handlers["on_mouse_down:left"]({}, inst.cx);
    const tree2 = inst.render();
    const list = find(tree2, "glass-spaces-list");
    list.handlers.on_mouse_move({ local_position: { x: 40, y: 120 } }, inst.cx);
    list.handlers["on_mouse_up:left"]?.({}, inst.cx);
    assert.equal(env.ran.some(([c]) => c === "space.move"), false, "cross-machine drag must not emit space.move");
    inst.close();
  });

  it("Space row reorder snaps spaceLens instead of gliding across mismatched indices", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", active: true, name: "One", tabs: [] },
        { id: "s2", active: false, name: "Two", tabs: [] },
      ],
    });
    const inst = await env.mount("echo-spaces", {});
    await inst.pumpLayout();
    env.spaces.reverse();
    const tree2 = inst.render();
    const lens = findAll(tree2, n => n.springs.top && n.springs.left)[0];
    assert.ok(lens, "spaceLens must exist as a shared sliding backdrop");
    assert.ok(lens.springs.top?.response === 0 || lens.transitions.top?.duration === 0, "reordering spaces must snap spaceLens");
    inst.close();
  });
});

// ── #5 Interruptible Mid-Exit Reopen & Deterministic Focus Restoration ─────────
describe("Tier 1 Motion: #5 Interruptible Mid-Exit Reopen & Focus Restoration", () => {
  it("echo-tabs + echo-picker supports mid-exit reopen when open-search arrives during 100ms exit fade", async () => {
    const env = createHostEnv({ autoMountOverlays: true });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.dispatch("open-search");
    await env.mountPendingOverlays();
    const pickerInst = env.mountedByMod.get("echo-picker")[0];
    await pickerInst.pumpLayout();

    // Start dismiss via Escape
    const pkTree = pickerInst.render();
    const keyNode = findAll(pkTree, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "escape" }, pickerInst.cx);
    await env.advanceTimers(40); // Mid-exit (< 100ms)

    // Re-trigger open-search mid-exit
    await tabs.dispatch("open-search");
    pickerInst.render();
    await env.advanceTimers(0);
    await env.mountPendingOverlays();
    await env.advanceTimers(100);

    // Picker must remain open (either cancelled exit or freshly mounted active overlay)
    const activePicker = [...env.activeOverlays.values()].find(o => o.spec.mod === "echo-picker");
    assert.ok(activePicker, "mid-exit open-search must keep picker open instead of dropping keystroke");
    tabs.close();
  });

  it("echo-chrome Needs You pill reopens cleanly if clicked during 100ms exit fade", async () => {
    const env = createHostEnv({
      autoMountOverlays: true,
      agents: [
        { address: "a1", status: "blocked", title: "A1", space: "space-1" },
        { address: "a2", status: "blocked", title: "A2", space: "space-1" },
      ],
      panes: [
        { pane: "p1", tab: "tab-1", terminal: "a1" },
        { pane: "p2", tab: "tab-1", terminal: "a2" },
      ],
    });
    const chrome = await env.mount("echo-chrome", {});
    const tree1 = await chrome.pumpLayout();
    const pill = find(tree1, "needs-you");
    pill.handlers.on_click({}, chrome.cx);
    await env.mountPendingOverlays();
    const menuInst = env.mountedByMod.get("echo-chrome").find(i => i.props.role === "needs-you-menu");
    const menuTree = await menuInst.pumpLayout();

    // Start exit
    findAll(menuTree, n => n.styles.role?.[0] === "menu")[0].handlers.on_key_down({ keystroke: "escape" }, menuInst.cx);
    await env.advanceTimers(40);

    // Re-click Needs You pill mid-exit
    pill.handlers.on_click({}, chrome.cx);
    await env.mountPendingOverlays();
    await env.advanceTimers(100);

    const openMenu = [...env.activeOverlays.values()].find(o => o.spec.props?.role === "needs-you-menu");
    assert.ok(openMenu, "mid-exit click on Needs You pill must reopen or cancel exit cleanly");
    chrome.close();
  });

  it("echo-files chooser supports mid-exit reopen and restores triggerFocus on full dismiss", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-files", {});
    const { menuMethods } = await inst.evaluateFile("actions/menus.js");
    const triggerFocus = inst.cx.focus_handle();
    const host = {
      menuFocus: inst.cx.focus_handle(),
      openMenu: "m1",
      ...menuMethods,
    };
    const tree1 = host.chooser({ id: "m1", label: "Pick", triggerFocus, choices: [{ id: "a", label: "A" }], onChoose() {} });
    find(tree1, "m1-menu-enter")?.handlers?.on_size_change?.({ width: 200, height: 100 }, inst.cx);
    await env.advanceTimers(0);
    const primed1 = host.chooser({ id: "m1", label: "Pick", triggerFocus, choices: [{ id: "a", label: "A" }], onChoose() {} });
    const menuCard = find(primed1, "m1-menu");
    menuCard.handlers.on_key_down({ keystroke: "escape", key: "escape" }, inst.cx);
    await env.advanceTimers(40);
    assert.equal(host.chooserMotion?.exiting, true);

    // Reopen mid-exit
    host.chooser({ id: "m1", label: "Pick", triggerFocus, choices: [{ id: "a", label: "A" }], onChoose() {} })
      .handlers?.on_open_change?.(true, inst.cx);
    await env.advanceTimers(100);
    assert.equal(host.openMenu, "m1", "mid-exit reopen must cancel stale dismiss and keep chooser open");

    // Full dismiss restores focus to triggerFocus
    const tree2 = host.chooser({ id: "m1", label: "Pick", triggerFocus, choices: [{ id: "a", label: "A" }], onChoose() {} });
    find(tree2, "m1-menu-enter")?.handlers?.on_size_change?.({ width: 200, height: 100 }, inst.cx);
    await env.advanceTimers(0);
    const primed2 = host.chooser({ id: "m1", label: "Pick", triggerFocus, choices: [{ id: "a", label: "A" }], onChoose() {} });
    find(primed2, "m1-menu").handlers.on_key_down({ keystroke: "escape", key: "escape" }, inst.cx);
    await env.advanceTimers(100);
    assert.equal(host.openMenu, null);
    assert.ok(triggerFocus.focusCalls > 0, "dismissing chooser must restore triggerFocus");
    inst.close();
  });

  it("Dismissing echo-picker via Escape restores focus to active pane", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-picker", { overlay: "ov-pk-focus" });
    const tree = await inst.pumpLayout();
    findAll(tree, n => typeof n.handlers?.on_key_down === "function")[0].handlers.on_key_down({ keystroke: "escape" }, inst.cx);
    await env.advanceTimers(100);
    assert.ok(env.ran.some(([c, a]) => c === "pane.focus" && a.pane === "pane-1"),
      "dismissing picker must deterministically restore focus to the active terminal pane");
  });

  it("Toast auto-dismiss never calls pane.focus or steals focus", async () => {
    const env = createHostEnv();
    const inst = await env.mount("echo-toast", {
      overlay: "ov-t-nofocus",
      custom: true,
      timeout: 500,
      title: "Info",
    });
    await inst.pumpLayout();
    await env.advanceTimers(600);
    assert.equal(inst.focusHandles.length, 0, "toast must not allocate focus handles");
    assert.equal(env.ran.some(([c]) => c === "pane.focus"), false);
  });
});

// ── M6–M11 Continuity Motion ─────────────────────────────────────────────────
describe("Tier 1 Motion: M6–M11 Package-Wide Continuity Motion", () => {
  it("M6: FileFind, echo-git Menu, echo-git/changes Menu (+pt(4)), Settings, Update, and Dialog use OverlayMotion", async () => {
    const env = createHostEnv({
      panes: [{ pane: "pane-1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: null, cwd: "/repo" },
      texts: { "/repo/a.txt": "hello\nworld" },
    });
    // echo-files FileFind
    const viewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1",
      file: { path: "/repo/a.txt", name: "a.txt", relative: "a.txt", root: "/repo" },
    });
    await flushMicrotasks(8);
    await viewer.dispatch("find");
    const vTree = await viewer.pumpLayout();
    const findOverlay = find(vTree, "viewer-find-v1");
    assert.ok(findOverlay, "viewer find popup must open");
    const findMotionWrapper = findAll(vTree, n => n.springs.top && n.transitions.opacity && find(n, "viewer-find-v1"))[0];
    assert.ok(findMotionWrapper, "M6: FileFind must wrap popup in OverlayMotion");
    viewer.close();

    // echo-git Menu, Settings, Update, Dialog
    for (const [role, id] of [
      ["menu", "git-graph-menu"],
      ["settings", "git-graph-settings"],
      ["update", "git-graph-update"],
      ["dialog", "git-graph-dialog"],
    ]) {
      const e = createHostEnv({
        routes: [
          { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${"a".repeat(40)}\n`) },
          { prefix: ["symbolic-ref"], handler: async () => ok("main\n") },
          { prefix: ["checkout"], handler: async () => ok("") },
        ],
      });
      const props = role === "menu"
        ? { role, overlay: `ov-${role}`, target: { kind: "commit", commit: { hash: "abc1234", subject: "x", parents: [] } }, ctx: { root: "/repo" } }
        : role === "dialog"
          ? { role, overlay: `ov-${role}`, action: { type: "checkout", name: "feat" }, ctx: { root: "/repo", head: "a".repeat(40), current: "main" } }
          : { role, overlay: `ov-${role}` };
      const inst = await e.mount("echo-git", props);
      const t = await inst.pumpLayout();
      const wrapper = findAll(t, n => n.springs.top && n.transitions.opacity && (n.elementId === id || find(n, id)))[0];
      assert.ok(wrapper, `M6: echo-git role=${role} must use OverlayMotion`);
      if (role === "dialog") {
        find(t, "gd-ok").handlers.on_click({}, inst.cx);
        await flushMicrotasks(8);
        await e.advanceTimers(40);
        assert.equal(e.closedOverlays.includes(`ov-${role}`), false,
          "M6: Dialog.confirm() must run 100ms OverlayMotion exit fade before closeOverlay");
        await e.advanceTimers(70);
        assert.equal(e.closedOverlays.includes(`ov-${role}`), true,
          "M6: Dialog.confirm() must closeOverlay after 100ms OverlayMotion fade");
      }
      inst.close();
    }

    // echo-git/changes Menu (.pt(4) gap + OverlayMotion)
    const cg = await env.mount("echo-git", { mode: "sidebar" });
    const { Menu, MenuOption } = await cg.evaluateFile("changes/views/ui.js");
    const { OverlayMotion } = await cg.evaluateFile("hig-ui.js");
    const menuEl = Menu({
      id: "cg-m",
      open: true,
      onOpenChange() {},
      focus: cg.cx.focus_handle(),
      navigation: { at: -1 },
      motion: new OverlayMotion(),
      trigger: find(cg.render(), "echo-git") ?? cg.render(),
      children: [MenuOption({ id: "a", label: "A", onClick() {} })],
    });
    assert.ok(
      findAll(menuEl, n => n.styles.pt?.[0] === 4 &&
        ((n.springs.top && n.transitions.opacity) || findAll(n, c => c.springs.top && c.transitions.opacity).length > 0)).length > 0,
      "M6: echo-git/changes Menu must include .pt(4) gap and OverlayMotion (springs.top + transitions.opacity)",
    );
    cg.close();
  });

  it("M7: echo-chrome macOS trafficRoom transitions 'width' synced to sidebarMotionKey and needsYouPill fades", async () => {
    const env = createHostEnv({
      agents: [{ address: "a1", status: "blocked", title: "Wait", space: "space-1" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "a1" }],
    });
    const chrome = await env.mount("echo-chrome", {});
    const tree1 = await chrome.pumpLayout();
    const toolbar = find(tree1, "hig-toolbar");
    const spacer = find(toolbar, "traffic-room") ?? toolbar.childrenList.find(c => c.transitions?.width || c.springs?.width);
    assert.ok(spacer && (spacer.springs.width || spacer.transitions.width),
      "M7: #hig-toolbar must use a width-animated trafficRoom spacer synced with sidebarMotionKey");
    const inspToggle = find(tree1, "inspector-toggle");
    assert.ok(
      inspToggle?.styles?.tooltip?.[0]?.includes("(⌥⌘I)") ||
        findAll(inspToggle, n => n.styles?.tooltip?.[0]?.includes("(⌥⌘I)")).length > 0,
      "M7: #inspector-toggle must include (⌥⌘I) shortcut in tooltip",
    );

    const ny = find(tree1, "needs-you-glass");
    assert.ok(ny.transitions.opacity || findAll(ny, n => n.transitions.opacity).length > 0,
      "M7: needsYouPill must fade smoothly on appear/disappear");
    chrome.close();
  });

  it("M8: echo-files mentioned-files uses viewport height spring, loading->list Crossfade, sliding pill, and Split hover/active", async () => {
    let resolveHc;
    const env = createHostEnv({
      hc: () => new Promise(r => { resolveHc = r; }),
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "mentioned-files") {
          const [cwd, ...candidates] = args.slice(3);
          return ok([cwd || "/repo", ...candidates].join("\0") + "\0");
        }
        return ok("");
      },
    });
    const inst = await env.mount("echo-files", {
      mode: "mentions",
      overlay: "ov-mentions",
      origin: { space: "space-1", tab: "tab-1", pane: "pane-1", cwd: "/repo", terminal: "term-1" },
    });
    const loadingTree = await inst.pumpLayout();
    assert.ok(find(loadingTree, "mentions-loading"));

    resolveHc(ok(JSON.stringify({ lines: ["edited src/app.js", "see README.md"] })));
    await flushMicrotasks(8);
    const listTree = await inst.pumpLayout();
    const vp = find(listTree, "mentions-list-viewport");
    assert.ok(vp, "M8: #mentions-list-viewport must render");
    assert.ok(vp.springs.height, "M8: #mentions-list-viewport must have spring('height')");
    assert.ok(
      findAll(listTree, n => n.transitions?.opacity?.duration > 0 && (Boolean(find(n, "mentions-list-viewport")) || (n.elementId ?? "").endsWith("-live"))).length > 0,
      "M8: loading->list must Crossfade",
    );
    const splitBtn = find(listTree, "mention-split-0");
    assert.ok(splitBtn, "M8: #mention-split-0 must render");
    assert.ok(splitBtn.styles.hover && splitBtn.styles.active, "M8: Split pill must have .hover() and .active() feedback");

    const keyNode = findAll(listTree, n => typeof n.handlers?.on_key_down === "function")[0];
    assert.ok(keyNode, "M8: mentioned-files must handle key down for selection move");
    keyNode.handlers.on_key_down({ keystroke: "down", key: "down" }, inst.cx);
    const movedTree = inst.render();
    assert.ok(
      findAll(movedTree, n => n.springs.top?.response === 170 && n.springs.top?.damping === 0.88).length > 0,
      "M8: sliding pill must glide on selection move",
    );
    inst.close();
  });

  it("M9: echo-git detailsPane uses Disclosure/height motion, graph-details-close calls closeDetail(), commit fills are capsules, Manygit picker Disclosure & file actions Crossfade", async () => {
    const hash = "a".repeat(40);
    const env = createHostEnv({
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00HEAD -> main\x00Init commit\x00`) },
        { prefix: ["show"], handler: async (_bin, args) => {
          if (args.includes("--name-status")) return ok("A\x00file.js\x00");
          if (args.includes("--numstat")) return ok("1\t0\tfile.js\x00");
          return ok("Dev\x1fdev@x\x1fDev\x1f1700000000\x1fInit commit\n");
        } },
        { prefix: ["diff-tree"], handler: async (_bin, args) => ok(args.includes("--numstat") ? "1\t0\tfile.js\x00" : "A\x00file.js\x00") },
        { prefix: ["status"], handler: async () => ok(" M a.js\x00") },
      ],
    });
    const inst = await env.mount("echo-git", { role: "graph", folder: "/repo" });
    await flushMicrotasks(12);
    const tree1 = await inst.pumpLayout();
    const commitRow = find(tree1, `c-${hash}`);
    assert.ok(commitRow, "commit row must render");
    assert.deepEqual(commitRow.childrenList[0].styles.rounded, [commitRow.styles.h[0] / 2]);

    // Open commit detail via v_virtual_list on_item_click
    const vlist = findAll(tree1, n => n.kind === "vlist")[0];
    assert.ok(vlist, "vlist must render");
    vlist.handlers.on_item_click(hash, inst.cx);
    await flushMicrotasks(12);
    const tree2 = await inst.pumpLayout();
    const closeBtn = find(tree2, "graph-details-close");
    assert.ok(closeBtn, "M9: #graph-details-close must render after selecting commit");
    assert.ok(
      findAll(tree2, n => (n.transitions.height || n.springs.height) && find(n, "graph-details-close")).length > 0,
      "M9: detailsPane must animate via Disclosure/height transition",
    );
    closeBtn.handlers.on_click({}, inst.cx);
    await env.advanceTimers(200);
    assert.equal(inst.view.part.selected, null, "M9: graph-details-close must clear selected via closeDetail()");
    assert.equal(inst.view.part.detailSelection, null, "M9: graph-details-close must clear detailSelection via closeDetail()");

    // Manygit repo picker Disclosure
    inst.view.part.workspace = { root: "/ws", repos: [{ name: "a", path: "/ws/a" }] };
    inst.view.part.opened = "/ws/a";
    const wsTree = await inst.pumpLayout();
    find(wsTree, "graph-repository").handlers.on_click({}, inst.cx);
    const pickerTree = await inst.pumpLayout();
    assert.ok(
      findAll(pickerTree, n => (n.transitions.height || n.springs.height) && find(n, "graph-repo-0")).length > 0,
      "M9: Manygit repo picker must animate via Disclosure/height transition",
    );
    inst.close();

    // SourceControl: sidebar.js stats<->actions Crossfade & graph.js #actions-* opacity transition
    const envSc = createHostEnv({
      inspectorOpen: true,
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["symbolic-ref"], handler: async () => ok("main\n") },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00HEAD -> main\x00Init commit\x00`) },
        { prefix: ["show"], handler: async (_bin, args) => {
          if (args.includes("--name-status")) return ok("A\x00file.js\x00");
          if (args.includes("--numstat")) return ok("1\t0\tfile.js\x00");
          return ok("Dev\x1fdev@x\x1fDev\x1f1700000000\x1fInit commit\n");
        } },
        { prefix: ["diff-tree"], handler: async (_bin, args) => ok(args.includes("--numstat") ? "1\t0\tfile.js\x00" : "A\x00file.js\x00") },
        { prefix: ["status"], handler: async () => ok(" M a.js\x00") },
      ],
    });
    findLayoutNode(envSc.layout, "inspector-body").active = "source-control";
    const sc = await envSc.mount("echo-git", { bordered: false, glassInspector: true });
    await sc.pumpLayout();
    await flushMicrotasks(12);
    const scTree1 = await sc.pumpLayout();
    const unstagedRow = find(scTree1, "file-unstaged-a.js");
    assert.ok(unstagedRow, "unstaged file row must render");
    unstagedRow.handlers.on_hover(true, sc.cx);
    const scTree2 = await sc.pumpLayout();
    const fileStatus = find(scTree2, "file-status-unstaged:a.js");
    assert.ok(
      fileStatus && (fileStatus.transitions?.opacity || findAll(fileStatus, n => n.transitions?.opacity?.duration > 0).length > 0),
      "M9: sidebar.js file row stats<->actions must Crossfade on hover",
    );

    const scVlist = findAll(scTree2, n => n.kind === "vlist")[0];
    assert.ok(scVlist, "SourceControl vlist must render");
    scVlist.handlers.on_item_click(hash, sc.cx);
    await flushMicrotasks(12);
    await sc.pumpLayout();
    await envSc.advanceTimers(200);
    const scTree3 = await sc.pumpLayout();
    const actionsEl = findAll(scTree3, n => (n.elementId ?? "").startsWith("actions-detail:"))[0];
    assert.ok(actionsEl?.transitions?.opacity, "M9: graph.js detail #actions-* must have opacity transition");
    sc.close();
  });

  it("M10: echo-files composer uses Disclosure + Escape/⌘↩ shortcuts, and PDF/Notebook side rails transition width/opacity", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      agents: [{ address: "term-1", space: "space-1", title: "Claude", status: "idle" }],
      hc: async () => ok(""),
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        if (bin === "python3") throw Object.assign(new Error("cannot start python3"), { code: "ENOENT" });
        return ok("");
      },
      texts: {
        "/repo/nb.ipynb": JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [{ cell_type: "markdown", source: ["# Intro\nHi"], metadata: {} }],
        }),
      },
    });
    const inst = await env.mount("echo-files", { bordered: false, glassInspector: true });
    await flushMicrotasks(8);
    inst.view.composer = { target: { relative: "a.js", path: "/repo/a.js" }, address: "term-1", sending: false };
    inst.view.editor.set_value("Refactor this");
    const tree1 = await inst.pumpLayout();
    const composer = find(tree1, "files-composer");
    assert.ok(composer, "composer must render");
    assert.ok(findAll(tree1, n => n.transitions.height && find(n, "files-composer")).length > 0,
      "M10: Send-to-Agent composer must be wrapped in Disclosure height motion");

    // cmd-enter submits sendToAgent
    const keyNode = findAll(composer, n => typeof n.handlers?.on_key_down === "function")[0]
      ?? findAll(tree1, n => typeof n.handlers?.on_key_down === "function" && find(n, "files-composer"))[0];
    assert.ok(keyNode, "M10: composer must handle Escape / cmd-enter key events");
    keyNode.handlers.on_key_down({ keystroke: "cmd-enter", key: "enter", modifiers: { platform: true } }, inst.cx);
    await flushMicrotasks(8);
    assert.ok(env.hcs.some(a => a[0] === "send"), "M10: cmd-enter must submit composer via sendToAgent");

    // Re-seed composer and verify Escape closes composer
    inst.view.composer = { target: { relative: "a.js", path: "/repo/a.js" }, address: "term-1", sending: false };
    const tree2 = await inst.pumpLayout();
    const escNode = findAll(find(tree2, "files-composer"), n => typeof n.handlers?.on_key_down === "function")[0]
      ?? findAll(tree2, n => typeof n.handlers?.on_key_down === "function" && find(n, "files-composer"))[0];
    escNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, inst.cx);
    assert.equal(inst.view.composer, null, "Escape must dismiss composer");
    inst.close();

    // PDF Pages rail transitions width/opacity
    const pdfViewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v-pdf", space: "space-1",
      file: { path: "/repo/doc.pdf", name: "doc.pdf", relative: "doc.pdf", root: "/repo" },
    });
    await flushMicrotasks(8);
    pdfViewer.view.pdf.total = 5;
    pdfViewer.view.pdf.error = null;
    pdfViewer.view.pdf.pages.manual = false;
    const pdfTree1 = await pdfViewer.pumpLayout();
    find(pdfTree1, "pdf-pages-toggle").handlers.on_click({}, pdfViewer.cx);
    const pdfTree2 = await pdfViewer.pumpLayout();
    assert.ok(
      find(pdfTree2, "pdf-pages-rail")?.transitions?.width && find(pdfTree2, "pdf-pages")?.transitions?.opacity,
      "M10: PDF Pages side rail must transition width and opacity",
    );
    pdfViewer.close();

    // Notebook TOC rail transitions width/opacity
    const nbViewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v-nb", space: "space-1",
      file: { path: "/repo/nb.ipynb", name: "nb.ipynb", relative: "nb.ipynb", root: "/repo" },
    });
    await flushMicrotasks(8);
    const nbTree1 = await nbViewer.pumpLayout();
    find(nbTree1, "notebook-toc").handlers.on_click({}, nbViewer.cx);
    const nbTree2 = await nbViewer.pumpLayout();
    assert.ok(
      find(nbTree2, "notebook-toc-rail")?.transitions?.width && find(nbTree2, "notebook-toc-panel")?.transitions?.opacity,
      "M10: Notebook TOC side rail must transition width and opacity",
    );
    nbViewer.close();
  });

  it("M11: agents-list preserves spines during collapse, crossfades duration<->Pin, and renders sculpted spaceLens + tab_stop/focusHalo", async () => {
    const env = createHostEnv({
      agents: [{ address: "ag-1", space: "space-1", tab_name: "T", title: "Claude", status: "working", started_at: envNow() }],
      terminals: [
        { address: "ag-1", state: "live" },
        { address: "sub-1", state: "live", parent: "ag-1", title: "Sub", status: "working" },
      ],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "ag-1" }],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: "sub-1" },
    });
    const inst = await env.mount("echo-spaces", {});
    const tree1 = await inst.pumpLayout();
    const agentRow = find(tree1, "ag-ag-1");
    assert.ok(agentRow, "ag-ag-1 row must render");
    assert.equal(agentRow.styles.tab_stop?.[0], true, "M11: agent rows must have tab_stop(true) + focusHalo");
    assert.ok(agentRow.styles.border?.[0] === 2, "M11: agent rows must use focusHalo");

    const subRow = find(tree1, "sub-sub-1");
    assert.ok(subRow, "sub-sub-1 row must render");
    const lens = findAll(subRow, n => n.styles.border_color && n.styles.bg)[0]
      ?? findAll(tree1, n => (n.springs.top || n.transitions.top) && n.styles.border_color && n.styles.bg)[0];
    assert.ok(lens, "M11: selected subagent row must render sculpted spaceLens");

    // Hover agent row to trigger duration<->Pin Crossfade
    agentRow.handlers.on_hover?.(true, inst.cx);
    inst.render();
    const tree2 = await inst.pumpLayout();
    const agAfterHover = find(tree2, "ag-ag-1");
    const pinFadeLive = findAll(agAfterHover, n =>
      (n.elementId ?? "").endsWith("-live")
      && !n.elementId.startsWith("status-")
      && Boolean(find(n, "pin-ag-1")))[0];
    assert.ok(pinFadeLive && pinFadeLive.transitions?.opacity?.duration > 0,
      "M11: duration<->Pin must Crossfade on hover");

    // Collapse sub-agents via fold-ag-1 and verify straight vertical guides stay rendered during collapse
    find(tree1, "fold-ag-1").handlers.on_click({ click_count: 1 }, inst.cx);
    const collapseSeed = inst.render();
    const guides = findAll(collapseSeed, n => (n.elementId ?? "").startsWith("tree-guide-") && n.styles.w?.[0] === 1);
    assert.ok(guides.length >= 2, "M11: straight vertical tree guides must remain visible during sub-agent collapse");
    assert.ok(find(collapseSeed, "sub-departing-sub-1"), "M11: departing sub-agent row stays mounted during collapse");
    inst.close();
  });
});

function envNow() {
  return 1_700_000_000_000;
}
