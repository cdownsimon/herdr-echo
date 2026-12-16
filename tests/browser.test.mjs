import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chromeInsets, dockState, paneRadius } from "../mods/echo-browser/dock.js";
import { createHostEnv, evalStyleCallbacks, fail, find, findAll, findLayoutNode, flushMicrotasks, loadLayoutJson, loadThemeJson, ok, plain, strings } from "./e2e/harness.mjs";

const BROWSER = "echo-browser";
const SIZE = BROWSER + ".tab-size", MEASURED = BROWSER + ".pane-bounds", WIDTH = BROWSER + ".inspector-width";
const mountPages = env => env.mount(BROWSER, {}, { entry: "inspector.js", exportName: "PagesView" });

test("the inspector lists pages and never gets a page slot of its own", () => {
  const root = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  const inspector = root.children.find(n => n.id === "shell").children.find(n => n.id === "work")
    .children.find(n => n.id === "work-body").children.find(n => n.id === "inspector");
  const stack = inspector.children.find(n => n.id === "inspector-body");
  const browser = stack.children.find(n => n.id === "browser");
  assert.deepEqual(browser.content, { mod: "echo-browser", props: {
    role: "inspector", inspectorTitle: "Browser", inspectorIcon: "mods/echo-icons/ui/globe.svg" } });
  assert.deepEqual(root.link_handlers, ["echo-files", "echo-browser"]);
  const host = { x: -1000, y: 20, width: 1100, height: 800 };
  stack.active = "browser";
  inspector.hidden = false;
  assert.equal(dockState(root, host, { width: 400, height: 650 }, 1.5), null);
});

test("Browser Pages keeps adjacent hit areas with a 2 pt gap between 24 pt pills", async () => {
  const env = createHostEnv({ sharedInit: {
    "echo-browser.pages": { spaces: { "space-1": { active: "a", pages: [{ id: "a" }, { id: "b" }] } } },
  } });
  const inspector = await mountPages(env);
  const tree = inspector.render();
  const content = find(tree, "browser-list-content");
  const rows = find(tree, "browser-pages-disclosure-content");
  const header = content.childrenList[0], toggle = find(header, "browser-pages-toggle");
  assert.deepEqual(header.styles.h, [26]);
  assert.deepEqual(toggle.styles.rounded, [toggle.styles.h[0] / 2]);
  assert.deepEqual(rows.styles.px, [12]);
  assert.equal(rows.styles.gap, undefined);
  assert.deepEqual(rows.childrenList.map(row => row.elementId), ["browser-row-a", "browser-row-b"]);
  for (const row of rows.childrenList) {
    const [fill] = row.childrenList;
    assert.deepEqual([row.styles.h, row.styles.py, fill.styles.top, fill.styles.bottom], [[26], [1], [1], [1]]);
    assert.ok(row.handlers.on_hover);
    assert.ok(row.handlers.on_click);
  }
});

test("Browser Pages fades on collapse, springs open, and snaps when switching spaces", async () => {
  const env = createHostEnv({ spaces: [{ id: "space-1", active: true }, { id: "space-2", active: false }], sharedInit: {
    [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }, { id: "b" }] },
      "space-2": { active: "c", pages: [{ id: "c" }] } } },
  } });
  const inspector = await mountPages(env);
  const disclosure = tree => find(tree, "browser-pages-disclosure");
  const body = tree => find(tree, "browser-pages-disclosure-content");
  const toggle = () => find(inspector.render(), "browser-pages-toggle").handlers.on_click({}, inspector.cx);
  const initial = inspector.render();
  assert.deepEqual(disclosure(initial).styles.h, [52]);
  assert.deepEqual(body(initial).styles.opacity, [1]);

  toggle();
  const closing = await inspector.pumpLayout();
  assert.deepEqual(disclosure(closing).styles.h, [0]);
  assert.ok(disclosure(closing).transitions.height.duration > 0);
  assert.deepEqual(body(closing).styles.opacity, [0]);
  assert.ok(body(closing).transitions.opacity.duration > 0);
  assert.ok(find(closing, "browser-row-a"));
  await env.advanceTimers(disclosure(closing).transitions.height.duration);
  assert.equal(body(inspector.render()), null);

  toggle();
  const seed = inspector.render();
  assert.deepEqual(disclosure(seed).styles.h, [0]);
  assert.deepEqual(body(seed).styles.opacity, [0]);
  const opening = await inspector.pumpLayout();
  assert.deepEqual(disclosure(opening).styles.h, [52]);
  assert.ok(disclosure(opening).springs.height.response > 0);
  assert.deepEqual(body(opening).styles.opacity, [1]);
  assert.ok(body(opening).transitions.opacity.delay > 0);

  env.spaces[0].active = false;
  env.spaces[1].active = true;
  const switched = inspector.render();
  assert.deepEqual(disclosure(switched).styles.h, [26]);
  assert.equal(disclosure(switched).springs.height.response, 0);
  assert.ok(find(switched, "browser-row-c"));

  toggle();
  await inspector.pumpLayout();
  const [exitTimer] = env.activeTimers();
  const [scroll] = inspector.scrollHandles;
  assert.ok(exitTimer);
  assert.equal(scroll.released, false);
  inspector.close();
  assert.equal(exitTimer.cancelled, true);
  assert.equal(scroll.released, true);
});

test("Browser row close uses the smoked well and theme colors for solid modes", async () => {
  for (const [themeName, solid, hoverFill, hoverBorder, activeFill, activeBorder, ink] of [
    ["echo-dark", false, "#00000052", "#ffffff26", "#0000006e", "#ffffff36", "#f5f5f7"],
    ["echo-light", false, "#0000001a", "#00000014", "#00000028", "#00000022", "#1d1d1f"],
    ["echo-contrast-dark", false],
    ["echo-light", true],
  ]) {
    const env = createHostEnv({ themeName, sharedInit: {
      [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }, { id: "b" }] } } },
      "echo.reduce-transparency": solid,
    } });
    const inspector = await mountPages(env);
    const button = () => find(inspector.render(), "browser-close-a");
    const { selected, border, foreground, dim } = env.colors;
    assert.equal(button(), null);
    find(inspector.render(), "browser-row-a").handlers.on_hover(true, inspector.cx);
    const resting = button();
    const [icon] = resting.childrenList;
    assert.deepEqual(resting.styles.size, [20]);
    assert.deepEqual(resting.styles.rounded, [10]);
    assert.deepEqual(resting.styles.border_color, ["#00000000"]);
    assert.deepEqual(resting.styles.accessibility_label, ["Close Page"]);
    assert.equal(icon.icon, "mods/echo-pane/close.svg");
    assert.deepEqual(icon.styles.size, [11]);
    assert.deepEqual(icon.styles.text_color, [dim]);
    const hover = evalStyleCallbacks(resting, "hover");
    assert.deepEqual(hover.styles.bg, [hoverFill ?? selected]);
    assert.deepEqual(hover.styles.border_color, [hoverBorder ?? border]);
    const active = evalStyleCallbacks(resting, "active");
    assert.deepEqual(active.styles.bg, [activeFill ?? selected]);
    assert.deepEqual(active.styles.border_color, [activeBorder ?? border]);

    resting.handlers.on_hover(true, inspector.cx);
    const hovered = button();
    assert.deepEqual(hovered.styles.bg, [hoverFill ?? selected]);
    assert.deepEqual(hovered.styles.border_color, [hoverBorder ?? border]);
    assert.deepEqual(hovered.childrenList[0].styles.text_color, [ink ?? foreground]);
    hovered.handlers.on_hover(false, inspector.cx);
    assert.equal(button().styles.bg, undefined);
    resting.handlers.on_mouse_down({}, inspector.cx);
    resting.handlers.on_click({}, inspector.cx);
    assert.equal(inspector.cx.stopped, 2);
    assert.deepEqual(plain(env.store.get(PAGES).spaces["space-1"]), { active: "b", pages: [{ id: "b" }] });
    assert.equal(button(), null);
  }
});

test("the remote Browser callout tints its fill and border with the theme's blocked color", async () => {
  for (const [theme, dark, fillAlpha, borderAlpha] of [
    ["echo-ember", true, "18", "3c"], ["echo-plum", true, "18", "3c"], ["echo-mist", false, "14", "36"],
  ]) {
    const { colors } = loadThemeJson(theme);
    const env = createHostEnv({ colors, settings: { dark, theme },
      spaces: [{ id: "server/space", active: true, name: "Remote", machine: "server" }] });
    const inspector = await mountPages(env);
    const root = find(inspector.render(), "echo-browser");
    const note = root.childrenList[1];
    assert.match(strings(note), /localhost here means this Mac, not server\./);
    assert.deepEqual(note.styles.bg, [colors.blocked + fillAlpha]);
    assert.deepEqual(note.styles.border_color, [colors.blocked + borderAlpha]);
  }
});

test("chrome insets follow visible layout nodes and a measured inspector width is already in window pixels", () => {
  for (const zoom of [1, 1.25, 1.5]) {
    const root = loadLayoutJson();
    const sidebar = findLayoutNode(root, "sidebar"), inspector = findLayoutNode(root, "inspector");
    const insets = width => chromeInsets(root, zoom, width);
    const top = 78 * zoom;
    assert.deepEqual(insets(373), { top, left: 248 * zoom, right: 0, inspectorHeader: 0 });
    inspector.hidden = false;
    assert.deepEqual(insets(), { top, left: 248 * zoom, right: 356 * zoom, inspectorHeader: 40 * zoom });
    sidebar.hidden = true;
    findLayoutNode(root, "inspector-tabs").size.px = 46;
    assert.deepEqual(insets(373), { top, left: 0, right: 373 + 4 * zoom, inspectorHeader: 46 * zoom });
    inspector.children = [];
    sidebar.hidden = false;
    sidebar.size.px = 0;
    findLayoutNode(root, "toolbar").hidden = true;
    findLayoutNode(root, "tabs").hidden = true;
    assert.deepEqual(insets(), { top: 4 * zoom, left: 0, right: 356 * zoom, inspectorHeader: 40 * zoom });
    assert.ok(Object.values(insets(Infinity)).every(n => Number.isFinite(n) && n >= 0));
  }
  assert.deepEqual(chromeInsets({}, 1), { top: 0, left: 0, right: 0, inspectorHeader: 0 });
});

