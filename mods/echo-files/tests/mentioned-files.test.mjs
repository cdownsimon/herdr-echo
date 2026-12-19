import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { element, find, plain, strings } from "../../echo-chrome/tests/fixture.mjs";

async function fixture(t, on = null) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "herdr-mentions-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, "repo");
  const cwd = join(repo, "work");
  const homeDir = join(temp, on ? "ssh home" : "home");
  mkdirSync(cwd, { recursive: true });
  const origin = { space: "s", tab: "tab", pane: "p", terminal: on ? on + "/t9" : "t9", on, cwd };
  const env = { dark: true, origin, store: new Map(), reads: [], probes: [], closed: [], opened: [], ran: [], zoom: 1, stopped: 0, notifies: 0, timers: [], text: "" };
  const cx = {
    tasks: [],
    spawn(fn) { this.tasks.push(fn(cx)); },
    notify() { env.notifies++; },
    stop_propagation() { env.stopped++; },
    timer: {
      after(ms, cb) {
        const entry = { ms, cb, cancelled: false };
        env.timers.push(entry);
        return { cancel() { entry.cancelled = true; } };
      },
    },
  };
  const storage = new Map();
  const context = vm.createContext({ window: { viewport_size: () => env.viewport, paint_path: (_path, fill) => element().bg(fill) }, localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  const hosts = {
    herdr: {
      home: () => { assert.equal(on, null, "never use the local home on SSH"); return homeDir; },
      spaces: () => [{ id: "s", name: env.spaceName, active: true, tabs: [{ id: "tab", active: true }] }], panes: () => origin.pane ? [origin] : [],
      terminals: () => env.terminals ?? [],
      focused: () => origin, props: () => ({ overlay: "ov", ...env.props }),
      layoutOptions: () => ({ codex_history: env.historyOptIn }),
      hc: async args => {
        env.reads.push(plain(args));
        if (args[0] === "get") {
          await env.infoGate;
          return { code: 0, stdout: JSON.stringify(env.terminalInfo) };
        }
        await env.readGate;
        return { code: env.readCode ?? 0, stdout: JSON.stringify({ text: env.text, ...env.readInfo }) };
      },
      exec: async (bin, args, options) => {
        env.probes.push({ bin, args, options: plain(options) });
        const result = spawnSync(bin, args, { encoding: "utf8", timeout: options.timeout,
          env: { ...process.env, HOME: on ? homeDir : temp, CODEX_HOME: join(homeDir, ".codex") } });
        if (result.error) throw result.error;
        return { code: result.status, stdout: result.stdout };
      },
      closeOverlay: id => env.closed.push(id), theme: () => ({ surface: env.dark ? "#151515" : "#ffffff",
        background: "#888888", popover: "#123456", selected: "#778899", accent: "#123456" }),
      settings: () => ({ dark: env.dark, zoom: env.zoom }), shared: key => env.store.get(key), setShared: (key, value) => env.store.set(key, value),
      run: (...args) => env.ran.push(args),
      window: () => ({ active: true }),
      appHome: () => join(import.meta.dirname, "../../.."), readTextFile() {}, watchFolder() {}, layout() {},
    },
    "gpui-kit": { View: class {}, div: element, svg: icon => element().child(icon), image: element,
      PathBuilder: { fill: element, stroke: element },
      Background: { linear_gradient: (...stops) => ({ color_space: space => ({ stops, space }) }) } },
    "gpui-base": { h_flex: element, v_flex: element, Popover: {}, Scrollbar: {}, Textarea: {}, TextView: {},
      Input: { new: () => element().id("test-input") }, InputState: { new: opts => ({ opts, events: {}, listenerCount: 0, focusCount: 0, value() { return this.text; },
        set_value(text) { this.text = text; }, focus() { this.focusCount++; }, on(key, fn) { this.listenerCount++; this.events[key] = fn; } }) } },
  };
  const modules = new Map(Object.entries(hosts).map(([name, exports]) => [name,
    new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context }),
  ]));
  function load(url) {
    if (!modules.has(url)) modules.set(url, new vm.SourceTextModule(readFileSync(new URL(url), "utf8"),
      { context, identifier: url }));
    return modules.get(url);
  }
  const entry = load(new URL("../views/mentioned-files.js", import.meta.url).href);
  await entry.link((name, from) => modules.get(name) ?? load(new URL(name, from.identifier).href));
  await entry.evaluate();
  const { mentionEntries, mentionCandidates, mentionMethods } = entry.namespace;
  const newPicker = () => ({ ...mentionMethods,
    openFile: (file, _cx, opts) => env.opened.push(["tab", plain(file), plain(opts)]),
    openBeside: (file, from) => env.opened.push(["split", plain(file), plain(from)]) });
  const picker = newPicker();
  const scan = async text => {
    env.text = text;
    picker.initMentions({ origin }, cx);
    await Promise.all(cx.tasks.splice(0));
    assert.equal(picker.mentionScanIssue, null);
    return plain(picker.mentionRows);
  };
  const write = (path, content = "content") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const query = text => {
    picker.mentionInput.set_value(text);
    picker.mentionInput.events.change({}, cx);
  };
  return Object.assign(env, { repo, cwd, homeDir, cx, picker, newPicker, storage, write, git, query, scan,
    entries: text => plain(mentionEntries(text, cwd, homeDir, { on })),
    paths: text => plain(mentionCandidates(text, cwd, homeDir)),
    render: () => picker.mentionsView(), submit: async secondary => {
      picker.mentionInput.events.submit({ secondary }, cx);
      await Promise.all(cx.tasks.splice(0));
    } });
}

test("opening a file or dismissing the picker clears only the captured overlay ID", async t => {
  const f = await fixture(t);
  const key = "echo-files.mentions-overlay";
  const path = f.write(join(f.cwd, "main.js"));
  await f.scan(path);
  assert.equal(f.store.get(key), "ov");
  await f.submit(false);
  assert.equal(f.store.get(key), null);
  for (const shortcut of ["escape", "cmd-."]) {
    f.picker.initMentions({ overlay: "from-init", origin: f.origin }, f.cx);
    assert.equal(f.store.get(key), "from-init");
    f.picker.mentionKey({ keystroke: shortcut }, f.cx);
    assert.equal(f.store.get(key), null);
    assert.equal(f.closed.at(-1), "from-init");
  }
  f.store.set(key, "replacement");
  f.picker.clearMentionOverlay();
  assert.equal(f.store.get(key), "replacement");
});

test("mention extraction accepts preview types and explicit paths, rejects schemes, domains, versions and binary extensions", async t => {
  const f = await fixture(t);
  const names = "a.md script.js link.test.mjs types.ts code.rs a.png b.PDF Makefile Dockerfile LICENSE NOTICE README Gemfile Procfile Justfile .gitignore .env dir/unknown.xyz dir/no-extension".split(" ");
  const ignored = ["a.zip", "dir/a.dmg:10", "example.org", "github.com", "0.1.18", "v2.8.2",
    "https://example.org/file.ts", "https://example.org/it's/file.js", "http://host/a.md", "vscode://vscode-remote/src/app.ts", "file://server/a.js",
    "ssh://vps/tmp/a.ts", "mailto:user@foo.ts", "//host/share/a.py", "a\\b.js", "bad\0name.md", "file:///bad%00.md"];
  assert.deepEqual(f.paths([...names, ...ignored].join(" ")), names.toReversed().map(p => join(f.cwd, p)));
  assert.deepEqual(f.paths("first.ts latest.js first.ts"), ["first.ts", "latest.js"].map(p => join(f.cwd, p)));
  assert.deepEqual(f.paths("src/long-file-\nname.mjs:12").slice(0, 2),
    ["name.mjs", "src/long-file-name.mjs"].map(p => join(f.cwd, p)));
  const many = f.paths(Array.from({ length: 120 }, (_, i) => i + ".js").join(" "));
  assert.equal(many.length, 80);
  assert.equal(many.at(-1), join(f.cwd, "40.js"));
});

function enableHistory(f) {
  f.store.set("layout", "echo");
  f.historyOptIn = true;
}

function codexFixture(f) {
  Object.assign(f.origin, { app: "codex", title: "⠸ Build UI | work" });
  f.terminalInfo = { title: f.origin.title, foreground: { name: "codex", cwd: f.cwd } };
  f.readInfo = { complete: false, how: "screen", why: "working" };
  const dir = join(f.homeDir, ".codex");
  mkdirSync(dir, { recursive: true });
  execFileSync("python3", ["-c", `
import json, sqlite3, sys
cwd = sys.argv[1]
with sqlite3.connect("state_5.sqlite") as db:
    db.execute("CREATE TABLE threads (id TEXT, cwd TEXT, name TEXT, archived INTEGER)")
    db.executemany("INSERT INTO threads VALUES (?,?,?,0)", [
        ("one",cwd,"Build UI"), ("two",cwd,"Another task"), ("three",cwd+"/other","Build UI"),
        ("four",cwd,"Duplicate"), ("five",cwd,"Duplicate")])
with sqlite3.connect("thread_history_1.sqlite") as db:
    db.execute("CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT)")
    for i, (thread, item) in enumerate([
        ("one",dict(type="userMessage",content=[dict(type="text",text="earlier.md")])),
        ("one",dict(type="fileChange",status="completed",changes=[dict(path="changed.js",diff="private.md")])),
        ("one",dict(type="agentMessage",text="[note](docs/my note.md:17) visible.md:5")),
        ("one",dict(type="commandExecution",aggregatedOutput="private.md")),
        ("one",dict(type="reasoning",text="private.md")),
        ("two",dict(type="agentMessage",text="second.md")),
        ("three",dict(type="agentMessage",text="private.md")),
        ("four",dict(type="agentMessage",text="private.md")),
        ("five",dict(type="agentMessage",text="private.md"))]):
        db.execute("INSERT INTO thread_items VALUES (?,?,?,?)",(thread,i,item["type"],json.dumps(item)))
`, f.cwd], { cwd: dir });
  for (const file of ["earlier.md", "changed.js", "docs/my note.md", "visible.md", "second.md", "private.md"])
    f.write(join(f.cwd, file));
}

test("Echo enables matching history by default and respects an explicit opt-out", async t => {
  const option = JSON.parse(readFileSync(new URL("../../../layouts/echo.json", import.meta.url))).options.codex_history;
  assert.equal(option.kind, "switch");
  assert.equal(option.default, true);
  const f = await fixture(t);
  codexFixture(f);
  for (const [layout, setting] of [["echo", undefined], ["echo", false], ["echo", "true"], ["main", true]]) {
    f.store.set("layout", layout);
    f.historyOptIn = setting;
    assert.deepEqual((await f.scan("visible.md")).map(r => r.path), [join(f.cwd, "visible.md")]);
  }
  assert.ok(f.reads.every(args => args[0] === "read"));
  assert.ok(!f.probes.some(p => p.bin === "python3"));
  f.store.set("layout", "echo");
  f.historyOptIn = option.default;
  assert.ok((await f.scan("")).some(r => r.path.endsWith("/earlier.md")));
  f.historyOptIn = false;
  f.reads.length = f.probes.length = 0;
  assert.deepEqual(await f.scan(""), []);
  assert.deepEqual(f.reads.map(args => args[0]), ["read"]);
  assert.equal(f.probes.length, 0);
});

