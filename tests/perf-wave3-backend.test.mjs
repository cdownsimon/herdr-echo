import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, find, findLayoutNode, flushMicrotasks, ok, strings } from "./e2e/harness.mjs";

const files = "echo-files";
const git = "echo-git";
const cache = files + ".open-apps-cache";
const warming = files + ".open-apps-warming";
const records = "echo.inspector-records";
const heads = "echo.pane-heads";
const file = { path: "/repo/readme.txt", root: "/repo", on: null };
const space = "space-1", tab = "tab-1", pane = "pane-1";
const viewer = { mode: "viewer", viewer: "v", space, file };
const diff = { mode: "diff", space, source: { cwd: "/repo" } };
const sidebar = { mode: "sidebar" };
const source = { glassInspector: true };

function host(mod, options = {}) {
  return createHostEnv({
    inspectorOpen: true,
    panes: [{ pane, tab, mod, focused: true }],
    texts: {
      [file.path]: "hello",
      [`/app/mods/${files}/mod.json`]: JSON.stringify({ settings: { refresh: { tree: "17s", file: "3s" } } }),
      [`/app/mods/${git}/mod.json`]: JSON.stringify({ settings: { refresh: { status: "7s" } } }),
    },
    sharedInit: {
      [files + ".viewers"]: { v: { space, tab, pane, file } },
      [git + ".diff-tabs"]: { [space]: { tab, pane, source: diff.source } },
    },
    ...options,
  });
}

const intervals = env => env.activeTimers().map(t => t.interval).filter(Boolean).sort((a, b) => a - b);
const roles = [
  ["Files viewer", files, viewer, [300, 3000]],
  ["Files sidebar", files, sidebar, [300, 1500, 17000]],
  ["Files inspector", files, { ...sidebar, glassInspector: true }, [300, 17000]],
  ["Git diff", git, diff, [300, 7000]],
  ["Changes sidebar", git, sidebar, [300, 7000], { entry: "changes/main.js" }],
  ["Source Control with embedded Changes", git, source, [300, 1000, 7000]],
];

for (const [name, mod, props, expected, opts] of roles) {
  test(name + " sleeps without ticks and wakes once at configured intervals", async () => {
    const env = host(mod, { window: { visible: false } });
    const stack = findLayoutNode(env.layout, "inspector-body");
    const panel = mod === git ? "source-control" : "files";
    stack.active = panel;
    const app = await env.mount(mod, props, opts);
    const view = app.view.part ?? app.view;
    const isTab = props === viewer || props === diff;
    if (isTab) env.spaces[0].tabs.push({ id: "other", active: false });
    const flag = props === viewer ? "needsReadOnShow" : mod === files ? "treeReadOnShow" : "stale";
    await flushMicrotasks(40);
    assert.deepEqual(intervals(env), [], "settings resolved while hidden");
    const wake = async () => {
      app.render();
      app.render();
      assert.deepEqual(intervals(env), [], "restart waits for a live callback context");
      await env.advanceTimers(0);
      await flushMicrotasks(60);
      assert.deepEqual(intervals(env), expected);
      if (!view.changes) assert.equal(view[flag], false);
      app.render();
      await env.advanceTimers(300);
      assert.deepEqual(intervals(env), expected);
    };
    env.windowState.visible = true;
    await wake();
    let pauses = 0;
    if (props === viewer) view.pauseMedia = () => pauses++;
    for (const hide of ["window", ...(isTab ? ["tab", "space"] : props.glassInspector ? ["inspector"] : [])]) {
      const setVisible = visible => {
        if (hide === "window") env.windowState.visible = visible;
        if (hide === "tab") {
          env.spaces[0].tabs[0].active = visible;
          env.spaces[0].tabs[1].active = !visible;
          env.focused.tab = visible ? tab : "other";
        }
        if (hide === "space") env.spaces[0].active = visible;
        if (hide === "inspector") stack.active = visible ? panel : "browser";
      };
      const heavy = props === viewer ? "viewerView" : "renderDiffRows";
      const draw = view[heavy];
      if (isTab) {
        view[heavy] = () => assert.fail("built off-screen content");
        env.store.delete(heads);
      }
      const running = env.activeTimers().filter(t => t.interval);
      const beforePause = pauses;
      setVisible(false);
      app.render();
      if (isTab) {
        assert.ok(env.store.get(heads)?.[pane], "hidden pane still publishes its head");
        view[heavy] = draw;
      }
      if (props === viewer) assert.ok(pauses > beforePause);
      if (view.changes) assert.ok(!view.changes.stale, "Source Control owns the catch-up read");
      else assert.equal(view[flag], true);
      assert.ok(running.every(t => t.cancelled));
      assert.deepEqual(intervals(env), []);
      const before = env.execs.length;
      await env.advanceTimers(35000);
      assert.equal(env.execs.length, before);
      assert.deepEqual(intervals(env), []);
      setVisible(true);
      await wake();
    }
    // The host may stop painting a tab before its last scheduled poll.
    env.windowState.visible = false;
    await env.advanceTimers(1000);
    assert.deepEqual(intervals(env), []);
    env.windowState.visible = true;
    app.render();
    env.windowState.visible = false;
    await env.advanceTimers(0);
    assert.deepEqual(intervals(env), [], "a stale wake must recheck visibility");
    env.windowState.visible = true;
    app.render();
    app.close();
    await env.advanceTimers(20000);
    assert.deepEqual(env.activeTimers(), [], "closing cancels the queued wake");
  });
}