test("the workspace tab leaves the pane border and inspector outside the page at each zoom", () => {
  const root = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  const work = root.children.find(n => n.id === "shell").children.find(n => n.id === "work");
  const inspector = work.children.find(n => n.id === "work-body").children.find(n => n.id === "inspector");
  const size = { width: 500, height: 400 }, host = { x: 150, y: -10, width: 1400, height: 800 };
  for (const zoom of [1, 1.25, 1.5]) {
    inspector.hidden = true;
    const alone = dockState(root, host, size, zoom, "tab-a");
    assert.equal(alone.tab, "tab-a");
    assert.equal(alone.right, 11.5 * zoom);
    assert.equal(alone.height, size.height - 12 * zoom);
    assert.equal(alone.radius, 6 * zoom);
    inspector.hidden = false;
    const besideFiles = dockState(root, host, size, zoom, "tab-a", 373);
    assert.equal(besideFiles.right, alone.right + 373 + 4 * zoom);
    assert.equal(besideFiles.bottom, alone.bottom);
  }
});

import { addPage, adoptOpened, closePage, ensureActive, isLocal, keptSpaces, mergeReport, openUrl, opensHere, pageFields, pageRows,
  FOCUS, OPEN_REQUEST, PAGES, POINTER_ENTER, REPORT, linkScope, localOpenRequest, samePage, selectPage, standinInfo } from "../mods/echo-browser/pages.js";

test("a Files request targets a local space and reuses a file page after URL encoding changes", () => {
  const url = "file:///repo/a%20%23%2B.html";
  const spaces = [
    { id: "here", machine: null, active: true, tabs: [] },
    { id: "files", machine: null, active: false, tabs: [] },
    { id: "remote/space", machine: "remote", active: false, tabs: [] },
  ];
  for (const request of [
    { space: "files", url },
    { space: "remote/space", url, seq: 1 },
    ...["https://example.com", "file:relative", "file://server/repo/a.html", "file:////server/a.html",
      "file:///repo/%ZZ.html", "file:///repo/%00.html", "file:///repo/a b.html"].map(url => ({ space: "files", url, seq: 1 })),
  ]) {
    assert.equal(localOpenRequest(request, spaces), null);
  }
  const request = { space: "files", url, seq: 3 };
  const target = localOpenRequest(request, spaces);
  assert.equal(target, spaces[1]);
  const pages = [{ id: "web", url: "https://example.com/" }, { id: "file", url: "file:///repo/a%20%23+.html" }];
  const store = { spaces: { files: { active: "web", pages } } };
  assert.deepEqual(openUrl(store, target.id, request.url).spaces.files, { active: "file", pages });
  for (const suffix of ["?mode=compact", "#details", "?mode=compact#details"]) {
    const variant = request.url + suffix;
    assert.equal(samePage(variant, request.url), false);
    assert.equal(openUrl(store, target.id, variant, () => "new").spaces.files.active, "new");
  }
  assert.equal(samePage("file:///repo/a%23b.html", "file:///repo/a#b.html"), false);
});

test("pages stay live for spaces with a Browser tab and for the space showing a page", () => {
  const spaces = [{ id: "web", tabs: [{ id: "t1" }, { id: "t2" }] }, { id: "docs", tabs: [{ id: "t3" }] }, { id: "api", tabs: [{ id: "t4" }] }];
  const panes = [{ tab: "t2", mod: "echo-browser" }, { tab: "t3", mod: null }, { tab: "t9", mod: "echo-browser" }];
  assert.deepEqual([...keptSpaces(spaces, panes, "echo-browser", null)], ["web"]);
  assert.deepEqual([...keptSpaces(spaces, panes, "echo-browser", "api")].sort(), ["api", "web"]);
});

test("a first visit creates a blank page, but closing the last page sticks until an explicit open", () => {
  const store = { spaces: { web: { active: "p2", pages: [{ id: "p1" }, { id: "p2", url: "http://localhost:5173/" }] } } };
  assert.equal(ensureActive(store, "web"), store);
  const lost = { spaces: { web: { active: "gone", pages: [{ id: "p1" }] } } };
  assert.deepEqual(ensureActive(lost, "web").spaces.web, { active: "p1", pages: [{ id: "p1" }] });
  const fresh = ensureActive(store, "docs", () => "p9");
  assert.deepEqual(fresh.spaces.docs, { active: "p9", pages: [{ id: "p9" }] });
  assert.equal(fresh.spaces.web, store.spaces.web);
  const closed = closePage(fresh, "docs", "p9");
  assert.equal(ensureActive(closed, "docs"), closed);
  assert.equal(openUrl(closed, "docs", "http://localhost/", () => "link").spaces.docs.active, "link");
  assert.equal(addPage(closed, "docs", () => "new").spaces.docs.active, "new");
  assert.deepEqual(ensureActive(null, "web", () => "p1"), { spaces: { web: { active: "p1", pages: [{ id: "p1" }] } } });
});

test("closing the last page hides the native slot and keeps the tab usable across controller ticks", async () => {
  const mod = "echo-browser";
  const env = createHostEnv({ window: { visible: true }, panes: [{ pane: "p", tab: "tab-1", mod }],
    exec: async bin => bin === "/usr/bin/mktemp" ? ok("/tmp/browser-test\n") : ok() });
  const inspector = await mountPages(env);
  const tab = await env.mount(mod);
  const ctrl = await env.mount(mod, { controller: true });
  const slot = () => JSON.parse(env.texts["/tmp/browser-test/slot.json"]);
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  await env.advanceTimers(400);
  const id = slot().active;
  assert.ok(id && slot().slot);
  env.store.set(mod + ".has-keyboard", true);
  find(inspector.render(), "browser-row-" + id).handlers.on_hover(true, inspector.cx);
  find(inspector.render(), "browser-close-" + id).handlers.on_click({}, inspector.cx);
  const closing = inspector.render();
  const row = find(closing, "browser-row-" + id);
  assert.equal(row.handlers.on_click, undefined);
  assert.equal(row.transitions.opacity.duration, 120);
  assert.deepEqual(row.styles.opacity, [0]);
  assert.deepEqual(find(closing, "browser-empty").styles.opacity, [0]);
  const body = find(closing, "echo-browser").childrenList[1];
  const [list, incoming] = body.childrenList;
  assert.deepEqual(body.styles.flex_1, []);
  assert.deepEqual(body.styles.relative, []);
  assert.deepEqual(list.styles.absolute, []);
  assert.deepEqual(list.styles.inset_0, []);
  assert.equal(incoming, find(closing, "browser-empty"));
  assert.deepEqual(incoming.styles.flex_1, []);
  assert.match(strings(find(closing, "browser-pages-toggle")), /Pages\s*0/);
  await env.advanceTimers(120);
  const empty = inspector.render();
  assert.equal(find(empty, "browser-row-" + id), null);
  assert.equal(find(empty, "browser-list"), null);
  assert.equal(find(empty, "browser-pages-toggle"), null);
  assert.deepEqual(find(empty, "browser-empty").styles.opacity, [1]);
  assert.equal(find(empty, "browser-empty").transitions.opacity.duration, 160);
  await env.advanceTimers(800);
  assert.deepEqual([slot().slot, slot().active, slot().pages], [null, null, []]);
  assert.equal(env.store.get(mod + ".has-keyboard"), null);
  find(tab.render(), "browser-empty-new").handlers.on_click({}, tab.cx);
  await env.advanceTimers(200);
  assert.ok(slot().slot && slot().active && slot().active !== id);
  assert.equal(slot().pages.length, 1);
  assert.equal(find(tab.render(), "browser-empty"), null);
  inspector.close();
  tab.close();
  await ctrl.close();
});

test("inspector-only close with reduced motion stays empty when the Browser tab is later shown", async () => {
  const mod = "echo-browser";
  const env = createHostEnv({ window: { visible: true }, sharedInit: {
    "echo.system": { reduceMotion: true },
    [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }] } } },
  } });
  const inspector = await mountPages(env);
  const ctrl = await env.mount(mod, { controller: true });
  find(inspector.render(), "browser-row-a").handlers.on_hover(true, inspector.cx);
  find(inspector.render(), "browser-close-a").handlers.on_click({}, inspector.cx);
  const empty = inspector.render();
  assert.equal(find(empty, "browser-row-a"), null);
  assert.equal(find(empty, "browser-empty").transitions.opacity.duration, 0);
  await env.advanceTimers(400);
  assert.equal(env.store.get(PAGES).spaces["space-1"].pages.length, 0);
  env.panes = [{ pane: "p", tab: "tab-1", mod }];
  const tab = await env.mount(mod);
  tab.render().handlers.on_size_change({ width: 710, height: 600 }, tab.cx);
  ctrl.render();
  await env.advanceTimers(600);
  assert.equal(env.store.get(PAGES).spaces["space-1"].pages.length, 0);
  assert.equal(ctrl.view.dir, undefined);
  find(inspector.render(), "browser-empty-new").handlers.on_click({}, inspector.cx);
  assert.equal(env.store.get(PAGES).spaces["space-1"].pages.length, 1);
  tab.close();
  inspector.close();
  ctrl.close();
});

