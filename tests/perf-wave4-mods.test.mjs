import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, fail, find, findLayoutNode, flushMicrotasks, ok, strings } from "./e2e/harness.mjs";
import { FOCUS, KEYBOARD, OPEN_REQUEST, PAGES, REPORT, localOpenRequest, mergeReport, openUrl, samePage } from "../mods/echo-browser/pages.js";

const BROWSER = "echo-browser";
const WIDTH = BROWSER + ".inspector-width";
const MEASURED = BROWSER + ".pane-bounds";
const TABS = "echo-tabs";
const DRAG = TABS + ".drag";

function windowHandlers(node, move = false, up = true) {
  const keys = Object.keys(node.handlers).filter(key => key.startsWith("on_window_mouse_"));
  assert.deepEqual(keys.sort(), [
    ...(move ? ["on_window_mouse_move"] : []),
    ...(up ? ["on_window_mouse_up", "on_window_mouse_up:left"] : []),
  ]);
  return node.handlers;
}

function writesTo(env, key) {
  const writes = [];
  env.store.set = function (name, value) {
    if (name === key) writes.push(value);
    return Map.prototype.set.call(this, name, value);
  };
  return writes;
}

function fire(cx, handler, event, count) {
  const before = cx.notifies;
  handler(event, cx);
  assert.equal(cx.notifies - before, count, "notify count for " + JSON.stringify(event));
}

// Use 2x zoom so the half-point boundary is a full window pixel.
const point = (x, pressed_button = "left") => ({ position: { x: 2 * x, y: 20 }, bounds: { x: 0 }, pressed_button });

async function inspector(width = 478, active = "files") {
  const env = createHostEnv({ inspectorOpen: true, settings: { zoom: 2 } });
  findLayoutNode(env.layout, "inspector").size.px = width;
  findLayoutNode(env.layout, "inspector-body").active = active;
  const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
  const rail = () => find(header.render(), "inspector-tab-rail");
  const pill = () => find(rail(), "inspector-tab-selection").styles;
  return { env, header, cx: header.cx, rail, pill };
}

test("inspector tracks only a press, coalesces rendered motion and commits the release target once", async () => {
  const { env, cx, rail, pill } = await inspector();
  fire(cx, windowHandlers(rail()).on_mouse_down, point(10), 1);
  const handlers = windowHandlers(rail(), true);
  const move = (x, count) => fire(cx, handlers.on_window_mouse_move, point(x), count);
  move(13.99, 0);
  move(14, 1); // Threshold crossing lifts the pill even at a clamped position.
  move(-100, 0);
  assert.deepEqual(pill().left, [0]);
  move(100, 1);
  move(100.25, 0);
  move(100.49, 0);
  move(100.5, 1);
  assert.deepEqual(pill().left, [25.5]);
  move(150.875, 1);
  move(151, 1); // Cross the gap midpoint by 0.125 pt.
  assert.equal(rail().childrenList[1].styles.w[0], 150);
  move(500, 1);
  move(600, 0);
  assert.deepEqual(pill().left, [304]);
  assert.deepEqual(env.ran, []);
  fire(cx, handlers.on_window_mouse_up, point(151), 1);
  windowHandlers(rail());
  fire(cx, handlers.on_window_mouse_up, point(500), 0);
  assert.equal(env.store.get("echo.inspector-motion").view, "source-control");
  assert.deepEqual(env.ran.map(([cmd]) => cmd), ["echo-chrome.finish-panel"]);
});

test("compact inspector repaints when width alone crosses half a point", async () => {
  const { cx, rail, pill } = await inspector(170, "source-control");
  fire(cx, rail().handlers.on_mouse_down, point(10), 1);
  const move = rail().handlers.on_window_mouse_move;
  fire(cx, move, point(20), 1);
  const before = pill();
  fire(cx, move, point(20.5), 0);
  fire(cx, move, point(20.625), 1);
  assert.ok(pill().left[0] - before.left[0] < 0.5);
  assert.ok(pill().w[0] - before.w[0] >= 0.5);
});

test("deactivation and Reduce Motion remove the scrub move listener and invalidate late releases", async () => {
  const { env, cx, rail } = await inspector();
  for (const reason of ["inactive", "reduced"]) {
    fire(cx, windowHandlers(rail()).on_mouse_down, point(10), 1);
    const handlers = windowHandlers(rail(), true);
    fire(cx, handlers.on_window_mouse_move, point(200), 1);
    if (reason === "inactive") env.windowState.active = false;
    else env.store.set("echo.system", { reduceMotion: true });
    windowHandlers(rail());
    fire(cx, handlers.on_window_mouse_up, point(200), 0);
    assert.deepEqual(env.ran, []);
    env.windowState.active = true;
  }
  const tab = find(rail(), "inspector-tab-browser");
  tab.handlers.on_mouse_down(point(10), cx);
  windowHandlers(rail());
  assert.deepEqual(find(rail(), "inspector-tab-selection").styles.h, [24]);
  tab.handlers.on_click({}, cx);
  assert.equal(env.store.get("echo.inspector-motion").view, "browser");
  assert.deepEqual(find(rail(), "inspector-pill-boost").styles.opacity, [0]);
});

test("inspector publishes only changed whole window pixels for a Browser pane or an existing width", async () => {
  const { env, header, cx } = await inspector();
  const writes = writesTo(env, WIDTH);
  const resize = find(header.render(), "hig-inspector-tabs").handlers.on_size_change;
  for (const width of [700, 704.25]) resize({ width }, cx);
  await env.advanceTimers(0);
  assert.deepEqual(writes, []);
  assert.equal(header.view.panelWidth, 352.125);
  env.panes.push({ mod: BROWSER, pane: "web", tab: "background" });
  for (const width of [704.25, 704.49, 704.49]) resize({ width }, cx);
  await env.advanceTimers(0);
  assert.deepEqual(writes, [704]);
  env.panes.pop();
  for (const width of [704.45, 704.5]) {
    resize({ width }, cx);
    await env.advanceTimers(0);
  }
  assert.deepEqual(writes, [704, 705]);
  resize({ width: 705.49 }, cx);
  resize({ width: 0 }, cx);
  resize({ width: 706 }, cx);
  resize({ width: 705 }, cx);
  await env.advanceTimers(0);
  assert.deepEqual(writes, [704, 705], "a queued resize cannot replace a newer measurement");
});

test("an existing Browser pane receives the first integer inspector measurement", async () => {
  const env = createHostEnv({ inspectorOpen: true, settings: { zoom: 2 }, panes: [{ mod: BROWSER, tab: "tab-1" }] });
  const header = await env.mount("echo-chrome", { role: "inspector-tabs" });
  find(header.render(), "hig-inspector-tabs").handlers.on_size_change({ width: 812 }, header.cx);
  await env.advanceTimers(0);
  assert.equal(env.store.get(WIDTH), 812);
  assert.equal(header.view.panelWidth, 406);
});

