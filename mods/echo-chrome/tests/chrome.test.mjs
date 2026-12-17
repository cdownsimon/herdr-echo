import { test } from "node:test";
import assert from "node:assert/strict";
import { read, element, find, strings, plain, fixture } from "./fixture.mjs";

const selected = node => node.styles.aria_active_descendant !== undefined && node.styles.bg === undefined;
const toolbarCapsules = ["needs-you-glass", "toolbar-actions"];

test("the tight layout aligns the sidebar, tabs and inspector below the drag band", async () => {
  const ui = await fixture();
  const shell = ui.layout.children.find(node => node.id === "shell");
  const [sidebar, work] = shell.children;
  const [toolbar, body] = work.children;
  const [center, inspector] = body.children;
  const [tabs, main] = center.children;
  const [sidebarTop, sidebarList] = sidebar.children;
  assert.equal(shell.type, "row");
  assert.equal(sidebar.type, "column");
  assert.deepEqual([sidebar.size.px, sidebar.min, sidebar.max], [244, 0, 440]);
  assert.deepEqual([ui.layout.padding, shell.gap, sidebar.gap, work.gap, body.gap, center.gap, main.content.pane.gap],
    [4, 4, 4, 4, 4, 4, 4]);
  assert.equal(sidebarTop.window_drag, true);
  assert.equal(sidebarTop.size.px, 30);
  assert.deepEqual(sidebarTop.content, { mod: "echo-chrome", props: { role: "sidebar-top" } });
  assert.deepEqual(sidebarList.content, { mod: "echo-spaces", props: { trafficClearance: false } });
  assert.equal(toolbar.window_drag, true);
  assert.equal(toolbar.size.px, 30);
  assert.equal(tabs.size.px, 36);
  assert.equal(inspector.children[0].size.px, tabs.size.px + center.gap);
  assert.equal(main.content.pane.lone, true);
  assert.equal(main.content.pane.header.height, 28);
  assert.equal(main.radius, undefined);
  assert.equal(main.content.pane.radius, 12);
  assert.deepEqual(ui.layout.traffic_lights, [20, 11]);
  assert.equal(ui.layout.ui_font, ".SystemUIFont");
});

test("the toolbar leaves room for the native controls with the sidebar hidden", async () => {
  const ui = await fixture();

  assert.equal(ui.node("command-center"), undefined);
  const cap = ui.renderSidebar();
  const capControls = find(cap, "sidebar-header-controls");
  assert.deepEqual(capControls.childrenList, []);
  assert.equal(find(cap, "sidebar-toggle"), undefined);
  assert.deepEqual(find(cap, "sidebar-cap-fill-live").styles.rounded_t, [12]);
  for (const hidden of [false, true, false]) {
    ui.sidebar.hidden = hidden;
    const toolbar = ui.render();
    assert.equal(toolbar.styles.pl, undefined);
    const room = toolbar.childrenList[0];
    assert.equal(room.id, "traffic-room");
    assert.deepEqual(room.styles.w, [hidden ? 76 : 0]);
    assert.deepEqual(room.styles.mr, [-8]);
    assert.equal(toolbar.childrenList[1].id, "workspace-title");
    assert.deepEqual(toolbar.childrenList[1].styles.ml, [4]);
    const actions = find(toolbar, "toolbar-actions");
    assert.deepEqual(actions.childrenList[1].childrenList.map(el => el.id),
      ["tab-new", "toolbar-action-divider", "sidebar-toggle", "inspector-toggle", "toolbar-settings-divider", "settings"]);
    const toggle = find(actions, "sidebar-toggle");
    assert.equal(find(toolbar, "sidebar-toggle"), toggle);
    assert.deepEqual(toggle.styles.size, [24]);
  }
  ui.sidebar.hidden = true;
  ui.fullscreen = true;
  assert.deepEqual(ui.node("traffic-room").styles.w, [0]);
  ui.fullscreen = false;
  ui.platform = "windows";
  assert.deepEqual(ui.node("traffic-room").styles.w, [0]);
});

test("New Tab dismisses its hint and opens a content-sized popup at the button", async () => {
  const ui = await fixture();
  ui.data.set("echo-new-menu.agents", { "This Mac": [] });
  assert.deepEqual(ui.node("toolbar-controls").childrenList.map(node => node.id),
    ["toolbar-actions"]);
  const actions = ui.node("toolbar-actions");
  assert.deepEqual(actions.styles.rounded, [12]);
  assert.equal(actions.styles.shadow_sm, undefined);
  const group = actions.childrenList[1];
  const divider = group.childrenList[1];
  assert.deepEqual(divider.styles.w, [1]);
  assert.deepEqual(divider.styles.h, [14]);
  assert.deepEqual(divider.styles.bg, ["#border"]);
  assert.deepEqual(find(group, "toolbar-settings-divider").styles, divider.styles);
  const button = ui.node("tab-new");
  assert.ok(find(button, "hint-tab-new-New Tab"));
  button.handlers.on_mouse_down({ bounds: { x: 900, y: 10, width: 24, height: 24 } }, ui.cx);
  assert.equal(ui.stop, 1);
  assert.equal(find(ui.node("tab-new"), "hint-tab-new-New Tab"), undefined);
  button.handlers.on_click({}, ui.cx);
  const spec = { mod: "echo-new-menu", kind: "popup", frame: "none", width: 260, height: 200, props: { agents: [], failed: false } };
  assert.deepEqual(ui.overlays, [{ ...spec, at: { x: 664, y: 38 } }]);
  for (const keystroke of ["enter", "space"]) button.handlers.on_key_down({ keystroke }, ui.cx);
  assert.deepEqual(ui.overlays.slice(1), [{ ...spec, at: { x: 655, y: 35 } }, { ...spec, at: { x: 655, y: 35 } }]);
  assert.deepEqual([group.styles.px, group.styles.gap, divider.styles.mx], [[3], [2], [1]]);
  for (const id of ["tab-new", "sidebar-toggle", "inspector-toggle", "settings"]) {
    const { styles } = ui.node(id);
    assert.deepEqual([styles.size, styles.rounded], [[24], [9]]);
  }
  assert.deepEqual(group.styles.h, [30]);
  ui.windowButtons = true;
  ui.look.zoom = 2;
  button.handlers.on_key_down({ keystroke: "enter" }, ui.cx);
  assert.deepEqual(ui.overlays.at(-1).at, { x: 66, y: 35 });
  for (const id of ["minimize", "maximize", "close"]) {
    const { styles } = ui.node(id);
    assert.deepEqual([styles.size, styles.rounded], [[24], [12]]);
  }
});

test("workspace title remains when the last request clears", async () => {
  const ui = await fixture();
  assert.match(strings(ui.node("workspace-title")), /Scratch A.*main · This Mac/);
  assert.equal(strings(ui.node("needs-you")).trim(), "1");
  ui.agents.length = 0;
  const fadingPill = ui.node("needs-you-glass");
  assert.deepEqual(fadingPill.styles.opacity, [0]);
  assert.equal(fadingPill.transitions.opacity.duration, 100);
  ui.timers.at(-1).cb(ui.cx);
  assert.equal(ui.node("needs-you"), undefined);
  assert.equal(ui.node("needs-you-glass"), undefined);
  ui.space.active = false;
  ui.spaces.push({ id: "b", active: true, name: "Scratch B" });
  assert.match(strings(ui.node("workspace-title")), /Scratch B/);
  assert.deepEqual(ui.titles, ["Scratch A", "Scratch B"]);
});

test("toolbar presses bloom at the pointer in the owning capsule and fade", async () => {
  const ui = await fixture();
  ui.look.zoom = 2;
  const light = id => find(ui.node(id), `${id}-press-light`);
  const bloom = id => find(light(id), `${id}-press-light-bloom`);
  ui.node("settings").handlers.on_hover(true, ui.cx);
  assert.ok(toolbarCapsules.every(id => !light(id)));

  const press = (button, capsule, event, x) => {
    ui.node(button).handlers.on_mouse_down(event, ui.cx);
    assert.ok(toolbarCapsules.filter(id => id !== capsule).every(id => !light(id)));
    assert.deepEqual(light(capsule).styles.rounded, [capsule === "toolbar-actions" ? 12 : 15]);
    assert.deepEqual(light(capsule).styles.overflow_hidden, []);
    assert.deepEqual([bloom(capsule).styles.left, bloom(capsule).styles.w, bloom(capsule).styles.opacity], [[x - 14], [28], [1]]);
  };
  press("tab-new", "toolbar-actions", { position: { x: 140 }, bounds: { x: 100, width: 48 } }, 23);
  const replacedTimers = ui.timers.slice(-2);
  for (const [button, x] of [["tab-new", 7], ["sidebar-toggle", 38], ["inspector-toggle", 64], ["settings", 95]]) {
    press(button, "toolbar-actions", { local_position: { x: 8 } }, x);
  }
  assert.ok(replacedTimers.every(timer => timer.cancelled));
  press("needs-you", "needs-you-glass", { bounds: { width: 84 } }, 24);
  const [fade, clear] = ui.timers.slice(-2);
  assert.deepEqual([fade.ms, clear.ms], [45, 265]);
  fade.cb(ui.cx);
  const fading = bloom("needs-you-glass");
  assert.deepEqual([fading.styles.w, fading.styles.opacity], [[48], [0]]);
  assert.equal(fading.transitions.opacity.duration, 220);
  clear.cb(ui.cx);
  assert.equal(bloom("needs-you-glass"), undefined);

  ui.data.set(ui.systemKey, { reduceMotion: true });
  ui.node("settings").handlers.on_mouse_down({}, ui.cx);
  assert.equal(bloom("toolbar-actions"), undefined);
  ui.data.delete(ui.systemKey);
  press("settings", "toolbar-actions", {}, 103);
  const pending = ui.timers.slice(-2);
  ui.chrome.close();
  assert.ok(pending.every(timer => timer.cancelled));
});

test("toolbar actions use one tab stop and rove on arrows, Home, End, focus and click", async () => {
  const ui = await fixture();
  const ids = ["tab-new", "sidebar-toggle", "inspector-toggle", "settings"];
  let focused;
  for (const id of ids) {
    const handle = ui.chrome.controlFocus.get(id);
    handle.focus = () => { focused = id; };
    handle.is_focused = () => focused === id;
  }
  const active = () => ids.filter(id => ui.node(id).styles.tab_stop[0]);
  assert.deepEqual(ui.node("toolbar-actions").styles.role, ["toolbar"]);
  assert.deepEqual(active(), ["tab-new"]);
  ui.chrome.controlFocus.get("tab-new").focus();
  for (const [keystroke, expected] of [["left", "settings"], ["right", "tab-new"], ["right", "sidebar-toggle"],
    ["end", "settings"], ["home", "tab-new"]]) {
    const before = ui.stop;
    ui.node(focused).handlers.on_key_down({ keystroke }, ui.cx);
    assert.equal(focused, expected);
    assert.deepEqual(active(), [expected]);
    assert.equal(ui.stop, before + 1);
  }
  assert.deepEqual(ui.commands, []);
  ui.chrome.controlFocus.get("inspector-toggle").focus();
  assert.deepEqual(active(), ["inspector-toggle"]);
  ui.node("settings").handlers.on_click({}, ui.cx);
  assert.deepEqual(active(), ["settings"]);
  assert.deepEqual(ui.commands, [["app.settings", undefined]]);
  assert.deepEqual(ui.node("needs-you").styles.tab_stop, [true]);
});

function measure(frame) {
  const { styles, transitions, springs } = find(frame, "inspector-tab-selection");
  return { left: styles.left[0], width: styles.w[0], opacity: styles.opacity[0], policies: plain({ ...springs, ...transitions }) };
}

const motion = duration => ({ duration, easing: "ease-out" });
const transition = duration => ({ left: motion(duration), width: motion(duration), top: motion(duration), height: motion(duration) });
const segmentSpring = { response: 230, damping: 1.0 };
const liftSpring = { response: 170, damping: 0.84 };
const selectionSprings = { left: segmentSpring, width: segmentSpring, top: liftSpring, height: liftSpring };
const drawerSpring = { response: 290, damping: 0.86 };
const recordKey = "echo.inspector-records";
const phaseKey = "echo.inspector-motion";
const supplemental = (id, inspectorTitle, inspectorIcon) => ({
  id, type: "block", content: { props: { inspectorTitle, inspectorIcon } },
});

test("sidebar and inspector use independent glyphs and an open inspector has no nested fill", async () => {
  const ui = await fixture();
  const { node, cx } = ui;
  const iconRoot = "mods/echo-chrome/icons";
  const sidebar = () => node("sidebar-toggle");
  const inspector = () => node("inspector-toggle");
  assert.equal(sidebar().childrenList[0].icon, `${iconRoot}/panel-left-filled.svg`);
  assert.deepEqual(sidebar().styles.text_color, ["#foreground"]);
  assert.deepEqual(sidebar().styles.aria_selected, [true]);
  assert.ok(find(sidebar(), "hint-sidebar-toggle-Hide Sidebar (⌘B)"));
  assert.equal(inspector().childrenList[0].icon, `${iconRoot}/panel-right.svg`);
  assert.deepEqual(inspector().styles.text_color, ["#muted"]);
  ui.data.set(recordKey, { a: { open: false, view: "source-control" } });
  inspector().handlers.on_click({}, cx);
  assert.deepEqual(ui.commands, [
    ["layout.select", { stack: "inspector-body", child: "source-control" }],
    ["layout.show", { id: "inspector" }],
  ]);
  assert.equal(inspector().styles.bg, undefined);
  assert.equal(inspector().childrenList[0].icon, `${iconRoot}/panel-right-filled.svg`);
  sidebar().handlers.on_click({}, cx);
  ui.timers.at(-1).cb();
  assert.equal(sidebar().childrenList[0].icon, `${iconRoot}/panel-left.svg`);
  assert.deepEqual(sidebar().styles.text_color, ["#muted"]);
  assert.deepEqual(sidebar().styles.aria_selected, [false]);
  assert.ok(find(sidebar(), "hint-sidebar-toggle-Show Sidebar (⌘B)"));
  assert.equal(inspector().childrenList[0].icon, `${iconRoot}/panel-right-filled.svg`);
  assert.deepEqual(inspector().styles.text_color, ["#foreground"]);
  inspector().handlers.on_click({}, cx);
  const exit = ui.helpers.schedulePanelFinish(cx);
  inspector().handlers.on_click({}, cx);
  assert.equal(ui.data.get(phaseKey).kind, "enter");
  exit.cb();
  assert.equal(ui.inspector.hidden, false);
  assert.equal(ui.stack.active, "source-control");
});