test("restored viewers and diffs paint before tab registration without starting polls", async () => {
  for (const [mod, props, draw, key, id, excluded] of [
    [files, viewer, "viewerView", files + ".viewers", "v", "others"],
    [git, diff, "renderDiffRows", git + ".diff-tabs", space, "before"],
  ]) {
    const env = host("terminal", { sharedInit: {} });
    const app = await env.mount(mod, props);
    const view = app.view.part ?? app.view;
    const render = view[draw].bind(view);
    let draws = 0;
    view[draw] = (...args) => { draws++; return render(...args); };
    app.render();
    assert.equal(draws, 1, "unknown tab ownership still paints");
    env.store.set(key, { [id]: { space, [excluded]: [tab] } });
    app.render();
    assert.equal(draws, 1, "a tab known to predate the viewer skips its body");
    await env.advanceTimers(3000);
    assert.deepEqual(intervals(env), []);
    app.close();
  }
});

test("directly mounted Changes loads its initial context with the inspector inactive", async () => {
  const env = host("terminal");
  const app = await env.mount(git, { ...sidebar, embedded: true, glassInspector: true }, { entry: "changes/main.js" });
  await flushMicrotasks(30);
  assert.equal(app.view.context, app.view.contextKey());
  assert.deepEqual(intervals(env), []);
  app.close();
});

function watchWrites(env) {
  const writes = [];
  const set = env.store.set.bind(env.store);
  env.store.set = (key, value) => { writes.push([key, value]); return set(key, value); };
  return writes;
}

const appEntry = name => {
  const app = { bundle: "org." + name, name };
  return { defaultApp: app, apps: [app] };
};

test("Open In shares warm and probe results across copies, only notifying subscribed viewers", async () => {
  const warm = Promise.withResolvers(), probe = Promise.withResolvers();
  const env = host(files, { exec: (_bin, args) => {
    if (args.includes("--warm-open-apps")) return warm.promise;
    if (args.includes("--open-apps")) return probe.promise;
  } });
  const writes = watchWrites(env);
  const worker = await env.mount(files, { mode: "snapshots" });
  // mount() creates a fresh VM. Construct copies from this worker's module in the same VM.
  const copy = path => {
    const v = new worker.exports.default();
    v.file = { path };
    v.viewerId = "v";
    v.notifies = 0;
    v.notifyViewer = () => v.notifies++;
    v.syncOpenApps(worker.cx);
    return v;
  };
  const a = copy("/a.pdf"), b = copy("/b.pdf"), reset = copy("/reset.pdf"), closed = copy("/closed.pdf");
  reset.resetOpenApps();
  await closed.close();
  closed.viewerVisible = reset.viewerVisible = () => assert.fail("detached viewer still subscribed");
  await flushMicrotasks(20);
  const calls = flag => env.execs.filter(e => e.args.includes(flag)).length;
  assert.equal(calls("--warm-open-apps"), 1);
  assert.equal(calls("--open-apps"), 0);
  warm.resolve(ok(JSON.stringify({ pdf: appEntry("Preview") })));
  await flushMicrotasks(20);
  assert.deepEqual([a.notifies, b.notifies, reset.notifies, closed.notifies], [1, 1, 0, 0]);
  const label = v => v.viewerOpenSpec(env.colors).triggerLabel;
  assert.equal(label(a), "Open in Preview");
  const c = copy("/one.blend"), d = copy("/two.blend");
  await flushMicrotasks(20);
  assert.equal(calls("--open-apps"), 1);
  await c.close();
  c.viewerVisible = closed.viewerVisible;
  probe.resolve(ok(JSON.stringify(appEntry("Blender"))));
  await flushMicrotasks(20);
  assert.deepEqual([a.notifies, b.notifies, c.notifies, d.notifies], [1, 1, 0, 1]);
  const e = copy("/three.blend");
  await flushMicrotasks(20);
  assert.equal(label(d), "Open in Blender");
  assert.equal(label(e), "Open in Blender");
  assert.equal(label(a), "Open in Preview");
  assert.equal(calls("--open-apps"), 1);
  assert.deepEqual(writes.filter(([k]) => k === cache || k === warming), []);
  for (const v of [a, b, reset, d, e]) await v.close();
  worker.close();
});

test("failed probes stay local and run only once per suffix and module version", async () => {
  const env = host(files, { exec: (_bin, args) => {
    if (args.includes("--warm-open-apps")) return ok("{}");
    if (args.includes("--open-apps")) return ok("invalid");
  } });
  const writes = watchWrites(env);
  for (let version = 1; version <= 2; version++) {
    const app = await env.mount(files, viewer);
    await flushMicrotasks(30);
    const v = app.view;
    v.file = { path: "/file.blend" };
    v.syncOpenApps(app.cx);
    await flushMicrotasks(20);
    v.syncOpenApps(app.cx);
    await flushMicrotasks(20);
    assert.equal(env.execs.filter(e => e.args.includes("--warm-open-apps")).length, version);
    assert.equal(env.execs.filter(e => e.args.includes("--open-apps")).length, version);
    assert.equal(v.viewerOpenSpec(env.colors).choices[0].label, "Show in Finder");
    app.close();
  }
  assert.deepEqual(writes.filter(([k]) => k === cache || k === warming), []);
});

test("snapshots reclaim legacy cache and warming keys even when editors are already populated", async () => {
  const legacy = { pdf: appEntry("Preview") };
  const env = host(files, { sharedInit: {
    [cache]: legacy, [warming]: true, [files + ".editors"]: [], [files + ".has-changes"]: true,
  } });
  const writes = watchWrites(env);
  const worker = await env.mount(files, { mode: "snapshots" });
  const v = new worker.exports.default();
  v.file = { path: "/a.pdf" };
  v.syncOpenApps(worker.cx);
  await flushMicrotasks(20);
  assert.deepEqual(writes, [[cache, null], [warming, null]]);
  assert.equal(v.viewerOpenSpec(env.colors).triggerLabel, "Open in Preview");
  assert.equal(env.execs.length, 0);
  await v.close();
  worker.close();
});