test("opening the first Browser pane backfills effective width without another resize", async () => {
  const { env, header, cx } = await inspector(352);
  cx.spawn = fn => fn(cx); // QuickJS enters a spawned task inline.
  const writes = writesTo(env, WIDTH);
  find(header.render(), "hig-inspector-tabs").handlers.on_size_change({ width: 811.5 }, cx);
  header.render();
  await env.advanceTimers(0);
  assert.deepEqual(writes, []);
  env.panes.push({ pane: "web", mod: BROWSER, tab: "tab-1" });
  header.render();
  const timer = header.view.inspectorWidthTimer;
  assert.ok(timer);
  for (let i = 0; i < 15; i++) header.render();
  assert.equal(header.view.inspectorWidthTimer, timer);
  assert.equal(env.activeTimers().length, 1);
  assert.equal(env.activeTimers()[0], timer);
  assert.deepEqual(writes, [], "no shared writes during render");
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812]);
  assert.equal(header.view.panelWidth, 405.75);
});

test("inspector defers inline host work, replaces pending measurements and rechecks Browser eligibility", async () => {
  const { env, header, cx } = await inspector();
  cx.spawn = fn => fn(cx);
  const writes = writesTo(env, WIDTH);
  const resize = find(header.render(), "hig-inspector-tabs").handlers.on_size_change;
  resize({ width: 811.5 }, cx);
  env.panes.push({ pane: "web", mod: BROWSER, tab: "tab-1" });
  header.render();
  assert.deepEqual(writes, []);
  let timer = env.activeTimers().find(t => t.ms === 0);
  assert.ok(timer);
  for (const width of [811.9, 813, 812]) {
    resize({ width }, cx);
    assert.equal(timer.cancelled, true);
    timer.cb(cx); // A callback already queued for delivery cannot publish or retire its replacement.
    assert.deepEqual(writes, []);
    timer = env.activeTimers().find(t => t.ms === 0);
    assert.ok(timer);
  }
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812]);
  env.store.delete(WIDTH);
  resize({ width: 818 }, cx);
  const browser = env.panes.pop();
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812], "the last Browser pane disappeared before dispatch");
  env.panes.push(browser);
  header.render();
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812, 818], "returning Browser retries without another resize");
});

test("inspector dispatch rereads both the shared width and the latest measured pixels", async () => {
  const { env, header, cx } = await inspector();
  const writes = writesTo(env, WIDTH);
  env.panes.push({ pane: "web", mod: BROWSER, tab: "tab-1" });
  const resize = find(header.render(), "hig-inspector-tabs").handlers.on_size_change;
  resize({ width: 812 }, cx);
  env.store.set(WIDTH, 812);
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812], "another writer already published this width");
  resize({ width: 814 }, cx);
  header.view.inspectorPixels = 817.5; // Change only the cached reading, without replacing the timer.
  await env.advanceTimers(0);
  assert.deepEqual(writes, [812, 818]);
});

test("closing the inspector cancels a pending width publication even if its callback arrives late", async () => {
  const { env, header, cx } = await inspector();
  const writes = writesTo(env, WIDTH);
  env.panes.push({ pane: "web", mod: BROWSER, tab: "tab-1" });
  find(header.render(), "hig-inspector-tabs").handlers.on_size_change({ width: 890 }, cx);
  const timer = env.activeTimers().find(t => t.ms === 0);
  assert.ok(timer);
  header.close();
  assert.equal(timer.cancelled, true);
  timer.cb(cx);
  await env.advanceTimers(0);
  assert.deepEqual(writes, []);
});

test("Browser keeps observing split origins across layout changes and out-and-back resizing", async () => {
  const env = createHostEnv({ panes: [{ pane: "web", mod: BROWSER, tab: "tab-1" }] });
  const browser = await env.mount(BROWSER);
  const body = () => browser.render();
  const bounds = { x: 420, y: 110, width: 320, height: 600 };
  const size = async () => {
    body().handlers.on_size_change(bounds, browser.cx);
    await flushMicrotasks();
  };
  const sample = async (handler = "on_window_mouse_move") => {
    const tree = body();
    windowHandlers(tree, true, false)[handler]({ bounds }, browser.cx);
    await flushMicrotasks();
    assert.equal(env.store.get(MEASURED).key, tree.elementId.slice("browser-body:".length));
    assert.equal(env.store.get(MEASURED).x, bounds.x);
    assert.equal(env.store.get(MEASURED).y, bounds.y);
    assert.doesNotMatch(strings(body()), /Move the pointer/);
    windowHandlers(body(), true, false);
  };
  windowHandlers(body(), false, false);
  await size();
  windowHandlers(body(), false, false);
  env.panes.unshift({ pane: "left", tab: "tab-1" });
  env.panes.push({ pane: "right", tab: "tab-1" });
  windowHandlers(body(), true, false);
  await size();
  assert.match(strings(body()), /Move the pointer/);
  await sample();
  const writes = writesTo(env, MEASURED);
  await sample();
  assert.equal(writes.length, 0, "identical split measurements stay local");
  bounds.width = 280;
  await size();
  assert.equal(env.store.get(MEASURED), null);
  bounds.width = 320;
  await size();
  assert.match(strings(body()), /Move the pointer/, "old width must not revive the obsolete origin");
  bounds.x = 460;
  await sample();
  bounds.x = 480;
  await sample();
  bounds.x = 490;
  await sample("on_mouse_down_out");
  bounds.height = 560;
  await size();
  assert.equal(env.store.get(MEASURED), null);
  bounds.height = 600;
  await size();
  assert.equal(env.store.get(MEASURED), null, "restoring the height cannot revive the old y");
  bounds.y = 140;
  await sample();
  const oldId = body().elementId;
  const sidebar = findLayoutNode(env.layout, "sidebar");
  sidebar.size.px += 12;
  assert.notEqual(body().elementId, oldId);
  windowHandlers(body(), true, false);
  await size();
  assert.equal(env.store.get(MEASURED), null, "a new key invalidates equal-sized bounds immediately");
  sidebar.size.px -= 12;
  await size();
  assert.equal(body().elementId, oldId);
  assert.equal(env.store.get(MEASURED), null);
  assert.match(strings(body()), /Move the pointer/);
  await sample();
  env.panes.pop(); // Last pane can dock once sized, with no pointer sample.
  await size();
  assert.doesNotMatch(strings(body()), /Move the pointer/);
  bounds.x = 500;
  await sample("on_mouse_down");
  env.panes[0].zoomed = true;
  windowHandlers(body(), false, false);
  env.panes[0].zoomed = false;
  env.panes[1].zoomed = true;
  windowHandlers(body(), false, false);
});

test("a restored leading Browser split needs a pointer until its first measurement", async () => {
  const { env, tab, ctrl, slot } = await browserSession({
    panes: [{ pane: "web", mod: BROWSER, focused: true, tab: "tab-1" }, { pane: "terminal", tab: "tab-1" }],
    sharedInit: { [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }] } } } },
  });
  const bounds = { x: 254, y: 84, width: 500, height: 600 };
  tab.render().handlers.on_size_change({ width: 500, height: 600 }, tab.cx);
  await flushMicrotasks();
  await env.advanceTimers(1800);
  assert.equal(ctrl.view.dir ?? null, null);
  assert.equal(strings(tab.render()), "Move the pointer to show the page.");
  for (const x of [254, 264]) {
    windowHandlers(tab.render(), true, false).on_window_mouse_move({ bounds: { ...bounds, x } }, tab.cx);
    await flushMicrotasks();
    assert.equal(env.store.get(MEASURED).x, x);
    assert.doesNotMatch(strings(tab.render()), /Move the pointer/);
    ctrl.render();
    await flushMicrotasks();
    assert.equal(slot().slot.width, 488);
    assert.equal(slot().slot.right, 1280 - x - 494);
  }
  tab.close();
  await ctrl.close();
});