test("show commands discover a new inspector mod and keep legacy commands active", async () => {
  const ui = await fixture();
  ui.stack.children.push(supplemental("notes"));
  await ui.dispatch("show-notes");
  assert.equal(ui.stack.active, "notes");
  assert.equal(ui.inspector.hidden, false);
  await ui.dispatch("show-files");
  assert.equal(ui.data.get(phaseKey).view, "files");
  await ui.dispatch("finish-panel");
  const finish = ui.timers.at(-1);
  finish.cb();
  assert.equal(ui.stack.active, "files");
  await ui.dispatch("toggle-inspector");
  assert.equal(ui.data.get(phaseKey).kind, "exit");
  await ui.dispatch("hide-inspector");
  assert.equal(ui.data.get(phaseKey).kind, "exit");
});

test("the Browser inspector opens through its palette command", async () => {
  const ui = await fixture();
  await ui.dispatch("show-browser");
  assert.equal(ui.stack.active, "browser");
  assert.equal(ui.inspector.hidden, false);
  const button = find(ui.renderHeader(), "inspector-tab-browser");
  assert.deepEqual(button.styles.role, ["tab"]);
  assert.ok(find(button, "hint-browser-Browser"));
});

test("Open Browser in Tab creates or selects the browser in the active space", async () => {
  const ui = await fixture();
  const mod = "echo-browser";
  ui.panes.push({ mod, tab: "other-space" });
  await ui.dispatch("show-browser");
  await ui.dispatch("open-browser-tab");
  assert.deepEqual(ui.commands.at(-1), ["tab.new", { space: "a", name: "Browser", mod }]);
  assert.notEqual(ui.data.get(phaseKey)?.kind, "exit", "the inspector's page list stays beside the tab");
  assert.equal(ui.inspector.hidden, false);
  ui.space.tabs.push({ id: "existing" });
  ui.panes.push({ mod, tab: "existing", pane: "browser" });
  await ui.dispatch("open-browser-tab");
  assert.deepEqual(ui.commands.slice(-2), [["tab.select", { id: "existing" }], ["pane.focus", { pane: "browser" }]]);
});

test("Open Browser in Tab preserves visible splits and reveals Browser behind a zoomed sibling", async () => {
  const ui = await fixture();
  ui.space.tabs.push({ id: "split" }, { id: "other" });
  const browser = { mod: "echo-browser", tab: "split", pane: "browser" };
  const terminal = { tab: "split", pane: "shell" };
  ui.panes.push(browser, terminal, { tab: "other", pane: "other-shell", zoomed: true });
  for (const zoomed of [null, browser, terminal]) {
    browser.zoomed = zoomed === browser;
    terminal.zoomed = zoomed === terminal;
    ui.commands.length = 0;
    await ui.dispatch("open-browser-tab");
    assert.deepEqual(ui.commands, [
      ["tab.select", { id: "split" }],
      [terminal.zoomed ? "pane.zoom" : "pane.focus", { pane: "browser" }],
    ]);
  }
});

test("two and three expanded inspector items fill the track and center their full labels", async () => {
  const ui = await fixture();
  ui.stack.children = ui.stack.children.filter(child => child.id !== "browser");
  ui.inspector.hidden = false;
  const header = ui.renderHeader();
  const outer = find(header, "hig-inspector-tabs"), track = find(header, "inspector-tab-track");
  assert.equal(find(header, "inspector-close"), undefined);
  assert.deepEqual(outer.styles.px, [10]);
  assert.deepEqual(outer.styles.pt, [4]);
  assert.deepEqual(outer.styles.pb, [8]);
  assert.deepEqual(track.styles.w_full, []);
  assert.deepEqual(track.styles.h, [28]);
  const rail = find(header, "inspector-tab-rail");
  assert.equal(rail.childrenList[0].id, "inspector-tab-selection");
  assert.equal(rail.childrenList.length, 3);
  assert.equal(rail.styles.overflow_x_scroll, undefined);
  assert.deepEqual(rail.styles.w_full, []);
  const files = find(rail, "inspector-tab-files"), graph = find(rail, "inspector-tab-source-control");
  for (const [button, id, label] of [
    [files, "files", "Files"], [graph, "source-control", "Source Control"],
  ]) {
    assert.deepEqual(button.styles.w, [163]);
    assert.deepEqual(button.styles.justify_center, []);
    assert.deepEqual(button.styles.px, [9]);
    assert.deepEqual(button.styles.gap, [5]);
    assert.deepEqual(find(button, `hint-${id}-${label}`).styles.tooltip, [label]);
    assert.deepEqual(button.styles.role, ["tab"]);
    assert.match(strings(button), new RegExp(label));
  }
  assert.equal(selected(files), false);
  assert.equal(files.styles.hover, undefined);
  const paint = element();
  graph.styles.hover[0](paint);
  assert.deepEqual(paint.styles.bg, ["#hover"]);
  const resize = outer.handlers.on_size_change;
  resize({ width: 353 }, ui.cx);
  const oddWidths = find(ui.renderHeader(), "inspector-tab-rail").childrenList.slice(1).map(tab => tab.styles.w[0]);
  assert.deepEqual(plain(oddWidths), [164, 163]);
  resize({ width: 352 }, ui.cx);
  ui.stack.children.push(supplemental("notes", "Notes", "custom-notes.svg"));
  const triple = find(ui.renderHeader(), "inspector-tab-rail");
  const notes = find(triple, "inspector-tab-notes");
  const widths = triple.childrenList.slice(1).map(tab => tab.styles.w[0]);
  assert.equal(widths.reduce((sum, width) => sum + width, 4), 328);
  assert.ok(widths[1] >= 123, "the longest label needs more than an equal third");
  assert.match(strings(triple), /Files.*Source Control.*Notes/);
  assert.match(strings(notes), /Notes/);
  assert.equal(notes.childrenList[0].icon, "custom-notes.svg");
  assert.deepEqual(notes.styles.justify_center, []);
  const notesKey = notes.handlers.on_key_down;
  notesKey({ keystroke: "space", is_held: true }, ui.cx);
  assert.equal(ui.commands.length, 0);
  notesKey({ keystroke: "enter" }, ui.cx);
  assert.equal(ui.data.get(phaseKey).view, "notes");
});

test("five inspector tabs use snug active and compact inactive widths and many tabs scroll", async () => {
  const ui = await fixture();
  ui.stack.children = ui.stack.children.filter(child => child.id !== "browser");
  ui.inspector.hidden = false;
  ui.stack.active = "source-control";
  ui.stack.children.push(supplemental("release_notes"), supplemental("activity"), supplemental("timeline"));
  let frame = ui.renderHeader();
  const active = find(frame, "inspector-tab-source-control");
  assert.deepEqual(active.styles.w, [123]);
  assert.deepEqual(find(frame, "inspector-tab-track").styles.w_full, []);
  const inactiveWidths = [];
  for (const [id, label] of [["files", "Files"], ["release_notes", "Release Notes"], ["activity", "Activity"], ["timeline", "Timeline"]]) {
    const inactive = find(frame, `inspector-tab-${id}`);
    inactiveWidths.push(inactive.styles.w[0]);
    assert.deepEqual(inactive.styles.justify_center, []);
    assert.deepEqual(find(inactive, `hint-${id}-${label}`).styles.tooltip, [label]);
    assert.doesNotMatch(strings(inactive), new RegExp(label));
  }
  assert.deepEqual(inactiveWidths, [50, 49, 49, 49]);
  assert.equal(inactiveWidths.reduce((sum, width) => sum + width, active.styles.w[0] + 8), 328);
  assert.equal(find(frame, "inspector-tab-release_notes").childrenList[0].icon, "mods/echo-icons/ui/layers.svg");

  ui.stack.children.push(...Array.from({ length: 5 }, (_, i) => supplemental(`mod-${i}`)));
  ui.stack.active = "mod-4";
  frame = ui.renderHeader();
  const rail = find(frame, "inspector-tab-rail");
  assert.ok(rail.styles.overflow_x_scroll);
  assert.ok(rail.styles.track_scroll);
  assert.deepEqual(find(frame, "inspector-tab-files").styles.w, [30]);
  assert.equal(ui.scrolls.at(-1), 10);
});

test("pressing an inspector tab stops mouse-down propagation and dismisses its hint until hover leaves", async () => {
  const ui = await fixture();
  ui.inspector.hidden = false;
  const tab = () => find(ui.renderHeader(), "inspector-tab-source-control");
  const hint = () => find(tab(), "hint-source-control-Source Control");
  assert.deepEqual(hint().styles.tooltip, ["Source Control"]);
  assert.equal(tab().styles.tooltip, undefined);
  assert.deepEqual(tab().styles.tab_stop, [true]);
  assert.ok(tab().styles.track_focus[0]);
  const keyboardStyle = element();
  tab().styles.focus[0](keyboardStyle);
  assert.ok(keyboardStyle.styles.border_color);

  ui.pointer = { x: 15, y: 15 };
  tab().handlers.on_mouse_down({ bounds: { x: 0, y: 0, width: 60, height: 24 } }, ui.cx);
  assert.equal(ui.stop, 1);
  assert.deepEqual(ui.commands, []);
  assert.equal(hint(), undefined);
  ui.timers.at(-1).cb(ui.cx);
  assert.equal(hint(), undefined);
  tab().handlers.on_click({}, ui.cx);
  assert.equal(ui.data.get(phaseKey).view, "source-control");
  tab().handlers.on_hover(true, ui.cx);
  assert.equal(hint(), undefined);
  ui.pointer = { x: 75, y: 15 };
  ui.header.tabHintTimer.cb(ui.cx);
  assert.ok(hint());
  for (const keystroke of ["enter", "space"]) {
    tab().handlers.on_key_down({ keystroke, is_held: true }, ui.cx);
    assert.ok(hint());
    tab().handlers.on_key_down({ keystroke }, ui.cx);
    assert.equal(hint(), undefined);
    tab().handlers.on_hover(false, ui.cx);
  }
});

test("segmented selection glides on a tab switch and snaps at structural changes and resizing", async () => {
  const ui = await fixture();
  ui.stack.children = ui.stack.children.filter(child => child.id !== "browser");
  const paint = () => measure(ui.renderHeader());
  const closed = paint();
  assert.deepEqual(closed, { left: 0, width: 0, opacity: 0, policies: transition(0) });
  ui.inspector.hidden = false;
  const files = paint();
  assert.equal(files.opacity, 1);
  assert.deepEqual(files.policies, transition(0));
  const pill = find(ui.renderHeader(), "inspector-tab-selection");
  assert.deepEqual(pill.styles.border_1, []);
  assert.deepEqual(pill.styles.border_color, ["#ffffff2a"]);
  assert.deepEqual(pill.styles.shadow_sm, []);
  assert.deepEqual(pill.styles.rounded, [12]);
  assert.deepEqual(pill.styles.absolute, []);
  assert.equal(pill.styles.relative, undefined);
  ui.stack.active = "source-control";
  const source = paint();
  assert.equal(source.left, files.width + 2);
  assert.equal(source.width, files.width);
  assert.deepEqual(source.policies, selectionSprings);
  assert.deepEqual(paint(), source, "the spring policy survives rerender");
  ui.stack.children.push(supplemental("release-notes"));
  const three = paint();
  assert.deepEqual(three.policies, transition(0));
  const resize = width => find(ui.renderHeader(), "hig-inspector-tabs").handlers.on_size_change({ width }, ui.cx);
  resize(292);
  const compact = ui.renderHeader();
  assert.deepEqual(measure(compact).policies, transition(0));
  assert.deepEqual(plain(find(compact, "inspector-tab-files").transitions.width), motion(0));
  assert.equal(measure(compact).left, find(compact, "inspector-tab-files").styles.w[0] + 2);
  assert.notEqual(measure(compact).left, three.left);
  assert.notEqual(measure(compact).width, three.width);
  assert.deepEqual(paint().policies, selectionSprings);
  resize(352);
  const expanded = paint();
  assert.deepEqual(expanded.policies, transition(0));
  assert.equal(expanded.left, three.left);
  ui.space.active = false;
  ui.spaces.push({ id: "b", active: true, name: "Scratch B" });
  ui.stack.active = "files";
  assert.deepEqual(paint().policies, transition(0));
  ui.data.set(ui.systemKey, { reduceMotion: true });
  ui.stack.active = "source-control";
  assert.deepEqual(paint().policies, transition(0));
  ui.inspector.hidden = true;
  assert.deepEqual(paint(), closed);
});

test("the inspector landing rim peaks for 65 ms and then fades for 240 ms", async () => {
  const ui = await fixture();
  ui.inspector.hidden = false;
  const rim = () => find(ui.renderHeader(), "inspector-pill-boost");
  assert.deepEqual(rim().styles.opacity, [0]);
  ui.stack.active = "source-control";
  assert.deepEqual(rim().styles.opacity, [1]);
  assert.equal(rim().transitions.opacity.duration, 0);
  const first = ui.timers.at(-1);
  assert.equal(first.ms, 65);
  ui.stack.active = "browser";
  assert.deepEqual(rim().styles.opacity, [1]);
  assert.ok(first.cancelled);
  first.cb(ui.cx);
  assert.deepEqual(rim().styles.opacity, [1]);

  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(rim().styles.opacity, [0]);
  assert.equal(rim().transitions.opacity.duration, 240);
  ui.stack.active = "files";
  assert.deepEqual(rim().styles.opacity, [1]);
  const pending = ui.timers.at(-1);
  ui.header.close();
  assert.ok(pending.cancelled);
});