test("inspector records share the pane grace and throttle, pruning only ready machines with no live ID", async () => {
  const ids = ["live", "gone", "nuc/live", "nuc/gone", "offline/gone", "unknown/gone"];
  const saved = Object.fromEntries(ids.map(id => [id, { view: "files", open: true }]));
  const env = host(files, {
    machines: [{ name: null, layout: "loading" }, { name: "nuc", layout: "ready" }, { name: "offline", layout: "unavailable" }],
    spaces: [{ id: "live", active: true, machine: null, tabs: [] }, { id: "nuc/live", machine: "nuc", tabs: [] }],
    sharedInit: { [records]: saved },
  });
  const writes = watchWrites(env);
  const worker = await env.mount(files, { mode: "snapshots" });
  const keys = () => Object.keys(env.store.get(records));
  await env.advanceTimers(14999);
  assert.deepEqual(keys(), ids);
  await env.advanceTimers(1);
  assert.deepEqual(keys(), ids.filter(id => id !== "nuc/gone"), "no pane heads required");
  env.machines[0].layout = "ready";
  env.machines[1].layout = "loading";
  env.spaces.pop();
  env.store.set(heads, { missing: {}, "nuc/pane": {} });
  await env.advanceTimers(4999);
  assert.ok(keys().includes("gone"));
  await env.advanceTimers(1);
  assert.deepEqual(keys(), ["live", "nuc/live", "offline/gone", "unknown/gone"]);
  assert.deepEqual(Object.keys(env.store.get(heads)), ["nuc/pane"]);
  await env.advanceTimers(5000);
  assert.equal(writes.filter(([k]) => k === records).length, 2, "no rewrite when unchanged");
  env.machines[1].layout = "ready";
  await env.advanceTimers(5000);
  assert.deepEqual(keys(), ["live", "offline/gone", "unknown/gone"]);
  worker.close();
});

test("checking never starts tasks, polls, file reads, watches, writes or cache migration", async () => {
  const helpers = [
    ["snapshots", files, { mode: "snapshots" }],
    ["mentions", files, { mode: "mentions", overlay: "picker", origin: { space, tab, pane, terminal: "term-1", cwd: "/repo" } }],
    ["open-diff", git, { role: "open-diff", overlay: "diff", space, source: diff.source, selection: { path: "file.js" } }],
    ["panel-key", git, { overlay: "panel" }, null, { entry: "changes/main.js" }],
  ];
  for (const [, mod, props, , opts] of [...roles, ...helpers]) {
    const env = host(mod, { checking: true, sharedInit: {} });
    env.panes[0].terminal = "term-1";
    env.store.set(cache, { pdf: appEntry("Preview") });
    env.store.set(warming, true);
    const seed = env.store.set.bind(env.store);
    const writes = watchWrites(env);
    const reads = [];
    env.readTextFileHandler = path => { reads.push(path); return null; };
    const app = await env.mount(mod, props, opts);
    const copy = new app.exports.default();
    const cx = { ...app.cx, spawn: () => assert.fail("spawn while checking") };
    copy.init(props, cx);
    for (const visible of [false, true]) {
      env.windowState.visible = visible;
      seed(git + ".tags", visible);
      const frame = app.render();
      copy.render(cx);
      if (props.mode === "mentions" || props.role === "open-diff") assert.equal(frame, null);
    }
    app.close();
    await copy.close(cx);
    await flushMicrotasks(20);
    for (const events of [writes, reads, env.timers, env.watches, env.execs, env.hcs, env.ran, env.closedOverlays])
      assert.deepEqual(events, []);
  }
});

async function wake(env, app) {
  app.render();
  app.render();
  await env.advanceTimers(0);
  await flushMicrotasks();
}

test("viewer wake rereads the file once before the next poll", async () => {
  const env = host(files);
  const reads = [];
  env.readTextFileHandler = path => {
    if (path === file.path) reads.push(env.texts[path]);
    return env.texts[path] ?? null;
  };
  const app = await env.mount(files, viewer);
  assert.equal(app.view.text, "hello");
  env.windowState.visible = false;
  app.render();
  env.texts[file.path] = "changed";
  await env.advanceTimers(4000);
  assert.deepEqual(reads, ["hello"]);
  env.windowState.visible = true;
  await wake(env, app);
  assert.deepEqual(reads, ["hello", "changed"]);
  assert.equal(app.view.text, "changed");
  app.close();
});

for (const mode of ["remote sidebar", "remote inspector", "local watcher"]) {
  test(mode + " revalidates the correct folder listings on short visits", async () => {
    const remote = mode.startsWith("remote");
    const glassInspector = mode.endsWith("inspector");
    let name = "old";
    const listings = [];
    const env = host("terminal", {
      machines: [{ name: "box", layout: "ready" }],
      exec(bin, args, opts) {
        if (bin !== "sh" || args[2] !== "files") return;
        const path = args[3];
        listings.push([path, opts.on]);
        return ok(path + "\0" + (path === "/repo" ? "d\0src\0" : "") + "f\0" + name + "\0");
      },
    });
    const machine = env.spaces[0].machine = remote ? "box" : null;
    const stack = findLayoutNode(env.layout, "inspector-body");
    const app = await env.mount(files, { ...sidebar, glassInspector });
    const v = app.view;
    v.toggleFolder("src", app.cx);
    await flushMicrotasks();
    const both = [["/repo", machine], ["/repo/src", machine]];
    const names = () => ["", "src"].map(path => v.entries.get(path).find(e => !e.dir).name);
    assert.deepEqual(listings.splice(0), both);
    assert.deepEqual(names(), ["old", "old"]);
    for (const next of ["new", "newer", "latest"]) {
      if (glassInspector) stack.active = "source-control";
      else env.windowState.visible = false;
      app.render();
      name = next;
      const watched = !remote && next === "new";
      if (watched) v.treeSession.watch.trigger(["/repo/src/old"]);
      if (!remote && next === "newer") v.treeSession.watch.trigger([]);
      await flushMicrotasks();
      await env.advanceTimers(20000);
      assert.deepEqual(listings, []);
      env.windowState.visible = true;
      stack.active = "files";
      await wake(env, app);
      await env.advanceTimers(5000);
      assert.deepEqual(listings.splice(0), watched ? [both[1]] : both);
      assert.deepEqual(names(), [watched ? "old" : next, next]);
    }
    app.close();
  });
}

