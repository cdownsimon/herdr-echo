import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHostEnv, find, findAll, flushMicrotasks, ok } from "./e2e/harness.mjs";

const textOf = (el) => {
  if (el == null) return "";
  if (typeof el === "string" || typeof el === "number") return String(el);
  return (el.childrenList ?? []).map(textOf).join("");
};

test("Picker discoverMods caches per (fs, home) with 15s TTL, isolates homes, avoids caching transient failures, and preserves unsettled entries at capacity", async () => {
  const env = createHostEnv();
  const pk = await env.mount("echo-picker", {});
  const { discoverMods } = await pk.evaluateFile("palette.js");

  let readdirCalls = 0, readFileCalls = 0, failDir = true;
  const fakeFs = {
    async readdir(root) {
      readdirCalls++;
      if (failDir) throw new Error("ENOENT");
      if (root === "/home-b/mods") return [{ name: "mod-x", isDirectory: () => true }];
      return [
        { name: "mod-a", isDirectory: () => true },
        { name: "mod-missing", isDirectory: () => true },
      ];
    },
    async readFile(p) {
      readFileCalls++;
      if (p.includes("/home-b/")) return JSON.stringify({ palette: [{ title: "Beta", command: "mod-x.go" }] });
      if (p.includes("mod-a")) return JSON.stringify({ palette: [{ title: "Alpha", command: "mod-a.go" }] });
      const err = new Error("ENOENT: no such file");
      err.code = "ENOENT";
      throw err;
    },
  };

  // Failed readdir must NOT be cached.
  const empty = await discoverMods(fakeFs, "/home-a");
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), { names: [], extras: [] });
  assert.equal(readdirCalls, 1);

  // Recovering succeeds, deduplicates concurrent in-flight callers, and caches expected ENOENT missing mod.json.
  failDir = false;
  const [r1, r2] = await Promise.all([discoverMods(fakeFs, "/home-a"), discoverMods(fakeFs, "/home-a")]);
  assert.equal(readdirCalls, 2);
  assert.equal(readFileCalls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(r1)), {
    names: ["mod-a", "mod-missing"],
    extras: [{ title: "Alpha", command: "mod-a.go" }],
  });
  assert.equal(r1, r2);

  // Different home on the SAME fs must NOT reuse /home-a's cache entry!
  const rHomeB = await discoverMods(fakeFs, "/home-b");
  assert.equal(readdirCalls, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(rHomeB)), {
    names: ["mod-x"],
    extras: [{ title: "Beta", command: "mod-x.go" }],
  });
  assert.equal(await discoverMods(fakeFs, "/home-a"), r1);
  assert.equal(await discoverMods(fakeFs, "/home-b"), rHomeB);
  assert.equal(readdirCalls, 3);

  // Subsequent calls within 15s hit cache (0 additional fs calls).
  env.now += 14_000;
  for (let i = 0; i < 4; i++) assert.equal(await discoverMods(fakeFs, "/home-a"), r1);
  assert.equal(readdirCalls, 3);
  assert.equal(readFileCalls, 3);

  // After 15s TTL expires, reloads fresh from disk.
  env.now += 2_000;
  const r3 = await discoverMods(fakeFs, "/home-a");
  assert.equal(readdirCalls, 4);
  assert.equal(readFileCalls, 5);
  assert.deepEqual(JSON.parse(JSON.stringify(r3)), JSON.parse(JSON.stringify(r1)));

  // Distinct fs object is isolated via WeakMap.
  let otherCalls = 0;
  const otherFs = {
    async readdir() { otherCalls++; return [{ name: "mod-z", isDirectory: () => true }]; },
    async readFile() { return "{}"; },
  };
  const rOther = await discoverMods(otherFs, "/home-a");
  assert.equal(otherCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(rOther.names)), ["mod-z"]);

  // Synchronous throw on first readdir must NOT wedge or cache a rejected/empty entry.
  let syncCalls = 0, syncFail = true;
  const syncFs = {
    readdir() {
      syncCalls++;
      if (syncFail) throw new Error("EACCES");
      return Promise.resolve([{ name: "mod-s", isDirectory: () => true }]);
    },
    async readFile() { return "{}"; },
  };
  const syncEmpty = await discoverMods(syncFs, "/home-sync");
  assert.deepEqual(JSON.parse(JSON.stringify(syncEmpty)), { names: [], extras: [] });
  syncFail = false;
  const syncOk = await discoverMods(syncFs, "/home-sync");
  assert.equal(syncCalls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(syncOk.names)), ["mod-s"]);

  // Transient manifest I/O or JSON parse failure returns partial results without caching for 15s.
  let flakyReadCalls = 0, flakyFail = true;
  const flakyFs = {
    async readdir() { return [{ name: "good", isDirectory: () => true }, { name: "flaky", isDirectory: () => true }]; },
    async readFile(p) {
      flakyReadCalls++;
      if (p.includes("good")) return JSON.stringify({ palette: [{ title: "Good", command: "mod.good" }] });
      if (flakyFail) throw Object.assign(new Error("EIO: transient read error"), { code: "EIO" });
      return JSON.stringify({ palette: [{ title: "Recovered", command: "mod.recovered" }] });
    },
  };
  const partial = await discoverMods(flakyFs, "/home-flaky");
  assert.deepEqual(JSON.parse(JSON.stringify(partial.extras)), [{ title: "Good", command: "mod.good" }]);
  env.now += 100;
  flakyFail = false;
  const recovered = await discoverMods(flakyFs, "/home-flaky");
  assert.equal(flakyReadCalls, 4, "transient manifest failure is not cached and recovers immediately on retry");
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.extras)), [
    { title: "Recovered", command: "mod.recovered" },
    { title: "Good", command: "mod.good" },
  ]);
  // Now that it succeeded cleanly, a subsequent read hits cache.
  await discoverMods(flakyFs, "/home-flaky");
  assert.equal(flakyReadCalls, 4);

  // Explicit non-ENOENT error code (e.g. EIO) must NOT be misclassified as missing even if message is "No such file or directory" or contains "enoent".
  let eioReads = 0, eioFail = true;
  const eioFs = {
    async readdir() { return [{ name: "enoent-utils", isDirectory: () => true }]; },
    async readFile() {
      eioReads++;
      if (eioFail) throw Object.assign(new Error("No such file or directory"), { code: "EIO" });
      return JSON.stringify({ palette: [{ title: "RecoveredEIO", command: "eu.go" }] });
    },
  };
  const eioPartial = await discoverMods(eioFs, "/home-eio");
  assert.deepEqual(JSON.parse(JSON.stringify(eioPartial.extras)), []);
  eioFail = false;
  const eioRecovered = await discoverMods(eioFs, "/home-eio");
  assert.equal(eioReads, 2, "explicit non-ENOENT code takes precedence over missing-file message text");
  assert.deepEqual(JSON.parse(JSON.stringify(eioRecovered.extras)), [{ title: "RecoveredEIO", command: "eu.go" }]);

  // Truncated/malformed JSON containing literal "ENOENT" is also treated as transient parse failure and not cached.
  let parseReads = 0, badJson = true;
  const jsonFs = {
    async readdir() { return [{ name: "m1", isDirectory: () => true }]; },
    async readFile() {
      parseReads++;
      return badJson ? "{ ENOENT }" : JSON.stringify({ palette: [{ title: "Parsed", command: "m1.go" }] });
    },
  };
  const badRes = await discoverMods(jsonFs, "/home-json");
  assert.deepEqual(JSON.parse(JSON.stringify(badRes.extras)), []);
  badJson = false;
  const goodRes = await discoverMods(jsonFs, "/home-json");
  assert.equal(parseReads, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(goodRes.extras)), [{ title: "Parsed", command: "m1.go" }]);

  // Capacity eviction preserves unsettled in-flight promises (9 concurrent distinct homes on one fs).
  let capReads = 0;
  const gates = new Map();
  const capFs = {
    readdir(root) {
      capReads++;
      const gate = Promise.withResolvers();
      gates.set(root, gate);
      return gate.promise;
    },
    async readFile() { return "{}"; },
  };
  const pending9 = Array.from({ length: 9 }, (_, i) => discoverMods(capFs, `/cap-${i}`));
  // Re-requesting /cap-0 while all 9 are blocked must deduplicate (stay at 9 reads, not 10).
  const dup0 = discoverMods(capFs, "/cap-0");
  assert.equal(capReads, 9, "capacity pressure must never evict unsettled in-flight promises");
  for (const [root, gate] of gates) gate.resolve([{ name: root.slice(1).replace("/mods", ""), isDirectory: () => true }]);
  const settled9 = await Promise.all(pending9);
  assert.equal(await dup0, settled9[0]);
  // After all 9 settle, adding /cap-9 evicts settled entries so /cap-0 reloads on next call.
  gates.clear();
  const p10 = discoverMods(capFs, "/cap-9");
  gates.get("/cap-9/mods").resolve([{ name: "cap-9", isDirectory: () => true }]);
  await p10;
  assert.equal(capReads, 10);
  const pReload = discoverMods(capFs, "/cap-0");
  gates.get("/cap-0/mods").resolve([{ name: "cap-0", isDirectory: () => true }]);
  await pReload;
  assert.equal(capReads, 11, "settled entry was evicted once cache exceeded capacity");

  pk.close();
});

