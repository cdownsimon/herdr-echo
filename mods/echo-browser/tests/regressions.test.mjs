import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, fail, findAll, flushMicrotasks, ok } from "../../../tests/e2e/harness.mjs";
import { PAGES, REPORT } from "../pages.js";

const BROWSER = "echo-browser";

async function session(t) {
  let sessions = 0;
  const env = createHostEnv({
    window: { visible: true }, panes: [{ pane: "web", mod: BROWSER, tab: "tab-1" }],
    sharedInit: { [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }] } } } },
    exec: bin => bin === "/usr/bin/mktemp" ? ok("/tmp/session-" + ++sessions) : ok(),
  });
  const tab = await env.mount(BROWSER);
  const ctrl = await env.mount(BROWSER, { controller: true });
  t.after(() => { tab.close(); return ctrl.close(); });
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  await flushMicrotasks();
  ctrl.render();
  await flushMicrotasks();
  const dir = ctrl.view.dir;
  assert.equal(dir, "/tmp/session-1");
  env.texts[dir + "/pid"] = "1234";
  const calls = bin => env.execs.filter(call => call.bin === bin);
  return { env, tab, view: ctrl.view, dir, calls };
}

test("a 15.1 s PID read cannot retire a live session or unlock its retry", async t => {
  const { env, view, dir, calls } = await session(t);
  await env.advanceTimers(3000);
  assert.equal(calls("/bin/kill").length, 1);
  const probes = [];
  env.readTextFileHandler = path => path.endsWith("/pid") ? new Promise(resolve => probes.push(resolve)) : null;
  await env.advanceTimers(2000);
  assert.equal(probes.length, 1);
  await env.advanceTimers(15100);
  assert.equal(view.dir, dir);
  assert.equal(view.started, true);
  assert.equal(probes.length, 2);
  probes[0]("1234");
  await flushMicrotasks();
  assert.equal(view.busy, true);
  assert.equal(view.publishPhase, "probe");
  assert.equal(calls("/bin/kill").length, 1);
  probes[1]("1234");
  await flushMicrotasks();
  assert.equal(calls("/bin/kill").length, 2);
  assert.equal(JSON.parse(env.texts[dir + "/slot.json"]).time, env.now);
  assert.equal(view.busy, false);
  assert.equal(view.publishPhase, null);
  assert.equal(calls("/bin/rm").length, 0);
  assert.equal(calls("/usr/bin/open").length, 1);
});

test("a stranded slot write still retires the unsafe session", async t => {
  const { env, view, dir, calls } = await session(t);
  let release;
  env.writeTextFileHandler = () => new Promise(resolve => { release = resolve; });
  await env.advanceTimers(2000);
  assert.equal(view.publishPhase, "write");
  env.writeTextFileHandler = null;
  await env.advanceTimers(15100);
  assert.equal(calls("/bin/rm")[0].args[1], dir + "/slot.json");
  assert.equal(view.dir, "/tmp/session-2");
  assert.equal(calls("/usr/bin/open").length, 2);
  release();
  await flushMicrotasks();
  assert.equal(view.dir, "/tmp/session-2");
  assert.equal(view.started, true);
});

test("a failed kill -0 relaunches the helper in its existing directory", async t => {
  const { env, view, dir, calls } = await session(t);
  env.execHandler = bin => bin === "/bin/kill" ? fail("no such process") : ok();
  await env.advanceTimers(3000);
  await flushMicrotasks();
  assert.deepEqual(calls("/bin/kill")[0].args, ["-0", "1234"]);
  assert.equal(calls("/usr/bin/open").length, 2);
  assert.equal(view.dir, dir);
  assert.equal(view.started, true);
  assert.equal(calls("/bin/rm").length, 0);
});