test("turning off history during the process check prevents the database lookup", async t => {
  const f = await fixture(t);
  codexFixture(f);
  enableHistory(f);
  let resume;
  f.infoGate = new Promise(resolve => { resume = resolve; });
  const scan = f.scan("visible.md");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.reads.map(args => args[0]), ["read", "get"]);
  f.historyOptIn = false;
  resume();
  assert.deepEqual((await scan).map(r => r.path), [join(f.cwd, "visible.md")]);
  assert.ok(!f.probes.some(p => p.bin === "python3"));
});

test("Codex supplements partial and stitched reads from only the matching thread, without caching transcript rows", async t => {
  const f = await fixture(t);
  codexFixture(f);
  enableHistory(f);
  const rows = await f.scan("visible.md:2");
  assert.deepEqual(rows.map(r => [r.path.slice(f.cwd.length + 1), r.location]), [
    ["visible.md", ":2"], ["docs/my note.md", ":17"], ["changed.js", null], ["earlier.md", null],
  ]);
  f.query("note.md:17");
  assert.deepEqual(plain(f.picker.mentionFiltered), [rows[1]]);
  f.origin.title = "⠏ Build UI | work";
  assert.equal(f.picker.mentionOriginLive(), true);
  assert.ok(!JSON.stringify([...f.storage]).includes("earlier.md"));
  f.readInfo = { complete: true, how: "stitched" };
  f.origin.title = f.terminalInfo.title = "Another task | work";
  assert.equal(f.picker.mentionOriginLive(), false);
  await f.submit(false);
  assert.deepEqual(f.opened, []);
  assert.deepEqual((await f.scan("")).map(r => r.path), [join(f.cwd, "second.md")]);
  const noise = Array.from({ length: 80 }, (_, i) => i + ".js").join(" ");
  assert.deepEqual((await f.scan(noise)).map(r => r.path), [join(f.cwd, "second.md")]);
  for (const name of ["Duplicate", "Unknown"]) {
    f.origin.title = f.terminalInfo.title = name + " | work";
    assert.deepEqual((await f.scan("visible.md")).map(r => r.path), [join(f.cwd, "visible.md")]);
  }
});

test("Codex history fails closed on missing storage, process mismatch, SSH and other programs", async t => {
  const f = await fixture(t);
  enableHistory(f);
  Object.assign(f.origin, { app: "codex", title: "Build UI | work" });
  f.terminalInfo = { title: f.origin.title, foreground: { name: "codex", cwd: f.cwd } };
  assert.equal((await f.scan("")).length, 0);
  codexFixture(f);
  f.terminalInfo.foreground.name = "sh";
  assert.deepEqual(await f.scan(""), []);
  f.origin.app = "agy";
  const remote = await fixture(t, "vps");
  codexFixture(remote);
  enableHistory(remote);
  for (const ui of [f, remote]) {
    ui.reads.length = ui.probes.length = 0;
    assert.deepEqual(await ui.scan(""), []);
    assert.deepEqual(ui.reads.map(args => args[0]), ["read"]);
    assert.equal(ui.probes.length, 0);
  }
});

test("indented terminal wraps reconstruct the agy path and paths split across up to four lines", async t => {
  const f = await fixture(t);
  const dir = ".gemini/antigravity-cli/brain/00000000-1111-4222-8333-444444444444";
  const start = "teamwork_prompt_aaaaaaaa-bbb";
  const end = "b-4ccc-9ddd-eeeeeeeeeeee.md";
  const path = f.write(join(f.homeDir, dir, start + end));
  assert.deepEqual((await f.scan(`Read (~/${dir}/${start}\n  ${end}).`)).map(row => row.path), [path]);
  assert.deepEqual((await f.scan(`[~/${dir}/teamwork_ \t\r\n  prompt_aaaaaaaa-bbb\n\t${end}]`)).map(row => row.path), [path]);
  assert.ok(f.paths("`src/one-\n  two-\n  three-\n  four.md`").includes(join(f.cwd, "src/one-two-three-four.md")));
  assert.ok(!f.paths("src/one-\n  two-\n  three-\n  four-\n  five.md").includes(join(f.cwd, "src/one-two-three-four-five.md")));
});

test("a wrapped mention can finish an extension, a known filename or a URI with a location", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.paths("report.m\n  d"), [join(f.cwd, "report.md")]);
  for (const [raw, expected] of [
    ["(path/long-\n  name.md).", "path/long-name.md"],
    ["path/report.m\n  d", "path/report.md"],
    ["path/Make\n  file", "path/Makefile"],
  ]) assert.ok(f.paths(raw).includes(join(f.cwd, expected)), raw);
  for (const [scheme, originTag] of [["file://", "file://"], ["vscode://file", "Editor"]]) {
    const path = f.write(join(f.cwd, "foo bar.md"));
    const raw = scheme + encodeURI(f.cwd) + "/foo%2\n  0bar.md:12).";
    assert.deepEqual(await f.scan(raw), [{ path, location: ":12", originTag }]);
  }
});

test("blank lines, prose, completed paths and unsupported URLs cannot start a wrap chain", async t => {
  const f = await fixture(t);
  for (const gap of ["\n\n", " \r\n \t\r\n  "]) {
    assert.ok(!f.paths("dir/part-" + gap + "name.md").includes(join(f.cwd, "dir/part-name.md")));
  }
  assert.deepEqual(f.paths("plain words\n  name.md"), [join(f.cwd, "name.md")]);
  assert.deepEqual(f.paths("cat a.md\nhttps://x.io/c.md"), [join(f.cwd, "a.md")]);
  for (const prefix of ["dir/file.md", "dir/LICENSE", "dir/file.zip", "dir/part,", "dir/part)"]) {
    assert.deepEqual(f.paths(prefix + "\n  name.md"), [join(f.cwd, "name.md"), ...f.paths(prefix)], prefix);
  }
  assert.deepEqual(f.paths("dir/part-\n  notes.unknown"), [join(f.cwd, "dir/part-")]);
  assert.deepEqual(f.paths("https://x.io/start-\n  name.md"), [join(f.cwd, "name.md")]);
});

test("scanning excludes an extensionless binary and keeps local PNG, PDF and empty text files", async t => {
  const f = await fixture(t);
  const binary = f.write(join(f.homeDir, ".local/bin/herdr-app"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0]));
  const png = f.write(join(f.cwd, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  const pdf = f.write(join(f.cwd, "document.pdf"), "%PDF-1.7\n\0");
  const empty = f.write(join(f.cwd, "empty.txt"), "");
  const rows = await f.scan([binary, png, pdf, empty].map(path => `"${path}"`).join(" "));
  assert.deepEqual(rows.map(row => row.path), [empty, pdf, png]);
});

test("file and editor URIs retain decoded paths, locations and origin badges; literal filenames win", async t => {
  const f = await fixture(t);
  const p = f.write(join(f.cwd, "hello world.ts"));
  const uri = encodeURI(p);
  for (const scheme of ["file://", "file://localhost", "vscode://file", "cursor://file", "vscode-insiders://file",
    "vscodium://file", "windsurf://file", "zed://file"]) {
    const tag = scheme.startsWith("file:") ? "file://" : "Editor";
    assert.deepEqual(f.entries(scheme + uri + ":12:4"), [
      { path: p, lookupToken: p, location: ":12:4", originTag: tag, bare: false },
    ]);
    assert.deepEqual(await f.scan(scheme + uri + "?view=1#L10-L20"),
      [{ path: p, location: "#L10-L20", originTag: tag }]);
  }
  for (const location of [":278", ":3:9", ":10-15", "#L10", "#L10-L20"]) {
    const raw = '"' + p + location + '"';
    assert.deepEqual(await f.scan(raw), [{ path: p, location, originTag: null }]);
    f.write(p + location);
    assert.deepEqual(await f.scan(raw), [{ path: p + location, location: null, originTag: null }]);
  }
});

test("one repo lookup recovers OSC 8 basenames and shows only readable changed matches when available", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  const write = rel => f.write(join(f.repo, rel));
  const layout = write("layouts/echo.json");
  const link = write("src/lib/link.js");
  const linkTest = write("src/tests/link.test.mjs");
  const unchanged = ["a", "bb", "ccc", "dddd", "lengthy-modified", "deleted"].map(dir => write(dir + "/mod.json"));
  write(".gitignore");
  f.write(join(f.repo, ".gitignore"), "ignored/\n");
  f.git("add", ".");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  f.write(unchanged[4], "modified content");
  rmSync(unchanged[5]);
  const untracked = write("brand-new/mod.json");
  write("ignored/mod.json");
  const rows = await f.scan("link.test.mjs link.js mod.json echo.json:278");
  assert.deepEqual(rows.map(r => r.path), [layout, untracked, unchanged[4], link, linkTest]);
  assert.ok(rows.every(r => r.originTag === "Repo index"));
  assert.equal(rows[0].location, ":278");
  assert.equal(f.probes.length, 2, "one batched file probe and one Git index lookup");
  for (const { options } of f.probes) assert.deepEqual(options, { on: null, timeout: 3000 });
  f.query("layouts");
  assert.equal(f.picker.mentionFiltered.length, 1);
  f.query("json:278");
  assert.equal(f.picker.mentionFiltered.length, 1);
  await f.submit(false);
  assert.deepEqual(f.opened[0], ["tab", { path: layout, root: f.repo, on: null }, { standalone: true }]);
  assert.deepEqual((await f.scan("lib/link.js")).map(r => r.path), [link]);
  const bracket = write("src/note[1].js");
  write("src/note1.js");
  assert.deepEqual((await f.scan("note[1].js")).map(r => r.path), [bracket]);
  const literal = write("src/lib/link.js:10");
  assert.deepEqual(await f.scan("link.js:10"), [{ path: literal, location: null, originTag: "Repo index" }]);
  const direct = f.write(join(f.cwd, "mod.json"));
  assert.deepEqual(await f.scan("mod.json"), [{ path: direct, location: null, originTag: null }]);
});

test("direct mentions outrank newer index guesses and retain their own locations and badges", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  const direct = f.write(join(f.repo, "lib/config.ts"));
  const newer = f.write(join(f.cwd, "last.js"));
  const guess = f.write(join(f.repo, "sub/config.ts"));
  const other = f.write(join(f.repo, "docs/other.md"));
  const transcript = `vscode://file${direct}:8 ${newer}:3 other.md config.ts:12`;
  assert.deepEqual(await f.scan(transcript), [
    { path: newer, location: ":3", originTag: null },
    { path: direct, location: ":8", originTag: "Editor" },
    { path: guess, location: ":12", originTag: "Repo index" },
    { path: other, location: null, originTag: "Repo index" },
  ]);
});

test("ambiguous basenames and relative suffixes return up to three clean or four changed matches per token", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  const copies = ["a", "bb", "ccc", "dddd", "eeeee", "ffffff"].map(dir =>
    f.write(join(f.repo, dir, "src/config.ts")));
  f.git("add", ".");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const check = async expected => {
    for (const token of ["config.ts", "src/config.ts"]) {
      assert.deepEqual((await f.scan(token)).map(row => row.path), expected, token);
    }
  };
  await check(copies.slice(0, 3));
  f.write(copies[1], "modified");
  await check([copies[1]]);
  for (const path of copies.slice(2)) f.write(path, "modified");
  await check(copies.slice(1, 5));
});

