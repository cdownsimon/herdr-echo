import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHostEnv, find, flushMicrotasks, plain, strings } from "./harness.mjs";

const menu = "echo-menu";
const guardedHint = "Select Remove Worktree or ⌘↩ to confirm. Esc or ⌘. cancels.";
function git(cwd, args) {
  const config = ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "-c", "protocol.file.allow=always", "-c", "core.hooksPath=/dev/null"];
  const r = spawnSync("git", [...config, ...args], { cwd, encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
function checked(cwd, ...args) {
  const r = git(cwd, args);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}
function fixture(t, separate = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "herdr-dialog-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "source");
  checked(dir, "init", "-b", "main", ...(separate ? ["--separate-git-dir", join(dir, "admin")] : []), repo);
  checked(repo, "commit", "--allow-empty", "-m", "initial");
  return { dir, repo, root: join(dir, "checkouts") };
}
function link(repo, path, branch = "feature") {
  checked(repo, "worktree", "add", "-b", branch, "--", path);
  return path;
}
function fixtureExec(f, bin, args, { cwd }) {
  if (bin === "sh") return { code: 0, stdout: f.dir };
  if (bin === "test") {
    assert.equal(args[0], "-d");
    return { code: statSync(args[1], { throwIfNoEntry: false })?.isDirectory() ? 0 : 1 };
  }
  assert.equal(bin, "git");
  return git(cwd, args);
}
async function dialog(f, action, folder = f.repo, opts = {}) {
  const machine = opts.machine ?? null;
  const env = createHostEnv({ home: f.dir, checking: opts.checking ?? false, terminals: [], window: { visible: !opts.hidden },
    spaces: [{ id: "s", name: "Feature Space", active: true, folder, machine, tabs: [{ id: "t", active: true }] }],
    panes: [{ tab: "t", pane: "p", cwd: opts.live ?? folder, focused: true, terminal: "term" }],
    exec(bin, args, options) {
      assert.equal(options.on, machine);
      if (bin === "git") {
        const intercepted = opts.intercept?.(args, options);
        if (intercepted) return intercepted;
      }
      return fixtureExec(f, bin, args, options);
    } });
  env.readTextFileHandler = (path, options) => {
    if (path === "/app/settings.json") return JSON.stringify({ worktrees: { directory: f.root } });
    assert.equal(options.on, machine);
    try { return readFileSync(path, "utf8"); }
    catch (err) { if (err.code === "ENOENT") return null; throw err; }
  };
  const inst = await env.mount(menu, { role: "worktree", action, space: "s", folder, machine, overlay: "dialog" });
  if (!opts.checking) await env.advanceTimers(0);
  await flushMicrotasks();
  const w = inst.view.worktree;
  if (opts.hidden) {
    assert.equal(w.loading, true);
    assert.equal(env.execs.length, 0);
    assert.doesNotThrow(() => inst.render());
    env.windowState.visible = true;
    inst.render();
    await flushMicrotasks();
  }
  assert.equal(w.loading, false);
  const type = text => { w.input.set_value(text); w.input.emit("change"); };
  const submit = async () => { w.input.emit("submit"); await flushMicrotasks(); };
  const key = async k => { w.key({ keystroke: k }, inst.cx); await flushMicrotasks(); };
  const click = async id => { find(inst.render(), id).handlers.on_click({}, inst.cx); await flushMicrotasks(); };
  return { env, inst, w, type, submit, key, click };
}

test("native check renders every worktree action without starting repository discovery", async t => {
  const f = fixture(t);
  for (const action of ["new", "open", "remove"]) {
    const { env, inst } = await dialog(f, action, f.repo, { checking: true });
    assert.doesNotThrow(() => inst.render());
    assert.deepEqual(env.execs, []);
    inst.close();
  }
});

test("Open filters only existing checkouts, preserves path bytes and selects the deepest same-machine Space", async t => {
  const f = fixture(t), child = link(f.repo, join(f.repo, "linked\n "));
  const pruned = link(f.repo, join(f.dir, "gone"), "missing");
  rmSync(pruned, { recursive: true });
  const { env, inst, w, type, submit } = await dialog(f, "open");
  assert.equal(w.list.length, 2);
  const firstFrame = inst.render();
  assert.match(strings(firstFrame), /Open Worktree of source/);
  assert.deepEqual(find(firstFrame, "worktree-row-0").styles.px, [14]);
  assert.deepEqual(find(firstFrame, "worktree-row-0").styles.rounded, [12]);
  const lens = find(firstFrame, "worktree-selection");
  assert.equal(lens.springs.top.response, 0);
  assert.deepEqual(lens.styles.rounded, [12]);
  w.key({ key: "down" }, inst.cx);
  assert.equal(find(inst.render(), "worktree-selection").springs.top.response, 170);
  // Only a viewport shorter than these two rows scrolls.
  find(inst.render(), "worktrees-viewport").handlers.on_size_change({ height: 44 }, inst.cx);
  find(inst.render(), "worktrees").handlers.on_scroll_wheel({ delta: { y: -14 } }, inst.cx);
  assert.equal(find(inst.render(), "worktree-selection").springs.top.response, 0);
  const hoverFirst = () => find(inst.render(), "worktree-row-0").handlers.on_hover(true, inst.cx);
  env.now += 159;
  hoverFirst();
  assert.equal(w.at, 1);
  env.now++;
  hoverFirst();
  assert.equal(w.at, 0);
  env.store.set("echo.system", { reduceMotion: true });
  assert.equal(find(inst.render(), "worktree-selection").transitions.top.duration, 0);
  env.store.delete("echo.system");
  assert.ok(w.ready, w.error);
  assert.equal(w.list.filter(r => r.primary).length, 1);
  assert.equal(w.list[1].path, child);
  assert.match(strings(inst.render()), /Primary/);
  assert.match(strings(inst.render()), /Worktree/);
  assert.equal(find(inst.render(), "worktree-selection").springs.top.response, 170);
  type("never-a-branch");
  const before = checked(f.repo, "worktree", "list", "--porcelain", "-z");
  const refs = checked(f.repo, "show-ref");
  const n = env.execs.length;
  await submit();
  assert.equal(env.execs.length, n);
  assert.deepEqual(env.closedOverlays, []);
  assert.equal(checked(f.repo, "show-ref"), refs);
  assert.equal(checked(f.repo, "worktree", "list", "--porcelain", "-z"), before);
  env.spaces.unshift({ id: "remote", machine: "elsewhere", folder: child });
  env.spaces.push({ id: "linked", folder: join(child, "subdir") });
  assert.equal(w.spaceFor(w.list[0]).id, "s");
  type("feature");
  assert.match(strings(inst.render()), /Open/);
  await submit();
  assert.ok(env.ran.some(([cmd, args]) => cmd === "space.select" && args.id === "linked"));
  const second = await dialog(f, "open", f.repo, { machine: "builder" });
  await second.click("worktree-row-1");
  assert.deepEqual(second.env.ran.at(-1), ["space.new", { folder: child, machine: "builder" }]);
});

test("New refuses a relative root, disambiguates colliding branch slugs and retries only Space creation", async t => {
  const f = fixture(t), invalid = await dialog({ ...f, root: "relative" }, "new");
  assert.match(invalid.w.error, /absolute/);
  const n = invalid.env.execs.length;
  await assert.rejects(invalid.w.create(), /absolute/);
  assert.equal(invalid.env.execs.length, n);
  const first = await dialog(f, "new", f.repo, { hidden: true });
  assert.match(strings(first.inst.render()), /New Worktree of source/);
  assert.ok(strings(first.inst.render()).includes("Checks out an existing branch or starts a new one in ~/checkouts/source/"));
  first.type("topic/one");
  assert.match(strings(first.inst.render()), /~\/checkouts\/source\/topic-one/);
  await first.submit();
  assert.ok(existsSync(first.w.createdPath), first.w.error);
  const second = await dialog(f, "new");
  second.type("topic-one");
  const expected = second.w.destination("topic-one");
  assert.match(expected, /topic-one-[a-f0-9]{8}$/);
  assert.equal(second.w.destination("topic-one"), expected);
  const run = second.env.run.bind(second.env);
  second.env.run = () => { throw Error("Space unavailable"); };
  await second.submit();
  assert.ok(existsSync(expected));
  assert.equal(second.w.createdPath, expected);
  assert.match(strings(second.inst.render()), /Open Existing Checkout/);
  assert.ok(strings(second.inst.render()).includes(expected));
  second.env.run = run;
  await second.click("worktree-retry");
  assert.deepEqual(second.env.ran.at(-1), ["space.new", { folder: expected, machine: "" }]);
  assert.equal(second.env.execs.filter(e => e.args[0] === "worktree" && e.args[1] === "add").length, 1);
  assert.equal(checked(expected, "branch", "--show-current"), "topic-one\n");
  assert.equal(checked(first.w.createdPath, "branch", "--show-current"), "topic/one\n");
});

test("Remove locks its canonical target and requires a matching unlocked linked record before closing", async t => {
  const f = fixture(t), child = link(f.repo, join(f.dir, "line\n"));
  const drift = await dialog(f, "remove", child, { live: f.repo });
  assert.ok(drift.w.targetChanged);
  assert.ok(strings(drift.inst.render()).includes("Remove Worktree Feature Space?"));
  for (const path of [f.repo, child]) assert.ok(drift.w.error.includes(path));
  const later = await dialog(f, "remove", child);
  assert.ok(later.w.ready, later.w.error);
  later.env.panes[0].cwd = f.repo;
  await later.key("enter");
  assert.ok(later.w.targetChanged);
  assert.equal(later.env.spaces.length, 1);
  const locked = await dialog(f, "remove", child);
  checked(f.repo, "worktree", "lock", "--reason", "in use", "--", child);
  await locked.key("enter");
  assert.match(locked.w.error, /locked: in use/);
  assert.equal(locked.env.spaces.length, 1);
  checked(f.repo, "worktree", "unlock", "--", child);
  for (const record of ["", "bare\0", "primary"]) {
    let listing = 0, fake = false;
    const d = await dialog(f, "remove", child, { intercept: args => {
      if (!fake || args[0] !== "worktree" || args[1] !== "list" || ++listing === 1) return;
      const primary = "worktree " + f.repo + "\0HEAD abc\0\0";
      const linked = "worktree " + child + "\0HEAD abc\0" + (record === "primary" ? "" : record) + "\0";
      return { code: 0, stdout: record === "primary" ? linked : primary + (record ? linked : "") };
    } });
    fake = true;
    await d.key("enter");
    assert.equal(d.env.spaces.length, 1);
    assert.match(d.w.error, /removable linked checkout/);
  }
  assert.ok(existsSync(child));
});

test("Remove asks again when risk changes, ignores bare Return on dirty files and honors explicit confirmation", async t => {
  const f = fixture(t), child = link(f.repo, join(f.dir, "linked"));
  const { w, key, env, inst } = await dialog(f, "remove", child);
  assert.ok(strings(inst.render()).includes("Return confirms. Esc or ⌘. cancels."));
  writeFileSync(join(child, "untracked"), "preserve until confirmed");
  await key("enter");
  assert.match(w.error, /confirm removal again/);
  assert.ok(w.dirty);
  assert.ok(strings(inst.render()).includes(guardedHint));
  assert.doesNotMatch(strings(inst.render()), /Return confirms/);
  const warn = find(inst.render(), "worktree-warning");
  assert.deepEqual(warn.styles.rounded, [12]);
  assert.deepEqual(warn.styles.text_color, [env.colors.foreground], "#2: warning text uses AA-safe foreground");
  await key("enter");
  assert.equal(env.spaces.length, 1);
  assert.ok(existsSync(child));
  await key("cmd-enter");
  assert.equal(env.spaces.length, 0);
  assert.equal(existsSync(child), false, w.error);
});

test("Remove recovers the exact Space after a Git refusal, terminal timeout or a late write", async t => {
  const f = fixture(t), child = link(f.repo, join(f.dir, "linked"));
  for (const fault of ["Git refusal", "terminal timeout", "late write"]) {
    const { env, inst, w, key, click } = await dialog(f, "remove", child, { intercept: args => {
      if (fault === "Git refusal" && args[1] === "remove") return { code: 1, stderr: fault };
    } });
    if (fault === "terminal timeout") {
      env.terminals = [{ address: "term", state: "live" }];
      inst.cx.sleep = async () => { env.now += 11000; };
    }
    if (fault === "late write") {
      const run = env.run.bind(env);
      env.run = (cmd, args) => {
        run(cmd, args);
        if (cmd === "space.close") writeFileSync(join(child, "late"), "saved during shutdown");
      };
    }
    await key("enter");
    assert.ok(w.spaceClosed);
    assert.match(w.error, /Git refusal|still running|checkout changed/);
    assert.ok(existsSync(child));
    assert.deepEqual(find(inst.render(), "worktree-reopen").styles.bg, [env.colors.accent]);
    assert.doesNotMatch(strings(inst.render()), /Esc or ⌘/);
    await click("worktree-reopen");
    assert.deepEqual(env.ran.at(-1), ["space.new", { folder: child, machine: "" }]);
  }
});

test("Open and Remove distinguish primary, linked and bare administrative records", async t => {
  const f = fixture(t, true);
  const separate = await dialog(f, "open");
  assert.equal(separate.w.list[0].path, f.repo);
  assert.ok(separate.w.list[0].primary);
  assert.match((await dialog(f, "remove")).w.error, /removable linked checkout/);
  const linked = link(f.repo, join(f.dir, "separate-linked"));
  const remotePrimary = await dialog(f, "open", linked);
  assert.ok(remotePrimary.w.list[0].unresolved);
  await remotePrimary.click("worktree-row-0");
  assert.match(remotePrimary.w.error, /path to the primary checkout/);
  assert.ok(!remotePrimary.env.ran.some(([cmd]) => cmd === "space.new"));
  const bare = join(f.dir, "bare.git"), first = join(f.dir, "working\n");
  checked(f.dir, "clone", "--bare", f.repo, bare);
  checked(bare, "worktree", "add", "--", first, "main");
  const fromBare = await dialog(f, "open", bare);
  assert.deepEqual(plain(fromBare.w.list.map(c => [c.path, c.primary])), [[first, false]]);
  assert.match((await dialog(f, "remove", bare)).w.error, /removable linked checkout/);
  const opened = await dialog(f, "open", first);
  assert.ok(opened.w.ready, opened.w.error);
  assert.deepEqual(plain(opened.w.list.map(c => [c.path, c.primary])), [[first, false]]);
  assert.doesNotMatch(strings(opened.inst.render()), /Primary/);
  checked(first, "checkout", "--detach");
  const detached = await dialog(f, "open", bare);
  assert.ok(detached.w.list[0].at > 0);
  assert.match(strings(detached.inst.render()), /Detached HEAD/);
  const removed = await dialog(f, "remove", first);
  await removed.key("enter");
  assert.equal(existsSync(first), false, removed.w.error);
  assert.ok(existsSync(bare));
});

test("Remove audits nested module histories including detached commits and surfaces manifest read errors", async t => {
  const f = fixture(t), leaf = fixture(t), middle = fixture(t);
  checked(middle.repo, "submodule", "add", leaf.repo, "inner");
  checked(middle.repo, "commit", "-am", "nested module");
  checked(f.repo, "submodule", "add", middle.repo, "outer");
  checked(f.repo, "commit", "-am", "outer module");
  const mainModule = join(f.repo, "outer"), moduleLink = link(mainModule, join(f.dir, "module-linked"));
  for (const cwd of [mainModule, moduleLink]) {
    const opened = await dialog(f, "open", cwd);
    assert.equal(opened.w.list[0].path, mainModule);
    assert.ok(opened.w.list[0].primary);
    assert.ok(opened.w.list.find(r => r.path === moduleLink && !r.primary));
  }
  assert.match((await dialog(f, "remove", mainModule)).w.error, /removable linked checkout/);
  assert.ok((await dialog(f, "remove", moduleLink)).w.ready);
  const child = link(f.repo, join(f.dir, "linked"));
  checked(child, "submodule", "update", "--init", "--recursive");
  checked(join(child, "outer", "inner"), "commit", "--allow-empty", "-m", "unpublished detached commit");
  const { w, key, env } = await dialog(f, "remove", child);
  assert.ok(w.ready, w.error);
  assert.deepEqual(plain(w.unpushed), ["outer/inner"]);
  await key("enter");
  assert.ok(existsSync(child));
  assert.equal(env.spaces.length, 1);
  const nested = join(child, "outer", "inner");
  checked(nested, "branch", "keep-detached");
  checked(nested, "checkout", "--detach", "HEAD^");
  const clean = await dialog(f, "remove", child);
  assert.equal(clean.w.dirty, false);
  assert.deepEqual(plain(clean.w.unpushed), ["outer/inner"]);
  assert.ok(strings(clean.inst.render()).includes(guardedHint));
  await clean.key("enter");
  assert.equal(clean.env.spaces.length, 1);
  rmSync(join(child, ".gitmodules"));
  const deleted = await dialog(f, "remove", child);
  assert.deepEqual(plain(deleted.w.unpushed), ["outer/inner"]);
  writeFileSync(join(child, ".gitmodules"), "[bad syntax");
  const malformed = await dialog(f, "remove", child);
  assert.ok(malformed.w.error);
  await malformed.key("cmd-enter");
  assert.equal(malformed.env.spaces.length, 1);
});

test("Cancel, Escape and cmd-. restore pane focus and release dialog resources", async t => {
  const f = fixture(t);
  for (const cancel of ["escape", "cmd-.", "button"]) {
    const { inst, env, w, key, click } = await dialog(f, "new");
    if (cancel === "button") await click("worktree-cancel");
    else await key(cancel);
    assert.deepEqual(env.closedOverlays, ["dialog"]);
    assert.ok(env.ran.some(([cmd]) => cmd === "pane.focus"));
    inst.close();
    assert.ok(w.scroll.released && w.input.released && w.handle.released);
  }
});

test("both launchers hand captured Space, machine and cwd to the frameless Echo Worktree dialog", async () => {
  for (const [action, width, height] of [["new", 524, 404], ["open", 624, 544], ["remove", 524, 432]]) {
    const env = createHostEnv({ checking: true,
      spaces: [{ id: "s", active: true, machine: "remote", folder: "/base", tabs: [{ id: "t", active: true }] }],
      panes: [{ tab: "else", focused: true, cwd: "/else" }, { tab: "t", cwd: "/first" }, { tab: "t", focused: true, cwd: "/focused" }] });
    const capture = (folder, overlay) => {
      assert.deepEqual([overlay.mod, overlay.kind, overlay.frame, overlay.width, overlay.height], [menu, "dialog", "none", width, height]);
      assert.deepEqual(overlay.props, { role: "worktree", space: "s", folder, machine: "remote", action });
    };
    const context = await env.mount(menu, { tab: "space", git: "linked", target: { id: "s", folder: "/captured", machine: "remote" } });
    context.view.choose(["new", "open", "remove"].indexOf(action) + 2, context.cx);
    capture("/captured", env.overlays.at(-1));
    if (action === "remove") continue;
    for (const cwd of ["/focused", "/first", "/base"]) {
      const inst = await env.mount("echo-new-menu", {});
      await flushMicrotasks();
      const row = find(inst.render(), action === "open" ? "worktree-open" : "worktree");
      row.handlers.on_click({}, inst.cx);
      capture(cwd, env.overlays.at(-1));
      env.panes = env.panes.filter(p => p.cwd !== cwd);
    }
  }
});

test("WorktreeDialog defers repository preflight past the opening turn and cancels cleanly on immediate close", async t => {
  const f = fixture(t);
  const env = createHostEnv({ home: f.dir, terminals: [],
    spaces: [{ id: "s", name: "Feature Space", active: true, folder: f.repo, machine: null, tabs: [{ id: "t", active: true }] }],
    panes: [{ tab: "t", pane: "p", cwd: f.repo, focused: true, terminal: "term" }],
    exec: (bin, args, options) => fixtureExec(f, bin, args, options) });
  env.readTextFileHandler = path => path === "/app/settings.json" ? JSON.stringify({ worktrees: { directory: f.root } }) : null;
  const inst = await env.mount(menu, { role: "worktree", action: "new", space: "s", folder: f.repo, machine: null, overlay: "dialog" });
  await flushMicrotasks();
  assert.deepEqual(env.execs, [], "no HostModule exec should start synchronously inside init()");
  assert.equal(inst.view.worktree.loading, true);
  inst.close();
  await env.advanceTimers(0);
  await flushMicrotasks();
  assert.deepEqual(env.execs, [], "closing before loadTimer fires must cancel preflight");

  const live = await env.mount(menu, { role: "worktree", action: "new", space: "s", folder: f.repo, machine: null, overlay: "dialog" });
  await env.advanceTimers(0);
  await flushMicrotasks();
  assert.equal(live.view.worktree.loading, false);
  assert.equal(live.view.worktree.ready, true);
  assert.equal(find(live.render(), "worktree").handlers.on_mouse_down_out, undefined);
  // #1: primary accent button uses contrasting accent_foreground focus ring in dark mode
  const createBtn = find(live.render(), "worktree-confirm");
  const focused = { styles: {}, border_color(c) { this.styles.border_color = [c]; return this; }, shadow_sm() { return this; } };
  createBtn.styles.focus[0](focused);
  assert.notDeepEqual(focused.styles.border_color, createBtn.styles.bg);
  assert.deepEqual(focused.styles.border_color, [env.colors.accent_foreground]);
  find(live.render(), "worktree-cancel").handlers.on_click({}, live.cx);
  assert.deepEqual(env.closedOverlays, ["dialog"]);
  live.close();

  // #1 & #3: size_change governs Open Worktree overflow while hovered, and filtering mid-drag preserves mouse-up cleanup
  const openInst = await env.mount(menu, { role: "worktree", action: "open", space: "s", folder: f.repo, machine: null, overlay: "open-dlg" });
  await env.advanceTimers(0);
  await flushMicrotasks();
  const ow = openInst.view.worktree;
  ow.list = Array.from({ length: 6 }, (_, i) => ({ path: `/repo/wt-${i}`, branch: `wt-${i}`, primary: i === 0, at: 100 }));
  ow.scroll.content_size = () => ({ width: 500, height: 264 });
  ow.scroll.viewport_size = () => ({ width: 500, height: 300 });
  const initialOpen = openInst.render();
  assert.equal(typeof find(initialOpen, "worktree").handlers.on_mouse_down_out, "function");
  find(initialOpen, "worktrees-viewport").handlers.on_hover(true, openInst.cx);
  find(initialOpen, "worktrees-viewport").handlers.on_size_change({ height: 300 }, openInst.cx);
  const fits = openInst.render();
  assert.deepEqual(find(fits, "worktrees").styles.px, [12], "list keeps symmetric 12 px horizontal inset");
  assert.equal(find(fits, "worktrees").styles.pr, undefined, "no right-only gutter");
  assert.deepEqual([find(fits, "worktree-selection").styles.left, find(fits, "worktree-selection").styles.right], [[12], [12]]);
  assert.equal(find(fits, "worktrees-pill-scrollbar"), null, "300 px measured viewport fits 6 rows without scrollbar");

  // Layout shrink (300 -> 250) while already hovered triggers notify and mounts bar even if scroll.viewport_size() still lags at 300
  const notifiesBeforeResize = openInst.cx.notifies;
  find(fits, "worktrees-viewport").handlers.on_size_change({ height: 250 }, openInst.cx);
  assert.equal(openInst.cx.notifies, notifiesBeforeResize + 1, "overflow transition on resize notifies view");
  const overflows = openInst.render();
  assert.equal(find(overflows, "worktrees").styles.pr, undefined, "overflowing list still keeps symmetric 12 px inset");
  assert.deepEqual([find(overflows, "worktree-selection").styles.left, find(overflows, "worktree-selection").styles.right], [[12], [12]]);
  assert.deepEqual(find(overflows, "worktrees-pill-scrollbar").styles.w, [12], "12 px drag track fits cleanly inside 12 px margin");

  // Start dragging thumb, then filter 6 -> 1 row mid-drag: receiver remains for window mouse-up while painted thumb hides
  find(overflows, "worktrees-native-scrollbar").handlers.on_mouse_down({ button: "left" }, openInst.cx);
  assert.equal(ow._scrollThumbState.get("worktrees").dragging, true);
  ow.input.set_value("wt-0");
  ow.input.emit("change", openInst.cx);
  const filteredDragging = openInst.render();
  const dragWrap = find(filteredDragging, "worktrees-native-scrollbar");
  assert.ok(dragWrap, "drag receiver stays mounted until mouse-up");
  assert.equal(dragWrap.childrenList.length, 0, "fitting frame omits unbound native scrollbar child while keeping release receiver");
  assert.equal(find(filteredDragging, "worktrees-scroll-thumb"), null, "visible thumb hides immediately when filtered rows fit");
  assert.deepEqual([find(filteredDragging, "worktree-selection").styles.left, find(filteredDragging, "worktree-selection").styles.right], [[12], [12]]);
  find(filteredDragging, "worktrees-native-scrollbar").handlers.on_window_mouse_up({ button: "left" }, openInst.cx);
  find(filteredDragging, "worktrees-viewport").handlers.on_hover(false, openInst.cx);
  await env.advanceTimers(250);
  const thumbState = ow._scrollThumbState.get("worktrees");
  assert.equal(thumbState.dragging, false, "drag state clears on mouse-up");
  assert.equal(thumbState.timer, null, "tracking timer stops after idle window");
  assert.equal(thumbState.active, false, "scroll thumb becomes inactive");
  assert.equal(find(openInst.render(), "worktrees-pill-scrollbar"), null, "bar unmounts cleanly after drag release");
  openInst.close();
});