function gitHost() {
  const env = host("terminal", {
    machines: [{ name: "box", layout: "ready" }],
    exec(bin, args) {
      if (args.includes("--show-toplevel")) return ok("/repo\n");
      if (bin === "git" && args.includes("status") && args.includes("--porcelain=v1"))
        return ok(" M " + env.changedPath + "\0");
    },
  });
  env.changedPath = "old.txt";
  return env;
}

const statuses = env => env.execs.filter(e => e.args.includes("status") && e.args.includes("--porcelain=v1"));

for (const props of [sidebar, diff]) {
  test("stale Git " + props.mode + " refreshes actual status once on wake", async () => {
    const env = gitHost();
    env.panes[0].mod = git;
    const app = await env.mount(git, props, { entry: "changes/main.js" });
    await flushMicrotasks();
    assert.equal(app.view.files[0].path, "old.txt");
    env.windowState.visible = false;
    app.render();
    env.changedPath = "new.txt";
    await env.advanceTimers(9000);
    assert.equal(statuses(env).length, 1);
    env.windowState.visible = true;
    await wake(env, app);
    assert.equal(statuses(env).length, 2);
    assert.equal(app.view.files[0].path, "new.txt");
    app.close();
  });
}

test("remote Source Control coalesces elapsed deadlines and explicit refreshes across short visits", async () => {
  const { env, app, stack } = await remoteSource();
  const sc = app.view.part;
  const { sourceSnapshots } = await app.evaluateFile("source-snapshots.js");
  const requests = [];
  const request = sourceSnapshots.request.bind(sourceSnapshots);
  sourceSnapshots.request = (item, ...args) => {
    requests.push([item.cwd, item.on, item.space]);
    return request(item, ...args);
  };
  const visit = async (hidden, path, manual = false) => {
    stack.active = "files";
    app.render();
    env.changedPath = path;
    if (manual) sc.refresh(app.cx);
    const before = statuses(env).length;
    await env.advanceTimers(hidden);
    assert.equal(statuses(env).length, before);
    assert.deepEqual(requests, []);
    stack.active = "source-control";
    await wake(env, app);
    app.render();
    await env.advanceTimers(2500);
    assert.deepEqual(requests.splice(0), [["/repo", "box", space]]);
    assert.equal(statuses(env).length, before + 1);
    assert.equal(sc.changes.files[0].path, path);
  };
  await visit(8000, "first.txt");
  await visit(8000, "second.txt");
  await visit(200, "manual.txt", true);
  await visit(8000, "both.txt", true);
  await env.advanceTimers(4500);
  assert.deepEqual(requests, [["/repo", "box", space]], "parent and embedded poll share a deadline");
  assert.equal(statuses(env).length, 6);
  app.close();
});

test("Source Control keeps dirty repositories when the inspector hides before the callback", async () => {
  const env = gitHost();
  const stack = findLayoutNode(env.layout, "inspector-body");
  stack.active = "source-control";
  const app = await env.mount(git, source);
  const sc = app.view.part;
  await flushMicrotasks();
  app.render();
  sc.watchRepos([{ path: "/repo/sub" }], app.cx);
  await flushMicrotasks();
  const sub = sc.watched.get("/repo/sub");
  const reads = () => env.execs.filter(e => e.opts.cwd === "/repo/sub" && e.args.includes("status"));
  stack.active = "files";
  app.render();
  sub.pending.trigger(["/repo/sub/.git/index"]);
  await flushMicrotasks();
  assert.equal(reads().length, 0, "direct event is deferred");
  assert.equal(sub.dirty, true);
  stack.active = "source-control";
  app.render();
  assert.ok(sc.renderTimer);
  stack.active = "files";
  app.render();
  await env.advanceTimers(0);
  assert.equal(reads().length, 0, "queued callback rechecks the inspector");
  assert.equal(sub.dirty, true);
  stack.active = "source-control";
  await wake(env, app);
  assert.equal(reads().length, 1);
  assert.equal(sub.dirty, false);
  app.close();
});

for (const hide of ["window", "inspector"]) {
  test(`pausing the Files tree on ${hide} hide stops a scrollbar drag immediately`, async () => {
    const env = host(files);
    const app = await env.mount(files, { ...sidebar, glassInspector: true, hoverScrollbars: false });
    app.render();
    app.view.startDefaultEdgeTrack(app.cx);
    const drag = app.view.treeEdgeDrag;
    assert.equal(drag.interval, 16);
    assert.ok(!drag.cancelled);
    if (hide === "window") env.windowState.visible = false;
    else findLayoutNode(env.layout, "inspector-body").active = "source-control";
    // The sidebar may stop rendering before the next drag sample.
    assert.equal(app.view.syncTreeTimers(app.cx), false);
    assert.ok(drag.cancelled);
    assert.equal(app.view.treeEdgeDragging, false);
    assert.equal(app.view.treeEdgeDrag, null);
    await env.advanceTimers(5000);
    assert.deepEqual(intervals(env), []);
    app.close();
  });
}

