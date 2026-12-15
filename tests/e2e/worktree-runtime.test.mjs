import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHostEnv, element, find, findAll, flushMicrotasks, mountHigUi, plain } from "./harness.mjs";

const spacesMod = "echo-spaces";
const orderKey = "echo.space-order";
const space = (id, active = false) => ({ id, name: id, active, folder: "/" + id, tabs: [{ id: id + "-tab", active: true }] });
const pane = s => ({ pane: s.id + "-pane", tab: s.tabs[0].id, cwd: s.folder, terminal: s.id + "-term" });

async function tree(options = {}) {
  const rows = [space("parent", true), space("other"), space("child"), space("sibling")];
  const env = createHostEnv({ checking: true, spaces: rows, panes: rows.map(pane), ...options });
  const body = await env.mount(spacesMod, {});
  for (const s of env.spaces) {
    body.view.git[JSON.stringify([null, s.folder])] = s.id === "other" ? null : {
      name: "repo", branch: s.id, repo: "main", linked: s.id !== "parent",
    };
  }
  return { env, body };
}

test("each departing row completes its own fade and collapse during 500 replacements", async () => {
  const { env, inst, higUi } = await mountHigUi();
  for (const prime of [true, false]) {
    const motion = new higUi.RefreshRows();
    for (let i = 0; i <= 500; i++) {
      const rows = motion.reconcile("spaces", [{ key: String(i), signature: i }]);
      assert.ok(rows.length < 35, `retained ${rows.length} rows at ${i}`);
      const driver = motion.driver("rows");
      if (driver && prime) driver.handlers.on_size_change({}, inst.cx);
      await env.advanceTimers(16);
    }
    await env.advanceTimers(500);
    assert.equal(motion.reconcile("spaces", [{ key: "500", signature: 500 }]).length, 1);
    assert.equal(motion.effects.size, 0);
  }
});

test("theme colors with alpha render with a single alpha byte", async () => {
  const { env, body } = await tree();
  Object.assign(env.colors, { accent: "#2468ac80", blocked: "#b88444aa" });
  const ui = await body.evaluateFile("hig-ui.js");
  assert.equal(ui.withAlpha(env.colors.accent, "55"), "#2468ac55");
  assert.equal(ui.withAlpha("system-accent", "55"), "system-accent");
  assert.equal(ui.withAlpha(null, "55"), null);
  const drawn = body.render();
  assert.ok(findAll(drawn, node => node.styles?.border_color?.[0] === "#2468ac55").length);
  env.store.set(ui.transparencyKey, true);
  assert.equal(ui.attentionGlass(element(), env.colors).styles.bg[0], "#b8844420");
  for (const node of findAll(drawn, () => true))
    assert.doesNotMatch(JSON.stringify(node.styles, (key, value) => key === "context" ? undefined : value), /"#[\da-f]{10}"/i);
});

test("click restores a focused row to the destination pane with a deferred Space echo", async () => {
  const { env, body } = await tree();
  const run = env.run.bind(env);
  env.run = (command, args) => command === "space.select" ? env.ran.push([command, plain(args)]) : run(command, args);
  body.view.rowFocus.get("parent").focused = true;
  for (const id of ["other", "child", "sibling"]) {
    if (id === "sibling") env.panes = env.panes.filter(p => p.pane !== "sibling-pane");
    const row = find(body.render(), "space-" + id);
    row.handlers["on_mouse_down:left"]({}, body.cx);
    env.ran.length = 0;
    row.handlers["on_mouse_up:left"]({}, body.cx);
    const expected = [["space.select", { id }]];
    if (id !== "sibling") expected.push(["pane.focus", { pane: id + "-pane" }]);
    assert.deepEqual(env.ran, expected);
  }
});

test("visible tree order reaches shortcuts before native moves echo; manual fold marks the active child", async () => {
  const { env, body } = await tree({ checking: false });
  const nav = await env.mount(spacesMod, { role: "navigation" });
  const run = env.run.bind(env);
  env.run = (command, args) => command === "space.move" ? env.ran.push([command, plain(args)]) : run(command, args);
  body.render();
  await flushMicrotasks();
  assert.deepEqual(plain(env.store.get(orderKey)), ["parent", "child", "sibling", "other"]);
  assert.deepEqual(env.ran.filter(([name]) => name === "space.move"), [
    ["space.move", { id: "child", index: 2 }], ["space.move", { id: "sibling", index: 3 }],
  ]);
  const moves = () => env.ran.filter(([name]) => name === "space.move").length;
  body.render(); await flushMicrotasks(); assert.equal(moves(), 2);
  env.now += 1001; body.render(); await flushMicrotasks(); assert.equal(moves(), 4);
  nav.view.navigate("select-space:2");
  assert.equal(env.spaces.find(s => s.active).id, "child");
  body.render();
  body.view.toggleWorktree("parent", body.cx);
  assert.ok(find(body.render(), "worktree-active-parent"));
  assert.equal(find(body.render(), "space-child"), null);
  await flushMicrotasks();
  assert.deepEqual(plain(env.store.get(orderKey)), ["parent", "other"]);
  env.run("space.select", { id: "other" }); body.render();
  env.run("space.select", { id: "child" });
  assert.ok(find(body.render(), "space-selection"));
  assert.ok(find(body.render(), "space-child"));
  assert.equal(body.view.foldedTrees.has("parent"), false);
  await flushMicrotasks();
  nav.view.navigate("next-space");
  assert.equal(env.spaces.find(s => s.active).id, "sibling");
  nav.view.navigate("previous-space");
  assert.equal(env.spaces.find(s => s.active).id, "child");
  env.store.set("echo.agent-order", {});
  env.agents.push({ address: "a", space: "parent" });
  assert.doesNotThrow(() => nav.view.navigate("next-agent"));
});