test("slot.json lists every kept space's pages and only the shown space's selection", () => {
  const store = { spaces: {
    web: { active: "p2", pages: [{ id: "p1", url: "http://localhost:6006/", title: "Storybook" }, { id: "p2" }] },
    docs: { active: "p3", pages: [{ id: "p3", url: "http://localhost:4000/" }] },
    api: { active: "p4", pages: [{ id: "p4", url: "http://localhost:8080/" }] } } };
  assert.deepEqual(pageFields(store, new Set(["web", "docs"]), "docs"), {
    pages: [{ id: "p1", url: "http://localhost:6006/" }, { id: "p2" }, { id: "p3", url: "http://localhost:4000/" }], active: "p3" });
  assert.deepEqual(pageFields(store, new Set(["web"]), null), { pages: [{ id: "p1", url: "http://localhost:6006/" }, { id: "p2" }], active: null });
  assert.deepEqual(pageFields(null, new Set(["web"]), "web"), { pages: [], active: null });
});

test("the helper's report moves URLs and titles into the store and leaves it alone when nothing changed", () => {
  const store = { spaces: { web: { active: "p1", pages: [{ id: "p1" }, { id: "p2", url: "http://localhost:6006/", title: "Storybook" }] } } };
  const report = { ack: 4, pages: {
    p1: { url: "http://localhost:5173/pricing", title: "Pricing · Acme", loading: false, live: true, icon: "cache/p1.png" },
    p2: { url: "http://localhost:6006/", title: "", loading: true, live: true } } };
  const next = mergeReport(store, report);
  assert.deepEqual(next.spaces.web.pages, [
    { id: "p1", url: "http://localhost:5173/pricing", title: "Pricing · Acme", icon: "cache/p1.png" },
    { id: "p2", url: "http://localhost:6006/", title: "Storybook" }]);
  assert.equal(next.spaces.web.active, "p1");
  assert.equal(mergeReport(next, report), next);
  assert.equal(mergeReport(store, { ack: 1, pages: {} }), store);
  assert.equal(mergeReport(null, report), null);
});

test("the inspector's actions select, add and close pages in the shown space", () => {
  const store = { spaces: { web: { active: "p1", pages: [{ id: "p1" }, { id: "p2" }, { id: "p3" }] }, docs: { active: "p9", pages: [{ id: "p9" }] } } };
  assert.equal(selectPage(store, "web", "p2").spaces.web.active, "p2");
  assert.equal(selectPage(store, "web", "gone"), store);
  assert.deepEqual(addPage(store, "web", () => "p4").spaces.web, { active: "p4", pages: [{ id: "p4" }, { id: "p1" }, { id: "p2" }, { id: "p3" }] });
  assert.deepEqual(addPage(null, "api", () => "p5"), { spaces: { api: { active: "p5", pages: [{ id: "p5" }] } } });
  const second = { spaces: { web: { ...store.spaces.web, active: "p2" } } };
  assert.equal(closePage(second, "web", "p2").spaces.web.active, "p3", "closing the selected page selects the next one");
  assert.equal(closePage(closePage(second, "web", "p3"), "web", "p2").spaces.web.active, "p1", "else the one before");
  assert.equal(closePage(store, "web", "p3").spaces.web.active, "p1", "closing another page keeps the selection");
  assert.deepEqual(closePage({ spaces: { api: { active: "p5", pages: [{ id: "p5" }] } } }, "api", "p5").spaces.api, { active: null, pages: [] });
  assert.equal(closePage(store, "web", "gone"), store);
  assert.equal(store.spaces.docs, addPage(store, "web", () => "p4").spaces.docs, "other spaces are untouched");
});

test("⌘-clicked local addresses open here, reusing a page with the same URL", () => {
  assert.equal(isLocal("http://localhost:5173/"), true);
  assert.equal(isLocal("http://app.localhost:3000/x"), true);
  assert.equal(isLocal("http://127.0.0.1:8000"), true);
  assert.equal(isLocal("http://[::1]:9000/"), true);
  assert.equal(isLocal("https://localhost.example.com/"), false);
  assert.equal(isLocal("https://github.com/acme"), false);
  assert.equal(opensHere("http://localhost:5173/", "local"), true);
  assert.equal(opensHere("https://github.com/acme", "local"), false);
  assert.equal(opensHere("https://github.com/acme", "all"), true);
  assert.equal(opensHere("http://localhost:5173/", "off"), false);
  assert.equal(opensHere("vscode://file/x", "all"), false);
  assert.equal(samePage("http://localhost:5173/", "http://localhost:5173"), true);
  assert.equal(samePage("http://localhost:5173/docs#install", "http://localhost:5173/docs/"), true);
  assert.equal(samePage("http://localhost:5173/a", "http://localhost:5173/b"), false);
  assert.equal(samePage("not a url", "not a url"), false);
  const store = { spaces: { web: { active: "p2", pages: [{ id: "p1", url: "http://localhost:5173/" }, { id: "p2" }] } } };
  assert.deepEqual(openUrl(store, "web", "http://localhost:5173").spaces.web, { active: "p1", pages: store.spaces.web.pages });
  assert.deepEqual(openUrl(store, "web", "http://localhost:6006/", () => "p3").spaces.web.pages[0], { id: "p3", url: "http://localhost:6006/" });
  assert.equal(openUrl(store, "web", "http://localhost:6006/", () => "p3").spaces.web.active, "p3");
});

test("the link scope comes from mod.json settings and falls back to local", async () => {
  const read = text => async () => text;
  assert.equal(await linkScope(read('{"settings":{"links":"all"}}'), "/home"), "all");
  assert.equal(await linkScope(read('{"settings":{"links":"off"}}'), "/home"), "off");
  assert.equal(await linkScope(read('{"settings":{"links":"everything"}}'), "/home"), "local");
  assert.equal(await linkScope(read(null), "/home"), "local");
  assert.equal(await linkScope(read("not json"), "/home"), "local");
  const shipped = JSON.parse(readFileSync(new URL("../mods/echo-browser/mod.json", import.meta.url)));
  assert.deepEqual(shipped.link_handlers, [{ kind: "url", pattern: "(?i)^https?://" }]);
  assert.equal(shipped.settings.links, "local");
});

test("links that ask for a new window become pages beside their opener, once each", () => {
  const store = { spaces: { web: { active: "p1", pages: [{ id: "p1" }, { id: "p2" }] }, docs: { active: "p9", pages: [{ id: "p9" }] } } };
  const report = { opened: [{ n: 1, url: "https://vitejs.dev/", opener: "p1" }, { n: 2, url: "https://astro.build/", opener: "p9" },
    { n: 3, url: "https://x.dev/", opener: "gone" }] };
  let id = 0;
  const { store: next, taken } = adoptOpened(store, report, 0, () => `n${++id}`);
  assert.equal(taken, 3);
  assert.deepEqual(next.spaces.web, { active: "n1", pages: [{ id: "p1" }, { id: "n1", url: "https://vitejs.dev/" }, { id: "p2" }] });
  assert.deepEqual(next.spaces.docs, { active: "n2", pages: [{ id: "p9" }, { id: "n2", url: "https://astro.build/" }] });
  assert.equal(adoptOpened(next, report, 3).store, next, "a request is taken once");
});

test("rows show a title, the host when it adds something, and what the helper says the page is doing", () => {
  const store = { spaces: { web: { active: "p1", pages: [
    { id: "p1", url: "http://localhost:5173/pricing", title: "Pricing · Acme" }, { id: "p2", url: "http://localhost:6006/" }, { id: "p3" }] } } };
  const report = { pages: { p1: { url: "http://localhost:5173/pricing", title: "Pricing · Acme", loading: false, live: true, icon: "cache/i.png" },
    p2: { url: "http://localhost:6006/", title: "", loading: true, live: true } } };
  assert.deepEqual(pageRows(store, report, "web"), [
    { id: "p1", title: "Pricing · Acme", host: "localhost:5173", icon: "cache/i.png", loading: false, live: true, selected: true },
    { id: "p2", title: "localhost:6006", host: "", icon: null, loading: true, live: true, selected: false },
    { id: "p3", title: "New Page", host: "", icon: null, loading: false, live: false, selected: false }]);
  assert.deepEqual(pageRows(store, null, "docs"), []);
  const asleep = { spaces: { web: { active: "p1", pages: [{ id: "p1", url: "http://localhost:5173/", title: "Vite", icon: "cache/v.png" }] } } };
  assert.deepEqual(pageRows(asleep, { pages: {} }, "web")[0], { id: "p1", title: "Vite", host: "localhost:5173", icon: "cache/v.png",
    loading: false, live: false, selected: true }, "an asleep page keeps its title and icon from the store");
});

test("file rows use a decoded filename and folder, full path tooltip, and globe", async () => {
  const url = "file:///repo/some%20folder/report%20%23.htm";
  const path = "/repo/some folder/report #.htm";
  const fileFolder = "file:///repo/";
  const store = { spaces: { "space-1": { active: "p1", pages: [{ id: "p1", url, title: "Old title", icon: "stale.png" }] } } };
  const report = { pages: { p1: { url, title: "", live: true, fileFolder } } };
  const merged = mergeReport(store, report);
  assert.deepEqual(pageFields(merged, new Set(["space-1"]), "space-1").pages, [{ id: "p1", url, fileFolder }]);
  assert.deepEqual(pageRows(merged, null, "space-1")[0], {
    id: "p1", title: "report #.htm", folder: "some folder", path, icon: null, loading: false, live: false, selected: true,
  });
  report.pages.p1.title = "Fixture title";
  const env = createHostEnv({ sharedInit: { [PAGES]: merged, "echo-browser.report": report } });
  const inspector = await mountPages(env);
  const row = find(inspector.render(), "browser-row-p1");
  assert.deepEqual(row.styles.tooltip, [path]);
  assert.deepEqual(row.styles.accessibility_label, ["Fixture title"]);
});

import { geometryKeys, leadingCorner, measuredState, paneOrder, splitState, toastHoles } from "../mods/echo-browser/dock.js";
import { pruneSpaces } from "../mods/echo-browser/pages.js";