for (const ambiguous of [false, true]) {
  test(`claimTab clears exclusions on ${ambiguous ? "delayed" : "immediate"} pane binding`, async () => {
    const env = host(files);
    const binding = () => env.store.get(files + ".viewers").v;
    Object.assign(binding(), { tab: null, pane: null, others: ["previous"] });
    if (ambiguous) env.panes.push({ tab, pane: "second", mod: files });
    const app = await env.mount(files, viewer);
    assert.equal(binding().tab, tab);
    if (ambiguous) {
      assert.equal(binding().pane, null);
      assert.deepEqual(binding().others, ["previous"]);
      env.panes.pop();
      await env.advanceTimers(300);
    }
    assert.equal(binding().pane, pane);
    assert.equal(binding().others, null);
    app.close();
  });
}

test("a focused viewer keeps its content through a missing pane report and a reused tab ID", async () => {
  const env = host(files);
  const saved = { ...file, path: "/repo/b.md" };
  env.texts[saved.path] = "# Hello from B\nBody line";
  const binding = () => env.store.get(files + ".viewers").v;
  Object.assign(binding(), { file: saved, others: ["restored"] });
  const app = await env.mount(files, { ...viewer, file: saved });
  await env.advanceTimers(100);
  assert.match(strings(app.render()), /Hello from B/);
  env.spaces[0].tabs[0].id = "restored";
  env.focused = { space, tab: "restored", pane, terminal: null };
  env.panes.pop();
  assert.match(strings(app.render()), /Hello from B/);
  await env.advanceTimers(450);
  assert.deepEqual(intervals(env), []);
  assert.equal(binding().tab, tab, "focus alone cannot rebind the viewer");
  const focus = env.focused;
  for (const change of [{ pane: "other" }, { terminal: "term" }, { space: "other" }, { tab: "other" }]) {
    env.focused = { ...focus, ...change };
    assert.deepEqual(app.render().childrenList, []);
  }
  env.focused = focus;
  env.spaces[0].tabs.push({ id: tab, active: false });
  assert.deepEqual(app.render().childrenList, []);
  env.spaces[0].tabs.pop();
  env.panes.push({ mod: files, tab: "restored", pane });
  await wake(env, app);
  assert.match(strings(app.render()), /Hello from B/);
  assert.equal(binding().tab, "restored");
  assert.equal(binding().others, null);
  assert.deepEqual(intervals(env), [300, 3000]);
  app.close();
});

test("viewer retains unresolved content and rebinds only the exact restored pane", async () => {
  const env = host(files);
  const app = await env.mount(files, viewer);
  const view = app.view;
  const binding = () => env.store.get(files + ".viewers").v;
  const render = view.viewerView.bind(view);
  let draws = 0;
  view.viewerView = (...args) => { draws++; return render(...args); };
  app.render();
  assert.equal(draws, 1);
  const active = env.spaces[0].tabs[0];
  active.active = false;
  env.focused.tab = null;
  app.render();
  assert.equal(draws, 2, "unknown active tab must keep the body");
  active.active = true;
  active.id = env.focused.tab = "restored";
  env.panes.push({ tab: active.id, pane: "unrelated", mod: files });
  binding().pane = null;
  binding().others = ["old"];
  app.render();
  assert.equal(binding().tab, tab, "a saved tab without pane evidence cannot claim another pane");
  binding().pane = pane;
  app.render();
  assert.equal(draws, 2, "a different active tab must skip the body");
  assert.equal(binding().tab, tab);
  assert.deepEqual(intervals(env), []);
  env.panes[0].tab = active.id;
  env.panes[0].mod = "terminal";
  app.render();
  assert.equal(binding().tab, tab, "wrong mod");
  env.panes[0].mod = files;
  env.panes.push({ ...env.panes[0] });
  app.render();
  assert.equal(binding().tab, tab, "ambiguous pane identity");
  env.panes.pop();
  binding().others = [active.id];
  await wake(env, app);
  assert.equal(draws, 4);
  assert.equal(binding().tab, active.id);
  assert.equal(binding().pane, pane);
  assert.equal(binding().others, null, "an exact pane match supersedes old tab exclusions");
  assert.deepEqual(intervals(env), [300, 3000]);
  active.active = false;
  env.spaces[0].tabs.push({ id: "elsewhere", active: true });
  env.focused.tab = "elsewhere";
  app.render();
  assert.equal(draws, 4);
  assert.deepEqual(intervals(env), []);
  app.close();
});

const diffKey = git + ".diff-tabs";
const pick = (path, cwd = "/repo") => ({
  ...diff, source: { cwd }, selection: { path, context: JSON.stringify({ cwd }), scope: "unstaged" },
});

test("checking cannot bind or rename an eligible pending diff tab", async () => {
  const env = host(git, { checking: true });
  env.spaces[0].tabs[0].name = "Untitled";
  const props = pick("next.txt");
  const pending = { [space]: { ...props, pending: env.now, before: ["origin"], tab: null, pane: null } };
  env.store.set(diffKey, structuredClone(pending));
  const writes = watchWrites(env);
  const app = await env.mount(git, props);
  app.render();
  assert.deepEqual(env.store.get(diffKey), pending);
  assert.deepEqual(writes, []);
  assert.deepEqual(env.ran, []);
  app.close();
});

test("diff starts its configured timers before first paint and cancels both on close", async () => {
  const env = host(git, { sharedInit: {} });
  const app = await env.mount(git, diff);
  await flushMicrotasks();
  assert.deepEqual(intervals(env), [300, 7000]);
  app.close();
  await env.advanceTimers(8000);
  assert.deepEqual(env.activeTimers(), []);
});