test("Browser scrollbar ignores stale and foreign inspector motion without clearing hover", async () => {
  const pages = Array.from({ length: 34 }, (_, i) => ({ id: "p" + i }));
  const env = createHostEnv({ inspectorOpen: true, sharedInit: {
    [PAGES]: { spaces: { "space-1": { pages, active: "p0" } } },
  } });
  findLayoutNode(env.layout, "inspector-body").active = "browser";
  const panel = await env.mount(BROWSER, { role: "inspector" });
  const tree = panel.render();
  find(tree, "browser-list").handlers.on_size_change({ width: 320, height: 480 }, panel.cx);
  find(tree, "browser-list-content").handlers.on_size_change({ width: 320, height: 940 }, panel.cx);
  const hover = value => find(panel.render(), "browser-list-viewport").handlers.on_hover(value, panel.cx);
  const thumb = () => Boolean(find(panel.render(), "browser-list-scroll-thumb"));
  let serial = 0;
  const phase = (kind, age, space = "space-1", seed = true) =>
    env.store.set("echo.inspector-motion", { kind, seed, space, at: env.now - age, serial: ++serial });
  hover(true);
  assert.ok(thumb());
  for (const [kind, duration, reduceMotion = false] of [
    ["exit", 140], ["enter", 180], ["exit", 100, true], ["enter", 100, true],
  ]) {
    env.store.set("echo.system", { reduceMotion });
    phase(kind, 0, "other");
    assert.ok(thumb(), "another space cannot suppress the thumb");
    phase(kind, 6000);
    assert.ok(thumb(), "external layout.show retains hover after " + kind);
    hover(false);
    assert.equal(thumb(), false);
    hover(true);
    assert.ok(thumb());
    phase(kind, duration - 1);
    assert.equal(thumb(), false);
    hover(true);
    assert.equal(thumb(), false, "even renewed hover waits for live motion");
    await env.advanceTimers(1);
    if (kind === "exit") {
      assert.equal(thumb(), false, "a late exit-frame enter cannot restore viewport hover");
      await env.advanceTimers(200 - duration);
      hover(true);
    }
    assert.ok(thumb(), "hover works again after " + kind);
  }
  phase("enter", 0, "space-1", false);
  assert.ok(thumb());
  panel.close();
});

test("local HTML reopens the page reported by WebKit while preserving the file URL and access folder", () => {
  for (const root of ["tmp", "var", "etc"]) {
    const url = "file:///" + root + "/repo/a%20b.html";
    const resolved = "file:///private/" + root + "/repo/a%20b.html";
    const folder = "/private/" + root + "/repo";
    const request = { space: "s", url, seq: 1 };
    assert.equal(localOpenRequest(request, [{ id: "s" }]).id, "s");
    const opened = openUrl(null, "s", url, () => "a");
    assert.equal(opened.spaces.s.pages[0].url, url);
    const reported = mergeReport(opened, { pages: { a: { url: resolved, fileFolder: folder, live: true } } });
    const other = openUrl(reported, "s", "https://example.org/", () => "b");
    const reopened = openUrl(other, "s", url, () => assert.fail("duplicate local page"));
    assert.equal(reopened.spaces.s.active, "a");
    assert.deepEqual(reopened.spaces.s.pages, [{ id: "b", url: "https://example.org/" }, { id: "a", url: resolved, fileFolder: folder }]);
    assert.ok(samePage(url, resolved.replace("private", "priv%61te")));
    assert.equal(samePage(url, resolved + ".other"), false);
  }
  for (const path of ["tmp2", "Users", "repo/tmp"])
    assert.equal(samePage("file:///private/" + path + "/a.html", "file:///" + path + "/a.html"), false);
  for (const url of ["file://server/tmp/a.html", "file:///tmp/a%00.html", "file:///private/tmp/a.html?x"])
    assert.equal(localOpenRequest({ space: "s", url, seq: 1 }, [{ id: "s" }]), null);
});

async function browserSession(options = {}) {
  let session = 0;
  const env = createHostEnv({
    window: { visible: true }, panes: [{ pane: "web", mod: BROWSER, tab: "tab-1" }],
    exec: async (bin, args) => {
      if (bin === "/usr/bin/mktemp") return ok("/tmp/herdr-browser." + ++session + "\n");
      if (bin === "/bin/rm") for (const path of args.slice(1)) delete env.texts[path];
      return ok();
    },
    ...options,
  });
  const tab = await env.mount(BROWSER);
  const ctrl = await env.mount(BROWSER, { controller: true });
  const slot = () => JSON.parse(env.texts[ctrl.view.dir + "/slot.json"]);
  return { env, tab, ctrl, slot };
}

test("leading split follows sidebar resize and visibility without pointer or size events", async () => {
  for (const zoom of [1, 1.5]) {
    const { env, tab, ctrl, slot } = await browserSession({
      inspectorOpen: true, settings: { zoom }, viewport: { width: 1280 * zoom, height: 821 * zoom },
      panes: [{ pane: "web", mod: BROWSER, tab: "tab-1" }, { pane: "right", tab: "tab-1" }],
    });
    const sidebar = findLayoutNode(env.layout, "sidebar");
    const inspector = findLayoutNode(env.layout, "inspector");
    inspector.size.px = 360;
    env.store.set(WIDTH, 360 * zoom);
    const bounds = { x: 253.5 * zoom, y: 107.5 * zoom, width: 325 * zoom, height: 708 * zoom };
    tab.render().handlers.on_size_change(bounds, tab.cx);
    tab.render().handlers.on_window_mouse_move({ bounds }, tab.cx);
    await flushMicrotasks();
    await env.advanceTimers(400);
    const before = slot().slot;
    assert.equal(before.width, 313 * zoom);
    assert.equal(before.right, 707.5 * zoom);
    const check = async (delta, chromePatch = {}) => {
      assert.doesNotMatch(strings(tab.render()), /Move the pointer/);
      await env.advanceTimers(200);
      assert.deepEqual(slot().slot, {
        ...before,
        right: before.right - delta * zoom,
        chrome: { ...before.chrome, ...chromePatch },
      });
    };
    sidebar.size.px += 40;
    inspector.size.px -= 40;
    env.store.set(WIDTH, 320 * zoom);
    await check(40, { left: before.chrome.left + 40 * zoom, right: before.chrome.right - 40 * zoom });
    tab.render().handlers.on_size_change(bounds, tab.cx);
    await flushMicrotasks();
    assert.equal(env.store.get(MEASURED), null, "the old pointer sample is obsolete");
    await check(40, { left: before.chrome.left + 40 * zoom, right: before.chrome.right - 40 * zoom });
    sidebar.hidden = true;
    await check(-248, { left: 0, right: before.chrome.right - 40 * zoom });
    sidebar.hidden = false;
    await check(40, { left: before.chrome.left + 40 * zoom, right: before.chrome.right - 40 * zoom });
    sidebar.size.px -= 40;
    await check(0, { left: before.chrome.left, right: before.chrome.right - 40 * zoom });
    await ctrl.close();
    tab.close();
  }
});

