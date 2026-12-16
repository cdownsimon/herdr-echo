import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  WORKSPACE_MODS,
  LAYOUTS_DIR,
  MODS_DIR,
  PKG_ROOT,
  THEME_NAMES,
  blend,
  contrastRatio,
  createHostEnv,
  evalStyleCallbacks,
  find,
  findAll,
  findLayoutNode,
  flushMicrotasks,
  loadAllThemes,
  loadLayoutJson,
  loadThemeJson,
  mountHigUi,
  ok,
  strings,
} from "./harness.mjs";

const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function walkFiles(dir, exts) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "tests" || ent.name === "node_modules") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some(e => ent.name.endsWith(e))) out.push(full);
  }
  return out;
}

// ── U1: Option A Recessed Smoked Well & Tabs Close Tooltip/Cursor ────────────
describe("Tier 1 Polish: U1 Option A Smoked Well & Close Affordances", () => {
  it("echo-tabs close button has .cursor_pointer() and 'Close Tab (⌘W)' tooltip", async () => {
    const env = createHostEnv({
      spaces: [{ id: "space-1", active: true, name: "W", tabs: [{ id: "tab-1", active: true, name: "T1" }, { id: "tab-2", active: false, name: "T2" }] }],
    });
    const tabs = await env.mount("echo-tabs", {});
    const tree = await tabs.pumpLayout();
    const closeBtn = find(tree, "close-tab-1");
    assert.ok(closeBtn);
    assert.ok(closeBtn.styles.cursor_pointer, "U1: echo-tabs close button must use .cursor_pointer()");
    assert.equal(closeBtn.styles.tooltip?.[0], "Close Tab (⌘W)", "U1: echo-tabs close button must have Close Tab (⌘W) tooltip");
    tabs.close();
  });

  it("All 6 remaining × close/clear buttons (peek, pane, picker, mentioned-files, file-find, graph) use Option A smoked well", async () => {
    // 1) peek
    const e1 = createHostEnv({ terminals: [{ address: "sub-1", state: "live" }] });
    const peek = await e1.mount("echo-agents", { role: "peek-header", terminal: "sub-1" });
    const peekClose = findAll(peek.render(), n => n.styles.accessibility_label?.[0]?.toLowerCase().includes("close"))[0];
    assert.ok(peekClose?.styles.hover && peekClose?.styles.active, "U1: peek close must have Option A hover/active smoked well");
    peek.close();

    // 2) pane
    const e2 = createHostEnv();
    const pane = await e2.mount("echo-pane", { pane: "pane-1" });
    const paneClose = find(pane.render(), "ph-x-pane-1");
    assert.ok(
      (paneClose?.styles.rounded_full || paneClose?.styles.rounded?.[0] >= 12)
        && paneClose?.styles.border_color
        && paneClose?.styles.active,
      "U1: pane close must use Option A smoked well",
    );
    pane.close();

    // 3) picker clear
    const e3 = createHostEnv();
    const picker = await e3.mount("echo-picker", { overlay: "ov-pk" });
    await picker.pumpLayout();
    picker.inputStates[0].set_value("abc");
    picker.inputStates[0].emit("change", {}, picker.cx);
    const pkClear = find(picker.render(), "picker-clear");
    assert.ok(pkClear?.styles.border_color && pkClear?.styles.active, "U1: picker-clear must use Option A smoked well + active");
    picker.close();

    // 4) mentioned-files clear
    const e4 = createHostEnv();
    const mentions = await e4.mount("echo-files", { mode: "mentions", overlay: "ov-m", origin: { space: "space-1", cwd: "/repo" } });
    await mentions.pumpLayout();
    mentions.inputStates[0].set_value("foo");
    mentions.inputStates[0].emit("change", {}, mentions.cx);
    const mClear = find(mentions.render(), "mentions-clear");
    assert.ok(mClear?.styles.border_color && mClear?.styles.active, "U1: mentions-clear must use Option A smoked well");
    mentions.close();

    // 5) file-find close
    const e5 = createHostEnv({
      panes: [{ pane: "pane-1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: null, cwd: "/repo" },
      texts: { "/repo/a.txt": "hello" },
    });
    const viewer = await e5.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1", file: { path: "/repo/a.txt", name: "a.txt", relative: "a.txt" },
    });
    await flushMicrotasks(8);
    await viewer.dispatch("find");
    const findClose = find(await viewer.pumpLayout(), "viewer-find-close-v1");
    assert.ok(findClose?.styles.border_color && findClose?.styles.active, "U1: file-find close must use Option A smoked well");
    viewer.close();

    // 6) graph details close
    const hash = "c".repeat(40);
    const e6 = createHostEnv({
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${hash}\n`) },
        { prefix: ["log"], handler: async () => ok(`${hash}\x00\x00Dev\x00dev@x\x001700000000\x00\x00Msg\x00`) },
        { prefix: ["show"], handler: async () => ok("Dev\x1fdev@x\x1fDev\x1f1700000000\x1fMsg\n") },
        { prefix: ["diff-tree"], handler: async (_bin, args) => ok(args.includes("--numstat") ? "1\t0\tf.js\x00" : "A\x00f.js\x00") },
      ],
    });
    const git = await e6.mount("echo-git", { role: "graph", folder: "/repo" });
    await flushMicrotasks(12);
    const vlist = findAll(await git.pumpLayout(), n => n.kind === "vlist")[0];
    assert.ok(vlist, "vlist must render");
    vlist.handlers.on_item_click(hash, git.cx);
    await flushMicrotasks(12);
    const gClose = find(await git.pumpLayout(), "graph-details-close");
    assert.ok(gClose, "U1: #graph-details-close must render when commit is selected");
    assert.ok(gClose.styles.border_color && gClose.styles.active, "U1: graph-details-close must use Option A smoked well");
    git.close();
  });
});

// ── U2–U5: Hover Fixes, Tabs Hierarchy, Alignment, Disabled/Role/Cursor ──────
describe("Tier 1 Polish: U2–U5 Hover, Tabs Hierarchy, Alignment & Controls", () => {
  it("U2: agents-list group headers, echo-git GroupHeader/SectionHeader, and echo-chrome needsYouPill fix dead GPUI hover states", async () => {
    const env = createHostEnv({
      sharedInit: { "echo-agents.sort": "grouped" },
      agents: [{ address: "ag-1", space: "space-1", title: "A1", status: "blocked" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "ag-1" }],
    });
    const spaces = await env.mount("echo-spaces", {});
    const sTree = await spaces.pumpLayout();
    const machHdr = find(sTree, "machine-");
    assert.ok(machHdr, "unified machine header must exist");
    assert.ok(machHdr.handlers.on_hover || evalStyleCallbacks(machHdr, "hover").styles.bg,
      "U2: unified machine header must have real hover bg/ink feedback");
    const spaceFold = find(sTree, "worktree-fold-space-1");
    assert.ok(spaceFold && evalStyleCallbacks(spaceFold, "hover").styles.bg,
      "U2: space disclosure control must have real hover bg/ink feedback");
    spaces.close();

    const cg = await env.mount("echo-git", { mode: "sidebar" });
    const { SectionHeader, GroupHeader, IconButton } = await cg.evaluateFile("changes/views/ui.js");
    const sh = SectionHeader({ id: "sh1", label: "Changes", count: 1, open: true, focus: cg.cx.focus_handle(), onToggle() {} }, env.colors);
    assert.ok(evalStyleCallbacks(find(sh, "sh1"), "hover").styles.bg || find(sh, "sh1").handlers.on_hover,
      "U2: SectionHeader must have working hover bg/state");
    const gh = GroupHeader({ label: "Folder", count: 1, collapsed: false, onClick() {} }, env.colors);
    assert.ok(evalStyleCallbacks(gh, "hover").styles.bg || gh.handlers.on_hover,
      "U2: GroupHeader must have working hover bg/state");
    const ib = IconButton({ id: "ib1", icon: "refresh", label: "Refresh", onClick() {} }, env.colors);
    assert.ok(
      ib.handlers.on_hover || (evalStyleCallbacks(ib, "hover").styles.text_color && !findAll(ib, n => n.nodeType === "svg")[0]?.styles?.text_color),
      "U2: IconButton with child svg() must track explicit hover ink",
    );
    cg.close();

    const chrome = await env.mount("echo-chrome", {});
    const cTree = await chrome.pumpLayout();
    const ny = find(cTree, "needs-you");
    assert.ok(ny, "needs-you button must render");
    assert.ok(ny.styles.bg || evalStyleCallbacks(ny, "hover").styles.bg,
      "U2: needsYouPill must apply attentionGlass/hover styling cleanly");
    chrome.close();
  });

  it("U3: echo-tabs honors active/inactive hierarchy, gates hover bg to !active, crossfades compact glyph<->x, and styles tab-new-inline", async () => {
    const env = createHostEnv({
      spaces: [{
        id: "space-1",
        active: true,
        name: "W",
        tabs: [
          { id: "tab-1", active: true, name: "ActiveTab" },
          { id: "tab-2", active: false, name: "InactiveTab" },
        ],
      }],
    });
    const tabs = await env.mount("echo-tabs", {});
    const tree = await tabs.pumpLayout();
    const activeTab = find(tree, "tab-tab-1");
    const inactiveTab = find(tree, "tab-tab-2");
    const activeTitle = find(tree, "tab-title-tab-1");
    const inactiveTitle = find(tree, "tab-title-tab-2");

    assert.equal(activeTitle.styles.text_color[0], env.colors.foreground, "U3: active tab title must use t.foreground");
    assert.equal(inactiveTitle.styles.text_color[0], env.colors.muted, "U3: inactive tab title must use t.muted");
    assert.equal(evalStyleCallbacks(activeTab, "hover").styles.bg, undefined,
      "U3: active tab must NOT paint t.hover over crystal pill");
    assert.ok(evalStyleCallbacks(inactiveTab, "hover").styles.bg,
      "U3: inactive tab must keep hover bg");

    const addBtn = find(tree, "tab-new-inline");
    assert.ok(addBtn.styles.active, "U3: #tab-new-inline must have .active() feedback");
    tabs.close();

    // Compact tab width (<= 36px): glyph <-> x Crossfade on hover
    const compactEnv = createHostEnv({
      viewport: { width: 320, height: 800 },
      spaces: [{
        id: "space-1",
        active: true,
        name: "W",
        tabs: [
          { id: "tab-1", active: true, name: "Active" },
          { id: "tab-2", active: false, name: "T2" },
          { id: "tab-3", active: false, name: "T3" },
          { id: "tab-4", active: false, name: "T4" },
        ],
      }],
    });
    const compactTabs = await compactEnv.mount("echo-tabs", {});
    const cTree1 = await compactTabs.pumpLayout({ width: 320 });
    find(cTree1, "tab-scroll").handlers.on_size_change({ width: 320, height: 36 }, compactTabs.cx);
    const cTree1b = await compactTabs.pumpLayout({ width: 320 });
    find(cTree1b, "tab-tab-2").handlers.on_hover(true, compactTabs.cx);
    compactTabs.render();
    const cTree2 = await compactTabs.pumpLayout({ width: 320 });
    assert.ok(
      findAll(cTree2, n => (n.elementId ?? "").endsWith("-live") && n.transitions?.opacity?.duration > 0 && Boolean(find(n, "close-tab-2"))).length > 0,
      "U3: compact-width tab glyph<->x must Crossfade on hover",
    );
    compactTabs.close();
  });

  it("U4: echo-chrome inspector-tabs aligns baseline with pt(4).pb(8)", async () => {
    const env = createHostEnv({ inspectorOpen: true });
    const chrome = await env.mount("echo-chrome", { role: "inspector-tabs" });
    const tree = await chrome.pumpLayout();
    const hdr = find(tree, "hig-inspector-tabs");
    assert.equal(hdr.styles.pt?.[0], 4, "U4: #hig-inspector-tabs must use pt(4)");
    assert.equal(hdr.styles.pb?.[0], 8, "U4: #hig-inspector-tabs must use pb(8)");
    chrome.close();
  });

  it("U5: echo-git & echo-files UI kits apply disabled opacity(0.38), role('button'), cursor_pointer(), active(); menu/agents/spaces use cursor_pointer()", async () => {
    const env = createHostEnv();
    // echo-files UI kit
    const files = await env.mount("echo-files", {});
    const fUi = await files.evaluateFile("views/ui.js");
    const fBtnDisabled = fUi.Button({ id: "fb", label: "Send", disabled: true, onClick() {} });
    assert.equal(fBtnDisabled.styles.opacity?.[0], 0.38, "U5: disabled Button in echo-files must use opacity(0.38)");
    assert.equal(fBtnDisabled.styles.role?.[0], "button");
    const fBtnEnabled = fUi.Button({ id: "fb2", label: "Send", disabled: false, onClick() {} });
    assert.ok(fBtnEnabled.styles.cursor_pointer && fBtnEnabled.styles.active, "U5: enabled echo-files Button needs cursor_pointer + active");
    const fIconBtn = fUi.IconButton({ id: "fib", icon: "refresh", label: "Refresh", disabled: true, onClick() {} });
    assert.equal(fIconBtn.styles.opacity?.[0], 0.38);
    assert.equal(fIconBtn.styles.role?.[0], "button");
    files.close();

    // echo-git/changes UI kit (SplitButton, SplitTrigger, IconButton, TextButton)
    const git = await env.mount("echo-git", { mode: "sidebar" });
    const gUi = await git.evaluateFile("changes/views/ui.js");
    const gSplitDisabled = gUi.SplitButton({
      id: "gb", icon: "check", label: "Commit", enabled: false, onClick() {},
      menu: gUi.SplitTrigger({ id: "gb-t", label: "More" }),
    });
    const gMainDis = find(gSplitDisabled, "gb-main");
    assert.equal(gMainDis.styles.role?.[0], "button", "U5: SplitButton main must have role('button')");
    assert.ok(gSplitDisabled.styles.opacity?.[0] === 0.38 || gMainDis.styles.opacity?.[0] === 0.38,
      "U5: disabled SplitButton in echo-git must use opacity(0.38)");
    assert.equal(gMainDis.styles.cursor_pointer, undefined, "U5: disabled SplitButton must omit cursor_pointer");
    assert.equal(gMainDis.handlers.on_click, undefined, "U5: disabled SplitButton must omit on_click");

    const gSplitEnabled = gUi.SplitButton({
      id: "gb2", icon: "check", label: "Commit", enabled: true, onClick() {},
      menu: gUi.SplitTrigger({ id: "gb2-t", label: "More" }),
    });
    const gMainEn = find(gSplitEnabled, "gb2-main");
    const gTrigEn = find(gSplitEnabled, "gb2-t");
    assert.ok(gMainEn.styles.role?.[0] === "button" && gMainEn.styles.cursor_pointer && gMainEn.styles.active,
      "U5: enabled SplitButton main needs role/cursor_pointer/active");
    assert.ok(gTrigEn.styles.role?.[0] === "button" && gTrigEn.styles.cursor_pointer && gTrigEn.styles.active,
      "U5: enabled SplitTrigger needs role/cursor_pointer/active");

    const gIconDis = gUi.IconButton({ id: "gib", icon: "refresh", label: "Refresh", disabled: true, onClick() {} });
    assert.equal(gIconDis.styles.opacity?.[0], 0.38, "U5: disabled echo-git IconButton must use opacity(0.38)");
    assert.equal(gIconDis.styles.role?.[0], "button");
    assert.equal(gIconDis.handlers.on_click, undefined);
    const gIconEn = gUi.IconButton({ id: "gib2", icon: "refresh", label: "Refresh", disabled: false, onClick() {} });
    assert.ok(gIconEn.styles.role?.[0] === "button" && gIconEn.styles.cursor_pointer && gIconEn.styles.active,
      "U5: enabled echo-git IconButton needs role/cursor_pointer/active");

    const gTextDis = gUi.TextButton({ id: "gtb", label: "Expand", disabled: true, onClick() {} });
    assert.equal(gTextDis.styles.opacity?.[0], 0.38, "U5: disabled echo-git TextButton must use opacity(0.38)");
    assert.equal(gTextDis.styles.role?.[0], "button");
    assert.equal(gTextDis.handlers.on_click, undefined);
    const gTextEn = gUi.TextButton({ id: "gtb2", label: "Expand", disabled: false, onClick() {} });
    assert.ok(gTextEn.styles.role?.[0] === "button" && gTextEn.styles.cursor_pointer && gTextEn.styles.active,
      "U5: enabled echo-git TextButton needs role/cursor_pointer/active");
    git.close();

    // echo-menu, echo-agents, #ag-sort, #space-new cursor_pointer()
    const menu = await env.mount("echo-menu", { overlay: "ov-m", tab: "global" });
    assert.ok(find(await menu.pumpLayout(), "mi-0").styles.cursor_pointer, "U5: echo-menu items must have .cursor_pointer()");
    menu.close();

    const agMenu = await env.mount("echo-agents", {
      overlay: "ov-ag",
      options: [{ id: "priority", label: "Priority" }, { id: "grouped", label: "Grouped" }],
    });
    const agCard = await agMenu.pumpLayout();
    const agRow = find(agCard, "sort-priority");
    assert.ok(agRow, "U5: echo-agents menu item must render");
    assert.ok(agRow.styles.cursor_pointer, "U5: echo-agents menu items must have .cursor_pointer()");
    assert.deepEqual([agCard.styles.rounded, agCard.styles.p, agRow.styles.rounded], [[20], [5], [15]]);
    agMenu.close();

    const sp = await env.mount("echo-spaces", {});
    const spTree = await sp.pumpLayout();
    assert.ok(find(spTree, "sidebar-filter-all").styles.cursor_pointer, "U5: #sidebar-filter-all must have .cursor_pointer()");
    assert.ok(find(spTree, "sidebar-filter-working").styles.cursor_pointer, "U5: #sidebar-filter-working must have .cursor_pointer()");
    assert.ok(find(spTree, "machine-add-").styles.cursor_pointer, "U5: #machine-add- must have .cursor_pointer()");
    sp.close();
  });
});

// ── U6: Visual & UX Parity (U6a–U6g) ─────────────────────────────────────────
describe("Tier 1 Polish: U6a–U6g Cross-Mod Polish & Parity", () => {
  it("U6a: echo-pane eliminates split-pane hover layout shift, crossfades status, and includes shortcut tooltips", async () => {
    const env = createHostEnv({
      panes: [
        { pane: "p1", tab: "tab-1", focused: true, terminal: "t1", status: "working" },
        { pane: "p2", tab: "tab-1", focused: false, terminal: "t2", status: "idle" },
      ],
    });
    const pane2 = await env.mount("echo-pane", { pane: "p2" });
    const unhovered = await pane2.pumpLayout();
    // Unhovered inactive split pane: reserves the natural width of #ph-actions-p2 without mounting #ph-x-p2
    const actionsRest = find(unhovered, "ph-actions-p2");
    assert.ok(actionsRest, "U6a: #ph-actions-p2 must render");
    assert.equal(actionsRest.styles.w, undefined);
    assert.equal(find(unhovered, "ph-id-p2"), null);
    assert.equal(actionsRest.styles.h?.[0], 24, "U6a: #ph-actions-p2 must reserve fixed 24px height when unhovered");
    assert.equal(find(unhovered, "ph-x-p2"), null,
      "U6a: unhovered inactive split-pane controls must not mount #ph-x-p2");

    // Hovering pane header reveals controls inside Crossfade with shortcut tooltips and zero width shift
    find(unhovered, "pane-head-p2").handlers.on_hover(true, pane2.cx);
    const hovered = await pane2.pumpLayout();
    const actionsHovered = find(hovered, "ph-actions-p2");
    assert.equal(actionsHovered.styles.w, undefined);
    assert.ok(find(hovered, "ph-id-p2"));
    assert.equal(actionsHovered.styles.h?.[0], 24, "U6a: #ph-actions-p2 height must remain 24px when hovered");
    assert.ok(find(hovered, "ph-x-p2"), "U6a: hovering inactive split-pane header must reveal #ph-x-p2");
    assert.ok(
      findAll(actionsHovered, n => (n.elementId ?? "").endsWith("-live") && Boolean(find(n, "ph-x-p2")) && n.transitions?.opacity).length > 0,
      "U6a: hovering inactive split-pane header must reveal #ph-x-p2 inside Crossfade",
    );
    const splitRight = find(hovered, "ph-r-p2");
    assert.ok(splitRight?.styles.tooltip?.[0]?.includes("⌘") || findAll(splitRight, n => n.styles.tooltip?.[0]?.includes("⌘")).length > 0,
      "U6a: pane header actions must include shortcut tooltips");

    // Status change triggers Crossfade
    env.panes[1].status = "working";
    pane2.render();
    const stTree = await pane2.pumpLayout();
    assert.ok(
      findAll(stTree, n => (n.elementId ?? "").endsWith("-live") && n.transitions?.opacity?.duration > 0).length > 0,
      "U6a: pane header status change must animate via Crossfade",
    );
    pane2.close();
  });

  it("U6b: echo-files floating viewer toolbar uses concentric r=17 glass capsule", async () => {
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
    const capsule = findAll(tree, n => typeof n.elementId === "string" && n.elementId === "viewer-actions-capsule" && n.styles.rounded?.[0] === 17)[0];
    assert.ok(capsule, "U6b: floating viewer toolbar must use concentric r=17 glass capsule");
    inst.close();
  });

  it("U6c: echo-files and echo-git standardize 30px inspector headers and 24px action buttons", async () => {
    const env = createHostEnv({
      inspectorOpen: true,
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        if (bin === "python3") throw Object.assign(new Error("cannot start python3"), { code: "ENOENT" });
        return undefined;
      },
    });
    const files = await env.mount("echo-files", { bordered: false, glassInspector: true });
    await flushMicrotasks(6);
    const fTree = await files.pumpLayout();
    assert.equal(find(fTree, "files-header").styles.h?.[0], 30);
    assert.equal(find(fTree, "files-hidden").styles.size?.[0], 24);
    files.close();

    const git = await env.mount("echo-git", { bordered: false, glassInspector: true });
    await flushMicrotasks(6);
    const gTree = await git.pumpLayout();
    const gBtns = findAll(gTree, n => n.styles.role?.[0] === "button" && (n.styles.h?.[0] === 24 || n.styles.size?.[0] === 24));
    assert.ok(gBtns.length > 0, "U6c: echo-git tabbed inspector header buttons must match 24px sizing");
    assert.equal(find(gTree, "sc-header").styles.h?.[0], 30, "U6c: #sc-header must be 30px");
    git.close();
  });

  it("U6d: Spotlight and the New Tab menu render opaque neutral and tinted cards", async () => {
    for (const themeName of ["echo-dark", "echo-light", "echo-ember", "echo-dune"]) {
      const env = createHostEnv({ themeName, colors: loadThemeJson(themeName).colors });
      for (const mod of ["echo-picker", "echo-new-menu"]) {
        const instance = await env.mount(mod, { overlay: "ov-scrim", agents: [] });
        const tree = await instance.pumpLayout();
        const card = mod.endsWith("-picker") ? find(tree, "picker-card") : tree;
        assert.deepEqual(card.styles.bg, [env.colors.popover]);
        assert.ok(find(card, "hig-inner-bevel"));
        assert.ok(!card.childrenList.some(n => n.styles.inset?.[0] === 1 && n.styles.bg), "no backing hides the dome");
        instance.close();
      }
    }
  });

  it("U6e: viewer, tree, notebook-preview, and diff use palette() so inactive window desaturates muted/selected", async () => {
    // 1) viewer.js (#viewer-bar detail uses t.dim -> shifts under inactive window via palette().dim)
    const env = createHostEnv({
      inspectorOpen: true,
      window: { platform: "macos", active: true },
      panes: [{ pane: "p1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: null, cwd: "/repo" },
      texts: {
        "/repo/sub/a.txt": "line 1",
        "/repo/nb.ipynb": JSON.stringify({
          nbformat: 4, nbformat_minor: 5, metadata: {},
          cells: [{ cell_type: "markdown", source: ["# Hi"], metadata: {} }],
        }),
      },
      exec: async (bin, args) => {
        if (bin === "sh" && args[2] === "files") return ok("/repo\0f\0a.js\0");
        if (bin === "python3") throw Object.assign(new Error("cannot start python3"), { code: "ENOENT" });
        return undefined;
      },
      routes: [
        { prefix: ["rev-parse", "--show-toplevel"], handler: async () => ok("/repo\n") },
        { prefix: ["rev-parse", "--verify"], handler: async () => ok(`${"a".repeat(40)}\n`) },
        { prefix: ["rev-parse", "--abbrev-ref"], handler: async () => ok("main\n") },
        { prefix: ["status"], handler: async () => ok(" M a.js\0") },
        { prefix: ["diff"], handler: async (_bin, args) => args.includes("--numstat")
          ? ok(args.includes("--cached") ? "" : "1\t1\ta.js\0")
          : ok("@@ -1,1 +1,1 @@\n-old\n+new\n") },
        { prefix: ["--literal-pathspecs", "diff"], handler: async () => ok("@@ -1,1 +1,1 @@\n-old\n+new\n") },
      ],
    });
    const viewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1",
      file: { path: "/repo/sub/a.txt", name: "a.txt", relative: "sub/a.txt", root: "/repo" },
    });
    const { palette: filesPalette } = await viewer.evaluateFile("hig-ui.js");
    await flushMicrotasks(6);
    const nativeFrame = await viewer.pumpLayout();
    assert.equal(find(nativeFrame, "viewer-bar"), null);
    assert.ok(find(nativeFrame, "viewer-actions-capsule"));
    // Exercise the viewer's own palette-backed title bar in layouts that omit a lone header.
    const paneFrame = findLayoutNode(env.layout, "main").content.pane;
    paneFrame.lone = false;
    const activeVTree = await viewer.pumpLayout();
    const detailActive = findAll(find(activeVTree, "viewer-bar"), n => strings(n) === "sub" && n.styles.text_color)[0];
    assert.equal(detailActive?.styles?.text_color?.[0], env.colors.dim);

    env.windowState.active = false;
    const inactiveVTree = await viewer.pumpLayout();
    const detailInactive = findAll(find(inactiveVTree, "viewer-bar"), n => strings(n) === "sub" && n.styles.text_color)[0];
    assert.notEqual(detailInactive?.styles?.text_color?.[0], env.colors.dim,
      "U6e: viewer.js must use palette() so inactive window desaturates t.dim");
    assert.equal(detailInactive?.styles?.text_color?.[0], filesPalette().dim);
    paneFrame.lone = true;
    viewer.close();

    // 2) tree.js (composerView relative path uses t.dim -> shifts under inactive window)
    env.windowState.active = true;
    const sidebar = await env.mount("echo-files", { bordered: false, glassInspector: true });
    await flushMicrotasks(6);
    sidebar.view.composer = { target: { relative: "a.js", path: "/repo/a.js" }, address: "term-1", sending: false };
    const activeSTree = await sidebar.pumpLayout();
    const relActive = findAll(find(activeSTree, "files-composer"), n => strings(n) === "a.js" && n.styles.text_color)[0];
    assert.equal(relActive?.styles?.text_color?.[0], env.colors.dim);

    env.windowState.active = false;
    const inactiveSTree = await sidebar.pumpLayout();
    const relInactive = findAll(find(inactiveSTree, "files-composer"), n => strings(n) === "a.js" && n.styles.text_color)[0];
    assert.notEqual(relInactive?.styles?.text_color?.[0], env.colors.dim,
      "U6e: tree.js composerView must use palette() so inactive window desaturates t.dim");
    assert.equal(relInactive?.styles?.text_color?.[0], filesPalette().dim);
    sidebar.close();

    // 3) notebook-preview.js (caption uses t.dim -> shifts under inactive window)
    env.windowState.active = true;
    const nbViewer = await env.mount("echo-files", {
      mode: "viewer", viewer: "v-nb", space: "space-1",
      file: { path: "/repo/nb.ipynb", name: "nb.ipynb", relative: "nb.ipynb", root: "/repo" },
    });
    await flushMicrotasks(8);
    const activeNbTree = await nbViewer.pumpLayout();
    const capActive = findAll(find(activeNbTree, "notebook-preview"), n => strings(n).includes("Read only") && n.styles.text_color)[0];
    assert.equal(capActive?.styles?.text_color?.[0], env.colors.dim);

    env.windowState.active = false;
    const inactiveNbTree = await nbViewer.pumpLayout();
    const capInactive = findAll(find(inactiveNbTree, "notebook-preview"), n => strings(n).includes("Read only") && n.styles.text_color)[0];
    assert.notEqual(capInactive?.styles?.text_color?.[0], env.colors.dim,
      "U6e: notebook-preview.js must use palette() so inactive window desaturates t.dim");
    assert.equal(capInactive?.styles?.text_color?.[0], filesPalette().dim);
    nbViewer.close();

    // 4) diff.js (hunk header uses t.accent -> t.muted when window inactive)
    env.windowState.active = true;
    const diffMod = await env.mount("echo-git", {
      mode: "diff",
      space: "space-1",
      source: { cwd: "/repo", on: null },
      selection: { context: JSON.stringify({ cwd: "/repo", on: null }), root: "/repo", path: "a.js", scope: "unstaged" },
    });
    await flushMicrotasks(10);
    const activeDTree = await diffMod.pumpLayout();
    const hunkActive = findAll(activeDTree, n => n.childrenList.includes("@@ -1,1 +1,1 @@") && n.styles.text_color)[0];
    assert.equal(hunkActive?.styles?.text_color?.[0], env.colors.accent);

    env.windowState.active = false;
    const inactiveDTree = await diffMod.pumpLayout();
    const hunkInactive = findAll(inactiveDTree, n => n.childrenList.includes("@@ -1,1 +1,1 @@") && n.styles.text_color)[0];
    assert.equal(hunkInactive?.styles?.text_color?.[0], env.colors.muted,
      "U6e: diff.js must use palette() so inactive window maps t.accent -> t.muted");
    diffMod.close();
  });

  it("U6f & U6g: echo-picker HC NeedsYou/Done pills & markdown code cards meet AA; echo-files supports cmd-g/cmd-shift-g; echo-git/dialog.js has focusHalo & hover", async () => {
    const themes = loadAllThemes();
    for (const hcName of ["echo-contrast-light", "echo-contrast-dark"]) {
      const hc = themes[hcName];
      const env = createHostEnv({
        themeName: hcName,
        spaces: [{
          id: "space-1",
          active: true,
          name: "W",
          tabs: [
            { id: "tab-1", active: true, name: "T1", status: "blocked" },
            { id: "tab-2", active: false, name: "T2", status: "done" },
          ],
        }],
      });
      const pk = await env.mount("echo-picker", { overlay: "ov-pk" });
      const pkTree = await pk.pumpLayout();
      const nyPill = findAll(pkTree, n => strings(n) === "Needs You" && n.styles.bg)[0];
      assert.ok(nyPill, `U6f: Needs You pill must render in ${hcName}`);
      const nyRatio = contrastRatio(nyPill.styles.text_color[0], nyPill.styles.bg[0], hc.colors.popover);
      assert.ok(nyRatio >= 4.5, `U6f (${hcName}): HC Needs You pill contrast ${nyRatio.toFixed(2)} must be >= 4.5:1`);

      const donePill = findAll(pkTree, n => strings(n) === "Done" && n.styles.bg)[0];
      assert.ok(donePill, `U6f: Done pill must render in ${hcName}`);
      const doneRatio = contrastRatio(donePill.styles.text_color[0], donePill.styles.bg[0], hc.colors.popover);
      assert.ok(doneRatio >= 4.5, `U6f (${hcName}): HC Done pill contrast ${doneRatio.toFixed(2)} must be >= 4.5:1`);
      pk.close();
    }

    // U6f: HC markdown code cards derive from theme tokens & meet >=4.5:1 comment contrast
    const envMd = createHostEnv({
      themeName: "echo-contrast-dark",
      panes: [{ pane: "pane-1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: null, cwd: "/repo" },
      texts: { "/repo/code.md": "```js\n// comment\nconst x = 1;\n```" },
    });
    const mdViewer = await envMd.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1",
      file: { path: "/repo/code.md", name: "code.md", relative: "code.md", root: "/repo" },
    });
    await flushMicrotasks(8);
    let mdTree = await mdViewer.pumpLayout();
    let card = find(mdTree, "viewer-code-v1-0");
    assert.ok(card, "U6f: markdown code card #viewer-code-v1-0 must render");
    assert.ok(find(card, "viewer-code-v1-0-md"), "U6f: markdown code card defaults to selectable native Markdown");
    assert.equal(card.styles.bg?.[0] === "#1c1f26" || card.styles.bg?.[0] === "#f6f7f9", false,
      "U6f: markdown code card must derive bg from theme tokens rather than hardcoded hex");
    // Toggle into Syntax mode to verify lexed comment contrast in High Contrast
    find(card, "viewer-code-v1-0-select").handlers.on_click({}, mdViewer.cx);
    mdTree = await mdViewer.pumpLayout();
    card = find(mdTree, "viewer-code-v1-0");
    const commentNode = findAll(card, n => strings(n).includes("// comment") && n.styles.text_color)[0];
    assert.ok(commentNode, "comment fragment must render inside code card in Syntax mode");
    const commentRatio = contrastRatio(commentNode.styles.text_color[0], card.styles.bg[0], envMd.colors.surface);
    assert.ok(commentRatio >= 4.5, `U6f: HC code card comment contrast ${commentRatio.toFixed(2)} must be >= 4.5:1`);
    mdViewer.close();

    // U6g: echo-files cmd-g / cmd-shift-g
    const envF = createHostEnv({
      panes: [{ pane: "pane-1", tab: "tab-1", mod: "echo-files", terminal: null }],
      focused: { space: "space-1", tab: "tab-1", pane: "pane-1", terminal: null, cwd: "/repo" },
      texts: { "/repo/a.txt": "foo bar foo baz foo" },
    });
    const v = await envF.mount("echo-files", {
      mode: "viewer", viewer: "v1", space: "space-1", file: { path: "/repo/a.txt", name: "a.txt", relative: "a.txt" },
    });
    await flushMicrotasks(8);
    await v.dispatch("find");
    await v.pumpLayout();
    assert.ok(v.view.find?.input, "FileFind must open on find command");
    v.view.find.input.set_value("foo");
    v.view.find.input.emit("change", {}, v.cx);
    const before = v.view.find.index;
    const findEl = find(v.render(), "viewer-find-v1");
    const keyTarget = findAll(v.render(), n => typeof n.handlers?.on_key_down === "function" && find(n, "viewer-find-v1"))[0] ?? findEl;
    keyTarget.handlers?.on_key_down?.({ keystroke: "cmd-g" }, v.cx);
    assert.equal(v.view.find.index, before + 1, "U6g: cmd-g must advance Find Next");
    keyTarget.handlers?.on_key_down?.({ keystroke: "cmd-shift-g" }, v.cx);
    assert.equal(v.view.find.index, before, "U6g: cmd-shift-g must step Find Previous");
    v.close();

    // U6g: echo-git/dialog.js focusHalo, hover, active & keyboard Space/Enter parity
    const envD = createHostEnv();
    const dlg = await envD.mount("echo-git", {
      role: "dialog",
      overlay: "ov-d",
      action: { type: "reset", hash: "a".repeat(40), short: "aaaaaaaa" },
      ctx: { root: "/repo", current: "main" },
    });
    const dlgTree = await dlg.pumpLayout();
    for (const btnId of ["gd-cancel", "gd-ok"]) {
      const btn = find(dlgTree, btnId);
      assert.ok(btn, `U6g: #${btnId} must render`);
      assert.equal(btn.styles.border?.[0], 2, `U6g: #${btnId} must use focusHalo`);
      assert.equal(btn.styles.tab_stop?.[0], true, `U6g: #${btnId} must have tab_stop(true)`);
      assert.ok(btn.styles.focus && btn.styles.hover && btn.styles.active,
        `U6g: #${btnId} must have focus, hover, and active feedback`);
    }
    const choiceSoft = find(dlgTree, "gd-choice-soft");
    assert.ok(choiceSoft, "U6g: #gd-choice-soft must render");
    assert.equal(choiceSoft.styles.border?.[0], 2, "U6g: #gd-choice-soft must use focusHalo");
    assert.equal(choiceSoft.styles.tab_stop?.[0], true, "U6g: #gd-choice-soft must have tab_stop(true)");
    assert.ok(choiceSoft.styles.focus && choiceSoft.styles.hover, "U6g: #gd-choice-soft must have focus + hover");
    assert.equal(typeof choiceSoft.handlers?.on_key_down, "function",
      "U6g: #gd-choice-soft must support Space/Enter keyboard selection");
    find(dlgTree, "gd-choice-hard").handlers.on_key_down({ keystroke: "space" }, dlg.cx);
    const hard = dlg.render(), reset = find(hard, "gd-ok");
    assert.ok(strings(hard).includes("Select Reset to confirm. Esc or ⌘. cancels."));
    assert.deepEqual(reset.styles.tab_index, [0]);
    assert.deepEqual(find(hard, "gd-cancel").styles.tab_index, [1]);
    assert.ok(contrastRatio(reset.styles.text_color[0], reset.styles.bg[0]) >= 4.5);
    hard.handlers.on_key_down({ keystroke: "enter" }, dlg.cx);
    assert.equal(dlg.view.part.busy, undefined);
    dlg.close();
  });
});