test("a split Browser pane draws where the pointer last measured it, until its tab or size changes", () => {
  const root = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  const host = { x: 100, y: 60, width: 1280, height: 821 };
  const panes = [{ pane: "p1" }, { pane: "p2", zoomed: false }];
  const order = paneOrder(panes);
  assert.equal(order, "p1,p2");
  assert.equal(paneOrder([{ pane: "p1", zoomed: true }]), "p1*");
  const measured = { pane: "p2", x: 590, y: 128, width: 320, height: 684, window: { width: 1280, height: 821 }, order };
  const size = { pane: "p2", width: 320, height: 684 };
  const at = (overrides = {}) => measuredState(root, "measured" in overrides ? overrides.measured : measured,
    { pane: "p2", size, host, zoom: 1, order, tab: "t1", ...overrides });
  assert.deepEqual(at(), { host, width: 308, height: 672, right: 1280 - 910 + 6, bottom: 821 - 812 + 6, radius: 6, tab: "t1" });
  assert.equal(at({ size: { pane: "p2", width: 400, height: 684 } }), null, "a resized pane waits for a new measurement");
  assert.equal(at({ order: "p2,p1" }), null, "a moved pane waits too");
  assert.equal(at({ host: { ...host, width: 1400 } }), null, "and so does a resized window");
  assert.equal(at({ pane: "p1" }), null, "the measurement belongs to its pane");
  assert.equal(at({ measured: null }), null);
  assert.equal(at({ measured: { ...measured, width: 100 }, size: { pane: "p2", width: 100, height: 684 } }), null, "too narrow for a page");
});

test("split edge panes use the known tab corners until a fresh measurement arrives", () => {
  const root = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  const host = { x: 100, y: 60, width: 1280, height: 821 };
  const order = "left,middle,right", tab = "t1", zoom = 1;
  const context = { host, zoom, order, fullscreen: false, inspectorWidth: null };
  const keys = geometryKeys(root, context);
  const lone = dockState(root, host, { width: 1021, height: 708 }, zoom, tab);
  const corner = leadingCorner(lone, zoom, keys.cornerKey, root);
  const size = { width: 320, height: 400 };
  const view = { ...context, ...keys, pane: "left", tab, size };
  const first = splitState(root, { ...view, first: true }, null, corner);
  const last = splitState(root, { ...view, last: true }, null, corner);
  assert.deepEqual(corner, { key: keys.cornerKey, x: 5.5, y: 107.5 });
  assert.deepEqual(leadingCorner(first, zoom, keys.cornerKey, root), corner);
  assert.deepEqual(last, dockState(root, host, size, zoom, tab));
  assert.equal(splitState(root, view, null, corner), null);
  assert.equal(splitState(root, { ...view, first: true }, null, null), null);

  const measured = { ...size, pane: "left", x: 270, y: 135, window: host, order, key: keys.key };
  for (const position of [{ first: true }, {}, { last: true }]) {
    assert.deepEqual(leadingCorner(splitState(root, { ...view, ...position }, measured, corner), zoom, keys.cornerKey, root),
      { key: keys.cornerKey, x: 22, y: 135 });
  }
  assert.deepEqual(splitState(root, { ...view, first: true }, { ...measured, key: "old" }, corner), first);
});

test("the saved top-left corner follows the sidebar and invalidates on other origin changes", () => {
  const root = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  const host = { x: 100, y: 60, width: 1280, height: 821 };
  const context = { host, zoom: 1, fullscreen: false, order: "p1,p2", inspectorWidth: 352 };
  const keys = geometryKeys(root, context);
  const corner = { key: keys.cornerKey, x: 12, y: 129.5 };
  const view = { ...context, ...keys, pane: "p1", tab: "t1", first: true, size: { width: 320, height: 400 } };
  const shell = root.children.find(n => n.id === "shell");
  const sidebar = shell.children.find(n => n.id === "sidebar");
  const inspector = shell.children.find(n => n.id === "work").children.find(n => n.id === "work-body")
    .children.find(n => n.id === "inspector");

  inspector.hidden = false;
  const showInspector = geometryKeys(root, context);
  assert.equal(showInspector.cornerKey, keys.cornerKey);
  assert.notEqual(showInspector.key, keys.key);
  assert.deepEqual(geometryKeys(root, { ...context, host: { ...host, width: 1300 } }).cornerKey, keys.cornerKey);

  for (const next of [{ ...context, zoom: 1.5 }, { ...context, fullscreen: true }]) {
    assert.equal(splitState(root, { ...view, ...next, ...geometryKeys(root, next) }, null, corner), null);
  }
  const leading = () => splitState(root, { ...view, ...geometryKeys(root, context) }, null, corner);
  const before = leading();
  assert.equal(before.right, host.width - 260 - view.size.width + 6);
  sidebar.size.px += 20;
  assert.deepEqual(leading(), { ...before, right: before.right - 20 });
  sidebar.size.px -= 20;
  sidebar.hidden = true;
  assert.deepEqual(leading(), { ...before, right: before.right + 248 });
  sidebar.hidden = false;
  root.padding += 2;
  assert.equal(splitState(root, { ...view, ...geometryKeys(root, context) }, null, corner), null);
});

test("a full Browser pane stays pinned when either side of the inspector divider reports first", async t => {
  const { env, slot, resize, flush } = await mountedBrowser(t, { inspectorOpen: true, sharedInit: { [WIDTH]: 352 } });
  const inspector = findLayoutNode(env.layout, "inspector");
  const left = () => slot().slot.host.width - slot().slot.width - slot().slot.right;
  await resize(665);
  assert.equal(left(), 259.5);
  assert.deepEqual(slot().slot.chrome, { top: 78, left: 248, right: 356, inspectorHeader: 40 });
  env.store.set(WIDTH, 348);
  await flush();
  assert.equal(slot().slot.chrome.right, 352);
  findLayoutNode(env.layout, "inspector-tabs").size.px = 44;
  await flush();
  assert.equal(slot().slot.chrome.inspectorHeader, 44);
  assert.equal(left(), 259.5, "an early inspector sample cannot discard the current size");
  await resize(669);
  assert.equal(left(), 259.5);
  await resize(665);
  assert.equal(left(), 259.5, "a pane that shrinks first must not move four pixels right");
  inspector.size.px = 400;
  env.store.set(WIDTH, 400);
  await flush();
  assert.equal(left(), 259.5);
  await resize(617);
  assert.equal(slot().slot.right, 415.5);
  findLayoutNode(env.layout, "sidebar").hidden = true;
  await resize(865);
  assert.equal(slot().slot.chrome.left, 0);
  assert.equal(left(), 11.5);
  await resize(1100);
  assert.equal(left(), 11.5, "even an inspector sample wider than the remaining window cannot hide the pane");
  assert.equal(slot().slot.right, 180.5);
  await resize(1400);
  assert.equal(slot().slot, null, "a pane too large for the host is still invalid");
});

test("split down preserves the lone top edge through rounded pointer measurements at each zoom", () => {
  const root = loadLayoutJson();
  for (const zoom of [1, 1.25, 1.5]) {
    const host = { x: -1000, y: 20, width: 1280 * zoom, height: 821 * zoom };
    const context = { host, zoom, order: "web,lower", fullscreen: false, inspectorWidth: null };
    const keys = geometryKeys(root, context);
    const size = { width: 1021 * zoom, height: 321 * zoom };
    const lone = dockState(root, host, { ...size, height: 708 * zoom }, zoom, "t1");
    const corner = leadingCorner(lone, zoom, keys.cornerKey, root);
    const view = { ...context, ...keys, first: true, size, pane: "web", tab: "t1" };
    const sample = { ...size, pane: "web", x: 253.5 * zoom, window: host, order: context.order, key: keys.key };
    for (const dy of [-1, 0, 1, 3]) {
      const split = splitState(root, view, { ...sample, y: corner.y + dy }, corner);
      assert.equal(host.height - split.height - split.bottom, host.height - lone.height - lone.bottom + (dy === 3 ? dy : 0));
    }
    assert.deepEqual(leadingCorner(splitState(root, view, null, corner), zoom, keys.cornerKey, root), corner);
  }
});

test("a fractional top split moves the solo frame's bottom by whole pixels and keeps the exact same top", () => {
  const root = loadLayoutJson();
  for (const zoom of [1, 1.25, 1.5]) {
    const host = { x: 0, y: 71, width: 1280 * zoom, height: 821 * zoom };
    const size = { width: 1021 * zoom, height: 336.5 * zoom };
    const view = { host, zoom, tab: "t1", pane: "web", first: true, cornerKey: "top", size };
    for (const height of [708 * zoom, 708 * zoom + 0.5]) {
      const solo = dockState(root, host, { ...size, height }, zoom, view.tab);
      const corner = leadingCorner(solo, zoom, view.cornerKey, root);
      const sample = { ...size, x: 253.5 * zoom, y: Math.round(corner.y), pane: "web", window: host };
      for (const measured of [null, sample]) {
        const split = splitState(root, view, measured, corner);
        assert.equal(host.height - split.height - split.bottom, host.height - solo.height - solo.bottom);
        assert.ok(Number.isInteger(split.bottom - solo.bottom));
        assert.ok(Math.abs(split.height - (size.height - 12 * zoom)) <= 0.5);
        assert.deepEqual(leadingCorner(split, zoom, view.cornerKey, root), corner);
      }
    }
  }
});

test("notifications leave holes in the page window where the toast mod puts them", () => {
  const stack = [{ id: "a", session: "s", bottom: 0, height: 60 }, { id: "b", session: "s", bottom: 70, height: 96 },
    { id: "c", session: "old", bottom: 0, height: 60 }];
  const holes = toastHoles(stack, "s", { width: 1280, height: 821 }, 1);
  const ceiling = Math.floor(821 - 18 - 14), x = 1280 - 340 - 18;
  assert.deepEqual(holes, [
    { x: x - 2, y: ceiling - 60 + 14 - 2, width: 344, height: 64, radius: 32 },
    { x: x - 2, y: ceiling - 70 - 96 + 14 - 2, width: 344, height: 100, radius: 24 }]);
  const zoomed = toastHoles(stack.slice(0, 1), "s", { width: 1920, height: 1231.5 }, 1.5);
  assert.deepEqual(zoomed[0].width, 344 * 1.5);
  assert.deepEqual(toastHoles(null, "s", { width: 1, height: 1 }, 1), []);
});