test("a trailing Browser split waits for a new size after only inspector width changes", async () => {
  const { env, tab, ctrl, slot } = await browserSession({
    inspectorOpen: true, sharedInit: { [WIDTH]: 360 },
    panes: [{ pane: "left", tab: "tab-1" }, { pane: "web", mod: BROWSER, tab: "tab-1" }],
  });
  const size = { width: 325, height: 600 };
  tab.render().handlers.on_size_change(size, tab.cx);
  await env.advanceTimers(400);
  const before = slot().slot;
  assert.equal(before.width, 313);
  env.store.set(WIDTH, 320);
  assert.doesNotMatch(strings(tab.render()), /Move the pointer/);
  await env.advanceTimers(250);
  assert.equal(slot().slot, null, "the previous trailing size cannot be reused");
  tab.render().handlers.on_size_change({ ...size, width: 345 }, tab.cx);
  await flushMicrotasks();
  await env.advanceTimers(200);
  assert.deepEqual(slot().slot, {
    ...before,
    width: 333,
    right: before.right - 40,
    chrome: { ...before.chrome, right: before.chrome.right - 40 },
  });
  ctrl.close();
  tab.close();
});

test("last Browser tab retires the helper, keeps saved pages and wakes with a fresh session", async () => {
  const saved = { spaces: {
    "space-1": { active: "a", pages: [{ id: "a", url: "file:///private/tmp/a.html", fileFolder: "/private/tmp" }] },
    "nuc/other": { active: "b", pages: [{ id: "b", url: "https://example.org/" }] },
  } };
  const { env, tab, ctrl, slot } = await browserSession({ sharedInit: { [PAGES]: saved } });
  const writes = writesTo(env, PAGES);
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  await env.advanceTimers(400);
  const first = slot(), dir = ctrl.view.dir;
  assert.ok(first.slot && ctrl.view.started);
  env.texts[dir + "/pages.json"] = JSON.stringify({ run: "first", pages: { a: { live: true } } });
  const web = env.panes.pop();
  env.spaces.push({ id: "nuc/other", tabs: [{ id: "other" }] });
  env.panes.push({ pane: "remote", mod: BROWSER, tab: "other" });
  await env.advanceTimers(200);
  assert.ok(Object.hasOwn(env.texts, dir + "/slot.json"), "a background Browser pane retains the session file");
  assert.equal(env.store.get(REPORT).pages.a.live, true);
  assert.equal(slot().slot, null);
  assert.equal(slot().pages[0].id, "b", "a background pane keeps its helper");
  env.panes = [];
  env.store.set(KEYBOARD, true);
  await env.advanceTimers(200);
  assert.equal(ctrl.view.dir, dir);
  assert.equal(env.store.get(KEYBOARD), null);
  env.store.set(OPEN_REQUEST, { seq: 1, space: "missing", url: "file:///tmp/test.html" });
  await env.advanceTimers(200);
  assert.equal(ctrl.view.dir, dir);
  assert.equal(env.store.get(OPEN_REQUEST), null);
  await env.advanceTimers(200);
  assert.equal(ctrl.view.dir, null);
  assert.equal(ctrl.view.started, false);
  assert.equal(ctrl.view.list, null);
  assert.equal(ctrl.view.previous, null);
  assert.equal(ctrl.view.tick, null);
  assert.equal(env.activeTimers().length, 0);
  assert.equal(env.store.get(REPORT), null, "the live report belongs to the retired session");
  assert.equal(env.texts[dir + "/slot.json"], undefined);
  assert.deepEqual(env.execs.slice(-2).map(({ bin, args }) => [bin, ...args]), [
    ["/bin/rm", "-f", dir + "/slot.json", dir + "/pid", dir + "/pages.json"], ["/bin/rmdir", dir],
  ]);
  ctrl.render();
  await env.advanceTimers(134_000);
  assert.equal(env.activeTimers().length, 0);
  assert.equal(env.store.get(PAGES), saved);
  assert.deepEqual(writes, []);
  env.panes.push(web);
  ctrl.render();
  await env.advanceTimers(400);
  assert.notEqual(ctrl.view.dir, dir);
  assert.equal(env.execs.filter(e => e.bin === "/usr/bin/open").length, 2);
  assert.deepEqual(slot().pages, first.pages);
  assert.equal(slot().active, "a");
  assert.ok(slot().slot);
  await ctrl.close();
  tab.close();
});

for (const [history, target] of [
  ["restore the same saved URL", "same"],
  ["restore another saved URL", "other"],
  ["request New Page between pane close and retirement", "during"],
  ["restore without a prior request", "none"],
  ["request New Page after retirement", "after"],
]) {
  test("Browser address focus on reopen — " + history, async () => {
    const saved = { id: "saved", url: "https://saved.example/" };
    const { env, ctrl, tab, slot } = await browserSession({ sharedInit: {
      [PAGES]: { spaces: { "space-1": { active: saved.id, pages: [saved] } } },
    } });
    const panel = await env.mount(BROWSER, { role: "inspector" });
    const click = id => find(panel.render(), id).handlers.on_click({}, panel.cx);
    const prior = target !== "none";
    const firstFocus = prior ? env.now : null;
    if (prior) click("browser-new");
    tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
    await env.advanceTimers(400);
    const first = slot(), dir = ctrl.view.dir;
    assert.equal(first.focus, firstFocus);
    assert.equal(first.pageFocus, null);
    const navigated = "https://navigated.example/";
    if (prior) {
      assert.notEqual(first.active, saved.id);
      env.texts[dir + "/pages.json"] = JSON.stringify({ run: "first", pages: {
        [first.active]: { url: navigated, live: true },
      } });
      await env.advanceTimers(400);
      assert.equal(slot().pages.find(p => p.id === first.active).url, navigated);
    }

    const web = env.panes.pop();
    let expectedFocus = null;
    if (target === "during") {
      expectedFocus = env.now;
      click("browser-new");
      // A final hidden write must not consume the new request.
      env.store.set(KEYBOARD, true);
      await env.advanceTimers(200);
      assert.equal(slot().slot, null);
    }
    await env.advanceTimers(200);
    assert.equal(ctrl.view.dir, null);
    if (target === "after") {
      expectedFocus = env.now;
      click("browser-new");
    } else if (target !== "during") {
      click("browser-row-" + (target === "same" ? first.active : saved.id));
    }
    env.panes.push(web);
    ctrl.render();
    await env.advanceTimers(400);
    const next = slot();
    assert.notEqual(ctrl.view.dir, dir);
    assert.ok(next.slot);
    assert.equal(next.focus, expectedFocus);
    assert.equal(next.pageFocus, null);
    const selected = next.pages.find(p => p.id === next.active);
    if (expectedFocus != null) {
      assert.equal(selected.url, undefined);
      assert.notEqual(selected.id, first.active);
    } else {
      assert.equal(selected.url, target === "same" ? navigated : saved.url);
    }
    panel.close();
    ctrl.close();
    tab.close();
  });
}