test("child drops stay within siblings; a vanished source or target emits no move", async () => {
  const { body, env } = await tree();
  const drag = (from, over) => {
    body.view.pressed = from; body.view.over = over; body.view.dragged = true;
    body.view.finishDrag(body.cx);
  };
  body.render();
  drag("child", "other");
  assert.equal(env.ran.some(([c]) => c === "space.move"), false);
  drag("child", "sibling");
  assert.deepEqual(env.ran.at(-1), ["space.move", { id: "child", index: 4 }]);
  env.ran.length = 0;
  env.spaces.splice(env.spaces.findIndex(s => s.id === "child"), 1);
  drag("child", "sibling"); drag("sibling", "child");
  assert.equal(env.ran.length, 0);
});

test("removed Space IDs are retained through exit and then evicted from all three caches", async () => {
  const { env, body } = await tree();
  const removed = "other";
  env.spaces.find(s => s.id === removed).name = 42;
  assert.ok(find(body.render(), "space-other"));
  body.view.foldedTrees.add(removed);
  body.view.born[removed] = env.now;
  env.spaces.splice(env.spaces.findIndex(s => s.id === removed), 1);
  body.render();
  assert.ok(body.view.spaceRows.effects.has(removed));
  assert.ok(body.view.shown.has(removed));
  await env.advanceTimers(501);
  body.render();
  assert.equal(body.view.shown.has(removed), false);
  assert.equal(removed in body.view.born, false);
  assert.equal(body.view.foldedTrees.has(removed), false);
});

test("grouped interleaved agents, broken storage and failed pin acknowledgements recover", async () => {
  const prefix = "echo-agents.";
  const storage = new Map([[prefix + "changed", "{"], [prefix + "pins", '["a"]']]);
  let writes = 0;
  storage.set = () => { writes++; throw Error("storage unavailable"); };
  const env = createHostEnv({ checking: true, storage, sharedInit: { [prefix + "sort"]: "grouped" },
    agents: ["a", "b", "c"].map((address, i) => ({ address, space: i === 1 ? "B" : "A", status: "working", seq: i })),
    terminals: [{ address: "a", state: "live", labels: {} }] });
  const body = await env.mount(spacesMod, {});
  const view = body.view.agentsList;
  const frame = body.render();
  assert.equal(writes, 0, "history persistence is deferred");
  const group = findAll(frame, n => n.elementId === "sp-A");
  assert.equal(group.length, 1);
  for (const address of ["a", "b", "c"]) assert.ok(find(frame, "working-activity-" + address));
  const nodes = findAll(frame, () => true);
  assert.equal(new Set(nodes).size, nodes.length);
  await flushMicrotasks();
  assert.equal(writes, 1);
  const pins = () => env.ran.filter(([cmd]) => cmd === "terminal.pin").length;
  assert.equal(pins(), 1);
  body.render(); assert.equal(pins(), 1);
  env.now += 5001;
  body.render(); assert.equal(pins(), 2);
  env.terminals[0].labels["herdr.pinned"] = true;
  body.render(); assert.equal(view.migratingPins.size, 0);
  assert.doesNotThrow(() => view.adoptTracking({ [prefix + "changed"]: "[]", [prefix + "pins"]: "{}" }));
  for (let i = 0; i < 600; i++) view.track([{ address: "gone" + i, status: "working" }], env.now + i);
  assert.ok(Object.keys(view.changed).length <= 513);
});