test("Picker caches palette/choice modes + layout geometry, uses exact binary-search viewport + O(1) hover, and invalidates on all field edits", async () => {
  const cmds = Array.from({ length: 60 }, (_, i) => ({
    name: `custom.cmd_${String(i).padStart(2, "0")}`,
    args: i === 0 ? [{ name: "target", required: false }] : [],
    about: `Custom command ${i}`,
  }));
  const bindings = Array.from({ length: 40 }, (_, i) => ({
    section: "global",
    keys: `ctrl-alt-${String.fromCharCode(97 + (i % 26))}${i >= 26 ? " x" : ""}`,
    action: `custom.cmd_${String(i).padStart(2, "0")}`,
  }));
  const env = createHostEnv({
    commands: cmds,
    keys: bindings,
    layoutsList: ["echo", "main", "compact"],
    viewport: { width: 1280, height: 640 },
  });
  env.store.set("echo.connected-machines", []);
  env.store.set("echo-picker.mode", { mode: "commands", seq: 1 });
  const pk = await env.mount("echo-picker", { overlay: "ov-pk" });
  await flushMicrotasks(8);

  const f0 = pk.render();
  const r0 = pk.view._modeRowsCache?.rows;
  const l0 = pk.view._layoutCache;
  assert.ok(Array.isArray(r0) && r0.length > 50, "commands mode populates cached rows");
  assert.ok(l0 && l0.baseRows === r0, "layout cache binds to baseRows reference");

  // Trackpad wheel scroll reuses exact rows + layout cache and only renders visible window via binary search!
  const vp0 = find(f0, "pk-list-viewport");
  assert.ok(vp0?.handlers?.on_scroll_wheel, "overflowing command list viewport has wheel handler");
  vp0.handlers.on_scroll_wheel({ delta: { y: -340 } }, pk.cx);
  const f1 = pk.render();
  assert.equal(pk.view._modeRowsCache?.rows, r0, "wheel scroll hits rows cache");
  assert.equal(pk.view._layoutCache, l0, "wheel scroll hits layout cache");
  const list1 = find(f1, "pk-list");
  const rowNodes1 = list1.childrenList.filter(c => c.elementId !== "pk-selection");
  assert.ok(rowNodes1.length > 0 && rowNodes1.length < 25, `binary search renders only visible rows (got ${rowNodes1.length})`);

  // Independent viewport oracle: accumulate row tops independently & compare exact ORDERED element IDs!
  const H = { head: 28, action: 34, empty: 34, earlier: 40, new: 34, ctx: 34, sub: 34, space: 34 };
  const rowDomId = (r, i) => r.kind === "head" ? `pk-head-${r.title ?? i}`
    : r.kind === "action" ? `pk-action-${r.group}-${r.id}${r.shortcut ? "-" + r.shortcut : ""}`
    : r.kind === "empty" ? "pk-empty" : "";
  const independentTops = [];
  let accY = 0;
  for (const r of l0.rows) { independentTops.push(accY); accY += H[r.kind]; }
  const vpH = find(f1, "pk-list-viewport").styles.h[0];
  for (const scrollPos of [0, 0.5, 17.5, 340, Math.max(0, accY - vpH)]) {
    pk.view.scroll = scrollPos;
    const fx = pk.render();
    const gotIds = find(fx, "pk-list").childrenList.filter(c => c.elementId !== "pk-selection").map(c => c.elementId);
    const expectedIds = [];
    for (let i = 0; i < l0.rows.length; i++) {
      const top = independentTops[i], bottom = top + H[l0.rows[i].kind];
      if (top >= scrollPos - 0.5 && bottom <= scrollPos + vpH + 1) expectedIds.push(rowDomId(l0.rows[i], i));
    }
    assert.deepEqual(gotIds, expectedIds, `binary search matches exact ordered visible IDs at scroll=${scrollPos}`);
  }
  pk.view.scroll = 340;
  pk.render();

  // Independent hover oracle + O(1) verification: pickable.indexOf must NEVER be called during on_hover!
  env.now += 200;
  let pickableIndexOfCalls = 0;
  const origPickableIndexOf = l0.pickable.indexOf.bind(l0.pickable);
  l0.pickable.indexOf = (...args) => { pickableIndexOfCalls++; return origPickableIndexOf(...args); };
  const actionNode = rowNodes1.find(n => n.elementId?.startsWith("pk-action-"));
  assert.ok(actionNode, "visible scrolled slice contains an action row");
  actionNode.handlers.on_hover(true, pk.cx);
  let independentPickIdx = -1;
  let seenPickable = 0;
  for (let i = 0; i < l0.rows.length; i++) {
    const r = l0.rows[i];
    if (r.kind !== "head" && r.kind !== "empty") {
      if (rowDomId(r, i) === actionNode.elementId) { independentPickIdx = seenPickable; break; }
      seenPickable++;
    }
  }
  assert.equal(pk.view.at, independentPickIdx, "hover selects exact independently counted pickable index");
  assert.equal(pickableIndexOfCalls, 0, "hover uses precomputed O(1) pickIdx instead of pickable.indexOf");

  // Mutating command description (`about`) in place invalidates cache and becomes immediately searchable.
  env.commands[0].about = "unique-needle-description";
  pk.view.filter = "unique-needle-description";
  pk.render();
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.command === "custom.cmd_00"), "in-place command description edit invalidates cache");
  pk.view.filter = "";

  // Mutating ONLY an existing optional argument's `required` flag (same array length 1) removes the command from palette!
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.command === "custom.cmd_00"));
  env.commands[0].args[0].required = true;
  pk.render();
  assert.ok(!pk.view._modeRowsCache.rows.some(r => r.command === "custom.cmd_00"), "in-place same-length arg requiredness edit invalidates cache");
  env.commands[0].args[0].required = false;
  pk.render();
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.command === "custom.cmd_00"));

  // Mutating host commands array invalidates palette + rows cache immediately.
  env.commands.push({ name: "custom.brand_new", args: [], about: "Brand new" });
  pk.render();
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.command === "custom.brand_new"), "new command appears immediately");

  // Mutating mod extras in place (title, words, group alone, command alone, and nested args -> regenerated action ID) invalidates palette cache!
  pk.view.mods = {
    names: ["mod-alpha", "mod-beta"],
    extras: [{ title: "Before Extra", command: "test.a", group: "AA", words: "oldword", args: { nested: { slot: 1 } } }],
  };
  pk.render();
  const extraBefore = pk.view._modeRowsCache.rows.find(r => r.command === "test.a");
  assert.equal(extraBefore?.title, "Before Extra");
  assert.equal(extraBefore?.group, "AA");
  // Change ONLY group: AA -> BB.
  pk.view.mods.extras[0].group = "BB";
  pk.render();
  assert.equal(pk.view._modeRowsCache.rows.find(r => r.command === "test.a")?.group, "BB", "in-place extra group-only edit invalidates cache");
  // Change ONLY command: test.a -> test.b.
  const cmdIdA = pk.view._modeRowsCache.rows.find(r => r.command === "test.a")?.id;
  pk.view.mods.extras[0].command = "test.b";
  pk.render();
  const extraCmdB = pk.view._modeRowsCache.rows.find(r => r.command === "test.b");
  assert.ok(extraCmdB, "in-place extra command-only edit invalidates cache");
  assert.notEqual(extraCmdB.id, cmdIdA, "extra command change updates action id");
  // Change ONLY title.
  pk.view.mods.extras[0].title = "After Extra";
  pk.render();
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.title === "After Extra"), "in-place extra title mutation invalidates cache");
  assert.ok(!pk.view._modeRowsCache.rows.some(r => r.title === "Before Extra"));
  // Change ONLY words.
  pk.view.mods.extras[0].words = "unique-extra-keyword";
  pk.view.filter = "unique-extra-keyword";
  pk.render();
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.command === "test.b"), "in-place extra words mutation invalidates cache");
  pk.view.filter = "";
  pk.render();
  // Change ONLY nested args -> regenerated action ID.
  const extraId1 = pk.view._modeRowsCache.rows.find(r => r.command === "test.b")?.id;
  pk.view.mods.extras[0].args.nested.slot = 2;
  pk.render();
  const extraId2 = pk.view._modeRowsCache.rows.find(r => r.command === "test.b")?.id;
  assert.notEqual(extraId2, extraId1, "nested extra args mutation regenerates action id (not aliased)");
  assert.ok(String(extraId2).includes("\"slot\":2"));

  // Reordering `this.recent` invalidates Recent command order immediately.
  pk.view.recent = ["custom.cmd_01", "custom.cmd_00"];
  pk.render();
  const recentOrder1 = [...pk.view._modeRowsCache.rows.filter(r => r.group === "Recent").map(r => r.command)];
  assert.deepEqual(recentOrder1, ["custom.cmd_01", "custom.cmd_00"]);
  pk.view.recent = ["custom.cmd_00", "custom.cmd_01"];
  pk.render();
  const recentOrder2 = [...pk.view._modeRowsCache.rows.filter(r => r.group === "Recent").map(r => r.command)];
  assert.deepEqual(recentOrder2, ["custom.cmd_00", "custom.cmd_01"], "reordering recent commands invalidates cache");

  // Clone-mod mode caches and invalidates on in-place `mods.names` mutation.
  pk.view.switchMode("clone-mod", pk.cx);
  pk.render();
  const cm0 = pk.view._modeRowsCache?.rows;
  pk.render();
  assert.equal(pk.view._modeRowsCache?.rows, cm0, "clone-mod mode hits cache");
  pk.view.mods.names[1] = "mod-gamma";
  pk.render();
  assert.notEqual(pk.view._modeRowsCache?.rows, cm0, "in-place clone-mod name edit invalidates cache");
  assert.ok(pk.view._modeRowsCache.rows.some(r => r.title === "mod-gamma"));

  // Keybinds mode caches on unchanged keys and invalidates on key AND nested binding action.args edits!
  pk.view.switchMode("keybinds", pk.cx);
  env.keys[0] = { section: "global", keys: "ctrl-shift-y", action: { command: "custom.cmd_00", args: { nested: { v: 1 } } } };
  pk.render();
  const kb0 = pk.view._modeRowsCache?.rows;
  pk.render();
  assert.equal(pk.view._modeRowsCache?.rows, kb0, "keybinds mode hits cache");
  const bindId1 = kb0.find(r => r.shortcut === "ctrl-shift-y")?.id;
  env.keys[0].action.args.nested.v = 2;
  pk.render();
  const kb1 = pk.view._modeRowsCache?.rows;
  assert.notEqual(kb1, kb0, "in-place nested binding args edit invalidates cache");
  const bindId2 = kb1.find(r => r.shortcut === "ctrl-shift-y")?.id;
  assert.notEqual(bindId2, bindId1, "nested binding args mutation regenerates action id (not aliased)");
  env.keys[0] = { ...env.keys[0], keys: "ctrl-shift-z" };
  pk.render();
  assert.notEqual(pk.view._modeRowsCache?.rows, kb1, "keybinds change invalidates cache");

  // Themes mode caches and invalidates on BOTH settings().theme AND in-place theme accent edits!
  pk.view.switchMode("themes", pk.cx);
  pk.render();
  const th0 = pk.view._modeRowsCache?.rows;
  pk.render();
  assert.equal(pk.view._modeRowsCache?.rows, th0, "themes mode hits cache");
  const targetTheme = env.themesList[0];
  targetTheme.colors = { ...(targetTheme.colors ?? {}), accent: "#ff00aa" };
  pk.render();
  assert.notEqual(pk.view._modeRowsCache?.rows, th0, "in-place theme accent edit invalidates cache");
  assert.equal(pk.view._modeRowsCache.rows.find(r => r.title === targetTheme.name)?.accent, "#ff00aa");
  const th1 = pk.view._modeRowsCache?.rows;
  env.settings.theme = "liquid-glass-light";
  pk.render();
  assert.notEqual(pk.view._modeRowsCache?.rows, th1, "theme setting change invalidates cache");
  // F-05: equal-length string theme lists must invalidate sameThemes() instead of false-hitting cache.
  env.themesList = ["Dark", "Light"];
  pk.render();
  const strTh0 = pk.view._modeRowsCache?.rows;
  assert.deepEqual([...strTh0.filter(r => r.kind === "action").map(r => r.title)], ["Dark", "Light"]);
  env.themesList = ["Nord", "Dracula"];
  pk.render();
  const strTh1 = pk.view._modeRowsCache?.rows;
  assert.notEqual(strTh1, strTh0, "distinct equal-length string theme arrays invalidate cache");
  assert.deepEqual([...strTh1.filter(r => r.kind === "action").map(r => r.title)], ["Nord", "Dracula"]);

  // Layouts mode caches and invalidates on shared("layout") change.
  pk.view.switchMode("layouts", pk.cx);
  pk.render();
  const ly0 = pk.view._modeRowsCache?.rows;
  pk.render();
  assert.equal(pk.view._modeRowsCache?.rows, ly0, "layouts mode hits cache");
  env.store.set("layout", "main");
  pk.render();
  assert.notEqual(pk.view._modeRowsCache?.rows, ly0, "layout change invalidates cache");

  // Search mode with 300 extra parentless live terminals discovers detached sibling + nested leaf while excluding a child attached in ANOTHER tab!
  env.spaces[0].tabs.push({ id: "tab-other", name: "Other Tab", active: false });
  env.panes.push({ pane: "p-att", tab: "tab-other", terminal: "attached-sub", cwd: "/repo", focused: false });
  env.terminals = [
    { address: "term-1", state: "live" },
    ...Array.from({ length: 300 }, (_, i) => ({ address: `orphan-${i}`, state: "live" })),
    { address: "sub-1", state: "live", parent: "term-1", name: "Helper", title: "Helper task" },
    { address: "leaf-1", state: "live", parent: "sub-1", name: "Leaf", title: "Nested leaf" },
    { address: "attached-sub", state: "live", parent: "term-1", name: "Attached", title: "Attached child" },
  ];
  pk.view.switchMode("search", pk.cx);
  pk.render();
  const searchRows = pk.view.rows();
  const subAddrs = [...searchRows.filter(r => r.kind === "sub").map(r => r.sub.address)];
  assert.deepEqual(subAddrs, ["sub-1", "leaf-1"], "lists exact detached sibling + nested leaf while excluding child attached in another tab");

  // Close releases caches.
  pk.close();
  assert.equal(pk.view._paletteCache, null);
  assert.equal(pk.view._modeRowsCache, null);
  assert.equal(pk.view._layoutCache, null);
});