test("successive 5.2 s reports apply across 5 s retries without rolling back newer titles", async t => {
  const { env, view } = await session(t);
  const reads = [];
  env.readTextFileHandler = path => path.endsWith("/pages.json")
    ? new Promise(resolve => reads.push(resolve)) : env.texts[path];
  const reply = async (index, title) => {
    reads[index](JSON.stringify({ run: "one", pages: { a: { live: true, title } } }));
    await flushMicrotasks();
  };
  const check = title => {
    assert.equal(env.store.get(REPORT)?.pages.a.title, title);
    assert.equal(env.store.get(PAGES).spaces["space-1"].pages[0].title, title);
  };
  await env.advanceTimers(400);
  for (let i = 0; i < 4; i++) {
    await env.advanceTimers(5000);
    assert.equal(reads.length, i + 2);
    await reply(i, "Title" + i);
    check("Title" + i);
    assert.equal(view.reading, true);
  }
  await env.advanceTimers(5000);
  await reply(5, "Newest");
  assert.equal(view.reading, false);
  await reply(4, "Stale");
  check("Newest");
  await env.advanceTimers(5200);
  await reply(7, "Newest");
  await reply(6, "Late before duplicate");
  check("Newest");
});

function snapshots(env, tab) {
  return (standin, extra = {}) => {
    env.store.set(REPORT, { standin, standinPage: "a", standinFull: true,
      standinWidth: 698, standinHeight: 588, ...extra });
    return findAll(tab.render(), node => node.nodeType === "image").map(node => node.icon);
  };
}

test("the decode underlay expires at 700 ms even without another report", async t => {
  const { env, tab } = await session(t);
  const show = snapshots(env, tab);
  assert.deepEqual(show("old.png"), ["old.png"]);
  assert.deepEqual(show("new.png"), ["old.png", "new.png"]);
  const before = tab.cx.notifies;
  await env.advanceTimers(699);
  assert.deepEqual(show("new.png"), ["old.png", "new.png"]);
  await env.advanceTimers(1);
  assert.equal(tab.cx.notifies, before + 1);
  assert.deepEqual(show("new.png"), ["new.png"]);
  await env.advanceTimers(800);
  assert.deepEqual(show("new.png"), ["new.png"]);
  assert.deepEqual(show("last.png"), ["new.png", "last.png"]);
  env.now += 700; // Render before a delayed timer callback.
  assert.deepEqual(show("last.png"), ["last.png"]);
});

test("Find, notice and toolbar changes invalidate a full-panel underlay immediately", async t => {
  const { env, tab } = await session(t);
  const show = snapshots(env, tab);
  const chrome = { height: 36, findOpen: false, noticeVisible: false, webVisible: true };
  const frame = (path, change) => show(path, { standinChrome: { ...chrome, ...change } });
  frame("old.png");
  assert.deepEqual(frame("new.png"), ["old.png", "new.png"]);
  assert.deepEqual(frame("find.png", { findOpen: true }), ["find.png"]);
  assert.deepEqual(frame("closed.png"), ["closed.png"]);
  assert.deepEqual(frame("notice.png", { noticeVisible: true, webVisible: false, noticeID: "hint" }), ["notice.png"]);
  assert.deepEqual(frame("error.png", { noticeVisible: true, webVisible: false, noticeID: "invalid" }), ["error.png"]);
  assert.deepEqual(frame("normal.png"), ["normal.png"]);
  assert.deepEqual(frame("zoom.png", { height: 40 }), ["zoom.png"]);
  assert.equal(env.activeTimers().some(timer => timer.ms === 700), false);
});

test("a delayed report only overlaps the PNG still retained by Swift", async t => {
  const { env, tab } = await session(t);
  const show = snapshots(env, tab);
  show("a.png");
  const replacement = (standinPrevious, age) => ({ standinPrevious, standinReplacedAt: env.now - age });
  assert.deepEqual(show("b.png", replacement("a.png", 5200)), ["b.png"]);
  assert.deepEqual(show("d.png", replacement("c.png", 0)), ["d.png"]);
  assert.deepEqual(show("e.png", replacement("d.png", 200)), ["d.png", "e.png"]);
  const timer = tab.view._standinTimer;
  assert.equal(timer.ms, 500);
  assert.deepEqual(show("f.png", replacement("e.png", 0)), ["e.png", "f.png"]);
  assert.ok(timer.cancelled);
  timer.cb(tab.cx);
  assert.equal(tab.view._standinPrev.path, "e.png");
  const current = tab.view._standinTimer;
  tab.close();
  assert.ok(current.cancelled);
});