test("Files page focus retires only the published request, preserving a newer one for the same page", async () => {
  for (const newer of [false, true]) {
    const { env, ctrl, tab, slot } = await browserSession();
    const request = { space: "space-1", url: "file:///tmp/page.html", seq: 0 };
    env.store.set(OPEN_REQUEST, request);
    tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
    await env.advanceTimers(400);
    const first = slot();
    assert.equal(first.pageFocus, 0);
    const web = env.panes.pop();
    if (newer) env.store.set(OPEN_REQUEST, { ...request, seq: 1 });
    else env.store.set(KEYBOARD, true);
    await env.advanceTimers(200);
    assert.equal(slot().pageFocus, null);
    await env.advanceTimers(200);
    assert.equal(ctrl.view.dir, null);
    env.panes.push(web);
    ctrl.render();
    await env.advanceTimers(400);
    assert.equal(slot().active, first.active);
    assert.equal(slot().pageFocus, newer ? 1 : null);
    assert.equal(slot().focus, null);
    ctrl.close();
    tab.close();
  }
});

test("a failed Browser launch retries immediately on reopen and preserves undelivered focus", async () => {
  const { env, tab, ctrl, slot } = await browserSession();
  const exec = env.execHandler;
  env.execHandler = (bin, args) => bin === "/usr/bin/open" ? fail("launch failed") : exec(bin, args);
  const focus = env.now;
  env.store.set(FOCUS, focus);
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  await env.advanceTimers(400);
  assert.match(env.store.get(BROWSER + ".error"), /launch failed/);
  assert.equal(slot().focus, focus);
  const dir = ctrl.view.dir, web = env.panes.pop();
  await env.advanceTimers(200);
  assert.equal(ctrl.view.dir, null);
  env.execHandler = exec;
  env.panes.push(web);
  ctrl.render();
  await env.advanceTimers(200);
  assert.equal(ctrl.view.started, true, "a failed session's five-second retry delay must not carry over");
  assert.notEqual(ctrl.view.dir, dir);
  assert.equal(slot().focus, focus);
  assert.equal(env.store.get(BROWSER + ".error"), null);
  ctrl.close();
  tab.close();
});

test("a late report cannot overwrite a reopened page or unlock the next session's pending read", async () => {
  const { env, tab, ctrl, slot } = await browserSession();
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  await env.advanceTimers(400);
  const saved = env.store.get(PAGES), id = slot().active;
  const reads = [];
  env.readTextFileHandler = path => new Promise(resolve => reads.push({ path, resolve }));
  await env.advanceTimers(200);
  assert.equal(reads[0].path, ctrl.view.dir + "/pages.json");
  const web = env.panes.pop();
  await env.advanceTimers(200);
  assert.equal(env.activeTimers().length, 0);
  env.panes.push(web);
  ctrl.render();
  await env.advanceTimers(400);
  assert.equal(slot().active, id);
  assert.equal(reads.length, 2, "the new session starts reading before the old one replies");
  assert.equal(reads[1].path, ctrl.view.dir + "/pages.json");
  assert.notEqual(reads[1].path, reads[0].path);
  reads[0].resolve(JSON.stringify({ run: "retired", pages: { [id]: { url: "https://stale.example/" } } }));
  await flushMicrotasks();
  await env.advanceTimers(400);
  assert.equal(reads.length, 2, "no third read while the second is pending");
  assert.equal(env.store.get(PAGES), saved);
  assert.equal(env.store.get(REPORT) ?? null, null);
  reads[1].resolve(JSON.stringify({ run: "current", pages: { [id]: { url: "https://current.example/" } } }));
  await flushMicrotasks();
  assert.equal(env.store.get(PAGES).spaces["space-1"].pages[0].url, "https://current.example/");
  assert.equal(env.store.get(REPORT).run, "current");
  await ctrl.close();
  tab.close();
});

test("closing the last pane or the controller waits for the outstanding slot write before removal", async () => {
  for (const closeController of [false, true]) {
    const { env, tab, ctrl } = await browserSession();
    tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
    await env.advanceTimers(400);
    const dir = ctrl.view.dir;
    let finish;
    env.writeTextFileHandler = (path, text) => new Promise(resolve => {
      finish = () => { env.texts[path] = text; resolve(); };
    });
    env.store.set(FOCUS, env.now);
    await env.advanceTimers(200);
    assert.equal(ctrl.view.busy, true);
    env.panes = [];
    const newer = env.now;
    env.store.set(FOCUS, newer);
    if (closeController) ctrl.close();
    await env.advanceTimers(400);
    assert.equal(ctrl.view.dir, dir);
    assert.equal(env.execs.some(e => e.bin === "/bin/rm"), false);
    finish();
    await flushMicrotasks();
    await env.advanceTimers(200);
    assert.equal(ctrl.view.dir, null);
    assert.equal(env.execs.filter(e => e.bin === "/bin/rm").length, 1);
    assert.equal(env.texts[dir + "/slot.json"], undefined);
    assert.equal(env.activeTimers().length, 0);
    assert.equal(env.store.get(FOCUS), newer, "publication must use the token in the completed write");
    ctrl.close();
    tab.close();
  }
});

async function notification() {
  const env = createHostEnv({ settings: { zoom: 2 } });
  const toast = await env.mount("echo-toast", {
    custom: true, overlay: "notice", title: "Ready", timeout: 4000,
    action: { name: "tab.select", args: { id: "tab-1" } },
  });
  await toast.pumpLayout();
  const card = () => find(toast.render(), "notification-card");
  const down = () => {
    windowHandlers(toast.render());
    fire(toast.cx, card().handlers.on_mouse_down, point(100), 1);
    return windowHandlers(toast.render(), true);
  };
  return { env, toast, cx: toast.cx, card, down };
}

test("idle-frame releases recover scrubs and swipes before any move listener mounts", async () => {
  const { env, cx, rail } = await inspector();
  const idle = windowHandlers(rail());
  fire(cx, idle.on_mouse_down, point(20), 1);
  fire(cx, idle.on_window_mouse_up, point(380, null), 1);
  assert.equal(env.store.get("echo.inspector-motion").view, "browser");
  windowHandlers(rail());

  const { toast, env: toastEnv } = await notification();
  const frame = toast.render();
  const up = windowHandlers(frame).on_window_mouse_up;
  const card = find(frame, "notification-card").handlers;
  fire(toast.cx, card.on_mouse_down, point(100), 1);
  fire(toast.cx, up, point(106, null), 1);
  card.on_click({}, toast.cx);
  assert.deepEqual(toastEnv.ran, [], "a release-only drag suppresses the follow-up click");
  fire(toast.cx, card.on_mouse_down, point(100), 1);
  fire(toast.cx, up, point(190, null), 1);
  assert.equal(toast.view.swipedOut, true);
  assert.equal(toast.view.swipe, null);
  fire(toast.cx, up, point(200, null), 0);
});