test("toast badge and expanded actions extend the mask without cancelling the card underneath", () => {
  for (const zoom of [1, 1.5]) {
    const viewport = { width: 1280 * zoom, height: 821 * zoom };
    const entry = { session: "s", bottom: 0, height: 70 };
    const holes = props => toastHoles([{ ...entry, ...props }], "s", viewport, zoom);
    const right = (1280 - 18 - 26) * zoom, top = (821 - 18 - 70) * zoom;
    for (const badge of [{ peek: 10 }, { pileBadge: true }]) {
      const [card, pill] = holes(badge);
      assert.ok(pill.y <= top - 11 * zoom);
      assert.equal(pill.y + pill.height, card.y, "overlapping holes would fill back in with even-odd masking");
      assert.ok(pill.x <= right - 44 * zoom && pill.x + pill.width >= right);
      assert.ok(pill.radius > 0);
    }
    const [panel, actions] = holes({ expandedPanel: true, height: 300 });
    assert.equal(actions.y, panel.y + panel.height);
    assert.ok(actions.y + actions.height >= (821 - 18 + 8) * zoom);
    assert.ok(actions.x <= right - 120 * zoom && actions.x + actions.width >= right);
  }
});

test("a mixed toast stack cuts bottom-to-top rounded cards and preserves each gap", () => {
  const zoom = 1.25, viewport = { width: 1280 * zoom, height: 821 * zoom };
  const stack = { session: "s", bottom: 7, height: 236, stackPanel: true };
  const holes = cardHeights => toastHoles([{ ...stack, cardHeights }], "s", viewport, zoom);
  const bottom = 821 - 18 - 7;
  assert.deepEqual(holes([60, 96, 60]).map(h => [h.y, h.height, h.radius]), [
    [(bottom - 62) * zoom, 64 * zoom, 32 * zoom],
    [(bottom - 168) * zoom, 100 * zoom, 24 * zoom],
    [(bottom - 238) * zoom, 64 * zoom, 32 * zoom],
  ]);
  for (const legacy of [undefined, [], [60, null]]) {
    assert.deepEqual(holes(legacy).map(h => h.height), [240 * zoom]);
  }
});

test("pages of closed spaces on this Mac are dropped; other machines' spaces are kept", () => {
  const store = { spaces: { a: { active: null, pages: [] }, gone: { active: null, pages: [] }, "nuc/sp1": { active: null, pages: [] } } };
  assert.deepEqual(Object.keys(pruneSpaces(store, new Set(["a"])).spaces), ["a", "nuc/sp1"]);
  assert.equal(pruneSpaces(store, new Set(["a", "gone"])), store);
  assert.equal(pruneSpaces(store, new Set()), store, "an empty space list (still loading) drops nothing");
  assert.equal(pruneSpaces(null, new Set(["a"])), null);
});

import { KEYBOARD, holdsKeyboard } from "../mods/echo-browser/pages.js";
import { mountHigUi } from "./e2e/harness.mjs";

async function mountedBrowser(t, options = {}) {
  const env = createHostEnv({ window: { visible: true }, panes: [{ pane: "web", tab: "tab-1", mod: BROWSER }],
    exec: async bin => bin === "/usr/bin/mktemp" ? ok("/tmp/browser-test\n") : ok(), ...options });
  const tab = await env.mount(BROWSER, { pane: "web" });
  const ctrl = await env.mount(BROWSER, { controller: true });
  t.after(() => { tab.close(); return ctrl.close(); });
  const slot = () => JSON.parse(env.texts["/tmp/browser-test/slot.json"]);
  const flush = async () => {
    ctrl.render();
    await flushMicrotasks();
  };
  const resize = async (width, height = 600) => {
    tab.render().handlers.on_size_change({ width, height }, tab.cx);
    await flushMicrotasks();
    await flush();
  };
  return { env, tab, ctrl, slot, flush, resize };
}

test("split, zoom and unzoom keep edge stand-ins mounted and publish only the replacement slot", async t => {
  for (const first of [true, false]) {
    const { env, tab, ctrl, slot, resize, flush } = await mountedBrowser(t);
    await resize(1021);
    const web = env.panes[0], other = { pane: "other", tab: web.tab };
    env.store.set(REPORT, { standin: "snap.png", standinPage: slot().active, standinFull: true });
    const writes = [];
    env.writeTextFileHandler = async (path, text) => {
      writes.push(JSON.parse(text).slot?.width ?? null);
      env.texts[path] = text;
    };
    env.panes = first ? [web, other] : [other, web];
    for (const [zoomed, width] of [[false, 500], [true, 1021], [false, 500]]) {
      web.zoomed = zoomed;
      const before = slot();
      await flush();
      const tree = tab.render();
      assert.doesNotMatch(strings(tree), /Move the pointer/);
      assert.equal(findAll(tree, n => n.nodeType === "image")[0].icon, "snap.png");
      const timer = ctrl.view.resizeGrace;
      assert.equal(timer.ms, 50);
      await env.advanceTimers(16);
      await env.dispatch(BROWSER, "dock-flush");
      assert.equal(ctrl.view.resizeGrace, timer);
      assert.deepEqual(slot(), before);
      await resize(width);
      assert.ok(timer.cancelled);
      assert.equal(ctrl.view.resizeGraceExpired, false);
      assert.equal(slot().slot.width, width - 12);
    }
    await env.advanceTimers(50);
    assert.deepEqual(writes, [488, 1009, 488]);
    env.panes = [other, web, { pane: "last", tab: web.tab }];
    await flush();
    assert.equal(slot().slot, null);
    const middle = tab.render();
    assert.match(strings(middle), /Move the pointer/);
    assert.equal(findAll(middle, n => n.nodeType === "image").length, 0);
  }
});

test("a missing replacement size hides at 50 ms even after another flush, then recovers", async t => {
  const { env, ctrl, slot, resize, flush } = await mountedBrowser(t);
  await resize(1021);
  env.panes.push({ pane: "right", tab: "tab-1" });
  await flush();
  await env.advanceTimers(49);
  await env.dispatch(BROWSER, "dock-flush");
  assert.ok(slot().slot);
  await env.advanceTimers(1);
  assert.equal(slot().slot, null);
  assert.equal(ctrl.view.lastPublishedSlot, null);
  assert.equal(ctrl.view.resizeGrace, null);
  await resize(480);
  assert.equal(slot().slot.width, 468);
  assert.equal(ctrl.view.resizeGraceExpired, false);
});

test("real hides interrupt pending resize grace immediately", async t => {
  for (const [reason, hide] of [
    ["tab switch", env => {
      env.spaces[0].tabs.push({ id: "other" });
      env.run("tab.select", { id: "other" });
      for (const pane of env.panes) pane.tab = "other";
    }],
    ["space switch", env => {
      env.spaces.push({ id: "other", tabs: [{ id: "tab-1", active: true }] });
      env.store.set(PAGES, addPage(env.store.get(PAGES), "other", () => "other-page"));
      env.run("space.select", { id: "other" });
    }],
    ["focus another browser", env => { Object.assign(env.panes[1], { mod: BROWSER, focused: true }); }],
    ["zoom another pane", env => { env.panes[1].zoomed = true; }],
    ["close last page", env => { env.store.set(PAGES, { spaces: { "space-1": { active: null, pages: [] } } }); }],
    ["hide window", env => { env.windowState.visible = false; }],
    ["change layout", env => { env.store.set("layout", "other"); }],
    ["close pane", env => { env.panes = [{ pane: "elsewhere", tab: "other", mod: BROWSER }]; }],
  ]) {
    const { env, ctrl, slot, resize, flush } = await mountedBrowser(t);
    await resize(1021);
    env.panes.push({ pane: "right", tab: "tab-1" });
    await flush();
    const timer = ctrl.view.resizeGrace;
    assert.ok(timer);
    hide(env);
    await flush();
    assert.equal(slot().slot, null, reason);
    assert.ok(timer.cancelled, reason);
    assert.equal(ctrl.view.lastPublishedSlot, null, reason);
    assert.equal(ctrl.view.resizeGraceExpired, false, reason);
  }
});

test("without a one-shot timer a missing size cannot strand the old panel", async t => {
  const { env, ctrl, slot, resize, flush } = await mountedBrowser(t);
  await resize(1021);
  ctrl.cx.timer.after = undefined;
  env.panes.push({ pane: "right", tab: "tab-1" });
  await flush();
  assert.equal(slot().slot, null);
});

test("both retirement and controller close cancel a pending resize", async t => {
  for (const close of [false, true]) {
    const { env, ctrl, resize, flush } = await mountedBrowser(t);
    await resize(1021);
    env.panes.push({ pane: "right", tab: "tab-1" });
    await flush();
    const timer = ctrl.view.resizeGrace;
    if (close) ctrl.close();
    else {
      env.panes = [];
      await flush();
    }
    assert.ok(timer.cancelled);
    assert.equal(ctrl.view.lastPublishedSlot, null);
    assert.equal(ctrl.view.dir, null);
    assert.deepEqual(env.activeTimers(), []);
  }
});