test("SSH routes the transcript, readable file checks, repo lookup and preview to the captured terminal", async t => {
  const f = await fixture(t, "vps");
  f.git("init", "-q");
  const config = f.write(join(f.repo, "cfg/mod.json"));
  const homeFile = f.write(join(f.homeDir, "user note.conf"));
  const direct = f.write(join(f.cwd, "sub/direct.rs"));
  for (const name of ["bad.png", "bad.pdf", "archive.zip"]) f.write(join(f.cwd, name));
  const rows = await f.scan('mod.json:8 "file://' + direct + '" "~/user note.conf" bad.png:2 bad.pdf archive.zip');
  assert.deepEqual(rows.map(r => r.path), [homeFile, direct, config]);
  assert.deepEqual(f.reads[0], ["read", "vps/t9", "--json", "--lines", "400"]);
  assert.equal(f.probes.length, 2);
  await f.submit(true);
  assert.deepEqual(f.opened[0], ["split", { path: homeFile, root: f.homeDir, on: "vps" }, f.origin]);
  await f.scan("mod.json:8");
  await f.submit(false);
  assert.deepEqual(f.opened[1], ["tab", { path: config, root: f.repo, on: "vps" }, { standalone: true }]);
  await f.scan("");
  f.query("~/user note.conf:9");
  await f.submit(false);
  await Promise.all(f.cx.tasks);
  assert.deepEqual(f.opened[2][1], { path: homeFile, root: f.homeDir, on: "vps" });
  await f.scan("");
  const before = f.probes.length;
  for (const raw of ["bad.png", "bad.pdf#L10", "archive.zip", "file://" + f.cwd + "/bad.png", "https://host/file.py"]) {
    assert.equal(await f.picker.resolveMentionTyped(raw), null);
  }
  assert.equal(f.probes.length, before, "ineligible paths never reach SSH");
  assert.ok(f.probes.every(p => p.bin === "sh" && p.options.on === "vps" && p.options.timeout === 3000));
});

test("typed paths accept arbitrary readable text, URI locations and local media outside Git", async t => {
  const f = await fixture(t);
  const p = f.write(join(f.cwd, "subdir/name with spaces.custom"));
  const pdf = f.write(join(f.cwd, "local.pdf"), Buffer.from([0, 1]));
  const binary = f.write(join(f.cwd, "unknown"), Buffer.from([65, 0, 66]));
  const homeFile = f.write(join(f.homeDir, "some tool"));
  await f.scan("");
  for (const raw of [p, "subdir/name with spaces.custom:2:4", "file://localhost" + encodeURI(p) + "#L2",
    "cursor://file" + encodeURI(p) + ":8-9"]) assert.equal(await f.picker.resolveMentionTyped(raw), p);
  assert.equal(await f.picker.resolveMentionTyped("~/some tool"), homeFile);
  assert.equal(await f.picker.resolveMentionTyped(pdf), pdf);
  f.write(pdf + ":10", Buffer.from([65, 0]));
  assert.equal(await f.picker.resolveMentionTyped("local.pdf:10"), pdf);
  for (const raw of [binary, f.cwd, "missing.js", "bad\\name", "//server/a", "file://server/a"])
    assert.equal(await f.picker.resolveMentionTyped(raw), null);
  f.query("subdir/name with spaces.custom:12");
  await f.submit(false);
  await Promise.all(f.cx.tasks);
  assert.deepEqual(f.opened[0], ["tab", { path: p, root: f.cwd, on: null }, { standalone: true }]);
});

test("Spotlight controls, space header, file pills and Split actions work in both palettes", async t => {
  const f = await fixture(t);
  const names = Array.from({ length: 6 }, (_, i) => i + ".js");
  const pdf = f.write(join(f.cwd, "doc.pdf"));
  const main = f.write(join(f.cwd, "src/main.js"));
  names.forEach(name => f.write(join(f.cwd, name)));
  const transcript = names.join(" ") + " doc.pdf vscode://file" + main + ":278";
  await f.scan(transcript);
  const key = keystroke => find(f.render(), "mentioned-files").handlers.on_key_down({ keystroke }, f.cx);
  for (const dark of [true, false]) {
    f.dark = dark;
    const view = f.render();
    const search = find(view, "mentions-search-bar");
    assert.equal(search.styles.h[0], 46);
    assert.equal(search.styles.border_b[0], 1);
    assert.match(strings(search), /mods\/echo-icons\/ui\/search.svg/);
    assert.equal(find(search, "test-input").styles.text_size[0], 14);
    assert.equal(f.picker.mentionInput.opts.placeholder, "Filter mentioned files or type any path…");
    const card = find(view, "mentioned-files-card");
    assert.deepEqual([card.styles.px, card.styles.pt, card.styles.pb, card.styles.gap], [undefined, [4], [8], [6]]);
    assert.deepEqual(search.styles.mx, [8]);
    assert.deepEqual(card.styles.rounded, [22]);
    assert.deepEqual(card.styles.bg, ["#123456"]);
    const header = find(view, "mentions-header");
    assert.equal(header.styles.h[0], 30);
    assert.match(strings(header), /W work\s+Current/);
    assert.doesNotMatch(strings(search), / work |Current/);
    assert.doesNotMatch(strings(view), /Open Tab|Open Beside Agent/);
    const list = find(view, "mentions-list");
    assert.equal(find(view, "mentions-list-viewport").styles.h[0], 356);
    const highlight = find(list, "mentions-highlight");
    assert.ok(highlight);
    assert.equal(highlight.styles.h[0], 44);
    assert.equal(highlight.styles.top[0], 30);
    assert.ok(highlight.styles.border_1);
    assert.equal(highlight.styles.border_color[0], dark ? "#ffffff22" : "#00000014");
    assert.equal(highlight.styles.bg[0], "#778899");
    const first = find(list, "mention-0");
    assert.equal(first.styles.h[0], 44);
    assert.deepEqual([first.styles.rounded, highlight.styles.rounded], [[14], [14]]);
    assert.equal(highlight.styles.rounded[0] + card.styles.pb[0], card.styles.rounded[0]);
    assert.equal(first.styles.px[0], 14);
    assert.ok(first.styles.border_1);
    assert.equal(first.styles.border_color[0], "#00000000");
    assert.equal(first.styles.bg, undefined);
    assert.match(strings(first), /main\.js.*:278.*src\/.*Editor/);
    assert.match(strings(find(list, "mention-1")), /Media/);
    assert.equal(find(first, "mention-split-0").styles.tooltip[0], "Open beside agent (⌘↩)");
    const trailing = find(search, "mentions-search-trailing");
    const collapsed = find(trailing, "mentions-clear-wrap");
    assert.deepEqual(trailing.childrenList.map(el => el.id), ["mentions-clear-wrap", "mentions-esc"]);
    assert.ok(trailing.styles.flex_none);
    assert.equal(trailing.styles.gap, undefined);
    assert.deepEqual([collapsed.styles.w, collapsed.styles.opacity], [[0], [0]]);
    const hiddenClear = find(collapsed, "mentions-clear");
    for (const style of ["role", "accessibility_label", "cursor_pointer"]) {
      assert.equal(hiddenClear.styles[style], undefined);
    }
    const notifies = f.notifies;
    hiddenClear.handlers.on_hover(true, f.cx);
    hiddenClear.handlers.on_click({}, f.cx);
    assert.equal(f.notifies, notifies, "the collapsed button is inert");
    f.query(":278");
    assert.equal(f.picker.mentionFiltered.length, 1);
    const expanded = find(f.render(), "mentions-clear-wrap");
    assert.deepEqual([expanded.styles.w, expanded.styles.opacity], [[30], [1]]);
    assert.ok(expanded.styles.overflow_hidden);
    for (const property of ["width", "opacity"]) {
      assert.deepEqual(plain(expanded.transitions[property]), { duration: 150, easing: "ease-out" });
    }
    const clear = find(expanded, "mentions-clear");
    assert.deepEqual(clear.styles.accessibility_label, ["Clear search"]);
    assert.match(strings(clear), /mods\/echo-pane\/close\.svg/);
    assert.ok(clear.styles.border_1);
    assert.ok(clear.styles.hover);
    assert.ok(clear.styles.active);
    clear.handlers.on_hover(true, f.cx);
    const hoveredClear = find(f.render(), "mentions-clear");
    assert.equal(hoveredClear.childrenList[0].styles.text_color[0], dark ? "#f5f5f7" : "#1d1d1f");
    clear.handlers.on_click({}, f.cx);
    assert.equal(f.picker.mentionInput.value(), "");
    assert.equal(f.picker.mentionFiltered.length, 8);
    const retracted = find(f.render(), "mentions-clear-wrap");
    assert.deepEqual([retracted.styles.w, retracted.styles.opacity], [[0], [0]]);
    assert.deepEqual(plain(retracted.transitions), plain(expanded.transitions));
    f.store.set("echo.system", { reduceMotion: true });
    const reduced = find(f.render(), "mentions-clear-wrap");
    assert.deepEqual(Object.values(reduced.transitions).map(transition => transition.duration), [0, 0]);
    f.store.delete("echo.system");
  }
  key("up");
  assert.ok(find(f.render(), "mention-7"));
  key("down");
  assert.ok(find(f.render(), "mentions-header"));
  key("down");
  assert.equal(f.picker.mentionIndex, 1);
  await f.submit(false);
  assert.deepEqual(f.opened.at(-1), ["tab", { path: pdf, root: f.cwd, on: null }, { standalone: true }]);
  await f.scan(transcript);
  await f.submit(true);
  assert.deepEqual(f.opened.at(-1), ["split", { path: main, root: f.cwd, on: null }, f.origin]);
  await f.scan(transcript);
  const split = find(f.render(), "mention-split-1");
  const stopped = f.stopped, opened = f.opened.length;
  split.handlers.on_mouse_down({}, f.cx);
  assert.equal(f.stopped, stopped + 1);
  assert.equal(f.opened.length, opened);
  split.handlers.on_click({}, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  assert.equal(f.stopped, stopped + 2);
  assert.deepEqual(f.opened.slice(opened), [["split", { path: pdf, root: f.cwd, on: null }, f.origin]]);
  for (const [shortcut, action] of [["enter", "tab"], ["cmd-enter", "split"], ["ctrl-enter", "split"]]) {
    await f.scan(transcript);
    key(shortcut);
    await Promise.all(f.cx.tasks.splice(0));
    assert.equal(f.opened.at(-1)[0], action);
  }
  for (const dismiss of [() => key("escape"), () => key("cmd-."),
    () => find(f.render(), "mentions-esc").handlers.on_click({}, f.cx)]) {
    await f.scan(transcript);
    const count = f.closed.length;
    dismiss();
    assert.equal(f.closed.length, count + 1);
    assert.equal(f.picker.mentionsClosed, true);
  }
});

test("wheel offsets clip whole rows at zoom, arrows reveal past fades and the thumb follows hover", async t => {
  const f = await fixture(t);
  await f.scan("");
  f.picker.mentionRows = Array.from({ length: 12 }, (_, i) => ({ path: join(f.cwd, i + ".js") }));
  f.query("");
  const node = id => find(f.render(), id);
  const viewport = () => node("mentions-list-viewport");
  const wheel = y => node("mentions-list").handlers.on_scroll_wheel({ delta: { y } }, f.cx);
  const key = keystroke => node("mentioned-files").handlers.on_key_down({ keystroke }, f.cx);
  f.zoom = 2;
  viewport().handlers.on_size_change({ height: 352 }, f.cx);
  assert.equal(f.picker.mentionListHeight, 176);
  assert.ok(node("mentions-header"));
  assert.equal(node("mentions-fade-top"), undefined);
  assert.equal(node("mentions-scroll-thumb"), undefined);
  assert.deepEqual([node("mentions-highlight").styles.left, node("mentions-highlight").styles.right], [[8], [8]], "mentions highlight stays symmetric across left and right");
  assert.deepEqual([node("mention-0").styles.left, node("mention-0").styles.right], [[8], [8]], "scrolling rows stay symmetric across left and right");

  wheel(-61.5);
  assert.equal(node("mentions-header"), undefined);
  assert.equal(node("mention-0"), undefined);
  assert.equal(node("mention-1").styles.top[0], 12.5);
  assert.ok(node("mention-3"));
  assert.equal(node("mention-4"), undefined);
  for (const [edge, angle] of [["top", 180], ["bottom", 0]]) {
    const fade = node("mentions-fade-" + edge);
    assert.equal(fade.styles.h[0], 14);
    assert.deepEqual([fade.styles.left, fade.styles.right], [[8], [8]], "edge fades align with symmetric 8 px row insets");
    assert.deepEqual(plain(fade.childrenList[0].styles.bg[0]), {
      stops: [angle, "#123456", "#12345600"], space: "oklab",
    });
  }
  viewport().handlers.on_hover(true, f.cx);
  const thumb = node("mentions-scroll-thumb");
  assert.deepEqual([thumb.styles.w[0], thumb.styles.h[0], thumb.styles.top[0], thumb.styles.right[0]], [4, 52, 24, 2]);
  assert.ok(thumb.styles.right[0] + thumb.styles.w[0] < node("mention-1").styles.right[0], "4 px thumb clears 8 px row inset");
  viewport().handlers.on_hover(false, f.cx);
  assert.equal(node("mentions-scroll-thumb"), undefined);

  for (let i = 0; i < 3; i++) key("down");
  assert.equal(node("mention-3").styles.top[0] + 44, 176 - 16);
  wheel(-10000);
  assert.equal(node("mentions-fade-bottom"), undefined);
  assert.equal(node("mention-11").styles.top[0] + 44, 176);
  // Hover does not snap the strip. Up reveals the preceding row below the top fade.
  node("mention-9").handlers.on_hover(true, f.cx);
  assert.equal(f.picker.mentionIndex, 3);
  f.picker.mentionLastWheelAt -= 160;
  f.timers.at(-1).cb(f.cx);
  assert.equal(f.picker.mentionIndex, 9);
  key("up");
  assert.equal(node("mention-8").styles.top[0], 16);
  for (let i = 0; i < 8; i++) key("up");
  assert.ok(node("mentions-header"));
  assert.equal(node("mention-0").styles.top[0], 30);
});

test("space context survives loading, empty and error states and explicit null origins take precedence", async t => {
  const f = await fixture(t, "box");
  f.spaceName = "Review";
  f.picker.initMentions({}, f.cx);
  assert.deepEqual(plain(f.picker.mentionOrigin), f.origin);
  const header = find(f.render(), "mentions-header");
  assert.match(strings(header), /R Review\s+box/);
  assert.equal(header.childrenList[1].styles.tooltip[0], "box · " + f.cwd);
  assert.match(strings(f.render()), /Reading recent output/);
  await Promise.all(f.cx.tasks);
  assert.match(strings(f.render()), /Review\s+box.*No recent files/);
  f.picker.mentionError = "That's not a file here.";
  assert.match(strings(f.render()), /Review\s+box.*not a file/);
  f.props = { origin: null };
  f.picker.initMentions({}, f.cx);
  assert.deepEqual(plain(f.picker.mentionOrigin), {});
  f.props = { origin: f.origin };
  f.picker.initMentions({ origin: null }, f.cx);
  assert.equal(find(f.render(), "mentions-header"), undefined);
  assert.match(strings(f.render()), /Focus a terminal/);
});

test("visible picker animates dismissal once and ignores keys and submits during exit", async t => {
  const f = await fixture(t);
  const path = f.write(join(f.cwd, "note.md"));
  await f.scan(path);
  const entering = f.render();
  assert.equal(entering.styles.opacity[0], 0);
  find(entering, "mentioned-files-enter").handlers.on_size_change({}, f.cx);
  f.timers.shift().cb(f.cx);
  assert.equal(f.render().styles.opacity[0], 1);
  await f.submit(true);
  assert.equal(f.render().styles.opacity[0], 0);
  f.picker.mentionKey({ key: "escape" }, f.cx);
  await f.submit(false);
  assert.deepEqual([f.opened, f.closed], [[], []]);
  assert.equal(f.timers.length, 1);
  f.timers.shift().cb(f.cx);
  assert.deepEqual(f.closed, ["ov"]);
  assert.deepEqual(f.opened, [["split", { path, root: f.cwd, on: null }, f.origin]]);
});

const mentionCacheKey = "echo-files.mentions-cache";

test("a dirty binary index match cannot displace clean text or enter the warm cache", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  const clean = f.write(join(f.repo, "docs/note.txt"));
  f.git("add", ".");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  f.write(join(f.repo, "out/note.txt"), "prefix\0binary");
  const image = f.write(join(f.repo, "assets/image.PnG"), Buffer.from([0, 1]));
  const rows = await f.scan("image.PnG note.txt");
  assert.deepEqual(rows.map(row => row.path), [clean, image]);
  assert.ok(rows.every(row => row.originTag === "Repo index"));
  assert.deepEqual(JSON.parse(f.storage.get(mentionCacheKey))[f.origin.terminal].rows, rows);
});