test("diff status polling floors a 50ms setting at one second", async () => {
  const env = host(git);
  env.texts[`/app/mods/${git}/mod.json`] = JSON.stringify({ settings: { refresh: { status: "50ms" } } });
  const app = await env.mount(git, diff);
  await flushMicrotasks();
  assert.deepEqual(intervals(env), [300, 1000]);
  app.close();
});

test("a status tick puts both diff timers to sleep before the next follow tick", async () => {
  const env = host(git);
  const app = await env.mount(git, diff);
  await flushMicrotasks();
  await env.advanceTimers(6950);
  assert.deepEqual(intervals(env), [300, 7000]);
  env.windowState.visible = false;
  await env.advanceTimers(50);
  assert.deepEqual(intervals(env), []);
  app.close();
});

test("an active diff keeps polling when another tab replaces the registry slot", async () => {
  const env = host(git);
  const app = await env.mount(git, diff);
  await wake(env, app);
  env.spaces[0].tabs.push({ id: "second" });
  env.panes.push({ mod: git, tab: "second", pane: "p2" });
  env.store.set(diffKey, { [space]: { ...diff, tab: "second", pane: "p2" } });
  app.render();
  await env.advanceTimers(600);
  assert.deepEqual(intervals(env), [300, 7000]);
  app.close();
});

for (const cached of [true, false]) {
  test(`a different terminal tab skips the diff with only a ${cached ? "cached" : "saved"} tab ID`, async () => {
    const env = host(git);
    if (!cached) env.store.set(diffKey, { [space]: { tab: "obsolete", pane, source: diff.source } });
    const app = await env.mount(git, diff);
    if (cached) {
      app.render();
      env.store.delete(diffKey);
    }
    env.spaces[0].tabs.push({ id: "shell" });
    env.panes.push({ tab: "shell", pane: "p2", terminal: "term-2" });
    env.run("tab.select", { id: "shell" });
    app.view.part.renderDiffRows = () => assert.fail("built an off-screen diff");
    assert.deepEqual(app.render().childrenList, []);
    assert.deepEqual(intervals(env), []);
    app.close();
  });
}

test("a focused diff retains its added text while the restored Git pane is missing", async () => {
  const env = gitHost();
  env.panes[0].mod = git;
  env.focused.terminal = null;
  env.routes.push({ prefix: ["--literal-pathspecs", "diff"], handler: () => ok("@@ -1 +1 @@\n-before\n+important\n") });
  const props = pick("old.txt");
  env.store.set(diffKey, { [space]: { ...props, tab, pane } });
  const app = await env.mount(git, props);
  await wake(env, app);
  assert.match(strings(app.render()), /important/);
  env.spaces[0].tabs[0].id = env.focused.tab = "restored";
  env.panes.pop();
  const checkGap = async () => {
    assert.match(strings(app.render()), /important/);
    await env.advanceTimers(450);
    assert.match(strings(app.render()), /important/);
    assert.deepEqual(intervals(env), []);
  };
  await checkGap();
  const focus = env.focused;
  const entry = env.store.get(diffKey)[space];
  env.store.set(diffKey, { [space]: { ...entry, before: ["restored"] } });
  await checkGap();
  assert.equal(env.store.get(diffKey)[space].tab, tab, "focus only preserves the cached diff");
  for (const [label, changes] of [
    ["old tab still listed", { listed: true }],
    ["both pane IDs missing", { focus: { pane: null }, entry: { pane: null } }],
    ["different pane", { focus: { pane: "other" } }],
    ["terminal focus", { focus: { terminal: "term-1" } }],
    ["different space", { focus: { space: "other" } }],
    ["different tab", { focus: { tab: "other" } }],
    ["no focus", { focus: null }],
  ]) {
    if (changes.listed) env.spaces[0].tabs.push({ id: tab, active: false });
    env.focused = changes.focus === null ? null : { ...focus, ...changes.focus };
    env.store.set(diffKey, { [space]: { ...entry, ...changes.entry } });
    const frame = app.render();
    assert.doesNotMatch(strings(frame), /important/, label);
    assert.deepEqual(frame.childrenList, [], label);
    assert.deepEqual(intervals(env), [], label);
    if (changes.listed) env.spaces[0].tabs.pop();
  }
  env.focused = focus;
  env.store.set(diffKey, { [space]: entry });
  env.panes.push({ tab: "restored", pane: "sibling", terminal: "term-2" });
  await checkGap();
  env.panes.pop();
  env.store.set(diffKey, { [space]: { ...props, tab: "restored", pane } });
  await checkGap();
  env.panes.push({ mod: git, pane, tab: "restored" });
  assert.match(strings(app.render()), /important/);
  env.spaces[0].tabs.push({ id: "shell" });
  env.panes.push({ tab: "shell", pane: "p2", terminal: "term-2" });
  env.run("tab.select", { id: "shell" });
  assert.deepEqual(app.render().childrenList, []);
  app.close();
});

test("a cold focused diff uses its obsolete saved tab while the pane report is missing", async () => {
  const env = host(git, { panes: [], focused: { space, tab, pane, terminal: null } });
  const props = pick("old.txt");
  env.store.set(diffKey, { [space]: { ...props, tab: "obsolete", pane } });
  const app = await env.mount(git, props);
  assert.ok(!app.view.part.ownerTab);
  assert.ok(find(app.render(), git + "-diff"));
  await env.advanceTimers(7000);
  assert.deepEqual(intervals(env), []);
  assert.equal(statuses(env).length, 0);
  app.close();
});

