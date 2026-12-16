import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blend, contrastRatio, createHostEnv, find, findAll, findLayoutNode, flushMicrotasks, ok, plain } from "./harness.mjs";

describe("Tier 5 Adversarial: Caveats & White-Box Edge Cases", () => {
  // Bug 1 (M3-Tier4 Caveat 2):
  // echo-picker 100 ms reopen-before-render window drops reopen request and steals focus.
  it("T5-1: echo-picker cross-mode reopen during 100 ms dismiss fade survives timer firing before render()", async () => {
    const env = createHostEnv({
      panes: [{ pane: "p1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: null, cwd: "/repo" },
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.pumpLayout();
    await tabs.dispatch("open-search");
    const picker = await env.mount("echo-picker", { overlay: "ov-picker" });
    await picker.pumpLayout();
    assert.equal(picker.view.mode, "search");

    // Dismiss via Escape -> starts 100 ms OverlayMotion exit fade
    const tree = picker.render();
    const keyNode = findAll(tree, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, picker.cx);
    await env.advanceTimers(30);
    assert.equal(picker.view.motion.exiting, true);

    // Reopen with open-palette at t=30 ms while picker is still owned
    await tabs.dispatch("open-palette");
    assert.deepEqual(plain(env.store.get("echo-picker.mode")), { mode: "commands", seq: 2 });
    assert.equal(env.store.get("echo-picker.overlay")?.exiting, false);

    // Timer completes 100 ms BEFORE host runs picker.render()
    await env.advanceTimers(80);
    assert.equal(env.closedOverlays.includes("ov-picker"), false,
      "pending reopen must prevent dismiss callback from closing overlay");
    assert.equal(env.ran.some(([c]) => c === "pane.focus"), false,
      "pending reopen must not steal focus back to main pane");
    await picker.pumpLayout();
    assert.equal(picker.view.mode, "commands");
    assert.equal(picker.view.motion.exiting, false);

    picker.close();
    tabs.close();
  });

  // Bug 1 (same-mode reopen edge case):
  // open-search -> Esc -> open-search during 100 ms dismiss fade before render() runs.
  it("T5-1b: echo-picker same-mode reopen (open-search -> Esc -> open-search) survives 100 ms timer before render()", async () => {
    const env = createHostEnv({
      panes: [{ pane: "p1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: null, cwd: "/repo" },
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.pumpLayout();
    await tabs.dispatch("open-search");
    const picker = await env.mount("echo-picker", { overlay: "ov-picker" });
    await picker.pumpLayout();
    assert.equal(picker.view.mode, "search");

    const tree = picker.render();
    const keyNode = findAll(tree, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, picker.cx);
    await env.advanceTimers(30);
    assert.equal(picker.view.motion.exiting, true);

    await tabs.dispatch("open-search");
    assert.deepEqual(plain(env.store.get("echo-picker.mode")), { mode: "search", seq: 2 });
    assert.equal(env.store.get("echo-picker.overlay")?.exiting, false);

    await env.advanceTimers(80);
    assert.equal(env.closedOverlays.includes("ov-picker"), false,
      "same-mode reopen must prevent dismiss callback from closing overlay");
    assert.equal(env.ran.some(([c]) => c === "pane.focus"), false,
      "same-mode reopen must not steal focus back to main pane");
    await picker.pumpLayout();
    assert.equal(picker.view.mode, "search");
    assert.equal(picker.view.seq, 2);
    assert.equal(picker.view.motion.exiting, false);

    picker.close();
    tabs.close();
  });

  // Bug 2 (M3-Tier4 Caveat 3):
  // Multi-foreground preserveFreshness skips foregroundSnapshotItems, allowing background release to stop active watch.
  it("T5-2: echo-files preserveFreshness protects key watch when background snapshots lane closes and releases when all owners close", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      spaces: [
        { id: "space-1", name: "Space 1", active: true, folder: "/repo1", tabs: [{ id: "t1", name: "T1", active: true }] },
        { id: "space-2", name: "Space 2", folder: "/repo2", tabs: [{ id: "t2", name: "T2" }] },
      ],
      panes: [
        { pane: "p1", tab: "t1", mod: "terminal", cwd: "/repo1" },
        { pane: "p2", tab: "t2", mod: "terminal", cwd: "/repo2" },
      ],
      focused: { space: "space-1", tab: "t1", pane: "p1", cwd: "/repo1" },
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? ok("/repo1\0f\0a.js\0") : ok(""),
    });

    const sb1 = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo1" });
    const readsMod = await sb1.evaluateFile("files/reads.js");
    await sb1.pumpLayout();
    await flushMicrotasks(8);

    const bg = { mode: "snapshots" };
    readsMod.acquireFileSnapshots(bg, "background");
    readsMod.warmFileSnapshots(sb1.cx);
    await flushMicrotasks(8);

    const place2 = { cwd: "/repo2", on: null, space: "space-2" };
    const key2 = readsMod.fileSnapshots.keyOf(place2);
    const item2 = { ...place2, key: key2 };
    readsMod.fileSnapshots.publish(item2, { items: [{ path: "/repo2/b.js" }], entries: [], root: "/repo2" }, sb1.cx, { signal: false });
    readsMod.fileSnapshots.watch(item2, ["/repo2"], sb1.cx);

    const fg2 = { key: '{"cwd":"/repo3","on":null,"space":"space-3"}', foregroundSnapshotItems: new Map() };
    readsMod.acquireFileSnapshots(fg2, "foreground");

    sb1.view.place = place2;
    sb1.view.saveTreeSnapshot(key2, sb1.cx, true);

    await readsMod.releaseFileSnapshots(bg, { lane: "background" });
    assert.equal(readsMod.fileSnapshots.watches.has(key2), true,
      "background release must not stop watch on key preserved by active foreground sidebar");

    await readsMod.releaseFileSnapshots(fg2, { lane: "foreground" });
    assert.equal(readsMod.fileSnapshots.watches.has(key2), true,
      "releasing an unrelated foreground owner must still preserve watch held by sb1");

    sb1.close();
    await flushMicrotasks(4);
    assert.equal(readsMod.fileSnapshots.watches.has(key2), false,
      "watch must stop once all owners close");
  });

  // Bug 3 (M3-Tier4 Caveat 1):
  // echo-files mentioned-files mentionInput.on("change") mutates exiting state and throws post-close.
  it("T5-3: echo-files mentioned-files mentionInput change/submit are no-ops during exit and after close()", async () => {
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
      texts: { "/repo/a.js": "const a = 1;", "/repo/b.js": "const b = 2;" },
    });
    const inst = await env.mount("echo-files", {
      mode: "mentions",
      overlay: "ov-mentions",
      origin: { space: "space-1", tab: "tab-1", pane: "pane-1", cwd: "/repo", terminal: "term-1" },
    });
    await inst.pumpLayout();
    resolveHc(ok(JSON.stringify({ lines: ["edited a.js", "edited b.js"] })));
    await flushMicrotasks(8);
    const listTree = await inst.pumpLayout();

    let notifyCount = 0;
    const origNotify = inst.cx.notify.bind(inst.cx);
    inst.cx.notify = (...a) => { notifyCount++; return origNotify(...a); };

    const input = inst.view.mentionInput;
    const keyNode = findAll(listTree, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, inst.cx);
    await env.advanceTimers(20);
    assert.equal(inst.view.mentionMotion.exiting, true);

    const beforeNotify = notifyCount;
    input.set_value("b.js");
    input.emit("change", {}, inst.cx);
    assert.equal(inst.view.mentionQuery, "", "mentionInput change during dismiss fade must not mutate query");
    assert.equal(notifyCount, beforeNotify, "mentionInput change during dismiss fade must not notify");

    await env.advanceTimers(100);
    inst.close();

    assert.doesNotThrow(() => {
      input.emit("change", {}, inst.cx);
      input.emit("submit", { secondary: false }, inst.cx);
    }, "stale mentionInput events after close() must not throw or execute actions");
  });

  // Bug 4:
  // echo-files/actions/agents.js say() leaves an uncancelled 5000 ms timer past BetterFiles.close().
  it("T5-4: echo-files say() notice timer is cancelled on BetterFiles.close()", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? ok("/repo\0f\0a.js\0") : ok(""),
    });
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);

    sb.view.say("Copied path", sb.cx);
    sb.close();
    await flushMicrotasks(4);

    assert.deepEqual(env.activeTimers(), [], "BetterFiles.close() must cancel active say() notice timer");
  });

  // Bug 5:
  // echo-git/changes/views/ui.js Menu Escape does not restore trigger focus.
  it("T5-5: echo-git/changes Menu Escape restores triggerFocus just like Select (including SourceControl)", async () => {
    const env = createHostEnv({ inspectorOpen: true });
    const cg = await env.mount("echo-git", { mode: "sidebar" });
    const { Menu, MenuOption } = await cg.evaluateFile("changes/views/ui.js");
    const { OverlayMotion } = await cg.evaluateFile("hig-ui.js");
    const triggerFocus = cg.cx.focus_handle();
    const menuFocus = cg.cx.focus_handle();
    menuFocus.focus();

    let open = true;
    const menuEl = Menu({
      id: "cg-m",
      open: true,
      onOpenChange: (next) => { open = next; },
      focus: menuFocus,
      triggerFocus,
      navigation: { at: -1 },
      motion: new OverlayMotion(),
      trigger: { elementId: "trig", childrenList: [], styles: {}, transitions: {}, springs: {}, handlers: {} },
      children: [MenuOption({ id: "a", label: "A", onClick() {} })],
    });
    const keyNode = findAll(menuEl, n => typeof n.handlers?.on_key_down === "function")[0];
    keyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, cg.cx);
    await env.advanceTimers(120);
    assert.equal(open, false);
    assert.ok(triggerFocus.focusCalls >= 1, "Menu Escape must restore focus to triggerFocus");

    // SourceControl moreMenu also wires triggerFocus
    findLayoutNode(env.layout, "inspector-body").active = "source-control";
    const sc = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await sc.pumpLayout();
    sc.view.part.moreOpen = true;
    const scTree = sc.render();
    const morePop = find(scTree, "sc-more");
    const moreKey = findAll(morePop.styles.content[0], n => typeof n.handlers?.on_key_down === "function")[0];
    const beforeCalls = sc.view.part.moreTriggerFocus.focusCalls;
    moreKey.handlers.on_key_down({ keystroke: "escape", key: "escape" }, sc.cx);
    await env.advanceTimers(120);
    assert.equal(sc.view.part.moreOpen, false);
    assert.equal(sc.view.part.moreTriggerFocus.focusCalls, beforeCalls + 1, "SourceControl moreMenu Escape restores moreTriggerFocus");

    sc.close();
    cg.close();
  });

  // Bug 6:
  // echo-spaces stale on_hover after close() arms 120 ms SpaceHover timer; missing space.name crashes render.
  it("T5-6: echo-spaces ignores stale on_hover after close() and survives space without name", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", name: "Space 1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] },
        { id: "s2", name: "Space 2", tabs: [{ id: "t2", name: "T2" }] },
      ],
    });
    const sp = await env.mount("echo-spaces", {});
    const tree = await sp.pumpLayout();
    const s2Row = find(tree, "space-s2");
    sp.close();
    await flushMicrotasks(4);

    s2Row.handlers.on_hover(true, sp.cx);
    assert.deepEqual(env.activeTimers(), [], "stale on_hover after Spaces.close() must not allocate hover timer");

    const envNoName = createHostEnv({
      spaces: [{ id: "s-anon", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
    });
    const sp2 = await envNoName.mount("echo-spaces", {});
    assert.doesNotThrow(() => sp2.render(), "Spaces.row() must handle space with missing name without throwing");
    sp2.close();
  });

  // Bug 7:
  // echo-files post-close stepFind & menuView lack isClosed guards.
  it("T5-7: echo-files stepFind() and menuView() guard against closed view", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? ok("/repo\0f\0a.js\0") : ok(""),
      texts: { "/repo/a.js": "hello\nworld" },
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/a.js", name: "a.js", relative: "a.js", root: "/repo" },
    });
    await viewer.pumpLayout();
    await flushMicrotasks(8);
    viewer.close();
    await flushMicrotasks(4);
    viewer.view.stepFind(1, viewer.cx);
    assert.equal(viewer.view.find, null, "stepFind after close() must not allocate FileFind");

    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);
    sb.view.contextMenu = { x: 10, y: 10 };
    sb.close();
    await flushMicrotasks(4);
    assert.equal(sb.view.menuView?.(sb.cx) ?? null, null, "menuView() after close() must return null without throwing");
  });

  // Bug 8:
  // Post-close render() returns live UI trees in echo-new-menu, echo-chrome, echo-tabs, and finished CloseTabPrompt.
  it("T5-8: post-close/post-finish render() returns null across NewMenu, Chrome, Tabs, and CloseTabPrompt", async () => {
    const env = createHostEnv({
      spaces: [{ id: "s1", name: "S1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
      panes: [{ pane: "p1", tab: "t1", mod: "terminal" }],
      focused: { space: "s1", tab: "t1", pane: "p1" },
    });

    const nm = await env.mount("echo-new-menu", { overlay: "ov-nm", agents: [] });
    await nm.pumpLayout();
    nm.close();
    assert.equal(nm.render(), null, "NewMenu.render() after close() must return null");

    const ch = await env.mount("echo-chrome", {});
    await ch.pumpLayout();
    ch.close();
    assert.equal(ch.render(), null, "Chrome.render() after close() must return null");

    const tabs = await env.mount("echo-tabs", {});
    await tabs.pumpLayout();
    const { CloseTabPrompt } = await tabs.evaluateFile("close-tab.js");
    const prompt = new CloseTabPrompt({ overlay: "ov-close", space: "s1", tab: "t1" }, tabs.cx, () => "T1");
    const cancelBtn = findAll(prompt.render(), n => typeof n.handlers?.on_click === "function")[0];
    cancelBtn.handlers.on_click({}, tabs.cx);
    await env.advanceTimers(120);
    assert.equal(prompt.finished, true);
    assert.equal(prompt.render(), null, "CloseTabPrompt.render() after finish() must return null");

    tabs.close();
    assert.equal(tabs.render(), null, "Tabs.render() after close() must return null");
  });

  // Caveat 4 + Graph zoom + BetterChanges.close() + echo-spaces mid-session reduceMotion
  it("T5-9: Regression coverage for BetterFiles microtask timer settle, Graph moveDrag zoom, BetterChanges close(), and mid-session reduceMotion", async () => {
    let resolveFs;
    const env = createHostEnv({
      inspectorOpen: true,
      zoom: 2,
      spaces: [{ id: "s1", name: "Space 1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? await new Promise(r => { resolveFs = r; }) : ok(""),
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["status"], handler: async () => ok("M  a.js\0") },
      ],
    });

    // Caveat 4: readBefore timer clears on microtask settle
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    sb.close();
    resolveFs?.(ok("/repo\0f\0a.js\0"));
    await flushMicrotasks(8);
    assert.deepEqual(env.activeTimers(), []);

    // BetterChanges.close() clears polling & draft timers
    findLayoutNode(env.layout, "inspector-body").active = "source-control";
    const sc = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await sc.pumpLayout();
    await flushMicrotasks(8);
    sc.close();
    await flushMicrotasks(4);
    assert.deepEqual(env.activeTimers(), []);

    // Mid-session reduceMotion keeps #hig-sidebar at left 0 with shortened opacity fade
    const sp = await env.mount("echo-spaces", {});
    await sp.pumpLayout();
    env.store.set("echo.system", { reduceMotion: true });
    const midTree = await sp.pumpLayout();
    const slab = find(midTree, "hig-sidebar");
    assert.deepEqual(slab?.styles?.left, [0]);
    assert.equal(slab?.springs?.left, undefined);
    assert.equal(slab?.transitions?.opacity?.duration, 100);
    sp.close();
  });

  // Unchallenged area from Challenger 1 handoff §3:
  // echo-pane and echo-agents/peek.js "Needs You" pill WCAG AA contrast in Dark/Light High-Contrast themes.
  it("T5-10: echo-pane and echo-agents peek-header 'Needs You' pills meet WCAG AA (>= 4.5:1) in High-Contrast themes", async () => {
    for (const theme of ["echo-contrast-dark", "echo-contrast-light"]) {
      const env = createHostEnv({
        theme,
        increaseContrast: true,
        spaces: [{ id: "s1", name: "S1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
        panes: [{ pane: "p1", tab: "t1", terminal: "term-1", status: "blocked", focused: true, cwd: "/repo" }],
        terminals: [{ address: "term-1", state: "live", status: "blocked", name: "Claude" }],
        agents: [{ address: "term-1", tab: "t1", space: "s1", status: "blocked", focused: true }],
        focused: { space: "s1", tab: "t1", pane: "p1", terminal: "term-1" },
      });

      const pane = await env.mount("echo-pane", { pane: "p1" });
      const paneTree = await pane.pumpLayout();
      const paneIcon = findAll(paneTree, n => n.nodeType === "svg" && n.icon === "mods/echo-pane/warning.svg")[0];
      assert.ok(paneIcon, `echo-pane must render blocked warning icon in ${theme}`);
      const paneFg = paneIcon.styles.text_color[0];
      const paneCr = contrastRatio(paneFg, env.colors.surface);
      assert.ok(paneCr >= 4.5, `echo-pane blocked icon contrast in ${theme} must be >= 4.5, got ${paneCr.toFixed(2)}`);

      const peek = await env.mount("echo-agents", { role: "peek-header", terminal: "term-1" });
      const peekTree = await peek.pumpLayout();
      const peekPill = findAll(peekTree, n => n.childrenList?.includes("Needs You"))[0];
      assert.ok(peekPill, `echo-agents peek-header must render Needs You pill in ${theme}`);
      const peekFg = peekPill.styles.text_color[0];
      const peekBg = blend(peekPill.styles.bg[0], env.colors.surface);
      const peekCr = contrastRatio(peekFg, peekBg);
      assert.ok(peekCr >= 4.5, `echo-agents peek-header Needs You contrast in ${theme} must be >= 4.5, got ${peekCr.toFixed(2)}`);

      pane.close();
      peek.close();
    }
  });

  // Gap 1: echo-files markdown code card Copy 1500 ms timer cancelled on BetterFiles.close()
  it("T5-11: echo-files markdown Copy 1500 ms timer is cancelled on BetterFiles.close()", async () => {
    const env = createHostEnv({
      texts: { "/repo/readme.md": "# Title\n\n```js\nconst x = 1;\n```\n" },
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/readme.md", name: "readme.md", relative: "readme.md", root: "/repo" },
    });
    await viewer.pumpLayout();
    await flushMicrotasks(8);
    const tree = viewer.render();
    const copyBtn = findAll(tree, n => /^viewer-code-v1-\d+-copy$/.test(n.elementId ?? ""))[0];
    assert.ok(copyBtn, "markdown preview must render code card Copy button");

    copyBtn.handlers.on_click({}, viewer.cx);
    assert.equal(env.clipboard.at(-1), "const x = 1;");
    assert.ok(viewer.view.copyTimer, "Copy click must track copyTimer");
    assert.ok(env.activeTimers().some(t => t.ms === 1500), "Copy click must schedule 1500 ms timer");

    await viewer.close();
    await flushMicrotasks(4);
    assert.equal(viewer.view.copyTimer, null, "BetterFiles.close() must clear copyTimer");
    assert.deepEqual(env.activeTimers(), [], "BetterFiles.close() must cancel Copy 1500 ms timer");
  });

  // Gap 2: echo-spaces & AgentsList post-close click/mouse_down/hover handlers are no-ops
  it("T5-12: echo-spaces and AgentsList ignore stale click/mouse_down/hover handlers after close()", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s1", name: "Space 1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] },
        { id: "s2", name: "Space 2", machine: "vps", tabs: [{ id: "t2", name: "T2" }] },
      ],
      agents: [
        { address: "term-1", tab: "t1", space: "s1", space_name: "Space 1", status: "working", seq: 1 },
      ],
      hc: async (args) => {
        if (args[0] === "machine" && args[1] === "ls") {
          return ok(JSON.stringify({
            machines: [{
              name: "vps",
              state: "unreachable",
              why: 'a different core answers there ("abc")',
              target: "vps",
            }],
          }));
        }
        return ok("{}");
      },
    });
    const sp = await env.mount("echo-spaces", {});
    await sp.pumpLayout();
    await flushMicrotasks(8);
    const tree = sp.render();

    const filterBtn = find(tree, "sidebar-filter-working");
    const search = find(tree, "command-center");
    const foldBtn = find(tree, "machine-fold-");
    const connectBtn = find(tree, "machine-connect-vps");
    const listViewport = find(tree, "glass-spaces-list-viewport");
    assert.ok(filterBtn && foldBtn && connectBtn && listViewport, "expected controls must exist before close()");

    const hcsBeforeClose = env.hcs.length;
    sp.close();
    await flushMicrotasks(4);

    const before = env.ran.length;
    search.handlers.on_click({}, sp.cx);
    assert.equal(env.ran.length, before);
    filterBtn.handlers.on_click?.({}, sp.cx);
    foldBtn.handlers.on_click?.({}, sp.cx);
    connectBtn.handlers.on_click?.({}, sp.cx);
    listViewport.handlers.on_hover?.(true, sp.cx);

    assert.equal(sp.view.activeFilter(), "all", "stale filter click after close() must not change filter");
    assert.equal(sp.view.folded.size, 0, "stale machine fold click after close() must not mutate folded");
    assert.equal(env.hcs.length, hcsBeforeClose, "stale machine-connect click after close() must not invoke hc");
    assert.deepEqual(env.activeTimers(), [], "stale handlers after close() must not allocate timers");
  });

  // Gap 3: echo-chrome post-close control() handlers (tab-new, sidebar-toggle, settings)
  it("T5-13: echo-chrome ignores stale control() mouse_down/key_down/click/hover handlers after close()", async () => {
    const env = createHostEnv({
      spaces: [{ id: "s1", name: "Space 1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
    });
    const ch = await env.mount("echo-chrome", {});
    const tree = await ch.pumpLayout();
    await flushMicrotasks(8);

    const tabNew = find(tree, "tab-new");
    const sidebarToggle = find(tree, "sidebar-toggle");
    const settings = find(tree, "settings");
    assert.ok(tabNew && sidebarToggle && settings, "chrome toolbar controls must render");

    ch.close();
    await flushMicrotasks(4);

    const ranBefore = env.ran.length;
    const motionBefore = plain(env.store.get("echo.sidebar-motion"));

    tabNew.handlers.on_mouse_down?.({ bounds: { x: 0, y: 0, width: 24, height: 24 } }, ch.cx);
    tabNew.handlers.on_click?.({}, ch.cx);
    sidebarToggle.handlers.on_key_down?.({ keystroke: "enter", is_held: false }, ch.cx);
    sidebarToggle.handlers.on_click?.({}, ch.cx);
    settings.handlers.on_hover?.(true, ch.cx);
    settings.handlers.on_click?.({}, ch.cx);

    assert.equal(env.ran.length, ranBefore, "stale chrome clicks/keys after close() must not run commands");
    assert.equal(env.overlays.length, 0, "stale tab-new click after close() must not open new-menu");
    assert.deepEqual(plain(env.store.get("echo.sidebar-motion")), motionBefore,
      "stale sidebar-toggle after close() must not mutate sidebar-motion");
    assert.deepEqual(env.activeTimers(), [], "stale chrome handlers after close() must not arm timers");
  });

  // Gap 4: echo-files chooser() post-close callbacks must not leak ScrollHandle or mutate state
  it("T5-14: echo-files chooser() callbacks guard against isClosed and do not leak ScrollHandle post-close", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? ok("/repo\0f\0a.js\0") : ok(""),
    });
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);

    const chosen = [];
    const liveChooser = () => sb.view.chooser({
      id: "test-chooser",
      label: "Open in",
      choices: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
      value: "a",
      triggerFocus: sb.view.folderTriggerFocus,
      onChoose: (id) => chosen.push(id),
    });

    // Live chooser onChoose still restores triggerFocus after dismiss fade
    liveChooser().handlers.on_open_change(true, sb.cx);
    const livePop = find(liveChooser().styles.content[0], "test-chooser-menu");
    find(livePop, "test-chooser-option-b").handlers.on_click({}, sb.cx);
    await env.advanceTimers(120);
    assert.deepEqual(chosen, ["b"]);
    assert.equal(sb.view.folderTriggerFocus.focused, true, "live chooser onChoose must restore triggerFocus");

    const selectEl = liveChooser();
    await sb.close();
    await flushMicrotasks(4);
    assert.equal(env.scrollHandles.filter(h => !h.released).length, 0, "all scroll handles released on close()");

    selectEl.handlers.on_open_change(true, sb.cx);
    assert.equal(sb.view.chooserScroll, null, "stale on_open_change(true) after close() must not allocate ScrollHandle");
    assert.equal(sb.view.openMenu ?? null, null, "stale on_open_change(true) after close() must not reopen menu");
    assert.equal(env.scrollHandles.filter(h => !h.released).length, 0, "no unreleased ScrollHandles after stale open");

    selectEl.handlers.on_open_change(false, sb.cx);
    assert.deepEqual(chosen, ["b"], "stale callbacks after close() must not invoke onChoose");
    assert.deepEqual(env.activeTimers(), [], "stale chooser callbacks after close() must not start timers");
  });

  // Gap 5: echo-picker handles missing/null space.name without throwing
  it("T5-15: echo-picker renders safely when space.name is missing or null", async () => {
    const env = createHostEnv({
      spaces: [
        { id: "s-anon", active: true, tabs: [{ id: "t1", name: "Tab One", active: true }] },
        { id: "s-null", name: null, status: "working", tabs: [{ id: "t2", name: "Tab Two" }] },
      ],
    });
    const picker = await env.mount("echo-picker", { overlay: "ov-picker" });
    await picker.pumpLayout();
    const tree = picker.render();
    assert.ok(tree, "picker must render without throwing on missing/null space.name");
    assert.ok(findAll(tree, n => n.childrenList?.includes("?")).length >= 2,
      "missing/null space.name must fall back to '?' avatar glyph");
    picker.close();
  });

  // Gap 6: echo-picker Esc -> open-palette -> render() -> Esc -> modeTimer(0) must not resurrect dismissed picker
  it("T5-16: echo-picker immediate Esc after open-palette + render() is not cancelled by modeTimer(0)", async () => {
    const env = createHostEnv({
      panes: [{ pane: "p1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: null, cwd: "/repo" },
    });
    const tabs = await env.mount("echo-tabs", {});
    await tabs.pumpLayout();
    await tabs.dispatch("open-search");
    const picker = await env.mount("echo-picker", { overlay: "ov-picker" });
    await picker.pumpLayout();
    assert.equal(picker.view.mode, "search");

    const escapeDown = () => {
      const tree = picker.render();
      const keyNode = findAll(tree, n => typeof n.handlers?.on_key_down === "function")[0];
      keyNode.handlers.on_key_down({ keystroke: "escape", key: "escape" }, picker.cx);
    };

    // 1. Esc starts exit fade
    escapeDown();
    assert.equal(picker.view.motion.exiting, true);

    // 2. Reopen mid-exit, then deliver layout before the mode timer fires.
    await tabs.dispatch("open-palette");
    const request = findAll(picker.render(), n => n.elementId?.startsWith("pk-mode-request-"))[0];
    assert.equal(picker.view.motion.exiting, false);
    assert.ok(!picker.view.modeTimer);
    request.handlers.on_size_change({}, picker.cx);
    assert.ok(picker.view.modeTimer, "syncMode must schedule modeTimer(0)");

    // 3. Immediate Esc arrives BEFORE modeTimer(0) fires
    escapeDown();
    assert.equal(picker.view.motion.exiting, true);
    assert.equal(env.store.get("echo-picker.overlay")?.exiting, true);

    // 4. modeTimer(0) (and any re-render during exit) must NOT cancel dismiss or switch mode
    await env.advanceTimers(0);
    assert.equal(picker.view.motion.exiting, true, "modeTimer(0) must not resurrect dismissed picker");
    assert.equal(picker.view.mode, "search", "mode must not switch after second Esc");
    picker.render();
    assert.equal(picker.view.motion.exiting, true, "render during exit must not cancel second Esc dismiss");

    // 5. Complete 100 ms dismiss fade -> overlay closes and focus returns
    await env.advanceTimers(120);
    assert.equal(env.closedOverlays.includes("ov-picker"), true, "overlay must close cleanly");
    assert.equal(env.ran.some(([c]) => c === "pane.focus"), true, "pane.focus must be restored");

    picker.close();
    tabs.close();
  });

  // Gap 7: echo-git BetterChanges.refreshAll() post-close guard prevents spinTimer leak
  it("T5-17: echo-git BetterChanges.refreshAll() after close() is a no-op and does not leak spinTimer", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["status"], handler: async () => ok("M  a.js\0") },
      ],
    });
    const cg = await env.mount("echo-git", { mode: "sidebar", bordered: false, glassInspector: true }, { entry: "changes/main.js" });
    await cg.pumpLayout();
    await flushMicrotasks(8);
    const tree = cg.render();
    const refreshBtn = find(tree, "refresh");
    assert.ok(refreshBtn, "BetterChanges sidebar must render refresh button");

    cg.close();
    await flushMicrotasks(4);
    assert.deepEqual(env.activeTimers(), [], "BetterChanges.close() must leave zero active timers");

    refreshBtn.handlers.on_click({}, cg.cx);
    cg.view.refreshAll(cg.cx);
    assert.deepEqual(env.activeTimers(), [], "stale refreshAll after close() must not leak spinTimer");
    assert.ok(!cg.view.refreshSpinning, "stale refreshAll after close() must not set refreshSpinning");
  });

  // Gap 8: echo-git Graph.openSettings() post-close guard prevents opening overlay on closed Graph
  it("T5-18: echo-git Graph.openSettings() after close() is a no-op and opens no overlay", async () => {
    const env = createHostEnv({
      exec: async (bin, args) => {
        if (bin === "git" || (bin === "env" && args.includes("git"))) {
          return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
        }
        return ok("");
      },
    });
    const gr = await env.mount("echo-git", { role: "graph" });
    await gr.pumpLayout();
    await flushMicrotasks(8);
    const tree = gr.render();
    const settingsBtn = find(tree, "graph-settings");
    assert.ok(settingsBtn, "Graph in norepo state must render graph-settings button");

    gr.close();
    await flushMicrotasks(4);

    settingsBtn.handlers.on_click({}, gr.cx);
    gr.view.part.openSettings();
    assert.equal(env.overlays.length, 0, "Graph.openSettings() after close() must not open settings overlay");
  });

  // Gap 1 (Iteration 3): echo-files Send-to-Agent composer & #files-mentions post-close guards
  it("T5-19: echo-files composer and #files-mentions ignore stale clicks/keys after close() without throwing or refocusing", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      spaces: [{ id: "space-1", name: "S1", active: true, folder: "/repo", tabs: [{ id: "t1", name: "T1", active: true }] }],
      panes: [{ pane: "p1", tab: "t1", mod: "terminal", terminal: "term-1", cwd: "/repo" }],
      agents: [{ address: "term-1", tab: "t1", space: "space-1", status: "working", tab_name: "Claude" }],
      focused: { space: "space-1", tab: "t1", pane: "p1", terminal: "term-1", cwd: "/repo" },
      exec: async (bin, args) => (bin === "sh" && args[2] === "files") ? ok("/repo\0f\0a.js\0") : ok(""),
    });
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);

    env.store.set("echo-files.compose", {
      at: Date.now(),
      target: { path: "/repo/a.js", relative: "a.js", root: "/repo", dir: false, on: null },
      address: "term-1",
      space: "space-1",
    });
    sb.view.syncCompose(sb.cx);
    sb.view.editor.set_value("fix bug");
    const tree = await sb.pumpLayout();

    const composerEl = find(tree, "files-composer");
    const sendBtn = find(tree, "files-prompt-send");
    const closeBtn = find(tree, "files-prompt-close");
    const mentionsBtn = find(tree, "files-mentions");
    assert.ok(composerEl && sendBtn && closeBtn && mentionsBtn, "composer and header controls must render before close()");

    const ranBeforeClose = env.ran.length;
    await sb.close();
    await flushMicrotasks(4);
    assert.equal(sb.view.composer, null, "BetterFiles.close() must clear this.composer");

    assert.doesNotThrow(() => {
      sendBtn.handlers.on_click?.({}, sb.cx);
      closeBtn.handlers.on_click?.({}, sb.cx);
      composerEl.handlers.on_key_down?.({ keystroke: "cmd-enter", key: "cmd-enter", is_held: false }, sb.cx);
      composerEl.handlers.on_key_down?.({ keystroke: "escape", key: "escape", is_held: false }, sb.cx);
      composerEl.handlers.on_action?.["echo-files.send-composer"]?.({}, sb.cx);
      composerEl.handlers.on_action?.["echo-files.close-composer"]?.({}, sb.cx);
      mentionsBtn.handlers.on_click?.({}, sb.cx);
    }, "stale composer and #files-mentions handlers after close() must not throw");

    assert.equal(env.ran.length, ranBeforeClose, "stale handlers after close() must not run pane.focus or open-mentioned");
    assert.deepEqual(env.activeTimers(), [], "stale handlers after close() must not start timers");
  });

  // Gap 2 (Iteration 3): echo-tabs Tabs post-close handlers must not leak 16 ms capture timer, open overlays, or run tab.new
  it("T5-20: echo-tabs Tabs.close() clears pressed and blocks stale click/drag/key handlers", async () => {
    const env = createHostEnv({
      spaces: [{
        id: "s1", name: "S1", active: true,
        tabs: [{ id: "t1", name: "One", active: true }, { id: "t2", name: "Two" }],
      }],
      panes: [
        { pane: "p1", tab: "t1", mod: "terminal" },
        { pane: "p2", tab: "t2", mod: "terminal" },
      ],
      focused: { space: "s1", tab: "t1", pane: "p1" },
    });
    const tabs = await env.mount("echo-tabs", {});
    const tree = await tabs.pumpLayout();
    const tab1 = find(tree, "tab-t1");
    const close1 = find(tree, "close-t1");
    const viewport = find(tree, "tab-viewport");
    const newInline = find(tree, "tab-new-inline");
    assert.ok(tab1 && close1 && viewport && newInline, "Tabs controls must render before close()");

    tabs.view.measureTab("t1", 0, 0, { width: 120, height: 28 }, tabs.cx);
    tabs.view.measureTab("t2", 1, 0, { width: 120, height: 28 }, tabs.cx);
    tabs.view.pressTab("t1", {
      bounds: { x: 0, y: 0, width: 120, height: 28 },
      position: { x: 20, y: 14 },
      local_position: { x: 20, y: 14 },
    }, tabs.cx);
    assert.ok(tabs.view.pressed, "pressTab must set pressed before close()");

    const ranBeforeClose = env.ran.length;
    tabs.close();
    await flushMicrotasks(4);
    assert.equal(tabs.view.pressed, null, "Tabs.close() must clear this.pressed");

    viewport.handlers["on_mouse_down:left"]?.({
      bounds: { x: 0, y: 0, width: 300, height: 34 },
      position: { x: 20, y: 14 },
      click_count: 1,
    }, tabs.cx);
    viewport.handlers["on_mouse_down:left"]?.({
      bounds: { x: 0, y: 0, width: 300, height: 34 },
      position: { x: 20, y: 14 },
      click_count: 2,
    }, tabs.cx);
    newInline.handlers.on_click?.({}, tabs.cx);
    newInline.handlers.on_key_down?.({ keystroke: "enter", is_held: false }, tabs.cx);
    close1.handlers.on_click?.({}, tabs.cx);
    tab1.handlers["on_mouse_down:right"]?.({}, tabs.cx);

    assert.equal(env.ran.length, ranBeforeClose, "stale Tabs handlers after close() must not run tab.new/tab.close/tab.select");
    assert.equal(env.overlays.length, 0, "stale Tabs handlers after close() must not open drag-capture/confirm/menu overlays");
    assert.deepEqual(env.activeTimers(), [], "stale Tabs handlers after close() must not leak 16 ms capture timer");
  });

  // Gap 3 (Iteration 3): echo-git Menu / OverlayMotion.close() + SourceControl.moveDrag + echo-chrome reveal
  it("T5-21: echo-git Menu/OverlayMotion, SourceControl.moveDrag, and Chrome reveal are safe no-ops after close()", async () => {
    const hash = "d".repeat(40);
    const env = createHostEnv({
      inspectorOpen: true,
      spaces: [{ id: "s1", name: "S1", active: true, folder: "/repo", tabs: [{ id: "t1", name: "T1", active: true }, { id: "t2", name: "T2" }] }],
      panes: [{ pane: "p1", tab: "t1", mod: "terminal", cwd: "/repo" }],
      focused: { space: "s1", tab: "t1", pane: "p1", cwd: "/repo" },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["symbolic-ref"], handler: async () => ok("main\n") },
        { prefix: ["status"], handler: async () => ok("M  a.js\0") },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00HEAD -> main\x00Feat\x00`) },
      ],
    });
    findLayoutNode(env.layout, "inspector-body").active = "source-control";
    const sc = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await sc.pumpLayout();
    await flushMicrotasks(8);

    const scPart = sc.view.part;
    const tree1 = sc.render();
    const popClosed = find(tree1, "sc-scope");
    assert.ok(popClosed, "sc-scope menu must render");
    popClosed.handlers.on_open_change(true, sc.cx);
    await sc.pumpLayout();
    assert.equal(scPart.scopeMotion.visible, true, "scopeMotion must become visible after pumpLayout");

    const treeOpen = sc.render();
    const popOpen = find(treeOpen, "sc-scope");
    const optCurrent = find(popOpen.styles.content[0], "scope-current");
    assert.ok(optCurrent, "scope-current menu option must render when open");

    scPart.split = 0.45;
    scPart.splitDrag = { from: 200, y: 100 };
    const scopeFocus = scPart.scopeFocus;
    const triggerFocus = scPart.scopeTriggerFocus;

    sc.close();
    await flushMicrotasks(4);
    assert.equal(scopeFocus.released, true);
    assert.equal(triggerFocus.released, true);
    assert.equal(scPart.scopeMotion.closed, true, "OverlayMotion.close() must mark motion closed");
    assert.equal(scPart.scopeMotion.visible, false, "OverlayMotion.close() must clear visible");
    assert.equal(scPart.splitDrag, null, "SourceControl.close() must clear splitDrag");

    const scopeCallsBefore = scopeFocus.focusCalls;
    const triggerCallsBefore = triggerFocus.focusCalls;
    const splitBefore = scPart.split;

    popOpen.handlers.on_open_change(true, sc.cx);
    optCurrent.handlers.on_click({}, sc.cx);
    popOpen.styles.content[0].handlers.on_key_down({ keystroke: "escape", key: "escape" }, sc.cx);
    scPart.moveDrag({ position: { x: 10, y: 150 } }, sc.cx);

    assert.equal(scopeFocus.focusCalls, scopeCallsBefore, "stale on_open_change(true) must not focus released scopeFocus");
    assert.equal(triggerFocus.focusCalls, triggerCallsBefore, "stale Escape must not focus released triggerFocus");
    assert.deepEqual(env.activeTimers(), [], "stale Menu click/Escape after close() must not leak 100 ms OverlayMotion timer");
    assert.equal(scPart.split, splitBefore, "stale SourceControl.moveDrag after close() must not mutate split");

    // Also verify echo-chrome inspector reveal on_size_change after close() is a no-op
    const ch = await env.mount("echo-chrome", {});
    const chTree = await ch.pumpLayout();
    const rail = find(chTree, "inspector-tab-rail");
    ch.close();
    assert.doesNotThrow(() => rail?.handlers?.on_size_change?.({ width: 200, height: 24 }, ch.cx));
  });

  // Gap 4 (Iteration 3): echo-files Viewer file-find & viewer.js post-close guards
  it("T5-22: echo-files viewer-find-next/prev and viewer-view-code do not focus released InputState or mutate viewers after close()", async () => {
    const env = createHostEnv({
      texts: { "/repo/readme.md": "# Title\n\nhello world hello\n" },
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/readme.md", name: "readme.md", relative: "readme.md", root: "/repo" },
    });
    await viewer.pumpLayout();
    await flushMicrotasks(8);

    viewer.view.openFind(viewer.cx);
    const findInput = viewer.view.find.input;
    findInput.set_value("hello");
    viewer.view.syncFind(viewer.cx);
    const tree = await viewer.pumpLayout();

    const nextBtn = find(tree, "viewer-find-next-v1");
    const prevBtn = find(tree, "viewer-find-prev-v1");
    const codeBtn = find(tree, "viewer-view-code");
    assert.ok(nextBtn && prevBtn && codeBtn, "viewer find and markdown view buttons must render");

    const mdBefore = env.store.get("echo-files.viewers")?.v1?.markdown;
    await viewer.close();
    await flushMicrotasks(4);
    assert.equal(findInput.released, true, "FileFind InputState must be released on close()");
    const focusCallsBefore = findInput.focusCalls;

    nextBtn.handlers.on_click?.({}, viewer.cx);
    prevBtn.handlers.on_click?.({}, viewer.cx);
    codeBtn.handlers.on_click?.({}, viewer.cx);

    assert.equal(findInput.focusCalls, focusCallsBefore, "stale find next/prev click must not focus released InputState");
    assert.equal(env.store.get("echo-files.viewers")?.v1?.markdown, mdBefore,
      "stale viewer-view-code click after close() must not mutate shared viewers registry");
  });

  // Gap 5 (Iteration 3): echo-agents PeekHeader post-close guards
  it("T5-23: echo-agents PeekHeader ignores peek-close, peek-keep, and on_hover after close()", async () => {
    const env = createHostEnv({
      spaces: [{ id: "s1", name: "S1", active: true, tabs: [{ id: "t1", name: "T1", active: true }] }],
      panes: [{ pane: "p1", tab: "t1", terminal: "term-1", cwd: "/repo" }],
      terminals: [{ address: "term-1", state: "live", status: "working", name: "Claude" }],
      agents: [{ address: "term-1", tab: "t1", space: "s1", status: "working" }],
    });
    const peek = await env.mount("echo-agents", {
      role: "peek-header",
      overlay: "ov-live",
      terminal: "term-1",
    });
    const tree = await peek.pumpLayout();
    const closeBtn = find(tree, "peek-close");
    const keepBtn = find(tree, "peek-keep");
    const idChip = find(tree, "peek-terminal-id");
    assert.ok(closeBtn && keepBtn && idChip, "PeekHeader buttons and chip must render");

    peek.close();
    await flushMicrotasks(4);
    const ranBefore = env.ran.length;

    closeBtn.handlers.on_click?.({}, peek.cx);
    keepBtn.handlers.on_click?.({}, peek.cx);
    closeBtn.handlers.on_hover?.(true, peek.cx);
    idChip.handlers.on_hover?.(true, peek.cx);

    assert.equal(env.ran.length, ranBefore, "stale PeekHeader clicks after close() must not dispatch peek commands");
    assert.equal(peek.view.peek.closeHovered, false, "stale peek-close hover after close() must not mutate closeHovered");
    assert.equal(peek.view.peek.idHovered, false, "stale peek-terminal-id hover after close() must not mutate idHovered");
  });

  // Gap 1 (Iteration 4): echo-files Select (views/ui.js) post-close guards prevent ScrollHandle/FocusHandle access after close()
  it("T5-24: echo-files Select guards triggerFocus, option hover/click, onKey, and on_open_change on motion?.closed", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => {
        if (bin === "mdfind") return ok("/Applications/App.app\n");
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        return ok("");
      },
    });
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);

    // Open #files-folder chooser so OverlayMotion and ScrollHandle are live
    const tree1 = sb.render();
    const pop1 = find(tree1, "files-folder");
    assert.ok(pop1, "files-folder Select popover must render");
    pop1.handlers.on_open_change(true, sb.cx);
    const treeOpen = await sb.pumpLayout();
    const popOpen = find(treeOpen, "files-folder");
    const menuEl = find(popOpen.styles.content[0], "files-folder-menu");
    const opt2 = findAll(menuEl, n => String(n.elementId ?? "").startsWith("files-folder-option-"))[1];
    const triggerEl = popOpen.styles.trigger[0];
    const scrollHandle = sb.view.chooserScroll;
    const motion = sb.view.chooserMotion;
    assert.ok(menuEl && opt2 && triggerEl && scrollHandle && motion, "open Select menu, options, scroll, and motion must exist");

    // Verify mid-exit reopen via triggerFocus key still works before close()
    menuEl.handlers.on_key_down({ key: "escape" }, sb.cx);
    assert.equal(motion.exiting, true);
    triggerEl.handlers.on_key_down({ key: "enter" }, sb.cx);
    assert.equal(motion.exiting, false, "trigger key during exiting must reopen mid-exit");
    await sb.pumpLayout();

    const scrollItemsBefore = scrollHandle.items.length;
    const stoppedBefore = sb.cx.stopped;

    await sb.close();
    await flushMicrotasks(4);
    assert.equal(motion.closed, true, "BetterFiles.close() must mark chooserMotion closed");
    assert.equal(scrollHandle.released, true, "BetterFiles.close() must release chooserScroll");

    assert.doesNotThrow(() => {
      menuEl.handlers.on_key_down({ key: "down" }, sb.cx);
      opt2.handlers.on_hover(true, sb.cx);
      opt2.handlers.on_click({}, sb.cx);
      triggerEl.handlers.on_key_down({ key: "enter" }, sb.cx);
      popOpen.handlers.on_open_change(true, sb.cx);
    }, "stale Select handlers after close() must not throw");

    assert.equal(scrollHandle.items.length, scrollItemsBefore,
      "stale onKey ArrowDown after close() must not call scroll_to_item on released ScrollHandle");
    assert.equal(sb.cx.stopped, stoppedBefore, "stale Select key handlers after close() must not stop propagation");
    assert.deepEqual(env.activeTimers(), [], "stale Select handlers after close() must not start timers");
  });

  // Gap 2 (Iteration 4): echo-git BetterChanges TextBox guards COMMIT_DRAFT, BLUR_DRAFT, and mouse_down on isClosed()
  it("T5-25: echo-git BetterChanges TextBox ignores COMMIT_DRAFT, BLUR_DRAFT, and placeholder mouse_down after close()", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      spaces: [{ id: "s1", name: "S1", active: true, folder: "/repo", tabs: [{ id: "t1", name: "T1", active: true }] }],
      panes: [{ pane: "p1", tab: "t1", mod: "terminal", cwd: "/repo" }],
      focused: { space: "s1", tab: "t1", pane: "p1", cwd: "/repo" },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["status"], handler: async () => ok("M  a.js\0") },
      ],
    });
    const cg = await env.mount("echo-git", {
      mode: "sidebar",
      embedded: true,
      bordered: false,
      glassInspector: true,
    }, { entry: "changes/main.js" });
    await cg.pumpLayout();
    await flushMicrotasks(8);

    cg.view.typing = true;
    cg.view.message = "";
    const tree = cg.render();
    const fieldBox = find(tree, "commit-message-field");
    assert.ok(fieldBox, "embedded commit-message-field must render");

    const commitAction = fieldBox.calls.find(c => c[0] === "on_action" && c[1] === "echo-git.commit-draft")?.[2];
    const blurAction = fieldBox.calls.find(c => c[0] === "on_action" && c[1] === "echo-git.blur-draft")?.[2];
    const mouseDown = fieldBox.handlers["on_mouse_down:left"];
    assert.ok(commitAction && blurAction && mouseDown, "TextBox must bind COMMIT_DRAFT, BLUR_DRAFT, and placeholder mouse_down");

    const inputState = cg.view.input;
    const fieldFocus = cg.view.commitFieldFocus;
    const inputFocusBefore = inputState.focusCalls;
    const fieldFocusBefore = fieldFocus.focusCalls;
    const stoppedBefore = cg.cx.stopped;
    const execsBefore = env.execs.length;

    cg.close();
    await flushMicrotasks(4);
    assert.equal(inputState.released, true, "TextareaState must be released on close()");
    assert.equal(fieldFocus.released, true, "commitFieldFocus must be released on close()");

    assert.doesNotThrow(() => {
      mouseDown({}, cg.cx);
      commitAction({}, cg.cx);
      blurAction({}, cg.cx);
    }, "stale TextBox handlers after close() must not throw");

    assert.equal(inputState.focusCalls, inputFocusBefore, "stale placeholder mouse_down must not focus released TextareaState");
    assert.equal(fieldFocus.focusCalls, fieldFocusBefore, "stale BLUR_DRAFT must not focus released FocusHandle");
    assert.equal(cg.cx.stopped, stoppedBefore, "stale COMMIT_DRAFT/BLUR_DRAFT must not stop propagation");
    assert.equal(env.execs.length, execsBefore, "stale COMMIT_DRAFT must not run git commit");
  });

  // Gap 3 (Iteration 4): echo-git diff.js FullFileButton/scrollsTogether, pane-header.js, and echo-files pdf-pages.js post-close guards
  it("T5-26: echo-git diff.js FullFileButton/scrollsTogether and echo-files pdf-pages.js ignore events after close()", async () => {
    const context = JSON.stringify({ cwd: "/repo", on: null });
    const env = createHostEnv({
      layout: { id: "root", type: "pane" },
      storageInit: { "echo-git.diff-layout": "split" },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["status"], handler: async () => ok("M  a.js\0") },
        { prefix: ["diff"], handler: async () => ok("@@ -1,1 +1,1 @@\n-old line\n+new line\n") },
      ],
    });
    const diff = await env.mount("echo-git", {
      mode: "diff",
      space: "space-1",
      source: { cwd: "/repo", on: null },
      selection: { context, path: "a.js", scope: "unstaged", at: 1 },
    }, { entry: "changes/main.js" });
    await diff.pumpLayout();
    await flushMicrotasks(8);
    diff.view.width = 800;
    const tree = diff.render();
    const fullBtn = find(tree, "diff-full-file");
    const splitX = find(tree, "diff-split-x");
    assert.ok(fullBtn && splitX, "diff FullFileButton and scrollsTogether container must render");

    diff.close();
    await flushMicrotasks(4);

    fullBtn.handlers.on_click?.({}, diff.cx);
    splitX.handlers.on_scroll_wheel?.({ delta: { x: -40, y: 0 } }, diff.cx);
    assert.equal(env.store.get("echo-git.full-file"), undefined,
      "stale FullFileButton click after close() must not mutate shared full-file");
    assert.equal(env.storage.get("echo-git.full-file"), undefined,
      "stale FullFileButton click after close() must not mutate localStorage");
    assert.equal(diff.view.splitOffset, 0,
      "stale scrollsTogether wheel after close() must not mutate splitOffset");

    // Also verify pdf-pages.js #pdf-pages-scroll on_hover ignores events after close()
    const pdfEnv = createHostEnv({
      exec: async (bin, args) => (bin === "python3" ? ok(JSON.stringify({ pages: 3, asset: "/tmp/p1.png" })) : ok("")),
    });
    const pdfViewer = await pdfEnv.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/doc.pdf", name: "doc.pdf", relative: "doc.pdf", root: "/repo" },
    });
    await pdfViewer.pumpLayout();
    await flushMicrotasks(8);
    if (pdfViewer.view.pdf) {
      pdfViewer.view.pdf.error = null;
      pdfViewer.view.pdf.total = 3;
      pdfViewer.view.pdf.shown = 1;
      pdfViewer.view.pdf.pages.manual = true;
      const pdfTree = pdfViewer.render();
      const pagesScroll = find(pdfTree, "pdf-pages-scroll");
      assert.ok(pagesScroll, "pdf-pages-scroll must render when rail is open");
      await pdfViewer.close();
      await flushMicrotasks(4);
      pagesScroll.handlers.on_hover?.(true, pdfViewer.cx);
      assert.equal(pdfViewer.view.pdf.pages.hovered, false,
        "stale pdf-pages-scroll on_hover after close() must not mutate hovered");
    } else {
      await pdfViewer.close();
    }
  });

  // Gap 4 (Iteration 4): echo-files viewer.js followLink, stepCarousel, previewCodeCard select, and request-find post-close guards
  it("T5-27: echo-files viewer.js followLink, stepCarousel, previewCodeCard select, and request-find are no-ops after close()", async () => {
    const env = createHostEnv({
      texts: { "/repo/readme.md": "# Title\n\nSee [other](./other.md).\n\n```js\nconst x = 1;\n```\n" },
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/readme.md", name: "readme.md", relative: "readme.md", root: "/repo" },
    });
    await viewer.pumpLayout();
    await flushMicrotasks(8);
    const tree = viewer.render();

    const mdLinkNode = findAll(tree, n => typeof n.handlers?.on_link_click === "function")[0];
    const selectBtn = findAll(tree, n => /^viewer-code-v1-\d+-select$/.test(n.elementId ?? ""))[0];
    const rootNode = find(tree, "echo-files-viewer");
    assert.ok(mdLinkNode && selectBtn && rootNode, "markdown link, code card Select text button, and viewer root must render");

    const ranBefore = env.ran.length;
    await viewer.close();
    await flushMicrotasks(4);

    mdLinkNode.handlers.on_link_click("./other.md", viewer.cx);
    selectBtn.handlers.on_click({}, viewer.cx);
    viewer.view.stepCarousel(0, "/repo/readme.md", 1, 1, viewer.cx);
    rootNode.handlers.on_action?.({}, viewer.cx);

    assert.equal(env.ran.length, ranBefore, "stale on_link_click after close() must not run tab.new");
    assert.equal(env.openedUrls.length, 0, "stale external link click after close() must not open URL");
    assert.equal(viewer.view.codeSelect?.size ?? 0, 0, "stale previewCodeCard Select text click after close() must not mutate codeSelect");
    assert.equal(viewer.view.find, null, "stale request-find action after close() must not open FileFind");
  });

  // Gap 5 (Iteration 4): NotebookPreview controls + tree.js & graph.js setScrollbarHover post-close guards
  it("T5-28: echo-files NotebookPreview controls and tree.js/graph.js hover scrollbars ignore events after close()", async () => {
    const nbPayload = JSON.stringify({
      nbformat: 4,
      metadata: { kernelspec: { language: "python" } },
      cells: [
        { cell_type: "markdown", source: ["# Heading 1\n", "Body"] },
        { cell_type: "code", source: ["print(1)"], execution_count: 1 },
      ],
    });
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => {
        if (bin === "python3") return ok(nbPayload);
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        return ok("");
      },
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer",
      viewer: "v1",
      space: "space-1",
      file: { path: "/repo/nb.ipynb", name: "nb.ipynb", relative: "nb.ipynb", root: "/repo" },
    });
    await viewer.pumpLayout();
    await flushMicrotasks(8);

    const nb = viewer.view.notebookPreview;
    assert.ok(nb, "NotebookPreview must be mounted");
    const tree1 = viewer.render();
    const tocBtn = find(tree1, "notebook-toc");
    const collapseBtn = find(tree1, "notebook-collapse");
    const expandBtn = find(tree1, "notebook-expand");
    assert.ok(tocBtn && collapseBtn && expandBtn, "notebook toolbar controls must render");

    tocBtn.handlers.on_click({}, viewer.cx);
    const treeWithToc = viewer.render();
    const tocRow = findAll(treeWithToc, n => n.elementId && n.handlers?.on_click && n.elementId === nb.toc[0]?.id)[0];
    const cellFold = find(treeWithToc, "cell-0-fold");
    const cellView = find(treeWithToc, "cell-0-view");
    const cellCopy = find(treeWithToc, "cell-0-copy");
    assert.ok(tocRow && cellFold && cellView && cellCopy, "notebook TOC row and cell controls must render");

    await viewer.close();
    await flushMicrotasks(4);
    assert.equal(nb.closed, true, "BetterFiles.close() must close NotebookPreview");

    const tocOpenBefore = nb.tocOpen;
    const collapsedBefore = new Set(nb.collapsed);
    const rawBefore = new Set(nb.rawMarkdown);
    const pageBefore = nb.page;
    const clipboardBefore = env.clipboard.length;

    tocBtn.handlers.on_click({}, viewer.cx);
    collapseBtn.handlers.on_click({}, viewer.cx);
    expandBtn.handlers.on_click({}, viewer.cx);
    cellFold.handlers.on_click({}, viewer.cx);
    cellView.handlers.on_click({}, viewer.cx);
    cellCopy.handlers.on_click({}, viewer.cx);
    tocRow.handlers.on_click({}, viewer.cx);
    nb.showPage(1, viewer.cx);
    nb.jumpTo(1, viewer.cx);
    nb.selectCell(1, viewer.cx);

    assert.equal(nb.tocOpen, tocOpenBefore, "stale notebook-toc click after close() must not toggle tocOpen");
    assert.deepEqual([...nb.collapsed], [...collapsedBefore], "stale collapse/expand/fold after close() must not mutate collapsed");
    assert.deepEqual([...nb.rawMarkdown], [...rawBefore], "stale cell-view click after close() must not mutate rawMarkdown");
    assert.equal(nb.page, pageBefore, "stale showPage/jumpTo after close() must not mutate page");
    assert.equal(env.clipboard.length, clipboardBefore, "stale cell-copy click after close() must not write clipboard");

    // Verify tree.js #files-list-viewport on_hover guard after close()
    const sb = await env.mount("echo-files", { bordered: false, glassInspector: true, hoverScrollbars: true, folder: "/repo" });
    await sb.pumpLayout();
    await flushMicrotasks(8);
    const sbTree = sb.render();
    const vp = find(sbTree, "files-list-viewport");
    assert.ok(vp, "files-list-viewport must render when hoverScrollbars is true");
    await sb.close();
    await flushMicrotasks(4);
    vp.handlers.on_hover?.(true, sb.cx);
    assert.equal(sb.view.hoveredScrollbars?.has("files-list") ?? false, false,
      "stale files-list-viewport on_hover after close() must not set hoveredScrollbars");

    // Verify echo-git graph.js sectionScroll on_hover guard after close()
    const gr = await env.mount("echo-git", { role: "graph", hoverScrollbars: true });
    await gr.pumpLayout();
    await flushMicrotasks(8);
    gr.view.part.state = "workspace";
    gr.view.part.workspace = {
      root: "/ws",
      repos: [{ name: "r1", path: "/ws/r1" }, { name: "r2", path: "/ws/r2" }],
    };
    const grTree = gr.render();
    const reposVp = find(grTree, `${gr.view.part.listId}-repos-viewport`);
    assert.ok(reposVp, "graph repos-viewport must render in workspace state with hoverScrollbars");
    gr.close();
    await flushMicrotasks(4);
    reposVp.handlers.on_hover?.(true, gr.cx);
    assert.equal(gr.view.part.hoveredScrollbars?.has(`${gr.view.part.listId}-repos`) ?? false, false,
      "stale graph sectionScroll on_hover after close() must not set hoveredScrollbars");
  });
});