test("scanned and typed paths traverse a real directory symlink before ..", async t => {
  const f = await fixture(t);
  const target = join(f.repo, "physical", "inner");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(f.cwd, "alias"));
  f.write(join(f.cwd, "sibling.md"));
  const relative = "alias/../sibling.md";
  assert.deepEqual(await f.scan(relative), []);
  assert.equal(await f.picker.resolveMentionTyped(relative), null);
  const physical = f.write(join(f.repo, "physical/sibling.md"));
  assert.deepEqual((await f.scan(relative)).map(row => row.path), [physical]);
  assert.equal(await f.picker.resolveMentionTyped(f.cwd + "/" + relative), physical);
});

test("a cached path deleted before activation stays in the picker with feedback", async t => {
  for (const activation of ["Enter", "click"]) await t.test(activation, async t => {
    const f = await fixture(t);
    const path = f.write(join(f.cwd, "removed.txt"));
    await f.scan("removed.txt");
    rmSync(path);
    let finishRead;
    f.readGate = new Promise(resolve => { finishRead = resolve; });
    f.picker.initMentions({ origin: f.origin }, f.cx);
    const refresh = f.cx.tasks.shift();
    assert.ok(f.picker.mentionWarm);
    const row = find(f.render(), "mention-0");
    if (activation === "Enter") await f.submit(false);
    else {
      row.handlers.on_click({}, f.cx);
      await Promise.all(f.cx.tasks.splice(0));
    }
    assert.match(strings(f.render()), /no longer available/);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.closed, []);
    finishRead();
    await refresh;
    assert.equal(JSON.parse(f.storage.get(mentionCacheKey))[f.origin.terminal], undefined);
  });
});

