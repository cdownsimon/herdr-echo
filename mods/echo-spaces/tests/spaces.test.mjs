import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const attached = new WeakSet();

function element() {
  const data = { childrenList: [], styles: {}, springs: {}, transitions: {}, handlers: {} };
  const attach = child => {
    if (child && typeof child === "object") {
      if (attached.has(child)) throw new Error("element was already added to a parent");
      attached.add(child);
    }
    data.childrenList.push(child);
  };
  const node = new Proxy(data, {
    get(state, method) {
      if (method === "children") return items => { items.forEach(attach); return node; };
      if (method in state) return state[method];
      if (typeof method !== "string") return undefined;
      return (...args) => {
        if (method === "id") state.id = args[0];
        else if (method === "child") attach(args[0]);
        else if (method === "when") { if (args[0]) args[1](node); }
        else if (method.startsWith("on_")) state.handlers[args.length > 1 ? `${method}:${args[0]}` : method] = args.at(-1);
        else {
          state.styles[method] = args;
          if (method === "spring") state.springs[args[0]] = args[1];
          if (method === "transition") state.transitions[args[0]] = args[1];
        }
        return node;
      };
    },
  });
  return node;
}

function strings(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return "";
  return (node.childrenList ?? []).map(strings).join(" ");
}

function descendants(node, out = []) {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.childrenList ?? []) descendants(child, out);
  return out;
}

function find(node, id) {
  if (typeof node !== "object" || !node) return;
  if (node.id === id) return node;
  for (const child of node.childrenList) {
    const found = find(child, id);
    if (found) return found;
  }
}

async function fixture({ dark = true, active = true, checking = true, host = {}, clock = Date, storage = new Map(), tokens = {} } = {}) {
  const main = { id: "main", name: "Main", folder: "/initial", active: true, tabs: [{ id: "terminal" }] };
  const worktree = { id: "linked", name: "Linked", folder: "/linked", tabs: [] };
  const other = { id: "other", name: "Other", folder: "/plain", tabs: [] };
  const spaces = [main, worktree, other];
  let spaceReads = 0;
  const panes = [{ tab: "terminal", cwd: "/current" }];
  const overlays = [], scrolled = [], settings = new Map(), writes = [], runs = [];
  const agentList = [], terminalList = [], afters = [], focusHandles = [], scrollHandles = [];
  let machineList = [];
  let renderDepth = 0, gradientCalls = 0;
  const t = Object.fromEntries(
    "surface background raised hover selected chrome popover muted dim foreground border accent canvas working blocked done idle ansi1 ansi2 ansi3 ansi4 ansi5 ansi6"
      .split(" ").map(key => [key, "#" + key]),
  );
  Object.assign(t, tokens);
  const stubs = {
    "gpui-kit": {
      View: class {},
      div: element,
      svg: icon => Object.assign(element(), { icon, nodeType: "svg" }),
      image: icon => Object.assign(element(), { icon, nodeType: "image" }),
      Background: { linear_gradient: (...stops) => { gradientCalls++; return stops; } },
      PathBuilder: { fill: element, stroke: element },
    },
    "gpui-base": {
      InputState: { new: () => ({
        text: "", value() { return this.text; }, set_value(text) { this.text = text; },
        on(event, fn) { this[event + "Handler"] = fn; },
        focus() { this.focused = true; }, release() { this.released = true; },
      }) },
      Input: { new: element },
      h_flex: element,
      v_flex: element,
      Scrollbar: { vertical: element },
      ScrollHandle: {
        new: () => {
          if (renderDepth > 0) throw new Error("ScrollHandle.new() cannot run during render");
          const handle = {
            released: false,
            scroll_to_item: index => scrolled.push(index),
            offset: () => ({ x: 0, y: 0 }),
            release() { this.released = true; },
          };
          scrollHandles.push(handle);
          return handle;
        },
      },
    },
    herdr: {
      agents: () => agentList,
      focused: () => null,
      terminals: () => terminalList,
      spaces: () => { spaceReads++; return spaces; },
      panes: () => panes,
      checking: () => checking,
      props: () => null,
      machines: () => [],
      appHome() {},
      nextCommand() {},
      readTextFile() {},
      run: (name, args) => runs.push([name, args]),
      exec() {},
      hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: machineList }) }),
      watchFolder() {},
      setAgentOrder() {},
      openOverlay: spec => { overlays.push(JSON.parse(JSON.stringify(spec))); return `overlay-${overlays.length}`; },
      shared: key => settings.get(key),
      setShared: (key, value) => { settings.set(key, value); writes.push(key); },
      settings: () => ({ dark, zoom: 1 }),
      theme: () => t,
      window: () => ({ active }),
      layout: () => ({}),
      ...host,
    },
  };
  const context = vm.createContext({
    Date: clock,
    window: { paint_path: (path, gradient) => Object.assign(element(), { path, gradient }) },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });
  const modules = new Map(Object.entries(stubs).map(([key, exports]) => [
    key, new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context }),
  ]));
  for (const file of ["main.js", "agents-list.js", "smooth-reveal.js", "hig-ui.js"]) {
    modules.set(`./${file}`, new vm.SourceTextModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), { context }));
  }
  const entry = modules.get("./main.js");
  await entry.link(name => modules.get(name));
  await entry.evaluate();
  const cx = {
    spawn: fn => fn(cx),
    notify() {},
    stop_propagation() {},
    focus_handle: () => {
      if (renderDepth > 0) throw new Error("cx.focus_handle() cannot run during render");
      const handle = {
        focused: false,
        released: false,
        focus() { this.focused = true; },
        is_focused() { return this.focused; },
        release() { this.released = true; },
      };
      focusHandles.push(handle);
      return handle;
    },
    timer: {
      after(ms, cb, options) {
        const timer = { ms, cb, options, cancelled: false, cancel() { this.cancelled = true; } };
        afters.push(timer);
        return timer;
      },
      every(ms, cb) { return { ms, cb, cancel() {} }; },
    },
  };
  const view = new entry.namespace.default();
  view.init(undefined, cx);
  const withRenderPhase = fn => (...args) => {
    renderDepth++;
    try { return fn(...args); } finally { renderDepth--; }
  };
  view.render = withRenderPhase(view.render.bind(view));
  view.renderSpaces = withRenderPhase(view.renderSpaces.bind(view));
  const key = folder => JSON.stringify([null, folder]);
  view.git[key("/current")] = { repo: "repo", branch: "main", name: "Repo" };
  view.git[key("/linked")] = { repo: "repo", linked: true, branch: "feature", name: "Repo" };
  view.git[key("/plain")] = null;
  return {
    main, worktree, other, spaces, panes, key, view, scrolled, overlays, cx, settings, writes, agentList, terminalList, runs,
    afters, focusHandles, scrollHandles, hig: modules.get("./hig-ui.js").namespace,
    agentsModule: modules.get("./agents-list.js").namespace,
    spaceReads: () => spaceReads, gradientCalls: () => gradientCalls, t,
    revealOffset: modules.get("./smooth-reveal.js").namespace.revealOffset,
    focusedAgent: modules.get("./smooth-reveal.js").namespace.focusedAgent,
    parseMachineOs: entry.namespace.parseMachineOs,
    normalizeMachineOs: entry.namespace.normalizeMachineOs,
    setMachines: list => { machineList = list; },
    render: () => view.renderSpaces(t, spaces, panes, cx),
  };
}

// Unified geometry constants:
//   Machine row: h=28, slot=31 (top=0)
//   Space row:   h=31, slot=34 (top=31 for first Space)
//   Worktree:    h=28, slot=31, left=11 (top=65 for linked worktree)
//   Agent row:   h=28, slot=31, left=11
//   Subagent:    h=24, slot=27, left=21

test("Unified sidebar renders Machine -> Space -> Agents -> Subagents with same-level Machine/Space alignment and straight vertical guides", async () => {
  const ui = await fixture({
    checking: false,
    host: { focused: () => ({ terminal: "sub-1" }) },
  });
  ui.agentList.push(
    { address: "ag-1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", title: "Docking", seq: 1 },
    { address: "ag-2", space: "main", space_name: "Main", tab: "terminal", pane: "p2", status: "idle", title: "Sidebar", seq: 2 },
    { address: "ag-wt", space: "linked", space_name: "Linked", tab: "t-wt", pane: "p-wt", status: "done", title: "Worktree Runner", seq: 3 },
  );
  ui.terminalList.push(
    { address: "ag-1", state: "live", status: "working" },
    { address: "sub-1", parent: "ag-1", state: "live", status: "working", name: "fix-preview" },
    { address: "ag-2", state: "live", status: "idle" },
    { address: "ag-wt", state: "live", status: "done" },
  );
  ui.view.agentsList.syncFocus(ui.cx);
  const tree = ui.render();

  // Unified concentric grid ([OUTER_LEFT=8 .. W-OUTER_RIGHT=W-12]):
  //   Machine: pl(7) -> 18px icon at x=15, pr(9) -> 20px chevron center at W-31
  //   Space:   ml(3) + pl(4 - borderInset=2 => 2) -> 18px avatar at x=15, mr(3) + pr(6 - 2 => 4) -> 20px chevron center at W-31
  const mach = find(tree, "machine-");
  const mainRow = find(tree, "space-main");
  const agRow = find(tree, "ag-ag-1");
  const subRow = find(tree, "sub-sub-1");
  const wtRow = find(tree, "space-linked");
  const wtAgRow = find(tree, "ag-ag-wt");
  assert.ok(mach && mainRow && agRow && subRow && wtRow && wtAgRow);

  assert.deepEqual(mach.styles.pl, [7]);
  assert.deepEqual(mach.styles.pr, [9], "Machine 20px fold chevron centers at W-31");
  assert.deepEqual(mach.styles.gap, [8]);
  assert.deepEqual(find(mach, "machine-os-").styles.size, [18]);
  assert.deepEqual(mainRow.styles.ml, [3], "L1 Space pill sits GROUP_PAD=3 inside [8..W-12]");
  assert.deepEqual(mainRow.styles.mr, [3], "L1 Space pill mirrors GROUP_PAD=3 on trailing edge");
  assert.deepEqual(mainRow.styles.pl, [2], "border-compensated Space pl(4 - 2) aligns avatar at exact Machine x=15");
  assert.deepEqual(mainRow.styles.pr, [4], "border-compensated Space pr(6 - 2) aligns 20px chevron center at W-31");
  const spaceContent = mainRow.childrenList.at(-1);
  assert.deepEqual(spaceContent.styles.gap, [8]);
  assert.deepEqual(spaceContent.childrenList[0].styles.size, [18]);

  // L2 Agent and L2 Worktree share exact same pill left (14) & 5px icon padding (border-compensated pl=3, icon left = 27).
  assert.deepEqual(agRow.styles.ml, [14]);
  assert.deepEqual(agRow.styles.mr, [3]);
  assert.deepEqual(agRow.styles.pl, [3], "border-compensated L2 Agent pl(5 - 2) gives 5px padding inside rounded pill");
  assert.deepEqual(agRow.styles.pr, [6], "border-compensated L2 Agent pr(8 - 2) aligns 16px status center at W-31");
  assert.deepEqual(wtRow.styles.ml, [14]);
  assert.deepEqual(wtRow.styles.pl, [3], "border-compensated L2 Worktree pl(5 - 2) aligns with L2 Agent");
  // L3 Subagent and L3 Worktree Agent share exact same pill left (24) & 5px icon padding (icon left = 37).
  assert.deepEqual(subRow.styles.ml, [24]);
  assert.deepEqual(subRow.styles.pl, [3], "border-compensated L3 Subagent pl(5 - 2) gives 5px padding inside rounded pill");
  assert.deepEqual(wtAgRow.styles.ml, [24]);
  assert.deepEqual(wtAgRow.styles.pl, [3], "border-compensated L3 Worktree Agent pl(5 - 2) aligns with L3 Subagent");

  // Straight 1px vertical guides ONLY (zero horizontal elbow ticks):
  //   Guide #1 at OUTER_LEFT(8) + 7.5 = 15.5 (aligned under Space avatar)
  //   Guide #2 at OUTER_LEFT(8) + 19.5 = 27.5 (aligned under Agent ag-1 AND Worktree linked icon)
  const list = find(tree, "glass-spaces-list");
  const guides = list.childrenList.filter(el => typeof el?.id === "string" && el.id.startsWith("tree-guide-"));
  assert.ok(guides.length >= 3, "Guide #1 for Main + Guide #2 for ag-1 + Guide #2 for linked worktree");
  assert.ok(guides.every(g => g.styles.w?.[0] === 1 && g.styles.h?.[0] > 1), "every guide is strictly a straight 1px vertical line");
  assert.ok(guides.some(g => g.styles.left?.[0] === 15.5), "Guide #1 aligns at 8 + 7.5 = 15.5");
  assert.ok(guides.some(g => g.styles.left?.[0] === 27.5), "Guide #2 aligns at 8 + 19.5 = 27.5");
  // Zero horizontal elbow ticks inside any row.
  for (const row of [mainRow, agRow, subRow, wtRow, wtAgRow]) {
    const hTicks = descendants(row).filter(el => el.styles.h?.[0] === 1 && el.styles.w?.[0] > 4);
    assert.equal(hTicks.length, 0, `${row.id} has zero horizontal elbow ticks`);
  }

  // Single selection lens sits cleanly on the focused Subagent at left=24, right=3 (clear of Guide #2 at 19.5).
  const lens = find(tree, "space-selection");
  assert.deepEqual(lens.styles.left, [24]);
  assert.deepEqual(lens.styles.right, [3]);
  assert.deepEqual(lens.styles.h, [24]);
  assert.deepEqual(subRow.styles.aria_selected, [true]);
  ui.view.close();
});

test("Every Machine row is always highlighted (row-only, never boxing Spaces) using Liquid Glass theme tokens across all modes", async () => {
  const themesDir = new URL("../../../themes/", import.meta.url);
  for (const [themeName, mode] of [
    ["echo-dark", "regular"],
    ["echo-light", "regular"],
    ["echo-ember", "regular"],
    ["echo-dark", "solid"],
    ["echo-light", "solid"],
    ["echo-contrast-dark", "contrast"],
    ["echo-contrast-light", "contrast"],
    ["echo-dark", "inactive"],
  ]) {
    const { colors, ansi } = JSON.parse(readFileSync(new URL(`${themeName}.json`, themesDir), "utf8"));
    const tokens = { ...colors, ansi1: ansi[1], ansi2: ansi[2], ansi3: ansi[3] };
    const dark = !themeName.includes("light");
    const ui = await fixture({
      dark,
      active: mode !== "inactive",
      tokens,
      host: { settings: () => ({ dark, theme: themeName, zoom: 1 }) },
    });
    ui.other.machine = "gpu-dev";
    ui.view.machines = [{ name: "gpu-dev", state: "connected", os: "ubuntu" }];
    if (mode === "solid") ui.settings.set(ui.hig.transparencyKey, true);
    if (mode === "contrast") ui.settings.set("echo.system", { increaseContrast: true });

    // Both focused ("This Mac") and unfocused ("gpu-dev") Machine headers ALWAYS render their Liquid Glass pill.
    const tree = ui.render();
    assert.equal(find(tree, "machine-selection"), undefined, "no single-machine gliding overlay; every Machine row owns its pill");
    for (const [mKey, label] of [["", "This Mac"], ["gpu-dev", "gpu-dev"]]) {
      const row = find(tree, `machine-${mKey}`);
      assert.ok(row, `${themeName}/${mode}: ${label} row renders`);
      assert.deepEqual(row.styles.h, [28], `${label} row-only highlight is strictly 28px (never wraps Spaces underneath)`);
      const pill = find(row, `machine-pill-${mKey}`);
      assert.ok(pill, `${themeName}/${mode}: ${label} always paints #machine-pill-${mKey}`);
      assert.deepEqual(pill.styles.rounded, [9.5]);
      assert.deepEqual(pill.styles.border_1, []);

      const isFocused = mKey === "";
      if (mode === "inactive") {
        assert.deepEqual(pill.styles.bg, [dark ? "#ffffff0d" : "#0000000b"]);
      } else if (!isFocused) {
        // Unfocused connected Machine stays highlighted with a calmer white glass tier than focused Machine.
        if (mode === "contrast") {
          assert.deepEqual(pill.styles.bg, [dark ? "#ffffff24" : "#ffffffd6"]);
          assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff66" : tokens.border]);
        } else if (mode === "solid") {
          assert.deepEqual(pill.styles.bg, [dark ? "#ffffff1c" : "#ffffffb8"]);
          assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff3d" : "#0000001c"]);
        } else {
          assert.deepEqual(pill.styles.bg, [dark ? "#ffffff16" : "#ffffff94"]);
          assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff33" : "#00000014"]);
        }
      } else if (mode === "contrast") {
        assert.deepEqual(pill.styles.bg, [dark ? "#ffffff33" : "#ffffff"]);
        assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff99" : tokens.border]);
      } else if (mode === "solid") {
        assert.deepEqual(pill.styles.bg, [dark ? "#ffffff2b" : "#ffffffeb"]);
        assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff5c" : "#00000024"]);
      } else {
        // Sculpted regular Liquid Glass: luminous frosted white glass pill on dark, crisp elevated white glass on light.
        assert.deepEqual(pill.styles.bg, [dark ? "#ffffff26" : "#ffffffe0"],
          `${themeName} focused pill uses bright white glass fill`);
        assert.deepEqual(pill.styles.border_color, [dark ? "#ffffff52" : "#0000001c"],
          `${themeName} focused pill uses crisp white glass rim`);
        // Sculpted Liquid Glass uses zero-corner-leak curved-wedge dome (3 path layers), NEVER a flat 1px horizontal stick!
        const flatStick = pill.childrenList.find(el => el.styles.h?.[0] === 1 && el.styles.top?.[0] === 0);
        assert.equal(flatStick, undefined, `${themeName} sculpted pill has zero flat 1px horizontal stick`);
        const domeLayer = pill.childrenList.find(el => el.styles.inset?.[0] === -1 && el.childrenList.length === 3);
        assert.ok(domeLayer, `${themeName} sculpted pill paints curved-wedge Liquid Glass dome matching spaceLens`);
      }
    }
    ui.view.close();
  }
});

test("Every Machine row stays highlighted across focus switches, offline peers, and Space collapse/resize", async () => {
  const ui = await fixture({ checking: false });
  ui.other.machine = "gpu-dev";
  ui.view.machines = [
    { name: "gpu-dev", state: "connected", os: "ubuntu" },
    { name: "offline-box", state: "offline", os: "linux" },
  ];

  const first = ui.render();
  assert.ok(find(first, "machine-pill-"), "This Mac row is highlighted");
  assert.ok(find(first, "machine-pill-gpu-dev"), "unfocused connected gpu-dev row is also highlighted");
  assert.ok(find(first, "machine-pill-offline-box"), "offline Machine row is also highlighted");
  assert.equal(find(first, "machine-").styles.font_semibold !== undefined, true);
  assert.equal(find(first, "machine-gpu-dev").styles.font_medium !== undefined, true);

  // Switch active Space to gpu-dev -> both pills remain highlighted and typography focus moves cleanly.
  ui.main.active = false;
  ui.other.active = true;
  const moved = ui.render();
  assert.ok(find(moved, "machine-pill-"), "This Mac stays highlighted after focus moves to gpu-dev");
  assert.ok(find(moved, "machine-pill-gpu-dev"), "gpu-dev stays highlighted when focused");
  assert.equal(find(moved, "machine-gpu-dev").styles.font_semibold !== undefined, true);
  assert.equal(find(moved, "machine-").styles.font_medium !== undefined, true);

  // Folding Main above gpu-dev triggers row resize -> inline pills stay glued to every Machine row with zero flicker.
  ui.view.toggleWorktree("main", ui.cx);
  const frame0 = ui.render();
  find(frame0, `space-rows-refresh-${ui.view.spaceRows.token}`).handlers.on_size_change({}, ui.cx);
  ui.afters.at(-1).cb(ui.cx);
  const resizing = ui.render();
  assert.ok(find(resizing, "machine-pill-"), "This Mac pill remains intact during collapse");
  assert.ok(find(resizing, "machine-pill-gpu-dev"), "gpu-dev pill remains glued to row during collapse");
  ui.view.close();
});

test("Single selection lens promotes cleanly from Subagent -> Agent -> Space and guards against stale agent in inactive Space", async () => {
  let focus = { terminal: "sub-1" };
  const ui = await fixture({ checking: false, host: { focused: () => focus } });
  ui.agentList.push(
    { address: "ag-1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", title: "Docking", seq: 1 },
    { address: "ag-blocked", space: "other", space_name: "Other", tab: "t2", pane: "p2", status: "blocked", title: "Deploy", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-1", state: "live", status: "working" },
    { address: "sub-1", parent: "ag-1", state: "live", status: "working", name: "Child" },
  );

  // 1. Subagent focused -> lens on Subagent (left=24, h=24)
  let tree = ui.render();
  assert.deepEqual(find(tree, "space-selection").styles.left, [24]);
  assert.deepEqual(find(tree, "space-selection").styles.h, [24]);

  // 2. Fold parent agent ag-1 -> lens promotes to Agent (left=14, h=28)
  find(tree, "fold-ag-1").handlers.on_click({}, ui.cx);
  tree = ui.render();
  assert.deepEqual(find(tree, "space-selection").styles.left, [14]);
  assert.deepEqual(find(tree, "space-selection").styles.h, [28]);

  // 3. Fold Space main -> lens promotes to Space (left=3, h=31) AND Space shows live [spinner 1] rollup pill!
  find(tree, "worktree-fold-main").handlers.on_click({}, ui.cx);
  tree = ui.render();
  assert.deepEqual(find(tree, "space-selection").styles.left, [3]);
  assert.deepEqual(find(tree, "space-selection").styles.h, [31]);
  const rollup = find(tree, "space-rollup-main");
  assert.ok(rollup, "collapsed Space displays live status rollup pill");
  assert.equal(strings(rollup).trim(), "1");

  // 4. Switch active Space to Other while focus still holds stale terminal "sub-1" from Main ->
  //    lens MUST move to Space Other (never stay stuck on inactive Main's agent!).
  ui.main.active = false;
  ui.other.active = true;
  tree = ui.render();
  assert.deepEqual(find(tree, "space-selection").styles.left, [3]);
  assert.deepEqual(find(tree, "space-other").styles.aria_selected, [true]);

  // 5. Collapse Other -> shows amber blocked rollup pill!
  find(tree, "worktree-fold-other").handlers.on_click({}, ui.cx);
  tree = ui.render();
  const blockedRollup = find(tree, "space-rollup-other");
  assert.ok(blockedRollup && strings(blockedRollup).trim() === "1");
  assert.ok(descendants(blockedRollup).some(el => el.nodeType === "svg" && el.icon.includes("warning.svg")));

  // 6. Collapse Machine This Mac -> shows machine-level rollup pill summarizing all agents on the machine!
  find(tree, "machine-fold-").handlers.on_click({}, ui.cx);
  tree = ui.render();
  const machineRollup = find(tree, "machine-rollup-");
  assert.ok(machineRollup && strings(machineRollup).trim() === "2");
  ui.view.close();
});

test("Top Pinned card shows only explicitly pinned agents (never Needs You / blocked), aligns to [8..W-12], unfolds on click and supports hover unpin", async () => {
  const ui = await fixture({ checking: false, tokens: { blocked: "#d4b882" } });
  ui.settings.set("layout", "echo");

  // Empty when zero pinned agents — even when blocked parents and blocked headless subagents exist!
  ui.agentList.push(
    { address: "ag-blk", space: "other", space_name: "Other", tab: "t2", pane: "p-blk", status: "blocked", title: "deploy-fix", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-blk", state: "live", status: "blocked" },
    { address: "sub-blk", parent: "ag-blk", state: "live", status: "blocked", name: "worker-err" },
    { address: "orphan-blk", parent: null, state: "live", status: "blocked", name: "orphan-err" },
  );
  assert.equal(find(ui.render(), "sidebar-radar"), undefined, "blocked agents never spawn a Needs You card at top of sidebar");

  // Explicit Pinned agent -> calm neutral recessed glass card titled "Pinned" on unified [8..W-12] grid.
  ui.agentList.push(
    { address: "ag-pin", space: "other", space_name: "Other", tab: "t2", pane: "p-pin", status: "blocked", title: "agy -c", pinned: true, seq: 1 },
  );
  ui.view.foldedTrees.add("other");
  let tree = ui.render();
  let radar = find(tree, "sidebar-radar");
  assert.ok(radar, "Pinned card appears when an agent is explicitly pinned");
  assert.deepEqual(radar.styles.ml, [8], "Pinned card aligns with OUTER_LEFT=8");
  assert.deepEqual(radar.styles.mr, [12], "Pinned card aligns with OUTER_RIGHT=12");
  assert.deepEqual(radar.styles.rounded, [12], "Pinned card uses GROUP_RADIUS=12");
  assert.ok(strings(find(radar, "sidebar-radar-header")).includes("Pinned"));
  assert.ok(!strings(find(radar, "sidebar-radar-header")).includes("Needs You"), "card never displays Needs You");
  assert.equal(find(radar, "radar-ag-blk"), undefined, "unpinned blocked parent never enters top card");
  assert.equal(find(radar, "radar-sub-blk"), undefined, "unpinned blocked subagent never enters top card");
  assert.equal(find(radar, "radar-orphan-blk"), undefined, "orphan blocked terminal never enters top card");
  assert.equal(radar.styles.bg[0], ui.hig.glassMaterial(ui.t).track, "Pinned card always uses calm recessed track");

  // Clicking pinned agent unfolds its Space and focuses its pane.
  find(radar, "radar-ag-pin").handlers.on_click({}, ui.cx);
  assert.equal(ui.view.foldedTrees.has("other"), false, "clicking Pinned item unfolds its Space");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.runs.at(-1))), ["pane.focus", { pane: "p-pin" }]);

  // Hovering a pinned row reveals the quick unpin button without shifting layout.
  find(radar, "radar-ag-pin").handlers.on_hover(true, ui.cx);
  tree = ui.render();
  const unpinBtn = find(tree, "radar-pin-ag-pin");
  assert.ok(unpinBtn, "hovering pinned row shows quick unpin button");
  unpinBtn.handlers.on_click({}, ui.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.runs.at(-1))), ["terminal.pin", { terminal: "ag-pin", pinned: false }]);
  ui.view.close();
});