// ── P1–P3: Manifests, Layout JSON/SVG, RECIPE, Parity, Icons, Themes ─────────
describe("Tier 1 Packages: P1–P3 Contracts, Parity, Icons & WCAG Themes", () => {
  it("P1: All 11 mod.json manifests have Echo titles, place: 'none', and valid palette declarations", () => {
    for (const mod of WORKSPACE_MODS) {
      const mj = JSON.parse(fs.readFileSync(path.join(MODS_DIR, mod, "mod.json"), "utf8"));
      assert.equal(mj.place, "none", `${mod}/mod.json place must be 'none'`);
      assert.ok(mj.title?.startsWith("Echo "), `P1: ${mod}/mod.json title '${mj.title}' must start with 'Echo '`);
      if (mj.overlay) assert.equal(mj.overlay.frame, "none", `${mod}/mod.json overlay.frame must be 'none'`);
      if (mj.palette) {
        assert.ok(Array.isArray(mj.palette));
        for (const entry of mj.palette) {
          assert.equal(typeof entry.title, "string");
          assert.ok(entry.title.trim().length > 0);
          assert.equal(typeof entry.command, "string");
          assert.ok(entry.command.trim().length > 0);
        }
      }
    }
    const filesMod = JSON.parse(fs.readFileSync(path.join(MODS_DIR, "echo-files", "mod.json"), "utf8"));
    assert.ok(filesMod.palette?.some(p => p.command === "echo-files.refresh"),
      "P1: echo-files mod.json must declare refresh in palette");
    const gitMod = JSON.parse(fs.readFileSync(path.join(MODS_DIR, "echo-git", "mod.json"), "utf8"));
    for (const sub of ["refresh", "commit", "flat", "tree", "inline", "split"]) {
      assert.ok(gitMod.palette?.some(p => p.command === `echo-git.${sub}`),
        `P1: echo-git mod.json must declare ${sub} in palette`);
    }
    const chromeMod = JSON.parse(fs.readFileSync(path.join(MODS_DIR, "echo-chrome", "mod.json"), "utf8"));
    assert.ok(chromeMod.palette?.some(p => p.command === "echo-chrome.toggle-inspector"),
      "P1: echo-chrome mod.json must declare toggle-inspector in palette");
  });

  it("P2: layouts/echo.json cleans terminal_line_height=1.08, frames lone panes, uses local inspectorIcon, and SVG is valid", () => {
    const layout = loadLayoutJson();
    assert.equal(layout.terminal_line_height, 1.08, "P2: terminal_line_height must be exactly 1.08");
    const shell = layout.children.find(c => c.id === "shell");
    const main = shell.children[1].children[1].children[0].children[1];
    assert.equal(main.content.pane.lone, true);
    assert.equal(main.content.pane.focus_lone, false);
    const filesBlock = shell.children[1].children[1].children[1].children[1].children[0];
    assert.equal(filesBlock.content.props.inspectorIcon, "mods/echo-files/icons/file.svg",
      "P1: layout files inspectorIcon must point to local echo-files icon");

    const svgText = fs.readFileSync(path.join(LAYOUTS_DIR, "echo.svg"), "utf8");
    assert.ok(svgText.includes('viewBox="0 0 720 450"'));
    assert.ok(svgText.includes("<title>") && svgText.includes("<desc>"));
    assert.equal(svgText.includes("translate(665.5 22) scale(-1 1)"), false,
      "P2: stale mirrored inspector icon transform in SVG preview must be updated");
  });

  it("P1: RECIPE.md documents Toggle inspector / cmd-alt-i, all 11 hig-ui.js copies match, and zero stock icons remain", () => {
    const recipe = fs.readFileSync(path.join(PKG_ROOT, "RECIPE.md"), "utf8");
    assert.ok(recipe.includes("cmd-alt-i") || recipe.includes("Toggle inspector"),
      "P1: RECIPE.md must document Toggle inspector / cmd-alt-i");

    const higHashes = WORKSPACE_MODS.map(m => sha256(path.join(MODS_DIR, m, "hig-ui.js")));
    assert.equal(new Set(higHashes).size, 1, "All 11 hig-ui.js copies must be byte-for-byte identical");

    assert.equal(
      sha256(path.join(MODS_DIR, "echo-files", "empty-state.js")),
      sha256(path.join(MODS_DIR, "echo-git", "empty-state.js")),
      "Both empty-state.js copies must be byte-for-byte identical",
    );
    assert.equal(
      sha256(path.join(MODS_DIR, "echo-files", "material.js")),
      sha256(path.join(MODS_DIR, "echo-git", "material.js")),
      "Both material.js copies must be byte-for-byte identical",
    );
    assert.equal(
      sha256(path.join(MODS_DIR, "echo-files", "syntax.js")),
      sha256(path.join(MODS_DIR, "echo-git", "changes", "syntax.js")),
      "Both pinned syntax.js copies must remain byte-for-byte identical",
    );
    const fileIconHashes = [
      path.join(MODS_DIR, "echo-icons", "file-icons.js"),
      path.join(MODS_DIR, "echo-files", "files", "file-icons.js"),
      path.join(MODS_DIR, "echo-git", "changes", "file-icons.js"),
    ].map(sha256);
    assert.equal(new Set(fileIconHashes).size, 1, "All 3 file-icons.js copies must be byte-for-byte identical");
    assert.equal(fs.existsSync(path.join(MODS_DIR, "better-icons")), false,
      "P1: bundled third-party better-icons mod must not ship alongside echo-icons");

    const filesToScan = [
      ...walkFiles(MODS_DIR, [".js", ".json"]),
      path.join(LAYOUTS_DIR, "echo.json"),
    ];
    for (const file of filesToScan) {
      const content = fs.readFileSync(file, "utf8");
      for (const forbidden of [
        "mods/files/file.svg",
        "mods/files/folder.svg",
        "mods/pane/close.svg",
        "mods/better-icons",
        "mods/workspace-chrome/",
        "mods/changes/",
        "mods/echo-browser/globe.svg",
      ]) {
        assert.equal(content.includes(forbidden), false, `P1: ${file} must not reference external/stock icon ${forbidden}`);
      }
      for (const m of content.matchAll(/mods\/(echo-[a-z-]+)\/([a-z0-9_./-]+\.svg)/gi)) {
        const asset = path.join(MODS_DIR, m[1], m[2]);
        assert.ok(fs.existsSync(asset), `P1: referenced local SVG must exist on disk: ${m[0]}`);
      }
    }
  });

  it("P3: Themes meet WCAG AAA ANSI (>=7:1) in contrast themes and AA accent/dangerForeground (>=4.5:1) across all 4 themes", async () => {
    const themes = loadAllThemes();
    // Dark accent AA
    const dark = themes["echo-dark"];
    assert.ok(contrastRatio(dark.colors.accent_foreground, dark.colors.accent) >= 4.5,
      `P3: dark.json accent_foreground/accent contrast must be >= 4.5:1`);

    // Contrast themes ANSI AAA (>=7:1)
    for (const hcName of ["echo-contrast-dark", "echo-contrast-light"]) {
      const t = themes[hcName];
      const bg = t.background;
      const isLightHc = hcName.includes("light");
      for (let i = 0; i < 16; i++) {
        // In light HC, index 15 is background white; in dark HC, index 0 is background dark
        if ((isLightHc && i === 15) || (!isLightHc && i === 0)) continue;
        const ratio = contrastRatio(t.ansi[i], bg);
        assert.ok(ratio >= 7.0, `P3: ${hcName} ansi[${i}] (${t.ansi[i]}) vs ${bg} is ${ratio.toFixed(2)}, must be >= 7.0:1`);
      }
    }

    // hig-ui.js glassMaterial dangerForeground, light solid chrome hierarchy, spaceLens, shortcut()
    for (const name of THEME_NAMES) {
      for (const solid of [false, true]) {
        for (const contrast of [false, true]) {
          const { env, higUi } = await mountHigUi(name, {
            sharedInit: { "echo.system": { reduceTransparency: solid, increaseContrast: contrast } },
          });
          const m = higUi.glassMaterial(env.colors);
          assert.ok(contrastRatio(m.dangerForeground, m.dangerFill) >= 4.5,
            `P3: glassMaterial dangerForeground contrast must be >= 4.5:1 in ${name} (solid=${solid}, contrast=${contrast})`);
        }
      }
    }

    const { env: lightSolidEnv, higUi: lightHigUi } = await mountHigUi("echo-light", {
      sharedInit: { "echo.system": { reduceTransparency: true } },
    });
    const lm = lightHigUi.glassMaterial(lightSolidEnv.colors);
    assert.notEqual(lm.fill.toLowerCase(), "#ffffff",
      "P3: light solid chrome fill must stay visually distinct from opaque #ffffff surface");
    assert.equal(lightHigUi.shortcut("cmd-space"), "⌘Space", "P3: shortcut() must format space");
    assert.equal(lightHigUi.shortcut("cmd-delete"), "⌘⌦", "P3: shortcut() must format delete");
  });
});