test("Peek preserves 12-col/wide/symbol/style anchors, omits hidden body on fade & Reduce Motion, keeps silent updates, and guards deferred terminalRows", async () => {
  let hcReadCalls = 0;
  const env = createHostEnv({
    terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
    panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
    exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
    hc: async (args) => {
      if (args[0] === "read") hcReadCalls++;
      return ok(JSON.stringify({ text: "fallback-hc-line" }));
    },
  });
  const pk = await env.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-1" }, { entry: "peek.js", exportName: "PeekSheetMotion" });

  // 1. coalesceSnapshotRuns merges short contiguous equal-style ASCII <= 12 cols while preserving:
  //    - single-attribute differences (fg only, bg only, flags only)
  //    - column gaps between same-style runs
  //    - producer's 12-col cap, wide glyphs, and symbol/non-ASCII transitions (`A中B✓C` + 32 x + 2 spaces + `gap`).
  const { coalesceSnapshotRuns, parseTerminalRowsSnapshot, peekTerminalMetrics } = pk.exports;
  assert.deepEqual(JSON.parse(JSON.stringify(coalesceSnapshotRuns([
    [0, 3, "foo", 2, null, 0],
    [3, 3, "bar", 2, null, 0],
    [6, 3, "fg!", 3, null, 0],     // differs only in fg
    [9, 3, "bg!", 3, 4, 0],        // differs only in bg
    [12, 3, "flg", 3, 4, 1],       // differs only in flags
    [16, 3, "gap", 3, 4, 1],       // same style separated by 1-col gap (15 -> 16)
  ]))), [
    [0, 6, "foobar", 2, null, 0],
    [6, 3, "fg!", 3, null, 0],
    [9, 3, "bg!", 3, 4, 0],
    [12, 3, "flg", 3, 4, 1],
    [16, 3, "gap", 3, 4, 1],
  ]);

  const producerRuns = [
    [0, 1, "A", null, null, 0],
    [1, 2, "中", null, null, 0],
    [3, 1, "B", null, null, 0],
    [4, 1, "✓", null, null, 0],
    [5, 12, "Cxxxxxxxxxxx", null, null, 0],
    [17, 12, "xxxxxxxxxxxx", null, null, 0],
    [29, 9, "xxxxxxxxx", null, null, 0],
    [40, 3, "gap", null, null, 0],
  ];
  const keptProducer = JSON.parse(JSON.stringify(coalesceSnapshotRuns(producerRuns)));
  assert.deepEqual(keptProducer.map(r => r[0]), [0, 1, 3, 4, 5, 17, 29, 40], "preserves all producer wide, symbol, 12-col, and gap anchors");
  assert.deepEqual(keptProducer, producerRuns);

  // F-06: explicit single-cell plain space runs must not coalesce into adjacent text and shift right-column anchors,
  // while background-styled space runs still coalesce seamlessly.
  const spacedPlain = JSON.parse(JSON.stringify(coalesceSnapshotRuns([
    [0, 1, "L", null, null, 0],
    [1, 1, " ", null, null, 0],
    [2, 1, " ", null, null, 0],
    [3, 1, " ", null, null, 0],
    [4, 1, "R", null, null, 0],
  ])));
  assert.deepEqual(spacedPlain.find(r => r[2] === "R"), [4, 1, "R", null, null, 0], "right anchor stays at exact col 4");
  assert.deepEqual(spacedPlain[0], [0, 1, "L", null, null, 0], "left text does not absorb trailing plain space");
  const spacedBg = JSON.parse(JSON.stringify(coalesceSnapshotRuns([
    [0, 1, "L", null, 4, 0],
    [1, 1, " ", null, 4, 0],
    [2, 1, " ", null, 4, 0],
    [3, 1, " ", null, 4, 0],
    [4, 1, "R", null, 4, 0],
  ])));
  assert.deepEqual(spacedBg, [[0, 5, "L   R", null, 4, 0]], "background-styled spaces still coalesce");

  // 2. parseTerminalRowsSnapshot produces the exact same anchored columns [0,1,3,4,5,17,29,40]!
  const cells = [
    { text: "A", wide: false },
    { text: "中", wide: true },
    { text: "B", wide: false },
    { text: "✓", wide: false },
    { text: "C", wide: false },
    ...Array.from({ length: 32 }, () => ({ text: "x", wide: false })),
    { text: "", wide: false },
    { text: "", wide: false },
    { text: "g", wide: false },
    { text: "a", wide: false },
    { text: "p", wide: false },
  ];
  const parsedNative = parseTerminalRowsSnapshot({ total: 2, rows: [{ cells, wrapped: false }, { cells: [], wrapped: false }] }, 10);
  assert.deepEqual(JSON.parse(JSON.stringify(parsedNative.rows)), [producerRuns, []]);

  // Verify exact maxCols clipping on BOTH mid-run ASCII (ABCDE @ maxCols=4 -> ABCD) AND row-selection boundary (col 4 excluded @ maxCols=4)!
  const midAscii = parseTerminalRowsSnapshot({
    total: 1,
    rows: [{ cells: [..."ABCDE"].map(ch => ({ text: ch, wide: false })), wrapped: false }],
  }, 10, { maxCols: 4 });
  assert.deepEqual(JSON.parse(JSON.stringify(midAscii.rows)), [[[0, 4, "ABCD", null, null, 0]]], "ASCII run stops cleanly at maxCols=4");

  const edgeRowSelect = parseTerminalRowsSnapshot({
    total: 2,
    rows: [
      { cells: [{ text: "X", wide: false }], wrapped: false },
      { cells: [{ text: "", wide: false }, { text: "", wide: false }, { text: "", wide: false }, { text: "", wide: false }, { text: "Y", wide: false }], wrapped: false },
    ],
  }, 1, { maxCols: 4 });
  assert.deepEqual(JSON.parse(JSON.stringify(edgeRowSelect.rows)), [[[0, 1, "X", null, null, 0]]], "last-row scan excludes off-card glyph at exact col === maxCols");

  // Verify rendered left positions match exact col * cellW for every anchor!
  pk.view.snapshotRows = [producerRuns];
  const fAnchor = pk.render();
  const { cellW } = peekTerminalMetrics(pk.view.cardSize);
  const renderedSpans = find(fAnchor, "peek-snapshot-body").childrenList[0].childrenList;
  assert.deepEqual(
    renderedSpans.map(s => Number((s.styles.left[0] / cellW).toFixed(4))),
    [0, 1, 3, 4, 5, 17, 29, 40],
    "rendered span left positions preserve exact terminal column anchors",
  );

  // 3. Attached fallback uses zero-subprocess native terminalRows across:
  //    (a) tall sparse 80-row terminal with output on row 2 and blank rows 3..79 (40-row card -> keeps row 2, 0 hc calls)
  //    (b) dense 99-row terminal with 40-row card -> exact rows 59..98 (NOT offset 0), 0 hc calls
  //    (c) genuinely empty 50-row terminal -> empty snapshot with 0 hc calls
  //    (d) ultra-tall 200-row sparse terminal (output at row 2, rows 72..199 blank) -> falls back to guarded hc read!
  const makeTextRow = s => ({ cells: [...s].map(ch => ({ text: ch, wide: false })), wrapped: false });
  const blankRow = { cells: [], wrapped: false };
  {
    const sparse80 = Array.from({ length: 80 }, (_, i) => i === 2 ? makeTextRow("SPARSE-X") : blankRow);
    const sEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: (_t, from, count) => count === 0
        ? { total: sparse80.length, rows: [] }
        : { total: sparse80.length, rows: sparse80.slice(from, from + count) },
    });
    const pkSparse = await sEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-sparse" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    await flushMicrotasks(12);
    assert.equal(sEnv.hcs.filter(a => a[0] === "read").length, 0, "tall sparse 80-row terminal needs 0 hc reads");
    assert.ok(textOf(find(pkSparse.render(), "peek-snapshot-body")).includes("SPARSE-X"), "tall sparse terminal crops to last non-empty row instead of blank tail");
    pkSparse.close();
  }
  {
    const dense99 = Array.from({ length: 99 }, (_, i) => makeTextRow(`R${String(i).padStart(2, "0")}`));
    const dEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: (_t, from, count) => count === 0
        ? { total: dense99.length, rows: [] }
        : { total: dense99.length, rows: dense99.slice(from, from + count) },
    });
    const pkDense = await dEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-dense" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    pkDense.view.cardSize = { width: 1000, height: 44 + 12 + 40 * 18.2 };
    const snap99 = await pkDense.view.captureSnapshot();
    const firstRowText = snap99.rows[0]?.[0]?.[2];
    const lastRowText = snap99.rows.at(-1)?.[0]?.[2];
    assert.equal(dEnv.hcs.filter(a => a[0] === "read").length, 0, "dense native capture issues 0 redundant hc reads");
    assert.equal(firstRowText, "R59", "99-row terminal with 40-row card starts at row 59 (not row 0)");
    assert.equal(lastRowText, "R98", "99-row terminal ends at row 98");
    pkDense.close();
  }
  {
    // Wide 180x80 terminal with 144x40 card: in-bounds wide glyph + X at row 2, off-card Y at row 79 col 170!
    // Must ignore off-card Y during last-nonempty crop AND clip runs at card maxCols (including wide char before boundary).
    const row2 = {
      cells: [
        { text: "中", wide: true },
        { text: "X", wide: false },
        ...Array.from({ length: 139 }, () => ({ text: "", wide: false })),
        { text: "界", wide: true }, // col 142..143 (fits inside maxCols=144)
        { text: "Z", wide: false }, // col 144 (outside maxCols=144 -> clipped)
      ],
      wrapped: false,
    };
    const row79OffCard = {
      cells: [...Array.from({ length: 170 }, () => ({ text: "", wide: false })), { text: "Y", wide: false }],
      wrapped: false,
    };
    const wide80 = Array.from({ length: 80 }, (_, i) => i === 2 ? row2 : i === 79 ? row79OffCard : blankRow);
    const wEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: (_t, from, count) => count === 0
        ? { total: wide80.length, rows: [] }
        : { total: wide80.length, rows: wide80.slice(from, from + count) },
    });
    const pkWide = await wEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-wide" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    const wm = pkWide.exports.peekTerminalMetrics();
    pkWide.view.cardSize = { width: Math.ceil(144 * wm.cellW) + wm.padX * 2 + 3, height: Math.ceil(40 * wm.lineH) + 36 + wm.padY * 2 + 3 };
    const wmExact = pkWide.exports.peekTerminalMetrics(pkWide.view.cardSize);
    assert.deepEqual([wmExact.cols, wmExact.rows], [144, 40]);
    const snapWide = await pkWide.view.captureSnapshot();
    assert.equal(wEnv.hcs.filter(a => a[0] === "read").length, 0, "wide terminal with in-bounds output needs 0 hc reads");
    const row2Runs = JSON.parse(JSON.stringify(snapWide.rows[2] ?? []));
    assert.deepEqual(row2Runs, [
      [0, 2, "中", null, null, 0],
      [2, 1, "X", null, null, 0],
      [142, 2, "界", null, null, 0],
    ], "preserves wide+ASCII runs within maxCols and clips col >= 144 while ignoring off-card Y at row 79 col 170");
    assert.ok(!JSON.stringify(snapWide.rows).includes("\"Y\""), "off-card Y is excluded");
    pkWide.close();
  }
  {
    // Dense 200-row terminal with 40-row card: exact tail rows D160..D199 (detects off-by-one start row!).
    const dense200 = Array.from({ length: 200 }, (_, i) => makeTextRow(`D${String(i).padStart(3, "0")}`));
    const d2Env = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: (_t, from, count) => count === 0
        ? { total: dense200.length, rows: [] }
        : { total: dense200.length, rows: dense200.slice(from, from + count) },
    });
    const pkD200 = await d2Env.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-d200" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    pkD200.view.cardSize = { width: 1000, height: 44 + 12 + 40 * 18.2 };
    const snap200 = await pkD200.view.captureSnapshot();
    assert.equal(d2Env.hcs.filter(a => a[0] === "read").length, 0);
    assert.equal(snap200.rows[0]?.[0]?.[2], "D160", "dense 200-row terminal starts at D160");
    assert.equal(snap200.rows.at(-1)?.[0]?.[2], "D199", "dense 200-row terminal ends at exact last row D199");
    pkD200.close();
  }
  {
    // Zero-row probe (total === 0) returns empty snapshot directly without falling through to hc read!
    const zEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: () => ({ total: 0, rows: [] }),
    });
    const pkZero = await zEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-zero" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    await flushMicrotasks(12);
    assert.equal(zEnv.hcs.filter(a => a[0] === "read").length, 0, "total===0 probe avoids hc fallback");
    pkZero.close();
  }
  {
    const empty50 = Array.from({ length: 50 }, () => blankRow);
    const eEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async () => ok(JSON.stringify({ text: "should-not-call-hc" })),
      terminalRows: (_t, from, count) => count === 0
        ? { total: empty50.length, rows: [] }
        : { total: empty50.length, rows: empty50.slice(from, from + count) },
    });
    const pkEmpty = await eEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-empty" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    await flushMicrotasks(12);
    assert.equal(eEnv.hcs.filter(a => a[0] === "read").length, 0, "genuinely empty terminal <=128 rows avoids hc fallback");
    pkEmpty.close();
  }
  {
    const sparse200 = Array.from({ length: 200 }, (_, i) => i === 2 ? makeTextRow("ULTRA-TOP") : blankRow);
    const uEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async (args) => args[0] === "read" ? ok(JSON.stringify({ text: "ULTRA-TOP" })) : ok(""),
      terminalRows: (_t, from, count) => count === 0
        ? { total: sparse200.length, rows: [] }
        : { total: sparse200.length, rows: sparse200.slice(from, from + count) },
    });
    const pkUltra = await uEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-ultra" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    await flushMicrotasks(12);
    assert.ok(uEnv.hcs.filter(a => a[0] === "read").length >= 1, "truncated all-blank >128-row tail falls back to guarded hc read");
    assert.ok(textOf(find(pkUltra.render(), "peek-snapshot-body")).includes("ULTRA-TOP"));
    pkUltra.close();
  }
  {
    // F-03: tall sparse >128-row terminal where lastNonEmpty falls inside [0, targetRows - 2] of the 128-row tail
    // must return null and fall back to hc read so lines above the tail window are never dropped.
    const partialTail200 = Array.from({ length: 200 }, (_, i) => i <= 75 ? makeTextRow(`line-${String(i).padStart(3, "0")}`) : blankRow);
    const tailSlice = partialTail200.slice(72); // rows 72..199 => lastNonEmpty = 3 (< 39)
    assert.equal(parseTerminalRowsSnapshot({ total: 200, rows: tailSlice }, 40, { truncatedHead: true }), null, "partial truncated tail < targetRows-1 returns null");
    const exactBoundary = Array.from({ length: 128 }, (_, i) => i === 39 ? makeTextRow("B39") : blankRow);
    const okBoundary = parseTerminalRowsSnapshot({ total: 200, rows: exactBoundary }, 40, { truncatedHead: true });
    assert.ok(okBoundary && okBoundary.rows.length === 40 && okBoundary.rows[39][0][2] === "B39", "lastNonEmpty === targetRows-1 stays on fast path");
    const oneShort = Array.from({ length: 128 }, (_, i) => i === 38 ? makeTextRow("B38") : blankRow);
    assert.equal(parseTerminalRowsSnapshot({ total: 200, rows: oneShort }, 40, { truncatedHead: true }), null, "lastNonEmpty === targetRows-2 returns null");
    const fullText76 = Array.from({ length: 76 }, (_, i) => `line-${String(i).padStart(3, "0")}`).join("\n");
    const pEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: async () => ({ code: 1, stdout: "", stderr: "no python" }),
      hc: async (args) => args[0] === "read" ? ok(JSON.stringify({ text: fullText76 })) : ok(""),
      terminalRows: (_t, from, count) => count === 0
        ? { total: partialTail200.length, rows: [] }
        : { total: partialTail200.length, rows: partialTail200.slice(from, from + count) },
    });
    const pkPart = await pEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-partial-tail" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    await flushMicrotasks(12);
    pEnv.hcs.length = 0;
    pkPart.view.cardSize = { width: 1000, height: 44 + 12 + 40 * 18.2 };
    const snapPart = await pkPart.view.captureSnapshot();
    assert.equal(pEnv.hcs.filter(a => a[0] === "read").length, 1, "partial truncated tail falls back to hc read");
    assert.equal(snapPart.rows.length, 40);
    assert.equal(snapPart.rows[0]?.[0]?.[2], "line-036", "preserves scrollback lines above the 128-row tail");
    assert.equal(snapPart.rows.at(-1)?.[0]?.[2], "line-075");
    pkPart.close();
  }

  // 3b. Deferred native terminalRows fallback: test in the SAME module instance (calling hig-ui.windowVisible()):
  //     (a) closed sheet discards fallback, (b) superseded generation discards fallback, (c) live active control resumes!
  for (const mode of ["closed", "superseded", "live"]) {
    let calls = 0, hcs = 0;
    const pyGate = Promise.withResolvers();
    const dEnv = createHostEnv({
      terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
      panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
      exec: () => pyGate.promise,
      hc: async (args) => { if (args[0] === "read") hcs++; return ok(""); },
      terminalRows: (_t, _from, count) => {
        calls++;
        if (count === 0) return { total: 1, rows: [] };
        return { total: 1, rows: [{ cells: [..."resumed-ok"].map(ch => ({ text: ch, wide: false })), wrapped: false }] };
      },
    });
    const inst = await dEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: `sheet-${mode}` }, { entry: "peek.js", exportName: "PeekSheetMotion" });
    const hig = await inst.evaluateFile("hig-ui.js");
    dEnv.windowState.visible = false;
    hig.windowVisible();
    pyGate.resolve({ code: 1, stdout: "", stderr: "fail" });
    await flushMicrotasks(10);
    assert.equal(calls, 0, `${mode}: hidden window defers native terminalRows`);
    if (mode === "closed") inst.close();
    if (mode === "superseded") inst.view.snapshotGeneration++;
    dEnv.windowState.visible = true;
    // Resume the SAME module instance's presentation wait promise!
    assert.equal(hig.windowVisible(), true);
    await flushMicrotasks(12);
    if (mode === "live") {
      assert.ok(calls >= 2, "live positive control resumes deferred terminalRows");
      assert.ok(textOf(find(inst.render(), "peek-snapshot-body")).includes("resumed-ok"));
      inst.close();
    } else {
      assert.equal(calls, 0, `${mode}: discards deferred terminalRows after resume`);
      assert.equal(hcs, 0, `${mode}: discards deferred hc fallback after resume`);
      inst.close();
    }
  }

  // 4. When peek-snapshot.py fails and terminalRows returns null, falls back to hc read.
  await flushMicrotasks(12);
  assert.ok(hcReadCalls >= 1, "falls back to hc read when terminalRows is unavailable");

  // 5. After opening -> live -> 28ms bridge -> 16ms fade settle, hidden snapshot body emits 0 rows,
  //    silent refresh updates snapshotRows while hidden, and resize/close re-hydrates the updated snapshot!
  pk.view.snapshotRows = [
    [[0, 3, "abc", 1, null, 0], [3, 3, "def", 1, null, 0], [80, 4, "tail", 2, null, 0]],
    [[0, 5, "line2", null, null, 0]],
  ];
  const fSeed = pk.render();
  const bodySeed = find(fSeed, "peek-snapshot-body");
  assert.equal(bodySeed.childrenList.length, 2);
  assert.equal(bodySeed.childrenList[0].childrenList.length, 2, "coalesced 2 short contiguous ASCII runs into 1 + gap run");
  assert.equal(textOf(bodySeed.childrenList[0].childrenList[0]), "abcdef");

  find(fAnchor, "peek-sheet-seed").handlers.on_size_change({}, pk.cx);
  await env.advanceTimers(0);
  await env.advanceTimers(100);
  assert.equal(pk.view.phase, "live");
  assert.equal(find(pk.render(), "peek-snapshot-body").childrenList.length, 2, "snapshot visible during 28ms attach bridge");
  await env.advanceTimers(28);
  const fFading = pk.render();
  assert.deepEqual(find(fFading, "peek-snapshot-body").styles.opacity, [0]);
  assert.equal(find(fFading, "peek-snapshot-body").childrenList.length, 2, "snapshot stays mounted during 16ms fade");
  await env.advanceTimers(16);
  const fSettled = pk.render();
  assert.equal(pk.view.snapshotSettledHidden, true);
  assert.equal(find(fSettled, "peek-snapshot-body").childrenList.length, 0, "live settled Peek builds 0 hidden snapshot rows");
  assert.equal(find(fSettled, "peek-sheet-close"), null, "live settled Peek skips building duplicate hidden header");

  // Silent capture while live & settled-hidden updates stored snapshotRows without mounting hidden rows!
  env.hcHandler = async (args) => args[0] === "read" ? ok(JSON.stringify({ text: "silent-fresh-line" })) : ok("");
  pk.view.loadSnapshot(pk.cx, { silent: true });
  await flushMicrotasks(12);
  assert.equal(find(pk.render(), "peek-snapshot-body").childrenList.length, 0, "silent update stays hidden while settled live");

  // Hidden 3.5s refreshTimer tick sets snapshotOnShow and catches up on next visible render!
  let catchupReads = 0;
  env.hcHandler = async (args) => {
    if (args[0] === "read") { catchupReads++; return ok(JSON.stringify({ text: "caught-up-after-hide" })); }
    return ok("");
  };
  env.windowState.visible = false;
  await env.advanceTimers(3500);
  assert.equal(catchupReads, 0, "hidden 3.5s periodic tick defers silent capture");
  assert.equal(pk.view.snapshotOnShow, true);
  env.windowState.visible = true;
  pk.render();
  await env.advanceTimers(0);
  await flushMicrotasks(12);
  assert.equal(catchupReads, 1, "visible render resumes deferred silent catch-up");

  // A late blocked successful Python capture whose generation was superseded must be discarded!
  const latePy = Promise.withResolvers();
  env.execHandler = () => latePy.promise;
  pk.view.loadSnapshot(pk.cx, { silent: true });
  pk.view.snapshotGeneration++;
  latePy.resolve(ok(JSON.stringify({ ok: true, rows: [[[0, 9, "STALE-PY!", null, null, 0]]] })));
  await flushMicrotasks(12);
  assert.ok(!JSON.stringify(pk.view.snapshotRows).includes("STALE-PY!"), "late superseded successful Python capture is discarded");

  // Window resize (moving === true) immediately re-hydrates the NEW silent snapshot & header!
  find(fSettled, "peek-sheet-root").handlers.on_size_change({ width: 1600, height: 900 }, pk.cx);
  const fMoving = pk.render();
  assert.ok(textOf(find(fMoving, "peek-snapshot-body")).includes("caught-up-after-hide"), "moving/resizing live Peek displays updated silent snapshot");
  assert.ok(find(fMoving, "peek-sheet-close"), "moving/resizing live Peek restores header");

  // Starting close re-hydrates snapshot rows immediately for slide-out!
  pk.view.startClosingSlide(pk.cx);
  await env.advanceTimers(0);
  const fClosing = pk.render();
  assert.equal(pk.view.snapshotSettledHidden, false);
  assert.ok(textOf(find(fClosing, "peek-snapshot-body")).includes("caught-up-after-hide"), "closing slide displays updated silent snapshot");
  assert.ok(find(fClosing, "peek-sheet-close"));
  pk.close();

  // 6. Under Reduce Motion, snapshotSettledHidden triggers immediately at 28ms without an extra 16ms fade timer!
  const rmEnv = createHostEnv({
    terminals: [{ address: "t1", state: "live", name: "Agent", title: "Agent" }],
    panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", focused: true, cwd: "/repo" }],
    sharedInit: { "echo.system": { reduceMotion: true } },
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    hc: async () => ok(JSON.stringify({ text: "rm-line" })),
  });
  const pkRm = await rmEnv.mount("echo-agents", { role: "peek-sheet", terminal: "t1", overlay: "sheet-rm" }, { entry: "peek.js", exportName: "PeekSheetMotion" });
  pkRm.view.snapshotRows = [[[0, 7, "rm-line", null, null, 0]]];
  const rmSeed = pkRm.render();
  find(rmSeed, "peek-sheet-seed").handlers.on_size_change({}, pkRm.cx);
  await rmEnv.advanceTimers(0);
  await rmEnv.advanceTimers(100);
  assert.equal(pkRm.view.phase, "live");
  await rmEnv.advanceTimers(28);
  assert.equal(pkRm.view.snapshotSettledHidden, true, "Reduce Motion settles hidden immediately at 28ms without waiting 16ms");
  assert.equal(pkRm.view.snapshotHideTimer, null, "Reduce Motion schedules no extra 16ms fade timer");
  assert.equal(find(pkRm.render(), "peek-snapshot-body").childrenList.length, 0);
  pkRm.close();
});