test("search scopes counts before status, keeps ancestors and restores folds and scroll", async () => {
  const ui = await fixture();
  const { view, cx } = ui;
  ui.settings.set("layout", "echo");
  ui.settings.set("echo-spaces.filter", "active");
  ui.agentList.push(
    { address: "a", title: "Builder", space: "linked", tab: "t1", status: "working", pinned: true },
    { address: "b", title: "Test", space: "other", tab: "t2", status: "working" },
  );
  ui.terminalList.push(
    { address: "k", parent: "a", state: "live", name: "Helper", status: "idle" },
    { address: "l", parent: "k", state: "live", name: "Worker", status: "idle" },
    { address: "m", parent: "l", state: "live", name: "Review", status: "blocked" },
  );
  view.foldedTrees.add("main");
  view.agentsList.folded.add("a");
  view.edges.viewport = 50;
  view.scroll.offset = () => ({ y: 20 });
  let tree = ui.render();
  const count = key => find(tree, "sidebar-filter-" + key).styles.accessibility_label[0];
  const badge = key => find(tree, "sidebar-filter-" + key).childrenList.at(-1).styles;
  assert.equal(count("working"), "Running (2)");
  assert.equal(count("blocked"), "Needs You (1)");
  assert.deepEqual(badge("working").text_color, [ui.t.working]);
  assert.deepEqual(badge("working").bg, ["#303136"]);
  assert.deepEqual(badge("blocked").text_color, [ui.t.ansi3]);
  assert.notDeepEqual(badge("working").bg, badge("blocked").bg);
  assert.ok(!find(tree, "sidebar-filter-active"));
  assert.equal(view.activeFilter(), "all");
  view.search.set_value("LiNkEd");
  tree = ui.render();
  assert.equal(count("working"), "Running (1)");
  assert.ok(find(tree, "space-main") && find(tree, "space-linked") && find(tree, "sub-m"));
  assert.ok(!find(tree, "space-other"));
  find(tree, "sidebar-filter-working").handlers.on_click({}, cx);
  tree = ui.render();
  assert.ok(find(tree, "working-activity-a"));
  assert.equal(find(tree, "sub-m"), undefined);
  find(tree, "sidebar-filter-blocked").handlers.on_click({}, cx);
  tree = ui.render();
  assert.equal(count("working"), "Running (1)");
  assert.ok(!find(tree, "sidebar-radar"));
  assert.ok(find(tree, "ag-a") && find(tree, "sub-k") && find(tree, "sub-l") && find(tree, "sub-m"));
  view.search.set_value("review");
  tree = ui.render();
  assert.equal(count("working"), "Running (0)");
  assert.equal(count("blocked"), "Needs You (1)");
  assert.deepEqual(badge("working").text_color, [ui.t.foreground]);
  assert.deepEqual(badge("working").bg, [ui.t.selected]);
  assert.deepEqual(badge("blocked").text_color, [ui.t.ansi3]);
  assert.deepEqual(ui.runs, []);
  view.search.submitHandler({}, cx);
  assert.equal(ui.overlays.at(-1).props.terminal, "m");
  view.search.set_value("no such agent");
  tree = ui.render();
  assert.match(strings(find(tree, "sidebar-empty")), /No matches/);
  find(tree, "sidebar-reset").handlers.on_click({}, cx);
  assert.equal(view.search.value(), "");
  assert.equal(view.activeFilter(), "blocked");
  ui.terminalList.at(-1).status = "idle";
  tree = ui.render();
  assert.match(strings(find(tree, "sidebar-empty")), /No agents need you/);
  find(tree, "sidebar-reset").handlers.on_click({}, cx);
  tree = ui.render();
  assert.equal(view.activeFilter(), "all");
  assert.ok(view.foldedTrees.has("main") && view.agentsList.folded.has("a"));
  assert.equal(find(tree, "filter-scroll-target").styles.top[0], 20);
  view.close();
  assert.ok(view.search.released);
});

test("Done shows finished agents once, preserves pinned rows and follows search and status changes", async () => {
  const ui = await fixture();
  const { view, cx } = ui;
  ui.agentList.push(
    { address: "a", title: "Release", space: "linked", tab: "t1", status: "done", pinned: true },
    { address: "b", title: "Review", space: "other", tab: "t2", status: "done" },
    { address: "c", title: "Build", space: "main", tab: "t3", status: "working" },
    { address: "d", title: "Notes", space: "main", tab: "t4", status: "idle" },
  );
  ui.terminalList.push({ address: "kid", parent: "c", state: "live", status: "done" });
  const done = tree => find(tree, "sidebar-filter-done");
  const tab = done(ui.render());
  assert.deepEqual(tab.styles.accessibility_label, ["Done (2)"]);
  assert.deepEqual(tab.childrenList.at(-1).styles.text_color, [ui.t.ansi2]);
  assert.deepEqual(tab.childrenList.at(-1).styles.bg, ["#193a2c"]);
  tab.handlers.on_click({}, cx);
  let tree = ui.render();
  assert.equal(view.activeFilter(), "done");
  assert.deepEqual(done(tree).styles.aria_selected, [true]);
  assert.ok(find(tree, "space-main") && find(tree, "space-linked"));
  assert.ok(find(tree, "ag-a") && find(tree, "ag-b") && find(tree, "radar-a"));
  assert.ok(!find(tree, "ag-c") && !find(tree, "ag-d") && !find(tree, "sub-kid"));
  view.search.set_value("review");
  tree = ui.render();
  assert.deepEqual(done(tree).styles.tooltip, ["Done (1)"]);
  assert.ok(find(tree, "ag-b") && !find(tree, "ag-a") && !find(tree, "sidebar-radar"));
  view.search.set_value("");
  ui.agentList[0].status = "working";
  ui.agentList[1].status = "idle";
  tree = ui.render();
  assert.ok(find(tree, "ag-b") && !find(tree, "ag-a") && !find(tree, "ag-d"));
  assert.deepEqual(done(tree).styles.tooltip, ["Done (0)"]);
  assert.deepEqual(done(tree).childrenList.at(-1).styles.bg, [ui.t.selected]);
  done(tree).handlers.on_key_down({ key: "right" }, cx);
  assert.equal(view.activeFilter(), "all");
  find(ui.render(), "sidebar-filter-all").handlers.on_key_down({ key: "left" }, cx);
  assert.equal(view.activeFilter(), "done");
  assert.match(strings(find(ui.render(), "sidebar-empty")), /No finished agents/);
  view.close();
});

test("Done keeps reviewed rows and pins when an idle timestamp changes as another agent finishes", async () => {
  const ui = await fixture();
  const { view, cx } = ui;
  ui.settings.set("echo.system", { reduceMotion: true });
  const a = { address: "a", title: "Build", space: "main", tab: "t1", status: "done", since: 100, pinned: true };
  const b = { address: "b", title: "Review", space: "main", tab: "t2", status: "done", since: null };
  ui.agentList.push(a, b);
  view.setFilter("done", cx);
  let tree = ui.render();
  const rows = () => descendants(tree).map(el => el.id).filter(id => /^(ag-[ab]|radar-a)$/.test(id));
  const original = rows();
  assert.equal(original.length, 3);
  for (const [agent, remaining] of [[a, 1], [b, 0]]) {
    find(tree, "ag-" + agent.address).handlers.on_click({}, cx);
    agent.status = "idle";
    tree = ui.render();
    assert.deepEqual(rows(), original);
    assert.deepEqual(find(tree, "sidebar-filter-done").styles.tooltip, [`Done (${remaining})`]);
  }
  for (const id of original) {
    assert.ok(descendants(find(tree, id)).some(el => el.styles.border_color?.[0] === ui.t.idle), id);
  }
  view.search.set_value("review");
  tree = ui.render();
  assert.deepEqual(rows(), ["ag-b"]);
  view.search.set_value("");
  tree = ui.render();
  assert.deepEqual(rows(), original);
  b.status = "working";
  tree = ui.render();
  assert.deepEqual(rows(), ["radar-a", "ag-a"]);
  b.status = "idle";
  tree = ui.render();
  assert.deepEqual(rows(), ["radar-a", "ag-a"]);
  find(tree, "ag-a").handlers.on_click({}, cx);
  a.since = 200;
  b.status = "done";
  tree = ui.render();
  assert.deepEqual(rows(), original);
  assert.deepEqual(find(tree, "sidebar-filter-done").styles.tooltip, ["Done (1)"]);
  a.status = "blocked";
  tree = ui.render();
  assert.deepEqual(rows(), ["ag-b"]);
  ui.agentList.pop();
  tree = ui.render();
  assert.deepEqual(rows(), []);
  a.status = b.status = "idle";
  ui.agentList.push(b);
  tree = ui.render();
  assert.deepEqual(rows(), []);
  view.close();
});

test("empty and short sidebar filters have no scroll range and All restores its previous offset", async () => {
  const ui = await fixture({ checking: false });
  const { view, cx } = ui;
  const id = "glass-spaces-list", viewport = 180;
  for (let i = 0; i < 10; i++) {
    const space = { id: "extra-" + i, name: "Extra " + i, tabs: [] };
    ui.spaces.push(space);
    view.shown.add(space.id);
  }
  const first = ui.render();
  find(first, id).handlers.on_size_change({ width: 244, height: viewport }, cx);
  find(first, id + "-viewport").handlers.on_hover(true, cx);
  let content = view.edges.lastEstimatedContent, offset = 118;
  Object.assign(view.scroll, {
    offset: () => ({ y: offset }),
    viewport_size: () => ({ height: viewport }),
    content_size: () => ({ height: content }),
  });
  assert.ok(find(ui.render(), id + "-scroll-thumb"));

  for (const [mode, query] of [["working", ""], ["blocked", ""], ["done", ""], ["all", "Extra 3"]]) {
    view.search.set_value(query);
    view.setFilter(mode, cx);
    const tree = ui.render();
    const list = find(tree, id);
    assert.equal(list.childrenList[0].id, "filter-scroll-target");
    assert.equal(find(tree, id + "-native-scrollbar"), undefined, "ignore the previous layout's overflow");
    if (query) assert.ok(find(tree, "space-extra-3"));
    else assert.ok(find(tree, "sidebar-empty"));
    // GPUI adds vertical container padding even when the viewport is taller than the rows.
    content = Math.max(viewport, view.edges.lastEstimatedContent) + (list.styles.pt?.[0] ?? 0) + (list.styles.pb?.[0] ?? 0);
    offset = 0;
    const settled = ui.render();
    assert.equal(view.edges.maximum, 0);
    assert.equal(find(settled, id + "-native-scrollbar"), undefined);
    assert.equal(find(settled, id + "-scroll-thumb"), undefined);
  }
  view.search.set_value("");
  const target = find(ui.render(), id).childrenList[0];
  assert.equal(target.id, "filter-scroll-target");
  assert.deepEqual(target.styles.top, [118], "the previous short list must not clamp All's offset");
  assert.deepEqual(target.styles.h, [viewport]);
  content = view.edges.lastEstimatedContent;
  target.handlers.on_size_change({ height: viewport }, cx);
  assert.deepEqual(find(ui.render(), "filter-scroll-target").styles.top, [118], "retry once after a missed native reveal");
  offset = 118;
  const restored = ui.render();
  assert.equal(find(restored, "filter-scroll-target"), undefined);
  assert.ok(find(restored, id + "-scroll-thumb"));
  view.setFilter("working", cx);
  ui.render();
  view.setFilter("all", cx);
  find(ui.render(), id).handlers.on_scroll_wheel({ delta: { y: -5 } }, cx);
  assert.equal(find(ui.render(), "filter-scroll-target"), undefined, "manual scrolling wins over a pending restore");
  view.close();
});

test("global picker, keyboard navigation, responsive labels and exact large counts", async () => {
  const ui = await fixture();
  const { view, cx } = ui;
  for (let i = 0; i < 11; i++) ui.agentList.push({ address: "a" + i, space: "main", status: "working" });
  for (const width of [180, 231, 232, 244, 367, 368, 440]) {
    view.edges.width = width;
    const tree = ui.render();
    const tabs = ["all", "working", "blocked", "done"].map(id => find(tree, "sidebar-filter-" + id));
    assert.equal(Math.round(tabs.reduce((sum, el) => sum + el.styles.w[0], 0)), width - 24);
    assert.equal(find(tree, "filter-label-all").styles.opacity[0], Number(width >= 232));
    assert.equal(find(tree, "filter-label-working").styles.opacity[0], Number(width >= 368));
    assert.equal(find(tree, "filter-label-done").styles.opacity[0], Number(width >= 368));
    assert.match(strings(tabs[1]), /9\+/);
    assert.equal(tabs[1].styles.tooltip[0], "Running (11)");
  }
  const button = find(ui.render(), "command-center");
  button.handlers.on_click({}, cx);
  for (const keystroke of ["enter", "space"]) button.handlers.on_key_down({ keystroke }, cx);
  button.handlers.on_key_down({ keystroke: "enter", is_held: true }, cx);
  assert.deepEqual(ui.runs, Array.from({ length: 3 }, () => ["echo-tabs.open-search", undefined]));
  view.search.set_value("main");
  const tree = ui.render();
  find(tree, "sidebar-search").childrenList[1].handlers.on_key_down({ key: "down" }, cx);
  assert.ok(view.rowFocus.get("main").focused);
  find(tree, "sidebar-filter-all").handlers.on_key_down({ key: "right" }, cx);
  assert.equal(view.activeFilter(), "working");
  ui.render().handlers.on_key_down({ key: "escape" }, cx);
  assert.equal(view.search.value(), "");
  assert.equal(view.activeFilter(), "working");
  view.close();
});

test("inactive filters highlight on hover and press, and quick selections renew the glass edge", async () => {
  const ui = await fixture();
  const { view, cx } = ui;
  const track = () => find(ui.render(), "sidebar-filter");
  const [all, running, blocked] = track().childrenList.slice(1);
  assert.equal(all.styles.hover, undefined);
  const hover = element(), press = element();
  running.styles.hover[0](hover);
  running.styles.active[0](press);
  assert.deepEqual(hover.styles.bg, [ui.t.hover]);
  assert.deepEqual(hover.styles.text_color, [ui.t.foreground]);
  assert.deepEqual(press.styles.bg, [ui.t.selected]);
  running.handlers.on_click({}, cx);
  const first = ui.afters.at(-1);
  assert.equal(first.ms, 65);
  blocked.handlers.on_key_down({ key: "enter" }, cx);
  const next = ui.afters.at(-1);
  assert.ok(first.cancelled);
  first.cb(cx);
  assert.deepEqual(find(track(), "crystal-pill-boost").styles.opacity, [1]);
  view.close();
  assert.ok(next.cancelled);
});

test("filter drag lifts and interpolates at 2x zoom, committing only the release target", async () => {
  const ui = await fixture({ host: { settings: () => ({ dark: true, zoom: 2 }) } });
  const { cx, view } = ui;
  const track = () => find(ui.render(), "sidebar-filter");
  const pill = () => find(track(), "sidebar-filter-selection");
  const [all, running, blocked] = track().childrenList.slice(1);
  const [a, b, c] = [all, running, blocked].map(el => el.styles.w[0]);
  const point = x => ({ position: { x: 100 + 2 * x }, local_position: { x: 2 * (x + 2) }, pressed_button: "left" });
  const move = x => track().handlers.on_window_mouse_move(point(x), cx);
  const release = x => track().handlers["on_window_mouse_up:left"](point(x), cx);
  const center = a + b / 2;
  running.handlers["on_mouse_down:left"]({ position: point(center).position, bounds: { x: 100 + 2 * a } }, cx);
  assert.deepEqual(pill().styles.h, [26]);
  assert.equal(find(track(), "sidebar-filter-working").styles.tooltip, undefined);
  move(center - 3.9);
  assert.deepEqual(pill().styles.left, [2]);
  move((a / 2 + center) / 2);
  assert.ok(Math.abs(pill().styles.left[0] - (2 + a / 2)) < 0.001);
  assert.ok(Math.abs(pill().styles.w[0] - (a + b) / 2) < 0.001);
  assert.equal(pill().springs.left.response, 90);
  move(500);
  assert.ok(Math.abs(pill().styles.left[0] - (2 + a + b + c)) < 0.001);
  move(-10);
  assert.deepEqual(pill().styles.left, [2]);
  assert.ok(find(ui.render(), "space-other"));
  assert.equal(view.activeFilter(), "all");
  release(250);
  const hold = ui.afters.at(-1);
  assert.equal(hold.ms, 65);
  running.handlers.on_click({}, cx);
  assert.equal(view.activeFilter(), "done");
  assert.deepEqual(pill().styles.h, [24]);
  assert.equal(pill().springs.left.response, 230);
  assert.deepEqual(find(pill(), "crystal-pill-boost").styles.opacity, [1]);
  hold.cb(cx);
  const edge = find(pill(), "crystal-pill-boost");
  assert.deepEqual(edge.styles.opacity, [0]);
  assert.equal(edge.transitions.opacity.duration, 240);
  const done = find(track(), "sidebar-filter-done");
  done.handlers["on_mouse_down:left"]({ position: point(180).position, local_position: { x: 80 } }, cx);
  move(center);
  release(180);
  assert.equal(view.activeFilter(), "done");
  assert.deepEqual(find(pill(), "crystal-pill-boost").styles.opacity, [1]);
  assert.equal(ui.writes.filter(k => k.endsWith(".filter")).length, 1);
  view.close();
});

test("Escape reaches a filter drag started from the terminal and restores its pane", async () => {
  const ui = await fixture();
  ui.main.tabs[0].active = true;
  ui.panes[0].pane = "main-pane";
  const tab = find(ui.render(), "sidebar-filter-all");
  tab.handlers["on_mouse_down:left"]({ position: { x: 40 }, local_position: { x: 20 } }, ui.cx);
  find(ui.render(), "sidebar-filter").handlers.on_window_mouse_move({ pressed_button: "left", position: { x: 210 } }, ui.cx);
  assert.ok(tab.styles.track_focus[0].is_focused(), "the sidebar must own the key path during a drag");
  assert.ok(tab.styles.focus, "keyboard focus has a visible ring");
  assert.equal(find(ui.render(), "sidebar-filter-all").styles.focus, undefined, "a drag shows only the moving pill");
  ui.render().handlers.on_key_down({ key: "escape" }, ui.cx);
  find(ui.render(), "sidebar-filter").handlers["on_window_mouse_up:left"]({ position: { x: 210 } }, ui.cx);
  assert.equal(ui.view.activeFilter(), "all");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.runs.at(-1))), ["pane.focus", { pane: "main-pane" }]);
  ui.view.close();
});

test("filter handles a fast reverse drag, cancellation, reduced motion and subsequent clicks", async () => {
  let active = true;
  const ui = await fixture({ host: { window: () => ({ active }) } });
  const { cx, view } = ui;
  const track = () => find(ui.render(), "sidebar-filter");
  const press = rail => find(rail, "sidebar-filter-blocked").handlers["on_mouse_down:left"](
    { position: { x: 240 }, local_position: { x: 30 } }, cx);
  const release = rail => rail.handlers["on_window_mouse_up:left"]({ position: { x: 40 } }, cx);
  view.setFilter("blocked", cx);
  const rail = track();
  press(rail);
  release(rail);
  assert.equal(view.activeFilter(), "all");
  view.search.set_value("main");
  for (const cancel of ["lost", "escape", "inactive", "resize"]) {
    press(track());
    track().handlers.on_window_mouse_move({ pressed_button: "left", position: { x: 155 } }, cx);
    if (cancel === "escape") ui.render().handlers.on_key_down({ key: "escape" }, cx);
    if (cancel === "inactive") active = false;
    if (cancel === "lost") track().handlers.on_window_mouse_move({}, cx);
    if (cancel === "resize") view.edges.width = 320;
    release(track());
    assert.equal(view.activeFilter(), "all", cancel);
    assert.equal(view.search.value(), "main");
    active = true;
  }
  ui.settings.set("echo.system", { reduceMotion: true });
  press(track());
  track().handlers.on_window_mouse_move({ pressed_button: "left", position: { x: 140 } }, cx);
  const pill = find(track(), "sidebar-filter-selection");
  assert.deepEqual(pill.styles.h, [24]);
  assert.equal(pill.springs.left, undefined);
  track().handlers["on_window_mouse_up:left"]({ position: { x: 140 } }, cx);
  assert.equal(view.activeFilter(), "working");
  assert.deepEqual(find(track(), "crystal-pill-boost").styles.opacity, [0]);
  press(track());
  track().handlers["on_window_mouse_up:left"]({ position: { x: 240 } }, cx);
  find(track(), "sidebar-filter-blocked").handlers.on_click({}, cx);
  assert.equal(view.activeFilter(), "blocked");
  view.close();
});