test("inspector scrubbing lifts, interpolates unequal segments and commits once on window release", async () => {
  const ui = await fixture();
  ui.inspector.hidden = false;
  ui.look.zoom = 2;
  const rail = () => find(ui.renderHeader(), "inspector-tab-rail");
  const pill = () => find(rail(), "inspector-tab-selection");
  const tabs = rail().childrenList.slice(1);
  const [files, source, browser] = tabs.map(item => item.styles.w[0]);
  assert.notEqual(files, source);
  const sourceLeft = files + 2, browserLeft = sourceLeft + source + 2;
  const sourceCenter = sourceLeft + source / 2;
  const point = x => ({ position: { x: 100 + 2 * x }, local_position: { x: 2 * x }, pressed_button: "left" });
  const move = x => rail().handlers.on_window_mouse_move(point(x), ui.cx);
  const release = x => rail().handlers.on_window_mouse_up(point(x), ui.cx);
  tabs[1].handlers.on_mouse_down({ position: point(sourceCenter).position,
    local_position: { x: source }, bounds: { x: point(sourceLeft).position.x, width: 2 * source } }, ui.cx);
  const pressed = pill();
  assert.deepEqual([pressed.styles.top, pressed.styles.h, pressed.styles.rounded], [[-1], [26], [13]]);
  assert.deepEqual(pressed.styles.shadow_md, []);
  assert.deepEqual(find(pressed, "inspector-pill-boost").styles.opacity, [1]);
  assert.deepEqual(plain(pressed.springs.top), liftSpring);
  assert.deepEqual(plain(pressed.springs.height), liftSpring);
  assert.equal(rail().styles.overflow_hidden, undefined);
  assert.equal(find(ui.renderHeader(), "inspector-tab-track").styles.overflow_hidden, undefined);

  move(sourceCenter - 3.9);
  assert.deepEqual(pill().styles.left, [0]);
  move(sourceCenter - 4);
  assert.ok(pill().styles.left[0] > 0);
  move((files / 2 + sourceCenter) / 2);
  const dragging = pill();
  assert.deepEqual([dragging.styles.left, dragging.styles.w], [[sourceLeft / 2], [(files + source) / 2]]);
  assert.deepEqual(plain(dragging.springs.left), { response: 90, damping: 0.98 });
  assert.deepEqual(plain(dragging.springs.width), plain(dragging.springs.left));
  move(-20);
  assert.deepEqual([pill().styles.left, pill().styles.w], [[0], [files]]);
  move(browserLeft + browser + 20);
  assert.deepEqual([pill().styles.left, pill().styles.w], [[browserLeft], [browser]]);
  move(sourceCenter);
  assert.deepEqual(ui.commands, []);
  release(browserLeft + browser + 20);
  tabs[1].handlers.on_click({}, ui.cx);
  assert.equal(ui.data.get(phaseKey).view, "browser");
  assert.deepEqual(ui.commands, [["echo-chrome.finish-panel", undefined]]);
  const landed = pill();
  assert.deepEqual([landed.styles.top, landed.styles.h], [[0], [24]]);
  assert.deepEqual(plain(landed.springs.left), segmentSpring);
  assert.deepEqual(find(landed, "inspector-pill-boost").styles.opacity, [1]);
});

test("a fast inspector release selects the final tab with or without a press redraw", async () => {
  for (const redraw of [false, true]) {
    const ui = await fixture();
    ui.inspector.hidden = false;
    const rail = () => find(ui.renderHeader(), "inspector-tab-rail");
    const idle = rail().handlers;
    assert.equal(idle.on_window_mouse_move, undefined);
    const point = x => ({ position: { x: x + 50 }, bounds: { x: 50 } });
    idle.on_mouse_down(point(20), ui.cx);
    const release = redraw ? rail().handlers.on_window_mouse_up : idle.on_window_mouse_up;
    release(point(300), ui.cx);
    assert.equal(ui.header.inspectorScrub, null);
    assert.equal(rail().handlers.on_window_mouse_move, undefined);
    idle.on_window_mouse_up(point(20), ui.cx);
    assert.equal(ui.data.get(phaseKey).view, "browser");
    assert.deepEqual(ui.commands, [["echo-chrome.finish-panel", undefined]]);
  }
});

test("inspector scrubbing works with Browser keyboard focus and cancels on external deactivation", async () => {
  for (const deactivate of [false, true]) {
    const ui = await fixture();
    ui.inspector.hidden = false;
    ui.windowActive = false;
    ui.data.set("echo-browser.has-keyboard", true);
    const rail = () => find(ui.renderHeader(), "inspector-tab-rail").handlers;
    const point = x => ({ position: { x }, bounds: { x: 0 }, pressed_button: "left" });
    rail().on_mouse_down(point(20), ui.cx);
    assert.ok(ui.header.inspectorScrub?.pressed);
    rail().on_window_mouse_move(point(300), ui.cx);
    assert.ok(ui.header.inspectorScrub.dragging);
    if (deactivate) ui.data.delete("echo-browser.has-keyboard");
    rail().on_window_mouse_up(point(300), ui.cx);
    assert.equal(ui.header.inspectorScrub, null);
    if (deactivate) assert.deepEqual(ui.commands, []);
    else assert.equal(ui.data.get(phaseKey).view, "browser");
  }
});

test("inspector scrubbing respects rail scrolling, window deactivation and Reduce Motion", async () => {
  const ui = await fixture();
  ui.inspector.hidden = false;
  ui.inspector.size.px = 144;
  ui.stack.children.push(supplemental("notes"));
  ui.header.tabScroll.offset = () => ({ x: 32 });
  const rail = () => find(ui.renderHeader(), "inspector-tab-rail");
  const selection = () => find(rail(), "inspector-tab-selection");
  const point = x => ({ position: { x: x + 50 }, bounds: { x: 50 }, pressed_button: "left" });
  assert.ok(rail().styles.overflow_x_scroll);
  rail().handlers.on_mouse_down(point(40), ui.cx);
  rail().handlers.on_window_mouse_move(point(90), ui.cx);
  assert.ok(selection().styles.left[0] > 100);
  ui.windowActive = false;
  assert.equal(rail().handlers.on_window_mouse_move, undefined);
  rail().handlers.on_window_mouse_up(point(90), ui.cx);
  assert.deepEqual(selection().styles.top, [0]);
  assert.deepEqual(ui.commands, []);

  ui.windowActive = true;
  rail().handlers.on_mouse_down(point(40), ui.cx);
  rail().handlers.on_window_mouse_move(point(90), ui.cx);
  const release = rail().handlers.on_window_mouse_up;
  ui.data.set(ui.systemKey, { reduceMotion: true });
  release(point(90), ui.cx);
  assert.deepEqual(ui.commands, []);
  const tab = find(rail(), "inspector-tab-browser");
  tab.handlers.on_mouse_down(point(90), ui.cx);
  assert.equal(rail().handlers.on_window_mouse_move, undefined);
  rail().handlers.on_window_mouse_up(point(110), ui.cx);
  assert.deepEqual(selection().styles.h, [24]);
  assert.deepEqual(ui.commands, []);
  tab.handlers.on_click({}, ui.cx);
  assert.equal(ui.data.get(phaseKey).view, "browser");
  assert.deepEqual(find(selection(), "inspector-pill-boost").styles.opacity, [0]);
});

test("two glass parts paint borderless sibling layers with complementary corners", async () => {
  const ui = await fixture();
  const { GlassTransition, palette } = ui.helpers;
  const draw = part => new GlassTransition().render(part, element(), palette(), 18, "fill", part);
  const edge = (frame, part) => find(frame, `${part}-edge-live`).childrenList[0];
  let top = draw("top"), bottom = draw("bottom");
  assert.deepEqual(find(top, "top-fill-live").styles.rounded_t, [18]);
  assert.deepEqual(find(bottom, "bottom-fill-live").styles.rounded_b, [18]);
  const rim = (frame, part) => edge(frame, part).childrenList[0];
  for (const [frame, part] of [[top, "top"], [bottom, "bottom"]]) {
    const layer = edge(frame, part);
    for (const side of ["1", "t", "b", "l", "r"]) assert.equal(layer.styles[`border_${side}`], undefined);
    assert.deepEqual(layer.styles.inset_0, []);
    assert.equal(layer.childrenList.length, 3);
    assert.deepEqual(rim(frame, part).childrenList, []);
    assert.deepEqual(rim(frame, part).styles.inset_0, []);
  }
  assert.deepEqual(rim(top, "top").styles.border_color, ["#ffffff1c"]);
  assert.deepEqual(edge(top, "top").childrenList[1].gradient, [180, "#ffffff36", "#ffffff00"]);
  assert.deepEqual(edge(top, "top").childrenList[2].styles.h, [1]);
  assert.deepEqual(edge(top, "top").childrenList[2].styles.top, [0]);
  assert.equal(rim(top, "top").styles.border_b, undefined);
  assert.equal(rim(bottom, "bottom").styles.border_t, undefined);
  assert.deepEqual(edge(bottom, "bottom").childrenList[2].gradient, [90, "#a8ccff00", "#a8ccff1c"]);
  assert.deepEqual(find(top, "top-fill-live").styles.bg, find(bottom, "bottom-fill-live").styles.bg);
  for (const [frame, part] of [[top, "top"], [bottom, "bottom"]]) {
    const arc = edge(frame, part).childrenList[1];
    assert.equal(edge(draw(part), part).childrenList[1].path, arc.path, "the same radius reuses its arc");
    const otherRadius = new GlassTransition().render(part, element(), palette(), 12, "fill", part);
    assert.notEqual(edge(otherRadius, part).childrenList[1].path, arc.path);
  }

  ui.data.set(ui.systemKey, { increaseContrast: true });
  top = rim(draw("top"), "top").styles;
  bottom = rim(draw("bottom"), "bottom").styles;
  assert.deepEqual([top.border_t, top.border_l, top.border_r, top.border_b], [[1], [1], [1], undefined]);
  assert.deepEqual([bottom.border_t, bottom.border_l, bottom.border_r, bottom.border_b], [undefined, [1], [1], [1]]);
});

test("inspector top and bottom seed and fade together without right-edge clipping while the header stays opaque in a view switch", async () => {
  const ui = await fixture();
  const { InspectorSurface, palette } = ui.helpers;
  const top = new InspectorSurface(), bottom = new InspectorSurface();
  ui.inspector.hidden = false;
  const draw = () => [
    top.render(element(), "inspector-tabs", palette(), { part: "top" }),
    bottom.render(element(), "files", palette(), { part: "bottom" }),
  ];
  const phase = (kind, serial, seed = false, from = undefined) => ui.data.set(phaseKey,
    { kind, serial, seed, view: "files", space: "a", at: Date.now(), ...(from === undefined ? {} : { from }) });
  const surfaces = frames => frames.map(frame => find(frame, "hig-inspector-surface"));
  const state = frames => surfaces(frames).map(s => [s.styles.left[0], s.styles.opacity[0], s.springs.left, s.transitions.opacity.duration]);
  phase("enter", 1, true, 0);
  let frames = draw();
  assert.deepEqual(state(frames), [[0, 0.28, undefined, 0], [0, 0.28, undefined, 0]]);
  const writes = [];
  const set = ui.data.set.bind(ui.data);
  ui.data.set = (key, value) => { writes.push(key); return set(key, value); };
  find(frames[1], "inspector-motion-1").handlers.on_size_change({}, ui.cx);
  for (const timer of ui.timers) timer.cb(ui.cx);
  assert.deepEqual(state(draw()), [[0, 0.28, undefined, 0], [0, 0.28, undefined, 0]]);
  find(frames[0], "inspector-tabs-motion-1").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  frames = draw();
  assert.deepEqual(state(frames), [[0, 1, undefined, 180], [0, 1, undefined, 180]]);
  assert.deepEqual(writes, [phaseKey]);
  phase("view", 2);
  frames = draw();
  assert.deepEqual(state(frames), [[0, 1, undefined, 55], [0, 1, undefined, 55]]);
  assert.deepEqual(frames.map(frame => find(frame, "hig-inspector-content").styles.opacity[0]), [1, 0]);
  phase("reveal", 3, true);
  frames = draw();
  assert.deepEqual(frames.map(frame => find(frame, "hig-inspector-content").styles.opacity[0]), [1, 0]);
  phase("exit", 4);
  writes.length = 0;
  frames = draw();
  assert.deepEqual(state(frames), [[0, 0, undefined, 140], [0, 0, undefined, 140]]);
  assert.deepEqual(writes, []);
  assert.deepEqual(ui.timers.map(timer => timer.ms), [0, 0]);
  // Reversing mid-exit preserves higher opacity (> 0.28) on the first seeded frame.
  phase("enter", 5, true, 0.62);
  assert.deepEqual(state(draw()), [[0, 0.62, undefined, 0], [0, 0.62, undefined, 0]]);
});

test("unchanged macOS preferences complete their next poll without repainting", async () => {
  const ui = await fixture();
  let notifies = 0;
  ui.cx.notify = () => notifies++;
  await ui.spawns[0](ui.cx);
  assert.equal(notifies, 1);
  ui.chrome.lastRead -= 30000;
  ui.chrome.syncSystem(ui.cx);
  await ui.spawns.at(-1)(ui.cx);
  assert.equal(notifies, 1);
});

test("Settings opens from the end of the actions pill and carries the update dot", async () => {
  const ui = await fixture();
  const group = ui.node("toolbar-controls").childrenList.at(-1);
  assert.equal(group.id, "toolbar-actions");
  const settings = find(group, "settings");
  settings.handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.commands.at(-1), ["app.settings", undefined]);
  assert.equal(find(settings, "update-badge-live").styles.bg, undefined);
  ui.ready = true;
  const rendered = ui.node("settings");
  assert.deepEqual(find(rendered, "update-badge-live").styles.bg, ["#blocked"]);
  assert.ok(find(rendered, "update-badge-previous"));
});

test("Sidebar reverses its pending hide and does not resize the titlebar", async () => {
  const ui = await fixture();
  ui.chrome.toggleSidebar(ui.cx);
  const [cancelled] = ui.timers;
  assert.equal(cancelled.ms, 140);
  ui.chrome.toggleSidebar(ui.cx);
  assert.equal(cancelled.cancelled, true);
  cancelled.cb();
  assert.deepEqual(ui.commands, []);
  ui.data.set(ui.systemKey, { reduceMotion: true });
  ui.chrome.toggleSidebar(ui.cx);
  const hide = ui.timers.at(-1);
  assert.equal(hide.ms, 100);
  hide.cb();
  ui.chrome.toggleSidebar(ui.cx);
  assert.deepEqual(ui.commands, [["layout.hide", { id: "sidebar" }], ["layout.show", { id: "sidebar" }]]);
});

test("Chrome warms each active machine once and preserves other New Tab cache entries", async () => {
  const ui = await fixture(), key = "echo-new-menu.agents";
  ui.space.machine = null;
  ui.data.set(key, { saved: [{ key: "cached" }] });
  const initTasks = ui.spawns.length;
  ui.data.set("layout", "other");
  ui.render();
  assert.equal(ui.spawns.length, initTasks);
  ui.data.set("layout", "echo");
  ui.render();
  ui.render();
  assert.equal(ui.spawns.length, initTasks + 1);
  const local = ui.spawns.at(-1)(ui.cx);
  assert.deepEqual(ui.agentReads[0].options, { on: null });
  ui.space.machine = "remote";
  ui.render();
  ui.render();
  assert.equal(ui.spawns.length, initTasks + 2);
  const remote = ui.spawns.at(-1)(ui.cx);
  ui.agentReads[1].resolve([{ key: "remote-agent" }]);
  await remote;
  ui.agentReads[0].resolve([{ key: "local-agent" }]);
  await local;
  assert.deepEqual(plain(ui.data.get(key)), {
    saved: [{ key: "cached" }], remote: [{ key: "remote-agent" }], "": [{ key: "local-agent" }],
  });
  ui.render();
  ui.space.machine = null;
  ui.render();
  assert.equal(ui.spawns.length, initTasks + 2);
});