test("Pane invisible rest sizer covers terminal + non-terminal panes, and Tabs verifies all symbol states with zero JSON churn", async () => {
  // 1a. Unfocused terminal split pane rest state: 0 hidden SVGs, exact 120px spacer, 6-child hover-out Crossfade.
  const paneEnv = createHostEnv({
    panes: [
      { pane: "p1", tab: "tab-1", terminal: "term-1", cwd: "/repo", focused: false },
      { pane: "p2", tab: "tab-1", terminal: "term-2", cwd: "/repo", focused: true },
    ],
    focused: { space: "space-1", tab: "tab-1", pane: "p2", terminal: "term-2", cwd: "/repo" },
  });
  const pn = await paneEnv.mount("echo-pane", { pane: "p1", terminal: "term-1" });
  const restFrame = pn.render();
  const sizer = find(restFrame, "ph-actions-fade-p1-live");
  assert.ok(sizer && Array.isArray(sizer.styles.invisible), "rest sizer remains invisible");
  assert.equal(findAll(sizer, n => n.kind === "svg").length, 0, "invisible rest sizer allocates 0 hidden SVGs");
  assert.ok(sizer.childrenList.some(c => c.styles?.w?.[0] === 120), "invisible sizer reserves exact 120px for 4×24px + 3×8px icons");
  restFrame.handlers.on_hover(true, pn.cx);
  const hovFrame = pn.render();
  assert.equal(findAll(find(hovFrame, "ph-actions-fade-p1-live"), n => n.kind === "svg").length, 4);
  hovFrame.handlers.on_hover(false, pn.cx);
  const leaveFrame = pn.render();
  assert.equal(find(leaveFrame, "ph-actions-fade-p1-previous").childrenList.length, 6);
  pn.close();

  // 1b. Non-terminal (file) split pane rest state: single 120px spacer (0 SVGs) and 4-child hover-out SVG actions!
  const filePaneEnv = createHostEnv({
    panes: [
      { pane: "pf1", tab: "tab-1", mod: "echo-files", terminal: null, focused: false },
      { pane: "p2", tab: "tab-1", terminal: "term-2", cwd: "/repo", focused: true },
    ],
    focused: { space: "space-1", tab: "tab-1", pane: "p2", terminal: "term-2", cwd: "/repo" },
  });
  const pfn = await filePaneEnv.mount("echo-pane", { pane: "pf1", terminal: null });
  const fRest = pfn.render();
  const fSizer = find(fRest, "ph-actions-fade-pf1-live");
  assert.ok(fSizer && Array.isArray(fSizer.styles.invisible));
  assert.equal(fSizer.childrenList.length, 1, "non-terminal rest sizer has single 120px spacer child");
  assert.equal(fSizer.childrenList[0].styles?.w?.[0], 120);
  assert.equal(findAll(fSizer, n => n.kind === "svg").length, 0);
  fRest.handlers.on_hover(true, pfn.cx);
  const fHov = pfn.render();
  assert.equal(findAll(find(fHov, "ph-actions-fade-pf1-live"), n => n.kind === "svg").length, 4);
  fHov.handlers.on_hover(false, pfn.cx);
  const fLeave = pfn.render();
  const fPrev = find(fLeave, "ph-actions-fade-pf1-previous");
  assert.equal(fPrev.childrenList.length, 4, "non-terminal hover-out retains 4 SVG actions");
  assert.equal(findAll(fPrev, n => n.kind === "svg").length, 4);
  pfn.close();

  // 2. Tabs: skip inactive spaces' panes, verify ALL 10 (status × zoomed) symbol combinations + outgoing transition,
  //    and prove 0 JSON.stringify / JSON.parse calls during steady rendering!
  const otherSpaces = Array.from({ length: 30 }, (_, i) => ({
    id: `other-${i}`, name: `Other ${i}`, active: false,
    tabs: [{ id: `ot-${i}`, name: `Tab ${i}`, active: true }],
  }));
  const otherPanes = otherSpaces.map((s, i) => ({
    pane: `op-${i}`, tab: `ot-${i}`, mod: "echo-files", terminal: null, focused: false,
  }));
  const statuses = ["working", "blocked", "done", "idle", null];
  const comboTabs = statuses.flatMap((status, si) => [false, true].map((zoomed, zi) => ({
    id: `t-${si}-${zi}`,
    name: `T${si}${zi}`,
    active: si === 0 && zi === 0,
    ...(status != null ? { status } : {}),
    zoomed,
  })));
  const tabsEnv = createHostEnv({
    spaces: [{ id: "s-active", name: "Active", active: true, tabs: comboTabs }, ...otherSpaces],
    panes: [
      ...comboTabs.map((t, idx) => ({ pane: `p-a${idx}`, tab: t.id, terminal: `term-${idx}`, focused: idx === 0, cwd: "/repo" })),
      ...otherPanes,
    ],
    focused: { space: "s-active", tab: comboTabs[0].id, pane: "p-a0", terminal: "term-0", cwd: "/repo" },
  });
  let viewerRegistryReads = 0;
  const origGet = tabsEnv.store.get.bind(tabsEnv.store);
  tabsEnv.store.get = (k) => {
    if (k === "better-files.viewers" || k === "echo-files.viewers") viewerRegistryReads++;
    return origGet(k);
  };
  const tb = await tabsEnv.mount("echo-tabs", {});
  const tbFrame0 = await tb.pumpLayout();
  assert.equal(viewerRegistryReads, 0, "Tabs skips file viewer registry reads when active space has no file panes");

  // Verify all 10 (status × zoomed) symbol slots render exact SVGs/dots and exact pixel widths!
  for (let si = 0; si < statuses.length; si++) {
    for (let zi = 0; zi < 2; zi++) {
      const status = statuses[si];
      const zoomed = zi === 1;
      const tabId = `t-${si}-${zi}`;
      const statusW = status === "working" ? 12 : (status === "blocked" || status === "done") ? 6 : 0;
      const expectedW = statusW + (zoomed ? 12 + (statusW ? 3 : 0) : 0);
      const tabEl = find(tbFrame0, `tab-${tabId}`);
      assert.ok(tabEl, `tab-${tabId} renders`);
      const liveWrap = find(tabEl, `tab-symbol-${tabId}-live`);
      if (expectedW === 0) {
        assert.equal(liveWrap, null, `${tabId} (${status}, zoomed=${zoomed}) omits empty symbol slot`);
        continue;
      }
      assert.ok(liveWrap, `symbol slot exists for ${tabId}`);
      const slotWrapper = tabEl.childrenList.find(c => find(c, `tab-symbol-${tabId}-live`));
      assert.equal(slotWrapper?.styles?.w?.[0], expectedW, `${tabId} reserves exact ${expectedW}px symbol width`);
      const svgs = findAll(liveWrap, n => n.kind === "svg");
      const expectedSvgCount = (zoomed ? 1 : 0) + (status === "working" ? 1 : 0);
      const expectedDot = status === "blocked" || status === "done";
      assert.equal(svgs.length, expectedSvgCount, `${tabId} (${status}, zoomed=${zoomed}) renders exact SVG count`);
      if (zoomed) assert.ok(svgs.some(s => String(s.icon ?? "").includes("zoom")), `${tabId} renders zoom SVG`);
      if (expectedDot) {
        const dotEl = liveWrap.childrenList.find(c => c.styles?.bg);
        assert.equal(dotEl?.styles?.bg?.[0], tabsEnv.colors[status], `${tabId} (${status}) dot uses distinct ${status} theme color`);
      }
      assert.equal(liveWrap.childrenList.length, expectedSvgCount + (expectedDot ? 1 : 0), `${tabId} renders exact symbol child count`);
    }
  }

  // Transition working+zoomed -> done+unzoomed and verify outgoing Crossfade renders previous symbol, width=27, + ZERO JSON calls!
  vm.runInContext(`
    globalThis.__jsonCalls = 0;
    const _s = JSON.stringify, _p = JSON.parse;
    JSON.stringify = (...a) => { globalThis.__jsonCalls++; return _s(...a); };
    JSON.parse = (...a) => { globalThis.__jsonCalls++; return _p(...a); };
  `, tb.context);
  tabsEnv.spaces[0].tabs[1].status = "done";
  tabsEnv.spaces[0].tabs[1].zoomed = false;
  const tbFrame1 = tb.render();
  const transTab = find(tbFrame1, "tab-t-0-1");
  const prevSym = find(transTab, "tab-symbol-t-0-1-previous");
  assert.ok(prevSym, "status+zoom change produces outgoing symbol Crossfade");
  assert.equal(findAll(prevSym, n => n.kind === "svg").length, 2, "outgoing symbol preserves previous working+zoomed SVGs");
  const transSlot = transTab.childrenList.find(c => find(c, "tab-symbol-t-0-1-previous"));
  assert.equal(transSlot?.styles?.w?.[0], 27, "transitioning symbol slot keeps max(old, new) width = 27");
  // Steady second render with no state change.
  tb.render();
  const jsonCalls = vm.runInContext("globalThis.__jsonCalls", tb.context);
  assert.equal(jsonCalls, 0, "Tabs renders & transitions symbols with 0 JSON.stringify / JSON.parse calls");

  // When active space DOES contain a file pane (both HIG Files and legacy better-files), Tabs reads the matching registry!
  tabsEnv.panes.push({ pane: "p-file", tab: comboTabs[0].id, mod: "echo-files", terminal: null, focused: false });
  tb.render();
  assert.ok(viewerRegistryReads >= 1, "Tabs reads HIG viewer registry when active space has a HIG file pane");
  tabsEnv.panes.push({ pane: "p-legacy", tab: comboTabs[2].id, mod: "better-files", terminal: null, focused: false });
  tabsEnv.store.set("better-files.viewers", { legacyV: { tab: comboTabs[2].id, preview: true } });
  const tbLegacy = tb.render();
  const legacyTitle = find(tbLegacy, `tab-title-${comboTabs[2].id}`);
  assert.ok(Array.isArray(legacyTitle?.styles?.italic), "Tabs preserves legacy better-files preview italic styling");
  tb.close();
});