test("Running hides empty spaces and keeps the worktree path", async () => {
  const ui = await fixture({ checking: false });
  ui.agentList.push({ address: "ag-wt", space: "linked", space_name: "Linked", tab: "t-wt", pane: "p-wt", status: "working", title: "Task" });
  let tree = ui.render();
  assert.ok(find(tree, "sidebar-filter"));
  assert.ok(find(tree, "sidebar-filter-selection"));
  assert.ok(find(tree, "space-other"), "All mode shows empty inactive Space");

  find(tree, "sidebar-filter-working").handlers.on_click({}, ui.cx);
  assert.equal(ui.settings.get("echo-spaces.filter"), "working");
  tree = ui.render();
  assert.equal(find(tree, "space-other"), undefined, "Running hides empty inactive Space");
  assert.ok(find(tree, "space-main"), "Running keeps parent Space");
  assert.ok(find(tree, "space-linked"), "Running keeps Worktree with agent");

  // Switch back to All -> Other reappears.
  find(tree, "sidebar-filter-all").handlers.on_click({}, ui.cx);
  tree = ui.render();
  assert.ok(find(tree, "space-other"));
  ui.view.close();
});

test("Spaces glides a single #space-selection lens across rows and worktrees and preserves departing lenses", async () => {
  const ui = await fixture({ checking: false });
  const first = ui.render();
  find(first, "glass-spaces-list").handlers.on_size_change({ height: 120 }, ui.cx);
  assert.equal(find(first, "space-selected-main"), undefined);
  assert.equal(find(first, "space-selected-linked"), undefined);
  const initialLens = find(first, "space-selection");
  assert.ok(initialLens, "single shared #space-selection lens renders");
  assert.deepEqual(initialLens.styles.bg, ["#ffffff1a"]);
  assert.deepEqual(initialLens.styles.top, [38], "sits below 32px This Mac machine slot + 6px INTER_GROUP_GAP");
  assert.deepEqual(initialLens.styles.left, [3]);
  assert.deepEqual(initialLens.styles.right, [3]);
  assert.deepEqual(initialLens.styles.h, [31]);
  assert.equal(initialLens.transitions.top.duration, 0, "snaps on initial mount");
  assert.equal(initialLens.springs.top.response, 0, "seeds spring at rest on initial mount");

  ui.main.active = false;
  ui.worktree.active = true;
  const switched = ui.render();
  const movedLens = find(switched, "space-selection");
  assert.deepEqual(movedLens.styles.top, [73]);
  assert.deepEqual(movedLens.styles.left, [14]);
  assert.deepEqual(movedLens.styles.h, [28]);
  assert.deepEqual(movedLens.styles.bg, ["#ffffff1a"]);
  const LENS_SPRING = { response: 170, damping: 0.94 };
  for (const prop of ["top", "left", "height"]) {
    assert.deepEqual(movedLens.springs[prop], ui.hig.travelSpring(Math.hypot(35, 11), LENS_SPRING));
  }

  // QA #35 & #19: Folding Main promotes #space-selection to Main cleanly (never vanishes!) and departing Worktree strips selection (zero dual pill!).
  ui.view.toggleWorktree("main", ui.cx);
  const folded = ui.render();
  const promoted = find(folded, "space-selection");
  assert.ok(promoted, "folding active Worktree promotes #space-selection to root Space Main");
  assert.deepEqual(promoted.styles.top, [38]);
  assert.deepEqual(promoted.styles.left, [3]);
  const outgoing = find(folded, "space-departing-linked");
  assert.ok(outgoing, "departing Worktree row animates out");
  assert.notEqual(outgoing.childrenList[0]?.styles?.bg?.[0], "#ffffff1a", "departing row never paints duplicate selection pill");
  assert.equal(outgoing.handlers["on_mouse_down:right"], undefined);
});

test("only the active Space gets a rounded frosted lens and only its root avatar gets the accent rim", async () => {
  for (const dark of [true, false]) for (const mode of ["regular", "inactive", "contrast", "solid"]) {
    const ui = await fixture({ dark, active: mode !== "inactive" });
    ui.settings.set("echo.system", { increaseContrast: mode === "contrast", reduceTransparency: mode === "solid" });
    const tree = ui.render(), selected = find(tree, "space-selection");
    const avatar = descendants(find(tree, "space-main")).find(el => el.styles.size?.[0] === 18);
    assert.ok(avatar);
    assert.ok(selected);
    assert.equal(find(tree, "space-selected-other"), undefined);
    const expectedBg = mode === "contrast" ? (dark ? "#3b3b44" : "#ffffff")
      : mode === "solid" ? (dark ? "#353740" : "#ffffff")
      : mode === "inactive" ? (dark ? "#ffffff17" : "#ffffffb0")
      : (dark ? "#ffffff1a" : "#ffffffcc");
    const expectedEdge = mode === "contrast" ? (dark ? "#ffffff66" : ui.t.border)
      : mode === "solid" ? (dark ? "#ffffff2e" : "#0000001a")
      : (dark ? "#ffffff24" : "#00000014");
    assert.deepEqual(selected.styles.bg, [expectedBg]);
    assert.deepEqual(selected.styles.border_color, [expectedEdge]);
    assert.deepEqual(selected.styles.border_1, []);
    assert.deepEqual(selected.styles.rounded, [9]);
    const main = find(tree, "space-main"), other = find(tree, "space-other");
    assert.deepEqual(main.styles.rounded, [9]);
    assert.deepEqual(other.styles.border, [2]);
    assert.deepEqual(other.childrenList[0].styles.rounded, [7]);
    if (mode === "regular") {
      const sheen = selected.childrenList[0].childrenList;
      assert.equal(sheen.length, 3);
      assert.deepEqual(avatar.styles.border_color, [ui.t.accent]);
      assert.deepEqual(avatar.styles.border_1, []);
    } else {
      assert.deepEqual(selected.childrenList, []);
      assert.equal(avatar.styles.border_1, undefined);
    }
  }
});

test("Space drag hit testing uses the zoomed pointer and native scroll offset (including with nested agents)", async () => {
  const ui = await fixture({ host: { settings: () => ({ zoom: 2, dark: true }) } });
  ui.agentList.push({ address: "ag-m", space: "main", space_name: "Main", tab: "terminal", status: "working" });
  const frame = ui.render();
  const main = find(frame, "space-main");
  assert.equal(find(frame, "space-other").handlers.on_mouse_move, undefined);

  let notified = 0;
  ui.cx.notify = () => notified++;
  main.handlers["on_mouse_down:left"]({}, ui.cx);
  assert.equal(notified, 1, "press mounts the drag handlers");
  const list = find(ui.render(), "glass-spaces-list");
  const before = ui.spaceReads();
  // Machine(32) + gap(6) + main(35) + ag-m(32) + linked(32) + gap(6) = 143; other spans [143..178]
  ui.view.scroll.offset = () => ({ y: 90 });
  list.handlers.on_mouse_move({ local_position: { y: 120 } }, ui.cx);
  assert.equal(ui.spaceReads(), before);
  assert.equal(ui.view.over, "other");
  // Moving main over other shifts main, ag-m, AND linked together by other's slot (35 + 6 INTER_GROUP_GAP = 41).
  const shiftedTree = ui.render();
  const agSlot = find(shiftedTree, "glass-spaces-list").childrenList.find(el => find(el, "ag-ag-m"));
  assert.deepEqual(agSlot.styles.top, [41], "nested agent shifts together with its dragged parent Space");
  list.handlers["on_mouse_up:left"]({}, ui.cx);
  assert.equal(ui.view.pressed, null);
  assert.equal(ui.runs.at(-1)[0], "space.move");
  assert.equal(find(ui.render(), "space-other").handlers.on_mouse_move, undefined);
});

test("Space hover uses the row's active flag and retains dwell and cancellation", async () => {
  const ui = await fixture(), frame = ui.render();
  const timers = [];
  const cx = {
    timer: {
      after(ms, cb) {
        const timer = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        timers.push(timer);
        return timer;
      },
    },
  };
  const before = ui.spaceReads();
  const move = (id, hovered) => find(frame, `space-${id}`).handlers.on_hover(hovered, cx);
  move("main", true);
  assert.equal(timers.length, 0);
  move("other", true);
  assert.equal(timers.at(-1).ms, 120);
  move("main", true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].cancelled, true);
  timers[0].cb();
  const key = "echo.inspector-hover";
  assert.equal(ui.settings.has(key), false);
  move("other", true);
  timers[1].cb();
  assert.equal(ui.settings.get(key).id, "other");
  assert.equal(ui.spaceReads(), before, "neither row needs herdr.spaces()");

  const fallback = new ui.hig.SpaceHover();
  fallback.update("main", true, cx);
  assert.equal(ui.spaceReads(), before + 1);
  assert.equal(timers.length, 2, "callers without the flag still skip the active row");

  move("other", false);
  move("other", true);
  find(frame, "glass-spaces-list").handlers.on_scroll_wheel({ delta: { y: -4 } }, ui.cx);
  assert.equal(timers[2].cancelled, true);
  assert.equal(ui.view.inspectorHover.id, null);
  move("linked", true);
  assert.equal(ui.view.inspectorHover.id, null, "dwell does not restart during scrolling");
  assert.equal(timers.length, 4);
  assert.equal(timers[3].cancelled, false);
  move("linked", false);
  assert.equal(timers[3].cancelled, true, "leave cancels the pending landing");
});

test("agent and sub-agent hover suppress dwell and notifications during wheel scrolling", async () => {
  const ui = await fixture(), { agentsList } = ui.view;
  ui.agentList.push({
    address: "parent", space: "other", space_name: "Other", tab: "t1", pane: "p1",
    status: "working", title: "Working", seq: 1,
  });
  ui.terminalList.push(
    { address: "parent", state: "live", status: "working" },
    { address: "child", parent: "parent", state: "live", status: "working" },
  );
  let notified = 0;
  const timers = [];
  const cx = {
    ...ui.cx,
    notify() { notified++; },
    timer: {
      after(ms, cb) {
        const timer = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
        timers.push(timer);
        return timer;
      },
    },
  };
  const before = ui.spaceReads();
  const frame = ui.view.renderSpaces(ui.t, [ui.main, ui.other], ui.panes, cx);
  const parent = find(frame, "ag-parent"), child = find(frame, "sub-child"), list = find(frame, "glass-spaces-list");
  assert.ok(parent && child && list);
  parent.handlers.on_hover(true, cx);
  parent.handlers.on_hover(true, cx);
  assert.equal(notified, 1);
  assert.equal(timers.length, 1);
  list.handlers.on_scroll_wheel({ delta: { y: -4 } }, cx);
  assert.equal(agentsList.hovered, null);
  assert.equal(timers[0].cancelled, true);
  assert.equal(notified, 2, "scroll start clears the pin once");
  // Simulate the repaint scheduled by that notification shrinking the reveal target to 1px.
  ui.view.renderSpaces(ui.t, [ui.main, ui.other], ui.panes, cx);
  for (let i = 0; i < 8; i++) {
    parent.handlers.on_hover(false, cx);
    child.handlers.on_hover(true, cx);
    parent.handlers.on_hover(true, cx);
    list.handlers.on_scroll_wheel({ delta: { y: -4 } }, cx);
  }
  assert.equal(notified, 2);
  assert.equal(ui.view.inspectorHover.id, null);
  assert.equal(timers.filter(t => !t.cancelled).length, 1, "only the last landing is pending");
  const landing = timers.at(-1);
  ui.view.edges.lastWheelAt -= 160;
  child.handlers.on_hover(true, cx);
  assert.equal(landing.cancelled, true);
  assert.equal(timers.at(-1).ms, 120, "inspector dwell restarts after idle");
  assert.equal(notified, 3, "inactive sub-agent hover notifies once after idle for M1 ghost group preview");
  parent.handlers.on_hover(true, cx);
  assert.equal(notified, 4, "parent hover notifies once for pin affordance");
  assert.equal(ui.spaceReads(), before, "render and hover share the supplied space snapshot");
});

test("Unified list removes its curved-bottom hover scrollbar immediately on viewport exit", async () => {
  const ui = await fixture();
  let notifies = 0;
  const cx = { notify() { notifies++; } };
  const modes = frame => descendants(frame).flatMap(node => node.styles.mode ?? []);
  const hover = find(ui.render(), "glass-spaces-list-viewport").handlers.on_hover;
  assert.deepEqual(modes(ui.render()), []);
  hover(true, cx);
  hover(true, cx);
  assert.deepEqual(modes(ui.render()), ["always"]);
  hover(false, cx);
  hover(false, cx);
  assert.deepEqual(modes(ui.render()), []);
  assert.equal(notifies, 2);
});

test("Spaces reveals the direct target at index zero even before the viewport is measured", async () => {
  const ui = await fixture();
  ui.render();
  ui.main.active = false;
  ui.worktree.active = true;
  const list = find(ui.render(), "glass-spaces-list");
  assert.deepEqual(ui.scrolled, [0, 0]);
  assert.equal(list.childrenList[0].id, "space-target");
  // topInset(4) + This Mac(32) + interGroupGap(6) + main(35) = 77
  assert.deepEqual(list.childrenList[0].styles.top, [77]);
  assert.deepEqual(list.childrenList[0].styles.h, [28]);
  list.handlers.on_size_change({ height: 60 }, ui.cx);
  assert.deepEqual(ui.scrolled, [0, 0, 0]);
  assert.equal(ui.view.edges.offset, 45);
});

test("revealOffset keeps visible rows still and clamps both edges with the first Space's inset", async () => {
  const { revealOffset } = await fixture();
  for (const viewport of [0, -1, NaN]) assert.equal(revealOffset(40, 15, 34, viewport, 500), null);
  assert.equal(revealOffset(60, 4, 34, 120, 500, 4), 0);
  assert.equal(revealOffset(60, 38, 34, 120, 500, 4), 38);
  assert.equal(revealOffset(60, 4, 34, 120, 500), 4);
  assert.equal(revealOffset(60, 60, 34, 120, 500), 60);
  assert.equal(revealOffset(60, 146, 34, 120, 500), 60);
  assert.equal(revealOffset(60, 147, 34, 120, 500), 61);
  assert.equal(revealOffset(60, 700, 34, 120, 500), 500);
  assert.equal(revealOffset(-4, 4, 34, 120, 500), 0);
});

// Unified navigation helper covering both Space-row and Agent-row reveal inside #glass-spaces-list.
async function navigation(kind, count = 12, initialIndex = 0) {
  const agent = kind === "agent", id = "glass-spaces-list";
  const state = { now: 1000, y: 0, index: initialIndex, checking: false, notified: 0, allocations: 0 };
  const ui = await fixture({
    clock: class extends Date { static now() { return state.now; } },
    host: {
      checking: () => state.checking,
      focused: () => agent ? (state.focus ?? { terminal: "a" + state.index }) : null,
      settings: () => ({ dark: true, zoom: 2 }),
    },
  });
  const { cx, scrolled, afters, view } = ui;
  const { reveal, edges } = view;
  if (agent) {
    ui.spaces.length = 1;
    ui.main.active = true;
    for (let i = 0; i < count; i++) ui.agentList.push({ address: "a" + i, space: "main", status: "idle" });
    view.agentsList.syncFocus(cx);
  } else {
    ui.spaces.length = 1;
    for (let i = 1; i < count; i++) {
      const space = { id: "s" + i, name: "Space " + i, folder: "/s" + i, tabs: [] };
      ui.spaces.push(space);
      view.shown.add(space.id);
      view.git[ui.key(space.folder)] = null;
    }
    view.syncRowFocus(ui.spaces, cx);
  }
  view.scroll.offset = () => ({ y: -state.y });
  cx.notify = () => state.notified++;
  cx.new = () => { state.allocations++; return { release() {} }; };
  const render = (index = state.index) => {
    state.index = index;
    if (!agent) ui.spaces.forEach((space, i) => { space.active = i === index; });
    const tree = view.renderSpaces(ui.t, ui.spaces, ui.panes, cx);
    const list = find(tree, id);
    const target = find(list, "space-target"), progress = find(list, "space-progress");
    const lens = find(list, "space-selection");
    const seed = find(list, "space-target-seed-" + reveal.token);
    const viewport = find(tree, id + "-viewport");
    return {
      list, target, progress, lens, seed, viewport,
      resize: height => list.handlers.on_size_change({ width: 440, height: height * 2 }, cx),
      wheel: () => list.handlers.on_scroll_wheel({ delta: { y: -40 } }, cx),
      hover: hovered => viewport.handlers.on_hover(hovered, cx),
      frame: (y, context = cx) => progress.handlers.on_size_change({ height: (y + 1) * 2 }, context),
    };
  };
  assert.equal(reveal.lastDragSeq, view._scrollDragSeq ?? 0, "drag counters agree before the first selection");
  render().resize(120);
  const first = render();
  assert.equal(edges.viewport, 120);
  assert.equal(reveal.manuallyScrolled, false, "mounting without a thumb drag allows initial reveal");
  const reset = () => { scrolled.length = 0; state.notified = 0; afters.length = 0; };
  reset();
  // Machine header = 32px; Root Space = 6px interGroupGap + 35px slot (h=31); Agent = 32px slot (h=28); topInset = 4px.
  const top = i => agent ? (4 + 32 + 6 + 35 + 32 * i) : (4 + 32 + 6 + 41 * i);
  const rowH = agent ? 28 : 31;
  return { ui, cx, view, id, reveal, edges, scrolled, afters, state, render, first, reset, targetIndex: 0, top, rowH };
}

function assertTravel({ target, progress, lens }, offset, duration, viewport = 120) {
  assert.ok(target && progress && lens);
  assert.deepEqual(target.styles.top, [offset]);
  assert.deepEqual(target.styles.h, [viewport]);
  assert.deepEqual(progress.styles.h, [offset + 1]);
  assert.deepEqual({ ...target.transitions.top }, { duration, easing: "ease-out" });
  assert.equal(progress.transitions.height, target.transitions.top);
  for (const prop of ["top", "left", "height"]) {
    if (duration) assert.equal(lens.transitions[prop], target.transitions.top);
    else assert.equal(lens.transitions[prop]?.duration, 0);
    assert.equal(lens.springs[prop].response, 0);
  }
}

function clickPin(ui, frame, terminal) {
  const pin = find(frame.list, "pin-" + terminal);
  assert.ok(pin?.handlers.on_click);
  const before = ui.runs.length;
  pin.handlers.on_click({}, ui.cx);
  assert.ok(ui.runs.length > before);
  assert.equal(ui.runs.at(-1)[0], "terminal.pin");
  assert.deepEqual({ ...ui.runs.at(-1)[1] }, { terminal, pinned: true });
  // QA #14: Pinning keeps hover active while the pointer stays parked over the row.
  assert.equal(ui.view.agentsList.hoveredFocusKey, `ag:${terminal}`);
}