test("reactive slot changes publish before the first heartbeat and retirement leaves no timer", async t => {
  const { env, ctrl, slot, flush, resize } = await mountedBrowser(t, {
    themeName: "echo-light", settings: { dark: true, zoom: 1.25 },
  });
  const start = env.now;
  await resize(710);
  assert.equal(slot().slot.zoom, 1.25);
  assert.equal(slot().slot.dark, false, "the selected surface overrides the Mac appearance");
  assert.equal(slot().slot.surface, loadThemeJson("echo-light").colors.surface);
  env.setTheme("echo-dark");
  await flush();
  assert.equal(slot().slot.dark, true);
  assert.equal(slot().slot.surface, loadThemeJson("echo-dark").colors.surface);
  env.settings.zoom = 1.5;
  await resize(720);
  assert.equal(slot().slot.zoom, 1.5);
  assert.equal(slot().slot.width, 702);

  env.store.set("echo-tabs.drag", { token: "capture" });
  await flush();
  assert.equal(slot().slot.tabCapture, true);
  const toast = "echo-toast";
  env.store.set(toast + ".session", "s");
  const panel = { session: "s", bottom: 0, height: 160, stackPanel: true };
  env.store.set(toast + ".stack", [panel]);
  await flush();
  assert.equal(slot().slot.holes.length, 1);
  env.store.set(toast + ".stack", [{ ...panel, cardHeights: [60, 90] }]);
  await flush();
  assert.deepEqual(slot().slot.holes.map(h => h.height), [96, 141]);
  env.store.set(toast + ".session", "next");
  await flush();
  assert.deepEqual(slot().slot.holes, []);

  const original = slot().active;
  env.store.set(FOCUS, 42);
  await flush();
  assert.equal(slot().focus, 42);
  env.store.set(OPEN_REQUEST, { seq: 7, space: "space-1", url: "file:///repo/page.html" });
  await flush();
  assert.equal(slot().pageFocus, 7);
  assert.equal(slot().pages.length, 2);
  env.store.set(PAGES, selectPage(env.store.get(PAGES), "space-1", original));
  await flush();
  assert.equal(slot().active, original);
  env.store.set(PAGES, closePage(env.store.get(PAGES), "space-1", slot().pages[0].id));
  await flush();
  assert.equal(slot().pages.length, 1);
  env.spaces[0].tabs.push({ id: "other" });
  env.run("tab.select", { id: "other" });
  await flush();
  assert.equal(slot().slot, null);
  env.run("tab.select", { id: "tab-1" });
  await flush();
  assert.equal(slot().active, original);
  env.spaces.push({ id: "second", tabs: [{ id: "tab-2", active: true }] });
  env.run("space.select", { id: "second" });
  await flush();
  assert.equal(slot().slot, null);
  env.run("space.select", { id: "space-1" });
  env.store.set(FOCUS, 43);
  await flush();
  assert.equal(slot().space, "space-1");
  env.windowState.visible = false;
  await flush();
  assert.equal(slot().slot, null);
  const set = env.store.set.bind(env.store);
  env.store.set = (key, value) => {
    set(key, value);
    if (key === FOCUS) ctrl.render(); // Retirement clearing a published focus can re-render synchronously.
  };
  env.panes = [];
  await flush();
  assert.equal(env.store.get(FOCUS), null);
  assert.equal(ctrl.view.dir, null);
  assert.equal(env.activeTimers().length, 0);
  assert.equal(env.now, start);
});

test("renders coalesce, dock-flush bypasses the heartbeat and a pending write publishes the latest state", async t => {
  const { env, ctrl, slot, resize, flush } = await mountedBrowser(t);
  await resize(710);
  await flush(); // Subscribe to the first blank page.
  const update = ctrl.view.update.bind(ctrl.view);
  let calls = 0;
  ctrl.view.update = () => { calls++; update(); };
  ctrl.cx.spawn = fn => fn(ctrl.cx);
  await flush();
  assert.equal(calls, 0);
  for (const focus of [1, 2, 3]) {
    env.store.set(FOCUS, focus);
    ctrl.render();
  }
  assert.equal(calls, 0, "inline spawn stays out of render");
  await flushMicrotasks();
  assert.equal(calls, 1);
  assert.equal(slot().focus, 3);
  env.store.set(FOCUS, 4);
  await env.dispatch(BROWSER, "dock-flush");
  assert.equal(slot().focus, 4);

  let release;
  const writes = [];
  env.writeTextFileHandler = async (path, text, expected) => {
    assert.equal(env.texts[path], expected);
    writes.push(JSON.parse(text).focus);
    if (writes.length === 1) await new Promise(resolve => { release = resolve; });
    env.texts[path] = text;
  };
  env.store.set(FOCUS, 5);
  await flush();
  assert.equal(ctrl.view.busy, true);
  env.store.set(FOCUS, 6);
  await resize(800);
  assert.equal(ctrl.view.pendingFlush, true);
  await env.dispatch(BROWSER, "dock-flush");
  env.store.set(FOCUS, 7);
  await resize(830);
  assert.deepEqual(writes, [5]);
  release();
  await flushMicrotasks();
  assert.deepEqual(writes, [5, 7]);
  assert.equal(slot().slot.width, 818);
  assert.equal(ctrl.view.pendingFlush, false);
});

test("visible sessions rewrite at two seconds and check liveness after launch grace even during writes", async t => {
  const { env, ctrl, slot, resize, flush } = await mountedBrowser(t);
  const start = env.now;
  await resize(710);
  env.texts[ctrl.view.dir + "/pid"] = "123";
  const count = bin => env.execs.filter(e => e.bin === bin).length;
  assert.equal(ctrl.view.checkAt, start + 3000);
  await env.advanceTimers(1999);
  assert.equal(slot().time, start);
  await env.advanceTimers(1);
  assert.equal(slot().time, start + 2000);
  assert.equal(count("/bin/kill"), 0);
  await env.advanceTimers(1000);
  assert.equal(count("/bin/kill"), 1);
  assert.equal(ctrl.view.checkAt, start + 5000);
  await env.advanceTimers(1800);
  env.store.set(FOCUS, 1);
  await flush();
  env.execHandler = async bin => bin === "/bin/kill" ? fail("gone") : ok();
  await env.advanceTimers(200);
  assert.equal(count("/bin/kill"), 2);
  assert.equal(count("/usr/bin/open"), 2);
  env.windowState.visible = false;
  await flush();
  await env.advanceTimers(9800);
  assert.equal(count("/bin/kill"), 2);
  assert.equal(slot().time, start + 5000);
  await env.advanceTimers(200);
  assert.equal(slot().time, start + 15000);
});

test("only the focused Browser publishes sizes and bounds, including after Show Here", async t => {
  const { env, tab, slot, flush, resize } = await mountedBrowser(t, { panes: [
    { pane: "first", tab: "tab-1", mod: BROWSER }, { pane: "web", tab: "tab-1", mod: BROWSER, focused: true },
  ] });
  const first = await env.mount(BROWSER, { pane: "first" });
  t.after(() => first.close());
  const fallback = first.render();
  assert.match(strings(fallback), /Browser is shown in another pane.*Show Here/);
  for (const name of ["on_size_change", "on_window_mouse_move", "on_mouse_down", "on_mouse_down_out"])
    assert.equal(fallback.handlers[name], undefined);
  await resize(500);
  assert.equal(slot().slot.pane, "web");
  const previous = tab.render().handlers;
  const bounds = { x: 660, y: 118, width: 500, height: 600 };
  previous.on_window_mouse_move({ bounds }, tab.cx);
  await flushMicrotasks();
  await flush();
  assert.equal(slot().slot.right, 126, "the pointer sample itself flushes without a resize");
  const button = find(fallback, "browser-show-here");
  button.handlers.on_click({}, first.cx);
  assert.deepEqual(env.ran.at(-1), ["pane.focus", { pane: "first" }]);
  assert.ok(find(tab.render(), "browser-show-here"));
  const next = first.render().handlers;
  const leading = { ...bounds, x: 253.5, width: 400 };
  next.on_size_change(leading, first.cx);
  next.on_window_mouse_move({ bounds: leading }, first.cx);
  previous.on_size_change({ ...bounds, width: 450 }, tab.cx);
  previous.on_window_mouse_move({ bounds: { ...bounds, x: 680 } }, tab.cx);
  await flushMicrotasks();
  await flush();
  assert.equal(env.store.get(SIZE).pane, "first");
  assert.equal(env.store.get(MEASURED).pane, "first");
  assert.equal(slot().slot.pane, "first");
  assert.equal(slot().slot.width, 388);
  env.spaces[0].tabs.push({ id: "other" });
  env.run("tab.select", { id: "other" });
  next.on_size_change({ ...leading, width: 200 }, first.cx);
  await flushMicrotasks();
  assert.equal(env.store.get(SIZE).width, 400);
  env.run("tab.select", { id: "tab-1" });
  env.panes[1].zoomed = true;
  await flush();
  assert.equal(slot().slot, null);
});

test("stand-in metadata keeps the page and path checks, and rejects invalid dimensions", () => {
  const entry = { active: "a", pages: [{ id: "a" }] };
  const report = { standin: "cache/a.png", standinPage: "a", standinFull: true, standinWidth: 640.5, standinHeight: 480 };
  assert.deepEqual(standinInfo(report, entry), { path: "cache/a.png", full: true, width: 640.5, height: 480 });
  assert.equal(standinInfo({ ...report, standin: "../a.png" }, entry), null);
  assert.equal(standinInfo({ ...report, standinPage: "b" }, entry), null);
  for (const value of [0, -1, "2", Infinity, NaN, undefined]) {
    assert.deepEqual(standinInfo({ ...report, standinFull: 1, standinWidth: value, standinHeight: value }, entry),
      { path: "cache/a.png", full: false, width: null, height: null });
  }
});