test("a toast click mounts and unmounts the move listener without suppressing its action", async () => {
  const { env, toast, cx, card, down } = await notification();
  const handlers = down();
  fire(cx, handlers.on_window_mouse_move, point(105.99), 0);
  fire(cx, handlers.on_window_mouse_up, point(105.99), 1);
  windowHandlers(toast.render());
  card().handlers.on_click({}, cx);
  assert.deepEqual(env.ran, [["tab.select", { id: "tab-1" }]]);
  assert.equal(toast.view.motion.exiting, true);
});

test("toast coalesces rendered motion and retains the exact last sample if up has no position", async () => {
  const { toast, cx, down } = await notification();
  const left = () => find(toast.render(), "notification-swipe-surface").styles.left[0];
  const move = (x, count) => fire(cx, toast.render().handlers.on_window_mouse_move, point(x), count);
  const first = down();
  move(106, 1);
  move(106.25, 0);
  move(106.49, 0);
  move(106.5, 1);
  assert.equal(left(), 6.5);
  move(0, 1);
  assert.ok(left() < 0 && left() > -18);
  move(-1, 0);
  move(190, 1);
  move(189.875, 0);
  fire(cx, first.on_window_mouse_up, {}, 1);
  windowHandlers(toast.render());
  assert.equal(left(), 0);
  assert.ok(!toast.view.motion.exiting);
  const second = down();
  move(189.875, 1);
  move(190, 0);
  fire(cx, second.on_window_mouse_up, {}, 1);
  windowHandlers(toast.render());
  assert.equal(left(), 380);
  assert.equal(toast.view.motion.exiting, true);
});

test("toast release overrides the last move on both sides of the dismissal threshold", async () => {
  const { toast, cx, down } = await notification();
  const first = down();
  fire(cx, first.on_window_mouse_move, point(190), 1);
  fire(cx, first.on_window_mouse_up, point(189.9, null), 1);
  assert.ok(!toast.view.motion.exiting);
  const second = down();
  fire(cx, second.on_window_mouse_move, point(188), 1);
  fire(cx, second.on_window_mouse_up, point(190, null), 1);
  assert.equal(toast.view.swipedOut, true);
});

test("a returned swipe suppresses the action and hover exit resumes the remaining timeout", async () => {
  const { env, toast, cx, card, down } = await notification();
  const remaining = toast.view.remainingMs - 1000;
  await env.advanceTimers(1000);
  card().handlers.on_hover(true, cx);
  const handlers = down();
  fire(cx, handlers.on_window_mouse_move, point(150), 1);
  fire(cx, handlers.on_window_mouse_move, point(101), 1);
  fire(cx, handlers.on_window_mouse_up, point(101, null), 1);
  card().handlers.on_click({}, cx);
  assert.deepEqual(env.ran, []);
  assert.ok(!toast.view.motion.exiting);
  assert.equal(toast.view.timeout, null);
  await env.advanceTimers(500);
  card().handlers.on_hover(false, cx);
  assert.equal(toast.view.hovered, false);
  assert.equal(toast.view.timeout.ms, remaining);
  await env.advanceTimers(remaining - 1);
  assert.ok(!toast.view.motion.exiting);
  await env.advanceTimers(1);
  assert.equal(toast.view.motion.exiting, true);
});

test("a missed toast release disarms immediately and a late mouse-up cannot dismiss", async () => {
  const { toast, cx, card, down } = await notification();
  const handlers = down();
  fire(cx, handlers.on_window_mouse_move, point(200), 1);
  assert.equal(toast.view.timeout, null);
  fire(cx, handlers.on_window_mouse_move, point(200, null), 1);
  windowHandlers(toast.render());
  assert.ok(toast.view.timeout);
  fire(cx, handlers.on_window_mouse_up, point(200), 0);
  assert.ok(!toast.view.motion.exiting);
  card().handlers.on_hover(true, cx);
  const next = down();
  fire(cx, next.on_window_mouse_move, point(140), 1);
  fire(cx, next.on_window_mouse_move, {
    ...point(10, null), local_position: { x: -40, y: -40 }, bounds: { width: 368, height: 88 },
  }, 1);
  windowHandlers(toast.render());
  assert.equal(toast.view.hovered, false);
  assert.ok(toast.view.timeout);
});

test("toast dismissal during a press removes the move listener on the first exit frame", async () => {
  const { toast, cx, down } = await notification();
  down();
  find(toast.render(), "notification-dismiss").handlers.on_click({}, cx);
  assert.equal(toast.view.motion.exiting, true);
  windowHandlers(toast.render());
});

async function captureTabs() {
  const env = createHostEnv({ settings: { zoom: 2 } });
  env.spaces[0].tabs = ["a", "b", "c"].map(id => ({ id, name: id, active: id === "a" }));
  const owner = await env.mount(TABS);
  const strip = owner.render();
  find(strip, "tab-scroll").handlers.on_size_change({ width: 800 }, owner.cx);
  for (const id of ["a", "b", "c"])
    find(strip, "tab-" + id).handlers.on_size_change({ width: 200 }, owner.cx);
  await env.advanceTimers(0);
  const press = width => ({ ...point(20), bounds: { x: 0, y: 0, width, height: 72 } });
  find(strip, "tab-a").handlers.on_mouse_down(press(200), owner.cx);
  find(strip, "tab-viewport").handlers.on_mouse_down(press(800), owner.cx);
  const spec = env.overlays.at(-1);
  const layer = await env.mount(TABS, { ...spec.props, overlay: spec.id });
  const frame = owner.render();
  const tabB = find(frame, "tab-b");
  const pressB = () => tabB.handlers.on_mouse_down({
    ...point(124), bounds: { x: 208, y: 0, width: 200, height: 72 }, click_count: 1,
  }, owner.cx);
  const handlers = layer.render().handlers;
  const move = (x, count) => fire(layer.cx, handlers.on_mouse_move, point(x), count);
  return { env, owner, frame, layer, handlers, move, pressB, watchdog: owner.view.capture.timer };
}

test("tab ghost coalesces rendered motion, keeps target crossings and updates the owner without polling", async () => {
  const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
  assert.equal(watchdog.interval, 250);
  const ghost = () => find(layer.render(), "tab-captured-ghost");
  move(25.99, 0);
  assert.equal(ghost(), null);
  move(26, 1);
  assert.equal(ghost().styles.left[0], 30);
  const tracking = env.store.get(DRAG);
  assert.equal(tracking.dragging, true);
  move(26.25, 0);
  move(26.49, 0);
  move(26.5, 1);
  assert.equal(ghost().styles.left[0], 30.5);
  move(-100, 1);
  move(-101, 0);
  move(124, 1);
  assert.equal(env.store.get(DRAG), tracking, "pixel motion stays in the overlay");
  move(124.125, 1);
  assert.equal(env.store.get(DRAG).target, 1);
  assert.equal(find(owner.render(), "tab-b").styles.left[0], -104);
  assert.equal(owner.view.pressed.target, 1);
  move(229, 1);
  assert.equal(find(owner.render(), "tab-c").styles.left[0], -104);
  fire(layer.cx, handlers.on_mouse_up, point(229.125), 1);
  assert.equal(env.store.get(DRAG).phase, "drop");
  const closed = env.closedOverlays.length;
  owner.render();
  owner.render();
  assert.equal(env.closedOverlays.length, closed, "no overlay close during render");
  assert.deepEqual(env.ran, []);
  assert.equal(env.store.get(DRAG).phase, "drop");
  await env.advanceTimers(0);
  assert.deepEqual(env.ran.filter(([cmd]) => cmd === "tab.move"), [["tab.move", { id: "a", index: 3 }]]);
  assert.equal(env.store.get(DRAG), null);
  assert.equal(watchdog.cancelled, true);
});