for (const kind of ["agent", "space"]) {
  test(`${kind} wheel cooldown allows a promoted row to leave but blocks re-entry`, async () => {
    const { ui, view, cx, render, state, reveal, edges, reset } = await navigation(kind);
    const agent = kind === "agent";
    if (agent) {
      ui.terminalList.push({ address: "kid", parent: "a0", state: "live", status: "idle" });
      view.agentsList.syncFocus(cx);
      render();
    }
    const row = agent ? "sub-kid" : "space-s1";
    const hovered = () => agent ? view.agentsList.hoveredFocusKey : view.hoveredSpace;
    const glide = render(9);
    edges.lastWheelAt = state.now;
    find(glide.list, row).handlers.on_hover(true, cx);
    state.y = reveal.anim.to;
    glide.frame(state.y);
    const hover = find(render().list, row).handlers.on_hover;
    assert.equal(hovered(), agent ? "sub:kid" : "s1");
    reset();
    hover(false, cx);
    assert.equal(hovered(), null);
    hover(true, cx);
    assert.equal(hovered(), null);
    assert.equal(state.notified, 1);
    ui.view.close();
  });

  test(`${kind} keeps a stationary pointer inside the same row across a short glide`, async () => {
    const { ui, view, state, first, render, reveal, cx } = await navigation(kind);
    const agent = kind === "agent";
    find(first.list, agent ? "ag-a1" : "space-s1").handlers.on_hover(true, cx);
    render();
    const glide = render(agent ? 2 : 3);
    assert.ok(reveal.anim && reveal.anim.to > 0);
    assert.equal(reveal.pendingHover, agent ? "ag:a1" : "s1");
    assert.equal(agent ? view.agentsList.hovered : view.hoveredSpace, null);
    if (agent) assert.equal(find(glide.list, "pin-a1"), undefined);
    state.now += reveal.anim.duration;
    state.y = reveal.anim.to;
    glide.frame(state.y);
    const settled = render();
    assert.equal(agent ? view.agentsList.hovered : view.hoveredSpace, agent ? "a1" : "s1");
    if (agent) clickPin(ui, settled, "a1");
    ui.view.close();
  });

  test(`${kind} rejects a landing row removed before the settle redraw`, async () => {
    const { ui, view, state, render, reveal, cx } = await navigation(kind);
    const agent = kind === "agent";
    const glide = render(9);
    find(glide.list, agent ? "ag-a8" : "space-s8").handlers.on_hover(true, cx);
    assert.equal(reveal.pendingHover, agent ? "ag:a8" : "s8");
    state.y = reveal.anim.to;
    glide.frame(state.y);
    (agent ? ui.agentList : ui.spaces).splice(8, 1);
    render(agent ? 9 : 8);
    assert.equal(reveal.pendingHover, null);
    assert.equal(agent ? view.agentsList.hovered : view.hoveredSpace, null);
    if (agent) assert.equal(view.agentsList.hoveredFocusKey, null);
    ui.view.close();
  });

  test(`${kind} auto-scroll defers row hover silently and promotes only the landing row on settle`, async () => {
    const { ui, view, id, state, cx, afters, render, reveal } = await navigation(kind);
    const agent = kind === "agent";
    if (agent) {
      ui.terminalList.push({ address: "kid", parent: "a0", state: "live", status: "idle" });
      view.agentsList.syncFocus(cx);
    }
    const hover = (frame, on, child = false) =>
      find(frame.list, child ? "sub-kid" : agent ? "ag-a0" : "space-s1").handlers.on_hover(on, cx);
    const hovered = () => agent ? view.agentsList.hovered : view.hoveredSpace;
    hover(render(), true);
    assert.equal(hovered(), agent ? "a0" : "s1");
    if (agent) {
      hover(render(), true, true);
      assert.equal(view.agentsList.hoveredFocusKey, "sub:kid");
    }
    view.inspectorHover.update("other", true, cx, false);
    const dwell = view.inspectorHover.timer;
    state.y = 60;
    const seed = render(10);
    assert.ok(dwell.cancelled);
    assert.ok(reveal.isAutoScrolling());
    const before = state.notified;
    hover(seed, false);
    hover(seed, true);
    if (agent) hover(seed, true, true);
    assert.equal(state.notified, before);
    assert.equal(hovered(), null);
    assert.equal(reveal.pendingHover, agent ? "sub:kid" : "s1");
    seed.seed.handlers.on_size_change({}, cx);
    afters.at(-1).cb(cx);
    const glide = render();
    state.y = reveal.anim.to;
    glide.frame(state.y);
    render();
    assert.equal(agent ? view.agentsList.hoveredFocusKey : view.hoveredSpace, agent ? "sub:kid" : "s1");
    ui.view.close();
  });

  test(`${kind} reveal honors a new selection immediately after thumb release without reviving the old glide`, async () => {
    for (const scenario of ["idle", "gliding", "held", "unchanged"]) {
      const { ui, first, state, render, id, cx, reveal, reset, scrolled, afters, targetIndex, top, rowH } = await navigation(kind);
      delete cx.new;
      first.hover(true);
      const previous = render(scenario === "idle" ? 0 : 9);
      const thumb = find(previous.viewport, id + "-native-scrollbar");
      thumb.handlers["on_mouse_down:left"]({}, cx);
      state.y = 152;
      thumb.handlers.on_mouse_move({ pressed_button: "left" }, cx);
      if (scenario !== "held") thumb.handlers["on_window_mouse_up:left"]({}, cx);
      reset();
      const next = render(scenario === "unchanged" ? 9 : 10);
      previous.frame(160);
      assert.deepEqual(scrolled, []);
      assert.deepEqual(next.target.styles.top, [152]);
      assert.equal(reveal.anim, null);
      assert.equal(reveal.lastDragSeq, 1);
      if (scenario === "held" || scenario === "unchanged") {
        if (scenario === "held") thumb.handlers["on_window_mouse_up:left"]({}, cx);
        assert.equal(reveal.manuallyScrolled, true);
        assert.equal(next.seed, undefined);
        assert.deepEqual(render().target.styles.top, [152]);
        assert.deepEqual(scrolled, []);
      } else {
        assert.equal(reveal.manuallyScrolled, false, scenario);
        assert.ok(next.seed, scenario);
        next.seed.handlers.on_size_change({}, cx);
        afters.at(-1).cb(cx);
        const launch = render();
        assert.equal(reveal.anim.from, 152);
        assert.deepEqual(scrolled, [targetIndex]);
        assert.deepEqual(launch.target.styles.top, [top(10) + rowH - 120]);
        assert.ok(launch.target.transitions.top.duration > 0);
        state.y = launch.target.styles.top[0];
        launch.frame(state.y);
        assert.equal(render().target.transitions.top.duration, 0);
      }
      ui.view.close();
    }
  });

  test(`${kind} catches a complete thumb drag between frames, including during a seed`, async () => {
    for (const next of ["layout", "render", "resize", "seed"]) {
      const { ui, first, view, state, render, id, cx, reveal, reset, scrolled, afters } = await navigation(kind);
      delete cx.new;
      first.hover(true);
      if (next === "seed") state.y = 152;
      const glide = render(9);
      const thumb = find(glide.viewport, id + "-native-scrollbar");
      const start = reveal.pendingSeed ?? reveal.anim;
      assert.equal(start.startDragSeq, 0);
      thumb.handlers["on_mouse_down:left"]({}, cx);
      state.y = 95;
      thumb.handlers["on_window_mouse_up:left"]({}, cx);
      assert.equal(ui.hig.isScrollThumbActive(view, id), false);
      reset();
      if (next === "layout") glide.frame(110);
      if (next === "render") render();
      if (next === "resize") glide.resize(130);
      if (next === "seed") {
        glide.seed.handlers.on_size_change({}, cx);
        afters.at(-1).cb(cx);
      }
      assert.equal(reveal.manuallyScrolled, true, next);
      assert.equal(reveal.lastDragSeq, 1);
      assert.equal(reveal.anim, null);
      assert.equal(reveal.pendingSeed, null);
      assert.deepEqual(render().target.styles.top, [95]);
      glide.frame(start.to);
      assert.deepEqual(scrolled, []);
      render(0).seed.handlers.on_size_change({}, cx);
      afters.at(-1).cb(cx);
      assert.equal(reveal.anim?.startDragSeq, 1, "fresh navigation can start after release");
      ui.view.close();
    }
  });

  test(`${kind} finishes a hidden glide once or primes a new destination on the resume frame`, async () => {
    for (const retarget of [false, true]) {
      const { ui, state, render, reset, cx, scrolled, edges, targetIndex, top, rowH, reveal } = await navigation(kind);
      const glide = render(10);
      state.y = 95;
      glide.frame(state.y);
      ui.settings.set(ui.hig.sidebarMotionKey, { kind: "hidden", serial: 7 });
      ui.view.render(cx);
      state.now += 500;
      ui.settings.delete(ui.hig.sidebarMotionKey);
      reset();
      const resume = render(retarget ? 0 : 10);
      assert.equal(reveal.anim, null);
      assert.equal(resume.target.transitions.top.duration, 0);
      assert.equal(resume.progress.transitions.height.duration, 0);
      if (retarget) {
        assert.ok(resume.seed);
        assert.deepEqual(resume.target.styles.top, [95]);
        assert.equal(reveal.pendingSeed.from, 95);
        // Agent reveal biases upward to include parent Space header + GROUP_PAD (42 - 3 = 39).
        assert.equal(reveal.pendingSeed.to, kind === "agent" ? 39 : top(0));
        assert.deepEqual(scrolled, []);
      } else {
        assert.equal(resume.seed, undefined);
        assert.deepEqual(scrolled, [targetIndex]);
        assert.equal(edges.offset, top(10) + rowH - 120);
        assert.deepEqual(resume.target.styles.top, [edges.offset]);
        state.y = edges.offset;
        render();
        glide.frame(state.y);
        assert.deepEqual(scrolled, [targetIndex]);
      }
      ui.view.close();
    }
  });

  test(`${kind} cancels deferred thumb tracking on exit or hide and rechecks hover before allocation`, async () => {
    for (const phase of ["exit", "hidden", "unhover"]) {
      const { ui, first, state, render, view, reveal, cx, id } = await navigation(kind);
      first.hover(true);
      const glide = render(10);
      glide.frame(5);
      const task = reveal.thumbTimer;
      assert.equal(task.ms, 0);
      if (phase === "unhover") glide.hover(false);
      else {
        ui.settings.set(ui.hig.sidebarMotionKey, { kind: phase, serial: 2 });
        ui.view.render(cx);
        assert.ok(task.cancelled);
        assert.equal(reveal.thumbTimer, null);
      }
      assert.ok(!view.hoveredScrollbars.has(id));
      task.cb(cx);
      assert.equal(state.allocations, 0);
      assert.equal(reveal.thumbTimer, null);
      assert.equal(view._scrollThumbState?.get(id)?.timer, undefined);
      ui.view.close();
    }
  });

  test(`${kind} reveal cancels a pending remount seed when motion is disabled`, async () => {
    const { ui, view, state, reveal, render, afters, cx, scrolled, reset, targetIndex, top } = await navigation(kind);
    if (kind === "agent") state.focus = { terminal: "none" };
    render(-1);
    state.focus = null;
    state.y = 160;
    const next = render(0);
    assertTravel(next, 160, 0);
    assert.deepEqual(scrolled, []);
    assert.ok(next.seed);
    next.seed.handlers.on_size_change({}, cx);
    const pending = afters.at(-1);
    ui.settings.set("echo.system", { reduceMotion: true });
    reset();
    const snapped = render();
    assert.equal(snapped.seed, undefined);
    assert.equal(snapped.target.transitions.top.duration, 0);
    assert.equal(snapped.lens.transitions.top.duration, 0);
    assert.ok(pending.cancelled);
    assert.deepEqual(scrolled, [targetIndex]);
    assert.equal(view.edges.offset, kind === "agent" ? 39 : top(0));
    ui.view.close();
    assert.equal(reveal.closed, true);
  });
}

test("Space reveal never scrolls a pressed or pending drag, even on viewport resize", async () => {
  for (const preview of [false, true]) {
    const { ui, state, view, render, scrolled, reveal, reset } = await navigation("space");
    const glide = render(9);
    if (preview) view.dropPreview = { from: "main", over: "s1", order: JSON.stringify(ui.spaces.map(s => s.id)), timer: { cancel() {} } };
    else view.pressed = "main";
    state.y = 30;
    reset();
    const drag = render(8);
    assert.equal(reveal.anim, null);
    assert.equal(drag.target.transitions.top.duration, 0);
    if (preview) assert.equal(drag.lens.springs.top.response, 220);
    drag.resize(100);
    glide.frame(40);
    assert.deepEqual(scrolled, []);
    ui.view.close();
  }
});

test("reveal guards ignore closed, manual and zero-duration progress and reject stale seeds", async () => {
  const { ui, state, render, view, reveal, reset, scrolled, afters, first, cx } = await navigation("space");
  first.hover(true);
  const glide = render(9), anim = reveal.anim;
  reset();
  for (const [owner, key, value] of [
    [view, "closed", true],
    [reveal, "closed", true],
    [reveal, "manuallyScrolled", true],
    [anim, "duration", 0],
  ]) {
    const old = owner[key];
    owner[key] = value;
    glide.frame(anim.to);
    assert.deepEqual(scrolled, [], key);
    assert.equal(state.notified, 0);
    assert.equal(afters.length, 0);
    owner[key] = old;
  }
  reveal.cancel();
  state.y = 190;
  const next = render(0);
  assert.ok(next.seed);
  ui.view.close();
  next.seed.handlers.on_size_change({}, cx);
  assert.equal(afters.length, 0);
});

test("space reveal snaps while wheel input is live and respects order and disclosure changes", async () => {
  const { ui, view, first, render, state, scrolled, reset, reveal } = await navigation("space");
  first.wheel();
  state.y = 20;
  render();
  reset();
  const during = render(9);
  assert.equal(during.target.transitions.top.duration, 0);
  assert.equal(during.lens.springs.top.response, 0);
  assert.deepEqual(scrolled, [0]);
  state.now += 200;
  state.y = during.target.styles.top[0];
  assert.ok(render(4).target.transitions.top.duration > 0);
  ui.spaces.push(ui.spaces.shift());
  reset();
  const ordered = render(2);
  assert.equal(ordered.target.transitions.top.duration, 0);
  assert.deepEqual(scrolled, [0]);
  assert.equal(reveal.anim, null);
  view.foldedTrees.add("main");
  reset();
  const folded = render(1);
  assert.equal(folded.target.transitions.top.duration, 0);
  assert.deepEqual(scrolled, [0]);
  assert.equal(folded.seed, undefined);
  ui.view.close();
});

test("focusedAgent distinguishes reporting terminals and peek children from host fallback addresses", async () => {
  const { focusedAgent, view } = await fixture();
  const list = [{ address: "a", pane: "pa" }, { address: "b", pane: "pb" }];
  for (const [focus, expected] of [
    [null, null], [{}, null],
    [{ pane: "shell", terminal: "sh", agent: "a" }, null],
    [{ pane: "browser", terminal: null, agent: "a" }, null],
    [{ pane: null, terminal: "sh", agent: "a" }, null],
    [{ pane: "pb", terminal: null, agent: "a" }, "b"],
    [{ pane: "pa", terminal: "b", agent: "a" }, "b"],
    [{ pane: "pb", terminal: "unknown", agent: "a" }, "b"],
    [{ terminal: "b" }, "b"], [{ pane: null, terminal: null, agent: "a" }, "a"],
  ]) assert.equal(focusedAgent(focus, list), expected, JSON.stringify(focus));
  list[1].focused = true;
  assert.equal(focusedAgent(null, list), "b");
  assert.equal(focusedAgent({ terminal: "a", pane: "pa" }, list), "b");
  assert.equal(focusedAgent({ terminal: "kid", agent: "a" }, list, new Set(["kid"])), "kid");
  view.close();
});

test("⌘] follows listed agents in tree order even when the parent is folded", async () => {
  let focused = "root", published;
  const ui = await fixture({ host: {
    focused: () => ({ terminal: focused }),
    setAgentOrder: order => { published = [...order]; },
  } });
  for (const address of ["root", "third", "child"]) {
    ui.agentList.push({ address, pane: "p-" + address, space: "main", tab: "terminal",
      status: "working", pinned: address === "child" });
  }
  ui.terminalList.push(
    { address: "child", parent: "root", state: "live" },
    { address: "headless", parent: "child", state: "live", status: "working" },
  );
  const expected = ["root", "child", "third"];
  for (const folded of [false, true]) {
    if (folded) find(ui.render(), "fold-root").handlers.on_click({}, ui.cx);
    const tree = ui.render();
    assert.equal(Boolean(find(tree, "sub-child")), !folded);
    assert.deepEqual([...ui.settings.get("echo.agent-order")], expected);
    assert.deepEqual(published, expected);
    for (const next of ["child", "third", "root"]) {
      ui.view.navigate("next-agent");
      const [command, args] = ui.runs.at(-1);
      assert.equal(command, "agent.focus");
      assert.equal(args.terminal, next);
      focused = args.terminal;
    }
  }
  ui.view.close();
});

test("Spaces agent navigation starts at the ranked boundary from a shell, mixed sibling or viewer", async () => {
  let focus;
  const ui = await fixture({ host: { focused: () => focus } });
  ui.agentList.push(
    { address: "b", pane: "pb", space: "main" },
    { address: "a", pane: "pa", tab: "mixed", space: "other" },
    { address: "c", space: "main" },
  );
  ui.settings.set("echo.agent-order", ["gone", "a", "b", "c"]);
  const navigate = (next, previous) => {
    ui.view.navigate("next-agent");
    ui.view.navigate("previous-agent");
    assert.deepEqual(JSON.parse(JSON.stringify(ui.runs.splice(0))), [
      ["agent.focus", { terminal: next }],
      ["agent.focus", { terminal: previous }],
    ]);
  };
  for (focus of [
    { pane: "shell", terminal: "t", agent: "a" },
    { pane: "split", tab: "mixed", terminal: "split-t", agent: "a" },
    { pane: "browser", terminal: null, agent: "a" },
  ]) navigate("a", "c");
  focus = { pane: "pb", agent: "a" };
  navigate("c", "a");
  focus = { pane: null, terminal: null, agent: "a" };
  navigate("b", "c");
  ui.agentList[0].focused = true;
  navigate("c", "a");
  ui.view.close();
});

test("Space press cancels progress before the first drag redraw", async () => {
  const { ui, render, reveal, reset, scrolled, cx } = await navigation("space");
  const glide = render(10);
  reset();
  find(glide.list, "space-s1").handlers["on_mouse_down:left"]({}, cx);
  glide.frame(35);
  assert.equal(reveal.anim, null);
  assert.deepEqual(scrolled, []);
  ui.view.close();
});

test("Agent reveal auto-unfolds folded Space & deep subagent family and respects manual folding", async () => {
  let terminal = "other";
  const ui = await fixture({ host: { focused: () => ({ terminal }) } });
  ui.agentList.push(
    { address: "parent", space: "main", status: "working" },
    { address: "other", space: "other", status: "idle" },
  );
  for (let i = 0; i < 10; i++) {
    ui.terminalList.push({
      address: "kid" + i,
      parent: i < 8 ? "parent" : "kid" + (i - 1),
      state: "live",
      status: "idle",
    });
  }
  ui.view.foldedTrees.add("main");
  ui.view.agentsList.folded.add("parent");
  ui.render();

  // Switching focus to kid9 auto-unfolds Space main, parent agent, and deep sub-agent chain!
  terminal = "kid9";
  const open = ui.render();
  assert.equal(ui.view.foldedTrees.has("main"), false);
  assert.equal(ui.view.agentsList.folded.has("parent"), false);
  assert.ok(find(open, "sub-kid9"));
  assert.deepEqual(find(open, "sub-kid9").styles.aria_selected, [true]);

  // Manually folding parent keeps it folded while terminal stays unchanged.
  find(open, "fold-parent").handlers.on_click({}, ui.cx);
  ui.render();
  assert.ok(ui.view.agentsList.folded.has("parent"));
  ui.view.close();
});

test("Space mouse releases return row focus after selection, cancelled drag and reorder", async () => {
  const ui = await fixture();
  ui.main.tabs[0].active = true;
  ui.panes[0].pane = "main-pane";
  const paneFocus = ["pane.focus", { pane: "main-pane" }];
  const select = ["space.select", { id: "main" }];
  const row = () => find(ui.render(), "space-main");
  const list = () => find(ui.render(), "glass-spaces-list");
  const handle = ui.view.rowFocus.get("main");
  const takeRuns = () => JSON.parse(JSON.stringify(ui.runs.splice(0)));
  for (const focused of [false, true]) {
    handle.focused = focused;
    const restore = focused ? [paneFocus] : [];
    row().handlers["on_mouse_down:left"]({}, ui.cx);
    row().handlers["on_mouse_up:left"]({}, ui.cx);
    assert.deepEqual(takeRuns(), [select, ...restore]);

    row().handlers["on_mouse_down:left"]({}, ui.cx);
    list().handlers.on_mouse_move({ local_position: { y: -10 } }, ui.cx);
    list().handlers["on_mouse_up:left"]({}, ui.cx);
    // Active drag focuses the Space row so Escape can cancel (QA #32), then returns focus to pane on release.
    assert.deepEqual(takeRuns(), [paneFocus]);

    handle.focused = focused;
    row().handlers["on_mouse_down:left"]({}, ui.cx);
    list().handlers.on_mouse_move({ local_position: { y: 120 } }, ui.cx);
    list().handlers["on_mouse_up:left"]({}, ui.cx);
    assert.deepEqual(takeRuns(), [["space.move", { id: "main", index: 3 }], ["space.move", { id: "linked", index: 3 }], paneFocus]);

    handle.focused = focused;
    row().handlers["on_mouse_down:right"]({}, ui.cx);
    assert.deepEqual(takeRuns(), restore);
    assert.equal(ui.overlays.at(-1).props.target.id, "main");
  }
  assert.deepEqual(row().styles.track_focus, [handle]);
  assert.deepEqual(row().styles.tab_stop, [true]);
  assert.equal(row().styles.focus, undefined, "pointer press suppresses the blue focus halo while focused by mouse");
  handle.focused = false;
  assert.ok(row().styles.focus, "keyboard Tab focus retains the blue focus halo");
  for (const keystroke of ["enter", "space"]) {
    row().handlers.on_key_down({ keystroke }, ui.cx);
    assert.deepEqual(takeRuns(), [select]);
  }
});

test("focused parent Agent handles plain and prefixed Left and Right keys", async () => {
  const ui = await fixture({ checking: false });
  ui.agentList.push({ address: "parent", space: "main", tab: "terminal", pane: "p", status: "working" });
  ui.terminalList.push({ address: "child", parent: "parent", state: "live" });
  ui.view.agentsList.syncFocus(ui.cx);
  find(ui.render(), "ag-parent").styles.track_focus[0].focus();
  for (const field of ["keystroke", "key"]) for (const prefix of ["", "arrow"]) {
    for (const key of ["left", "right"]) {
      const row = find(ui.render(), "ag-parent");
      assert.ok(row.styles.track_focus[0].is_focused());
      let stopped = 0;
      row.handlers.on_key_down({ [field]: prefix + key }, { ...ui.cx, stop_propagation: () => stopped++ });
      assert.equal(stopped, 1);
      assert.equal(ui.view.agentsList.folded.has("parent"), key === "left");
      assert.equal(Boolean(find(ui.render(), "sub-child")), key === "right");
    }
  }
  ui.view.close();
});

test("agent fold and pin consume both mouse edges and return existing row focus to the pane", async () => {
  const ui = await fixture({ checking: false });
  ui.main.tabs[0].active = true;
  ui.panes[0].pane = "main-pane";
  ui.agentList.push({ address: "parent", space: "main", tab: "terminal", pane: "agent-pane", status: "working" });
  ui.terminalList.push({ address: "child", parent: "parent", state: "live", status: "idle" });
  const frame = () => ui.view.render(ui.cx);
  frame();
  const list = ui.view.agentsList;
  list.focusPrimeTimer.cb(ui.cx);
  const child = list.rowFocus.get("sub:child");
  let stopped = 0;
  const cx = { ...ui.cx, stop_propagation: () => stopped++ };
  for (const focused of [true, false]) {
    child.focused = focused;
    find(frame(), "ag-parent").handlers.on_hover(true, cx);
    for (const id of ["pin-parent", "fold-parent"]) {
      const button = find(frame(), id);
      ui.runs.length = 0;
      stopped = 0;
      button.handlers["on_mouse_down:left"]({}, cx);
      assert.equal(stopped, 1);
      button.handlers["on_mouse_up:left"]({}, cx);
      assert.equal(stopped, 2);
      button.handlers.on_click({}, cx);
      assert.equal(stopped, 3);
      assert.deepEqual(JSON.parse(JSON.stringify(ui.runs)), [
        ...(focused ? [["pane.focus", { pane: "main-pane" }]] : []),
        ...(id === "pin-parent" ? [["terminal.pin", { terminal: "parent", pinned: true }]] : []),
      ]);
    }
    assert.equal(list.folded.has("parent"), focused);
  }
});

test("Space right-click passes current repository knowledge and sizes each menu", async () => {
  const ui = await fixture();
  const rightClick = id => find(ui.render(), `space-${id}`).handlers["on_mouse_down:right"]();
  rightClick("main");
  rightClick("linked");
  rightClick("other");
  ui.view.unsure.add(ui.key("/current"));
  rightClick("main");
  assert.deepEqual(ui.overlays.map(o => [o.props.git, o.height]), [
    ["main", 169], ["linked", 199], [null, 109], [undefined, 199],
  ]);
});

test("Spaces publishes only changed connected-machine lists for the Search picker", async () => {
  const ui = await fixture();
  ui.setMachines([
    { name: "Studio", state: "connected" },
    { name: "Offline", state: "unreachable" },
    { name: "Temp", state: "connected", temporary: true },
  ]);
  ui.view.refreshMachines(ui.cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...ui.settings.get("echo.connected-machines")], ["Studio"]);
  const writes = ui.writes.length;
  ui.view.refreshMachines(ui.cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.writes.length, writes);
});

test("devin.svg is an adaptive monochrome transparent vector and all hig-ui copies stay identical", () => {
  const agentsDir = new URL("../../echo-agents/", import.meta.url);
  const svg = readFileSync(new URL("devin.svg", agentsDir), "utf8");
  assert.match(svg, /^<svg\b[^>]*viewBox="0 0 24 24"[^>]*>/);
  assert.doesNotMatch(svg, /<rect\b/i);
  assert.match(svg, /fill="currentColor"/);
  const modsDir = new URL("../../", import.meta.url);
  const mods = readdirSync(modsDir).filter(name => name.startsWith("echo-") && name !== "echo-icons");
  const hashes = new Set(mods.map(mod => createHash("sha256").update(readFileSync(new URL(`${mod}/hig-ui.js`, modsDir))).digest("hex")));
  assert.equal(hashes.size, 1, "all 12 echo hig-ui.js copies must be byte-identical");
});

test("resolveProgram and cleanAgentTitle implement the Devin fallback contract", async () => {
  const { hig: { resolveProgram, cleanAgentTitle, agentTitleIsPath, programGlyph } } = await fixture();
  const icon = "mods/echo-agents/devin.svg";
  const program = resolveProgram({ app: "devin", program: { key: "agent", name: "Agent", agent: true } });
  assert.equal(program.key, "devin");
  assert.equal(program.name, "Devin");
  assert.equal(program.icon, icon);
  assert.equal(cleanAgentTitle("devin: Fix sidebar", program), "Fix sidebar");
  assert.equal(cleanAgentTitle("PR #5: HIG", program), "PR #5: HIG");
  assert.equal(agentTitleIsPath("devin: ~/repo", program), true);
  const glyph = programGlyph(program, { muted: "#aaa", surface: "#1c1c1e" });
  assert.equal(glyph.nodeType, "svg");
  assert.equal(glyph.icon, icon);
});