test("full-panel stand-ins share the native gutter and clip stale captures at their original scale", async t => {
  const { env, tab, slot, resize } = await mountedBrowser(t, { settings: { zoom: 1.25 } });
  await resize(800);
  const report = { standin: "full.png", standinPage: slot().active, standinFull: true, standinWidth: 785, standinHeight: 585 };
  env.store.set(REPORT, report);
  const tree = tab.render(), [host] = tree.childrenList;
  assert.deepEqual(tree.styles.p, [6]);
  assert.equal(tree.styles.pt, undefined);
  assert.deepEqual(host.styles.relative, []);
  assert.deepEqual(host.styles.size_full, []);
  assert.deepEqual(host.styles.overflow_hidden, []);
  assert.deepEqual(host.styles.rounded_b, [6]);
  assert.equal(slot().slot.radius, 6 * 1.25);
  const snap = () => tab.render().childrenList[0].childrenList[0];
  assert.deepEqual(snap().styles.size_full, []);
  await resize(804, 596);
  assert.deepEqual(snap().styles.size_full, [], "four window pixels of variance still fit");
  for (const [width, height] of [[500, 600], [800, 605]]) {
    await resize(width, height);
    const { styles } = snap();
    assert.deepEqual(styles.absolute, []);
    assert.deepEqual([styles.left, styles.top, styles.w, styles.h], [[0], [0], [628], [468]]);
    assert.equal(styles.size_full, undefined);
  }
  const frame = findLayoutNode(env.layout, "main").content.pane;
  frame.radius = 4;
  await resize(800);
  assert.deepEqual(tab.render().childrenList[0].styles.rounded_b, [0]);
  assert.equal(slot().slot.radius, 0);
  delete frame.radius;
  assert.equal(paneRadius(env.layout), 12);
});

test("only the previous compatible generation stays behind a refreshing stand-in", async t => {
  const { env, tab, slot, resize } = await mountedBrowser(t);
  await resize(710);
  const report = { standinPage: slot().active, standinFull: true, standinWidth: 698, standinHeight: 588 };
  const show = (standin, change = {}) => {
    env.store.set(REPORT, { ...report, standin, ...change });
    return findAll(tab.render(), n => n.nodeType === "image").map(n => n.icon);
  };
  assert.deepEqual(show("a.png"), ["a.png"]);
  assert.deepEqual(show("b.png", { standinWidth: 702, standinHeight: 584 }), ["a.png", "b.png"]);
  const [under, current] = tab.render().childrenList[0].childrenList;
  assert.equal(under.icon, "a.png");
  assert.deepEqual(under.styles.absolute, []);
  assert.deepEqual(under.styles.inset_0, []);
  assert.equal(current.icon, "b.png");
  assert.deepEqual(show("c.png"), ["b.png", "c.png"]);
  assert.deepEqual(show("d.png", { standinWidth: 703 }), ["d.png"]);
  assert.deepEqual(show("e.png", { standinWidth: 703, standinFull: false }), ["e.png"]);
  assert.deepEqual(show(null), []);
  assert.equal(tab.view._standinShown, null);
  assert.equal(tab.view._standinPrev, null);
  assert.deepEqual(show("f.png"), ["f.png"]);
  env.store.set(PAGES, addPage(env.store.get(PAGES), "space-1", () => "next"));
  assert.deepEqual(show("g.png", { standinPage: "next" }), ["g.png"]);
  assert.deepEqual(show("h.png", { standinPage: "next" }), ["g.png", "h.png"]);
  tab.close();
  assert.equal(tab.view._standinShown, null);
  assert.equal(tab.view._standinPrev, null);
});

test("a matching legacy pages.json stand-in fills the webpage and cannot leak across pages or errors", async t => {
  const { env, tab, slot, resize } = await mountedBrowser(t);
  await resize(710);
  const path = "cache/" + BROWSER + "/standin-retina.png";
  const report = { standin: path, standinPage: slot().active };
  env.texts["/tmp/browser-test/pages.json"] = JSON.stringify(report);
  await env.advanceTimers(200);
  const images = () => findAll(tab.render(), n => n.nodeType === "image");
  const [snap] = images();
  assert.equal(snap.icon, path);
  assert.deepEqual(snap.styles.size_full, []);
  const rendered = tab.render();
  assert.deepEqual(rendered.styles.pt, [42]);
  assert.deepEqual(rendered.styles.px, [6]);
  assert.deepEqual(rendered.styles.pb, [6]);
  assert.deepEqual(rendered.childrenList[0].styles.rounded_b, [6]);
  for (const value of [null, {}, { ...report, standinPage: "other" }, { ...report, standin: 42 },
    { ...report, standin: "/tmp/private.png" }, { ...report, standin: "cache/../outside.png" }]) {
    env.store.set(REPORT, value);
    assert.equal(images().length, 0);
  }
  env.store.set(REPORT, report);
  env.store.set(BROWSER + ".error", "Helper unavailable");
  assert.equal(images().length, 0);
  env.store.delete(BROWSER + ".error");
  env.store.set(PAGES, addPage(env.store.get(PAGES), "space-1", () => "next"));
  assert.equal(images().length, 0);
  env.store.set(PAGES, { spaces: { "space-1": { active: null, pages: [] } } });
  assert.equal(images().length, 0);
  assert.ok(find(tab.render(), "browser-empty"));
});

test("New Page expands a collapsed list and Browser keyboard or pointer entry drops stale hover", async t => {
  const { env } = await mountedBrowser(t, { sharedInit: {
    [PAGES]: { spaces: { "space-1": { active: "a", pages: [{ id: "a" }] } } },
  } });
  const panel = await mountPages(env);
  t.after(() => panel.close());
  const get = id => find(panel.render(), id);
  const click = id => get(id).handlers.on_click({}, panel.cx);
  click("browser-pages-toggle");
  await panel.pumpLayout();
  assert.equal(panel.view.collapsed, true);
  click("browser-new");
  const active = env.store.get(PAGES).spaces["space-1"].active;
  assert.notEqual(active, "a");
  assert.equal(panel.view.collapsed, false);
  assert.ok(find(await panel.pumpLayout(), "browser-row-" + active));
  const hover = () => {
    get("browser-row-a").handlers.on_hover(true, panel.cx);
    get("browser-close-a").handlers.on_hover(true, panel.cx);
    assert.equal(panel.view.closeHovered, "a");
  };
  hover();
  const stale = get("browser-row-a").handlers.on_hover;
  await env.dispatch(BROWSER, "keyboard-on");
  assert.equal(get("browser-close-a"), null);
  assert.equal(panel.view.closeHovered, null);
  stale(true, panel.cx);
  assert.equal(get("browser-close-a"), null);
  hover();
  assert.ok(get("browser-close-a"), "holding the keyboard must not suppress new hover");
  await env.dispatch(BROWSER, "pointer-enter");
  assert.equal(env.store.get(POINTER_ENTER), 1);
  assert.equal(get("browser-close-a"), null);
  get("browser-list").handlers.on_size_change({ width: 320, height: 50 }, panel.cx);
  get("browser-list-content").handlers.on_size_change({ width: 320, height: 94 }, panel.cx);
  get("browser-list").handlers.on_scroll_wheel({ delta: { y: -15 } }, panel.cx);
  get("browser-row-a").handlers.on_hover(true, panel.cx);
  const pending = panel.view._scrollHover.timer;
  await env.dispatch(BROWSER, "pointer-enter");
  assert.equal(env.store.get(POINTER_ENTER), 2);
  assert.equal(get("browser-close-a"), null);
  assert.equal(pending.cancelled, true);
});

test("the page keeps the keyboard while it is shown, its helper runs, and pages.json agrees within a second", () => {
  const base = { held: true, shown: true, alive: true, reported: true, sinceCommand: 5000 };
  assert.equal(holdsKeyboard(base), true);
  assert.equal(holdsKeyboard({ ...base, reported: false, sinceCommand: 200 }), true, "the command arrives before pages.json");
  assert.equal(holdsKeyboard({ ...base, reported: false }), false, "pages.json never agreed: the command was stale");
  assert.equal(holdsKeyboard({ ...base, shown: false }), false, "a hidden page has no keyboard");
  assert.equal(holdsKeyboard({ ...base, visible: false }), false);
  assert.equal(holdsKeyboard({ ...base, alive: false }), false, "a stopped helper has no keyboard");
  assert.equal(holdsKeyboard({ ...base, held: false }), false);
  assert.equal(holdsKeyboard({ ...base, reported: false, sinceCommand: 300, handedBack: true }), false,
    "handed back to Herdr, whose window now reports active");
  assert.equal(holdsKeyboard({ ...base, reported: false, sinceCommand: 300 }), true, "handed back, Herdr not active yet");
});

test("a hidden page can bridge a keyboard handoff for less than a second, even with a stale report", () => {
  const base = { held: true, shown: false, alive: true, visible: true, handoff: true, reported: false, sinceCommand: 999 };
  assert.equal(holdsKeyboard(base), true);
  assert.equal(holdsKeyboard({ ...base, handoff: false }), false);
  assert.equal(holdsKeyboard({ ...base, handedBack: true }), false);
  assert.equal(holdsKeyboard({ ...base, visible: false }), false);
  assert.equal(holdsKeyboard({ ...base, alive: false }), false);
  assert.equal(holdsKeyboard({ ...base, held: false }), false);
  assert.equal(holdsKeyboard({ ...base, sinceCommand: 1000 }), false);
  assert.equal(holdsKeyboard({ ...base, shown: true, reported: true, sinceCommand: 1001 }), false);
});

async function browserWithKeyboard(t) {
  const browser = await mountedBrowser(t, { window: { visible: true, active: false } });
  const { env, ctrl, resize, flush } = browser;
  await resize(710);
  env.texts[ctrl.view.dir + "/pages.json"] = JSON.stringify({ key: true });
  await ctrl.dispatch("keyboard-on");
  await flush();
  await env.advanceTimers(1200); // The original keyboard-on command has expired.
  assert.equal(env.store.get(KEYBOARD), true);
  return browser;
}