test("theme accents, elevated materials, and accessibility use the specified tokens", async () => {
  const ui = await fixture();
  const { palette, glassMaterial, glassSurface, field } = ui.helpers;
  const expected = {
    dark: ["#5f9be6", "#0a1524", "#262933", "#ff453a", "#313542", "#1f2128"],
    light: ["#2569cf", "#ffffff", "#ffffff", "#ff3b30", "#ffffff", "#f1f3f8"],
    "dark-contrast": ["#79b4f2", "#0b1626", "#34343c", "#ff6961", "#43444c", "#28282e"],
    "light-contrast": ["#1d5bbf", "#ffffff", "#ffffff", "#d70015", "#ffffff", "#ebedf2"],
  };
  const edges = { dark: "#ffffff2e", light: "#00000024", "dark-contrast": "#ffffff66" };
  const themeFiles = {
    dark: "echo-dark",
    light: "echo-light",
    "dark-contrast": "echo-contrast-dark",
    "light-contrast": "echo-contrast-light",
  };
  for (const [variant, values] of Object.entries(expected)) {
    const themeName = themeFiles[variant];
    Object.assign(ui.colors, JSON.parse(read(`../../../themes/${themeName}.json`)).colors);
    ui.look.theme = themeName;
    ui.data.set(ui.systemKey, { accent: null });
    const t = palette(), m = glassMaterial(t);
    assert.deepEqual([t.accent, t.accent_foreground, m.popover, m.danger, m.pillActive, m.fill], values);
    assert.deepEqual([t.solid, t.solid_foreground], values.slice(0, 2));
    const popover = glassSurface(element(), t, 18, "popover");
    assert.equal(popover.styles.border_1, undefined);
    const layer = popover.childrenList.at(-1), rim = layer.childrenList[0];
    assert.equal(layer.styles.border_1, undefined);
    assert.deepEqual(rim.styles.border_1, []);
    assert.deepEqual(rim.styles.border_color, [edges[variant] ?? t.border]);
    assert.deepEqual(rim.childrenList, []);
    assert.equal(layer.childrenList.length, variant.endsWith("-contrast") ? 1 : 5);
    assert.deepEqual(popover.styles.shadow_lg, []);
    const input = field(element(), t, true, { radius: 18 });
    assert.deepEqual([input.styles.rounded[0], input.styles.border[0], input.styles.border_color[0]],
      [18, 1.5, t.accent]);
    ui.data.set(ui.systemKey, { reduceTransparency: true });
    assert.equal(glassMaterial(palette()).popover, values[2].slice(0, 7));
    assert.equal(glassMaterial(palette()).fill, values[5]);
    assert.equal(glassMaterial(palette()).toolbar.length, 7);
  }

  ui.look.theme = "echo-light";
  Object.assign(ui.colors, JSON.parse(read("../../../themes/echo-light.json")).colors);
  for (const [accent, color, label] of [[-1, "#8e8e93", "#000000"], [0, "#ff3b30", "#ffffff"],
    [2, "#ffcc00", "#000000"], [4, "#007aff", "#ffffff"]]) {
    ui.data.set(ui.systemKey, { accent });
    assert.deepEqual([palette().accent, palette().accent_foreground], [color, label]);
  }
  ui.inspector.hidden = false;
  const pill = find(ui.renderHeader(), "inspector-tab-selection");
  assert.deepEqual(pill.styles.bg, ["#ffffff"]);
  assert.deepEqual(pill.styles.border_color, ["#00000018"]);
  assert.deepEqual(pill.styles.shadow_sm, []);

  ui.windowActive = false;
  const inactive = glassMaterial(palette());
  assert.deepEqual([inactive.fill, inactive.toolbar, inactive.popover, inactive.pillActive],
    ["#ebebeb", "#ebebeb", "#ebebeb", "#f9f9f9"]);
  assert.equal(glassSurface(element(), palette(), 18, "popover").styles.shadow_lg, undefined);
});

test("rounded glass surfaces keep every rectangular paint path between their corner radii", async () => {
  const ui = await fixture();
  const { GlassTransition, glassSurface, glassMaterial, glassLook, palette, crystalPill,
    spaceLens, attentionGlass, recessedTrack } = ui.helpers;

  function checkPaths(node, r) {
    if (Object.hasOwn(node, "path")) {
      const { styles, path } = node;
      if (path.kind === "stroke") {
        assert.equal(path.strokeWidth, 1);
        assert.deepEqual(styles.size, [r]);
      } else {
        assert.equal(path.kind, "fill");
        assert.equal(styles.inset_0, undefined);
        if (path.commands.some(([op]) => op === "arc_to")) {
          assert.deepEqual(styles.size, [r - 1]);
          assert.equal(styles.top?.[0] ?? styles.bottom?.[0], 1);
          assert.equal(styles.left?.[0] ?? styles.right?.[0], 1);
        } else {
          assert.deepEqual([styles.left, styles.right], [[r], [r]]);
          assert.ok(styles.h[0] === 1 || styles.h[0] === r - 1);
        }
      }
    }
    for (const child of node.childrenList) checkPaths(child, r);
  }

  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const t = palette(), material = glassMaterial(t);
    for (const kind of ["fill", "toolbar", "popover"]) {
      const content = element();
      const card = glassSurface(element(), t, 15, kind, el => el.child(content));
      assert.deepEqual(card.styles.rounded, [15]);
      assert.deepEqual(card.styles.bg, [material[kind]]);
      assert.equal(card.childrenList.at(-2), content);
      checkPaths(card, 15);
      for (const [part, rounding] of [["full", "rounded"], ["top", "rounded_t"], ["bottom", "rounded_b"]]) {
        const panelContent = element();
        const panel = new GlassTransition().render("panel", panelContent, t, 18, kind, part, true);
        const fill = find(panel, "panel-fill-live");
        assert.deepEqual(fill.styles[rounding], [18]);
        assert.deepEqual(fill.styles.bg, [material[kind]]);
        assert.equal(panel.childrenList[1], panelContent);
        checkPaths(panel, 18);
      }
    }
    checkPaths(crystalPill(element(), t, 14), 14);
    checkPaths(attentionGlass(element(), t), 12);
    checkPaths(spaceLens(element().rounded(8), glassLook(t)), 8);
    checkPaths(recessedTrack(element(), t, 14), 14);
  }
});

test("toolbar capsules share the toolbar material and native press and hover styles", async () => {
  const ui = await fixture();
  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const fill = ui.helpers.glassMaterial(ui.helpers.palette()).toolbar;
    for (const id of toolbarCapsules) {
      const capsule = ui.node(id);
      assert.deepEqual(capsule.styles.rounded, [id === "toolbar-actions" ? 12 : 15]);
      assert.deepEqual(find(capsule, id + "-fill-live").styles.bg, [fill]);
      const live = find(capsule, id + "-fill-live");
      assert.deepEqual(live.styles.hover[0](element()).styles.bg, [blend(dark ? "#ffffff0c" : "#ffffff38", fill)]);
      assert.deepEqual(live.styles.active[0](element()).styles.bg, [blend(dark ? "#ffffff18" : "#ffffff60", fill)]);
      assert.equal(capsule.handlers.on_hover, undefined);
      assert.equal(capsule.styles.border_1, undefined);
    }
    const badge = ui.node("needs-you");
    assert.deepEqual(badge.styles.bg, [dark ? "#d4b88216" : "#8f622b14"]);
    assert.deepEqual(badge.styles.border_1, []);
    assert.deepEqual(badge.styles.border_color, [dark ? "#d4b88238" : "#8f622b36"]);
    assert.deepEqual(badge.styles.hover[0](element()).styles.bg, [dark ? "#d4b88222" : "#8f622b20"]);
    assert.deepEqual(badge.styles.active[0](element()).styles.bg, [dark ? "#d4b88230" : "#8f622b2e"]);
    const cx = { notify() { assert.fail("hovering the badge must not repaint"); } };
    badge.handlers.on_hover(true, cx);
    badge.handlers.on_hover(false, cx);
    assert.ok(find(badge, "hint-needs-you-Needs you: Review changes"));
  }
});

test("recessed tracks and crystal lenses retain their geometry across accessibility modes", async () => {
  const ui = await fixture(), { GlassTransition, glassSurface, palette } = ui.helpers;
  for (const dark of [true, false]) for (const mode of ["regular", "inactive", "contrast", "theme-contrast", "solid"]) {
    ui.look.dark = dark;
    ui.windowActive = mode !== "inactive";
    ui.look.theme = mode === "theme-contrast" ? `echo-contrast-${dark ? "dark" : "light"}` : null;
    ui.data.set(ui.systemKey, { increaseContrast: mode === "contrast", reduceTransparency: mode === "solid" });
    const track = find(ui.renderHeader(), "inspector-tab-track");
    const pill = find(track, "inspector-tab-selection");
    const expectedTrack = mode === "contrast" || mode === "theme-contrast"
      ? (dark ? "#101013" : "#d6d9e0")
      : dark ? "#121318" : "#dfe3ec";
    assert.deepEqual(track.styles.bg, [expectedTrack]);
    assert.equal(track.styles.border_1, undefined);
    assert.deepEqual(pill.styles.border_1, []);
    assert.deepEqual(pill.styles.shadow_sm, mode !== "inactive" ? [] : undefined);
    assert.equal(track.childrenList[0].id, "inspector-tab-rail");
    if (mode === "regular") {
      assert.equal(pill.childrenList[0].childrenList.length, 3);
      assert.deepEqual([pill.childrenList[1].id, pill.childrenList[3].id], ["hig-inner-bevel", "inspector-pill-boost"]);
    } else {
      assert.deepEqual(pill.childrenList.map(child => child.id), mode === "solid" ? ["inspector-pill-boost"] : []);
      const t = palette();
      const panel = new GlassTransition().render("test", element(), t, 18, "fill");
      assert.equal(find(panel, "test-fill-live").childrenList.length, 0);
      assert.equal(glassSurface(element(), t, 18, "popover").childrenList.length, 1);
      for (const id of toolbarCapsules) {
        const capsule = ui.node(id);
        assert.equal(find(capsule, id + "-fill-live").styles.hover, undefined);
        assert.equal(find(capsule, id + "-fill-live").styles.active, undefined);
        assert.deepEqual(find(capsule, id + "-fill-live").styles.bg, [ui.helpers.glassMaterial(t).toolbar]);
      }
    }
  }
});

test("the cold toolbar launcher waits for the warmed list and sizes its frozen snapshot", async () => {
  const ui = await fixture();
  ui.space.machine = null;
  const button = ui.node("tab-new");
  button.handlers.on_click({}, ui.cx);
  const wait = ui.timers.at(-1);
  assert.equal(wait.ms, 350);
  assert.deepEqual(ui.overlays, []);
  const discovery = ui.spawns.at(-1)(ui.cx);
  ui.agentReads[0].resolve(Array.from({ length: 5 }, (_, i) => ({ key: String(i), installed: true })));
  await discovery;
  assert.equal(ui.overlays[0].height, 320);
  assert.equal(ui.overlays[0].props.agents.length, 5);
  assert.equal(wait.cancelled, true);
  wait.cb();
  assert.equal(ui.overlays.length, 1);

  ui.space.machine = "Slow";
  ui.node("tab-new").handlers.on_click({}, ui.cx);
  const late = ui.spawns.at(-1)(ui.cx);
  ui.timers.at(-1).cb();
  assert.equal(ui.overlays[1].height, 200);
  assert.equal(ui.overlays[1].props.failed, true);
  ui.agentReads.at(-1).resolve([{ key: "slow", installed: true }]);
  await late;
  assert.equal(ui.overlays.length, 2);
});

const blend = (over, under) => {
  if (over.length === 7) return over;
  const channels = hex => hex.slice(1, 7).match(/../g).map(x => Number.parseInt(x, 16));
  const alpha = Number.parseInt(over.slice(7), 16) / 255;
  const below = channels(under);
  return "#" + channels(over).map((c, i) => Math.round(c * alpha + below[i] * (1 - alpha))
    .toString(16).padStart(2, "0")).join("");
};
const luminance = hex => hex.slice(1, 7).match(/../g).map(x => Number.parseInt(x, 16) / 255)
  .reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), 0);

test("status labels retain AA contrast on chrome and cards", async () => {
  const ui = await fixture();
  for (const [mode, blocked, done] of [["dark", "#deb978", "#7fc29e"], ["light", "#9c631c", "#26734b"]]) {
    Object.assign(ui.colors, JSON.parse(read(`../../../themes/echo-${mode}.json`)).colors);
    const t = ui.helpers.palette();
    assert.deepEqual([t.blocked, t.done], [blocked, done]);
    const chrome = ui.helpers.glassColor(t);
    for (const ink of [t.blockedText, t.doneText]) for (const bg of [chrome, t.surface, t.popover]) {
      const a = luminance(ink), b = luminance(bg);
      assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5, `${ink} on ${bg}`);
    }
  }
});

test("Studio Graphite lifts chrome and toolbar above the terminal well", async () => {
  const ui = await fixture();
  Object.assign(ui.colors, JSON.parse(read("../../../themes/echo-dark.json")).colors);
  const t = ui.helpers.palette();
  const canvas = blend(t.canvas, blend(t.background, "#ffffff"));
  const chrome = ui.helpers.glassColor(t);
  const toolbarFill = ui.helpers.glassMaterial(t).toolbar;
  assert.equal(toolbarFill, "#252831");
  assert.ok(luminance(canvas) < luminance(t.surface));
  assert.ok(luminance(t.surface) < luminance(chrome));
  assert.ok(luminance(chrome) < luminance(toolbarFill));
  for (const [kind, base] of [["fill", chrome], ["toolbar", blend(toolbarFill, canvas)]]) {
    const dome = ui.helpers.glassSurface(element(), t, 18, kind).childrenList[0];
    const [, top, clear] = dome.childrenList[1].gradient;
    assert.equal(blend(clear, base), base);
    const upper = luminance(blend(top, base));
    assert.ok(upper > luminance(base) && upper <= luminance("#525458"));
  }
  assert.ok(1.05 / (luminance(blend(toolbarFill, canvas)) + 0.05) > 9.5);
});