test("the unified tree resolves the adaptive Devin icon and cleans or falls back its titles", async () => {
  const ui = await fixture();
  ui.main.tabs = [{ id: "tab-devin", name: "1", named: false, active: true }];
  const program = { key: "devin", name: "Devin", icon: "mods/echo-agents/devin.svg", tint: true, agent: true };
  const agent = {
    address: "tdev", space: "main", space_name: "Main", tab: "tab-devin", pane: "pd", status: "idle",
    title: "devin: Learn How to Create a Mod", program, focused: false, seq: 1,
  };
  ui.agentList.push(agent);
  Object.assign(ui.panes[0], { tab: "tab-devin", terminal: "tdev", title: agent.title, program, focused: true, cwd: "/current" });
  const renderRow = () => {
    const row = find(ui.render(), "ag-tdev");
    assert.ok(row, "Devin row renders inside Main space");
    return row;
  };
  let row = renderRow();
  assert.ok(strings(row).includes("Learn How to Create a Mod"));
  assert.ok(!strings(row).includes("devin:"));
  assert.ok(descendants(row).some(node => node.nodeType === "svg" && node.icon === program.icon));

  Object.assign(agent, { program: { key: "agent", name: "Agent", agent: true }, app: "devin" });
  Object.assign(ui.panes[0], { program: agent.program, app: "devin" });
  row = renderRow();
  assert.ok(strings(row).includes("Learn How to Create a Mod"));
  assert.ok(descendants(row).some(node => node.nodeType === "svg" && node.icon === program.icon));

  for (const raw of ["devin: ", "devin: ~/repo"]) {
    agent.title = raw; ui.panes[0].title = raw;
    row = renderRow();
    assert.equal(strings(row).includes("Devin"), true);
    assert.ok(!strings(row).includes("~/repo"));
  }
  agent.title = "PR #5: HIG"; ui.panes[0].title = agent.title;
  assert.ok(strings(renderRow()).includes("PR #5: HIG"));
});

test("clicking a sub-agent row opens the persistent-scrim Liquid Glass Peek Sheet", async () => {
  const ui = await fixture();
  ui.settings.set("layout", "echo");
  ui.main.tabs = [{ id: "tab-parent", name: "Work", named: true, active: true }];
  ui.agentList.push({
    address: "parent", space: "main", space_name: "Main", tab: "tab-parent", pane: "pp", status: "working",
    program: { key: "devin", name: "Devin", agent: true }, title: "Devin", focused: false, seq: 1, pinned: false,
  });
  ui.terminalList.push(
    { address: "parent", state: "live", status: "working", name: "t10x" },
    { address: "child", parent: "parent", state: "live", status: "working", name: "lg-hig-devin" },
  );
  const row = find(ui.render(), "sub-child");
  assert.ok(row, "sub-agent row renders");
  const writesBefore = ui.writes.length;
  row.handlers.on_click({ bounds: { x: 200, y: 100, width: 240, height: 24 } }, ui.cx);
  assert.equal(ui.runs.some(([name, args]) => name === "terminal.peek" && args?.terminal === "child"), false);
  assert.equal(ui.overlays.length, 1);
  assert.deepEqual(ui.overlays[0], {
    mod: "echo-agents", kind: "window", key: "echo-peek",
    width: 1, height: 1, at: { x: 0, y: 0 }, frame: "none",
    props: { role: "peek-sheet", terminal: "child" },
  });
  assert.equal(ui.writes.length, writesBefore);
});

test("Spaces always renders per-machine add controls and keeps local distinct from remote machines named null and local", async () => {
  const ui = await fixture({ host: { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } });
  // Single-machine setup always shows This Mac header with its add control.
  assert.ok(find(ui.render(), "machine-add-"));
  ui.worktree.machine = "null";
  ui.other.machine = "local";
  ui.setMachines([{ name: "null", state: "connected" }, { name: "local", state: "connected" }]);
  ui.view.refreshMachines(ui.cx);
  await new Promise(resolve => setImmediate(resolve));
  const frame = ui.render();
  const heads = descendants(frame).filter(el => typeof el.id === "string" && el.id.startsWith("machine-")
    && el.childrenList.some(child => child?.styles?.truncate));
  assert.equal(heads.length, 3);
  assert.equal(new Set(heads.map(el => el.id)).size, 3);
  for (const name of ["This Mac", "null", "local"]) {
    const add = descendants(frame).find(el => el.styles.accessibility_label?.[0] === `New Space on ${name}`);
    assert.ok(add, `missing add control for ${name}`);
    add.handlers.on_click({}, ui.cx);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(ui.runs.map(([command, args]) => [command, args.machine]),
    [["space.new", ""], ["space.new", "null"], ["space.new", "local"]]);
});

test("Agents render deeply nested families without exhausting the JS stack", async () => {
  const ui = await fixture();
  ui.agentList.push({ address: "parent", space: "main", space_name: "Main", tab: "terminal", status: "working" });
  let parent = "parent";
  for (let i = 0; i < 5000; i++) {
    const address = `child-${i}`;
    ui.terminalList.push({ address, parent, state: "live", status: "idle" });
    parent = address;
  }
  ui.terminalList.push({ address: "parent", parent, state: "live" });
  ui.terminalList.push({ address: "sibling", parent: "parent", state: "live" });
  ui.terminalList.push({ address: "orphan", parent: "missing", state: "live" });
  const frame = ui.render();
  assert.ok(find(frame, "sub-child-0"));
  assert.ok(find(frame, "sub-child-1"));
  assert.ok(strings(frame).includes("+4998 more"));
  assert.equal(find(frame, "sub-parent"), undefined);
  assert.equal(find(frame, "sub-orphan"), undefined);
  assert.deepEqual([...ui.view.agentsList.computeFocusKeys()], ["ag:parent", "sub:child-0", "sub:child-1", "sub:sibling", "more:parent"]);
});

test("#4 spaceLens snaps on wheel scroll (maximum === 0 and > 0), reorder and Reduce Motion, and follows disclosure height", async () => {
  const ui = await fixture({ checking: false });
  const timers = [];
  ui.cx.timer = {
    after(ms, cb) {
      const t = { ms, cb, cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(t);
      return t;
    },
    every() { return { cancel() {} }; },
  };
  let tree = ui.render();
  assert.equal(find(tree, "space-selection").transitions.top.duration, 0, "initial mount snaps");

  ui.view.edges.viewport = 500;
  assert.equal(ui.view.edges.maximum, 0);
  find(tree, "glass-spaces-list").handlers.on_scroll_wheel({ delta: { y: -4 } }, ui.cx);
  ui.main.active = false;
  ui.other.active = true;
  tree = ui.render();
  assert.equal(find(tree, "space-selection").transitions.top?.duration, 0, "snaps on wheel scroll even when maximum === 0");

  ui.view.edges.viewport = 40;
  find(tree, "glass-spaces-list").handlers.on_scroll_wheel({ delta: { y: -4 } }, ui.cx);
  ui.other.active = false;
  ui.main.active = true;
  tree = ui.render();
  assert.equal(find(tree, "space-selection").transitions.top.duration, 0, "snaps when maximum > 0 wheel scroll is active");
  ui.view.edges.lastWheelAt = 0;

  // Plain switch glides: main (38) -> other (111), delta = 73
  ui.other.active = true;
  ui.main.active = false;
  ui.view.edges.viewport = 500;
  tree = ui.render();
  assert.equal(find(tree, "space-selection").springs.top.response, ui.hig.travelSpring(73).response, "plain switch glides");
  ui.view.toggleWorktree("main", ui.cx);
  const frame0 = ui.render();
  assert.equal(find(frame0, "space-selection").transitions.top.duration, 0, "Frame 0 of fold snaps");
  assert.deepEqual(find(frame0, "space-selection").styles.top, [111]);
  const rowDriver = find(frame0, `space-rows-refresh-${ui.view.spaceRows.token}`);
  assert.ok(rowDriver, "space-rows driver mounts on fold");
  rowDriver.handlers.on_size_change({}, ui.cx);
  timers.at(-1).cb(ui.cx);
  const frame1 = ui.render();
  assert.deepEqual(find(frame1, "space-selection").styles.top, [79], "Frame 1 shifts active row up when leaving row collapses");
  assert.deepEqual(find(frame1, "space-selection").styles.opacity, [0]);
  assert.deepEqual(find(frame1, "space-other").childrenList[0].styles.bg, ["#ffffff1a"]);
  assert.deepEqual({ ...find(frame1, "space-row-linked").transitions.height }, { duration: 140, easing: "ease-in" });
  assert.equal(find(frame1, "space-selection").springs.top.response, 0);

  ui.settings.set("echo.system", { reduceMotion: true });
  ui.other.active = false;
  ui.main.active = true;
  const rmTree = ui.render();
  assert.equal(find(rmTree, "space-selection").transitions.top.duration, 0, "Reduce Motion snaps");
  assert.equal(find(rmTree, "space-selection").springs.top, undefined);
});

test("#4 list reorder and machine grouping snap #space-selection", async () => {
  const ui = await fixture();
  ui.render();
  ui.spaces.reverse();
  const reordered = ui.render();
  assert.equal(find(reordered, "space-selection").transitions.top.duration, 0, "list reorder snaps #space-selection");

  ui.main.active = false;
  ui.other.active = true;
  ui.other.machine = "Studio";
  ui.setMachines([{ name: "Studio", state: "connected" }]);
  ui.view.refreshMachines(ui.cx);
  await new Promise(resolve => setImmediate(resolve));
  const grouped = ui.render();
  assert.equal(find(grouped, "space-selection").transitions.top.duration, 0, "machine header change snaps #space-selection");
});

test("#4 drag neighbor-shift shifts same-machine slots via NEIGHBOR_SPRING and commits from shifted row or list", async () => {
  const ui = await fixture({ checking: false });
  ui.other.machine = null;
  let tree = ui.render();
  const move = y => find(tree, "glass-spaces-list").handlers.on_mouse_move({ local_position: { y } }, ui.cx);

  // Machine(32), gap(6)+main(35), linked(32), gap(6)+other(35) -> main[38..73], linked[73..105], other[111..146]
  find(tree, "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  tree = ui.render();
  move(120);
  assert.equal(ui.view.over, "other");
  tree = ui.render();

  const mainSlot = find(tree, "glass-spaces-list").childrenList.find(el => find(el, "space-main"));
  const linkedSlot = find(tree, "glass-spaces-list").childrenList.find(el => find(el, "space-linked"));
  const otherSlot = find(tree, "glass-spaces-list").childrenList.find(el => find(el, "space-other"));
  assert.deepEqual(mainSlot.styles.top, [41]);
  assert.deepEqual(linkedSlot.styles.top, [41]);
  assert.deepEqual(otherSlot.styles.top, [-73]);
  assert.deepEqual({ ...mainSlot.springs.top }, { response: 220, damping: 0.85 });
  assert.deepEqual(find(tree, "space-selection").styles.top, [79]);

  move(50);
  assert.equal(ui.view.over, "main", "returning to the unshifted source cancels the move");
  tree = ui.render();
  assert.deepEqual(find(tree, "space-selection").styles.top, [38]);
  find(tree, "space-main").handlers["on_mouse_up:left"]({}, ui.cx);
  assert.deepEqual(ui.runs, []);

  find(tree, "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  tree = ui.render();
  move(120);
  let stopped = 0;
  find(tree, "space-main").handlers["on_mouse_up:left"]({}, { ...ui.cx, stop_propagation: () => stopped++ });
  assert.equal(stopped, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.runs)), [["space.move", { id: "main", index: 3 }], ["space.move", { id: "linked", index: 3 }]]);
  assert.deepEqual(find(ui.render(), "space-selection").styles.top, [79], "hold until core acknowledges");
  ui.afters.at(-1).cb(ui.cx);
  assert.deepEqual(find(ui.render(), "space-selection").styles.top, [38]);

  // Cross-machine drag stays clamped inside the source machine, produces zero shift, and commits no move
  ui.runs.length = 0;
  ui.other.machine = "Studio";
  ui.setMachines([{ name: "Studio", state: "connected" }]);
  ui.view.refreshMachines(ui.cx);
  await new Promise(resolve => setImmediate(resolve));
  tree = ui.render();
  find(tree, "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  tree = ui.render();
  move(160);
  assert.equal(ui.view.over, "main");
  tree = ui.render();
  const crossSlot = find(tree, "glass-spaces-list").childrenList.find(el => find(el, "space-main"));
  assert.deepEqual(crossSlot.styles.top, [0]);
  find(tree, "space-other").handlers["on_mouse_up:left"]({}, ui.cx);
  assert.deepEqual(ui.runs, []);
});

test("polling skips hidden windows and only redraws for a changed visible duration", async () => {
  let now = 500000, visible = true, machineReads = 0, notifies = 0;
  const ui = await fixture({
    checking: false,
    clock: class extends Date { static now() { return now; } },
    host: { window: () => ({ visible }), hc: async () => { machineReads++; return { code: 1 }; } },
  });
  await new Promise(resolve => setImmediate(resolve));
  ui.agentList.push({ address: "a", space: "main", tab: "terminal", status: "working", seq: 1 });
  ui.render();
  ui.cx.notify = () => notifies++;
  const tick = () => ui.view.agentsList.refreshTimer.cb(ui.cx);
  now += 30000;
  tick();
  assert.equal(notifies, 0);
  visible = false;
  const reads = ui.spaceReads();
  ui.view.checkTimer.cb(ui.cx);
  ui.view.machineTimer.cb(ui.cx);
  now += 30000;
  tick();
  assert.equal(ui.spaceReads(), reads);
  assert.equal(machineReads, 1);
  assert.equal(notifies, 0);
  visible = true;
  tick();
  assert.equal(notifies, 1);
  assert.ok(strings(ui.render()).includes("1m"));
  tick();
  assert.equal(notifies, 1);
  ui.view.agentsList.hovered = "a";
  ui.render();
  now += 60000;
  tick();
  assert.equal(notifies, 1, "the visible pin replaces its duration");
  ui.view.close();
});

test("Git fallback polling stays active while Browser holds the keyboard", async () => {
  const ui = await fixture({ active: false });
  const due = now => ui.view.due(now, ui.spaces, ui.panes).has(ui.key("/current"));
  assert.equal(due(60001), false);
  ui.settings.set("echo-browser.has-keyboard", true);
  assert.equal(due(60000), false);
  assert.equal(due(60001), true);
});

test("Git polling deduplicates slow folders and debounces repo events into one trailing read", async () => {
  const events = [], branches = [];
  let branch = "main", notifies = 0;
  const ui = await fixture({
    active: false,
    host: {
      watchFolder: () => Object.assign(new Promise(resolve => events.push(resolve)), { cancel() {} }),
      exec: async (_bin, args) => {
        if (args[0] === "symbolic-ref") return new Promise(resolve => branches.push(() => resolve({ code: 0, stdout: branch })));
        const stdout = args.includes("--show-toplevel") ? "/repo" : (args.includes("--git-common-dir") || args.includes("--absolute-git-dir")) ? "/repo/.git" : "0 0";
        return { code: 0, stdout };
      },
    },
  });
  const key = ui.key("/current"), flush = () => new Promise(resolve => setImmediate(resolve));
  ui.cx.notify = () => notifies++;
  delete ui.view.git[key];
  const poll = () => ui.view.checkNew(ui.cx);
  poll(); poll();
  await flush();
  assert.equal(branches.length, 1);
  branches.shift()();
  await flush();
  assert.equal(branches.length, 0);
  assert.equal(notifies, 1);
  const event = async () => { events.shift()(["/repo/.git/HEAD"]); await flush(); };
  await event();
  const firstTimer = ui.afters.at(-1);
  await event();
  assert.equal(firstTimer.cancelled, true);
  ui.afters.at(-1).cb(ui.cx);
  await flush();
  branch = "next";
  branches.shift()();
  await flush();
  assert.equal(notifies, 2);
  assert.equal(ui.view.git[key].branch, "next");
  ui.view.close();
});

test("machine refresh shares an in-flight read, detects logout policy changes and ignores completion after close", async () => {
  const reads = [];
  const ui = await fixture({ host: { hc: () => new Promise(resolve => reads.push(resolve)) } });
  let notifies = 0;
  ui.cx.notify = () => notifies++;
  const complete = async keeps => {
    reads.shift()({ code: 0, stdout: JSON.stringify({ machines: [{ name: "Studio", state: "connected", keeps_running_after_logout: keeps }] }) });
    await new Promise(resolve => setImmediate(resolve));
  };
  ui.view.refreshMachines(ui.cx);
  ui.view.refreshMachines(ui.cx);
  assert.equal(reads.length, 1);
  await complete(true);
  assert.equal(notifies, 1);
  ui.view.refreshMachines(ui.cx);
  await complete(false);
  assert.equal(notifies, 2);
  assert.ok(find(ui.render(), "machine-logout-Studio"));
  ui.view.refreshMachines(ui.cx);
  ui.view.close();
  await complete(true);
  assert.equal(notifies, 2);
});

test("R9 drag survives viewport exit, cancels on orphaned window move or Escape, and R4 close() releases handles", async () => {
  const ui = await fixture();
  const cancelledTimers = [];
  const releasedHandles = [];
  let scrollReleased = false;
  let watchCancelled = false;
  ui.view.scroll.release = () => { scrollReleased = true; };
  ui.view.machineTimer = { cancel() { cancelledTimers.push("machine"); } };
  ui.view.checkTimer = { cancel() { cancelledTimers.push("check"); } };
  ui.view.watching.set("/repo", { cancel() { watchCancelled = true; } });
  ui.view.rowFocus.set("main", { release() { releasedHandles.push("space:main"); } });
  ui.view.agentsList.refreshTimer = { cancel() { cancelledTimers.push("agents-refresh"); } };
  ui.view.agentsList.rowFocus.set("ag:a", { release() { releasedHandles.push("ag:a"); } });

  const frame = ui.render();
  find(frame, "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  const pressedFrame = ui.render();
  const viewport = find(pressedFrame, "glass-spaces-list-viewport");
  viewport.handlers.on_hover(false, ui.cx);
  assert.equal(ui.view.pressed, "main");
  viewport.handlers.on_window_mouse_move({ position: { x: 10, y: 20 }, pressed_button: undefined }, { notify() {} });
  assert.equal(ui.view.pressed, null);

  find(ui.render(), "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  find(ui.render(), "space-main").handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  assert.equal(ui.view.pressed, null);

  ui.view.close();
  ui.view.close();
  assert.equal(ui.view.closed, true);
  assert.equal(ui.view.agentsList.closed, true);
  assert.equal(scrollReleased, true);
  assert.equal(watchCancelled, true);
  assert.deepEqual(cancelledTimers.sort(), ["agents-refresh", "check", "machine"]);
  assert.deepEqual(releasedHandles.sort(), ["ag:a", "space:main"]);

  const closedSidebar = ui.view.render(ui.cx);
  assert.equal(find(closedSidebar, "hig-sidebar"), undefined);
  assert.equal(closedSidebar.childrenList.length, 0);
});

const osKey = "echo-spaces.machines.os";
const idle = () => new Promise(resolve => setImmediate(resolve));

test("Machine headers put the OS at left and disclosure after actions, with one fold per click", async () => {
  const ui = await fixture();
  ui.other.machine = "Studio";
  ui.view.machines = [
    { name: "Studio", state: "connected", distro: "ubuntu", keeps_running_after_logout: false },
    { name: "Repair", state: "unreachable", why: 'a different core answers there ("new-id")' },
  ];
  const frame = ui.render;
  const heading = () => find(frame(), "machine-Studio");
  const row = heading();
  const [pill, icon, name, actions] = row.childrenList;
  assert.equal(pill.id, "machine-pill-Studio");
  assert.equal(icon.id, "machine-os-Studio");
  assert.equal(strings(name), "Studio");
  assert.deepEqual(row.styles.pr, [9]);
  assert.deepEqual(actions.childrenList.map(el => el.id), ["machine-logout-Studio", "machine-add-Studio", "machine-fold-Studio"]);
  const fold = () => find(frame(), "machine-fold-Studio");
  const glyph = () => fold().childrenList[0];
  assert.match(glyph().icon, /chevron-down\.svg$/);
  row.handlers.on_hover(true, ui.cx);
  assert.deepEqual(heading().childrenList[2].styles.text_color, [ui.t.foreground]);
  assert.deepEqual(glyph().styles.text_color, [ui.t.foreground]);

  const click = (button, parent) => {
    let stopped = false;
    const cx = { ...ui.cx, stop_propagation: () => { stopped = true; } };
    find(frame(), button).handlers.on_click({}, cx);
    if (!stopped) find(frame(), parent).handlers.on_click({}, cx);
    assert.ok(stopped, button);
  };
  row.handlers.on_click({}, ui.cx);
  assert.match(glyph().icon, /chevron-right\.svg$/);
  click("machine-add-Studio", "machine-Studio");
  assert.equal(ui.runs.at(-1)[1].machine, "Studio");
  click("machine-logout-Studio", "machine-Studio");
  assert.equal(ui.overlays.at(-1).mod, "machine-add");
  assert.equal(ui.view.folded.has("Studio"), true);
  click("machine-fold-Studio", "machine-Studio");
  assert.equal(ui.view.folded.has("Studio"), false);
  ui.view.reconnect = () => { ui.runs.push(["reconnect"]); };
  click("machine-connect-Repair", "machine-Repair");
  assert.equal(ui.runs.at(-1)[0], "reconnect");
  ui.view.close();
});

test("Machine OS normalizes local platforms, distro families and shell output", async () => {
  let platform;
  const ui = await fixture({ host: { window: () => ({ active: true, platform }) } });
  for (const [raw, expected] of [["macos", "macos"], ["Darwin", "macos"], ["Linux", "linux"], ["Windows", "windows"], ["win32", "windows"], [undefined, "macos"]]) {
    platform = raw;
    assert.equal(ui.view.machineOsFor(null).os, expected);
  }
  for (const [raw, os, label] of [
    ["Darwin\n", "macos", "macOS"], ["Linux\r\nubuntu\r\nUbuntu 24.04 LTS\r\n", "ubuntu", "Ubuntu 24.04 LTS"],
    ["Linux\ndebian\n", "debian", "Debian"], ["Linux\narch\n", "arch", "Arch Linux"],
    ["Linux\nfedora\n", "fedora", "Fedora"], ["Linux\nnixos\n", "nixos", "NixOS"],
    ["Linux\ncustom\nCustom Linux\n", "linux", "Custom Linux"], ["Linux\n\n", "linux", "Linux"],
    ["\r\nMicrosoft Windows [Version 10.0.26100]\r\n", "windows", "Windows"], ["FreeBSD", "unknown", "Remote"],
  ]) {
    const result = ui.parseMachineOs(raw);
    assert.deepEqual([result.os, result.label], [os, label]);
  }
  assert.equal(ui.normalizeMachineOs("__proto__").os, "unknown");
});

test("Machine OS restores offline cache, prunes removed hosts and only repaints changed OS labels", async () => {
  const cache = { Studio: { os: "ubuntu", label: "Ubuntu 24.04", machineId: "1" }, Removed: { os: "arch", label: "Arch Linux", machineId: "2" } };
  const storage = new Map([[osKey, JSON.stringify(cache)]]);
  const calls = [];
  let isChecking = true;
  const ui = await fixture({
    storage,
    host: {
      checking: () => isChecking,
      exec: (...args) => { calls.push(args); return { code: 0, stdout: "Linux\nubuntu\nUbuntu 24.04\n" }; },
    },
  });
  ui.other.machine = "Studio";
  const tooltip = () => find(ui.render(), "machine-os-Studio").styles.tooltip[0];
  assert.equal(tooltip(), "Ubuntu 24.04 · Offline");
  const tick = async state => {
    ui.setMachines([{ name: "Studio", id: "1", state }]);
    ui.view.refreshMachines(ui.cx);
    await idle();
  };
  let paints = 0;
  ui.cx.notify = () => paints++;
  await tick("asleep");
  assert.equal(tooltip(), "Ubuntu 24.04 · Offline (asleep)");
  isChecking = false;
  await tick("connected");
  await tick("connected");
  assert.equal(calls.length, 1);
  assert.equal(paints, 2);
});

test("Machine badges and accessible tooltips follow OS, connection state and theme tokens", async () => {
  const themes = new URL("../../../themes/", import.meta.url);
  for (const [theme, solid] of [["echo-dark", false], ["echo-light", false], ["echo-contrast-dark", false], ["echo-contrast-light", false], ["echo-dark", true]]) {
    const { colors, ansi } = JSON.parse(readFileSync(new URL(`${theme}.json`, themes), "utf8"));
    const tokens = { ...colors, ansi1: ansi[1], ansi2: ansi[2], ansi3: ansi[3] };
    const ui = await fixture({
      tokens,
      host: {
        machines: () => [{ name: "Loading", layout: "loading" }],
        settings: () => ({ dark: theme.endsWith("dark"), theme, zoom: 1 }),
      },
    });
    if (solid) ui.settings.set(ui.hig.transparencyKey, true);
    ui.view.machines = [
      { name: "Live", state: "connected", os: "ubuntu" },
      { name: "Asleep", state: "asleep", os: "debian" },
      { name: "Loading", state: "offline", os: "linux" },
      { name: "Pending", state: "connecting" },
      { name: "Login", state: "needs_login", why: "SSH session expired" },
      { name: "Down", state: "unreachable", why: "No route" },
      { name: "Repair", state: "unreachable", why: 'a different core answers there ("new")' },
    ];
    const frame = ui.render();
    const badge = (name, expected, color) => {
      const icon = find(frame, `machine-os-${name}`);
      const dot = find(icon, `machine-status-${name}`);
      assert.deepEqual(icon.styles.tooltip, [expected]);
      assert.deepEqual(dot.styles.bg, [color ?? ui.t.surface]);
      return icon.childrenList[0];
    };
    assert.match(badge("", "macOS · Online", ui.t.ansi2).icon, /os-macos\.svg$/);
    assert.deepEqual(badge("Live", "Ubuntu · Online", ui.t.ansi2).styles.size, [14]);
    badge("Asleep", "Debian · Offline (asleep)");
    badge("Loading", "Linux · Connecting…", ui.t.ansi3);
    badge("Pending", "Remote · Connecting…", ui.t.ansi3);
    badge("Login", "Remote · Needs login (needs_login: SSH session expired)", ui.t.blocked ?? ui.t.ansi1);
    badge("Repair", 'Remote · Needs connection (unreachable: a different core answers there ("new"))', ui.t.blocked ?? ui.t.ansi1);
    assert.equal(badge("Down", "Remote · Offline (unreachable: No route)").icon, "mods/echo-icons/ui/server.svg");
  }
});

test("Radar shows a pinned middle agent's blocked headless descendant", async () => {
  const ui = await fixture();
  ui.agentList.push(
    { address: "root", space: "main", pane: "p-root", status: "working" },
    { address: "mid", space: "main", pane: "p-mid", status: "working", pinned: true },
  );
  ui.terminalList.push(
    { address: "mid", parent: "root", state: "live", status: "working" },
    { address: "leaf", parent: "mid", state: "live", status: "blocked" },
  );
  const radar = find(ui.render(), "radar-mid");
  assert.ok(descendants(radar).some(el => el.styles.tooltip?.[0] === "Parent: Working · Family: Needs You"));
  assert.ok(descendants(radar).some(el => el.nodeType === "svg" && el.icon.endsWith("/warning.svg")));
  assert.equal(find(radar, "working-activity-radar-mid"), undefined);
  ui.terminalList.pop();
  assert.ok(find(ui.render(), "working-activity-radar-mid"));
  ui.view.close();
});

test("Pinned sub-agents with grandchildren never duplicate element IDs or FocusHandles across Radar and tree", async () => {
  const ui = await fixture({ checking: false });
  ui.agentList.push(
    { address: "root", space: "main", space_name: "Main", tab: "terminal", status: "working", seq: 1 },
    { address: "mid", space: "main", space_name: "Main", tab: "terminal", status: "working", pinned: true, seq: 2 },
  );
  ui.terminalList.push(
    { address: "root", state: "live", status: "working" },
    { address: "mid", parent: "root", state: "live", status: "working", name: "Pinned Mid" },
    { address: "leaf", parent: "mid", state: "live", status: "working", name: "Shared Leaf" },
  );
  ui.view.agentsList.syncFocus(ui.cx);
  const frame = ui.render();
  const ids = descendants(frame).map(el => el.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, "every element ID in the unified sidebar must be unique");
  const tracked = descendants(frame).map(el => el.styles.track_focus?.[0]).filter(Boolean);
  assert.equal(new Set(tracked).size, tracked.length, "no FocusHandle is tracked twice in one render");
  assert.ok(find(frame, "radar-mid"), "pinned subagent surfaces in T2 Radar");
  assert.ok(find(frame, "sub-mid"), "pinned subagent stays nested under root in the tree");
  assert.ok(find(frame, "sub-leaf"), "grandchild renders cleanly under mid");
  ui.view.close();
});

test("Machine OS icons ship as monochrome SVG geometry", () => {
  const folder = new URL("../icons/", import.meta.url);
  const osNames = ["arch", "debian", "fedora", "linux", "macos", "nixos", "ubuntu", "windows"];
  assert.deepEqual(readdirSync(folder).sort(), osNames.map(os => `os-${os}.svg`));
  for (const os of osNames) {
    const source = readFileSync(new URL(`os-${os}.svg`, folder), "utf8");
    assert.match(source, /^<svg\b[^>]*viewBox="0 0 24 24"[^>]*>\s*(?:<(?:path|circle|rect)\b[^>]*\/>\s*)+<\/svg>\s*$/);
    assert.match(source, /(?:fill|stroke)="currentColor"/);
  }
});

test("Sidebar exit releases detached scrollbar thumbs after render", async () => {
  const ui = await fixture();
  let rendering = false;
  const entities = [];
  ui.cx.new = () => {
    const thumb = {
      releases: 0,
      release() {
        assert.equal(rendering, false, "render cannot release a retained thumb");
        this.releases++;
      },
    };
    entities.push(thumb);
    return thumb;
  };
  const spaces = ui.view;
  ui.hig.trackScrollThumb(spaces, "glass-spaces-list", spaces.scroll, ui.cx);
  const [spacesThumb] = entities;
  ui.settings.set(ui.hig.sidebarMotionKey, { kind: "exit", serial: 1 });
  rendering = true;
  try { spaces.render(ui.cx); } finally { rendering = false; }
  assert.equal(spaces._scrollThumbState.size, 0);
  assert.equal(spacesThumb.releases, 0);

  const timers = ui.afters.filter(timer => timer.options?.owner === null);
  assert.equal(timers.length, 1);
  timers[0].cb(ui.cx);
  assert.equal(spacesThumb.releases, 1);
  spaces.close();
});

test("Unified sidebar never calls cx.focus_handle() during render(); focusPrimeTimer, checkNew, and close() manage handles safely", async () => {
  const ui = await fixture({ checking: false });
  ui.settings.set("layout", "echo");
  ui.spaces.push({ id: "extra", name: "Extra", folder: "/extra", tabs: [{ id: "t-extra" }] });
  ui.agentList.push({
    address: "ag1", space: "main", space_name: "Main", tab: "terminal", pane: "p1",
    status: "working", title: "Parent Agent", seq: 1,
  });
  ui.terminalList.push(
    { address: "ag1", state: "live", status: "working" },
    { address: "sub1", parent: "ag1", state: "live", status: "working", name: "Sub One" },
  );

  let frame = ui.view.render(ui.cx);
  assert.ok(find(frame, "ag-ag1"));
  assert.ok(find(frame, "sub-sub1"));
  assert.equal(find(frame, "ag-ag1").styles.tab_stop, undefined, "no handle allocated synchronously during render");
  assert.ok(ui.view.agentsList.focusPrimeTimer, "schedules 0ms focusPrimeTimer when keys are missing");

  ui.view.agentsList.focusPrimeTimer.cb(ui.cx);
  assert.ok(ui.view.agentsList.rowFocus.has("ag:ag1"));
  assert.ok(ui.view.agentsList.rowFocus.has("sub:sub1"));

  frame = ui.view.render(ui.cx);
  assert.deepEqual(find(frame, "ag-ag1").styles.tab_stop, [true]);
  assert.deepEqual(find(frame, "sub-sub1").styles.tab_stop, [true]);

  find(frame, "ag-ag1").handlers.on_key_down({ keystroke: "enter", is_held: false }, ui.cx);
  find(frame, "sub-sub1").handlers.on_key_down({ keystroke: "space", is_held: false }, ui.cx);
  assert.equal(ui.runs.some(([cmd, args]) => cmd === "pane.focus" && args?.pane === "p1"), true);
  assert.equal(ui.overlays.length, 1);

  ui.view.close();
  assert.equal(ui.focusHandles.every(h => h.released), true, "close() releases every FocusHandle");
});

test("checkNew defers polling during seed and glide and resumes immediately on settlement", async () => {
  let paneReads = 0, machineReads = 0;
  const ui = await fixture({
    host: {
      panes: () => { paneReads++; return ui.panes; },
      machines: () => { machineReads++; return []; },
    },
  });
  const reads = () => [ui.spaceReads(), paneReads, machineReads];
  const poll = () => ui.view.checkNew(ui.cx);
  const { reveal } = ui.view;
  const before = reads();
  reveal.pendingSeed = {};
  poll();
  assert.deepEqual(reads(), before);
  reveal.pendingSeed = null;
  reveal.anim = { settled: false };
  poll();
  assert.deepEqual(reads(), before);
  reveal.anim.settled = true;
  poll();
  assert.deepEqual(reads(), before.map(n => n + 1));
  ui.view.close();
});

test("Unified sidebar keeps host calls O(1) across growing spaces and agents", async () => {
  const counts = { shared: 0, systemShared: 0, window: 0, settings: 0, setAgentOrder: 0 };
  const sharedStore = new Map([
    ["echo.system", { reduceMotion: false, reduceTransparency: false, increaseContrast: false }],
  ]);
  let winActive = true;
  const ui = await fixture({
    host: {
      shared: key => {
        counts.shared++;
        if (key === "echo.system") counts.systemShared++;
        return sharedStore.get(key);
      },
      setShared: (key, value) => { sharedStore.set(key, value); },
      window: () => { counts.window++; return { active: winActive, visible: true, platform: "macos" }; },
      settings: () => { counts.settings++; return { dark: true, zoom: 1 }; },
      setAgentOrder: () => { counts.setAgentOrder++; },
    },
  });

  const addWorkload = (from, count) => {
    for (let i = from; i < from + count; i++) {
      const id = `sp-${i}`, tab = `tb-${i}`, folder = `/work/p${i}`;
      ui.spaces.push({ id, name: `Project ${i}`, folder, active: false, tabs: [{ id: tab, name: `Tab ${i}`, named: true }] });
      ui.panes.push({ pane: `pane-${i}`, terminal: `t-${i}`, tab, cwd: folder, title: `Tab ${i}` });
      ui.view.git[ui.key(folder)] = i % 3 === 0 ? null : { repo: `repo-${i}`, branch: "dev", name: `repo-${i}`, ahead: 1, behind: 0 };
      for (let j = 0; j < 2; j++) {
        const addr = `ag-${i}-${j}`;
        ui.agentList.push({
          address: addr, pane: `pane-${i}-${j}`, space: id, space_name: `Project ${i}`, tab, tab_name: `Tab ${i}`,
          status: j === 0 ? "idle" : "working", app: "codex",
          program: { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false, agent: true },
          title: `Codex: Task ${i}-${j}`, seq: i * 2 + j + 1, pinned: false, focused: false,
        });
        ui.terminalList.push({ address: addr, state: "live", status: j === 0 ? "idle" : "working" });
      }
    }
    ui.view.syncRowFocus(ui.spaces, ui.cx);
    ui.view.agentsList.syncFocus(ui.cx);
  };

  const measureSteady = (expectedSpaces, expectedAgents, active) => {
    winActive = active;
    ui.view.render(ui.cx);
    ui.view.material.clear();
    ui.view.spaceRows?.effects?.clear();
    ui.view.gitTailMotion?.effects?.clear();
    ui.view.render(ui.cx);
    Object.assign(counts, { shared: 0, systemShared: 0, window: 0, settings: 0, setAgentOrder: 0 });
    const tree = ui.view.render(ui.cx);
    const nodes = descendants(tree);
    const spaceRows = nodes.filter(n => typeof n.id === "string" && n.id.startsWith("space-row-"));
    const agentRows = nodes.filter(n => typeof n.id === "string" && n.id.startsWith("ag-ag-"));
    assert.equal(spaceRows.length, expectedSpaces);
    assert.equal(agentRows.length, expectedAgents);
    assert.equal(counts.setAgentOrder, 0, "unchanged agent order skips redundant setAgentOrder()");
    const springs = nodes.filter(n => Object.keys(n.springs ?? {}).length > 0);
    assert.deepEqual(springs.map(n => n.id).sort(), [
      "filter-label-all", "filter-label-blocked", "filter-label-done", "filter-label-working", "sidebar-filter-all",
      "sidebar-filter-blocked", "sidebar-filter-done", "sidebar-filter-selection", "sidebar-filter-working", "space-selection",
    ]);
    assert.equal(ui.view.agentsList.pinFades.size, 0, "unhovered agents defer pin Crossfade allocation");
    return { ...counts };
  };

  addWorkload(0, 20);
  const smallActive = measureSteady(23, 40, true);
  const smallInactive = measureSteady(23, 40, false);
  addWorkload(20, 30);
  const largeActive = measureSteady(53, 100, true);
  const largeInactive = measureSteady(53, 100, false);

  assert.deepEqual(largeActive, smallActive, "active host calls remain strictly O(1) as spaces/agents grow");
  assert.deepEqual(largeInactive, smallInactive, "inactive host calls remain strictly O(1) as spaces/agents grow");

  const firstRow = find(ui.view.render(ui.cx), "ag-ag-0-0");
  firstRow.handlers.on_hover(true, ui.cx);
  const hovered = ui.view.render(ui.cx);
  assert.ok(find(hovered, "pin-ag-0-0"));
  assert.equal(find(hovered, "pin-slot-ag-0-0-previous"), undefined);
  ui.view.close();
});

test("Cancelled space drag retains NEIGHBOR_SPRING during settle window, clears on reduceMotion or idle", async () => {
  let now = 10_000;
  const ui = await fixture({ clock: class extends Date { static now() { return now; } } });
  ui.other.machine = null;
  let tree = ui.render();
  assert.deepEqual(find(tree, "space-row-other").springs, {}, "idle space rows omit drag springs");
  find(tree, "space-main").handlers["on_mouse_down:left"]({}, ui.cx);
  tree = ui.render();
  find(tree, "glass-spaces-list").handlers.on_mouse_move({ local_position: { y: 110 } }, ui.cx);
  tree = ui.render();
  assert.deepEqual({ ...find(tree, "space-row-other").springs.top }, { response: 220, damping: 0.85 });
  find(tree, "space-main").handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  tree = ui.render();
  assert.deepEqual({ ...find(tree, "space-row-other").springs.top }, { response: 220, damping: 0.85 });
  now += 100;
  tree = ui.render();
  assert.deepEqual({ ...find(tree, "space-row-other").springs.top }, { response: 220, damping: 0.85 });
  ui.settings.set("echo.system", { reduceMotion: true });
  tree = ui.render();
  assert.equal(find(tree, "space-row-other").springs.top, undefined);
  ui.settings.set("echo.system", { reduceMotion: false });
  now += 400;
  tree = ui.render();
  assert.deepEqual(find(tree, "space-row-other").springs, {});
  ui.view.close();
});

test("AgentsList retries setAgentOrder after host error and republishes when another writer overwrites shared order", async () => {
  const published = [];
  let failOnce = true;
  const ui = await fixture({
    host: {
      setAgentOrder: order => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient host write error");
        }
        published.push([...order]);
      },
    },
  });
  ui.agentList.push(
    { address: "a", space: "main", space_name: "Main", tab: "terminal", pane: "p-a", status: "working", seq: 1 },
    { address: "b", space: "main", space_name: "Main", tab: "terminal", pane: "p-b", status: "blocked", seq: 2 },
  );
  // First render fails gracefully without crashing sidebar and does not mark order committed.
  assert.doesNotThrow(() => ui.render());
  assert.deepEqual(published, []);

  ui.render();
  assert.deepEqual(published, [["a", "b"]], "next render retries and commits native order in tree order");
  assert.deepEqual([...ui.settings.get("echo.agent-order")], ["a", "b"]);

  ui.render();
  assert.equal(published.length, 1);

  ui.settings.set("echo.agent-order", ["b", "a"]);
  ui.render();
  assert.deepEqual(published, [["a", "b"], ["a", "b"]], "overwritten shared order triggers native republish");
  ui.view.close();
});

test("AgentsList notifies toast visit only when an active toast exists, for tree and Radar clicks", async () => {
  const ui = await fixture({ checking: false });
  ui.agentList.push({
    address: "t-done", space: "main", space_name: "Main", tab: "terminal", pane: "p-done", status: "done", pinned: true, seq: 1,
  });
  ui.terminalList.push(
    { address: "t-done", state: "live", status: "done", name: "t-done" },
    { address: "t-sub", parent: "t-done", state: "live", status: "done", name: "t-sub" },
  );
  const frame = ui.render();
  const parentRow = find(frame, "ag-t-done");
  const subRow = find(frame, "sub-t-sub");
  const radarRow = find(frame, "radar-t-done");
  assert.ok(parentRow && subRow && radarRow);

  const writesBefore = ui.writes.length;
  parentRow.handlers.on_click({}, ui.cx);
  subRow.handlers.on_click({}, ui.cx);
  assert.equal(ui.writes.length, writesBefore, "no toast-visit shared write when no toast is active");

  ui.settings.set("echo-toast.stack", [{ id: "ov-1", session: "s", bottom: 0, height: 60 }]);
  parentRow.handlers.on_click({}, ui.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.settings.get("echo-toast.visit"))), {
    terminal: "t-done", pane: "p-done", tab: "terminal", space: "main", seq: 1,
  });
  subRow.handlers.on_click({}, ui.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.settings.get("echo-toast.visit"))), {
    terminal: "t-sub", pane: null, tab: null, space: "main", seq: 2,
  });
  radarRow.handlers.on_click({}, ui.cx);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.settings.get("echo-toast.visit"))), {
    terminal: "t-done", pane: "p-done", tab: "terminal", space: "main", seq: 3,
  });
  ui.view.close();
});