test("diff keeps painting without polls during tab restore and on a second Git tab", async () => {
  const env = gitHost();
  env.panes[0].mod = git;
  const props = pick("original.txt");
  env.store.set(diffKey, { [space]: { ...props, tab, pane } });
  const app = await env.mount(git, props);
  await wake(env, app);
  assert.deepEqual(intervals(env), [300, 7000]);
  const checkBody = () => {
    assert.ok(find(app.render(), git + "-diff"));
    assert.equal(app.view.part.path, "original.txt");
    assert.deepEqual(intervals(env), []);
  };
  const active = env.spaces[0].tabs[0];
  active.active = false;
  env.focused.tab = null;
  checkBody();
  active.active = true;
  active.id = env.focused.tab = env.panes[0].tab = "restored";
  checkBody();
  env.spaces[0].tabs.push({ id: "graph" });
  env.panes.push({ mod: git, tab: "graph", pane: "graph-pane" });
  env.run("tab.select", { id: "graph" });
  checkBody();
  await env.advanceTimers(8000);
  assert.equal(statuses(env).length, 1);
  app.close();
});

for (const ambiguous of [false, true]) {
  test("pending diff binds the exact pane " + (ambiguous ? "after ambiguity clears" : "on first render"), async () => {
    const env = gitHost();
    const props = pick("first.txt");
    const entry = () => env.store.get(diffKey)[space];
    env.store.set(diffKey, { [space]: {
      source: props.source, selection: props.selection, tab: null, pane: null, pending: env.now, before: ["origin"],
    } });
    env.panes[0].mod = git;
    if (ambiguous) env.panes.push({ pane: "extra", tab, mod: git });
    const first = await env.mount(git, props);
    first.render();
    if (ambiguous) {
      assert.equal(entry().pane, null);
      assert.equal(entry().tab, null);
      env.panes.pop();
      first.render();
    }
    assert.deepEqual([entry().pane, entry().tab, entry().pending], [pane, tab, null]);
    await env.advanceTimers(3000);
    assert.deepEqual(intervals(env), [300, 7000]);
    const { openDiff } = await first.evaluateFile("preview.js");
    const next = pick("next.txt");
    openDiff(env.spaces[0], next.source, next.selection);
    assert.equal(env.ran.filter(([cmd]) => cmd === "tab.new").length, 0);
    assert.ok(env.ran.some(([cmd, args]) => cmd === "tab.select" && args.id === tab));
    await env.advanceTimers(600);
    assert.equal(first.view.part.path, "next.txt");
    first.close();
  });
}

for (const selection of [undefined, { context: JSON.stringify(diff.source), scope: "unstaged" }]) {
  test(`a diff with ${selection ? "a pathless" : "no"} selection clears the previous file header`, async () => {
    const env = gitHost();
    env.panes[0].mod = git;
    env.store.set(diffKey, { [space]: { tab, pane, source: diff.source, selection } });
    env.store.set(heads, { [pane]: { title: "older.txt", detail: "Saved" } });
    const app = await env.mount(git, diff);
    await wake(env, app);
    await env.advanceTimers(8100);
    assert.equal(env.store.get(heads)[pane].title, "No file");
    app.close();
  });
}

test("a diff cannot publish a header for a missing registry pane", async () => {
  const env = host(git);
  env.store.set(diffKey, { [space]: { tab, pane: "missing", source: diff.source } });
  const writes = watchWrites(env);
  const app = await env.mount(git, diff);
  await wake(env, app);
  await env.advanceTimers(300);
  assert.equal(writes.some(([key]) => key === heads), false);
  app.close();
});

for (const [original, path, hasHeader] of [
  ["terminal", "second.txt", true],
  ["graph", "second.txt", true],
  ["terminal", "second.txt", false],
  ["terminal", "No file", true],
]) {
  test(`cold diff ${hasHeader ? "preserves" : "creates"} the header for ${path} behind ${original}`, async () => {
    const env = gitHost();
    if (original === "graph") env.panes[0].mod = git;
    env.spaces[0].tabs.push({ id: "two" });
    env.panes.push({ mod: git, tab: "two", pane: "p2" });
    const props = pick(path);
    env.store.set(diffKey, { [space]: { ...props, tab: "two", pane: "p2", before: [tab] } });
    const saved = { title: path, detail: "Saved" };
    if (hasHeader) env.store.set(heads, { p2: saved });
    const app = await env.mount(git, props);
    await wake(env, app);
    await env.advanceTimers(600);
    assert.equal(Boolean(find(app.render(), git + "-diff")), original === "graph");
    assert.equal(statuses(env).length, 0);
    assert.deepEqual(intervals(env), []);
    if (hasHeader) assert.deepEqual(env.store.get(heads).p2, saved);
    else assert.equal(env.store.get(heads)?.p2?.title, "No file");
    env.run("tab.select", { id: "two" });
    await wake(env, app);
    await env.advanceTimers(600);
    assert.equal(statuses(env).length, 1);
    assert.equal(app.view.part.path, path);
    assert.equal(env.store.get(heads).p2.title, path);
    assert.notEqual(env.store.get(heads).p2.detail, "Saved");
    env.run("tab.select", { id: tab });
    app.view.part.path = "updated.txt";
    app.render();
    assert.equal(env.store.get(heads).p2.title, "updated.txt");
    app.close();
  });
}

async function remoteSource() {
  const env = gitHost();
  env.spaces[0].machine = "box";
  const stack = findLayoutNode(env.layout, "inspector-body");
  stack.active = "source-control";
  const app = await env.mount(git, source);
  await flushMicrotasks();
  app.render();
  assert.equal(app.view.part.changes.files[0]?.path, "old.txt");
  assert.equal(statuses(env).length, 1);
  return { env, app, stack };
}