test("a reactive cancellation settles after render and leaves no pending move", async () => {
  const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
  move(160, 1);
  owner.render();
  handlers.on_key_down({ key: "escape" }, layer.cx);
  owner.render();
  assert.equal(env.store.get(DRAG).phase, "cancel");
  await env.advanceTimers(0);
  assert.equal(owner.view.pressed, null);
  assert.equal(env.store.get(DRAG), null);
  assert.equal(watchdog.cancelled, true);
  assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"));
});

test("a second press settles a recorded drop before redraw or before deferred completion", async () => {
  for (const redraw of [false, true]) for (const inactive of [false, true]) {
    const { env, owner, layer, handlers, move, pressB, watchdog } = await captureTabs();
    move(229, 1);
    fire(layer.cx, handlers.on_mouse_up, point(229, null), 1);
    await env.advanceTimers(50);
    if (inactive) env.windowState.active = false;
    if (redraw) owner.render();
    const deferred = owner.view.capture.renderTimer;
    assert.equal(Boolean(deferred), redraw);
    assert.deepEqual(env.ran, []);
    pressB();
    assert.deepEqual(env.ran.filter(([cmd]) => cmd === "tab.move"), [["tab.move", { id: "a", index: 3 }]]);
    assert.ok(owner.view.dropPreview);
    assert.equal(owner.view.pressed, null, "the new press must wait for the core reorder");
    assert.equal(owner.view.suppressClick, true, "a rejected replacement must preserve drag click suppression");
    pressB();
    assert.equal(owner.view.suppressClick, true, "suppression lasts while the preview blocks new presses");
    assert.equal(owner.view.capture, null);
    assert.equal(watchdog.cancelled, true);
    if (redraw) assert.equal(deferred.cancelled, true);
    await env.advanceTimers(250);
    assert.equal(env.ran.filter(([cmd]) => cmd === "tab.move").length, 1);
  }
});

for (const action of ["menu", "rename", "close", "wheel"]) {
  test("tab " + action + " settles only an owned valid drop before redraw or deferred completion", async () => {
    for (const redraw of [false, true]) for (const state of ["drop", "order", "foreign", "tracking"]) {
      const { env, owner, frame, layer, handlers, move, watchdog } = await captureTabs();
      const cx = owner.cx;
      const label = action + " " + state + (redraw ? " after render" : " before render");
      move(229, 1);
      if (state !== "tracking") fire(layer.cx, handlers.on_mouse_up, point(229, null), 1);
      await env.advanceTimers(50);
      const strip = find(redraw ? owner.render() : frame, "hig-tab-strip");
      const deferred = owner.view.capture.renderTimer;
      assert.equal(Boolean(deferred), redraw && state !== "tracking", label);
      if (state === "order") env.spaces[0].tabs.reverse();
      if (state === "foreign") env.store.set(DRAG, { ...env.store.get(DRAG), token: "foreign" });
      assert.deepEqual(env.ran, []);
      const tab = find(strip, "tab-b").handlers;
      const stopped = cx.stopped, overlays = env.overlays.length;
      if (action === "menu") {
        tab["on_mouse_down:right"](point(124, "right"), cx);
        const menu = env.overlays.at(-1);
        assert.equal(menu.mod, "echo-menu");
        assert.equal(menu.props.target.id, "b");
      } else if (action === "rename") {
        tab.on_mouse_down({ ...point(124), click_count: 2 }, cx);
        assert.deepEqual(env.overlays.at(-1).props, { role: "rename-tab", spaceId: "space-1", tabId: "b" });
      } else if (action === "close") {
        const close = find(strip, "close-b").handlers;
        close.on_mouse_down(point(194), cx);
        assert.equal(owner.view.capture, null, "the close press must settle before its release");
        assert.equal(env.overlays.length, overlays, "press alone cannot open the prompt");
        close.on_mouse_up(point(194), cx);
        close.on_click({}, cx);
        assert.deepEqual(env.overlays.at(-1).props, { role: "confirm-close", spaceId: "space-1", tabId: "b" });
      } else {
        strip.handlers.on_scroll_wheel({ delta: { x: 12, y: 1 } }, cx);
        if (state === "drop") assert.equal(cx.stopped, stopped, "completed drag leaves native scrolling available");
        if (state === "tracking") assert.equal(cx.stopped, stopped + 1, "wheel cancels live drag");
      }
      if (action !== "wheel") assert.ok(cx.stopped > stopped, label);
      assert.equal(env.overlays.length, overlays + (action === "wheel" ? 0 : 1), label);
      assert.equal(owner.view.pressed, null, label);
      assert.equal(owner.view.capture, null, label);
      assert.equal(watchdog.cancelled, true, label);
      if (deferred) assert.equal(deferred.cancelled, true, label);
      if (state === "foreign") assert.equal(env.store.get(DRAG).token, "foreign");
      else assert.equal(env.store.get(DRAG), null);
      const expected = state === "drop" ? [["tab.move", { id: "a", index: 3 }]] : [];
      const commands = () => env.ran.filter(([cmd]) => cmd !== "tab.select");
      assert.deepEqual(commands(), expected, label);
      await env.advanceTimers(300);
      assert.deepEqual(commands(), expected, label);
    }
  });
}