test("Red-team regressions: deep guides cap at depth 3, orphan Radar duration/fades persist, narrow remote Radar keeps title readable, persisted folds survive cold startup, and viewport exit notifies hover clear", async () => {
  // 1. Cold startup with empty spaces() must NOT wipe persisted folded Spaces.
  const cold = await fixture({
    checking: false,
    storage: new Map([
      ["echo-spaces.spaces.folded", JSON.stringify(["main", "vps/sp-remote"])],
    ]),
  });
  cold.spaces.splice(0);
  cold.render();
  assert.ok(cold.view.foldedTrees.has("main"), "local folded Space survives initial empty render");
  assert.ok(cold.view.foldedTrees.has("vps/sp-remote"), "remote folded Space survives while remote machine is not yet ready");
  cold.view.close();

  // 2. Depth-5 subagents (expanded via deepFamilies) never get sliced by a Guide #4 (guides cap at level 3, x = 26.5).
  const ui = await fixture({ checking: false });
  let notifies = 0;
  const origNotify = ui.cx.notify;
  ui.cx.notify = () => { notifies++; origNotify?.(); };
  ui.agentList.push(
    { address: "t-root", space: "main", space_name: "Main", tab: "terminal", pane: "p-root", status: "working", seq: 1 },
    { address: "vps/t-rem", space: "main", space_name: "Main", tab: "terminal", pane: "p-rem", status: "blocked", pinned: true, seq: 2 },
  );
  ui.terminalList.push(
    { address: "t-root", state: "live", status: "working", name: "root" },
    { address: "sub-1", parent: "t-root", state: "live", status: "blocked", name: "sub-1" },
    { address: "sub-2", parent: "sub-1", state: "live", status: "working", name: "sub-2" },
    { address: "sub-3", parent: "sub-2", state: "live", status: "working", name: "sub-3" },
    { address: "orphan-blocked", parent: null, state: "live", status: "blocked", name: "orphan-worker" },
  );
  ui.view.agentsList.deepFamilies.add("t-root");

  const frame1 = ui.render();
  const allGuides = descendants(frame1).filter(node => typeof node?.id === "string" && node.id.startsWith("tree-guide-"));
  assert.ok(allGuides.length >= 3, "renders vertical guides for levels 1..3");
  assert.ok(allGuides.every(g => !g.id.startsWith("tree-guide-4-")), "never emits Guide #4 that would cross depth-5 icons");
  assert.ok(allGuides.every(g => g.styles.left[0] <= 8 + 29.5), "all guides stay <= 37.5 px (clear of depth-4/5 pills at 42 px)");
  // Top card renders strictly for pinned agents (never orphan blocked terminals), uses calm glass without a flat stick.
  const radarCard = find(frame1, "sidebar-radar");
  assert.ok(radarCard, "explicitly pinned remote agent renders in top Pinned card");
  assert.equal(radarCard.childrenList.find(el => el.styles.h?.[0] === 1 && el.styles.top?.[0] === 0), undefined, "Pinned card has zero flat 1px horizontal stick");
  assert.equal(find(frame1, "radar-orphan-blocked"), undefined, "orphan blocked terminal does not clutter top Pinned card");

  // 3. Pinned agent keeps tracked duration and retains its statusFade across renders.
  const remoteRadar = find(frame1, "radar-vps/t-rem");
  assert.ok(remoteRadar, "pinned remote agent appears in Pinned card");
  assert.ok(strings(remoteRadar).includes("<1m"), "pinned agent displays tracked duration");
  const fade1 = ui.view.agentsList.statusFades.get("radar-vps/t-rem");
  assert.ok(fade1, "pinned statusFade allocated");
  ui.render();
  assert.equal(ui.view.agentsList.statusFades.get("radar-vps/t-rem"), fade1, "pinned statusFade is not thrashed");

  // 4. Remote Pinned row keeps min_w(44) on title and shrinkable machine chip so 180px narrow sidebars stay legible.
  assert.ok(descendants(remoteRadar).some(n => n?.styles?.min_w?.[0] === 44), "Pinned title reserves min_w(44)");
  assert.ok(descendants(remoteRadar).some(n => strings(n).trim() === "vps" && n?.styles?.flex_initial !== undefined), "remote machine chip shrinks cleanly");

  // 5. Clicking a pinned agent unfolds its folded Space immediately without forcing deepFamilies open.
  ui.view.agentsList.deepFamilies.clear();
  ui.view.foldedTrees.add("main");
  const frame2 = ui.render();
  const notifiesBefore = notifies;
  find(frame2, "radar-vps/t-rem").handlers.on_click({}, ui.cx);
  assert.equal(ui.view.foldedTrees.has("main"), false, "Pinned click unfolds folded Space");
  assert.equal(ui.view.agentsList.deepFamilies.has("t-root"), false, "Pinned click keeps deepFamilies closed");
  assert.ok(notifies > notifiesBefore, "Pinned click calls cx.notify() immediately");

  // 6. Leaving #glass-spaces-list-viewport clears agent & machine hover states and notifies (without double-notifying).
  const frame3 = ui.render();
  ui.view.agentsList.hovered = "t-root";
  ui.view.agentsList.hoveredFocusKey = "ag:t-root";
  ui.view.hoveredMachineRow = "";
  const notifiesBeforeExit = notifies;
  find(frame3, "glass-spaces-list-viewport").handlers.on_hover(false, ui.cx);
  assert.equal(ui.view.agentsList.hovered, null);
  assert.equal(ui.view.hoveredMachineRow, null);
  assert.equal(notifies, notifiesBeforeExit + 1, "exiting viewport notifies once when agent/machine hover was active");

  ui.view.close();
});