test("a live pane-less terminal can preview while Split requires a live model pane", async t => {
  const f = await fixture(t);
  f.origin.pane = null;
  f.terminals = [{ address: f.origin.terminal, state: "live" }];
  const path = f.write(join(f.cwd, "peek.txt"));
  f.text = "peek.txt";
  f.picker.initMentions({}, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  const row = find(f.render(), "mention-0");
  assert.ok(row);
  assert.equal(find(row, "mention-split-0"), undefined);
  await f.submit(true);
  assert.deepEqual(f.opened, [["tab", { path, root: f.cwd, on: null }, { standalone: true }]]);
  f.terminals[0].state = "closed";
  f.picker.initMentions({}, f.cx);
  assert.match(strings(f.render()), /Terminal unavailable/);
  assert.equal(f.reads.length, 1);
});

test("a cold scan shows a loading row and a fresh view paints cached rows while preserving the selected path on refresh", async t => {
  const f = await fixture(t);
  const first = f.write(join(f.cwd, "first.js"));
  const second = f.write(join(f.cwd, "second.js"));
  const third = f.write(join(f.cwd, "third.js"));
  f.git("init", "-q");
  f.text = "first.js second.js";
  f.picker.initMentions({ origin: f.origin }, f.cx);
  const cold = f.render();
  assert.ok(find(cold, "mentions-header"));
  const loading = find(cold, "mentions-loading");
  assert.deepEqual([loading.styles.h, loading.styles.px, loading.styles.gap], [[36], [10], [8]]);
  assert.equal(loading.childrenList[0].styles.size[0], 12);
  assert.match(strings(loading), /spinner\.svg.*Reading recent output…/);
  await Promise.all(f.cx.tasks.splice(0));

  const next = f.newPicker();
  f.text = "first.js third.js second.js";
  next.initMentions({ origin: f.origin }, f.cx);
  const warm = next.mentionsView();
  assert.equal(next.mentionRoot, f.repo);
  assert.equal(next.mentionWarm, true);
  assert.deepEqual(plain(next.mentionFiltered.map(row => row.path)), [second, first]);
  assert.doesNotMatch(strings(warm), /Reading recent output/);
  const spinner = find(find(warm, "mentions-header"), "mentions-refreshing");
  assert.equal(spinner.styles.size[0], 11);
  assert.match(strings(spinner), /spinner\.svg/);
  next.mentionKey({ key: "down" }, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  assert.deepEqual(plain(next.mentionFiltered.map(row => row.path)), [second, third, first]);
  assert.equal(next.mentionIndex, 2);
  assert.equal(next.mentionRefreshing, false);
  assert.equal(find(next.mentionsView(), "mentions-refreshing"), undefined);
  assert.deepEqual(JSON.parse(f.storage.get(mentionCacheKey))[f.origin.terminal].rows, plain(next.mentionRows));

  const shortened = f.newPicker();
  f.text = "second.js";
  shortened.initMentions({ origin: f.origin }, f.cx);
  shortened.mentionKey({ key: "up" }, f.cx);
  assert.equal(shortened.mentionIndex, 2);
  await Promise.all(f.cx.tasks.splice(0));
  assert.equal(shortened.mentionIndex, 0);
  assert.equal(shortened.mentionFiltered[0].path, second);

  await f.scan("");
  assert.equal(JSON.parse(f.storage.get(mentionCacheKey))[f.origin.terminal], undefined);
});

test("cache misses for changed folders, machines, expired and malformed snapshots", async t => {
  const f = await fixture(t);
  f.write(join(f.cwd, "note.txt"));
  await f.scan("note.txt");
  const entry = JSON.parse(f.storage.get(mentionCacheKey))[f.origin.terminal];
  for (const override of [{ cwd: "/other" }, { on: "other" }, { at: Date.now() - 300_000 }, { rows: [null] }]) {
    f.storage.set(mentionCacheKey, JSON.stringify({ [f.origin.terminal]: { ...entry, ...override } }));
    const next = f.newPicker();
    next.initMentions({ origin: f.origin }, f.cx);
    assert.equal(next.mentionWarm, false);
    assert.ok(find(next.mentionsView(), "mentions-loading"));
    await Promise.all(f.cx.tasks.splice(0));
  }
});

test("the six-terminal cache evicts the least recently opened terminal without renewing scan age on a hit", async t => {
  const f = await fixture(t);
  f.write(join(f.cwd, "note.txt"));
  for (let i = 0; i < 6; i++) {
    f.origin.terminal = "t" + i;
    await f.scan("note.txt");
  }
  f.origin.terminal = "t0";
  const read = () => JSON.parse(f.storage.get(mentionCacheKey));
  const scannedAt = read().t0.at;
  const next = f.newPicker();
  next.initMentions({ origin: f.origin }, f.cx);
  assert.equal(read().t0.at, scannedAt);
  next.mentionsClosed = true;
  await Promise.all(f.cx.tasks.splice(0));
  f.origin.terminal = "t6";
  await f.scan("note.txt");
  assert.deepEqual(Object.keys(read()), ["t2", "t3", "t4", "t5", "t0", "t6"]);
});


test("a failed warm refresh clears its spinner and shows an inset error with a typed-path hint", async t => {
  const f = await fixture(t);
  f.write(join(f.cwd, "note.txt"));
  await f.scan("note.txt");
  f.readCode = 1;
  const next = f.newPicker();
  next.initMentions({ origin: f.origin }, f.cx);
  assert.ok(find(next.mentionsView(), "mentions-refreshing"));
  const cachedRow = find(next.mentionsView(), "mention-0");
  await Promise.all(f.cx.tasks.splice(0));
  const view = next.mentionsView();
  assert.equal(find(view, "mentions-refreshing"), undefined);
  assert.equal(find(view, "mentions-loading"), undefined);
  const status = find(view, "mentions-status");
  assert.deepEqual([status.styles.px, status.styles.py], [[10], [8]]);
  assert.deepEqual(status.childrenList.map(el => el.styles.text_size[0]), [12, 11]);
  assert.match(strings(status), /Couldn't read that terminal.*Type a file path/);
  assert.equal(find(view, "mention-0"), undefined);
  const probes = f.probes.length;
  next.mentionInput.events.submit({}, f.cx);
  next.mentionKey({ key: "enter" }, f.cx);
  cachedRow.handlers.on_key_down({ key: "space" }, f.cx);
  cachedRow.handlers.on_click({}, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  assert.equal(f.probes.length, probes);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.closed, []);
});

test("M8 & #5: mentioned-files handles mid-exit reopen, focus restoration, Crossfade, viewport spring, sliding pill, and Split feedback", async t => {
  const f = await fixture(t);
  const a = f.write(join(f.cwd, "alpha.js"));
  const b = f.write(join(f.cwd, "beta.js"));
  const c = f.write(join(f.cwd, "gamma.js"));
  f.text = "alpha.js beta.js gamma.js";

  // Cold scan: renders loading, then transitions to list via Crossfade and viewport height seed.
  f.picker.initMentions({ overlay: "ov-m8", origin: f.origin }, f.cx);
  assert.equal(f.picker.mentionInput.listenerCount, 2, "registers change + submit once");
  assert.ok(find(f.render(), "mentions-loading"));
  await Promise.all(f.cx.tasks.splice(0));

  const firstList = f.render();
  assert.ok(find(firstList, "mentions-body-previous"), "cold loading->list triggers Crossfade");
  assert.ok(find(firstList, "mentions-loading"), "previous loading frame crossfades out");
  const seededVp = find(firstList, "mentions-list-viewport");
  assert.equal(seededVp.styles.h[0], 30 + 36, "initial height seeds from headH + 36");
  assert.equal(seededVp.styles.transition[1].duration, 0, "seed frame snaps height");
  find(seededVp, "mentions-viewport-seed").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));

  const settled = f.render();
  const settledVp = find(settled, "mentions-list-viewport");
  assert.equal(settledVp.styles.h[0], 30 + 3 * 44, "height expands to target rows + header");
  assert.deepEqual(plain(settledVp.styles.spring), ["height", { response: 200, damping: 0.88 }]);

  // Filter query springs viewport height smoothly and snaps sliding pill.
  f.query("alpha");
  const filtered = f.render();
  const filteredVp = find(filtered, "mentions-list-viewport");
  assert.equal(filteredVp.styles.h[0], 30 + 44);
  assert.deepEqual(plain(filteredVp.styles.spring), ["height", { response: 200, damping: 0.88 }]);
  assert.equal(find(filtered, "mentions-highlight").styles.spring[1].response, 0, "filter snaps highlight");
  f.query("");

  // Hover glides highlight; Split pill carries hover/active styles.
  const openView = f.render();
  find(openView, "mention-1").handlers.on_hover(true, f.cx);
  const movedPill = find(f.render(), "mentions-highlight");
  assert.equal(movedPill.styles.top[0], 30 + 44);
  assert.deepEqual(plain(movedPill.styles.spring), ["top", { response: 170, damping: 0.88 }]);
  const split = find(openView, "mention-split-0");
  assert.ok(split.styles.hover);
  assert.ok(split.styles.active);

  // Mid-exit reopen cancels dismiss and marks MENTIONS_OVERLAY exiting: true on dismiss start.
  const key = "echo-files.mentions-overlay";
  find(openView, "mentioned-files-enter").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));
  assert.equal(f.render().styles.opacity[0], 1);
  f.picker.dismissMention(f.cx);
  assert.deepEqual(plain(f.store.get(key)), { overlay: "ov-m8", exiting: true }, "MENTIONS_OVERLAY marks exiting: true on dismiss start");
  assert.equal(f.picker.mentionMotion.exiting, true);
  assert.equal(f.closed.length, 0);

  // Reopen mid-exit on same instance: cancels dismiss, does not duplicate InputState listeners.
  f.picker.initMentions({ overlay: "ov-m8", origin: f.origin }, f.cx);
  assert.equal(f.picker.mentionMotion.exiting, false);
  assert.equal(f.picker.mentionsClosed, false);
  assert.equal(f.picker.mentionInput.listenerCount, 2, "no duplicate InputState listeners on re-init");
  assert.equal(f.store.get(key), "ov-m8");
  await Promise.all(f.cx.tasks.splice(0));

  // Warm cache hit skips loading->list Crossfade and snaps viewport height.
  const warmPicker = f.newPicker();
  warmPicker.initMentions({ overlay: "ov-warm", origin: f.origin }, f.cx);
  const warmView = warmPicker.mentionsView();
  assert.equal(find(warmView, "mentions-body-previous"), undefined, "warm cache hit skips Crossfade");
  assert.equal(find(warmView, "mentions-list-viewport").styles.transition[1].duration, 0, "warm hit snaps viewport");
  await Promise.all(f.cx.tasks.splice(0));

  // Dismissing without after calls focusMainPane() (pane.focus).
  const ranBefore = f.ran.length;
  warmPicker.dismissMention(f.cx);
  assert.deepEqual(plain(f.ran.slice(ranBefore).at(-1)), ["pane.focus", { pane: "p" }]);

  // Reduce Motion snaps viewport height on filter changes too.
  f.store.set("echo.system", { reduceMotion: true });
  f.picker.setMentionQuery("beta");
  assert.equal(find(f.render(), "mentions-list-viewport").styles.transition[1].duration, 0);
});

test("M8 regression: cold loading->list (with and without header) and filter expansion never clip header/rows during spring lag", async t => {
  // With header: 3 rows -> seed 66 px -> Frame 2 keeps mentionScroll === 0 and mounts header + all 3 rows + pill.
  const f = await fixture(t);
  f.write(join(f.cwd, "alpha.js"));
  f.write(join(f.cwd, "beta.js"));
  f.write(join(f.cwd, "gamma.js"));
  f.text = "alpha.js beta.js gamma.js";
  f.picker.initMentions({ overlay: "ov-cold-hdr", origin: f.origin }, f.cx);
  assert.ok(find(f.render(), "mentions-loading"));
  await Promise.all(f.cx.tasks.splice(0));

  const frame1 = f.render();
  const vp1 = find(frame1, "mentions-list-viewport");
  assert.equal(vp1.styles.h[0], 30 + 36);
  vp1.handlers.on_size_change({ width: 400, height: 30 + 36 }, f.cx);
  find(vp1, "mentions-viewport-seed").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));

  const frame2 = f.render();
  assert.equal(f.picker.mentionScroll, 0);
  const list2 = find(frame2, "mentions-list");
  assert.ok(find(list2, "mentions-header"));
  assert.ok(find(list2, "mentions-highlight"));
  assert.ok(find(list2, "mention-0"));
  assert.ok(find(list2, "mention-1"));
  assert.ok(find(list2, "mention-2"));

  // Filter shrink -> measure 74 px -> filter expansion keeps mentionScroll === 0 and all 3 rows mounted.
  f.query("alpha");
  const narrowed = f.render();
  find(narrowed, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 30 + 44 }, f.cx);
  f.query("");
  const expanded = f.render();
  assert.equal(f.picker.mentionScroll, 0);
  const expandedList = find(expanded, "mentions-list");
  assert.ok(find(expandedList, "mentions-header"));
  assert.ok(find(expandedList, "mention-0"));
  assert.ok(find(expandedList, "mention-1"));
  assert.ok(find(expandedList, "mention-2"));

  // Without header: 2 rows -> seed 36 px -> Frame 2 keeps mentionScroll === 0 and mounts both rows + pill.
  const noHdr = await fixture(t);
  const one = noHdr.write(join(noHdr.cwd, "one.js"));
  const two = noHdr.write(join(noHdr.cwd, "two.js"));
  noHdr.origin.cwd = "";
  noHdr.spaceName = undefined;
  noHdr.text = `${one} ${two}`;
  noHdr.picker.initMentions({ overlay: "ov-cold-nohdr", origin: noHdr.origin }, noHdr.cx);
  assert.ok(find(noHdr.render(), "mentions-loading"));
  await Promise.all(noHdr.cx.tasks.splice(0));

  const nhFrame1 = noHdr.render();
  const nhVp1 = find(nhFrame1, "mentions-list-viewport");
  assert.equal(find(nhFrame1, "mentions-header"), undefined);
  assert.equal(nhVp1.styles.h[0], 36);
  nhVp1.handlers.on_size_change({ width: 400, height: 36 }, noHdr.cx);
  find(nhVp1, "mentions-viewport-seed").handlers.on_size_change({}, noHdr.cx);
  noHdr.timers.splice(0).forEach(tm => tm.cb(noHdr.cx));

  const nhFrame2 = noHdr.render();
  assert.equal(noHdr.picker.mentionScroll, 0);
  const nhList2 = find(nhFrame2, "mentions-list");
  assert.ok(find(nhList2, "mentions-highlight"));
  assert.ok(find(nhList2, "mention-0"));
  assert.ok(find(nhList2, "mention-1"));
});

