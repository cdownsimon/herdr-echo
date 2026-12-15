import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const mod = "echo-files";
const modDir = new URL("../", import.meta.url);
const readJson = (name) => JSON.parse(readFileSync(new URL(name, modDir), "utf8"));
const file = (raw) => ({ kind: "file", path: null, raw });
const url = (url) => ({ kind: "url", url });

test("the layout dispatches native file clicks and the six editor file URL schemes", () => {
  // Files comes first so editor and file links reach it before the Browser's web-link rule.
  assert.deepEqual(readJson("../../layouts/echo.json").link_handlers, [mod, "echo-browser"]);
  const rules = readJson("mod.json").link_handlers;
  assert.deepEqual(rules, [
    { kind: "file", pattern: "." },
    { kind: "url", pattern: "^(?i)(?:vscode|vscode-insiders|cursor|windsurf|vscodium|zed)://file/" },
  ]);
  const item = readJson("mod.schema.json").properties.link_handlers.items;
  assert.deepEqual(item.required, ["kind", "pattern"]);
  for (const { kind } of rules) assert.ok(item.properties.kind.enum.includes(kind));

  // Translate the native inline case flag to the JavaScript flag.
  const matches = (kind, raw) => rules.some((r) => r.kind === kind &&
    new RegExp(r.pattern.replace("(?i)", ""), r.pattern.includes("(?i)") ? "i" : "").test(raw));
  for (const raw of ["file:///tmp/file.md", "./file.md"]) assert.ok(matches("file", raw));
  for (const scheme of ["vscode", "vscode-insiders", "CURSOR", "windsurf", "vscodium", "zed"]) {
    assert.ok(matches("url", scheme + "://file/tmp/file.md"));
  }
  for (const raw of ["https://example.org/file/a", "vscode://vscode-remote/path"]) {
    assert.equal(matches("url", raw), false);
  }
});

// Load the real handler, path model and openMethods. Only the host boundary is
// simulated. Both machine routes run the actual POSIX probe against fixtures.
async function fixture(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "herdr-links-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  const remoteHome = path.join(dir, "vps");
  mkdirSync(repo);
  mkdirSync(remoteHome);
  const active = { active: true, id: "work", folder: repo, machine: null };
  const panes = [], actions = [], probes = [], store = new Map();
  const host = {
    window: () => ({ visible: true }),
    spaces: () => [active],
    home: () => dir,
    panes: () => panes,
    shared: (key) => store.get(key),
    setShared: (key, value) => store.set(key, value),
    run: (name, args) => actions.push({ name, args }),
    openOverlay: () => assert.fail("unexpected overlay"),
    exec(bin, args, opts) {
      probes.push({ bin, args, opts });
      const proc = spawnSync(bin, args, {
        encoding: "utf8", env: { ...process.env, HOME: opts.on ? remoteHome : dir }, timeout: opts.timeout,
      });
      if (proc.error) throw proc.error;
      return { code: proc.status, stdout: proc.stdout };
    },
  };
  let evaluating = true;
  const native = new vm.SyntheticModule(Object.keys(host), function () {
    for (const key of Object.keys(host)) this.setExport(key, (...args) => {
      assert.equal(evaluating, false, "the link module must load without host calls");
      return host[key](...args);
    });
  });
  const modules = new Map();
  function load(id) {
    if (!modules.has(id)) modules.set(id,
      new vm.SourceTextModule(readFileSync(new URL(id), "utf8"), { identifier: id }));
    return modules.get(id);
  }
  const entry = load(new URL("link.js", modDir).href);
  await entry.link((name, from) => name === "herdr" ? native : load(new URL(name, from.identifier).href));
  await entry.evaluate();
  evaluating = false;
  const write = (p, data = "hello") => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, data);
    return p;
  };
  const click = (link, source = { cwd: repo }) => entry.namespace.handleLink({ link, source });
  const viewers = () => store.get(mod + ".viewers") ?? {};
  const current = () => Object.values(viewers())[0]?.file;
  return { dir, repo, remoteHome, active, host, panes, actions, probes, write, click, viewers, current, store, resumeLinks: entry.namespace.resumeLinks };
}