for (const order of ["before", "after"]) {
  test(`closing the last page keeps the active look when keyboard-to-herdr arrives ${order} the click`, async t => {
    const { env, ctrl, slot, flush } = await browserWithKeyboard(t);
    const { activeWindow } = await ctrl.evaluateFile("hig-ui.js");
    const inspector = await mountPages(env);
    t.after(() => inspector.close());
    const id = slot().active;
    find(inspector.render(), "browser-row-" + id).handlers.on_hover(true, inspector.cx);
    const button = find(inspector.render(), "browser-close-" + id);
    button.handlers.on_mouse_down({}, inspector.cx);
    if (order === "before") {
      await ctrl.dispatch("keyboard-to-herdr");
      assert.equal(ctrl.view.handoff, true);
    }
    await env.advanceTimers(30);
    env.texts[ctrl.view.dir + "/pages.json"] = JSON.stringify({ key: false });
    button.handlers.on_click({}, inspector.cx);
    await flush();
    assert.deepEqual([slot().slot, slot().pages], [null, []]);
    assert.equal(env.store.get(KEYBOARD), true);
    assert.equal(activeWindow(), true);
    if (order === "after") await ctrl.dispatch("keyboard-to-herdr");
    await env.advanceTimers(250);
    assert.equal(env.store.get(KEYBOARD), true);
    env.windowState.active = true;
    await flush();
    assert.equal(env.store.get(KEYBOARD), null);
    assert.equal(ctrl.view.handoff, false);
    assert.equal(activeWindow(), true);
  });
}

test("a hide before the keyboard command releases on keyboard-off, window hide or timeout", async t => {
  for (const reason of ["keyboard-off", "hidden", "timeout"]) {
    const { env, ctrl, slot, flush } = await browserWithKeyboard(t);
    env.store.set(PAGES, closePage(env.store.get(PAGES), "space-1", slot().active));
    await flush();
    assert.equal(slot().slot, null);
    assert.equal(env.store.get(KEYBOARD), true);
    if (reason === "keyboard-off") await ctrl.dispatch("keyboard-off");
    if (reason === "hidden") {
      env.windowState.visible = false;
      await flush();
    }
    if (reason === "timeout") {
      await env.advanceTimers(999);
      assert.equal(env.store.get(KEYBOARD), true);
      await env.advanceTimers(1);
    }
    assert.equal(env.store.get(KEYBOARD), null, reason);
    assert.equal(ctrl.view.handoff, false, reason);
  }
});

test("keyboard-to-herdr releases immediately when Herdr is already active", async t => {
  const { env, ctrl } = await browserWithKeyboard(t);
  env.windowState.active = true;
  await ctrl.dispatch("keyboard-to-herdr");
  assert.equal(env.store.get(KEYBOARD), null);
  assert.equal(ctrl.view.handoff, false);
});

test("closing the only Browser pane hides immediately and retires after Herdr regains focus", async t => {
  const { env, ctrl, tab, slot, flush } = await browserWithKeyboard(t);
  await ctrl.dispatch("keyboard-to-herdr");
  tab.close();
  env.panes = [];
  env.spaces[0].tabs = [];
  await flush();
  assert.equal(slot().slot, null);
  await env.advanceTimers(200);
  assert.equal(env.store.get(KEYBOARD), true);
  assert.equal(ctrl.view.started, true);
  env.windowState.active = true;
  await flush();
  assert.equal(env.store.get(KEYBOARD), null);
  assert.equal(ctrl.view.handoff, false);
  assert.equal(ctrl.view.started, true);
  await flush();
  assert.equal(ctrl.view.started, false);
  assert.equal(ctrl.view.dir, null);
  assert.deepEqual(env.activeTimers(), []);
});

test("Echo keeps the active look while the Browser page has the keyboard", async () => {
  const { env, higUi } = await mountHigUi("echo-dark", { window: { active: false } });
  assert.equal(KEYBOARD, "echo-browser.has-keyboard");
  assert.equal(higUi.activeWindow(), false, "another app has the keyboard");
  env.store.set(KEYBOARD, true);
  assert.equal(higUi.activeWindow(), true);
  assert.equal(higUi.glassLook(higUi.palette()).active, true);
  env.store.set(KEYBOARD, null);
  env.windowState.active = true;
  assert.equal(higUi.activeWindow(), true);
});

test("the Pages heading names the space, not a stale saved folder", async () => {
  // A space created in one project and renamed for another keeps the folder it started in.
  const env = createHostEnv({
    spaces: [{ id: "space-1", name: "orbit", folder: "/work/sample-dashboard", active: true,
      tabs: [{ id: "tab-1", active: true, name: "Terminal" }] }],
    panes: [{ pane: "p1", tab: "tab-1", terminal: "t1", cwd: "/work/sample-cli/master", focused: true }],
    focused: { space: "space-1", tab: "tab-1", pane: "p1", terminal: "t1", cwd: "/work/sample-cli/master" },
  });
  const inspector = await mountPages(env);
  const root = find(inspector.render(), "echo-browser");
  const header = find(root, "browser-header");
  const empty = find(root, "browser-empty");
  assert.equal(root.childrenList[1], empty);
  assert.deepEqual(empty.styles.flex_1, []);
  assert.deepEqual(empty.styles.justify_center, []);
  assert.deepEqual(empty.styles.items_center, []);
  assert.equal(empty.styles.flex_none, undefined);
  assert.match(strings(empty), /No Open Pages.*New Page/);
  assert.doesNotMatch(strings(empty), /\/work\//);
  const text = JSON.stringify(header);
  assert.ok(text.includes("orbit"));
  assert.ok(!text.includes("sample-dashboard"), "the heading ignores the stale saved folder");
  assert.ok(text.includes("/work/sample-cli/master"), "its tooltip shows where the space's terminals are");
});

test("mergeReport clears stale title and favicon on live HTTP navigation while keeping asleep and waking pages", () => {
  const store = {
    spaces: {
      "space-1": {
        active: "p1",
        pages: [{ id: "p1", url: "http://127.0.0.1/beta", title: "Beta Page", icon: "cache/icons/beta.png" }],
      },
    },
  };
  // Asleep page retains saved title and icon.
  const asleep = mergeReport(store, { pages: { p1: { url: "http://127.0.0.1/beta", title: "", live: false, loading: false } } });
  assert.equal(asleep, store);
  // Waking the same URL retains saved title and icon until load completes.
  const waking = mergeReport(store, { pages: { p1: { url: "http://127.0.0.1/beta", title: "", live: true, loading: true } } });
  assert.equal(waking, store);
  // Navigating to a new untitled page without favicon clears stale title and icon immediately.
  const navigated = mergeReport(store, { pages: { p1: { url: "http://127.0.0.1/notitle", title: "", live: true, loading: true } } });
  assert.equal(navigated.spaces["space-1"].pages[0].url, "http://127.0.0.1/notitle");
  assert.equal(navigated.spaces["space-1"].pages[0].title, undefined);
  assert.equal(navigated.spaces["space-1"].pages[0].icon, undefined);
  // Finishing a live page whose title became empty clears the stale title.
  const clearedTitle = mergeReport(store, { pages: { p1: { url: "http://127.0.0.1/beta", title: "", live: true, loading: false } } });
  assert.equal(clearedTitle.spaces["space-1"].pages[0].title, undefined);
});

test("duplicate Browser pane bodies resolve their own pane IDs even when props().pane is omitted", async t => {
  const { env, tab } = await mountedBrowser(t, { paneProps: {} });
  env.panes.push({ pane: "second", tab: "tab-1", mod: BROWSER, focused: true });
  env.panes[0].focused = false;
  const second = await env.mount(BROWSER, {});
  t.after(() => second.close());
  assert.ok(find(tab.render(), "browser-show-here"), "unfocused first pane renders Show Here without props().pane");
  assert.equal(find(second.render(), "browser-show-here"), null, "focused second pane owns the live Browser slot");
});

test("controller clears stale REPORT on init and recovers from a stranded publish or pages read", async t => {
  let sessions = 0;
  let strandWrite = false;
  let releaseStranded = null;
  const { env, ctrl, resize, flush } = await mountedBrowser(t, {
    sharedInit: { [REPORT]: { ack: 99, pages: { stale: { live: true } }, run: "old" } },
    exec: async bin => bin === "/usr/bin/mktemp" ? ok("/tmp/browser-recover-" + ++sessions + "\n") : ok(),
  });
  assert.equal(env.store.get(REPORT), null, "stale report cleared on controller init");
  await resize(710);
  const firstDir = ctrl.view.dir;
  assert.equal(firstDir, "/tmp/browser-recover-1");

  // Strand an in-flight slot write so its promise never settles until after watchdog recovery.
  env.writeTextFileHandler = async (path, text) => {
    if (strandWrite) {
      strandWrite = false;
      await new Promise(resolve => { releaseStranded = resolve; });
    }
    env.texts[path] = text;
  };
  strandWrite = true;
  env.store.set(FOCUS, 101);
  await flush();
  assert.equal(ctrl.view.busy, true);

  // Before the 15 s timeout, busy still blocks concurrent publishes; at 15 s, watchdog retires & recovers cleanly.
  await env.advanceTimers(14_800);
  assert.equal(ctrl.view.dir, firstDir);
  await env.advanceTimers(400);
  assert.equal(ctrl.view.dir, "/tmp/browser-recover-2");
  assert.equal(JSON.parse(env.texts["/tmp/browser-recover-2/slot.json"]).focus, 101);

  // Late settlement of the stranded write must not clobber the recovered session.
  releaseStranded();
  await flushMicrotasks();
  assert.equal(ctrl.view.dir, "/tmp/browser-recover-2");
  assert.equal(ctrl.view.busy, false);

  // A stranded pages.json read also recovers after 5 s.
  ctrl.view.reading = true;
  ctrl.view.readingSince = env.now;
  env.texts["/tmp/browser-recover-2/pages.json"] = JSON.stringify({ ack: 1, pages: {}, run: "fresh" });
  ctrl.view.readPages();
  await flushMicrotasks();
  assert.equal(env.store.get(REPORT), null);
  await env.advanceTimers(5_000);
  ctrl.view.readPages();
  await flushMicrotasks();
  assert.equal(env.store.get(REPORT)?.run, "fresh");
});