test("M8 regression SCENARIO_1: total <= 356 in a shorter constrained window retains maxScroll, fades, wheel, and arrow scrolling", async t => {
  const f = await fixture(t);
  const paths = Array.from({ length: 5 }, (_, i) => f.write(join(f.cwd, `row${i}.js`)));
  await f.scan(paths.map(p => p.split("/").pop()).join(" ")); // 30 + 5 * 44 = 250 <= 356
  const node = id => find(f.render(), id);
  const wheel = y => node("mentions-list").handlers.on_scroll_wheel({ delta: { y } }, f.cx);
  const key = keystroke => node("mentioned-files").handlers.on_key_down({ keystroke }, f.cx);

  node("mentions-list-viewport").handlers.on_size_change({ width: 400, height: 150 }, f.cx);
  assert.equal(f.picker.mentionListHeight, 150);

  const initial = f.render();
  assert.equal(find(initial, "mentions-list-viewport").styles.h[0], 250);
  assert.equal(find(initial, "mentions-fade-top"), undefined);
  assert.equal(find(initial, "mentions-fade-bottom").styles.h[0], 14);
  assert.ok(find(initial, "mentions-header"));
  assert.equal(find(initial, "mention-4"), undefined);

  wheel(-50);
  assert.equal(f.picker.mentionScroll, 50);
  const mid = f.render();
  assert.ok(find(mid, "mentions-fade-top"));
  assert.ok(find(mid, "mentions-fade-bottom"));
  assert.equal(find(mid, "mentions-header"), undefined);

  wheel(-1000);
  assert.equal(f.picker.mentionScroll, 100); // maxScroll = 250 - 150
  assert.equal(find(f.render(), "mentions-fade-bottom"), undefined);
  assert.equal(node("mention-4").styles.top[0] + 44, 150);

  // Reset to top and verify ArrowDown reveals row 4 past bottom fade, ArrowUp reveals row 0.
  wheel(1000);
  assert.equal(f.picker.mentionScroll, 0);
  for (let i = 0; i < 4; i++) key("down");
  assert.equal(f.picker.mentionIndex, 4);
  const row4 = node("mention-4");
  assert.ok(row4, "row 4 mounted after arrow scroll");
  assert.equal(row4.styles.top[0] + 44, 150);
  for (let i = 0; i < 4; i++) key("up");
  assert.ok(node("mentions-header"));
  assert.equal(node("mention-0").styles.top[0], 30);
});

test("M8 regression SCENARIO_2: cold loading->list in constrained windows schedules settle timer, settles height, cleans up timers, guards zoom/wheel, and handles alreadyConstrained expansion", async t => {
  // 2a. total > 356 (12 rows = 558 px) in constrained 176 px window.
  const f = await fixture(t);
  const files12 = Array.from({ length: 12 }, (_, i) => f.write(join(f.cwd, `f${String(i).padStart(2, "0")}.js`)));
  f.text = files12.map(p => p.split("/").pop()).join(" ");
  f.picker.initMentions({ overlay: "ov-sc2-tall", origin: f.origin }, f.cx);
  assert.ok(find(f.render(), "mentions-loading"));
  await Promise.all(f.cx.tasks.splice(0));

  const frame1 = f.render();
  const vp1 = find(frame1, "mentions-list-viewport");
  assert.equal(vp1.styles.h[0], 66);
  find(vp1, "mentions-viewport-seed").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => !tm.cancelled && tm.cb(f.cx));

  // Frame 2 keeps header/rows/pill unclipped during initial spring.
  const frame2 = f.render();
  assert.equal(f.picker.mentionScroll, 0);
  assert.ok(find(frame2, "mentions-header"));
  assert.ok(find(frame2, "mentions-highlight"));
  assert.ok(find(frame2, "mention-0"));
  assert.ok(find(frame2, "mention-4"));

  // Constrained layout measurement schedules mentionSpringTimer.
  find(frame2, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 176 }, f.cx);
  const springTimers = f.timers.filter(tm => !tm.cancelled && tm.ms >= 16);
  assert.equal(springTimers.length, 1);
  assert.ok(f.picker.mentionSpringTimer);

  // User wheel-scrolls during spring; settle timer must fire cx.notify(), settle height to 176, and NOT clobber mentionScroll.
  find(f.render(), "mentions-list").handlers.on_scroll_wheel({ delta: { y: -120 } }, f.cx);
  assert.equal(f.picker.mentionScroll, 120);
  const notifiesBefore = f.notifies;
  springTimers[0].cb(f.cx);
  assert.equal(f.notifies, notifiesBefore + 1);
  assert.equal(f.picker.mentionSpringTimer, null);
  assert.equal(f.picker.mentionSpringUntil, 0);
  assert.equal(f.picker.mentionScroll, 120, "settle timer does not clobber wheel scroll");

  const settled = f.render();
  assert.equal(find(settled, "mention-6"), undefined, "settled 176 px viewport culls rows past 120 + 176");
  // ArrowDown from index 0 reveals selected row inside 176 px viewport.
  find(settled, "mentioned-files").handlers.on_key_down({ keystroke: "down" }, f.cx);
  assert.equal(f.picker.mentionIndex, 1);
  assert.ok(find(f.render(), "mention-1").styles.top[0] >= 16);
  find(f.render(), "mentions-list").handlers.on_scroll_wheel({ delta: { y: -10000 } }, f.cx);
  assert.equal(f.picker.mentionScroll, 558 - 176, "maxScroll uses settled 176 px height");

  // 2b. total <= 356 (5 rows = 250 px) cold loading->list in constrained 150 px window.
  const fSmall = await fixture(t);
  const files5 = Array.from({ length: 5 }, (_, i) => fSmall.write(join(fSmall.cwd, `s${i}.js`)));
  fSmall.text = files5.map(p => p.split("/").pop()).join(" ");
  fSmall.picker.initMentions({ overlay: "ov-sc2-small", origin: fSmall.origin }, fSmall.cx);
  assert.ok(find(fSmall.render(), "mentions-loading"));
  await Promise.all(fSmall.cx.tasks.splice(0));
  const sf1 = fSmall.render();
  find(sf1, "mentions-viewport-seed").handlers.on_size_change({}, fSmall.cx);
  fSmall.timers.splice(0).forEach(tm => !tm.cancelled && tm.cb(fSmall.cx));
  const sf2 = fSmall.render();
  assert.ok(find(sf2, "mentions-header"));
  assert.ok(find(sf2, "mention-4"));
  find(sf2, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 150 }, fSmall.cx);
  const smallSpringTimer = fSmall.timers.find(tm => !tm.cancelled && tm.ms >= 16);
  assert.ok(smallSpringTimer);
  smallSpringTimer.cb(fSmall.cx);
  const sfSettled = fSmall.render();
  assert.ok(find(sfSettled, "mentions-fade-bottom"), "settled 150 px viewport shows bottom fade");
  assert.equal(find(sfSettled, "mention-4"), undefined, "settled 150 px viewport clips row 4");
  find(sfSettled, "mentions-list").handlers.on_scroll_wheel({ delta: { y: -1000 } }, fSmall.cx);
  assert.equal(fSmall.picker.mentionScroll, 100, "maxScroll = 250 - 150");

  // 2c. Timer cleanup on immediate dismissMention, animated OverlayMotion dismiss, mid-exit cancelDismiss,
  // initMentions, setMentionQuery, and bodyKind !== "list".
  const armTimer = inst => {
    inst.query(files5[0]); // A random temp path may itself contain "s0".
    assert.equal(inst.picker.mentionFiltered.length, 1);
    inst.picker.mentionsView();
    inst.query("");
    const v = inst.picker.mentionsView();
    find(v, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 120 }, inst.cx);
    return inst.timers.filter(tm => !tm.cancelled && tm.ms >= 16).at(-1);
  };

  // Immediate dismiss (!visible) cancels mentionSpringTimer.
  const tImmediate = armTimer(fSmall);
  assert.equal(tImmediate.cancelled, false);
  fSmall.picker.dismissMention(fSmall.cx);
  assert.equal(tImmediate.cancelled, true);
  assert.equal(fSmall.picker.mentionSpringTimer, null);

  // Animated OverlayMotion dismiss (visible === true) cancels timer and ignores on_size_change during 100 ms exit.
  fSmall.picker.initMentions({ overlay: "ov-sc2-anim", origin: fSmall.origin }, fSmall.cx);
  await Promise.all(fSmall.cx.tasks.splice(0));
  find(fSmall.render(), "mentioned-files-enter").handlers.on_size_change({}, fSmall.cx);
  fSmall.timers.splice(0).forEach(tm => !tm.cancelled && tm.cb(fSmall.cx));
  assert.equal(fSmall.picker.mentionMotion.visible, true);
  const tAnim = armTimer(fSmall);
  assert.equal(tAnim.cancelled, false);
  fSmall.picker.dismissMention(fSmall.cx);
  assert.equal(tAnim.cancelled, true);
  assert.equal(fSmall.picker.mentionMotion.exiting, true);
  const timersBeforeExitResize = fSmall.timers.length;
  find(fSmall.render(), "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 110 }, fSmall.cx);
  assert.equal(fSmall.timers.length, timersBeforeExitResize);

  // Rapid reopen mid-exit (cancelDismiss) + direct initMentions while spring timer active cancels prior timer.
  fSmall.picker.initMentions({ overlay: "ov-sc2-reopen", origin: fSmall.origin }, fSmall.cx);
  assert.equal(fSmall.picker.mentionMotion.exiting, false);
  await Promise.all(fSmall.cx.tasks.splice(0));
  const tReinit = armTimer(fSmall);
  assert.equal(tReinit.cancelled, false);
  fSmall.picker.initMentions({ overlay: "ov-sc2-reopen2", origin: fSmall.origin }, fSmall.cx);
  assert.equal(tReinit.cancelled, true);
  assert.equal(fSmall.picker.mentionSpringTimer, null);
  await Promise.all(fSmall.cx.tasks.splice(0));

  // setMentionQuery cancels active mentionSpringTimer (and stale callback becomes a no-op via token).
  const tQuery = armTimer(fSmall);
  assert.equal(tQuery.cancelled, false);
  fSmall.query(files5[0]);
  assert.equal(tQuery.cancelled, true);
  assert.equal(fSmall.picker.mentionSpringTimer, null);
  assert.equal(fSmall.picker.mentionSpringUntil, 0);
  const notifiesAfterQuery = fSmall.notifies;
  tQuery.cb(fSmall.cx);
  assert.equal(fSmall.notifies, notifiesAfterQuery, "cancelled timer callback is a no-op");

  // bodyKind !== "list" in mentionsView() cancels active mentionSpringTimer.
  const tNonList = armTimer(fSmall);
  assert.equal(tNonList.cancelled, false);
  fSmall.picker.mentionError = "forced status";
  fSmall.render();
  assert.equal(tNonList.cancelled, true);
  assert.equal(fSmall.picker.mentionSpringTimer, null);
  assert.equal(fSmall.picker.mentionSpringUntil, 0);
  fSmall.picker.mentionError = null;

  // 2d. Fractional zoom (1.1) rounding on seed (73 px) and targetHeight floor (178 px for 162) neither bypasses seed nor culls final row.
  const fZoom = await fixture(t);
  fZoom.zoom = 1.1;
  const files3 = Array.from({ length: 3 }, (_, i) => fZoom.write(join(fZoom.cwd, `z${i}.js`))); // total = 162
  fZoom.text = files3.map(p => p.split("/").pop()).join(" ");
  fZoom.picker.initMentions({ overlay: "ov-zoom", origin: fZoom.origin }, fZoom.cx);
  assert.ok(find(fZoom.render(), "mentions-loading"));
  await Promise.all(fZoom.cx.tasks.splice(0));
  const zf1 = fZoom.render();
  const zvp1 = find(zf1, "mentions-list-viewport");
  zvp1.handlers.on_size_change({ width: 440, height: 73 }, fZoom.cx); // ceil(66 * 1.1) -> 66.3636
  assert.equal(fZoom.picker.mentionListHeight, null);
  find(zvp1, "mentions-viewport-seed").handlers.on_size_change({}, fZoom.cx);
  fZoom.timers.splice(0).forEach(tm => !tm.cancelled && tm.cb(fZoom.cx));
  const zf2 = fZoom.render();
  find(zf2, "mentions-list-viewport").handlers.on_size_change({ width: 440, height: 178 }, fZoom.cx); // floor(162 * 1.1) -> 161.818
  assert.equal(fZoom.picker.mentionSpringTimer, null);
  assert.ok(find(fZoom.render(), "mention-2"), "bottom row remains visible under fractional zoom rounding");

  // 2e. alreadyConstrained expansion (250 -> 356) in a settled 176 px window retains mentionListHeight === 176 without needing a new on_size_change.
  const fExp = await fixture(t);
  const expFiles = Array.from({ length: 12 }, (_, i) =>
    fExp.write(join(fExp.cwd, i < 5 ? `keep-${i}.js` : `extra-${i}.js`)));
  await fExp.scan(expFiles.map(p => p.split("/").pop()).join(" "));
  fExp.query("keep-"); // 5 rows -> total = 250
  const expInitial = fExp.render();
  find(expInitial, "mentions-list-viewport").handlers.on_size_change({ width: 400, height: 176 }, fExp.cx);
  assert.equal(fExp.picker.mentionListHeight, 176);
  assert.equal(fExp.picker.mentionPrevTargetHeight, 250);
  fExp.query(""); // expands 250 -> 356 (total = 558) while already constrained at 176
  const expAfter = fExp.render();
  assert.equal(fExp.picker.mentionListHeight, 176, "alreadyConstrained preserves measured 176 px height");
  assert.equal(fExp.picker.mentionSpringUntil, 0);
  assert.equal(find(expAfter, "mention-4"), undefined, "alreadyConstrained keeps effective 176 px viewport");
  assert.ok(find(expAfter, "mentions-fade-bottom"));
  find(expAfter, "mentions-list").handlers.on_scroll_wheel({ delta: { y: -10000 } }, fExp.cx);
  assert.equal(fExp.picker.mentionScroll, 558 - 176);
});