test("P1: checkNew does zero idle agent/terminal focus scans and init honors folded Spaces and Machines", async () => {
  let agentReads = 0, terminalReads = 0;
  const storage = new Map([
    ["echo-spaces.spaces.folded", JSON.stringify(["other"])],
    ["echo-spaces.machines.folded", JSON.stringify(["vps"])],
  ]);
  const initialAgents = [
    { address: "ag-main", space: "main", space_name: "Main", tab: "terminal", status: "working", seq: 1 },
    { address: "ag-other", space: "other", space_name: "Other", tab: "t-o", status: "idle", seq: 2 },
    { address: "vps/ag-rem", space: "vps/sp", space_name: "Remote", tab: "t-r", status: "idle", seq: 3 },
  ];
  const initialTerminals = initialAgents.map(a => ({ address: a.address, state: "live", status: a.status }));
  const extraSpace = { id: "vps/sp", name: "Remote", folder: "/srv", machine: "vps", tabs: [] };
  const initialSpaces = [
    { id: "main", name: "Main", folder: "/initial", active: true, tabs: [{ id: "terminal" }] },
    { id: "other", name: "Other", folder: "/plain", tabs: [] },
    extraSpace,
  ];
  const ui = await fixture({
    checking: false,
    storage,
    host: {
      agents: () => { agentReads++; return initialAgents; },
      terminals: () => { terminalReads++; return initialTerminals; },
      spaces: () => initialSpaces,
    },
  });
  assert.equal(ui.view.agentsList.rowFocus.has("ag:ag-main"), true, "visible Space agent receives initial FocusHandle");
  assert.equal(ui.view.agentsList.rowFocus.has("ag:ag-other"), false, "folded Space agent skips initial FocusHandle");
  assert.equal(ui.view.agentsList.rowFocus.has("ag:vps/ag-rem"), false, "folded Machine agent skips initial FocusHandle");

  ui.view.git[JSON.stringify(["vps", "/srv"])] = null;
  ui.view.renderSpaces(ui.t, initialSpaces, ui.panes, ui.cx);
  const handlesBefore = ui.focusHandles.length;
  const releasedBefore = ui.focusHandles.filter(h => h.released).length;
  let notifies = 0;
  ui.cx.notify = () => notifies++;
  agentReads = 0;
  terminalReads = 0;
  for (let i = 0; i < 4; i++) ui.view.checkNew(ui.cx);
  assert.equal(agentReads, 0, "idle checkNew never scans agents()");
  assert.equal(terminalReads, 0, "idle checkNew never scans terminals()");
  assert.equal(ui.focusHandles.length, handlesBefore, "idle checkNew allocates zero FocusHandles");
  assert.equal(ui.focusHandles.filter(h => h.released).length, releasedBefore, "idle checkNew releases zero FocusHandles");
  assert.equal(notifies, 0, "idle checkNew triggers zero extra repaints");
  ui.view.close();
});

test("P2: paintGlassDome caches gradients with a 24-entry FIFO cap and renderSpaces calls machines() once per frame", async () => {
  let machineCalls = 0;
  const ui = await fixture({
    checking: false,
    host: {
      machines: () => { machineCalls++; return [{ name: "vps", layout: "ready" }]; },
    },
  });
  ui.other.machine = "vps";
  ui.view.machines = [{ name: "vps", state: "connected", os: "linux" }];
  ui.view.foldedTrees.add("other");
  ui.agentList.push({ address: "ag-b", space: "other", space_name: "Other", tab: "t", status: "blocked", seq: 1 });
  ui.terminalList.push({ address: "ag-b", state: "live", status: "blocked" });

  machineCalls = 0;
  ui.render();
  assert.equal(machineCalls, 1, "renderSpaces fetches machines() exactly once per frame");

  // Verify paintGlassDome tint-keyed FIFO gradient cache (cap 24).
  const { paintGlassDome } = ui.agentsModule;
  const look = { dark: true, active: true, contrast: false, solid: false, sculpted: true };
  const before = ui.gradientCalls();
  paintGlassDome(element(), look, 9.5, "#aa000120");
  paintGlassDome(element(), look, 9.5, "#aa000120");
  assert.equal(ui.gradientCalls(), before + 1, "repeat tint reuses cached gradient");
  for (let i = 2; i <= 24; i++) {
    paintGlassDome(element(), look, 9.5, `#aa00${String(i).padStart(2, "0")}20`);
  }
  assert.equal(ui.gradientCalls(), before + 24, "24 unique tints fill the cache");
  paintGlassDome(element(), look, 9.5, "#aa000220");
  assert.equal(ui.gradientCalls(), before + 24, "2nd tint remains cached at capacity");
  paintGlassDome(element(), look, 9.5, "#aa002520");
  assert.equal(ui.gradientCalls(), before + 25, "25th tint evicts oldest (FIFO)");
  paintGlassDome(element(), look, 9.5, "#aa000120");
  assert.equal(ui.gradientCalls(), before + 26, "evicted 1st tint rebuilds on re-request");
  ui.view.close();
});

test("P2: Radar overflow preallocates ScrollHandle in init (zero render-time handle allocs), defers hover during wheel scroll, clears on leave, and releases on close", async () => {
  let now = 50_000;
  const ui = await fixture({ checking: false, clock: class extends Date { static now() { return now; } } });
  const scrollHandle = ui.view.agentsList.radarScroll;
  assert.ok(scrollHandle, "radarScroll is allocated in init(), never during render()");
  const handlesAfterInit = ui.scrollHandles.length;
  const pushPinned = n => {
    const addr = `rad-${n}`;
    ui.agentList.push({ address: addr, space: "main", space_name: "Main", tab: "terminal", status: "working", pinned: true, seq: n });
    ui.terminalList.push({ address: addr, state: "live", status: "working" });
  };
  for (let i = 1; i <= 5; i++) pushPinned(i);
  const frame5 = ui.render();
  assert.equal(find(frame5, "sidebar-radar-rows").styles.track_scroll, undefined, "<=5 Pinned items do not attach track_scroll");
  assert.equal(find(frame5, "sidebar-radar-rows").handlers.on_scroll_wheel, undefined);

  pushPinned(6);
  const frame6 = ui.render();
  assert.equal(ui.scrollHandles.length, handlesAfterInit, "6th Pinned item allocates zero native ScrollHandles during render()");
  const rowsEl = find(frame6, "sidebar-radar-rows");
  assert.equal(rowsEl.styles.track_scroll?.[0], scrollHandle);
  assert.deepEqual(rowsEl.styles.max_h, [134], "5 visible rows * 26px + 4 gaps = exact 134px max_h (QA #46)");

  // Hover a Radar row, then wheel-scroll: hover clears and subsequent hover defers during wheel cooldown.
  let notifies = 0;
  ui.cx.notify = () => notifies++;
  find(frame6, "radar-rad-1").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.agentsList.hoveredRadar, "rad-1");

  rowsEl.handlers.on_scroll_wheel({ delta: { y: -12 } }, ui.cx);
  assert.equal(ui.view.agentsList.hoveredRadar, null, "wheel scroll clears hoveredRadar");
  assert.equal(ui.view.agentsList.hoveredFocusKey, null, "wheel scroll clears hoveredFocusKey");

  const notifiesAfterWheel = notifies;
  find(frame6, "radar-rad-2").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.agentsList.hoveredRadar, null, "hover during Radar wheel cooldown is deferred");
  assert.equal(notifies, notifiesAfterWheel, "deferred Radar hover causes zero repaint during wheel scroll");

  // Leaving the Radar card cancels pending deferred hover and clears active Radar hover.
  find(frame6, "sidebar-radar").handlers.on_hover(false, ui.cx);
  assert.equal(ui.view.agentsList._scrollHover?.key ?? null, null, "leaving Radar card cancels deferred scrollHover");

  now += 500;
  find(frame6, "radar-rad-3").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.agentsList.hoveredRadar, "rad-3", "hover resumes immediately after wheel cooldown");
  find(frame6, "sidebar-radar").handlers.on_hover(false, ui.cx);
  assert.equal(ui.view.agentsList.hoveredRadar, null, "leaving Radar card clears hoveredRadar");

  ui.view.close();
  assert.equal(scrollHandle.released, true, "close() releases radarScroll");
});

test("P2 & P3: Auto-scroll defers and restores machine row/button hover on same frame, preserves Radar hover, and guards redundant mouse_down", async () => {
  const ui = await fixture({ checking: false });
  ui.other.machine = "Studio";
  ui.view.machines = [{ name: "Studio", state: "connected", os: "ubuntu" }];
  ui.agentList.push({ address: "ag-1", space: "main", space_name: "Main", tab: "terminal", status: "working", pinned: true, seq: 1 });
  ui.terminalList.push(
    { address: "ag-1", state: "live", status: "working" },
    { address: "sub-1", parent: "ag-1", state: "live", status: "working", name: "Sub" },
  );

  // 1. P3 #6: on_mouse_down("left") is a no-op when FocusHandle is absent or pointerFocusKey already matches.
  let notifies = 0;
  ui.cx.notify = () => notifies++;
  let frame = ui.render();
  find(frame, "radar-ag-1").handlers["on_mouse_down:left"]({}, ui.cx);
  find(frame, "ag-ag-1").handlers["on_mouse_down:left"]({}, ui.cx);
  find(frame, "sub-sub-1").handlers["on_mouse_down:left"]({}, ui.cx);
  assert.equal(notifies, 0, "mouse_down without FocusHandle triggers zero repaints");

  ui.view.agentsList.syncFocus(ui.cx);
  frame = ui.render();
  notifies = 0;
  find(frame, "ag-ag-1").handlers["on_mouse_down:left"]({}, ui.cx);
  assert.equal(notifies, 1, "first mouse_down with FocusHandle suppresses focus ring once");
  find(frame, "ag-ag-1").handlers["on_mouse_down:left"]({}, ui.cx);
  assert.equal(notifies, 1, "repeat mouse_down on same pointerFocusKey skips redundant repaint");

  // 2. P2 #5: Auto-scroll clears & defers hoveredMachineBtn, then restores on settle with same-frame ink.
  ui.view.edges.viewport = 60;
  const startGlide = () => ui.view.reveal.start({ token: ++ui.view.reveal.token, from: 0, to: 120, duration: 240, startDragSeq: 0, lensFrom: null });
  find(frame, "machine-add-Studio").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.hoveredMachineBtn, "machine-add-Studio");
  startGlide();
  const midFrame = ui.render();
  assert.equal(ui.view.hoveredMachineBtn, null, "auto-scroll clears hoveredMachineBtn");
  assert.equal(ui.view.reveal.pendingHover, "machine-add-Studio", "auto-scroll defers hoveredMachineBtn");
  assert.deepEqual(find(midFrame, "machine-add-Studio").childrenList[0].styles.text_color, [ui.t.muted], "button renders unhovered color during glide");

  ui.view.reveal.anim = null;
  const settledBtnFrame = ui.render();
  assert.equal(ui.view.hoveredMachineBtn, "machine-add-Studio", "settle restores hoveredMachineBtn");
  assert.deepEqual(find(settledBtnFrame, "machine-add-Studio").childrenList[0].styles.text_color, [ui.t.foreground], "button renders hovered color on settle frame");

  // 3. Auto-scroll clears & defers hoveredMachineRow, then restores on settle with same-frame ink.
  ui.view.hoveredMachineBtn = null;
  find(settledBtnFrame, "machine-Studio").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.hoveredMachineRow, "Studio");
  startGlide();
  const midRowFrame = ui.render();
  assert.equal(ui.view.hoveredMachineRow, null, "auto-scroll clears hoveredMachineRow");
  assert.equal(ui.view.reveal.pendingHover, "heading-Studio", "auto-scroll defers hoveredMachineRow");
  assert.deepEqual(find(midRowFrame, "machine-Studio").childrenList[2].styles.text_color, [ui.t.muted], "machine row renders unhovered color during glide");

  ui.view.reveal.anim = null;
  const settledRowFrame = ui.render();
  assert.equal(ui.view.hoveredMachineRow, "Studio", "settle restores hoveredMachineRow");
  assert.deepEqual(find(settledRowFrame, "machine-Studio").childrenList[2].styles.text_color, [ui.t.foreground], "machine row renders hovered color on settle frame");

  // 4. Main-list auto-scroll does NOT clobber pinned Radar card hover.
  ui.view.hoveredMachineRow = null;
  find(settledRowFrame, "radar-ag-1").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.agentsList.hoveredFocusKey, "radar:ag-1");
  startGlide();
  ui.render();
  assert.equal(ui.view.agentsList.hoveredFocusKey, "radar:ag-1", "tree auto-scroll preserves pinned Radar hover");
  ui.view.reveal.anim = null;
  ui.view.close();
});