test("Files treeEdgeDrag stops when hidden and hig-ui pillScrollbar matches system contrast across callers (F-04/F-07)", async () => {
  // F-04: treeEdgeDrag 16ms callback stops itself when sidebarVisible() becomes false (window hide or tab switch).
  const env = createHostEnv({
    shared: {
      "echo.inspector": "files",
      "echo.system": { increaseContrast: false, reduceMotion: false, reduceTransparency: false },
    },
    settings: { theme: "echo-contrast-dark", zoom: 1 },
  });
  const has16msTimer = () => env.timers.some(t => !t.cancelled && t.active && t.interval === 16);
  const mod = await env.mount("echo-files", { mode: "sidebar", glassInspector: true }, { entry: "main.js" });
  mod.view.glassInspector = true;
  mod.view.hoverScrollbars = false;
  mod.view.startDefaultEdgeTrack(mod.cx);
  assert.equal(has16msTimer(), true, "treeEdgeDrag starts 16ms polling timer while visible");
  env.windowState.visible = false;
  await env.advanceTimers(32);
  assert.equal(has16msTimer(), false, "treeEdgeDrag timer cancels itself when window hides");
  assert.equal(mod.view.treeEdgeDrag, null);
  // Also stops on inspector tab switch while window stays visible.
  env.windowState.visible = true;
  mod.view.startDefaultEdgeTrack(mod.cx);
  assert.equal(has16msTimer(), true);
  env.store.set("echo.inspector", "source-control");
  await env.advanceTimers(32);
  assert.equal(has16msTimer(), false, "treeEdgeDrag timer cancels itself on inspector tab switch");
  assert.equal(mod.view.treeEdgeDrag, null);

  // F-07: pillScrollbar thumb color matches glassLook(t) consistently across callers passing look vs omitting look.
  const hig = await mod.evaluateFile("hig-ui.js");
  const darkTheme = { surface: "#111111", border: "#333333" };
  const lightTheme = { surface: "#f5f5f5", border: "#cccccc" };
  const makeBar = () => ({ absolute() { return this; }, inset_0() { return this; }, top() { return this; }, bottom() { return this; }, right() { return this; }, left() { return this; }, rounded_full() { return this; }, mode() { return this; } });
  const mockHandle = { content_size: () => ({ width: 200, height: 1000 }), viewport_size: () => ({ width: 200, height: 200 }), offset: () => ({ x: 0, y: 0 }) };
  const thumbBg = (t, look) => {
    const layer = hig.pillScrollbar(makeBar(), { id: "sb", handle: mockHandle, t, look, visible: true });
    return find(layer, "sb-scroll-thumb")?.styles?.bg?.[0] ?? null;
  };
  // echo-dark with OS Increase Contrast OFF -> #ffffff3d; echo-contrast-dark -> #ffffff66 across ALL callers!
  env.settings.theme = "echo-dark";
  env.store.set("echo.system", { increaseContrast: false });
  assert.equal(thumbBg(darkTheme, null), "#ffffff3d");
  assert.equal(thumbBg(darkTheme, hig.renderLook(darkTheme).look), "#ffffff3d");
  assert.equal(thumbBg(darkTheme, hig.glassLook(darkTheme)), "#ffffff3d");
  env.settings.theme = "echo-contrast-dark";
  assert.equal(thumbBg(darkTheme, null), "#ffffff66");
  assert.equal(thumbBg(darkTheme, hig.renderLook(darkTheme).look), "#ffffff66");
  assert.equal(thumbBg(darkTheme, hig.glassLook(darkTheme)), "#ffffff66");
  // echo-light -> #00000030; echo-contrast-light & OS Increase Contrast ON -> #00000055 across ALL callers!
  env.settings.theme = "echo-light";
  assert.equal(thumbBg(lightTheme, null), "#00000030");
  assert.equal(thumbBg(lightTheme, hig.renderLook(lightTheme).look), "#00000030");
  assert.equal(thumbBg(lightTheme, hig.glassLook(lightTheme)), "#00000030");
  env.settings.theme = "echo-contrast-light";
  assert.equal(thumbBg(lightTheme, null), "#00000055");
  assert.equal(thumbBg(lightTheme, hig.renderLook(lightTheme).look), "#00000055");
  assert.equal(thumbBg(lightTheme, hig.glassLook(lightTheme)), "#00000055");
  env.settings.theme = "echo-dark";
  env.store.set("echo.system", { increaseContrast: true });
  assert.equal(thumbBg(darkTheme, null), "#ffffff66");
  assert.equal(thumbBg(darkTheme, hig.renderLook(darkTheme).look), "#ffffff66");
  mod.close();
});