test("#5 regression: dismissMention marks exiting: true, clearMentionOverlay handles { overlay }, and mid-exit echo-tabs reopen prevents stale focusMainPane", async t => {
  const key = "echo-files.mentions-overlay";

  // 1. clearMentionOverlay clears matching { overlay } objects but leaves non-matching string/object IDs intact.
  const fClear = await fixture(t);
  fClear.picker.initMentions({ overlay: "ov-clear", origin: fClear.origin }, fClear.cx);
  await Promise.all(fClear.cx.tasks.splice(0));
  fClear.store.set(key, { overlay: "ov-other", exiting: true });
  fClear.picker.clearMentionOverlay();
  assert.deepEqual(fClear.store.get(key), { overlay: "ov-other", exiting: true });
  fClear.store.set(key, { overlay: "ov-clear", exiting: true });
  fClear.picker.clearMentionOverlay();
  assert.equal(fClear.store.get(key), null);

  // 2. Normal animated dismiss marks { overlay, exiting: true }, then at 100 ms clears key, closes overlay, and calls focusMainPane().
  const fNormal = await fixture(t);
  fNormal.picker.initMentions({ overlay: "ov-normal", origin: fNormal.origin }, fNormal.cx);
  await Promise.all(fNormal.cx.tasks.splice(0));
  find(fNormal.render(), "mentioned-files-enter").handlers.on_size_change({}, fNormal.cx);
  fNormal.timers.splice(0).forEach(tm => tm.cb(fNormal.cx));
  fNormal.picker.dismissMention(fNormal.cx);
  assert.deepEqual(plain(fNormal.store.get(key)), { overlay: "ov-normal", exiting: true });
  const normalDismissTimer = fNormal.timers.find(tm => !tm.cancelled && tm.ms === 100);
  assert.ok(normalDismissTimer);
  const ranBeforeNormal = fNormal.ran.length;
  normalDismissTimer.cb(fNormal.cx);
  assert.equal(fNormal.store.get(key), null);
  assert.deepEqual(fNormal.closed, ["ov-normal"]);
  assert.deepEqual(plain(fNormal.ran.slice(ranBeforeNormal)), [["pane.focus", { pane: "p" }]]);

  // 3. echo-tabs-style mid-exit reopen when new overlay already mounted: stale 100 ms callback neither clears new key nor calls focusMainPane().
  const fReopen = await fixture(t);
  fReopen.picker.initMentions({ overlay: "ov-old", origin: fReopen.origin }, fReopen.cx);
  await Promise.all(fReopen.cx.tasks.splice(0));
  find(fReopen.render(), "mentioned-files-enter").handlers.on_size_change({}, fReopen.cx);
  fReopen.timers.splice(0).forEach(tm => tm.cb(fReopen.cx));
  fReopen.picker.dismissMention(fReopen.cx);
  assert.deepEqual(plain(fReopen.store.get(key)), { overlay: "ov-old", exiting: true });
  const staleTimer = fReopen.timers.find(tm => !tm.cancelled && tm.ms === 100);
  assert.ok(staleTimer);

  // Simulate echo-tabs open-mentioned reading { overlay, exiting: true }, closing old overlay, and opening new overlay instance.
  const state = fReopen.store.get(key);
  assert.equal(state?.exiting, true);
  fReopen.store.set(key, null);
  fReopen.closed.push(state.overlay);
  const nextPicker = fReopen.newPicker();
  nextPicker.initMentions({ overlay: "ov-new", origin: fReopen.origin }, fReopen.cx);
  await Promise.all(fReopen.cx.tasks.splice(0));
  assert.equal(fReopen.store.get(key), "ov-new");

  // Even if the old 100 ms timer fires without picker.close() cancelling it, it must not clobber ov-new or call focusMainPane().
  const ranBeforeStale = fReopen.ran.length;
  staleTimer.cb(fReopen.cx);
  assert.equal(fReopen.store.get(key), "ov-new", "stale dismiss callback must not clear newly reopened MENTIONS_OVERLAY");
  assert.equal(fReopen.ran.length, ranBeforeStale, "stale dismiss callback must not call focusMainPane() over reopened overlay");

  // 4. echo-tabs-style mid-exit reopen in flight (MENTIONS_OVERLAY cleared to null before new overlay mounts): stale callback must not call focusMainPane().
  const fInFlight = await fixture(t);
  fInFlight.picker.initMentions({ overlay: "ov-flight", origin: fInFlight.origin }, fInFlight.cx);
  await Promise.all(fInFlight.cx.tasks.splice(0));
  find(fInFlight.render(), "mentioned-files-enter").handlers.on_size_change({}, fInFlight.cx);
  fInFlight.timers.splice(0).forEach(tm => tm.cb(fInFlight.cx));
  fInFlight.picker.dismissMention(fInFlight.cx);
  assert.deepEqual(plain(fInFlight.store.get(key)), { overlay: "ov-flight", exiting: true });
  const flightTimer = fInFlight.timers.find(tm => !tm.cancelled && tm.ms === 100);
  assert.ok(flightTimer);
  fInFlight.store.set(key, null); // echo-tabs cleared MENTIONS_OVERLAY to reopen
  const ranBeforeFlight = fInFlight.ran.length;
  flightTimer.cb(fInFlight.cx);
  assert.equal(fInFlight.ran.length, ranBeforeFlight, "stale dismiss callback must not steal focus while reopen is in flight");
});

test("Mentioned Files discards an opening that a different chooser replaced", async t => {
  const f = await fixture(t);
  const key = "echo-files.mentions-overlay";
  f.store.set(key, { opening: true, cancelled: true });
  f.picker.initMentions({ overlay: "late", origin: f.origin }, f.cx);
  assert.deepEqual(f.closed, ["late"]);
  assert.equal(f.store.get(key), null);
  assert.equal(f.render(), null);
});

test("mid-exit guard: #mentions-clear click is ignored during 100 ms dismiss and works after mid-exit reopen", async t => {
  const f = await fixture(t);
  const path = f.write(join(f.cwd, "note.md"));
  await f.scan(path);
  f.query("note");
  find(f.render(), "mentioned-files-enter").handlers.on_size_change({}, f.cx);
  f.timers.shift().cb(f.cx);
  assert.equal(f.picker.mentionMotion.visible, true);

  f.picker.dismissMention(f.cx);
  assert.equal(f.picker.mentionsClosed, true);
  assert.equal(f.picker.mentionMotion.exiting, true);

  const clear = find(f.render(), "mentions-clear");
  assert.ok(clear);
  const focusBefore = f.picker.mentionInput.focusCount;
  const notifiesBefore = f.notifies;
  clear.handlers.on_click({}, f.cx);
  assert.equal(f.picker.mentionQuery, "note");
  assert.equal(f.picker.mentionInput.value(), "note");
  assert.equal(f.picker.mentionInput.focusCount, focusBefore);
  assert.equal(f.notifies, notifiesBefore);

  // Mid-exit reopen clears mentionsClosed & exiting, so Clear works again.
  f.picker.initMentions({ overlay: "ov", origin: f.origin }, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  f.query("note");
  find(f.render(), "mentions-clear").handlers.on_click({}, f.cx);
  assert.equal(f.picker.mentionQuery, "");
  assert.equal(f.picker.mentionInput.value(), "");
});

test("mid-exit & closed guard: #mentions-clear hover, #mentions-list-viewport hover, and #mentions-list wheel ignore exiting/closed and recover after reopen", async t => {
  const f = await fixture(t);
  const names = Array.from({ length: 10 }, (_, i) => `file${i}.js`);
  for (const name of names) f.write(join(f.cwd, name));
  await f.scan(names.join(" "));
  f.query("file");
  const firstFrame = f.render();
  find(firstFrame, "mentioned-files-enter").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));
  const vpInit = find(f.render(), "mentions-list-viewport");
  vpInit.handlers.on_size_change({ width: 400, height: 356 }, f.cx);
  find(vpInit, "mentions-viewport-seed")?.handlers.on_size_change?.({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));
  assert.equal(f.picker.mentionMotion.visible, true);

  const openTree = f.render();
  const clearBtn = find(openTree, "mentions-clear");
  const viewport = find(openTree, "mentions-list-viewport");
  const list = find(openTree, "mentions-list");
  assert.ok(clearBtn?.handlers.on_hover);
  assert.ok(viewport?.handlers.on_hover);
  assert.ok(list?.handlers.on_scroll_wheel);

  // Mid-exit: dismissMention sets mentionsClosed = true & mentionMotion.exiting = true
  f.picker.dismissMention(f.cx);
  assert.equal(f.picker.mentionsClosed, true);
  assert.equal(f.picker.mentionMotion.exiting, true);
  const notifiesExiting = f.notifies;
  clearBtn.handlers.on_hover(true, f.cx);
  viewport.handlers.on_hover(true, f.cx);
  list.handlers.on_scroll_wheel({ delta: { y: -20 } }, f.cx);
  assert.equal(f.picker.clearHovered, false);
  assert.equal(f.picker.mentionListHovered, false);
  assert.equal(f.picker.mentionScroll, 0);
  assert.equal(f.notifies, notifiesExiting);

  // Mid-exit reopen via initMentions recovers hover & wheel handlers
  f.picker.initMentions({ overlay: "ov-reopen", origin: f.origin }, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  f.query("file");
  const reopenedTree = f.render();
  const reopenedClear = find(reopenedTree, "mentions-clear");
  const reopenedVp = find(reopenedTree, "mentions-list-viewport");
  const reopenedList = find(reopenedTree, "mentions-list");
  reopenedClear.handlers.on_hover(true, f.cx);
  reopenedVp.handlers.on_hover(true, f.cx);
  reopenedList.handlers.on_scroll_wheel({ delta: { y: -20 } }, f.cx);
  assert.equal(f.picker.clearHovered, true);
  assert.equal(f.picker.mentionListHovered, true);
  assert.ok(f.picker.mentionScroll > 0);

  // Closed instance (isClosed = true) also blocks stale handlers even if mentionsClosed/exiting are false
  f.picker.isClosed = true;
  f.picker.mentionsClosed = false;
  f.picker.mentionMotion.exiting = false;
  const notifiesClosed = f.notifies;
  const scrollBeforeClosed = f.picker.mentionScroll;
  reopenedClear.handlers.on_hover(false, f.cx);
  reopenedVp.handlers.on_hover(false, f.cx);
  reopenedList.handlers.on_scroll_wheel({ delta: { y: -20 } }, f.cx);
  assert.equal(f.picker.clearHovered, true);
  assert.equal(f.picker.mentionListHovered, true);
  assert.equal(f.picker.mentionScroll, scrollBeforeClosed);
  assert.equal(f.notifies, notifiesClosed);
});