test("Git classifies real primary, separate-dir, submodule and linked checkouts and preserves porcelain fields", async t => {
  const { higUi } = await mountHigUi();
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "herdr-git-classify-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const exec = (cmd, args, { cwd }) => {
    const r = spawnSync(cmd, ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args],
      { cwd, encoding: "utf8", env: gitEnv });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const git = (cwd, ...args) => {
    const r = exec("git", args, { cwd });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const main = path.join(tmp, "main"), separate = path.join(tmp, "separate"), meta = path.join(tmp, "meta");
  for (const dir of [main, separate]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main", ...(dir === separate ? ["--separate-git-dir=" + meta] : []));
    git(dir, "commit", "--allow-empty", "-qm", "fixture");
  }
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", separate, "nested");
  const linked = path.join(tmp, " linked\npath ");
  git(main, "worktree", "add", "-qb", "topic", linked);
  git(main, "worktree", "lock", "--reason", "review later", linked);
  for (const dir of [main, separate, path.join(main, "nested"), linked]) {
    const info = await higUi.classifyGitCheckout(exec, dir, null);
    assert.equal(info.linked, dir === linked);
    assert.equal(info.top, dir);
    assert.equal(info.main, dir === linked ? main : dir);
    assert.equal(info.name, path.basename(info.main));
  }
  const nested = path.join(main, "nested");
  const nestedLinked = path.join(tmp, "nested-linked");
  git(nested, "worktree", "add", "--detach", nestedLinked);
  assert.equal((await higUi.classifyGitCheckout(exec, nestedLinked, null)).main, nested);
  const parse = cwd => plain(higUi.parseWorktreePorcelainZ(git(cwd, "worktree", "list", "--porcelain", "-z")));
  const [root, child] = parse(main);
  assert.equal(root.primary, true);
  assert.deepEqual(child, { path: linked, branch: "topic", head: git(main, "rev-parse", "HEAD").trim(),
    bare: false, detached: false, locked: true, lockReason: "review later", prunable: false, primary: false });
  const bare = path.join(tmp, ".bare");
  git(tmp, "clone", "-q", "--bare", main, bare);
  const detached = path.join(tmp, "detached");
  git(bare, "worktree", "add", "--detach", detached);
  const records = parse(bare);
  assert.equal(records[0].bare, true); assert.equal(records[1].detached, true);
  assert.ok(records.every(row => !row.primary));
  assert.equal((await higUi.classifyGitCheckout(exec, detached, null)).main, bare);
  assert.equal(await higUi.classifyGitCheckout(exec, tmp, null), null);
  await assert.rejects(higUi.classifyGitCheckout(() => ({ code: 1, stderr: "offline" }), main, "away"), /offline/);
});

test("the unified sidebar shows one seeded slab, clears the traffic lights and follows native scroll offsets", async () => {
  const { env, body } = await tree();
  const ui = await body.evaluateFile("hig-ui.js");
  for (const reduced of [false, true]) {
    env.store.set(ui.systemKey, { reduceMotion: reduced });
    env.store.set(ui.sidebarMotionKey, { kind: "enter", serial: 19, seed: true });
    const frame = body.render(), slab = find(frame, "hig-sidebar");
    assert.equal(findAll(frame, n => n.elementId === "hig-sidebar").length, 1);
    assert.deepEqual(find(frame, "sidebar-traffic-clearance").styles.h, [38]);
    assert.deepEqual(slab.styles.left, [0]);
    assert.deepEqual(slab.styles.opacity, [0.28]);
    find(frame, "sidebar-entry-19").handlers.on_size_change({}, body.cx);
    await env.advanceTimers(0);
    assert.equal(env.store.get(ui.sidebarMotionKey).seed, false);
    assert.deepEqual(find(body.render(), "hig-sidebar").styles.opacity, [1]);
  }
  // Hover scrollbar is cleared on sidebar exit/hidden so it never sticks across hide/show.
  find(body.render(), "glass-spaces-list-viewport").handlers.on_hover(true, body.cx);
  assert.ok(body.view.hoveredScrollbars?.has("glass-spaces-list"));
  env.store.set(ui.sidebarMotionKey, { kind: "exit", serial: 20 });
  body.render();
  assert.equal(body.view.hoveredScrollbars?.has("glass-spaces-list"), false);
  env.store.set(ui.sidebarMotionKey, { kind: "hidden", serial: 21 });
  assert.deepEqual(find(body.render(), "hig-sidebar").styles.opacity, [0]);
  assert.equal(find(body.render(), "sidebar-entry-21"), null);
  body.view.edges.viewport = 50;
  for (const y of [0, -30, 30, 0]) {
    body.view.scroll.offset = () => ({ y });
    const frame = body.render();
    assert.equal(body.view.edges.top, y !== 0);
    const fade = find(frame, "scroll-edge-top");
    if (y) assert.deepEqual(fade.childrenList.map(c => c.styles.h[0]), [14]);
    else assert.equal(fade, null);
  }
  const custom = await env.mount(spacesMod, { continuousTop: true });
  assert.equal(find(custom.render(), "sidebar-traffic-clearance"), null);
  const tight = await env.mount(spacesMod, { trafficClearance: false });
  const tightFrame = tight.render();
  assert.equal(find(tightFrame, "sidebar-traffic-clearance"), null);
  assert.deepEqual(find(tightFrame, "sidebar-fill-live").styles.rounded, [12]);
});

test("new Spaces participate in navigation before the shared order refreshes", async () => {
  const { env } = await tree();
  env.store.set(orderKey, ["vanished", "parent", "child", "other", "sibling"]);
  const fresh = space("new");
  env.spaces.push(fresh);
  env.panes.push(pane(fresh));
  const nav = await env.mount(spacesMod, { role: "navigation" });
  nav.view.navigate("select-space:5");
  assert.equal(env.spaces.find(s => s.active).id, "new");
  nav.view.navigate("next-space");
  assert.equal(env.spaces.find(s => s.active).id, "parent");
  nav.view.navigate("previous-space");
  assert.equal(env.spaces.find(s => s.active).id, "new");
});