for (const signal of ["reload", "command", "pending", "manual + pending", "changed", "changed + reload"]) {
  test("remote wake coalesces " + signal + " into one status read", async () => {
    const { env, app, stack } = await remoteSource();
    for (const hidden of [8000, 500]) {
      const before = statuses(env).length;
      if (signal === "command") env.windowState.visible = false;
      else stack.active = "files";
      app.render();
      if (signal.includes("reload")) env.store.set(git + ".reload", { at: env.now, root: "/repo", on: "box" });
      if (signal.includes("changed")) env.store.set(git + ".changed", env.now);
      if (signal === "command") assert.ok(await app.dispatch("refresh"));
      if (signal === "pending") env.store.set(git + ".pending-commands", ["refresh"]);
      if (signal === "manual + pending") {
        app.view.part.refresh(app.cx);
        env.store.set(git + ".pending-commands", ["refresh", "refresh"]);
      }
      env.changedPath = `${hidden}.txt`;
      await env.advanceTimers(hidden);
      assert.equal(statuses(env).length, before);
      env.windowState.visible = true;
      stack.active = "source-control";
      await wake(env, app);
      app.render();
      await env.advanceTimers(2500);
      assert.equal(statuses(env).length, before + 1);
      assert.equal(app.view.part.changes.files[0].path, `${hidden}.txt`);
      assert.ok(!env.store.get(git + ".pending-commands"));
    }
    app.close();
  });
}

test("embedded follow consumes a graph change before the inspector renders", async () => {
  const { env, app } = await remoteSource();
  env.store.set(git + ".changed", env.now);
  await env.advanceTimers(600);
  assert.equal(statuses(env).length, 2);
  await wake(env, app);
  await env.advanceTimers(1000);
  assert.equal(statuses(env).length, 2);
  app.close();
});

function blockNextStatus(env) {
  const original = env.execHandler;
  const blocked = Promise.withResolvers();
  env.execHandler = (bin, args, opts) => {
    if (args.includes("status") && args.includes("--porcelain=v1")) {
      env.execHandler = original;
      return blocked.promise;
    }
    return original(bin, args, opts);
  };
  return blocked;
}

test("a second manual refresh while busy gets exactly one follow-up without a revision", async () => {
  const { env, app } = await remoteSource();
  const blocked = blockNextStatus(env);
  const sc = app.view.part;
  sc.refresh(app.cx);
  await flushMicrotasks();
  assert.equal(statuses(env).length, 2);
  sc.refresh(app.cx);
  await env.advanceTimers(1200);
  assert.equal(statuses(env).length, 2);
  env.changedPath = "manual.txt";
  blocked.resolve(ok(" M first.txt\0"));
  await flushMicrotasks();
  await env.advanceTimers(2500);
  app.render();
  assert.equal(statuses(env).length, 3);
  assert.equal(sc.changes.files[0].path, "manual.txt");
  app.close();
});

test("render and poll during a blocked initial load do not queue another read", async () => {
  const env = gitHost();
  env.spaces[0].machine = "box";
  findLayoutNode(env.layout, "inspector-body").active = "source-control";
  const blocked = blockNextStatus(env);
  const app = await env.mount(git, source);
  await wake(env, app);
  await env.advanceTimers(1500);
  await wake(env, app);
  assert.equal(statuses(env).length, 1);
  blocked.resolve(ok(" M initial.txt\0"));
  await flushMicrotasks();
  await wake(env, app);
  await env.advanceTimers(2500);
  assert.equal(statuses(env).length, 1);
  assert.equal(app.view.part.changes.files[0].path, "initial.txt");
  app.close();
});

for (const hide of [false, true]) {
  test("a later revision during a blocked wake read gets one follow-up " + (hide ? "after resuming" : "while visible"), async () => {
    const { env, app, stack } = await remoteSource();
    stack.active = "files";
    app.render();
    await env.advanceTimers(8000);
    const blocked = blockNextStatus(env);
    const reload = at => env.store.set(git + ".reload", { root: "/repo", on: "box", at });
    reload(env.now);
    stack.active = "source-control";
    await wake(env, app);
    assert.equal(statuses(env).length, 2);
    await env.advanceTimers(600);
    const { sourceSnapshots } = await app.evaluateFile("source-snapshots.js");
    assert.ok(!sourceSnapshots.foreground.rerun, "the first revision was already covered");
    reload(env.now);
    env.store.set(git + ".changed", env.now);
    env.changedPath = "later.txt";
    await wake(env, app);
    await env.advanceTimers(600);
    assert.equal(statuses(env).length, 2);
    if (hide) {
      stack.active = "files";
      app.render();
      assert.deepEqual(intervals(env), []);
    }
    blocked.resolve(ok(" M first.txt\0"));
    await flushMicrotasks();
    app.render();
    if (hide) {
      await env.advanceTimers(2500);
      assert.equal(statuses(env).length, 2, "the blocked read must not start a hidden follow-up");
      stack.active = "source-control";
      await wake(env, app);
    }
    await env.advanceTimers(2500);
    assert.equal(statuses(env).length, 3);
    assert.equal(app.view.part.changes.files[0].path, "later.txt");
    app.close();
  });
}

test("failed remote wake observes the full status interval before retrying", async () => {
  const { env, app, stack } = await remoteSource();
  stack.active = "files";
  app.render();
  await env.advanceTimers(8000);
  const original = env.execHandler;
  env.execHandler = (bin, args) => {
    if (args.includes("status") && args.includes("--porcelain=v1")) {
      env.execHandler = original;
      return { code: 1, stdout: "", stderr: "offline" };
    }
    return original(bin, args);
  };
  stack.active = "source-control";
  await wake(env, app);
  assert.equal(statuses(env).length, 2);
  env.changedPath = "recovered.txt";
  await env.advanceTimers(6999);
  assert.equal(statuses(env).length, 2);
  await env.advanceTimers(1);
  app.render();
  assert.equal(statuses(env).length, 3);
  assert.equal(app.view.part.changes.files[0].path, "recovered.txt");
  app.close();
});