for (const redraw of [false, true]) {
  test("tab viewport resize " + (redraw ? "before deferred completion" : "before redraw") + " preserves a valid drop", async () => {
    for (const delay of [0, 16, 50]) for (const state of ["drop", "tracking", "order", "foreign", "escape", "zoom"]) {
      const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
      const label = state + " at " + delay + " ms";
      move(229, 1);
      const preview = owner.render();
      assert.equal(find(preview, "tab-a").styles.left[0], 208, "A is visibly previewed after C");
      await env.advanceTimers(80);
      if (state === "escape") handlers.on_key_down({ key: "escape" }, layer.cx);
      else if (state !== "tracking") handlers.on_mouse_up(point(229, null), layer.cx);
      await env.advanceTimers(delay);
      if (state === "order") env.spaces[0].tabs.reverse();
      if (state === "foreign") env.store.set(DRAG, { ...env.store.get(DRAG), token: "foreign" });
      if (state === "zoom") env.settings.zoom = 1;
      const scroll = find(redraw ? owner.render() : preview, "tab-scroll");
      const deferred = owner.view.capture.renderTimer;
      scroll.handlers.on_size_change({ width: 920 }, owner.cx);
      const moves = () => env.ran.filter(([cmd]) => cmd === "tab.move");
      assert.deepEqual(moves(), [], "layout must never commit a move");
      if (state === "drop") {
        assert.equal(owner.view.viewportWidth, 460);
        assert.equal(env.store.get(DRAG)?.phase, "drop", label);
        assert.equal(watchdog.cancelled, false);
        assert.equal(Boolean(deferred), redraw);
        if (redraw) assert.equal(deferred.cancelled, false);
      } else if (["tracking", "foreign", "escape"].includes(state)) {
        assert.equal(owner.view.capture, null, label);
        assert.equal(watchdog.cancelled, true, label);
      }
      await env.advanceTimers(redraw ? 0 : 250 - 80 - delay);
      const expected = state === "drop" ? [["tab.move", { id: "a", index: 3 }]] : [];
      assert.deepEqual(moves(), expected, label);
      assert.equal(owner.view.capture, null, label);
      assert.equal(owner.view.pressed, null, label);
      assert.equal(watchdog.cancelled, true, label);
      if (state === "foreign") assert.equal(env.store.get(DRAG).token, "foreign");
      else assert.equal(env.store.get(DRAG), null);
      await env.advanceTimers(300);
      assert.deepEqual(moves(), expected, label);
    }
  });
}

test("replacing a tab press rejects live tracking, Escape, changed order, foreign and replayed drops", async () => {
  for (const reason of ["tracking", "escape", "order", "foreign", "replay"]) {
    const { env, owner, layer, handlers, move, pressB, watchdog } = await captureTabs();
    move(229, 1);
    if (reason === "escape") handlers.on_key_down({ key: "escape" }, layer.cx);
    if (reason === "replay") {
      const tracking = env.store.get(DRAG);
      owner.render();
      assert.equal(owner.view.capture.seen, tracking.seq);
      handlers.on_mouse_up(point(229), layer.cx);
      env.store.set(DRAG, { ...tracking, phase: "drop" });
    }
    if (reason === "order" || reason === "foreign") {
      handlers.on_mouse_up(point(229), layer.cx);
      if (reason === "order") env.spaces[0].tabs.reverse();
      else env.store.set(DRAG, { ...env.store.get(DRAG), token: "foreign" });
    }
    pressB();
    assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"), reason);
    assert.equal(owner.view.pressed.id, "b");
    assert.equal(watchdog.cancelled, true);
    if (reason === "foreign") assert.equal(env.store.get(DRAG).token, "foreign");
    else assert.equal(env.store.get(DRAG), null);
  }
});

test("a held tab survives watchdog ticks and an explicit non-left move cancels it", async () => {
  for (const button of [null, "right"]) {
    const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
    move(160, 1);
    await env.advanceTimers(2000);
    assert.equal(owner.view.pressed.target, 1);
    assert.equal(watchdog.cancelled, false);
    fire(layer.cx, handlers.on_mouse_move, point(229, button), 0);
    assert.equal(env.store.get(DRAG).phase, "cancel");
    assert.equal(layer.isClosed, true);
    handlers.on_mouse_up(point(229), layer.cx);
    owner.render();
    await env.advanceTimers(0);
    assert.equal(owner.view.capture, null);
    assert.equal(watchdog.cancelled, true);
    assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"));
  }
});

test("final up writes just the drop, ignores duplicate finishes and survives deactivation", async () => {
  const { env, owner, layer, handlers, move } = await captureTabs();
  move(124, 1);
  const writes = writesTo(env, DRAG);
  fire(layer.cx, handlers.on_mouse_up, point(124.125, null), 1);
  assert.equal(env.store.get(DRAG).target, 1);
  assert.deepEqual(writes.map(state => state.phase), ["drop"]);
  const closed = env.closedOverlays.length;
  handlers.on_key_down({ key: "escape" }, layer.cx);
  fire(layer.cx, handlers.on_mouse_up, point(229, null), 0);
  assert.equal(env.closedOverlays.length, closed);
  assert.equal(writes.length, 1);
  env.windowState.active = false;
  owner.render();
  await env.advanceTimers(0);
  assert.deepEqual(env.ran, [["tab.move", { id: "a", index: 2 }]]);
  assert.equal(env.store.get(DRAG), null);
});

test("owner close cancels both the deferred finish and the watchdog", async () => {
  const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
  move(229, 1);
  handlers.on_mouse_up(point(229), layer.cx);
  owner.render();
  const deferred = owner.view.capture.renderTimer;
  assert.equal(deferred.cancelled, false);
  owner.close();
  assert.equal(deferred.cancelled, true);
  assert.equal(watchdog.cancelled, true);
  assert.equal(env.store.get(DRAG), null);
  await env.advanceTimers(250);
  assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"));
});

test("the final tab sample can change destination and a stale deferred drop cannot move a tab", async () => {
  const { env, owner, layer, handlers, move, watchdog } = await captureTabs();
  move(124, 1);
  owner.render();
  assert.equal(owner.view.pressed.target, 0);
  fire(layer.cx, handlers.on_mouse_up, point(124.125), 1);
  assert.equal(env.store.get(DRAG).target, 1);
  owner.render();
  env.spaces[0].tabs.pop();
  await env.advanceTimers(0);
  assert.equal(owner.view.capture, null);
  assert.equal(watchdog.cancelled, true);
  assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"));
});

test("250 ms tab watchdog catches inactivity, order changes and lost ownership without another render", async () => {
  for (const reason of ["inactive", "order", "foreign"]) {
    const { env, owner, move, watchdog } = await captureTabs();
    move(160, 1);
    const replacement = { token: "new-owner" };
    if (reason === "inactive") env.windowState.active = false;
    else if (reason === "order") env.spaces[0].tabs.reverse();
    else env.store.set(DRAG, replacement);
    await env.advanceTimers(249);
    assert.ok(owner.view.capture);
    await env.advanceTimers(1);
    assert.equal(owner.view.capture, null);
    assert.equal(watchdog.cancelled, true);
    assert.equal(env.store.get(DRAG), reason === "foreign" ? replacement : null);
    assert.ok(!env.ran.some(([cmd]) => cmd === "tab.move"));
  }
});

test("Spaces only notifies on drag start or a different target", async () => {
  const env = createHostEnv();
  env.spaces.push({ ...env.spaces[0], id: "other", active: false, tabs: [] });
  const spaces = await env.mount("echo-spaces");
  const row = find(await spaces.pumpLayout(), "space-space-1");
  row.handlers.on_mouse_down({ position: { x: 40, y: 95 }, bounds: { x: 10, y: 80, width: 200, height: 34 } }, spaces.cx);
  const vp = find(spaces.render(), "glass-spaces-list-viewport");
  const move = (y, count) => fire(spaces.cx, vp.handlers.on_window_mouse_move,
    { position: { x: 40, y }, pressed_button: "left" }, count);
  move(100, 0);
  move(101, 1);
  move(102, 0);
  move(133, 1);
  move(134, 0);
  assert.equal(spaces.view.over, "other");
});