test("mid-exit guard: Select onKey ignores navigation, choose, dismiss, and scroll_to_item while motion.exiting is true", async () => {
  const makeEl = () => {
    const target = { elementId: undefined, childrenList: [], handlers: {}, styles: {} };
    const proxy = new Proxy(target, {
      get(t, prop) {
        if (prop in t) return t[prop];
        if (typeof prop !== "string") return undefined;
        return (...args) => {
          if (prop === "id") t.elementId = args[0];
          else if (prop === "child") t.childrenList.push(args[0]);
          else if (prop === "children") t.childrenList.push(...args[0]);
          else if (prop === "when") { if (args[0]) args[1](proxy); }
          else if (prop.startsWith("on_")) t.handlers[prop] = args.at(-1);
          else t.styles[prop] = args;
          return proxy;
        };
      },
    });
    return proxy;
  };
  const findId = (node, id) => {
    if (!node || typeof node !== "object") return undefined;
    if (node.elementId === id) return node;
    for (const child of node.childrenList ?? []) {
      const hit = findId(child, id);
      if (hit) return hit;
    }
  };
  const env = { stopped: 0, notifies: 0, timers: [] };
  const cx = {
    notify() { env.notifies++; },
    stop_propagation() { env.stopped++; },
    timer: { after(ms, cb) { const e = { ms, cb, cancelled: false }; env.timers.push(e); return { cancel() { e.cancelled = true; } }; } },
  };
  const context = vm.createContext({ window: { paint_path: () => makeEl() }, localStorage: { getItem: () => null, setItem: () => {} } });
  const hosts = {
    herdr: {
      theme: () => ({ surface: "#151515", background: "#888888", popover: "#123456", selected: "#778899", accent: "#123456", foreground: "#ffffff", dim: "#aaaaaa", muted: "#bbbbbb", border: "#333333", raised: "#222222", hover: "#444444" }),
      settings: () => ({ dark: true, zoom: 1 }), shared: () => undefined, setShared: () => {}, window: () => ({ active: true }),
      appHome() {}, readTextFile() {}, watchFolder() {}, layout() {},
    },
    "gpui-kit": { View: class {}, div: makeEl, svg: () => makeEl(), image: makeEl, PathBuilder: { fill: makeEl, stroke: makeEl }, Background: { linear_gradient: (...a) => a } },
    "gpui-base": { h_flex: makeEl, v_flex: makeEl, Popover: { new: id => makeEl().id(id) }, Scrollbar: { vertical: makeEl }, Textarea: {}, TextView: {} },
  };
  const modules = new Map(Object.entries(hosts).map(([name, exports]) => [name,
    new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context }),
  ]));
  const load = url => {
    if (!modules.has(url)) modules.set(url, new vm.SourceTextModule(readFileSync(new URL(url), "utf8"), { context, identifier: url }));
    return modules.get(url);
  };
  const uiMod = load(new URL("../views/ui.js", import.meta.url).href);
  await uiMod.link((name, from) => modules.get(name) ?? load(new URL(name, from.identifier).href));
  await uiMod.evaluate();
  const { Select } = uiMod.namespace;
  const { OverlayMotion } = load(new URL("../hig-ui.js", import.meta.url).href).namespace;

  const motion = new OverlayMotion();
  motion.visible = true;
  let moved = 0, chosen = 0, dismissed = 0, scrolled = 0;
  const pop = Select({
    id: "sel",
    label: "Open in",
    choices: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    value: "a",
    open: true,
    index: 0,
    focus: { focus() {} },
    scroll: { scroll_to_item() { scrolled++; } },
    motion,
    onOpenChange: () => {},
    onDismiss: () => { dismissed++; },
    onMove: () => { moved++; },
    onChoose: () => { chosen++; },
  });
  const menu = findId(pop.styles.content[0], "sel-menu");
  motion.dismiss(cx, () => {});
  assert.equal(motion.exiting, true);

  for (const key of ["down", "enter", "escape"]) {
    menu.handlers.on_key_down({ key }, cx);
  }
  const optB = findId(menu, "sel-option-b");
  optB.handlers.on_hover(true, cx);
  optB.handlers.on_click({}, cx);
  assert.equal(moved, 0);
  assert.equal(chosen, 0);
  assert.equal(dismissed, 0);
  assert.equal(scrolled, 0);
  assert.equal(env.stopped, 0);

  motion.cancelDismiss(cx);
  optB.handlers.on_hover(true, cx);
  assert.equal(moved, 1);
  menu.handlers.on_key_down({ key: "down" }, cx);
  assert.equal(moved, 2);
  assert.equal(scrolled, 1);
  optB.handlers.on_click({}, cx);
  assert.equal(chosen, 1);
});

test("post-close & mid-exit parity: mentionKey and mention-${i} on_hover guard isClosed || mentionsClosed || exiting", async t => {
  const f = await fixture(t);
  const path = f.write(join(f.cwd, "alpha.js"));
  await f.scan(path);
  f.write(join(f.cwd, "beta.js"));
  await f.scan("alpha.js beta.js");
  const tree = f.render();
  find(tree, "mentioned-files-enter").handlers.on_size_change({}, f.cx);
  f.timers.splice(0).forEach(tm => tm.cb(f.cx));
  const row1 = find(f.render(), "mention-1");
  const root = f.render();
  assert.ok(row1?.handlers.on_hover);
  assert.ok(root?.handlers.on_key_down);

  // Mid-exit blocks mentionKey & row hover
  f.picker.dismissMention(f.cx);
  const notifiesExiting = f.notifies;
  const idxBefore = f.picker.mentionIndex;
  row1.handlers.on_hover(true, f.cx);
  root.handlers.on_key_down({ key: "down" }, f.cx);
  assert.equal(f.picker.mentionIndex, idxBefore);
  assert.equal(f.notifies, notifiesExiting);

  // Closed via isClosed or mentionsClosed (with exiting false) also blocks mentionKey & row hover
  f.picker.mentionMotion.exiting = false;
  f.picker.mentionsClosed = false;
  f.picker.isClosed = true;
  row1.handlers.on_hover(true, f.cx);
  root.handlers.on_key_down({ key: "down" }, f.cx);
  assert.equal(f.picker.mentionIndex, idxBefore);
  assert.equal(f.notifies, notifiesExiting);

  // Reopen via initMentions restores hover & mentionKey
  f.picker.isClosed = false;
  f.picker.initMentions({ overlay: "ov-reopen", origin: f.origin }, f.cx);
  await Promise.all(f.cx.tasks.splice(0));
  const reopened = f.render();
  find(reopened, "mention-1").handlers.on_hover(true, f.cx);
  assert.equal(f.picker.mentionIndex, 1);
  reopened.handlers.on_key_down({ key: "down" }, f.cx);
  assert.equal(f.picker.mentionIndex, 0);
});

test("a terminal loading crossfade gives both layers their own header", async t => {
  for (const state of ["list", "status"]) {
    const f = await fixture(t);
    f.spaceName = "QA";
    f.text = state === "list" ? f.write(join(f.cwd, "note.txt")) : "";
    f.picker.initMentions({ origin: f.origin }, f.cx);
    assert.ok(find(f.render(), "mentions-loading"));
    await Promise.all(f.cx.tasks.splice(0));
    const frame = f.render();
    const outgoing = find(frame, "mentions-body-previous");
    assert.ok(find(outgoing, "mentions-loading"));
    assert.ok(find(outgoing, "mentions-header"));
    assert.ok(find(frame, state === "list" ? "mention-0" : "mentions-status"));
  }
});

test("mentioned-files popover paints an opaque backing and dismisses on click-out", async t => {
  const f = await fixture(t);
  f.spaceName = "QA";
  f.picker.initMentions({ overlay: "ov", origin: f.origin }, f.cx);
  await Promise.all(f.cx.tasks.splice(0));

  for (const dark of [true, false]) {
    f.dark = dark;
    const card = find(f.render(), "mentioned-files-card");
    assert.deepEqual(card.styles.bg, ["#123456"]);
    assert.ok(find(card, "hig-inner-bevel"));
  }
  f.store.set("echo.reduce-transparency", true);
  const solid = find(f.render(), "mentioned-files-card");
  assert.deepEqual(solid.styles.bg, ["#123456"]);
  assert.ok(!find(solid, "hig-inner-bevel"));
  f.store.delete("echo.reduce-transparency");
  f.dark = true;

  const shell = f.render();
  const card = find(shell, "mentioned-files-card");
  assert.equal(shell.handlers.on_mouse_down_out, undefined);
  assert.equal(typeof card.handlers.on_mouse_down_out, "function");
  card.handlers.on_mouse_down_out({}, f.cx);
  assert.equal(f.picker.mentionsClosed, true);
  assert.equal(f.picker.mentionMotion.exiting, true);
});

test("the Mentioned Files card fits 870 × 560 at 130% zoom even with a full list", async t => {
  const f = await fixture(t);
  f.spaceName = "QA";
  f.viewport = { width: 870, height: 560 };
  f.zoom = 1.3;
  await f.scan(Array.from({ length: 14 }, (_, i) => f.write(join(f.cwd, `file-${i}.md`))).join("\n"));
  assert.equal(f.picker.mentionRows.length, 14);
  const shell = f.render(), card = find(shell, "mentioned-files-card");
  const list = find(card, "mentions-list-viewport"), search = find(card, "mentions-search-bar");
  const chrome = card.styles.pt[0] + card.styles.pb[0] + card.styles.gap[0] + search.styles.h[0];
  const pad = shell.styles.p[0];
  assert.ok(pad > 0 && pad <= 24);
  assert.deepEqual(card.styles.shadow_xl, []);
  assert.ok(list.styles.h[0] >= 96 && list.styles.h[0] < 356);
  assert.ok(chrome + list.styles.h[0] + 2 * pad + shell.styles.top[0] <= 0.8 * (f.viewport.height / f.zoom));
});