test("G1: Active Space Group crossfades in-place across Spaces on 2 fixed slots, tracks fold/unfold 1:1, omits plain/folded Spaces, and hides during drag", async () => {
  const themesDir = new URL("../../../themes/", import.meta.url);
  for (const [themeName, mode] of [
    ["echo-dark", "regular"],
    ["echo-light", "regular"],
    ["echo-ember", "regular"],
    ["echo-dark", "solid"],
    ["echo-contrast-dark", "contrast"],
    ["echo-dark", "inactive"],
  ]) {
    const { colors, ansi } = JSON.parse(readFileSync(new URL(`${themeName}.json`, themesDir), "utf8"));
    const tokens = { ...colors, ansi1: ansi[1], ansi2: ansi[2], ansi3: ansi[3] };
    const dark = !themeName.includes("light");
    const ui = await fixture({
      checking: false,
      dark,
      active: mode !== "inactive",
      tokens,
      host: { settings: () => ({ dark, theme: themeName, zoom: 1 }) },
    });
    if (mode === "solid") ui.settings.set(ui.hig.transparencyKey, true);
    if (mode === "contrast") ui.settings.set("echo.system", { increaseContrast: true });
    ui.agentList.push(
      { address: "ag-m1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", seq: 1 },
      { address: "ag-o1", space: "other", space_name: "Other", tab: "t-o", pane: "p2", status: "idle", seq: 2 },
    );
    ui.terminalList.push(
      { address: "ag-m1", state: "live", status: "working" },
      { address: "ag-o1", state: "live", status: "idle" },
    );

    const frame = ui.render();
    const card = find(frame, "space-group-slot-0");
    assert.ok(card, `${themeName}/${mode}: active expanded Space renders #space-group-slot-0`);
    assert.deepEqual(card.styles.opacity, [1]);
    // Main (top=38, h=31) + ag-m1 (top=73, h=28) + linked worktree (top=105, h=28) -> span [38..133], GROUP_PAD=3 -> top=35, h=101
    assert.deepEqual(card.styles.ml, [8], "card aligns on OUTER_LEFT=8");
    assert.deepEqual(card.styles.mr, [12], "card aligns on OUTER_RIGHT=12");
    assert.deepEqual(card.styles.top, [35]);
    assert.deepEqual(card.styles.h, [101]);
    assert.deepEqual(card.styles.rounded, [12]);
    assert.deepEqual(card.styles.border_1, []);
    if (mode === "regular") {
      const dome = card.childrenList.find(el => el.styles.inset?.[0] === -1 && el.childrenList.length === 3);
      assert.ok(dome, `${themeName}: sculpted G1 card paints curved-wedge Liquid Glass dome`);
      assert.deepEqual(card.styles.bg, [dark ? ui.hig.withAlpha(tokens.foreground, "0d") : "#ffffff68"]);
    } else if (mode === "inactive") {
      assert.equal(card.childrenList.length, 0, "inactive window flattens specular dome");
    }
    // Active group L1 vertical guide starts at 77 + 2 = 79 (2px corner clearance) and uses subtle accent tint.
    const activeGuide = find(frame, "glass-spaces-list").childrenList.find(
      el => typeof el?.id === "string" && el.id.startsWith("tree-guide-1-") && el.styles.top?.[0] === 79,
    );
    assert.ok(activeGuide, "active Space L1 vertical guide renders with 2px symmetric inset");
    assert.deepEqual(activeGuide.styles.bg, [
      mode === "inactive"
        ? ui.hig.withAlpha(tokens.foreground, dark ? "2e" : "28")
        : ui.hig.withAlpha(tokens.accent, mode === "contrast" ? "cc" : (dark ? "84" : "94")),
    ]);
    ui.view.close();
  }

  // Native in-place crossfade across Spaces (2 fixed slots, zero spring), omission on plain/folded Spaces, and drag hiding.
  const ui = await fixture({ checking: false });
  ui.agentList.push(
    { address: "ag-m1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", seq: 1 },
    { address: "ag-o1", space: "other", space_name: "Other", tab: "t-o", pane: "p2", status: "idle", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-m1", state: "live", status: "working" },
    { address: "ag-o1", state: "live", status: "idle" },
  );
  ui.spaces.push({ id: "plain", name: "Plain", folder: "/plain-only", tabs: [] });
  ui.view.git[ui.key("/plain-only")] = null;

  const f0 = ui.render();
  assert.equal(find(f0, "space-group-slot-0").transitions.opacity.duration, 0, "initial mount snaps slot 0");
  assert.equal(find(f0, "space-group-slot-0").springs.top, undefined, "G1 card never uses a cross-Space spring");

  // Switch active Space from Main -> Other: slot 0 dissolves in-place at Main (140ms ease-in), slot 1 blooms at Other (160ms ease-out).
  ui.main.active = false;
  ui.other.active = true;
  const f1 = ui.render();
  const s0 = find(f1, "space-group-slot-0");
  const s1 = find(f1, "space-group-slot-1");
  assert.deepEqual(s0.styles.opacity, [0], "outgoing slot 0 dissolves in-place");
  assert.deepEqual({ ...s0.transitions.opacity }, { duration: 140, easing: "ease-in" });
  assert.deepEqual(s0.styles.top, [35], "outgoing slot 0 stays anchored at Main");
  assert.deepEqual(s1.styles.opacity, [1], "incoming slot 1 blooms in-place at Other");
  assert.deepEqual({ ...s1.transitions.opacity }, { duration: 160, easing: "ease-out" });
  assert.equal(s1.transitions.top.duration, 0, "cross-Space switch never slides card vertically");

  // Fold Other -> seed frame keeps departing child height > 0 (1:1 fold tracking), prime shrinks G1 with EXIT_MS while dissolving!
  ui.view.toggleWorktree("other", ui.cx);
  const fFoldSeed = ui.render();
  assert.deepEqual(find(fFoldSeed, "space-group-slot-1").styles.opacity, [1], "seed frame keeps G1 visible while departing child has liveH > 0");
  const rowDriver = find(fFoldSeed, `space-rows-refresh-${ui.view.spaceRows.token}`);
  rowDriver.handlers.on_size_change({}, ui.cx);
  ui.afters.at(-1).cb(ui.cx);
  const fFoldPrime = ui.render();
  assert.deepEqual(find(fFoldPrime, "space-group-slot-1").styles.opacity, [0], "collapsed Space dissolves G1 opacity");
  assert.deepEqual({ ...find(fFoldPrime, "space-group-slot-1").transitions.height }, { duration: 140, easing: "ease-in" });
  ui.view.toggleWorktree("other", ui.cx);
  ui.render();

  // Plain active Space (0 children) -> both G1 slots stay opacity 0.
  ui.other.active = false;
  ui.spaces.at(-1).active = true;
  const fPlain = ui.render();
  assert.deepEqual(find(fPlain, "space-group-slot-0").styles.opacity, [0]);
  assert.deepEqual(find(fPlain, "space-group-slot-1").styles.opacity, [0]);

  // Reduce Motion snaps G1 opacity to 0ms.
  ui.settings.set("echo.system", { reduceMotion: true });
  ui.spaces.at(-1).active = false;
  ui.main.active = true;
  const fRm = ui.render();
  assert.equal(find(fRm, "space-group-slot-0").transitions.opacity.duration, 0);
  assert.equal(find(fRm, "space-group-slot-1").transitions.opacity.duration, 0);

  // Dragging hides G1 slots cleanly through dragMotion.
  ui.settings.delete("echo.system");
  ui.render();
  ui.view.pressed = "main";
  ui.view.dragged = true;
  const fDrag = ui.render();
  assert.deepEqual(find(fDrag, "space-group-slot-0").styles.opacity, [0], "Space drag hides G1 slot 0");
  assert.deepEqual(find(fDrag, "space-group-slot-1").styles.opacity, [0], "Space drag hides G1 slot 1");
  ui.view.pressed = null;
  ui.view.dragged = false;
  ui.view.close();
});

test("M1: Concentric Glass Breathing previews inactive groups across 2 fixed ghost slots + synced spine, stays solid across 3px gaps and +N more, and suppresses on scroll/drag/plain", async () => {
  const ui = await fixture({ checking: false });
  ui.agentList.push(
    { address: "ag-m1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", seq: 1 },
    { address: "ag-o1", space: "other", space_name: "Other", tab: "t-o", pane: "p2", status: "idle", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-m1", state: "live", status: "working" },
    { address: "ag-o1", state: "live", status: "idle" },
    { address: "sub-o1", parent: "ag-o1", state: "live", status: "working", name: "Sub Other" },
  );
  ui.spaces.push({ id: "plain", name: "Plain", folder: "/plain-only", tabs: [] });
  ui.view.git[ui.key("/plain-only")] = null;

  const activeHover = tree => {
    const h0 = find(tree, "space-group-hover-0");
    const h1 = find(tree, "space-group-hover-1");
    return (h0?.styles.opacity?.[0] ?? 0) >= (h1?.styles.opacity?.[0] ?? 0) ? h0 : h1;
  };

  const f0 = ui.render();
  assert.deepEqual(find(f0, "space-group-hover-0").styles.opacity, [0], "idle state keeps ghost slot 0 hidden");
  assert.deepEqual(find(f0, "space-group-hover-1").styles.opacity, [0], "idle state keeps ghost slot 1 hidden");

  // 1. Hovering sibling Agent inside active Space keeps active card steady & ghost hidden.
  find(f0, "ag-ag-m1").handlers.on_hover(true, ui.cx);
  const fInside = ui.render();
  assert.deepEqual(activeHover(fInside).styles.opacity, [0], "hover inside active Space keeps ghost hidden");
  assert.deepEqual(find(fInside, "space-group-slot-0").styles.opacity, [1], "active card stays rock-steady");
  find(fInside, "ag-ag-m1").handlers.on_hover(false, ui.cx);

  // 2. Hovering inactive expanded Space header ('other') fades ghost slot to 1.0 (120 ms ease-out) with synced L1 spine!
  find(f0, "space-other").handlers.on_hover(true, ui.cx);
  const fHeader = ui.render();
  const hoverCardHeader = activeHover(fHeader);
  assert.deepEqual(hoverCardHeader.styles.opacity, [1], "inactive Space header hover shows 1.0 ghost card");
  assert.deepEqual({ ...hoverCardHeader.transitions.opacity }, { duration: 120, easing: "ease-out" });
  assert.deepEqual(hoverCardHeader.styles.ml, [8]);
  assert.deepEqual(hoverCardHeader.styles.mr, [12]);
  assert.ok(hoverCardHeader.childrenList.some(c => c.styles.w?.[0] === 1), "ghost hover card paints synced 1px L1 spine inside its opacity layer");

  // 3. Moving into the 3px ROW_GAP (inner pill leaves while outer slot stays hovered) keeps ghost card solid (zero flicker)!
  find(fHeader, "space-row-other").handlers.on_hover(true, ui.cx);
  find(fHeader, "space-other").handlers.on_hover(false, ui.cx);
  const fGap = ui.render();
  assert.deepEqual(activeHover(fGap).styles.opacity, [1], "3px ROW_GAP keeps M1 ghost card solid with zero drop");
  find(fGap, "space-row-other").handlers.on_hover(false, ui.cx);

  // 4. Hovering inactive child Agent ('ag-o1') and Subagent ('sub-o1') softens ghost card to 0.55.
  find(fGap, "ag-ag-o1").handlers.on_hover(true, ui.cx);
  const fAgent = ui.render();
  assert.deepEqual(activeHover(fAgent).styles.opacity, [0.55], "inactive Agent hover softens ghost card to 0.55");
  find(fAgent, "ag-ag-o1").handlers.on_hover(false, ui.cx);
  find(fAgent, "sub-sub-o1").handlers.on_hover(true, ui.cx);
  const fSub = ui.render();
  assert.deepEqual(activeHover(fSub).styles.opacity, [0.55], "inactive Subagent hover softens ghost card to 0.55");

  // 5. Leaving fades out smoothly (90 ms ease-in).
  find(fSub, "sub-sub-o1").handlers.on_hover(false, ui.cx);
  const fLeave = ui.render();
  assert.deepEqual(find(fLeave, "space-group-hover-0").styles.opacity, [0]);
  assert.deepEqual({ ...find(fLeave, "space-group-hover-0").transitions.opacity }, { duration: 90, easing: "ease-in" });

  // 6. Hovering a plain Space (0 children) NEVER lights up ghost slots.
  find(fLeave, "space-plain").handlers.on_hover(true, ui.cx);
  assert.deepEqual(activeHover(ui.render()).styles.opacity, [0], "plain inactive Space skips ghost group card");
  find(fLeave, "space-plain").handlers.on_hover(false, ui.cx);

  // 7. Space mouse_down (before drag) renders tactile press dip (t.selected) and clears ghost card.
  find(fLeave, "space-other").handlers.on_hover(true, ui.cx);
  ui.render();
  find(fLeave, "space-other").handlers["on_mouse_down:left"]({}, ui.cx);
  const fPressed = ui.render();
  assert.deepEqual(activeHover(fPressed).styles.opacity, [0], "mouse_down suppresses ghost card");
  const pressDip = find(fPressed, "space-other").childrenList.find(el => el.styles.bg?.[0] === ui.t.selected);
  assert.ok(pressDip, "Space mouse_down shows tactile press dip before drag");
  ui.view.pressed = null;

  // 8. Clicking activates the hovered Space and clears ghost slot immediately (no stale ghost behind active card).
  ui.main.active = false;
  ui.other.active = true;
  const fActivated = ui.render();
  assert.equal(ui.view.hoverSlotState.some(s => s?.id === "other"), false, "promoting hovered Space clears its ghost slot immediately");
  assert.deepEqual(activeHover(fActivated).styles.opacity, [0]);

  // 9. Reduce Motion snaps hover fade duration to 0.
  find(fActivated, "space-main").handlers.on_hover(true, ui.cx);
  ui.settings.set("echo.system", { reduceMotion: true });
  assert.equal(activeHover(ui.render()).transitions.opacity.duration, 0, "Reduce Motion snaps hover fade");
  ui.view.close();
});

test("Straight vertical tree guides stay symmetrically inset 2px from child row bounds to clear G1 corners", async () => {
  const ui = await fixture({ checking: false });
  // Remove linked worktree so Main has a single child Agent, and Other has Agent + Subagent.
  ui.spaces.splice(1, 1);
  ui.agentList.push(
    { address: "ag-single", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "idle", seq: 1 },
    { address: "ag-parent", space: "other", space_name: "Other", tab: "t-o", pane: "p2", status: "working", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-single", state: "live", status: "idle" },
    { address: "ag-parent", state: "live", status: "working" },
    { address: "sub-child", parent: "ag-parent", state: "live", status: "idle", name: "Child" },
  );

  const frame = ui.render();
  const guides = find(frame, "glass-spaces-list").childrenList.filter(
    el => typeof el?.id === "string" && el.id.startsWith("tree-guide-"),
  );
  // Layout offsets (TOP_INSET = 4, ROW_GAP = 4, INTER_GROUP_GAP = 6 above each root Space & non-first Machine):
  //   This Mac:   4..32  (slot 32)
  //   Main:       42..73 (gap 6 + slot 35)
  //   ag-single:  77..105 (h=28, slot 32)   <-- Guide #1 inset 2px each end: top=79, h=24!
  //   Other:      115..146 (gap 6 + slot 35)
  //   ag-parent:  150..178 (h=28, slot 32)
  //   sub-child:  182..206 (h=24, slot 28) <-- Other Guide #1 [152..204] (h=52), Guide #2 [184..204] (h=20)!
  const mainGuide = guides.find(g => g.id.startsWith("tree-guide-1-") && g.styles.top?.[0] < 100);
  assert.ok(mainGuide, "single-child Space renders L1 guide");
  assert.deepEqual(mainGuide.styles.top, [79], "L1 guide starts 2px inset from single Agent row top (77+2)");
  assert.deepEqual(mainGuide.styles.h, [24], "L1 guide spans symmetric 2px inset height (28-4)");

  const otherGuide1 = guides.find(g => g.id.startsWith("tree-guide-1-") && g.styles.top?.[0] > 100);
  const otherGuide2 = guides.find(g => g.id.startsWith("tree-guide-2-"));
  assert.deepEqual(otherGuide1.styles.top, [152], "multi-child L1 guide starts 2px inset (150+2)");
  assert.deepEqual(otherGuide1.styles.h, [52], "multi-child L1 guide ends 2px inset from last child bottom (56-4)");
  assert.deepEqual(otherGuide2.styles.top, [184], "subagent L2 guide starts 2px inset (182+2)");
  assert.deepEqual(otherGuide2.styles.h, [20], "subagent L2 guide spans symmetric 2px inset height (24-4)");
  ui.view.close();
});

test("Active Space group card clears the next Machine row and adjacent Machines keep balanced spacing while This Mac stays flush", async () => {
  const ui = await fixture({ checking: false });
  ui.spaces.splice(1, 2); // Keep only Main on This Mac
  ui.agentList.push({ address: "ag-m", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", seq: 1 });
  ui.terminalList.push({ address: "ag-m", state: "live", status: "working" });
  ui.view.machines = [
    { name: "box-a", state: "connected", os: "ubuntu" },
    { name: "box-b", state: "connected", os: "ubuntu" },
  ];
  ui.view.folded.add("box-a");
  ui.view.folded.add("box-b");

  const frame = ui.render();
  const list = find(frame, "glass-spaces-list");
  const slotOf = id => list.childrenList.find(el => find(el, id));

  assert.equal(slotOf("machine-").styles.mt, undefined, "first Machine (This Mac) stays flush without extra top margin");
  assert.deepEqual(slotOf("machine-box-a").styles.mt, [6], "non-first Machine below active Space group gets 6px INTER_GROUP_GAP");
  assert.deepEqual(slotOf("machine-box-b").styles.mt, [6], "adjacent folded/empty Machines keep 6px INTER_GROUP_GAP (+ 4px ROW_GAP = 10px)");

  // Active group card for Main [38..101] + GROUP_PAD(3) -> top=35, h=69, bottom=104.
  // Next Machine (box-a) sits at 32 + 6 + 35 + 32 + 6 = 111 -> 111 - 104 = 7px clear air (never touching!).
  const card = find(frame, "space-group-slot-0");
  assert.deepEqual(card.styles.top, [35]);
  assert.deepEqual(card.styles.h, [69]);
  // Content estimate: topInset(4) + This Mac(32) + gap(6) + Main(35) + ag-m(32) + gap(6) + box-a(32) + gap(6) + box-b(32) + bottomInset(8)
  assert.equal(ui.view.edges.lastEstimatedContent, 4 + 32 + 6 + 35 + 32 + 6 + 32 + 6 + 32 + 8);
  ui.view.close();
});

test("QA regressions (Seams 1-6): P0 hidden-sidebar crash guard, scrollbar maximum>0, narrow compaction, L1 root avatar tint, drag out-of-bounds/Escape, remote Machine hardening, and keyboard modality/accessibility", async () => {
  // 1. P0 (#01): Hidden/exit sidebar phase with active selection never crashes on null travel.
  const ui = await fixture({ checking: false });
  ui.render();
  ui.settings.set(ui.hig.sidebarMotionKey, { kind: "hidden", serial: 42 });
  assert.doesNotThrow(() => ui.render(), "P0: hidden sidebar phase never throws TypeError on null travel");
  ui.settings.set(ui.hig.sidebarMotionKey, { kind: "exit", serial: 43 });
  assert.doesNotThrow(() => ui.render(), "P0: exit sidebar phase never throws TypeError on null travel");
  ui.settings.delete(ui.hig.sidebarMotionKey);

  // 2. Seam 2 (#02, #25, #03, #04, L1, #48c): Scrollbar mounts ONLY when maximum > 0; narrow mode compacts; L1 root avatar keeps accent rim when child is active; contrastSafeFocusColor meets WCAG AA.
  const fWide = ui.render();
  find(fWide, "glass-spaces-list").handlers.on_size_change({ width: 260, height: 600 }, ui.cx);
  find(fWide, "glass-spaces-list-viewport").handlers.on_hover(true, ui.cx);
  assert.equal(ui.view.edges.maximum, 0);
  assert.equal(find(ui.render(), "glass-spaces-list-native-scrollbar"), undefined, "non-scrollable sidebar never mounts hover scrollbar (#02)");
  find(fWide, "glass-spaces-list").handlers.on_size_change({ width: 190, height: 40 }, ui.cx);
  assert.ok(ui.view.edges.maximum > 0, "measureViewport tracks height & width (#25)");
  assert.ok(find(ui.render(), "glass-spaces-list-native-scrollbar"), "scrollable hovered sidebar mounts scrollbar");

  // L1 root Space avatar keeps sculpted accent rim when child Worktree is active!
  ui.main.active = false;
  ui.worktree.active = true;
  const fWtActive = ui.render();
  const rootBadge = descendants(find(fWtActive, "space-main")).find(el => el.styles.size?.[0] === 18);
  assert.ok(rootBadge?.styles?.border_1, "root Space avatar keeps sculpted accent rim when linked Worktree is active (L1)");

  // Narrow < 215px omits 3-icon overlapping subagent summary cluster (#04).
  ui.agentList.push({ address: "ag-nar", space: "main", space_name: "Main", tab: "terminal", status: "working", seq: 1 });
  ui.terminalList.push(
    { address: "ag-nar", state: "live", status: "working" },
    { address: "sub-n1", parent: "ag-nar", state: "live", status: "working", name: "n1" },
    { address: "sub-n2", parent: "ag-nar", state: "live", status: "working", name: "n2" },
  );
  ui.view.agentsList.folded.add("ag-nar");
  const fNarrow = ui.render();
  const foldNarrow = find(fNarrow, "fold-ag-nar");
  assert.ok(strings(foldNarrow).includes("+2"), "narrow mode keeps +2 count");
  assert.equal(descendants(foldNarrow).some(el => el.styles.rounded?.[0] === 8 && el.styles.size?.[0] === 16), false, "narrow mode drops 3-icon overlap cluster");

  // contrastSafeFocusColor guarantees >= 4.5:1 in High Contrast light/dark (#48c).
  const { contrastSafeFocusColor } = ui.agentsModule;
  const hcLight = contrastSafeFocusColor({ accent: "#cce4ff", sidebarBg: "#ffffff", foreground: "#000000" }, { dark: false, contrast: true });
  assert.notEqual(hcLight, "#cce4ff", "low-contrast light accent upgraded for WCAG AA");
  const hcDark = contrastSafeFocusColor({ accent: "#1b2436", sidebarBg: "#121216", foreground: "#ffffff" }, { dark: true, contrast: true });
  assert.notEqual(hcDark, "#1b2436", "low-contrast dark accent upgraded for WCAG AA");

  // 3. Seam 3 (#16): Hovering "+N more" keeps M1 ghost hover solid on inactive Space.
  ui.main.active = true;
  ui.worktree.active = false;
  ui.view.agentsList.folded.delete("ag-nar");
  find(ui.render(), "glass-spaces-list").handlers.on_size_change({ width: 260, height: 600 }, ui.cx);
  ui.view.spaceRows.effects.clear();
  ui.render();
  ui.agentList.push({ address: "ag-deep", space: "other", space_name: "Other", tab: "t-o", status: "idle", seq: 2 });
  ui.terminalList.push(
    { address: "ag-deep", state: "live", status: "idle" },
    { address: "d1", parent: "ag-deep", state: "live", status: "idle", name: "d1" },
    { address: "d2", parent: "d1", state: "live", status: "idle", name: "d2" },
    { address: "d3", parent: "d2", state: "live", status: "idle", name: "d3" },
  );
  ui.view.agentsList.syncFocus(ui.cx);
  const fMore = ui.render();
  const moreRow = find(fMore, "family-more-ag-deep");
  assert.ok(moreRow && moreRow.styles.track_focus, "+N more row receives managed FocusHandle for native Tab");
  moreRow.handlers.on_hover(true, ui.cx);
  const fMoreHover = ui.render();
  const ghostOp = Math.max(find(fMoreHover, "space-group-hover-0").styles.opacity[0], find(fMoreHover, "space-group-hover-1").styles.opacity[0]);
  assert.equal(ghostOp, 0.55, "hovering +N more maintains M1 ghost card (#16)");
  moreRow.handlers.on_hover(false, ui.cx);

  // 4. Seam 4 (#29, #32): Horizontal out-of-bounds release cancels drag; Escape cancels active drag.
  const fDragBase = ui.render();
  find(fDragBase, "space-main").handlers["on_mouse_down:left"](
    { position: { x: 40, y: 50 }, bounds: { x: 10, y: 35, width: 220, height: 31 } },
    ui.cx,
  );
  const vpDrag = find(ui.render(), "glass-spaces-list-viewport");
  vpDrag.handlers.on_window_mouse_move({ position: { x: 40, y: 220 }, pressed_button: "left" }, ui.cx);
  assert.equal(ui.view.over, "other");
  // Move horizontally far outside sidebar into terminal pane (x = 400) -> over becomes null, release does NOT emit space.move!
  ui.runs.length = 0;
  vpDrag.handlers["on_window_mouse_up:left"]({ position: { x: 400, y: 220 } }, ui.cx);
  assert.equal(ui.runs.some(([c]) => c === "space.move"), false, "horizontal out-of-sidebar release cancels drop (#29)");

  // Escape cancels drag cleanly (#32).
  find(ui.render(), "space-main").handlers["on_mouse_down:left"](
    { position: { x: 40, y: 50 }, bounds: { x: 10, y: 35, width: 220, height: 31 } },
    ui.cx,
  );
  find(ui.render(), "glass-spaces-list-viewport").handlers.on_window_mouse_move({ position: { x: 40, y: 220 }, pressed_button: "left" }, ui.cx);
  assert.equal(ui.view.dragged, true);
  find(ui.render(), "space-main").handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  assert.equal(ui.view.pressed, null, "Escape cancels active Space drag (#32)");
  assert.equal(ui.view.dragged, false);

  // 5. Seam 5 (#37, #38, #36): Remote machines named "constructor" / "null" are safe; repair.error shows inline Retry; plain Space auto-unfolds folded Machine.
  ui.spaces.push({ id: "constructor/sp1", name: "ProtoSafe", folder: "/srv", machine: "constructor", tabs: [] });
  ui.view.machines = [{ name: "constructor", state: "unreachable", why: 'a different core answers there ("x")' }];
  ui.view.reconnecting.constructor = { machine: { name: "constructor" }, busy: false, error: "SSH timeout" };
  const fMach = ui.render();
  assert.ok(find(fMach, "machine-error-constructor"), "repair.error renders inline under Machine header (#38)");
  assert.ok(strings(find(fMach, "machine-connect-constructor")).includes("Retry"));
  delete ui.view.reconnecting.constructor;
  ui.view.machines = [{ name: "constructor", state: "connected", os: "linux" }];
  ui.view.folded.add("constructor");
  ui.render();
  ui.main.active = false;
  ui.spaces.at(-1).active = true;
  ui.render();
  assert.equal(ui.view.folded.has("constructor"), false, "activating plain Space under folded Machine auto-unfolds Machine (#36)");

  // 6. Seam 6 (#34, #42, #43): Running filter keyboard navigation stays within visible list; Left/Right fold Space & Agent; Filter tabs focusable.
  ui.main.active = true;
  ui.spaces.at(-1).active = false;
  ui.spaces.push({ id: "empty-idle", name: "EmptyIdle", folder: "/empty", tabs: [] });
  ui.view.git[ui.key("/empty")] = null;
  const fTabs = ui.render();
  const activeTab = find(fTabs, "sidebar-filter-working");
  assert.ok(activeTab.styles.track_focus && activeTab.styles.tab_stop?.[0], "Running filter tab is natively focusable (#42)");
  activeTab.handlers.on_key_down({ keystroke: "enter" }, ui.cx);
  ui.render();
  ui.runs.length = 0;
  ui.view.navigate("next-space");
  assert.notEqual(ui.runs.at(-1)?.[1]?.id, "empty-idle", "Running-filtered next-space skips hidden empty Spaces (#34)");

  find(ui.render(), "sidebar-filter-all").handlers.on_click({}, ui.cx);
  // Left/Right arrow folds & unfolds Agent subagents (#42).
  const fKeys = ui.render();
  find(fKeys, "ag-ag-nar").handlers.on_key_down({ keystroke: "arrowleft" }, ui.cx);
  assert.equal(ui.view.agentsList.folded.has("ag-nar"), true, "ArrowLeft folds open Agent family");
  find(ui.render(), "ag-ag-nar").handlers.on_key_down({ keystroke: "arrowright" }, ui.cx);
  assert.equal(ui.view.agentsList.folded.has("ag-nar"), false, "ArrowRight unfolds folded Agent family");

  ui.view.close();
});

test("Empirical QA regressions: unfold tweens active card & guides 1:1 without snap overlap, and shrinking list resets stranded native scroll", async () => {
  // 1. Unfold seeds 1-row card + 0-height vertical guide on Frame 0, then tweens both height 1:1 (180ms ease-out) on Frame 1.
  const ui = await fixture({ checking: false });
  ui.agentList.push(
    { address: "ag-m1", space: "main", space_name: "Main", tab: "terminal", pane: "p1", status: "working", seq: 1 },
    { address: "ag-m2", space: "main", space_name: "Main", tab: "t2", pane: "p2", status: "idle", seq: 2 },
  );
  ui.terminalList.push(
    { address: "ag-m1", state: "live", status: "working" },
    { address: "ag-m2", state: "live", status: "idle" },
  );
  ui.view.foldedTrees.add("main");
  ui.render(); // Initial settled folded state (Main has count=1, no active card yet)

  // Click unfold on Main -> Frame 0 (seed): entering children have slot=0; card seeds at collapsed 1-row height (37) and guide seeds at h=0!
  ui.view.toggleWorktree("main", ui.cx);
  const fSeed = ui.render();
  const cardSeed = find(fSeed, "space-group-slot-0");
  assert.ok(cardSeed, "unfold seed mounts #space-group-slot-0 at collapsed 1-row pose");
  assert.deepEqual(cardSeed.styles.opacity, [0]);
  assert.deepEqual(cardSeed.styles.h, [37], "seed card height matches collapsed 1-row Space (31 + 2*GROUP_PAD)");
  const guideSeed = find(fSeed, "tree-guide-1-main");
  assert.ok(guideSeed, "unfold seed mounts #tree-guide-1-main anchor");
  assert.deepEqual(guideSeed.styles.h, [0], "seed vertical guide starts at height 0 (never shoots ahead of rows)");
  assert.deepEqual(guideSeed.styles.opacity, [0]);
  assert.deepEqual({ ...guideSeed.transitions.height }, { duration: 0, easing: "ease-out" },
    "seed vertical guide registers 0ms height transition on Frame 0 so GPUI animates Frame 1");
  assert.deepEqual({ ...guideSeed.transitions.opacity }, { duration: 0, easing: "ease-out" },
    "seed vertical guide registers 0ms opacity transition on Frame 0");

  // Prime Frame 1 -> both card and guide transition height 1:1 with RefreshRows (180ms ease-out), NEVER snapping with duration 0!
  const rowDriver = find(fSeed, `space-rows-refresh-${ui.view.spaceRows.token}`);
  assert.ok(rowDriver);
  rowDriver.handlers.on_size_change({}, ui.cx);
  ui.afters.at(-1).cb(ui.cx);
  const fPrime = ui.render();
  const cardPrime = find(fPrime, "space-group-slot-0");
  assert.deepEqual(cardPrime.styles.opacity, [1]);
  assert.equal(cardPrime.styles.h[0] > 37, true);
  assert.deepEqual({ ...cardPrime.transitions.height }, { duration: 180, easing: "ease-out" },
    "unfold card height tweens 1:1 with RefreshRows (ENTER_MS=180 ease-out) instead of snapping");
  const guidePrime = find(fPrime, "tree-guide-1-main");
  assert.ok(guidePrime && guidePrime.styles.h[0] > 0);
  assert.deepEqual({ ...guidePrime.transitions.height }, { duration: 180, easing: "ease-out" },
    "unfold vertical guide height tweens 1:1 with RefreshRows (ENTER_MS=180 ease-out)");

  // 2. Stranded native scroll after list shrinks back to fit viewport snaps target back to top=0,
  // calls scroll_to_item(0), and mounts target at h=1 (never inflating padded content_size by 12 px).
  ui.view.spaceRows.effects.clear();
  let nativeOffsetY = -12;
  let contentH = 420;
  let viewportH = 120;
  ui.view.scroll.offset = () => ({ y: nativeOffsetY });
  ui.view.scroll.content_size = () => ({ height: contentH });
  ui.view.scroll.viewport_size = () => ({ height: viewportH });
  find(ui.render(), "glass-spaces-list").handlers.on_size_change({ width: 244, height: viewportH }, ui.cx);
  ui.render(); // Establishes overflow (hadScrollRange = true) while scrolled down 12px
  ui.view.reveal.manuallyScrolled = true;
  ui.scrolled.length = 0;

  // Shrink content below viewport even while GPUI native content_size stays 12 px stale and offset sits at y = -12!
  contentH = 412;
  viewportH = 400;
  find(ui.render(), "glass-spaces-list").handlers.on_size_change({ width: 244, height: viewportH }, ui.cx);
  ui.scrolled.length = 0;
  const fShrunk = ui.render();
  assert.deepEqual(ui.scrolled, [0], "shrinking list with stranded native scroll calls scroll_to_item(0)");
  assert.deepEqual(find(fShrunk, "space-target").styles.top, [0], "target resets to top=0 so This Mac is never clipped");
  assert.deepEqual(find(fShrunk, "space-target").styles.h, [1], "non-overflowing idle target stays 1px tall so pt+pb cannot inflate native content_size");
  assert.equal(ui.view.reveal.fullTargetMounted, false);
  assert.equal(ui.view.reveal.manuallyScrolled, false, "manual scroll latch clears once content fits viewport");

  // 3. Space rows omit branch labels in gitTail so workspace titles keep full horizontal room (while preserving ahead/behind).
  ui.view.git[ui.key("/current")] = { repo: "repo", name: "Main", branch: "fix/long-feature-branch", ahead: 2, behind: 0 };
  ui.view.git[ui.key("/linked")] = { repo: "repo", linked: true, name: "Main", branch: "qa-branch", ahead: 0, behind: 1 };
  const fNoBranch = ui.render();
  assert.equal(strings(find(fNoBranch, "space-main")).includes("fix/long-feature-branch"), false,
    "root Space row hides git branch label");
  assert.equal(strings(find(fNoBranch, "space-main")).includes("↑2"), true,
    "root Space row retains ahead indicator");
  assert.equal(strings(find(fNoBranch, "space-linked")).includes("qa-branch"), false,
    "linked worktree Space row hides git branch label");
  assert.equal(strings(find(fNoBranch, "space-linked")).includes("↓1"), true,
    "linked worktree Space row retains behind indicator");

  ui.view.close();
});