test("an external home file opens directly and a reused preview is selected and renamed before sync", async (t) => {
  const f = await fixture(t);
  const report = f.write(path.join(f.dir, ".gemini/notes/report.md"), "");
  assert.equal(await f.click(file("~/.gemini/notes/report.md")), "handled");
  const [{ name, args }] = f.actions;
  assert.equal(name, "tab.new");
  assert.equal(args.space, "work");
  assert.equal(args.mod, mod);
  assert.deepEqual(args.props.file, { path: report, root: path.dirname(report), on: null });
  const id = args.props.viewer;
  const registry = f.viewers();
  assert.equal(registry[id].preview, true);
  assert.equal(args.props.fromLink, false);
  assert.equal(registry[id].fromLink, false);
  assert.equal(args.props.navId, registry[id].navId);
  // A mounted viewer claims its tab after tab.new. Seed a second, kept tab.
  const kept = f.write(path.join(f.repo, "kept.md"));
  f.store.set(mod + ".viewers", {
    [id]: { ...registry[id], tab: "preview" },
    kept: { space: "work", tab: "kept-tab", preview: false, file: { path: kept, root: f.repo, on: null } },
  });
  for (const tab of ["preview", "kept-tab"]) f.panes.push({ mod, tab });
  const next = f.write(path.join(f.repo, "100%20#L9.md"), "筆記");
  assert.equal(await f.click({ ...file("ignored"), path: "./missing/../100%20#L9.md" }), "pass");
  assert.equal(await f.click({ ...file("ignored"), path: "./100%20#L9.md" }), "handled");
  assert.deepEqual(f.current(), { path: next, root: f.repo, on: null });
  assert.deepEqual(f.actions.slice(1), [
    { name: "tab.select", args: { id: "preview" } },
    { name: "tab.rename", args: { id: "preview", name: path.basename(next) } },
    { name: "echo-files.sync-viewers", args: undefined },
  ]);
  assert.equal(await f.click(file(kept)), "handled");
  assert.deepEqual(f.actions.slice(4), [
    { name: "tab.select", args: { id: "kept-tab" } },
  ]);
  assert.equal(f.viewers().kept.navId, undefined);
  assert.equal(f.current().path, next);
});

test("file and editor URIs decode paths, prefer literal names and strip source locations", async (t) => {
  const f = await fixture(t);
  const p = f.write(path.join(f.repo, "src/hello world.md"));
  const encoded = encodeURI(p);
  const literal = f.write(p + ":12");
  for (const [link, expected] of [
    [file("file://" + encoded + "?view#L10-L20"), p],
    [file("file://localhost" + encoded + ":8#L10"), p],
    [url("vscode://file" + encoded + ":42:7"), p],
    [{ kind: "url", raw: "CuRsOr://file" + encoded + ":10" }, p],
    [url("windsurf://file" + encoded + ":12"), literal],
    [url("zed://file" + encoded + ":10-20?view#L10"), p],
    [file("src/hello world.md#L10-L20"), p],
    [file("src/hello world.md:10-20"), p],
  ]) {
    const before = f.probes.length;
    assert.equal(await f.click(link), "handled");
    assert.deepEqual(f.current(), { path: expected, root: f.repo, on: null });
    assert.equal(f.probes.length, before + 1);
    assert.equal(f.probes[before].bin, "sh");
    assert.equal(f.probes[before].args[2], "link-check");
    assert.deepEqual(f.probes[before].opts, { on: null, timeout: 3000 });
  }
});

test("a delayed link probe can only create or reuse a preview in its live source space", async t => {
  for (const scenario of ["create", "reuse", "source closed"]) await t.test(scenario, async t => {
    const f = await fixture(t);
    const other = { id: "other", folder: f.dir, active: false };
    let spaces = [f.active, other];
    f.host.spaces = () => spaces;
    const otherPreview = { space: "other", tab: "other-tab", preview: true, file: { path: "/keep.md" } };
    const entries = { otherPreview };
    f.panes.push({ mod, tab: "other-tab" });
    if (scenario === "reuse") {
      entries.sourcePreview = { ...otherPreview, space: "work", tab: "source-tab" };
      f.panes.push({ mod, tab: "source-tab" });
    }
    f.store.set(mod + ".viewers", entries);
    const pathToOpen = f.write(path.join(f.repo, "new.md"));
    const exec = f.host.exec;
    let finish;
    f.host.exec = (...args) => new Promise(resolve => { finish = () => resolve(exec(...args)); });
    const opening = f.click(file("new.md"), { cwd: f.repo, space: "work" });
    f.active.active = false;
    other.active = true;
    if (scenario === "source closed") spaces = [other];
    finish();
    assert.equal(await opening, scenario === "source closed" ? "pass" : "handled");
    assert.equal(f.viewers().otherPreview, otherPreview);
    if (scenario === "create") {
      assert.deepEqual(f.actions.map(a => [a.name, a.args.space]), [["tab.new", "work"]]);
      assert.equal(f.actions[0].args.props.file.path, pathToOpen);
    } else if (scenario === "reuse") {
      assert.equal(f.viewers().sourcePreview.file.path, pathToOpen);
      assert.deepEqual(f.actions, [
        { name: "tab.select", args: { id: "source-tab" } },
        { name: "tab.rename", args: { id: "source-tab", name: "new.md" } },
        { name: "echo-files.sync-viewers", args: undefined },
      ]);
    } else assert.deepEqual(f.actions, []);
  });
});

test("terminal links traverse a symlink before .. on the source machine", async t => {
  const f = await fixture(t);
  const target = path.join(f.dir, "actual", "subdir");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, path.join(f.repo, "alias"));
  f.write(path.join(f.repo, "sibling.txt"));
  const link = file("alias/../sibling.txt");
  assert.equal(await f.click(link), "pass");
  const physical = f.write(path.join(f.dir, "actual", "sibling.txt"));
  assert.equal(await f.click(link), "handled");
  assert.deepEqual(f.current(), { path: physical, root: path.dirname(physical), on: null });
  f.active.folder = f.dir;
  assert.equal(await f.click(link), "handled");
  assert.equal(f.current().path, physical);
  assert.equal(f.current().root, f.dir);
});