test("regular glass blocks the desktop and tints only the active avatar", async () => {
  const ui = await fixture(), { palette, glassMaterial, avatarMaterial, glassColor, GlassTransition } = ui.helpers;
  const tokens = {
    dark: ["#1c1c1e00", "#121317", "#1f2128", "#17181d", "#ffffff1f", "#ffffff12", "#ffffff1f"],
    light: ["#fbfbfd00", "#e2e6ef", "#f1f3f8", "#fcfcfd", "#141a261c", "#141a260c", "#141a2618"],
  };
  for (const [appearance, colors] of Object.entries(tokens)) {
    const dark = appearance === "dark";
    Object.assign(ui.colors, JSON.parse(read(`../../../themes/echo-${appearance}.json`)).colors);
    ui.look.theme = `echo-${appearance}`;
    ui.data.set(ui.systemKey, {});
    ui.windowActive = true;
    const t = palette();
    assert.deepEqual([t.background, t.canvas, t.chrome, t.surface, t.border, t.hover, t.selected], colors);
    assert.equal(glassColor(t), t.chrome);
    assert.equal(glassMaterial(t).toolbar, dark ? "#252831" : "#f7f8fc");
    assert.deepEqual(plain(avatarMaterial(t)), { fill: dark ? "#ffffff16" : "#00000010", glyph: t.muted });
    const active = avatarMaterial(t, true);
    assert.equal(active.fill, t.accent + (dark ? "30" : "22"));
    assert.equal(avatarMaterial({ ...t }, true), active, "equivalent themes reuse the contrast calculation");
    assert.notEqual(avatarMaterial({ ...t, selected: "#888888" }, true), active, "selection tint affects glyph contrast");
    for (const wallpaper of ["#000000", "#ffffff"]) {
      const glass = glassColor(t);
      assert.equal(glass, blend(t.chrome, blend(t.canvas, blend(t.background, wallpaper))));
      const lens = blend(dark ? "#ffffff1a" : "#ffffffcc", glass);
      for (const row of [glass, blend(t.hover, glass), blend(t.selected, glass), lens,
        blend(dark ? "#ffffff0f" : "#ffffff42", lens)]) {
        const a = luminance(active.glyph), b = luminance(blend(active.fill, row));
        assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5);
      }
    }
    const toolbar = new GlassTransition().render("toolbar", element(), t, 15, "toolbar");
    assert.deepEqual(toolbar.styles.shadow_sm, dark ? undefined : []);
    assert.deepEqual(ui.helpers.glassSurface(element(), t, 15, "toolbar").styles.shadow_sm, dark ? undefined : []);
    assert.deepEqual(ui.helpers.crystalPill(element(), t, 15).styles.shadow_sm, []);
    const rim = find(toolbar, "toolbar-edge-live").childrenList[0];
    assert.equal(rim.styles.border_1, undefined);
    assert.deepEqual(rim.childrenList[0].styles.border_color, [dark ? "#ffffff1c" : "#00000016"]);
    assert.equal(rim.childrenList.length, 5);
    assert.deepEqual(rim.childrenList[1].gradient, [180, dark ? "#ffffff36" : "#ffffffd8", "#ffffff00"]);
    assert.deepEqual(rim.childrenList.at(-1).gradient, [90, dark ? "#a8ccff00" : "#ffffff00", dark ? "#a8ccff1c" : "#ffffff66"]);

    ui.data.set(ui.systemKey, { reduceTransparency: true });
    assert.equal(glassMaterial(t).toolbar, dark ? "#252831" : "#f7f8fc");
    assert.equal(glassMaterial(t).fill, t.chrome);
    assert.equal(avatarMaterial(t, true), active, "Reduce Transparency retains the opaque background");
    ui.windowActive = false;
    assert.deepEqual(plain(avatarMaterial(t, true)), { fill: t.raised, glyph: t.foreground });
    assert.equal(new GlassTransition().render("toolbar", element(), t, 15, "toolbar").styles.shadow_sm, undefined);
  }
});

test("ScrollEdges ignores empty wheel events and scrolls with the measured zoom", async () => {
  const ui = await fixture(), { ScrollEdges, palette } = ui.helpers;
  const edges = new ScrollEdges();
  const offsets = [], setOffset = edges.setOffset.bind(edges);
  edges.setOffset = (offset, cx) => { offsets.push(offset); setOffset(offset, cx); };
  ui.settingsReads = 0;
  edges.wheel({ delta: { y: -40 } }, ui.cx);
  assert.deepEqual(offsets, []);
  assert.equal(edges.scrolling(), false);
  assert.equal(ui.settingsReads, 0);

  ui.look.zoom = 2;
  edges.measure("content", 400, ui.cx);
  edges.measureViewport({ width: 360, height: 200 }, ui.cx, 4);
  assert.equal(ui.settingsReads, 2, "one zoom read per measurement");
  assert.equal(edges.width, 180);
  assert.equal(edges.viewport, 96);
  edges.wheel(undefined, ui.cx);
  edges.wheel({ delta: { x: -40, y: 0 } }, ui.cx);
  assert.deepEqual(offsets, []);
  assert.equal(edges.scrolling(), false);
  for (let i = 0; i < 20; i++) edges.wheel({ delta: { y: -4 } }, ui.cx);
  assert.equal(edges.offset, 40);
  assert.equal(edges.scrolling(edges.lastWheelAt + 159), true);
  assert.equal(edges.scrolling(edges.lastWheelAt + 160), false);
  assert.equal(ui.settingsReads, 2, "wheel ticks use the cache");

  ui.look.zoom = 1.5;
  edges.fade(element(), palette());
  const reads = ui.settingsReads;
  edges.wheel({ delta: { y: -15 } }, ui.cx);
  assert.equal(edges.offset, 50, "a new frame refreshes the cached zoom");
  assert.equal(ui.settingsReads, reads);
});

test("RefreshRows reads Reduce Motion once for an entire animated frame", async () => {
  const ui = await fixture(), motion = new ui.helpers.RefreshRows();
  motion.reconcile("files", [], false);
  const get = ui.data.get.bind(ui.data);
  let reads = 0;
  ui.data.get = key => {
    if (key === ui.systemKey) reads++;
    return get(key);
  };
  const rows = Array.from({ length: 500 }, (_, i) => ({ key: String(i), signature: i }));
  for (const row of motion.reconcile("files", rows, true)) {
    motion.height(row, 26);
    motion.paint("file", row, element(), 26);
    motion.paintInline("inline", row, element());
  }
  assert.equal(reads, 1);
});

for (const [appearance, alpha] of [["dark", "42"], ["light", "5c"]]) {
  test(`${appearance} scroll edges feather into glass and honor accessibility settings`, async () => {
    const ui = await fixture(), { ScrollEdges, glassColor, palette, transparencyKey } = ui.helpers;
    const edges = new ScrollEdges();
    edges.content = 400;
    edges.measureViewport({ width: 240, height: 100 }, ui.cx);
    edges.setOffset(50, ui.cx);

    for (const mode of ["regular", "inactive", "reduceTransparency", "override", "increaseContrast", "contrastTheme"]) {
      ui.look.theme = `${mode === "contrastTheme" ? "echo-contrast" : "echo"}-${appearance}`;
      Object.assign(ui.colors, JSON.parse(read(`../../../themes/${ui.look.theme}.json`)).colors);
      ui.windowActive = mode !== "inactive";
      ui.data.set(ui.systemKey, { reduceTransparency: mode === "reduceTransparency", increaseContrast: mode === "increaseContrast" });
      ui.data.set(transparencyKey, mode === "override");
      const t = palette(), rgb = glassColor(t);
      const cap = mode === "regular" || mode === "inactive" ? rgb + alpha : rgb;
      for (const radius of [0, 18]) {
        const frame = edges.fade(element(), t, radius);
        const top = find(frame, "scroll-edge-top"), bottom = find(frame, "scroll-edge-bottom");
        const topFade = top.childrenList.at(-1), [bottomFade] = bottom.childrenList;
        if (cap !== rgb) {
          assert.deepEqual([top.childrenList.length, bottom.childrenList.length], [1, 1]);
          assert.deepEqual([top.styles.h[0], bottom.styles.h[0]], [14, 14]);
        } else {
          const [topCap] = top.childrenList, bottomCap = bottom.childrenList.at(-1);
          assert.deepEqual([top.styles.h[0], topCap.styles.h[0], topFade.styles.h[0]], [16, 2, 14]);
          assert.deepEqual([bottom.styles.h[0], bottomCap.styles.h[0], bottomFade.styles.h[0]], [16, 2, 14]);
          assert.equal(topCap.styles.bg[0], cap, mode);
          assert.equal(bottomCap.gradient, cap, mode);
        }
        assert.deepEqual(topFade.gradient, [180, cap, rgb + "00"], mode);
        assert.deepEqual(bottomFade.gradient, [0, cap, rgb + "00"], mode);
      }
    }
  });
}

test("rounded scroll edges reuse their two paths and evict old widths", async () => {
  const ui = await fixture(), { ScrollEdges, palette } = ui.helpers;
  ui.data.set(ui.systemKey, { reduceTransparency: true });
  const edges = new ScrollEdges(), t = palette();
  edges.content = 400;
  const draw = width => {
    edges.measureViewport({ width, height: 100 }, ui.cx);
    return find(edges.fade(element(), t, 18), "scroll-edge-bottom").childrenList.map(child => child.path);
  };
  const first = draw(240), again = draw(240);
  assert.equal(first.length, 2);
  assert.notEqual(first[0], first[1]);
  assert.equal(again[0], first[0]);
  assert.equal(again[1], first[1]);
  for (let width = 241; width <= 272; width++) draw(width);
  const rebuilt = draw(240);
  assert.notEqual(rebuilt[0], first[0]);
  assert.notEqual(rebuilt[1], first[1]);
});

test("the sidebar cap and body release the same opacity fade from one mounted seed without left-edge clipping", async () => {
  const ui = await fixture(), { SidebarSurface, sidebarMotionKey } = ui.helpers;
  const phase = (kind, serial, seed) => ui.data.set(sidebarMotionKey, { kind, serial, seed });
  const cap = new SidebarSurface(), body = new SidebarSurface();
  const draw = () => [cap.render(element(), { lead: true }), body.render(element())];
  phase("enter", 1, true);
  const [head, lower] = draw();
  for (const fragment of [head, lower]) {
    assert.deepEqual(fragment.childrenList[0].styles.left, [0]);
    assert.deepEqual(fragment.childrenList[0].styles.opacity, [0.28]);
    assert.equal(fragment.childrenList[0].transitions.opacity.duration, 0);
  }
  assert.equal(find(lower, "sidebar-entry-1"), undefined);
  find(head, "sidebar-entry-1").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  assert.equal(ui.data.get(sidebarMotionKey).seed, false);
  for (const fragment of draw()) {
    assert.deepEqual(fragment.childrenList[0].styles.left, [0]);
    assert.deepEqual(fragment.childrenList[0].styles.opacity, [1]);
    assert.equal(fragment.childrenList[0].transitions.opacity.duration, 180);
  }
  phase("exit", 2, false);
  for (const fragment of draw()) {
    assert.deepEqual(fragment.childrenList[0].styles.left, [0]);
    assert.deepEqual(fragment.childrenList[0].styles.opacity, [0]);
    assert.equal(fragment.childrenList[0].transitions.opacity.duration, 140);
  }
  ui.data.set(ui.systemKey, { reduceMotion: true });
  for (const fragment of draw()) {
    assert.deepEqual(fragment.childrenList[0].styles.left, [0]);
    assert.deepEqual(fragment.childrenList[0].springs, {});
    assert.equal(fragment.childrenList[0].transitions.opacity.duration, 100);
  }
});

test("popover lift seeds a native spring and retains a transition fallback", async () => {
  const ui = await fixture(), { OverlayMotion, springMotion } = ui.helpers;
  const overlay = new OverlayMotion(), draw = () => overlay.render("popover", element());
  const seed = draw();
  assert.deepEqual(seed.styles.top, [6]);
  assert.equal(seed.springs.top.response, 0);
  find(seed, "popover-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(draw().styles.top, [0]);
  assert.deepEqual(plain(draw().springs.top), { response: 220, damping: 0.82 });
  assert.equal(draw().transitions.opacity.duration, 120);
  overlay.dismiss(ui.cx, () => {});
  assert.deepEqual(draw().styles.top, [6]);
  assert.equal(draw().transitions.opacity.duration, 100);

  const fallback = { transition(property, policy) { this.called = [property, plain(policy)]; return this; } };
  assert.equal(springMotion(fallback, "left", drawerSpring), fallback);
  assert.deepEqual(fallback.called, ["left", motion(290)]);
  ui.data.set(ui.systemKey, { reduceMotion: true });
  assert.deepEqual(draw().styles.top, [0]);
  assert.deepEqual(draw().springs, {});
  assert.deepEqual(plain(draw().transitions.top), motion(0));
  assert.equal(draw().transitions.opacity.duration, 100);
});

const needsOverlayKey = "echo-chrome.needs-you-overlay";
const warningIcon = "mods/echo-spaces/warning.svg";
const chevronIcon = "mods/echo-icons/ui/chevron-down.svg";
const icons = node => node.childrenList.filter(child => typeof child?.icon === "string");

function addBlockedChild(ui) {
  Object.assign(ui.agents[0], { title: "● Devin: Review changes", space: "a", focused: true });
  ui.terminals.push({ address: "child", parent: "agent-a", title: "/tmp/work", name: "Check tests", state: "live", status: "blocked" });
}

test("a single waiting agent gets a named, 30 px pill and activates directly by pointer or keyboard", async () => {
  const ui = await fixture();
  const capsule = ui.node("needs-you-glass"), group = capsule.childrenList[1];
  assert.deepEqual([capsule.styles.h, group.styles.h, group.styles.p], [[30], [30], [3]]);
  const pill = find(group, "needs-you");
  assert.deepEqual([pill.styles.h, pill.styles.px, pill.styles.gap, pill.styles.rounded], [[24], [7], [4], [12]]);
  assert.deepEqual(icons(pill).map(el => [el.icon, el.styles.size, el.styles.text_color]), [[warningIcon, [13], ["#blocked"]]]);
  assert.equal(strings(pill).trim(), "1");
  assert.deepEqual(pill.styles.accessibility_label, ["Needs you: Review changes"]);
  assert.deepEqual(find(pill, "hint-needs-you-Needs you: Review changes").styles.tooltip, pill.styles.accessibility_label);
  pill.handlers.on_click({}, ui.cx);
  for (const keystroke of ["enter", "space"]) pill.handlers.on_key_down({ keystroke }, ui.cx);
  assert.deepEqual(ui.commands, Array.from({ length: 3 }, () => ["agent.focus", { terminal: "agent-a" }]));
  assert.deepEqual(ui.overlays, []);
  addBlockedChild(ui);
  ui.agents[0].status = "working";
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.overlays.map(o => o.props), [{ role: "peek-sheet", terminal: "child" }]);
});