test("local PNG and PDF files with NULs open in the same preview", async (t) => {
  const f = await fixture(t);
  for (const name of ["image.PNG", "document.PDF"]) {
    const p = f.write(path.join(f.repo, name), Buffer.from([0, 1]));
    assert.equal(await f.click(file(p)), "handled");
    assert.equal(f.current().path, p);
  }
  assert.equal(f.actions.filter((a) => a.name === "tab.new").length, 1);
});

test("SSH probes use the source machine, its cwd and its own home", async (t) => {
  const f = await fixture(t);
  const cwd = path.join(f.repo, "src");
  const source = { machine: "vps", cwd };
  const p = f.write(path.join(cwd, "文書.md"));
  assert.equal(await f.click(file("../src/./文書.md:2"), source), "handled");
  assert.deepEqual(f.current(), { path: p, root: cwd, on: "vps" });
  f.active.machine = "vps";
  const next = f.write(path.join(cwd, "another"));
  assert.equal(await f.click(file("another"), source), "handled");
  assert.deepEqual(f.current(), { path: next, root: f.repo, on: "vps" });
  const homeFile = f.write(path.join(f.remoteHome, "docs/home.md"));
  assert.equal(await f.click(file("~/docs/home.md"), source), "handled");
  assert.deepEqual(f.current(), { path: homeFile, root: path.dirname(homeFile), on: "vps" });
  assert.equal(f.probes.at(-1).args.at(-1), "~/docs/home.md");
  assert.ok(f.probes.every(({ opts }) => opts.on === "vps" && opts.timeout === 3000));
  const before = f.actions.length;
  for (const name of ["remote.png", "remote.pdf"]) assert.equal(await f.click(file(name), source), "pass");
  assert.equal(f.probes.length, 3);
  assert.equal(f.actions.length, before);
});

test("invalid URIs, controls, UNC paths, unrelated schemes and known binaries pass before exec", async (t) => {
  const f = await fixture(t);
  for (const link of [
    file("a.ZIP"), file("notes.sqlite3"), file("file://server/report"), file("file:////host/path"),
    file("file:///tmp/%zz"), file("file:///tmp/%00bad"), file("file:///%2Fshare/foo"),
    file("a\nb"), file("//host/path"), file("a\\b"), file("file:///tmp/%5Cbad"),
    file("https://example.org/a"), file("mailto:user@example.org"),
    url("https://example.org"), url("vscode://vscode-remote/path"), url("vscode://file/%"),
    url("vscode://file//host/path"), url("cursor://file/%0D"), { kind: "other", raw: "name" },
  ]) assert.equal(await f.click(link), "pass", JSON.stringify(link));
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.actions, []);
});

test("directories, absent files, NUL bytes in the first 4096 and exec failures pass", async (t) => {
  const f = await fixture(t);
  const binary = Buffer.alloc(4096, 65);
  binary[4095] = 0;
  const p = f.write(path.join(f.repo, "binary.txt"), binary);
  for (const link of [file(f.repo), file("missing"), file(p)]) assert.equal(await f.click(link), "pass");
  const ok = f.write(path.join(f.repo, "ok"));
  f.active.active = false;
  assert.equal(await f.click(file(ok)), "pass");
  f.active.active = true;
  f.host.exec = () => ({ code: 1, stdout: "text\t" + ok });
  assert.equal(await f.click(file(ok)), "pass");
  f.host.exec = async () => { throw new Error("transport disconnected"); };
  assert.equal(await f.click(file(ok)), "pass");
  assert.deepEqual(f.actions, []);
});

test("a terminal click received while occluded probes once when the Files worker resumes", async t => {
  const f = await fixture(t);
  const target = f.write(path.join(f.repo, "readme.md"));
  let visible = false;
  f.host.window = () => ({ visible });
  const tasks = [];
  const cx = { spawn: task => tasks.push(task()) };
  assert.equal(await f.click(file(target)), "handled");
  f.resumeLinks(cx);
  assert.equal(f.probes.length, 0);
  visible = true;
  f.resumeLinks(cx);
  f.resumeLinks(cx);
  await Promise.all(tasks);
  assert.equal(f.probes.length, 1);
  assert.equal(f.current().path, target);
});

test("terminal links never use / as the preview root", async t => {
  const f = await fixture(t);
  const target = f.write(path.join(f.repo, "nested", "file.md"));
  for (const folder of [null, "/"]) {
    f.active.folder = folder;
    assert.equal(await f.click(file(target), { cwd: folder }), "handled");
    assert.equal(f.current().root, path.dirname(target));
  }
  assert.equal(await f.click(file(target), { cwd: f.repo }), "handled");
  assert.equal(f.current().root, f.repo);
  f.host.exec = () => ({ code: 0, stdout: "/foo.txt\0\0\0" });
  assert.equal(await f.click(file("/foo.txt"), { cwd: "/" }), "handled");
  assert.deepEqual(f.current(), { path: "/foo.txt", root: null, on: null });
});