test("collection excludes attached and inactive terminals and resolves nested parent and pane context", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  ui.space.tabs.push({ id: "tab-a", name: "Tab A" });
  ui.spaces.push({ id: "b", name: "Scratch B", tabs: [] });
  ui.agents.unshift({ address: "outside", space: "b", status: "blocked", title: "[ ! ] Devin: ~/work", pane_name: "Deploy" });
  ui.panes.push({ terminal: "pane-only", tab: "tab-a", title: "Devin: /work", name: "Parent pane" });
  const term = (address, extra) => ({ address, state: "live", status: "blocked", ...extra });
  ui.terminals.push(term("agent-a"), term("agent-b"), term("pane-only"), term("dead", { state: "ended" }),
    term("working", { status: "working", parent: "pane-only", title: "● Devin: Plan" }),
    term("nested", { parent: "working" }), term("direct", { parent: "pane-only" }),
    term("orphan", { parent: "orphan" }));
  const items = ui.collectBlocked(ui.agents, ui.panes, ui.terminals, ui.spaces);
  assert.deepEqual(plain(items.map(i => [i.address, i.title, i.spaceName, i.parentLabel, i.activeSpace])), [
    ["agent-a", "Review changes", "Scratch A", null, true],
    ["child", "Check tests", "Scratch A", "Review changes", true],
    ["nested", "nested", "Scratch A", "Plan", true],
    ["direct", "direct", "Scratch A", "Parent pane", true],
    ["outside", "Deploy", "Scratch B", null, false],
    ["orphan", "orphan", "", "", false],
  ]);
  assert.equal(items[1].terminal, ui.terminals[0]);
  assert.deepEqual([items[0].program.name, items[0].focused, items[0].sub, items[1].sub], ["Devin", true, false, true]);
});

test("a stale chooser ID from a prior session lets the first click open a fresh chooser", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  ui.data.set(needsOverlayKey, "prior-session-overlay");
  const toolbar = new ui.chrome.constructor();
  toolbar.init(undefined, ui.cx);
  assert.equal(ui.data.get(needsOverlayKey), null);
  find(toolbar.render(ui.cx), "needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.overlays.map(overlay => overlay.props.role), ["needs-you-menu"]);
});

test("multiple waiting agents toggle one anchored chooser and reopen on the first press after external dismissal", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  const pill = ui.node("needs-you"), label = "2 agents need you";
  assert.equal(strings(pill).trim(), "2");
  assert.deepEqual(icons(pill).map(el => [el.icon, el.styles.size]), [[warningIcon, [13]], [chevronIcon, [10]]]);
  assert.deepEqual(icons(pill)[1].styles.opacity, [0.85]);
  assert.deepEqual(pill.styles.accessibility_label, [label]);
  assert.deepEqual(find(pill, "hint-needs-you-" + label).styles.tooltip, [label]);
  const click = () => {
    pill.handlers.on_mouse_down({ bounds: { x: 703, y: 13, width: 42, height: 24 } }, ui.cx);
    pill.handlers.on_click({}, ui.cx);
  };
  click();
  assert.deepEqual(ui.overlays, [{ mod: "echo-chrome", kind: "popup", frame: "none", width: 304,
    height: 120, at: { x: 441, y: 41 }, props: { role: "needs-you-menu" } }]);
  ui.mountMenu();
  click();
  assert.deepEqual(ui.closedOverlays, [1]);
  assert.equal(ui.overlays.length, 1);
  click();
  ui.mountMenu().close();
  assert.equal(ui.data.get(needsOverlayKey), null);
  ui.windowButtons = true;
  ui.look.zoom = 1.25;
  pill.handlers.on_key_down({ keystroke: "space" }, ui.cx);
  assert.equal(ui.data.get(needsOverlayKey), 3);
  assert.deepEqual(ui.overlays[2].at, { x: 808 - ui.layout.padding - 84 - 118 - 8 - 304, y: 38 });
});

test("Needs You has concentric corners and staggers row arrival before an early exit fade", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  const menu = ui.mountMenu(), seeded = menu.render();
  const rows = card => [find(card, "needs-you-row-agent-a"), find(card, "needs-you-row-child")];
  const [outer] = seeded.styles.rounded, [inset] = seeded.styles.py;
  const [inner] = find(seeded, "needs-you-selection").styles.rounded;
  assert.deepEqual([outer, inset, inner], [20, 5, 15]);
  assert.deepEqual(find(seeded, "needs-you-list").styles.px, [inset]);
  assert.equal(outer, inset + inner);
  for (const row of rows(seeded)) {
    assert.deepEqual([row.styles.rounded, row.styles.opacity, row.styles.top], [[inner], [0], [4]]);
    assert.equal(row.transitions.opacity.duration, 0);
  }
  find(seeded, "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const visible = menu.render();
  for (const [index, row] of rows(visible).entries()) {
    assert.deepEqual([row.styles.opacity, row.styles.top], [[1], [0]]);
    for (const property of ["opacity", "top"]) {
      assert.equal(row.transitions[property].duration, 130);
      assert.equal(row.transitions[property].delay, 14 * index);
    }
  }
  visible.handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  const exiting = menu.render();
  for (const row of rows(exiting)) {
    assert.deepEqual(row.styles.opacity, [0]);
    assert.equal(row.transitions.opacity.duration, 70);
    assert.ok(row.transitions.opacity.duration < exiting.transitions.opacity.duration);
  }
});

test("chooser rows show program, parent, space and status, and keyboard and pointer activate after dismissal", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  const open = () => {
    ui.node("needs-you").handlers.on_click({}, ui.cx);
    const menu = ui.mountMenu();
    const card = menu.render();
    assert.equal(find(card, "needs-you-selection").springs.top.response, 0);
    find(card, "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
    ui.timers.at(-1).cb(ui.cx);
    return menu;
  };
  const menu = open(), card = menu.render();
  const key = (menu, keystroke) => menu.render().handlers.on_key_down({ keystroke }, ui.cx);
  assert.match(strings(card), /NEEDS YOU\s+2 waiting/);
  const current = find(card, "needs-you-row-agent-a"), child = find(card, "needs-you-row-child");
  assert.deepEqual([current.styles.h, current.styles.rounded, current.styles.px, current.styles.bg], [[44], [15], [14], undefined]);
  assert.ok(selected(current));
  const pill = find(card, "needs-you-selection");
  assert.deepEqual([pill.styles.top, pill.styles.h, pill.styles.rounded, pill.styles.bg], [[0], [44], [15], ["#selected"]]);
  assert.equal(current.childrenList[0].icon, "mods/echo-agents/devin.svg");
  assert.equal(child.childrenList[0].icon, "mods/echo-icons/ui/terminal.svg");
  assert.match(strings(current), /Review changes Scratch A Current/);
  assert.match(strings(child), /Check tests Scratch A · Review changes · Sub-agent Peek/);
  ui.space.name = ui.agents[0].title = "orbit";
  assert.match(strings(find(menu.render(), "needs-you-row-child")), /Check tests orbit · Sub-agent Peek/);
  const scroll = ui.scrollHandles.at(-1), focus = ui.focusHandles.at(-1);
  assert.equal(focus.focused, true);
  key(menu, "up");
  const afterUp = menu.render();
  assert.equal(selected(find(afterUp, "needs-you-row-child")), true);
  assert.deepEqual(find(afterUp, "needs-you-selection").styles.top, [44]);
  assert.deepEqual(plain(find(afterUp, "needs-you-selection").springs.top), { response: 170, damping: 0.88 });
  key(menu, "down");
  assert.deepEqual(ui.scrolls, [2, 1]);
  key(menu, "enter");
  assert.deepEqual(ui.commands, []);
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
  assert.ok(scroll.released && focus.released);
  for (const action of ["space", "click"]) {
    const menu = open();
    const child = find(menu.render(), "needs-you-row-child");
    child.handlers.on_hover(true, ui.cx);
    assert.ok(selected(find(menu.render(), "needs-you-row-child")));
    if (action === "click") child.handlers.on_click({}, ui.cx);
    else key(menu, action);
    ui.timers.at(-1).cb(ui.cx);
    assert.deepEqual(ui.overlays.at(-1).props, { role: "peek-sheet", terminal: "child" });
  }
  for (const action of ["escape", "cmd-."]) {
    const menu = open(), count = ui.overlays.length;
    key(menu, action);
    ui.timers.at(-1).cb(ui.cx);
    assert.equal(ui.data.get(needsOverlayKey), null);
    assert.equal(ui.overlays.length, count);
  }
  assert.equal(ui.commands.length, 1);
});

test("click, Enter and Space recheck the selected address after the Needs You fade", async () => {
  for (const [action, address] of [["click", "child"], ["enter", "agent-a"], ["space", "child"]]) {
    const ui = await fixture();
    addBlockedChild(ui);
    ui.node("needs-you").handlers.on_click({}, ui.cx);
    const menu = ui.mountMenu(), card = menu.render();
    find(card, "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
    ui.timers.at(-1).cb(ui.cx);
    const row = find(card, "needs-you-row-" + address);
    row.handlers.on_hover(true, ui.cx);
    if (action === "click") row.handlers.on_click({}, ui.cx);
    else menu.render().handlers.on_key_down({ keystroke: action }, ui.cx);
    const selected = [...ui.agents, ...ui.terminals].find(entry => entry.address === address);
    selected.status = "working";
    ui.timers.at(-1).cb(ui.cx);
    assert.deepEqual(ui.closedOverlays, [1]);
    assert.deepEqual(ui.commands, []);
    assert.equal(ui.overlays.length, 1);
  }
});

test("live updates preserve the selected agent, cap the list at six rows and handle an empty chooser", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  for (let i = 0; i < 5; i++) ui.agents.push({ status: "blocked", address: "other-" + i });
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.equal(ui.overlays[0].height, 10 + 22 + 6 * 44);
  const menu = ui.mountMenu(), card = menu.render(), list = find(card, "needs-you-list");
  assert.deepEqual(list.styles.overflow_y_scroll, []);
  const wrapper = find(card, "needs-you-viewport");
  wrapper.handlers.on_hover(true, ui.cx);
  const hoveredCard = menu.render();
  const pillBar = find(hoveredCard, "needs-you-list-pill-scrollbar");
  const nativeWrap = find(hoveredCard, "needs-you-list-native-scrollbar");
  assert.ok(pillBar, "renders slim pillScrollbar on hover");
  assert.deepEqual(find(hoveredCard, "needs-you-list").styles.px, [5], "scrolling list keeps symmetric horizontal inset");
  assert.equal(find(hoveredCard, "needs-you-list").styles.pr, undefined, "no extra right-only gutter");
  assert.deepEqual([find(hoveredCard, "needs-you-selection").styles.left, find(hoveredCard, "needs-you-selection").styles.right], [[5], [5]], "selection stays symmetric while scrolling");
  assert.deepEqual([pillBar.styles.w, nativeWrap.styles.w, nativeWrap.styles.right], [[5], [5], [0]], "scrollbar drag track stays inside 5 px margin with zero row overlap");
  const nativeBar = nativeWrap.childrenList[0];
  assert.equal(nativeBar.list, "needs-you-list");
  assert.deepEqual([nativeBar.styles.right, nativeBar.styles.top, nativeBar.styles.bottom], [[1], [4], [10]]);
  const row = find(card, "needs-you-row-other-0");
  assert.deepEqual(row.childrenList.at(-1).styles.bg, ["#blocked"]);
  row.handlers.on_hover(true, ui.cx);
  ui.agents.shift();
  const shifted = menu.render();
  assert.ok(selected(find(shifted, "needs-you-row-other-0")));
  assert.equal(find(shifted, "needs-you-selection").springs.top.response, 0, "live scope shift snaps highlight");
  assert.deepEqual(find(shifted, "needs-you-list").childrenList.length, 7);
  ui.agents.length = ui.terminals.length = 0;
  const empty = menu.render();
  assert.match(strings(empty), /0 waiting\s+All caught up/);
  empty.handlers.on_key_down({ keystroke: "down" }, ui.cx);
  find(empty, "needs-you-list").childrenList[0].handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, [1]);
});

test("a chooser opened for two agents scrolls when a third arrives inside its original frame", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  ui.look.zoom = 1.5;
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  const menu = ui.mountMenu(), viewport = () => find(menu.render(), "needs-you-viewport");
  viewport().handlers.on_size_change({ height: 2 * 44 * ui.look.zoom }, ui.cx);
  viewport().handlers.on_hover(true, ui.cx);
  assert.equal(viewport().childrenList.length, 1);
  ui.agents.push({ address: "new", status: "blocked" });
  const scrolledVp = viewport();
  assert.ok(find(scrolledVp, "needs-you-list-pill-scrollbar"));
  assert.equal(find(scrolledVp, "needs-you-list-native-scrollbar").childrenList[0].list, "needs-you-list");
  viewport().handlers.on_hover(false, ui.cx);
  assert.equal(viewport().childrenList.length, 1);
});

test("M7 traffic-room spacer stays locked during sidebar exit, snaps on layout hide/show, and springs on fullscreen", async () => {
  const ui = await fixture();
  let room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [0]);
  assert.equal(room.springs.width.response, 0);

  // During sidebar exit fade (while sidebar is still occupying space), title stays locked at 0.
  ui.chrome.toggleSidebar(ui.cx);
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [0]);

  // Once layout.hide flips sidebar.hidden, traffic-room snaps immediately to 76 px with the layout shift.
  ui.sidebar.hidden = true;
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [76]);
  assert.equal(room.springs.width.response, 0);

  // Fullscreen toggle while sidebar stays hidden still springs smoothly.
  ui.fullscreen = true;
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [0]);
  assert.deepEqual(plain(room.springs.width), drawerSpring);

  ui.fullscreen = false;
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [76]);
  assert.deepEqual(plain(room.springs.width), drawerSpring);

  // Showing the sidebar snaps traffic-room back to 0 px in lockstep with tabs and terminal.
  ui.sidebar.hidden = false;
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [0]);
  assert.equal(room.springs.width.response, 0);

  // Reduce Motion snaps fullscreen transitions with duration 0.
  ui.sidebar.hidden = true;
  ui.node("traffic-room");
  ui.data.set(ui.systemKey, { reduceMotion: true });
  ui.fullscreen = true;
  room = ui.node("traffic-room");
  assert.deepEqual(room.styles.w, [0]);
  assert.equal(room.springs.width, undefined);
  assert.equal(room.transitions.width.duration, 0);
  ui.fullscreen = false;

  // Initial render when sidebar starts hidden also snaps at 76 px.
  ui.sidebar.hidden = true;
  const fresh = new ui.chrome.constructor();
  fresh.init(undefined, ui.cx);
  const freshRoom = find(fresh.render(ui.cx), "traffic-room");
  assert.deepEqual(freshRoom.styles.w, [76]);
  assert.equal(freshRoom.springs.width, undefined);
});

test("M7 needs-you-glass fades in on 0->1, fades out on 1->0, and reverses mid-exit", async () => {
  const ui = await fixture();
  ui.agents.length = 0;
  assert.equal(ui.node("needs-you-glass"), undefined);

  // 0 -> 1 fades in via prime.
  ui.agents.push({ status: "blocked", address: "agent-a", title: "Review" });
  const seeded = ui.node("needs-you-glass");
  assert.deepEqual(seeded.styles.opacity, [0]);
  assert.equal(seeded.transitions.opacity.duration, 0);
  find(seeded, "needs-you-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const visible = ui.node("needs-you-glass");
  assert.deepEqual(visible.styles.opacity, [1]);
  assert.equal(visible.transitions.opacity.duration, 120);

  // 1 -> 0 starts 100 ms fade, and a new blocked agent mid-exit reverses it.
  ui.agents.length = 0;
  const exiting = ui.node("needs-you-glass");
  assert.deepEqual(exiting.styles.opacity, [0]);
  assert.equal(exiting.transitions.opacity.duration, 100);
  const exitTimer = ui.timers.at(-1);
  assert.equal(exitTimer.ms, 100);

  ui.agents.push({ status: "blocked", address: "agent-a", title: "Again" });
  const reversed = ui.node("needs-you-glass");
  assert.equal(exitTimer.cancelled, true);
  assert.deepEqual(reversed.styles.opacity, [1]);
  assert.equal(reversed.transitions.opacity.duration, 120);

  // Completing exit unmounts the pill.
  ui.agents.length = 0;
  assert.ok(ui.node("needs-you-glass"));
  ui.timers.at(-1).cb(ui.cx);
  assert.equal(ui.node("needs-you-glass"), undefined);
});

test("R4 Chrome.close cancels intervals/timers, clears transitions, and guards async syncSystem", async () => {
  const ui = await fixture();
  assert.equal(ui.intervals.length, 1);
  assert.equal(ui.intervals[0].ms, 1000);
  await ui.spawns[0](ui.cx);
  ui.render();
  // Trigger updateFade Crossfade timer & needsYouTimer.
  ui.ready = true;
  const settingsBtn = ui.node("settings");
  find(settingsBtn, "update-badge-fade-1").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const updateTimer = ui.timers.at(-1);
  ui.agents.length = 0;
  ui.render();
  const nyTimer = ui.timers.at(-1);

  // Mid-async syncSystem check when chrome closes before defaults resolve.
  const resolvers = [];
  ui.exec = () => new Promise(resolve => resolvers.push(resolve));
  ui.chrome.lastRead -= 30000;
  ui.chrome.syncSystem(ui.cx);
  const asyncTask = ui.spawns.at(-1)(ui.cx);
  let notifies = 0;
  ui.cx.notify = () => notifies++;

  ui.chrome.close();
  assert.equal(ui.chrome.closed, true);
  assert.equal(ui.intervals[0].cancelled, true);
  assert.equal(updateTimer.cancelled, true);
  assert.equal(nyTimer.cancelled, true);

  resolvers.forEach(resolve => resolve({ stdout: "1\n" }));
  await asyncTask;
  assert.equal(notifies, 0);
  ui.chrome.lastRead -= 30000;
  const spawnsBefore = ui.spawns.length;
  ui.chrome.syncSystem(ui.cx);
  assert.equal(ui.spawns.length, spawnsBefore, "syncSystem exits early once closed");
});

test("U2 icon hover ink, P1 inspector tooltip, and non-sculpted needs-you fallback", async () => {
  const ui = await fixture();
  const inspector = ui.node("inspector-toggle");
  assert.ok(find(inspector, "hint-inspector-toggle-Show Inspector (⌥⌘I)"));
  ui.inspector.hidden = false;
  assert.ok(find(ui.node("inspector-toggle"), "hint-inspector-toggle-Hide Inspector (⌥⌘I)"));

  // Hovering icon buttons updates hoveredControl and child svg ink, while keeping ControlHints unsuppression.
  ui.sidebar.hidden = true;
  ui.inspector.hidden = true;
  for (const id of ["sidebar-toggle", "inspector-toggle", "tab-new", "settings"]) {
    const btn = ui.node(id);
    const svgBefore = find(btn, id).childrenList.find(c => typeof c?.icon === "string");
    assert.notEqual(svgBefore.styles.text_color[0], "#foreground");
    btn.handlers.on_mouse_down({ bounds: { x: 0, y: 0, width: 24, height: 24 } }, ui.cx);
    assert.equal(find(ui.node(id), `hint-${id}-`), undefined);
    btn.handlers.on_hover(true, ui.cx);
    const hoveredBtn = ui.node(id);
    const svgAfter = hoveredBtn.childrenList.find(c => typeof c?.icon === "string");
    assert.deepEqual(svgAfter.styles.text_color, ["#foreground"]);
    hoveredBtn.handlers.on_hover(false, ui.cx);
    assert.equal(ui.chrome.hoveredControl, null);
    assert.equal(ui.chrome.hints.suppressed.has(id), false);
  }

  // Non-sculpted fallback on needs-you pill.
  ui.data.set(ui.systemKey, { reduceTransparency: true });
  const solidBadge = ui.node("needs-you");
  assert.deepEqual(solidBadge.styles.bg, ["#blocked"]);
  assert.deepEqual(solidBadge.styles.hover[0](element()).styles.bg, ["#hover"]);
  assert.deepEqual(solidBadge.styles.active[0](element()).styles.bg, ["#selected"]);
});

test("#1 short NeedsYouMenu keeps hover and respects Reduce Motion", async () => {
  const ui = await fixture();
  addBlockedChild(ui);
  ui.agents.push({ status: "blocked", address: "agent-c", title: "Third" });
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  const menu = ui.mountMenu();
  const card = menu.render();
  find(card, "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);

  // Hover glides.
  find(menu.render(), "needs-you-row-child").handlers.on_hover(true, ui.cx);
  let pill = find(menu.render(), "needs-you-selection");
  assert.deepEqual(pill.styles.top, [44]);
  assert.deepEqual(plain(pill.springs.top), { response: 170, damping: 0.88 });

  // A wheel over three rows cannot scroll or start a hover cooldown.
  assert.equal(find(menu.render(), "needs-you-list").handlers.on_scroll_wheel, undefined);
  find(menu.render(), "needs-you-row-agent-c").handlers.on_hover(true, ui.cx);
  pill = find(menu.render(), "needs-you-selection");
  assert.deepEqual(pill.styles.top, [88]);
  assert.equal(pill.springs.top.response, 170);

  // Reduce Motion snaps without spring.
  ui.data.set(ui.systemKey, { reduceMotion: true });
  find(menu.render(), "needs-you-row-agent-a").handlers.on_hover(true, ui.cx);
  pill = find(menu.render(), "needs-you-selection");
  assert.deepEqual(pill.styles.top, [0]);
  assert.equal(pill.springs.top, undefined);
  assert.equal(pill.transitions.top.duration, 0);
});

test("#5 NeedsYouMenu mid-exit reopen and deterministic focus restoration", async () => {
  const exitingKey = "echo-chrome.needs-you-exiting";
  const ui = await fixture();
  ui.space.tabs.push({ id: "t1", name: "Main", active: true });
  ui.panes.push({ pane: "p1", tab: "t1", focused: true });
  addBlockedChild(ui);

  const openAndSettle = () => {
    ui.node("needs-you").handlers.on_click({}, ui.cx);
    const id = ui.overlays.length;
    const menu = ui.mountMenu(id);
    find(menu.render(), "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
    ui.timers.at(-1).cb(ui.cx);
    return menu;
  };

  // Escape starts exit fade -> clears needsYouOverlayKey & sets needsYouExitingKey -> clicking pill mid-exit reopens fresh!
  const menu1 = openAndSettle();
  menu1.render().handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  const oldDismissTimer = ui.timers.at(-1);
  assert.equal(ui.data.get(needsOverlayKey), null);
  assert.equal(ui.data.get(exitingKey), 1);

  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, [1]);
  assert.equal(ui.data.get(exitingKey), null);
  assert.equal(ui.data.get(needsOverlayKey), 2);
  assert.equal(ui.commands.length, 0, "mid-exit reopen must not steal focus via focusMainPane");

  // Old dismiss timer cannot close overlay 2 or clear overlay 2's key.
  oldDismissTimer.cb(ui.cx);
  assert.deepEqual(ui.closedOverlays, [1]);
  assert.equal(ui.data.get(needsOverlayKey), 2);

  // Settled Esc dismisses and restores focus to p1.
  const menu2 = ui.mountMenu(2);
  find(menu2.render(), "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  menu2.render().handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(ui.commands, [["pane.focus", { pane: "p1" }]]);

  // External outside close() restores focus too.
  ui.commands.length = 0;
  const menu3 = openAndSettle();
  menu3.close();
  assert.deepEqual(ui.commands, [["pane.focus", { pane: "p1" }]]);

  // Stale choose() (agent unblocked mid-fade) restores focus to p1.
  ui.commands.length = 0;
  const menu4 = openAndSettle();
  find(menu4.render(), "needs-you-row-agent-a").handlers.on_click({}, ui.cx);
  ui.agents[0].status = "working";
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(ui.commands, [["pane.focus", { pane: "p1" }]]);

  // Valid choose() activates blocked agent without overriding via pane.focus.
  ui.commands.length = 0;
  ui.agents[0].status = "blocked";
  const menu5 = openAndSettle();
  find(menu5.render(), "needs-you-row-agent-a").handlers.on_click({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
});

test("#5 openNewMenu closes exiting NewMenu via NEW_MENU_OPEN before opening fresh", async () => {
  const newMenuKey = "echo-new-menu.overlay";
  const ui = await fixture();
  ui.data.set("echo-new-menu.agents", { "This Mac": [] });
  ui.data.set(newMenuKey, { overlay: "nm-1", exiting: true });
  ui.node("tab-new").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, ["nm-1"]);
  assert.equal(ui.data.get(newMenuKey), 1);
  assert.equal(ui.overlays.length, 1);

  ui.data.set(newMenuKey, "nm-2");
  ui.node("tab-new").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, ["nm-1", "nm-2"]);
  assert.equal(ui.data.get(newMenuKey), 2);
  assert.equal(ui.overlays.length, 2);
});

test("toolbar popovers retire choosers and a superseded cold New menu stays closed", async () => {
  const ui = await fixture();
  const picker = "echo-picker";
  const mentions = "echo-files.mentions-overlay";
  const pending = "echo-new-menu.pending";
  ui.data.set(picker + ".session", "current");
  ui.data.set(picker + ".overlay", { overlay: "search", session: "current" });
  ui.data.set(picker + ".mode", { mode: "search", seq: 1 });
  ui.node("tab-new").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, ["search"]);
  assert.equal(ui.data.get(picker + ".overlay"), null);
  assert.equal(ui.data.get(picker + ".mode"), null);
  assert.ok(ui.data.get(pending));

  ui.data.set(pending, null);
  ui.timers.find(timer => timer.ms === 350).cb(ui.cx);
  assert.equal(ui.overlays.length, 0);

  addBlockedChild(ui);
  ui.data.set(mentions, { overlay: "mentioned", exiting: true });
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.closedOverlays, ["search", "mentioned"]);
  assert.equal(ui.data.get(mentions), null);
  assert.equal(ui.overlays.at(-1).props.role, "needs-you-menu");
});

test("#5 NeedsYouMenu async closeOverlay does not steal focus when blocked drops 2->1 (steady-open and mid-exit)", async () => {
  const suppressKey = "echo-chrome.needs-you-suppress";
  const ui = await fixture();
  ui.space.tabs.push({ id: "t1", name: "Main", active: true });
  ui.panes.push({ pane: "p1", tab: "t1", focused: true });

  const openAndSettle = () => {
    ui.node("needs-you").handlers.on_click({}, ui.cx);
    const id = ui.overlays.length;
    const menu = ui.mountMenu(id);
    find(menu.render(), "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
    ui.timers.at(-1).cb(ui.cx);
    return menu;
  };

  // Case 1: Mid-exit via Escape, blocked drops 2 -> 1, deferred closeOverlay runs after activateBlocked.
  addBlockedChild(ui);
  const menu1 = openAndSettle();
  menu1.render().handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  ui.terminals[0].status = "working"; // 2 -> 1 blocked
  ui.deferClose = true;
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
  assert.equal(ui.pendingClose.length, 1);
  ui.pendingClose.shift()();
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
  assert.equal(ui.data.get(suppressKey), null);

  // Case 2: Steady-open menu, blocked drops 2 -> 1, deferred closeOverlay runs after activateBlocked.
  ui.commands.length = 0;
  ui.deferClose = false;
  ui.terminals[0].status = "blocked";
  openAndSettle();
  ui.terminals[0].status = "working"; // 2 -> 1 blocked
  ui.deferClose = true;
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
  assert.equal(ui.pendingClose.length, 1);
  ui.pendingClose.shift()();
  assert.deepEqual(ui.commands, [["agent.focus", { terminal: "agent-a" }]]);
  assert.equal(ui.data.get(suppressKey), null);
});

test("RefreshRows drops collapse timers when reduceMotion flips false -> true mid-transition", async () => {
  const ui = await fixture(), motion = new ui.helpers.RefreshRows();
  ui.data.set(ui.systemKey, { reduceMotion: false });
  motion.reconcile("files", [{ key: "a", signature: 1 }], false);
  motion.reconcile("files", [], false);
  const driver = motion.driver("files");
  assert.ok(driver);
  driver.handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx); // run 0ms prime while reduceMotion=false -> schedules 120ms fade timer
  // Flip reduceMotion to true before the 120ms fade timer completes
  ui.data.set(ui.systemKey, { reduceMotion: true });
  const fadeTimer = ui.timers.at(-1);
  assert.equal(fadeTimer.ms, 120);
  const countBefore = ui.timers.length;
  fadeTimer.cb(ui.cx);
  assert.equal(motion.effects.size, 0, "removed rows are deleted immediately instead of entering collapse");
  assert.equal(ui.timers.length, countBefore, "no 140ms EXIT_MS collapse timer is scheduled");

  // Also test flip after collapse timer already started: next reconcile cancels timer & clears collapse
  ui.data.set(ui.systemKey, { reduceMotion: false });
  motion.reconcile("files", [{ key: "b", signature: 1 }], false);
  motion.reconcile("files", [], false);
  motion.driver("files").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx); // 0ms prime
  ui.timers.at(-1).cb(ui.cx); // 120ms fade -> schedules 140ms collapse
  const collapseTimer = ui.timers.at(-1);
  assert.equal(collapseTimer.ms, 140);
  ui.data.set(ui.systemKey, { reduceMotion: true });
  motion.reconcile("files", [], false);
  assert.equal(motion.effects.size, 0);
  assert.equal(collapseTimer.cancelled, true);
});

test("NeedsYouMenu direct closeOverlay() guards render(), stale actions, timers, and cx.notify()", async () => {
  const ui = await fixture();
  let notifies = 0;
  const origNotify = ui.cx.notify;
  ui.cx.notify = () => { notifies++; origNotify.call(ui.cx); };
  addBlockedChild(ui);
  ui.node("needs-you").handlers.on_click({}, ui.cx);
  const menu = ui.mountMenu();
  find(menu.render(), "needs-you-viewport").handlers.on_size_change({ height: 44 }, ui.cx);
  const initialTree = menu.render();
  find(initialTree, "needs-you-menu-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const settledTree = menu.render();
  const row = find(settledTree, "needs-you-row-child");
  const list = find(settledTree, "needs-you-list");
  const vp = find(settledTree, "needs-you-viewport");
  assert.ok(row?.handlers.on_click);
  assert.ok(row?.handlers.on_hover);

  // Direct closeOverlay() without dismiss() (exiting remains falsy, closed === true)
  menu.close();
  assert.equal(menu.render(), null, "closed NeedsYouMenu.render() returns null");

  const timersBefore = ui.timers.length;
  const commandsBefore = ui.commands.length;
  const notifiesBefore = notifies;
  row.handlers.on_hover(true, ui.cx);
  row.handlers.on_click({}, ui.cx);
  settledTree.handlers.on_key_down({ keystroke: "down" }, ui.cx);
  settledTree.handlers.on_key_down({ keystroke: "enter" }, ui.cx);
  settledTree.handlers.on_key_down({ keystroke: "escape" }, ui.cx);
  list.handlers.on_scroll_wheel({}, ui.cx);
  vp.handlers.on_size_change({ height: 80 }, ui.cx);
  vp.handlers.on_hover(true, ui.cx);

  assert.equal(ui.timers.length, timersBefore, "stale handlers allocate 0 timers after close()");
  assert.equal(ui.commands.length, commandsBefore, "stale handlers dispatch 0 commands after close()");
  assert.equal(notifies, notifiesBefore, "stale handlers trigger 0 cx.notify() after close()");
});

test("failed discovery backs off each machine for 30 seconds and New Tab retries immediately", async () => {
  let now = 0;
  const ui = await fixture({ clock: class extends Date { static now() { return now; } } });
  const fail = async () => {
    const task = ui.spawns.at(-1)(ui.cx);
    ui.agentReads.at(-1).reject(new Error("unreachable"));
    await task;
  };
  ui.space.machine = "offline";
  ui.render();
  await fail();
  const initial = ui.spawns.length;
  now = 29_999;
  ui.render();
  assert.equal(ui.spawns.length, initial);
  ui.space.machine = "other";
  ui.render();
  assert.equal(ui.spawns.length, initial + 1);
  await fail();

  ui.space.machine = "offline";
  now = 30_000;
  ui.render();
  assert.equal(ui.spawns.length, initial + 2);
  await fail();
  ui.node("tab-new").handlers.on_click({}, ui.cx);
  ui.render();
  assert.equal(ui.spawns.length, initial + 3);
  const manual = ui.spawns.at(-1)(ui.cx);
  ui.agentReads.at(-1).resolve([]);
  await manual;
  assert.equal(ui.overlays.at(-1).props.failed, false);
  assert.deepEqual(ui.overlays.at(-1).props.agents, []);
});

test("a defaults poll reads two subprocesses and keeps known accessibility flags on failure", async () => {
  const ui = await fixture(), calls = [];
  let access = { code: 0, stdout: `{
    nested = {
        increaseContrast = 1;
    };
    "reduceTransparency" = YES;
    reduceMotion = "true";
}` };
  ui.exec = async (bin, args) => {
    calls.push([bin, ...args]);
    return args[1] === "-g" ? { code: 0, stdout: "4\n" } : access;
  };
  const poll = async () => {
    ui.chrome.lastRead -= 30_000;
    ui.chrome.syncSystem(ui.cx);
    await ui.spawns.at(-1)(ui.cx);
    return plain(ui.data.get(ui.systemKey));
  };
  await ui.spawns[0](ui.cx);
  const expected = { accent: 4, reduceTransparency: true, increaseContrast: false, reduceMotion: true, verified: true };
  assert.deepEqual(plain(ui.data.get(ui.systemKey)), expected);
  assert.deepEqual(calls, [
    ["/usr/bin/defaults", "read", "-g", "AppleAccentColor"],
    ["/usr/bin/defaults", "read", "com.apple.universalaccess"],
  ]);
  for (access of [{ code: 1, stdout: "" }, { code: 0, stdout: "truncated" }])
    assert.deepEqual(await poll(), { ...expected, verified: false });
  access = { code: 0, stdout: "{\n    increaseContrast = 1;\n    reduceMotion = 0;\n}" };
  assert.deepEqual(await poll(), { ...expected, increaseContrast: true, reduceTransparency: false, reduceMotion: false });
});

test("inspector tooltip polling slows after one second and still detects a missed hover-out", async () => {
  const ui = await fixture();
  const tab = find(ui.renderHeader(), "inspector-tab-files");
  ui.pointer = { x: 5, y: 5 };
  tab.handlers.on_mouse_down({ bounds: { x: 0, y: 0, width: 32, height: 24 } }, ui.cx);
  for (let tick = 0; tick < 25; tick++) {
    assert.equal(ui.timers.at(-1).ms, 40);
    ui.timers.at(-1).cb(ui.cx);
  }
  const slow = ui.timers.at(-1);
  assert.equal(slow.ms, 250);
  ui.pointer.x = 100;
  slow.cb(ui.cx);
  assert.equal(ui.timers.at(-1), slow);
  assert.ok(find(ui.renderHeader(), "hint-files-Files"));
});

test("inspector commands reach the requested panel after mount and a pending switch respects navigation", async () => {
  const ui = await fixture();
  const marker = serial => find(ui.render(), `inspector-command-${serial}`);
  const mount = node => {
    node.handlers.on_size_change({}, ui.cx);
    return ui.timers.at(-1);
  };
  assert.equal(ui.inspector.hidden, true);
  await ui.dispatch("run-files:refresh");
  assert.equal(ui.inspector.hidden, false);
  assert.equal(ui.stack.active, "files");
  assert.ok(!ui.commands.some(([name]) => name.endsWith("files.refresh")));
  const first = mount(marker(1));
  first.cb(ui.cx);
  first.cb(ui.cx);
  assert.equal(ui.commands.filter(([name]) => name.endsWith("files.refresh")).length, 1);

  await ui.dispatch("run-git:flat");
  await ui.dispatch("run-git:refresh");
  assert.equal(ui.stack.active, "files");
  assert.equal(marker(3), undefined);
  await ui.dispatch("finish-panel");
  ui.timers.at(-1).cb(ui.cx);
  assert.equal(ui.stack.active, "source-control");
  mount(marker(3)).cb(ui.cx);
  assert.deepEqual(ui.commands.slice(-2).map(([cmd]) => cmd), ["echo-git.flat", "echo-git.refresh"]);

  await ui.dispatch("run-git:tree");
  const stale = mount(marker(4));
  await ui.dispatch("hide-inspector");
  stale.cb(ui.cx);
  assert.ok(!ui.commands.some(([cmd]) => cmd.endsWith("git.tree")));
});

test("idle Needs You skips pane lookup and still discovers a blocked detached terminal", async () => {
  const ui = await fixture();
  ui.agents.length = 0;
  let paneReads = 0;
  Object.defineProperty(ui, "panes", { get() { paneReads++; return []; } });
  ui.terminals.push({ state: "live", status: "working", address: "child" });
  assert.equal(ui.node("needs-you"), undefined);
  assert.equal(paneReads, 0);
  ui.terminals[0].status = "blocked";
  assert.ok(ui.node("needs-you"));
  assert.equal(paneReads, 1);
});

test("additional window buttons reuse the toolbar appearance", async () => {
  const ui = await fixture();
  ui.render();
  const reads = buttons => {
    ui.windowButtons = buttons;
    ui.settingsReads = 0;
    ui.render();
    return ui.settingsReads;
  };
  assert.equal(reads(true), reads(false));
});

test("show-source-control restores the hidden panel and recovers an externally exposed stale exit", async () => {
  let now = 2000;
  const ui = await fixture({ clock: class extends Date { static now() { return now; } } });
  for (const externallyShown of [false, true]) {
    await ui.dispatch("show-source-control");
    await ui.dispatch("hide-inspector");
    await ui.dispatch("finish-panel");
    const hide = ui.timers.at(-1);
    hide.cb();
    assert.equal(ui.inspector.hidden, true);
    now += 1800;
    if (externallyShown) ui.inspector.hidden = false;
    await ui.dispatch("show-source-control");
    assert.equal(ui.data.get(phaseKey).kind, "enter");
    assert.equal(ui.inspector.hidden, false);
    assert.equal(ui.stack.active, "source-control");
    hide.cb();
    assert.equal(ui.inspector.hidden, false);
    assert.ok(find(ui.renderHeader(), "inspector-tab-source-control"));
  }
});

test("hidden chrome skips defaults polls and reads both preferences once on return", async () => {
  const ui = await fixture();
  await ui.spawns[0](ui.cx);
  const reads = [];
  ui.exec = async (bin, args) => { reads.push([bin, ...args]); return null; };
  ui.cx.spawn = fn => fn(ui.cx);
  ui.visible = false;
  for (let i = 0; i < 3; i++) ui.chrome.syncTimer.cb(ui.cx);
  assert.deepEqual(reads, []);
  ui.visible = true;
  ui.render();
  await new Promise(resolve => setImmediate(resolve));
  ui.chrome.syncTimer.cb(ui.cx);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.map(r => r[0]), ["/usr/bin/defaults", "/usr/bin/defaults"]);
});

test("the workspace title is one line: the name, a branch icon and branch, then the machine", async () => {
  const ui = await fixture();
  const title = ui.node("workspace-title");
  assert.equal(title.styles.flex_col, undefined, "one line, not a stacked title");
  assert.deepEqual(title.styles.items_center, []);
  const where = ui.node("workspace-subtitle");
  const [glyph, branch, place] = where.childrenList;
  assert.match(JSON.stringify(glyph), /echo-chrome\/icons\/branch\.svg/);
  assert.equal(strings(branch).trim(), "main");
  assert.equal(strings(place).trim(), "· This Mac");
  ui.space.branch = null;
  const machineOnly = ui.node("workspace-subtitle");
  assert.equal(machineOnly.childrenList.length, 1, "no branch: no icon and no separator");
  assert.equal(strings(machineOnly).trim(), "This Mac");
});

test("Focus mode blocks splits until restored and leaves native split zoom intact", async () => {
  const ui = await fixture();
  ui.data.set(ui.systemKey, { reduceMotion: true });
  ui.space.tabs = [{ id: "t", active: true }];
  ui.panes.push({ tab: "t", pane: "p", focused: true });
  ui.sidebar.size.px = 276;
  ui.inspector.size.px = 411;
  await ui.dispatch("focus-pane:stale");
  assert.equal(ui.data.get("echo.focus-mode"), undefined);
  await ui.dispatch("focus-pane:p");
  assert.equal(ui.data.get("echo.focus-mode").active, true);
  const sizes = () => ui.commands.filter(([cmd]) => cmd === "layout.resize").map(([, a]) => [a.id, a.px]);
  assert.deepEqual(sizes(), [["sidebar", 0], ["inspector", 0], ["tabs", 0]]);
  ui.space.tabs = [{ id: "other", active: true }];
  ui.panes.push({ tab: "other", pane: "q", focused: true }, { tab: "other", pane: "r" });
  await ui.dispatch("split-right");
  await ui.dispatch("split-down");
  assert.equal(ui.commands.some(([cmd]) => cmd === "pane.split"), false);
  await ui.dispatch("focus-pane");
  assert.deepEqual(sizes().slice(3), [["sidebar", 276], ["inspector", 411], ["tabs", 36]]);
  assert.equal(ui.data.get("echo.focus-mode"), null);
  await ui.dispatch("focus-pane:r");
  await ui.dispatch("split-right");
  await ui.dispatch("split-down");
  assert.deepEqual(ui.commands.slice(-3), [["pane.zoom", { pane: "r" }],
    ["pane.split", { direction: "right" }], ["pane.split", { direction: "down" }]]);
});

test("Focus reverses on a single timer and restores saved sizes after interruption", async () => {
  let now = 0;
  const ui = await fixture({ clock: class extends Date { static now() { return now; } } });
  ui.space.tabs = [{ id: "t", active: true }];
  ui.panes.push({ tab: "t", pane: "p", focused: true });
  await ui.dispatch("focus-pane");
  const timer = ui.intervals.at(-1);
  assert.equal(timer.ms, 32);
  now = 96;
  timer.cb();
  const width = ui.chrome.focusState.sizes.sidebar;
  assert.ok(width > 0 && width < 244);
  await ui.dispatch("focus-pane");
  assert.equal(ui.intervals.at(-1), timer);
  assert.equal(ui.chrome.focusState.sizes.sidebar, width);
  now += 600;
  timer.cb();
  assert.ok(timer.cancelled);
  assert.equal(ui.chrome.focusState, null);
  ui.data.set("echo.focus-mode", { active: true, sidebar: 250, tabs: 36, inspector: 460 });
  ui.sidebar.size.px = ui.inspector.size.px = 0;
  ui.render();
  assert.deepEqual(ui.commands.slice(-3).map(([, a]) => a.px), [250, 460, 36]);
  assert.equal(ui.data.get("echo.focus-mode"), null);
});
